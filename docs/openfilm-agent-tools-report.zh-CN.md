# OpenFilm 给 Agent 的工具：运作方式、约定与「AI 全自动剪片」全流程分析

> 范围：仓库 `D:\openfilm`（版本 0.4.0，commit 715c3a6）。本文只做分析，没有改动任何代码。
> 路径约定：除非写了完整路径，`src/`、`studio/`、`plugins/`、`manual/`、`bin/`、`library/`、`scripts/`、`SPEC.md` 都在 `packages/openfilm/` 下；桌面端代码（`pi-*.mjs`、`agents.mjs`、`connectors.mjs`、`chat/src/…` 等）在 `apps/desktop/` 下。行号是阅读时的位置，后续提交可能会让它们偏移几行。
> 标记：**[文档]** 表示 skill / 提示词 / 注释里明确写了；**[推断]** 表示由代码行为推出、文档没有直接说。

## 0. 结论先说

1. **OpenFilm 没有一个"自动剪辑算法"。** 所谓 AI 全自动剪片，是一个通用 coding agent（内置的 Pi agent，或 Claude Code、Codex 等）读了 OpenFilm 的系统提示词和 skill 之后，用几条 CLI 命令"看、听、找素材"，然后**亲手写 `film.html`**（一个 HTML 文件就是整部片子），再用 `look` 检查、`render` 出片。剪辑判断全部来自模型本身。
2. **工具面很小，靠约定撑起来。** agent 实际只用到：shell（跑 `openfilm` 命令）、读写文件、`ask` 提问、以及可选的 MCP 连接器。OpenFilm 自己提供的是 `openfilm` 这条 CLI：`open / look / render / get / skill(s)` 加插件命令（`edit add`、`canvas`、`color …`）。
3. **约定是核心资产。** 片子格式（`<section>` = 轨道、`#t=in,out` = 裁切、CSS 动画 = 运动）、页面契约（画面只取决于 t）、链接约定（`film.html#t=12,16`）、"人的修改优先"的合并规则、付费调用的幂等重跑，这些让 agent 能安全地在一个人同时编辑的工程上工作。
4. **有几项"看起来像自动剪辑"的能力其实不存在或不对 agent 开放**：对个人素材的内容语义搜索、给 agent 的镜头切分命令、自动去静音/去口癖、说话人分离、对个人素材的节拍检测、agent 使用模板。详见 5.5。

## 1. 总体架构

```
┌──────────────────────── 桌面 App (Electron, apps/desktop) ────────────────────────┐
│  Chat 面板 (chat/src)                     Studio (packages/openfilm/studio)        │
│  ├ 人的引用 → 编号链接 + <studio_references>   ├ 时间线 / 画布 / 调色 / 放映 工作台      │
│  ├ agent 回复里的链接 → 药丸(pill)             ├ HTTP API 127.0.0.1:4747             │
│  └ 每轮快照/撤销、kept 通知                    └ 实时预览 film.html，三方合并人的修改    │
│                 │ ACP (ndjson JSON-RPC, stdio)                    ▲                │
│                 ▼                                                │ /api/get 等     │
│  Agent 进程：Pi(内置) / Claude Code / Codex / Copilot / …          │                │
│    工具：read · bash|powershell · edit · write · ask · MCP 连接器   │                │
│    PATH 里有 <DATA>/bin/openfilm ──────────── openfilm CLI ────────┘                │
│                                              (bin/openfilm.mjs)                    │
│  MCP 连接器"门"：127.0.0.1 随机端口代理，OAuth token 只在 App 里                       │
└───────────────────────────────────────────────────────────────────────────────────┘
               工程文件夹：film.html · *.html(页面) · assets/ · .film/(工具专用)
```

- agent 和 OpenFilm 之间**只有两条通道**：文件系统（读写 `film.html`、页面、`assets/`）和 `openfilm` CLI 的 stdout/stderr。Studio 通过监视文件变化看到 agent 的修改。
- 终端里的外部 agent 也能用，入口 skill 只有一句：`Run npx -y openfilm@latest and follow what it prints`（`D:\openfilm\skills\openfilm\SKILL.md`）。

## 2. 工具清单

### 2.1 Agent 进程本身拿到的工具

| 工具 | 来源 | 说明 |
|---|---|---|
| `read` | Pi 内置 | 读文件（含图片，`look` 的联系表就是靠读图"看"的） |
| `bash`（Windows 上为 `powershell`） | Pi 内置 | 跑 `openfilm …` 命令的唯一途径。Windows 用 PowerShell 是因为 Pi 的 bash 在 Windows 上要 Git Bash（`apps/desktop/src/pi-config.mjs:186-192`） |
| `edit` / `write` | Pi 内置 | 改 `film.html`、写页面 |
| `ask` | OpenFilm 自定义扩展 `openfilm-ask` | 1–3 个问题，每题 2–5 个选项，可多选；走 ACP `elicitation/create`，人在 Chat 里点选；没回答时返回 "Not answered: decide yourself…"（`pi-agent.mjs:330-382`） |
| `<server>_<tool>` | 扩展 `openfilm-connectors` | 每个 MCP 连接器的工具都转成原生工具，名字最长 64 字符（`pi-connectors.mjs:13,26-67`） |
| 隐藏扩展 | `openfilm-images`、`openfilm-log` | 图片按 32 MB 预算缩放；把模型请求写到 `.film/logs/<turn>.model.jsonl`（`pi-agent.mjs:118-142,192-237`） |

工具列表的组装：`agentTools()` 返回 `['read', bash|powershell, 'edit', 'write', 'ask']`（`apps/desktop/src/pi-config.mjs:190-192`），会话里再拼上连接器工具名（`pi-agent.mjs:242-246`）。Claude Code、Codex 等外部 agent 用它们自己的工具集，OpenFilm 只往它们的 PATH 里放 `openfilm` 命令、把 MCP 连接器作为 `mcpServers` 传过去（`agents.mjs:1643-1648`）。

### 2.2 `openfilm` CLI 命令（`bin/openfilm.mjs`）

| 命令 | 作用 | 关键行为 |
|---|---|---|
| `openfilm`（无参数） | 打印系统提示词 + 可用 skill 列表 | `asRun(systemPrompt(where) + promptSkills(), RUN)`（`:123-130`）。外部 agent 就靠这一步"装载"OpenFilm |
| `open <folder\|git-url>` | 在 Studio 里打开/新建工程 | 拒绝代码工程（看到 package.json 等清单文件就拒绝）；GitHub/GitLab 地址会先拉取（`:226-269`）。App 内运行时隐藏此命令 |
| `look [t\|a-b…] [file] [--full] [--loudness=N]` | 看片：联系表、单帧、片段、素材、成片检查、响度 | 详见 3.2 |
| `render [a-b] [--format] [--loudness=-14]` | 出片 | 降低进程优先级 `setPriority(10)`，分块可续跑，详见 3.3 |
| `get <verb> …` | 找素材、生成素材、转写、搜索 | 交给 `studio/client.mjs` 的 `getMedia`（`:155-163`），详见 2.3 |
| `skills` / `skill <name>` / `skill add\|remove` | 列出 / 打印一个 skill 全文 / 增删 | 系统提示词要求"做某事前先完整读对应 skill" |
| `<plugin> <cmd>` | 运行插件命令 | 如 `openfilm edit add`、`openfilm color look`（`:150-154`，`src/plugin-commands.mjs:31-84`） |
| `publish`、`update`、`doctor` | 发布插件、更新、自检 | 与剪辑无关 |

辅助行为：
- 没装 Chromium 时自动安装 headless shell（`:314-322`）；检查 ffmpeg（`:324-332`）。
- `look` / `render` 会找到工程，若 `.film/opened` 不存在就先打开 Studio，并在 stderr 打印 kept 通知（`:297-311`，`:142-147`）。
- 参数解析带范围检查（`:169-196`），`USAGE` 与每条命令的帮助在 `:9-106`。

### 2.3 `openfilm get` 动词（`studio/server/get.mjs:72-154` 的 VERBS 表）

| 动词 | 用途 | 落地位置 / 备注 |
|---|---|---|
| `my-media [--prompt] [--kind video\|image\|audio] [--limit]` | 搜人自己的素材（常用文件夹 + 本机链接进来的文件） | **按文件名、文件夹、生成时的提示词匹配，不看画面内容**（`media-library-get.mjs:24-26,67-68`）。在 CLI 进程里跑 |
| `music-search` / `sfx-search` / `sticker` | 搜 OpenFilm 自带的 CC0 离线库（音效约 5,400 条，贴纸 1,587 个） | 离线关键词打分 + 可选在线语义检索，RRF 融合；每条结果说明"有/缺"提示词的哪些部分（`src/library-search.mjs:150-211`） |
| `--take <id>`（任一搜索动词） | 把选中的结果拷进工程 `assets/` 并说明用法 | 总在 CLI 进程里跑 |
| `tts` / `voice` | 配音 | `assets/audio/vo/…` |
| `music` / `sfx` | 按提示词和时长生成音乐、音效 | 走人配置的服务 |
| `asr --src <file>` | 转写，带逐词时间戳 | 默认本地 Whisper，免费、不上传；在素材旁写同名 `.vtt`；VTT 比源文件新就跳过（`get.mjs:327-328`），`--force` 重做 |
| `cutout` | 抠像 | 本地 BiRefNet |
| `image` / `video` | 生成图片 / 视频 | `video` 很贵，必须人在 Studio 里确认（见 4.5） |
| `image-search` / `video-search` | 图库搜索（pixabay、pexels） | |
| `web-search` / `web-fetch` | 网页搜索/抓取（tavily、brave、keenable） | 只在 agent 自己没有网页工具时才列出 |
| `call` | 调用人自己接入的服务 | |

通用参数：`--via <provider>` 指定服务、`--model` 指定模型（必须在该服务的模型列表里，`get.mjs:350-354`），**只有人要求时才用**；`--fresh` 强制重新生成并付费；`--force` 用于 asr、video。

### 2.4 插件命令

| 命令 | 插件 | 作用 |
|---|---|---|
| `openfilm edit add <file…>` | edit | 把文件追加到对应轨道末尾：视频/图片进最后一条画面轨，声音进最后一条声音轨；静图 4 秒（`STILL_SECONDS = 4`）；拒绝网页、锁定轨、工程外文件；用 ops 写入并打印 `film.html#<id>  src, N s from A s on track T`（`plugins/edit/add.mjs:3-14,24,41-107`） |
| `openfilm edit look` | edit | 转调 `openfilm look`（`plugins/edit/look.mjs`） |
| `openfilm canvas` / `canvas apply '<steps>'` / `canvas add <file…>` | canvas | 打印画板 / 增改连删节点 / 把文件放上画板。节点类型 note、file、image、video、sfx、music、tts、cut、group（`plugins/canvas/canvas.mjs:17-43`） |
| `openfilm color look\|input\|balance\|match\|filter` | color | 测曝光 IRE、白平衡、饱和度、肤色色相、镜头间跳变并存示波器图；设输入变换；写 ASC_CDL 平衡；同场景匹配；套库里的 look（`plugins/color/skills/color/SKILL.md:54-79`） |

screening（放映）插件**不给 agent 任何命令或 skill**（`"skills": []`），它是人看片、圈点问题的工作台，圈点变成发给 agent 的链接（`studio/ui/src/plugins/screening/screening-model.ts:36-41`）。

### 2.5 MCP 连接器

- 一个连接器就是带 `.mcp.json` 的插件，取第一个 http server（`apps/desktop/src/main.mjs:789-795`）。现有：adobe、canva、dropbox、frameio、notion、vimeo。
- 登录：OAuth 2.1 + PKCE、RFC 7591 动态注册、RFC 8252 回环重定向；token 用 safeStorage 封存到钥匙串/DPAPI（`connectors.mjs:86-98`，`main.mjs:476`）。
- **"门"**：App 在 127.0.0.1 随机端口开一个带秘密路径的代理，转发时补上 token，agent 永远看不到 token（`connectors.mjs:145-200`）。
- **写操作要人点头**：非 `readOnlyHint` 的 `tools/call` 弹原生对话框（允许一次 / OpenFilm 打开期间允许 / 不允许），显示截到 700 字符的输入 JSON；拒绝时返回 `isError` 和 "The person did not allow X in Y this time…"（`connectors.mjs:206-225`，`main.mjs:466-473,797-808`）。

### 2.6 Studio 插件 API（给插件开发者，不直接给 agent）

`openfilm/studio` 模块提供 `project(id).film.read() / write(ops, rev)`、`addTo`、`links`、`open`、`provide`、`topBar`、`chat.refer / select / hover`、`blocks`。插件可以有自己的 `server.mjs`，挂在 `/api/plugins/<id>/`（`plugins/README.md`）。agent 通过插件的 `bin` 命令间接用到它，例如 `edit add` 内部就是 `editProjectFilm(root, rev, ops)`。

## 3. 工具是如何运作的

### 3.1 系统提示词与 skill 怎么送到 agent 手里

**同一份文本，三条路**（`src/system-prompt.mjs:9-14`）：

1. 终端里的 agent 跑 `openfilm`（无参数），stdout 里就是提示词 + skill 列表。
2. App 内置 agent（Pi，`HARNESS_AGENTS = ['openfilm','byok']`，`agents.mjs:151`）把它作为 system prompt（`systemPromptOverride`，`pi-agent.mjs:181-189`）。
3. 其他 App 内 agent：Claude Code 走 `_meta.systemPrompt.append`（`agents.mjs:1410-1419`），Codex 走 `developer_instructions`（`agents.mjs:215-245`）；不支持注入的 agent 在第一条消息前加一句"run `openfilm` with no arguments and follow what it prints"（`agents.mjs:178-186`）。

`SYSTEM_PROMPT.md` 用 `<!-- in a terminal | in the app | everywhere -->` 分节，`systemPrompt(where)` 按环境取段（`system-prompt.mjs:20,26-33`）。要点：

- 终端：`openfilm open <folder>`，再用 agent 自带浏览器打开地址。
- App：只在工程文件夹里工作；用人的语言简短回复，不写代码、命令、路径；人的引用以编号链接到达，agent 回的链接显示为药丸；只改被要求的；自己做合理选择；没看过之前不说"好了"。
- 通用：做事前先完整读该 skill，以及它依赖的 skill（`openfilm skill <name>`）。

**skill 的挑选与排序**（`src/skills.mjs`）：
- 根集合是已启用插件的 `[...requires, ...skills]`；一个插件都没开时是 `['film','media']`（`:727,735-743`）。核心排序 `CORE_SKILLS = ['film','media','canvas']`（`:681`）。
- `requiredSkills` 做 DFS：每个 skill 排在它依赖的 skill 之后、只出现一次；缺失的依赖会记录是谁要的；环会被丢弃（`:696-721`）。
- 列表格式 ``- `name` (after …): description``（`promptSkills`，`:840-847`）；单个 skill 全文包在 `<skill name= full-name= folder= requires=>` 里（`:878-882`）；`asRun` 把文中的 `openfilm` 改写成实际可执行的命令，例如 `npx -y openfilm@latest`（`:870`）。

**每种 agent 的 skill 投递方式**（`apps/desktop/src/agent-skills.mjs:1-31,321-378`）：

| Agent | 方式 |
|---|---|
| Claude Code | plugins + skillOverrides |
| Codex | `.agents/skills` + `CODEX_CONFIG` |
| OpenCode | `OPENCODE_CONFIG_CONTENT` |
| Qwen | `QWEN_CODE_SYSTEM_DEFAULTS_PATH` |
| Copilot | `COPILOT_SKILLS_DIRS` |
| Pi（openfilm、byok） | `additionalSkillPaths` + 名字顺序，关闭 Pi 自己的 skill 发现（`noSkills`） |
| 其他 | 不投递，靠 `openfilm` 的输出 |

**PATH 上的 `openfilm`**：App 在 `<DATA>/bin/openfilm(.cmd)` 写一个小脚本，用 App 自带的 Electron 以 Node 模式运行（`ELECTRON_RUN_AS_NODE=1 OPENFILM_NO_UPDATE_CHECK=1`），并把自带 ffmpeg 放在前面（`openfilm-command.mjs:31-71`）。Claude Code 会重置 PATH，所以另写 `CLAUDE_ENV_FILE` 再把 bin 加回去（`:79-84`）。

### 3.2 `look`：agent 的"眼睛"

入口 `src/look.mjs:25-240`，按参数分派：

| 用法 | 产出 | 实现 |
|---|---|---|
| `look` | 全片联系表 12 帧 + 波形 + 声音列表 + 确定性检查 | 12 帧以两轮**打乱顺序**绘制，用 blockDiff 比较（`SAME_LIMIT 32`，`shared.mjs:421-436,513`），不一致就说明页面违反"画面只取决于 t"；同时检查剪辑点和重叠 |
| `look 4.5` | 一帧全尺寸 | 画两次比对 |
| `look 3-6`、`look 8.4-8.8 26.5` | 片段/多个时刻，每个 3 帧 | |
| `look assets/a.mp4` | 素材联系表 + 波形 | `lookMedia`（`look.mjs:431-495`）；30 秒以上有声素材会提示先 `get asr`（`:498-511`） |
| `look --full` | 逐帧看渲染结果 | `lookRendered`（`:393-405`）+ `watch.mjs:7-68`：一次 ffmpeg 解码出 96×54@10fps 与 64×36@原帧率灰度帧，检测白闪、跳帧、闪烁、6 秒以上静止、黑场 |
| `look --loudness=-14` | 离交付响度差多少 | `loudness.mjs` |

- 图片输出：JPEG，长边 ≤1568 px；有透明时用 PNG（`look.mjs:336-350`），放在 `.film/cache/<sub>`（`shared.mjs:136-140`）。agent 用 `read` 读图，就"看到"了。
- 片子不合法时抛 FrameError，报错位置是 `film.html:<行号>`（`shared.mjs:81-85`，`film-doc.mjs:1076-1080`，常见属性错误提示 `ATTRIBUTE_HINTS` 在 `:662-688`）。

**渲染引擎**（look 和 render 共用）：Playwright 启动 chromium-headless-shell（`host.mjs:349-376`），每个浏览器最多 24 个页面（`browser-pool.mjs:10-90`）。每帧流程：等页面暴露 `window.film` 最多 10 秒，再等 `ready`（`host.mjs:689-722`）→ seek：设时间、调 `frame(t)`、等视频 `requestVideoFrameCallback` 和 2 个 rAF，单帧超时 60 秒（`:733-762`）→ CDP `captureScreenshot`（`:776-795`）。页面报错会被监听并上报（`:641-651`）。

### 3.3 `render`：出片

- 格式：mp4（x264 crf 16，AAC 192k）、webm（VP9 yuva420p，可带透明）、mov（ProRes 4444）（`src/render.mjs:25-29`）。
- 输出：整片到 `<工程>/<文件夹名>.mp4`；指定区间时到 `.film/cache/render/`（`:256-258`）。
- 并行：每个 worker 按 1.5 GB 内存估算，最多 4 个（`:612-647`）；运动模糊用 tmix 混合子帧（`:687-767`）。
- 编码器：按系统探测硬件编码器 VideoToolbox / NVENC / QSV / AMF / MF，先试编码再用（`encoders.mjs:48-52,170-216`），失败按链回退（`render.mjs:498-523`）。
- **直通路径**：片子只有普通素材时跳过浏览器、直接用 ffmpeg（`direct.mjs:74-123`），并对比画面确认一致（`BLOCK_APART = 24`、`FRAME_APART = 1.8`，`:432-523`）。
- **可续跑**：按 10 秒一块（至少 16 块）切，每块有签名，存在 `.chunks-<hash>`，14 天后清理（`render-resume.mjs:14-205`）。崩溃或睡眠后**用同样参数再跑一次**就只补没画完的部分；主动取消会清掉分块。
- 响度：EBU R128，默认 −14 LUFS / −1 dBTP，允许 −70 到 −5，最多 3 遍（`loudness.mjs:8-16,63-77`）。合并与响度在 `render.mjs:527-556`。

### 3.4 `get`：一条命令背后的三种执行路径

```
openfilm get <verb> …  ──►  studio/client.mjs getMedia
   ├─ my-media、--take ............ 在 CLI 进程里直接跑
   ├─ 库搜索 music/sfx/sticker ...... Studio 在线 → POST /api/get/library；否则 CLI 里跑
   └─ 其余（服务类）................ POST /api/get {folder, verb, args, via, model, yes}
                                     Studio 监听 127.0.0.1:4747，地址和密钥在 ~/.openfilm/run.json
                                     请求头 x-studio-key；Studio 没开就 ensureStudio 拉起
```

- 不流式：进度行随一次性回复返回（`client.mjs:35-53,156-191,248-267,374-461`，`get.mjs:880-939`）。
- 服务挑选：`providers/index.mjs:74-138`；新增第三方服务就在 `<sharedHome>/providers/<id>/provider.mjs` 按 `providers/contract.mjs` 写一个模块（`get.mjs:198-201`，`providers/added.mjs`），密钥在 `~/.openfilm/providers.json`（`keys.mjs`）。
- 产出记录：生成的素材记在 `.film/media-made.json`（`media-made.mjs`），文件指纹索引在 `.film/media.json`（`media-index.mjs`，指纹 = 大小 + 3 块 64 KB 的 SHA-256，前缀 `f1-`，`src/media-fingerprint.mjs:17,38-61`）。
- 转写细节：Whisper Small / Large v3 Turbo，经 transformers.js 在 WASM 里跑，`return_timestamps:'word'`，30 秒分块、5 秒重叠，中日韩按字计时（`src/local-asr.mjs:3-9,73`）；VTT 断行规则：每行最多 20 格，停顿 ≥700 ms 断行（`transcripts.mjs:298-323`）。

### 3.5 写 `film.html`：agent 与人同时编辑

agent 有两种写法：

1. **直接改文件**（最常见）：用 `edit`/`write` 改 `film.html`。Studio 发现外部写入后先等它稳定，再和人在 Studio 里的修改做三方合并（`studio/server/film.mjs:97-116`，`person-edits.mjs:250-320`）。
2. **通过 ops**：插件命令（如 `edit add`）调用 `editProjectFilm(root, rev, ops)`。`rev` 是全文 sha256 的前 16 位十六进制（`film.mjs:30`）；写入是比较后替换（`replaceIfStill`），最多重试 10 次（`:128-143`，`person-edits.mjs:524-540`），rev 过期时服务端变基并返回 `rebased`（`film.mjs:152-166`）。op 类型有 set、move、insert、remove、split、props、stage、fields、track、track-layout、reorder、captions、uncaptions、keyframes（`ops.mjs:16-32`）；引用了不存在的 clip id 算冲突（`:53-59`）。

**合并规则：人的修改优先**（`person-edits.mjs:1-30`）。被人覆盖的地方会生成一条 kept 通知："The person changed these in Studio while you worked, and they stand over what you wrote: …"（`:595-640`）。这条通知每个 agent 只给一次，谁先来取给谁：
- CLI：`look` / `render` / `get` 前打印到 stderr（`bin/openfilm.mjs:142-147,156`）；
- Chat：发消息时 GET `/api/projects/<id>/kept?agent=app:<会话>`，以 `<studio_note>` 拼进消息（`chat/src/lib/studio-film.ts:45-60`）。

序列化时只重写变了的 clip，没动的 clip 保留原文本（`film-doc.mjs:1142-1223`），所以人手写的格式和注释不会被冲掉。

### 3.6 版本、快照与撤销

- **自动版本**：每个 agent 回合前存 "Before agent's turn"，回合后再存一版；空闲 2 分钟也存（一段连续工作最多 10 分钟存一次）（`auto-versions.mjs:1-60`，接线在 `server.mjs:204-214`）。版本存在 `.film/history` 的 git 里，种类含 `agent`（`history.mjs:315-325,530-548,608-615`），合并结果保存在 `refs/openfilm/merges`（`:657-684`）。
- **每轮文件快照**：文本文件拷贝、其他文件硬链接到 `.film/cache/turn-files/<turnId>`；单文件 1 MB、5000 个文件、48 MB、深度 8 的上限（`apps/desktop/src/file-changes.mjs:21-116`）。最多保留 8 份（`chat-ipc.mjs:68`）。
- **撤销一轮**：`filmPutBack` → `undoTurn`（新增文件进回收站、文本复原、重新链接）→ 再 `filmPutBack`（`chat-ipc.mjs:144-156`，`file-changes.mjs:185-224`）。下一条消息会带一次 `<studio_note>The person undid your last turn…</studio_note>`（`chat/src/App.tsx:860-865`），让 agent 知道。

## 4. 约定

### 4.1 片子格式：`film.html`（`manual/film/SKILL.md`，规范在 `SPEC.md:44-67`）

```html
<meta name="viewport" content="width=1920, height=1080">   <!-- 画幅，缺省 1920×1080 -->
<section>                                                  <!-- 第 1 条轨道，画在最上层 -->
  <iframe src="title.html"></iframe>                       <!-- 页面 -->
</section>
<section>
  <video src="assets/a.mp4#t=2,8" at="2" class="card"
         style="left:160px; top:90px; width:1600px; height:700px"></video>
</section>
<section>
  <audio src="assets/bed.mp3" volume="0.6"></audio>
</section>
```

| 约定 | 内容 |
|---|---|
| 轨道 | 每个 `<section>` 是一条轨道，轨道内 clip 不重叠；第一条在最上层，所以标题放在它盖住的素材之前，背景放最后 |
| 放哪条轨 | 新 clip 放在当时空闲、且装同类 clip 的轨道上（标题和标题、素材和素材、声音和声音）；只有必须上下叠时才加轨；不留空轨 |
| 轨道标记 | `locked` 是人的，不能动；`hidden` 不显示也不发声；`muted` 不发声 |
| `src#t=in,out` | 播放源文件的哪几秒；图片和没有 `duration` 的页面必须写 `#t=0,长度` |
| `at` | 在片中的起点（秒），缺省 0 |
| 位置 | `style` 里的 `left/top/width/height`（px）和 `rotate`；不写时视频/图片铺满画面，页面按自身尺寸居中 |
| 运动 | CSS 动画，只用 `translate`、`scale`、`rotate`，**不用 `transform`、`left`、`top`**；`--clip-length` 是 clip 时长，用来计算出场时间 |
| 转场 | 顺接的镜头放在同一条轨道首尾相接，转场是各自的入/出动画；只有需要叠化时才跨两条轨道重叠 |
| `speed` | 0.1–100，时长 = (out − in) / speed；变速只改这个属性，不重新生成文件，也不改 `.vtt` |
| `volume` / `muted` | 1 为原始电平 |
| `id` | 全片唯一，缺省为文件名；重复 id 会报错（`film-doc.mjs:404-408`） |
| `overrides` | 人在 Studio 里的修改，原样保留（在页面里的应用逻辑见 `overrides.mjs:15-68`） |
| `size` | 页面布局尺寸，Studio 在画幅变化时设置；保持不动 |
| **裁切原则** | 长素材用多个 `#t=` 裁切同一个文件；**从不把素材剪成新文件、裁成新文件或重新编码**，裁画面用 CSS |
| 文件纪律 | 删文件前先从片子里拿掉；`assets/` 只留片子用得上的；`.film`、`.git` 等点开头的目录属于工具，不要碰 |

### 4.2 页面契约（`SPEC.md:201-253`）

```js
window.film = { frame(t) {…}, duration: 6, ready: loadEverything(), width: 480, height: 320 };
```

- **唯一的规则：画面只取决于 t。** 同一个 t 永远画出同一张画面，与之前画过什么、按什么顺序无关。`look` 的乱序双绘就是在检查这一点。
- 一页一个镜头；共享的字体、颜色、logo 放到单独文件里加载。
- 人会改的东西要做成 DOM 元素（Studio 改的是元素，不是像素）。
- 页面不自己动（没有动画循环、没有自动播放），由宿主调用 `frame(t)`；WebGL 要 `preserveDrawingBuffer: true`。
- **页面没有声音**：音效是 film.html 里的 clip，放在 `页面 clip 的 at + 页面内 t − in 点`（t=2 的音效、clip 在 5 秒处，就放 7 秒）。移动页面时音效要跟着移。
- 字幕不画在页面里：素材旁放同名 WebVTT（`vo/1.wav` → `vo/1.vtt`），每词带时间戳标签，Studio 第一次看到就自动加字幕轨。

### 4.3 链接约定（双向指认）

| 链接 | 指什么 |
|---|---|
| `film.html#s3` | id 为 s3 的 clip |
| `film.html#t=12.5` | 一个时刻 |
| `film.html#t=12,16` | 一段（秒） |
| `film.html#t=12.5&xywh=640,200,320,180` | 那一刻画面上的一块区域（舞台像素） |
| `assets/x.mp4` 等相对路径 | 工程内文件 |

- **人 → agent**：Chat 输入框里的药丸，发送时变成编号链接 `[1: 标题](film.html#t=12.5)`，外加 `<studio_references film= stage="WxH">` 块逐条描述（文件会写"made by"和生成提示词；画板节点给出 `--via` 提示；音色给出 `openfilm get tts --via … --voice` 提示）（`chat/src/studio-refs.ts:58-73,287-382`）。可附最多 8 张参考截图（宽 1280，JPEG 0.85，存 `.film/refs/<turn>-<n>.jpg`，`ref-pictures.ts:10-11,68`）。
- **agent → 人**：回复里指向工程的 Markdown 链接被解析为只读药丸，悬停有预览卡，点击就在 Studio 里定位（`agent-refs.ts:31-83`，`Markdown.tsx:145-199`）。绝对路径、URL、`..`、`.film/` 下的路径都不转成药丸。

### 4.4 CLI 输出与退出码

- 退出码：`0` 完成，`1` 失败，`2` 用法错误或不在工程里（插件命令同样遵守，`plugin-commands.mjs:31-64`）。
- 插件的 look 约定：`openfilm <plugin> look [what] [t|a-b] [--json]`；纯文本、一行一项：先说看了什么，再列发现，每个数字带单位（`-14.2 LUFS`、`6500 K`、`3.5 s`）；`✗` 是有问题、`!` 是要留意、`✓` 是没问题，最后用 `→` 列出保存的每张图片路径（图片在 `.film/look/<plugin>/`）；`--json` 输出一个 `{ "ok": true, "files": […], … }` 对象给程序用（`plugins/README.md:116-129`）。公共实现是 `src/plugin-look.mjs` 的 `runLook`（`:104-124`）。
- 插件命令运行时拿到 `OPENFILM_PROJECT`、`OPENFILM_PLUGIN`、`OPENFILM_RUN`（`plugin-commands.mjs:73-84`）；插件关闭、被撤回、或属于未允许的工程 skill 时拒绝运行（`:46-52`）。
- 输出面向 agent：每个新增 clip 打印成 `film.html#<id>` 链接，agent 可以直接把它贴进回复，变成人能点的药丸。

### 4.5 付费调用：确认与幂等

- **视频生成要人确认**：`get video` 发出 ask 事件和一个 Spend 对象，Studio 里人确认，最多等 15 分钟（`get.mjs:424-431,534-543,839-861`）。
- **超时不重付**：付费调用超时或没下载成功时，**用完全相同的命令（同样的输出、提示词、模型、文件）再跑一次**就能取回，不会再付费。实现是一个日志（journal）：键为"服务 + 密钥标签"，身份为 `{verb, args, model, 输入文件的 size:mtime}`；支持 fal、openrouter、volcengine，OpenFilm 自家服务有自己的日志（`get.mjs:409-518`，`media-transfer.mjs:76-120`，`openfilm.mjs:256-257`）。`--fresh` 才会重新生成并付费，只在人要求时用。
- **服务是人的选择**：`get` 用人为每类素材选的服务；agent 只在人要求、或人选的服务做不了（例如局部重绘需要支持蒙版的模型）时才用 `--via`/`--model`，并说明用了什么、为什么（`manual/media/SKILL.md:16`）。

### 4.6 "人优先"的行为约定（贯穿全部工具）

| 约定 | 出处 |
|---|---|
| 改前先读 `film.html`，只改你要改的 | `manual/film/SKILL.md:11` |
| 人的修改在合并中胜出，并通知 agent | `person-edits.mjs:1-30,595-640` |
| `locked` 轨道和 `overrides` 不动 | `manual/film/SKILL.md:44,55` |
| 素材优先用人自己拍的、已付费的 | `manual/media/SKILL.md:10` |
| 模板、转场、特效、滤镜等库内容由人在 Studio 里挑，agent 直接在片子里写 | `src/library-search.mjs:5-7` |
| 只有人要文件时才渲染（Studio 本身就实时按导出效果播放） | `manual/film/SKILL.md:88` |
| 连接器写操作必须人确认 | `connectors.mjs:206-225` |
| 回复用人的语言，不贴代码和路径，用链接指东西 | `SYSTEM_PROMPT.md` |

### 4.7 环境变量

| 变量 | 含义 |
|---|---|
| `OPENFILM_AGENT` | `app:<会话>` 表示在 App 内运行（`local-agents-ipc.mjs:292`）；CLI 据此隐藏 `open`/`update`、选用 agent 专属密钥（`bin/openfilm.mjs:6`，`client.mjs:53`） |
| `OPENFILM_AGENT_NAME`、`OPENFILM_SESSION` | 标记画板节点归属 |
| `OPENFILM_RUN` | 文中的 `openfilm` 要替换成的实际命令 |
| `OPENFILM_PROJECT`、`OPENFILM_PLUGIN` | 插件命令的工程与插件 |
| `OPENFILM_PI` | Pi 的配置 JSON；API 密钥通过 fd 3 传入（`agents.mjs:155`） |
| `OPENFILM_HOME`、`OPENFILM_API_URL`、`OPENFILM_LIBRARY`、`OPENFILM_SHARED_HOME` | App 传给 agent 进程的目录与服务地址（`main.mjs:826-831`） |
| `OPENFILM_NO_BROWSER=1` | `open` 时 Studio 永不自动打开人的浏览器，只打印地址（`bin/openfilm.mjs:43,236-238`） |
| `OPENFILM_SKILLS` | 人自己的 skill 目录，缺省为项目库旁的 `Skills/`（`src/skills.mjs:222-226`） |
| `OPENFILM_GET_WEB=1` | 自己没有网页工具的 agent 声明要用 `web-search`/`web-fetch`；Claude Code、Codex 用自己的搜索（`get.mjs:24`，`client.mjs:428`） |
| `OPENFILM_NO_UPDATE_CHECK` | 不检查更新（App 的命令脚本里设置） |

## 5. AI 全自动剪片：全流程分析

### 5.1 它到底是什么

README 的说法是：agent 找素材、配乐、配音，写每个镜头，把它们剪在一起，人在旁边看着；人可以指着说、亲手改（`README.zh-CN.md:56,77,81`）。拆开代码看，这个"全自动"由三部分组成：

| 部分 | 谁负责 | 代码里有什么 |
|---|---|---|
| **感知**：素材里说了什么、拍了什么、声音在哪 | 工具 | `get asr`（逐词时间戳 VTT）、`look`（联系表 + 波形）、`get my-media`（按名字找） |
| **决策**：用哪几段、什么顺序、多长、什么节奏、配什么乐 | **模型自己** | 没有代码。由系统提示词和 `film`/`media` skill 的规则约束 |
| **执行与校验**：写成片子、检查、出片 | 工具 + 模型 | 模型写 `film.html`；`look` 查确定性、剪辑点、重叠；`render` + `look --full` 查闪白/跳帧/黑场；响度归一 |

关键设计是**非破坏性**：剪辑就是在 `film.html` 里写 `src="assets/x.mp4#t=12,18" at="4"`，素材从不重新编码。所以每一刀都能被人在时间线上直接拖动修正，也能被 agent 下一轮再读回来理解。

### 5.2 流程图

```
 人："把这些素材剪成一条 1 分钟的 vlog，配轻快的音乐，加中文字幕"
  │
  ▼
 ① 装载  openfilm（无参数）→ 系统提示词 + skill 列表 → openfilm skill film / media（全文）
  │
  ▼
 ② 打开  openfilm open <folder>（App 内已打开则跳过）→ Studio 实时显示 film.html
  │
  ▼
 ③ 找素材  get my-media --kind video --prompt "…" → --take <id> 拷进 assets/
  │
  ▼
 ④ 先听  get asr --src assets/x.mp4 → assets/x.vtt（逐词时间、停顿 ≥700ms 断行）
  │
  ▼
 ⑤ 再看  look assets/x.mp4（12 帧 + 波形）→ look assets/x.mp4 的 a-b 片段细看
  │
  ▼
 ⑥ 决策并下刀  读 film.html → 写 <video src="…#t=in,out" at="…"> 序列（同轨首尾相接）
  │            标题/卡片写成页面 *.html，iframe 放上层轨道；运动用 CSS 动画
  ▼
 ⑦ 配乐/音效/配音  get music-search --prompt "light upbeat 120 bpm" → --take
  │               get sfx-search / get tts；音频 clip 放声音轨，对齐片长
  ▼
 ⑧ 字幕  VTT 已在素材旁 → Studio 自动加字幕轨，跟随裁切/移动/变速
  │
  ▼
 ⑨ 自检  look（全片联系表 + 确定性 + 剪辑点 + 重叠）→ look 4.5 / look 3-6 看问题处
  │       修 film.html → 再 look，直到满意（"没看过不说好了"）
  ▼
 ⑩ 回复  用人的语言简短说明，附 film.html#t=… 链接（显示为药丸）
  │
  ▼
 ⑪ 人审片  放映工作台圈点"① 这里拖沓，剪短点" → 编号链接发回 → 回到 ⑥
  │        人在时间线上手改 → 三方合并，人优先 → kept 通知 agent
  ▼
 ⑫ 交付（人要文件时）  render --loudness=-14 → look --full；
                       或人在 Studio 里导出 XML / FCPXML / 剪映 / CapCut 草稿

 全程：每轮前后自动存版本（.film/history），每轮文件快照可一键撤销
```

### 5.3 逐步分析

**① 装载规则 [文档]**
外部 agent 执行 `npx -y openfilm@latest`，App 内 agent 直接拿到系统提示词。提示词最后一条要求"做某事前先完整读对应 skill"，所以 agent 接下来会 `openfilm skill film`、`openfilm skill media`；开了 edit 插件时，`requires: ["film","media"]` 保证这两个排在前面（`plugins/edit/openfilm.json`，`src/skills.mjs:696-721`）。
代码：`bin/openfilm.mjs:123-130`，`src/system-prompt.mjs:26-33`，`src/skills.mjs:840-882`。

**② 打开工程 [文档]**
`openfilm open <folder>` 启动 Studio 并打开工程；代码工程会被拒绝。`look`/`render` 若发现 `.film/opened` 不存在也会先打开，保证人能看到。
代码：`bin/openfilm.mjs:226-269,297-311`。

**③ 找素材 [文档]**
顺序固定：人自己的素材 → OpenFilm 免费 CC0 库 → 人接入的服务。`my-media` 只按名字、文件夹、生成提示词匹配，所以 agent 需要用描述性的词去试，或者干脆列最新的（不给 `--prompt`）。人直接拖进 `assets/` 的文件也会被指纹索引。
代码：`studio/server/media-library-get.mjs:24-68`，`media-index.mjs:130-150`，`manual/media/SKILL.md:8-14`。

**④ 先听后看 [文档]**
film skill 写明"会说话的素材先看它的话（`get asr`），再看画面"；`look` 对 30 秒以上有声素材也会主动提示先转写。VTT 给 agent 的是一份带时间码的文字稿，这是它**选段**最主要的依据：哪句话有用、哪里是废话、哪里停顿。
代码：`manual/film/SKILL.md:90`，`src/look.mjs:498-511`，`src/local-asr.mjs`，`studio/server/transcripts.mjs`。

**⑤ 看画面 [文档]**
`look assets/x.mp4` 给出 12 帧联系表 + 波形，agent 用 `read` 读图。需要细看某段时用 `look a-b`。
[推断] agent 判断镜头边界只能靠这些联系表：Studio 里虽然有 ffmpeg scene 分镜（`clip-tools.mjs:89-155`），但只开放给画布 UI，没有 CLI 命令。
代码：`src/look.mjs:431-495`。

**⑥ 决策并下刀 [文档 + 推断]**
[文档] 写法规则：读最新的 `film.html` 再改；同一素材的多段都是同一个文件、各自的 `#t=`；顺接的镜头放同一轨首尾相接；标题是页面、放在上层轨道；运动用 `translate/scale/rotate` 的 CSS 动画；变速只改 `speed`。也可以用 `openfilm edit add` 把文件整段追加到轨道末尾，再改 `#t=`。
[推断] edit 插件宣传的"把开头没内容的地方剪掉，节奏快一点"没有专门代码。agent 是用 VTT 里的空白（≥700 ms 的停顿已经断成了不同行）和 `look` 的波形，自己算出 `#t=` 的入出点。
代码：`manual/film/SKILL.md:41-57`，`plugins/edit/add.mjs:41-107`，`plugins/edit/openfilm.json:42-51`。

**⑦ 配乐、音效、配音 [文档]**
`get music-search --prompt "…"` 支持任何语言，结果会说明符合提示词的哪些部分、缺哪些。库里的音乐带能量（1–5）和 bpm 标签，提示词里写 "120 bpm" 能匹配到（`library-words.mjs:121-181`，`library-search.mjs:127,190-191`）。只有人要原创、必须严丝合缝贴画面、或库里没有时，才用 `get music`/`get sfx` 生成。
[推断] "卡点"需要 agent 用曲目的 bpm 自己算 `at`。规范把节拍数据留给"预先计算好的文件"，宿主"可以"提供工具（`SPEC.md:176-177`），目前没有。
代码：`studio/server/get.mjs:72-154`，`src/library-search.mjs:150-211`。

**⑧ 字幕 [文档]**
不需要 agent 动手：VTT 一出现，Studio 就自动在 `film.html` 加字幕轨（`ProjectView.tsx:2515-2525` POST `caption-tracks/sync` → `syncSpeechCaptions`，`caption-tracks.mjs:220-266`）。字幕跟随裁切、移动、变速（`captions.mjs:7-12`）；断句由 `subtitle-segments.mjs` 完成；嗯、呃、uh、um 等口癖只在**显示**时隐藏，音频里还在（`captions.mjs:73-93`，`subtitle-segments.mjs:131-147`）。片中有多个说话人时字幕才显示名字（`captions.mjs:276`）。

**⑨ 自检 [文档]**
`look` 全片：乱序双绘查确定性、查剪辑点和重叠、画波形、列声音。问题处用 `look 4.5` 或 `look 8.4-8.8 26.5` 一次看多个时刻。系统提示词要求"没看过之前不说它好了"。
代码：`src/look.mjs:25-240`，`shared.mjs:421-436`。

**⑩ 回复 [文档]**
App 内回复不写代码和路径，用 `film.html#t=…` 链接指东西，Chat 渲染成可点击的药丸。
代码：`chat/src/lib/agent-refs.ts:67-83`，`chat/src/components/Markdown.tsx:145-199`。

**⑪ 人审片与协同 [文档]**
放映工作台里人圈出时刻、片段或画面区域，变成编号链接 + `<studio_references>` 发给 agent；人也可以直接在时间线上改。agent 下次写入时会三方合并，人的修改胜出，并通过 kept 通知告诉 agent 哪些被保留。人不满意可以撤销整轮。
代码：`screening-model.ts:36-41`，`person-edits.mjs`，`studio-film.ts:45-60`，`file-changes.mjs:185-224`。

**⑫ 交付 [文档]**
只有人要文件时才 `render`（发布用 `--loudness=-14`，播客 −16，广播 −23），然后 `look --full` 逐帧检查。导出到剪辑软件（xmeml 给 Premiere/Resolve、FCPXML、剪映/CapCut 草稿）是 Studio 里人的操作，CLI 没有 export 命令。
代码：`src/render.mjs`，`src/watch.mjs`，`studio/server/exports.mjs:43-58`，`nle.mjs`，`fcpxml.mjs`，`jianying.mjs`。

### 5.4 示例：一次"把开头没内容的地方剪掉，节奏快一点"的回合 [推断]

这是按上面的工具和规则推演的典型调用序列，不是日志回放：

```text
$ openfilm skill film                         # 若本会话还没读过
$ cat film.html                               # 改前先读最新版
  → <video id="talk" src="assets/talk.mp4" at="0"></video>   (共 95 s)
$ openfilm get asr --src assets/talk.mp4      # 已有较新的 talk.vtt 则跳过
$ cat assets/talk.vtt
  → 00:00:06.820 --> 00:00:09.100  大家好，今天…
     00:00:21.400 --> 00:00:24.900  （中间 9 s 没有话）…
$ openfilm look 0-8                           # 确认前 6.8 s 确实是空镜/调试
# 改 film.html：一个 clip 拆成多个 trim，首尾相接
  <video id="talk-1" src="assets/talk.mp4#t=6.6,15.2"  at="0"></video>
  <video id="talk-2" src="assets/talk.mp4#t=21.2,58"   at="8.6"></video>
  <video id="talk-3" src="assets/talk.mp4#t=58,95" speed="1.1" at="45.4"></video>
$ openfilm look                               # 全片联系表 + 剪辑点检查
  → ✓ … / ! cut at 8.6: … 
$ openfilm look 8.4-8.8                       # 细看可疑的剪辑点，必要时微调
```

回复给人的可能是："剪掉了开头 6.6 秒的空镜和中间一段 6 秒的停顿，后半段稍微提速，[这里](film.html#t=8.6) 是新的衔接点。"字幕轨由 Studio 根据新的 trim 自动跟随，agent 不用管。

### 5.5 能力边界：哪些"自动剪辑"能力不存在

| 常被期待的能力 | 现状 | 依据 |
|---|---|---|
| 按画面内容搜索人的素材 | **没有**。只按文件名、文件夹、生成提示词匹配 | `media-library-get.mjs:67-68` 明说 "not by what is in the picture" |
| 给 agent 的镜头/场景切分 | **只在 Studio 画布 UI 里**（ffmpeg scene，阈值 median + 10×spread，最多 24 个镜头） | `clip-tools.mjs:19-23,89-155`；`CanvasView.tsx:1265-1306` |
| 自动去静音、去口癖 | **没有剪切代码**。口癖只在字幕显示时隐藏；silencedetect 只用来给 MiMo 上传切分音频 | `captions.mjs:73-93`；`providers/mimo.mjs:58-75` |
| 说话人分离 | **没有**。一个 VTT 最多一个 `<v>` 标签 | `transcripts.mjs:5,68,136` |
| 人脸识别、人物聚类 | **没有**。MediaPipe 人脸只用于美颜蒙版和抠像 | `vision-analyzer.mjs:43-51`，`vision-face.mjs:148-154` |
| 对人的素材做节拍检测 | **没有**。只有库音乐有 bpm 标签 | `SPEC.md:176-177`，`library-words.mjs:155-159` |
| agent 套模板 | **明确不让**。模板、转场、特效、滤镜是人在 Studio 里挑的 | `src/library-search.mjs:5-7` |
| 画面内容描述模型 | **没有**。agent 自己看联系表 | `src/look.mjs:440-495` |

所以剪辑质量的上限取决于所用模型的多模态理解和剪辑判断；OpenFilm 提供的是"让模型看得见、听得清、改得安全、查得出错"的环境。

### 5.6 另外两条相关路径

- **画布分镜（生成式素材）[文档]**：每个镜头一行 note → 图片 → `mode:"first"` 的视频，所有视频连到一个 `cut` 节点，人点"Put on the timeline"按顺序放进时间线。agent 负责布板，人按"Make"才生成；agent 只在被要求时才生成节点（`plugins/canvas/skills/canvas/SKILL.md:8-33`）。画布上也可以铺 `clip-tools` 的分镜静帧，让模型写出带景别、角度、运镜、"剪辑节奏"的分镜表（`CanvasView.tsx:1289-1306`）。
- **模板（人用）[文档]**：模板是一个保存的 clip 组（`{"version":2,"kind":"group","clips":[…]}`），占位 clip 带 `data-slot`。例如 beat-cut 有 9 个 0.6–1.6 s 的槽位，配 `shock.html`、`rgb-split.html` 闪帧和 `title-glitch.html` 标题；weekend-vlog 5 个、travel-vlog 4 个槽位（`library/templates/*/saved.json`）。"卡点"是对着自带音乐手工定好的时长（`scripts/library-templates.json:63`），不是检测出来的节拍。人在 Studio 里填槽（`TemplateSection.tsx:94-112`，`template-instance.ts`）。[推断] agent 可以读 `saved.json` 学它的结构再写进 `film.html`，但文档没有这么说。
- **调色（可选）[文档]**：顺序是 `color input` → `color match` → `color balance` → `color filter`；调色结果是 CSS `--of-lut` 链，指向 `.ctf` 文件，同样不改素材（`plugins/color/skills/color/SKILL.md:8-22,71-79`）。

## 6. 代码索引

### 6.1 提示词、skill 与 CLI

| 文件:行 | 内容 |
|---|---|
| `packages/openfilm/SYSTEM_PROMPT.md:6,9-15,18` | 终端 / App / 通用三段提示词 |
| `skills/openfilm/SKILL.md` | 外部 agent 的入口 skill |
| `packages/openfilm/manual/film/SKILL.md:8-57` | 工程结构、film.html 格式、轨道与 clip 规则 |
| `packages/openfilm/manual/film/SKILL.md:59-80` | 页面契约、声音与字幕 |
| `packages/openfilm/manual/film/SKILL.md:82-94` | 链接约定；look 用法；响度；续跑 |
| `packages/openfilm/manual/media/SKILL.md:8-18` | 找素材顺序；`--take`；`--via`；付费重跑 |
| `src/system-prompt.mjs:9-14,20,26-33` | 三条投递路线；分节标记；`systemPrompt(where)` |
| `src/skills.mjs:674-678` | `usableSkills` |
| `src/skills.mjs:681,727,735-757` | 核心 skill；无插件时的默认；`ownSkills`/`coreSkills` |
| `src/skills.mjs:696-721` | `requiredSkills` 依赖排序 DFS |
| `src/skills.mjs:817-847,857-882` | `offeredSkills`、`promptSkills`、`asRun`、`skillText` |
| `bin/openfilm.mjs:6,9-106,114` | `IN_APP`；用法与命令帮助；`RUN` |
| `bin/openfilm.mjs:123-130` | 无参数打印提示词 + skill |
| `bin/openfilm.mjs:142-163` | kept 通知；插件命令分派；`get` 转交 |
| `bin/openfilm.mjs:169-196,226-269` | 参数解析；`open` |
| `bin/openfilm.mjs:297-332` | look/render 找工程；Chromium 与 ffmpeg 检查 |
| `src/plugin-commands.mjs:13-15,31-84` | 插件命令解析、拒绝条件、退出码、环境变量 |
| `src/plugin-look.mjs:104-124` | 插件 look 公共实现 `runLook` |
| `plugins/README.md` | 插件约定全文：requires、工作台、bin、`.mcp.json`、look 输出标记、Studio API |

### 6.2 片子格式与渲染

| 文件:行 | 内容 |
|---|---|
| `SPEC.md:44-67,128-143,155-163` | 舞台、轨道、clip 字段；overrides；编辑器只写变化处、`.film/` 保留 |
| `SPEC.md:176-181,201-253` | 节拍等预计算数据；词级时间；`window.film` 契约 |
| `src/film-doc.mjs:125-130,210-283` | `CLIP_FIELDS`；`readClip` |
| `src/film-doc.mjs:371-427,874-885` | `readFilm`（重复 id 检查）；`#t=` 解析 |
| `src/film-doc.mjs:662-688,935-1082` | 属性错误提示；`readFilmFile` 与 `film.html:<行>` 报错 |
| `src/film-doc.mjs:1142-1223` | `filmHtml` 序列化，保留未动 clip 原文 |
| `src/overrides.mjs:15-68` | 页面内应用人的 overrides |
| `src/host.mjs:349-376,641-651` | Chromium 启动参数；页面错误监听 |
| `src/host.mjs:689-722,733-762,776-795` | 等契约与 ready；seek 流程；CDP 截图 |
| `src/browser-pool.mjs:10-90` | 浏览器池，每个最多 24 页 |
| `src/look.mjs:25-240` | look 模式分派与输出 |
| `src/look.mjs:336-350,393-405,431-511` | 图片格式；`--full`；素材 look；转写提示 |
| `src/shared.mjs:81-85,136-140,421-436,513` | FrameError；缓存目录；blockDiff 与 `SAME_LIMIT` |
| `src/watch.mjs:7-68` | 成片逐帧检测：闪白、跳帧、闪烁、静止、黑场 |
| `src/render.mjs:25-29,256-258` | 输出格式；输出路径 |
| `src/render.mjs:498-556,612-647,687-767` | 编码器回退；响度与合并；worker；编码与运动模糊 |
| `src/render-resume.mjs:14-205` | 分块续跑 |
| `src/render-ranges.mjs:2-42` | 区间解析 |
| `src/direct.mjs:74-123,432-523` | ffmpeg 直通条件；画面比对与色调匹配 |
| `src/encoders.mjs:48-52,170-216` | 各系统硬件编码器；试编码 |
| `src/loudness.mjs:8-16,63-77` | 响度默认值、范围、多遍归一 |

### 6.3 `get` 与素材理解

| 文件:行 | 内容 |
|---|---|
| `studio/client.mjs:35-53,156-191` | Studio 地址与密钥发现；agent 专属密钥 |
| `studio/client.mjs:248-267,374-461` | `ensureStudio`；`getMedia` 三路分派；`OPENFILM_GET_WEB` |
| `studio/server/get.mjs:24,72-154` | web 动词说明；VERBS 表 |
| `studio/server/get.mjs:168,198-201,327-328,350-354` | `--fresh`；新增服务说明；asr 跳过；模型校验 |
| `studio/server/get.mjs:409-543,839-861,880-939` | 付费日志与幂等；视频花费确认；`/api/get` 处理 |
| `studio/server/providers/index.mjs:74-138` | `--via` 服务挑选 |
| `studio/server/providers/contract.mjs`、`providers/added.mjs`、`keys.mjs` | 第三方服务契约、加载、密钥 |
| `studio/server/providers/local.mjs:70-83` | 本地 ASR（ffmpeg 转 16 kHz）与抠像 |
| `studio/server/media-transfer.mjs:76-120` | 付费结果下载与日志 |
| `studio/server/media-library-get.mjs:24-68` | `my-media` 与 `--take` |
| `studio/server/media-index.mjs:7-13,39,130-150` | `.film/media.json` 指纹索引 |
| `studio/server/media-made.mjs` | `.film/media-made.json` 生成记录 |
| `src/media-fingerprint.mjs:17,38-61` | `f1-` 指纹 |
| `src/library-search.mjs:5-13,127,150-211` | 库内容归属说明；关键词打分；bpm 匹配；`fitOf` |
| `src/library-semantic.mjs:1-12`、`src/sentence-model.mjs:3-8,135` | multilingual-e5-small 在线语义检索与 RRF |
| `src/library-words.mjs:121-181` | 音乐能量与 bpm 标签 |
| `src/local-asr.mjs:3-9,73` | 本地 Whisper，词级时间戳 |
| `studio/server/local-models.mjs:28-29` | Whisper 模型列表 |
| `studio/server/transcripts.mjs:1-14,298-323` | VTT 写入；断行规则 |
| `studio/server/captions.mjs:7-12,73-93,276` | 字幕跟随剪辑；口癖隐藏；说话人名 |
| `studio/server/caption-tracks.mjs:220-266` | `syncSpeechCaptions` 自动字幕轨 |
| `studio/server/subtitle-segments.mjs:1-30,131-147` | 字幕断句；口癖表 |
| `studio/server/clip-tools.mjs:1-23,89-155` | trim/audio/crop/shots/join 路由；scene 分镜 |
| `src/vision-analyzer.mjs:35-51`、`vision-face.mjs:148-154`、`vision-parse.mjs:4-75`、`vision-cache.mjs:2-3` | 人像分割、人脸关键点、人脸解析（美颜/抠像用）、缓存 |

### 6.4 编辑、合并与版本

| 文件:行 | 内容 |
|---|---|
| `studio/server/ops.mjs:16-32,53-59,99,102-283,432-491` | op 类型；冲突；可设字段；`applyOps` |
| `studio/server/film.mjs:30,97-116,128-143,152-166` | rev；外部写入合并；CAS 写；`editProjectFilm` |
| `studio/server/person-edits.mjs:1-30,250-320` | 人优先原则；`mergeFilmWrite` |
| `studio/server/person-edits.mjs:524-540,595-640` | `replaceIfStill`；kept 通知文本 |
| `studio/server/person-merge.mjs:2-13` | 三方合并 |
| `studio/server/history.mjs:315-325,530-548,608-615,657-684` | 版本种类；存版本；检出；合并引用 |
| `studio/server/auto-versions.mjs:1-60`、`server.mjs:204-214` | 回合前后自动版本 |
| `plugins/edit/add.mjs:3-14,24,41-107` | `openfilm edit add` |
| `plugins/edit/openfilm.json:28-51` | edit 工作台、依赖与示例请求 |

### 6.5 插件：画布、调色、放映、模板、导出

| 文件:行 | 内容 |
|---|---|
| `plugins/canvas/skills/canvas/SKILL.md:8-33` | 画布用途、命令、分镜 → cut → 时间线 |
| `plugins/canvas/canvas.mjs:17-43` | 画布 HELP：节点、视频模式、预设、操作 |
| `plugins/canvas/add.mjs:2-37` | `canvas add` |
| `studio/ui/src/components/canvas/CanvasView.tsx:1265-1306` | 分镜静帧上板；模型写分镜表 |
| `plugins/color/skills/color/SKILL.md:8-22,54-79` | `--of-lut` 链；color 子命令；工作顺序 |
| `plugins/color/package.json:5-11`、`plugins/color/measure.mjs:1-25` | color 命令入口；示波器测量 |
| `plugins/screening/openfilm.json:20,43-44,287,318-321` | 放映工作台；无 skill |
| `studio/ui/src/plugins/screening/screening-model.ts:36-41` | 圈点 → `film.html#…` 链接 |
| `library/templates/beat-cut/saved.json:2-30,129-249` | 模板格式；标题属性；9 个槽位 |
| `library/catalogs/templates.json:91-117,187-189` | 模板目录 |
| `scripts/library-templates.mjs:74-78`、`scripts/library-templates.json:63` | 模板生成；槽位时长 |
| `studio/ui/src/lib/template-instance.ts:1-60,174`、`components/TemplateSection.tsx:94-112` | Studio 里填模板 |
| `studio/server/exports.mjs:5-6,43-58,178-181,417` | 导出种类；剪映草稿目录 |
| `studio/server/nle.mjs:1-30`、`fcpxml.mjs:6-8`、`jianying.mjs:1-27`、`jianying-captions.mjs` | xmeml、FCPXML、剪映/CapCut |

### 6.6 桌面端 agent 集成（`apps/desktop/`）

| 文件:行 | 内容 |
|---|---|
| `src/agents.mjs:64-116,151,155,165-169` | 支持的 agent 表；内置 harness；密钥 fd 3 |
| `src/agents.mjs:178-186,206-245` | "run openfilm" 指令；内置 agent 提示词；Codex 注入 |
| `src/agents.mjs:942-951,1305-1476` | ACP 客户端能力；`open()` 环境与提示词注入 |
| `src/agents.mjs:1370-1375,1410-1419` | 权限请求；Claude 的 systemPrompt.append |
| `src/agents.mjs:1482-1549,1643-1648` | prompt / steer / cancel；mcpServers |
| `src/openfilm-agent.mjs:11-28,160-165` | 云端模型目录 → Pi 模型；内置 agent 状态 |
| `src/pi-config.mjs:49,63-114,186-210` | 图片预算；工具列表；工具类型映射 |
| `src/pi-config.mjs:224-306` | 停止原因、失败文本、重试、余额不足 |
| `src/pi-agent.mjs:118-142,181-246` | 模型日志；skill 与提示词；扩展与工具组装 |
| `src/pi-agent.mjs:260-320,330-382,412-468` | 进度提示与事件映射；`ask` 工具；ACP agent 端 |
| `src/pi-connectors.mjs:10-67` | MCP 工具 → Pi 原生工具 |
| `src/agent-skills.mjs:1-31,233-291,312-378` | 各 agent 的 skill 投递 |
| `src/openfilm-command.mjs:31-84` | PATH 上的 `openfilm` 脚本；Claude env 文件 |
| `src/connectors.mjs:86-98,145-225,297-336` | OAuth；门；写操作确认；按会话下发 |
| `src/main.mjs:466-476,789-837` | 确认对话框；token 封存；整体接线 |
| `src/local-agents-ipc.mjs:59-70,264-342` | 限额；启动（`OPENFILM_AGENT`） |
| `src/local-agents-ipc.mjs:297-310,344-406,425-499` | 权限/提问事件；prompt 与日志；steer、adopt、空闲关闭 |
| `src/file-changes.mjs:21-224`、`src/chat-ipc.mjs:68,116-156` | 每轮快照、差异、撤销 |
| `src/turn-notices.mjs:16-36`、`src/chat-store.mjs:61,249-414` | 回合通知；日志读写 |
| `chat/src/studio-refs.ts:58-73,172-182,287-382` | 引用 → 链接与 `<studio_references>` |
| `chat/src/App.tsx:814,860-966` | kept 标记；撤销提示；消息组装 |
| `chat/src/lib/ref-pictures.ts:10-11,68,88-89` | 参考截图 |
| `chat/src/lib/agent-refs.ts:31-83`、`chat/src/components/Markdown.tsx:145-199` | agent 链接 → 药丸 |
| `chat/src/lib/studio-film.ts:45-60` | Chat 里的 kept 通知 |
| `chat/src/lib/unprompted.ts:13-27`、`chat/src/lib/local-agent-run.ts:590-637,712` | agent 主动发起的回合 |
| `chat/src/lib/agent-activity-runs.ts:6-60` | 活动行折叠规则 |

## 7. 说明与未覆盖部分

- 本文由多路并行阅读整理而成，行号来自阅读时的文件；个别行号可能有 ±几行偏差，按文件名 + 函数名定位更稳。
- 没有细读：`apps/desktop/src/agent-definitions.mjs`、`agent-installation.mjs`（工作区里有未提交改动，未触碰）、Chat 的权限/提问卡片组件、Studio 前端时间线的大部分实现、各云服务 provider 的请求细节。
- 5.4 的调用序列是推演示例；仓库 `examples-index/examples.json` 里的 "openfilm-intro"（素材按中文配音剪辑）可以作为真实成品对照。

