/**
 * DSH Market 主应用
 * 视图：home（推荐分区 + 全部插件）/ detail / guide（评分体系）/ quiz（冷启动问卷）
 * 筛选：搜索 + 标签多选 AND + 类型/分数段/配置/星星多维筛选
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Fuse from "fuse.js";
import type { DshPlugin, DshPack, MarketData } from "@dsh-market/schema";
import PluginCard from "./components/PluginCard";
import PackCard from "./components/PackCard";
import PackDetailView from "./components/PackDetailView";
import DetailView from "./components/DetailView";
import ScoringGuide from "./components/ScoringGuide";
import QuizView from "./components/QuizView";
import TagPanel from "./components/TagPanel";
import FilterBar, { type ScoreRange, type StarRange, type ConfigFilter, type TypeFilter } from "./components/FilterBar";
import Logo from "./components/Logo";
import { matchesTags } from "./lib/tags";
import { searchWithZhIntent } from "./lib/zh-search";
import { buildZhFacets } from "./lib/zh-taxonomy";
import {
  pluginDetailUrl,
  packDetailUrl,
  guideUrl,
  parseDeepLink,
  isPlainLeftClick,
} from "./lib/deeplink";

type SortKey = "score" | "stars" | "newest";
type View = "home" | "detail" | "guide" | "quiz" | "packDetail";
type NavKey = "market" | "favorites" | "packs";
type SectionKey = "all" | "elite" | "friendly" | "fresh";

const SORT_LABEL: Record<SortKey, string> = { score: "实用分", stars: "热度", newest: "最新" };
const SECTION_LABEL: Record<SectionKey, string> = {
  all: "全部插件",
  elite: "高分精选",
  friendly: "新手友好",
  fresh: "最新上架",
};
const FRESH_COUNT = 24;
/** 每页卡片数 */
const PAGE_SIZE = 60;
const FAV_KEY = "dsh-market:favorites";

function loadFavorites(): string[] {
  try {
    return JSON.parse(localStorage.getItem(FAV_KEY) ?? "[]");
  } catch {
    return [];
  }
}

export default function App() {
  // 列表滚动位置（#103：进入详情/指南前保存，浏览器返回时恢复）
  const scrollYRef = useRef(0);
  // #185 · SPA 跳转时同步写入 URL；记录最近一次写入的 search，用于忽略纯 #锚点 触发的 popstate
  const lastSearchRef = useRef(location.search);
  // #185 · popstate 处理需要按 id 反查对象，用 ref 避免监听器随数据重新订阅
  const pluginsRef = useRef<DshPlugin[]>([]);
  const packsRef = useRef<DshPack[]>([]);
  const [plugins, setPlugins] = useState<DshPlugin[]>([]);
  const [packs, setPacks] = useState<DshPack[]>([]);
  const [loading, setLoading] = useState(true);
  // 整合包通道加载态（#185：深链直达整合包详情前需等待 packs 就绪）
  const [packsLoading, setPacksLoading] = useState(true);
  const [generatedAt, setGeneratedAt] = useState<string>("");
  const [query, setQuery] = useState("");
  const [packQuery, setPackQuery] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [sort, setSort] = useState<SortKey>("score");
  const [nav, setNav] = useState<NavKey>("market");
  const [view, setView] = useState<View>("home");
  const [selected, setSelected] = useState<DshPlugin | null>(null);
  // 方案一 · 列表/详情拆分：列表数据无 readmeSummary 等详情字段，打开详情时按需
  // 拉单条文件后存这里（id → 全字段），渲染时优先取用
  const [detailExtras, setDetailExtras] = useState<Map<string, DshPlugin>>(new Map());
  const [selectedPack, setSelectedPack] = useState<DshPack | null>(null);
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  // 分区（小按钮 Tab）
  const [section, setSection] = useState<SectionKey>("all");
  // 中文分类（§5.3 词典驱动，单选 facet）
  const [zhCat, setZhCat] = useState("");
  // 多维筛选
  const [fType, setFType] = useState<TypeFilter>("");
  const [fScore, setFScore] = useState<ScoreRange>("");
  const [fConfig, setFConfig] = useState<ConfigFilter>("");
  const [fStars, setFStars] = useState<StarRange>("");
  // 分页
  const [page, setPage] = useState(1);
  // N6 数据加载失败：报真实原因 + 耗时 + 可重试（不再静默吞掉只剩空白）
  const [loadError, setLoadError] = useState("");
  const [loadMs, setLoadMs] = useState(0);
  const [loadRetryKey, setLoadRetryKey] = useState(0);

  useEffect(() => {
    const t0 = Date.now();
    // 数据源候选（#「网页端首开十几秒」）：App.tsx 此前拉全量 plugins.json（93MB 原始 /
    // ~18MB gzip），国内直连 Pages 传输就是十几秒。改用 collector 产出的 Web 专用精简版
    // plugins-lite-web.json.gz（~7MB，裁 web 零访问字段 + readmeSummary 截断），并按
    // 插件端同款思路把 jsDelivr 镜像放最前（国内 CDN 秒级）→ 同域 gz → 同域 json 兜底。
    // gz 按魔数识别，DecompressionStream（浏览器原生）解压，普通 JSON 响应不受影响。
    const DATA_CANDIDATES = [
      "https://cdn.jsdelivr.net/gh/2BingLing/dsh-market@master/web/public/plugins-lite-web.json.gz",
      "https://fastly.jsdelivr.net/gh/2BingLing/dsh-market@master/web/public/plugins-lite-web.json.gz",
      `${import.meta.env.BASE_URL}plugins-lite-web.json.gz`,
      `${import.meta.env.BASE_URL}plugins-lite-web.json`,
      `${import.meta.env.BASE_URL}plugins.json`,
    ];
    async function parseMarketResponse(res: Response): Promise<MarketData> {
      const buf = new Uint8Array(await res.arrayBuffer());
      const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
      if (isGzip) {
        const stream = new Blob([buf as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
        return JSON.parse(await new Response(stream).text()) as MarketData;
      }
      return JSON.parse(new TextDecoder().decode(buf)) as MarketData;
    }
    (async () => {
      try {
        let lastErr: unknown = null;
        for (const url of DATA_CANDIDATES) {
          try {
            const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await parseMarketResponse(res);
            setPlugins(data.plugins);
            setGeneratedAt(data.generatedAt);
            setLoadError("");
            lastErr = null;
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (lastErr) throw lastErr;
      } catch (e) {
        setLoadError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoadMs(Date.now() - t0);
        setLoading(false);
      }
    })();
    // 整合包通道（独立文件；缺失时静默降级为空）
    fetch(`${import.meta.env.BASE_URL}packs.json`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { packs?: DshPack[] } | null) => {
        setPacks(data?.packs ?? []);
      })
      .catch(() => setPacks([]))
      .finally(() => setPacksLoading(false));
  }, [loadRetryKey]);

  // ref 同步（popstate 深链反查用，不触发监听器重建）
  useEffect(() => {
    pluginsRef.current = plugins;
  }, [plugins]);
  useEffect(() => {
    packsRef.current = packs;
  }, [packs]);

  /** #185 · SPA 内跳转子视图：写 URL（?plugin=/?pack=/?view=）并记录，供 popstate 判别 */
  const pushDeep = useCallback((url: string) => {
    lastSearchRef.current = url.substring(url.indexOf("?") === -1 ? url.length : url.indexOf("?"));
    history.pushState({ v: "deep" }, "", url);
  }, []);

  /** #185 · 回到列表：清掉 URL 上的深链参数，保持 URL 与视图一致 */
  const clearDeep = useCallback(() => {
    lastSearchRef.current = "";
    history.replaceState({ v: "home" }, "", location.pathname);
  }, []);

  const toggleFavorite = useCallback((id: string) => {
    setFavorites((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      localStorage.setItem(FAV_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  /** 方案一 · 列表/详情拆分：按需拉详情单条文件（readmeSummary 等列表数据没有的字段）。
   *  detailExtras 内存缓存（同会话重复打开 0ms）；失败静默用列表数据渲染（少摘要区，不出错）。 */
  const fetchDetailIfNeeded = useCallback(
    (p: DshPlugin) => {
      if (p.readmeSummary || detailExtras.has(p.id)) return;
      (async () => {
        const candidates = [
          `https://cdn.jsdelivr.net/gh/2BingLing/dsh-market@master/data/plugins/${p.id}.json`,
          `https://fastly.jsdelivr.net/gh/2BingLing/dsh-market@master/data/plugins/${p.id}.json`,
        ];
        for (const url of candidates) {
          try {
            const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const full = (await res.json()) as DshPlugin;
            if (!full.readmeSummary) throw new Error("empty");
            setDetailExtras((m) => new Map(m).set(p.id, full));
            return;
          } catch {
            /* 下一个候选；全部失败则用列表数据渲染 */
          }
        }
      })();
    },
    [detailExtras],
  );

  const openDetail = useCallback((p: DshPlugin) => {
    scrollYRef.current = window.scrollY; // 记录列表滚动位置（返回时恢复）
    setSelected(p);
    setView("detail");
    window.scrollTo({ top: 0 });
    pushDeep(pluginDetailUrl(p.id)); // #185 · 详情页可寻址：右键/中键新标签页、可分享
    fetchDetailIfNeeded(p);
    // 方案一 · 列表/详情拆分：列表数据裁掉了 readmeSummary 等详情专属字段 →
    // 打开详情时按需拉单条文件（data/plugins/<owner>/<repo>.json，<15KB，jsDelivr
    // 缓存 ~0.2s）。detailExtras 内存 Map 缓存（同会话重复打开 0ms）；失败静默
    // 用列表数据渲染（详情少摘要区，不出错）。
  }, [pushDeep, fetchDetailIfNeeded]);

  const openPackDetail = useCallback((p: DshPack) => {
    scrollYRef.current = window.scrollY;
    setSelectedPack(p);
    setView("packDetail");
    window.scrollTo({ top: 0 });
    pushDeep(packDetailUrl(p.id));
  }, [pushDeep]);

  const backHome = useCallback(() => {
    // 浏览器后退（触发 popstate → 恢复 home + 列表位置）；直达深链进入时栈底则直接回 home
    if (history.state?.v) history.back();
    else {
      setView("home");
      setSelected(null);
      setSelectedPack(null);
      clearDeep(); // #185 · 直达 ?plugin= 打开时，返回列表同步清掉 URL 参数
    }
  }, [clearDeep]);

  const openGuide = useCallback(() => {
    scrollYRef.current = window.scrollY;
    setView("guide");
    window.scrollTo({ top: 0 });
    pushDeep(guideUrl());
  }, [pushDeep]);

  const openQuiz = useCallback(() => {
    scrollYRef.current = window.scrollY;
    setView("quiz");
    window.scrollTo({ top: 0 });
    pushDeep(`${location.pathname}?view=quiz`);
  }, [pushDeep]);

  /**
   * #185 · 浏览器前进/后退：按 URL 恢复视图（深链参数即唯一真相），回列表时还原滚动位置（#103）。
   * 纯 #锚点 变化（#market / #pack-list 页内滚动）也触发 popstate，但 search 未变 → 跳过，不重置视图。
   */
  useEffect(() => {
    const onPop = () => {
      if (location.search === lastSearchRef.current) return; // 仅锚点滚动，忽略
      lastSearchRef.current = location.search;
      const link = parseDeepLink();
      if (link.plugin) {
        const found = pluginsRef.current.find((x) => x.id === link.plugin);
        if (found) {
          setSelected(found);
          fetchDetailIfNeeded(found);
          setSelectedPack(null);
          setView("detail");
          window.scrollTo({ top: 0 });
          return;
        }
        history.replaceState(null, "", location.pathname); // 失效 id：清参数回列表
      } else if (link.pack) {
        const found = packsRef.current.find((x) => x.id === link.pack);
        if (found) {
          setSelectedPack(found);
          setSelected(null);
          setView("packDetail");
          window.scrollTo({ top: 0 });
          return;
        }
        history.replaceState(null, "", location.pathname);
      } else if (link.view === "guide") {
        setSelected(null);
        setSelectedPack(null);
        setView("guide");
        window.scrollTo({ top: 0 });
        return;
      } else if (link.view === "quiz") {
        setSelected(null);
        setSelectedPack(null);
        setView("quiz");
        window.scrollTo({ top: 0 });
        return;
      }
      // 无深链参数：回到列表，恢复滚动位置
      setSelected(null);
      setSelectedPack(null);
      setView("home");
      requestAnimationFrame(() => window.scrollTo({ top: scrollYRef.current }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // #185 · 直达深链：数据就绪后按 URL 恢复详情/指南视图（刷新 ?plugin=xxx 不丢页面）；无效 id 清参数回列表
  useEffect(() => {
    if (loading || packsLoading || loadError) return;
    const link = parseDeepLink();
    if (link.plugin) {
    const found = plugins.find((x) => x.id === link.plugin);
    if (found) {
      setSelected(found);
      fetchDetailIfNeeded(found);
        setView("detail");
        window.scrollTo({ top: 0 });
      } else {
        history.replaceState(null, "", location.pathname);
      }
    } else if (link.pack) {
      const found = packs.find((x) => x.id === link.pack);
      if (found) {
        setSelectedPack(found);
        setView("packDetail");
        window.scrollTo({ top: 0 });
      } else {
        history.replaceState(null, "", location.pathname);
      }
    } else if (link.view === "guide") {
      setView("guide");
    } else if (link.view === "quiz") {
      setView("quiz");
    }
  }, [loading, packsLoading, loadError, plugins, packs]);

  // 防抖搜索词（避免每次按键都触发全量搜索）
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 180);
    return () => clearTimeout(t);
  }, [query]);

  // Fuse 模糊搜索兜底（仅当精确匹配为空时使用）
  const fuse = useMemo(
    () =>
      new Fuse(plugins, {
        keys: [
          { name: "name", weight: 0.5 },
          { name: "fullName", weight: 0.15 },
          { name: "descriptionZh", weight: 0.2 },
          { name: "description", weight: 0.1 },
          { name: "tags", weight: 0.05 },
        ],
        threshold: 0.3,
        minMatchCharLength: 2,
      }),
    [plugins]
  );

  const hasActiveFilter = Boolean(debouncedQuery.trim() || tags.length || fType || fScore || fConfig || fStars || zhCat);

  // 分区候选集
  const sectionList = useMemo((): DshPlugin[] => {
    if (section === "elite") return plugins.filter((p) => p.score.total >= 80);
    if (section === "friendly") return plugins.filter((p) => p.score.total >= 60 && !p.install.needsConfig);
    if (section === "fresh") return [...plugins].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, FRESH_COUNT);
    return plugins;
  }, [plugins, section]);

  /** 混合搜索：包含匹配（快/准）优先 → 中文意图词典扩展召回（§5.3）→ Fuse 模糊兜底 */
  const searchResult = useMemo(
    () =>
      debouncedQuery.trim()
        ? searchWithZhIntent(sectionList, debouncedQuery, fuse)
        : { list: sectionList, intents: [], expandedCount: 0 },
    [sectionList, debouncedQuery, fuse]
  );

  /** 中文分类 facets（§5.3 词典推导）：构建约 0.7s，异步补齐避免阻塞首屏渲染 */
  const [zhFacets, setZhFacets] = useState<import("./lib/zh-taxonomy").ZhFacet[]>([]);
  useEffect(() => {
    if (plugins.length === 0) {
      setZhFacets([]);
      return;
    }
    const t = setTimeout(() => setZhFacets(buildZhFacets(plugins)), 0);
    return () => clearTimeout(t);
  }, [plugins]);

  const visible = useMemo(() => {
    // 空查询会直接返回 plugins，在副本上排序，保持 Fuse 索引和原数组的下标一致。
    let list = searchResult.list.slice();
    if (nav === "favorites") list = list.filter((p) => favorites.includes(p.id));
    // 中文分类（单选，词典强信号集合）
    if (zhCat) {
      const facet = zhFacets.find((f) => f.key === zhCat);
      const ids = new Set((facet?.plugins ?? []).map((p) => p.id));
      list = list.filter((p) => ids.has(p.id));
    }
    // 标签多选 AND
    if (tags.length) list = list.filter((p) => matchesTags(p, tags));
    // 多维筛选
    if (fType) list = list.filter((p) => p.type === fType);
    if (fScore === "80") list = list.filter((p) => p.score.total >= 80);
    else if (fScore === "60") list = list.filter((p) => p.score.total >= 60 && p.score.total < 80);
    else if (fScore === "40") list = list.filter((p) => p.score.total >= 40 && p.score.total < 60);
    else if (fScore === "lt40") list = list.filter((p) => p.score.total < 40);
    if (fConfig === "ready") list = list.filter((p) => !p.install.needsConfig);
    else if (fConfig === "config") list = list.filter((p) => p.install.needsConfig);
    if (fStars === "lt10") list = list.filter((p) => p.stars < 10);
    else if (fStars === "10-50") list = list.filter((p) => p.stars >= 10 && p.stars < 50);
    else if (fStars === "50") list = list.filter((p) => p.stars >= 50);
    // 排序
    if (sort === "score") list.sort((a, b) => b.score.total - a.score.total);
    else if (sort === "stars") list.sort((a, b) => b.stars - a.stars);
    else list.sort((a, b) => b.pushedAt.localeCompare(a.pushedAt));
    return list;
  }, [searchResult, tags, nav, favorites, fType, fScore, fConfig, fStars, sort, zhCat, zhFacets]);

  // 分页切片（每页 PAGE_SIZE 个）
  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const pagedPlugins = visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  // 搜索/筛选/分区/排序变化时回到第 1 页
  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, tags, fType, fScore, fConfig, fStars, section, nav, sort, zhCat]);

  const weeklyPick = useMemo(
    () => [...plugins].sort((a, b) => b.score.total - a.score.total)[0],
    [plugins]
  );

  const gotoNav = useCallback((key: NavKey) => {
    setNav(key);
    setView("home");
    setQuery("");
    setPackQuery("");
    setTags([]);
    setZhCat("");
    clearDeep(); // #185 · 从详情等子视图点导航切换时，同步清掉 URL 深链参数
    window.scrollTo({ top: 0 });
  }, [clearDeep]);

  const resetFilters = useCallback(() => {
    setQuery("");
    setTags([]);
    setZhCat("");
    setFType("");
    setFScore("");
    setFConfig("");
    setFStars("");
  }, []);

  const shell = (active: string, children: React.ReactNode) => (
    <div className="wrap">
      <header className="nav">
        <a className="logo" href="#" onClick={(e) => { e.preventDefault(); gotoNav("market"); }}>
          <Logo size={30} />
          <span className="logo-text">DSH <em>Market</em></span>
        </a>
        <nav className="nav-links">
          <a onClick={() => gotoNav("market")} className={active === "market" ? "on" : ""}>市场</a>
          <a onClick={() => gotoNav("packs")} className={active === "packs" ? "on" : ""}>整合包</a>
          <a onClick={() => gotoNav("favorites")} className={active === "favorites" ? "on" : ""}>收藏</a>
          <a
            href={guideUrl()}
            onClick={(e) => { if (!isPlainLeftClick(e)) return; e.preventDefault(); openGuide(); }}
            className={active === "guide" ? "on" : ""}
          >
            评分体系
          </a>
          <a className="gh-link" href="https://github.com/2BingLing/dsh-market" target="_blank" rel="noreferrer" title="GitHub 仓库">
            <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/>
            </svg>
          </a>
          <a className="nav-cta" href="https://github.com/2BingLing/dsh-market/issues/new?template=submit_plugin.md" target="_blank" rel="noreferrer">提交插件</a>
        </nav>
      </header>
      {children}
      <footer className="footer">
        <span>DSH Market · 已收录 {plugins.length} 个插件 · {packs.length} 个整合包 · 数据更新于 {generatedAt ? generatedAt.slice(0, 10) : "—"}</span>
        <span>
          <a href="https://github.com/2BingLing/dsh-market" target="_blank" rel="noreferrer">GitHub</a>
          {" · "}
          <a href="https://github.com/2BingLing/dsh-market/issues/new?template=submit_plugin.md" target="_blank" rel="noreferrer">提交收录</a>
          {" · "}
          <a
            href={guideUrl()}
            onClick={(e) => { if (!isPlainLeftClick(e)) return; e.preventDefault(); openGuide(); }}
          >
            评分说明
          </a>
        </span>
      </footer>
    </div>
  );

  if (view === "detail" && selected) {
    return shell("market", (
      <DetailView
        plugin={detailExtras.get(selected!.id) ?? selected!}
        favorite={favorites.includes(selected.id)}
        onToggleFavorite={() => toggleFavorite(selected.id)}
        onBack={backHome}
      />
    ));
  }

  if (view === "packDetail" && selectedPack) {
    return shell("packs", <PackDetailView pack={selectedPack} onBack={backHome} />);
  }

  if (view === "guide") {
    return shell("guide", <ScoringGuide plugins={plugins} onBack={backHome} />);
  }

  if (view === "quiz") {
    return shell("market", (
      <QuizView
        plugins={plugins}
        favorites={favorites}
        onToggleFavorite={toggleFavorite}
        onOpen={openDetail}
        onBack={backHome}
      />
    ));
  }

  if (nav === "packs") {
    const ql = packQuery.trim().toLowerCase();
    const visiblePacks = [...packs]
      .sort((a, b) => b.score.total - a.score.total)
      .filter(
        (p) =>
          !ql ||
          p.name.toLowerCase().includes(ql) ||
          (p.descriptionZh ?? "").toLowerCase().includes(ql) ||
          (p.description ?? "").toLowerCase().includes(ql) ||
          p.tags.some((t) => t.toLowerCase().includes(ql)) ||
          p.author.toLowerCase().includes(ql)
      );
    return shell("packs", (
      <>
        <section className="hero hero-packs">
          <div>
            <span className="hero-eyebrow">插件 · 技能 · 整合包</span>
            <h1>
              一个文件，装好
              <br />
              <strong>一个 Agent 环境</strong>
            </h1>
            <p className="lead">
              整合包是把一组插件/技能 + 版本策略打包的「开箱即用环境」——当前收录 {packs.length} 个，每日自动校验包内条目的可解析性与市场收录状态。
            </p>
            <div className="hero-actions">
              <a className="btn btn-primary" href="#pack-list">浏览整合包</a>
              <a
                className="btn btn-ghost"
                href="https://github.com/2BingLing/dsh-market/issues/new?template=submit_pack.md"
                target="_blank"
                rel="noreferrer"
              >
                提交你的整合包
              </a>
            </div>
          </div>
        </section>

        <div className="search-zone" id="pack-list">
          <form className="search-row" onSubmit={(e) => e.preventDefault()}>
            <div className="search-box">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#8CA3BB" strokeWidth="1.5">
                <circle cx="7" cy="7" r="5" />
                <path d="M11 11l3.5 3.5" />
              </svg>
              <input
                type="text"
                value={packQuery}
                onChange={(e) => setPackQuery(e.target.value)}
                placeholder="搜索整合包：翻译 / 安全 / MCP / 环境…"
              />
            </div>
            <button className="search-btn" type="submit">搜索</button>
          </form>
        </div>

        {visiblePacks.length === 0 ? (
          <div className="state-hint">
            {packs.length === 0
              ? "整合包正式协议开发中，暂未开放收录——敬请期待"
              : "暂无符合条件的整合包，换个关键词试试"}
          </div>
        ) : (
          <>
            <div className="grid">
              {visiblePacks.map((p) => (
                <PackCard key={p.id} pack={p} onOpen={openPackDetail} />
              ))}
            </div>
            <div className="pagination" style={{ justifyContent: "center" }}>
              <span className="page-info">共 {visiblePacks.length} 个整合包</span>
            </div>
          </>
        )}
      </>
    ));
  }

  return shell(nav === "favorites" ? "favorites" : "market", (
    <>
      {/* Hero + 精选卡（仅市场首页；有搜索/筛选时平滑收起而不是瞬间卸载——#198 排版跳动） */}
      {nav === "market" && (
        <div className={`hero-collapse${hasActiveFilter ? " collapsed" : ""}`} aria-hidden={hasActiveFilter}>
          {/* 紧凑 Hero 条 */}
          <section className="hero">
            <div>
              <span className="hero-eyebrow">持续收录 · 每日更新</span>
              <h1>
                发现<span style={{ letterSpacing: "0.12em" }}>「</span>
                <strong>实用、便捷</strong>
                <span style={{ letterSpacing: "0.12em" }}>」</span>
                <br />的 DSH 插件
              </h1>
              <p className="lead">
                DeepSeek Harness 插件市场，已收录 {plugins.length} 个插件。每日自动扫描 GitHub 生态，用「实用五维评分」帮你判断每个插件值不值得装。
              </p>
              <div className="hero-actions">
                <a className="btn btn-primary" href="#market">浏览插件市场</a>
                <button className="btn btn-ghost" onClick={openQuiz}>不知道选什么？帮我推荐</button>
              </div>
            </div>
            {weeklyPick && (
              <a
                className="feature-card"
                href={pluginDetailUrl(weeklyPick.id)}
                onClick={(e) => { if (!isPlainLeftClick(e)) return; e.preventDefault(); openDetail(weeklyPick); }}
                title="点击查看详情（右键可在新标签页打开）"
              >
                <div className="tag">WEEKLY PICK · 本周精选</div>
                <h3>{weeklyPick.name}</h3>
                <p>{(weeklyPick.descriptionZh || weeklyPick.description || "").slice(0, 70)}…</p>
                <div className="score-line">
                  <span className="score-big">{weeklyPick.score.total}</span>
                  <span className="score-total">实用分 / 100<br />本周最佳</span>
                </div>
                <div className="meta">
                  <span>★ {weeklyPick.stars.toLocaleString()} stars</span>
                  <span>{weeklyPick.type === "skill" ? "SKILL 技能" : "CORDIS 插件"}</span>
                </div>
              </a>
            )}
          </section>
        </div>
      )}

      {/* 搜索区 */}
      <div className="search-zone" id="market">
        <form className="search-row" onSubmit={(e) => e.preventDefault()}>
          <div className="search-box">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#8CA3BB" strokeWidth="1.5">
              <circle cx="7" cy="7" r="5" />
              <path d="M11 11l3.5 3.5" />
            </svg>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={nav === "favorites" ? "在收藏中搜索…" : "搜索插件：功能 / 名称 / 关键词，如「浏览器」「角色扮演」"}
            />
          </div>
          <button className="search-btn" type="submit">搜索</button>
        </form>

        <TagPanel
          plugins={plugins}
          selected={tags}
          onToggle={(t) => setTags((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))}
          zhFacets={zhFacets}
          zhCat={zhCat}
          onToggleZhCat={(k) => setZhCat((prev) => (prev === k ? "" : k))}
        />
        <FilterBar
          type={fType}
          score={fScore}
          config={fConfig}
          stars={fStars}
          onChange={(patch) => {
            if (patch.type !== undefined) setFType(patch.type);
            if (patch.score !== undefined) setFScore(patch.score);
            if (patch.config !== undefined) setFConfig(patch.config);
            if (patch.stars !== undefined) setFStars(patch.stars);
          }}
          onReset={resetFilters}
        />
      </div>

      {/* §5.3 中文意图扩展提示：口语查询命中词典时，告知扩展召回的存在 */}
      {searchResult.expandedCount > 0 && searchResult.intents.length > 0 && (
        <div className="zh-hint">
          已按「{searchResult.intents.join("」「")}」扩展匹配，另有 {searchResult.expandedCount} 个相关结果
        </div>
      )}

      {/* 分区小按钮 + 排序 */}
      <div className="toolbar-row">
        <div className="section-pills">
          {(Object.keys(SECTION_LABEL) as SectionKey[]).map((k) => (
            <button
              key={k}
              className={`pill-btn ${section === k ? "on" : ""}`}
              onClick={() => setSection(k)}
            >
              {SECTION_LABEL[k]}
            </button>
          ))}
        </div>
        <div className="tabs">
          {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => (
            <button key={k} className={`tab ${sort === k ? "on" : ""}`} onClick={() => setSort(k)}>
              {SORT_LABEL[k]}
            </button>
          ))}
          <span className="tab-count">
            {nav === "favorites" ? `收藏 ${visible.length} / ${favorites.length}` : `共 ${visible.length} 个插件`}
          </span>
        </div>
      </div>

      {loading ? (
        <div className="state-hint loading-dots">正在加载插件市场</div>
      ) : loadError ? (
        <div className="state-hint">
          数据加载失败：{loadError}（耗时 {(loadMs / 1000).toFixed(1)} 秒）
          <br />
          数据托管在 GitHub Pages，网络不通或被拦截时会出现这种情况。
          <br />
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              setLoading(true);
              setLoadRetryKey((k) => k + 1);
            }}
            style={{ color: "#2864A9" }}
          >
            重试
          </a>
        </div>
      ) : visible.length === 0 ? (
        <div className="state-hint">
          {nav === "favorites" && favorites.length === 0
            ? "还没有收藏任何插件\n点击卡片右上角 ☆ 收藏你喜欢的插件"
            : "暂无符合条件的插件，试试放宽筛选条件"}
          <br />
          <a href="#" onClick={(e) => { e.preventDefault(); resetFilters(); }} style={{ color: "#2864A9" }}>
            清除全部筛选，浏览 {plugins.length} 个插件
          </a>
        </div>
      ) : (
        <>
          <div className="grid">
            {pagedPlugins.map((p) => (
              <PluginCard key={p.id} plugin={p} favorite={favorites.includes(p.id)} onToggleFavorite={toggleFavorite} onOpen={openDetail} />
            ))}
          </div>
          {totalPages > 1 && (
            <div className="pagination">
              <button className="page-btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                ‹ 上一页
              </button>
              <span className="page-info">
                第 {page} / {totalPages} 页 · 共 {visible.length} 个插件
              </span>
              <button className="page-btn" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>
                下一页 ›
              </button>
            </div>
          )}
        </>
      )}
    </>
  ));
}
