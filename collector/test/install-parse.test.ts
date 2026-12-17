/**
 * install-parse 单元测试：README 安装命令提取
 * #394 · 变量引用的下载行过滤（`curl -o "$PURGE_INSTALL_DIR/install.sh"` 依赖前文变量，
 * 单独收录既装不了也误导）
 */
import { describe, expect, it } from "vitest";
import { parseInstallCommands, normalizeDshCliCmd } from "../src/install-parse.js";

describe("#394 · 依赖 shell 变量的下载行过滤", () => {
  it("dsh-purge 实例：curl 引用 $PURGE_INSTALL_DIR 的行被过滤，dsh add 命令保留", () => {
    const readme = [
      "## 安装",
      "",
      "先设置变量：",
      "",
      "```sh",
      'export PURGE_INSTALL_DIR=~/.dsh/profiles/web',
      'dsh plugin --profile web add "https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/v1.7.20/dsh-purge-community-1.7.20.tgz"',
      'curl -fSL --connect-timeout 20 --max-time 90 "https://raw.githubusercontent.com/kingcharleslzy-ai/dsh-purge/master/scripts/install.sh" -o "$PURGE_INSTALL_DIR/install.sh"',
      "```",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toContain("dsh-purge-community-1.7.20.tgz");
    expect(r.commands[0]).not.toContain("install.sh");
  });

  it("不含变量的 curl 行不受影响（完整自包含的下载命令保留）", () => {
    const readme = [
      "## Install",
      "",
      "```sh",
      "curl -fsSL https://example.com/install.sh -o /tmp/install.sh",
      "```",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toContain("curl -fsSL");
  });
});

describe("#408 · npx @deepseek-ai/dsh 归一化 + curl|bash 禁录", () => {
  it("liustack/modlens 实例：npx -y @deepseek-ai/dsh plugin 归一为 dsh plugin", () => {
    const readme = [
      "## Install",
      "",
      "```sh",
      "npx -y @deepseek-ai/dsh plugin --profile web add @liustack/modlens@3.27.5",
      "```",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toBe("dsh plugin --profile web add @liustack/modlens@3.27.5");
    expect(normalizeDshCliCmd("npx @deepseek-ai/dsh plugin --profile web add x")).toBe(
      "dsh plugin --profile web add x",
    );
  });

  it("Antigravity CLI 的 curl|bash 环境引导行不再被收录（modlens 实例）", () => {
    const readme = [
      "## Install",
      "",
      "If you don't want to sign up, use the Antigravity CLI:",
      "",
      "```sh",
      "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      "```",
      "",
      "Or install the plugin with dsh:",
      "",
      "```sh",
      "npx -y @deepseek-ai/dsh plugin --profile web add @liustack/modlens@latest",
      "```",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).not.toContain("curl");
    expect(r.commands[0]).toContain("add @liustack/modlens");
  });

  it("modsearch 场景：npx skills add 保留、curl|bash 过滤", () => {
    const readme = [
      "## Install",
      "",
      "```sh",
      "npx skills add liustack/modsearch",
      "curl -fsSL https://example.com/cli/install.sh | bash",
      "```",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toEqual(["npx skills add liustack/modsearch"]);
  });
});

describe("#538 · 围栏按行解析（未识别语言块的结束 ``` 不再吞掉后续命令块）", () => {
  it("dsh-purge 实例：方式一的 ```text 块 + 方式二缩进 ```sh 命令块共存，TGZ 命令完整提取", () => {
    const readme = [
      "## 安装",
      "",
      "**让 AI 安装**，把下面这句话发给能操作本机的 Agent：",
      "",
      "> 帮我把 https://github.com/kingcharleslzy-ai/dsh-purge 的最新稳定版装到我正在用的 DSH。",
      "",
      "### 方式一：DSH 官方界面（首次安装）",
      "",
      "1. 打开 DSH 的「插件 → 发现 → 添加索引源」。",
      "2. 在「添加索引源」粘贴这一行：",
      "",
      "   ```text",
      "   https://kingcharleslzy-ai.github.io/dsh-purge/index.json",
      "   ```",
      "",
      "3. 核对仓库后点「安装」。",
      "",
      "### 方式二：DSH 官方 CLI（首次安装）",
      "",
      "```sh",
      'dsh plugin --profile web add "https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/v1.8.13/dsh-purge-community-1.8.13.tgz"',
      "```",
      "",
      "本项目通过 GitHub 发行，**不要替换成 `add dsh-purge` 或 `add dsh-purge-community`**。",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toContain("dsh-purge-community-1.8.13.tgz");
    expect(r.commands[0]).toContain("releases/download");
    // index.json 索引源（text 块内）不误收录为安装命令
    expect(r.commands[0]).not.toContain("index.json");
  });

  it("text 块在前、多语言块混合时配对不错位", () => {
    const readme = [
      "## Install",
      "",
      "```text",
      "some-index-url",
      "```",
      "",
      "```sh",
      "pnpm add @scope/pkg",
      "```",
      "",
      "```bash",
      "npm install other-pkg",
      "```",
    ].join("\n");
    const r = parseInstallCommands(readme);
    expect(r.commands).toEqual(["pnpm add @scope/pkg", "npm install other-pkg"]);
  });
});
