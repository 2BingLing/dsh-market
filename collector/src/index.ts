/**
 * collector 主流程（v2：并发 + 缓存）
 * 扫描 → 去重合并 → 特征检测 → 元数据+README → 实用五维评分 → 输出 data/plugins.json
 *
 * 用法：npm run collect（根目录，自动加载 .env 的 GITHUB_TOKEN）
 * 输出：data/plugins.json（市场数据）、data/report.json（统计报告）
 */

import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { DshPlugin, DshPack, MarketData } from "@dsh-market/schema";
import { toLiteMarketData } from "@dsh-market/core";
import "./env.js"; // 加载仓库根 .env（GITHUB_TOKEN）
import {
  githubFetch,
  fetchRepoRoot,
  fetchRawFile,
  fetchFileViaApi,
  GithubError,
  sleep,
  type GithubRepo,
} from "./github.js";
import { fetchAwesomeEntries } from "./sources/awesome.js";
import { scanByTopics, scanOrg } from "./sources/github-search.js";
import { fetchSubmissionRepos, fetchPackSubmissionRepos } from "./sources/issues.js";
import { mergeCorrections, type DataCorrections } from "./sources/corrections.js";
import { detectPlugin, isCordisPackageJson, isSkillInstallCommand, detectNeedsConfig, detectUsageNeedsConfig, detectRiskyInstall, detectCrossEcosystem, detectSubdirBundle, extractDshEngines, CORDIS_MARKERS } from "./detect.js";
import { computePracticalScore, computeP99Stars } from "./scoring.js";
import { cached, cacheGet, cacheSet } from "./cache.js";
import { batchProbeRepos, batchFetchFileText } from "./decay-probe.js";
import { runPool } from "./pool.js";
import { translateWithDeepSeek } from "./llm.js";
import { parseInstallCommands } from "./install-parse.js";
import { normalizeTags } from "./tag-normalize.js";
import { summarizeReadme } from "./summary.js";
import { collectPacks } from "./packs.js";
import { loadScoringReadme } from "./scoring-readme.js";

/** 检测结果缓存（增量核心：repo 未变化时复用，跳过重复检测网络调用） */
interface DetectCache {
  /** 检测规则版本——规则变更时 bump，老缓存自动失效重检（#365：SKILL 改判例外） */
  rulesRev?: number;
  pushedAt: string;
  detection: {
    isPlugin: boolean;
    type: import("@dsh-market/schema").PluginType | null;
    installMethod: import("@dsh-market/schema").InstallMethod | null;
    skillFiles: string[];
    evidence: string[];
  };
  isCordis: boolean;
  needsConfig: boolean;
  /** 使用/运行时需配置模型（旧缓存缺省 undefined，读取时按 false） */
  usageNeedsConfig?: boolean;
  readmeSummary: string | null;
  installParsed: { commands: string[]; source: string };
  hasSkillMd: boolean;
  /** 子目录 bundle 的插件子目录路径（如 dsh-pet/），null = 常规根目录插件 */
  subdir: string | null;
  /** 声明的 DSH 宿主版本要求（N2；旧缓存缺省 undefined = 未知，不迁移、靠 TTL 自然刷新） */
  dshEngines?: string | null;
  dshEnginesSource?: string;
  /** 存在性最近一次被真实核实的时间（扫描命中 / API 确认 / 批量探测）。
   *  直补回写缓存**不刷新**它——这是 D5 直补门禁的依据：超过 14 天未核实就必须重新查 existence，
   *  防止已删除仓库靠"直补→刷新 mtime→永不过期"的自续命循环永久留位。 */
  lastVerifiedAt?: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 检测规则版本：规则变更时 bump（写入 DetectCache 并使老缓存失效重检）。
 *  rev 2（#365）：SKILL.md + package.json 判 cordis 的改判规则增加例外——README
 *  安装命令是技能形态（npx skills add / git clone 到 skills 目录）时保留 skill 判定。
 *  rev 3（#394）：安装命令解析新增 release TGZ 分支 + 变量引用下载行过滤 +
 *  README 抓取失败不再清空缓存中的已解析命令——bump 使被污染的缓存失效重检。
 *  rev 4（#408）：npx @deepseek-ai/dsh plugin 归一化 + curl|bash 管道行禁录——
 *  modlens/modsearch 等抓错命令的条目随重检自动修正。
 *  rev 5（#538）：代码块围栏按行解析——README 中的 ```text 块曾使全局正则配对错位、
 *  其后所有命令块被吞（dsh-purge install.commands 丢失复发），bump 使空命令的
 *  存量条目随重检恢复（受影响的不止 dsh-purge 一个）。
 *  rev 6（#603）：extractDshEngines 范围校验改分段正则支持联合范围与预发布——
 *  `^0.3.0-rc.1 || ^0.4.0-rc.1` 曾被拒导致回退 dev-dep 版本，bump 使误判条目重检恢复。 */
const DETECT_RULES_REV = 6;
const DATA_DIR = join(__dirname, "../../data");
const CONCURRENCY = 10;
const EXCLUDED_REPOS = new Set([
  "deepseek-ai/deepseek-harness", // 官方本体，非插件
  "deepseek-ai/awesome-deepseek-harness",
]);

interface Candidate {
  repo: GithubRepo | null;
  fullName: string;
  sources: string[];
  awesomeName?: string;
  awesomeDescription?: string;
  /** 提交插件 issue 号（issue-submission 来源；收录成功后自动回复用） */
  issueNumbers?: number[];
  /** 作者自述简介（提交 issue 时提供，可选；存到 plugin.introByAuthor） */
  introByAuthor?: string;
  /** 数据修正（`[数据修正]` issue）：覆盖作者自述/中文简介等 */
  corrections?: DataCorrections;
  /** 子目录提示（#295：投稿正文自述插件所在子目录，供 detectSubdirBundle 优先探测） */
  subdirHints?: string[];
}

interface Detected {
  candidate: Candidate;
  plugin: DshPlugin;
  repo: GithubRepo;
  readmeContent: string | null;
  hasSkillMd: boolean;
}

/**
 * 应用 `[数据修正]` 的中文标签覆盖（#474）：去掉旧中文标签，保留英文 topics，
 * 再按作者给定顺序追加；在写 zhCache 前和标签归一化后各调用一次。
 */
function applyTagCorrections(detected: Detected[]): number {
  let changed = 0;
  for (const d of detected) {
    const tagsZh = d.candidate.corrections?.tagsZh;
    if (!tagsZh?.length) continue;
    const english = d.plugin.tags.filter((t) => !/[一-鿿]/.test(t));
    const next = [...new Set([...english, ...tagsZh])];
    if (next.length !== d.plugin.tags.length || next.some((t, i) => t !== d.plugin.tags[i])) {
      d.plugin.tags = next;
      changed++;
    }
  }
  return changed;
}

/** 读取上次生成的中文数据（增量：只翻译缺失的插件） */
function loadPreviousZh(): Map<string, { descriptionZh: string | null; tagsZh: string[] }> {
  try {
    const raw = readFileSync(join(DATA_DIR, "plugins.json"), "utf-8");
    const prev = JSON.parse(raw) as MarketData;
    return new Map(
      prev.plugins.map((p) => [
        p.id,
        { descriptionZh: p.descriptionZh ?? null, tagsZh: (p.tags ?? []).filter((t) => /[\u4e00-\u9fff]/.test(t)) },
      ])
    );
  } catch {
    return new Map();
  }
}

/* ===== A：持久化中文翻译缓存（跨天累积，波动回归的插件复用旧翻译，不重复翻译）===== */
import { shouldRetranslate, type ZhEntry } from "./zh-util.js";

interface ZhCache {
  updatedAt: string;
  entries: Record<string, ZhEntry>;
}
const ZH_CACHE_FILE = join(DATA_DIR, "zh-cache.json");

function loadZhCache(): Map<string, ZhEntry> {
  try {
    const raw = JSON.parse(readFileSync(ZH_CACHE_FILE, "utf-8")) as ZhCache;
    return new Map(Object.entries(raw.entries ?? {}));
  } catch {
    return new Map();
  }
}
function saveZhCache(entries: Map<string, ZhEntry>): void {
  try {
    const out: ZhCache = { updatedAt: new Date().toISOString(), entries: Object.fromEntries(entries) };
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(ZH_CACHE_FILE, JSON.stringify(out), "utf-8");
  } catch (err) {
    console.warn(`  zh-cache 保存失败: ${(err as Error).message}`);
  }
}

/* ===== B2：已收录延续性——读取上次完整插件记录（id → plugin）===== */
function loadPreviousPlugins(): Map<string, DshPlugin> {
  try {
    const raw = readFileSync(join(DATA_DIR, "plugins.json"), "utf-8");
    const prev = JSON.parse(raw) as MarketData;
    return new Map(prev.plugins.map((p) => [p.id.toLowerCase(), p]));
  } catch {
    return new Map();
  }
}

/** 从插件记录构造最小 GithubRepo（B2 检测缓存直补用：仓库未变，无需 API 即补回） */
function repoStubFromPlugin(p: DshPlugin): GithubRepo {
  return {
    id: 0, // stub：B2 直补项不依赖真实 id
    full_name: p.fullName,
    name: p.repo,
    owner: { login: p.owner },
    stargazers_count: p.stars,
    forks_count: p.forks,
    open_issues_count: p.openIssues,
    language: p.language,
    description: p.description || null,
    license: p.license ? { spdx_id: p.license } : null,
    homepage: p.homepage,
    topics: p.topics,
    pushed_at: p.pushedAt,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
    default_branch: null,
    archived: false,
    fork: false,
  };
}

async function main() {
  if (!process.env.GITHUB_TOKEN) {
    console.error("缺少 GITHUB_TOKEN 环境变量");
    process.exit(1);
  }

  console.log("=== DSH Market collector v2 ===");
  // 阶段计时：每个阶段开始时调用 stage("上一阶段名") 打印耗时
  let stageT0 = Date.now();
  const stage = (name: string) => {
    const el = Math.round((Date.now() - stageT0) / 1000);
    console.log(`  ⏱ ${name} 用时 ${el}s`);
    stageT0 = Date.now();
  };
  console.log("[1/5] 扫描数据源...");

  // 1. awesome 列表（人工策展）
  const awesomeEntries = await fetchAwesomeEntries(async (o, r, p) => {
    for (const branch of ["main", "master"]) {
      const res = await fetch(
        `https://raw.githubusercontent.com/${o}/${r}/${branch}/${p}`,
        { headers: { "User-Agent": "dsh-market-collector" }, signal: AbortSignal.timeout(20_000) }
      );
      if (res.ok) return res.text();
    }
    return null;
  });
  const awesomeByFullName = new Map(
    awesomeEntries.map((e) => [e.fullName, e])
  );
  console.log(`  awesome lists -> ${awesomeByFullName.size} entries`);

  // 2. topic 搜索 + 组织
  const topicRepos = await scanByTopics();
  const orgRepos = await scanOrg();

  // 2.5 提交插件 issue（人工提交的仓库，并入候选池走相同检测流程）
  // fullName(lower) -> issue 号列表（收录成功后用于自动回复）
  const issueRepos = await fetchSubmissionRepos();

  // 3. 合并去重
  const candidates = new Map<string, Candidate>();
  const addCandidate = (
    fullName: string,
    repo: GithubRepo | null,
    source: string,
    meta?: { name?: string; description?: string; issueNumbers?: number[]; introByAuthor?: string; corrections?: DataCorrections; subdirHints?: string[] }
  ) => {
    const key = fullName.toLowerCase();
    if (EXCLUDED_REPOS.has(key)) return;
    const existing = candidates.get(key);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (!existing.repo && repo) existing.repo = repo;
      if (meta?.issueNumbers) {
        existing.issueNumbers = [
          ...new Set([...(existing.issueNumbers ?? []), ...meta.issueNumbers]),
        ];
      }
      // issue 里的「作者自述」同样要并入：候选多由 topic 扫描先创建，
      // 此前该字段只在首次创建时写入 → 已收录插件的自述永远进不来
      if (meta?.introByAuthor && !existing.introByAuthor) {
        existing.introByAuthor = meta.introByAuthor;
      }
      // 数据修正并入：逐字段合并（后到 issue 的修正覆盖先到的，含「无」清空）
      existing.corrections = mergeCorrections(existing.corrections, meta?.corrections);
      if (meta?.subdirHints?.length) {
        existing.subdirHints = [
          ...new Set([...(existing.subdirHints ?? []), ...meta.subdirHints]),
        ];
      }
      return;
    }
    candidates.set(key, {
      repo,
      fullName,
      sources: [source],
      awesomeName: meta?.name,
      awesomeDescription: meta?.description,
      issueNumbers: meta?.issueNumbers,
      introByAuthor: meta?.introByAuthor,
      corrections: meta?.corrections,
    });
  };
  for (const fn of awesomeByFullName.keys()) {
    const e = awesomeByFullName.get(fn)!;
    addCandidate(fn, null, e.source, { name: e.name, description: e.description });
  }
  for (const r of topicRepos) addCandidate(r.full_name, r, "topic");
  for (const r of orgRepos) addCandidate(r.full_name, r, "org");
  for (const [fn, meta] of issueRepos) {
    addCandidate(fn, null, "issue-submission", {
      issueNumbers: meta.issueNumbers,
      introByAuthor: meta.introByAuthor,
      corrections: meta.corrections,
      subdirHints: meta.subdirHints,
    });
  }

  const all = [...candidates.values()];
  console.log(`  candidates: ${all.length}`);

  stage("[1/5] 扫描数据源");
  console.log("[2/5] 特征检测 + 元数据抓取（并发 10，带缓存）...");
  const detected: Detected[] = [];
  const rejected: { fullName: string; reason: string }[] = [];
  // 上次收录记录：B2 延续性 + 作者自述持久化（见下）
  const prevPlugins = loadPreviousPlugins();

  const detectOne = async (candidate: Candidate) => {
    try {
      // 投稿候选（用户显式 intent）被拒时必须留痕——静默丢弃会变成"投稿没反应"（#200 案例）：
      // 连续多轮无日志的拒绝曾让一个完全合规的投稿仓库排查无门
      const fromIssue = (candidate.sources ?? []).includes("issue-submission");
      const reject = (reason: string) => {
        rejected.push({ fullName: candidate.fullName, reason });
        if (fromIssue) console.warn(`  [issue-submission] 拒绝 ${candidate.fullName}: ${reason}`);
      };
      // repo 元数据（缓存 24h）
      let repo = candidate.repo;
      if (!repo) {
        repo = await cached<GithubRepo>("repos", candidate.fullName, () =>
          githubFetch<GithubRepo>(`/repos/${candidate.fullName}`)
        );
        if (repo.fork || repo.archived) {
          reject("fork/archived");
          return;
        }
      }

      // ===== 检测结果缓存（增量核心）：repo 未变化则复用，跳过全部检测网络调用 =====
      const DETECT_TTL = 7 * 24 * 3600_000;
      const cachedDetect = cacheGet<DetectCache>("detect", candidate.fullName, DETECT_TTL);
      let detection: Awaited<ReturnType<typeof detectPlugin>>;
      let isCordis: boolean;
      let needsConfig: boolean;
      let usageNeedsConfig: boolean;
      let readmeSummary: string | null;
      let installParsed: { commands: string[]; source: string };
      let hasSkillMd: boolean;
      let readmeContent: string | null;
      let subdir: string | null = null;
      /** DSH 宿主版本要求（N2）；未知即 null，UI 按"未知"处理 */
      let dshEngines: string | null = null;
      let dshEnginesSource: string | undefined;

      if (cachedDetect && cachedDetect.pushedAt === repo.pushed_at && cachedDetect.detection.isPlugin && cachedDetect.rulesRev === DETECT_RULES_REV) {
        // 命中：复用检测产物；评分正文缓存过期时仍需回补。
        detection = cachedDetect.detection;
        isCordis = cachedDetect.isCordis;
        needsConfig = cachedDetect.needsConfig;
        usageNeedsConfig = cachedDetect.usageNeedsConfig ?? false;
        readmeSummary = cachedDetect.readmeSummary;
        installParsed = cachedDetect.installParsed;
        hasSkillMd = cachedDetect.hasSkillMd;
        subdir = cachedDetect.subdir ?? null;
        // 旧缓存没有 dshEngines 字段 → undefined/null = 未知；等 TTL 过期或仓库有推送时自然补上
        dshEngines = cachedDetect.dshEngines ?? null;
        dshEnginesSource = cachedDetect.dshEnginesSource;
        readmeContent = await loadScoringReadme(candidate.fullName, repo.default_branch, true);
        // 摘要随回补正文刷新（摘要上限提升后，存量条目不必等 7 天检测缓存过期才变长）
        if (readmeContent !== null) readmeSummary = summarizeReadme(readmeContent);
      } else {
        // 未命中/仓库变化/缓存为 false（历史遗留误判如 #123 reasoning-bridge）：
        // false 缓存不信任（新代码 aed60b3 后不写 false 缓存）→ 完整重检覆盖
        if (cachedDetect && !cachedDetect.detection.isPlugin) {
          console.warn(`  [cache] ${candidate.fullName} 缓存为 false（历史遗留），重检覆盖`);
        }
        // 根目录文件列表（缓存 24h）。投稿候选**不走缓存**：新收录仓库若曾被瞬时 404/限流
        // 写入空列表（contents 404 → github.ts 返回 []，cached 把 [] 当有效值缓存 24h），
        // 会连续多轮静默拒绝同一投稿——投稿量小（每天个位数），实时抓取成本可忽略
        const rootItems = await cached(
          "roots",
          candidate.fullName,
          () => fetchRepoRoot(repo!.full_name, repo!.default_branch),
          fromIssue ? 0 : undefined
        );
        if (fromIssue && Array.isArray(rootItems) && rootItems.length === 0) {
          console.warn(
            `  [issue-submission] ${candidate.fullName} 根目录列表为空（仓库 404 / 空仓库 / 分支无内容）`
          );
        }

        // 特征检测（只基于文件列表）
        detection = await detectPlugin(candidate.fullName, rootItems);
        if (!detection.isPlugin) {
          // 子目录 bundle 探测：根目录无标记时，检查子目录内的插件成品（如 dsh-pet/）
          // #295 · 投稿正文自述的子目录作为优先候选传入
          const sub = await detectSubdirBundle(
            candidate.fullName,
            rootItems,
            repo!.default_branch,
            candidate.subdirHints ?? []
          );
          if (sub) {
            detection = {
              isPlugin: true,
              type: "cordis-plugin",
              installMethod: "pnpm-profile",
              skillFiles: [],
              evidence: sub.evidence,
            };
            subdir = sub.subdir;
          } else {
            reject("no plugin markers");
            return;
          }
        }

        // package.json 二次确认（子目录 bundle 时读子目录内的 package.json）
        let packageJsonContent: string | null = null;
        const pkgRel = subdir ? `${subdir}/package.json` : "package.json";
        const hasPkgJson =
          rootItems.some((i) => i.name.toLowerCase() === "package.json") || Boolean(subdir);
        if (hasPkgJson) {
          packageJsonContent = await cached<string | null>(
            "pkgjson",
            candidate.fullName + (subdir ? `:${subdir}` : ""),
            async () => {
              const f = await fetchFileViaApi(candidate.fullName, pkgRel);
              return f?.content ?? null;
            }
          );
        }
        isCordis = isCordisPackageJson(packageJsonContent);
        // 实际生效的 package.json（子目录 bundle 兜底时会换成子目录那份）——N2 的 engines 提取以它为准
        let effectivePkgJson = packageJsonContent;
        // skill 型但 package.json 声明 cordis 结构（npm 发布的 cordis 插件常附带 SKILL.md 当文档）→ 改判 cordis-plugin（#95）
        // #365 · 例外：README 安装命令是技能安装形态（npx skills add / git clone 到 skills
        // 目录）→ 作者意图是技能，保留 skill 判定不改判（huashu-design / nuwa-skill 类：
        // 技能仓库的工具链 package.json 碰巧命中 cordis 关键词，改判会让市场验证必然失败）
        if (detection.type === "skill" && isCordis) {
          const earlyReadme = await loadScoringReadme(candidate.fullName, repo!.default_branch);
          const earlyCmds = parseInstallCommands(earlyReadme).commands;
          if (isSkillInstallCommand(earlyCmds)) {
            detection = {
              ...detection,
              evidence: [...detection.evidence, "package.json cordis 但 README 安装命令为技能形态，保留 skill（#365）"],
            };
          } else {
            detection = {
              isPlugin: true,
              type: "cordis-plugin",
              installMethod: "pnpm-profile",
              skillFiles: [],
              evidence: [...detection.evidence, "package.json cordis（SKILL.md 改判）"],
            };
          }
        }
        // 根标记文件（dsh.profile / cordis.patch.yml / dsh-manifest.json / dsh.plugin.json 等）
        // 本身就是插件声明：清单/patch 在，插件就成立，跳过 package.json 二次确认
        //（#53/#123 类；#148 dsh-procguard：零依赖 cordis 插件被 "package.json not cordis" 误杀）
        const hasManifest = rootItems.some(
          (i) => CORDIS_MARKERS.includes(i.name.toLowerCase())
        );
        if (detection.type === "cordis-plugin" && !isCordis && !hasManifest) {
          // monorepo / 子目录兜底：根 package.json 是 workspace 根（非插件），插件在子目录（#52 类）
          const sub = await detectSubdirBundle(candidate.fullName, rootItems, repo!.default_branch);
          if (sub) {
            detection = {
              isPlugin: true,
              type: "cordis-plugin",
              installMethod: "pnpm-profile",
              skillFiles: [],
              evidence: sub.evidence,
            };
            subdir = sub.subdir;
            // 子目录 package.json 二次确认
            const subPkgRel = `${subdir}/package.json`;
            const subPkg = await cached<string | null>(
              "pkgjson",
              candidate.fullName + `:${subdir}`,
              async () => {
                const f = await fetchFileViaApi(candidate.fullName, subPkgRel);
                return f?.content ?? null;
              }
            );
            isCordis = isCordisPackageJson(subPkg);
            effectivePkgJson = subPkg;
            if (!isCordis) {
              reject("package.json not cordis");
              return;
            }
          } else {
            reject("package.json not cordis");
            return;
          }
        }

        // N2 · DSH 宿主版本要求：从生效的 package.json 提取（engines.dsh 优先，DSH 依赖约束兜底）。
        // 拿不准就是 null（未知）—— 绝不用猜测的版本去拦截安装
        const engines = extractDshEngines(effectivePkgJson);
        if (engines) {
          dshEngines = engines.range;
          dshEnginesSource = engines.source;
        }

        // README（缓存 24h）
        readmeContent = await loadScoringReadme(candidate.fullName, repo.default_branch);

        // skill 型：抓 SKILL.md 做摘要
        let skillMd: string | null = null;
        if (detection.skillFiles.length > 0) {
          skillMd = await cached<string | null>(
            "skills",
            `${candidate.fullName}:${detection.skillFiles[0]}`,
            () =>
              fetchRawFile(
                candidate.fullName,
                detection.skillFiles[0],
                repo!.default_branch
              )
          );
        }

        needsConfig = detectNeedsConfig(readmeContent);
        usageNeedsConfig = detectUsageNeedsConfig(readmeContent);
        readmeSummary = readmeContent
          ? summarizeReadme(readmeContent)
          : skillMd
            ? summarizeReadme(skillMd)
            : null;
        // #394 · README 抓取失败（null）≠ README 无安装命令：parseInstallCommands(null)
        // 返回空，若直接落库会**把瞬时抓取失败固化进缓存与数据并自续命**（缓存命中后
        // 每轮复用空值——dsh-purge 条目 install.commands 被清空的实测根因）。
        // 抓取失败且缓存里有非空命令 → 沿用缓存值；README 真抓到了但确实无命令 → 如实更新为空。
        const freshParsed = parseInstallCommands(readmeContent);
        const readmeFailed = readmeContent === null;
        const cachedCmds = cachedDetect?.installParsed?.commands?.length ?? 0;
        installParsed =
          readmeFailed && freshParsed.commands.length === 0 && cachedCmds > 0
            ? cachedDetect!.installParsed!
            : freshParsed;
        hasSkillMd = detection.skillFiles.length > 0;

        // 写入检测缓存（含派生产物）——仅插件命中时写；非插件（isPlugin:false）不写缓存，
        // 避免"误判无标记"被缓存固化（作者补标记后仍 stuck 7 天，#123 dsh-reasoning-bridge 教训）
        if (detection.isPlugin) {
          cacheSet<DetectCache>("detect", candidate.fullName, {
            rulesRev: DETECT_RULES_REV,
            pushedAt: repo.pushed_at,
            detection,
            isCordis,
            needsConfig,
            usageNeedsConfig,
            readmeSummary,
            installParsed,
            hasSkillMd,
            subdir,
            dshEngines,
            dshEnginesSource,
            // 本次来自实时扫描命中 = 存在性刚被核实（D5 lastVerifiedAt 的三个写入点之一）
            lastVerifiedAt: new Date().toISOString(),
          });
        }
      }

      const installCommands =
        installParsed.commands.length > 0 ? installParsed.commands : undefined;
      const installMethod = detection.installMethod!;

      // 作者自述：issue 是唯一来源，且采集只读 open issue——收录确认后 issue 会被自动关闭，
      // 因此关闭后沿用上次抓到的自述，否则自述会在次日随 issue 关闭一起消失；
      // `[数据修正]` issue 的修正（含「无」清空）拥有最高优先级
      const corr = candidate.corrections;
      let introByAuthor =
        candidate.introByAuthor ?? prevPlugins.get(candidate.fullName.toLowerCase())?.introByAuthor;
      if (corr && corr.introByAuthor !== undefined) {
        introByAuthor = corr.introByAuthor ?? undefined; // 作者自述：无 → 清空
      }
      // 中文简介/文案修正（数据修正 issue 提供时覆盖；否则 M3 阶段 DeepSeek 生成）
      let descriptionZh: string | null = null;
      if (corr?.descriptionZh) descriptionZh = corr.descriptionZh;
      // 安装命令修正（数据修正 issue 提供时覆盖 README 解析结果，#137）
      let commandSource = installParsed.source === "template" ? undefined : installParsed.source;
      if (corr?.installCommands) commandSource = "issue-correction";
      // 市场侧风险标记（#165 建议五）：数据修正命令优先（与最终展示的安装命令同源）
      const riskyReasons = detectRiskyInstall(corr?.installCommands ?? installCommands);
      // 跨生态 skill 标注（#169 E2）：纯本地正则，每轮全量重算（无网络调用，无缓存固化问题）
      const crossEco = detectCrossEcosystem({
        type: detection.type,
        description: candidate.awesomeDescription ?? repo!.description ?? "",
        topics: repo!.topics,
        readme: readmeContent,
      });

      const plugin: DshPlugin = {
        id: repo!.full_name,
        type: detection.type!,
        name: candidate.awesomeName ?? repo!.name,
        owner: repo!.owner.login,
        repo: repo!.name,
        fullName: repo!.full_name,
        stars: repo!.stargazers_count,
        forks: repo!.forks_count,
        openIssues: repo!.open_issues_count,
        language: repo!.language,
        description: candidate.awesomeDescription ?? repo!.description ?? "",
        descriptionZh, // 数据修正优先；否则 M3: DeepSeek 生成
        tags: [...repo!.topics],
        curated: false,
        homepage: repo!.homepage,
        license: repo!.license?.spdx_id ?? null,
        topics: repo!.topics,
        pushedAt: repo!.pushed_at,
        createdAt: repo!.created_at,
        updatedAt: repo!.updated_at,
        readmeSummary,
        introByAuthor,
        submissionIssue: candidate.issueNumbers?.[0],
        install: {
          method: installMethod,
          target: detection.type === "skill" ? "~/.agents/skills" : undefined,
          needsConfig,
          usageNeedsConfig,
          risky: riskyReasons.length > 0,
          riskyReasons: riskyReasons.length > 0 ? riskyReasons : undefined,
          commands: corr?.installCommands ?? installCommands,
          commandSource,
          // N2：宿主版本要求。dshEngines=null 时**不写字段**（保持"未知"语义，
          // 避免把这个键写满全量数据却不带信息量），这样 web/public/*.json 体积也不膨胀
          ...(dshEngines ? { dshEngines, dshEnginesSource } : {}),
        },
        score: undefined as unknown as DshPlugin["score"],
        sources: candidate.sources,
        lastCheckedAt: new Date().toISOString(),
        // 跨生态标注（#169 E2）：仅命中时写字段，不膨胀全量数据（与 dshEngines 同策略）
        ...(crossEco.cross ? { crossEcosystem: true, crossEcosystemHint: crossEco.hint } : {}),
      };
      detected.push({
        candidate,
        plugin,
        repo: repo!,
        readmeContent,
        hasSkillMd: detection.skillFiles.length > 0,
      });
    } catch (err) {
      const reason = `error: ${(err as Error).message.slice(0, 80)}`;
      rejected.push({ fullName: candidate.fullName, reason });
      if ((candidate.sources ?? []).includes("issue-submission")) {
        console.warn(`  [issue-submission] 失败 ${candidate.fullName}: ${reason}`);
      }
    }
  };

  await runPool(all, detectOne);

  // [retry-error] 瞬时失败候选重试：限流/网络波动被 error-reject 的不该直接放弃
  //（否则只能等下一天 cron，如 issue #32/#33/#35 被漏检）
  // 注意：刚撞完限流立刻重试会再撞限流导致每个请求退避堆叠（曾拖 35 分钟）——
  // 重试前先冷却限流窗口 + 限制重试数量，超出部分留给下次 cron 自然重试
  const errorIds = new Set(
    rejected.filter((r) => r.reason.startsWith("error")).map((r) => r.fullName.toLowerCase())
  );
  if (errorIds.size > 0) {
    const retry = all
      .filter((c) => errorIds.has(c.fullName.toLowerCase()))
      .slice(0, 60);
    console.log(`  [retry-error] ${retry.length} 个瞬时失败候选，冷却 45s 后重试（并发 10，超出留给下轮）...`);
    await sleep(45_000); // 限流窗口冷却，避免重试再撞限流
    await runPool(retry, detectOne);
    console.log(`  [retry-error] 完成，detected=${detected.length}`);
  }

  console.log(`  detected: ${detected.length}, rejected: ${rejected.length}`);

  // 去重：GitHub 仓库转移会让同一仓库从多个旧路径进入，full_name 归一化后 id 相同
  {
    const byId = new Map<string, Detected>();
    for (const d of detected) {
      const existing = byId.get(d.plugin.id);
      if (existing) {
        for (const s of d.plugin.sources) {
          if (!existing.plugin.sources.includes(s)) existing.plugin.sources.push(s);
        }
        continue;
      }
      byId.set(d.plugin.id, d);
    }
    const deduped = [...byId.values()];
    if (deduped.length !== detected.length) {
      console.log(`  dedup: ${detected.length} -> ${deduped.length} (repo transfers)`);
    }
    detected.length = 0;
    detected.push(...deduped);
  }

  // [B2] 已收录延续性：上次收录但本次未扫描到的仓库补回（防边界抖动消失；404 确认真删除才移除）
  // 直补（零 API）只对 14 天内被真实核实过存在性的条目开放（D5 门禁，见 VERIFY_INTERVAL）；
  // 缓存缺失/门禁到期的分别走 REST 逐个确认 / GraphQL 批量复核——避免对上千 miss 逐个请求撞限流（曾让 cron 从 10 分钟涨到 2 小时）
  const currentIds = new Set(detected.map((d) => d.plugin.id.toLowerCase()));
  const missing = [...prevPlugins.keys()].filter((id) => !currentIds.has(id));
  let restored = 0;
  let confirmedGone = 0;
  if (missing.length > 0) {
    const DETECT_TTL = 7 * 24 * 3600_000;
    /** D5 强制复核间隔：缓存里的存在性超过这么久没被真实核实 → 直补前必须重新查
     *  （检测数据 7 天 TTL 管的是"内容有没有变"，lastVerifiedAt 管的是"仓库还在不在"，两者独立） */
    const VERIFY_INTERVAL = 14 * 24 * 3600_000;
    const directRestore: string[] = [];
    const needVerify: string[] = [];
    const needApi: string[] = [];
    for (const id of missing) {
      const dc = cacheGet<DetectCache>("detect", id, DETECT_TTL);
      if (!dc) {
        needApi.push(id);
        continue;
      }
      // D5 门禁：直补只续命 14 天。lastVerifiedAt 只在真实核实（扫描命中/API 确认/批量探测）时写入，
      // 直补回写不刷新它 → 已删除仓库至多 14 天必被核实一次，无法再靠直补永久留位
      const lastV = dc.lastVerifiedAt ? Date.parse(dc.lastVerifiedAt) : NaN;
      if (Number.isFinite(lastV) && Date.now() - lastV < VERIFY_INTERVAL) directRestore.push(id);
      else needVerify.push(id);
    }
    /** B2 补回公共体：复用上次记录进 detected + 回写检测缓存。
     *  verified=true 表示本次经过了真实存在性核实 → 写入 lastVerifiedAt（直补传 false，不刷新时间戳）。
     *  写回缓存的原因：直补条目若不写缓存，下轮仍算"缓存缺失/过期"→ needApi 死循环
     *  （曾致每次 cron 检测 60 分钟 + 收录数不保）。 */
    const pushRestore = (id: string, prev: DshPlugin, verified: boolean, evidence: string) => {
      detected.push({
        candidate: { fullName: id, repo: null, sources: ["restore"] },
        plugin: { ...prev, lastCheckedAt: new Date().toISOString() },
        repo: repoStubFromPlugin(prev),
        readmeContent: null,
        hasSkillMd: false,
      });
      const existing = cacheGet<DetectCache>("detect", id, DETECT_TTL);
      if (existing) {
        // 强制 isPlugin: true——B2 直补的必然是已收录插件；若旧缓存是 isPlugin:false
        //（某轮误判 non-plugin），保留它会致下轮直接 reject（"no plugin markers (cached)"）把插件挤出市场
        cacheSet<DetectCache>("detect", id, {
          ...existing,
          pushedAt: prev.pushedAt,
          detection: { ...existing.detection, isPlugin: true },
          ...(verified ? { lastVerifiedAt: new Date().toISOString() } : {}),
        });
      } else {
        cacheSet<DetectCache>("detect", id, {
          pushedAt: prev.pushedAt,
          detection: {
            isPlugin: true,
            type: prev.type,
            installMethod: prev.install.method,
            skillFiles: [],
            evidence: [evidence],
          },
          isCordis: true,
          needsConfig: prev.install.needsConfig,
          usageNeedsConfig: prev.install.usageNeedsConfig,
          readmeSummary: prev.readmeSummary,
          installParsed: {
            commands: prev.install.commands ?? [],
            source: prev.install.commandSource ?? "",
          },
          hasSkillMd: prev.type === "skill",
          subdir: null,
          // N2：沿用已收录条目的宿主版本要求——不回填会把上一轮已抓到的值抹掉
          dshEngines: prev.install.dshEngines ?? null,
          dshEnginesSource: prev.install.dshEnginesSource,
          ...(verified ? { lastVerifiedAt: new Date().toISOString() } : {}),
        });
      }
      restored++;
    };
    // 1) 缓存直补（零 API）：14 天内被真实核实过的条目，直接复用上次记录
    for (const id of directRestore) {
      pushRestore(id, prevPlugins.get(id)!, false, "B2 restore 缓存回写");
    }
    if (directRestore.length > 0) console.log(`  [B2] 检测缓存直补 ${directRestore.length} 个（零 API）`);
    // 1.5) D5 强制复核（GraphQL 批量，100 个/请求，复用 decay 探测层）：
    // 门禁到期的条目重新核实存在性——已删除的在此自动移除（旧逻辑直补路径永远轮不到核实 → 僵尸条目永久留位）
    if (needVerify.length > 0) {
      console.log(`  [B2] ${needVerify.length} 个存在性超过 14 天未核实，批量复核（GraphQL）...`);
      const probe = await batchProbeRepos(needVerify, { budgetMs: 8 * 60_000 });
      let verifiedAlive = 0;
      let verifiedArchived = 0;
      let probeGone = 0;
      const fallback: string[] = [];
      for (const id of needVerify) {
        const snap = probe.map.get(id);
        if (snap === undefined) {
          // 未覆盖（批失败/限流/预算耗尽）：按原样直补保收录，下轮再复核——探测失败绝不能把条目挤掉
          fallback.push(id);
          continue;
        }
        if (snap === null) {
          confirmedGone++; // GraphQL NOT_FOUND：确认已删除 → 自动移除（D5 核心）
          probeGone++;
          continue;
        }
        if (snap.full_name && snap.full_name.toLowerCase() !== id.toLowerCase()) {
          confirmedGone++; // 改名/转移：旧名不补，新名由扫描收录走正常检测（与 REST 路径同口径）
          probeGone++;
          continue;
        }
        if (snap.fork) {
          confirmedGone++; // 与 needApi REST 路径同口径：转成 fork 内容已变，移除、等扫描重收
          probeGone++;
          continue;
        }
        // 归档 ≠ 坏：保留在市场，decay 周报继续提示，去留走数据修正通道由人决定
        if (snap.archived) verifiedArchived++;
        else verifiedAlive++;
        pushRestore(id, prevPlugins.get(id)!, true, "B2 复核存活缓存回写");
      }
      for (const id of fallback) {
        pushRestore(id, prevPlugins.get(id)!, false, "B2 restore 缓存回写");
      }
      console.log(
        `  [B2] 复核结果：存活 ${verifiedAlive + verifiedArchived}（归档保留 ${verifiedArchived}）` +
          `· 确认移除 ${probeGone} · 未覆盖回退直补 ${fallback.length}` +
          `（${probe.stats.requests} 次请求，${Math.round(probe.stats.elapsedMs / 1000)}s）`
      );
    }
    // 2) API 确认（少数）：上限 2500 个/轮，超出留待下次 cron（v2 缓存重建期需要更大恢复量；PAT 双配额已上线）
    if (needApi.length > 2500) {
      console.log(`  [B2] needApi ${needApi.length} 个超上限，本轮确认前 2500 个，其余等下轮`);
      needApi.length = 2500;
    }
    if (needApi.length > 0) {
      console.log(`  [B2] ${needApi.length} 个需 API 确认（缓存缺失）...`);
      await runPool(needApi, async (id) => {
        const prev = prevPlugins.get(id)!;
        try {
          const repo = await githubFetch<GithubRepo>(`/repos/${id}`);
          if (repo.fork || repo.archived) {
            confirmedGone++;
            return;
          }
          // 改名/转移（full_name 变化）：旧名不补，新名由扫描收录走正常检测
          if (repo.full_name.toLowerCase() !== id.toLowerCase()) {
            confirmedGone++;
            return;
          }
          // pushedAt 与上次一致（仓库没变）→ 复用上次记录 + 更新元数据
          if (repo.pushed_at === prev.pushedAt) {
            detected.push({
              candidate: { fullName: id, repo, sources: ["restore"] },
              plugin: {
                ...prev,
                stars: repo.stargazers_count,
                forks: repo.forks_count,
                openIssues: repo.open_issues_count,
                language: repo.language,
                pushedAt: repo.pushed_at,
                createdAt: repo.created_at,
                updatedAt: repo.updated_at,
                homepage: repo.homepage ?? prev.homepage,
                lastCheckedAt: new Date().toISOString(),
              },
              repo,
              readmeContent: null,
              hasSkillMd: false,
            });
            restored++;
            // 写回缓存：确认成功的不写缓存会"下次又 needApi → 2500 截断 → 永远等下次"（用户发现的循环）
            cacheSet<DetectCache>("detect", id, {
              pushedAt: prev.pushedAt,
              detection: {
                isPlugin: true,
                type: prev.type,
                installMethod: prev.install.method,
                skillFiles: [],
                evidence: ["B2 API 确认缓存回写"],
              },
              isCordis: true,
              needsConfig: prev.install.needsConfig,
              usageNeedsConfig: prev.install.usageNeedsConfig,
              readmeSummary: prev.readmeSummary,
              installParsed: {
                commands: prev.install.commands ?? [],
                source: prev.install.commandSource ?? "",
              },
              hasSkillMd: prev.type === "skill",
              subdir: null,
              // N2：同上，沿用已收录条目的宿主版本要求
              dshEngines: prev.install.dshEngines ?? null,
              dshEnginesSource: prev.install.dshEnginesSource,
              // REST 逐个确认 = 存在性刚被核实（D5 lastVerifiedAt 写入点之二；之三在扫描命中处）
              lastVerifiedAt: new Date().toISOString(),
            });
          }
          // pushedAt 变了：等下次扫描进池正常重检测，本次不补
        } catch (err) {
          if (err instanceof GithubError && err.status === 404) confirmedGone++; // 仓库确已删除
        }
      });
    }
    console.log(`  [B2] 补回 ${restored}，确认移除 ${confirmedGone}（其余等下次扫描）`);
  }

  stage("[2/5] 特征检测");
  console.log("[3/5] 实用五维评分...");
  const p99 = computeP99Stars(detected.map((d) => d.repo.stargazers_count));
  for (const d of detected) {
    // B2 补回项：事故期被零分冻结的条目（practical===0 但有摘要）做 README 回补重评分（#153 残留）；
    // 其余补回项维持上次评分。回补失败维持旧评分，下轮再试。
    if (d.candidate.sources.includes("restore")) {
      const frozenZero = d.plugin.score?.breakdown?.practical === 0 && d.plugin.readmeSummary;
      if (!frozenZero) continue;
      try {
        const content = await loadScoringReadme(
          d.plugin.fullName,
          d.repo?.default_branch ?? null,
          false
        );
        if (content === null) continue;
        d.plugin.score = computePracticalScore(
          {
            stars: d.plugin.stars,
            forks: d.plugin.forks,
            openIssues: d.plugin.openIssues,
            pushedAt: d.plugin.pushedAt,
            hasDescription: Boolean(d.plugin.description),
            hasLicense: Boolean(d.plugin.license),
            hasHomepage: Boolean(d.plugin.homepage),
            topics: d.plugin.topics,
            readmeContent: content,
            hasSkillMd: d.plugin.type === "skill",
            needsConfig: d.plugin.install.needsConfig,
            usageNeedsConfig: d.plugin.install.usageNeedsConfig ?? false,
          },
          p99
        );
      } catch {
        /* 回补失败维持旧评分 */
      }
      continue;
    }
    d.plugin.score = computePracticalScore(
      {
        stars: d.repo.stargazers_count,
        forks: d.repo.forks_count,
        openIssues: d.repo.open_issues_count,
        pushedAt: d.repo.pushed_at,
        hasDescription: Boolean(d.repo.description),
        hasLicense: Boolean(d.repo.license),
        hasHomepage: Boolean(d.repo.homepage),
        topics: d.repo.topics,
        readmeContent: d.readmeContent,
        hasSkillMd: d.hasSkillMd,
        needsConfig: d.plugin.install.needsConfig,
        usageNeedsConfig: d.plugin.install.usageNeedsConfig ?? false,
      },
      p99
    );
  }
  console.log(`  p99 stars = ${p99}`);

  stage("[3/5] 实用五维评分");
  console.log("[3.5/5] 中文化（DeepSeek 增量翻译）...");
  const prevZh = loadPreviousZh();
  // A：持久化翻译缓存——跨天累积；首次/缺 cache 时从上次 plugins.json 播种
  const zhCache = loadZhCache();
  for (const [id, v] of prevZh) {
    if (!zhCache.has(id) && v.descriptionZh) {
      zhCache.set(id, { descriptionZh: v.descriptionZh, tagsZh: v.tagsZh });
    }
  }
  let translated = 0;
  let skipped = 0;
  let retranslated = 0;
  const apiKey = process.env.DEEPSEEK_API_KEY;
  const baseURL = process.env.DEEPSEEK_API_BASE ?? "https://api.deepseek.com";
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  const thinkingLevel = process.env.DEEPSEEK_THINKING_LEVEL ?? undefined;

  if (apiKey) {
    // 已知标签清单（约束新翻译优先复用，抑制同义异名）：从已收录插件聚合细分中文标签 top 40
    const knownTags = [
      ...new Set(
        detected
          .filter((d) => d.plugin.descriptionZh) // 已翻译的（含复用）
          .flatMap((d) => d.plugin.tags.filter((t) => /[\u4e00-\u9fff]/.test(t)))
      ),
    ].slice(0, 40);

    const pending = detected.filter((d) => {
      if (d.plugin.descriptionZh) return false; // 本次已有
      const cached = zhCache.get(d.plugin.id);
      if (cached?.descriptionZh) {
        // 第三步「变化量触发」：README 摘要与上次翻译时相比实质大改 → 重翻（让简介不过时）
        if (shouldRetranslate(d.plugin.readmeSummary, cached.summaryKey)) {
          retranslated++;
          return true;
        }
        // 未大改 → 复用历史翻译（含波动回归的插件——A 缓存跨天，不再被当新仓库重翻）
        d.plugin.descriptionZh = cached.descriptionZh;
        for (const t of cached.tagsZh) {
          if (!d.plugin.tags.includes(t)) d.plugin.tags.push(t);
        }
        skipped++;
        return false;
      }
      return true;
    });
    console.log(
      `  pending translate: ${pending.length}（其中大改重翻 ${retranslated}），reused: ${skipped}`
    );

    await runPool(
      pending,
      async (d) => {
        const result = await translateWithDeepSeek(
          {
            name: d.plugin.name,
            description: d.plugin.description,
            readmeSummary: d.plugin.readmeSummary,
            topics: d.plugin.topics,
            knownTags,
          },
          { apiKey, baseURL, model, thinkingLevel }
        );
        if (result) {
          d.plugin.descriptionZh = result.descriptionZh;
          for (const t of result.tagsZh) {
            if (!d.plugin.tags.includes(t)) d.plugin.tags.push(t);
          }
          translated++;
          console.log(`    ✓ ${d.plugin.id} -> ${result.descriptionZh.slice(0, 40)}`);
        }
      },
      5 // LLM 并发保守
    );
    console.log(`  translated: ${translated}, failed: ${pending.length - translated}`);
    // 数据修正：先覆盖中文标签，保证下面写回的 zhCache 也是修正后的 tagsZh
    applyTagCorrections(detected);
    // A：把本次全部中文简介写回持久化缓存（新翻译 + 复用 + 播种）+ 摘要指纹，跨天累积
    for (const d of detected) {
      if (d.plugin.descriptionZh) {
        const prev = zhCache.get(d.plugin.id);
        zhCache.set(d.plugin.id, {
          descriptionZh: d.plugin.descriptionZh,
          tagsZh: d.plugin.tags.filter((t) => /[\u4e00-\u9fff]/.test(t)),
          summaryKey: d.plugin.readmeSummary ?? prev?.summaryKey,
        });
      }
    }
    saveZhCache(zhCache);
  } else {
    console.log("  未配置 DEEPSEEK_API_KEY，跳过中文化（仅保留英文）");
    applyTagCorrections(detected);
  }

  stage("[3.5/5] 中文化");
  console.log("[3.6/5] 标签归一化（合并同义词 + 移除宽泛标签）...");
  if (apiKey) {
    // 读取历史 alias（持久化复用，避免 LLM 输出波动导致合并丢失）
    let prevAlias: Record<string, string> = {};
    try {
      prevAlias = JSON.parse(readFileSync(join(DATA_DIR, "tag-alias.json"), "utf-8")).alias ?? {};
    } catch {
      prevAlias = {};
    }
    // 1) 先应用历史 alias
    const allPlugins = detected.map((d) => d.plugin);
    let histMerged = 0;
    for (const p of allPlugins) {
      const next: string[] = [];
      for (const t of p.tags) {
        const target = prevAlias[t];
        if (target && target !== t) {
          histMerged++;
          if (!next.includes(target)) next.push(target);
        } else {
          next.push(t);
        }
      }
      p.tags = next;
    }
    // 2) 再跑 LLM 归一化（针对剩余标签，含宽泛移除；归一化用独立模型配置，默认保持 v4-flash）
    const normModel = process.env.DEEPSEEK_NORM_MODEL ?? "deepseek-v4-flash";
    const norm = await normalizeTags(allPlugins, { apiKey, baseURL, model: normModel });
    const aliasEntries = Object.entries(norm.alias);
    console.log(
      `  历史 alias 应用 ${histMerged} 处 · 新 LLM 合并 ${aliasEntries.length} 组（${norm.mergedCount} 处）· 移除宽泛标签 ${norm.removedGeneric} 处`
    );
    // 3) 持久化合并后的 alias
    const mergedAlias = { ...prevAlias, ...norm.alias };
    writeFileSync(
      join(DATA_DIR, "tag-alias.json"),
      JSON.stringify({ updatedAt: new Date().toISOString(), alias: mergedAlias }, null, 2),
      "utf-8"
    );
  } else {
    console.log("  跳过（无 API key）");
  }

  // 标签归一化可能合并/改写过修正标签，最终输出前再覆盖一次（#474）
  const tagFixCount = applyTagCorrections(detected);
  if (tagFixCount > 0) console.log(`  数据修正标签：${tagFixCount} 个插件`);

  stage("[3.6/5] 标签归一化");
  console.log("[3.7/5] 整合包收集...");
  // 产品决策（2026-08-16）：生态尚无标准协议与工具，自动扫描暂缓。
  // 基础设施（schema v2 / Web 分区 / 插件端 Tab / 提交 issue 通道）已就绪，
  // 设环境变量 DSH_PACK_SCAN=1 启用扫描（协议 dsh.pack.json 与 dsh-bundler 落地后默认开启）。
  const packs: DshPack[] =
    process.env.DSH_PACK_SCAN === "1"
      ? await (async () => {
          const packIssueRepos = await fetchPackSubmissionRepos();
          return collectPacks(
            detected.map((d) => ({ id: d.plugin.id, fullName: d.plugin.fullName })),
            p99,
            [...packIssueRepos.keys()]
          );
        })()
      : [];
  if (process.env.DSH_PACK_SCAN === "1") {
    console.log(`  整合包扫描已启用：${packs.length} 个`);
  } else {
    console.log("  整合包扫描暂缓（设 DSH_PACK_SCAN=1 启用；收到人工提交时见 data/packs.json 手工通道）");
  }
  // 整合包中文化（增量：复用上次结果，packs 少直接顺序翻译）
  if (apiKey && packs.length > 0) {
    let prevPacks: DshPack[] = [];
    try {
      prevPacks = JSON.parse(readFileSync(join(DATA_DIR, "packs.json"), "utf-8")).packs ?? [];
    } catch {
      prevPacks = [];
    }
    const prevZh = new Map(prevPacks.map((p) => [p.id, p.descriptionZh]));
    const knownPackTags = [
      ...new Set(packs.flatMap((p) => p.tags.filter((t) => /[\u4e00-\u9fff]/.test(t)))),
    ].slice(0, 30);
    let translated = 0;
    for (const pack of packs) {
      const prev = prevZh.get(pack.id);
      if (prev) {
        pack.descriptionZh = prev;
        continue;
      }
      const result = await translateWithDeepSeek(
        {
          name: pack.name,
          description: pack.description,
          readmeSummary: pack.readmeSummary,
          topics: pack.tags,
          knownTags: knownPackTags,
        },
        { apiKey, baseURL, model, thinkingLevel }
      );
      if (result) {
        pack.descriptionZh = result.descriptionZh;
        for (const t of result.tagsZh) {
          if (!pack.tags.includes(t)) pack.tags.push(t);
        }
        translated++;
        console.log(`    ✓ pack ${pack.id} -> ${result.descriptionZh.slice(0, 40)}`);
      }
    }
    console.log(`  packs translated: ${translated}`);
  }

  stage("[3.7/5] 整合包收集");
  console.log("[4/5] 生成数据文件...");

  // #394 后续 · decay 移除清单（ Gone 条目公示一周后由 decay 周报产出）：
  // data/decay-removed.json 只收 kind==='gone'（仓库已 404 实锤——任何渠道都无法
  // 重新抓到内容），renamed/archived/forked/dormant 一律不动（可能仍可用，公示人工）。
  // 「公示一周」保障：decay 周报本周发现 gone 只公示，下周一确认仍 gone 且已公示
  // 才写入此清单——误删保护见 scripts/decay-report-issue.mjs。
  let decayRemovedIds = new Set<string>();
  try {
    const decayFile = readFileSync(join(DATA_DIR, "decay-removed.json"), "utf-8");
    const decayList = JSON.parse(decayFile) as { removed?: { fullName?: string; kind?: string }[] };
    for (const r of decayList.removed ?? []) {
      if (r.kind === "gone" && r.fullName) decayRemovedIds.add(r.fullName.toLowerCase());
    }
    if (decayRemovedIds.size > 0) {
      console.log(`  decay-removed: 跳过 ${decayRemovedIds.size} 个已消失仓库（公示满一周）`);
    }
  } catch {
    /* 无清单 = 无移除 */
  }

  // 迁移去重（#497/#509）：decay 周报发现的 renamed 条目（GitHub 301 跟随后的 full_name 实锤），
  // 若其新路径已在本轮收录集合中，则旧条目是纯重复 → 立即移除，不等 14 天 B2 存在性复核门禁
  //（门禁内走缓存直补零 API、感知不到改名，旧条目会残留到复核到期——QuoteMem 旧条目滞后一周+）。
  // 条件缺一不删：新路径未收录（扫描通道滞后）时保留旧条目，下轮 decay 再发现、下轮 collect 再判。
  let renamedDupIds = new Set<string>();
  try {
    const renamedFile = readFileSync(join(DATA_DIR, "decay-renamed.json"), "utf-8");
    const renamedList = JSON.parse(renamedFile) as { renamed?: { fullName?: string; newName?: string }[] };
    const aliveIds = new Set(detected.map((d) => d.plugin.id.toLowerCase()));
    for (const r of renamedList.renamed ?? []) {
      if (r.fullName && r.newName && aliveIds.has(r.newName.toLowerCase())) {
        renamedDupIds.add(r.fullName.toLowerCase());
      }
    }
    if (renamedDupIds.size > 0) {
      console.log(
        `  迁移去重: ${renamedDupIds.size} 个旧路径条目（301 迁移且新路径已收录）→ 移除: ` +
          [...renamedDupIds].join(", ")
      );
    }
  } catch {
    /* 无迁移映射 = 无去重 */
  }

  const detectedFinal =
    decayRemovedIds.size > 0 || renamedDupIds.size > 0
      ? detected.filter(
          (d) =>
            !decayRemovedIds.has(d.plugin.id.toLowerCase()) &&
            !renamedDupIds.has(d.plugin.id.toLowerCase()),
        )
      : detected;
  if (detected.length !== detectedFinal.length) {
    console.log(`  decay/迁移过滤：${detected.length - detectedFinal.length} 条不写入本轮数据`);
  }

  // #603 · rulesRev 升级后的存量 dshEngines 刷新（修 B2 直补绕过 rulesRev 的盲区）：
  // B2 pushRestore 直接 `{ ...prev, lastCheckedAt: now }` 复用上一轮记录——上一轮 2.6 万个
  // 条目由 B2 补回、bump rulesRev 完全刷不到它们（本轮实测 SwarmBeat 因此仍是旧值）。
  // 对所有 dshEnginesSource !== "engines"（非显式声明来源）且 detect 缓存 rev 过期的条目，
  // GraphQL 批量拉 package.json（100/批，不撞 REST 配额）按新规则重提取，并回写缓存 rev
  //（source 已是 "engines" 的条目值来自显式声明、不会因解析规则变化而失效，跳过省配额）。
  try {
    const DETECT_TTL = 7 * 24 * 3600_000;
    const stale = detectedFinal.filter((d) => {
      if (d.plugin.type === "skill") return false;
      if (d.plugin.install.dshEnginesSource === "engines") return false;
      const dc = cacheGet<DetectCache>("detect", d.plugin.fullName, DETECT_TTL);
      return !dc || (dc.rulesRev ?? 0) < DETECT_RULES_REV;
    });
    if (stale.length > 0) {
      console.log(`  [N2刷新] 规则版本升级后待重提取 dshEngines 的存量条目: ${stale.length}`);
      const res = await batchFetchFileText(
        stale.map((d) => d.plugin.fullName),
        "package.json",
        { budgetMs: 6 * 60_000, token: process.env.GITHUB_TOKEN },
      );
      let updated = 0;
      for (const d of stale) {
        const text = res.map.get(d.plugin.fullName.toLowerCase());
        if (!text) continue; // 未覆盖（限流/预算/无 package.json）→ 保持原样，下轮再刷
        const e = extractDshEngines(text);
        if (e) {
          d.plugin.install.dshEngines = e.range;
          d.plugin.install.dshEnginesSource = e.source;
        } else {
          delete d.plugin.install.dshEngines;
          delete d.plugin.install.dshEnginesSource;
        }
        updated++;
        const dc = cacheGet<DetectCache>("detect", d.plugin.fullName, DETECT_TTL);
        if (dc) {
          cacheSet<DetectCache>("detect", d.plugin.fullName, {
            ...dc,
            rulesRev: DETECT_RULES_REV,
            dshEngines: e?.range ?? null,
            dshEnginesSource: e?.source,
          });
        }
      }
      console.log(
        `  [N2刷新] 完成：更新 ${updated}/${stale.length} 条（${res.stats.requests} 次请求，${Math.round(res.stats.elapsedMs / 1000)}s` +
          `${res.stats.budgetExceeded ? "，预算耗尽提前止" : ""}${res.stats.rateLimited ? "，限流提前止" : ""}）`,
      );
    }
  } catch (err) {
    console.warn(`  [N2刷新] 失败（不阻断主流程，保留原值）: ${(err as Error).message}`);
  }

  const market: MarketData = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    plugins: detectedFinal.map((d) => d.plugin),
    packs,
  };
  mkdirSync(DATA_DIR, { recursive: true });
  // 紧凑格式入库（#GH001）：2 空格缩进版已涨破 GitHub 单文件 100MB 硬限制
  //（2026-12-13 push 被 pre-receive 拒绝，当日 collect 数据丢失）。JSON.parse 无感，
  // 消费方走 Pages/jsDelivr 的都是本文件副本或 gz，diff 每日全量变化无阅读价值。
  writeFileSync(join(DATA_DIR, "plugins.json"), JSON.stringify(market), "utf-8");
  // full 的 gz 兜底（~18MB < 20MB），供需要全量数据的消费方走镜像
  writeFileSync(join(DATA_DIR, "plugins.json.gz"), gzipSync(Buffer.from(JSON.stringify(market), "utf-8")), "utf-8");
  // 瘦身索引：插件端只需要一部分字段，全量索引 gzip 已 ~2.8 MB，插件端每个进程首次
  // 打开面板都要拉一遍（实测 6-8s）。这里额外产出一份裁剪版供插件端优先使用
  // （缺字段判据与安全网见 plugin/core/src/lite.ts）。Web 端仍读全量 plugins.json。
  const lite = toLiteMarketData(market);
  writeFileSync(join(DATA_DIR, "plugins-lite.json"), JSON.stringify(lite), "utf-8");
  // #394 后续 · gzip 版：lite 已超 jsDelivr 单文件 20MB 限制（2026-11-20 起镜像拒发，
  //  用户拉不到新数据）。gz ~4.5MB 优先候选，插件端 data.ts 按魔数透明解压。
  writeFileSync(join(DATA_DIR, "plugins-lite.json.gz"), gzipSync(Buffer.from(JSON.stringify(lite), "utf-8")), "utf-8");
  console.log(
    `  plugins-lite.json: ${lite.plugins.length} plugins` +
      `（${(JSON.stringify(lite).length / 1048576).toFixed(2)} MB vs 全量 ${(JSON.stringify(market).length / 1048576).toFixed(2)} MB）`
  );

  // ── Web 专用精简版（#「网页端首开十几秒」）：App.tsx 此前 fetch 全量 plugins.json
  //（93MB 原始 / ~18MB gzip），国内直连 Pages 传输就是十几秒。裁掉 web 零访问字段
  //（topics/repo/owner/language/forks/openIssues/submittedTo/lastCheckedAt）+
  // readmeSummary 截 400 字（DetailView 本就按截断渲染，尾部 "…" 语义保留）+
  // score.explanation 只对评分最高的 1 条保留（ScoringGuide 样例只取 top1，其余
  // 25k 条的 explanation 纯属负载）。产 .gz 供 jsDelivr 镜像分发。
  const WEB_SUMMARY_CAP = 400;
  const topScored = [...market.plugins].sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0))[0];
  const topScoredId = topScored?.id;
  const webLite = {
    schemaVersion: market.schemaVersion,
    generatedAt: market.generatedAt,
    plugins: market.plugins.map((p) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(p)) {
        if (
          k === "topics" ||
          k === "repo" ||
          k === "owner" ||
          k === "language" ||
          k === "forks" ||
          k === "openIssues" ||
          k === "submittedTo" ||
          k === "lastCheckedAt"
        ) {
          continue;
        }
        // 方案一 · 列表/详情拆分：readmeSummary 占原始数据近一半且列表卡片不用——
        // 完全裁掉，详情页按需拉 data/plugins/<owner>/<repo>.json（<15KB 单条）
        if (k === "readmeSummary") continue;
        if (k === "score" && v && typeof v === "object" && p.id !== topScoredId) {
          const { explanation: _explanation, ...rest } = v as Record<string, unknown>;
          out[k] = rest;
          continue;
        }
        out[k] = v;
      }
      return out;
    }),
    packs: market.packs,
  };
  const webLiteJson = JSON.stringify(webLite);
  writeFileSync(join(DATA_DIR, "plugins-lite-web.json"), webLiteJson, "utf-8");
  writeFileSync(join(DATA_DIR, "plugins-lite-web.json.gz"), gzipSync(Buffer.from(webLiteJson, "utf-8")), "utf-8");
  console.log(
    `  plugins-lite-web.json: ${webLite.plugins.length} plugins` +
      `（${(webLiteJson.length / 1048576).toFixed(2)} MB vs 全量 ${(JSON.stringify(market).length / 1048576).toFixed(2)} MB）`
  );

  // ── 详情单条文件（方案一 · 列表/详情拆分）：列表数据已裁 readmeSummary 等详情字段，
  // 详情页按需拉 data/plugins/<owner>/<repo>.json（全字段单条，<15KB）。
  // 未变化的文件不产生新提交（git add 后内容相同的 blob 无 diff），避免 25k 文件
  // 每日全量重写撑爆仓库；首次生成约 +200MB 工作树（pack 后 ~60MB），一次成本。
  const detailDir = join(DATA_DIR, "plugins");
  mkdirSync(detailDir, { recursive: true });
  let detailWritten = 0;
  for (const p of market.plugins) {
    if (!p.id.includes("/")) continue;
    const [owner, repo] = p.id.split("/");
    const dir = join(detailDir, owner);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${repo}.json`), JSON.stringify(p), "utf-8");
    detailWritten++;
  }
  console.log(`  详情单条文件: ${detailWritten} 个 → data/plugins/<owner>/<repo>.json`);
  // 独立 packs 数据文件（Web 单独加载，schemaVersion 1）：
  // 扫描关闭时不覆盖——data/packs.json 由人工通道（scripts/pack-add.ts）维护，
  // 每日管道只负责把已提交的文件同步到 web/public 并部署。
  if (process.env.DSH_PACK_SCAN === "1") {
    writeFileSync(
      join(DATA_DIR, "packs.json"),
      JSON.stringify({ schemaVersion: 1, generatedAt: market.generatedAt, packs }, null, 2),
      "utf-8"
    );
  } else {
    console.log("  保留人工 data/packs.json（扫描关闭，不覆盖人工收录的整合包）");
  }
  writeFileSync(
    join(DATA_DIR, "report.json"),
    JSON.stringify(
      {
        generatedAt: market.generatedAt,
        total: market.plugins.length,
        byType: market.plugins.reduce<Record<string, number>>((acc, p) => {
          acc[p.type] = (acc[p.type] ?? 0) + 1;
          return acc;
        }, {}),
        bySource: Object.entries(
          market.plugins.reduce<Record<string, number>>((acc, p) => {
            for (const s of p.sources) acc[s] = (acc[s] ?? 0) + 1;
            return acc;
          }, {})
        ),
        packs: packs.map((p) => ({
          id: p.id,
          entries: p.entryStats.total,
          ok: p.entryStats.ok,
          inMarket: p.entryStats.inMarket,
          score: p.score.total,
        })),
        p99Stars: p99,
        top10: [...market.plugins]
          .sort((a, b) => b.score.total - a.score.total)
          .slice(0, 10)
          .map((p) => ({
            id: p.id,
            score: p.score.total,
            stars: p.stars,
            explanation: p.score.explanation,
          })),
        rejectedCount: rejected.length,
        rejected: rejected.slice(0, 30),
      },
      null,
      2
    ),
    "utf-8"
  );

  // 提交插件 issue 自动回复清单：收录成功的 issue-submission 来源插件
  // workflow 的回复步骤读取本文件，对每个 issue 评论"已收录"并关闭
  const issueReplies = detected
    .filter((d) => d.candidate.issueNumbers?.length)
    .map((d) => ({
      issueNumbers: d.candidate.issueNumbers!,
      fullName: d.plugin.fullName,
      type: d.plugin.type,
      stars: d.plugin.stars,
      score: d.plugin.score?.total ?? null,
    }));
  if (issueReplies.length > 0) {
    writeFileSync(
      join(DATA_DIR, "issue-replies.json"),
      JSON.stringify({ generatedAt: market.generatedAt, replies: issueReplies }, null, 2),
      "utf-8"
    );
    console.log(`  issue-replies: ${issueReplies.length} 条（待 workflow 自动回复）`);
  } else {
    console.log("  issue-replies: 无（无待回复的 issue 收录）");
  }

  stage("[4/5] 生成数据文件");
  console.log("[5/5] 完成");
  const totalEl = Math.round((Date.now() - stageT0) / 1000);
  console.log(`  ⏱ 管道总用时 ${totalEl}s`);
  const top5 = [...market.plugins]
    .sort((a, b) => b.score.total - a.score.total)
    .slice(0, 5)
    .map((p) => `${p.id}(${p.score.total})`)
    .join(", ");
  console.log(`  plugins.json: ${market.plugins.length} plugins`);
  // N2 · 宿主版本要求覆盖率（可观测性）：这个字段是**增量补全**的——
  // 只在"仓库有推送"或"检测缓存 7 天 TTL 过期"的条目上写入，不做全量回填。
  // 日志把覆盖率打出来，才能一眼看出它有没有在爬升（否则又是一个"以为在跑其实没跑"的静默失败）。
  const withEngines = market.plugins.filter((p) => p.install?.dshEngines).length;
  const bySource = market.plugins.reduce<Record<string, number>>((acc, p) => {
    const s = p.install?.dshEnginesSource;
    if (s) acc[s] = (acc[s] ?? 0) + 1;
    return acc;
  }, {});
  const pct = market.plugins.length ? ((withEngines / market.plugins.length) * 100).toFixed(1) : "0.0";
  console.log(
    `  dshEngines 覆盖: ${withEngines}/${market.plugins.length} (${pct}%)` +
      (Object.keys(bySource).length ? ` · 来源 ${JSON.stringify(bySource)}` : ""),
  );
  console.log(`  top5: ${top5}`);
}

main().catch((err) => {
  console.error("collector failed:", err);
  process.exit(1);
});
