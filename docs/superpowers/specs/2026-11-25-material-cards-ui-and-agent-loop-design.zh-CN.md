---
id: SPEC-014
type: spec
status: 草案
implementation: 部分实现
date: 2026-11-25
related: [SPEC-005, SPEC-010, SPEC-011, SPEC-012, SPEC-013, R-503, R-511, R-512, R-513, R-514, R-515, RES-009, RES-010, RES-011, RES-012]
---

# 素材卡透传与 LLM 剪片闭环：素材库 UI 与 Agent 工具面

> **实现进展（2026-11-27 回填）**：部分实现；Agent CLI 侧已合并，Studio UI 未实现。
> 已落地（`dev` 3b2d3a2，R-515 已合并 f07f3cd）：`card-summary.mjs`、`cards-store.mjs`（`cards-index/0`、原子写、staleness）、`open|status|find|card|probe|index` 六个命令与 `openfilm.breakdown/0` 信封、`workspace.mjs`、`manual/breakdown/SKILL.md` 及测试。
> 未落地：A 期全部 Studio 面（`/files/cards`、`/files/analyze`、`workspace/open|prompted`、MediaPool 卡片面、ResourceInspector 证据抽屉、分析按钮/进度/取消、首次打开弹窗、五语 i18n）；C 期 `--color-tree`、证据页与真实片段一致性测试；D 期聊天引用、生成来源联动、时间线徽标。
> 契约偏差：`find` 不接受 `origin=unknown`/`kind=image`（`breakdown-cli.mjs:361-362`、`breakdown-host.mjs:278`）；`card.probes` 恒为 `[]`（`breakdown-cli.mjs:592`）。
> 计划状态：`2026-11-25-breakdown-tool-adapter.zh-CN.md` 的 frontmatter 已改为 `已完成`，但原任务复选框未逐项回填（仍有 28 项未勾选）；代码状态以本页「实现进展」为准，复选框回填另做。
> 关联：[SPEC-005](2026-11-20-clip-perception-design.zh-CN.md) 的素材板与 INGEST→DELIVER 工作流、[SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md) 的参考片拆解、[SPEC-011](2026-11-24-audio-evidence-model-design.zh-CN.md) 的音频证据模型、[SPEC-012](2026-11-24-color-evidence-model-design.zh-CN.md) 的色彩证据模型、[SPEC-013](2026-11-24-portable-evidence-package-design.zh-CN.md) 的可移植证据能力包；R-503、R-511、R-512、R-513、R-514、R-515。
> 日期：2026-11-25
> 范围：把 `packages/breakdown` 已经能算出的素材卡，按“用户可行动、可验证”的规则透传到 Studio 素材库；定义用户层信息分级、素材库卡片/筛选/详情抽屉、`.film/cards.json` 读模型，以及 `openfilm breakdown` CLI、`breakdown` 技能与剪片闭环的接入方式。
> 不做什么：不在本 spec 内改 `film.html` 协议；不做语义标注（“日落/海边/人物”）与 VLM；不把分析结果写进 `film.html`；不做时间线徽标与决策日志（后续）；不新增 MCP/function-calling 工具面；本 spec 只设计，不改代码。

## 0. 结论

1. **包里已经有答案，只是没有出口。** `packages/breakdown` 的 M0–M2 已能产出 195 张素材卡（113 个唯一源，冷跑 399 s、热跑 1.27 s、5.52 s/媒体分钟，见 RES-010），但 `@openfilm/breakdown` 在包外**没有任何 import**，Studio 与 CLI 都看不到卡。本轮不是再算一遍，而是给已有的证据开两个出口：**人看的素材库**与 **Agent 用的 CLI**。
2. **透传的是“字段子集”，不是整张卡。** 用户关心三个问题：*这素材长什么样*、*合不合用*、*为什么 AI 选/不选它*。只有能回答这三问、且用户能自己验证的字段进入用户层；`hueHist`、`anchor.luma[65]`、`paramsHash`、逐条证据留在证据层。
3. **一次计算，两处消费。** 新增宿主侧纯函数 `summarizeCard(card, records)`，把卡压成 `brightness / warmth / saturation / speechPct / musicPct / shots / confidence / warnings` 等稳定字段；Studio 的 `cards.json` 与 CLI 的 `summary` 都由它产出，避免 UI 文案与 Agent 数字各算一套。
4. **诚实是一等约束。** 没有 VAD 模型时 `speech` 不写 0，写 `null` + `vad-model-missing`；节拍八度歧义必须显示“可能是 46/184 BPM”；色彩统计未覆盖整片时必须标“前 48 秒”之类的覆盖范围；素材变了（fp 不同）旧卡立即标 stale，不拿旧数字冒充当前素材。
5. **UI 用渐进披露四层**：卡片面（色板 + 一句人话）→ 悬停/列表行（三五个值）→ 详情抽屉（概览/画面/声音/来源/证据）→ 按需探针（镜头、音乐段落、人声、色彩树）。默认只做前两层；探针必须由人点或 Agent 明确发起。
6. **素材库不另起炉灶。** 复用现有 `shell/library.tsx` → `MediaPool` 的媒体面板、`FileTile` 的角标槽、`ResourceInspector` 的详情面板与 `MadeSection`；新增的是一条独立的卡数据流（`api.cards` → `cards` map），不往 `WorkspaceResource` 里塞字段，避免列表刷新与卡刷新互相拖累。
7. **`.film/cards.json` 是派生读模型，不是事实源。** 事实仍在 `.film/analysis/` 的证据 store；`cards.json` 可按需重建，删除安全；它按**项目路径**建索引（UI 需要路径），条目内保留 `sha256` 与 `fp`（分析需要内容身份）。
8. **Agent 工具面是 `openfilm breakdown` 门面，而不是扩 `inspect`。** `inspect` 回答“单个文件是什么”，`look` 回答“时间线对不对”；`breakdown` 回答“素材库里哪段值得用”。三者语义不同，混在 `inspect` 里会让 `--shots` 这类已占位但未实现的参数继续含混。
9. **统一 JSON 信封**：`schema / ok / command / query / media[] / coverage / warnings / cached / costMs / next[]`；`--json` 给 Agent，表格给人；退出码沿用 0/1/2。空结果 `ok:true, count:0`，不是错误。
10. **新增核心技能 `breakdown`**（`packages/openfilm/manual/breakdown/`，英文 `SKILL.md` + 五语 `openfilm.json`），教 Agent“先卡后选、缺测不补零、探针只给候选、XL 要人同意、结论可回溯”。技能只加一行提示，不膨胀系统提示词。
11. **接入剪片闭环的方式是“阶段规则 + 命令”**：OBSERVE 用 `status/find/card`，PLAN 用 `find` 过滤 + 候选读卡，VALIDATE 用 `look --json` 与 `status` 的“已用但未分析”计数；分析失败不阻塞剪辑，但 Agent 必须说明没测什么。
12. **分四期落地**：A 只读 UI（cards.json + 卡片面 + 抽屉概览）→ B CLI `status/find/card` + 技能 → C 探针与详情深化 → D 生成记录联动、聊天引用、时间线徽标。每期有独立退出指标，达不到停在上一期。

## 1. 现状：证据在包里，人在外面

### 1.1 能力已经跑通（RES-009 / RES-010 实测）

| 事实 | 数字 | 来源 |
| --- | --- | --- |
| 库级扫描 | 234 个文件 → 113 个唯一 sha256 → 195 张卡 | RES-010 |
| 冷/热 | 399,317 ms / 1,266 ms（约 316×） | RES-010 |
| 卡片成本 | color 5.04 + audio 2.60 = 5.52 s/媒体分钟 | RES-010 |
| 产物体积 | Store 2.2 MB、RSS 236 MB | RES-010 |
| 卡片内容 | 色彩：`Lp[3] / chroma / contrast / clippedHiPct / skinPct / palette / shots`；声音：`shares / lufs / truePeak / onsets / tempo / musicRuns` | `packages/breakdown/src/materialize.mjs:69-171` |
| 覆盖与告警 | `coverage.ran/skipped/reasons`、`warnings`（`no-scene-provider`、`vad-model-missing`、`loudness-approximated`） | `materialize.mjs:312-316` |

卡片是**便宜的投影**，不是语义判断：`packages/breakdown/src/schema/card.mjs` 只有 `kind: 'color' | 'audio'`，没有“这是什么”的字段。这点决定了用户层与 Agent 层都不能把它当描述用。

### 1.2 用户层看不到

- Studio 搜 `breakdown|evidence|MaterialCard|material-card` 只命中一个无关的 `canvas.clipTools.shots` 文案（`studio/ui/src/i18n/en.ts:2876`）。
- 媒体详情只有 `ResourceInspector` 的固定字段（`components/ResourceInspector.tsx:77-108`）与生成记录 `MadeSection`（`:131-195`），没有“分析”区。
- 轨道/素材卡片没有镜头、色板、人声、告警角标（`components/MediaPool.tsx:1668-1697` 的角标槽只有 link/proxy/versions/component/group/duration）。

### 1.3 Agent 层看不到

- `@openfilm/breakdown` 在 `packages/openfilm` 与 `skills/` 中没有任何 import；能力只有写 Node 脚本才够得着。
- CLI 没有 breakdown/audio/cards 动词；`inspect --shots` 参数被接受但未实现（`packages/openfilm/src/inspect.mjs:91` 的 `_shots/_quality`）。
- `.film/media-made.json`（生成记录）、`.film/media.json`（fp 索引）都没有 CLI 出口；Agent 只能间接通过 Studio 端点或直接读文件。
- 没有对应技能；系统提示只列 `film`、`media` 与插件技能（`packages/openfilm/src/skills.mjs:840-847`）。

### 1.4 已有可复用的缝合点

| 缝合点 | 位置 | 本设计怎么用 |
| --- | --- | --- |
| 媒体面板与网格 | `studio/ui/src/shell/library.tsx:237-270` → `components/MediaPool.tsx:1291-1367` | 在其上方加洞察工具条与筛选芯片；`FileTile` 加卡信息 |
| 列表合并点 | `studio/ui/src/lib/workspace-resources.ts:173` `mediaListingOf(raw, facts, made)` | 保持纯净；卡走独立 map，不并入 `WorkspaceResource` |
| 详情面板 | `components/ResourceInspector.tsx:26-45` | 加分段标签：概览/画面/声音/来源/证据 |
| 生成记录 | `studio/server/media-made.mjs`、`api.ts:56-60` `MediaMade` | “来源”页复用；`origin` 由它推导 |
| 媒体身份 | `.film/media.json`（`studio/server/media-index.mjs:24-39`） | 路径 → `fp/size/mtime/kind`；卡条目带 `fp` 做失效判断 |
| 内容身份 | `packages/openfilm/src/inspect.mjs` 的 sha256 | 首次建卡时哈希一次，之后只做 fp 比对，不重复哈希 |
| 工程探测 | `studio/server/clip-tools.mjs:89-95,139-151` `shotTimes` | 探针 `shots` 复用同一套 ffmpeg 场景分数，避免两套切分 |
| 聊天引用 | `studio/ui/src/lib/host.ts:426-438` `{kind:'file'}`；`apps/desktop/chat/src/studio-refs.ts:318-327` | 给 `file` ref 增加可选 `card`，不改 ref 种类 |
| 事件 | `studio/server/watch.mjs` 事件联合 | 新增 `cards` 事件；面板据此刷新 `api.cards` |

## 2. 目标与非目标

### 2.1 目标

- **G1** 用户能在 3 秒内从素材库看出：哪些素材有卡、大概什么调性、有没有人声/音乐、有没有告警、有没有被用过。
- **G2** 用户能按“人话”筛选：未用过、偏暗、偏冷、有人声、有音乐、有告警、未分析。
- **G3** 点开任一素材，能看到“为什么这么判断”：覆盖了哪些能力、跳过了什么、置信度、时间范围、分析耗时。
- **G4** Agent 能通过稳定 CLI 读卡、过滤、按需探针，并在最终答复里引用路径 + sha 前缀 + 置信度。
- **G5** 分析失败、缺模型、素材变更都有明确、可恢复的呈现；绝不把缺测显示成 0。
- **G6** 现有剪片闭环（`film.html`、`openfilm look`、`openfilm render`）不受影响；`look` 的 JSON 形状不变。
- **G7** 卡片数据层可重建、可删除、可版本化；旧项目没有 `cards.json` 时一切正常，只是“未分析”。

### 2.2 非目标

- 不做语义标签、场景描述、VLM 截图问答（RES-012 已划界）。
- 不做逐镜头缩略图墙（探针结果只给时间点与统计，缩略图属后期）。
- 不做时间线徽标、剪辑决策日志、自动选片（SPEC-005 P2 之后的形态）。
- 不把分析写进 `film.html`、不改变渲染路径、不引入云分析。
- 不新增 Studio 的第十三/十四类目；卡是媒体面板的一部分。
- 不在本 spec 定 M3 模型能力（VAD/Silero、section/chords/melody）的产品形态。

## 3. 设计原则

- **P1 卡是索引，不是判决。** 卡告诉人“这段更亮/更冷/有人声/切了 7 个镜头”，不告诉人“这段好”。UI 与技能都必须守住这条线。
- **P2 三问筛选字段。** 任何进入用户层的字段必须至少回答“什么样 / 合不合用 / 为什么”之一，并且用户能在详情里找到它的来源。
- **P3 缺测 ≠ 零，不确定 ≠ 确定。** `null`、`unsupported`、`estimated`、`stale` 都有独立文案；禁止用 0 或“无”掩盖。
- **P4 一次计算，两处消费。** 所有派生数字（亮度、冷暖、占比、置信度）只在一个宿主模块里算，UI 只做本地化与阈值分桶，CLI 只做过滤与排序。
- **P5 事实只读，编辑留痕。** `cards.json` 与证据 store 是只读投影；人改不了卡；探针只追加新版本，不覆盖卡（SPEC-011 的“修正用 supersedes”）。

## 4. 透传什么：字段选择与用户语言

### 4.1 选择标准

| 进用户层 | 条件 | 例子 |
| --- | --- | --- |
| 是 | 能支持一个动作（选/弃/细看/重算） | 亮度、冷暖、人声占比、镜头数、告警、覆盖 |
| 是 | 用户能凭肉眼/耳朵复核 | 色板、响度、静音段、切点时间 |
| 否 | 只对算法调参有用 | `hueHist[12]`、`anchor.luma[65]`、`wb` 原始三元组、`paramsHash` |
| 否 | 会诱导语义过度解读 | 任何“内容标签”；`skinPct` 只写“肤色像素占比”，不写“有人脸” |
| 否 | 体积大且低频 | 逐条 `EvidenceRecord`、能力中间量；只在“证据”页折叠展示摘要 |

### 4.2 色彩卡 → 用户层

派生公式集中在 `card-summary.mjs`（§8）。Lab 的 `L` 为 0–100，`chroma` 为 Lab 色度。

| 卡字段 | 读模型字段 | 用户文案（zh-CN） | 分桶阈值（UI） | 诚实备注 |
| --- | --- | --- | --- | --- |
| `signature.Lp[1]` | `brightness` | 亮度 46 / 偏暗 / 偏亮 | <30 暗，30–65 正常，>65 亮 | 整片采样帧的中位亮度 |
| `signature.contrast` | `contrast` | 反差 12.4 | <8 平，8–18 中，>18 强 | 亮度标准差 |
| `signature.chromaMean` | `saturation` | 饱和 21 / 接近单色 | <12 灰/单色，12–30 低饱和，>30 鲜艳 | Lab 色度均值 |
| `labels.cast.wb` | `warmth` | 冷暖 −18（偏冷） | `warmth = round(300·log2(wbB/wbR))`，±100；\|w\|<15 中性，15–40 偏，>40 明显 | 由 `canonical-neutral-v1` 锚点反推，不是白平衡元数据 |
| `labels.palette` | `palette` | 主色（4–5 格） | 取 `k=5` 的前 5 个 hex | 色板是投影，不是调色建议 |
| `labels.clippedHiPct` | `highlightsClippedPct` | 高光溢出 0.8% | >2% 标“可恢复性差” | >0.98 的通道像素占比 |
| `labels.skinPct` | `skinPct` | 肤色像素 4.1% | >3% 显示 | 规则肤色检测；**不是人脸检测** |
| `signature.shotCount` / `runs` | `shots` | 7 个镜头 | 缺失 → “未检测镜头” | `no-scene-provider` 时不给 0 |
| `warnings[]` | `warnings` | 见 §4.5 | — | 原样映射，不隐藏 |

### 4.3 声音卡 → 用户层

| 卡字段 | 读模型字段 | 用户文案 | 分桶阈值（UI） | 诚实备注 |
| --- | --- | --- | --- | --- |
| `shares.speech` | `speechPct` | 人声 62% | <5% 几乎没有，5–40% 有，>40% 以说话为主 | VAD 缺失 → `null`，文案“未检测人声（未安装人声模型）”，**不写 0%** |
| `shares.music` / `signature.musicRatio` | `musicPct` | 音乐 3%（疑似） | <20% 少，20–50% 有，>50% 以音乐为主 | 调性能量启发式，不是音乐分离 |
| `shares.silence` | `silencePct` | 静音 12% | — | 精确 |
| `signature.lufs` | `loudnessLufs` | 响度 −17.3 LUFS | 与 `render --loudness` 同尺度 | `loudness-approximated` 时标“近似” |
| `signature.truePeak` | `truePeakDbfs` | 峰值 −1.2 dBFS | >−1 标“可能削波” | — |
| `signature.onsetPerMin` | `onsetsPerMin` | 节奏 34 个/分 | <10 疏，10–40 中，>40 密 | 起音密度，不等于 BPM |
| `signature.tempo` + `labels.tempoAmbiguous` | `tempoBpm` + `tempoAmbiguous` | “约 92 BPM（也可能是 46/184）” | 歧义时并列显示，不给单一值 | 八度歧义按 SPEC-011 保留 |
| `runs[]` | `musicRuns` | 音乐段 0–12.4 s、18–44.2 s | 时间条上画段 | 只表示“检测到音乐”，不表示段落名 |

### 4.4 不传（留在证据层）

`hueHist[12]`、`Lp[0]/Lp[2]`、`cast.wb` 原始值、`anchor.luma` 的 65 个分位、逐能力的 `paramsHash/version`、每条 `EvidenceRecord` 的 `m/md`、`costMs` 的逐能力拆分。详情抽屉的“证据”页只给：能力 id、`ran/skipped`、跳过原因、置信度、耗时、算法版本、sha256 前 12 位；原始记录留给 `openfilm breakdown card --json`。

### 4.5 置信、覆盖、告警的文案词典

**置信度**（`exact | estimated | model | hypothesis | unsupported | unverified`）：

| 值 | UI | 何时显示 |
| --- | --- | --- |
| `exact` | 实测 | 默认不显示，只在证据页列出 |
| `estimated` | 估计 | 值旁小字，如“人声 62%（估计）” |
| `model` | 模型推断 | 值旁小字 |
| `hypothesis` | 待验证 | 黄色提示 |
| `unsupported` | 不支持 | 不显示值，只显示原因 |
| `unverified` | 未复核 | 灰色提示 |

每个 facet（画面/声音）单独给置信度；卡级置信度取两者中较弱的一个，仅用于排序/筛选提示，不用于展示结论。

**覆盖原因**（`coverage.reasons`）：

| 原因 | UI |
| --- | --- |
| `budget` | 本次预算不足，未运行（可调高预算重试） |
| `unsupported` | 当前版本不支持 |
| `error: …` | 运行出错（可重试），折叠显示原始错误 |
| `no-provider` | 本机没有可用的分析工具（如缺 ffmpeg） |
| `empty` | 运行了，但没有结果 |
| `dependency-skipped` | 依赖的能力未运行 |

**卡片告警**（`warnings`）：

| 告警 | UI |
| --- | --- |
| `no-scene-provider` | 镜头切分未运行 |
| `vad-model-missing` | 未检测人声（缺少人声模型） |
| `loudness-approximated` | 响度为近似值 |
| （RES-011 计划）`color-cc-untagged` | 素材未标注色彩空间，按 sRGB 统计 |
| （探针失败）`octave-ambiguity` / `speech-as-music` / `monochrome` / `tiny-frames` | 在对应页显示失败模式与建议 |

### 4.6 来源：生成、检索、导入、参考

`origin` 由三处合并，优先级从高到低：

1. `.film/media-made.json` 的 `verb`：`MADE={image,video,music,sfx,tts,cutout}` → `generated`；`FOUND={image-search,video-search}` → `found`（RES-012）。
2. `inspect` 的角色表（`ROLE_TABLE`）：`reference → reference`、`example → example`。
3. 其余 → `imported`；无记录且无 fp → `unknown`。

`fp → sha256` 的连接在宿主侧完成：`media.json` 给路径 → `fp`，`media-made.json` 以 `fp` 为键，卡以 `sha256` 为键，`cards.json` 同时保存两者。生成提示词不复制进 `cards.json`，仍由 `MadeSection` 从 `api.mediaMade` 读取，避免两处真源。

## 5. 素材库 UI 设计

### 5.1 插入位置

素材库是 `LibraryDrawer` 的 `media` 类目（`CATEGORIES` 第一项），项目分支渲染 `MediaPool`（`shell/library.tsx:237-270`）。本设计只动这一支：

- **数据**：`ProjectFrame` 在拿到 `made` 的同时拿 `cards`（新增 `api.cards(projectId)`），把 `cards` 单独传给 `MediaPool` 与 `ResourceInspector`。
- **视图**：`MediaPool` 工具条增加“洞察”筛选芯片与「分析」按钮；`FileTile` 增加色板条、状态点、一句摘要；`ResourceInspector` 增加分段标签。
- **不改**：`WorkspaceResource`、`FilesListing`、`mediaListingOf`、保存库（Saved）分支。Saved 里的素材没有项目路径，v0 不显示卡；等 D 期用 `fp` 连接。

### 5.2 布局

```
┌ 媒体 ─────────────────────────────────────────────── [分析 42/113] ┐
│ [搜索…]            [+ 上传]  [全部▾] [名称▾] [网格▾]                     │
│ 快捷筛选  [未用过 37] [偏暗 12] [偏冷 8] [有人声 21] [有音乐 6] [有提醒 5] [未分析 71] │
├──────────────────────────────────────────────────────────────────────────┤
│ ┌───────────┐ ┌───────────┐ ┌───────────┐                               │
│ │   poster  │ │   poster  │ │  waveform │                               │
│ │ ▁▃▅▇▅▃▁   │ │           │ │           │  ← 色板条（5 格）              │
│ │ 采访-01   │ │ b-roll-3  │ │ 主题曲    │                               │
│ │ 视频 · 3:34 · 已用 2 次 · 偏暗/偏冷/人声 62% │                          │
│ └───────────┘ └───────────┘ └───────────┘                               │
└──────────────────────────────────────────────────────────────────────────┘
```

- 默认网格布局不变（`RESOURCE_TILE_SIZE` / `tileMin` 104 px）。
- 右上角是「分析 `analyzed/total`」**按钮**，不是自动启动器：点击分析未分析素材；运行中变成 `分析中 42/113`。面板打开、项目打开都不会开始分析（触发规则见 §5.6）。
- 洞察条只在**有卡或索引运行时**出现，避免空项目多一排噪音；用户可折叠，状态存进现有 `ViewState`（存储键仍为 `openfilm.media.v2.<projectId>`，新增可选字段，旧值读成默认）。
- 列表视图（`rows`）增加两列：亮度、人声；其余列不变。

### 5.3 卡片面（`FileTile` 扩展）

`FileTile`（`MediaPool.tsx:1575`）新增一个可选 prop：

```ts
insight?: {
  state: 'none' | 'running' | 'partial' | 'done' | 'stale' | 'failed';
  palette?: readonly string[];        // 5 个 hex
  brightness?: number;                // 0–100
  warmth?: number;                    // -100..100
  speechPct?: number | null;
  musicPct?: number | null;
  shots?: number | null;
  confidence?: 'exact' | 'estimated' | 'model' | 'unverified';
  warnings: number;
  used: number;                       // 时间线上引用它的 clip 数
};
```

呈现规则：

| 区域 | 内容 | 何时出现 |
| --- | --- | --- |
| 封面底部色板条 | 5 格 3 px，占封面宽 60%，圆角 | `palette` 存在 |
| 第二行（`data-card-meta`） | `视频 · 3:34 · 已用 2 次` | 始终 |
| 第三行（新增 `data-card-insight`） | `偏暗 · 偏冷 · 人声 62%` 或 `未分析` | 始终；宽度不足时只留最后一个状态词 |
| 状态点（右上角，proxy 左侧） | 6 px 圆点：灰=未分析、蓝=分析中（呼吸）、黄=有提醒、红=失败 | `state !== 'done'` |
| 悬停提示 | 完整摘要 + 覆盖率 + “打开详情” | 网格与列表一致 |
| `data-card-state` | 供测试与样式选择 | 始终 |

**状态语义**：

- `none`：没有卡；点开详情给“开始分析这一个”。
- `running`：队列中或运行中；不重复发起。
- `partial`：至少一张卡，但 `coverage.skipped` 非空或有告警；数值照常显示，状态点黄。
- `done`：适用种类的卡齐全、无告警。
- `stale`：条目的 `size` 或 `mtime` 与当前文件不一致（文件被替换/修改；v0 的 `stateOf` 不比 `fp`）；UI **不显示旧数值**，只显示“素材已变，需要重新分析”。CLI 的 `find`/`status` 仍带旧事实但明确标 `state:'stale'`，Agent 不得引用。
- `failed`：最后一次失败且无卡；显示重试入口。

**用量**：`used` 来自 `openfilm look` 的 clips 解析，按 `src` 归并到项目路径。用量不写进 `cards.json`（`film.html` 变一次就全量失效），在请求时算一次。

### 5.4 筛选与排序

“人话”芯片，数值来自当前项目的卡集合；计数随筛选条件实时更新；没有卡的素材归入“未分析”，不参与数值分桶：

| 芯片 | 条件 | 备注 |
| --- | --- | --- |
| 未用过 | `used === 0` | 与现有 `usedSrcs` 一致 |
| 偏暗 / 偏亮 | `brightness < 30` / `> 65` | 与详情阈值同源 |
| 偏冷 / 偏暖 | `warmth < −15` / `> 15` | 中性不设芯片 |
| 近单色 | `saturation < 12` | 与 `monochrome` 失败模式区分：前者是卡值 |
| 有人声 | `speechPct >= 5`；无 VAD 时 `null`，不匹配任何一边 | 芯片旁标“需要人声模型” |
| 有音乐 | `musicPct >= 20` | 标题写“音乐（疑似）” |
| 有提醒 | `warnings > 0` 或 `partial` | — |
| 未分析 | `state === 'none'` | 含图片（v0 不建卡） |

- 多选芯片之间为**与**；与现有类型筛选（视频/图片/声音）为**与**。
- 排序新增：时长（已有）、亮度、冷暖、人声、用量；缺失值排在最后，不按 0 排。
- 搜索：v0 仍搜文件名 + 生成词；扩展卡词（“偏暗”“人声”）作为 B 期可选项，避免搜索行为不可预期。

### 5.5 详情抽屉（`ResourceInspector`）

头部保留名称、路径、下载；下方新增分段标签，默认“概览”：

| 标签 | 内容 | 数据来源 |
| --- | --- | --- |
| **概览** | 三行：画面（亮度/冷暖/饱和）、声音（人声/音乐/静音）、镜头数；色板；用量；状态与告警 | `cards.json` 条目 |
| **画面** | 亮度/反差/单色倾向/高光溢出/肤色占比 + 色板 + “切分镜头”（S/M）→ 切点列表 | 卡 + `probe: shots` |
| **声音** | 人声/音乐/静音占比条、响度、峰值、节奏密度、BPM（歧义并列）、音乐段时间条 + “检测人声”“切分音乐段落” | 卡 + `probe: vad/music` |
| **来源** | 现有 `MadeSection`（生成词、模型、版本、引用）+ `origin` 徽标 + 角色（参考/示例） | `api.mediaMade` + 卡条目 |
| **证据** | `coverage.ran/skipped`、跳过原因、置信度、耗时、分析时间、sha256 前 12 位、算法版本、“重新分析” | 卡 + `coverage` + 文件 API |

交互规则：

- 探针按钮显示**成本等级与估算**（“约 10 秒” / “约 1 分钟” / “按素材长度”），点击后变进度条；可取消。
- 探针完成后只刷新对应页，**不改变卡片面的数字**（卡是低分辨率投影）；探针结果与卡不一致时以证据页为准并标注。
- 素材 `state === 'stale'` 时所有页只显示“需要重新分析”，避免旧数误导。
- 图片（`kind === 'image'`）：显示“本阶段不建卡”，说明色板/统计的图片支持在后续；不提供无效按钮。
- 无卡：概览页直接给“分析这一个（约 6 秒/分钟素材）”与“分析整个素材库（约 6 分钟/100 个视频）”。

### 5.6 索引状态与恢复

媒体面板右上角一个「分析」按钮，按钮文字带 `analyzed/total`，点击展开：

| 状态 | 按钮 | 展开面板 |
| --- | --- | --- |
| 空闲 | `分析 12/28` | “分析未分析的 16 个素材”+ 预计时间（按 RES-010 的 5.5 s/媒体分钟）；也可以只分析当前素材（详情抽屉） |
| 运行 | `分析中 15/28`（呼吸点） | 进度、当前文件、暂停、打开日志 |
| 暂停 | `已暂停 15/28` | 继续、停止 |
| 完成 | `已分析 28` | 覆盖统计、失败列表、重新分析全部 |
| 部分失败 | `已分析 25 · 3 个失败` | 失败原因与逐个重试 |

- 触发只有两处，**都不自动**：
  1. **首次打开项目弹窗**：`GET /workspace/open` 返回 `shouldPrompt`（清单缺 `promptedAt`、`coverage.total > 0` 且尚有未分析素材）时弹一次，选择“现在分析”（`POST /files/analyze {scope:'unanalyzed'}`）或“稍后”；弹窗实际显示即 `POST /workspace/prompted` 写 `promptedAt`，之后不再弹（换机器也记住）。
  2. **面板按钮**：用户点击后分析未分析素材；`ResourceInspector` 里可只分析当前这一段（`scope:'path'`）。运行中按钮显示进度并带暂停。
- 打开素材面板、打开项目、切换视图都不会启动分析；项目关闭才停。
- 队列顺序：**时间线已用的优先** → 可见文件夹 → 其余；同一时刻只跑 1 个（`--jobs 1`）。
- 已有分析在跑时再触发（按钮、弹窗、Agent 同时发生）：`/files/analyze` 返回 `409 busy`，按钮显示“另一个分析正在进行”，不弹错误，也不起第二个。
- 任何失败都写进 `cards.json`，不弹模态框；按钮是唯一入口。

### 5.7 文案、国际化与可达性

- 新增 i18n 命名空间 `insight.*`，五种语言同时补齐（`zh-CN/en/ja/ko/es`）；缺键回落英文，但发布前 `pnpm audit:public` 与 UI 文案检查必须过。
- 数值一律带单位与范围（“62%（估计）”“−17.3 LUFS”“0–12.4 s”）。
- 颜色不是唯一编码：色板只作视觉提示，冷暖/亮度都有文字；状态点配 `aria-label` 与悬停文字。
- 置信度与覆盖原因放在 `<details>` 里，默认折叠；技术细节（算法版本、sha）只在“证据”页。
- 不使用“AI 认为这段适合开场”这类结论句；卡片面只陈述实测。

### 5.8 数据流

```
Studio 服务器
  openWorkspace() (src/workspace.mjs)
      → .film/analysis/workspace.json  { schema:'breakdown-workspace/0', version, createdAt, openfilm, promptedAt? }
      → 覆盖统计（读 cards.json + media + film.html），不拿锁、不分析
  createAnalysisIndexer (SPEC-013 §9.3)   ← 只有 /files/analyze 启动
      → packages/breakdown (ffmpeg providers)
      → .film/analysis/<sha>/<cap>/<paramsHash>.v<n>.json
      → summarizeCard(card, records)  ← 新增纯函数
      → .film/cards.json  { schema:'cards-index/0', media: {path: {...}} }
      → watch: {type:'cards'}

UI
  ProjectFrame → POST /api/projects/:id/workspace/open → openWorkspace
      → workspace/created/coverage/counts/index；shouldPrompt 为真才弹首次打开弹窗
  ProjectFrame → POST /api/projects/:id/workspace/prompted → 写 promptedAt（幂等）
  MediaPool 分析按钮 / 详情抽屉 → POST /api/projects/:id/files/analyze { scope, path? }
      → 200 起分析；409 busy 表示已有分析在跑
  api.cards(projectId)            GET /api/projects/:id/files/cards
  ProjectFrame → cards map → MediaPool / ResourceInspector
  api.mediaMade(projectId)        GET /api/projects/:id/files/made（已有）
```

- `workspace/open` 是显式 POST，不挂在 `GET /api/projects/:id` 上：GET 不写盘。
- 首次打开弹窗、面板按钮、Agent 的 `openfilm breakdown index` 走同一把 `withAnalysisLock`，谁先拿到谁跑，其余得到 `busy`；没有任何路径会在打开项目时自动分析。

- 端点与 `files/made` 对称，返回 `{ cards: CardsIndex }`；无文件时返回空索引，不是 404。
- `cards.json` 原子写（临时文件 + rename），写前合并：只覆盖本次跑完的条目，保留其他人的探针结果与失败记录。
- 事件 `cards` 只需一个节流后的“已变”信号；UI 重新拉整份索引（索引 100–500 条，体积可控）。
- 不在 `film.html` 里写任何分析标记；`openfilm look` 的输出形状不变。

### 5.9 与既有功能的边界

| 既有 | 关系 |
| --- | --- |
| `MadeSection` 生成记录 | 留在“来源”页，是生成事实的真源；卡不复制提示词 |
| Canvas 的“镜头切分”（`clip-tools.mjs`） | 探针 `shots` 复用 `shotTimes`，结果进证据 store；Canvas 的即时用法不变 |
| 色彩工作台（color 插件） | 卡只给“调性提示”，不是 LUT/树；树在 C 期以探针形式出现，仍归色彩工作台编辑 |
| 保存库（Saved） | v0 不显示卡；D 期用 `fp` 连接，避免路径假设 |
| `VideoEffectsSection` 的 vision status | 无关，不合并命名 |

## 6. Agent 工具面：`openfilm breakdown`

### 6.1 为什么是 CLI，不是新 tool schema

现状（核对）：Agent 的能力就是 CLI 子命令 + Studio HTTP；没有 JSON tools 数组，技能是散文，Agent 自己执行命令（`packages/openfilm/bin/openfilm.mjs:189-297`、`SYSTEM_PROMPT.md`）。因此新能力必须做成 **CLI 动词 + `--json` + 技能**，而不是另造 MCP 或 function calling。

### 6.2 命令集

| 命令 | 问题 | 成本 | 写盘 | 说明 |
| --- | --- | --- | --- | --- |
| `openfilm breakdown open [--json]` | 工作区建好了吗？库里分析到哪了？ | S | 是（只写 `workspace.json`） | 建/读 `.film/analysis/workspace.json`，返回 `created` 与覆盖统计；不分析、不拿分析锁，分析进行中也能立即返回 |
| `openfilm breakdown status [--json]` | 库的卡覆盖到哪了？哪些已用但没卡？ | S | 否 | 读 `cards.json` + `media.json` + `look` 的用量 |
| `openfilm breakdown find [filters] [--json]` | 哪些素材符合条件？ | S | 否 | 只读索引；支持用量/来源/类型/时长/亮度/冷暖/人声/音乐/告警/未分析 |
| `openfilm breakdown card <path 或 sha> [--json]` | 这一段到底是什么数值？ | S（缺卡时建卡） | 是 | 缺卡则按需建两张卡，写证据 store 与 `cards.json` |
| `openfilm breakdown probe <path> --shots\|--vad\|--music [--json]` | 候选片段细看 | M | 是（证据新版本） | 默认 `--budget M`；XL 需显式 `--budget XL`；v0 不做 `--color-tree`，色树只在色彩插件的 `look`/详情页 |
| `openfilm breakdown index [--wait] [--max-minutes=N] [--json]` | 把整个库跑一遍 | S×N | 是 | 前台运行到 `--max-minutes` 为止（默认 2）后返回 `paused`；`--wait` 才跑完全部；不 fork 后台进程；Agent 只有用户明确要求时才可调用 |

`open` 是进入素材流程的第一步：先确认工作区与卡覆盖，再决定用 `find`/`card` 读素材，或请用户触发分析。它不代替 `status`：`open` 只写一次清单并给总览，`status` 仍用于随时复查已用而未分析的素材。

`find` 过滤参数（v0）：

```
--used / --unused
--origin generated|found|imported|reference|example|unknown
--kind video|audio|image
--min-duration=SEC --max-duration=SEC
--luma=MIN:MAX          # 0–100，对应 brightness
--warmth=MIN:MAX        # -100..100
--speech=MIN:MAX        # 百分比；无 VAD 的条目不匹配
--music=MIN:MAX
--warnings / --no-warnings
--analyzed / --unanalyzed
--q=TEXT                # 仅文件名匹配
--sort=path|duration|luma|warmth|speech|music|used
--limit=N               # 默认 50；--all 取消
```

文案里的分桶（“偏暗”）只在 UI 出现；CLI 用数值区间，技能里写明 UI 阈值（暗 <30、暖 >15 等），避免两套逻辑漂移。

### 6.3 JSON 信封

所有 `breakdown` 命令共享：

```json
{
  "schema": "openfilm.breakdown/0",
  "ok": true,
  "command": "find",
  "cached": true,
  "costMs": 4,
  "coverage": { "analyzed": 42, "total": 113, "unanalyzedUsed": 2 },
  "warnings": [],
  "next": []
}
```

- `ok:false` 时带 `error: {code, message}`；`code` 用稳定字符串（`no-project`、`not-media`、`no-provider`、`analysis-failed`、`budget-exceeded`）。
- `next` 是给 Agent 的下一步命令建议（字符串数组），不带评价。
- 退出码：`0` 成功（含空结果），`1` 运行失败，`2` 参数错误；与现有 CLI 一致。

`find` 的 `media[]` 条目（字段与 `cards.json` 同源）：

```json
{
  "path": "assets/interview-01.mp4",
  "sha256": "9f2c4b7a…",
  "duration": 214.6,
  "kind": "video",
  "origin": "imported",
  "used": { "clips": 0, "pages": 0 },
  "state": "done",
  "color": {
    "brightness": 46, "warmth": -18, "saturation": 21,
    "contrast": 12.4, "highlightsClippedPct": 0.8, "skinPct": 4.1,
    "palette": ["#1a1c22", "#5a4c3d", "#c8b79a", "#2f3a44"],
    "shots": 7, "confidence": "exact"
  },
  "audio": {
    "speechPct": 62, "musicPct": 3, "silencePct": 12,
    "loudnessLufs": -17.3, "truePeakDbfs": -1.2,
    "onsetsPerMin": 34, "tempoBpm": null, "tempoAmbiguous": null,
    "musicRuns": [[0, 12.4], [18, 44.2]],
    "confidence": "estimated"
  },
  "warnings": []
}
```

`card` 在 `find` 条目之上加：

```json
{
  "command": "card",
  "media": { "...": "同上" },
  "coverage": {
    "color": { "ran": ["shots", "stats", "palette"], "skipped": [], "reasons": {} },
    "audio": { "ran": ["probeAudio", "loudness", "silence", "stereo", "hpss", "onset", "tempo", "music_activity"], "skipped": [], "reasons": {} }
  },
  "cards": { "color": { "schema": "material-card/0", "...": "原卡" }, "audio": { "...": "原卡" } },
  "probes": ["shots", "color-tree", "vad", "music"]
}
```

`probe` 返回：

```json
{
  "command": "probe",
  "probe": "shots",
  "media": { "path": "assets/interview-01.mp4", "sha256": "9f2c4b7a…" },
  "cost": "M",
  "evidence": [
    { "cap": "shots", "version": 1, "confidence": "exact", "times": [3.2, 11.7, 26.4] }
  ],
  "failureModes": [],
  "costMs": 4820
}
```

约定：`probe` 只回“这次要的证据”，不回整张卡；证据写入 store 后，`card`/`find` 的数值**不变**，直到下一次卡片版本升级。

### 6.4 与 SPEC-013 §9.2 的关系

SPEC-013 §9.2 提议过按模态拆命令（`openfilm color card|probe|apply|tree`、`openfilm audio card|probe|text`）。本文把**用户可见的门面**收敛为 `openfilm breakdown`，原因：

1. `openfilm color` 已经是 color 插件的命名空间（`look/input/balance/match/filter`），再塞 `card` 会与插件参数语义冲突（§9.2 自己已提示）。
2. `find` 与 `status` 天然是跨模态的（一段视频同时有画面和声音卡），按模态拆会让 Agent 必须查两次再自己 join。
3. 未来加图片卡、VLM 摘要时，只需加 `--kind image` 或新探针，不动命令层级。

**能力层不变**：`packages/breakdown` 的 `color card/probe/tree` 语义仍由能力 id 与参数表达，`breakdown` 只是宿主侧门面。SPEC-013 §9.2 视为被本文的实现门面取代，能力目录与预算规则继续有效。

### 6.5 技能 `breakdown`

- 位置：`packages/openfilm/manual/breakdown/SKILL.md` + `openfilm.json`（五语 title/summary/details）。
- 注册：`CORE_SKILLS` 加 `'breakdown'`，实际为 `['film', 'media', 'breakdown', 'canvas']`；`WITHOUT_PLUGINS` 加 `'breakdown'`（CLI 是核心能力，不依赖插件）；`plugins/edit/openfilm.json` 的 `requires` 在 `media` 之后加 `'breakdown'`（剪辑才需要读素材）；`manual/breakdown/openfilm.json` 的 `order` 设 3，`plugins/canvas/skills/canvas/openfilm.json` 的 order 由 3 改 4（保持 film → media → breakdown → canvas 的展示顺序）。`color` 不在 `CORE_SKILLS` 里，仍是 color 插件的技能（order 7），插件关着就不出现；开着时排在最后。
- 测试影响：`src/skills.test.mjs:386-417` 的顺序断言与 `studio/server/core-skills.test.mjs` 的“前四”断言需要同步更新；这是**规格变更**，不是顺手改测试。
- 技能正文（英文）只写规则与命令，不写数字阈值以外的事实。提纲：

```md
# Breakdown: what the footage is

A material card is a cheap, stored projection of one media file: color and
audio facts with coverage and confidence. It is not a description. It never
says "sunset", "person", or "good opening".

Read `openfilm skill breakdown` when the person asks what is in their footage,
or before you choose footage for a timeline.

## Before you choose
- `openfilm breakdown open --json` once when you enter the material flow. It
  creates `.film/analysis/workspace.json` and reports `analyzed/total`; it
  never analyzes anything and is safe to run during a running analysis.
- If the library has more than about six clips, read cards before writing clips.
- `openfilm breakdown find --unused --limit=20 --json`
- Shortlist 3–8; read `openfilm breakdown card <path> --json` for those.
- Cards are cheap. Probes are not: `probe --shots` (M), `--vad` (M),
  `--music` (M). Probe only finalists.
- Never run `index` unless the person asked to analyze the whole library.

## When the person asks to analyze
- `openfilm breakdown index --max-minutes=2 --json` (or `--wait` only when
  they asked for the whole library now). It stops with `index.state:"paused"`
  and can be run again.
- Never run `index` to answer "what is in my footage"; use `find` + `card`.
- A UI button or first-open dialog may start the same analysis. Do not start a
  second one; `busy` means one is already running.

## Reading a card
- Prefer `summary`; check `coverage`, `warnings`, and `confidence`.
- `speechPct: null` + `vad-model-missing` means "not measured", never 0%.
- Tempo with `tempoAmbiguous` is a range, not a number.
- `state: "stale"` means the file changed: do not quote its numbers.

## After you place clips
- `openfilm look --json`: overlaps, missing media, dropped source audio.
- `openfilm breakdown status --json`: clips used without cards.
- In your answer, cite path + first 12 hex of sha256 + confidence, and say
  what was not measured.
```

### 6.6 剪片闭环中的位置

| 阶段（SPEC-005 §6） | 问题 | 命令 | 规则 |
| --- | --- | --- | --- |
| INGEST | 素材进来了吗？重复吗？ | `openfilm inspect --json`、`manifest` | 卡不是入库前提 |
| OBSERVE | 库里有什么？哪段值得看？ | `breakdown status`、`find`、`card` | 先卡后选；引用覆盖与置信 |
| PLAN | 用哪几段？为什么？ | `find` 过滤 + 候选 `card`；必要时 `probe` | 探针只给候选；XL 需人同意 |
| COMPOSE | 放到时间线 | 写 `film.html`（不变） | 不把分析写进片子 |
| VALIDATE | 用的是不是想用的？ | `openfilm look --json` + `breakdown status` | 已用但未分析的素材要说明 |
| DELIVER | 导出与说明 | `render`、最终答复 | write down 未测项与告警 |

- 与 SPEC-005 的既有不变量不冲突：没有 `manifest` 仍不能批量合成；参考片/示例默认不可用；AI 声明不能自动删；源声被丢要提示；音乐没分析要报 `music-not-analyzed`。卡只是让 OBSERVE 从“文件名”升级到“可核对的数值”。
- 建议在 `look --json` **不加**新告警：卡是可选增强，把“没卡”变成告警会变成骚扰。改由 `breakdown status` 给出 `unanalyzedUsed` 计数，Agent 自行决定是否说明。

### 6.7 预算与自主性

- 卡片路径固定 `S`；`probe` 默认 `--budget M`；`--budget XL` 必须由人明确要求（技能规则；CLI 可用 `--budget XL`，但会打印成本提示到 stderr）。
- 单次 `probe` 默认墙钟上限 120 s（`--max-seconds`）；超时按 `budget-exceeded` 退出，证据不写。
- `index` 默认 `--max-minutes 2` 后停下并写部分索引；`--wait` 才跑完全部。它是**前台命令**：在调用它的 Node 进程里同步跑完并返回，不 fork 后台进程，也没有“项目打开就自动跑”的行为。分析只在三种**显式触发**下发生：用户点面板「分析」按钮、首次打开项目的弹窗选择“现在分析”、Agent 在用户明确要求时调用 `index`。三条路径共用同一个前台分析函数与同一把 `withAnalysisLock`；先到的运行，其余得到 `busy`，不排第二个。Agent 不得在用户没要求时调用。
- 卡片命中缓存时 `cached:true, costMs` 接近 0；Agent 应把缓存命中当作正常，不重复跑。

### 6.8 Studio 聊天里的素材引用

现状：媒体面板拖入聊天的是 `{kind:'file'}` ref（`lib/host.ts:426-438`），已经有 `path/fileKind/duration/w/h/made`；文件引用**不占编号**，在提示里展开成相对路径（`apps/desktop/chat/src/prompt-text.ts:117-152`）。

D 期做最小增量：

1. `host.ts` 的 `file` ref 增加可选 `card?: { brightness, warmth, saturation, speechPct, musicPct, shots, state, warnings }`。
2. Studio 的 `fileRef` 构造处从 `cards` map 填这个字段。
3. `studio-refs.ts` 的 `file` 行追加一段：`look: dark, cool · speech 62% (estimated) · 7 shots · card: openfilm breakdown card <path>`；`pillCard` 增加对应行。
4. `resolvePromptReferences` 在展开文件路径时带上同一段（文件仍不占编号），Agent 无需额外命令就能看到候选素材的数值。

不新增 ref 种类、不传图片、不改编号规则。

### 6.9 验证闭环

- `openfilm look --json` 的 `{ok, version, duration, clips, mix, warnings, files}` 不变（`src/look-json.mjs`）。
- `breakdown status` 增加 `unanalyzedUsed`；Agent 在最终答复里至少说明一次。
- Agent 结论格式：`assets/interview-01.mp4（sha 9f2c4b7a…，画面实测 / 人声估计）`；不写“AI 认为”。
- 探针结果与卡冲突时，以证据页为准，且 Agent 要说明“探针覆盖了卡片”。

### 6.10 失败模式与恢复

| 失败 | CLI 表现 | 恢复 |
| --- | --- | --- |
| 不是项目 / 无 `.film` | `error.code: no-project`，退出 2，`next: ["open <cwd>"]` | `openfilm open <folder>` |
| 工作区清单不可写（只读盘/权限） | `open`：`error.code: workspace-failed`，退出 1；`status`/`find` 不受影响 | 检查项目目录写权限 |
| 工作区清单损坏（非 JSON / schema 不符） | `open` 重写并带 `warnings: ["workspace-corrupt"]`，`created: true` | 无数据丢失；统计照常返回 |
| 工作区清单 `version` 更高 | 不覆盖旧版本，`created: false`，`warnings: ["workspace-newer"]` | 用更新的 OpenFilm 打开；旧版本只读清单 |
| 路径不是媒体 | `not-media` | `breakdown find` 确认路径 |
| 缺 ffmpeg | 卡 `skipped: no-provider`；CLI 仍 `ok:true` 但 `coverage` 显示 | 提示安装；不阻塞剪辑 |
| 缺 VAD 模型 | `speechPct:null` + `vad-model-missing` | 说明“未测” |
| 哈希/分析失败 | `analysis-failed`，条目 `state:'failed'` | `card` 重试；不覆盖旧卡直到成功 |
| 素材已变 | `state:'stale'` | `card --force` 重算 |
| 两个进程同时分析 | 锁文件 `.film/analysis/.lock`（pid+时间）；等待或 10 分钟后接管 | 提示并发，不写半成品 |
| `cards.json` 损坏 | 读失败按空索引处理（`ok:true`，全部 `none`） | 原子写避免；重跑 `index`/`card` 时证据仍在 store，只重算摘要，成本接近热跑 |

## 7. `.film/cards.json` 读模型

### 7.1 为什么是派生读模型

- UI 不应解析 `material-card/0` 与证据记录；读模型是稳定的 UI 契约，带 `summaryVersion`，改公式只影响派生字段。
- 索引 100–500 条可一次拉取；不需要分页。
- 删除安全：事实在 `.film/analysis/`；重建成本 = 热跑（1.27 s/113 条）+ 读证据。
- 不与 `media.json` 合并：后者是扫描器拥有的路径→fp；卡是分析器拥有的数值，生命周期不同。

### 7.2 Schema v0

```json
{
  "schema": "cards-index/0",
  "version": 1,
  "summaryVersion": 1,
  "at": "2026-11-25T09:12:03.000Z",
  "index": {
    "state": "running",
    "done": 42,
    "total": 113,
    "startedAt": "2026-11-25T09:05:11.000Z",
    "by": "studio"
  },
  "media": {
    "assets/interview-01.mp4": {
      "fp": "f1-3a9c2e7b5d104f8a9c2e7b5d104f8a9c",
      "sha256": "9f2c4b7a0d5e8f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192",
      "size": 128334112,
      "mtime": 1763270400000,
      "kind": "video",
      "duration": 214.6,
      "origin": "imported",
      "state": "done",
      "at": "2026-11-25T09:06:40.000Z",
      "costMs": 19820,
      "warnings": [],
      "coverage": {
        "color": { "ran": ["shots", "stats", "palette"], "skipped": [], "reasons": {} },
        "audio": {
          "ran": ["probeAudio", "loudness", "silence", "stereo", "hpss", "onset", "tempo", "music_activity"],
          "skipped": [],
          "reasons": {}
        }
      },
      "color": {
        "brightness": 46,
        "warmth": -18,
        "saturation": 21,
        "contrast": 12.4,
        "highlightsClippedPct": 0.8,
        "skinPct": 4.1,
        "palette": ["#1a1c22", "#5a4c3d", "#c8b79a", "#2f3a44", "#6b6f72"],
        "shots": 7,
        "confidence": "exact"
      },
      "audio": {
        "speechPct": 62,
        "musicPct": 3,
        "silencePct": 12,
        "loudnessLufs": -17.3,
        "truePeakDbfs": -1.2,
        "onsetsPerMin": 34,
        "tempoBpm": null,
        "tempoAmbiguous": null,
        "musicRuns": [[0, 12.4], [18, 44.2]],
        "confidence": "estimated"
      }
    },
    "assets/old-clip.mp4": {
      "fp": "f1-00000000000000000000000000000000",
      "sha256": "…",
      "state": "stale",
      "color": null,
      "audio": null,
      "warnings": []
    }
  }
}
```

规则：

- `media` 以**项目路径**为键；同一内容出现在两个路径时两条各自记录（分析只跑一次，store 按 sha 去重）。
- `index.state` 取 `idle | running | paused | done | failed`；单个条目 `state` 是文件级状态（§5.3 的六种）。
- `confidence` 每 facet 一个；聚合值不落盘，UI/CLI 需要时取较弱者。
- `tempoBpm: null` 表示无可信节拍；`tempoAmbiguous: true` 时 `tempoBpm` 仍是检测值，但 UI 必须并列候选。
- `origin` 是枚举，不含生成词；生成词由 `api.mediaMade` 提供。
- 未知字段：读取方忽略；写入方保留（前向兼容）。

### 7.3 生成、失效与原子写

- **生成**：索引器每完成一批（默认 8 个文件或 2 s）合并写一次；`probe` 完成不写 `cards.json`（卡不变），只写证据。
- **失效**（v0 实现）：用条目里的 `size` 与 `mtime` 和当前文件比对（`stateOf`，`src/cards-store.mjs`）；任一不同 → `state:'stale'`。CLI（`find`/`status`）仍返回条目里已存的事实并明确标 stale，由调用方决定不引用；UI A 期渲染时按“不显示旧数值”处理。`card --force` 重建。`fp`（`f1-…`）仍用于连接 `media-made.json`，不作为 stale 的依据。
- **原子写**：`cards.json.tmp` → `rename`；跨盘失败则整份重写。
- **重建**（v0 实现）：`cards.json` 缺失/损坏 → 空索引（`ok:true`）。store 里只有证据集 `<sha>/<cap>/<paramsHash>.v<n>.json`，没有 sha→path 的反查表，v0 无法从 store 离线重建 `cards.json`；恢复靠重跑 `card`/`index`——证据命中缓存，只重算摘要，成本接近热跑，不重新解码。
- **版本**：`cards-index/0` 结构变更才升 `version`；派生公式变更只升 `summaryVersion`，旧条目在读取时若 `summaryVersion` 落后则按需重算该条（不阻塞列表）。

### 7.4 身份与旧项目

- 卡的真实身份是 `sha256`；`fp`（`f1-…`，size + 三段 64 KiB）只用于快速失效判断与连接 `media-made.json`。
- 旧项目没有 `cards.json`：全部 `state:'none'`，不报错；首次打开项目时由弹窗和面板按钮提供“分析”（§5.6）。
- 项目移动/文件改名：`media.json` 的路径会更新，`cards.json` 的条目按旧路径失配；索引器按 fp 迁移条目，而不是重算。
- 保存库（Saved）v0 无项目路径，不显示卡；D 期用 fp 从 `.film/cards.json` 反查。

### 7.5 `workspace.json`

```json
{
  "schema": "breakdown-workspace/0",
  "version": 1,
  "createdAt": "2026-11-25T12:00:00.000Z",
  "openfilm": "0.4.0",
  "promptedAt": "2026-11-25T12:00:05.000Z"
}
```

- 位置 `.film/analysis/workspace.json`，由 `openWorkspace()`（`src/workspace.mjs`）原子写；这是“项目工作区已初始化”的唯一锚点。
- 字段：`schema`/`version` 标识清单自身；`createdAt` 是首次打开时间，重开不改；`openfilm` 是首次写入它的版本；`promptedAt` 只在首次打开弹窗**实际显示**后由 `POST /workspace/prompted` 写入，CLI `open` 与重复打开都不写。
- 创建条件：文件缺失或损坏。**不看 `.film` 是否存在**——`openfilm open` 早已写 `.film/opened`，那不是分析工作区，旧项目第一次进入素材流程仍算首次打开。
- 损坏（非 JSON / schema 不符）→ 重写并带 `warnings:["workspace-corrupt"]`，`created:true`；`version` 更高 → 不覆盖，`created:false`，`warnings:["workspace-newer"]`。
- 并发首次打开：原子写保证文件完整，后写者覆盖，`createdAt` 以最终文件为准；`promptedAt` 由 A 期端点二次读后写，保留其它字段。
- 与 `cards.json` 的关系：清单只记“工作区何时、由谁建立、是否问过用户”，**不记分析进度**；覆盖与状态每次从 `cards.json` + 媒体 + `film.html` 现算，避免第二份真源。
- `open` 不拿分析锁、不写证据、不写 `cards.json`；分析进行中调用它照常立即返回。

## 8. 共享语义模块 `card-summary.mjs`

位置：`packages/openfilm/src/card-summary.mjs`（纯函数，无 IO，无 `@openfilm/breakdown` 依赖，可单测）。

```js
export const SUMMARY_VERSION = 1;

/** 一张卡 + 可选证据记录 → UI/CLI 共用的摘要。 */
export function summarizeCard(card, records = null) → {
  brightness, warmth, saturation, contrast,
  highlightsClippedPct, skinPct, palette, shots, confidence
} | { speechPct, musicPct, silencePct, loudnessLufs, truePeakDbfs,
      onsetsPerMin, tempoBpm, tempoAmbiguous, musicRuns, confidence }
```

- 只做换算与缺失处理：`null` 不补 0；`math.log2` 在 `wb` 非正时返回 `null`；BPM 保留歧义标记。
- 阈值**不放这里**：UI 用文案分桶，CLI 用数值区间；阈值表写在本 spec §4.2/§4.3，作为唯一文档真源。
- 证据记录用于算 facet 置信度：取该 facet 所用能力记录中最弱者；记录缺失时 `confidence:'unverified'`。
- 测试：固定输入 → 固定输出（含 `wb` 缺失、`shares` 缺失、`tempoAmbiguous`）；公式变更必须同时升 `SUMMARY_VERSION`。

## 9. 分期与退出指标

| 期 | 内容 | 退出指标 |
| --- | --- | --- |
| **A 只读 UI** | `card-summary.mjs`、`cards.json` 读写、`/files/cards`、`api.cards`、`MediaPool` 卡片面、`ResourceInspector` 概览页、分析按钮、首次打开弹窗、`workspace/open`、`workspace/prompted`、`files/analyze`、`files/analyze/stop`、i18n 五语 | 已有卡的真实项目（113 源）打开后 10 s 内显示卡片面与“未分析 N”（热恢复路径）；首次打开弹窗只出现一次（`promptedAt` 生效，刷新与换机器都不再弹）；点「分析」后 ≤2 s 出现进度；单个素材可从详情抽屉分析且不改其它条目；打开项目/面板不会自行启动分析；按钮与弹窗重叠触发时得到 `busy` 而不是第二个进程；首次冷跑的进度与暂停可复现；卡片面与 `cards.json` 一致；无卡/失败/过期三态可复现；`pnpm typecheck`、UI 测试、`pnpm check:docs` 通过 |
| **B Agent 读** | `openfilm breakdown open/status/find/card/index`、JSON 信封、`breakdown` 技能、安装/打包验证 | `open` 首次 `created:true`、再开 `created:false` 且保留 `createdAt`/`promptedAt`；`open` 在分析锁被占时 1 s 内返回且不写卡；`.film` 已存在但无清单仍算首次；`find --unused` 与 `look` 用量一致；`card` 命中缓存 `cached:true`；空结果 `ok:true`；技能出现在 `openfilm skills` 且 `openfilm skill openfilm/breakdown` 可读、含 `open` 与“用户要求才 `index`”；`pnpm check:pack` 与本地 `npx` 安装路径可用 |
| **C 探针与详情** | `probe --shots/--vad/--music/--color-tree`、证据页、进度/取消、并发锁 | 探针 `shots` 与 `clip-tools.shotTimes` 在三段真实素材上一致；探针不改变卡数值；并发只跑一个；取消后无半写 |
| **D 联动** | 聊天 `file` ref 带卡、`origin` 与生成记录联动、保存库 fp 连接、（可选）时间线徽标 | 拖入素材的提示含一行卡摘要；生成素材显示 `generated`；旧项目不崩 |

A 与 B 可并行，但 B 的 `card` 依赖 A 的 `summarizeCard`；C 不得在 A 的 stale/失败状态未做对之前开始。

## 10. 测试与验收

**单元（无 ffmpeg）**

- `src/card-summary.test.mjs`：色彩/声音各 6 个固定卡（完整、缺 stats、缺 VAD、tempo 歧义、零 palette、warning）；断言字段与 `null` 规则。
- `studio/server/cards.test.mjs`：写/读/合并/原子写/损坏恢复/`summaryVersion` 落后重算/fp 失效。
- `src/breakdown-cli.test.mjs`：用合成 Provider + 临时项目，覆盖 `find` 参数组合、信封形状、退出码、`cached`、空结果。

**集成（真实或录制的 ffprobe/ffmpeg 输出）**

- `studio/server/server.test.mjs`（或同级）：`GET /files/cards` 的形状与无项目行为。
- 探针一致性：`probe --shots` 输出与 `clip-tools.mjs` 的 `shotTimes` 对同一文件逐点比较（容差 1 帧）。
- 索引器：项目打开 → 卡片面出现；暂停后不再新增；恢复继续；删除 `cards.json` 后从 store 恢复。

**UI**

- `lib/media-cards.test.ts`：筛选项计算（未用过/偏暗/有人声/未分析）、缺失值排序、计数。
- 组件测试沿用现有 `*.test.ts` + Playwright：`asset-library.test.mjs` 增加“素材面板显示色板与状态”“点击素材打开概览”。
- 可访问性：状态点有 `aria-label`；色板不作为唯一信息；键盘可达详情标签。

**文档与合规**

- `pnpm check:docs` 通过；SPEC-014 与 R-514/R-515 已登记。
- `pnpm audit:public` 不因新增中文失败（代码/技能英文，中文只在 `*.zh-CN.md`）。
- 分析全程本地；`cards.json` 不含提示词、不含人脸/人物标签。

## 11. 风险与开放问题

1. **打包（最高风险）**：`@openfilm/breakdown` 目前 `private:true`、未发布；`openfilm` 是独立发布的 npm 包。B 期必须验证 `pnpm check:pack` 与 `npx openfilm` 能否解析该依赖。若不能，二选一：把 breakdown 一起发布并加 workspace 依赖，或在打包时用 esbuild 把用到的子集收进 `packages/openfilm/vendor/breakdown/`。在验证前不要把 B 期标为完成。
2. **冷跑成本**：113 源 399 s。分析只在显式触发时发生：首次打开项目的一次性弹窗（用户可选“稍后”）、面板「分析」按钮、或用户明确要求时 Agent 的 `index`。打开项目、打开素材面板都不会自动跑；单并发、已用优先、可暂停/停止。仍需在实际项目上复测“打开项目到首屏卡可见”的延迟（目标 <10 s，来自缓存恢复）。
3. **阈值未校准**：`warmth` 的 `300·log2(wbB/wbR)` 与 `brightness/contrast` 分桶是按物理量推的，尚未在 ≥10 段真实素材上校准（RES-011 P0 的“全片色彩统计”会补）。发布前必须用样本校准，否则只显示数值、不显示“偏冷/偏暖”结论。`summaryVersion` 就是为这次校准准备的。
4. **两套镜头切分**：`clip-tools.mjs` 与 breakdown `shots` 能力必须共用同一实现或做一致性测试，否则 Canvas 与卡片给不同切点。C 期把 `shotTimes` 抽成共享函数是首选。
5. **sha256 与 fp 的错位**：fp 不是内容哈希，不能当缓存键；首次建卡必须完整哈希（大文件可能数秒）。`cards.json` 同时存两者，读取只比 fp，避免反复哈希。
6. **写竞争**：索引器、单卡分析、探针、文件删除可能同时发生。锁 + 原子写 + “只合并自己写过的条目”是底线；删除文件时同时删 `cards.json` 条目与证据引用（证据按 sha 保留，便于重链）。
7. **`cards.json` 与 `film.html` 的用量耦合**：用量在请求时计算，避免每次剪辑都重写索引；代价是每次打开面板要解析一次 `film.html`（现有 `look` 路径，开销可接受）。
8. **技能改动会动测试**：新增核心技能改变 `skills.test.mjs` 与 `core-skills.test.mjs` 的固定顺序；这是规格变更，测试要与 `openfilm.json` 的 order 同步改，不能只改测试。
9. **语义诱惑**：卡越完整，越容易被写成“这段适合开场”。技能与文案必须持续守住“卡不说内容”；VLM 接入前不放开。
10. **隐私**：`skinPct` 是像素统计，不做人脸识别；分析结果只在本机；未来若做 VLM，须单独评审上传边界（RES-012 的“不做”清单仍有效）。

**开放问题**

- `openfilm breakdown` 是否需要 `openfilm cards` 别名？暂不需要，保持一个名字。
- 详情页的探针结果是否要以“卡外增强”形式写回 `cards.json`（例如 `probes: {shots: {at, count}}`）以便卡片面显示镜头数？v0 不写，避免探针改变卡；若 UX 需要，C 期再评审。
- 图片卡（RES-011 P0 的 image card）是否复用同一摘要结构？预计是，但需要先确定单帧 vs 多帧的采样规则。

## 12. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-25 | 初稿：素材卡用户层字段子集与三问标准；四层渐进披露的素材库 UI；`.film/cards.json` 读模型；`openfilm breakdown` 命令集与 JSON 信封；新增核心技能 `breakdown`；闭环阶段规则与 A–D 分期。 |
| 2026-11-25 | 工具侧落地回写（B 期）：v0 `probe` 只有 `--shots/--vad/--music`，不做 `--color-tree`；`index` 是前台命令，跑到 `--max-minutes` 返回 `paused`，不 fork 后台；无项目退出码改为 2（`no-project`，`next: ["open <cwd>"]`）；stale 由条目 `size`+`mtime` 判定，CLI 带旧事实但明确标 stale；`cards.json` 损坏按空索引处理，store 无 sha→path 反查表，v0 不能离线重建，靠重跑 `card`/`index` 命中证据缓存恢复；技能注册写明 `CORE_SKILLS = ['film','media','breakdown','canvas']`、`edit.requires`、order 3/4 与 color（order 7）的位置。验收新增：`createFfmpegProviders` 从 `packages/breakdown` 入口导出（宿主默认 Provider 曾因入口缺导出失败，`breakdown-host.test.mjs` 已加契约断言）；`scripts/check-pack.mjs` 改为在临时目录里用相对路径调 `tar`，Windows Git Bash 与 PowerShell 都能直接跑（此前 GNU tar 把 `C:` 当远端主机、bsdtar 输出 CRLF 导致文件名对不上）。真实项目 project_wingman（28 个媒体、467 MB）实测：`index` 28/28 用 43.3 s；彩色卡冷 957 ms（3.25 s 视频）、音频卡冷 1355 ms；卡热路径 209–239 ms；热 `find` 0.51 s；`probe --shots` 360 ms 且卡数值与 `cached` 不变；`find --unused` 4 与 `look` 的 24 个不同 clip 路径一致。 |
| 2026-11-25 | 显式工作区入口（工具侧）：新增 `openfilm breakdown open` 与 `.film/analysis/workspace.json`（schema `breakdown-workspace/0`，字段 `createdAt/openfilm/promptedAt`）；首次进入素材流程只做轻量初始化（建目录 + 写清单 + 从 `cards.json`/媒体/`film.html` 现算覆盖），不分析、不拿分析锁，与 `status` 共用同一份报告。分析改为**只由显式触发**：首次打开项目的一次性弹窗（`shouldPrompt` 与 `promptedAt`，A 期端点 `workspace/open`、`workspace/prompted`）、面板「分析 `analyzed/total`」按钮（可单素材，`files/analyze`、`files/analyze/stop`）、或用户明确要求时 Agent 的 `index`；打开项目/面板不再自动分析，重叠触发返回 `busy`。失败模式新增 `workspace-failed`、`workspace-corrupt`、`workspace-newer`；§5.2/§5.6/§5.8/§6.2/§6.5/§6.7/§6.10/§7.4/§7.5/§9/§11.2 同步。实施与实测见 PLAN-2026-11-25-breakdown-workspace-open。 |
