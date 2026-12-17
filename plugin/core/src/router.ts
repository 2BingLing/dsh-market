/**
 * 路由安装器（T0）：零 LLM 的最小安装路径。
 * 决策顺序：已装 → 配方缓存 → collector 解析命令；全部落空/失败才 needAi（升级 T1 协议子代理）。
 * 冒烟验证驱动升级：验证失败即视为"未通过"——不写配方、不更新 verifiedAt，交 AI 复核。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import type { DshPlugin } from "@dsh-market/schema";
import type { CommandRunner, InstallResult, SmokeCheck, StepCallback } from "./types.js";
import { installPlugin, installPackageName, skillsDestName } from "./installer.js";
import { filterInstallCommands } from "./command-guard.js";
import { appendOpLog } from "./log.js";
import type { ResolvedConfig } from "./config.js";
import {
  envFingerprint,
  isRecipeFresh,
  readRecipe,
  writeRecipe,
  type Recipe,
} from "./recipe.js";

export type RouterMode = "already" | "recipe" | "parsed" | "builtin" | "ai";

export interface RouterResult {
  /** 实际走的路径：already=已装跳过 · recipe=配方命中 · parsed=解析命令 · ai=需升级子代理 */
  mode: RouterMode;
  ok: boolean;
  /** 已装跳过 */
  alreadyInstalled?: boolean;
  /** true = 需要升级 T1 子代理（插件侧据此发起子代理） */
  needAi: boolean;
  /** 升级/失败原因（原样进 T1 提示词的「前序尝试」） */
  reason?: string;
  result?: InstallResult;
  recipe?: Recipe | null;
}

export interface RouteOptions {
  /** 目标 profile（cordis 型） */
  profile: string;
  /** 命令执行器（Host 注入） */
  runner: CommandRunner;
  /** 覆盖已装跳过 */
  force?: boolean;
  onStep?: StepCallback;
  /** 是否允许命中配方缓存（默认 true；false 用于诊断） */
  useRecipe?: boolean;
  /** 取消信号（#165 建议三）：透传给安装执行器，abort 后停止执行与重试 */
  signal?: AbortSignal;
}

/** 展开 `~`（README 命令常见；Windows 上 cmd 的 ~ 展开不可靠，这里统一处理） */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

/** 提取单条 git clone 命令的本地目标（末位参数，去引号；非 clone / 无目标 → null） */
function cloneDestOf(command: string): string | null {
  if (!/git\s+clone\b/i.test(command)) return null;
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return null;
  const dest = tokens[tokens.length - 1].replace(/^"+|"+$/g, "");
  return dest && dest !== "-" ? dest : null;
}

/**
 * #538 · npm registry 探测：内置兜底 installPackageName 在 homepage 非 npmjs 时退化为
 * plugin.name 盲装 npm——同名占位包（"stub": true，359 字节 tarball）或不存在包必败。
 * cordis 内置安装前探测：404 → 包不存在；stub/placeholder → 占位包。两者都跳过盲装、
 * 直接交 AI 复核（AI 能读 README 提取真实安装命令，如 dsh-purge 的 release TGZ）。
 * 探测网络失败/超时 → 放行（不因探测问题阻断原本可用的安装路径）。
 */
export async function probeNpmRegistry(
  pkg: string,
  timeoutMs = 5000,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: "application/vnd.npm.install-v1+json" },
    });
    clearTimeout(timer);
    if (res.status === 404) return { ok: false, reason: `npm 包不存在（registry 404）` };
    if (!res.ok) return { ok: true }; // 5xx/限流等探测异常 → 放行
    const meta = (await res.json()) as {
      "dist-tags"?: { latest?: string };
      versions?: Record<string, { stub?: boolean; description?: string }>;
    };
    const latest = meta["dist-tags"]?.latest;
    const v = latest ? meta.versions?.[latest] : undefined;
    if (v?.stub || /placeholder|stub|reserved for|temporary package/i.test(v?.description ?? "")) {
      return {
        ok: false,
        reason: `npm 上是占位包（${latest ?? "?"}${v?.description ? `：${v.description.slice(0, 80)}` : ""}）`,
      };
    }
    return { ok: true };
  } catch {
    return { ok: true }; // 网络/超时 → 放行
  }
}

/**
 * 从 cordis 安装命令提取真实包名（`dsh plugin --profile <p> add <pkg>` / `pnpm add <pkg>` 等）。
 * 市场数据里大量 name 字段是 "owner/repo" 格式，installPackageName 猜不出真实安装名，
 * 冒烟必须对"实际执行的安装"做验证 → 优先从命令本身提取。
 * #394 · release TGZ URL 分支：`add "https://github.com/<o>/<r>/releases/download/v1.7.20/
 * dsh-purge-community-1.7.20.tgz"` → 文件名去版本尾巴 = 包名（dsh-purge-community）。
 * 此前 URL 提取失败 → 落 installPackageName（市场短名）→ 冒烟对账必然失败 → 误升级 AI。
 */
export function extractInstallPkgName(command: string): string | null {
  const add = command.match(/(?:^|\s)(?:add|i|install)\s+("[^"]+"|[\w@][\w@.:/~-]*)/i);
  if (!add) return null;
  let pkg = add[1].replace(/^["']|["']$/g, "");
  // release TGZ：文件名形如 <pkg>-<semver>.tgz，去版本尾巴得 npm 包名
  const tgz = pkg.match(
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/[^/]+\/(.+)\.(?:tgz|tar\.gz)$/i,
  );
  if (tgz) {
    const stem = tgz[1];
    const mVer = stem.match(/^(.+?)-\d+\.\d+\.\d+(?:-[\w.]+)?$/);
    pkg = mVer ? mVer[1] : stem;
  }
  // github:/git 源 → 提取仓库名尾部（github:owner/repo → repo）
  else if (/^(github:|git\+|https?:\/\/.*(?:github\.com|gitlab\.com))/.test(pkg)) {
    const m = pkg.match(/([^/]+?)(?:\.git)?$/);
    if (m) pkg = m[1];
  }
  // #408 · 剥版本尾巴（@liustack/modlens@3.27.5 → @liustack/modlens）：profile 依赖键
  // 无版本，带版本对账必然失败。scoped 包只剥第二个 / 之后的 @（@scope 不是版本）
  if (pkg.startsWith("@")) {
    const slash = pkg.indexOf("/");
    const at = slash === -1 ? -1 : pkg.indexOf("@", slash);
    if (at !== -1) pkg = pkg.slice(0, at);
  } else {
    const at = pkg.indexOf("@");
    if (at > 0) pkg = pkg.slice(0, at);
  }
  return /^[\w@][\w@./-]*$/.test(pkg) ? pkg : null;
}

/** 冒烟对账的包名：解析命令提取（真实）优先，回落 installPackageName（内置兜底场景） */
function smokePkgName(plugin: DshPlugin, parsed: string[]): string {
  const fromCmd = parsed.map(extractInstallPkgName).find((n): n is string => n !== null);
  return fromCmd ?? installPackageName(plugin);
}

/**
 * skill 解析命令规范化（数据质量兜底）：
 * 市场里大量 skill 的 README 命令把克隆目标写成 ~/.dsh/skills、~/.claude/skills 等，
 * 与 harness 实际扫描的技能目录（cfg.skillsDir）不一致 → 装完不可见、冒烟必失败、误升级 AI。
 * 仅处理"单条 git clone"形态；目标统一重定向为 <skillsDir>/<name>（与已装检测/
 * 冒烟/卸载约定一致，issue #102）。其余形态（多命令脚本 / cordis 错分类等）原样交付，由冒烟失败 →
 * T1 子代理兜底，不伪报成功。
 */
export function normalizeSkillCommands(
  cfg: ResolvedConfig,
  plugin: DshPlugin,
  commands: string[],
): string[] {
  if (plugin.type !== "skill" || commands.length !== 1) return commands;
  const dest = cloneDestOf(commands[0]);
  if (!dest) return commands;
  const canonical = join(cfg.skillsDir, skillsDestName(plugin));
  if (normalize(expandHome(dest)) === normalize(canonical)) return commands;
  const tokens = commands[0].trim().split(/\s+/);
  // 不加引号：与内置 clone 路径一致（cmd/node 会剥引号但 git/msys 会把引号当字面量；
  // 空格路径暂不支持——与 installer 既有约定相同）
  tokens[tokens.length - 1] = canonical;
  return [tokens.join(" ")];
}

/** 目标技能目录名（与 installer 的 skillsDestName 唯一出口一致，issue #102 后为 <name>） */
function skillDest(cfg: ResolvedConfig, plugin: DshPlugin): string {
  return join(cfg.skillsDir, skillsDestName(plugin));
}

/** 旧约定残留目录（<name>-latest，issue #102 修复前的安装） */
function legacySkillDest(cfg: ResolvedConfig, plugin: DshPlugin): string {
  return join(cfg.skillsDir, `${plugin.name}-latest`);
}

/** 推导冒烟检查（结构化，进程内执行——规避 cmd/sh 引号与 node -e 被打断的问题）：
 *  skill → 技能目录含 SKILL.md（优先新约定 <name>；旧 <name>-latest 残留也认，过渡期兼容）；
 *  cordis → profile package.json 依赖含包名
 *  pkgName：解析命令提取的真实包名优先（name 字段常为 owner/repo，installPackageName 猜不准） */
export function deriveSmokeCommands(
  cfg: ResolvedConfig,
  plugin: DshPlugin,
  profile: string,
  pkgName?: string,
): SmokeCheck[] {
  if (plugin.type === "skill") {
    const canonicalFile = join(skillDest(cfg, plugin), "SKILL.md");
    const legacyFile = join(legacySkillDest(cfg, plugin), "SKILL.md");
    // 冒烟目标是"当前实际存在的那份技能"：<name> 优先，旧 <name>-latest 兜底；都不存在则查 <name> 如实失败
    const target = existsSync(canonicalFile)
      ? canonicalFile
      : existsSync(legacyFile)
        ? legacyFile
        : canonicalFile;
    return [{ type: "exists", path: target, label: `技能目录含 SKILL.md（${plugin.name}）` }];
  }
  const name = pkgName ?? installPackageName(plugin);
  return [
    {
      type: "deps",
      pkgJsonPath: join(cfg.profilesDir, profile, "package.json"),
      pkgName: name,
      label: `profile「${profile}」依赖含 ${name}`,
    },
  ];
}

/** 安装是否已完成（skill：<name> 或旧 <name>-latest 存在；cordis：profile 依赖含包名；pkgName 同上优先级）
 *  #408 · 依赖键匹配放宽（#406 verify.js 同思路，此处是 router）：installPackageName 在
 *  homepage 非 npmjs 时退化为仓库短名（owner/repo，如 liustack/modlens），而真实依赖键是
 *  scoped 包名（@liustack/modlens）——严格 `deps[k]` 查找永远 false，装好了也判未装。
 *  匹配规则：完全相等；或 scoped 键去 @ 后与 owner/repo 相等（scope=owner 强匹配，scope
 *  不同不认领）；或无 scope 键与 owner/repo 尾段相等（#288 仓库短名场景）。 */
export function isInstalled(
  cfg: ResolvedConfig,
  plugin: DshPlugin,
  profile: string,
  pkgName?: string,
): boolean {
  if (plugin.type === "skill") {
    return existsSync(skillDest(cfg, plugin)) || existsSync(legacySkillDest(cfg, plugin));
  }
  const pkgJsonPath = join(cfg.profilesDir, profile, "package.json");
  try {
    if (!existsSync(pkgJsonPath)) return false;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const target = (pkgName ?? installPackageName(plugin)).toLowerCase();
    const deps = pkg.dependencies ?? {};
    if (deps[target] != null) return true;
    for (const k of Object.keys(deps)) {
      const kLower = k.toLowerCase();
      if (kLower === target) return true;
      // scoped 依赖键 @scope/pkg：scope 与插件 owner 段一致 + pkg 段与 name/repo 段一致
      if (kLower.startsWith("@")) {
        const withoutScope = kLower.slice(1);
        if (withoutScope === target) return true;
        const pkgPart = withoutScope.includes("/") ? withoutScope.split("/")[1] : withoutScope;
        const targetPkgPart = target.includes("/") ? target.split("/")[1] : target;
        const targetOwner = target.includes("/") ? target.split("/")[0] : "";
        if (
          pkgPart === targetPkgPart &&
          targetOwner !== "" &&
          withoutScope.split("/")[0] === targetOwner
        ) {
          return true;
        }
      } else if (target.includes("/") && target.split("/")[1] === kLower) {
        // 无 scope 依赖键与 owner/repo 的仓库名段相等（#288 场景）
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** 内置安装路径对应的规范命令（一键安装成功后学配方用） */
export function canonicalCommands(
  cfg: ResolvedConfig,
  plugin: DshPlugin,
  profile: string,
): string[] {
  if (plugin.type === "skill") {
    return [`git clone --depth 1 https://github.com/${plugin.fullName}.git ${skillDest(cfg, plugin)}`];
  }
  return [`dsh plugin --profile ${profile} add ${installPackageName(plugin)}`];
}

/**
 * `dsh plugin` 形态命令的 --profile 归一化（issue #320 修复四）：
 * collector 忠实解析 README，命令常带作者机器上的 profile（如 --profile web），
 * 与用户实际目标 profile 不一致——照原样执行会装进错误/不存在的 profile。
 * 这里统一改写为当前目标 profile；缺省 --profile 时注入目标值（保证冒烟对账一致）。
 * 仅处理 `dsh plugin` 开头的命令，其他形态原样返回。
 */
export function normalizeDshProfileCommands(commands: string[], profile: string): string[] {
  return commands.map((raw) => {
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    if ((tokens[0] ?? "").toLowerCase() !== "dsh" || (tokens[1] ?? "").toLowerCase() !== "plugin") {
      return raw;
    }
    const out = [...tokens];
    const pi = out.findIndex((t, i) => i >= 2 && t.toLowerCase() === "--profile");
    if (pi >= 0 && pi + 1 < out.length) {
      out[pi + 1] = profile;
    } else {
      out.splice(2, 0, "--profile", profile);
    }
    return out.join(" ");
  });
}

/** T0 路由安装：已装 → 配方 → 解析命令；全部落空/失败 → needAi */
export async function routeInstall(
  cfg: ResolvedConfig,
  plugin: DshPlugin,
  opts: RouteOptions,
): Promise<RouterResult> {
  const { profile, runner, force, onStep, useRecipe = true, signal } = opts;

  // 前置计算：解析命令（skill 目标规范化 + --profile 归一）+ cordis 冒烟对账包名（解析命令提取优先）
  const parsed = normalizeDshProfileCommands(
    normalizeSkillCommands(cfg, plugin, plugin.install?.commands ?? []),
    profile,
  );
  const pkgName = smokePkgName(plugin, parsed);

  // 0. 已装：直接跳过（零动作）
  if (!force && isInstalled(cfg, plugin, profile, pkgName)) {
    return { mode: "already", ok: true, alreadyInstalled: true, needAi: false };
  }

  const install = (commands: string[], smoke: SmokeCheck[]) =>
    installPlugin(cfg, plugin, {
      commands,
      smoke,
      targetProfile: profile,
      runner,
      force,
      onStep,
      signal,
    });

  // 1. 配方命中：环境指纹一致 + 未过期 + 类型一致 → 按配方执行
  if (useRecipe) {
    const recipe = readRecipe(cfg, plugin.id);
    if (
      recipe &&
      recipe.envFingerprint === envFingerprint() &&
      isRecipeFresh(recipe) &&
      recipe.commands.length > 0 &&
      recipe.type === plugin.type
    ) {
      // 命令安全门（issue #165 + #320）：配方命令归一 profile 后**逐条过滤**——
      // 白名单外命令丢弃（不执行），合法子集照常直装；全被丢才升级 T1
      const recipeNorm = normalizeDshProfileCommands(recipe.commands, profile);
      const recipeFilter = filterInstallCommands(plugin, recipeNorm, {
        allowedDestPrefix: cfg.skillsDir,
      });
      if (recipeFilter.pass.length === 0) {
        return {
          mode: "recipe",
          ok: false,
          needAi: true,
          reason: `配方命令未通过直装白名单（${recipeFilter.dropped[0]?.reason ?? "未知"}），已拦截，交 AI 复核`,
          recipe,
        };
      }
      const result = await install(
        recipeFilter.pass,
        recipe.smoke.length > 0 ? recipe.smoke : deriveSmokeCommands(cfg, plugin, profile, pkgName),
      );
      if (result.ok && !result.smokeFailed) {
        writeRecipe(cfg, {
          ...recipe,
          commands: recipeFilter.pass,
          verifiedAt: new Date().toISOString(),
          lastSmoke: "pass",
        });
        return { mode: "recipe", ok: true, needAi: false, result, recipe };
      }
      const reason = result.smokeFailed
        ? "配方冒烟验证失败（可能已过期），交 AI 复核"
        : `配方安装失败：${result.error ?? "未知"}，交 AI 复核`;
      if (result.smokeFailed) writeRecipe(cfg, { ...recipe, lastSmoke: "fail" });
      return { mode: "recipe", ok: false, needAi: true, reason, result, recipe };
    }
  }

  // 2. collector 解析命令（有则优先执行；无则内置确定性路径兜底——两者都零 LLM）
  const smoke = deriveSmokeCommands(cfg, plugin, profile, pkgName);
  // 命令安全门（issue #165 + #320）：解析命令**逐条过滤**——白名单外命令丢弃（不执行），
  // 合法子集照常直装（如「add + update」混合批不再整批连坐）；全被丢才升级 T1（reason 带丢弃明细，
  // 告知 AI 不得原样重试被拦截的命令）
  const parsedFilter = filterInstallCommands(plugin, parsed, {
    allowedDestPrefix: cfg.skillsDir,
  });
  if (parsed.length > 0 && parsedFilter.pass.length === 0) {
    return {
      mode: "parsed",
      ok: false,
      needAi: true,
      reason: `解析命令未通过直装白名单（${parsedFilter.dropped[0]?.reason ?? "未知"}）：${parsedFilter.dropped
        .map((b) => b.command.slice(0, 80))
        .join(" ; ")}。直装已拦截、未执行任何命令；复核时不得原样重试被拦截的命令`,
      recipe: null,
    };
  }
  if (parsedFilter.dropped.length > 0) {
    // 丢弃明细进操作日志：直装结果可解释（丢过什么、为什么），不静默
    appendOpLog(cfg, {
      t: new Date().toISOString(),
      op: "install",
      ok: true,
      target: plugin.id,
      msg: `[guard] 丢弃非白名单命令 ${parsedFilter.dropped.length} 条：${parsedFilter.dropped
        .map((b) => `${b.command.slice(0, 60)}（${b.reason}）`)
        .join(" ; ")}`,
    });
  }
  const useParsed = parsedFilter.pass.length > 0;
  // #538 · 内置兜底前置防呆：无解析命令时 installPackageName 退化为 plugin.name 盲装 npm，
  // 同名占位包/不存在包必败（dsh-purge 实例：npm 上 "dsh-purge" 是 stub 占位包）。cordis
  // 条目内置安装前探测 registry，确认包真实存在且非占位才走盲装，否则直接交 AI 复核。
  if (!useParsed && plugin.type !== "skill") {
    const probe = await probeNpmRegistry(installPackageName(plugin));
    if (!probe.ok) {
      return {
        mode: "builtin",
        ok: false,
        needAi: true,
        reason: `npm registry 探测：${probe.reason}——已跳过对 "${installPackageName(
          plugin,
        )}" 的盲装，交 AI 复核（AI 应读 README/发行页提取真实安装命令，而不是按包名直装）`,
      };
    }
  }
  // 内置兜底：skill → git clone <repo> <skillsDir>/<name>；cordis → dsh plugin add <pkgName>
  const result = useParsed
    ? await install(parsedFilter.pass, smoke)
    : await installPlugin(cfg, plugin, {
        targetProfile: profile,
        runner,
        force,
        onStep,
        smoke,
        signal,
      });
  const mode: RouterMode = useParsed ? "parsed" : "builtin";
  if (result.ok && !result.smokeFailed) {
    // 学习配方：实际执行的命令（解析命令 / 内置规范命令）+ 推导冒烟 → 下次零 token
    const recipe: Recipe = {
      pluginId: plugin.id,
      version: null,
      envFingerprint: envFingerprint(),
      type: plugin.type,
      commands: useParsed ? parsedFilter.pass : canonicalCommands(cfg, plugin, profile),
      smoke,
      learnedFrom: "parsed",
      verifiedAt: new Date().toISOString(),
      lastSmoke: "pass",
    };
    writeRecipe(cfg, recipe);
    return { mode, ok: true, needAi: false, result, recipe };
  }

  return {
    mode,
    ok: result.ok,
    needAi: true,
    reason: result.smokeFailed
      ? useParsed
        ? "解析命令已执行但冒烟验证失败，交 AI 复核"
        : "内置安装完成但冒烟验证失败，交 AI 复核"
      : useParsed
        ? `解析命令安装失败：${result.error ?? "未知"}，交 AI 复核`
        : `内置安装失败：${result.error ?? "未知"}，交 AI 复核`,
    result,
    recipe: null,
  };
}

/** 手动/子代理学习配方（T1 JSON verdict 落库 / 用户修正；命令不一定已验证 → lastSmoke=null） */
export function learnRecipe(
  cfg: ResolvedConfig,
  plugin: DshPlugin,
  profile: string,
  input: {
    commands: string[];
    smoke?: Recipe["smoke"];
    config?: Recipe["config"];
    learnedFrom?: Recipe["learnedFrom"];
  },
): void {
  writeRecipe(cfg, {
    pluginId: plugin.id,
    version: null,
    envFingerprint: envFingerprint(),
    type: plugin.type,
    commands: input.commands,
    smoke: input.smoke ?? deriveSmokeCommands(cfg, plugin, profile),
    config: input.config,
    learnedFrom: input.learnedFrom ?? "t1",
    verifiedAt: new Date().toISOString(),
    lastSmoke: null,
  });
}

/** T1 子代理 JSON verdict（协议输出，见 plugin/ui 的 buildInstallPrompt） */
export interface InstallVerdict {
  ok?: boolean;
  commands?: string[];
  smoke?: string[];
  fail?: string;
  configNeeded?: { what?: string; hint?: string } | null;
  recipe?: { commands?: string[]; smoke?: string[] };
}

/** 解析 T1 子代理的严格 JSON verdict：容忍 ```json 围栏与前后杂文本；无 ok 字段视为无效 */
export function parseInstallVerdict(text: string): InstallVerdict | null {
  const cleaned = text.replace(/```(?:json)?/gi, "");
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]) as Record<string, unknown>;
    if (typeof obj !== "object" || obj === null || typeof obj.ok !== "boolean") return null;
    const asStrArr = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
    const cfg = obj.config_needed as Record<string, unknown> | null | undefined;
    const rec = obj.recipe as Record<string, unknown> | null | undefined;
    return {
      ok: obj.ok,
      commands: asStrArr(obj.commands),
      smoke: asStrArr(obj.smoke),
      fail: typeof obj.fail === "string" ? obj.fail : undefined,
      configNeeded:
        cfg && typeof cfg === "object"
          ? {
              what: typeof cfg.what === "string" ? cfg.what : undefined,
              hint: typeof cfg.hint === "string" ? cfg.hint : undefined,
            }
          : null,
      recipe:
        rec && typeof rec === "object"
          ? { commands: asStrArr(rec.commands), smoke: asStrArr(rec.smoke) }
          : undefined,
    };
  } catch {
    return null;
  }
}