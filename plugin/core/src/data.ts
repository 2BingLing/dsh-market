/**
 * 市场数据获取：线上优先 → 本地文件兜底 → 磁盘缓存
 * 纯 Node 实现（global fetch，Node 18+）。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import type { DshPack, MarketData } from "@dsh-market/schema";
import { DEFAULT_LITE_URL, DEFAULT_REMOTE_URL, MIRROR_BASES, withMirrors } from "./config.js";
import type { ResolvedConfig } from "./config.js";

const CACHE_FILE = "plugins-cache.json";
const PACKS_CACHE_FILE = "packs-cache.json";

/**
 * 单源超时（#249 由 15s 放宽到 30s）：lite 索引 gzip 后仍有数 MB，慢速网络下
 * 15s 根本下不完；配合多源候选，单源失败快速切下一个，总量仍可控。
 */
const FETCH_TIMEOUT_MS = 30_000;

/**
 * 每个配置记住「哪个远程地址真的能用」，避免每次取数都先撞一次 404 的瘦身索引。
 * 用 WeakMap 按 cfg 实例隔离：不同数据源互不影响，测试各自新建 cfg 也天然无串扰。
 * 注意（#249）：记住的地址也可能失效（网络环境变化 / Pages 301 目标劣化），
 * fetchRemote 会在记忆地址失败时清除记忆并全量重探。
 */
const resolvedRemoteUrls = new WeakMap<ResolvedConfig, string>();

export interface MarketDataResult {
  data: MarketData;
  /** 数据来源：remote / local / cache */
  source: "remote" | "local" | "cache";
  /** 是否使用了过期缓存（fetch 失败降级 / 后台刷新中） */
  stale?: boolean;
  /** 数据 age ms */
  ageMs?: number;
}

/** 远程候选地址：记忆命中优先 → 瘦身索引（含镜像）→ 全量（含镜像）；同一地址只列一次 */
function remoteCandidates(cfg: ResolvedConfig): string[] {
  const remembered = resolvedRemoteUrls.get(cfg);
  if (remembered !== undefined) return [remembered];
  const { liteUrl, remoteUrl } = cfg;
  // #394 后续 · gz 候选优先：lite 原始文件已超 jsDelivr 20MB 限制被拒发，
  // .gz（~4.5MB）从镜像可靠拉取且传输快 5 倍。gz 只为默认 Pages 地址套发
  //（自建/自定义源由使用方自行决定是否提供 .gz）
  const liteGz = liteUrl && liteUrl !== remoteUrl ? withMirrorsGz(liteUrl) : [];
  const fullGz = withMirrorsGz(remoteUrl);
  const lite = liteUrl && liteUrl !== remoteUrl ? withMirrors(liteUrl) : [];
  return [
    ...new Set([
      ...liteGz.filter((u) => u.endsWith(".gz")),
      ...fullGz.filter((u) => u.endsWith(".gz")),
      ...lite,
      ...withMirrors(remoteUrl),
    ]),
  ];
}

/** withMirrors 的 gz 变体：为镜像候选追加 .gz 版本（自定域名/自建源只保留原样） */
function withMirrorsGz(url: string): string[] {
  if (url !== DEFAULT_REMOTE_URL && url !== DEFAULT_LITE_URL) return [url];
  const file = url.split("/").pop()!;
  return [`${url}.gz`, ...MIRROR_BASES.map((b) => `${b}/${file}.gz`), ...withMirrors(url)];
}

/**
 * 按候选顺序拉远程，返回首个成功的结果。
 * 记住命中的地址，后续调用不再重复试探（否则每次都要等 404 往返）；
 * 记忆地址失效时（#249：网络环境变化 / Pages 301 目标劣化）清除记忆、全量重探。
 */
async function fetchRemote(
  cfg: ResolvedConfig,
): Promise<{ data: MarketData; url: string } | null> {
  const first = await tryFetchCandidates(cfg, remoteCandidates(cfg));
  if (first !== null) return first;
  if (resolvedRemoteUrls.has(cfg)) {
    resolvedRemoteUrls.delete(cfg);
    return tryFetchCandidates(cfg, remoteCandidates(cfg));
  }
  return null;
}

async function tryFetchCandidates(
  cfg: ResolvedConfig,
  candidates: string[],
): Promise<{ data: MarketData; url: string } | null> {
  for (const url of candidates) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) continue;
      const data = await parseMarketBody(res);
      resolvedRemoteUrls.set(cfg, url);
      return { data, url };
    } catch {
      /* 试下一个候选 */
    }
  }
  return null;
}

/**
 * 解析市场数据响应，透明支持 gzip（#394 后续 · 分发层修复）：
 * 数据条目增长到 25k+ 后 lite 原始文件 22.6MB **超过 jsDelivr 单文件 20MB 硬限制**，
 * 国内镜像直接拒发（2026-11-20 起用户拉不到任何新数据，新收录投稿全部「看不见」）。
 * 修复 = collector 额外产出 `.json.gz`（~4.5MB），加载链优先走 gz；此处按魔数
 * （1f 8b）识别并 gunzip 后再 parse，普通 JSON 响应不受影响。
 */
async function parseMarketBody(res: Response): Promise<MarketData> {
  const buf = Buffer.from(await res.arrayBuffer());
  const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const text = isGzip ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return JSON.parse(text) as MarketData;
}

/** 拉取市场数据（远程优先，失败逐级降级：本地文件 → 磁盘缓存） */
export async function fetchMarketData(
  cfg: ResolvedConfig,
): Promise<MarketDataResult> {
  // 1. 远程（瘦身索引优先 → 全量兜底）
  const remote = await fetchRemote(cfg);
  if (remote !== null) {
    writeCache(cfg, remote.data);
    return { data: remote.data, source: "remote" };
  }

  // 2. 本地文件兜底（开发模式）
  if (cfg.localDataPath && existsSync(cfg.localDataPath)) {
    try {
      const data = JSON.parse(
        readFileSync(cfg.localDataPath, "utf8"),
      ) as MarketData;
      return { data, source: "local" };
    } catch {
      /* fall through */
    }
  }
  // 3. 磁盘缓存（允许过期，标记 stale）
  const cached = readCache(cfg);
  if (cached) {
    return {
      data: cached,
      source: "cache",
      stale: true,
      ageMs: cacheAge(cfg),
    };
  }
  throw new Error("无法获取市场数据：远程不可用且无本地缓存");
}

/**
 * 缓存优先取数（stale-while-revalidate）——面板打开走这条路径。
 *
 * 修的是「磁盘缓存写了却从不读」：`fetchMarketData` 是远程优先，缓存只在远程
 * 失败时兜底，于是每个 DSH 进程首次打开面板都要重下整份索引（实测 6–8s）。
 * 本函数改为：
 *
 *   未过期缓存 → 直接返回，**不发起网络**（数据每日更新一次，1h TTL 足够新鲜）
 *   过期缓存   → 立即返回旧数据，同时**后台刷新**（下次打开即最新，用户永不等待）
 *   无缓存     → 前台拉取（仅首次安装/清缓存后发生）
 *
 * @param cfg - 解析后的配置
 * @param opts.revalidate - 后台刷新完成后回调（用于更新调用方的内存快照）
 * @returns 取数结果，`source` 为 cache/remote/local，`stale` 表示后台正在刷新
 */
export async function loadMarketData(
  cfg: ResolvedConfig,
  opts: { revalidate?: (r: MarketDataResult) => void } = {},
): Promise<MarketDataResult> {
  const cached = readCachedData(cfg);

  if (cached !== null && !cached.stale) {
    return cached;
  }

  if (cached !== null) {
    // 有过期缓存：先用旧的，后台刷新（不 await，失败静默）
    void fetchMarketData(cfg)
      .then((fresh) => {
        opts.revalidate?.(fresh);
      })
      .catch(() => {
        /* 后台刷新失败：继续用旧缓存 */
      });
    return cached;
  }

  // 无缓存：只能前台等（首次安装或清缓存后）
  return await fetchMarketData(cfg);
}

/** 读取磁盘缓存（未过期且有效时返回） */
export function readCachedData(cfg: ResolvedConfig): MarketDataResult | null {
  const data = readCache(cfg);
  if (!data) return null;
  const ageMs = cacheAge(cfg);
  return {
    data,
    source: "cache",
    stale: ageMs > cfg.cacheTtlMs,
    ageMs,
  };
}

/**
 * 拉取整合包数据（packs.json，与 plugins.json 同目录；失败静默返回空数组）。
 * #249 · 与插件索引同待遇：多源候选（镜像兜底）+ 磁盘缓存（fresh 直接用 / 全部失败时用过期缓存），
 * 否则 packs 请求超时会拖住客户端的列表渲染（实测拖 6.3s）。
 */
export async function fetchPacksData(cfg: ResolvedConfig): Promise<DshPack[]> {
  const cached = readPacksCache(cfg);
  if (cached !== null && Date.now() - cached.at < cfg.cacheTtlMs) return cached.packs;

  // 只替换文件名而不是匹配 "plugins.json"：数据源可能是 plugins-lite.json，
  // 旧写法 replace(/plugins\.json/) 在 lite 地址上不命中 → 会去拉 plugins-lite.json 当 packs。
  // 候选 = 瘦身索引与全量的全部镜像地址（去重后实际是同一份 packs.json 的多个源）。
  const urls = [
    ...new Set(
      [...withMirrors(cfg.liteUrl), ...withMirrors(cfg.remoteUrl)].map((u) =>
        u.replace(/[^/]*$/, "packs.json"),
      ),
    ),
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) continue;
      const data = (await res.json()) as { packs?: DshPack[] };
      const packs = data.packs ?? [];
      writePacksCache(cfg, packs);
      return packs;
    } catch {
      /* 试下一个候选 */
    }
  }
  // 全部候选失败：有过期缓存就先用（总好过空数组，且不阻塞客户端渲染）
  if (cached !== null) return cached.packs;
  return [];
}

function cachePath(cfg: ResolvedConfig): string {
  return join(cfg.dataDir, CACHE_FILE);
}

function writeCache(cfg: ResolvedConfig, data: MarketData): void {
  try {
    if (!existsSync(cfg.dataDir)) mkdirSync(cfg.dataDir, { recursive: true });
    writeFileSync(cachePath(cfg), JSON.stringify(data), "utf8");
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

function readCache(cfg: ResolvedConfig): MarketData | null {
  try {
    const p = cachePath(cfg);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as MarketData;
  } catch {
    return null;
  }
}

function cacheAge(cfg: ResolvedConfig): number {
  try {
    const p = cachePath(cfg);
    if (!existsSync(p)) return Number.MAX_SAFE_INTEGER;
    return Date.now() - statSync(p).mtimeMs;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function packsCachePath(cfg: ResolvedConfig): string {
  return join(cfg.dataDir, PACKS_CACHE_FILE);
}

function writePacksCache(cfg: ResolvedConfig, packs: DshPack[]): void {
  try {
    if (!existsSync(cfg.dataDir)) mkdirSync(cfg.dataDir, { recursive: true });
    writeFileSync(packsCachePath(cfg), JSON.stringify({ at: Date.now(), packs }), "utf8");
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

function readPacksCache(cfg: ResolvedConfig): { at: number; packs: DshPack[] } | null {
  try {
    const p = packsCachePath(cfg);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { at?: number; packs?: DshPack[] };
    if (!Array.isArray(parsed.packs)) return null;
    return { at: parsed.at ?? 0, packs: parsed.packs };
  } catch {
    return null;
  }
}
