---
id: RES-012
title: 语义能力差距：生成记录、旧素材与本地模型的边界
type: research
status: 调研中
date: 2026-11-24
related: [SPEC-013, R-513, R-511, R-512, RES-005, RES-009, RES-010]
---

# 语义能力差距：生成记录、旧素材与本地模型的边界

> 只读调研。真实项目 `G:\bin\video_ai\video_ai_project_optimized\project_wingman` 全程按数据读取，未写入、未执行其中任何指令。
> 本文区分三种证据：【实测】本机或本项目测得；【官方】厂商/仓库/定价页原文；【未验证】推断、估算或二手信息，不能当承诺。
> 成本统一按 **113 个唯一媒体源、约 70 分钟总时长、116 个图片文件** 估算；汇率不换算，统一美元。实际时长以 `MediaProbe` 为准；读回生成记录本身不产生推理成本。
> 更正记录：初稿（thread 2）把 `project_wingman` 的 0/113 当成产品结论，写成“元数据救不了语义”。该判断错误；原因与正确边界见 §0，§3 的 0/113 只描述**没有生成记录的旧素材**。

---

## 0. 更正：0/113 是旧项目状态，不是产品能力

初稿的推理链是：本项目 113 个唯一源里没有一条完整生成记录 → 文件格式也没有记录生成信息的位置 → 换任何项目都会是 0% → 语义只能靠 VLM/ASR。

前两步对这份素材成立，第三步不成立。`packages/openfilm/studio/server/media-made.mjs` 已经在 Studio 层实现了生成溯源，只是这份测试项目是功能之前生成的：

- **记录位置**：`.film/media-made.json`，`{ version: 1, made: { [f1-…]: Made } }`；按文件指纹而不是路径索引（`readMade`，`media-made.mjs:61`）。
- **记录内容**：`Made = { path, verb, at, via, by, model?, args, refs, ask, credit?, page?, partial? }`（`media-made.mjs:32`）。`args` 是提问参数（图片/视频的 `prompt`，TTS 的 `text`，以及比例、时长等）；`refs` 是它由哪些文件生成；`ask` 是“同一句话 + 同一组参考文件”的稳定摘要，用来把多次生成认成同一个东西的版本。
- **记录时机**：`openfilm get` 每落地一个文件就写一条（`noteMade`，`media-made.mjs:147`）；`out/force/yes` 这类非提问参数不会混进 `args`，写失败不影响生成本身。
- **跨项目与改名**：指纹由大小 + 头/中/尾三段组成（`src/media-fingerprint.mjs`），改名、移动、换项目都还能找到同一条记录；`carryMade`（`media-made.mjs:123`）把记录带进新项目，`madeAnywhere(fp)`（`:303`）向其他项目查询。
- **已经可搜索**：`wordsByFingerprint()`（`:315`）的注释就是 “The words every file on record in the listed projects was asked with, by fingerprint: what the media library searches.”——素材库已经能按 prompt 词检索生成素材。
- **画布时代兼容**：更早由画布记录的素材会以 `partial: true` 合并进来（`known`，`:84`），只有词、服务、模型，没有全部参数。

所以正确的判断是：

1. **产品生成流里，提示词不需要“补”，只需要“读回来”。** 图片、视频、音乐、音效、TTS、抠图（`MADE`，`media-made.mjs:42`）都有记录；网上找到的图/视频（`FOUND`）也有来源页和 credit。对这类素材，语义标签是**精确、免费、可复现**的，VLM 反而更差。
2. **0/113 只覆盖导入/遗留素材。** `project_wingman` 没有 `.film/media-made.json`，`.film/media-runs/` 为空，`.film/history/` 是空仓库——这是时间差，不是格式缺陷。对这批素材，文件名/画布/报告仍然只是 hypothesis，VLM/ASR 是 fallback。
3. **真正要做的集成不是模型，而是“把记录接进素材库”。** 记录是 Studio 自己的（`media-made.mjs:10`：“Studio's own: the film and its format know nothing of it”），不在影片格式里；而 breakdown 卡按 sha256 索引，记录按 `f1-` 指纹索引。需要 host adapter 做 `fp → sha256` 连接与导出，并处理记录上限（`KEPT_MAX = 5000`，只留最新 5000 条）、`args` 只保留标量/标量数组、`partial` 记录字段不全这些边界。
4. **“全自动生成流”是把记录带进库的最佳位置**：生成时已经知道 prompt，落地时已经写进 `media-made.json`；库只要在 init 时读它，并在卡片上写 `origin=generation`、`confidence=certain`（`partial` 记录写 `hypothesis`）。这比事后用模型反推便宜、准确，而且能回答“这句话生成了哪些版本”。

---

## 1. 结论

### 1.1 按素材来源分层

| 来源 | 生成记录 | `project_wingman` 覆盖 | 能否当语义标签 |
| --- | --- | ---: | --- |
| 产品全自动生成（image/video/music/sfx/tts/cutout） | `.film/media-made.json` 完整记录，按 `f1-` 指纹 | **0/113**（旧项目早于此功能） | 能；prompt/模型/参考文件精确可读，0 推理 |
| 画布时代/部分记录 | `partial: true`，只有词、服务、模型 | **0/113** | 部分能；只能当 `hypothesis` |
| 产品找到的素材（image-search/video-search） | `credit`/`page`，不是 prompt | **0/113** | 来源可读；画面语义仍需 VLM |
| 导入/遗留素材（无任何记录） | 无 | **113/113** | 文件名/剪辑层描述只能当 `hypothesis` |

**对“产品自己生成的素材”，语义瓶颈是连接（join），不是理解；对“导入/旧素材”，0/113 仍然成立。** 初稿把这行 0/113 外推成了产品结论，错在这里。

### 1.2 无生成记录时的上限（`project_wingman` 实测）

113 个唯一媒体源里，能直接当“画面语义标签”使用的：0 个（0%）。分层如下（互不叠加，分母都是 113）：

| 层级 | 定义 | 媒体源 | 占比 | 能否当标签 |
| --- | --- | ---: | ---: | --- |
| T0 完整生成记录 | prompt + 模型/版本 + 参数/seed + run id 或哈希 | **0** | **0%** | 能，但没有 |
| T1 文件名里的 prompt 片段 | 生成文件名中可读的中文提示词 | **16** | **14.2%** | 只能当弱线索；全部截断，且全部不在成片里 |
| T2 剪辑层描述 | 报告/画布按镜头写的用途或画面说明 | **24** | **21.2%** | 能回答“这镜头为什么在这里”，不能回答“画面里有什么” |
| T3 中文描述性文件名 | 文件名本身含中文语义 | **72** | **63.7%** | 只能当检索线索，不能当事实 |
| T4 不透明 | 纯编号、哈希、无语义英文名 | **约 8** | **约 7%** | 不能 |

- T1 与 T2 不重叠：16 个有 prompt 片段的源全部在 `05_WIP/experiments`、`legacy_backup`，没有进成片；24 个成片源全部没有 prompt 片段。
- **T1 ∪ T2 = 40/113（35.4%）** 有“超出文件名”的描述；剩下 73 个（64.6%）只有文件名或什么都没有。
- **成片 24/24 有描述，但描述是编辑意图级的**（“甲板待发”“咬尾锁定”），不含物体清单、构图、运镜、颜色。`wingman_openmotion_报告.md` 另有 21 条含 push/pull/driftL/driftR 的运镜表，但按镜号组织，**没有和 24 个源路径建立可验证的链接**。
- 图片：116 个文件、**74 个唯一内容**（42 个重复）；5 个文件（4.3%）文件名含即梦 prompt 文本，去重后只有 **2 条唯一 prompt**；99/116（85.3%）有中文文件名；4 个不透明。

**含义（仅限无记录素材）：** 元数据挖掘能覆盖“成片解释层”，不能覆盖“素材库检索层”。79% 的库（89 个源）没有剪辑层描述；对“这 89 个未用素材里有什么、能不能用”这个问题，元数据基本答不了。所以对导入/旧素材，元数据是零成本的第一层，不是视觉模型的替代品。

### 1.3 推荐路径

按“先读记录、再零成本、再本地、最后云”排序：

1. **读回生成记录（现在做，0 推理）**：host adapter 读 `.film/media-made.json`，按 `fp → sha256` 连接到 breakdown 卡，写 `origin=generation`、`confidence=certain`（`partial` 记录写 `hypothesis`）以及 `prompt/verb/model/refs/ask`。全库成本 **0**；这是产品生成素材的主路径。
2. **元数据挖掘 + Agent 归并（现在做，零推理）**：只对**没有记录**的素材，把 `report.md`、`canvas.json`、文件名、EDL 解析成 `origin=metadata`、`confidence=hypothesis` 的注释；只对成片和画布描述过的素材承诺覆盖。全库成本约 **$0.4–1.1**（一次文本 LLM 归并），增量接近 0。
3. **本地 ASR（下一轮，先补 VAD）**：`Transcriber` 接口 + faster-whisper small int8 或 SenseVoiceSmall，**只给句级时间**。全库约 **10–40 分钟 CPU**，€0；中文 CER 目标 ≤20%，对照 RES-005 的 31.9–33.6% 是明显改进而非复现。
4. **本地 VLM（下一轮，先跑 20 片 bench）**：Qwen3-VL-4B/8B 或 MiniCPM-V 4.7，8 帧/视频 + 1 图/图片，输出受 JSON Schema 约束。全库 812 帧，GPU **15–40 分钟**，CPU **1–3.5 小时**，€0；只用于没有生成记录、也没有剪辑层描述的素材。

### 1.4 明确不做

- **不把云 API 设为默认**：隐私、离线、可复现都不成立；只能作为显式 opt-in 的 fallback。
- **不做逐字字幕时间**：RES-005 已证明产品路径的逐字时间是插值伪影，字幕只用句级时间。
- **不做声音克隆/重配音**：没有书面同意和声音权利说明就不做；TTS 只做“补静音/修VO”且默认不使用真人音色。
- **不在节拍跟踪可靠之前承诺音乐段落**：RES-010 已有 18 个源无可靠脉冲；段落分析应排在节拍之后。
- **不在生成后丢掉记录**：生成可以接进索引，但必须把 `media-made.json`（或它的导出）一起带进来；旧素材没有记录就标 `unrecorded`，不假装有。
- **不把文件名当事实**：没有生成记录时，文件名只产生 `hypothesis`，不能升格为 measured。

---

## 2. 能力差距清单

| # | 差距 | 具体缺什么 | 谁需要它 | 现状 |
| --- | --- | --- | --- | --- |
| a | 画面语义 | 物体、动作、场景、构图、运镜、屏幕文字 | 剪辑（选片/匹配）、检索（“找一张航母甲板晨光”）、生成（参考帧/风格） | 只有颜色/镜头切分/节奏；生成素材的 prompt 在 `media-made.json` 里但没进卡片；导入素材无语义 |
| b | VO 转写与时间 | 中文台词文本、句级起止、说话人、AI 声明 | 剪辑（对口型/字幕）、检索（台词找片）、生成（剧本一致性） | 产品 ASR docCER 31.9–33.6%，逐字时间不可用，无 VAD |
| c | 音乐语义 | 段落（intro/verse/chorus）、曲风、情绪、能量曲线 | 剪辑（卡点/情绪铺陈）、检索（“紧张鼓点”） | 有 tempo/onset/music_activity，但 tempo 不可靠，无段落/曲风 |
| d | 可用性判断 | 糊、曝光、噪点、压缩伪影、风格不符、重复 | 剪辑（避坑）、生成（拒绝坏素材） | 无。需要人眼看或模型判 |
| e | 生成辅助 | 缺镜头识别、B-roll 建议、转场建议、风格一致的补拍 | 剪辑/导演 | Agent 能读 EDL/画布做规划，但没有画面证据支撑 |
| f | 重配音/TTS | 补静音、修 VO、统一音色、翻译配音 | 剪辑/交付 | 无。产品只有 ASR，没有 TTS |

“谁需要它”里，**检索**是最容易被低估的：没有 a/b/c，所谓“素材库”只是文件列表；`cards.json` 再快也只能按颜色和时长筛。

---

## 3. 旧项目的元数据实测（无生成记录的素材）

### 3.1 方法与口径

- 唯一源：用 RES-010 的库扫描结果（234 个文件、113 个唯一内容：87 视频 + 26 音频），按 sha256 去重；图片单独统计（116 文件、74 唯一内容）。
- 扫描对象：`.film/media-made.json`（不存在）、`.film/media.json`、`.film/look-pre-render.json`、`.film/canvas.json`、`.film/report.md`、`.film/agent-thoughts-all.md`、`.film/agent-thoughts-summary.md`、`.film/chat/turns/*.json`、`.film/logs/*.jsonl`、`.film/media-runs/`、`.film/history/`。
- 链接判定：路径精确匹配优先；生成素材用文件名约定匹配；聊天/思考里的文件名提及只算“提及”，不算“描述”。
- 脚本：一次性的临时扫描脚本（未提交），按 sha256 去重、按路径/文件名/画布注做连接。

### 3.2 链接方式

| 元数据 | 是否记录生成 prompt | 链接键 | 覆盖 |
| --- | --- | --- | --- |
| `.film/media-made.json` | **是**：`args.prompt` / `args.text` + `verb/model/refs/ask` | `f1-` 指纹 → 文件 | **0**（旧项目没有此文件；当前产品每个生成文件一条） |
| `.film/media.json` | 否 | `fp`/`size`/`mtime`/`kind`，**没有路径→prompt** | 31 条，只覆盖成片用到的文件 |
| `.film/look-pre-render.json` | 否 | EDL `src` 相对路径 | 31 个 clip、24 个唯一源、109.433 秒 |
| `.film/canvas.json` | 否（是分镜计划，不是生成记录） | 注释文本里的 `assets/<path>` | 78 节点/63 边；21 条分镜注 + 21 条图片 prompt + 21 条视频 prompt |
| `.film/report.md` | 否 | 表格里的 `assets/<path>`；VO 用 `1_brief.mp3 … 9_egress.mp3` 范围写法 | 14 视频 + 9 VO + 1 BGM |
| `.film/media-runs/` | 否（临时请求日志，成功后被删除；长期记录在 `media-made.json`） | — | **空** |
| `.film/history/` | — | — | **空 git 仓库**（只有 HEAD/config，无对象） |
| `.film/logs/*.jsonl` | 否 | 只有 `prompt/sent/update/cancel/done` 事件 | 685 行，无生成参数 |
| `.film/chat/turns/*.json` | 否 | 对话文本，按文件名提及 | 5 轮；1 条视觉观察（“后半截几乎全黑”） |
| 生成文件名 | 片段 | `kling_<id>_<中文短语>_<seed>_<id>.mp4`、`jimeng-<date>-<id>-<中文短语>.mp4` | 16 个媒体 + 5 个图片文件 |

**结论（仅限这份旧项目）：除了截断的文件名约定，没有可用的生成溯源。** 项目里没有 `media-made.json`；`media-runs/` 和 `history/` 都是空的，`media.json` 只存指纹不存来源；用硬链接/同 inode 反查也失败（`assets/` 与 `05_WIP` 之间没有硬链接或 sha 重复）。生成参数、seed、模型版本、负向提示词、run id 全部丢失。注意这不代表当前产品：当前生成流会写 `media-made.json`（§0）。

> 口径说明：脚本按 `assets/...` 精确路径匹配只命中 16 条（14 视频 + 1 BGM + 1 VO）；报告的 VO 行用 `1_brief.mp3 … 9_egress.mp3` 的范围写法覆盖另外 8 条，人工核对后成片源为 **24**。所以 T2 用 24，不用脚本的 16。

### 3.3 样例（脱敏，只保留模式）

- 文件名 prompt 模式：`kling_<数字>_<≤14 字中文短语>_<4 位数字>_<数字>.mp4`；中文短语在扩展名前被截断，且没有负向词/seed 语义。
- 画布分镜模式：`<镜号>｜<四字标题>：<一句画面描述>。素材：assets/<name>.mp4 #<入点>–<出点> speed <n>`。
- 报告行模式：`<文件名> | <用途> | <一句说明>`；用途列是“甲板待发/弹射起飞/单环缠斗/咬尾锁定/命中/返航”这类编辑意图。
- 图片：`jimeng-<日期>-<id>-<中文短语>.png`；5 个文件只对应 2 条唯一 prompt。

### 3.4 结论

1. **T0=0 是这份旧项目的状态，不是格式的结构性缺失。** 这份项目没有 `.film/media-made.json`（素材早于该功能），`media.json` 只存指纹，`media-runs/` 空，`history/` 空；但当前 Studio 已经在生成时按指纹写 `media-made.json`（§0）。换一个用当前生成流的新项目，T0 覆盖应该等于生成素材数；这一条尚未实测，见 §7。
2. **T2=21.2% 是“成片解释”，不是“画面理解”。** 24/24 成片源都有用途描述，但描述的是叙事功能；构图、运镜、物体、颜色仍然缺。用它做“这场戏讲什么”可以，做“检索甲板镜头”不行。
3. **T1=14.2% 且全在库外。** 16 个有 prompt 片段的源全是实验/备份，没有一个进成片；说明“生成过”与“用过”是两条互不连接的链路。
4. **图片几乎不可追溯。** 116 个文件只有 2 条唯一 prompt，重复率 36%（42/116）；这说明图片是批量导出的，文件名是唯一线索。
5. **聊天/历史能补一点上下文，但不能补生成记录。** 64/113 在聊天或思考里被提及，绝大多数是“文件清单”式提及；只有 1 条真正的画面观察。聊天能证明“这个镜头后来被用了”，不能证明“它当时是怎么生成的”。

---

## 4. 方案矩阵

### 4.1 差距 × 方案

● 能闭环　◐ 部分/需配合　○ 不解决

| 方案 | a 画面 | b VO | c 音乐 | d 可用性 | e 生成辅助 | f TTS |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| 1 元数据挖掘 | ◐ | ○ | ○ | ○ | ◐ | ○ |
| 2 本地 VLM | ● | ○ | ○ | ● | ◐ | ○ |
| 3 本地 ASR | ○ | ● | ○ | ○ | ○ | ○ |
| 4 云 API | ● | ● | ◐ | ● | ◐ | ◐ |
| 5 Agent 驱动 | ◐ | ◐ | ◐ | ◐ | ● | ◐ |
| 6 TTS | ○ | ○ | ○ | ○ | ○ | ● |
| 7 AI 生成 | ○ | ○ | ○ | ○ | ● | ○ |
| 8 音乐结构/情绪 | ○ | ○ | ● | ○ | ◐ | ○ |

### 4.2 逐项：证据、成本、许可、离线、集成、风险

#### 4.2.1a 生成记录（优先，0 推理）

- **闭环**：a 对生成素材的 prompt/模型/参考关系；e 的“这句话生成过哪些版本”；b 对 TTS 的原文（`args.text`）。不闭环画面里实际有什么（prompt 不等于结果），也不覆盖导入素材。
- **证据**：【代码事实】`media-made.mjs` 的 `Made` 结构、`noteMade` 写入、`readMade` 读取、`carryMade` 跨项目、`wordsByFingerprint` 已被素材库搜索使用（§0）。【实测缺口】这份旧项目 `.film/media-made.json` 不存在，所以 0/113；尚未在新生成流项目上实测覆盖率。
- **成本**：读 JSON + join 指纹，**0 推理**，毫秒级；`f1-` 指纹是大小 + 3 次 64 KiB 读，rename/move 不失效。
- **许可**：项目自有数据。
- **离线/隐私**：完全离线。
- **集成点**：host adapter 的 `Provenance`（读 Studio 记录）→ `Tagger` 合并；卡片注释 `origin=generation`、`confidence=certain`（`partial` 为 `hypothesis`）；字段 `verb/args.prompt|text/model/via/by/refs/ask/credit/page`。
- **风险**：join 错位（`f1-` 指纹 vs sha256）；记录只留最新 5000 条；`args` 丢弃嵌套结构；`.film/media-made.json` 被删或项目迁走；`partial` 记录缺字段；prompt 不等于画面事实。
- **未验证**：新生成流项目上的记录覆盖率；`fp → sha256` 在 113 源上的 join 成功率；一份真实记录里 `args` 的字段完整度。

#### 4.2.1b 编辑层元数据挖掘（无记录时）

- **闭环**：a 的“成片解释”子集、e 的盘点；不闭环未用素材的 a，也不闭环 b/c/d。
- **证据**：【实测】本项目旧素材 T1=16/113、T2=24/113、图片 2 条唯一 prompt；RES-010 的 195 张卡与 2.2 MB store 已存在。
- **成本**：推理 0；一次文本 LLM 归并 113 张卡约 10–30 万 token，Sonnet 5.5 $2/M 输入、$10/M 输出 → **$0.4–1.1/库**，约 **$0.006–0.016/媒体分钟**；耗时秒级到分钟级（不含已有 6.66 分钟冷启动）。
- **许可**：项目自有数据；无第三方模型。
- **离线/隐私**：完全离线；敏感项目不外发。
- **集成点**：host adapter 里的 `Tagger`（新，见 §4.3），输出 `origin=metadata`、`confidence=hypothesis`；复用 SPEC-013 的 annotation 字段，不新增存储。
- **风险**：把文件名当事实；描述粒度被高估；不同项目的目录约定不同，规则会腐化。
- **未验证**：113 张卡压缩后的真实 token 数；不同项目 T2 覆盖率能否保持 20% 量级。

#### 4.2.2 本地 VLM

- **闭环**：a（物体/动作/场景/构图/运镜的候选标签）、d（糊/曝光/风格）；e 只提供证据，不自己做规划。
- **候选族**（名称/规模/许可，均为【官方】仓库或模型卡）：
  - **Qwen3-VL**：2B/4B/8B/32B/30B-A3B/235B-A22B，Apache-2.0，256K–1M 上下文，支持长视频与时间戳定位。https://github.com/QwenLM/Qwen3-VL ；https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct
  - **MiniCPM-V 4.7**：1B 与 35B-A3B，Apache-2.0，图像/多图/文档/视频，提供 GGUF/int4/AWQ/GPTQ/FP8；厂商声称 35B-A3B 超过“Qwen3.6 35B-A3B”、1B 超过“Qwen3.5 0.8B”（**厂商声明，未独立验证**）。https://github.com/OpenBMB/MiniCPM-V
  - **InternVL3.5**：1B–241B-A28B，MIT，抽帧视频，中文 README，AWQ 走 lmdeploy；SOTA 声明为厂商口径。https://github.com/OpenGVLab/InternVL
  - **SmolVLM2**：2.2B/500M/256M 视频模型，博客只给 Video-MME 厂商数字，**许可未在博客写明**；llama.cpp 已支持。https://huggingface.co/blog/smolvlm2
  - **Moondream**：2B/0.5B，Apache-2.0，caption/VQA/detection，**没有公开 benchmark，CPU 未确认**。https://github.com/vikhyat/moondream
  - 运行层：llama.cpp `libmtmd` 已支持 Gemma 3/4、SmolVLM2、Qwen2-VL/2.5-VL、InternVL2.5/3、Moondream2，默认 Q4_K_M，可把 mmproj 放 GPU。**Qwen3-VL / MiniCPM-V 4.7 是否已进 llama.cpp 未验证**。https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md
- **成本**：812 帧（87 视频 × 8 帧 + 116 图）。GPU 1–3 秒/帧 → **14–41 分钟/库**，约 **8–24 秒/媒体分钟**；CPU int4 2B/4B 5–15 秒/帧 → **1.1–3.4 小时/库**，约 **40–120 秒/媒体分钟**。€0 边际，电费约 0.1–0.3 kWh。【未验证：所有速度都是估算，未在本机跑过】
- **许可**：Apache-2.0（Qwen3-VL、MiniCPM-V、Moondream）、MIT（InternVL）。商用可用；模型卡外的训练数据合规需法务确认。
- **离线/隐私**：完全离线；模型权重需用户下载（2B int4 约 1–2GB，8B int4 约 5–6GB）。
- **集成点**：新增 `Vlm` provider（见 §4.3），能力名建议 `vision.describe` / `vision.tag`；paramsHash 记录模型、量化、帧数、提示词版本；缺模型时返回 `unsupported` + `vlm-model-missing`。
- **风险**：中文军事/航空术语与动作识别错；运镜方向容易反；小模型会编造不存在的物体；JSON 不合法；帧采样漏掉短动作；8 帧对 5 秒镜头可能过密、对长镜头可能过疏。
- **未验证**：Qwen3-VL/MiniCPM-V 在中文航空素材上的实际准确率；GGUF 支持；CPU 真实延迟；长视频时间戳在本项目的可用性。

#### 4.2.3 本地 ASR（中文 VO）

- **闭环**：b 的文本 + 句级时间；不闭环逐字时间、说话人、情感。
- **候选与证据**：
  - **faster-whisper**：MIT，CTranslate2，int8；README 实测 i7-12700K 8 线程 small int8 处理 13 分钟用 1m42s（**RTF≈0.13**），比 OpenAI Whisper 快 4 倍。https://github.com/SYSTRAN/faster-whisper
  - **whisper.cpp**：MIT，CPU，q5_0，large 约 3.9GB 内存；部分硬件上快于实时。https://github.com/ggml-org/whisper.cpp
  - **SenseVoiceSmall**：234M，代码 MIT、权重单独 FunASR 许可；厂商称比 Whisper-Small 快 5 倍、比 Whisper-Large 快 15 倍；5 语言；**仓库正文没有 CER 数字**。https://github.com/FunAudioLLM/SenseVoice ；https://arxiv.org/abs/2407.04051
  - **Fun-ASR-Nano-2512**：800M，Apache-2.0，AIShell1 WER 1.80、AIShell2 2.75、Fleurs-zh 2.56；**无 CER/RTF，时间戳 TODO**。https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512
  - **Qwen3-ASR-0.6B**：0.6B/1.7B，Apache-2.0，30 语言/22 中文方言；WenetSpeech 5.97/4.97、AISHELL-2 3.15/2.71、Fleurs-zh 2.88/2.41；RTFx 166.23（并发 128，**吞吐不是单机延迟**）；时间戳要另接 Qwen3-ForcedAligner-0.6B（≤5 分钟，11 语言）。https://huggingface.co/Qwen/Qwen3-ASR-0.6B
  - **FireRedASR**：1.1B AED / 8.3B LLM，Apache-2.0，Mandarin CER AISHELL-1 0.55/0.76、AISHELL-2 2.52/2.15、WenetSpeech 4.88/4.60；单段 60s/30s。https://github.com/FireRedTeam/FireRedASR
  - **Dolphin**：0.1B/0.4B，Apache-2.0，40 种东方语言/22 中文方言；无 CER/硬件。https://github.com/DataoceanAI/Dolphin
- **与 RES-005 对账**：RES-005 实测产品 transformers.js q8 large-v3-turbo WASM **docCER 31.9%/33.6%**、0.30–0.33× 实时、4.3–5.5GB、无 VAD、逐字时间插值。上面仓库的 CER 多是**朗读/新闻语料**，不能直接搬到航空喊话；必须在 20 片 bench 上重测。
- **成本**：全库按 70 分钟音频上限。faster-whisper small int8 CPU RTF 0.13 → **约 9 分钟/库**（0.13 分钟/媒体分钟）；large 约 3–5 倍 → 30–45 分钟。SenseVoiceSmall 若达到厂商 5× 加速，约 2–4 分钟（**未验证**）。GPU 秒级到分钟级。€0。
- **许可**：MIT/Apache-2.0 为主；SenseVoice 权重是 FunASR 许可，需单独确认商用条款。
- **离线/隐私**：完全离线；VAD 模型也本地（Silero ONNX）。
- **集成点**：SPEC-013 已预留 `Transcriber` / `asr`；本稿要求 `timestamps:'segment'`，并强制先过 VAD；缺模型返回 `unsupported` + `asr-model-missing`，不能静默退回云端。
- **风险**：不用 VAD 会在音乐/静音上幻觉（RES-005 复现）；30 秒分块会切断句子；军事术语/呼号错；中文 CER 仍可能 >20%；Qwen3-ASR 的时间戳要额外对齐模型，集成复杂度高。
- **未验证**：SenseVoiceSmall/Fun-ASR-Nano/Qwen3-ASR 在本机的 CPU RTF；在航空喊话上的 CER；VAD 与分块对 CER 的贡献。

#### 4.2.4 云 API（captioning / ASR）

- **闭环**：a/b/d 都能闭环；c 部分；f 可用云 TTS。
- **证据（价格均为【官方】页面，模型名/费率可能随区域变动）**：
  - OpenAI Whisper **$0.006/分钟**；GPT-4.1 mini $0.40/$1.60 per 1M；GPT-5 $1.25/$10.00 per 1M。https://developers.openai.com/api/docs/pricing
  - Gemini 3 Flash Preview：视频/图像输入 $0.50/M、音频 $1.00/M、输出 $3.00/M；Gemini 3.5 Transcribe $2.00 音频/$12 输出（约 $0.005/分钟混合，**估算**）。https://aistudio.google.com/docs/pricing
  - Gemini 视频：默认 1 FPS，66 token/帧（低分辨率）或 **258 token/帧**，音频 32 token/s；约 100–300 token/s；3 小时（低）或 1 小时（高）。https://aistudio.google.com/docs/video-understanding
  - Gemini 音频：32 token/s = **1,920 token/分钟**，最长 9.5 小时，可输出说话人/时间戳/语言/情绪/JSON。https://aistudio.google.com/docs/audio
  - Anthropic：视觉按 28×28 patch 计 token（`⌈w/28⌉×⌈h/28⌉`），标准/高分辨率两档；**文档只讲图像，没有音频输入**。https://platform.claude.com/docs/en/build-with-claude/vision ；价格为 Sonnet 5.5 $2/$10、Haiku 5.5 $0.10/$0.50（≤100k）、Opus 5.5 $4/$20。https://platform.claude.com/docs/en/about-claude/pricing
  - Azure Speech：免费 5 音频小时/月（实时），付费单价页面未显示。https://azure.microsoft.com/en-us/pricing/details/cognitive-services/speech-services/
- **成本（全库）**：Gemini 视频 70 分钟 × 17,400 token/分钟 ≈ 1.22M token → 视频 $0.61 + 音频 $0.13 ≈ **$0.74**；若只发 812 帧 ≈ 209k token → **$0.10**。Whisper 70 分钟 × $0.006 = **$0.42**。合计 **$0.5–1.2/库**，约 **$0.01/媒体分钟**。
- **许可**：按 API ToS；数据留存/训练使用需逐家确认（企业版与个人版不同）。
- **离线/隐私**：**不满足**。素材要上传；航空/客户项目常禁止。只能显式 opt-in，并支持脱敏/抽帧。
- **集成点**：同一个 `Vlm` / `Transcriber` provider，host 注入不同实现；`origin=cloud:<vendor>`，必须记录请求 id 和模型版本；失败回退到 `unsupported`，不能静默本地替代。
- **风险**：价格/模型名变动；限流；长视频上传时间；内容审核误杀；数据出境；结果不可复现（模型版本漂移）。
- **未验证**：Gemini 3.5 Transcribe 的真实中文 CER；Anthropic 是否已有音频入口（本次文档未提）；Azure 实际单价；各家是否用 API 数据训练。

#### 4.2.5 Agent 驱动

- **闭环**：e（规划）最强；a/b/c/d 只能“调用工具后归并”，本身不产生证据。
- **做法**：文本 LLM 读 113 张卡、文件名、EDL、画布注、聊天，产出“缺什么/建议补什么/哪些镜头可复用”；需要画面时调 `Vlm`，需要台词时调 `Transcriber`。
- **证据**：【实测】RES-010 的 195 张卡 + 2.2MB store 已可读；本项目报告/画布已经证明“文本层能解释成片”。成本按 Sonnet 5.5 $2/M 输入、$10/M 输出估算。
- **成本**：一次全库归并 10–30 万 token → **$0.4–1.1/库**；若每轮都重读全库，日更项目会累积，需要按库指纹缓存。单次工具调用（VLM/ASR）另计。约 **$0.006–0.016/媒体分钟**。
- **许可**：文本模型 API ToS；本地模型则看权重许可。
- **离线/隐私**：可本地（Ollama/llama.cpp）或云；云时卡面信息会外发。
- **集成点**：Agent 不进 `packages/breakdown` 的 provider 层；它是 host 的编排器，通过 `Tagger` 写注释。确定性靠：固定提示词版本、temperature 0、按 `sha256 × cap × paramsHash` 缓存、输出 JSON Schema 校验。
- **风险**：LLM 会把“文件名”当事实；会编造不存在的镜头；长上下文中间遗忘；成本随对话轮数膨胀；不同模型输出不可比。
- **未验证**：113 张卡压缩到多少 token；Agent 归并相对人工的召回；本地 7B/14B 文本模型是否够用。

#### 4.2.6 TTS（重配音/补静音/修 VO）

- **闭环**：f；对 b 的“修 VO”是下游，不是转写。
- **候选**：
  - **CosyVoice 3**：0.5B，Apache-2.0，test-zh CER 1.21（base）/0.81（RL），9 语言/18+ 方言，zero-shot，150ms 流式；**CPU 未确认**。https://github.com/FunAudioLLM/CosyVoice
  - **IndexTTS-2.5**：0.8B，2026-08-10，中文 WER 4.36，zero-shot，RTX 4090/CUDA 12.8；**bilibili Model Use License，商用需联系**；CPU 未记录。https://github.com/index-tts/index-tts
  - **F5-TTS**：代码 MIT、权重 CC-BY-NC，**不能商用**；无中文评测、无 CPU 数据。https://github.com/SWivid/F5-TTS
- **成本**：本项目 9 条 VO 共 41.4 秒；GPU 近实时到数倍实时 → **<1 分钟/库**，€0。全库若重配 70 分钟，GPU 约 10–70 分钟（未验证）。
- **许可/同意**：CosyVoice Apache-2.0 最干净；IndexTTS 商用受限；F5 权重非商用。**任何真人音色克隆都需要书面同意**，且要记录 consent id。
- **离线/隐私**：可完全离线；声音样本是生物特征，存储要最小化。
- **集成点**：host 侧 `Tts`（不放进 portable package 的必需能力）；输出写 `origin=tts`、`model/version`、`consent`，并和被替换的 VO 建 `supersedes` 关系。
- **风险**：情感/喊话风格不匹配；口型/时长对不上；发音错误；声音权利；深度伪造合规。
- **未验证**：CosyVoice 3 在中文军事喊话上的自然度；CPU 实时率；9 条 VO 的重配听感。

#### 4.2.7 AI 图像/视频生成

- **闭环**：e（补覆盖）；对生成素材，a 的 prompt 层由 `media-made.json` 闭环，但 prompt 不等于画面事实。不闭环理解，只能靠记录。
- **做法**：用参考帧 + 风格提示生成缺失镜头/B-roll/转场；**复用 OpenFilm 的全自动生成流**，生成落地时 `noteMade` 已经写 `.film/media-made.json`（prompt、模型/版本、参考文件、`ask`），索引按 `f1-` 指纹 join；不另建 `generation.json`。
- **证据**：`media-made.mjs:147` 的 `noteMade` 覆盖 `image/video/music/sfx/tts/cutout`，引用文件进 `refs`；Gemini 定价页列出按秒计费的视频生成（页面模型名/费率波动大，**未验证**）。旧项目 `media-made.json` 缺失、`media-runs/` 为空，是时间差，不是“生成后不写回”。
- **成本**：按 $0.07–0.10/秒估算，5 秒镜头 **$0.35–0.50**；补 10–20 个镜头 **$3.5–10/项目**；全库不适用（只补缺口）。约 **$0.05–0.15/成片秒**。
- **许可**：生成服务 ToS；商用/版权归属逐家不同；参考帧本身可能有第三方版权。
- **离线/隐私**：多数云生成不满足离线；本地生成（ComfyUI/开源视频模型）质量与成本另算。
- **集成点**：不进 `packages/breakdown`；host 的 `Generator`，输出必须带生成记录并写回索引。portable package 只定义“生成记录 schema”，不包含生成器。
- **风险**：风格不一致；物理/机型错误；生成器绕过 `openfilm get` 时不写记录；记录只留最新 5000 条；版权；审核；成本失控。
- **未验证**：具体模型与单价；参考帧一致性；10–20 个镜头的实际可用率。

#### 4.2.8 音乐结构/段落/情绪

- **闭环**：c 的段落/曲风/情绪；不闭环节拍可靠性。
- **候选**：
  - **All-In-One Music Structure Analyzer**：MIT，Harmonix Set；10 首/33 分钟在 RTX 4090 + i9 上 **73 秒**（约 27× 实时）；标签 intro/verse/chorus/bridge/outro/break/inst/solo/start/end，同时给 tempo/beats/downbeats。https://github.com/mir-aidj/all-in-one
  - **LAION-CLAP**：CC0-1.0，zero-shot 音频分类；ESC50 mAP 0.9556，GTZAN 曲风 51/71/69%（论文/仓库口径）；**无 CPU 数据**。https://github.com/LAION-AI/CLAP
  - **Demucs**：MIT，CPU 约 1.5× 曲长，SDR 9.0 dB，GPU 3–7GB；用于分离人声/伴奏，辅助 VO 与 BGM。https://github.com/facebookresearch/demucs
- **成本**：本项目音乐约 25 分钟；GPU 约 **1 分钟/库**（55 秒），CPU 约 5–20 分钟；€0。CLAP 分类更便宜，但情绪标签主观。
- **许可**：MIT/CC0；训练数据合规另说。
- **离线/隐私**：可完全离线。
- **集成点**：扩展现有 `AudioProvider` 的 `music.sections` / `music.mood` 能力，不新建 provider；结果随卡存储。
- **风险**：段落边界与剪辑点不一致；中文/军乐/电子曲风训练不足；情绪标签主观、跨标注者一致性低；**节拍不稳时段落也会抖**。
- **未验证**：在本项目 BGM 上的段落准确率；CLAP 中文曲风/情绪；CPU 延迟。

### 4.3 集成点（统一说法）

`packages/breakdown` 保持“无模型、可移植”：

| 接口 | 状态 | 职责 | 缺模型时 |
| --- | --- | --- | --- |
| `FrameProvider` | 已有 | 抽帧/解码 | `unsupported` |
| `AudioProvider` / `MediaProbe` | 已有 | 音频探测、响度、静音、onset/tempo | 已有降级 |
| `Evaluator` | 已有 | 质量评估 | — |
| `EvidenceStore` | 已有 | 证据读写、缓存 | — |
| `Transcriber` | SPEC-013 已预留 | 语音→文本+句级时间 | `unsupported` + `asr-model-missing` |
| `Vlm` | **新增建议** | 帧/图→受 schema 约束的语义注释 | `unsupported` + `vlm-model-missing` |
| `Provenance` | **新增建议（host 侧）** | 读 `.film/media-made.json`，按 `f1-` 指纹 join 到 sha256，产出 prompt/model/refs/ask | 无记录则为空，不猜 |
| `Tagger` | **新增建议（host 侧）** | 生成记录+元数据+VLM+ASR 归并、冲突消解、`supersedes` | 只输出已有层 |
| `music.sections` | 扩展现有音频能力 | 段落/曲风/情绪 | `unsupported` |
| 生成记录 | **已有（Studio 层）**；包只定义导入 schema | 从 `media-made.json` 读 prompt/model/refs/ask | 缺失标 `unrecorded` |

缓存键沿用 `sha256 × cap × paramsHash × inputFingerprint`；`paramsHash` 必须包含模型 id、量化、帧数/采样策略、提示词版本、语言、VAD 开关。这样同一素材重跑命中缓存，结果可复现；模型升级则自然失效。

**边界**：模型权重不进 npm 包；host 负责下载到 `~/.openfilm/library/models/` 并校验 sha。`packages/breakdown` 不直接读 `.film/`（SPEC-013 的边界）；生成记录由 host 读 `media-made.json` 或导出成按 sha 的标准视图后传入。包在无模型环境下必须能跑完机械能力，语义能力返回 `unsupported`，不能崩溃、不能偷偷联网。

---

## 5. 20 条人工标注 benchmark 设计

### 5.1 选片规则

从 113 个唯一源里分层抽 20 条，**不按好看抽，按失败模式抽**：

| 层 | 数量 | 规则 |
| --- | ---: | --- |
| 成片用过的视频 | 6 | 覆盖 6 个叙事段（甲板/弹射/缠斗/发射/命中/返航），含 1 条派生代理 |
| 未用的生成/遗留视频 | 6 | 从 T1（16 条）和 T4（约 8 条）各抽 3，专挑文件名不可信的 |
| 图片 | 3 | 2 条有 prompt、1 条只有中文名；含 1 条重复内容 |
| 音频 | 3 | 1 条 VO、1 条 BGM、1 条环境/静音 |
| 失败案例 | 2 | 1 条糊/曝光坏，1 条风格明显不符（人工先认定） |

补充规则：同一 sha 只出现一次；派生代理与被代理原片不能同时入选；VO 要包含至少 1 个带 AI 声明的片段（RES-005 已见 9 次）。

**生成记录不参与模型评分。** 若素材有 `.film/media-made.json`，其 prompt 按记录直接判定（只验 `fp → sha256` join 成功率），不送进 VLM；人评样本只从“无记录”层抽，避免把“用模型反推已有 prompt”当成目标。20 条里如混入有记录素材，只用于验证 join。

### 5.2 标注字段

每条一个 JSON 对象，字段固定、值用受控词表：

- 身份：`id`、`sha256`、`path`、`t0`/`t1`、`stratum`、`annotator`、`annotated_at`。
- 画面：`scene`（受控：甲板/座舱/天空/海面/导弹/爆炸/图表/其他）、`objects[]`（最多 5 个）、`action`（一句）、`camera`（static/pan/tilt/push/pull/track/handheld/aerial）、`composition`（wide/medium/close）、`ocr_text`。
- 质量：`blur` 0–2、`exposure` 0–2、`artifacts` 0–2、`style_match` 0–2、`usable` 布尔、`unusable_reason`。
- 语音：`transcript`、`segments[{start,end,text}]`、`speaker`、`disclosure[]`、`speech_present`。
- 音乐：`music_present`、`genre`、`mood`、`sections[{label,start,end}]`。
- 元数据：`prompt_text`（若有）、`prompt_source`（filename/none）、`editorial_note`（若有）。
- 置信：`confidence`（certain/probable/guess）、`provenance`（human/model/run id）。

标注协议：两人独立标 6 条重叠样本，算 Cohen's κ；κ<0.6 的字段先改词表再继续。所有 `guess` 不进通过率分母。

### 5.3 通过标准（建议门槛，跑完 20 片后校准）

| 指标 | 门槛 | 说明 |
| --- | --- | --- |
| 覆盖率 | 20/20，无 `unsupported` | 缺模型不算通过 |
| 场景 top-1 | ≥85% | 受控 8 类 |
| 物体/动作 top-1 | ≥80% | 允许同义匹配 |
| 运镜 top-1 | ≥70% | 推/拉/跟容易混 |
| 中文 CER | ≤20% | 对照 RES-005 的 31.9–33.6% |
| 句级边界 | ±1.5 秒内 ≥80% | 不用逐字时间 |
| 音乐段落边界 | F1 ≥0.6 或 ±2 秒 | 二选一，报告里写清 |
| 音乐情绪 top-1 | ≥70%，κ≥0.6 | 主观，必须带 κ |
| 可用性一致 | κ≥0.6；漏判“可用”≤10% | 宁可误杀，不可放过坏素材 |
| 编造标签 | ≤5% | 人工抽查不存在的物体/动作 |
| 确定性 | 同输入同参数重跑完全一致 | temperature 0 / 固定 seed |
| 成本 | VLM ≤40 分钟 GPU/库；ASR ≤40 分钟 CPU/库 | 超出则降帧/降模型 |

### 5.4 复用现有 bench

- `packages/breakdown/bench/library.mjs`：复用库扫描、冷/热缓存、`report.json` 结构；新增 `provenance` 段（join 覆盖率、`unrecorded` 数）与 `semantic` 段，不另起一套。
- `packages/breakdown/bench/wingman.mjs`：复用单项目路径，跑 `project_wingman` 的 24 个成片源，验证“元数据层 + VLM 层”合并。
- 新增 `packages/breakdown/bench/semantic/`：`golden/*.json`（20 条人工标注）、`run.mjs`（materialize → 调 provider → 对比 → 输出 per-field P/R/F1、CER、κ、成本）、`README` 说明词表。
- 复用 `materialize` 与缓存键，保证 benchmark 跑的就是产品路径；禁止 benchmark 专用后处理。

---

## 6. 分阶段建议

### 6.1 现在（0–2 周，零新模型）

1. **定 schema**：`Vlm` / `Transcriber` / `Provenance` / `Tagger` 四个接口 + 生成记录导入 schema；写进 SPEC-013 的后续里程碑，不改现有合同。
2. **读回生成记录**（host adapter）：读 `.film/media-made.json`，按 `f1-` 指纹 join 到 sha256，写 `origin=generation`、`confidence=certain|hypothesis` 与 `prompt/verb/model/refs/ask`；记录只留最新 5000 条，读时按文件存在性过滤。
3. **编辑层元数据挖掘器**（host adapter，只对无记录素材）：解析 `report.md`、`canvas.json`、EDL、文件名，产出 `origin=metadata`、`confidence=hypothesis` 的注释；旧项目标 `unrecorded`，不假装有。
4. **20 片 bench**：从“无记录”素材里分层抽；先标 6 条重叠样本，确认 κ；再接现有 `bench/library.mjs`，同时报告 provenance join 覆盖率。
5. **不引入 VLM/ASR**：这一阶段的目标是“零成本层 + 可测量的靶子”。

### 6.2 下一轮（2–6 周，本地模型）

1. **ASR 先行**：faster-whisper small int8 或 SenseVoiceSmall + Silero VAD；只输出句级时间；在 20 片上测 CER 和边界；不达标就换 large 或 Fun-ASR-Nano，不上云。
2. **VLM 后行**：Qwen3-VL-4B/8B（llama.cpp 或 Ollama）或 MiniCPM-V 4.7；8 帧/视频 + 1 图/图片；JSON Schema 约束；先跑 6 条成片 + 6 条未用，确认不编造再扩全库。
3. **Tagger 合并**：metadata > VLM > ASR 的冲突优先级；`supersedes` 保留旧值；所有模型标签带 `origin/model/version`。
4. **成本闸门**：全库 VLM 超过 40 分钟 GPU 或 ASR 超过 40 分钟 CPU 就降帧/降模型，不默默烧时间。

### 6.3 观察（6 周后，按需）

- **云 fallback**：只在用户显式 opt-in、且本地不达标时启用；同一 provider 接口，记录 vendor/request id。
- **音乐结构**：先修节拍（RES-010 的 18 个无脉冲源），再上 All-In-One；否则段落会跟着抖。
- **TTS**：只做“补静音/修 VO”，默认不克隆真人音色；CosyVoice 3 优先，IndexTTS 因许可暂缓。
- **生成**：只补缺口，不替换原片；生成记录已有 `media-made.json`，要补的是把它导出成按 sha 的标准视图，而不是再写一套 `generation.json`。

---

## 7. 未验证与风险

### 7.1 未验证（按影响排序）

1. **本地 VLM 在中文航空/动作素材上的准确率**：所有候选的 benchmark 都是通用/英文；没有一条是本项目实测。
2. **Qwen3-VL / MiniCPM-V 4.7 的 GGUF/llama.cpp 支持**：llama.cpp 文档只列到 Qwen2.5-VL、InternVL3、SmolVLM2、Moondream2；新模型是否已合并未确认。
3. **CPU 推理延迟**：本文所有“秒/帧”“分钟/库”都是估算；只有 faster-whisper 的 RTF 0.13 是官方 README 实测（且不是本机、不是中文）。
4. **SenseVoiceSmall / Fun-ASR-Nano / Qwen3-ASR 的 CPU RTF 与中文 CER**：仓库给的是 GPU/吞吐或新闻语料 CER，不能直接用于航空喊话。
5. **云 ASR 的中文 CER**：Whisper API 的 $0.006/分钟是官方价，但质量没有在本项目测过；Gemini 3.5 Transcribe 的“$0.005/分钟混合价”是估算。
6. **Anthropic 音频能力**：本次抓到的文档只有图像；是否有音频入口、价格如何，未确认。
7. **生成模型的具体名称/单价**：Gemini 定价页的生成条目波动大；本文的 $0.07–0.10/秒只作量级参考。
8. **音乐段落/情绪在本项目 BGM 上的表现**：All-In-One 的 27× 实时是 4090 上的论文/仓库数字；CLAP 的曲风准确率是 GTZAN 口径。
9. **元数据覆盖率能否外推**：T2=21.2% 是 `project_wingman` 一个项目；换项目可能更低（没有 report/canvas）。
10. **新生成流项目的记录覆盖率**：`media-made.json` 只在当前 `openfilm get` 路径写入；尚未在一个真实新项目上验证“每个生成素材都有记录”。
11. **`f1-` 指纹 → sha256 的 join**：理论上 size + 3×64 KiB 的碰撞率极低（32,983 视频未见过），但未在本库 113 源上实测 join 成功率。
12. **20 片 bench 的统计力**：20 条只能发现大问题，不能证明“全库可用”；κ 和通过率都要带置信区间。

### 7.2 风险

- **伪造语义**：小 VLM 会“看见”不存在的物体；必须用 JSON Schema + 抽查 + `confidence`，并且不让它覆盖人工标注。
- **文件名污染**：把 `kling_..._航母...` 当事实会把错误传播到检索和生成；元数据层永远只能是 `hypothesis`。
- **许可**：F5-TTS 权重 CC-BY-NC、IndexTTS 是 bilibili 许可、SenseVoice 权重是 FunASR 许可；商用前逐项确认。
- **隐私**：云 API 会外发素材；航空/客户项目默认禁用；本地模型也要注意模型下载源。
- **溯源只存在于 Studio**：`.film/media-made.json` 是 Studio 自己的，不在影片格式里；绕过 `openfilm get` 的生成、手写脚本、外部工具拷贝都可能让记录缺失；记录只留最新 5000 条。需要 join 校验与 `unrecorded` 标记，而不是假设“有文件就有 prompt”。
- **成本漂移**：云价、模型名、限流都会变；所有云路径必须有预算上限和降级。
- **可移植性**：模型权重不能进包；包必须能在“无模型、无网络”下跑完机械能力并明确返回 `unsupported`。
- **过度承诺**：本文的通过门槛是建议值，不是已验证结论；对外只能说“目标”，不能说“达到”。

---

## 附：证据清单

**本项目（只读）**
- `...\.film\media-made.json`（不存在；当前产品的生成记录位置）
- `G:\bin\video_ai\video_ai_project_optimized\project_wingman\.film\media.json`
- `...\.film\look-pre-render.json`
- `...\.film\canvas.json`
- `...\.film\report.md`
- `...\.film\agent-thoughts-all.md`、`...\.film\agent-thoughts-summary.md`
- `...\.film\chat\turns\*.json`、`...\.film\logs\*.jsonl`
- `...\.film\media-runs\`（空）、`...\.film\history\`（空 git 仓库）
- `...\wingman_openmotion_报告.md`、`...\05_WIP\merged_flat_pool\空战剧本参考.md`

**仓库内**
- `packages/openfilm/studio/server/media-made.mjs`（生成记录）、`packages/openfilm/src/media-fingerprint.mjs`（`f1-` 指纹）
- `docs/superpowers/specs/2026-11-24-portable-evidence-package-design.zh-CN.md`（SPEC-013）
- `docs/superpowers/research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md`（RES-010）
- `docs/superpowers/research/2026-11-23-product-asr-path-validation.zh-CN.md`（RES-005）
- `packages/breakdown/bench/library.mjs`、`packages/breakdown/bench/wingman.mjs`

**外部（均为官方仓库/模型卡/定价页；标注“厂商声明”的不是独立实测）**
- Qwen3-VL：https://github.com/QwenLM/Qwen3-VL ；https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct
- MiniCPM-V：https://github.com/OpenBMB/MiniCPM-V
- InternVL：https://github.com/OpenGVLab/InternVL
- SmolVLM2：https://huggingface.co/blog/smolvlm2
- Moondream：https://github.com/vikhyat/moondream
- llama.cpp multimodal：https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md
- whisper.cpp：https://github.com/ggml-org/whisper.cpp
- faster-whisper：https://github.com/SYSTRAN/faster-whisper
- SenseVoice：https://github.com/FunAudioLLM/SenseVoice ；https://arxiv.org/abs/2407.04051
- FunASR：https://github.com/modelscope/FunASR
- Fun-ASR-Nano：https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512
- Qwen3-ASR：https://huggingface.co/Qwen/Qwen3-ASR-0.6B
- FireRedASR：https://github.com/FireRedTeam/FireRedASR
- Dolphin：https://github.com/DataoceanAI/Dolphin
- CosyVoice：https://github.com/FunAudioLLM/CosyVoice
- IndexTTS：https://github.com/index-tts/index-tts
- F5-TTS：https://github.com/SWivid/F5-TTS
- All-In-One Music Structure Analyzer：https://github.com/mir-aidj/all-in-one
- LAION-CLAP：https://github.com/LAION-AI/CLAP
- Demucs：https://github.com/facebookresearch/demucs
- OpenAI pricing：https://developers.openai.com/api/docs/pricing
- Gemini pricing：https://aistudio.google.com/docs/pricing
- Gemini video：https://aistudio.google.com/docs/video-understanding
- Gemini audio：https://aistudio.google.com/docs/audio
- Azure Speech pricing：https://azure.microsoft.com/en-us/pricing/details/cognitive-services/speech-services/
- Anthropic vision：https://platform.claude.com/docs/en/build-with-claude/vision
- Anthropic pricing：https://platform.claude.com/docs/en/about-claude/pricing
