---
id: SPEC-019
type: spec
status: 已实现
implementation: 已实现（M1–M2；M3 顺延）
date: 2026-11-27
related: [SPEC-005, SPEC-010, SPEC-011, SPEC-013, SPEC-014, SPEC-015, SPEC-017, SPEC-018, RES-011, RES-012, RES-019, R-503, R-511, R-512, R-514, R-515, R-519, R-520, R-521]
---

# 素材范围与派生资产设计

> 日期：2026-11-27
> 基线：`dev` 3b2d3a2 + `feat/R-511-rea-capability-transfer`（SPEC-017/018 落地于 7420458）；本文所有实现引用以该分支为准。
> 范围：设计。本文不直接改代码；实现落在 `feat/R-511-rea-capability-transfer` 上，与 SPEC-016/017/018 一起作为机械层大版本发布。
> 关联：证据模型 [SPEC-013]、有效性门 [SPEC-017]、完整卡增强 [SPEC-018]、素材卡 UI [SPEC-014]；成片流总图见 `docs/superpowers/research/2026-11-27-film-workflow-graph.zh-CN.md`（RES-020）。
> **实现进展（2026-12-04 回填）**：M1–M2 已随 R-511 合入 `dev`；changeset 为 `openfilm` minor（0.4.0 → 0.5.0），但当前版本仍是 `0.4.0-custom.1`，尚未发版。已实现：`range-ref/0`/`range-proposal/0`/`derived-asset/0`/`derived-index/0` schema 与 `normalizeRange`/`derivationKey`/`derivedId`；`range.boundary`/`range.loudness`/`range.speech`/`range.shots` cap；`probe --cap … --range t0:t1`（含区间缓存与 `cached`/`target`）；`ranges`/`propose`/`confirm`/`reject`/`derive`（`--list/--show/--rm/--gc`）；`.film/proposals.json`、`.film/derived.json`、`assets/derived/`；`byRange` 使用统计与卡摘要 `ranges{confirmed,used,proposed,derived}`。顺延：M3 Studio 面、`copy` 容器级精切、B 类配方、6 个 `look` 警告全量接入（见实施计划 §4）。
> **实现进展（2026-12-10 回填）**：RES-022 实测的 P0/P1 偏差已在 `fix/R-519-range-review-fixes` 修正：临时文件保留最终扩展名；默认 `visually-lossless`，`copy` 只在关键帧对齐且写后校验通过时使用（否则回退并记 `copy-fallback`）；`mode` 进入 `recipe.params` 与 `derivationKey`；代次从 1 起，只有 >2 需要 `--allow-generation`；`derive` 按源 fps 对齐并记录 `frames/deltaMs`；GC 默认 30 天、保留父级、只把 confirmed/materialized 提案算引用；A 类派生必须有已确认提案或 `--used`，并校验源与区间；`look` 接入 6 个区间警告；`confidenceCap` 改为"强于上限即拒绝"。§5.5 与 §15 已同步。

## 0. 结论

1. **默认不是"剪出文件"，而是"给区间建证据"。** 一条素材的可用部分首先是 `RangeRef`：`source sha256 + [t0, t1)`。它不产生新文件，`film.html` 用 `#t=in,out` 直接引用，机械层只跑区间相关的 cap。
2. **物理剪切是按需物化，不是仓库整理。** 只有当区间要跨项目复用、要作为生成输入、或已进入定稿时，才 `derive` 出一个有配方、有父级、有代次的派生资产。
3. **原件永远不改。** 不覆盖、不原地裁、不删除；派生件落在 `assets/derived/`，源文件 sha256 不变。
4. **LLM 只提案，工具才执行。** LLM 输出 `{source, t0, t1, claim, because, evidenceIds, confidence}`；边界校验、编码、建卡、入索引都由确定性工具完成。
5. **物化要过门。** 技术边界 `exact` + 反证为空才可自动；语义判断、付费/稀有/生成来源、任何内容修改，都要人工确认或明确披露。
6. **现有机制已有一半。** `film.html` 的 `#t=`、证据 schema 的 `target.type='range'`、Studio `clip-tools` 的 `trim` 都在。缺的是：range 卡片、`probe --range`、区间使用统计、派生血统、去重与回收。
7. **不新增"素材来源"概念。** 区间证据仍是某个源 `EvidenceSet` 里的记录；派生件才是新源，且必须带 `derivedFrom`。

## 1. 问题、目标与非目标

### 1.1 现象

LLM 看完素材说"这条只有 3.2–6.8 秒能用"时，今天只有两个选择：

- 在 `film.html` 里写 `#t=3.2,6.8`：能用，但索引不知道；`find`、覆盖率、`used` 都仍按整条素材算。
- 让 Studio 的 `clip-tools trim` 切一个文件：得到 `assets/<clip>-trim.mp4`，但它是 Studio HTTP 的一次性工具——没有父级、没有配方、没有重跑机械层、没有进 `cards.json`。

两种做法之间缺一层：**区间作为可查询、可复用、可追溯的对象**。

### 1.2 目标

| # | 目标 | 验收指向 |
| --- | --- | --- |
| G1 | 区间可查询：`ranges` 返回可用窗口、理由、置信度、证据 id | §13 A1 |
| G2 | 区间可分析：`probe --range` 只跑区间相关 cap，缓存键含区间 | A2 |
| G3 | 区间可统计：`used`、覆盖率、`find --used` 能落到区间 | A7 |
| G4 | 区间可按需物化：`derive` 幂等、有血统、有代次 | A3–A5 |
| G5 | 边界可校验：切在淡入淡出/语音中段/镜头中段要报警 | A6 |
| G6 | 派生可回收：未被引用且过期的派生件可安全清理 | A8 |

### 1.3 非目标

- 不做原地修改、覆盖源文件、删除源素材。
- 不做内容生成式修改（去物体、生成式延展、换脸）——v1 只做 A 类裁剪与有限 B 类归一。
- 不做"LLM 自动剪完整片"；物化必须过门。
- 不在 v1 做跨项目全局内容寻址仓库；先项目内 `assets/derived/`。
- 不替代 SPEC-018 的 `enrich`：range cap 是可选增强项，不是另一套增强协议。

## 2. 现状与证据

| 已有 | 位置 | 缺 |
| --- | --- | --- |
| 非破坏范围剪辑 `src="a.mp4#t=2,6"`，不重编码 | `packages/openfilm/src/film-doc.mjs` | `look` 不校验边界安全 |
| 证据 target 已含 `range` + `t0/t1` | `packages/breakdown/src/schema/evidence.mjs` | 没有 range cap、range 缓存键、range 查询 |
| 物理切出 `trim`：`assets/<clip>-trim.mp4`，H.264 CRF18 + AAC，不覆盖 | `studio/server/clip-tools.mjs` | 只在 Studio HTTP；无血统、无重跑、无索引、无去重 |
| 生成素材血统 `.film/media-made.json` | `studio/server/media-made.mjs` | 裁剪/转码没有 `derivedFrom`/`recipe`/`generation` |
| 使用统计 `projectUsage` 按 path 计数 | `src/workspace.mjs` | 不记 `(path, t0, t1)` |
| 卡片按源 sha 建；冷分析 5.518 s/min | `packages/breakdown`、RES-010 | 区间全量建卡成本不可接受；卡片无区间摘要 |

关键测量（转引，不新增）：冷分析 5.518 s/min；色彩卡 ΔE mean 1.193；ASR docCER 32–34%；0/113 语义覆盖；R-511 的转场类型不可用、构图/叠层误报。结论：**区间层不能依赖全量重分析，也不能依赖当前不可靠的语义标签自动物化。**

## 3. 术语与不变量

| 术语 | 定义 |
| --- | --- |
| source | 一条不可变的源文件，身份是 sha256 |
| range | 源上的半开区间 `[t0, t1)`，归一化到帧与毫秒 |
| usable window | 带 claim、置信度与证据的一个 range |
| proposal | LLM 或人提出的 range，尚未确认 |
| recipe | 确定性变换配方：`trim@1`、`normalize-loudness@1` 等 |
| derived asset | 由 source + range + recipe 产出的新文件，有血统与代次 |
| generation | 派生深度；源为 0，直接派生为 1 |
| transform class | A 时间裁剪 / B 技术归一 / C 内容修改 |

不变量：

1. 源文件字节不变；源 sha256 是身份。
2. 任何派生件必须有 `derivedFrom`、`recipe`、`generation`；缺一即非法。
3. 同一 `(parent sha256, t0, t1, recipe, params)` 只有一个派生件（幂等）。
4. 证据的粒度与 claim 的粒度一致：说"这一段可用"，证据 target 必须是 range。
5. 物化不删除、不覆盖；回收只回收未被引用的派生件。
6. 派生件继承源的许可与署名，不得剥离。

## 4. 数据模型

### 4.1 RangeRef

```json
{
  "schema": "range-ref/0",
  "source": { "sha256": "…64 hex…", "path": "media/a.mp4", "duration": 12.5 },
  "t0": 3.2,
  "t1": 6.8,
  "frames": { "t0": 96, "t1": 204, "fps": 30, "deltaMs": 0 },
  "boundary": {
    "mode": "frame",
    "confidence": "exact",
    "warnings": []
  }
}
```

规则：

- 区间半开 `[t0, t1)`；`t1 > t0`；证据最小 1 帧，物化最小 0.1 s。
- 归一化到毫秒（`Math.round(x*1000)`），再对齐到帧；`deltaMs` 记录对齐偏移。
- `boundary.mode`：`frame`（任意帧）、`keyframe`（流复制可用）、`shot`（镜头边界）、`audio-zero`（音频过零/静音）。
- `boundary.confidence`：`exact` 仅当边界由确定性测量给出且无竞争解释；否则 `estimated`。
- `t1` 必须显式给出；不支持"到结尾"的隐式区间，避免源变化后语义漂移。

### 4.2 区间证据

不新建 store。区间证据是源 `EvidenceSet` 内的记录：

```json
{
  "evidenceId": "boundary-<sha12>-<t0ms>-<t1ms>",
  "cap": "range.boundary",
  "target": { "type": "range", "t0": 3.2, "t1": 6.8 },
  "paramsHash": "…",
  "method": { "id": "range.boundary", "version": 1 },
  "confidence": "exact",
  "m": { "frameAligned": true, "startBlack": false, "endBlack": false, "startFade": 0.0, "endFade": 0.0 },
  "warnings": []
}
```

新增 cap（v1）：

| cap | 类型 | 说明 | 预算 |
| --- | --- | --- | --- |
| `range.boundary` | m | 帧对齐、首尾黑/冻/淡、音频切点、镜头交叉 | S |
| `range.loudness` | m | 区间 LUFS/true peak/LRA | S |
| `range.speech` | md | 区间 VAD/语音占比；无模型时 `unsupported` | S/M |
| `range.shots` | m | 与区间相交的镜头边界（复用 shots v2） | S/M |
| `range.proposal` | l | LLM/人提案的 claim 与理由 | S |

### 4.3 派生资产

```json
{
  "schema": "derived-asset/0",
  "id": "drv_4f2a9c1d7e0b3a56",
  "path": "assets/derived/promo-3.200-6.800-trim-4f2a9c1d.mp4",
  "sha256": "…",
  "bytes": 1843200,
  "derivedFrom": {
    "sha256": "…",
    "path": "media/promo.mp4",
    "range": { "t0": 3.2, "t1": 6.8 }
  },
  "recipe": {
    "id": "trim",
    "version": 1,
    "class": "A",
    "params": { "mode": "visually-lossless", "audio": "aac-192k", "fps": "source" },
    "paramsHash": "…"
  },
  "generation": 1,
  "createdBy": { "kind": "llm|human|tool", "id": "…" },
  "evidenceIds": ["boundary-…"],
  "license": { "inherits": true, "notes": "parent's terms" },
  "synthetic": false,
  "createdAt": "2026-11-27T12:00:00.000Z"
}
```

身份：

```
derivationKey = sha256( parentSha256 + "\0" + ms(t0) + "\0" + ms(t1) + "\0"
                     + recipe.id + "@" + recipe.version + "\0" + canonicalJson(params) )
derivedId     = "drv_" + derivationKey.slice(0, 16)
```

- 身份基于配方，不基于输出字节；编码器版本变化不会产生"新资产"，只会让 `sha256` 变而 id 不变。
- 同 key 已存在：直接返回已有条目，`cached: true`，不重新编码。
- `generation = parent.generation + 1`；v1 上限 2（源 → 一次派生 → 二次派生），超过需 `--allow-generation` 并报警。
- `synthetic`: A/B 类为 `false`；C 类为 `true`，v1 不实现。

### 4.4 提案

```json
{
  "schema": "range-proposal/0",
  "id": "prop_01j…",
  "source": { "sha256": "…", "path": "media/promo.mp4" },
  "range": { "t0": 3.2, "t1": 6.8 },
  "claim": "usable",
  "confidence": "estimated",
  "because": "product visible throughout; no watermark",
  "evidenceIds": ["ocr-…", "vlm-…"],
  "competing": ["has-watermark at 5.1–5.4"],
  "createdBy": "llm",
  "createdAt": "…"
}
```

- 提案是不可变证据（`cap: range.proposal`，`l` 载荷）；状态在 `.film/proposals.json` 读模型里：`proposed|confirmed|rejected|materialized|stale`。
- 读模型丢失时从证据重建，全部回到 `proposed`，不伪造决定。
- `competing` 必须保留：这正是 SPEC-017 的竞争解释，不允许只留结论。

### 4.5 文件布局

```
.film/
  cards.json                 # 源卡片摘要，新增可选 ranges
  proposals.json             # 提案状态读模型（range-proposal-index/0）
  derived.json               # 派生索引与血统（derived-index/0）
  analysis/
    <sha256>/…               # 证据 store，区间记录在内
assets/
  derived/
    <stem>-<t0>-<t1>-<recipe>-<id8>.<ext>
```

## 5. CLI 与 JSON 契约

### 5.1 约定

- 复用 `openfilm breakdown` 与 `openfilm.breakdown/0` 信封；`--json` 时 stdout 只有一个 JSON 对象。
- 退出码：`0` 成功；`1` 失败（含 `unsupported`）；`2` 用法错误或需要确认（`needs-confirmation`）。
- 所有列表稳定排序：按 `t0`，再按 `id`。
- 所有写操作走 `withAnalysisLock`；失败不留半成品。

### 5.2 `ranges`

```
openfilm breakdown ranges <path> [--used] [--claimed <claim>] [--include-proposed] [--limit N] [--json]
```

```json
{
  "schema": "openfilm.breakdown/0",
  "ok": true,
  "command": "ranges",
  "media": { "path": "media/promo.mp4", "sha256": "…", "duration": 12.5 },
  "ranges": [
    {
      "t0": 3.2, "t1": 6.8,
      "claim": "usable",
      "confidence": "exact",
      "boundary": "frame",
      "evidenceIds": ["boundary-…", "range.loudness-…"],
      "warnings": []
    }
  ],
  "proposals": [],
  "derived": [],
  "next": ["openfilm breakdown probe media/promo.mp4 --cap range.boundary --range 3.2:6.8"]
}
```

文本输出每行：`3.200–6.800  usable  exact  frame  used 2`。

### 5.3 `probe --range`

```
openfilm breakdown probe <path> --cap <id> --range <t0:t1> [--budget S|M|L|XL] [--json]
```

- `--range` 与整片 probe 互斥；`--cap` 为 R-511 的通用机制。
- 证据 target 写 `{type:'range', t0, t1}`；缓存键增加 `rangeKey`。
- `range.proposal` 不经 probe，走 `propose`。

### 5.4 `propose / confirm / reject`

```
openfilm breakdown propose <path> --from 3.2 --to 6.8 --claim usable --because "…" \
  [--evidence <id>]… [--confidence hypothesis|estimated] [--json]
openfilm breakdown confirm <proposalId> [--json]
openfilm breakdown reject <proposalId> [--because "…"] [--json]
```

- 提案不物化、不建卡；只写证据与状态。
- `confirm` 不等于 `derive`；确认只表示"这个区间值得进一步分析/使用"。

### 5.5 `derive`

```
openfilm breakdown derive <path> --from 3.2 --to 6.8 --recipe trim \
  [--mode copy|visually-lossless|generation|pcm] [--confirm] [--allow-generation] \
  [--proposal <id> | --used] [--json]
openfilm breakdown derive --list [--json]
openfilm breakdown derive --show <id> [--json]
openfilm breakdown derive --rm <id> [--keep-file] [--json]
openfilm breakdown derive --gc [--dry-run] [--days 30] [--json]
```

- 已有同 `derivationKey` 条目时返回 `cached: true`（退出码 0），不写第二个文件；它不占用 `code`。
- A 类配方需 `--proposal <id>`（提案须为 confirmed/materialized，且源 sha 与区间一致）或 `--used`（film.html 已在使用该 `#t=`）；两者都没有时返回 `needs-confirmation`（退出码 2）。

成功信封：

```json
{
  "schema": "openfilm.breakdown/0",
  "ok": true,
  "command": "derive",
  "cached": false,
  "derived": { "id": "drv_…", "path": "assets/derived/…", "sha256": "…", "generation": 1 },
  "card": { "state": "done", "costMs": 912 },
  "warnings": []
}
```

错误码（`code` 字段）：

| code | 含义 | 退出码 |
| --- | --- | --- |
| `invalid-range` | 越界、倒置、过短 | 1 |
| `range-too-short` | 小于 0.1 s | 1 |
| `invalid-mode` | 不是 `copy`/`visually-lossless`/`generation`/`pcm`（或旧名 `exact`）；`pcm` 只属于 `trim-audio` | 1 |
| `source-changed` | sha 与提案时不一致 | 1 |
| `needs-confirmation` | 料源/配方需要人工确认，或 A 类缺 `--proposal`/`--used` | 2 |
| `recipe-unsupported` | 未知配方或参数 | 1 |
| `generation-limit` | 超过代次上限 | 1 |
| `ffmpeg-missing` | 环境缺 ffmpeg | 1 |
| `ffmpeg-failed` | ffmpeg 失败或产出空文件 | 1 |
| `in-use` | `--rm` 的目标仍被 film、已确认提案或另一派生件引用 | 1 |
| `proposal-not-confirmed` | `--proposal` 的提案不是 confirmed/materialized | 1 |
| `proposal-source-mismatch` | 提案的源与当前素材不一致 | 1 |
| `proposal-range-mismatch` | 提案的区间与实际派生区间不一致 | 1 |
| `range-not-used` | `--used` 但 film.html 没有使用该区间 | 1 |

同 `derivationKey` 已存在时返回 `cached: true` 而不报错；旧码 `already-exists` 不再发出。

### 5.6 `look` 警告

新增警告码，只在区间被 `film.html` 使用时触发：

| code | 触发 |
| --- | --- |
| `range-boundary-unsafe` | 已存 `range.boundary` 证据含 `cuts-shot`、淡入淡出中段、黑帧、冻帧或 `click-risk` |
| `range-mid-speech` | 已存 `range.speech` 证据的切点落在语音段内部 |
| `range-not-frame-aligned` | 已存 `range.boundary` 证据标记区间未对齐帧，或 `deltaMs≠0` |
| `derived-missing` | film 引用派生件但文件不在（此时不再重复 `missing-media`） |
| `derived-parent-changed` | 派生件记录的父源 sha 与 `cards.json` 当前 sha 不同 |
| `derived-generation-high` | 使用 generation ≥ 2 的派生件 |

警告只读已有证据与索引，不重新解码；film 里的 `#t=` 区间按毫秒与证据的 `target{t0,t1}` 匹配，没有证据的区间不报警。证据通过 `.film/cards.json` 的 path→sha 映射到源的证据目录；`probe` 不改写卡片，所以素材没有当前卡片条目时 `look` 无法匹配，`probe` 会在 `next` 里给出 `breakdown card <path>`。

## 6. 机械层：范围证据与重跑

### 6.1 事实分层

| 事实 | 整片继承 | 区间重跑 | 派生后 |
| --- | --- | --- | --- |
| codec / 分辨率 / fps / SAR / 色彩原色 / 声道 | 是（`exact`） | 否 | 重新 probe |
| duration | 源时长 | 区间长度 | 新时长 |
| 响度 / true peak / LRA | 否 | 是（`range.loudness`） | 重新测 |
| VAD / 语音 / 音乐占比 | 否 | 是（`range.speech`） | 重新测 |
| 镜头 | 否 | 相交边界（`range.shots`） | 重新测 |
| 色彩统计 / 运动 / OCR / 构图 | 否 | 区间内重采样 | 重新测 |
| 语义标签 | 否 | 区间内标注 | 继承但降为 `estimated` |
| 解码完整性 | 是 | 否 | 重新测 |
| sha256 | 源 | 不变 | 新 |

### 6.2 缓存键

```
cacheKey = sha256 × rangeKey × cap × paramsHash × inputFingerprint
rangeKey = "full" | `${ms(t0)}-${ms(t1)}`
```

- 源 sha 或 mtime/size 变 → 该源所有 range 证据 `stale`。
- 同源同区间同 cap 同参数 → 命中；`probe` 返回 `cached: true`。
- 区间证据不写回整卡；`cards.json` 只存 `ranges` 摘要（确认/使用/候选计数）。

### 6.3 边界校验

`range.boundary` 的确定性步骤：

1. 把 `t0/t1` 对齐到最近帧，记录 `deltaMs`；超过半帧报 `range-not-frame-aligned`。
2. 解码首尾各 0.5 s：黑帧、冻帧、模糊、曝光异常。
3. 检测淡入淡出：首尾亮度斜坡；切在斜坡中段报 `starts-in-fade` / `ends-in-fade`。
4. 音频：VAD 语音段与切点相交报 `ends-mid-speech` / `starts-mid-speech`；切点不在过零/静音附近报 `click-risk`。
5. 镜头：`t0/t1` 落在镜头内部报 `cuts-shot`（不是错误，但影响"从干净边界开始"的 claim）。
6. 输出 `confidence: exact` 仅当所有检查完成且无 `unsupported`；任何模型缺失都降为 `estimated`。

### 6.4 成本目标

- `ranges` 读已存证据：warm < 200 ms。
- `range.boundary`：单区间目标 < 300 ms（只解码边界窗口）。
- `range.loudness`：10 s 区间目标 < 200 ms。
- 不允许为了一个区间重跑整卡；`--full` 需显式请求，且走预算门。

## 7. 派生：配方、编码与血统

### 7.1 配方注册表（v1）

| recipe | class | 说明 | 默认模式 |
| --- | --- | --- | --- |
| `trim` | A | 视频区间；保留音轨 | `visually-lossless` |
| `trim-audio` | A | 仅音频区间，输出 WAV/MP3 | `pcm` |
| `normalize-loudness` | B | 区间响度归一到目标 LUFS | `visually-lossless` + 音频重编码 |
| `crop` | B | 固定比例裁切（复用 clip-tools 语义） | `visually-lossless` |

v1 不实现：稳定、降噪、去物体、生成式延展、换脸、字幕擦除。

### 7.2 编码策略

| 模式 | 何时 | 视频 | 音频 |
| --- | --- | --- | --- |
| `copy` | 边界经校验落在关键帧/音频包边界，且无滤镜 | `-c:v copy` | `-c:a copy` |
| `visually-lossless` | 默认 | libx264 CRF 14、preset medium、保留位深/SAR | AAC 192k 或 PCM（分析用） |
| `generation` | 作为生成模型输入 | libx264 CRF 18、veryfast（与 clip-tools 对齐） | AAC 192k |
| `pcm` | 仅音频分析 | — | pcm_s16le WAV |

- 默认不流复制：`copy` 只在边界与容器都验证通过时使用，否则静默回退到 `visually-lossless` 并写 `warnings: ["copy-fallback"]`。
- 切点音频加 5–10 ms 淡入淡出，防爆音；视频不加淡，除非 recipe 明确。
- 确定性：`-map_metadata -1`、`-fflags +bitexact`、`-flags +bitexact`；记录 ffmpeg 版本到 `derived.json`。

### 7.3 血统与代次

- `derivedFrom` 指向父源的 sha/path/range；父源可以是另一个派生件。
- `generation` 上限 2；超过需 `--allow-generation`，并在 `look`/`status` 报警。
- 父源 sha 变化：派生件仍可播放，但 `lineage.parentChanged = true`；`status` 与 `look` 警告。
- 删除派生件不触碰父源；删除父源不影响已生成的派生文件，但血统断链要显式标记。

### 7.4 幂等与并发

- 先查 `derived.json` 的 `derivationKey`；命中直接返回。
- 未命中：编码到 `assets/derived/.tmp-<key>.part`，成功后原子 rename；再取分析锁写索引与卡片。
- 两个进程同时 derive 同 key：一个成功，另一个在锁内看到已有条目并返回 `cached: true`。
- 编码失败：删临时文件，不写索引，不建卡。

## 8. 提案、门与变换分级

### 8.1 状态机

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> confirmed: confirm
  proposed --> rejected: reject
  confirmed --> materialized: derive
  confirmed --> stale: source changed
  materialized --> stale: source changed
  stale --> confirmed: re-probe
  rejected --> [*]
```

### 8.2 门矩阵

| 动作 | 证据要求 | 门 |
| --- | --- | --- |
| `propose` | 任意 | 无；只写提案 |
| `probe --range` S/M | 任意 | 分析预算门 |
| `probe --range` L/XL | 任意 | 显式确认 |
| `derive` A 类 | `range.boundary=exact` 且无 `competing` 阻断 | 已用/已确认；付费/稀有/生成源需人工确认 |
| `derive` B 类 | `exact` + provider 证据 | 总是人工确认 |
| `derive` C 类 | — | v1 不做 |

### 8.3 "可用"的 claim 词表

| claim | 需要的证据 | 说明 |
| --- | --- | --- |
| `usable` | boundary exact + 无阻断 label | 复合 claim；缺语义证据时只能 `estimated` |
| `contains-subject` | VLM/检测 provider | 无 provider 则 `unsupported` |
| `has-watermark` / `has-logo` | OCR/检测 provider | 阻断 `usable` 的自动物化 |
| `contains-speech` / `silent` | VAD | 用于切点校验 |
| `clean-edges` | boundary | 首尾不落在淡/黑/语音中段 |
| `stable` / `shaky` | motion | 选片参考 |

- `usable` 不允许只由 LLM 文本判断给出 `exact`；最高 `estimated`，除非所有子证据都是 `exact`。
- 提案必须保留 `competing`；如果竞争解释未被解决，只能 `confirmed`，不能自动 `materialized`。

### 8.4 与 SPEC-017 的关系

- `unsupported` 的 cap 不参与 `usable` 的自动判定。
- `model`/`hypothesis` 可以提案，不能单独触发物化。
- 物化是"新增字节"，不是"破坏性编辑"，因此不触发破坏性门；但付费/稀有来源与 B/C 类仍有人工门。

## 9. 索引、使用统计与回收

### 9.1 `cards.json`

源条目新增可选字段：

```json
"ranges": {
  "confirmed": [{ "t0": 3.2, "t1": 6.8, "claim": "usable", "confidence": "exact" }],
  "used": [{ "t0": 3.2, "t1": 6.8 }],
  "proposed": 2,
  "derived": ["drv_…"]
}
```

派生件作为新源进入 `cards.json`：`origin: "derived"`、`derivedFrom`、`generation`。

### 9.2 使用统计

`projectUsage` 返回：

```json
{
  "clips": [{ "id": "c1", "path": "media/a.mp4", "t0": 3.2, "t1": 6.8 }],
  "byPath": { "media/a.mp4": 2 },
  "byRange": { "media/a.mp4#3200-6800": 1 }
}
```

- `byPath` 保留，兼容旧调用；`byRange` 是新增。
- 无 `#t=` 的 clip 记为整片 `0..duration`；duration 未知时记 `full`。
- `ranges --used`、覆盖率、`find --used` 都读 `byRange`。

### 9.3 回收

- 可回收条件：未被任何 `film.html` 引用、未被任何 confirmed/materialized 提案引用、不是其他派生件的父级、`createdAt` 超过 `gcDays`（默认 30）。
- `derive --gc --dry-run` 只列；`--gc` 删除文件与索引条目。
- `--rm <id>` 在引用存在时拒绝；`--force` 需显式，仍然只删派生件，不碰源。
- 源素材永不自动删除。

## 10. Studio / HTTP 面（第二阶段）

- `GET /api/projects/:id/ranges?path=…`：读区间。
- `POST /api/projects/:id/ranges`：propose/confirm/reject。
- `POST /api/projects/:id/derive`：物化，复用同一实现。
- `GET /api/projects/:id/derived`：列表与血统。
- UI：卡片上的区间条、`usable 3.2–6.8s` 徽标、证据抽屉、"物化"按钮、代次/来源标记。
- `clip-tools` 的 `trim` 改为调用 `derive` 的内部函数，避免两份裁剪语义漂移；`clip-tools` 的 HTTP 契约保持不变。

## 11. 兼容、迁移与实现地图

### 11.1 兼容

- 现有卡片与 `EvidenceSet` 不变；区间字段可选。
- `cards.json` 未知字段保留；`ranges` 缺失视为未分析。
- `media-made.json` 不变；生成素材被裁剪时，派生件通过 `derivedFrom` 指向它。
- 既有 `assets/*-trim*.mp4` 不自动收养：血统未知，标 `lineage: "unknown"`，只在 `status` 提示一次。
- schema 版本：`range-ref/0`、`range-proposal/0`、`derived-asset/0`、`derived-index/0`；不兼容变更升版本，不原地改。

### 11.2 实现地图

| 层 | 文件 | 工作 |
| --- | --- | --- |
| schema | `packages/breakdown/src/schema/range.mjs` | RangeRef、proposal、derived 校验 |
| caps | `packages/breakdown/src/caps/video/range-boundary.mjs`、`caps/audio/range-loudness.mjs`、`caps/audio/range-speech.mjs` | 区间 cap |
| engine | `packages/breakdown/src/engine.mjs` | 缓存键加 `rangeKey`；target 透传 |
| host | `packages/openfilm/src/breakdown-host.mjs` | `probe(id, {source, range})`、`recordsOf` 不破坏 |
| CLI | `packages/openfilm/src/breakdown-cli.mjs` | `ranges`、`propose`、`confirm`、`reject`、`derive` |
| derive | `packages/openfilm/src/derive.mjs`、`derived-store.mjs`、`recipes/*.mjs` | 编码、索引、血统、GC |
| usage | `packages/openfilm/src/workspace.mjs` | `byRange` |
| look | `packages/openfilm/src/look-json.mjs` | 6 个新警告 |
| cards | `packages/openfilm/src/cards-store.mjs` | `ranges` 摘要 |
| Studio | `studio/server/clip-tools.mjs` | 改为调用 derive 内部函数 |
| vendor | `scripts/sync-breakdown.mjs` | 新 cap 同步 |

## 12. 失败模式与恢复

| 失败 | 行为 | 恢复 |
| --- | --- | --- |
| 源在提案后变化 | `source-changed` | 重新 probe，提案标 `stale` |
| 区间越界/倒置 | `invalid-range` | 报可用范围 |
| 编码中断 | 临时文件删除，无索引 | 重跑同命令 |
| 磁盘满 | 无索引、无卡片 | 清理后重跑 |
| 同 key 并发 | 一个编码，另一个等锁后返回已有 | 无感 |
| ffmpeg 缺失 | `ffmpeg-missing` + 安装提示 | 安装后重跑 |
| 派生件被手动删除 | `derived-missing` | `derive` 同 key 重建 |
| 父源被删 | 派生件仍可播，血统断链 | `status` 警告；可 `--adopt` 改父级（P2） |
| 读模型损坏 | `proposals.json`/`derived.json` 重建或报错 | 从证据/文件扫描重建 |

## 13. 测试与验收

### 13.1 单元

- RangeRef 归一化：毫秒、帧对齐、越界、最小长度。
- 缓存键：同区间命中、不同区间不命中、源变化失效。
- derivationKey：参数顺序无关；同 key 幂等。
- 提案状态机：非法迁移拒绝。
- 代次上限与 `--allow-generation`。
- GC：引用中/未引用/父级/过期。

### 13.2 集成（合成素材）

10 s 视频，3 个镜头，含 0.5 s 黑帧、1 s 淡入、语音段 2–5 s：

1. `propose 3.2–6.8 usable` → 无新文件。
2. `probe --cap range.boundary --range 3.2:6.8` → `exact`，无警告。
3. `derive --from 3.2 --to 6.8 --recipe trim --confirm` → `drv_…`，源 sha 不变。
4. 再跑一次 → `cached: true`，无第二个文件。
5. `ranges --used` 在 film 使用后计数为 1。
6. 切在淡入中段 → `look` 报 `range-boundary-unsafe`。
7. `derive --gc --dry-run` 不动被引用件。

### 13.3 真实语料

`project_wingman`（109.433 s，1080p30）：选 3 个区间，验证 warm 查询 < 200 ms、边界 QC < 300 ms、derive 10 s 1080p < 5 s；不重跑整卡。

### 13.4 验收标准

| # | 标准 |
| --- | --- |
| A1 | `ranges` 不产生新文件，warm < 200 ms |
| A2 | `probe --range` 证据 target 为 range，二次调用命中缓存 |
| A3 | 同 `derivationKey` 返回同一 id/path，无重复文件 |
| A4 | derive 前后源文件 sha256 不变 |
| A5 | 血统可追溯；父源变化标 `parentChanged` |
| A6 | 淡入/语音中段切点触发 `look` 警告 |
| A7 | `byRange` 与 `film.html` 的 `#t=` 一致 |
| A8 | GC 只列/删未被引用且过期的派生件 |
| A9 | B 类需确认；C 类在 v1 明确拒绝 |
| A10 | 相关测试、`pnpm typecheck`、`pnpm check:docs` 全绿 |

**验收状态（2026-12-10）**：A3/A5/A6/A8 由 `fix/R-519-range-review-fixes` 的 `derive.test.mjs` 与 `look-json.test.mjs` 覆盖——同 key 返回缓存、`lineage.parentChanged`、淡入/语音中段 warning、GC 保留父级与已确认提案；A2/A7 为既有测试。A9 的 B/C 类配方仍顺延到 M3。

## 14. 分期与依赖

| 期 | 内容 | 依赖 | 分支建议 |
| --- | --- | --- | --- |
| M1（P0） | RangeRef、range caps、`probe --range`、`ranges`、`byRange`、`look` 警告 | SPEC-013 缓存/store、R-511 `--cap` | `feat/R-519-range-evidence` |
| M2（P1） | 提案、门、`derive`、`derived.json`、索引、GC | M1、SPEC-017 消费门 | `feat/R-520-derived-assets` |
| M3（P2） | Studio API/UI、B 类配方、跨项目仓库 | M2、SPEC-014 UI | `feat/R-521-range-assets-ui` |

## 15. 开放问题

- 区间证据继续放在源 `EvidenceSet`，还是独立 `range-card`？本文选前者；若单源区间数超过阈值（如 64），再考虑独立投影。
- ~~`copy` 模式的默认边界策略：只允许关键帧对齐，还是允许容器级精确切？需要 ffmpeg 实测。~~ **已定（RES-022 §6.3 实测）**：`-c copy` 不能从任意帧起切，容器级精切并不存在；v1 默认 `visually-lossless`，只有起点落在源关键帧（半帧容差）且写后时长校验通过时才用 `copy`，否则回退并记 `copy-fallback`。
- 派生件的 GC 期限与"未引用"判定：~~`film.html` 之外的引用（导出历史、聊天附件）是否算引用？~~ v1 定 30 天（`--days` 可调），只把 film 使用与 confirmed/materialized 提案算引用，并传递保护父级；导出历史/聊天附件在 v1 不算引用，需要保留的派生件应先确认提案或进入 film。
- 跨项目复用：先复制文件，还是引入内容寻址 store？复制会丢共享血统，store 会引入清理与权限问题。
- 语义 range 标签由 VLM 逐区间标注，还是由镜头标签投影？前者贵、后者粒度粗。
- 人剪的边界与 LLM 提案冲突时，是否把人的边界反写成 `exact` 证据？这会污染证据语义，需谨慎。
