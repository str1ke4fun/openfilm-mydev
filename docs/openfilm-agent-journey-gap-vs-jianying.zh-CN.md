# OpenFilm Agent 旅程与商品级剪辑旅程的差距报告

> 对比对象：`F:\yudao\jianying-demo\剪映-用户旅程与原子能力-单页原型.html`（10 个阶段、10 个能力域、100 个原子能力）。
> 真实工作流：`project_wingman` 回合 `local-cqgn4qrap9`（DeepSeek V4.1 Flash，2026-11-20 11:14–11:26）。
> 证据来源：同项目的 `.film/logs/local-cqgn4qrap9.jsonl`、最终 `film.html`，以及本仓库 `packages/openfilm` 的 CLI、Studio、skill 源码。
> 关联报告：`openfilm-agent-run-project-wingman.zh-CN.md`、`openfilm-agent-editing-atomic-model.zh-CN.md`、`openfilm-cli-filmhtml-atomic-contract.zh-CN.md`、`openfilm-capability-boundary-analysis.zh-CN.md`。
> 生成日期：2026-11-20。

## 0. 一页结论

**原型是“一个人从打开软件到发布成片”的完整生命周期；OpenFilm 当前是“一个确定性时间线 + 一个会写文件的 agent”。两者不是同一层东西。**

- 原型有 10 个阶段：工程、素材、粗剪、画面、调色、声音、字幕、包装、生成、导出。每个阶段都有可见状态、失败回退、进度和人的确认。
- OpenFilm 的真实 agent 闭环只有一条窄路：**读规则 → 读项目 → 选素材 → 写 `film.html` → `look` 修结构 → 回复**。
- 这次 wingman 的 agent 做了 41 次工具调用（30 次 shell）、4 次整片重写，最终交付 92.4 秒、17 个视频 clip、9 条 VO、2 段 BGM 的 `film.html`；没有 `render`，没有 MCP，也没有在写片前让人确认方案。
- 按原型 100 个原子做最宽松映射，agent 能直接或半直接触及的约 36–37 个；其中大多数是“文件/CLI 原语”，不是原型定义的带输入输出、幂等、撤销、进度、失败分支的产品级原子。
- **最关键的断点不是“agent 不会剪”，而是平台没给它“看懂、听懂、为什么剪”的工具，也没给它“先确认再破坏”的协作门。**

六个最致命的断点：

| # | 断点 | 后果 |
|---:|---|---|
| 1 | 没有一等的工程快照 / 素材 manifest / 撤销原子 | agent 只能自己写 `ffprobe`、自己改整份 HTML；4 次重写，靠 `look` 兜底 |
| 2 | 没有画面语义与镜头结构 | 模型看不了图时，只能按文件名、时长、scene score 选镜；构图、机型、动作连续性无人校验 |
| 3 | 没有音频意图与音乐结构 | 只能看响度峰值；不会盘点“原片已有的音乐/原声”，也不会做 beat、downbeat、ducking |
| 4 | 字幕、包装、模板基本没接给 agent | 最终没有字幕、片名卡、转场；agent 只能用固定 fade/push 自建一套“模板语法” |
| 5 | 没有计划预览、审批和审片节点 | 所有编辑决策在 12 分钟里默默发生，用户最后才看到；破坏性选择没有中途拦截 |
| 6 | 没有交付闭环 | 停在 `film.html`，没有 render、封面、响度确认、license/asset manifest、发布或分享 |

一句话：**这次不是套了 OpenFilm 的内置模板，而是“结构观测强、内容感知弱、协作门缺失”下，模型自建的一套最低可行剪辑模板。**

## 1. 对比口径

### 1.1 原型代表什么

原型把商品级剪辑拆成（数据结构见 `:694-735`，J2–J11 见 `:947-1058`）：

- **J2 启动与工程**：新建、画布、保存、自动保存、版本、云。
- **J3 素材进入**：导入、去重、检索、录制、AI 生成、代理、脱机重链。
- **J4 时间线装配**：插入/覆盖、分割、波纹删除、多轨、编组、变速、定格、关键帧。
- **J5 画面精修**：变换、蒙版、抠像、美颜、关键帧与跟踪。
- **J6 调色与画质**：基础、曲线、色轮、HSL、LUT、局部、示波器、超清、补帧。
- **J7 声音设计**：音乐、音效、录音、配音、TTS、克隆、降噪、变声、分离、节拍、闪避。
- **J8 文本与字幕**：ASR、导入、编辑、翻译、样式、花字、动画、数字人。
- **J9 包装与模板**：贴纸、特效、转场、模板、同款、智能包装、B-roll。
- **J10 生成式 AI**：文字成片、作图、视频、角色、音乐、对口型。
- **J11 导出与分发**：格式、后台导出、封面、发布、云备份、团队、分享。

它的关键不是“功能多”，而是每个功能都有：**可撤销的单步、明确的输入输出、失败回退、进度、授权/计费/审核边界**（原型 `J12` 的统一契约）。

### 1.2 OpenFilm 的实际两层

| 层 | 现状 | 谁在用 |
|---|---|---|
| 人类 Studio 层 | 工程列表、时间线、字幕、调色、媒体库、版本历史、代理、导出、封面等大量能力 | 人，通过 Studio UI/HTTP |
| Agent 层 | `openfilm` CLI + `film.html` 文件 + `look`/`render`/`get` + 文件读写工具 | agent，通过 shell/文件 |

OpenFilm 的“剪片主流程”本身不需要 MCP：时间线的唯一事实源是项目里的 `film.html`，MCP 只适合接外部素材、评审、发布服务。但这也意味着：**Studio 里没有 CLI/文件入口的能力，agent 实际上看不见。**

### 1.3 本文的状态标记

| 标记 | 含义 |
|---|---|
| **直连** | agent 有明确的 CLI、文件格式或 skill 路径，能独立完成 |
| **半接** | 只能靠原始文件/HTML/CSS、手写 ffmpeg，或只覆盖原子的一部分 |
| **仅人** | Studio UI/HTTP 有，但没有受支持的 agent 入口 |
| **缺失** | 产品层没有实现，或底层有但完全没接出来 |

本文的“agent 做得不到位”只描述这次回合的可观察行为，不把它简单归因于模型能力；很多偏差是平台给的工具形状造成的。

## 2. 两条旅程并排看

### 2.1 J2–J11 对照

| 原型阶段 | 商品级用户目标 | OpenFilm Studio 现状 | 这次 agent 实际可达 | 判定 |
|---|---|---|---|---|
| J2 启动与工程 | 新建工程、画布/帧率、草稿、自动保存、版本、云 | 有工程列表、新建、历史、自动版本、封面；源码见 `studio/server/projects.mjs`、`history.mjs`、`auto-versions.mjs` | 能 `openfilm open <folder>`、读写 `film.html`；没有 typed `project.create`、没有 agent 可调用的版本/回滚/草稿接口 | **半接** |
| J3 素材进入 | 导入、去重、检索、录制、生成、代理、重链 | 有媒体导入、代理、重链、库、生成；源码见 `files.mjs`、`proxies.mjs`、`media-reconnect.mjs` | 复制文件到 `assets/`、`get my-media`/库、手写 `ffprobe`；没有 manifest、去重、scene cut、语义检索、代理、重链原子 | **半接，感知靠外挂** |
| J4 时间线装配 | 插入/覆盖、分割、波纹删除、多轨、编组、变速、定格、关键帧、标记 | Studio 有完整时间线操作；`film.html` 有 `at`、`#t=`、`speed`、多 `<section>` | `openfilm edit add` 只能追加；复杂结构靠直接改 HTML；没有 ripple/group/marker/freeze 的原子 | **半接，原语级** |
| J5 画面精修 | 变换、裁剪、混合、蒙版、抠像、跟踪、防抖、转比例、背景 | Studio/画布有变换、蒙版、抠像等；`film.html` 可用 CSS 做一部分 | CSS `left/top/width/height/rotate/object-fit/opacity/mask/animation`；没有视频抠像、跟踪、防抖、智能转比例 | **弱接** |
| J6 调色与画质 | 基础、曲线、色轮、HSL、LUT、局部、示波器、超清、补帧 | `color` 插件有 look/input/balance/match/filter；Studio 有 scopes、LUT、调色 UI | `openfilm color look/input/balance/match/filter` 可用，但这次完全没用；没有自动调色、超清、补帧、降噪、打光 | **有工具，未使用** |
| J7 声音设计 | 音乐、音效、录音、配音、TTS、克隆、降噪、变声、分离、节拍、闪避 | Studio/CLI 有音乐/音效/TTS/ASR/音量/淡入淡出；没有闪避和音量自动化 | `get music/sfx/tts`、`volume`、`muted`、`speed`；没有 beat/downbeat、ducking、stem、录音、降噪 | **半接，声音设计弱** |
| J8 文本与字幕 | ASR、导入、编辑、翻译、样式、花字、动画、数字人 | 有 ASR、字幕轨、字幕样式、翻译文件、渲染烧字幕；源码见 `captions.mjs` | `get asr`、`get tts`、同名 `.vtt`；没有字幕样式/翻译/花字/数字人的 agent 原子；这次没有生成字幕 | **半接，未编排** |
| J9 包装与模板 | 贴纸、特效、转场、模板、同款、智能包装、B-roll | Studio 有贴纸、特效、转场、模板、社区库 | 只有 `get sticker`；`library-search.mjs:3-7` 明确说 transitions/effects/filters/texts/templates **是人在 Studio 里挑，不归 agent** | **基本断开** |
| J10 生成式 AI | 文字成片、作图、视频、角色、音乐、对口型、任务编排 | 有 canvas、图片/视频/音乐/TTS provider、生成任务 | `get image/video/music/sfx/tts/asr`；没有文字成片编排、角色资产、成本预算、分步重跑 | **半接** |
| J11 导出与分发 | 格式/编码/分辨率/码率、后台导出、封面、发布、云、团队、分享 | 有 render、GIF/音频/字幕/静帧/封面/NLE 导出、发布连接器 | 只有 `openfilm render`；这次没有 render；没有封面、发布、分享、云、团队 | **交付链断开** |

结论：**Studio 侧已经接近一个商品剪辑器，agent 侧却只拿到了一把“文件编辑 + shell”的螺丝刀。**

### 2.2 原型的 100 个原子，agent 能碰到多少

下面按能力域列出“agent 有路径的部分”和“仍在 Studio/人手里的部分”。这不是严格的逐项打分，而是按当前 CLI/skill/文件契约能否独立完成来判断。

| 能力域 | 原型原子数 | agent 有直接/半直接路径 | 仍主要只给人 | 关键缺口 |
|---|---:|---|---|---|
| ING 输入与素材 | 8 | 复制文件、`my-media` 文本检索、库素材 `--take` | 导入、去重、代理、重链、收藏、录屏 | 没有 `assets/probe`；没有 MD5/引用计数；没有镜头切分 |
| TL 时间线/结构 | 10 | 插入、分割（改 HTML）、多轨（`<section>`）、变速（`speed`） | 波纹删除、移动/吸附、编组/嵌套、定格、标记 | 没有 batch ops、没有 ripple、没有 per-op undo |
| VIS 画面/几何 | 10 | CSS 变换、裁剪、透明度、部分蒙版 | 智能抠像、跟踪、防抖、转比例、背景填充 | 没有视频语义几何原子；CSS 能力不等于可验证的剪辑原子 |
| COL 色彩/画质 | 13 | `color look/input/balance/match/filter`，手写 CTF | 曲线/色轮/HSL UI、局部调色、示波器、自动调色、超清、补帧、降噪、打光 | 工具有，但这次未使用；没有“自动质量修复” |
| AUD 音频 | 12 | 音乐、音效、TTS、音量、变速 | 录音、克隆、降噪、变声、分离、节拍、闪避 | 没有 beat grid、没有 ducking、没有原声盘点 |
| TXT 文本/字幕 | 10 | ASR、TTS、同名 VTT（可手写/改） | 字幕样式、翻译、花字、动画、数字人、字幕导出 | 没有 `caption.add/style/translate` 原子；这次没做字幕 |
| PKG 包装/模板 | 9 | 只有 sticker | 特效、转场、模板、同款、智能包装、B-roll、AI 转场 | `library-search.mjs` 明确把模板/特效/转场排除在 agent 之外 |
| GEN 生成式 AI | 12 | 图片、图片搜索、视频、视频搜索、音乐、音效、TTS、部分对口型 | 文字成片、角色资产、AI 文案、统一任务编排 | 没有 recipe/step/task 状态；没有预算前置 |
| PRJ 工程/协作 | 8 | 打开文件夹、`assets/` | 新建工程 UI、自动保存 UI、版本/历史、云、团队、预设、缓存 | 没有 `project snapshot`、`version/rollback` CLI |
| OUT 输出/分发 | 8 | `render` | 封面、超清/补帧导出、发布、分享、模板发布、数据回流 | 这次没有 render；没有交付 manifest |

最宽松口径下，agent 能“碰到”的约 36–37/100；但原型要求的是**统一 Atom/Op/Task 契约**，而不是“碰得到文件”。按这个标准，真正完整的产品级原子远少于此。

## 3. 这次 agent 的真实旅程

### 3.1 运行事实

| 项 | 值 |
|---|---|
| 任务 | “看下文件夹里有多段素材和已有的剧本，不要看我们已有的正片，重新剪一版” |
| 项目 | `G:\bin\video_ai\video_ai_project_optimized\project_wingman` |
| 模型 | `deepseek-v4-1-flash-261017` |
| 能力声明 | `image=false`、`audio=false`、`embeddedContext=false` |
| 工具调用 | 41 次：30 `command.run`、8 `files.edit`、1 `files.search`、1 `files.read`、1 `working` |
| 辅助动作 | 35 条 thought、5 条 agent 消息 |
| MCP | `mcpServers=[]`，没有 MCP 调用 |
| 时长 | 约 12 分 32 秒 |
| Token | 121,343 / 1,048,576 |
| 最终产物 | `film.html` + `assets/`；92.4 秒、1920×1080、17 个 video clip、9 条 VO、2 段 BGM |
| 交付 | 没有 `render`；最终 `look` 无 warning，混音 `-16.5 LUFS` / `-0.2 dBTP` |

### 3.2 11 个阶段

| 阶段 | agent 在做什么 | 关键结果 |
|---|---|---|
| 1. 启动 | 运行无参 `openfilm` | Windows ACL 拦住，命令没有执行 |
| 2. 权限诊断 | 加载 ACL skill、跑修复脚本、读拒绝原因 | 确认当前用户不是 owner，停止修复 |
| 3. 工具降级 | `glob` 验证读、`write` 验证写、shell 加 full-access | 文件和 shell 可用，但 shell 每次带审批摩擦 |
| 4. 读规则 | 重新 `openfilm`，读 `film` 与 `media` skill | 知道 `film.html` 是时间线、`look` 是自检入口 |
| 5. 项目侦察 | 列目录、读 `film.html`/README、读剧本和台词 | 空项目、14 个候选视频、9 句 VO、6 段/14 镜 |
| 6. 探素材 | 手写 `ffprobe`、scene cut、音量、BGM 响度 | 建立“时长/切点/亮度/响度”的可计算素材表 |
| 7. 看素材 | 生成联系表，尝试 `read_image` | 模型无视觉，联系表失效；转为盲剪 |
| 8. 做决策 | 把素材映射到 6 段，复制 assets，写第一版 | 18 个 video、11 个 audio；开始进入修错 |
| 9. 自检修错 | 反复 `look`，修 `#t`、越界、同轨重叠、VO 重叠、silent | 从 18 clip / 96.3s 收敛到可播放结构 |
| 10. 盲剪质检 | 用 ffmpeg 测亮度、冻结帧，删除近全黑尾镜 | 删除 `s17-away`，最终 92.4s |
| 11. 交付 | 写最终中文回复，说明取舍和视觉限制 | 交 `film.html`，不渲染 mp4，交给人验收 |

### 3.3 它为什么这样做

| 平台给它的条件 | agent 的合理反应 | 产生的偏差 |
|---|---|---|
| 没有 `probe/assets` 原子 | 自己写 `ffprobe`、scene cut、亮度/冻结脚本 | 30 次 shell；中文路径脚本一度乱码；数据质量不稳定 |
| 模型 `image=false` | 生成联系表后放弃视觉判断 | 只能按文件名、时长、亮度、切点选镜 |
| 没有音频语义 | 用 BGM 响度峰值对齐发射点 | 只有一个能量峰，不是 beat/downbeat/段落结构 |
| `film.html` 是唯一时间线 | 直接整文件重写 | 4 次全量重写；没有 per-op diff/undo |
| `look` 主要验证结构和响度 | 把“无 warning”当成质量通过 | 全 muted 也合法；没有“原声丢失”检查 |
| 模板/转场/特效不归 agent | 自己写 CSS fade/push/drift | 一套固定的“模型自建模板”语法 |
| system prompt 允许“合理选择并说明” | 自己选 Daredevil、静音 5 个镜头 | 没有“破坏性替换先确认”的门 |
| 没有计划/审批节点 | 直接写第一版，最后才汇报 | 用户无法在中途纠正方向 |
| skill 说“只有人要文件才 render” | 停在 `film.html` | 没有最终文件、封面、交付清单 |

## 4. 哪些东西没有接上 agent

### 4.1 工程、版本与撤销

**现状：** Studio 有工程列表、新建、历史版本、自动版本、封面（`studio/server/projects.mjs`、`history.mjs`、`auto-versions.mjs`）。但 agent 拿到的是“一个文件夹 + `film.html`”，没有一个可以查询/提交/回滚的工程对象。

**没接上的：**

- `project.create`：画布比例、分辨率、帧率、保存位置没有 typed 参数；agent 只能写 viewport 或猜。
- `project.status`：当前版本、未提交改动、谁锁了哪条轨、哪些是人的 `overrides`，没有机器可读快照。
- `version.save/rollback`：Studio 有历史，CLI 没有；agent 不能“先存一个版本，再大胆改”。
- `undo/redo`：时间线没有 per-op undo 原子；写坏一次只能再写一版。
- 自动版本默认是否开启、是否在 app agent 回合前后保存，不能由 agent 查询或保证。

**影响：** 这次 agent 4 次整片重写，靠 `look` 判断结构是否合法；一旦写坏，没有“回到上一个 clip 状态”的细粒度恢复。版本能力存在，但不是 agent 契约的一部分。

### 4.2 素材进入与素材理解

**现状：** Studio 能导入、生成代理、重链；CLI 有 `get my-media`、免费库、provider。agent 没有 `openfilm assets/probe`。

**没接上的：**

- 导入清单：文件类型、时长、分辨率、帧率、编码、音轨、是否 HDR、是否可变帧率。
- 去重：MD5/指纹/引用计数；这次 agent 按文件名和目录手工挑。
- 镜头切分：Studio 有 `clip-tools.mjs` 的 shots，但只在 UI；agent 只能自己写 scene score。
- 代理：Studio 自动生成，agent 不知道哪些素材可预览、哪些不能。
- 脱机重链：UI 有，agent 没有。
- 语义索引：没有“谁在画面里、拍的是什么、什么景别、运动方向、情绪”这类文字表示。

**影响：** 模型无视觉时，文件名就是它唯一的“内容标签”。这次它把 `对头2-1.mp4`、`咬尾参考-1.mp4`、`导弹命中2.mp4` 当作语义，而不是先验证画面。它能剪出结构，但不能保证镜头选得对。

### 4.3 时间线编辑原子

**现状：** `film.html` 支持 `at`、`#t=in,out`、`speed`、`volume`、`muted`、多 `<section>`、CSS animation。`openfilm edit add` 只能把文件追加到某条轨的末尾。

**没接上的：**

- `clip.split(at)`、`clip.move(to)`、`clip.trim(in,out)`、`clip.rippleDelete()` 这类结构化 op。
- `track.group/nest`、`clip.marker`、`clip.freeze`、`clip.reverse`。
- 多轨编排的约束检查：同轨重叠、越界、跨轨遮挡、音画同步。
- `opId` 幂等、单个原子 undo、批量事务、失败不产生半成品。

**影响：** agent 每次调整都要直接改 HTML；它用“4 次整文件重写”代替“几个原子 op”。这不是模型笨，而是接口只给了它“重写文件”这一种表达方式。

### 4.4 画面、调色与画质

**现状：** `openfilm color` 已经是一个相当完整的“文本模型也能用”的调色接口：`look` 给曝光/白点/饱和度/肤色和跳变，`balance` 自动把灰变灰，`match` 做镜头匹配，`filter` 套库滤镜（`plugins/color/skills/color/SKILL.md`）。Studio 还有曲线、色轮、HSL、LUT、示波器。

**没接上的 / 没被用的：**

- 这次 agent 完全没有调用 `openfilm color`，也没有在 `look` 里要求色彩检查。
- 没有自动调色候选、色彩迁移、超清、补帧、降噪、智能打光的 agent 原子。
- 没有“镜头之间机型和色彩是否一致”的结构化报告；`color match` 需要人指定参考，agent 没有自动选参考的策略。
- 视频抠像、跟踪、防抖、智能转比例、背景填充只在 Studio/画布侧，agent 只能用 CSS 近似。

**影响：** 素材之间如果有色温、曝光、log/Rec.709 不一致，agent 不会发现。它只做了“亮度过低删镜头”，没有做“镜头匹配”。

### 4.5 声音与音乐

**现状：** agent 能拿音乐、音效、TTS、ASR，能设 `volume`/`muted`/`speed`，`look` 能出波形和 LUFS/dBTP。OpenFilm 没有 beat/downbeat 检测、没有音乐段落、没有人声/伴奏分离、没有 ducking、没有音量自动化。

**没接上的：**

- **原声盘点**：没有“这个项目/这条时间线原本有哪些音乐、哪些人声、哪些环境声”的清单。
- **音乐结构**：没有 BPM 相位、beat 网格、downbeat、intro/build/drop/outro、人声区间。
- **混音**：没有 VO 出现时自动压低 BGM 的 `duck` 原子，没有音量曲线。
- **声音资产**：没有 stem、降噪、变声、克隆、录音的 agent 路径。
- **来源与授权**：`get music-search` 能拿 CC0，但最终 `film.html` 没有记录“这首曲子的来源/授权/为什么选它”。

**这次的具体行为：** 9 条 VO 按台词落位；Daredevil 两段铺满 92.4 秒；5 个无音轨镜头被 `muted`；其余源声 `volume=0.35–0.45`；没有 ducking。发射点对齐 54–66 秒的 BGM 响度峰值。这是“有数据依据的配乐决策”，但不是“先问用户是否保留原音乐”的决策。

### 4.6 字幕、包装与模板

**现状：** Studio 的字幕系统会根据同名 `.vtt` 自动生成字幕轨，样式在 `.film/subtitles.json`，可渲染烧字幕（`studio/server/captions.mjs:1-13`）。agent 能 `get asr`/`get tts`，也能手写 VTT。

**没接上的：**

- 没有 `caption.add` / `caption.style` / `caption.translate` / `caption.export` 的 agent 原子。
- 这次没有生成任何字幕；9 条 VO 有文本，但没有进入字幕轨。
- 没有片名卡、章节卡、花字、文字动画的 agent 路径。
- `library-search.mjs:3-7` 明确写着：**transitions、effects、filters、texts、templates 是人在 Studio 里挑的，不是 agent 的**。agent 只能自己在 `film.html` 里写 CSS。

**影响：** 最终片没有字幕、没有片名、没有转场；agent 用 `fadein/push/drift/fadeout` 四件套替代了商品级的包装层。这不是它不想用模板，而是模板库对 agent 关闭。

### 4.7 审片、协作与人的确认

**现状：** Studio 有实时预览、选中 clip、锁定轨道、`overrides`、kept note、人优先；app 内 agent 的改动会实时播放。还有 `screening`、Frame.io、Vimeo 等连接器，但本次 `mcpServers=[]`。

**没接上的：**

- 没有“计划/分镜/音频策略/输出规格”的结构化审批卡。
- 没有“这一步会删除/替换/静音什么”的 diff 预览和确认门。
- 没有 review task、评论、批注、逐镜头 approve/reject。
- 没有 agent 的任务状态/进度/阶段，用户只能从聊天和 Studio 猜。
- 没有 TTS/音乐/音效成本预算的前置展示；只有视频生成明确要 Studio 确认。
- 没有“当前模型能不能读图/听音频”的任务前检查与路由。

**这次的行为：** 12 分钟里只有 5 条 agent 消息，最终回复才说明“配乐换成 Daredevil”“5 个镜头静音”“没加片名字幕”。用户没有中途选择权。

### 4.8 交付、发布与可观测性

**现状：** `openfilm render` 能出 mp4，`--loudness=-14` 做交付响度，`look --full` 能逐帧看白闪/跳帧/静止/黑场。Studio 的导出更完整：视频、GIF、音频、静帧、字幕、幻灯片、NLE 工程、封面（`studio/server/exports.mjs:3-60`）。

**没接上的：**

- agent 只有 `render`；封面、字幕 sidecar、音频 stem、NLE、发布、分享、云备份都只在 Studio。
- 没有“交付 manifest”：输出路径、编码、分辨率、帧率、响度、时长、素材来源、license。
- 没有“是否要文件”的明确交接：skill 说只有人要文件才 render，这次最终回复没有问，也没有给导出命令。
- `look` 是人类可读文本，不是 JSON；agent 只能解析 `✓/!/✗` 和行文本，PowerShell 还会把 stderr 包装成错误。
- 没有运行报告/步骤证据的产品化呈现；这份 41 次动作的报告是事后从 JSONL 还原的。

**影响：** 任务终点是“可编辑的时间线”，不是“可交付的成片”。对会继续在 Studio 里改的人是合理的；对“帮我把片子做完”的用户，旅程少了一段。

## 5. agent 这次做得不到位的地方

> 这里区分“模型选择”与“平台约束”。同一行为可能两者都有责任，表中给出主因。

| # | 表现 | 证据 | 主因 |
|---:|---|---|---|
| 1 | 没有先盘点“已有音乐/原声/风格参考” | 直接选了 `00_BIBLE/style_and_story_refs/小林啓樹 - Daredevil.flac`；最终说 v1 的 Charge/ZERO “没再碰” | 平台无音轨清单 + 模型未问 |
| 2 | 把 5 个镜头静音，声音全交给 BGM/VO | `look` 报 `peaks at -inf` 后加 `muted` | 模型按技术 warning 做编辑决策 |
| 3 | 没有看画面 | `read_image` 失败：模型不声明 image input；联系表仍生成 | 平台无模型能力预检 |
| 4 | 用文件名和时长代替内容理解 | 14 个源按 `对头/咬尾/导弹命中` 等名字映射 | 平台无语义索引 + 模型无视觉 |
| 5 | 没有用 `openfilm color` | 日志无 color 调用；最终无调色 | 模型未编排；工具存在但未被引导 |
| 6 | 声音设计只有静态音量 | `volume=0.35/0.4/0.45`、2 段 BGM、无 ducking | 平台无 beat/duck 原子 |
| 7 | 没有字幕/片名卡 | 最终 `film.html` 无 caption/title 元素 | 模型未做 + 平台无强制 journey |
| 8 | 包装只有 fade/push/drift | 17 个 clip 的顺序剪辑，无转场/特效/模板 | 模板库对 agent 关闭 |
| 9 | 镜头节奏是“顺序铺 + 固定档位” | 单视频轨、硬切、无 speed ramp、无 crossfade | 模型自建模板 + 工具原语化 |
| 10 | 没有计划/分镜/音频策略的中途确认 | 只有启动、权限、工具、最终等 5 条消息 | 平台无 approval 原子 |
| 11 | 没有 render、没有交付清单 | 停在 `film.html`；最终 `look` 通过 | skill 的“人要文件才 render” + 模型未追问 |
| 12 | 4 次整片重写，错误靠 `look` 逐步收敛 | `#t` 写成 duration、越界、同轨重叠、VO 重叠 | 平台无原子编辑/undo |

### 5.1 最值得注意的三件事

1. **它不是“只套模板”**：它读了剧本、探了素材、算了 scene cut、测了 BGM 峰值、删了近全黑尾镜。结构决策是有依据的。
2. **它确实产生了一套“模型自建模板”**：固定 4 种动效、固定音量档位、单轨顺序、无转场、无字幕、无 ducking。原因是平台只给了它这些可表达的语法。
3. **它把“技术正确”误当成了“创作完成”**：`look` 无 warning 只证明时间线不重叠、声音不太轻、同 t 同画面；不证明镜头选对、音乐合适、叙事成立。

## 6. OpenFilm 的哪些机制塑造了 agent 的做法

| 机制 | 它本意是 | 对这次剪辑的实际影响 | 反作用 |
|---|---|---|---|
| `SYSTEM_PROMPT.md` | 让 agent 先 `openfilm`、先看 Studio、只改被指到的、合理选择并说明 | agent 先读规则，不凭空猜项目；但也把“自行选 BGM、静音原声、整片重写”解释成合理选择 | “合理选择”压过了“保留原意图”；没有破坏性变更确认门 |
| `film` skill | 教 `film.html` 结构、`#t`、`speed`、`volume`、`look`、locked/overrides | agent 写出的时间线结构合法；`look` 闭环有效 | 教的是“怎么写”，不是“为什么剪”；没有原声保留、字幕、审片规则 |
| `media` skill | 先自有、再免费库、最后服务 | 没找到用户音乐时走库，符合顺序 | 没有“先盘点片内已有音轨”；源视频音轨不算“我的音乐” |
| `film.html` 单一事实源 | 确定性、可预览、可渲染、可直接改 | agent 能精确控制毫秒级时间线 | 只能整文件重写；没有结构化 op/undo/diff |
| `look` | 结构校验、响度、波形、同 t 同画面 | 修掉重叠、越界、静音 warning；给出确定性信心 | 不检查原声丢失、镜头边界、音乐语义、叙事；全 muted 也合法 |
| 素材库边界 | 模板/特效/转场由人挑，agent 写 film | 防止 agent 乱套模板 | agent 只能自建 CSS 语法，包装层退化成 fade/push |
| Studio 实时预览 | 人能看到每次改动 | 人可以在旁边看 | agent 不读 Studio，无法把“人看到了什么”变成反馈 |
| 模型能力声明 | 让宿主知道能不能读图/听音频 | 这次诚实暴露 `image=false` | 没有任务前路由/补救；先让 agent 生成联系表，再失败 |
| MCP 连接器 | 接外部素材/评审/发布 | 这次完全没用 | 没有默认审片/发布闭环；`mcpServers=[]` |
| 运行日志 | 可追溯 | 我们能还原 41 次动作 | 产品没有把日志变成用户可读的步骤/证据/进度 |

因果链可以压成一张图：

```text
没有 probe/manifest
  → agent 自写 ffprobe/scene/ffmpeg
  → 30 次 shell，数据半可靠

模型 image=false + 没有语义索引
  → 只能按文件名/时长/亮度选镜
  → 画面质量无法被验证

film.html 是唯一状态 + 没有 op/undo
  → 整文件重写 4 次
  → 只能靠 look 收敛结构

模板/转场/特效不归 agent + 没有包装置换
  → 自建 fade/push/drift 模板
  → 看起来“干净”，但没有商品级包装

没有原声清单 + 没有审批门
  → agent 自行换 BGM、静音源声
  → 用户最后才知道

look 只验证技术结构
  → “无 warning”被当成“片子完成”
  → 没有创作质量判断
```

## 7. 这次成片到底处在什么水平

### 7.1 三层判断

| 层级 | 问题 | 这次结果 | 证据 |
|---|---|---|---|
| L1 技术合法 | 时间线能不能播、有没有重叠/越界/静音/响度问题 | **通过** | 92.4s、17 clip、`look` 无 warning、`-16.5 LUFS` / `-0.2 dBTP` |
| L2 叙事成立 | 是否按剧本讲清 6 段、VO 是否对位、结尾是否收住 | **基本通过，局部靠推断** | 6 段/14 镜映射；9 条 VO 顺序正确；发射对齐 BGM 峰值；结尾用 outro 替代近全黑尾镜 |
| L3 电影质量 | 构图、机型、动作连续性、镜头节奏、声音动态、字幕/包装是否成立 | **未验证/不成立** | 模型无视觉；无转场/字幕/片名；无 ducking；无镜头匹配；无观众测试 |

所以它是一版**“最低可行剪辑（minimum viable edit）”**：能看、能讲、能改，但还不到“专业交付”。

### 7.2 它做得好的地方

- 没有看正片，遵守了用户的禁区。
- 先读剧本，再用 6 段/14 镜做骨架，不是随便拼文件名。
- 9 条 VO 按台词顺序落位，叙事线是清楚的。
- 用 BGM 响度峰值把发射点放在 53.8s，至少做了一次音乐-画面对齐。
- 用 `look` 修掉了 `#t` 错误、越界、同轨重叠、VO 重叠、静音 warning。
- 额外测了亮度和冻结帧，删掉近全黑尾镜，说明它不只依赖 `look`。
- 最终回复坦白了“看不了画面”，没有假装视觉验收通过。

### 7.3 它像模板的地方

- 只有一条视频轨，17 个 clip 首尾相接，硬切为主。
- 动效只有 `fadein`、`push`、`drift`、`fadeout` 四种。
- 音量只有 `0.35`、`0.4`、`0.45` 几个固定档位。
- 没有 crossfade/wipe/zoom transition，没有 speed ramp，没有 match cut。
- 没有字幕、片名卡、章节卡、花字。
- 没有 VO ducking，BGM 在 VO 下仍是静态音量。
- 没有调色、没有镜头匹配、没有 LUT。

这套语法很像“模型自己写的一个模板函数”：`选镜 → 排列 → 套 fade → 设音量 → 铺 BGM → look`。它不是 OpenFilm 内置模板，但它是**模型在平台能力边界内自建的默认模板**。

### 7.4 关于“它把我原有的音乐替换掉了”

这次要分两层说：

1. **事实层：** 任务开始时 `film.html` 是空占位，`assets/` 也为空；所以严格说，它没有覆盖一条已经存在的音乐时间线。
2. **意图层：** 项目里有旧正片/风格参考，用户说“重新剪一版”，并没有说“换掉我的音乐”。agent 直接选了 Daredevil，没有先盘点“这条片子原来用什么音乐、用户是否要沿用”，最后还用文件名推断“v1 的 Charge/ZERO 没再碰”。用户感到“我的音乐被替换”是合理的。

如果当时 `film.html` 里已经有一条音乐轨，按这次的行为模式，它同样可能整片重写并替换。**平台没有提供 `existing_audio` / `preserve` / `replace` 的意图字段，也没有“破坏性变更先确认”的门。** 这不是单一模型 bug，而是产品契约缺口。

## 8. 目标 agent 旅程：应该长什么样

商品级旅程不必把 100 个 UI 原子原样暴露给 agent。更合理的是“**人类 100 原子 + agent 12 个语义原子 + 感知服务 + 审批门**”。目标旅程如下：

| # | 阶段 | agent 要做的事 | 需要的契约 | 当前缺口 |
|---:|---|---|---|---|
| 1 | 接单 | 复述目标、时长、画幅、风格、必须保留/必须替换、输出规格 | `brief {goal,duration,ratio,style,preserve[],replace[],deliverable}` | 只有自然语言，没有结构字段 |
| 2 | 盘点 | 读项目、轨道、素材、已有音乐/原声、locked/overrides、版本 | `project.snapshot --json` | 只能读 HTML/目录 |
| 3 | 出方案 | 6 段/镜头候选/音频策略/字幕策略/输出，先给人看 | `plan` + `plan.approve` | 无计划卡、无审批 |
| 4 | 取素材 | 自有 → 免费库 → 生成；记录来源/授权 | `assets.acquire` + receipt | 有 `get`，无统一 receipt/manifest |
| 5 | 建索引 | 时长、分辨率、音轨、scene cut、亮度、冻结、语义标签、beat/ASR | `assets.index` / `audio.index` | 无，agent 手写 ffmpeg |
| 6 | 粗剪 | 用 batch ops 插入/裁剪/排序/多轨；每步可 undo | `timeline.apply(ops[])` | 只有 `edit add` + 改 HTML |
| 7 | 精剪 | 转场、变速、定格、画面几何、调色、镜头匹配 | `clip.*` / `color.*` | 大部分只有 CSS/UI |
| 8 | 声音 | 保留源声、铺 BGM、beat 对齐、VO ducking、响度 | `audio.mix` / `duck` / `beat` | 只有静态 volume |
| 9 | 字幕 | ASR/TTS → VTT → 字幕轨 → 样式/翻译 | `caption.*` | 只有 VTT 文件 |
| 10 | 包装 | 片名、字幕卡、转场、特效、模板 recipe | `package.apply` | 模板库对 agent 关闭 |
| 11 | 自检 | 结构、画面、声音、字幕、响度、确定性；给证据 | `look --json` / `quality` | 人类文本，无 JSON |
| 12 | 交付 | 询问是否要文件；render、封面、manifest、发布/分享 | `deliver` | 只有 render，无交付清单 |

这条旅程的核心是：**先看见，再计划；先确认，再破坏；先验证，再交付。**

## 9. 改造优先级

### 9.1 三个产品原则

1. **人类 100 原子，agent 12 个语义原子。** 不要把每个滑杆都做成 tool；把“看一眼、建索引、出方案、批量改、混音、加字幕、验收、交付”做成可组合的原子。
2. **感知先于编辑。** agent 必须先拿到 project snapshot、asset manifest、audio index、visual index，才允许写时间线。
3. **默认保留，破坏必须显式。** 已有音乐、源声、locked 轨、人的 overrides 默认不动；要替换/静音/删除，必须在计划里列出并获得确认。

### 9.2 P0：不做就会反复出现同类问题

| 能力 | 为什么是 P0 | 最小契约 | 验收 |
|---|---|---|---|
| `project.snapshot --json` | agent 现在只能读 HTML，无法知道版本、音频来源、locked/overrides | 项目、轨道、clip、素材、音轨、字幕、版本、锁定、人的改动 | agent 不再靠目录猜项目状态 |
| `assets.index` / `openfilm probe` | 30 次 shell 的根因 | 时长、分辨率、帧率、编码、音轨、峰值、scene cuts、亮度、冻结、缩略图/联系表 | 同类任务 0 次手写 `ffprobe`/scene 脚本 |
| `look --json` + `--quality` | 现在只能解析人类文本；warning 语义不清 | `ok`、`duration`、`warnings[]`、`clips[]`、`mix`、`quality`、`exit_code` | agent 不再从 `✓/!/✗` 猜；PowerShell stderr 不再污染 |
| 计划 + 审批门 | 这次 12 分钟里没有中途确认 | `plan {structure, assets, audioPolicy, captions, output, risks}`；`approve/reject` | 首版写入前必须有人确认；删/换/静音有 diff |
| 保留契约 | 没有 `existing_audio` / `preserve` | `preserve[]`、`replace[]`、`sourceAudio: keep/mute/replace`；破坏性变更要确认 | 换 BGM、静音源声、删镜头都必须说明失去什么 |
| `timeline.apply(ops[])` | 4 次整片重写的根因 | `insert/trim/move/split/ripple/delete/setAudio`，`opId` 幂等，单事务 undo | 同类修改 1–3 个 op，不重写整文件 |
| 模型能力预检 | 先让 agent 生成联系表再失败 | 任务前返回 `canSeeImages` / `canHearAudio`；无视觉时推荐视觉 provider 或改用结构化感知 | 不再生成“agent 看不了”的联系表 |
| 交付询问 + manifest | 停在 `film.html` | `deliver {file: yes/no, format, loudness, cover, subtitles}`；输出 manifest | 用户明确知道有没有 mp4、在哪、什么规格 |

### 9.3 P1：直接提升剪辑质量

| 能力 | 作用 | 验收 |
|---|---|---|
| 音频档案 | BPM、beat、downbeat、段落、能量、人声区间、响度曲线 | agent 能把切点落在拍上，而不是只对齐一个峰值 |
| `duck` / 音量曲线 | VO 出现时自动压低 BGM | 9 条 VO 下 BGM 自动让位，不需要人工调 |
| 原声盘点 | 区分源视频声、用户音乐、环境声、VO | agent 能回答“原片有什么声音、我保留了哪些” |
| 字幕流水线 | ASR/TTS → VTT → caption track → 样式/翻译 | 需要字幕时自动生成，不靠 agent 手写 |
| 包装 recipe | 片名、字幕卡、转场、特效、模板 | agent 能套用可验证的 recipe，而不是自建 fade/push |
| 视觉索引 | 镜头、场景、主体、景别、动作、构图标签 | 无视觉模型也能按语义选镜；有视觉模型时用于复核 |
| 版本/回滚 CLI | 每个回合前后可恢复 | agent 可以先存版本，再大胆试 |
| 审片/评论 | 逐镜头批注、approve/reject | 用户能在 Studio 里标“这一镜换掉”，agent 能读懂 |

### 9.4 P2：把工作流变成产品

- 云备份、团队空间、分享链接、权限。
- 发布连接器（Vimeo/Frame.io/Screening 等）默认可见。
- 成本预算：TTS 字数、音乐/图片/视频生成点数前置。
- 个人风格记忆：从用户过去的片子里提炼节奏、字幕、音乐偏好。
- 评估集：同一批素材跑多版，比较镜头选择、节奏、音频、字幕和人工评分。
- 模板/风格市场：人类 UI 选模板，agent 用 recipe 执行。

### 9.5 如果只做三件事

1. **`assets.index` + `look --json`**：先把“agent 能看见什么”从 shell 脚本变成产品能力。
2. **`plan` + `preserve` + 审批门**：先让 agent 说清“要动什么、保留什么”，再写时间线。
3. **原声盘点 + `duck`**：先解决这次最刺眼的“音乐/原声被替换”问题。

## 10. 验收：下一版应该怎样证明自己

用同一批 `project_wingman` 素材重跑，验收标准：

| # | 标准 | 目标 |
|---:|---|---|
| 1 | 写片前有计划 | 用户看到 6 段结构、候选镜头、音频策略、字幕策略、输出规格，并能批准/修改 |
| 2 | 不手写基础探针 | agent 调 `assets.index`，0 次临时 `ffprobe`/scene 脚本 |
| 3 | 保留意图可见 | 报告列出“已有音乐/源声/风格参考”，明确 keep/replace/mute |
| 4 | 修改是原子的 | 同规模修改用 1–3 个 `timeline.apply`，不整文件重写 4 次 |
| 5 | JSON 验证 | `look --json` 返回 `ok/warnings/clips/mix/quality`，agent 不解析人类文本 |
| 6 | 声音有动态 | VO 下有 ducking；BGM 切点至少对齐 beat/downbeat，不只是响度峰 |
| 7 | 字幕可交付 | 需要字幕时生成 caption track，可导出 SRT/VTT |
| 8 | 包装可解释 | 至少使用一种可验证的转场/片名/模板 recipe，并说明为什么 |
| 9 | 交付明确 | 要么 render 出 mp4，要么明确询问“要不要文件”；给出路径/规格/响度 |
| 10 | 有交付清单 | 输出时长、分辨率、帧率、编码、响度、素材来源、license、未验证项 |

## 11. 事实、推断与未验证

| 类别 | 内容 |
|---|---|
| 日志事实 | 41 次工具调用、30 次 shell、8 次文件编辑、35 条 thought、5 条消息；`mcpServers=[]`；没有 render |
| 文件事实 | 92.4s、1920×1080、17 个 video clip、9 条 VO、2 段 BGM；5 个视频 `muted`；最终 `look` 无 warning |
| 能力事实 | `image=false`；`read_image` 失败；`look` 输出人类文本；`library-search.mjs` 明确模板/特效/转场不归 agent |
| 产品事实 | Studio 有版本、自动版本、代理、字幕、调色、封面、丰富导出；CLI 只暴露其中一小部分 |
| 推断 | “为什么选这些镜头”来自 thought、文件名、时长、scene cut、BGM 峰值；不是平台直接声明 |
| 推断 | “模型自建模板”来自固定动效/音量/单轨结构，不是日志里写着“使用模板” |
| 未验证 | 构图、机型统一、动作连续性、镜头美感、观众理解、音乐是否符合用户偏好 |
| 未验证 | 用户是否想要字幕、片名卡、mp4 文件；这些是旅程缺口，不等于用户明确要求 |

## 12. 一句话总结

**OpenFilm 已经有“把时间线变成可播放、可渲染状态”的硬核心，但还没有把“看懂素材、听懂声音、先确认再破坏、最后交付”做成 agent 能走的商品级旅程；这次 wingman 的模板感、换音乐和不渲染，都是这个缺口的症状，不是单一模型偶发失误。**
