/**
 * 仓库特征检测：判断一个仓库是不是 DSH 插件，以及它的类型/安装方式
 *
 * 判据（按优先级，只基于根目录文件列表，零额外 API 调用）：
 * 1. 根目录有 SKILL.md            -> skill 型
 * 2. skills/ 目录含 SKILL.md      -> skill 型（技能集合仓库）
 * 3. 根目录有 dsh.profile 或 cordis.patch.yml -> cordis-plugin 型
 * 4. package.json 依赖含 cordis   -> cordis-plugin 型
 *
 * needsConfig 需要 README 内容，由调用方在抓取 README 后单独调用 detectNeedsConfig。
 */

import type { InstallMethod, PluginType } from "@dsh-market/schema";
import { fetchRepoRoot, fetchFileViaApi, type RepoContentItem } from "./github.js";

export interface Detection {
  isPlugin: boolean;
  type: PluginType | null;
  installMethod: InstallMethod | null;
  /** 根目录发现的 skill 清单（技能集合仓库用） */
  skillFiles: string[];
  /** 检测依据说明（供报告） */
  evidence: string[];
}

const SKILL_MARKER = "SKILL.md";

/** #365 · README 安装命令是否为「技能安装」形态（npx skills add / git clone 到 skills 目录）。
 *  技能仓库（根目录 SKILL.md）常附带 package.json（Vite/工具链），若依赖碰巧命中 cordis
 *  关键词，会被 #95 规则改判成 cordis-plugin——但它的真实安装方式是落到技能目录，
 *  改判会导致市场验证（profile 依赖校验）必然失败。命令形态是作者意图的最直接信号。 */
const SKILL_INSTALL_CMD_RE = /npx\s+skills\s+add|git\s+clone[^\n]*\/skills?\//i;

export function isSkillInstallCommand(commands: string[]): boolean {
  return commands.some((c) => SKILL_INSTALL_CMD_RE.test(c));
}
export const CORDIS_MARKERS = [
  "dsh.profile",
  "cordis.patch.yml",
  "dsh.profile.yml",
  "dsh-manifest.json", // DSH 声明式插件清单（name/entry/tools），新生态形态
  "dsh.plugin.json", // DSH 官方插件清单（id/main/engines/contributes），#123 dsh-reasoning-bridge 同款
];

export async function detectPlugin(
  fullName: string,
  rootItems: RepoContentItem[]
): Promise<Detection> {
  const evidence: string[] = [];
  const skillFiles: string[] = [];
  const names = new Set(rootItems.map((i) => i.name.toLowerCase()));

  // 1. 根目录 SKILL.md
  if (names.has(SKILL_MARKER.toLowerCase())) {
    evidence.push("root SKILL.md");
    skillFiles.push(SKILL_MARKER);
  }

  // 2. skills/ 目录（仅当根目录没有 SKILL.md 时探测，节省调用）
  if (skillFiles.length === 0) {
    const skillsDir = rootItems.find(
      (i) => i.type === "dir" && /^skills?$/i.test(i.name)
    );
    if (skillsDir) {
      const subItems = await fetchRepoRoot(fullName, undefined, skillsDir.path);
      const skillDocs = subItems.filter(
        (i) => i.type === "file" && i.name.toUpperCase() === "SKILL.MD"
      );
      if (skillDocs.length > 0) {
        evidence.push(`skills/ dir (${skillDocs.length} SKILL.md)`);
        skillFiles.push(...skillDocs.map((d) => d.path));
      }
    }
  }

  // 3. cordis 标记文件
  const hasCordisMarker = rootItems.some(
    (i) => i.type === "file" && CORDIS_MARKERS.includes(i.name.toLowerCase())
  );
  if (hasCordisMarker) evidence.push("cordis marker file");

  // 4. package.json 需要调用方抓取后调用 isCordisPackageJson 判定
  const hasPackageJson = names.has("package.json");
  if (hasPackageJson) evidence.push("has package.json");

  const isSkill = skillFiles.length > 0;
  const isCordis = hasCordisMarker || hasPackageJson; // package.json 需二次确认
  if (!isSkill && !isCordis) {
    return {
      isPlugin: false,
      type: null,
      installMethod: null,
      skillFiles: [],
      evidence,
    };
  }

  // SKILL.md 与 cordis 标记并存 → cordis 优先（#95 dsh-genui：npm 发布的 cordis 插件带 SKILL.md 被误判 skill）
  const type: PluginType =
    isSkill && hasCordisMarker ? "cordis-plugin" : isSkill ? "skill" : "cordis-plugin";
  const installMethod: InstallMethod = type === "skill" ? "skills-add" : "pnpm-profile";

  return { isPlugin: true, type, installMethod, skillFiles, evidence };
}

/** 子目录 bundle 探测：根目录无插件标记时，检查是否存在子目录内的插件成品
 * （仓库根目录放素材/文档/工具链，插件在子目录——如 dsh-pet/、monorepo 的 packages/plugin）
 * 候选：与仓库同名 / dsh|cordis|plugin|bundle|client 开头 + monorepo 的 packages|apps 下子目录，最多 4 个。
 * #295 · 投稿正文自述的子目录（subdirHints，如「插件本体在子目录 cyrene-balance-widget/」）优先探测——
 * 作者最清楚插件在哪，且这些名字常不含任何可启发式匹配的前缀。 */
export async function detectSubdirBundle(
  fullName: string,
  rootItems: RepoContentItem[],
  branch?: string | null,
  subdirHints: string[] = []
): Promise<{ subdir: string; evidence: string[] } | null> {
  const repoName = fullName.split("/")[1]?.toLowerCase();
  // 常见非插件目录直接跳过（素材/文档/构建目录）
  const SKIP_DIRS =
    /^(docs?|assets?|test|tests|scripts?|tools?|examples?|images?|img|public|src|lib|dist|node_modules|vendor|\.github)$/i;
  const dirs = rootItems.filter((i) => i.type === "dir" && !SKIP_DIRS.test(i.name));
  const candidates: { path: string }[] = [];
  const seen = new Set<string>();
  // #295 · 投稿自述的子目录优先（#359 放宽：支持二级路径如 plugins/mole——
  // 根级 hint 仍在根目录列表里校验；二级 hint 直接信任投稿正文 fetch 探测，
  // 404/无插件标记自然落空，噪音无害。`..` 穿越一律拒绝）
  for (const hint of subdirHints) {
    const p = hint.replace(/^\/+|\/+$/g, "");
    if (!p || p.includes("..") || /^https?:/i.test(p)) continue;
    if (seen.has(p.toLowerCase())) continue;
    const hit = p.includes("/")
      ? { path: p }
      : dirs.find((d) => d.name.toLowerCase() === p.toLowerCase());
    if (!hit) continue;
    seen.add(p.toLowerCase());
    candidates.push({ path: hit.path });
  }
  // monorepo 子目录优先（packages|apps 下的插件包，如 #52 的 packages/plugin、#91 的 packages/deepc-link）
  // 注意：apps 与 packages 可能并存（如 deepSea），全部探测——原实现 find 只取第一个曾漏掉 packages/deepc-link
  for (const mono of dirs.filter((d) => /^(packages|apps)$/i.test(d.name))) {
    const subs = await fetchRepoRoot(fullName, branch, mono.path);
    for (const s of subs.filter((x) => x.type === "dir")) {
      if (seen.has(`${mono.path}/${s.name}`.toLowerCase())) continue;
      seen.add(`${mono.path}/${s.name}`.toLowerCase());
      candidates.push({ path: `${mono.path}/${s.name}` });
    }
  }
  // 原有规则：与仓库同名 / dsh 开头 / cordis|plugin|bundle|client|web 开头
  //（web 开头如 web-plugin 也是常见插件子目录名——#111-113 UnKnownFish 系列插件都放 web-plugin/）
  for (const d of dirs) {
    const n = d.name.toLowerCase();
    if ((n === repoName || /^(dsh|cordis|plugin|bundle|client|web)/.test(n)) && !seen.has(d.path.toLowerCase())) {
      seen.add(d.path.toLowerCase());
      candidates.push({ path: d.path });
    }
  }
  for (const dir of candidates.slice(0, 8)) {
    const items = await fetchRepoRoot(fullName, branch, dir.path);
    const names = new Set(items.map((i) => i.name.toLowerCase()));
    if (names.has("package.json")) {
      const hasMarker =
        names.has("cordis.patch.yml") ||
        names.has("dsh.profile") ||
        names.has("dsh.profile.yml");
      // 无批处理文件的子目录也可命中：package.json 依赖含 DSH/cordis 关键字（如 @deepseek-ai/dsh-tools）
      let depsCordis = false;
      if (!hasMarker) {
        const f = await fetchFileViaApi(fullName, `${dir.path}/package.json`);
        depsCordis = isCordisPackageJson(f?.content ?? null);
      }
      if (hasMarker || depsCordis) {
        return {
          subdir: dir.path,
          evidence: [
            hasMarker
              ? `subdir ${dir.path}/（package.json + cordis 标记）`
              : `subdir ${dir.path}/（package.json 含 DSH 依赖）`,
          ],
        };
      }
    }
  }
  return null;
}

const CORDIS_PKG_KEYWORDS = [
  "cordis",
  "@cordisjs/plugin",
  "dsh-base",
  "@deepseek-ai/dsh-",
];

/** package.json 内容是否为 cordis 插件：
 * 1. 依赖含 cordis 关键字（标准 cordis 插件）
 * 2. 有 dsh.bundle.patch 字段（DSH Bundle 结构，如 Code2Skill：cordis.patch.yml + skills）
 * 3. 有 dsh.client 字段（纯 client 注入插件：无 host 代码，只声明 client 注入，
 *    如 dsh-read-history：dsh.client.platform + inject @deepseek-ai/dsh-client-*）
 *
 * 顶层 `dshClient` 字段**不算数**：DSH 客户端模块系统只读 `pkg.dsh.client`
 * （dsh-client-modules 的 parseDshClient），0.1.0-rc.8 / 0.1.1-rc.2 / 0.1.5-rc.1
 * 三版均已核对。只有 dshClient 的包装上去不会被加载，判定为可用插件是误报；
 * 若这类仓库同时有 dsh.bundle.patch 或 cordis 依赖，仍会由上面两条命中。 */
export function isCordisPackageJson(content: string | null): boolean {
  if (!content) return false;
  try {
    const pkg = JSON.parse(content);
    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    };
    if (Object.keys(deps).some((d) =>
      CORDIS_PKG_KEYWORDS.some((k) => d.includes(k))
    )) return true;
    // DSH Bundle：package.json 的 dsh.bundle.patch 字段声明 cordis patch 文件
    if (pkg.dsh && typeof pkg.dsh === "object" && pkg.dsh.bundle?.patch) return true;
    // 纯 client 注入插件：dsh.client 声明 client 注入（platform + inject）
    if (pkg.dsh && typeof pkg.dsh === "object" && pkg.dsh.client) return true;
    return false;
  } catch {
    return false;
  }
}

/** DSH 宿主包前缀（engines.dsh / 依赖里出现的都是这个 scope） */
const DSH_PKG_PREFIX = "@deepseek-ai/dsh";

/**
 * 能安全落库的版本范围形状（标准 semver 范围语法的保守子集，#603 重写）：
 * 按 `||` 拆分分支逐段校验——每段由若干比较子句组成（子句 = 可选运算符 + 版本 token），
 * 子句间用空格/逗号（`>=0.1 <0.2`）或连字符区间（`0.1.0 - 0.2.0`）连接。
 * 支持预发布段（`-rc.1`）与联合范围（`^0.3.0-rc.1 || ^0.4.0-rc.1`）。
 *
 * 旧版单一字符集正则要求「结尾是字母数字」且末尾字符类不含 `|` → 多段联合范围
 * 无论有无预发布都会被拒（#603：engines.dsh 被丢弃后回退 dev-dep 版本）。
 * 保持零依赖（collector 未声明 semver 依赖，CI npm ci 环境不能裸引传递包）。
 */
const VER_TOKEN = String.raw`(?:v?\d+(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|[xX*])`;
const CLAUSE_TOKEN = String.raw`(?:>=|<=|==|>|<|=|\^|~)?\s*` + VER_TOKEN;
const RANGE_BRANCH =
  CLAUSE_TOKEN + String.raw`(?:[\s,]+` + CLAUSE_TOKEN + String.raw`|\s+-\s+` + CLAUSE_TOKEN + String.raw`)*`;
const SAFE_RANGE_RE = new RegExp(
  String.raw`^` + RANGE_BRANCH + String.raw`(?:\s*\|\|\s*` + RANGE_BRANCH + String.raw`)*$`,
);

/**
 * 解析插件声明的 **DSH 宿主版本要求**（N2 · Host-aware 兼容门禁的数据来源）。
 *
 * 优先 `engines.dsh`（最明确、作者有意声明）；没有时退而看依赖里的 DSH 包约束
 * （`peerDependencies` 优先于 `devDependencies`，因为 peer 才是"我要跑在哪个宿主上"的语义）。
 *
 * 设计取舍：
 *   - **只做保守提取**，拿不准就返回 null（= 未知），绝不用猜测的版本去拦截安装；
 *   - 依赖兜底会挑**第一个** DSH 包约束，多包约束不一致时可能出现偏差 → 因此把来源一并返回，
 *     UI 只对 `engines` 来源做强提示（见 plugin/core 的 checkDshCompat）。
 */
export function extractDshEngines(
  content: string | null,
): { range: string; source: "engines" | "peer-dep" | "dev-dep" } | null {
  if (!content) return null;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return null;
  }

  const clean = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const t = v.trim();
    // 依赖兜底过滤空值、通配全部以及明显不是范围的字符串
    if (!t || t === "*" || t.startsWith("http") || t.startsWith("file:") || t.startsWith("link:")) {
      return null;
    }
    return SAFE_RANGE_RE.test(t) ? t : null;
  };

  // 1) engines.dsh（作者显式声明，最可信）
  const engines = pkg.engines as Record<string, unknown> | undefined;
  // 显式不限制宿主版本，不应被 peer/dev 的开发或兼容约束重新收窄。
  // 保持 null 的现有展示语义，但在这里终止依赖兜底。
  if (typeof engines?.dsh === "string" && engines.dsh.trim() === "*") return null;
  const fromEngines = clean(engines?.dsh);
  if (fromEngines) return { range: fromEngines, source: "engines" };

  // 2) 依赖兜底：peerDependencies → devDependencies
  for (const [field, source] of [
    ["peerDependencies", "peer-dep"],
    ["devDependencies", "dev-dep"],
  ] as const) {
    const deps = pkg[field] as Record<string, unknown> | undefined;
    if (!deps || typeof deps !== "object") continue;
    for (const key of Object.keys(deps)) {
      if (!key.startsWith(DSH_PKG_PREFIX)) continue;
      const range = clean(deps[key]);
      if (range) return { range, source };
    }
  }
  return null;
}

/** 检测 README/SKILL 内容中的"需要配置"信号（具体环境变量名） */
const CONFIG_KEY_RE =  /(?:^|[^A-Za-z])(GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY|LLM_API_KEY|API[ _-]?KEY|CLAUDE_API_KEY|AZURE_OPENAI|AWS_ACCESS_KEY|STRIPE_API_KEY|WEBHOOK_SECRET|SESSION_KEY)(?:[^A-Za-z]|$)/i;

/** 否定语境（"不需要 API key"等）——命中则先摘除，避免误报 */
const NEGATION_RE =
  /(?:不需要|无需|不用|免[^。；\n]{0,10}(?:配置|token|key)|no (?:api ?key|token|config|setup|configuration)|without (?:(?:any|an?) )?(?:api ?key|token|config)|no configuration required|zero-?config|works (?:out of the box|without))/i;

/** 子句拆分（句读 + but/however/但/但是）——否定只作用于所在子句 */
const CLAUSE_SPLIT_RE = /[。；;\n.!?！？]|\bbut\b|\bhowever\b|但是|但/i;

/** 使用/模型调用语境（区别于纯安装配置） */
const USAGE_CTX_RE =
  /(生成|对话|使用|调用|评审|模型|推理|创作|聊天|问答|chat|generat|infer|usage|model|review|prompt|completion)/i;

/** 安装语境（key 仅为安装服务时不计入使用配置） */
const INSTALL_CTX_RE = /(安装|install|setup|部署|deploy|依赖|环境变量|env(ironment)? var)/i;

function isKeyRequirement(clause: string): boolean {
  return CONFIG_KEY_RE.test(clause) && !NEGATION_RE.test(clause);
}

export function detectNeedsConfig(readmeContent: string | null): boolean {
  if (!readmeContent) return false;
  // Check clauses independently: a key-free installer must not hide a key
  // required by another feature, and negated key mentions are not requirements.
  return readmeContent.split(CLAUSE_SPLIT_RE).some(clause => isKeyRequirement(clause));
}

/**
 * 使用/运行时是否需要配置模型或 API Key（区别于安装配置，#137 第三点）：
 * - key 出现在使用/模型语境（"生成前需配置 API Key"）→ true
 * - key 语境不明（大多数插件提到 key 即指使用配置）→ true（保守，展示上宁可提示）
 * - key 仅出现在安装语境（如 GITHUB_TOKEN 仅为拉取依赖）→ false
 */
export function detectUsageNeedsConfig(readmeContent: string | null): boolean {
  if (!readmeContent) return false;
  return readmeContent.split(CLAUSE_SPLIT_RE).some(clause =>
    isKeyRequirement(clause) && (USAGE_CTX_RE.test(clause) || !INSTALL_CTX_RE.test(clause))
  );
}

/** 远程脚本执行：下载器管道进 shell / 直接表达式执行（nvm、rustup、bun 等安装方式形态） */
const REMOTE_EXEC_RE = /\|\s*(ba|z)?sh\b|\b(iex|invoke-expression)\b/i;
const DOWNLOADER_RE = /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i;
/** 全局安装：npm/pnpm -g、--global、yarn global add */
const GLOBAL_INSTALL_RE = /(^|\s)-g(\s|$)|--global\b|\bglobal\s+add\b/i;

/** 市场侧风险标记（#165 建议五）：install.commands 的粗粒度风险信号——
 *  仅供前端警示展示（知情权），不是执行拦截（拦截由插件端白名单负责，两层独立）。 */
export function detectRiskyInstall(commands: string[] | undefined): string[] {
  if (!commands || commands.length === 0) return [];
  const reasons: string[] = [];
  if (
    commands.some((c) => DOWNLOADER_RE.test(c) && REMOTE_EXEC_RE.test(c)) ||
    commands.some((c) => REMOTE_EXEC_RE.test(c) && /\b(curl|wget)\b/i.test(c))
  ) {
    reasons.push("含远程脚本下载执行（curl/wget 管道 shell）");
  }
  if (commands.some((c) => GLOBAL_INSTALL_RE.test(c))) {
    reasons.push("含全局安装（-g / --global）");
  }
  return reasons;
}

/**
 * 跨生态 skill 检测（#169 E2）：SKILL.md 是跨宿主通用格式（Claude Code 等生态同样使用），
 * 主要面向其他宿主的仓库会因此混入市场。仅作展示层标注（不评分、不拦截、不拒绝收录），
 * 让用户安装前知道"这东西可能不是为 DSH 做的"。
 *
 * 规则（在 7,333 条真实数据上校准：命中 23/128 个 skill，DSH 自述的 4 个全部豁免）：
 * 1. 仅 skill 型（cordis 插件天然 DSH 专属）
 * 2. 强 Claude 生态信号：topics 命中 或 描述/README 命中宿主特征
 * 3. 豁免：描述自述服务 DSH（\bdsh\b / deepseek harness）——DSH 专属作者几乎都会自述
 *    （ruflo 给自己打的 "dsh-plugin" topic 不参与豁免，防止反向 SEO 混入）
 */
export const CLAUDE_ECOSYSTEM_TOPICS = new Set([
  "claude-code",
  "claude-skills",
  "claude-agents",
  "anthropic",
]);

const CLAUDE_HOST_RE =
  /(claude\s?code|anthropic|claude\s+(skills|agents|desktop)|~\/\.claude\b|\.claude\/(skills|commands|agents)|claude mcp add|claude desktop)/i;
const DSH_SELF_RE = /\bdsh\b|deepseek\s?harness/i;

export function detectCrossEcosystem(input: {
  type: PluginType | null;
  description: string;
  topics: string[];
  readme: string | null;
}): { cross: boolean; hint?: string } {
  if (input.type !== "skill") return { cross: false };
  const desc = input.description ?? "";
  const topicHit = input.topics.some((t) => CLAUDE_ECOSYSTEM_TOPICS.has(t.toLowerCase()));
  // 豁免优先：描述自述服务 DSH 的一律不算跨生态（校准中 seo-toolkit / dsh-plugin-dev-skills 等）
  if (DSH_SELF_RE.test(desc)) return { cross: false };
  if (!topicHit && !CLAUDE_HOST_RE.test(desc) && !(input.readme && CLAUDE_HOST_RE.test(input.readme))) {
    return { cross: false };
  }
  return {
    cross: true,
    hint: "主要面向其他 AI 宿主（如 Claude Code），DSH 兼容性未经验证",
  };
}
