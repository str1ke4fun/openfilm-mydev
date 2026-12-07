---
id: SPEC-010
type: spec
status: 草案
implementation: 部分实现
date: 2026-11-23
related: [R-503, R-511, R-512, RES-001, RES-002, RES-003, RES-004, RES-005, RES-006, RES-007, SPEC-005, SPEC-007]
---

# 参考片拆解与同款复刻：视频粒度、色彩与音频

> 状态：草案（下一轮意图；先做调研与粒度探针，不锁定实现）
> **实现进展（2026-12-05 回填）**：部分实现；P1 视频能力已随 R-511 合入 `dev`，色彩与音频的地基随 `feat/design-docs-closure` 补齐。
> 已落地：证据 schema 与契约测试（`packages/breakdown/src/schema/index.mjs:15-27`）、`openfilm breakdown open|status|find|card|probe|index`（`packages/openfilm/src/breakdown-cli.mjs:22`）、色彩 10 个 cap（`caps/color/index.mjs`）、音频 L0/L1（`caps/audio/index.mjs`）。
> 已合入 `dev`（R-511 / SPEC-016）：shots v2、rhythm、transitions、cadence、motion、kenburns、composition、overlays、embeddedAssets、beatGrid、sections，以及通用 `probe --cap`。
> 已落地（2026-12-05，`feat/design-docs-closure`）：色彩参考 look 可提取并应用到新素材（SPEC-015：`look make|list|show|rm|apply|check`、Studio `/looks` 与 ColorDesk `looks` 页签）；`audio-map/0` 由 `buildAudioMap` 从已有音频证据投影产出（`packages/breakdown/src/audio-map.mjs`，`analysis index` 与宿主查询可读）。
> 未落地：§5.1 的 breakdown sheet（`layers.technical/structure/content/...`）没有文件或模块；内容轴（hook、scene/VLM、叙事、情绪）为空；§5 的完整 `audio-evidence/0`（独立 `evidence`/`labels`/`relations`/`features` 数组与 `grids`）与 M/L/R 分层未做；§5.7 P4 的 Agent 消费告警与固定评测语料未做。
> 关联：R-511、R-512、R-503、[RES-001](../research/2026-11-23-audio-breakdown-research.zh-CN.md)、[RES-002](../research/2026-11-23-color-breakdown-research.zh-CN.md)、[RES-003](../research/2026-11-23-audio-breakdown-measurement.zh-CN.md)、[SPEC-005](2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-007](2026-11-20-roadmap.zh-CN.md)
> 日期：2026-11-23
> 范围：参考片理解、视频拆解粒度、色彩复刻、音频拆解、Agent 观察接口
> 不做什么：本轮不做全自动成片、不训练自有模型、不把“LLM 能看/能听”当成默认能力、不把分析结果写进 `film.html`

## 0. 结论

1. **下一轮分两条线，共用一套数据模型和评测集**：视觉线是“视频拆解粒度 + 色彩复刻”；音频线是“Audio Map + 与视频相关的音频事实”。两条线都输出带时间戳、方法来源、置信度的“拆解单”（breakdown sheet）。
2. **先测粒度，再谈复刻。** 视频拆解分两根轴：内容轴（hook、场景、叙事节拍、主体/动作、情绪、画面文字）和机械化结构轴（镜头切点/时长、剪辑节奏、运镜、构图、灯光、色彩分布、转场、运动）。先回答“LLM/工具到底能拆到哪一级”，再决定哪些能力可以产品化。
3. **粒度假设**：机械化结构在镜头级用确定性工具最可靠；内容语义在场景级较可靠；帧级/亚秒级语义不可靠；hook 是判断型任务，需要评分标准和多模态证据，不能承诺“自动识别爆款开头”。
4. **色彩复刻拆成两个可测部分**：A. 拆解（参考片 → 调色模板）；B. 复刻（模板 → 新素材，和参考片比）。先定模板格式，再建两条独立评测线；失败要能归因到“没拆准”还是“没复刻准”。
5. **色彩拆解以确定性统计为主、LLM 为辅**：镜头切分 → 每镜头 Lab 统计/调色板/直方图/肤色/高光阴影 → 拟合 ops（ACEScct）或烘焙 3D LUT；LLM 只负责风格描述和候选参数，不做像素数学。
6. **音频不是“让 LLM 听”，而是“把声音变成时间线上的事实”。** Audio Map 记录语音/音乐/环境声/静音分段、词级转写、说话人、拍点、事件、响度、置信度和方法来源；Agent 读事实、按区间追问。没有 `.vtt` 不再是阻塞点。[RES-001](../research/2026-11-23-audio-breakdown-research.zh-CN.md) 给出了选型，[RES-003](../research/2026-11-23-audio-breakdown-measurement.zh-CN.md) 给出了 17 段素材上的实测边界。
7. **音频 LLM 只做可选增强。** 公开基准显示 LALM 整体准确率仍有限（MMAU-Pro：Gemini 2.5 Flash 59.2%，Audio Flamingo 3 51.7%），音乐感知在部分任务接近随机；AF3 权重非商用，Qwen3-Omni 本地显存需求很高。默认交付必须能在 MIT/Apache/BSD 工具链上跑通。
8. **每条事实都要能说清“谁测的、多准、什么时候失效”。** 没有分析结果就报 `not-analyzed`；低置信只进候选；剧本必须和 ASR 对齐后才能用；没有拍点不许说“卡点”。
9. **输出顺序：JSON → 文本 → UI。** 分析结果按媒体指纹缓存；只读、可重算、可删除；不写进项目文档。UI 最后做，先让 Agent 和评测用起来。
10. **阶段性任务**：P0 基线与拆解单格式 → P1 视频粒度探针 → P2 色彩拆解/复刻 → P3 Audio Map 与音画事实 → P4 Agent 接入与全量评测。每阶段有退出指标，达不到就停在上一阶段，不靠提示词硬撑。

## 1. 现象与证据

### 1.1 用户意图

- 色彩方向已经落到项目记忆中：把参考片的调色/滤镜拆成模板，再一键应用到别的素材；明确分成“拆解能力”和“复刻能力”两条可测线。
- 新方向是音频：音频对 LLM 是黑盒；没有 `.vtt` 时，Agent 要么读剧本、要么瞎猜。需要把音频拆到 Agent 能据此做判断的粒度。
- 视频方向需要先做粒度探针：内容轴和机械化结构轴分别能拆到什么程度，例如“一个视频的 hook 点”和“一个视频的色彩分布”。

### 1.2 代码现状

| 能力 | 现有落点 | 已经有的 | 还缺的 |
| --- | --- | --- | --- |
| 素材探测 | `packages/openfilm/src/inspect.mjs` | 时长、编码、音轨、响度、角色推断 | 时间线级事实 |
| 素材清单 | `packages/openfilm/src/manifest.mjs` | `.film/assets.json`、role、coverage | 音频/镜头/色彩分析挂载 |
| 成片检查 | `packages/openfilm/src/look.mjs`、`look-json.mjs` | 抽帧、联系表、LUFS、`music-not-analyzed` 等警告 | 区间事实、音频地图、音频警告扩展 |
| 转写 | `packages/openfilm/src/local-asr.mjs`、`studio/server/get.mjs` | 本地 Whisper、词级时间戳、同名 `.vtt`、跳过未过期 | 区间转写、说话人、语言置信度、与剧本对齐 |
| 镜头 | `packages/openfilm/studio/server/clip-tools.mjs` | ffmpeg scene score 取切点 | 稳定 JSON、关键帧、转场分类、与音频对齐 |
| 色彩 | `packages/openfilm/src/color/*`、`video-lut.mjs`、`studio/ui/src/plugins/color/ColorDesk.tsx`、`studio/ui/src/lib/grade.ts`、`clip-color.ts` | ACEScct 调色、ops、LUT 烘焙、Studio 调色台 | 参考片拆解、模板格式、复刻评测 |
| 音频语义 | 无 | 只有整片响度和 ASR | Audio Map、拍点、事件、音画关系 |

### 1.3 外部证据

- **视频拆解不能假设模型天然会**：Leum-VL（arXiv 2603.20354）指出多模态模型能描述场景和读屏上文字，但识别 hook、剪辑理由、镜头张力、包装线索仍很弱；VEBench（arXiv 2605.03276）显示模型与人类编辑认知差距显著；CineTechBench（arXiv 2505.15145）把镜头规模、角度、构图、运镜、灯光、色彩、焦距拆成 7 个可评测维度。这说明“内容轴”和“机械化结构轴”必须分开测。
- **音频理解仍有明显上限**：MMAU（arXiv 2410.19168）上 Gemini Pro 1.5 为 52.97%、Qwen2-Audio 为 52.50%；MMAU-Pro（arXiv 2508.13992）上 Gemini 2.5 Flash 为 59.2%、Audio Flamingo 3 为 51.7%；MUSE（arXiv 2510.19055）发现多个音频 LLM 在部分音乐感知任务上接近随机。详见 [RES-001](../research/2026-11-23-audio-breakdown-research.zh-CN.md)。
- **色彩迁移有成熟方法但需要产品化约束**：颜色迁移/风格迁移综述（arXiv 2204.13339）、颜色单应（arXiv 1608.01505）、调色板分解（arXiv 1804.01225）都说明“参考 → 目标”的颜色变换可以分解、复用和可视化；用户案例研究（arXiv 2007.08948）强调过程可见性对满意度的重要性。产品上应把模板参数化、可编辑、可回退，而不是黑盒一键。

### 1.4 失败模式

1. **把“看过”当“看懂”**：抽了帧、算了一个 BPM，就声称理解了节奏和情绪。
2. **把“剧本”当“音频”**：剧本旧了、缺段、没有时间戳，Agent 仍照读。
3. **把“整片事实”当“区间事实”**：只有整片 LUFS 和整文件转写，无法回答“第 12–16 秒发生了什么”。
4. **把“估计”当“测量”**：BPM 估计、音乐段落、情绪标签没有 `estimated` 标记。
5. **把“参考”当“素材”**：参考片的颜色/音频被直接剪进成片；R-503 已有 `reference-used` 警告，但色彩/音频拆解会放大这个风险。
6. **没有回滚**：分析结果写进项目文档，模型一换就不可复现。

## 2. 目标与非目标

### 2.1 目标

- **G1 拆解单**：为一段参考视频产出统一的 `breakdown sheet`，覆盖技术、结构、内容、机械化结构、音频五层；每条事实带时间范围、方法、置信度。
- **G2 粒度答案**：用固定语料和人工标注，回答“内容轴/机械化结构轴在不同表示下能拆到什么粒度”，形成一张可复用的能力表。
- **G3 色彩模板**：定义可读、可编辑、可回退的 `grade-template.json`；完成“参考片 → 模板”和“模板 → 新素材”两条评测。
- **G4 Audio Map**：定义并实现 Audio Map v0/v1，让 Agent 在没有 `.vtt` 时也能回答时间线音频问题。
- **G5 音画关系**：为每个镜头产出音频画像，计算切点-拍点对齐；画内/画外语音在没有证据时保持 `unknown`。
- **G6 Agent 规则**：把“没分析就不猜、估计要标注、剧本要校验、低置信要问人”写进 skill 和 `look --json` 警告。

### 2.2 非目标

- 不做全自动剪辑/自动成片；拆解单是观察层，不是决策层。
- 不训练/微调自有视觉或音频模型；只做选型和集成。
- 不默认上传素材到云端；云端增强必须用户显式开启并告知费用/内容。
- 不承诺帧级语义、逐帧情绪、逐帧画内/画外判断。
- 不把“爆款 hook”做成确定性的预测模型；只做可解释的候选和评分。
- 不在本轮解决版权识别、音乐授权、平台合规的完整流程。

## 3. 用户流程

```text
用户放入参考片
  → 系统登记素材（manifest，role=reference）
  → 用户选择“拆解参考片”
  → 系统跑 L0/L1/L2（确定性）→ 可选 L3/L4/L5（模型/增强）
  → 生成 breakdown sheet（JSON）+ 人类可读摘要
  → 用户看到：镜头表、色彩分布、音频地图、hook 候选、置信度/缺口
  → 用户选择：
       A. 提取色彩模板 → 应用到新素材 → 对比参考片 → 调整强度/局部
       B. 让 Agent 基于拆解单回答/选段/复刻
       C. 关闭/删除分析缓存
  → 失败时：显示哪一层没跑、为什么、下一步（重试/换模型/只保留已得事实）
```

关键交互原则：

- 拆解单是“证据”，不是“结论”；UI 上把 `measured` / `estimated` / `unknown` 分开显示。
- 任何一键复刻都先给预览和差异图，不直接覆盖原素材。
- 参考片默认不可上时间线；拆解不会改变 `role`。

## 4. 状态与失败恢复

| 状态 | 含义 | 用户看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| `not-analyzed` | 还没有拆解结果 | “未分析” | 点击分析，或让 Agent 先分析 | 缓存缺失 |
| `analyzing` | 正在跑某一层 | 进度/当前层 | 等待或取消 | 任务状态 |
| `partial` | 部分层完成，部分失败 | 已得事实 + 缺失层 | 重试失败层，或只用已得事实 | `layers.*.status` |
| `ready` | 全部请求层完成 | 摘要 + 置信度 | 使用/导出模板 | `provenance` |
| `stale` | 素材字节变化，缓存过期 | “素材已变化，需重算” | 重算；旧结果不参与判断 | sha256 不一致 |
| `low-confidence` | 有结果但低于阈值 | 标“低置信” | 换模型/换参数/人工确认 | `confidence` |
| `unsupported` | 当前环境/模型不支持该层 | 说明缺什么 | 安装本地模型/开启云端/跳过 | `gaps` |
| `failed` | 分析失败 | 错误原因 + 重试 | 重试/换方法/跳过 | 日志/`error` |

没有“只有成功/失败”的状态；每一层都可以独立重试、跳过或换方法。

## 5. 方案

### 5.1 拆解单（breakdown sheet）

一份 JSON，按层组织；所有时间都用源时间秒（3 位小数，左闭右开），与 R-503 的约定一致。

```jsonc
{
  "version": 1,
  "source": { "path": "reference/r1.mp4", "sha256": "...", "duration": 731.136, "width": 1920, "height": 1200, "fps": 60 },
  "timebase": "source-seconds",
  "layers": {
    "technical": {
      "status": "ready",
      "video": { "codec": "h264", "bitrate": 108000000 },
      "audio": { "codec": "aac", "channels": 2, "sampleRate": 48000 },
      "loudness": { "integrated": -14.2, "truePeak": -1.1 }
    },
    "structure": {
      "status": "ready",
      "shots": [
        { "id": "s1", "start": 0.0, "end": 4.2, "keyframe": "cache/r1/s1.jpg", "transition": "cut", "confidence": 0.86 }
      ]
    },
    "content": {
      "status": "partial",
      "scenes": [
        { "id": "c1", "start": 0.0, "end": 18.0, "summary": "座舱内景，人物操作面板", "method": "vlm", "confidence": 0.62 }
      ],
      "hook": {
        "range": [0.0, 3.0],
        "candidates": [
          { "kind": "visual", "text": "近距离仪表盘 + 快速推镜", "score": 0.7, "method": "rubric+vlm", "confidence": 0.5 }
        ]
      },
      "narrative": [
        { "start": 0.0, "end": 18.0, "role": "setup", "summary": "建立环境与人物", "confidence": 0.55 }
      ],
      "subjects": [
        { "id": "p1", "name": "人物 1", "appear": [[0.0, 18.0]], "confidence": 0.6 }
      ],
      "onScreenText": [
        { "start": 2.0, "end": 4.0, "text": "示例字幕", "confidence": 0.8 }
      ]
    },
    "mechanical": {
      "status": "ready",
      "rhythm": { "cutsPerMinute": 18.4, "medianShotSeconds": 2.8, "shortestShotSeconds": 0.4, "longestShotSeconds": 8.1 },
      "camera": [
        { "shot": "s1", "movement": "push-in", "confidence": 0.55 }
      ],
      "composition": [
        { "shot": "s1", "shotScale": "close-up", "angle": "eye-level", "confidence": 0.6 }
      ],
      "lighting": [
        { "shot": "s1", "key": "low-key", "contrast": 0.72, "confidence": 0.5 }
      ],
      "color": {
        "palette": ["#1b2430", "#c97b4a", "#e8dcc8"],
        "temperature": "warm",
        "saturation": 0.64,
        "contrast": 0.71,
        "perShot": [
          { "shot": "s1", "labMean": [32.1, 8.4, 12.7], "labStd": [14.2, 6.1, 9.8], "confidence": 0.8 }
        ]
      },
      "transitions": [
        { "start": 4.2, "end": 4.2, "kind": "cut", "confidence": 0.9 }
      ],
      "motion": [
        { "shot": "s1", "intensity": 0.42, "confidence": 0.7 }
      ]
    },
    "audio": {
      "status": "partial",
      "map": "cache/analysis/<fingerprint>/audio-map.json",
      "summary": "0–4.2 人声；4.2–18 音乐；18–20 静音",
      "confidence": 0.78
    }
  },
  "provenance": [
    { "layer": "structure.shots", "method": "ffmpeg-scene-score", "version": "6.x", "at": "2026-11-23T10:00:00Z" },
    { "layer": "content.scenes", "method": "gemini-video", "version": "2.5-flash", "at": "..." }
  ],
  "gaps": [
    { "layer": "content.narrative", "start": 18.0, "end": 42.0, "reason": "low-confidence" }
  ]
}
```

字段原则：

- **时间范围**：每条事实都有 `start`/`end`；没有时间范围的事实只能放在 `summary`，不能当区间证据。
- **方法来源**：`method` 必填；同一事实有多种方法时列数组，并给综合置信度。
- **置信度**：`0–1` 或 `high/medium/low`，语义在实现时固定；低置信事实不进入 Agent 的“确定事实”。
- **缺口**：`gaps` 显式记录没分析/分析失败的区间，避免把空白当静音/黑场。
- **可编辑**：用户改过的字段（如 hook 判断、场景摘要）不被重扫覆盖；与 `manifest` 的 role 覆盖同一原则。
- **不写进 `film.html`**：拆解单是缓存/项目附属文件，不是时间线真值。

### 5.2 视频粒度探针（P1）

#### 两根轴

| 轴 | 属性 | 例子 | 主要方法 | 预期可靠粒度 |
| --- | --- | --- | --- | --- |
| 内容 | hook | 开头 3 秒是否有视觉/听觉钩子 | 规则 + VLM + 评分标准 | 整段判断（候选），不是精确秒 |
| 内容 | 场景/主题 | 座舱、编队、爆炸、花、日出 | VLM + 关键帧 | 场景级 |
| 内容 | 叙事节拍 | setup / conflict / climax / resolution | VLM + 转写 | 场景级，主观 |
| 内容 | 主体/动作 | 谁、在做什么 | 检测 + VLM | 镜头级 |
| 内容 | 情绪 | 紧张、平静、兴奋 | VLM + 音频情绪 | 场景级，低置信 |
| 内容 | 画面文字 | 字幕、标语、UI | OCR | 帧级（可精确） |
| 机械化 | 镜头切点/时长 | 切点、镜头长度分布 | ffmpeg scene score / TransNetV2 | 镜头级（高） |
| 机械化 | 剪辑节奏 | cuts/min、中位镜头长度 | 由切点计算 | 镜头级（高） |
| 机械化 | 运镜 | 推、拉、摇、移、手持 | 光流/相机运动估计 + VLM | 镜头级（中） |
| 机械化 | 构图 | 景别、角度、三分法 | VLM / 专用分类器 | 镜头级（中） |
| 机械化 | 灯光 | 高调/低调、对比度、方向 | 图像统计 + VLM | 镜头级（中） |
| 机械化 | 色彩分布 | 调色板、色温、饱和度、对比度 | Lab 统计 + k-means + 直方图 | 镜头级（高） |
| 机械化 | 转场 | 切、叠化、划像、黑场 | 切点检测 + 帧差 | 镜头级（中高） |
| 机械化 | 运动强度 | 画面运动量 | 光流/帧差 | 镜头级（高） |
| 机械化 | 技术规格 | 分辨率、fps、宽高比 | ffprobe | 文件级（确定） |

#### 三种表示

1. **整片一次问**：把整段视频/等距帧给 VLM，要求输出结构化拆解。
2. **分段问**：先切镜头/场景，再对每段问同样的问题。
3. **工具事实 + LLM 总结**：确定性工具先产出切点、色彩统计、OCR、音频事实；LLM 只做归类和摘要。

#### 评测

- 语料：10–20 段，覆盖口播、混剪、广告、Vlog、教程、纯画面、参考片。
- 人工标注：镜头边界、景别/角度、运镜、色彩统计、hook 判断、场景摘要。
- 指标：边界 F1（±0.1 s / ±0.5 s）、属性准确率、时间 IoU、幻觉率、多次运行稳定性、成本/延迟。
- 产出：一张 **“属性 × 表示 × 粒度 × 准确率”** 的能力表；这张表决定后续产品承诺的边界。

#### 退出条件

- 能明确回答：哪些属性可以自动标“确定”，哪些只能标“候选”，哪些必须人工确认。
- 对 hook 至少给出可复现的评分标准和一致性（两人标注/两次运行）。

### 5.3 色彩拆解与复刻（P2）

#### 模板格式

```jsonc
{
  "version": 1,
  "id": "grade/ref-r1-warm-teal",
  "source": { "path": "reference/r1.mp4", "sha256": "...", "shots": 42 },
  "workingSpace": "ACEScct",
  "global": {
    "description": "暖高光、青阴影、低饱和肤色",
    "temperature": "warm",
    "saturation": 0.82,
    "contrast": 1.08,
    "confidence": 0.74
  },
  "perShot": [
    { "shot": "s1", "labMean": [32.1, 8.4, 12.7], "labStd": [14.2, 6.1, 9.8], "weight": 1.0 }
  ],
  "ops": [
    { "kind": "balance", "shadows": [0.98, 1.0, 1.06], "highlights": [1.06, 1.02, 0.96] },
    { "kind": "saturation", "value": 0.82 },
    { "kind": "curve", "channel": "all", "points": [[0, 0], [0.25, 0.22], [0.75, 0.8], [1, 1]] }
  ],
  "lut": { "path": "cache/grades/ref-r1.cube", "size": 33, "shaper": "log2" },
  "palette": ["#1b2430", "#c97b4a", "#e8dcc8"],
  "confidence": 0.71
}
```

- `ops` 和 `lut` 二选一或并存：`ops` 可编辑、可解释；`lut` 更贴近参考，但可读性差。默认先 `ops`，拟合不足时再烘焙 `lut`。
- 模板必须能在 `packages/openfilm/src/color/ops.mjs` 的 `compile`/`bake` 和 `video-lut.mjs` 上跑通；Studio 的 `grade.ts`/`clip-color.ts` 可以预览。
- 模板只描述“颜色”，不描述主体/构图；不要把参考片的物体颜色当成全局调色。

#### 拆解流程

```text
参考片
  → 镜头切分（复用 scene score / TransNetV2）
  → 每镜头色彩统计：Lab 均值/方差、分位数、饱和度、对比度、色温、
     肤色区域、高光/阴影染色、调色板 k-means、直方图
  → 拟合候选 ops（曝光/对比/饱和/平衡/曲线）
  → 不够则烘焙 3D LUT（带 log2 shaper，保留高光/阴影精度）
  → LLM 生成风格描述 + 候选参数（可选，需置信度）
  → 人工确认/调整 → 模板
```

#### 复刻流程

```text
新素材
  → 镜头切分
  → 应用模板（全局 + 每镜头适配强度）
  → 预览差异图：参考统计 vs 结果统计、ΔE、直方图距离
  → 用户调整强度/局部排除（肤色、品牌色、字幕）
  → 导出（预览与导出使用同一套 ops/LUT）
```

#### 两条评测线

| 评测线 | 输入 | 输出 | 指标 |
| --- | --- | --- | --- |
| 拆解准确度 | 参考片 | 模板 | 每镜头 Lab 均值/方差误差、调色板距离、色温/饱和度/对比度误差、ops 拟合残差 |
| 复刻保真度 | 模板 + 新素材 | 成片 | 与参考片的 ΔE00、直方图距离、SSIM（颜色通道）、人工 A/B 偏好 |

关键：两条线分开报告。拆解准但复刻差，说明渲染/适配有问题；复刻像但拆解不稳，说明模板过拟合参考片，换素材会崩。

色彩方向的实测数据、模板格式与阶段阈值见 [RES-002](../research/2026-11-23-color-breakdown-research.zh-CN.md)；色彩/空间/时间/封装四层的原子能力盘点与模板生态路线见 [RES-004](../research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md)；把 `ops` 定义为受限注册表的 `look` 树、以及“从像素只能还原函数、不能还原结构”的逆向边界见 [RES-007](../research/2026-11-24-color-as-readable-tree.zh-CN.md)。对本章的直接影响：

- 默认模板用 17 点分通道曲线 + 饱和度，不默认 LUT；LUT 从模板烘焙，而不是从素材像素对烘焙。
- 评测必须同时看联合分布（调色板/色相）与高光裁切；只对齐 Lab 均值会出现“均值对、颜色关系变差”。
- 模板要带 coverage/stability/fitResidual/contentRisk 四项置信度；per-shot 只给权重，默认不自动归一化。
- 默认强度 0.75；肤色/品牌色/字幕保护是一等字段，YCbCr 肤色规则不能当生产保护。

#### 退出条件

- 同一参考片重复拆解，模板参数稳定（镜头级统计波动可解释）。
- 模板应用到 3 段不同素材，颜色差异可量化，且用户能在 Studio 里调整强度并回退。
- 至少一条自动化测试覆盖“ops → LUT → 采样”的数值一致性。

### 5.4 音频拆解与 Audio Map（P3）

完整调研见 [RES-001](../research/2026-11-23-audio-breakdown-research.zh-CN.md)，17 段素材的实测边界见 [RES-003](../research/2026-11-23-audio-breakdown-measurement.zh-CN.md)，树形表示、逐层可逆性与“描述/重排”两种闭环见 [RES-006](../research/2026-11-24-audio-as-readable-tree.zh-CN.md)。本节只定产品边界。

#### 分层

| 层 | 产出 | 默认方法 | 是否可选 |
| --- | --- | --- | --- |
| L0 物理量 | 时长、响度、true peak、短期响度 | `ffmpeg ebur128` / `astats` | 否 |
| L1 时间分段 | speech / music / ambient / silence / mixed | `silencedetect` + Silero VAD + 能量规则 | 否 |
| L2 语音语义 | 词级转写、语言、说话人、情绪、AI 声明 | 本地 Whisper（现有）→ WhisperX/SenseVoice（候选） | 说话人/情绪可选 |
| L3 音乐结构 | BPM、拍点、小节、段落、标签 | Beat This!、All-In-One、CLAP | 是 |
| L4 声音事件 | AudioSet 类别、区间、caption | YAMNet / PANNs / CLAP / LALM | 是 |
| L5 音画关系 | 每镜头音频画像、切点-拍点对齐、画内/画外 | 镜头 + L1/L3/L4；ASD 可选 | 是 |

#### 数据与接口

- 文件：`.film/cache/analysis/<fingerprint>/audio-map.json` 和 `audio-contact.png`。
- CLI：`openfilm audio map <src> --json`、`openfilm audio ask <src> --range a-b --json`、`openfilm audio beats <src> --json`。
- `look --json` 增加音频摘要和警告：`audio-not-analyzed`、`transcript-stale`、`beats-not-analyzed`、`audio-claim-unverified`。
- Agent 默认读文本渲染（一行一段，最多 20 行/素材），需要细节时按区间查询。

#### 没有 `.vtt` 时

1. 现场转写，产出词级时间戳。
2. 有剧本/字幕时，做对齐：一致标 `script+asr`，冲突标 `conflict`，听不清标 `uncertain`。
3. 低置信段不进入“确定事实”；Agent 必须问人或明确说“听不清”。
4. 没有音频分析时，`look --json` 报 `audio-not-analyzed`，Agent 不得声称“卡点/有 BGM/没人说话”。

#### 与视频相关的产出

- 每镜头音频画像：有无语音、音乐、环境声、静音；主导声音类型；响度。
- 切点-拍点对齐：强对齐（±80 ms）、弱对齐（±150 ms）、未对齐；只在有拍点时输出。
- 画内/画外语音：没有 ASD 时标 `unknown`，不猜测。
- 开头 hook 的音频证据：前 3 秒的语音/音乐/事件/响度，不直接给“爆款”结论。
- 音乐 drop 与切点：有结构/能量证据时给候选，标 `estimated`。

#### 退出条件

- 在没有 `.vtt` 的素材上，Agent 能回答“谁在什么时候说话、哪里是音乐、哪里静音、拍点在哪”并给出时间范围。
- 中文 CER、边界 F1、拍点 F1 达到 [RES-001](../research/2026-11-23-audio-breakdown-research.zh-CN.md) §6.4 的草案阈值；[RES-003](../research/2026-11-23-audio-breakdown-measurement.zh-CN.md) §8 已给出实测值：语音边界 F1 0.652、中文 CER 27.59%、拍点/BPM 无真值不可测，均为**明确不达标或不可测**，不得对外承诺为已达标。
- 没有证据时，Agent 的回复里不出现“卡点/画内说话”等断言。

### 5.5 Agent 接入

- Skill 增补：
  - 做色彩/音频判断前，先读 `breakdown sheet` / `audio map`；
  - 引用事实必须带时间范围和置信度；
  - `estimated` 不能写成确定；
  - 没有分析结果时先分析或问人，不猜；
  - 云端分析前说明上传内容和费用。
- `look --json` 警告扩展；警告码要能被 Agent 直接转换为“下一步做什么”。
- 评测：同一批问题分别给“无拆解单”“有拆解单”“有拆解单 + 区间查询”三种条件，比较答案准确率和幻觉率。

### 5.6 涉及模块

| 模块 | 改动 | 风险 |
| --- | --- | --- |
| `packages/openfilm/src/breakdown.mjs`（新） | 拆解单读写、分层状态、缓存 | 新文件；需与 manifest 对齐 |
| `packages/openfilm/src/audio-map.mjs`（新） | 音频分段、响度曲线、Text render、查询 | 依赖 ffmpeg/VAD |
| `packages/openfilm/src/audio-events.mjs`（新，可选） | YAMNet/PANNs/CLAP 适配 | 模型体积/许可 |
| `packages/openfilm/src/beats.mjs`（新，可选） | Beat This! 适配 | Python/ONNX 选型 |
| `packages/openfilm/src/color/decompose.mjs`（新） | 参考片色彩统计与模板拟合 | 与现有 `color/*` 对齐 |
| `packages/openfilm/src/look-json.mjs` | 增加音频/拆解警告 | 保持向后兼容 |
| `packages/openfilm/src/local-models.mjs` | 新模型条目（VAD/事件/拍点） | 下载体积/首次使用 |
| `packages/openfilm/studio/server/get.mjs` | `get asr --range`、音频/拆解 verb | 超时与确认门 |
| `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx` | 一键提取/应用模板 | UI 工作量 |
| `packages/openfilm/manual/film/SKILL.md`、`SYSTEM_PROMPT.md` | 观察/引用规则 | 提示词膨胀 |
| `skills/openfilm/SKILL.md` | 产品 skill 的能力说明 | 与 manual 重复 |

### 5.7 阶段性任务

| 阶段 | 任务 | 产出 | 退出指标 |
| --- | --- | --- | --- |
| P0 基线 | 固定评测语料与标注；定义 `breakdown sheet` / `audio-map` JSON；确认现有 `inspect`/`manifest`/`look --json`/`get asr` 的行为 | 语料清单、标注文件、schema v0、基线报告 | 10 段素材可重复跑；schema 通过单元测试 |
| P1 视频粒度探针 | 内容轴/机械化结构轴分别跑“整片/分段/工具事实+LLM”三种表示；标注 hook、镜头、色彩、构图 | 能力表（属性 × 表示 × 粒度 × 准确率）、“能拆/只能候选/不能拆”清单 | 关键属性有量化结论；hook 评分一致性可接受 |
| P2 色彩拆解/复刻 | 镜头统计、ops 拟合、LUT 烘焙、模板格式、Studio 预览、两条评测线 | `grade-template.json`、拆解/复刻报告、可回退的预览 | 重复拆解稳定；3 段新素材可量化复刻；数值一致性测试通过 |
| P3 Audio Map | L0/L1/L2 先落地；L3/L4/L5 可选；文本渲染、区间查询、音频联络表；中文 CER/边界/拍点实测 | `audio-map.json`、`openfilm audio` CLI、音画事实、评测报告 | 无 `.vtt` 也能回答四类问题；阈值达标或明确不达标 |
| P4 Agent 接入/全量评测 | skill/提示词规则、`look --json` 警告、三条件对比评测、失败归因 | 评测报告、Agent 规则、回归用例 | 有拆解单时准确率显著上升、幻觉率下降；无证据断言为 0 |

**阶段门禁**：

- P1 没有量化结论，不进入 P2 的“产品化承诺”；可以先做技术验证，但不能对外说“能拆到镜头级”。
- P2 拆解/复刻两条线必须分开报告；不能只展示最好看的一侧。
- P3 先做本地确定性版本；LALM/云端是可选增强，不作为门槛。
- 每阶段结束更新本文、[RES-001](../research/2026-11-23-audio-breakdown-research.zh-CN.md) 与 [RES-003](../research/2026-11-23-audio-breakdown-measurement.zh-CN.md) 的“实测结果”，把推测改成证据；P3 的退出指标以 RES-003 的实测值为准。

### 5.8 兼容与回滚

- 所有分析结果是缓存：删除 `.film/cache/analysis/<fingerprint>/` 即回滚；`film.html` 不变。
- `manifest` 的 `role`/`origin`/`rights` 用户覆盖不被重扫覆盖；拆解单同理。
- CLI `--json` 带 `version`；新增字段只增不改，破坏性变更升版本。
- 本地模型可关闭/卸载；关闭后相关层标 `unsupported`，不阻塞其他层。
- 云端增强默认关闭；关闭后只用本地结果，已有云端结果标 `from-cloud`，可一键清除。

## 6. 测试与验收

### 6.1 自动化

- schema 测试：`breakdown sheet` / `audio-map` 的必填字段、时间范围、置信度范围。
- 边界 fixture：前 10 秒说话、中间音乐、最后静音；边界误差 ≤0.3 s。
- 色彩数值测试：`ops → LUT → 采样` 与直接 `compile` 的一致性；同一模板重复应用结果一致。
- 缓存测试：素材字节变化 → `stale`；删除缓存 → `not-analyzed`；用户覆盖不被重扫覆盖。
- 不猜规则测试：无分析结果时 `look --json` 报对应警告；Agent 输出不出现禁止断言（可用快照/规则测试）。
- 区间查询测试：`audio ask --range` 只返回区间内事实，时间换算正确。

### 6.2 评测集

| 案例 | 来源 | 主要检查 |
| --- | --- | --- |
| 中文口播 + BGM | 新建 3–5 分钟 | 中文 CER、词级时间、语音/音乐边界 |
| 长素材混剪 | R-503 的 731 秒案例 | 镜头、音频、hook、coverage |
| 双人访谈 | 新建 3–5 分钟 | 说话人、重叠语音 |
| 30 秒广告 | 新建 | hook、节奏、音乐 drop、色彩 |
| 纯音乐 | CC0 曲目 | BPM、拍点、结构 |
| 无声视频 | 新建 1 分钟 | 静音/无音轨 |
| 参考片 + 新素材 | R-503 §8.2 目录结构 | 色彩拆解/复刻、reference-used |
| 方言/噪声 | 新建 1–2 分钟 | 低置信、失败恢复 |

每个案例记录：命令序列、拆解单 diff、`look --json` 警告、人工打分（1–5）、耗时/成本。

### 6.3 手工冒烟

- [ ] 干净环境：无缓存、无本地模型 → 显示 `not-analyzed`，引导安装/分析。
- [ ] 升级环境：旧 manifest / 旧缓存 → 可读或明确 `stale`，不崩。
- [ ] 失败路径：ffmpeg 缺失、模型下载失败、云端超时 → 可重试/跳过/只用已得事实。
- [ ] 多素材：参考片与正片同目录 → `role` 正确，参考片不直接上时间线。
- [ ] 隐私：云端关闭时不上传；开启时明确提示上传内容和费用。
- [ ] 回滚：删除缓存、关闭模型、恢复模板 → 结果回到分析前。

## 7. 开放问题

| 问题 | 影响 | 需要谁决定 |
| --- | --- | --- |
| 视频拆解用云端 Gemini 还是本地 Qwen-VL/其他？ | 成本、隐私、质量 | 实测 + 产品 |
| 本地 Whisper 中文 CER 是否够用？是否引入 SenseVoice/FunASR？ | 音频线的基础质量 | 实测 |
| Beat This!/All-In-One/pyannote 是否允许 Python 侧车？ | 打包体积、Windows 兼容 | 工程/产品 |
| 色彩模板用 ops、LUT 还是混合？ | 可编辑性 vs 保真度 | 实测（RES-002 倾向 17 点曲线，LUT 仅作交付）+ 用户 |
| hook 的评分标准如何定义和校准？ | 能否对外承诺“识别 hook” | 产品/内容 |
| 画内/画外语音是否做 ASD？ | 成本/收益 | 产品 |
| 云端音频/视频上传的告知、计费、留存策略 | 合规/隐私 | 产品/法务 |
| 分析缓存的失效粒度（整份/按层） | 大素材重算成本 | 工程 |
| 多说话人重叠、方言、强噪声的失败如何呈现？ | 用户体验 | 设计 |
| 参考片的版权/授权如何与拆解结果关联？ | 发布合规 | 法务 |
| 拆解单是否允许 Agent 写？写哪些字段？ | 人机合并复杂度 | 工程 |

## 8. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-23 | 初稿 | 记录下一轮意图：视频粒度探针、色彩复刻、音频拆解；补充阶段性任务与验收指标 |

## 9. 与路线图的关系

- 音频 L0–L1 对应 [SPEC-007](2026-11-20-roadmap.zh-CN.md) M2 的 `audio-map`；L3 对应 M2 的 `beats`/段落；L5 对应 M2-6 的“区间文字事实”和 M4 的 duck 依据。
- 镜头/素材清单对应 M2-3 `shots` 和 M3-1 `manifest`；本文不重复这些里程碑，只把它们作为拆解单的底层原子。
- 视频内容理解/镜头描述对应 M5-1/M5-2；本文的粒度探针应先于 M5 的产品承诺。
- 色彩复刻不在现有 M0–M6 中，是新增方向；若进入实现，应在 [SPEC-007](2026-11-20-roadmap.zh-CN.md) 增补里程碑，而不是塞进 M5。
- 需求登记：R-511（参考片拆解与同款复刻）、R-512（音频拆解与 Audio Map），见 [SPEC-000](2026-11-20-custom-client-design.zh-CN.md) §8.10。
