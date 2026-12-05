---
id: SPEC-016
type: spec
status: 草案
implementation: 已实现（2026-12-05，含 G10 评测门）
date: 2026-11-27
related: [SPEC-005, SPEC-010, SPEC-013, RES-017, RES-018, R-511, R-512, R-513]
---

# REA 能力迁移：逐镜证据、运镜参数与包装层

> **实现进展（2026-12-05 回填）**：M1–M5 随 R-511 合入 `dev`；G10 评测门与 veto 由本轮补齐。
> 已落地（R-511）：13 个 cap 注册（`caps/video/index.mjs:14-24`、`caps/text/index.mjs:7`、`caps/audio/index.mjs:17-31`），通用 `probe --cap`（`packages/openfilm/src/breakdown-cli.mjs`），默认卡只加 `shots` v2（`caps/video/index.mjs:27`）。
> 实测（RES-019）：可用 shots/rhythm、motion、kenburns、beatGrid；transitions 位置可用、类型/时长不可信；composition、embeddedAssets、ocr、packaging、sections 不可用。
> G10（2026-12-05）：`src/eval/truth-table.mjs` 冻结 RES-019 的 14 段判定与 §10.3 的数值门槛；`src/eval-gate.mjs` 把能力分为 `expose`（6）/`candidate`（2：transitions、overlays）/`veto`（5）；宿主 `probe()` 与 CLI 在运行前拒绝 veto，并给出含语料与理由的可读错误。结果见 `packages/breakdown/bench/results/2026-12-05-gate.json`。
> 其他偏差：composition/kenburns 的 cost 已从 S 修为 M（`composition.mjs`、`kenburns.mjs`）；`bench/wingman.mjs` 仍硬编码 `project_wingman` 真值（未在本轮改动）。
> 关联：[RES-018](../research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md) 的意图对比与原子能力清单、[RES-017](../research/2026-11-26-rea-video-breakdown-pipeline.zh-CN.md) 的管线拆解、[SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md) 的拆解单、[SPEC-013](2026-11-24-portable-evidence-package-design.zh-CN.md) 的证据包契约、[SPEC-005](2026-11-20-clip-perception-design.zh-CN.md) 的剪片感知。
> 日期：2026-11-27
> 范围：把 rea-video 的**测量原子**迁进 `packages/breakdown`，补齐逐镜结构、运镜、构图、文字包装与拍点证据；先验证再暴露。
> 不做什么：不迁 11 类制作方式归因；不把模型权重打进包；不做自动剪辑、自动成片或 Studio UI。

## 0. 结论

1. **只迁测量，不迁判断。** REA 的 11 类互斥标签是它的产品核心，不是我们的；我们只取切点、转场、运镜、构图、文字、拍点这些可被复刻消费的事实。
2. **新能力落在能力包，不落在宿主。** 全部进 `packages/breakdown`，经注册表声明成本、置信上限、失败模式；`openfilm` 只做映射与展示。
3. **`shots` 升 v2，不新建第二套切点。** 保留 `m.times/count/threshold`，新增 `m.shots[]` 与 `m.cuts[]`；`paramsHash` 含版本，升版自动失效旧缓存。
4. **逐镜事实一镜一条记录。** 为 `makeRecord` 增加稳定 `key`，让 `target.shot` 与 `evidenceId` 能一一对应；时间线数组型事实（拍点、段落、转场）仍用单条记录。
5. **测量、拟合、标签分开放。** `m` 放测量，`md` 放拟合参数与残差，`l` 放类别；不把分类概率当参数置信度，也不把置信度枚举硬映射成 0–1 数字。
6. **转场是局部帧拟合，不是 VLM。** 黑场/叠化/划像/闪光/跳剪都能在切点附近用帧差与区域模型判定；判不准就标 `estimated` + 警告，不猜。
7. **OCR、人脸、分轨、说话人、ASR 都是 provider。** 模型缺失时返回 `unsupported`/`unverified`，不打包权重，不默认上传。
8. **先评测再承诺。** 合成 bench 定算法，真实语料定阈值；拍点必须过随机基线；未达标的能力不注册或只暴露 `unsupported`。
9. **落点是 SPEC-010 的 `structure` 与 `mechanical`。** 本轮不新增拆解单格式，只把空着的字段填上，并把方法与置信度一起带过去。
10. **色彩不重复造。** 现有 10 个色彩 cap 已领先 REA；只借它的"风格命名"作为可选标签。

## 1. 背景与问题

### 1.1 两种意图

| 维度 | REA | OpenFilm |
| --- | --- | --- |
| 问题 | 这条片子是怎么做出来的？ | 我怎么做成一样 / 怎么把它用起来？ |
| 产物 | 每镜一个互斥标签 + 概率 + 复刻策略 | 镜头 × 层的事实 + 参数 + 缺口 |
| 成功指标 | 归因准确率、切点 F1 | 参数误差、边界 F1、拍点显著性、复刻保真 |
| 对"AI 生成" | 核心分类 | 只作复用/重生成的规划输入 |
| 复刻深度 | 策略 + prompt 草稿 | 参数级：运镜、文字样式、拍点网格 |

RES-018 已把差异拆到原子级；本 spec 只做一件事：**把其中可测、可缓存、可复刻的部分落成能力包里的 cap。**

### 1.2 现状与缺口

| 现状 | 位置 | 缺口 |
| --- | --- | --- |
| `shots` 只调用 provider 的 `scenes`，返回切点数组 | `packages/breakdown/src/caps/color/shots.mjs` | 无镜头区间、无最短镜头、无转场类型、无跳剪/闪切 |
| 证据 schema 已支持 `target.type='shot'` | `packages/breakdown/src/schema/evidence.mjs` | 没有 cap 真正按镜头产出记录 |
| `makeRecord` 的 `evidenceId` 不含目标判别 | `packages/breakdown/src/caps/record.mjs:18` | 一镜一条会撞 id |
| 音频已有 `onset/tempo/music_activity/vad` | `packages/breakdown/src/caps/audio/index.mjs` | 无拍点网格、无段落、无显著性检验 |
| SPEC-010 的 `mechanical.camera/composition/motion/transitions` 是空字段 | `docs/superpowers/specs/2026-11-23-reference-breakdown-design.zh-CN.md` §5.1 | 没有 cap 填它们 |
| 文字层只有规划 | 同上 | 无 OCR 轨道、无包装样式 |

### 1.3 外部证据与边界

- REA 的切点、转场、运镜、Ken Burns、OCR/ASS、嵌入素材检测是可迁移的测量原子；详见 RES-018 §2。
- 它的阈值是在 AI 带货/口播与平台转码片上调的；换到实拍素材必须重标，不能直接复用。
- 它的 11 类标签、C2PA/AIGC 取证、`UNMEASURED` 声明属于归因线，本 spec 明确不采纳。

## 2. 目标与非目标

### 2.1 目标

- **G1 逐镜底座**：`shots` v2 输出镜头区间、切点与最短镜头；`rhythm` 输出节奏统计。
- **G2 转场类型**：`transitions` v1 输出 cut/fade/dissolve/wipe/flash/jump 及区间。
- **G3 帧率证据**：`cadence` v1 输出重复帧率/周期与源帧率提示。
- **G4 运镜参数**：`motion`/`kenburns` 输出逐镜运动类别与可复刻参数（缩放/平移/方向/时长）。
- **G5 构图证据**：`composition` 输出画幅框、景别、主体框；无人脸 provider 时明确降级。
- **G6 文字包装**：`overlays`/`ocr`/`packaging` 输出叠加层、文字轨道与样式估计。
- **G7 嵌入素材**：`embeddedAssets` 输出照片/截图/录屏/画中画候选，服务参考片段识别。
- **G8 音频时间线**：`beatGrid`/`sections` 输出拍点网格与段落，且拍点必须过随机基线。
- **G9 可移植**：新 cap 不 import 宿主，不直接读文件；缺失 provider 时诚实降级。
- **G10 可评测**：每类能力有合成 bench 与真实语料指标，未达标不暴露。

### 2.2 非目标

- 不做 11 类制作方式归因、不做 AIGC/C2PA 取证。
- 不做自动剪辑、自动成片、复刻计划生成。
- 不训练模型；分轨/说话人/ASR/OCR/人脸权重都不进包。
- 不默认上传素材到云端；VLM 类增强默认关闭。
- 不承诺帧级语义；内容层仍只到场景/候选级。
- 不修改 `film.html` 协议，不做 Studio UI。
- 不重复实现色彩树/调色；色彩能力保持现状。

## 3. 设计原则

| # | 原则 | 含义 |
| --- | --- | --- |
| P1 | 测量与判断分离 | cap 只产出可复算的事实、拟合参数与候选标签；不产出"这条片子是 AI" |
| P2 | 一镜一条，时间线一条 | 逐镜/逐轨/逐素材一条记录；拍点、段落、转场用单条数组记录 |
| P3 | 方法与置信随行 | 每条记录带 `method{id,version}`、`confidence`、`warnings`；缺失 provider 不补零 |
| P4 | 版本即缓存失效 | 算法或输出语义变化就升 cap 版本；不手工清缓存 |
| P5 | Provider 边界 | 能力只吃帧、PCM、检测结果；文件、模型、网络都在 provider |
| P6 | 先 bench 后暴露 | 没通过合成与真实语料的能力，不进入默认卡或 Agent 的确定事实 |

## 4. 能力地图

| 能力 | 层 | 输出 | 粒度 | 成本 | 置信上限 | 依赖 | 主要失败模式 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `shots` v2 | 结构 | 切点、镜头区间、最短镜头 | 镜头 | S | exact | — | `no-scene-provider`、`flash-cut` |
| `rhythm` v1 | 结构 | cuts/min、中位/最短/最长镜头 | 文件 | S | exact | `shots` | `too-few-shots` |
| `transitions` v1 | 结构/机械 | 转场类型、区间、拟合参数 | 事件 | M | estimated | `shots` | `no-frame-provider`、`ambiguous-transition` |
| `cadence` v1 | 技术 | 重复率、周期、源帧率提示 | 文件 | M | estimated | — | `vfr`、`too-short` |
| `motion` v1 | 机械 | 逐镜运动类别、强度、变换参数 | 镜头 | M | estimated | `shots` | `tracking-lost`、`rolling-shutter` |
| `kenburns` v1 | 机械 | 静图推拉参数 + 拟合残差 | 镜头 | M | model | `motion` | `not-rigid`、`parallax` |
| `composition` v1 | 机械 | 画幅框、景别、主体框 | 镜头 | M | hypothesis | `shots` | `no-frame-provider`、`no-face-provider`、`ambiguous-scale` |
| `overlays` v1 | 包装 | 叠加层/贴纸/PiP 区间与 bbox | 区间 | S | estimated | — | `no-frame-provider`、`moving-background` |
| `ocr` v1 | 内容/包装 | 文字轨道、bbox、逐帧置信 | 轨道 | L | estimated | — | `no-ocr-provider`、`low-contrast` |
| `packaging` v1 | 包装 | 字号/颜色/描边/位置/淡入淡出 | 轨道 | S | model | `ocr` | `style-ambiguous` |
| `embeddedAssets` v1 | 内容 | 照片/截图/录屏/画中画候选 | 区间 | M | estimated | `overlays` | `ui-chrome-ambiguous`、`no-ocr-provider` |
| `beatGrid` v1 | 音频 | BPM、拍点、相位、显著性 | 文件 | S | hypothesis | `tempo`、`onset` | `no-pulse`、`beat-not-significant` |
| `sections` v1 | 音频 | 段落边界与段 | 文件 | M | estimated | — | `no-structure`、`too-short` |

> 成本档位沿用 `S/M/L/XL`。默认卡只加 `shots` v2；`rhythm` 先作为 S 级探针，等 `find` 有节奏消费方后再进卡；其余按探针触发。

## 5. 契约与数据形状

### 5.1 证据身份

`makeRecord` 增加可选 `key`：

```text
evidenceId = `${source.id}:${cap.id}:${paramsHash}` + (key ? `:${key}` : '')
```

- 无 `key` 时行为与现在完全一致，旧记录 id 不变。
- 逐镜记录用 `key = "s" + shot.index`；逐轨用 `key = "tr" + track.index`；逐素材用 `key = "a" + occurrence.index`。
- key 必须由内容顺序或稳定标识生成，不能用时间戳；同一 cap 内必须唯一。
- 镜头重切后 key 可能变化，这是预期的：注释按 SPEC-013 的 `(sha256, t0, t1)` 键，不按旧 evidenceId 追踪。

### 5.2 `shots` v2

```jsonc
{
  "cap": "shots",
  "method": { "id": "shots", "version": 2 },
  "target": { "type": "clip" },
  "confidence": "exact",
  "m": {
    "times": [4.2, 9.8],
    "count": 2,
    "threshold": 0.3,
    "minShotSeconds": 0.35,
    "shots": [
      { "index": 0, "start": 0.0, "end": 4.2, "duration": 4.2 },
      { "index": 1, "start": 4.2, "end": 9.8, "duration": 5.6 },
      { "index": 2, "start": 9.8, "end": 18.0, "duration": 8.2 }
    ],
    "cuts": [
      { "t": 4.2, "kind": "cut", "refined": true },
      { "t": 9.8, "kind": "cut", "refined": true }
    ]
  },
  "warnings": ["short-shot-merged"]
}
```

- `times` 保留给旧读取方；`shots` 总是覆盖 `[0, duration]` 且非重叠。
- `minShotSeconds` 默认 0.35；短于阈值的镜头合并到相邻镜头，并给 `short-shot-merged` 警告；闪切不合并，给 `flash-cut`。
- `cuts[].refined` 表示是否在 ±0.2s 内用帧做了边界细化；没有帧 provider 时为 `false`，不伪造。

### 5.3 `rhythm` / `transitions` / `cadence`

`rhythm`：

```jsonc
{ "m": { "shotCount": 24, "cutsPerMinute": 12.5, "medianShotSeconds": 4.2,
         "shortestShotSeconds": 0.8, "longestShotSeconds": 9.1 } }
```

`transitions`：

```jsonc
{
  "m": {
    "events": [
      { "t0": 4.0, "t1": 4.4, "kind": "dissolve", "duration": 0.4,
        "confidence": 0.82, "params": { "blend": "linear" } },
      { "t0": 9.8, "t1": 9.8, "kind": "cut", "duration": 0.0, "confidence": 0.95 }
    ],
    "count": 2
  },
  "warnings": ["ambiguous-transition"]
}
```

- 事件按时间升序；`kind` 只用 taxonomy 里的值，不新造。
- 叠化给 `blend`；划像给 `direction`/`softness`；淡入淡出给 `to: "black"|"white"`；闪光给 `peakLuma`。
- 拟合余量不足时 `kind: "cut"` + `ambiguous: true`，不硬判。

`cadence`：

```jsonc
{ "m": { "windows": [[0, 10], [20, 30]], "duplicateRatio": 0.166, "period": 5,
         "fpsHint": 24, "pulldown": { "pattern": "24->30", "confidence": 0.7 } } }
```

### 5.4 `motion` / `kenburns`

`motion` 每镜一条：

```jsonc
{
  "cap": "motion",
  "target": { "type": "shot", "shot": 1, "t0": 4.2, "t1": 9.8 },
  "confidence": "estimated",
  "m": { "frames": 48, "inlierRatio": 0.91, "residualPx": 0.42, "intensity": 0.37 },
  "md": { "model": "similarity", "zoomPerSec": 0.08, "panPxPerSec": 12.3,
          "panDirDeg": 180, "rotationDegPerSec": 0.0 },
  "l": { "movement": "push-in", "handheld": false }
}
```

`kenburns` 每镜一条：

```jsonc
{
  "confidence": "model",
  "md": { "zoomPerSec": 0.08, "panPxPerSec": 12.3, "panDirDeg": 180,
          "duration": 3.2, "residualPx": 0.31, "coverage": 0.97 },
  "l": { "motion": "ken-burns" }
}
```

- 参数只在拟合覆盖足够、残差低于阈值时输出；否则 `warnings: ["not-rigid"]`，`md` 只保留诊断量。
- `movement` 类别与 `md` 参数互相独立：类别是标签，参数是拟合；两者都可为空。

### 5.5 `composition`

```jsonc
{
  "target": { "type": "shot", "shot": 1, "t0": 4.2, "t1": 9.8 },
  "confidence": "estimated",
  "m": { "letterbox": { "top": 0.12, "bottom": 0.12, "left": 0, "right": 0 },
         "faceAreaRatio": 0.18, "subjectBox": [0.2, 0.15, 0.5, 0.7] },
  "l": { "shotScale": "close-up", "angle": "eye-level" },
  "warnings": []
}
```

- 无人脸 provider 时省略 `faceAreaRatio`/`shotScale`，给 `no-face-provider`。
- 画幅框是测量；景别/角度是候选标签，必须 `estimated` 或 `hypothesis`。

### 5.6 `overlays` / `ocr` / `packaging`

`overlays` 每条轨道：

```jsonc
{
  "target": { "type": "range", "t0": 5.1, "t1": 6.9 },
  "confidence": "estimated",
  "m": { "bbox": [0.72, 0.08, 0.2, 0.18], "static": true,
         "kindHint": "sticker", "animation": "none" },
  "l": { "overlay": "sticker" }
}
```

`ocr` 每条文字轨道：

```jsonc
{
  "target": { "type": "range", "t0": 2.0, "t1": 4.0 },
  "confidence": "estimated",
  "m": { "text": "示例字幕", "bbox": [0.3, 0.8, 0.4, 0.1],
         "frames": 12, "perFrameConfidence": 0.93 },
  "l": { "script": "han" }
}
```

`packaging` 每条轨道：

```jsonc
{
  "confidence": "model",
  "md": { "fontPx": 48, "colorHex": "#FFFFFF", "strokePx": 3,
          "strokeColorHex": "#000000", "position": "bottom-center",
          "fadeInSec": 0.2, "fadeOutSec": 0.2 },
  "warnings": ["style-ambiguous"]
}
```

- `packaging` 只输出样式估计，不生成 ASS；SRT/ASS 在宿主导出。
- 没有 OCR provider 时 `ocr` 返回单条 `unsupported` + `no-ocr-provider`，`packaging` 依赖失败也走 `unsupported`。

### 5.7 `embeddedAssets`

```jsonc
{
  "target": { "type": "range", "t0": 12.0, "t1": 14.5 },
  "confidence": "estimated",
  "m": { "bbox": [0.1, 0.1, 0.8, 0.8], "freezeRatio": 0.9, "uiChromeScore": 0.7 },
  "l": { "kind": "screenshot" }
}
```

- `kind` 候选：`photo | screenshot | screen-recording | video-clip | pip`。
- 只用于"这段里有没有嵌入素材/参考片段"的候选，不做版权或来源判断。
- `uiChromeScore` 来自边缘/条带/文字密度；没有 OCR 时降低置信度，不臆造。

### 5.8 `beatGrid` / `sections`

`beatGrid`：

```jsonc
{
  "confidence": "estimated",
  "m": { "bpm": 120, "beats": [0.5, 1.0, 1.5], "phase": 0.5,
         "chanceBaseline": { "f1": 0.31 },
         "significance": { "p": 0.01, "method": "permutation", "n": 200 } }
}
```

- `significance.p >= 0.05` 时 `confidence: "hypothesis"` + `beat-not-significant`；宿主不得把它当确定事实。
- 拍点只用 onset 峰值与 tempo 相位做对齐，不引入新模型。

`sections`：

```jsonc
{ "confidence": "estimated",
  "m": { "method": "novelty", "boundaries": [13.6, 41.2],
         "segments": [{ "t0": 0, "t1": 13.6 }, { "t0": 13.6, "t1": 41.2 }, { "t0": 41.2, "t1": 60 }] } }
```

### 5.9 derived 键

`ctx.derived` 只做同一次运行内的共享，不是持久契约：

| 键 | 写入方 | 读取方 |
| --- | --- | --- |
| `video.shots` / `video.cuts` | `shots` | `rhythm`、`transitions`、`motion`、`composition` |
| `video.transitions` | `transitions` | 宿主投影 |
| `video.motion.series` | `motion` | `kenburns` |
| `audio.tempo` / `audio.onsets` | `tempo` / `onset` | `beatGrid` |
| `text.tracks` | `ocr` | `packaging`、`embeddedAssets` |
| `video.overlays` | `overlays` | `embeddedAssets` |

### 5.10 置信度语义

- `confidence` 是**测量/方法可靠性**，不是分类概率；不要从 REA 的组概率映射。
- `exact`：确定性测量（切点时间、ffprobe 字段、由切点派生的节奏）。
- `estimated`：阈值/拟合得到的量（转场、运镜、构图、拍点）。
- `model`：模型拟合（Ken Burns、包装样式）。
- `hypothesis`：有候选但未过显著性（拍点不显著、景别仅启发式）。
- `unsupported` / `unverified`：缺 provider 或无法验证；必须带警告，不补零。

## 6. 算法设计

### 6.1 切点与转场

**切点（v2）**

1. `frame.scenes(source, {threshold})` 给出候选切点；无 provider → `unverified`。
2. 在候选切点 ±0.2s 内采样帧（480px，最多 12 帧）做边界细化；细化失败保留原值并 `refined:false`。
3. 按 `[0, duration]` 生成镜头区间；短于 `minShotSeconds` 的合并，闪切保留并警告。
4. 写入 `video.shots`/`video.cuts`，供后续 cap 读取。

> 先复用 provider 的 `scenes`，不立即重写 REA 的自适应缩略图轨道；如果真实语料边界 F1 < 0.85，再按 RES-018 的 96px HSV+像素差方案实现 `cutTrack`（见 §12 开放问题）。

**转场**

1. 对每个切点，取 `[t-0.5, t+0.5]` 的 12–16 帧，320–480px。
2. 计算每帧亮度、与前后锚帧的直方图距离、逐块差异。
3. 依次拟合：
   - **fade**：亮度单调趋近 0/255，且结尾/开头出现场景变化；时长 ≤ 2.5s。
   - **dissolve**：`M(α)=A+α(B−A)` 的线性混合残差低于阈值，α 单调；给 `blend`。
   - **wipe**：6×8 块网格中"已切换块"占比单调上升；给方向与软边。
   - **flash**：亮度尖峰后回到相似场景，无持续切换。
   - **jump**：切点两侧直方图相似但存在运动不连续。
   - **cut**：以上都不成立。
4. 拟合余量不足或两类分数接近 → `kind:"cut"` + `ambiguous:true`，不硬判。

### 6.2 帧率证据

1. 取 2–3 个 10s 窗口，按源帧率（上限 60fps）采样连续帧。
2. 相邻帧做灰度差/直方图差，低于阈值记为重复帧。
3. 统计重复率、重复周期；若周期呈 4/5 规律，给 24→30 或 24→60 的 `pulldown` 候选。
4. 只输出 `estimated`；VFR 或时长不足给 `vfr`/`too-short`。

### 6.3 运镜与 Ken Burns

**motion**

1. 每镜取最多 24 对帧（480px 灰度）。
2. Shi–Tomasi 角点 + 3 层金字塔 LK 跟踪；RANSAC 拟合相似变换（平移+缩放+旋转）。
3. 输出内点率、残差、缩放/平移/旋转速率；`intensity` 为平均位移。
4. 类别规则：缩放 > +2%/s 推、< −2%/s 拉；平移 > 8px/s 摇/移；残差高且内点率低为手持；否则 static。
5. 跟踪失败给 `tracking-lost`，不输出参数。

**kenburns**

1. 只对 `motion` 已产出且内点率/残差达标的镜头运行。
2. 对变换序列做线性拟合；`zoomPerSec`、`panPxPerSec`、`panDirDeg` 取稳健斜率。
3. 残差低、R² 高、无显著视差 → `model` 置信；否则 `not-rigid`。
4. 参数仅供宿主生成/渲染参考，不承诺与原始编辑软件完全一致。

### 6.4 构图

1. 画幅框：边缘行列的方差/亮度突变，检测上下左右黑边。
2. 人脸：`frame.faces?` provider 返回 bbox；无人脸 provider → 只做画幅框。
3. 主体框：人脸并集或中心显著区域；无检测时省略。
4. 景别：按人脸面积比与人脸框高度映射 ecu/cu/mcu/ms/fs/ls；只标 `estimated`。
5. 角度：本轮不承诺，保留字段但不填。

### 6.5 叠加层、OCR 与包装

**overlays**

1. 在镜头内按 0.25s 采样；比较边缘/角落区域的帧差。
2. 连续多帧低差异的固定框 → 静态叠加层候选；有周期位移/缩放 → 动画贴纸。
3. 大面积、带边框、与背景不同的区域 → PiP 候选。
4. 每条轨道输出 bbox、时间区间、`static`、`kindHint`。

**ocr**

1. `frame.ocr?` provider 按帧返回 `{text, bbox, confidence}`；无 provider → `unsupported`。
2. 按 bbox IoU + 时间连续性聚类成轨道；同轨道文字变化时按变化点切分。
3. 输出轨道文本、bbox、帧数、逐帧置信；低置信加 `low-confidence`。

**packaging**

1. 从 OCR 轨道取 bbox 高度、颜色、边缘对比、出现/消失帧。
2. 估计字号（bbox 高度 × 画布高度）、主色/描边色、位置、淡入淡出。
3. 只输出 `md` 估计；不生成 ASS，不猜字体族。

### 6.6 嵌入素材

1. 从 `overlays` 取大面积静态框；从 `ocr` 取 UI 文本密度。
2. 冻结比例高 + 边缘整齐 + 有 UI 条带 → 截图/录屏候选。
3. 有边框、缩放/位移动画、遮挡关系 → PiP/视频片段候选。
4. 输出候选 `kind` 与证据；不做来源、版权或"是否 AI 生成"判断。

### 6.7 拍点与段落

**beatGrid**

1. 复用 `tempo` 的 BPM/候选与 `onset` 的峰值；缺失时重算。
2. 用 BPM 周期生成相位候选，选与 onset 峰值重合度最高的相位。
3. 计算拍点 F1；用随机平移/打乱的 onset 做 200 次置换，得到 chance baseline 与 p 值。
4. `p < 0.05` 才输出 `estimated`；否则 `hypothesis` + `beat-not-significant`。

**sections**

1. 基于能量曲线/频谱新颖度做自相似矩阵与边界检测。
2. 合并过短段；输出边界与段；不强行命名段落类型。
3. 只标 `estimated`；无结构时给 `no-structure`。

## 7. 与 SPEC-010 拆解单的映射

| SPEC-010 字段 | 来源 cap | 投影方式 |
| --- | --- | --- |
| `structure.shots[]` | `shots` v2 | `m.shots[]` + `cuts[]`，带 `method/confidence` |
| `mechanical.rhythm` | `rhythm` | 直接映射 |
| `mechanical.transitions[]` | `transitions` | `m.events[]` |
| `mechanical.camera[]` | `motion` | `l.movement` + `md` 参数 |
| `mechanical.motion[]` | `motion` | `m.intensity` + `md` |
| `mechanical.composition[]` | `composition` | `l.shotScale` + `m` 画幅/主体 |
| `mechanical.color` | 现有色彩 cap | 不变 |
| `content.onScreenText[]` | `ocr` + `packaging` | 文本/区间/样式 |
| `audio.map` | 现有音频 + `beatGrid`/`sections` | 树/时间线投影 |
| `content.scenes/narrative/hook` | 不在本轮 | 仍由 VLM 候选层负责 |

投影规则：

- 每条事实都保留 `method`、`confidence`、`warnings`；拆解单的数值置信度如果必须给，用方法自带的分数（如 `residualPx`、`inlierRatio`），**不要**把枚举硬映射成 0–1。
- 没有测量支撑的字段留空并写 `gaps`，不填默认值。

## 8. 缓存、预算与失败恢复

- **版本**：`shots` 升 2；新 cap 从 1 开始。`paramsHash(cap, version, params)` 已含版本，旧缓存自然失效。
- **身份**：一镜一条用 `key`；同一 cap 内重复 key 是编程错误，测试必须失败。
- **成本**：`shots/rhythm/overlays/beatGrid` 为 S；`transitions/cadence/motion/kenburns/composition/embeddedAssets/sections` 为 M；`ocr` 视 provider 为 L。默认卡仍只跑 `colorCardCaps`/`audioCardCaps`，`shots` v2 在卡内；其余 S 级能力通过探针手动跑。
- **预算**：`budget.allows(cost)` 拒绝时返回 `skipped` 与原因；已完成的记录先落 Store。
- **失败**：缺 provider → `unsupported`；算法无法验证 → `unverified`；两者都带 `warnings`，不阻塞其他 cap。
- **回滚**：不注册新 cap 即回滚；`shots` v2 保留 `times`，旧读取方可继续工作；需要完全回退时把 `shots` 注册切回旧实现（保留一个版本的兼容分支）。

## 9. 宿主适配

- `packages/breakdown/src/index.mjs` 注册 `video`/`text` 能力区；色彩与音频保持现有注册。
- `packages/openfilm/src/breakdown-host.mjs` 只做 provider 注入与证据读取；不实现算法。
- `openfilm breakdown` 的 `status/find/card/probe` 需要能看到新 cap 的 `failureModes` 与 `skipped`。
- 新增 `openfilm breakdown probe <path> --cap <id> --json`：按注册表 id 跑任一能力，输出记录、置信度与警告；旧的 `--shots/--vad/--music` 保留为快捷方式。
- `look --json` 不直接读证据包；等 SPEC-010 的拆解单文件落地后，再由它投影机械层字段。本轮 Agent 通过 `breakdown probe --json` 读事实与缺口。
- 本轮不做 Studio UI；UI 只消费投影后的拆解单。

## 10. 评测

### 10.1 合成 bench

| 场景 | 样本 | 真值 | 指标 |
| --- | --- | --- | --- |
| 硬切 | 5 | 切点 | 边界 F1 @ ±0.1s |
| 淡入/淡出 | 5 | 类型+区间 | 类型准确率、区间 IoU |
| 叠化 | 5 | 类型+时长 | 类型准确率、时长误差 |
| 划像 | 5 | 类型+方向 | 类型/方向准确率 |
| 闪光/跳剪 | 5 | 是否切、类型 | 误切率、类型准确率 |
| 推/拉/摇/静 | 8 | 类别+参数 | 类别准确率、参数误差 |
| Ken Burns | 5 | 缩放/平移/时长 | 参数误差 |
| 拍点 | 5 | BPM/拍点 | F1、显著性 |

合成样本用 `providers/synthetic.mjs` 生成，不依赖 ffmpeg 或外部文件；bench 输出 JSON + 控制台摘要。

### 10.2 真实语料

| 能力 | 语料 | 标注 | 指标 |
| --- | --- | --- | --- |
| 切点/转场 | 20 条（口播/混剪/广告/Vlog/教程） | 双人标切点与转场 | F1 @ ±0.1/±0.5s、类型准确率 |
| 运镜/构图 | 20 条 | 双人标类别/景别 | 一致率、混淆矩阵 |
| OCR/包装 | 10 条带字幕 | 文本与 bbox | 字符准确率、IoU、轨道纯度 |
| 嵌入素材 | 10 条混入参考/截图的成片 | 区间与类型 | precision/recall |
| 拍点 | RES-003 的 17 段 | 已有标注 | F1 vs 随机基线、p 值 |

### 10.3 退出/否决条件

- 真实切点 F1（±0.1s）< 0.85：先实现 `cutTrack`，不暴露转场类型。
- 转场类型准确率 < 0.70：只暴露 `cut`/`not-cut`，不细分。
- 运镜类别一致率 < 0.70：只暴露参数与 `estimated`，不输出 `movement` 标签。
- OCR 字符准确率 < 0.85：标 `estimated` + `low-confidence`，不用于自动字幕。
- 拍点 p ≥ 0.05：不输出拍点结论，只保留 onset/tempo。
- 任一新 cap 成本超过同档预算：不进卡片，只做探针。

## 11. 兼容与回滚

| 变更 | 兼容策略 |
| --- | --- |
| `shots` v2 | 保留 `m.times/count/threshold`；`shots/cuts` 为新增可选字段；旧缓存不读，新版本重算 |
| `makeRecord` key | 可选参数，默认行为不变；旧 evidenceId 不变 |
| 新 cap | 只在显式 cap 集或探针中启用；不改变默认卡片已有的字段 |
| `FrameProvider` 扩展 | `faces?`/`ocr?` 可选；没有时能力降级，不抛错 |
| `AudioProvider` 扩展 | `stems?`/`diarize?` 可选；`transcribe?` 已有 |
| 回滚 | 取消注册新 cap；或把 `shots` 注册切回 v1；旧记录保留，不删除 |

## 12. 开放问题

1. **切点要不要自研缩略图轨道？** 先用 provider `scenes` + 局部细化；真实 F1 不达标再实现 96px HSV+像素差的自适应轨道。
2. **人脸/OCR provider 选型**：YuNet/RapidOCR/PaddleOCR 的许可、包体积、Windows 可用性需要实测；在选型前只留接口。
3. **拍点显著性的语料**：RES-003 的 17 段是否足够；不足时扩到 30 段再承诺。
4. **逐镜 evidenceId 的稳定性**：镜头重切会改 key；注释是否需要迁移到 `(sha256,t0,t1)` 键？倾向是，但需要 UI/Agent 侧确认。
5. **`rhythm` 是否该在包里**：目前作为纯投影放包里；如果宿主已能算，可下放到 adapter。
6. **分轨/说话人模型许可**：BandIt/UVR/pyannote 的商用条款未定；未确认前只留 provider。
7. **是否引入 `cutTrack` 的第二种 provider**：如果 ffmpeg `scenes` 在不同版本差异大，可能需要自研轨道保证可复现。
8. **与 dev 未提交文档的合并顺序**：本分支基于 `dev` 提交，`dev` 工作树还有 RES-015/016 未提交；合并前先同步，避免 README 冲突。

## 13. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-27 | 初稿：意图边界、能力地图、证据契约、算法与评测、回滚策略 |
