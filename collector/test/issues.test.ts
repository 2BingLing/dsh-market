import { describe, expect, it, vi } from "vitest";
import * as github from "../src/github.js";
import {
  fetchSubmissionRepos,
  extractRepoFromText,
  extractIntroByAuthor,
  extractSubdirHints,
  extractSubdirHintsFromUrls,
  extractSubdirHintsFromBundlePaths,
  extractBatchRepos,
  SUBMISSION_TITLE_LOOSE_RE,
  SUBMISSION_TITLE_RE,
} from "../src/sources/issues.js";

describe("fetchSubmissionRepos · 数据修正", () => {
  it("同一仓库的空修正不进入自动回复队列，保留有效修正和普通投稿", async () => {
    const repo = "https://github.com/foo/bar";
    const fetch = vi.spyOn(github, "githubFetch").mockResolvedValueOnce([
      { number: 1, title: "[数据修正] foo/bar", body: repo },
      { number: 2, title: "[数据修正] foo/bar", body: repo + "(必填，如 https://github.com/owner/repo)\n- **简介**：新版简介" },
      { number: 3, title: "[提交插件] foo/bar", body: repo },
      { number: 4, title: "[数据修正] foo/bar", body: repo + "\n作者自述：无" },
    ]);
    try {
      const repos = await fetchSubmissionRepos();
      expect(repos.has("owner/repo")).toBe(false);
      const meta = repos.get("foo/bar");
      expect(meta?.issueNumbers).toEqual([2, 3, 4]);
      expect(meta?.corrections).toMatchObject({ descriptionZh: "新版简介", introByAuthor: null });
    } finally {
      fetch.mockRestore();
    }
  });
});

describe("SUBMISSION_TITLE_RE", () => {
  it("识别提交类标题", () => {
    expect(SUBMISSION_TITLE_RE.test("[提交插件] dsh-proxy")).toBe(true);
    expect(SUBMISSION_TITLE_RE.test("[提交工具] 某工具")).toBe(true);
    expect(SUBMISSION_TITLE_RE.test("[submit] foo")).toBe(true);
  });

  it("识别 [插件提交] 词序颠倒变体（#487 实例：漏掉则收录后无法关联 issue 自动关闭）", () => {
    expect(SUBMISSION_TITLE_RE.test("[插件提交] 老王破甲 laowang-pojia — 整合增强版")).toBe(true);
  });

  it("识别 [数据修正] 标题（已收录插件补写作者自述的官方写法）", () => {
    expect(SUBMISSION_TITLE_RE.test("[数据修正] dsh-quote-followup 补写作者自述")).toBe(true);
    expect(SUBMISSION_TITLE_RE.test("[数据修正] 安装命令有误")).toBe(true);
  });

  it("不误伤普通 issue 标题", () => {
    expect(SUBMISSION_TITLE_RE.test("插件安装失败")).toBe(false);
    expect(SUBMISSION_TITLE_RE.test("[提问] 如何安装")).toBe(false);
    expect(SUBMISSION_TITLE_RE.test("提交插件但没加方括号")).toBe(false);
  });
});

describe("extractRepoFromText", () => {
  it("从 issue 正文提取仓库地址", () => {
    const text = "仓库：https://github.com/foo/bar 请收录";
    expect(extractRepoFromText(text)).toEqual(["foo/bar"]);
  });

  it("兼容多种 URL 后缀（tree/blob/issues/.git）", () => {
    expect(
      extractRepoFromText("https://github.com/a/b/tree/main x https://github.com/c/d/issues/1 https://github.com/e/f.git")
    ).toEqual(["a/b", "c/d", "e/f"]);
  });

  it("过滤非仓库路径（github.com 自身/本仓库/issues 等）", () => {
    const text = "https://github.com/settings https://github.com/github/foo https://github.com/2BingLing/dsh-market https://github.com/x/issues";
    expect(extractRepoFromText(text)).toEqual([]);
  });

  it("过滤 GitHub 附件域（user-attachments 图片路径不是仓库）", () => {
    const text = "截图：https://github.com/user-attachments/assets/123abc 仓库：https://github.com/foo/bar";
    expect(extractRepoFromText(text)).toEqual(["foo/bar"]);
  });

  it("大小写归一化", () => {
    expect(extractRepoFromText("https://github.com/MyOrg/MyRepo")).toEqual(["myorg/myrepo"]);
  });

  it("去重", () => {
    expect(
      extractRepoFromText("https://github.com/a/b 和 https://github.com/A/B")
    ).toEqual(["a/b"]);
  });

  it("无仓库地址返回空", () => {
    expect(extractRepoFromText("这是一个普通 issue")).toEqual([]);
  });
});

describe("extractIntroByAuthor", () => {
  it("提取模板字段（markdown 加粗：**作者自述简介**：…）", () => {
    const body = "- **作者自述简介**：用我自己的话介绍这个插件，解决日常痛点。";
    expect(extractIntroByAuthor(body)).toBe("用我自己的话介绍这个插件，解决日常痛点。");
  });

  it("兼容裸写法（作者自述：…）", () => {
    expect(extractIntroByAuthor("作者自述：一句话介绍我的插件")).toBe("一句话介绍我的插件");
  });

  it("兼容自定义简介写法", () => {
    expect(extractIntroByAuthor("自定义简介: 这是自述内容")).toBe("这是自述内容");
  });

  it("无作者自述返回 undefined", () => {
    expect(extractIntroByAuthor("- **一句话简介**：普通描述")).toBeUndefined();
    expect(extractIntroByAuthor(null)).toBeUndefined();
  });

  it("只取第一行", () => {
    expect(extractIntroByAuthor("作者自述：第一行\n第二行")).toBe("第一行");
  });

  it("方括号形式支持多行（跨行取方括号内全部内容）", () => {
    const body =
      "- **作者自述简介**：[这是我的第一行介绍，\n  第二行补充说明，\n  还有第三行。]\n- 其他字段";
    const got = extractIntroByAuthor(body);
    expect(got).toContain("这是");
    expect(got).toContain("第三行");
  });

  it("模板推荐写法（作者自述简介：[…]）", () => {
    const body = "- **作者自述简介**：[这是用我自己话写的介绍。]";
    expect(extractIntroByAuthor(body)).toBe("这是用我自己话写的介绍。");
  });

  it("方括号为空回退裸写法", () => {
    expect(extractIntroByAuthor("作者自述：[] 实际在另一行")).toBe("[] 实际在另一行");
  });
});

describe("extractSubdirHints（#295 子目录提示）", () => {
  it("提取反引号包裹、以 / 结尾的子目录路径", () => {
    const body = "插件本体在**子目录 `cyrene-balance-widget/`** 里（根目录是个人杂物箱）。cordis 标记在 `cyrene-balance-widget/cordis.patch.yml`";
    expect(extractSubdirHints(body)).toEqual(["cyrene-balance-widget", "cyrene-balance-widget/cordis.patch.yml"]);
  });

  it("#359 放宽：无尾斜杠的二级路径同样提取（plugins/mole 实例）", () => {
    const body = "**插件在子目录 `plugins/mole`，npm 包名 `dsh-mole`**\n仓库根目录是 Mole CLI 本身，没有插件标记，请按子目录收录。";
    expect(extractSubdirHints(body)).toEqual(["plugins/mole"]);
  });

  it("排除 URL / 纯文件名 / 命令 token", () => {
    const body = "见 `https://github.com/a/b/` 与 `packages/plugin/`，别看 `docs/`；装法 `npm install x`；文档见 `README.md`";
    expect(extractSubdirHints(body)).toEqual(["packages/plugin", "docs"]);
  });

  it("无提示时返回空数组", () => {
    expect(extractSubdirHints("没有子目录提示的正文")).toEqual([]);
  });

  it("#380 · GitHub tree/blob URL 提取子目录 hint（finogeeks/finsafe 实例）", () => {
    const body = [
      "- **插件目录**：https://github.com/finogeeks/finsafe/tree/main/integrations/dsh/windows",
      "- **插件清单**：https://github.com/finogeeks/finsafe/blob/main/integrations/dsh/windows/package.json",
      "- **Cordis补丁**：https://github.com/finogeeks/finsafe/blob/main/integrations/dsh/windows/cordis.patch.yml",
      "- 其他仓库链接：https://github.com/deepseek-ai/deepseek-harness/tree/main/docs",
    ].join("\n");
    expect(extractSubdirHintsFromUrls(body, "finogeeks/finsafe")).toEqual([
      "integrations/dsh/windows",
    ]);
    // 指向其他仓库的 URL 不提取
    expect(extractSubdirHintsFromUrls(body, "deepseek-ai/deepseek-harness")).toEqual(["docs"]);
    // owner/repo 大小写不敏感
    expect(extractSubdirHintsFromUrls(body, "Finogeeks/FinSafe")).toEqual([
      "integrations/dsh/windows",
    ]);
  });

  it("#521 · 安装命令 #path:/<sub> bundle 语法提取子目录 hint（SimpleDSHPlugins 实例）", () => {
    const body = [
      "- 安装命令：",
      "  - `dsh plugin --profile web add github:SimpleAI2026/SimpleDSHPlugins#path:/MyCreatorPlugin`",
      "  - `dsh plugin --profile web add github:SimpleAI2026/SimpleDSHPlugins#path:/Star500Plugin`",
      "作者自述：[github:SimpleAI2026/SimpleDSHPlugins#path:/MyCreatorPlugin 和 #path:/Star500Plugin。]",
    ].join("\n");
    expect(extractSubdirHintsFromBundlePaths(body, "SimpleAI2026/SimpleDSHPlugins")).toEqual([
      "MyCreatorPlugin",
      "Star500Plugin",
    ]);
    // 指向其他仓库的 fragment 不提取（防串味）
    expect(extractSubdirHintsFromBundlePaths(body, "other/repo")).toEqual([]);
    // 裸 owner/repo#path: 形式（无 github: 前缀）同样识别
    expect(
      extractSubdirHintsFromBundlePaths("安装：owner1/repo1#path:/pkg/core", "owner1/repo1"),
    ).toEqual(["pkg/core"]);
  });
});

describe("#306/#311 · 标题宽松形式与批量收录", () => {
  it("SUBMISSION_TITLE_LOOSE_RE：英文冒号式 Plugin submission: x", () => {
    expect(
      SUBMISSION_TITLE_LOOSE_RE.test(
        "Plugin submission: dsh-constitution-seed (bounded charter-file injector)"
      ),
    ).toBe(true);
  });

  it("SUBMISSION_TITLE_LOOSE_RE：全角【收录申请】批量标题", () => {
    expect(SUBMISSION_TITLE_LOOSE_RE.test("【收录申请】批量收录 xushilianzhuren 名下 30 个 dsh-plugin 仓库")).toBe(true);
    expect(SUBMISSION_TITLE_LOOSE_RE.test("【收录】dsh-x")).toBe(true);
    expect(SUBMISSION_TITLE_LOOSE_RE.test("普通问题咨询")).toBe(false);
  });

  it("SUBMISSION_TITLE_LOOSE_RE：Listing request: 变体（#363 实例）", () => {
    expect(
      SUBMISSION_TITLE_LOOSE_RE.test(
        "Listing request: 萧何 / Xiao He (dsh-execution-bus) v1.7.1",
      ),
    ).toBe(true);
    expect(SUBMISSION_TITLE_LOOSE_RE.test("listing request: some-repo")).toBe(true);
  });

  it("SUBMISSION_TITLE_LOOSE_RE：中文冒号直排变体（#499 实例）", () => {
    expect(SUBMISSION_TITLE_LOOSE_RE.test("插件提交：AI 工作画中画（dsh-ai-work-pip 0.1.1）")).toBe(true);
    expect(SUBMISSION_TITLE_LOOSE_RE.test("插件提交: dsh-x")).toBe(true);
    // 无冒号的纯「插件提交 xx」不匹配（防误伤闲聊标题）
    expect(SUBMISSION_TITLE_LOOSE_RE.test("插件提交了两个仓库")).toBe(false);
  });

  it("extractBatchRepos：编号清单 + 正文主页链接 → owner/repo 候选", () => {
    const text = [
      "## 批量收录申请（30件）",
      "1. dsh-constitution-seed — 宪法种子注入器",
      "2. dsh-mind-core — 器灵意识口径闸",
      "11. dsh-legion-pack — 军团包",
      "",
      "全部仓库：github.com/xushilianzhuren → 30仓均挂 dsh-plugin 话题",
    ].join("\n");
    expect(extractBatchRepos(text, "someone-else")).toEqual([
      "xushilianzhuren/dsh-constitution-seed",
      "xushilianzhuren/dsh-mind-core",
      "xushilianzhuren/dsh-legion-pack",
    ]);
  });

  it("extractBatchRepos：正文无主页链接时回退 issue 作者 login", () => {
    const text = "1. dsh-alpha — Alpha\n2. dsh-beta — Beta";
    expect(extractBatchRepos(text, "author-login")).toEqual([
      "author-login/dsh-alpha",
      "author-login/dsh-beta",
    ]);
  });
});
