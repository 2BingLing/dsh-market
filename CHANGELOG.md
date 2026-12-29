# Changelog

本项目采用 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格。标题按版本号与日期排序，最新在上。

## [Unreleased]

### 插件端（`@dsh-market/plugin@0.4.28` / `@dsh-market/core@0.4.24`）+ Web + collector

**FIX：含预发布版本的 engines.dsh 联合范围被丢弃、回退成开发依赖版本（#603）**

- **现象**：`Rheasilvia/dsh-swarmbeat` 声明 `engines.dsh = ^0.3.0-rc.1 || ^0.4.0-rc.1`（同时支持 DSH 0.3 和 0.4），市场卡片却显示「需要 DSH 0.3.0-rc.3」——版本来自 `devDependencies`（source = `dev-dep`）。
- **根因（采集）**：`extractDshEngines` 的 `SAFE_RANGE_RE` 是单一字符集正则，末尾字符类不含 `|` 且要求字母数字结尾 → 任何 `||` 联合范围（尤其含预发布 `-rc.1` 接 `||`）都被判非法 → 丢弃显式 `engines.dsh` 并回退依赖兜底。
- **修复（采集）**：改为按 `||` 分段、每段由比较子句（运算符 + 版本 token，支持 `-rc.x` 预发布与通配）组成的范围形状正则，支持空格/逗号连接与 `a - b` 连字符区间；零外部依赖（collector 不引传递 semver 包）。
- **修复（Web 展示）**：`formatDshRequirement` 遇到联合范围（含 `||`）直接展示完整原文（`需要 DSH ^0.3.0-rc.1 || ^0.4.0-rc.1`），不再 `split("||")[0]` 只显示首段。
- **修复（插件端同源）**：`core/version.ts` 的 `describeRange` 同样改为联合范围展示完整原文；已验证 `satisfiesRange` 本就支持 `||` 联合判定（`0.3.5`、`0.4.0-rc.1` 均判兼容，不误拦安装）。
- **缓存刷新**：`DETECT_RULES_REV` bump 5 → 6，使误判为 `dev-dep` 的存量条目随全量重检恢复 `engines` 声明。
- 测试：collector detect 38/38（#603 有/无 devDependencies 两组 + 多段预发布 + 多子句联合）、core version 21/21（describeRange 联合原文 + satisfiesRange 三段判定）、web dsh-compat 2/2（两段在卡片展示文本都可见 + 单段回归）。ui 0.4.28 抬 core 下限 `^0.4.24`。

### 插件端（`@dsh-market/plugin@0.4.27` / `@dsh-market/core@0.4.23`）

**FIX：官方 @deepseek-ai/* 包被错配到第三方同名条目（#548，installed）**

- **现象**：`scanInstalled` 把官方组合包 `@deepseek-ai/dsh-subagent-codex` / `@deepseek-ai/dsh-timeline` 记到第三方条目 `mjylfz/dsh-subagent-codex` / `houyanchao/dsh-timeline` 名下——出现在「已装」列表且可被「检查更新」，有把官方包替换成第三方同名包的风险。
- **根因**：`OFFICIAL_BUNDLES` 白名单没收录这两个包；`matchMarketPluginInIndex` 的 scoped 退化匹配用 `pkg` 段（`dsh-subagent-codex`）撞上了第三方条目的 `name`，且条目安装命令无 scoped 声明（`github:` 形式）→ 消歧过滤放行。
- **修复**：① `matchMarketPluginInIndex` 的 scoped 退化入口加官方 scope 防护——`@deepseek-ai/*` 一律不参与第三方匹配（比白名单治本，官方新包自动覆盖）；② `scanInstalled` 的 deps/bundles 循环整组跳过 `@deepseek-ai/*`（宿主组件不是市场插件，不进已装列表）。
- 测试：installed 24/24（两个官方包防护、scanInstalled 集成、第三方同名包真实安装不被误伤）。

**FIX：npm 包名安装的插件扫到却匹配不上目录（#549，installed）**

- **现象**：经旧市场（npm `dshmarket`）/命令行/TGZ 安装的插件（`dsh-purge-community`、`@linxin666/dsh-client-ui-skill-explorer`、`@linxin666/dsh-client-ui-task-board`）在「已装」页全部落入「未收录」，无法管理/检查更新——profile 依赖里记的是 npm 包名，而条目 `name` 是仓库名，`name`/`fullName` 匹配永远落空。
- **修复**：`buildMarketIndex` 新增 `byPkg` 反向索引——用 router 的 `extractInstallPkgName` 解析每个条目 `install.commands` 的 npm 包名（支持 scoped、`@latest` 剥离、release TGZ URL 包名）；`matchMarketPluginInIndex` 在 `name` 精确匹配之后、scoped 退化之前查 `byPkg`（条目自声明的安装事实优先于模糊推断）。
- 测试：installed 24/24（#549 三个真实案例 + scanInstalled 集成）。ui 0.4.27 抬 core 下限 `^0.4.23`。

### 插件端（`@dsh-market/plugin@0.4.26` / `@dsh-market/core@0.4.22`）

**FIX：install.commands 围栏配对错位——README 新增 ```text 块后命令整体丢失（#538，collector）**

- **现象**：`kingcharleslzy-ai/dsh-purge` 的 `install.commands` 再次为空（#394 修过一次）——README 明明有标准 release TGZ 安装命令，直装却回退 `pnpm add dsh-purge`（npm 上是 359 字节 stub 占位包）必败。
- **根因**：`extractInstallCommands` 用全局正则 `/```(?:bash|sh|...)?\s*\n([\s\S]*?)```/g` 配对代码块，语言组**可选**且无锚定——README 12 月改版新增「方式一：添加索引源」的 ```text 块后，其**结束 ``` 被误认为下一个代码块的开始**，此后所有围栏配对错位，方式二真正的命令块内容被整体吞掉（实测 `parseInstallCommands` 返回空）。
- **修复**：代码块提取改为**按行解析围栏开合**（`^\s*```` 翻转 in/out），任何语言的块都正确配对；块内非安装命令（如 index.json 索引源）由 `isInstallCmd` 自然过滤。
- 测试：install-parse 7/7（#538 text+缩进 sh 混合实例、多语言块混合）。

**FIX：无命令条目 npm 盲装防呆——registry 探测拦截占位包（#538，core）**

- **问题**：`installPackageName` 在 homepage 非 npmjs 时退化为 `plugin.name` 盲装 npm——对 11059 条无 `install.commands` 的 cordis 条目，npm 上同名占位包（stub）/不存在包必败还可能装错包。
- **修复**：`probeNpmRegistry`——cordis 内置兜底安装前探测 `registry.npmjs.org/<pkg>`：404 → 包不存在；latest 版本 `stub: true` 或 description 含 placeholder/stub/reserved → 占位包。两者跳过盲装直接交 AI 复核（reason 指引 AI 读 README 提取真实命令）；探测网络失败/超时（5s）放行不阻断正常路径。
- 测试：router 33/33（404/stub 拦截 + 网络失败放行 + 原兜底路径 mock 放行）。ui 0.4.26 抬 core 下限 `^0.4.22`。

### 插件端（`@dsh-market/plugin@0.4.25` / `@dsh-market/core@0.4.21`）

**FIX（分发层）：数据超 jsDelivr 20MB 限制——国内镜像拒发，新收录投稿全部「看不见」**

- **现象**：用户报告「正常投稿都没被收录」。排查证实**收录管道完全正常**（11-30 run success，modlens/modsearch/FinShield/Superagent/dsh-brand-define 等 8 个投稿**全部已在数据中**），坏在分发：lite 数据 11-20 起突破 jsDelivr 单文件 **20MB 硬限制**（今日 22.6MB / 25604 条），**国内镜像直接拒发**（实测报 `File size exceeded 20 MB`）——走镜像的用户拉到的数据停在 11-19，之后所有新收录在面板上不可见。
- **修复**：
  - **collector 额外产出 gzip 版**：`plugins-lite.json.gz`（~4.5MB）与 `plugins.json.gz`（~18MB）——jsDelivr 限制按原始文件大小计，gz 文件轻松通过且传输快 5 倍；
  - **core 加载链 gz 优先**：候选顺序 = `lite.gz → full.gz → lite → full`，`parseMarketBody` 按魔数（1f 8b）透明解压，普通 JSON 响应不受影响；自建/自定义数据源不强制 gz（由使用方自行提供）。
  - 数据条目 25604 条全部唯一（无重复收录），增长为真实生态扩张；lite 字段裁剪判据（插件端零访问）未变。
- 测试：core data 三件套 12/12（gzip 解析、gz 候选顺序、镜像回退）；ui 契约 8/8；双端 tsc 干净。ui 0.4.25 抬 core 下限 `^0.4.21`。

### 插件端（`@dsh-market/plugin@0.4.24` / `@dsh-market/core@0.4.20`）

**FIX：scope 包已装检测失效（#408，router/installer 同 #406 家族）**

- **根因**：`installPackageName` 在 homepage 非 npmjs 时退化为仓库短名 `owner/repo`（如 `liustack/modlens`），而 profile 依赖键是 scoped 包名 `@liustack/modlens`——`isInstalled` 的严格 `deps[k]` 查找永远 false：**装好了、运行正常，「已装」页与路由仍判未装**，一键安装继续撞白名单。与 #406（verify.js）同族不同文件。
- **修复**：`isInstalled` 依赖键匹配放宽——完全相等；scoped 键去 `@` 后与 owner/repo 相等（scope=owner 强匹配，scope 不同不认领，防抢归属）；无 scope 键与 owner/repo 的仓库名段相等（#288 场景）。

**FIX：install.commands 抓错——npx 宿主 CLI 归一化 + curl|bash 禁录（#408，collector）**

- **问题**：`liustack/modlens` 的 `install.commands` 抓成了 Antigravity CLI 的环境引导命令 `curl -fsSL …| bash`（必撞直装白名单），真正的命令 `npx -y @deepseek-ai/dsh plugin --profile web add @liustack/modlens@3.27.5` 因 `npx` 开头没被识别。同类：modsearch 两条命令全过不了白名单；全量索引含 curl/wget 的 cordis 条目 111 条、npx 开头 95 条。
- **修复**（collector）：INSTALL_CMD_RE 增加 `npx [-y] @deepseek-ai/dsh plugin` 形态并**归一化为 `dsh plugin …`**（npx 调的就是宿主 CLI，语义等价）；`cleanCmdLine` 过滤「远程脚本下载执行」行（curl/wget 管道 bash）——对 cordis-plugin 从来不是有效安装命令，riskyInstall 评分标记不受影响；`rulesRev` bump 4 使抓错命令的存量条目（modlens/modsearch 等）随重检自动修正。
- **补充**（core）：`extractInstallPkgName` 剥版本尾巴——`@liustack/modlens@3.27.5` → `@liustack/modlens`（scoped 的 `@` 不误剥），此前带版本对账 profile 依赖键必然失败。ui 0.4.24 抬 core 下限 `^0.4.20`。
- 测试：core router 30/30（isInstalled scope 强匹配/防抢归属/无 scope 场景 + 剥版本）、collector install-parse 5/5（modlens 归一化、curl|bash 禁录、modsearch 场景）、issues 28/28（#380 URL 子目录提取）。

### 插件端（`@dsh-market/plugin@0.4.23` / `@dsh-market/core@0.4.19`）

**FIX：release TGZ 安装的冒烟对账 + README 变量下载行过滤（#394）**

- **release TGZ 安装的包名提取**（core）：`dsh plugin add "https://github.com/<o>/<r>/releases/download/v1.7.20/dsh-purge-community-1.7.20.tgz"` 这类版本化 release 安装（dsh CLI 原生支持）此前包名提取失败——落市场短名对账，而实际依赖键是 `dsh-purge-community` → **冒烟验证必然失败**，明明装上了却误报「校验失败/升级 AI 复核」。修复：`extractInstallPkgName` 增加 TGZ 分支，文件名去 semver 尾巴 = 包名（预发布尾巴 `-beta.1` 同样处理；非 semver 文件名用整个 stem，对不上仍有 needAi 兜底不伪报成功）。附带支持**带双引号**的 token（README 命令常带引号）。
- **README 变量下载行过滤**（collector）：`curl … -o "$PURGE_INSTALL_DIR/install.sh"` 这类引用前文 shell 变量的下载步骤，此前被当独立命令收录——单独复制既装不了也误导。`cleanCmdLine` 现过滤「下载类命令（curl/wget/irm/iwr 等）+ 含 `$VAR`/`${VAR}` 引用」的行；自包含的完整下载命令不受影响。
- **核实自动化刷新链路正常**（issue 报告者的疑问）：README 安装命令更新 → 仓库 pushed_at 变化 → 检测缓存失效重检 → 数据次日自动刷新——dsh-purge 实测 11-18 run 已从 1.7.14 刷到 README 当时的 1.7.18，README 现为 1.7.20 将随下轮跟上。前提是作者发版时同步更新 README 的版本号（dsh-purge 已这么做）。issue 时点的 1.7.14 是数据快照滞后，非机制故障。
- 测试：core router +4（TGZ 提取全形态）、collector install-parse 新测试文件（变量行过滤 + 自包含命令不受影响），双端 tsc 干净。ui 0.4.23 抬 core 下限 `^0.4.19`。

### 插件端（`@dsh-market/plugin@0.4.22` / `@dsh-market/core@0.4.18`）

**FIX：已装检测按同名条目消歧，修正重名仓库抢归属（#387，社区 PR 合入）**

- **问题**：市场里同名不同仓库的条目很多（如 `dsh-context` 同时挂着 bowenliang123/dsh-context 5104★ 正牌与 qiangweiliu/dsh-context 0★），`scanInstalled` 的 `byName` 是单值 Map，后者覆盖前者——**用户真正安装的插件被记到 0 星同名条目上，卡片永远显示「安装」而非「已装」**。
- **修复**（PR #387，作者 joyjianglong-coder）：市场索引改 `Map<string, DshPlugin[]>` 保留全部同名候选；新增 `matchMarketPluginInIndex` + `buildMarketIndex`，同名多条目按 `pickBest` 消歧——**安装命令点名该包的条目优先**（作者意图）→ curated → star 数 → fullName 字典序（稳定，结果不依赖索引顺序）；scoped 包防认领：`@dsh-market/plugin` 匹配时过滤掉「自己声明安装另一个 scoped 包」的条目；旧签名 `matchMarketPlugin` 兼容保留，#288 官方包排除闸门原样保留。
- 验证：core 全量 261 项通过（installed 16/16，含新增 5 个消歧用例：点名优先、与索引顺序无关、无命令退热度、scoped 防认领、broken 对照）。ui 0.4.22 同步抬 core 下限 `^0.4.18`，升级插件即自动带上修复。

### 插件端（`@dsh-market/plugin@0.4.21` / `@dsh-market/core@0.4.17`）

**HOTFIX：宿主 0.2.2-rc.2 子代理 API 再变——安装/安全审查必炸 `subagents.list is not a function`（#378）**

- **根因一：`SubagentService.list()` 已被删除**。0.4.20 在 `ai:review` 与 `runAiInstall` 两处写死 `subagents.list()` 拿 provider 名——rc.2 宿主上启动即 TypeError，安装流程根本走不到子代理。修复：新增 `pickSubagentProvider`（能力探测）——`list()` 可用且有结果用之（老宿主原语义）→ `getProvider(name)` 按候选序（spawn/fork/claude-code/codex/acp）探测第一个真实存在的 → `'spawn'` 兜底。**绝不按版本号分支**：npm 上 `@deepseek-ai/dsh-subagent` 发布的是 0.0.1-rc.1，与实机版本完全脱节。
- **根因二：`startActivation` 的 spec 从嵌套改扁平**（修掉根因一后会紧接着炸）。rc.2 的 `prompt` / `parent` 在 spec 顶层；旧垫片按 alpha.2 嵌套形态传 `request: {prompt, parent}` → 宿主读 `spec.parent.id` 直接 TypeError。修复：`startSubagent` **扁平先试、失败回退嵌套**，两形态全失败抛**原始扁平错误**（不掩盖真因）。返回值无 `sessionId` → `childId` 即持久化子会话 id，`sessionQuery.readSession(childId)` 轮询与 `interrupt(childId, …)` 取消路径均与宿主一致（报告者已实测）。
- **附带修复：`detectActiveProfile` 写死落 `"web"`**（core）。桌面端不设 `DSH_PROFILE` 环境变量，settings.json 被写成 `{"profile":"web"}`——已装校验、`resolveNpmRegistry` 全部指向不存在的 profile 目录。探测链增加一层兜底：**profilesDir 下恰好一个有效 profile 目录（含 package.json）时采用它**；多个或扫描失败仍回默认（不乱猜）。单 profile 桌面端用户从此自动对准真实 profile。
- 测试：core 247 全绿（detectActiveProfile 兜底 +5：env 优先、唯一 profile 采纳、多 profile 不猜、空壳回默认、目录缺失）；垫片回归 8/8（rc.2 扁平 spec 一次成功、嵌套宿主回退、全失败抛原始错误、getProvider 探测与兜底）。报告者 qzin123 的补丁已实测验证，本版按其思路落地。

### 插件端（`@dsh-market/plugin@0.4.20` / `@dsh-market/core@0.4.16`）

**FIX：「验证」三类误报（#365）——scope 短名不匹配、技能被误标 cordis、bundles 安装恒显「重启后生效」**

- **scope / 短名不匹配误报 broken**（core）：`verifyCordis` 用市场短名（如 `plugin`）严格比对 profile 依赖键（`@dsh-market/plugin`）→ 永远查不到，市场自身等带 scope 的包恒判「校验失败」。匹配放宽为「完全相等 或 末段相等」，并用**命中的真实依赖键**读 `node_modules`（短名直读会 miss）。
- **技能被误标 cordis-plugin 的兜底**（core）：索引把 `huashu-design` / `nuwa-skill` 标成 cordis-plugin（实际以 git clone 落到技能目录），按 cordis 走 profile 依赖校验必然失败。`verifyActivation` 增加技能目录兜底——`type=cordis-plugin` 但 `skillsDir/<name>` 存在时按技能验证。
- **bundles 安装恒显「重启后生效」**（core，报告者评论补充）：`dsh plugin add` 装进 `dsh.profile.bundles` 的插件，bundle 自带的 cordis.patch.yml 由 loader 启动时合成、**不出现在用户层 patch 文件** → `isPatchApplied` 恒 false，重启多少次都显示「重启后生效」。增加判定：已在 bundles + `node_modules/<pkg>/package.json` 的 mtime 早于本次进程启动 → 已加载（live）；本次会话刚安装/重装仍正确显示 restart。
- **数据源头修复**（collector，报告者建议 3 采纳）：`SKILL.md + package.json 判 cordis` 的改判规则（#95）增加例外——README 安装命令是技能形态（`npx skills add` / `git clone` 到 skills 目录）时保留 skill 判定（命令形态是作者意图的最直接信号）；检测缓存引入 `rulesRev` 规则版本号（rev 2），老缓存自动失效重检，huashu-design / nuwa-skill 等存量误标条目随下次收录跑自动修正。
- 测试：core 247 全绿（verify +7：scope 短名、bundles live/restart 语义、技能兜底、broken 对照）、collector 108 全绿（isSkillInstallCommand +3）；报告者描述的 `plugin` / `huashu-design` / `nuwa-skill` / 真未安装对照场景全部按预期。ui 0.4.20 同步抬 core 下限 `^0.4.16`，升级插件即自动拿到修复后的验证逻辑。

### 插件端（`@dsh-market/plugin@0.4.19`）

**HOTFIX：core 依赖下限收紧 `^0.4.10` → `^0.4.15`（#352，0.4.17+ 配旧 core 启动即 SyntaxError）**

- **根因**：0.4.17 起 `plugin/lib` 具名导入 core 0.4.15 的新导出（`filterInstallCommands` / `normalizeDshProfileCommands`），但 ui 对 core 的依赖范围还是 `^0.4.10`——已有 lockfile 解析到 core 0.4.10–0.4.14（满足范围）时，升级 plugin 不会顺带升 core，启动即 `SyntaxError: does not provide an export named 'filterInstallCommands'`，且版本号层面一切"正常"，极难自查。全新安装解析到 0.4.10–0.4.14 之间任何版本同样失败。与 #241（schema `"*"` 通配）同款教训，属于发布纪律漏洞：**具名导入新导出的发版，必须同步抬依赖下限**。
- **修复**：`@dsh-market/core` 范围收紧为 `^0.4.15`；受影响用户升级 plugin 到 0.4.19 后 `pnpm install` 即自动拉到合规 core，无需手动 `pnpm add @dsh-market/core@^0.4.15`。
- **防回归守卫**：`package-range.test.ts` 新增 2 项——ui 对 core 的范围下限 ≥0.4.15（注释写明原因）；已发布包必须带 `repository.url` 指向本仓库。
- **repository 元数据补齐**（#352 小建议采纳）：core / plugin 的 `package.json` 补上 `repository` / `homepage` / `bugs` 字段，npm 页可直接跳转仓库与 issue 区。

### 插件端（`@dsh-market/plugin@0.4.18`）

**FIX：设置页「目标 Profile」回显 + 三处 profile 硬编码展示跟随实际设置（#343）**

- **主 bug**：设置页「目标 Profile」输入框初始值硬编码 `'web'` 且全文件从未从 settings 同步——保存成功后重开面板/刷新页面/重启 harness 仍显示 `web`，让人误以为设置没保存（宿主实际生效值一直是对的，`settings` RPC 可查）。修复：设置页初始化 effect 读取 `settings` 回显已保存值（与保存写的 `settings:update` 同源）。报告者 song-v79 的根因分析与修复建议完全正确，照单采纳。
- **顺带同类硬编码**（报告者列出的两处 + 自查一处，均纯展示、不影响实际安装目标，实际目标始终取 `settings.profile`）：
  - 安装弹窗兜底命令 `dsh plugin --profile web add <pkg>`（插件无 README 安装命令时展示）→ 跟随目标 profile；
  - 安装弹窗文案「目标：装进 web profile」→ 动态生成；
  - （自查）插件自更新的手动兜底命令 `dsh plugin --profile web add @dsh-market/plugin@latest` → 同样跟随。
- 实现：面板级新增 `targetProfile` 状态（`loadAll` 时读 `settings`，保存后随 `onChanged` 刷新），贯穿安装弹窗与自更新提示；设置页回显独立读取，编辑保存后即时一致。

### 插件端（`@dsh-market/plugin@0.4.17` / `@dsh-market/core@0.4.15`）

**HOTFIX：T1 兜底安装链路三连修——白名单整批拒绝、T1 沙箱悖论、转交误报成功（#320）**

- **白名单逐条过滤，不再整批连坐**（core）：collector 从 README 解析出的混合命令批（如 dsh-context 的「`add` + `update`」两条）此前任一条不过白名单就**整批**拒绝，白白升级 T1 烧 token。新增 `filterInstallCommands`：非法命令**丢弃不执行**（安全语义严格不变——丢弃即不执行），合法子集照常零 token 直装；全被丢才升级 T1（原因带丢弃明细）。丢弃动作写操作日志，可解释不静默。原 `guardInstallCommands`（整批判定）保留给「用户已确认命令」的受控执行场景。
- **`--profile` 归一化**（core）：README 命令常带作者机器的 profile（如 `--profile web`），与用户实际目标 profile 不一致——照原样执行会装进错误/不存在的 profile。`routeInstall` 现将 `dsh plugin` 形态命令的 `--profile` 统一归一为目标 profile（缺省则注入），保证装对位置且冒烟对账一致。
- **T1 沙箱悖论消除**（plugin）：T1 子代理此前要**亲自执行**安装命令，但子代理继承宿主会话的 workspace-write 沙箱、写不了 `~/.dsh/profiles`——EPERM 结构性必败（#320 实测，`package.json.lock` 打不开）。改为**子代理只诊断**（提示词改为「安装命令诊断器」，绝对禁止执行命令/安装/写文件），宿主进程收到 verdict 后：profile 归一 → 白名单过滤 → 真正执行 → 冒烟验证 → 成功才学配方。与 `ai:install:reviewed` 的宿主受控执行模型对齐；白名单全被丢的 verdict 绝不执行，按失败处理并给手动指引。
- **转交状态不再误报成功**（plugin client）：旧版「已交给 AI 助手安装」绿色对勾与真成功无法区分（#320 报告者以为装好了实际没装）。改为中性「已转交 AI 助手处理…正在确认安装结果」，轮询到宿主代执行终态后才显示真实成功（对勾）/失败（原因 + 重试入口）；步骤条同步不再提前打勾。
- **断线恢复真正生效**（plugin client）：`PENDING_INSTALL_KEY` 此前在 RPC 返回的 `finally` 立即清除，恢复轮询（`ai:install:status`）从未触发过——现在 T1 转交后保留到终态，面板关闭/刷新重开可接续；宿主侧新增 `pendingT1Installs` 登记，`ai:install:status` 能看到转交中的安装（此前转交即「消失」，面板永远等不到终态），`ai:install:cancel` 也能终止后台代执行。
- 测试：core 全套 260 项通过（command-guard +4 逐条过滤、router +4 profile 归一化）；#320 原始命令批已在 dist 产物上复现验证（`add` 保留 / `update` 丢弃 / `--profile web`→`desktop` / 白名单通过 → 零 token 直装）。

### 插件端（`@dsh-market/core@0.4.14`）

**HOTFIX：「已装」漏判——名字不带 dsh 前缀但已收录的插件永远不显示已安装（#288）**

- **根因**：`scanInstalled` 扫描 profile 依赖与 bundles 时有两道前置闸门，未过则直接跳过；闸门用的 `looksLikeDshPlugin` 是纯名字形态判断（`dsh-` 前缀 / `@dsh` / `@deepseek-ai/dsh` / 含 `dsh-`）。名字不带 dsh 但确实已被市场收录的插件（如 `billion-context` → `ranxianglei/billion-context`、`@liustack/modlens` → `yukitakasama/modlens`）在进入市场匹配之前就被丢弃，「已装」Tab 与已安装标记永远不出现。
- **修复**：闸门放宽为**或**关系——名字形态像 DSH 插件，**或**能直接在市场目录命中（目录本身即白名单）；`react` / `lodash` 等非收录普通包仍被跳过。
- **官方包泄漏防护**（报告者实测踩到的坑）：`matchMarketPlugin` 的 scoped fallback 会把官方包 `@deepseek-ai/dsh-web-app` 误命中第三方同名条目 `frankshi2024/dsh-web-app`——放宽判断**之前**保留 `OFFICIAL_BUNDLES` 前置排除，官方包绝不进入结果。
- 装后校验（`verifyAfterInstall`）复用 `scanInstalled`，从市场装此类无前缀插件时的同源问题一并修复。新增守卫测试 3 项（deps 识别+普通包跳过、bundles 识别+官方包泄漏防护、scoped 无前缀命中），全套 253 项通过。

### 插件端（`@dsh-market/plugin@0.4.16` / `@dsh-market/core@0.4.13`）

**HOTFIX：更新检测与安装同源——镜像源下「可更新但永远装不上」（#265）**

- **根因**：检测固定走官方 npmjs（`fetchNpmLatest` 写死 `registry.npmjs.org`），安装走 pnpm 用户配置的镜像源（如 npmmirror）——官方已有 2.0.10 而镜像还停在 2.0.9 时，面板显示「可更新」，`@latest` 安装装回的仍是已装版本，判为失败；且失败提示固定猜 `minimumReleaseAge`，把用户引向无关设置。
- **检测与安装同源**：新增 `resolveNpmRegistry(profileDir, runner?)`——在 profile 目录跑 `pnpm config get registry`（解析链 = 项目 .npmrc > 用户 ~/.npmrc），探测结果进程级缓存，失败兜底官方源；`checkUpdates` / `checkSelfUpdate` / `applyUpdate` 全部接收 `registry` 并传给版本探测。镜像未同步时不再显示「可更新」（只显示安装源里真正存在的更新）。
- **假更新提示改为同源语义**：`applyUpdate` 的版本探测改用安装源后，"最新版已发布但未装上"只可能来自 pnpm 解析层拦截，提示语明确附上当前 profile 的 `minimumReleaseAge` 值，不再误导。
- 调用侧（plugin）在 update:check / update:self / applyUpdate 三处解析并传入 registry。新增守卫测试 5 项（registry 探测/兜底/缓存、按 registry 分桶缓存、checkUpdates 串接）。

### 插件端（`@dsh-market/plugin@0.4.15` / `@dsh-market/core@0.4.12`）

**cordis 配置透传（#249 后续）**

- `apply(ctx, config)` 接住宿主传入的用户配置：在 profile 的 `cordis.patch.yml`（或 `--patch` overlay）里给 `id: dsh-market` 的条目写 `config.dataSource`（`remoteUrl` / `liteUrl` / `localPath` / `cacheTtlMs`），即可定向覆盖数据源；优先级 cordis config > 环境变量 > 默认 Pages 地址。已在 0.2.1-rc.2 真机验证：`--patch` overlay 注入 marker 地址，启动日志确认到达 resolveConfig。
- 新增 `DSH_MARKET_DEBUG=1` 启动诊断：打印实际生效的数据源与来源（cordis config / env / 默认）——#249 这类"版本号正常但数据源不对"的问题从此可自查。
- 老宿主 / 未配置场景 config 为 undefined → 走默认值链，行为与 0.4.14 完全一致。

### 插件端（`@dsh-market/plugin@0.4.14` / `@dsh-market/core@0.4.12`）

**HOTFIX：国内可达性——数据源多镜像 + 可配置 + packs 不阻塞渲染（#249）**

- **数据源多镜像回退**：取数候选从「lite/全量两个 Pages 地址」扩为「每个地址 + jsDelivr 双镜像（`cdn.jsdelivr.net` / `fastly.jsdelivr.net` 的 gh 分支路径）」。背景：绑定自定义域名 dsh.market 后，Pages 会把 `2bingling.github.io/dsh-market/*` **301 到明文 `http://dsh.market/*`**——原先「仓库路径永久有效」的假设失效，而 dsh.market 在国内直连基本不可用（实测 lite 10MB 180s 下不完、9KB 404 要 20s+），两个候选全部超时 → 面板永远加载中。jsDelivr 同文件 1.7–7s。gh 分支引用缓存 12h，市场数据每日更新一次，最坏滞后半天，可接受。
- **单源超时 15s → 30s**，配合多源切换：慢速管道下单源 15s 本来就下不完，多源下单源快速失败才有意义。
- **记忆地址失效可自愈**：`resolvedRemoteUrls` 记住的地址失败时清记忆、全量重探其余候选（此前只试记忆地址，一旦劣化就死锁在那）。
- **数据源可配置**：`resolveConfig` 支持 `DSH_MARKET_REMOTE_URL` / `DSH_MARKET_LITE_URL` 环境变量（优先级：cordis config.dataSource → 环境变量 → 默认 Pages）。用户遇到网络问题不再无解。自定义源不自动套镜像（jsDelivr 上没有对应文件）。
- **packs 同待遇**：`fetchPacksData` 此前单源无缓存，慢网下拖住列表渲染（实测 6.3s）。改为多源候选 + 磁盘缓存（fresh 直接用 / 全部失败回退过期缓存），客户端 `loadAll` 同步解耦——列表三件套先渲染，packs 异步补齐，不再互相拖。
- 新增镜像回退测试 4 项（镜像接管 + 记忆、记忆失效重探、env 覆盖 + 自定义源不套镜像、packs 缓存兜底）。

### 插件端（`@dsh-market/plugin@0.4.13` / `@dsh-market/core@0.4.11`）

**HOTFIX：schema 依赖范围收窄（#241，`"*"` 通配可解析到缺 `./zh-intent` 的旧版致 core 加载即崩）**

- `plugin/core` 的 `@dsh-market/schema` 由 `"*"` 收窄为 `"^0.1.4"`，`plugin/ui` 由 `"^0.1.3"` 同步抬到 `"^0.1.4"`，`web` 的 `"*"` 一并收窄（monorepo 内用，纯一致性）。0.1.3 及以下要么缺 `./zh-intent` / `./zh-taxonomy` 子路径导出（≤0.1.2），要么子路径指向未编译的 `.ts`（0.1.3，node_modules 下被 Node 拒绝）——此前通配会让 pnpm 把旧版 hoist 到根目录，core 一加载就抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`，市场入口整个消失且版本号层面毫无异常。
- 下限钉 **0.1.4** 而非报告建议的 0.1.3：0.1.3 的子路径指向 `src/*.ts` 本身就是坏的（见 #241「相关的另一半问题」，0.1.4 改为 `dist/*.js` 才修好）。
- 新增守卫测试（`plugin/core/test/package-range.test.ts`，4 项）：已发布包的 schema 范围禁止通配且下限 ≥0.1.4；workspace schema 的 exports 必须提供两个子路径且指向 `dist/*.js`；workspace 版本满足下限——防止将来再改回通配。

### 插件端（`@dsh-market/plugin@0.4.12` / `@dsh-market/core@0.4.10`）

**HOTFIX：DSH `0.2.1-alpha.2` 兼容（#228，0.4.11 在 alpha.2 上安全模式安装全灭）**

- **子代理双版本垫片**（新增 `plugin/ui/src/subagent-compat.ts`，含 5 项回归测试）：alpha.2 重构子代理服务——`subagents.start(name, request)` 变为 `startActivation({provider, label, request, signal, delivery})`，返回 `{childId}` 且必须显式 `delivery: 'caller' | 'parent'`。垫片按**能力探测**（`typeof startActivation`）双兼容、不猜宿主版本号；`ai:review` 与 `runAiInstall`（T1 安装）统一走垫片——安全模式强制走 T1，因此 0.4.11 在 alpha.2 上「任何安装都不可能成功」的阻断级问题（`TypeError: subagents.start is not a function`）就此消除，alpha.1 宿主行为不变。
- **取消路径语义修复**：alpha.2 的 abort signal 只在「初始消息被收件箱接受」之前有效，之后子代理成为独立常驻 agent——只 abort 会出现「UI 显示已取消、子代理继续跑完消耗额度」。取消时补 `interrupt(childId, {kind:'ancestor', agent})`，失败降级 `{kind:'user', parentSessionId}`；`interrupt` 不存在（旧宿主）安全降级为仅 abort。新增 `activeChildAgents` 登记表，安装/审查的完成、取消路径同步清理。
- **diag:snapshot 宿主侧补洞**：0.4.11 客户端 `buildDiagText` 一直在调 `diag:snapshot`，但 dispatch 漏了这个 case（core 的 `buildDiagSnapshot` 从未接进来）——「复制诊断」永远显示「诊断 RPC 失败：未知方法: diag:snapshot」，让用户误以为宿主已无响应。补齐 case，实现与 cli.ts 同名命令一致（只读本地、字段级容错）。
- **classifyFailure 新增 `incompatible` 分类**（core，0.4.10）：`TypeError` / `is not a function` 此前落进 unknown（「原因没能自动识别」），真实原因完全不可见——现单独分类为「插件与宿主版本不兼容（宿主接口变更）」并给出更新指引，keyLines 照常透出原始错误文本。

**修复：中文分类与热门标签无法组合**

- 搜索 Tab 选中「中文分类」后（无关键词的浏览态），热门标签的选择被整段忽略——浏览分支只应用了类型筛选，丢了标签 AND 过滤。现在分类成员会再过一层热门标签 AND（与 RPC 搜索路径的 matchesTags 同口径），分类 × 标签 × 类型三维可任意组合。


### 修复

- **@dsh-market/schema 0.1.4：exports 指向编译产物（#192）**——0.1.3 的 exports 直接指向 `./src/*.ts`，Node 运行时对 node_modules 下的 TS 不做类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），裸 Node 消费者无法加载；此前 0.1.2 纯类型（导入即擦除）未暴露。现在 schema 走 tsc 构建产出 `dist/*.js + *.d.ts`，exports（`.` / `./zh-intent` / `./zh-taxonomy`）带 types 条件指向 dist，`prepublishOnly` 自动构建。⚠️ 发版纪律更新：**改 schema/src 后必须先 `npm run build`（或任一消费者的 tsc 会拿到旧 dist）**，与 core 的 dist 纪律一致。

### 插件端（`@dsh-market/plugin@0.4.10` / `@dsh-market/core@0.4.9` / `@dsh-market/schema@0.1.3`）

**P5 备份与恢复（本地 JSON 导出 / 导入合并，WebDAV 后置）**

- core 新增 `backup.ts`：`buildBackup` 导出已装清单（含市场 id + 人可读名称快照）/ 收藏 / 设置为 JSON；`importBackup` 导入**合并恢复**——只补装缺失的插件（走 T0 确定性路由 routeInstall，零 LLM），绝不动后来装的；已下架/未收录条目归入 `unmatched` 如实报告，不静默丢弃。备份**绝不含凭据**（GitHub token 只存浏览器 localStorage）。
- 导入前形状校验（`isBackupFile`）：坏文件在动手之前报「不是有效的备份文件」，不会装到一半炸。
- RPC 新增 `backup:export`（Host 构建备份对象，客户端触发浏览器下载）与 `backup:import`（合并恢复 + 操作日志留痕）；设置 Tab 新增「备份与恢复」卡片（导出 / 导入 / 结果摘要与失败原因）。

**§5.3 中文原生体验层收尾（词典卫生 + 数据侧 alias + 中文分类进插件端）**

- **词典卫生·词边界匹配**：召回词支持 `#` 前缀标记（如 `#ai`）——名称/简介侧按 token 匹配而非子串，标签侧仍精确。9145 条真实数据审计驱动全量精化：AI大模型 facet 1602→962（email/main 等 713 条 `ai` 子串误报清零）、自动化 1888→196（`ip`/`web`/`log`/`dev`/`code` 等 40+ 裸词全部 token 化）；新增 `isTokenTerm` / `rawTerm` / `tokenInText` 共享助手（schema 导出）。
- **数据侧 alias 扩展**：高频中文标签挖掘驱动——新增 6 个意图（MCP / 桌宠 / 数据分析 / 多模态 / 提示词 / 报告生成），并给既有意图补标签别名（语音输入→语音识别、视觉理解/图像识别→图片、版本控制→Git、内容创作→写作文案等 12 处）；「自动化」标签（1863 条 / 20.4%）加入 collector 宽泛标签黑名单（每日管道渐进生效）。
- **中文分类进插件端**：`matchTerms` / `buildZhFacets` 下沉到 `schema/src/zh-taxonomy.ts`（泛型适配全量 `score.total` 与 lite `scoreTotal` 两种数据形状），web 与插件端共用同一份实现；插件版搜索 Tab 新增 teal 色「中文分类」chips 行（top 12 + 选中置顶，单选 facet，可与关键词搜索组合过滤），与 web TagPanel 同一词典、同一强弱信号定义。构建提速：小写字段缓存后 9k 条 facets 约 0.43s。
- core `search.ts` 扩展词扫描同步支持词边界召回词（`rawTerm` 后标签精确 0.15 / haystack token 命中 0.3），三端匹配语义一致。

**N7 Windows/系统细节**

- `recipe.ts` 环境探测 `spawnSync` 补 `windowsHide`（防 Windows 上逐工具探测闪控制台窗口）；`installer.ts` PowerShell 删除兜底补 `-ExecutionPolicy Bypass`（Restricted 策略机器上 inline 命令也可能被拦）；`host.ts` 宿主版本探测的 npm 全局目录候选新增用户 `~/.npmrc` 的 `prefix=` 读取（大量 Windows 用户不设 env 只写 .npmrc）。windowsHide（realRunner/cli.ts）与 pnpm ≥11 `allowBuilds` 键此前已覆盖。

**N6 数据加载失败态可读化（web）**

- 数据加载失败不再只 `console.error` 留白：显示真实原因（含 HTTP 状态码）+ 耗时 + 「重试」按钮，并提示数据托管在 GitHub Pages。

### 市场侧（web 端）

**详情页深链与多标签页打开（#185）**

- 插件卡 / 整合包卡 / 本周精选卡由 `div onClick` 改为真实 `<a href>`：右键「在新标签页打开」、中键、Ctrl/⌘+点击由浏览器原生处理（#185 的直接诉求）；普通左键仍拦截为 SPA 跳转，保留即时切换与 #103 列表滚动恢复，不会整页重拉 plugins.json。卡片内收藏星标补 `preventDefault`（否则点收藏会触发跳转）。
- 新增 `web/src/lib/deeplink.ts`：查询参数路由 `?plugin=<id>` / `?pack=<id>` / `?view=guide|quiz`。SPA 跳转同步写 URL（pushState），浏览器前进/后退按 URL 恢复视图；详情页可直接分享/收藏，刷新 `?plugin=xxx` 数据就绪后直达详情，无效 id 清参数回列表，加载失败时保留 URL 供重试后恢复。
- 选型为查询参数而非 hash 路由：GitHub Pages 零配置、URL 更干净，且不与页内 `#market` / `#pack-list` 锚点抢占 hash 语义（popstate 对纯锚点滚动按 search 未变跳过）。
- 详情页标题行新增「复制链接」按钮（复用 copy-btn 与 copied 反馈）；`a.card` / `a.feature-card` 补 `display: block` 等抹平锚点默认样式；顶部「评分体系」与页脚「评分说明」同步变为真实链接。

**中文意图搜索接入 Web（§5.3 第一层收尾）**

- 中文意图词典从 `plugin/core` 迁至 `@dsh-market/schema`（新增子路径导出 `./zh-intent`），core 留 re-export 垫片、既有导入路径不变——三端共用同一份词表，杜绝分叉漂移。⚠️ **发版顺序**：这是 schema 首个值导出，core 下次发版前必须先发含词典的 schema。
- `web/src/lib/zh-search.ts`：主查询包含匹配 + 意图扩展**加性合并**（标签精确/名称命中为强信号全收；简介子串弱信号仅在强信号 <15 时补位；总量封顶 60——实测 "note" 类短词子串在全库可召 660 条噪声）→ 两者皆空 Fuse 兜底。搜「记事本」能召回 notes/笔记 类插件，与插件端行为对齐。
- 搜索区下方新增提示行「已按「记事本」扩展匹配，另有 N 个相关结果」。已知取舍：短英文召回词（memo/note）会带进 memory 类近义结果，精化依赖后续的中文标签体系。

**中文分类 facet（§5.3 第二层：中文标签体系第一片）**

- TagPanel 新增「中文分类」行：zh-intent 词典的 92 个意图（覆盖 ≥3 个插件）作为中文语境分类维度， teal 色区分于数据 tag；单选 facet，与搜索/标签/多维筛选 AND 组合。
- 展示层推导（`web/src/lib/zh-taxonomy.ts`）：零 schema 改动、不等 06:00 采集，词典更新即时生效；强信号（标签精确/名称含召回词）保证 browse 精度；构建约 0.7s，异步补齐不阻塞首屏。
- 与搜索共用 matchTerms 强弱信号定义（zh-search 重构为同一匹配器）；词典随首轮校准收掉「记事本」的 `memo` 召回词（"memo" ⊂ "memos/memories" 导致 memory 类工具污染 facet 前排，297 → 116 条，真笔记应用浮出）。
- 已知取舍：「AI大模型」含裸词 `ai`（17.7% 覆盖，email/main 等子串误报）——短词精化与 alias 扩展列入词典卫生后续项。

### 修复

- **issue 自动回复永久卡死（#179 暴露）**：`reply-issues.mjs` 的防重复判定对 issue 下所有评论做「已收录」子串匹配——提交者补充说明里一句"此证据不代表本市场已收录"即触发误判，bot 每轮跳过、issue 静默挂起。现只检查 `github-actions[bot]` 自己的评论；已挂起的队列无需清理，下次定时运行自动补回复并关闭。

### 市场侧（web + collector，随采集渐进生效）

**跨生态标注（#169 建议四，E2）**

- 背景：SKILL.md 是跨宿主通用格式，主要面向 Claude Code 等其他 AI 宿主的仓库会因此混入市场（如 ruflo 给自己打 `dsh-plugin` topic 反向 SEO）。
- collector 新增 `detectCrossEcosystem`：skill 型 + Claude 生态强信号（topics / 描述 / README 宿主特征）且描述未自述服务 DSH → 写入 `crossEcosystem` / `crossEcosystemHint`（可选字段）。规则在 7,333 条真实数据上校准：命中 23/128 skill，DSH 自述条目全部豁免。**只标注不降分不拦截**。
- Web 卡片与详情页类型胶囊旁显示中性灰「跨生态」标记；「复制安装提示词」自动附加跨生态告诫（随 T1 子代理生效，插件端无需发版）。

**无解析命令条目的预期说明（#169 建议三前置事实修正，E1）**

- 详情页安装区对 `install.commands` 为空的条目（当前 26.1%）新增说明：插件端将按类型标准方式安装（skill 克隆到技能目录 / cordis 按包名装入 profile），失败时交 AI 兜底复核。
- 事实修正：#169 称这类条目"T0 必走兜底→失败"，实际插件端自 0.4.x 起有内置确定性安装路径（`installSkill` / `installCordis`），无命令 ≠ 不能一键安装；本说明按真实行为表述。

## [0.4.9] - 2026-09-16

### 插件端（`@dsh-market/plugin@0.4.9` / `@dsh-market/core@0.4.8`）

**🛡 可取消（#165 建议三）**

- core：`CommandRunner`/`InstallOptions`/`RouteOptions` 增加 `AbortSignal`；abort 后停止重试、不跑冒烟，错误信息为「安装已取消」。
- ui：`ai:install` 注册 installId → AbortController；新增 `ai:install:cancel` RPC；T0 正在运行的子进程立即终止，T1 子代理随 signal 终止（与 10 分钟硬超时合并为 `AbortSignal.any`）；取消后不学配方、不记成功。
- 面板「运行中」阶段新增**取消安装**按钮，取消后回到确认页。

**🛡 审查与安装分离（#165 建议二）**

- 安全模式重构为三段式：**AI 只读审查**（零执行零写入，消灭"边审边装"的沙箱悖论）→ **审查报告**（风险清单 + 将执行命令 + 需手动执行命令）→ **用户确认后宿主受控执行**。
- 审查建议命令宿主执行前**仍过 `guardInstallCommands` 白名单**（安全不变量）：白名单内自动执行，白名单外返回 manual 由用户手动操作。
- 新增 RPC：`ai:review` / `ai:review:poll` / `ai:install:reviewed`；取消链路全程可用。

**⚠ 市场侧风险标记（#165 建议五）**

- collector 识别 install.commands 中的远程脚本执行与全局安装形态，写入 `install.risky` / `riskyReasons`（可选字段，随采集渐进生效）。
- Web 卡片 ⚠ 徽章 + 详情页醒目警示；插件端确认弹窗同步提示。**只标记不降分**——避免误伤 nvm/rustup/bun 等正当安装方式；执行层白名单已保证这类命令不会被自动运行。

**其他**

- B2 补回项残留零分回补：事故期被冻结的 `practical=0` 条目（#153 残留 1045 个）在补回后自动做 README 回补重评分，失败则维持旧评分下轮再试。
- core 217 测试、collector 131 测试全过；三端 tsc 通过。

## [0.4.8] - 2026-09-15

### 插件端（`@dsh-market/plugin@0.4.8` / `@dsh-market/core@0.4.7` / `@dsh-market/schema@0.1.2`）

**安全修复：T0 直装命令白名单（#165，外部安全报告触发）**

- 事故：T0 直装在宿主进程无沙箱执行 README 解析出的任意命令——`curl|bash` 已真实发生（写工作区与用户目录、`npm -g` 装 619 个包、装完还失败只留副作用）。
- core 新增 `command-guard`：**白名单**只放行三类受限形态——`dsh plugin add`、克隆插件自身仓库（目标限技能目录）、非全局 registry 安装；管道执行远端脚本、全局安装、链式/重定向、URL 源包名一律拒绝。
- 路由层配方与解析命令双路接入安全门：被拦截命令不执行、不做内置静默兜底，升级 T1 复核并告知 AI 不得原样重试；T1 协议新增禁令——不得重定向包管理器全局/缓存目录绕过沙箱（写不进就如实报告失败）。
- 安装确认弹窗**默认展示**直装将执行的完整命令（原藏在「高级」折叠里，用户点安装前看不到）。
- core 216 测试全过（新增 11）。

**🛡 安全模式扫描扩项：网络暴露与信任围栏（QVD-2026-57410 实证攻击面）**

- 扫描清单新增 e 项：公网暴露（`0.0.0.0` 绑定 / 云服务器部署 / ngrok、frp、cloudflared、`ssh -R` 等反代隧道命令）与 Host/Origin 信任弱化（`allowedHosts` 通配、`disableHostCheck`、`X-Forwarded-*` 全信任、诱导关闭信任围栏）。
- 明确远程访问正确姿势：**服务留本机 + 隧道回连**，不把服务端口暴露公网。

**便捷度口径如实化（#137）**

- 新增 `usageNeedsConfig`：区分「安装需配置」与「使用需配置模型（可能产生费用）」；卡片徽章三态（需配置 / 装后需配模型 / 开箱即用）、AI 安装提示词与解释层文案同步。

**文档**

- 根 README 安全模式描述原地融合网络暴露扫描与隧道回连建议；`plugin/core` 新增 README（npm 包页面不再空白）；README 版本支持策略与 `DSH ≥ 0.1.5` 徽章随本版同步到 npm 包页面。

## [0.4.7] - 2026-09-10

### 插件端（`@dsh-market/plugin@0.4.7` / `@dsh-market/core@0.4.6`）

修「打开面板要等 6–8 秒」：**有过期缓存时前台 59ms 返回**（旧实现同场景要重下整份索引，实测 8461ms），冷启动传输量降 56%。

**修复：磁盘缓存写了却从不读（首次打开的 6–8 秒等待）**
- `fetchMarketData` 是**远程优先**，磁盘缓存只在远程失败时兜底 —— 于是每个 DSH 进程首次打开面板都要重新下载整份索引。缓存设施（`writeCache`/`readCache`/`cacheAge`/`cacheTtlMs`）其实早已就绪，但 `readCachedData` **在生产代码里没有任何调用点**（只有它自己的定义和一个单测引用）。等于读路径从未接线。
- 新增 `loadMarketData()`（stale-while-revalidate）并接入插件宿主：未过期缓存直接返回、**不发网络请求**；过期缓存立即返回旧数据 + 后台刷新（下次打开即最新）；无缓存才前台等。实测过期缓存场景前台 **59ms** 返回。`data` RPC 新增 `stale`/`ageMs` 便于 UI 提示。
- 远程地址记忆从模块级变量改为按 cfg 的 `WeakMap`，避免不同数据源/测试之间互相污染。

**新增：瘦身索引 `plugins-lite.json`（冷启动传输 -56%）**
- 全量索引已达 12.49 MB 原始 / **2.79 MB gzip**，而插件端只读取其中一部分字段。新增 `core/lite.ts` 的裁剪投影，collector 额外产出 `plugins-lite.json`：**4.17 MB 原始 / 1.20 MB gzip（原始 -66%、gzip -56%）**。
- 裁剪判据不是拍脑袋：对 `plugin/core/src`、`plugin/ui/src`、`schema/src` 逐字段做 `.字段名` 属性访问扫描（剔除注释），**零访问**的字段才裁剪（`readmeSummary` 一项就占全量 17.4%，另有 `topics`/`score.breakdown`/`score.explanation`/`createdAt`/`updatedAt`/`repo`/`language` 等）。
- **漂移安全网**：`core/test/lite.test.ts` 用等价性测试锁死 —— 同一批插件分别喂全量与瘦身数据，`recommend()` 与 `search()` 的结果（含 relevance / tagHits / reasons）必须逐项一致。将来谁新读了被裁字段，测试立刻变红。
- **上线顺序安全**：插件端**优先取 lite、404 自动回退全量**，所以在数据管道尚未产出该文件时不会把插件打挂；命中的地址按 cfg 记忆，不会每次重撞 404。
- 顺带修正 `fetchPacksData` 的地址推导：旧写法 `replace(/plugins\.json/)` 在 lite 地址上不命中，会去把 `plugins-lite.json` 当成 packs 拉。

**修复：`plugin/ui` 的类型检查一直校验的是已发布的旧 core**
- `node_modules/@dsh-market/core` 存在一份 registry 实体副本（0.4.2，早期 `plugin/core` 版本低于 `^0.4.0` 时 npm 嵌套所致），**遮蔽了工作区链接** —— 于是 `plugin/ui` 的 typecheck 从未真正校验本地 core 源码。已清理该嵌套副本与 lockfile 中对应条目，现解析到 `plugin/core/dist`。
- 运行时不受影响（profile 里是 junction，本来就指向本地）；仅类型检查失真。

**构建/CI**
- `plugin/core/dist` 被 `.gitignore` 忽略，而 CI 是 `npm ci` → `npm run collect`、无构建步骤；collector 现在运行时依赖 core 的构建产物，故 workflow 显式补上 `npm run build -w @dsh-market/core`（否则 collect 会以找不到模块失败、当日无数据更新）。
- workflow 同步 `plugins-lite.json` 到 `web/public` 并纳入 `git add`。

**文档**
- 补齐**最低 DSH 版本要求**（原先 README 完全没写）：`README.md` 新增 `## 环境要求`、`README.en.md` 新增 `## Requirements`。
- 新建 `plugin/ui/README.md` —— 该文件原先不存在（`files` 里列着它），导致 npm 包页面一直空白。

## [0.4.6] - 2026-09-10

### 插件端（`@dsh-market/plugin@0.4.6` / `@dsh-market/core@0.4.5`）

适配 DSH 0.1.5：**同一份产物同时兼容 ≤0.1.4 与 0.1.5+**，新版走标准面板入口，旧版行为不变。

**新增：双路面板入口 —— 新版走标准入口，旧版保持原样（同一份产物）**
- client half 按宿主能力探测后二选一注册，互斥：
  - **0.1.5+**（`layout.selectPanel` 存在）→ `sidebar.panellist`（左栏导航图标）+ `main`（中央面板，`key` 与 panellist 的 `id` 同名 `dsh-market`）。这就是 0.1.5 更新日志所说的「面向插件作者的标准化 web ui 扩展入口」。
  - **≤0.1.4**（layout 只有 `attachPanels/toggleSidebar/openDetails/closeDetails`）→ `sidebar.footer.action` + `shell.overlay`，行为与升级前完全一致。
- 探测点选 `layout.selectPanel`：两代 `root` slot 的子节点也不同（旧版 `conversation`/`details`，新版 `main`/`rightbar`），若只看 slot 名会误判；`selectPanel` 是 0.1.5 独有的方法，判据干净。`inject` 增加 `layout`，保证探测时它已就绪（两代都 `provide('layout')`，不会把插件挂死在等待上）。
- `MarketPanel` 增加 `mode: 'overlay' | 'main'`：main 模式嵌进中央列（无遮罩、卡片填满、`onClose` → `layout.selectPanel(null)` 回对话），overlay 模式保持原居中模态。原有 `if (!open) return null` 与各 `useEffect` 的 `open` 依赖在两代都成立（main 模式由 layout 决定挂载，恒为打开）。
- 新增 `plugin/ui/test/client-dual-path.mjs`：直接加载构建产物 `lib/client.js`，用两代假 ctx 各 apply 一次，断言注册的 slot 名、`panellist.id === main.key`（契约硬约束，对不上点击会抛错）、两路互斥、layout 缺失时安全降级、以及 bundle 未引入 `react` 以外的外部模块。`plugin/ui` 的 `npm test` 已接入（`pretest` 先构建）。

**修复：场景推荐丢失会话标题（0.1.5 上的静默退化）**
- `sessionQuery.readTitle()` 在 0.1.5 改为**直接返回标题字符串**（旧版返回 `{ title }`）。原写法 `t?.title ?? ''` 在字符串上取 `.title` 恒为 `undefined`，导致「猜你喜欢」的标题信号永久丢失且不报错。现按两种形态兼容取值。

**修复：安全模式（`ai:install` + `security: true`）必崩**
- 该分支跳过 T0 时 `t0` 为 `null`，而度量上报里写的是 `t0.reason` → `TypeError`。已改为 `t0?.reason`（同函数下方本就用可选链）。

**改进：子代理归属改用 `agents.roots()`**
- 0.1.5 起 `agents.list()` 含可继续对话的子代理，`list()[0]` 可能取到子代理；`roots()` 只返回顶层 agent。两处调用点改为 `roots?.() ?? list?.() ?? []`（旧版无 `roots` 时自动回退，向后兼容）。

**清理：过时/失效的插件元数据与构建外部清单**
- `package.json`：移除顶层 `dshClient` 字段——DSH 的 `parseDshClient` 只读 `pkg.dsh.client`（0.1.0-rc.8 / 0.1.1-rc.2 / 0.1.5-rc.1 三版均已核对），该字段从未被读取。
- `package.json`：`dsh.client.inject` 由 `[dsh-client-runtime, dsh-client-locale, dsh-client-ui-slots]` 清空——这两个包在 0.1.5 已不存在（旧版也从不消费该字段），插件的 client bundle 实际只 `require("react")`。
- `tsdown.config.ts`：外部清单对齐 0.1.5 壳层真实静态种子表（`react*` / `@deepseek-ai/cordis` / `dsh-client-store` / `dsh-client-ui-slots` / `dsh-client-ui-primitives` / `dsh-client-ui-dockkit`），移除已消失的 `dsh-client-runtime` 与 `dsh-client-web-react`，裸 `cordis` 改为 `@deepseek-ai/cordis`。

**改进：市场插件判定不再认 `dshClient`**
- `collector`：`isCordisPackageJson` 移除 `dshClient` 分支——只有该字段的包在 DSH 上不会被加载，列为可用插件属误报（同时含 `dsh.bundle.patch` 或 cordis 依赖的仓库仍照常命中）。
- `core/verify`：装后四态验证的 `hasClient` 只认 `dsh.client`；仅有 `dshClient` 的包不再被判成 `restart`（"重启后生效"），而是 `inert` 并明确提示「旧版声明字段，装上不会生效」。
- 新增测试：`collector/test/detect.test.ts`、`plugin/core/test/verify.test.ts` 各补一例锁定新语义。

## [0.3.1] - 2026-08-21

### 插件端（`@dsh-market/plugin` / `@dsh-market/core`）

**修复：已装 Tab 无法识别带 scope 的 npm 包（issue #56）**
- `scanInstalled` 匹配对 `@scope/pkg` 归一化：`pkg` 对齐仓库名 `name`、`scope/pkg` 对齐 `owner/repo`（GitHub owner 大小写不敏感）。
- 复现例 `@nanmicoder/dsh-agent-teams`（仓库 `NanmiCoder/dsh-agent-teams`）此前落入「未收录市场」且「检查更新」失效 → 现在正确归属「已安装」并可检测更新。
- 新增 `plugin/core/test/installed.test.ts`（7 用例）。

**改进：插件自身更新改「引导式」（不再运行中就地执行）**
- `update:self` 的 apply 不再在 harness 运行中执行 `dsh plugin add`（Windows 上覆盖自己必卡），改为返回 `needsManual + manualCommand`；
- 面板「获取命令」按钮：复制停 harness 后的命令行并提示，杜绝「更新中」卡死。

## [0.3.0] - 2026-08-21

PoC 落地：装后生效验证、构建脚本放行、假更新防误报、周度失效扫描(**P0**)。

### 插件端（`@dsh-market/plugin` / `@dsh-market/core`）

**新增：装后四态生效验证（verify）**
- 安装/更新后读取 profile 真值 `dsh.profile.bundles` + 已装包 `dsh.bundle`/`dsh.client` 声明 + `cordis.patch.yml` 现状，判定 `live / restart / inert / broken` 四态并附原因与建议动作。
- 「已装」Tab 新增**「验证」按钮**与四态徽标（已生效/重启后生效/未成为插件层/校验失败）。

**新增：构建脚本放行（builds）**
- 解析 pnpm `Ignored build scripts:` 被拦包名 → 按 pnpm 主版本自动选键（≥11 `allowBuilds` map / 10 `onlyBuiltDependencies` 数组）→ **增量合并**写 `<profile>/pnpm-workspace.yaml`（保留原内容）。
- 更新/安装失败时识别构建被拦 → 自动放行并重试一次。

**新增：假更新防误报（update）**
- 更新改为 `update:apply`：更新前后真实版本 / HEAD commit 对比，杜绝"点了更新版本没动却显示成功"。
- 被 pnpm `minimumReleaseAge` 发布年龄门槛挡住时给出原因，并提供「放宽门槛（0）并重试」。
- skill 目标用 HEAD commit 而非时间戳判定"上游无新提交"。

**修复：运行中 profile 的安装/卸载/更新卡死**
- 识别 `EPERM / EBUSY / 文件被占用` 类失败并**立即失败、不再重试**（此前最多 3×180s 假死），并提示"请先停止 harness 或改用未运行的 profile"。

**内部：**
- 核心层新增导出：`verify.ts`（装后验证）、`builds.ts`（构建放行）、`yaml-block.ts`（pnpm-workspace.yaml 行级增量编辑）、`applyUpdate / readMinimumReleaseAge / writeMinimumReleaseAge`。
- `fetch` 缓存键按 fetch 实例隔离（修复测试注入时的跨用例缓存污染；生产行为不变）。
- RPC 新增：`verify`、`update:apply`、`update:relax`、`builds:approve`（向后兼容，仅新增）。

### 数据管道（仓库内，未发布 npm）

**新增：decay-scan 失效条目扫描（只报不删）**
- 每周一扫描已收录插件：仓库消失 / 归档 / 变 fork / 长期停更（默认 270 天）→ 汇总到单个跟踪 issue「🗑️ 失效插件周报（只报不删）」，全部健康则自动关闭。
- 新增 `collector/src/decay.ts`、`decay-cli.ts`、`.github/workflows/decay-scan.yml`、`scripts/decay-report-issue.mjs`。

## [0.2.1] - 早期版本

插件端基础能力：5-Tab 面板（推荐/搜索/收藏/已装/设置）、一键安装（skill/cordis 路由 + 快照回滚）、更新检测、场景推荐、AI 代理安装、GitHub 绑定加星；collector 每日收录 + 五维评分 + 中文化。
