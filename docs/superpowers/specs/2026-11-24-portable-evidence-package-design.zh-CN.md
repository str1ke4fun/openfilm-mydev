---
id: SPEC-013
type: spec
status: 已定
implementation: 已实现（M0–M4b；ONNX 模型未测）
date: 2026-11-24
related: [SPEC-010, SPEC-011, SPEC-012, R-511, R-512, R-513, RES-006, RES-007, RES-008]
---

# 可移植证据能力包（Node）：契约、能力库与宿主适配

> **实现进展（2026-12-04 回填）**：M0–M2 已实现并合入 `dev`（schema、能力注册表、色彩迁移、音频 T0/T1 DSP、`materialize`、Directory Store、端口契约与可移植性测试）。M3（Silero ONNX VAD、section/chords/melody、`stems`/`events` 占位）与 M4（`breakdown-host`、CLI、`createAnalysisIndexer`、`.film/analysis/` 索引）仍是后续阶段——注意 M4 的宿主适配后来由 SPEC-014 的 `breakdown-host` 与 CLI 以另一条路径落地，但本文的 `createAnalysisIndexer` / `.film/analysis/` 索引未做。

> **实现进展（2026-12-05 落地 M3 与 M4b）**：音频语义档补齐 `chords`（chroma 模板三和弦）、`melody`（YIN 基频轮廓）与 `stems`/`events` 占位（无模型 → `unsupported` + 明确 warning，不返回空结果）；分析索引以 `createAnalysisIndexer` 落地，宿主 `indexAnalysis()` 在分析锁内重建 `.film/analysis/index.json`，`digest` 只覆盖内容，重建同一证据得到同一摘要。
> - `chords`：`packages/breakdown/src/caps/audio/chords.mjs`，STFT 4096/2048 @8 kHz，65–2000 Hz 折 12 音级，24 个大小三和弦模板余弦相关，5 帧多数平滑；静音帧 `quality:'none'`；输出 `estimated`，全部无音调时带 `no-tonal-content`。
> - `melody`：`caps/audio/melody.mjs`，1024/256 帧、80–1000 Hz、阈值 0.15 加抛物线插值；轮廓未发声处 `f0:0`，voiced 比例 < 0.2 带 `mostly-unvoiced`，中位音高缺失时为 `null`。
> - `stems`/`events`：`caps/audio/stems.mjs`、`events.mjs`，`confidence:'unsupported'` + `stems-model-missing` / `events-model-missing`；描述符 `confidenceCap:'hypothesis'`（当前置信枚举没有 `approximate`）。
> - 索引：`packages/openfilm/src/analysis-index.mjs` 的 `createAnalysisIndexer({ project })` 输出 `analysis-index/0`（每 `<sha>/<cap>` 取最新版本、记录 ID/置信计数/参数哈希/相对文件）；`write` 原子替换、`read` 损坏或缺失返回 `null`；`breakdown-host.mjs` 新增 `indexAnalysis()`。
> - 测试：`chords.test.mjs`（2 例）、`melody.test.mjs`（2 例）、`audio-placeholders.test.mjs`（1 例）、`analysis-index.test.mjs`（1 例）；breakdown 全量 232 例、openfilm 相关 58 例通过。
> 未测：Silero/Demucs/AST 的 ONNX 模型与真实推理（包内不分发模型，没有许可/体积评估）；`chords`/`melody` 只有合成信号基准，没有人工标注准确率；`section`（命名段落）仍缺真值。`vad` 维持注入式 provider 契约。

> 关联：[SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md) 的参考片拆解、[SPEC-011](2026-11-24-audio-evidence-model-design.zh-CN.md) 的音频证据模型、[SPEC-012](2026-11-24-color-evidence-model-design.zh-CN.md) 的色彩证据模型、[RES-006](../research/2026-11-24-audio-as-readable-tree.zh-CN.md) 的音频树、[RES-007](../research/2026-11-24-color-as-readable-tree.zh-CN.md) 的 `openfilm.look` 树、[RES-008](../research/2026-11-24-color-tree-on-real-clips.zh-CN.md) 的真实片段实测；R-511、R-512、R-513。
> 日期：2026-11-24
> 范围：把色彩与音频拆解能力收敛成一个独立的 Node 能力包 `packages/breakdown`——契约、四个接口、能力目录、缓存与两级分辨率、宿主适配、可移植性与扩展性验收、迁移与分阶段任务。
> 不做什么：不新增模型训练；不在本 spec 内改 `film.html` 协议；不把 openfilm 的结构（`.film/`、`film.html`、Studio 插件）带进能力包；不承诺 `stems`/`events` 等重模型能力在第一阶段可用；不做 Studio UI。

## 0. 结论

1. **项目形态未定，能力必须能被“复制走”。** 本仓库是调研与第一个宿主，不是能力的最终容器。因此把产物分成两类：**资产**（契约 + 能力，跨项目有效）与**胶水**（存储、调度、UI、`film.html` 投影，随宿主可弃）。设计只对资产承诺可移植，胶水保持薄、可替换。
2. **独立包 `packages/breakdown`，纯 Node。** 色彩与音频能力、契约、能力注册表、参考 Provider/Evaluator/Store 都在这个包里；它不 import 任何 `@openfilm/*` 内部包、不读 `.film/`、不依赖 `film.html`。openfilm 只作为**第一个 adapter**。
3. **契约先冻结。** evidence / card / look-tree / audio-map / annotation / intent 六个 schema 是唯一硬资产；先有 v0 schema + 一致性测试，再有实现。实现可以重写，schema 的迁移要显式版本化。
4. **能力 = 纯函数 + 描述符注册表。** 每个能力声明 `id / inputs / outputs / cost / confidenceCap / failureModes / deps / run`；新增能力只加文件并注册，不改核心。卡片是能力结果的投影，由 `materialize` 生成，不硬编码能力清单。
5. **四个接口分开变化点**：`FrameProvider`（画面从哪来）、`AudioProvider`/`MediaProbe`（声音从哪来）、`Evaluator`（树怎么求值、怎么编译）、`EvidenceStore`（证据存哪）。换素材来源、换渲染后端、换存储都不改能力代码。
6. **色彩在 Node 上基本是“整理”**：`.dev/color-research/real-tree.mjs` 已是 Node 实现，移植时只把文件命名/IO 换成 provider，并保留 RES-008 的回归基线。
7. **音频在 Node 上要“重写”**：Python 实验里的 `librosa`/`demucs`/`ast` 不进入交付。纯 DSP（STFT/中值滤波/谱通量/自相关/色度）用 JS 实现；模型推理（VAD、Whisper、Demucs、AST）走 ONNX（`onnxruntime-node`）并可选下载；模型缺失时能力标 `unsupported`，不是失败，也不阻塞卡片。
8. **两级分辨率照旧**：卡片是入库型低分辨率投影（S 级、便宜、可后台）；探针按任务触发（M–XL）。能力包只提供幂等的 `materialize(sources, opts)` 与 `card(source)`，**不定义“初始化”**——何时跑、后台不后台是 adapter 的编排。
9. **缓存键宿主无关**：`sha256 × cap × paramsHash × inputFingerprint`。结果不可变；重跑产生新版本，旧版本保留；“修正记录”以 `supersedes` 追加，不改原值。
10. **参考实现是规范的一部分。** 包内必须自带一个 `Evaluator`（规范求值器）和 `ffmpeg` Provider，否则包无法独立测试。宿主注入的求值器必须与规范求值器一致性对比（RES-007 实测两渲染器 mean 0.0456 / max 1.33 ΔE，偏差不得超过阈值）。
11. **可移植性用测试证明，不靠架构图**：包在空目录 `npm i && npm test` 通过；十秒合成素材即可跑通一卡一探针；换 Store/Provider/Evaluator 能力测试仍绿；RES-008 的 ΔE 数字作为跨实现回归基线。
12. **迁移按阶段**：M0 包骨架 + 契约 + 合成基线 → M1 色彩迁移与回归 → M2 音频 T0/T1 DSP → M3 音频 T2 模型 → M4 openfilm adapter 与 CLI。每阶段有退出指标，达不到就停在上一阶段。

## 1. 背景与问题

### 1.1 现状：能力都长在宿主形状上

前两轮调研产出了三份可用的东西，但它们的落点全部绑定了 openfilm：

| 产物 | 现在的形状 | 绑定 |
| --- | --- | --- |
| 色彩拆解算法 | `.dev/color-research/real-tree.mjs`、`lib.mjs` | 读本机固定路径、自带 PNG 解码、输出写在 `.dev/` |
| 音频拆解算法 | `.dev/audio-research/*.py` | Python（librosa/demucs/whisper/AST）、读 `out/*.json` |
| 色彩工作台 | `packages/openfilm/plugins/color/{measure,grade}.mjs` | `film.html`、`filmOf(root)`、`--of-lut` 链、Studio 进程 |
| 后台扫描 | `studio/server/media-index.mjs` | 项目目录、`.film/media.json`、Studio 启动 |

这些实现验证了能力，但没有任何一个能在“换一个项目”时直接搬走。

### 1.2 约束：项目形态未定

用户明确：最终可能不会完整移植 openfilm。因此本设计的目标不是“把能力接进 openfilm”，而是“把能力做成一个能被搬走的库，先用 openfilm 验证”。

### 1.3 设计张力

- 可扩展：新能力不能要求改核心、改 UI、改存储。
- 可移植：换宿主时不重写能力，只重写 adapter。
- 可验证：每个能力有成本和置信度上限，有失败模式，有回归数字。
- 不过度抽象：不为“将来可能的宿主”发明框架；只隔离**已知会变**的四个点（素材来源、求值、存储、调度）。

## 2. 目标与非目标

### 2.1 目标

- **G1 独立包**：`packages/breakdown` 在空目录可独立安装与测试，不依赖本仓库其它包。
- **G2 契约冻结**：六个 v0 schema + JSON Schema 导出 + 一致性测试。
- **G3 能力可扩展**：注册表驱动；新增能力只加一个文件与一条注册。
- **G4 色彩能力达到 RES-008 基线**：同素材树 ΔE 与覆盖率在容差内复现。
- **G5 音频能力纯 Node**：T0/T1 能力不依赖 Python；T2 模型能力走 ONNX 且可选。
- **G6 两级分辨率**：卡片便宜可后台，探针按需；缓存键宿主无关。
- **G7 宿主适配可替换**：openfilm adapter 只做映射（ffmpeg、`.film/`、CLI），不含业务算法。
- **G8 可移植性可测**：见 §10 的四条硬性测试。

### 2.2 非目标

- 不训练模型；只用现成 ONNX / 规则 / DSP。
- 不把 `stems`、`events`、`chords`、`melody` 作为第一阶段交付；它们先以能力描述符占位，标记 `unsupported` 直到模型与基准就绪。
- 不在本 spec 内实现 Studio UI；UI 只消费 adapter 的输出。
- 不承诺 10-bit / HDR / ACEScct；本轮仍是 sRGB 8-bit（与 RES-008 一致）。
- 不改 `film.html` 协议；音频的可编辑投影属于 adapter 的可选导出。

## 3. 分层：资产与胶水

### 3.1 分层表

| 层 | 内容 | 可移植性 | 允许依赖 | 变化频率 |
| --- | --- | --- | --- | --- |
| **L0 契约** | 六个 schema、版本、JSON Schema 导出 | 最高（跨语言） | zod | 低，显式版本化 |
| **L1 能力** | 纯函数、注册表、参数哈希 | 高 | L0、标准库 | 中，只增不改 |
| **L2 参考实现** | 规范 Evaluator、ffmpeg Provider、目录 Store、合成基线 | 高 | L0/L1、系统 ffmpeg、可选 ONNX | 中 |
| **L3 适配** | openfilm 的宿主映射、CLI、后台编排、`.film/` 存储 | 低 | L0–L2 + 宿主 API | 高，随宿主 |
| **L4 表现** | Studio UI、只含声音的 `film.html`、报告 | 最低 | 宿主 | 最高 |

### 3.2 硬规则（写进评审清单）

1. `packages/breakdown` **不得** import `@openfilm/*`、`film-doc`、`film.html` 解析器、Studio 模块。
2. L1 能力**不得**直接读磁盘、进程环境、全局路径；所有 IO 经 Provider 注入。
3. L1 能力**不得** import L3/L4。
4. L3 适配**不得**包含测量/拟合/评分算法；只做映射与编排。
5. 任何能力的新增，不得要求修改 L0 schema 的已有字段；只允许加可选字段或升版本。

## 4. 包形态

### 4.1 名称与元数据

```jsonc
{
  "name": "@openfilm/breakdown",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "license": "MIT",
  "engines": { "node": ">=22.18" },
  "exports": {
    ".": "./src/index.mjs",
    "./schema": "./src/schema/index.mjs",
    "./providers/ffmpeg": "./src/providers/ffmpeg.mjs",
    "./evaluator/reference": "./src/evaluator/reference.mjs",
    "./store/directory": "./src/store/directory.mjs"
  }
}
```

- `private: true` 与 `packages/shared` 一致，但**可被整体复制**为独立包并改名。包内不出现 `@openfilm/` 前缀的 import。
- 语言：**ESM `.mjs` + JSDoc + `@ts-check`**，契约校验用 `zod`。理由：
  - 宿主 openfilm 是 `.mjs`，adapter 可零构建 import；
  - 复制到空目录后 `node` 直接运行，无编译步骤；
  - `@ts-check` 在 `pnpm typecheck` 中给出类型检查；
  - 若将来需要类型声明，可 `tsc --emitDeclarationOnly --allowJs` 生成 `.d.ts`，不改变源码形态。
- 唯一运行时依赖：`zod`。可选 peer：`onnxruntime-node`（模型能力）。系统依赖：`ffmpeg`/`ffprobe`（参考 Provider 使用，可替换）。

### 4.2 目录树

```text
packages/breakdown/
  package.json
  README.md                     # 独立说明：如何在空项目里用、如何加一个能力
  src/
    index.mjs                   # 公开 API：createBreakdown()
    schema/
      index.mjs                 # 六个 schema 的导出与 JSON Schema 生成
      source.mjs                # SourceRef
      evidence.mjs              # EvidenceRecord / EvidenceSet / Measurement
      card.mjs                  # MaterialCard
      look.mjs                  # LookTree（openfilm.look v1）
      audio.mjs                 # AudioMap
      layers.mjs                # Annotation / Intent
    registry.mjs                # 能力描述符与注册
    caps/
      color/
        stats.mjs
        palette.mjs
        shots.mjs
        anchor.mjs
        fit-matrix.mjs
        fit-curves.mjs
        fit-tree.mjs
        evaluate.mjs
        annotate.mjs
        bake-lut.mjs
        cross-transfer.mjs
      audio/
        probe.mjs
        loudness.mjs
        silence.mjs
        stereo.mjs
        spectrum.mjs            # STFT/FFT 公共底座
        hpss.mjs
        onset.mjs
        tempo.mjs
        vad.mjs
    providers/
      types.mjs                 # 接口的 JSDoc typedef
      ffmpeg.mjs                # 参考 FrameProvider / AudioProvider / MediaProbe
      synthetic.mjs             # 测试用合成 Provider
    evaluator/
      reference.mjs             # 规范求值器（srgb 8-bit）
      annotate.mjs              # 对树求值的语义读数
    store/
      directory.mjs             # 目录型 EvidenceStore
      memory.mjs                # 测试用内存 Store
    materialize.mjs             # 幂等批处理：sources → cards
    hash.mjs                    # 参数哈希与缓存键
    budget.mjs                  # 成本级与预算
  models/
    manifest.json               # 可选模型：id、sha256、license、大小、能力
  test/
    schema.test.mjs
    registry.test.mjs
    color-baseline.test.mjs     # RES-008 数字
    audio-baseline.test.mjs
    portability.test.mjs        # 四个接口可替换
    synthetic/                  # 十秒合成视频/音频的生成器与期望
```

## 5. 契约（v0）

所有 schema 用 zod 定义，并生成 JSON Schema（`z.toJSONSchema`）供跨语言使用。未知字段默认拒绝（`.strict()`），可选字段必须显式。

### 5.1 `SourceRef`

```jsonc
{
  "schema": "source-ref/0",
  "id": "clip-a",                 // 宿主内稳定 id，可为路径或内容摘要
  "uri": "file:///C:/Videos/a.mkv",
  "sha256": "…",
  "bytes": 123456,
  "duration": 374.2,
  "tech": { "width": 1920, "height": 1200, "fps": 60, "codec": "h264",
            "primaries": "bt709", "transfer": "bt709", "range": "tv", "bitDepth": 8,
            "audio": { "sr": 48000, "ch": 2, "codec": "aac" } }
}
```

- `sha256` 是缓存与跨项目去重的唯一键；`id` 只在宿主体内有效。
- `tech` 可由 `MediaProbe` 补齐；缺失时能力要降级或标 `ambiguous-transfer`。

### 5.2 `EvidenceSet` 与证据记录

```jsonc
{
  "schema": "evidence/0",
  "source": { "sha256": "…", "duration": 374.2 },
  "version": 3,
  "records": [
    { "evidenceId": "e-stats-1", "cap": "stats", "target": { "type": "clip" },
      "paramsHash": "…", "method": { "id": "stats", "version": 1 },
      "confidence": "exact", "m": { "Lp50": 0.21, /* … */ } },
    { "evidenceId": "e-anchor-1", "cap": "anchor", "target": { "type": "clip" },
      "paramsHash": "…", "method": { "id": "canonical-neutral-v1", "version": 1 },
      "confidence": "exact", "md": { /* 锚参数 */ } },
    { "evidenceId": "e-fit-1", "cap": "fitTree", "target": { "type": "clip" },
      "paramsHash": "…", "method": { "id": "fit-tree", "version": 1 },
      "confidence": "model",
      "md": { "treeRef": "tree-1" },
      "m": { "meanDE": 2.6, "p90": 5.84, "over5": 0.131, "fill": 0.974 },
      "warnings": ["tail-warning"] }
  ],
  "relations": [
    { "relationId": "r-1", "kind": "refines", "from": "e-fit-1", "to": "e-stats-1" }
  ]
}
```

- 记录字段按证据类型拆：`m`（测量）、`md`（模型/拟合）、`l`（标签）、`r`（关系）。
- `confidence` 取值固定：`exact | estimated | model | hypothesis | unsupported | unverified`。
- 无测量支撑的标签只能进 `l` 且 `confidence: hypothesis`，并带 `because: [evidenceId]`。

### 5.3 `MaterialCard`

卡片是“低分辨率投影”，不是语义标签；色彩卡与音频卡**分开文件、分开刷新**，唯一连接键是 `(sha256, t0, t1)`。

```jsonc
{
  "schema": "material-card/0",
  "kind": "audio",                // "audio" | "color"
  "source": { "sha256": "…", "duration": 374.112 },
  "tech": { "codec": "flac", "sr": 48000, "ch": 2, "lufs": -22.1, "truePeak": -10.4 },
  "shares": { "speech": 0.11, "music": 0.82, "silence": 0.07 },
  "runs": [
    { "start": 0.0, "end": 13.6, "labels": { "music": 0.90 }, "conf": "estimated" }
  ],
  "signature": { "lufs": -22.1, "onsetRate": 2.4, "centroidHz": 1800, "tempo": [103.36, "ambiguous"] },
  "coverage": { "ran": ["probe", "loudness", "vad"], "skipped": ["stems", "asr"] },
  "warnings": ["singing-ambiguous"],
  "costMs": 2100
}
```

色彩卡同构，`kind: "color"`，`shares` 换成 `labels: { key, contrast, saturation, cast, hue }`，`signature` 换成 L 分位/色度分位/三带投影/调色板。

### 5.4 `LookTree`（`openfilm.look` v1）

沿用 [RES-007](../research/2026-11-24-color-as-readable-tree.zh-CN.md) 的格式：有序 `ops` 数组、节点注册表、`assets` 只存引用不内联、`confidence` 分开记 `structure / fitResidual / coverage / contentRisk`、`untested` 显式列出未验证项。

```jsonc
{
  "kind": "openfilm.look", "version": 1,
  "id": "clip-a/tree-1", "space": "srgb", "amount": 0.75,
  "anchor": { "id": "canonical-neutral-v1", "version": 1, "params": { /* … */ } },
  "source": { "sha256": "…", "ref": "clip-a" },
  "ops": [
    { "op": "channelMix", "rows": [[1.05,0,0,0],[0,1.01,0,0],[0,0,0.95,0]] },
    { "op": "saturation", "value": 0.95 },
    { "op": "toneCurve", "points": 17, "all": [/* 17 */], "r": [/* 17 */], "b": [/* 17 */] }
  ],
  "assets": [],
  "confidence": { "structure": "canonical", "fitResidual": { "meanDE": 2.6, "p90": 5.84, "over5": 0.131 }, "coverage": { "fill": 0.974 } },
  "untested": ["ACEScct", "10-bit", "HDR"]
}
```

- **锚是一等字段**：树离开锚不可求值；换素材按同一锚公式重算。
- 语义读数（白点/黑位/灰阶/三带偏色/局部色度增益/`mixLeak`）不进 `ops`，由 `annotate(tree)` 生成。

### 5.5 `AudioMap`

沿用 [RES-006](../research/2026-11-24-audio-as-readable-tree.zh-CN.md)：三层（骨架/内容/事实）升级为 M/L/R + 独立 I。规范形式是 JSON；文本投影与只含声音的 `film.html` 都是确定性投影，**不是第二份真相**。

基础段（`segment`）是边界并集切出的非重叠区间；并发标签挂在基础段上；事件（词、音符）可跨段，单独存 `items`。

### 5.6 `Annotation` 与 `Intent`

- `annotation`：LLM/人工覆盖层，键 `(sha256, t0, t1)` 或 `(sha256, evidenceId)`，带 `origin / model / version / supersedes`，不写回证据图。
- `intent`：任务意图（`breakdown | apply | compare | edit | subtitle | hook`），引用证据 ID，不产生测量。

### 5.7 版本化与演进

- 每个 schema 的 `schema` 字段带主版本（`/0`）。新增**可选**字段不升版本；改语义或删字段升主版本，并提供迁移函数。
- 包导出 `migrate(record, toVersion)`；遇到未知版本拒绝，不猜测。
- 参数哈希覆盖能力的**实现版本**：算法改了，旧缓存自然失效，不需要手工清缓存。

## 6. 四个接口

接口用 JSDoc typedef 定义在 `providers/types.mjs`，包内提供参考实现，宿主可替换。

### 6.1 能力注册表

```js
/** @typedef {{
 *   id: string,
 *   version: number,
 *   inputs: string[],          // 'frame' | 'audio' | 'stats' | 'anchor' | ...
 *   outputs: string[],
 *   cost: 'S'|'M'|'L'|'XL',
 *   confidenceCap: 'exact'|'estimated'|'model'|'hypothesis',
 *   failureModes: string[],
 *   deps: string[],            // 自动补跑的前置能力
 *   run: (ctx) => Promise<EvidenceRecord[]>
 * }} Capability */
```

- `registry.run(id, ctx)` 自动按 `deps` 排序；未注册的 `id` 直接拒绝。
- `ctx` = `{ source, target, params, paramsHash, providers, evaluator, budget, store }`。
- 新能力 = `caps/<area>/<name>.mjs` 导出描述符 + `registry.register()`。

### 6.2 Provider

```js
/** @typedef {{ frames(src, { w, h, stride, max, timeouts }): AsyncIterable<Frame> }} FrameProvider */
/** @typedef {{
 *   pcm(src, { sr, ch, start, end }): Promise<Float32Array[]>,
 *   probe(src): Promise<Tech>,
 *   loudness?(src): Promise<Loudness>
 * }} AudioProvider */
/** @typedef {{ probe(src): Promise<Tech> }} MediaProbe */
/** @typedef {{ t: number, w: number, h: number, rgb: Uint8Array }} Frame */
```

- 参考实现 `providers/ffmpeg.mjs`：spawn `ffmpeg`/`ffprobe`，不依赖宿主。
- 测试实现 `providers/synthetic.mjs`：生成确定性的合成帧与正弦/噪声音频。
- 能力只吃 `Frame`/`Float32Array`，不知道文件格式。

### 6.3 Evaluator

```js
/** @typedef {{
 *   apply(tree, rgb, out?): Uint8Array,        // 逐像素，规范语义
 *   annotate(tree): Semantics,                 // 白点/黑位/灰阶/三带/局部色度/mixLeak
 *   compile(tree, target): Promise<{ bytes: Uint8Array, format: 'ctf'|'cube'|'params' }>
 * }} Evaluator */
```

- **规范求值器**（`evaluator/reference.mjs`）是语义的唯一真值：夹取点、工作空间、取整、NaN 去向都写死并有测试。
- 宿主 Evaluator（如 openfilm 的 `ops.mjs`/`page-grade.mjs`）必须与规范求值器做一致性测试，超阈值即失败（阈值见 §10.2）。
- `compile` 的 `target` 由宿主定义；参考实现至少支持 `params`（可序列化）以便独立测试。

### 6.4 EvidenceStore

```js
/** @typedef {{
 *   get(key): Promise<EvidenceSet|null>,
 *   put(key, set): Promise<void>,
 *   list(query: { source?, cap?, since?, limit? }): Promise<EvidenceSet[]>,
 *   versions?(key): Promise<number[]>
 * }} EvidenceStore */
```

- `store/directory.mjs`：每 `(sha256, cap, paramsHash)` 一个 JSON 文件，版本号后缀；旧版本保留。
- `store/memory.mjs`：测试用。
- 结果**只读**：`put` 只新增版本；修正走新记录 + `supersedes`。

### 6.5 Budget

```js
/** @typedef {{ level: 'S'|'M'|'L'|'XL', wallMs?: number, cpuMs?: number, onExceed?: 'stop'|'degrade' }} Budget */
```

- 能力声明自己的 `cost`；调度器按预算拒绝或降级，并记录 `skipped` 与原因。
- 卡片只允许 `S`。

## 7. 能力目录（Node 实现）

### 7.1 色彩

| 能力 | 输出 | 粒度 | 依赖 | 成本 | Node 实现 |
| --- | --- | --- | --- | --- | --- |
| `probeColor` | 编码、primaries/transfer/range、位深 | file | — | S | ffprobe |
| `sampleColor` | 采样帧、时间戳、帧指纹 | frame | probe | S | FrameProvider |
| `stats` | L 分位、色度分位、三带 Lab、色相份额、对比度 | clip/range | sample | S | 纯 JS（Lab/ΔE00） |
| `palette` | k=5 主色 Lab/占比 | clip/range | sample | S | 纯 JS（k-means++） |
| `shots` | 切点、镜头区间 | shot | — | S | ffmpeg scene score（参考 Provider） |
| `shotSignature` | 每镜头 stats + 调色板 | shot | shots+sample | S | 组合 |
| `heterogeneity` | 镜头间签名距离、是否拆分 | clip | shotSignature | S | 纯 JS |
| `anchor` | `canonical-neutral-v1` 参数 | clip | stats | S | 纯 JS（移植 real-tree.mjs） |
| `fitMatrix` | 3×4 矩阵 + 残差 | clip | anchor+sample | S | 纯 JS（最小二乘） |
| `fitSaturation` | 标量 + 搜索区间 | clip | fitMatrix | S | 纯 JS |
| `fitCurves` | 17 点/通道 + 支撑区间 | clip | fitMatrix+sat | S | 纯 JS（等距回归） |
| `fitTree` | 两次 pass 完整树 + 残差 + 覆盖率 | clip | anchor+sample | M | 纯 JS |
| `fitPerShot` | 每镜头树 + 与全局对比 | shot | shots+heterogeneity | M | 纯 JS |
| `evaluate` | ΔE00 mean/p50/p90/p99/max/over5/over10 | clip | fitTree+sample | S | 纯 JS |
| `annotate` | 白/黑/中灰、灰阶 L、三带投影、局部色度增益、`mixLeak` | tree | fitTree | S | Evaluator |
| `bakeLut` | 17³/33³ LUT + 体积 + 尾部误差 | clip | fitTree | M | Evaluator.compile |
| `crossTransfer` | 目标锚 + 源树渲染；联合/调色板距离 | clip×clip | anchor×2+tree | M | 纯 JS |
| `stability` | 偶/奇帧留出、参数最大差 | clip | fitTree | M | 纯 JS |
| `coverage` | 17³ 填充率、样本数、>5ΔE 占比 | clip | fitTree | S | 纯 JS |
| `diff` | 两棵树/两片参数与签名差 | 2 clips | — | S | 纯 JS |

REA 迁移新增的逐镜能力（R-511，M1–M2）：

| 能力 | 输出 | 粒度 | 依赖 | 成本 | Node 实现 |
| --- | --- | --- | --- | --- | --- |
| `rhythm` | cuts/min、镜头时长分位、最短/最长镜 | clip | shots | S | 纯 JS |
| `transitions` | 转场类型、区间、`ambiguous` | boundary | shots+frames | M | 纯 JS（帧差 + 候选分类） |
| `cadence` | 重复帧周期、`fpsHint` | clip | — | M | 纯 JS（帧指纹） |
| `motion` | 每镜位移/缩放速率、方向类别、轨迹 | shot | shots+frames | M | 纯 JS（特征点 + RANSAC） |
| `kenburns` | 推/拉/平移参数、R² | shot | motion | S | 纯 JS（刚性拟合） |
| `composition` | 黑边、景别候选、人脸框 | shot | shots+frames | S | 纯 JS（人脸可选） |
| `overlays` | 贴纸/PiP 候选 bbox 与轨道 | shot | frames | S | 纯 JS（块差 + 聚类） |
| `embeddedAssets` | 截图/静图/录屏/PiP 与冻结比例 | shot | overlays | M | 纯 JS（+ OCR 可选） |

移植来源：`.dev/color-research/real-tree.mjs`（`buildAnchor`/`fitMatrix`/`fitCurve`/`fitTree`/`treeSignature`/`pixelReport`/`styleCard`）与 `lib.mjs`（`rgbToLab`/`deltaE00`/`palette`/`buildLut`/`sceneTimes`）。移植时把“读固定路径”换成 Provider，把“写 `.dev/out`”交给 Store。

### 7.2 音频

| 能力 | 输出 | 粒度 | 成本 | Node 实现 | 阶段 |
| --- | --- | --- | --- | --- | --- |
| `probeAudio` | 容器、编码、声道、采样率、时长、指纹 | file | S | ffprobe | M2 |
| `loudness` | LUFS、true peak、LRA | file | S | ffmpeg ebur128（参考 Provider） | M2 |
| `silence` | 静音区间 | segment | S | 纯 JS（能量阈值） | M2 |
| `stereo` | 声道布局、mid/side 宽度、相关性 | frame→file | S | 纯 JS | M2 |
| `spectrum` | STFT/FFT 底座（内部能力） | frame | S | 纯 JS radix-2 | M2 |
| `hpss` | 谐波/打击能量比 | frame | S | 纯 JS（幅度谱中值滤波） | M2 |
| `onset` | 起音点、密度 | event | S | 纯 JS（谱通量 + 峰值） | M2 |
| `tempo` | BPM、拍序列、八度歧义 | beat | S | 纯 JS（自相关 + DP） | M2 |
| `beatGrid` | 拍点网格、相位、随机基线、p 值 | beat | M | 纯 JS（相位直方图 + 置换检验） | M4 |
| `music_activity` | 音乐概率、音乐区间 | frame→segment | S | 规则（能量+谱特征） | M2 |
| `vad` | 语音概率、语音区间 | frame→segment | S | ONNX（Silero VAD） | M3 |
| `energy_curve` | 短期响度曲线、落点、平台 | frame→section | S | 纯 JS | M2 |
| `stem_activity` | 每 stem 能量曲线与活跃区间 | segment | S | 需要 stems | M3+ |
| `section` | 段落边界与类型 | section | M | 纯 JS（chroma 自相似） | M3 |
| `sections` | 段落边界与区间（不命名类型） | section | M | 纯 JS（频带新颖度 + checkerboard） | M4 |
| `chords` | 逐拍/小节根音 + 性质 | beat/bar | M | 纯 JS（chroma 模板） | M3+ |
| `melody` | 音高轮廓、音级序列 | event | M | 纯 JS（YIN/pYIN） | M3+ |
| `stems` | vocals/drums/bass/other | file | L | ONNX（Demucs，可选模型） | M3+ |
| `asr` | 文本、词/句时间、置信度 | event/segment | XL | 通过 `Transcriber` Provider 注入（openfilm 复用 `local-asr.mjs`） | adapter |
| `events` | AudioSet 事件标签 | segment | L | ONNX（AST，可选模型） | 后续 |
| `overlap` | 并发标签重叠区间与比例 | segment | S | 纯 JS（基于标签） | M2 |
| `energy`/`hook` | 聚合与评分（不产生新测量） | section | S | 纯 JS（引用原子证据） | M3 |

**音频 Node 重写的三条原则**：

1. **纯 DSP 自实现**：FFT/STFT、中值滤波、谱通量、自相关、DP 拍点、chroma、YIN 都用 JS；不引入 Python，不引入重型 DSP 框架。
2. **模型走 ONNX 且可选**：`onnxruntime-node` 是可选 peer；模型清单在 `models/manifest.json`（id、sha256、license、大小、能力）。模型缺失时能力返回 `unsupported`，卡片里 `coverage.skipped` 记录，不报失败。
3. **重模型延后**：`stems`/`events`/`chords`/`melody` 先占位（描述符 + 失败模式 + 基准缺口），M3 之后再逐个点亮；`asr` 不在包内实现模型，通过 `Transcriber` Provider 由宿主注入。

### 7.3 文字与包装

| 能力 | 输出 | 粒度 | 依赖 | 成本 | Node 实现 |
| --- | --- | --- | --- | --- | --- |
| `ocr` | 文本轨道、每帧文本与 bbox | track | — | L | OCR Provider（宿主注入；包内不打包模型） |
| `packaging` | 字幕/标题样式、字号、位置、配色 | track | ocr | S | 纯 JS（帧采样 + OCR 文本） |

没有 OCR provider 时两者都返回 `unsupported` + `no-ocr-provider`，不伪造空轨道。

### 7.4 置信度与失败模式

每个能力在描述符里写 `confidenceCap` 与 `failureModes`，运行结果必须落在上限内：

| 能力 | 置信上限 | 主要失败模式 |
| --- | --- | --- |
| `probe*`/`loudness`/`silence`/`stereo` | exact | 元数据缺失、可变帧率 |
| `stats`/`palette`/`shots` | exact | 暗场高光带为空、单色无区分、闪白误切 |
| `anchor`/`fitTree`/`evaluate` | model | 收敛差、覆盖低、训练/评估重叠 |
| `vad`/`music_activity`/`tempo` | estimated | 边界 F1 低、八度歧义 |
| `beatGrid` | estimated（网格不显著时 hypothesis） | 无脉冲、网格不显著 |
| `sections` | estimated（无结构时 hypothesis） | 无结构、过短 |
| `rhythm`/`cadence`/`overlays` | exact / estimated | 镜头太少、VFR、无候选 |
| `transitions`/`motion` | transitions exact（无切点）/ estimated；motion estimated | 转场模糊、跟踪丢失 |
| `kenburns`/`packaging` | kenburns estimated；packaging model | 非刚性运动、样式冲突 |
| `composition` | hypothesis | 无人脸、无黑边 |
| `ocr` | estimated | provider 缺失、低置信 |
| `embeddedAssets` | estimated | 无 overlays、无 OCR |
| `chords`/`melody`/`section`/`motif` | estimated | 无人工真值、调性歧义 |
| `stems`/`events` | approximate / hypothesis | 模型缺失、域外素材 |
| `hook`/`cut_sync` | estimated / not-significant | 无显著性证据 |

## 8. 两级分辨率、缓存与 materialize

### 8.1 卡片与探针

- **卡片**（入库型）：只允许 `cost: S` 的能力；色彩用 `probeColor/sampleColor/stats/shots/palette`，音频用 `probeAudio/loudness/silence/stereo/hpss/onset/music_activity`（`tempo` 可选）。目标成本：色彩 <5 CPU s/片分钟，音频 <3 s CPU/分钟。
- **探针**（按需）：其余能力，由任务模板或显式请求触发；绝不在 `materialize` 的默认卡片路径里跑。

### 8.2 缓存键

```text
key = sha256(source) × cap.id × paramsHash × inputFingerprint
inputFingerprint = hash(target range | 上游证据版本 | 树/锚哈希)
```

- `paramsHash` 覆盖参数与**能力实现版本**；算法变化自然失效。
- 结果不可变；重跑写新版本；`store.versions(key)` 可取历史。

### 8.3 `materialize`

```js
materialize(sources, {
  caps?: string[],          // 默认 = 该 kind 的卡片能力集
  kind?: 'color' | 'audio',
  budget?: Budget,
  store?: EvidenceStore,
  providers?: Providers,
  force?: boolean
}) → Promise<{ cards: MaterialCard[], skipped: string[], costMs: number }>
```

- **幂等**：同一 `(source, caps, params)` 命中缓存则直接返回。
- **增量**：源 `mtime/size/sha256` 未变且能力版本未变，不重跑。
- **可中断**：`budget.onExceed` 决定停止或降级；已完成的卡片先落 Store。
- 卡片由证据记录投影而来；新增能力若属于 `S`，卡片自动带上，不需要改 `materialize`。

### 8.4 `refines` 合并

探针结果不覆盖卡片；新增关系 `refines`（fine refines coarse）。读取时“最新版本优先、粗粒度并列返回”，不删除、不改写。

### 8.5 门控

- 卡片默认不跑：由宿主决定何时调 `materialize`（见 §9.3）。
- `coverage.ran/skipped` 必须诚实：模型缺失、预算不足、能力未实现都要显式记录。

## 9. openfilm 适配层（第一个宿主）

### 9.1 `breakdown-host.mjs`

放在 `packages/openfilm/src/breakdown-host.mjs`，只做映射：

- `SourceRef`：从 `.film/media.json` 的指纹与 `inspect.mjs` 的 `tech` 组装；不复制 sha256 计算（已有 `media-fingerprint.mjs`）。
- `FrameProvider`：复用 `look.mjs` 的抽帧与 `clip-tools.mjs` 的场景切点。
- `AudioProvider`：复用 `loudness.mjs`（ebur128）与 ffmpeg 解码。
- `Transcriber`：注入 `local-asr.mjs`（transformers.js Whisper）。
- `Evaluator`：注入 `src/color/{ops,grading,page-grade}.mjs`，并与包内规范求值器做一致性测试。
- `EvidenceStore`：`store/directory` 指向 `.film/analysis/`；卡片索引写 `.film/cards.json`（可从证据重算）。

### 9.2 CLI

在 `bin/openfilm.mjs` 命令表新增：

```text
openfilm color card <file|clip>       # 读或生成色彩卡
openfilm color probe <file|clip> --cap <id> [--range a-b]
openfilm color apply <file|clip> --tree <path> [--amount 0.75]
openfilm color tree <file|clip>       # 拟合可读树并打印
openfilm audio card <file|clip>
openfilm audio probe <file|clip> --cap <id> [--range a-b]
openfilm audio text <file|clip>       # 确定性文本投影
```

- **命名冲突**：现有 `openfilm color look|input|balance|match|filter`（`plugins/color/grade.mjs`）语义是“测量/修改已有镜头的成品画面”，与 `openfilm.look` 树不同。新子命令用 `card/probe/apply/tree`，不复用 `look`；文档里把二者分开称呼。

### 9.3 初始化与后台（adapter 职责）

能力包**不定义**初始化。openfilm 侧复用现有 `media-index` 的三段式，但独立成一个 `createAnalysisIndexer`：

| 触发 | 行为 | 成本门控 |
| --- | --- | --- |
| 文件静置 1.5 s（`soon`） | 只为变动的素材调 `materialize`（增量） | 仅 S 级 |
| Studio 启动 20 s（`sweep`） | 补跑缺失/过期卡片 | 并发上限 1–2；可中断；可关闭 |
| 打开项目 | `soon(project)` | 仅 S 级 |
| 显式任务 / LLM `probe()` | 跑指定探针 | 按能力预算 |

- 开关照抄 `indexMedia`：只有“人运行的 Studio”默认开；测试默认关；再提供一个用户可见的“关闭后台分析”。
- **自激保护**：`.film/analysis/` 位于点目录，watcher 的 `IGNORED` 已忽略；仍要加断言与测试——“跑一次分析不得触发 `mediaIndex.soon`”。
- 外部链接素材：跟随 `media.json` 的 `at` 读真实文件；缓存键仍用 `sha256`，同一文件跨项目只分析一次。

### 9.4 存储布局

```text
.film/
  analysis/
    <sha256>/<cap>/<paramsHash>.v<version>.json   # 证据集，按能力版本化
    cards/<sha256>.<kind>.json                    # 素材卡，每个源 × kind 一张
  cards.json            # { color: {<sha256>: card}, audio: {<sha256>: card} }，M4；当前未实现
```

- 证据集不按 `color/`、`audio/` 分层：`kind` 由能力与卡片决定，源目录只按 `sha256` 分。卡片以 `<sha256>:<kind>` 为键，热跑读到卡后不再重写（保留冷跑 `costMs`）。
- 树产物（`trees/<sha256>/<treeId>.json`）留给 M4；当前 `fitTree` 走 `runCapabilities`，不写卡片。
- `cards.json` 是 M4 的读模型，可从 `cards/` 重建；在它落地前，宿主只能用 `getCard("<sha>:<kind>")` 逐张读取。

- `.film/` 已被项目自己的 `.gitignore(*)` 排除，符合“分析结果不写进项目文档”。
- 默认不随项目导出（`PROJECT_PARTS` 不含 `analysis`）；是否加入由用户决定，写进开放问题。

### 9.5 UI（后续）

- Studio 只读 `cards.json` 与树，展示“哪段值得细看”；编辑树属于后续，不阻塞能力包。
- 素材卡的字段子集、`.film/cards.json` 读模型、素材库 UI 与 Agent 门面（`openfilm breakdown`）在 [SPEC-014](2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md) 展开；本文 §9.2 的按模态命令视为被 SPEC-014 的统一门面取代，能力目录与预算规则不变。

## 10. 可移植性与扩展性验收

### 10.1 四条硬性测试

1. **空目录可跑**：把 `packages/breakdown` 复制到空目录，`npm i && npm test` 通过；不依赖 openfilm 仓库、不需要 `.film/`、不需要网络（除可选模型下载）。
2. **合成素材可跑**：`test/synthetic/` 生成十秒合成视频（已知色彩变换）与合成音频（已知 BPM/静音段），跑通“一张卡 + 一个探针”并断言结果。
3. **四个接口可替换**：用 `synthetic` Provider、`memory` Store、参考 Evaluator 跑完整色彩/音频基线；再换成不同的 Store 实现，结果不变。
4. **回归数字**：色彩以 RES-008 为基线（§10.2）；音频以 RES-003/RES-006 的边界为基线（结构可逆、文本候选，不承诺更多）。

### 10.2 色彩回归基线（来自 RES-008）

| 指标 | A `led-visualizer` | B `game-cinematic` | 容差 |
| --- | --- | --- | --- |
| 树均值 ΔE00 | 2.60 | 1.39 | ±0.15 |
| 只做锚 | 33.29 | 13.90 | ±0.5 |
| 17³ LUT | 1.65 | 1.04 | ±0.1 |
| 时间留出 | 3.29–3.42 | 1.36–1.44 | ±0.2 |
| `over5` | 13.1% | 1.4% | ±1 pt |
| `fill` | 0.974 | 1.0 | ±0.01 |

- 求值器一致性：宿主 Evaluator 与规范 Evaluator 的逐像素差 mean ≤0.05 ΔE、p99 ≤0.8、max ≤1.5（RES-007 实测 0.0456/0.738/1.33 是当前反例，收紧到该阈值以内才允许接管）。

### 10.3 扩展性验收

- 新增一个 `S` 级能力（例如 `hueShare`）只需：加 `caps/color/hue-share.mjs` + 注册 + 测试；不修改 `materialize`、`registry`、schema 已有字段。
- 卡片自动包含新能力字段；旧卡片读取不报错（可选字段缺省）。
- 新能力未实现时，`coverage.skipped` 如实列出，下游不得当作“没有”。

## 11. 迁移与分阶段任务

| 阶段 | 内容 | 退出指标 |
| --- | --- | --- |
| **M0 包骨架与契约** | `packages/breakdown` 骨架；六个 schema + JSON Schema；`registry`/`budget`/`hash`；`synthetic` Provider；`memory` Store；`portability.test.mjs` | `npm i && npm test` 空目录通过；schema 快照稳定；四个接口可替换 |
| **M1 色彩** | 移植 `real-tree.mjs`/`lib.mjs` 的 stats/palette/anchor/fitTree/evaluate/annotate/bakeLut/crossTransfer；参考 Evaluator；ffmpeg FrameProvider | RES-008 六项指标在容差内；`color-baseline.test.mjs` 绿 |
| **M2 音频 T0/T1（纯 DSP）** | probe/loudness/silence/stereo/spectrum/hpss/onset/tempo/music_activity/overlap/energy_curve | 合成音频 + RES-003 素材：结构可逆指标复现；无 Python；卡片成本 <3 s/分钟 |
| **M3 音频 T2（模型，可选）** | vad（Silero ONNX）、section/chords/melody；`stems`/`events` 占位 | `vad` 在 RES-003 语料上结构指标复现；模型缺失时 `unsupported` 正确呈现 |
| **M4 openfilm adapter** | `breakdown-host.mjs`、CLI、`createAnalysisIndexer`、`.film/analysis/`、卡片索引 | 打开项目自动出卡；CLI 可查/可树；自激测试通过；宿主 Evaluator 一致性通过 |

每个阶段只在上一阶段退出指标达成后开始。达不到就停在上一阶段，不开新能力。

## 12. 风险与开放问题

1. **纯 JS DSP 的精度**：librosa 的 STFT/HPSS/beat tracking 有成熟实现，JS 重写需与 Python 结果对齐基准；先在合成信号上验公式，再在 RES-003 素材上验指标。
2. **ONNX 模型体积与许可**：Silero VAD / Whisper / Demucs / AST 的模型大小与 license 需逐个确认；`models/manifest.json` 记录 sha256 与 license，非商用模型不得进入默认交付。
3. **色彩求值语义**：参考 Evaluator 与宿主 Evaluator 的偏差阈值（§10.2）是否过严；若宿主短时间达不到，先以“参考求值器为准、宿主仅预览”过渡。
4. **分析产物是否随项目导出**：默认不带出（体积与可复现）；需要时再由用户开启。
5. **`asr` 的边界**：包内不做模型，靠 `Transcriber` 注入；产品 ASR 的 CER 边界（RES-005）不因本包改变。
6. **重模型能力的产品承诺**：`stems`/`events` 在模型就绪前不得出现在默认任务模板里。
7. **包名与发布**：`@openfilm/breakdown` 目前私有；若未来独立发布，包名、license 与模型分发需单独评审。
8. **多镜头树合成**：`fitPerShot` 的产物如何合成一棵可交付的树，仍是 SPEC-012 的开放问题，本包不先定。

## 13. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-24 | 初稿：确立资产/胶水分层、`packages/breakdown` 独立包、四个接口、Node 重写策略、两级分辨率与阶段任务。 |
| 2026-11-24 | M0–M2 在 `feat/R-513-portable-evidence-package` 落地：契约、注册表、色彩/音频能力、`materialize`、memory/directory Store、ffmpeg/synthetic Provider、可移植性测试；M3（模型）与 M4（openfilm adapter）未开始。 |
| 2026-11-24 | 用 project_wingman 成片（109.433 s、1080p30）实测 M0–M2：两张卡冷/热、缓存幂等、成本、响度/切点/tempo 对照；发现并修复 `audioOf` 采样率与 `stereo` 单声道两个缺陷。音频卡 2.42 s/分钟达标；tempo 与 fade 切点未达标，见 [RES-009](../research/2026-11-24-breakdown-on-project-wingman.zh-CN.md)。 |
| 2026-11-24 | 库级 init 实测（`bench/library.mjs`，234 文件 → 113 唯一源 → 195 卡）：冷跑 399 s / 6.66 min、热跑 1.27 s、0 失败；全套 color 5.04 / audio 2.60 / 合计 5.52 s/分钟；Store 2.2 MB、RSS 236 MB。库级数据修复三个缺陷：静音 `tempo=220.588` 且 `ambiguous=false`、长文件 hop 抬高导致 BPM 越界、热跑缓存命中覆盖冷跑 `costMs`；`tempo` 版本升至 2，卡片只在冷跑或部分命中时写回。§9.4 的 Store 布局按实现修正。见 [RES-010](../research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md)。 |
| 2026-11-25 | 用户层与 Agent 门的边界移交 [SPEC-014](2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)：§9.2 的按模态命令由 `openfilm breakdown` 统一门面取代；§9.5 的 `cards.json` 读模型、素材库 UI 与技能接入由 SPEC-014 定义。M4 的 adapter 范围不变。 |
