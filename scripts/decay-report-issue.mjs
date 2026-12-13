/**
 * 把 decay-scan 结果汇总到周报 issue + 失效条目移除清单（#394 后续 · 用户决策 2026-11-28）
 *
 * 流转（公示一周后删除，绝不误删）：
 *  - 每周一扫描 → 创建本周新周报（标题带日期）；本周**新发现**的 gone 条目只公示，
 *    标注「下周确认仍消失后移除」；renamed/archived/forked/dormant 永远只公示（可能仍可用）。
 *  - 同时把**上份周报**里公示过、且本轮仍为 gone 的条目写入 data/decay-removed.json
 *    （collector 读取后不再写入这些条目）——即公示满一周才删，且仅限 gone（仓库 404 实锤）。
 *  - 部分结果（限流/预算耗尽）→ 绝不产出移除清单、绝不关闭任何周报。
 *  - 新周报创建后关闭其余旧周报 issue（历史归档；删除 issue 需 admin 权限，不自动删）。
 *
 * 权限：GITHUB_TOKEN（issues: write）
 * 用法：node scripts/decay-report-issue.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REPORT_FILE = join(here, "../data/decay-report.json");
const REMOVED_FILE = join(here, "../data/decay-removed.json");
const RENAMED_FILE = join(here, "../data/decay-renamed.json");
const MARKET_REPO = "2BingLing/dsh-market";
const TITLE_PREFIX = "🗑️ 失效插件周报";
const TOKEN = process.env.GITHUB_TOKEN ?? "";

async function api(path, opts = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    method: opts.method ?? "GET",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "User-Agent": "dsh-market-bot",
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`API ${path} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.status === 404 ? null : res.json();
}

const KIND_ICON = { gone: "🕳️ 已删除", renamed: "🏷️ 已改名", archived: "🗄️ 已归档", forked: "🍴 已成 fork", dormant: "💤 长期停更", error: "⚠️ 探测失败" };

/** 覆盖度是否完整。只有完整覆盖时才允许产出移除清单/关闭周报（部分结果 = 静默失败风险）。 */
function coverageComplete(report) {
  if (report.aborted) return false;
  if (report.probe?.rateLimited || report.probe?.budgetExceeded) return false;
  return true;
}

/** 从上份周报 body 解析「已公示的 gone 条目」（表格行：`| 🕳️ 已删除 | [owner/repo](…) | …`） */
function parsePublicizedGone(issueBody) {
  const out = [];
  for (const m of (issueBody ?? "").matchAll(/^\|\s*🕳️\s*已删除\s*\|\s*\[([\w.-]+)\/([\w.-]+)\]/gm)) {
    out.push(`${m[1]}/${m[2]}`.toLowerCase());
  }
  return out;
}

/** 读取上份移除清单（仅日志参考；清单每周重新生成，防止「仓库已恢复仍被过滤」的误伤） */
function readRemovedList() {
  try {
    const j = JSON.parse(readFileSync(REMOVED_FILE, "utf8"));
    return (j.removed ?? []).filter((r) => r.kind === "gone" && r.fullName).map((r) => r.fullName);
  } catch {
    return [];
  }
}

function buildBody(report, removedNow, publicizedGone) {
  const probe = report.probe;
  const coverage = probe
    ? `探测请求 ${probe.requests} 次 · 已核实 ${probe.resolved}/${report.checked} · 未覆盖 ${probe.unprobed}` +
      (probe.rateLimited ? " · ⚠️ 触发限流提前中止" : "") +
      (probe.budgetExceeded ? " · ⚠️ 预算耗尽提前中止" : "")
    : `检查 ${report.checked} 个已收录插件`;
  const partial = !coverageComplete(report)
    ? [
        "",
        `> ⚠️ **本轮为部分结果**（${report.abortedReason ?? "探测未完整覆盖"}）。`,
        "> 「未覆盖」的条目已标记为「探测失败」，**不代表它们健康**，需下轮复查。",
      ]
    : [];

  const sections = [];
  if (removedNow.length > 0) {
    sections.push(
      `## 🗑️ 本轮已从市场移除（公示满一周的消失仓库）`,
      "",
      removedNow.map((n) => `- \`${n}\``).join("\n"),
      "",
      "> 依据：上周周报已公示 + 本周复查仓库仍 404。数据在下一轮收录跑中不再写入；若仓库恢复，重新收录即可回来。",
    );
  }

  if (report.findings.length === 0) {
    sections.push(
      coverageComplete(report) ? "## ✅ 本周无失效条目" : "## ⚠️ 本轮未完成有效扫描",
      "",
      `> ${coverage}。`,
      ...partial,
      "",
      coverageComplete(report)
        ? "本轮覆盖完整，目录健康，无需人工处置。"
        : "本轮未能完整覆盖，**不要据此认为目录健康**；下周一自动重扫。",
    );
    return sections.join("\n");
  }

  const gone = report.findings.filter((f) => f.kind === "gone");
  const toRemoveNextWeek = gone.filter((f) => publicizedGone.includes(f.fullName.toLowerCase()));
  const publicizeNow = gone.filter((f) => !publicizedGone.includes(f.fullName.toLowerCase()));
  const observe = report.findings.filter((f) => f.kind !== "gone");

  const row = (f) => {
    const icon = KIND_ICON[f.kind] ?? f.kind;
    const day = f.days !== null ? `${f.days} 天` : "—";
    return `| ${icon} | [${f.fullName}](https://github.com/${f.fullName}) | ${f.detail} | ${f.stars} | ${day} |`;
  };

  if (publicizeNow.length > 0) {
    sections.push(
      `## ⚠️ 本轮新公示（仓库已消失 ${publicizeNow.length}）`,
      "",
      `> 「公示一周」原则：以下条目**下周复查仍消失**才会从市场移除，本周不动。`,
      "",
      "| 形态 | 仓库 | 说明 | Stars | 停更 |",
      "|---|---|---|---|---|",
      publicizeNow.map(row).join("\n"),
    );
  }
  if (toRemoveNextWeek.length > 0) {
    sections.push(
      `## 🗑️ 上周已公示 · 本周确认仍消失（即将移除）`,
      "",
      toRemoveNextWeek.map((f) => `- \`${f.fullName}\``).join("\n"),
      "",
      "> 下一次收录跑将不再写入这些条目；若仓库恢复，重新收录即可回来。",
    );
  }
  if (observe.length > 0) {
    sections.push(
      `## 👀 持续观察（不自动删除）`,
      "",
      `> 改名/归档/fork/停更的条目**可能仍可用**，永远只公示不自动删——去留走 [数据修正](https://github.com/2BingLing/dsh-market/issues) 人工通道。`,
      "",
      "| 形态 | 仓库 | 说明 | Stars | 停更 |",
      "|---|---|---|---|---|",
      observe.map(row).join("\n"),
    );
  }
  const byKind = Object.entries(report.byKind)
    .map(([k, n]) => `${KIND_ICON[k] ?? k} ${n}`)
    .join(" · ");
  return [
    `> 由 decay-scan 自动生成 · ${report.generatedAt} · ${byKind}`,
    `> ${coverage}`,
    ...partial,
    "",
    ...sections,
  ].join("\n");
}

async function main() {
  if (!TOKEN) {
    console.error("缺少 GITHUB_TOKEN");
    process.exit(1);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(REPORT_FILE, "utf8"));
  } catch (err) {
    console.error(`读取 ${REPORT_FILE} 失败（先运行 decay-cli）。${err.message}`);
    process.exit(0); // 无报告不打扰
  }

  if (process.env.DRY_RUN) {
    console.log(buildBody(report, [], []));
    console.log(`\n--- DRY_RUN · findings=${report.findings.length} ---`);
    return;
  }

  // 所有 🗑️ 周报（state=all）——最新的一份是「上份周报」，其余旧的待关闭
  const list = await api(`/repos/${MARKET_REPO}/issues?state=all&per_page=100&sort=created&direction=desc`);
  const allReports = Array.isArray(list)
    ? list.filter((i) => i.title.startsWith(TITLE_PREFIX) && !i.pull_request)
    : [];
  const lastReport = allReports[0] ?? null;
  const publicizedGone = lastReport ? parsePublicizedGone(lastReport.body) : [];

  // 移除清单：本轮 findings 中 gone 且上份周报已公示 → 只信 gone；部分结果绝不产出。
  // **每周重新生成（不累积）**：仓库恢复 → 下轮 findings 不含它 → 清单不含 → collector
  // 不再过滤 → 自动重新收录。累积清单会让「恢复的仓库」被永久跳过（误伤）。
  const removedNow = complete
    ? report.findings
        .filter((f) => f.kind === "gone" && publicizedGone.includes(f.fullName.toLowerCase()))
        .map((f) => ({ fullName: f.fullName, kind: "gone", removedAt: new Date().toISOString() }))
    : [];

  writeFileSync(REMOVED_FILE, JSON.stringify({ generatedAt: new Date().toISOString(), removed: removedNow }, null, 2));
  const prev = readRemovedList();
  console.log(`decay-removed.json: ${removedNow.length} entries (prev ${prev.length}, +${removedNow.length - prev.length})`);

  // 迁移去重映射（#497/#509）：本轮发现的 renamed 条目（old → new 全路径，GitHub 301 实锤）。
  // collector 读取：新路径已在收录集合 → 旧条目是纯重复 → 立即移除（不等 14 天 B2 存在性复核门禁，
  // 门禁内走缓存直补零 API 感知不到改名，QuoteMem 旧条目曾因此滞后一周+）。
  // **每周重建（不累积）**：条目一旦移除，下轮 findings 不再含它 → 映射自动清空；
  // 新路径尚未收录期间（扫描滞后）映射虽在但条件不满足，旧条目保留——缺一不删，不误删。
  const renamedNow = complete
    ? report.findings
        .filter((f) => f.kind === "renamed" && f.newName)
        .map((f) => ({ fullName: f.fullName, newName: f.newName, foundAt: new Date().toISOString() }))
    : [];
  writeFileSync(RENAMED_FILE, JSON.stringify({ generatedAt: new Date().toISOString(), renamed: renamedNow }, null, 2));
  console.log(`decay-renamed.json: ${renamedNow.length} entries`);

  // 每周一条新周报（标题带日期）
  const dateTag = (report.generatedAt ?? new Date().toISOString()).slice(0, 10);
  const title = `${TITLE_PREFIX}（${dateTag}）`;
  const body = buildBody(report, removedNow, publicizedGone);
  const created = await api(`/repos/${MARKET_REPO}/issues`, { method: "POST", body: { title, body } });
  console.log(`created weekly report #${created.number} (${title})`);

  // 关闭其余旧周报（历史归档；issue 删除需 admin 权限，不自动删）
  for (const old of allReports) {
    if (old.number === created.number || old.state !== "open") continue;
    await api(`/repos/${MARKET_REPO}/issues/${old.number}`, {
      method: "PATCH",
      body: { state: "closed", state_reason: "completed" },
    });
    console.log(`closed old report #${old.number}`);
  }
}

main().catch((err) => {
  console.error("decay-report-issue failed:", err);
  process.exit(1);
});
