---
id: RES-020
type: research
status: 调研中
date: 2026-11-27
related: [SPEC-007, SPEC-010, SPEC-013, SPEC-014, SPEC-016, SPEC-017, RES-017, RES-018, RES-019]
---

# 成片流有向图与能力缺口

> 日期：2026-11-27
> 对象：OpenFilm 当前全部已推进分支的合并视图。
> 口径：本文成稿时为 `dev` 3b2d3a2（2026-11-25）+ `feat/R-511-rea-capability-transfer` 1b26aff（2026-11-27），当时根检出 `20e7b81` **不含** `packages/breakdown`。2026-12-22 根工作树已对齐 `dev`（包含 `packages/breakdown`）；本文数字保留成稿口径。
> 方法：读代码与文档，不重跑基准；所有数字转引自对应 RES/SPEC，本文不新增测量。
> 状态图例：● 有（Agent CLI 或产品内可用，有测试或实测）｜◐ 半（能力存在但未暴露、质量未达标或只在 Studio）｜○ 缺（无实现，或只有设计）。

## 0. 结论

1. **主链已经成形，但它是"能渲染"的链，不是"能按计划改片"的链。** 采集 → 机械证据 → 构造 `film.html` → `look` 校验 → 渲染/导出 这条边是通的；卡点在判断层（计划）和编辑层（可复现的编辑操作）。
2. **最大的缺口不是某一个分析器，而是三份契约**：可复现编辑（`edit` 操作 + `opId/baseRev`）、计划与保留（`plan.json` + `preserve[]` + 确认门）、证据有效性（只有 `exact` + 语义 provider 的证据才能驱动破坏性动作）。缺这三份契约，能力越多，误改和不可复现的风险越大。注意：`base` 修订与冲突重试在 Studio 内部已有（`editProjectFilm(root, base, ops, { undo })`），缺的是把它变成 Agent 可依赖的稳定 CLI 契约。
3. **R-511 的 13 个能力只有 4 组可用。** `shots`/`rhythm`、`cadence`、`motion`（含 `kenburns`）、`beatGrid` 可用于选片；`transitions` 位置可用但类型错误；`composition`/`overlays`/`embeddedAssets`/`sections` 不可用；`ocr`/`packaging` 在无 provider 时是 `unsupported`。这些能力目前**不在默认卡**里，只能 `probe --cap` 主动取。
4. **语义层为 0。** 现有观察只回答"技术上是什么"和"机械上怎么动"，不回答"画面里是谁、在做什么、能不能用、有没有权利"。`find` 只能按时长、亮度、暖色、语音、音乐、used/origin 过滤；113 条素材里 0 条有物体/场景标注。生成素材是例外：prompt 记录在 `.film/media-made.json`，可直接复用。
5. **字幕闭环仍不可交付。** 产品 ASR 中文 docCER 32–34%，逐字时间不可用；缺 VAD 门控 + 句级时间重打轴。口播类成片目前只能手写字幕或外挂 ASR。
6. **音频 finishing 只有"能调音量"。** 有 per-clip volume/mute/fade，没有 ducking、包络自动化、beat-snap、stems 导出到 Agent CLI；clip 的 processor chain 仍是空的（`sound-engine.mjs` 注释：`its chain, empty today`）。节拍检测本身仍不可用（172.538 vs 真值 123.0；库内 208.333×24）。
7. **参考复刻只有"测量"，没有"闭环"。** 色彩有树/LUT 和 ΔE 指标，但没有 `look.json` 模板 CLI、`color look apply`、A/B 验收；结构、排版、运动、转场的复刻未做；遮罩/效果栈未做。色彩树在真实片段上只拿到 LUT 约 97% 的增益，跨素材迁移约一半。
8. **导出很强，交付很弱。** `render` 与 Studio exports 覆盖视频/GIF/音频+stems/静帧/海报/字幕/幻灯片/NLE/剪映，但没有交付清单、平台验收、权利与 AI 合成披露、版本对照。`look` 只做技术校验，不做语义验收。
9. **下一轮顺序应是"先契约、后能力"**：合并 R-511 之前先落 SPEC-017 的消费门；随后 roadmap M0/M1（编辑契约）、M3（计划/确认）、快照/回退；再补字幕、语义最小集、音频 finishing；最后闭合参考复刻与交付。

## 1. 成片流主图

实线是主链，虚线是回退/复核边，菱形是门。绿色 ●、黄色 ◐、红色 ○ 与图例一致。

```mermaid
flowchart TD
  classDef have fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef part fill:#fef3c7,stroke:#b45309,color:#78350f
  classDef gap  fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d
  classDef gate fill:#e0e7ff,stroke:#4338ca,color:#312e81
  classDef store fill:#e2e8f0,stroke:#475569,color:#1e293b

  subgraph IN["① 输入 INGEST"]
    BRIEF["Brief<br/>目标 / 受众 / 时长 / 平台 / 语气 / 限制"]:::gap
    OWN[("自有素材<br/>media/ + media-made.json")]:::have
    FREE[("免费素材库<br/>music / sfx / sticker")]:::have
    REF[("参考片")]:::have
    GEN["生成素材<br/>get: tts / music / sfx / image / video / cutout"]:::part
  end

  subgraph OBS["② 观察 OBSERVE"]
    OPEN["breakdown open<br/>workspace + 覆盖度"]:::have
    CARD["material cards<br/>technical / color / audio"]:::have
    PROBE["probe<br/>shots / rhythm / motion / transitions / ocr …"]:::part
    SEM["语义层<br/>主体 / 场景 / 叙事 / 可用性 / 权利"]:::gap
    IDX[(".film/cards.json<br/>+ evidence store")]:::store
  end

  subgraph PLAN["③ 判断 PLAN"]
    FIND["find / 初选 3–8 / probe 决选"]:::have
    TIMELINE["timeline plan<br/>script / shot list / preserve[] / budget"]:::gap
  end

  subgraph CMP["④ 构造 COMPOSE"]
    EDIT["edit ops<br/>split / trim / move / insert / remove / speed / detach"]:::gap
    HTML[("film.html<br/>时间线唯一真相")]:::have
    FIN["finishing<br/>color / audio mix / captions / titles"]:::part
  end

  subgraph VAL["⑤ 校验 VALIDATE"]
    LOOK["look --json<br/>技术警告 / 时长 / 混音"]:::have
    QC["语义 QC<br/>故事 / 连贯 / 覆盖 / A-B 对照"]:::gap
  end

  subgraph DEL["⑥ 交付 DELIVER"]
    RENDER["render<br/>fps / 4k / loudness / subtitles"]:::have
    EXPORT["Studio exports<br/>video / stems / stills / NLE / 剪映"]:::have
    MANIFEST["delivery manifest<br/>平台验收 / 权利 / AI 披露 / 版本"]:::gap
  end

  G_PAID{"付费生成确认"}:::gate
  G_BUDGET{"分析预算门"}:::gate
  G_PLAN{"计划 / 首版确认"}:::gate
  G_EVID{"证据有效性门<br/>exact + semantic provider"}:::gate
  G_DESTRUCT{"破坏性编辑门<br/>preserve / diff"}:::gate
  G_DELIVER{"交付门<br/>技术 + 权利 + 披露"}:::gate

  BRIEF --> TIMELINE
  FREE --> GEN
  GEN --> G_PAID --> OWN
  OWN --> OPEN
  REF --> OPEN
  OPEN --> CARD --> IDX
  CARD --> PROBE
  PROBE --> G_BUDGET --> IDX
  IDX --> FIND
  PROBE --> SEM
  FIND --> SEM
  SEM --> FIND
  SEM --> TIMELINE
  TIMELINE --> G_PLAN --> EDIT
  EDIT --> G_EVID --> G_DESTRUCT --> HTML
  HTML --> LOOK
  LOOK -->|warnings| EDIT
  LOOK --> FIN
  FIN --> LOOK
  FIN --> QC
  QC -->|故事 / 连贯| EDIT
  QC -->|色彩 / 声音| FIN
  HTML --> RENDER --> EXPORT
  EXPORT --> G_DELIVER --> MANIFEST
  QC -.-> G_DELIVER
```

### 1.1 图上哪些边是断的

| 边 | 现状 | 断在哪 |
| --- | --- | --- |
| Brief → Plan | 只有聊天上下文 | 没有结构化的 brief/plan 产物，无法 diff、无法验收 |
| 观察 → 判断 | 卡片与 `find` 可用 | 卡片只覆盖机械事实；语义理解缺失，初选只能靠时长/亮度/语音 |
| 判断 → 构造 | 人脑到 HTML | 没有 `edit` 契约，Agent 只能手写 `film.html` |
| 构造 → 校验 | `look --json` 通 | 只校验技术警告，不校验故事、连贯、覆盖、参考相似度 |
| 校验 → 构造 | 警告可回灌 | 没有语义回灌，也没有 `snapshot`/回滚，返工不可控 |
| 构造 → 交付 | `render`/exports 通 | 没有交付清单、平台验收、权利/披露、A-B 对照 |
| 参考 → 构造 | 色彩测量可用 | 没有模板 CLI、apply、对照指标；结构/排版/运动复刻缺失 |
| 生成 → 输入 | `get` 通 | 没有生成 QC 与一致性回环；角色/场景跨镜头不一致无人发现 |

## 2. 支路图

### 2.1 参考复刻支路

```mermaid
flowchart LR
  classDef have fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef part fill:#fef3c7,stroke:#b45309,color:#78350f
  classDef gap  fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d

  REF[("参考片")]:::have --> DEC["拆解<br/>color tree / shots / rhythm / motion / text / audio"]:::part
  DEC --> TPL["模板<br/>look.json / 节奏卡 / 包装规范"]:::gap
  TPL --> APPLY["套用<br/>color look apply / 结构映射"]:::gap
  APPLY --> CAND[("候选成片")]:::part
  CAND --> CMP["对照<br/>ΔE / 节奏 / 转场 / 包装相似度"]:::gap
  CMP -->|不达标| TPL
```

当前只有左上角两段有实现：色彩卡、色彩树、17³ LUT、ΔE 评估（`packages/breakdown`），以及 R-511 的结构/运动测量。模板格式（SPEC-015 的 `look.json`）、apply、对照指标都还是设计；结构/排版/运动/转场的复刻没有实现。

### 2.2 生成/补拍支路

```mermaid
flowchart LR
  classDef have fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef part fill:#fef3c7,stroke:#b45309,color:#78350f
  classDef gap  fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d

  B["Brief"]:::gap --> ST["脚本 / 分镜<br/>canvas board 可排版"]:::part
  ST --> PR["prompt + 角色/场景一致性<br/>canvas 角色节点"]:::part
  PR --> G["get 生成"]:::part
  G --> Q["生成 QC<br/>一致性 / 瑕疵 / 版权"]:::gap
  Q -->|可用| IN[("进入素材库")]:::have
  Q -->|不可用| PR
```

`get` 的 provider 路由、收据、免费库、付费确认都已可用；`canvas` 插件能排 storyboard 行、角色节点和 TTS 节点，但 skill 明确要求"只排版，不按 Make"——生成仍由人触发。缺的是自动的多镜头规划与生成后 QC：没有 QC，同一角色/场景跨镜头的一致性无人核验。

### 2.3 人与 Agent 的协作回路

```mermaid
flowchart LR
  classDef have fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef part fill:#fef3c7,stroke:#b45309,color:#78350f

  AG["Agent 读写 film.html"]:::part --> MERGE{"Studio 三方合并<br/>person-edits"}:::part
  HU["人在 Studio 编辑"]:::have --> MERGE
  MERGE --> FILM[("film.html")]:::have
  MERGE -.->|冲突提示 / 保留人的值| AG
```

这条回路在 Studio 内是真实的：`person-edits.mjs` 以三方合并保住人的编辑，冲突时人的值优先并通知 Agent；`auto-versions.mjs` 在 Agent 回合前后、闲置和关闭项目时存版本。但它**只存在于 Studio 进程内**：Agent CLI 没有 `snapshot`/`restore`，也没有契约化的 base 修订，脱离 Studio 时无法保证"我的写入基于哪一版"。

## 3. 逐阶段能力表

| # | 阶段 | 要回答的问题 | 现有命令 / 产物 | 状态 | 缺口 |
| --- | --- | --- | --- | --- | --- |
| 1 | 立项 | 项目在哪、谁能改、交付到哪 | `openfilm open`、manifest、Studio 项目 | ● | 角色/权限门未在 Agent 侧强制 |
| 2 | Brief | 目标、受众、时长、平台、语气、限制 | 聊天上下文 | ○ | 无结构化 `brief`；无验收标准 |
| 3 | 采集 | 有哪些素材、从哪来、是否已用 | `media/`、`.film/media.json`、`media-made.json`、`get` | ● | 图片不建卡；首 48 帧截断影响"整片"统计 |
| 4 | 机械观察 | 技术规格、色彩、音频、镜头切点 | `breakdown open/status/index/card` | ● | 技术 v2 缺；封面流误判；无 QC 信号（黑帧/冻帧/模糊/信箱） |
| 5 | 结构观察 | 镜头、节奏、转场、运动、构图 | R-511 `probe --cap` | ◐ | 转场类型错、构图/叠层误报、`sections` 几乎不可用；未入默认卡 |
| 6 | 文本/包装观察 | 字幕、贴纸、水印、嵌入素材 | `ocr`/`packaging`/`embeddedAssets` | ○ | 无 OCR/人脸 provider；`embeddedAssets` 实测不可用 |
| 7 | 音频观察 | 响度、静音、语音、节拍、段落 | `probe/loudness/vad/beatGrid/sections` | ◐ | 节拍/段落不可靠；无分轨、无说话人 |
| 8 | 语义理解 | 画面里是谁、在做什么、能不能用 | 仅生成素材的 prompt 记录 | ○ | 无 VLM/ASR/人脸/物体/场景；0/113 语义覆盖 |
| 9 | 选择 | 用哪几条、为什么 | `find`、初选 3–8、`probe` 决选 | ◐ | 只能机械过滤；无相似检索、无叙事匹配 |
| 10 | 计划 | 讲什么、什么顺序、保留什么、花多少 | 无 | ○ | 无 `plan.json`、`preserve[]`、预算、确认门 |
| 11 | 构造 | 把计划落成时间线 | 手写 `film.html`、`edit add`、Studio `applyOps` | ◐ | 无稳定 `edit` 子命令；内部有 `editProjectFilm`/base 修订/冲突重试，但合同明确不是 Agent API；无 dry-run/ripple/snap/stash |
| 12 | 参考复刻 | 怎么做出同款色彩/节奏/包装 | 色彩树/LUT/ΔE；R-511 测量 | ◐ | 无模板 CLI/apply/验收；结构/排版/运动/转场未复刻 |
| 13 | 生成/补拍 | 缺的镜头怎么造、是否一致 | `get` 全部 verb；`canvas` 排分镜/角色/TTS 节点 | ◐ | 生成仍由人按 Make；无自动多镜头规划、无生成 QC、无一致性核验 |
| 14 | 音频 finishing | 人声/音乐/音效怎么平衡 | per-clip volume/mute/fade；`render --loudness` | ◐ | 无 ducking、包络、beat-snap、effects chain；stems 只在 Studio 导出 |
| 15 | 调色 finishing | 全片颜色怎么统一/同款 | `color` verb、色彩卡、LUT | ◐ | 无 look 模板闭环；无遮罩/效果栈；跨素材迁移约一半 |
| 16 | 字幕 | 说什么、何时出现、怎么烧 | Studio 字幕轨/导出；`render --subtitles` | ◐ | ASR 不可用；无 VAD 门控句级重打轴；无翻译后重排 |
| 17 | 技术校验 | 能不能播、响度对不对、能不能复现 | `look --json`、全帧检查、确定性 | ● | 无黑帧/冻帧/模糊/解码完整性 QC |
| 18 | 语义校验 | 故事通不通、是否覆盖计划、像不像参考 | Studio `screening` 的人工观看；无自动化 | ◐ | 只有人工 screening；无语义 review、无覆盖账本、无 A-B 对照 |
| 19 | 渲染/导出 | 出什么格式、给谁 | `render`、Studio exports（NLE/剪映/CapCut） | ● | Agent CLI 侧的平台预设/封面/交付包不完整 |
| 20 | 交付 | 平台收不收、权利是否清、是否披露 AI | 仅 `synthetic-disclosure` 警告 | ○ | 无 delivery manifest、平台验收、权利台账、AI 披露清单 |
| 21 | 协作/版本 | 人改的和 Agent 改的怎么并存 | Studio `person-edits`/`auto-versions`/history | ◐ | 不在 Agent CLI；Agent 侧无契约化 base 修订/事务/回滚 |

## 4. 缺口分析：按"卡住哪条边"排序

### 4.1 P0：主链无法可重复完成

#### P0-A 构造与回退契约（卡住 判断 → 构造 → 校验 的整段）

1. **稳定编辑操作。** `applyOps` 已有 `set/move/insert/remove/split/props/fields/track/track-layout/reorder/captions/uncaptions/keyframes/stage` 共 14 种，是纯函数，但只在 Studio server/editor 内使用；Agent 侧只有 `edit add`。`manual/film/SKILL.md` 明确让 Agent 手写 `film.html` 来做 trim/move/speed。Studio 内部已有 `editProjectFilm(root, base, ops, { undo })`（`base` 是修订；revision = `sha256(text).slice(0,16)`，冲突/非法抛 `EditError`，最多重试 10 次），但官方合同 §7 明确这一层"不是给 agent 的稳定 API"。所以这项是**把已有机制暴露并固化成 CLI 契约**，不是从零实现。缺：`edit split|trim|move|remove|insert|speed|detach|transition|props --json`，以及 `opId` + `baseRev` 幂等、`--dry-run`、ripple/snap、stash。
   - 影响：计划无法落成可审计的操作序列；并发写会覆盖人的编辑；返工靠重新生成整份 HTML。
   - 依据：`packages/openfilm/studio/server/ops.mjs`、`packages/openfilm/studio/server/film.mjs`、[CLI/HTML 原子契约](../../openfilm-cli-filmhtml-atomic-contract.zh-CN.md) §7、`packages/openfilm/plugins/edit/`、roadmap A1–A5。
2. **计划与保留。** 缺 `plan.json`（script/shot list/时间线意图/预算）与 `preserve[]`（哪些片段、字幕、人的修改不得动），以及首版确认门。Agent 目前从 brief 直接跳到写 HTML，没有"先给方案再动手"的停点。
   - 影响：不可验收、不可比较方案；破坏性动作没有人审。
   - 依据：roadmap M3；Studio 的 person-edits 只解决"写回后不丢"，不解决"动手前该不该"。
3. **快照/事务。** 只有 `look --json`，没有 `snapshot --json`/`restore`；Studio 有 history/versions，但 Agent 不经过 Studio 时没有。缺：`snapshot`、`restore`、`edit apply` 原子提交、失败回滚。
   - 依据：roadmap O5/OBS.SNAP。

#### P0-B 判断可信度（卡住 观察 → 判断 → 构造 的信任）

4. **证据有效性门。** SPEC-017 定义了竞争解释、弃权、边界/标签/参数分离、消费端分级，但未实现。实测：转场位置可用、类型错误（硬切被读成划像：19 wipe / 6 dissolve / 2 fade / 2 cut）；`composition` 2/2 信箱误报；`overlays` 3/4 误报；`sections` 在 240s+ 音乐上只找到 1 个边界；OCR/包装在无 provider 时 `unsupported`。
   - 缺：消费端按 `exact/estimated/model/hypothesis/unsupported` 分级；破坏性动作只在 `exact` + 语义 provider 证据下允许；`unsupported` 必须阻断而不是静默降级。
   - 影响：结构判断会被当成事实写进时间线。
5. **语义最小集。** 0/113 语义覆盖；`find` 只有机械过滤。缺：VLM 标注（主体/场景/动作/可用性）、人脸/说话人、ASR 语义、以图搜图/以文搜图。官方合同 §11.1 也明确列出：无内容检索、无自动切镜、无静音/口头禅剔除、无说话人分离、无人脸聚类、无个人素材节拍检测、无图像内容模型。生成素材可从 `media-made.json` 的 prompt 直接获得语义，这是成本最低的起点。
   - 依据：RES-012 的 T0 0% / T1 14.2% / T2 21.2% / T3 63.7%；[CLI/HTML 原子契约](../../openfilm-cli-filmhtml-atomic-contract.zh-CN.md) §11.1。
6. **字幕闭环。** 产品 ASR 文档 CER 32–34%，逐字时间不可用；缺 VAD 门控 + 句级时间 + 重打轴 + 烧录验收。字幕是口播成片的交付必需项。
   - 依据：RES-005、SPEC-010、SPEC-011。

#### P0-C 成品完成度（卡住 构造 → 交付 的最后一段）

7. **音频 finishing。** 只有 per-clip volume/mute/fade；没有 ducking（人声出现时压音乐）、音量包络、beat-snap、clip effects chain（`sound-engine.mjs` 明说 chain 为空）、stems 的 Agent 导出。节拍本身不可靠（172.538 vs 123.0；208.333×24），beat-snap 之前需先修 tempo 或引入可信 beat provider。
8. **交付门。** 无 delivery manifest（时长/分辨率/响度/字幕/封面/文件名/平台规范）、无平台验收、无权利台账、无 AI 合成披露清单、无参考 A-B 对照。`look` 只覆盖技术警告（overlap/out-of-range/missing-media/source-audio-dropped/reference-used/music-not-analyzed/synthetic-disclosure）。

### 4.2 P1：能力有，但闭环或质量不够

| 缺口 | 现状 | 补法 |
| --- | --- | --- |
| 参考复刻闭环 | 色彩树/LUT/ΔE 有；SPEC-015 设计完整 | `color look make/list/show/rm/apply/check`；`look.json`；ΔE00 p50 ≤2.0 / p95 ≤5.0 的验收；≥20 条真值 look 语料 |
| 结构/排版/运动复刻 | R-511 能测 shots/rhythm/motion | 节奏卡、转场卡、包装规范、运动参数映射；先做"测量→建议"，不做自动改写 |
| 效果栈/遮罩 | 无 | 在 `applyOps` 之上加 effect/mask op；先在 Studio 验证 |
| 生成一致性 | `get` 可用 | 分镜→多镜头规划；角色/场景参考图；生成 QC；失败重试 |
| Studio 卡片与证据 UI | SPEC-014 A/D 阶段未实现 | `/files/cards`、卡片网格、证据抽屉、`POST /workspace/open`、"分析 12/28" |
| screening 的结构化反馈 | Studio 可人工看片、指到某一刻/某一段/某区域、给一句修改 | 把 screening 反馈变成可执行的 diff/plan 项，而不是只留在聊天里 |
| 增量分析 | 冷启动 5.518 s/min；卡片全量重建 | finalize-only、tech v2、图片卡、pHash/chromaprint、修复首 48 帧截断 |
| 计划层 | 无 | brief → script → shot list → beat sheet → timeline plan；叙事/钩子模板 |
| 平台交付预设 | Studio exports 很强，Agent CLI 侧薄 | 竖屏/横屏/方屏预设、码率/封面/字幕 sidecar、交付包 |

### 4.3 P2：系统性与长期能力

| 缺口 | 说明 |
| --- | --- |
| 评测语料与 CI | 真值 look ≥20×6 类、转场标注、ASR 真值、一个 golden project；每次改 cap 跑回归 |
| 多 Agent / 云 / 预算 | 任务队列、并发分析、生成成本台账、团队角色 |
| 权利与合规 | 许可证核验、素材来源台账、AI 合成披露、平台政策映射 |
| 无障碍与多语言 | 字幕样式、翻译后重排、音频描述 |
| 观测与复盘 | `look` 之外的指标历史、失败分类、方案对比 |

## 5. 横切缺口

1. **证据有效性 / 评测语料。** 没有"什么算可信、可信到什么程度、谁能消费"的统一规则，新增能力只会扩大误判面。SPEC-017 是设计，未实现；RES-019 已给出第一份真实语料的结果，但还不是可回归的 CI 语料。
2. **计划 / 保留 / 事务。** Agent 侧缺 `plan.json`、`preserve[]`、契约化 base 修订、`snapshot`、`restore`。Studio 的 person-edits 是"写回后不丢人编辑"，不是"动手前的批准与可回滚"。
3. **预算与成本。** 分析侧有 budget（card S / probe M / XL 按需），生成侧没有成本台账；付费视频有人工确认，但没有"整片预算"。
4. **知识/契约错位。** 产品 skill 教 Agent 手写 HTML，而 Studio 内部有强得多的 `applyOps`；同一套编辑语义有两份实现，长期必然漂移。
5. **单一真相的边界。** `film.html` 是时间线唯一真相；缺一个稳定的 timeline IR（`timeline/0`）来承载计划、差异、合并与回滚。RES-011 已提出 `timeline/0`，未实现。

## 6. 建议的下一轮顺序

1. **合并 R-511 前先落 SPEC-017 的消费门**（至少：`unsupported` 阻断、`model/hypothesis` 不得驱动破坏性动作、转场类型不进默认卡）。
2. **roadmap M1：`edit` 契约**——`split/trim/move/remove/insert/speed/detach` + `opId/baseRev` + `--dry-run`，直接复用 `applyOps`。
3. **roadmap M3：计划/确认**——`plan.json`、`preserve[]`、首版确认门、破坏性 diff。
4. **`snapshot`/`restore`**，让每次构造可回滚；与 Studio history 对齐。
5. **字幕闭环**——VAD 门控 + 句级时间 + 重打轴 + 烧录验收。
6. **语义最小集**——先吃 `media-made.json` 的 prompt，再上 VLM/人脸/OCR provider。
7. **音频 finishing**——ducking、音量包络、beat-snap（先修 tempo 或换 provider）、stems。
8. **参考复刻闭环**——先 `color look` CLI + apply + ΔE 验收，再做节奏/包装。
9. **交付 manifest + 平台验收**。

> 素材"只部分能用"时的区间证据、物理裁剪与派生血统，已拆到 [SPEC-019](../specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)（R-519…R-521），本文不再展开。

## 7. 开放问题

- `film.html` 继续做唯一真相，还是引入 `timeline/0` 作为计划/差异/合并的 IR？`applyOps` 已是纯函数，升级成本可能低于想象。
- 证据门的阈值：哪些 cap 在什么 confidence 下才允许自动改？`exact` 的判定标准由谁定义？
- 参考复刻的验收：ΔE 能代表"像"吗？节奏、转场、包装如何度量？没有真值语料前，任何"同款"都不可证。
- 字幕走本地模型还是外部 ASR provider？两者的成本、隐私、CER 目标（≤20%）如何取舍？
- 平台交付的优先级：先做哪一个平台，决定 manifest 的字段与验收规则。
