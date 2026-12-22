---
id: SPEC-025
type: spec
status: 待审
implementation: 未实现
date: 2026-12-10
related: [SPEC-005, SPEC-013, SPEC-014, SPEC-017, SPEC-018, SPEC-019, SPEC-023, SPEC-024, SPEC-026, SPEC-027, SPEC-028, RES-005, RES-009, RES-012, RES-020, R-502, R-511, R-525, R-526, R-527, R-528, R-529, R-530]
---

# 素材语义层设计

> 日期：2026-12-10
> 基线：`feat/design-agent-autoedit`，基于 `dev` 1256dcf（0.5.0-custom.1）；上游基线 `main`（OpenFilm 0.4.0）。`.film/plan.json` 的 shot 字段引用计划卡（最初在 `feat/R-525-plan-card`，942de67）中的 `packages/openfilm/src/plan.mjs` 与 SPEC-023（`docs/superpowers/specs/2026-12-04-host-plan-card-design.zh-CN.md`）。基线更新（2026-12-22）：计划卡与 R-531/R-536 均已合入 `dev`，当前实现与文档以 `dev` 为准。
> 范围：设计，本文不改代码。需求 R-527。
> 关联：证据模型 [SPEC-013](2026-11-24-portable-evidence-package-design.zh-CN.md)、有效性门 [SPEC-017](2026-11-27-breakdown-evidence-validity-design.zh-CN.md)、完整卡增强 [SPEC-018](2026-11-27-complete-card-enrichment-design.zh-CN.md)（本文是它 M5 留下的"VLM 另立 spec"）、区间 [SPEC-019](2026-11-27-range-and-derived-assets-design.zh-CN.md)、素材卡 [SPEC-014](2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)；姊妹篇 [SPEC-024 编辑操作](2026-12-10-edit-ops-cli-design.zh-CN.md)、[SPEC-026 参考到计划](2026-12-10-reference-to-plan-design.zh-CN.md)（自主模式由它定）、[SPEC-027 目标复核与完成](2026-12-10-target-review-and-done-design.zh-CN.md)、[SPEC-028 skill 与命令对齐](2026-12-10-skill-command-alignment-design.zh-CN.md)；调研 [RES-012](../research/2026-11-24-semantic-capability-gaps.zh-CN.md)、[RES-005](../research/2026-11-23-product-asr-path-validation.zh-CN.md)、[RES-009](../research/2026-11-24-breakdown-on-project-wingman.zh-CN.md)、[RES-020](../research/2026-11-27-film-workflow-graph.zh-CN.md)。
> 不做什么：不给图片建拆解卡，不接向量检索服务，不做人脸身份识别，不给素材打"好不好用"的评价分，不选定自主模式。

## 0. 结论

1. **语义说法进现有证据库，不另起存储。** 新增三个 cap：`semantic.made`、`semantic.speech`、`semantic.describe`，记录落在 `.film/analysis/<sha256>/semantic.*/<paramsHash>.v<n>.json`，`.film/cards.json` 只做投影。不另建 `.film/semantics.json`，因为那会绕开 SPEC-017 的门、paramsHash 缓存和 `supersedes` 关系。
2. **先读已有的文字，再看画面。** 生成素材的 prompt 已经在 `.film/media-made.json`，配音和转写已经在媒体旁的 `.vtt`。这两路只读本地文件、不上传、不花钱，先做（M1–M2）。不先上 VLM，因为 VLM 每帧都要模型推理，而且现在没有可用的 runner。
3. **画面描述默认由 agent 自己看（路径 A）。** `breakdown describe` 发一张 contact sheet 和一个 `sheetId`，agent 按 schema 回写，主机核对帧时间是否与发出的 sheet 一致。不默认接云端 VLM，因为 `frame.vlm` 目前只是 catalog 里的名字，没有 provider；路径 A 走的是 `look` 已有的看图通道，不增加新的数据外发。
4. **置信度按来源封顶。** TTS 原文为 `exact`；生成 prompt 为 `estimated`（生成模型不一定照 prompt 出画，所以不给 `exact`，这里比 RES-012 的"确定"更保守）；ASR 转写和一切画面描述为 `hypothesis`，直到 bench 达标。
5. **检索用本地关键词（BM25 + CJK 二元切分），先不用向量。** 上游的 multilingual-e5-small 只服务内置素材库，在 openfilm.dev 服务端跑，客户端没有模型。向量检索要等 bench 证明关键词召回不够之后再议。
6. **搜到的是带证据的区间。** `find --q` 的每个命中带 `match{field, origin, range, snippet, confidence, evidenceId}`；由 `hypothesis` 支撑的命中标 `verify: true`，skill 规定先 `look` 该区间再用。只返回文件不够，因为 SPEC-024 的编辑操作和 SPEC-026 的 `plan.shots` 都要区间和 `evidenceIds`。
7. **'human' 同意由主机判定，不再认 `--confirm`。** 现在 `enrich run` 对任何非 `auto` 的同意只检查 `--confirm`（`breakdown-cli.mjs:1660`），agent 自己就能打这个 flag。全自动模式下这等于没有门。
8. **两种自主模式共用同一套数据和命令。** 差别只在"谁能批准上传与花钱"和"describe 覆盖多少素材"，见 §5.6。

## 1. 现象与证据

### 1.1 现象

agent 在拆解卡里找"海边日落""有人说话的那段"找不到。`breakdown find --q` 只按路径子串匹配；卡片里有亮度、色温、语音占比，没有"画面里是什么"。用户在 Saved 里按 prompt 能搜到的生成素材，到了拆解卡里反而搜不到。

### 1.2 代码证据

| 位置 | 事实 |
| --- | --- |
| `packages/openfilm/manual/breakdown/SKILL.md:8` | 明确规定素材卡"不是描述"，从不说 "sunset"、"person"、"good opening"。skill 没有提到 `enrich`。 |
| `packages/openfilm/src/breakdown-cli.mjs:184` | `SORTS = ['path','duration','luma','warmth','speech','music','used']`，没有内容维度。 |
| `packages/openfilm/src/breakdown-cli.mjs:456` | `--q` 只对 `entry.path` 做小写子串匹配。 |
| `packages/openfilm/src/breakdown-cli.mjs:221`、`:230` | `entryOf` 已调用 `host.madeOf(fp)`，但只用它算 `origin`，prompt 没有进卡片或检索。 |
| `packages/openfilm/src/breakdown-cli.mjs:28-51` | 帮助文字写明 "Videos and sounds only; pictures are not broken down yet."；`breakdown-host.mjs:326-327` 的 `media()` 也只收视频和音频。 |
| `packages/openfilm/src/breakdown-cli.mjs:1660-1663` | 非 `auto` 同意一律只要 `--confirm`，不区分 `confirm` 与 `human`。 |
| `packages/openfilm/src/breakdown-cli.mjs:1679-1680` | `plan.tool.cap` 为空时报 `tool-unavailable`："has no runner in this build"。 |
| `packages/breakdown/src/enrich/catalog.mjs:77-86` | `vlm.describe`：`field: 'subject'`，`cap: null`，provider `frame.vlm`，`consentFloor: 'human'`，`network: true, uploadsSource: true`。它是 catalog 里唯一的 `human` 条目，也因为 `cap: null` 永远跑不了。 |
| `packages/breakdown/src/tag-card.mjs:17-28` | `FIELDS` 有 `structure/cadence/motion/overlays/text/subject/audio/beat/sections/color`，没有内容字段；`subject` 只挂 `composition`，服务 `reframe`。 |
| `packages/breakdown/src/validity.mjs:60` | `search` 要求 `minState: 'estimated'`，所以 `hypothesis` 级说法进不了现有 `search` 动作。 |
| `packages/openfilm/studio/server/media-made.mjs:42`、`:101`、`:315` | `MADE` 收 image/video/music/sfx/tts/cutout；`wordsOf` 取 `args.prompt` 或 `args.text`；`wordsByFingerprint` 已能按指纹取词。`KEPT_MAX = 5000`（`:46`）。 |
| `packages/openfilm/studio/server/media-library.mjs:91-103` | Saved 的 `searchLibrary` 已按名字、文件夹和 prompt 词匹配。 |
| `packages/openfilm/studio/server/media-library-get.mjs:68` | 自述"按名字、文件夹和 prompt 找，不按画面内容找"。 |
| `packages/openfilm/studio/server/transcripts.mjs:150` | `readTranscript(root, src, language)` 读媒体旁的 WebVTT（`a.wav` → `a.vtt`），由 `get tts`、`get asr` 或 agent 写入。 |
| `packages/openfilm/src/look.mjs:472` | `lookMedia` 产出 contact sheet，写入可删除的 `.film/cache/look/`。 |
| `packages/openfilm/manual/film/SKILL.md:90` | 每次 `look` 算一轮；有台词的素材先 `get asr` 再看帧。 |
| `packages/openfilm/studio/server/providers/media/capabilities.mjs:20-26` | `CAPABILITY_OF` / `DEFAULTS` 没有图像理解能力。 |
| `apps/desktop/src/provider-apply.mjs:98-111`、`apps/desktop/src/pi-config.mjs:152` | 自定义 provider 的"读图"勾选决定 `input` 是否含 `image`；内置配置一律写 `['text','image']`。 |
| `packages/openfilm/src/library-semantic.mjs`、`library-words.mjs:18-31` | 内置库语义检索把查询词发给 `POST /v1/library/search`；本地只有 `CJK`、`fold`、`stem`、`wordsOf` 等分词工具。 |
| `feat/R-525-plan-card` 的 `packages/openfilm/src/plan.mjs:169` | `plan.shots[]` 字段为 `id, role, source, range, why, evidenceIds, confidence`，`confidence` 取 `exact/partial/guess`。 |

### 1.3 调研数据

- RES-012：样本 113 条源、约 70 分钟素材。文件名带 prompt 片段的 16/113，有编辑描述的 24/113，89 条没有编辑描述。RES-012 已更正：0/113 是旧项目的结果，生成素材的 prompt 应从 `.film/media-made.json` 读。
- RES-012 的本地 VLM 估算：Qwen3-VL-4B/8B 或 MiniCPM-V 4.7，每视频 8 帧，全库 812 帧，GPU 15–40 分钟，CPU 1–3.5 小时。云端只做 opt-in。
- RES-005：产品 ASR 的 docCER 为 31.9% / 33.6%，large-v3 + VAD 为 26.7% / 25.9%；逐字时间是插值，不可用。所以本文把 ASR 文本定为 `hypothesis`。
- RES-009：镜头切点 F1 0.542（P 0.464 / R 0.65），漏掉的 7 个里 6 个是 0.4 s 淡变。所以"按镜头描述"的镜头边界本身也只是 `estimated`。
- 推测：项目里大部分生成素材都有 media-made 记录，因为 `get` 生成时调用 `noteMade`（`get.mjs:444`）；拖入的外部素材没有。实际覆盖率要在 M1 上线后按 `cards.json` 的 `content.sources` 统计。

## 2. 目标与非目标

### 2.1 目标

- G1：有 media-made 记录的素材，用 prompt 里任一实词做 `breakdown find --q` 都能命中，命中带 `origin: generation-record`。确定性测试覆盖。
- G2：有 `.vtt` 的素材，按台词搜能定位到 cue 区间（`t0:t1` 等于 cue 边界），命中带 `origin: transcript`。
- G3：`breakdown describe` 写回的记录过 schema 校验；帧时间与发出的 sheet 不一致时拒收，不落库。
- G4：20 段 bench 达到 RES-012 的门槛（§6.2）后，画面描述才可以从 `hypothesis` 升到 `estimated`。
- G5：`human` 级同意不能由 agent 单方完成。agent 传 `--confirm` 跑 `human` 计划时得到 `needs-human`。
- G6：每条语义说法都能追到 `evidenceId`、来源和置信度；卡片和检索结果里不出现没有来源的描述。

### 2.2 非目标

- 图片拆解卡。图片已由 `openfilm get my-media` 的 prompt 检索覆盖；图片的 media-made 记录照样按 sha256 关联，但不建卡（见 §5.8）。
- 向量检索、嵌入模型下载、调用 openfilm.dev 的检索服务。留给 D-3。
- 人脸身份、人物姓名。`face` 仍只做构图用的位置。
- 评价性说法（"好开头""可用"）。SKILL.md:8 的这条禁令保留；本文放开的只是带来源的描述性说法。
- 选定自主模式。由 SPEC-026 决定，本文两种都支持。
- 把描述写进 `film.html` 或导出物。

## 3. 流程

```text
副驾驶
  breakdown（已有机械卡）
    → 主机自动跑 semantic.made / semantic.speech（只读本地文件）
    → agent: breakdown find --q "海边 日落" --json
        → 命中带 match{field, range, confidence, evidenceId}
    → agent 对入围 3–8 条: breakdown describe <path> --shots
        → 拿到 sheet + sheetId + schema → 看图 → describe --record x.json --sheet <id>
        → 主机校验帧时间，写 semantic.describe 记录，卡片更新
    → verify: true 的命中: look <t0>-<t1> 再决定
    → plan.shots 写 evidenceIds，置信度按 §5.6 映射
    → 想要云端 VLM: enrich plan --gap content → 人在 Studio 点批准 → enrich run

全自动
  同上，区别：
    → describe 不等人点名，在轮次预算内对候选素材跑
    → 云端 VLM 只在已有项目级上传授权且在预算内时跑；否则跳过，记 refused，改走路径 A
    → hypothesis 命中进 plan 前必须 look，由 SPEC-027 的复核再查一次
```

失败时停在哪：describe 校验失败停在"未写入"，原 sheet 在 TTL 内可重发；VLM 失败停在 `failed`，卡片保留已有的 made/speech 说法；没有任何语义来源时 `find --q` 退回路径匹配，并在结果里写 `content: none`。

## 4. 状态与失败恢复

一条源的"内容"状态由它的 `semantic.*` 记录推出，不单独存：

| 状态 | 含义 | 用户看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| `none` | 没有任何语义记录 | 卡片内容栏为空，写"未描述" | 有台词先 `get asr`；否则 `describe` | 无 |
| `made` | 只有生成记录 | 卡片显示 prompt，标"生成时的提示词" | 入围时 `describe` 核对画面 | `.film/analysis/<sha>/semantic.made/` |
| `spoken` | 有转写或 TTS 原文 | 台词摘要，ASR 标"待核" | 用前 `look` 或听该区间 | `.film/analysis/<sha>/semantic.speech/` |
| `partial` | 部分镜头已描述 | `coverage 3/7` | 继续 `describe --shots` 或接受部分覆盖 | `.film/analysis/<sha>/semantic.describe/` |
| `described` | 所有镜头已描述 | 描述摘要，标 `hypothesis` | bench 达标前用前核对 | 同上 |
| `stale` | 源文件变了，或 media-made 记录、`.vtt` 改了 | 内容栏灰显，写"源已变" | 重跑；旧记录保留为 `supersedes` 目标 | 旧记录 + 新 paramsHash |
| `refused` | 需要 `human` 同意而没有授权 | "云端描述需要你在 Studio 批准" | 人批准，或走路径 A | `.film/enrich-plans.json` 审计 |
| `failed` | runner 报错或输出不过 schema | 错误码与 runner 名 | 重试、换 runner 或走路径 A | 审计 + `warnings` |

规则：

- 写入是追加。新描述用 `supersedes` 指向旧记录，不删除旧记录，回滚就是删新记录。
- `stale` 判定沿用证据库现有的 paramsHash 机制：`semantic.made` 的 paramsHash 取该 Made 记录内容的哈希，`semantic.speech` 取 `.vtt` 内容哈希，`semantic.describe` 取 `sheetId`。
- 同一镜头有多条描述时（agent、本地 VLM、人），卡片显示置信度最高的一条；同级时人 > VLM > agent；冲突的记录之间加 `contradicts`，卡片标"说法不一"。

## 5. 方案

### 5.1 记录形状

语义记录就是 `evidence/0` 记录，载荷放在 `l`（语言层），不新增记录类型。`semantic.describe` 的例子：

```json
{
  "evidenceId": "<sha256>:semantic.describe:<paramsHash>:shot-3",
  "cap": "semantic.describe",
  "target": { "type": "shot", "shot": 3, "t0": 12.4, "t1": 15.9 },
  "paramsHash": "<sheetId>",
  "method": { "id": "agent-look", "version": "1" },
  "confidence": "hypothesis",
  "l": {
    "schema": "semantic-content/0",
    "description": "两人在海边走，背光，太阳贴近海平面",
    "subjects": ["人", "海", "太阳"],
    "action": "行走",
    "setting": "海边，傍晚",
    "shotSize": "wide",
    "camera": "static",
    "quality": { "blur": "none", "shake": "low", "exposure": "backlit" },
    "origin": "agent",
    "model": { "id": "<harness model id 或 unknown>", "version": null },
    "lang": "zh-CN",
    "frames": [{ "t": 12.9, "edge": 480 }, { "t": 14.1, "edge": 480 }, { "t": 15.4, "edge": 480 }]
  },
  "because": "sheet <sheetId> 的 3 帧",
  "warnings": []
}
```

字段约定：

- `origin` 取 `generation-record | transcript | vlm | agent | human`。
- `shotSize`、`camera` 用固定词表（`extreme-wide/wide/medium/close/extreme-close`，`static/pan/tilt/zoom/handheld/tracking`），`description`、`subjects` 是自由文本。词表外的值记 `warnings`，不拒收。
- `frames` 只存 `{t, edge}`，能从 sha256 对应的源文件重新抽出来。不存 `.film/cache/look/` 下的路径，因为缓存可以随时删。
- 画面上的文字不放这里，它属于已有的 `text` 字段（`ocr`/`packaging` cap）。
- `semantic.made` 的 `l` 是 `{schema, origin: "generation-record", verb, model, prompt, refs, partial}`，target 是 `file`；`semantic.speech` 的 `l` 是 `{schema, origin: "transcript", cues: [{t0, t1, text}], lang, by: "tts" | "asr" | "agent" | "unknown"}`，target 是 `file`，每个 cue 可单独被检索命中。

### 5.2 三个 cap 与置信度

| cap | 输入 | target | 置信度 | 成本 | 何时跑 |
| --- | --- | --- | --- | --- | --- |
| `semantic.made` | `.film/media-made.json` 中该指纹的 Made 记录 | `file` | `estimated`；`partial: true` 的记录为 `hypothesis` | 读 JSON | `breakdown` 时自动，同意级 `auto` |
| `semantic.speech` | 媒体旁 `.vtt`（`readTranscript`） | `file`，cue 级子键 | TTS 原文 `exact`；ASR/来源不明 `hypothesis`，bench CER ≤20% 后为 `estimated` | 读文件 | 自动，同意级 `auto` |
| `semantic.describe` | sheet 帧 + agent 或 VLM 输出 | `shot` 或 `range` | `hypothesis`；bench 达标的 runner 可到 `estimated` | 一次看图或一次推理 | 按需，见 §5.6 |

判断 TTS 的依据是 media-made 中同一指纹的 `verb: 'tts'`，此时 `args.text` 就是原文。`.vtt` 没有配对的 Made 记录时一律当作 ASR。

`semantic.describe` 的切分沿用 `range.shots`（`packages/breakdown/src/caps/video/range-shots.mjs`，`estimated`）。没有镜头数据的源，按 RES-012 均匀取 8 帧，target 为整段 `range`。一张 sheet 最多 8 帧，帧宽沿用 `look` 的 `CELL_WIDTH` 480。

### 5.3 卡片投影与字段

`tag-card.mjs` 的 `FIELDS` 加一项：

```js
{ key: 'content', caps: ['semantic.made', 'semantic.speech', 'semantic.describe'],
  requiredFor: ['content-search'], needs: () => true, missing: null }
```

`needs` 恒为真，因为 made 和 speech 不依赖任何 provider；describe 的可用性由 enrich 计划判断。`catalog.mjs` 中 `vlm.describe` 改为 `field: 'content'`、`cap: 'semantic.describe'`，于是 `enrich run` 不再报 `tool-unavailable`，而是交给 `frame.vlm` provider（§5.5）。`subject` 字段保持原样，继续服务 `reframe`。

`validity.mjs` 加消费动作：

```js
'content-search': action({ minState: 'hypothesis', requiresHuman: false })
```

现有 `search` 保持 `estimated` 不变，避免把 `hypothesis` 说法混进已有的机械检索语义。

`cards.json` 条目加 `content`（`cards-store.mjs` 保留未知字段，旧读者不受影响）：

```json
"content": {
  "sources": ["generation-record", "transcript", "agent"],
  "text": "≤200 字的摘要，优先 describe，其次 prompt，其次台词开头",
  "coverage": { "described": 3, "shots": 7 },
  "weakest": "hypothesis",
  "evidenceIds": ["…"]
}
```

`breakdown card <path> --json` 的 `facts.content` 给完整记录列表。

### 5.4 CLI 与检索

```text
openfilm breakdown find --q <words> [--in path,prompt,speech,describe] [--min hypothesis|estimated|exact] [--json]
openfilm breakdown describe <path> [--shots | --range t0:t1] [--json]          # 发 sheet
openfilm breakdown describe <path> --sheet <sheetId> --record <file.json> [--json]  # 写回
openfilm breakdown enrich plan <path> --gap content [--tool vlm.describe]
openfilm breakdown enrich run <planId>
```

`find --q` 的检索：

- 本地 BM25，字段与权重：`describe.description/subjects/setting/action` 1.0，`prompt` 0.8，`speech` cue 0.8，`path` 0.3。路径子串命中仍然算命中，保持现有行为。
- 分词复用 `library-words.mjs` 的 `fold`（`:21`）与 `stem`（`:31`）；`CJK`（`:18`）范围内的连续汉字切成二元组，并保留单字作低权重词。
- 不建持久索引。每次 `find` 从 `cards.json` 的 `content` 与证据记录现算。实测超过 1 s 再加 `.film/cache/semantic-index.json`，它可以随时删、按 `cards.json` revision 失效。
- 命中按 `(score desc, path asc)` 排序，结果确定。

命中形状：

```json
{
  "path": "assets/sea.mp4",
  "score": 4.21,
  "match": [
    { "field": "describe", "origin": "agent", "range": "12.4:15.9", "snippet": "两人在海边走…",
      "confidence": "hypothesis", "evidenceId": "<…>:semantic.describe:<…>:shot-3", "verify": true },
    { "field": "prompt", "origin": "generation-record", "range": null, "snippet": "sunset beach, two people",
      "confidence": "estimated", "evidenceId": "<…>:semantic.made:<…>", "verify": false }
  ]
}
```

`verify` 为真当且仅当最高置信度的 match 是 `hypothesis`。`range` 为空表示整条源。这个形状可以直接填 SPEC-024 编辑操作的源区间和 `plan.shots[].evidenceIds`。`plan.shots[].confidence` 的建议映射：`exact` → `exact`，`estimated` → `partial`，`hypothesis` → `guess`；最终由 SPEC-026 定。

`describe` 发 sheet：

- 主机用 `lookMedia` 的抽帧逻辑出图，返回 `{sheetId, sheet, frames: [{t, edge}], shots, schema: "semantic-content/0", expiresAt}`。
- `sheetId = hash(sha256, frames, edge, schema version)`，记在 `.film/describe-sheets.json`，TTL 24 h，与 `enrich-plan/0` 一致。
- 写回时主机校验：`sheetId` 存在且未过期；源 sha256 没变；记录的 `frames` 是该 sheet 帧的子集；`target` 落在 sheet 覆盖的镜头内；载荷过 schema。任何一项不过就返回错误码（`sheet-unknown`、`sheet-expired`、`source-changed`、`frame-mismatch`、`schema-invalid`），不落库。
- 这个校验只能证明 agent 拿到过这张 sheet，不能证明它认真看了；描述质量靠 bench 和使用前的 `look`。

### 5.5 VLM 路径与同意

路径 A（agent 自己看）：上面的 `describe`。`origin: agent`，`model.id` 取 harness 当前模型 id，拿不到就写 `unknown`。它发给模型的图与 `look` 相同，不新增外发；但要在 skill 和首次使用时告诉用户"描述来自对话模型看图"。harness 模型不支持读图时（provider 的 `input` 不含 `image`），`describe` 直接返回 `no-vision-model`，不发 sheet。

路径 B（`frame.vlm` provider）：经 `enrich plan --gap content` / `enrich run`。provider 接口：

```js
describeFrames({ frames: [{ t, png }], schema, lang, hints }) → { records: [...], model: { id, version } }
```

- 本地实现（Qwen3-VL 或 MiniCPM-V，bench 选型后定）：`network: false, uploadsSource: false`，同意级按 `consentFor` 算，不会到 `human`。
- 云端实现：在 `capabilities.mjs` 的 `CAPABILITY_OF` 加图像理解能力，由用户配置的 media provider 提供。`uploadsSource: true`，同意级 `human`；价格进 `.film/enrich-prices.json`，花费走 `checkBudget`（`enrich-store.mjs:59`）。
- provider 槽沿用 `breakdown-host.mjs:28-48` 的 `providerAt` / `providerVersionOf`，`providerVersion` 进计划绑定。

`human` 同意改由主机判定：

- `enrich run` 遇到 `consent: 'human'` 时不再接受 `--confirm`，返回 `needs-human`，并给出 Studio 里批准的位置。
- 授权只由 Studio 界面写入 `.film/consents.json`：`{scope: "upload-frames", tool, provider, grantedAt, by: "human", maxUsd, expiresAt}`，可以是单个计划，也可以是项目级。CLI 没有写授权的子命令。
- 每次使用授权都写审计。agent 有本机 shell，理论上能伪造这个文件；本设计只防"顺手加一个 flag 就过门"，不防恶意 agent。
- `consent: 'confirm'` 的计划（如 `asr`、`ocr`）行为不变，仍认 `--confirm`。

### 5.6 两种自主模式的差别

自主模式由 SPEC-026 决定。本文的数据、命令和门对两种模式相同，下表只列行为不同的地方：

| 行为 | 副驾驶 | 全自动 |
| --- | --- | --- |
| `semantic.made` / `semantic.speech` | 自动跑 | 自动跑 |
| `find --q` | 相同 | 相同 |
| `describe` 路径 A 的范围 | 只对入围的 3–8 条，与 breakdown skill 的"只探查决赛名单"一致 | 不等人点名；在 SPEC-026 给的轮次预算内对候选跑，默认最多 8 条源 |
| 本地 VLM | 人在计划卡上点一次 | 预算内自动 |
| 云端 VLM（`human`） | 人在 Studio 批准该计划，或给项目级授权 | 只在已有项目级授权且预算未用完时跑；没有授权就记 `refused`，改走路径 A，不停下来等人 |
| `verify: true` 的命中进计划 | 置信度写 `guess`，人在计划卡上看到并确认 | 写入前必须对该区间 `look`；SPEC-027 的复核再检查一遍 `guess` 镜头 |
| 授权 | 人可以随时给 | agent 永远不能自己给 |

### 5.7 涉及模块

| 模块 | 改动 | 风险 |
| --- | --- | --- |
| `packages/breakdown/src/caps/semantic/`（新） | `made`、`speech`、`describe` 三个 cap | 低；只读本地文件或校验输入 |
| `packages/breakdown/src/schemas/`（新增 `semantic-content/0`） | `l` 载荷 schema 与词表 | 词表太窄会产生大量 `warnings` |
| `packages/breakdown/src/tag-card.mjs` | `FIELDS` 加 `content` | 改变卡片字段顺序与缺口统计 |
| `packages/breakdown/src/enrich/catalog.mjs` | `vlm.describe` 改挂 `content` 与 `semantic.describe` | 旧计划的 `field` 不同，需判为 stale |
| `packages/breakdown/src/validity.mjs` | 加 `content-search` 动作 | 低 |
| `packages/openfilm/src/breakdown-host.mjs` | 把 `madeOf`（`:459-462`）与 `readTranscript` 喂给 cap；`frame.vlm` provider 槽 | 指纹计算多一次读文件 |
| `packages/openfilm/src/breakdown-cli.mjs` | `find --q` 改 BM25、`describe` 子命令、帮助文字、`human` 同意判定 | `find` 输出加字段；`enrich run` 对 `human` 改为拒绝 |
| `packages/openfilm/src/semantic-search.mjs`（新） | 分词与打分，纯函数 | 中文召回未测 |
| `packages/openfilm/src/cards-store.mjs` | 投影 `content` | 低；未知字段本来就保留 |
| `packages/openfilm/studio/server/providers/media/capabilities.mjs` | 加图像理解能力（M5） | provider 适配面 |
| Studio 授权界面 | 写 `.film/consents.json` | 需与 SPEC-023 的计划卡共用入口 |
| `packages/openfilm/manual/breakdown/SKILL.md` | 改写 SKILL.md:8 的规则，加引用与用前核对规则 | 与 SPEC-028 同步改 |
| `packages/breakdown/bench/semantic/`（新） | 20 段 bench 与打分脚本 | 需要人工标注 |

### 5.8 兼容与回滚

- 全部是追加。没有 `content` 的旧 `cards.json` 照常读；`find --q` 在没有语义记录时与现在一样只匹配路径，结果多一个 `match: [{field: "path"}]`。
- 回滚：删 `.film/analysis/*/semantic.*/` 和 `.film/cache/semantic-index.json`，再重投影卡片即可，不动源文件和 `film.html`。
- `human` 同意的改动只影响 `vlm.describe`。它是 catalog 里唯一的 `human` 条目，现在又因为 `cap: null` 跑不了，所以没有可运行的旧计划会被破坏。
- 图片：`media()` 继续只收视频和音频。图片的 prompt 已能在 `get my-media` 里搜到（`media-library.mjs:91-103`）。如果 SPEC-026 需要图片进计划，再单独加图片卡。
- media-made 超过 `KEPT_MAX = 5000` 被裁掉的记录，对应源会变成 `stale`，然后掉回 `none`；描述记录不受影响。

## 6. 测试与验收

### 6.1 自动化

- `semantic.made`：fixture `.film/media-made.json` 覆盖 image/video/tts/cutout、`partial: true`、缺 `args.prompt`、记录被改后 paramsHash 变化。断言置信度与 `stale`。
- `semantic.speech`：TTS 配对的 `.vtt` 为 `exact`，无配对为 `hypothesis`；cue 边界原样进 `cues`；`.vtt` 改动后 paramsHash 变化。
- `semantic-search.mjs`：英文词干、全角半角折叠、中文二元组；"海边日落"能命中 prompt "傍晚的海边，太阳落下"中的"海边"；同分时按路径排序；结果在两次运行间一致。
- `find --q`：无语义记录时与旧实现结果相同（回归）；有记录时 `match` 形状和 `verify` 规则正确。
- `describe`：sheet 发出与写回；五个错误码各一个用例；`frames` 不在 sheet 内时拒收；schema 词表外值进 `warnings`。
- 同意：`human` 计划传 `--confirm` 得 `needs-human`；有有效授权时跑通；授权过期、超出 `maxUsd`、provider 不符时拒绝；`confirm` 计划行为不变。
- `validity.mjs`：`content-search` 接受 `hypothesis`；`search` 仍拒绝 `hypothesis`。
- 命令：`node --test packages/breakdown/src/caps/semantic/*.test.mjs packages/openfilm/src/semantic-search.test.mjs packages/openfilm/src/breakdown-cli.test.mjs`，加上 `pnpm typecheck`、`pnpm check:docs`。

### 6.2 Bench（M4）

沿用 RES-012 §5 的 20 段分层：已用视频 6、未用视频 6、图片 3、音频 3、故障样本 2。人工标注场景、主体、动作、景别、运镜和台词。生成记录不参与模型打分，只单独统计 prompt 与画面的一致率。图片样本只用来测 VLM 准确度，不进卡片。

| 指标 | 门槛 |
| --- | --- |
| 场景 top-1 | ≥85% |
| 主体 / 动作 | ≥80% |
| 运镜 | ≥70% |
| ASR CER | ≤20% |
| 句边界 ±1.5 s | ≥80% |
| 编造标签 | ≤5% |
| 可用性判断 κ | ≥0.6 |
| 重复运行 | 输出一致（本地模型固定种子和温度） |
| 全库耗时 | 本地 VLM GPU ≤40 分钟 |

某个 runner（agent-look 按模型 id 分别算，本地 VLM 按模型与版本算）全部达标，它的输出才允许封顶到 `estimated`。结果写到 `packages/breakdown/bench/semantic/results/`，门槛判断写进 catalog 的 `confidenceCap`。

### 6.3 手工冒烟

- [ ] 新项目：`get` 生成 3 段视频，`breakdown` 后 `find --q` 用 prompt 词能搜到。
- [ ] 带配音项目：按台词搜，命中区间与 Studio 字幕一致。
- [ ] 副驾驶：agent 对入围素材 `describe`，卡片内容栏出现描述并标"待核"。
- [ ] 全自动：没有授权时云端 VLM 计划记 `refused`，agent 改走路径 A，不卡住。
- [ ] harness 模型不读图时，`describe` 返回 `no-vision-model`。
- [ ] 删除 `semantic.*` 目录后卡片回到旧样子。

## 7. 里程碑

每个里程碑一个 PR，按顺序合入：

- **M1 生成记录入卡**：`semantic.made` cap、`content` 字段与投影、`find --q` 搜 prompt（先沿用子串匹配加 prompt 字段）、`match` 形状。
- **M2 台词入卡与 BM25**：`semantic.speech` cap、`semantic-search.mjs`（BM25 + CJK 二元组）、`--in` 与 `--min` 参数、`content-search` 动作。
- **M3 agent 描述**：`semantic-content/0` schema、`describe` 发 sheet 与写回、`.film/describe-sheets.json`、五个错误码、`no-vision-model`。
- **M4 Bench**：`packages/breakdown/bench/semantic/` 标注格式、打分脚本、20 段结果，以及按结果设定 `confidenceCap` 的流程。
- **M5 VLM provider 与主机同意**：`frame.vlm` provider 接口、本地适配（选型按 M4 结果）、云端能力位、`vlm.describe` 改挂 `semantic.describe`、`human` 同意改由 `.film/consents.json` 判定、Studio 授权入口。
- **M6 skill 规则**：改写 `manual/breakdown/SKILL.md:8`，加"引用 `evidenceId`""`verify: true` 先 `look`""描述不等于评价"三条；与 SPEC-028 一起合入。

M1–M3 不依赖 M4；M5 的本地模型选型依赖 M4，云端适配只依赖 D-2 的决定。

## 待决策

### D-1 画面描述由谁跑

- 问题：没有生成记录和台词的素材（RES-012 中 89/113 没有编辑描述）靠什么得到画面描述。
- 选项：A. 只用 agent 自己看（路径 A）；B. 只接云端 VLM provider；C. 只内置本地模型；D. 先做路径 A，同时定好统一的 `frame.vlm` 接口，bench 之后再接本地实现，云端作为可选适配。
- 推荐：D。
- 影响：A 零依赖，但每张 sheet 占一轮对话，覆盖面受轮次预算限制；B 要上传源帧并花钱；C 要下载数 GB 模型，CPU 机器全库要 1–3.5 小时；D 让 M3 不等模型选型，M5 再决定装哪个。
- 默认：D。M3 只交付路径 A。

### D-2 源帧能否上传到云端 VLM

- 问题：配置了带图像理解能力的云端 provider 后，帧是否可以发出去，由谁批准。
- 选项：A. 默认关闭，人在 Studio 给项目级授权（可设上限和期限）；B. 配了 provider 就视为同意；C. 每个计划都要人批准，没有项目级授权。
- 推荐：A，且全自动模式下 agent 不能自己给授权。
- 影响：A 让全自动模式在人事先授权后不用停；B 最省事，但用户可能为别的用途配了 provider，帧会在不知情时外发；C 最严，但全自动模式下云端 VLM 实际不可用，只能走路径 A。
- 默认：A。

### D-3 检索方式

- 问题：`find --q` 用关键词还是向量。
- 选项：A. 本地 BM25 + CJK 二元组；B. 本地 multilingual-e5-small 嵌入（要下载模型，客户端目前没有）；C. 调 openfilm.dev 检索服务（要把描述和台词文本发出去）。
- 推荐：先 A；只有 bench 显示关键词召回不够时才考虑向量，而且优先 B。
- 影响：A 结果确定、零依赖，但同义说法（如"日落"与"黄昏"）召回差；B 增加安装体积和首次下载；C 把项目内容发到外部服务，与上游只发查询词的做法不同。
- 默认：A。

## 开放问题

| 问题 | 影响 | 怎么量 |
| --- | --- | --- |
| 本地 VLM 在这批素材上的实际准确率 | 决定能否封顶到 `estimated`，以及 D-1 的本地实现选哪个 | M4 bench |
| Qwen3-VL / MiniCPM-V 的本地运行时（GGUF 或其他格式）是否能随桌面端分发 | M5 本地适配的可行性与安装体积 | M5 前做一次打包试验 |
| agent 自看图的描述质量和每张 sheet 的轮次成本 | 全自动模式下路径 A 的覆盖上限 | M4 中按 harness 模型分别跑 |
| BM25 + 二元组在中文查询上的召回 | 是否触发 D-3 的向量方案 | M4 中加 30 条查询的召回测试 |
| 用户配置的 harness 模型是否真的读图 | `no-vision-model` 的出现频率 | M3 上线后统计 `describe` 错误码 |
| 113 条源上 `find --q` 现算的耗时 | 是否需要 `.film/cache/semantic-index.json` | M2 在 RES-012 的样本项目上计时 |
| 生成素材中有 media-made 记录的比例 | M1 能覆盖多少素材 | M1 后统计 `content.sources` |

## 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-12-10 | 初稿 | R-527 |
