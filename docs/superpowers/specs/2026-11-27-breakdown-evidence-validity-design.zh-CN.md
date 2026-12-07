---
id: SPEC-017
title: 拆解证据的有效性、弃权与消费门控
type: spec
status: 草案
implementation: 已实现（2026-12-05，M1–M5；T1 未测）
date: 2026-11-27
related: [SPEC-013, SPEC-016, SPEC-018, RES-019, RES-018, R-511, R-513, R-517, R-518]
---

# 拆解证据的有效性、弃权与消费门控

> **实现进展（2026-12-05 回填 M2–M5）**：[实施计划](../plans/2026-12-05-validity-gate.zh-CN.md) 的 11 项已全部完成，验证见[闭环报告 §L4](../plans/2026-12-05-design-docs-closure-report.zh-CN.md)。
> - M2 标定：`src/calibration.mjs` 提供固定分桶、`nominalScore`、`calibrate()` 与内容派生的 `calibrationId`；`createBreakdown({ calibrationId })` 把它折进 `paramsHash`，记录只在标定时带该字段。T0 合成 6 个转场事件、全部命中，ECE 0.1634（欠自信）；数字见 `bench/results/2026-12-05-calibration.json`。**只证明 T0，不证明 T1 泛化。**
> - M3 sections：8 带、chroma（12 折）与线性能量三视图各自求 novelty 峰，±1 s 内 ≥2 视图一致的边界才发布；单视图留作 `candidates` 并告警 `unstable-structure`；`m` 带 `subsets`、`details[].support/score` 与 `segments[].energyP50`。
> - M4 provider：`ocr` 缺 provider 时不读帧、返回 `unsupported` + `no-ocr-provider`；`composition` 无人脸 provider 时 `l.shotScale = 'unsupported'` + `no-face-provider`；provider 在但空检出保留 `estimated`，不写成“干净”，破坏性 affordance 仍 blocked。
> - M5 联合置信：`src/joint.mjs` 的 `jointOf()` 在 `cadence.duplicateRatio ≥ 0.46` 或 `fpsHint ≤ 16` 时把 `motion`/`kenburns` 降为 `hypothesis` + `low-effective-fps`（纯投影，不改原记录）；`gate()` 的拒绝理由带 `evidence <id>: ` 前缀；`tag-card` 传入证据 ID；CLI 文本在 `gap` 行后列出被挡的 `delete-source`/`reframe`/`clean-reuse`。
> 仍未落地：T1 真实标注语料与跨语料留出评测、真实 OCR/人脸 provider 本体、按分辨率/帧率标定 motion、`delete-source` 的实际删除命令（门控只存在于 `gate()` 与卡片 affordance）。
>
> **实现进展（2026-11-27 落地 M1）**：生产侧 M1 与消费门控骨架已落地；M2 跨语料标定、M3 结构模型选择、M4 语义 provider、M5 联合置信顺延（已由 2026-12-05 回填补齐）。
> 已落地：6 值置信度与 cap 上限（`packages/breakdown/src/schema/evidence.mjs:5`、`execute.mjs:8-22`）；`unsupported` 不落库、不进卡（`index.mjs:137`、`materialize.mjs:37,304-308`）；缺 provider 时各 cap 返回 `unsupported|unverified|hypothesis`；拍点置换显著性（`caps/audio/beat-grid.mjs:42-57`）；tempo 候选八度（`caps/audio/tempo.mjs:60-69`）。
> 本次落地（[实施计划](../plans/2026-11-27-breakdown-evidence-validity.zh-CN.md)）：
> - 有效性模型：`packages/breakdown/src/validity.mjs` 的 `stateOf`（`model` → `hypothesis`，未知置信度报错）、§4.2 的 `CONSUMER_ACTIONS` 与 `gate()`（`allowed / limited / blocked`；`requiresHuman` 独立于 `allowed`；`reframe` / `clean-reuse` 另需 `semanticVerified`）、§4.3 的 12 个告警码与 `assertWarning`。
> - 区域竞争：触达左右两边且宽度 ≥ 0.9 的条带不再当 overlay；只剩条带的范围记 `rejectedBands` 并告警 `full-frame-band`（`caps/video/overlays.mjs`）。
> - 边界/类别分离：窗口不足 4 帧或模型 margin / 直方图不可分时输出 `kind:'unknown'` + `state:'hypothesis'` + `model-margin-low`（`caps/video/transitions.mjs`）。
> - 结构缺失：无稳定段落时返回 `hypothesis` + `insufficient-structure` / `unstable-structure`（`caps/audio/sections.mjs`）。
> - CLI 三态：`openfilm breakdown card` 的 `--json` 新增 `tagCard`，人类行新增 `facts` 计数与 `gap` 行；`enrich status` 同源（见 [SPEC-018](2026-11-27-complete-card-enrichment-design.zh-CN.md)）。
> 仍未落地：motion 按分辨率/帧率标定、`validatedOn/calibrationId`、`negative-unverified` 的生产者接入、区域竞争解释的完整假设集、跨语料留出评测。
> 测试：`packages/breakdown/test/validity.test.mjs`（13 例）、`overlays` / `transitions` / `sections` 的弃权用例、`packages/openfilm/src/breakdown-cli.test.mjs` 的 `tagCard` 断言。
> 风险：R-511 的 bench 仍硬编码 `project_wingman` 与真值（`bench/wingman.mjs:188,466-476`、`bench/beats-corpus.json:9-10`），违反 §5.4 的“不得按素材调参”。
> 关联：[RES-019](../research/2026-11-27-wingman-library-capability-measurement.zh-CN.md) 的实测失效面、[SPEC-016](2026-11-27-rea-capability-transfer-design.zh-CN.md) 迁入的能力契约、[SPEC-013](2026-11-24-portable-evidence-package-design.zh-CN.md) 的证据包与置信度模型、[RES-018](../research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md) 的能力分级。
> 日期：2026-11-27
> 范围：定义拆解能力的**通用有效性模型**：证据如何产生、如何竞争解释、何时弃权、消费者在什么置信级别下可以做什么；以及保证这些规则不靠单一批素材调参的评测与标定方法。
> 不做什么：本文件不逐条改阈值，不针对 `project_wingman` 写规则，不引入模型权重，不做自动剪辑、自动裁切或 Studio UI。

## 0. 结论

1. **实测暴露的是通用失效模式，不是素材特例。** 全宽稳定条带、深色纹理、录屏 UI、内嵌字幕、AI 复制帧、闪光、快切、长音乐结构缺失——这些在任何素材库都会出现。语料只证明模式存在，不参与规则设计。
2. **四个问题不是四个补丁，而是四个缺失的通用机制**：区域竞争解释、边界与类别分离、结构模型选择、跨能力联合置信。
3. **每个结论必须回答三件事**：测到了什么（evidence）→ 凭什么算这一类（model / hypothesis）→ 允许消费者拿它做什么（policy）。
4. **输出分成三类**：边界（boundary）、类别（label）、参数（parameter）。边界求高精度，类别允许弃权，参数必须带误差或残差。
5. **检测器从“阈值判定”升级为“竞争解释 + 反证”**：同一区域要同时被解释为黑边、overlay、嵌入素材、场景纹理；解释不清就弃权，而不是给最像的标签。
6. **阈值是标定产物，不是源码常量**：带语料版本、标注集、误差区间；换语料先重标定，禁止为单条素材加特判。
7. **泛化由跨语料留出评测保证**：合成真值、多来源真实标注、对抗样例；任何算法变更必须跨语料净收益，且不得在任一语料上超差。
8. **破坏性动作只接受已验证证据**：裁切、擦除、删段、重排只认 `exact` + 语义 provider 确认；`estimated` / `hypothesis` 只能做提示和候选。
9. **负向结论也需要覆盖度**：“未检出文字/水印”不等于“干净”；没有 provider 覆盖时只能说“未验证”，不能说“没有”。
10. **没到门槛的能力不注册或只暴露 `unsupported`**；缺 provider 的维度不伪装成空值或零值。

## 1. 背景：为什么不能逐条调阈值

### 1.1 实测失效模式

| 失效类 | RES-019 中的表现 | 共同根因 | 为什么调阈值会过拟合 |
| --- | --- | --- | --- |
| 全宽/全高稳定条带 | `deck` 的中段带被判 overlay | 只按区域稳定性打分，没有几何先验与反证 | 收紧面积上限会漏掉真实大面积水印，放宽就继续误报 |
| 深色但有纹理的区域 | `catapult` 甲板、`fall` 天空被判黑边 | 只按行/列平均亮度计长度 | 阈值随曝光和题材漂移，暗场素材必错 |
| 录屏 UI、内嵌字幕 | `pass` 的播放器、`a` 的字幕漏检 | 没有 OCR/文字证据，几何检测不区分语义 | 任何几何阈值都无法把“字幕”与“场景纹理”分开 |
| 硬切被判 wipe | `a` 10.183 s、`pass` 2.5 s | 窗口级模型比较被运动/闪光带偏；`duration` 直接取窗口长度 | 调分类阈值会牺牲真实的叠化/划像 |
| 长音乐没有段落 | 两首 240 s+ 各只 1 个边界 | 单一 novelty 阈值作用于整轨 | 放宽会在密集配乐上过分割，收紧就退化 |
| 慢推被判 static | `climb` 0.45 zoom/s | 绝对阈值不随分辨率、帧率、有效帧率标定 | 降低全局阈值会让手持抖动变成运动 |
| 低有效帧率影响运动 | AI 复制帧使帧差变小 | 能力彼此独立，没有联合置信 | 单独调 motion 会破坏正常素材 |

### 1.2 结论

这七行的共同点：**检测器缺少“解释竞争”和“弃权”**。每一条都能在单条素材上通过加 if 修好，但那样只是把测试语料写进代码。正确的做法是把判定升级为通用的假设检验，并用跨语料标定决定阈值。

## 2. 设计原则

1. **语料独立。** 任何规则必须能在不提及具体文件、项目或题材的前提下表述。`project_wingman` 只是 T1 语料之一。
2. **三层分离。** 测量（像素/帧/音频上的可复现量）→ 解释（几何、时序、模型比较）→ 策略（消费者能做什么）不得混在同一层。
3. **证据可追溯。** 每条记录保留原始测量、拟合参数/残差、标签、告警与有效性原因；派生结论不得覆盖原始证据。
4. **竞争解释。** 一个区域/时段同时保留多个假设，用约束和反证排除；剩余假设不唯一时弃权。
5. **弃权是一等输出。** `unknown` / `unsupported` 比错误标签更有价值；消费者必须显式处理。
6. **标定与源码分离。** 阈值、容差、噪声底来自标定工件，随语料版本更新；源码只含算法。
7. **联合置信。** 一个能力的证据质量受其他能力影响（帧完整度、运动残差、采样窗口）；置信度必须能跨能力下调。
8. **破坏性门控。** 不可逆操作只接受已验证证据，且默认需要人确认。
9. **无隐藏兜底。** provider 缺失时返回 `unsupported`，不得用启发式猜一个“看起来合理”的语义标签。

## 3. 通用判定模型

### 3.1 区域解释：黑边、overlay、嵌入素材、场景纹理

对每个候选区域维护假设集：

```text
H = { letterbox, overlay_candidate, embedded_asset, scene_texture }
```

证据向量：

- **几何**：宽高占比、长宽比、与画面边缘的距离、是否触达对边、对称性；
- **光度**：方差、黑电平、对比度、边缘密度；
- **时序**：在相机运动下是否保持屏幕坐标稳定、是否整段冻结；
- **语义 provider**：OCR 文本、人脸、通用视觉模型。

判定规则不是加权投票，而是**约束排除**：

1. 触达左右两边且宽度接近整幅 → 不能是 `overlay`；最多是布局/黑边假设。
2. 行/列同时满足低方差、黑电平、连续长度、跨帧一致 → `letterbox` 候选；缺一项就降为 `hypothesis` 或弃权。
3. 区域在相机运动下仍固定于屏幕坐标，且尺寸有界、有边缘/文字证据 → `overlay_candidate`。
4. 只有布局证据、没有语义证据 → `embedded_asset` 不得输出为事实，最多 `unverified`。
5. 两个以上假设存活 → 输出候选集 + `ambiguous-region` 告警，不给单一标签。

这条规则替代“把面积阈值调小一点”的做法：它约束的是**几何与语义的可行性**，与具体素材无关。

### 3.2 边界与类别分离：转场

拆成两个独立能力：

| 层 | 问题 | 目标 | 输出 |
| --- | --- | --- | --- |
| 边界 | 这里是否发生了镜头变化 | 高精度、高召回 | 切点时间、切点类型（cut/flash/unknown） |
| 类别 | 是硬切、叠化、划像还是淡入淡出 | 允许弃权 | 标签 + margin + 实测区间 |

类别判定用局部帧序列的模型比较，而不是窗口级启发式：

- hard cut：无中间混合帧，前后帧模型各自成立；
- dissolve：全局 alpha 混合，混合系数随时间单调；
- wipe：存在移动边界，两侧分别来自前后镜；
- fade：全局亮度/对比度过渡；
- flash：瞬时亮度突变，前后内容相同；
- unknown：最佳与次佳模型 margin 低于标定门槛。

`t0/t1` 只在模型拟合支持时输出；拟合不支持就只给切点，`duration` 留空或标 `unknown`。**禁止把分析窗口长度当作转场时长。**

### 3.3 结构分段：音乐与长视频

`sections` 从“阈值切分”改为“模型选择 + 稳定性检验”：

- 在多个特征子集（色度、音色、能量、自相似）上分别做变点检测；
- 只在多个子集/多个尺度都稳定的边界才升级为候选；
- 输出候选边界 + 分数 + 覆盖区间，不输出“唯一正确分段”；
- 找不到稳定结构时返回 `insufficient-structure`，而不是退化成“只有结尾淡出”；
- 评测用带段落标注的多流派语料，报告容差内 boundary F1 与边界数量误差。

### 3.4 运动：相机运动与主体运动

- 用全局单应/光流估计相机运动，残差区域才是主体运动；
- 标签只在参数超过**按分辨率、帧率、有效帧率标定的噪声底**时给出；
- 慢推/慢拉作为连续参数保留，可映射到 `slow-push` / `slow-pull`，不强行并入 `static`；
- 有效帧率低或采样窗口短时，置信度下调并带 `low-effective-fps` / `short-window` 告警。

### 3.5 拍点：拍点序列优先于 BPM

- 可消费的是拍点时间序列；BPM 是派生量；
- 同时输出候选 tempo 集合（含半速/倍速）与各自置信；
- 拍点显著性不通过时返回 `unsupported` 或 `hypothesis`，不输出单一 BPM 当结论。

### 3.6 构图与文字包装

- 景别必须依赖人脸/人体 provider；缺失时 `composition` 的 `shotScale` 为 `unsupported`，并带 `no-face-provider`，不返回空对象冒充“测过”；
- 文字/UI/水印的语义分类必须依赖 OCR；缺失时只允许几何候选，且带 `no-ocr-provider`；
- 负向结论（“无文字”“无水印”）需要覆盖度说明：采样帧数、覆盖区间、provider 版本；否则只能写“未检出，未验证”。

### 3.7 帧完整度

- `cadence` 输出有效帧率时带采样不确定度；采样对少于标定门槛时降为 `hypothesis` 并带 `short-window`；
- `duplicateRatio` 作为**质量协变量**传给 `motion` 等下游能力，用于联合置信，而不是单独判死素材。

## 4. 证据状态与消费契约

### 4.1 状态语义

沿用并收敛现有置信枚举：

| 状态 | 含义 | 生产者义务 | 消费者可做 |
| --- | --- | --- | --- |
| `exact` | 确定性测量，误差在声明容差内 | 给容差/采样率 | 边界、裁切、删段等破坏性动作（语义维度另需 provider） |
| `estimated` | 统计估计，有误差或残差 | 给误差/残差/样本量 | 排序、筛选、参数化剪辑 |
| `hypothesis` | 模型选择的标签，可能错 | 给 margin 与备选 | 提示、候选、人工确认 |
| `unsupported` | 能力或 provider 不存在 | 给原因码 | 不得消费，UI 显示“未测” |
| `unverified` | 有输出但未通过交叉验证 | 给原因码与覆盖度 | 只能展示，不得据此做不可逆操作 |

### 4.2 消费矩阵

| 操作 | 最低状态 | 附加条件 |
| --- | --- | --- |
| 展示/解释 | 任意 | 必须同时显示“候选/未验证” |
| 检索、排序、推荐 | `estimated` | 参数带误差；标签带 margin |
| 按切点剪断、选段 | `exact`（边界） | `flash` 不得当镜头 |
| 变速、慢放、补帧 | `estimated`（帧完整度） | 低有效帧率需先补帧 |
| 裁切、重构图、去水印 | `exact` + `verified` 语义 | 默认人确认；负向结论需覆盖度 |
| 删除、覆盖原素材 | `exact` + 人确认 | 永不自动执行 |
| 风格统计报告 | 边界 `exact`；类别仅作候选 | 报告需标注类别不确定 |
| 音乐结构剪辑 | 边界 `hypothesis` 仅作候选 | 需人工确认或更强模型 |

### 4.3 标准告警码

告警码描述**证据状态**，不描述具体素材：

`full-frame-band`、`ambiguous-region`、`texture-not-bar`、`low-variance-missing`、`no-ocr-provider`、`no-face-provider`、`low-effective-fps`、`short-window`、`model-margin-low`、`unstable-structure`、`negative-unverified`、`provider-version-mismatch`。

## 5. 泛化评测与标定

### 5.1 语料分层

| 层 | 内容 | 用途 |
| --- | --- | --- |
| T0 合成 | 黑边、overlay、转场、段落、相机运动、复制帧、闪光、录屏 UI、字幕，全部有精确真值 | 算法正确性与不变量测试 |
| T1 真实标注 | 多来源、多题材、多设备；`project_wingman` 只是其中一源 | 阈值标定与留出评测 |
| T2 对抗 | 录屏、暗场、AI 低帧率、快切、相似镜头、烧录字幕、平台水印 | 失效模式回归 |
| T3 provider 在场 | OCR/人脸开启 | 语义维度评测 |

**留出按来源划分**，不是按片段随机划分；同一来源不得同时出现在标定与测试。

### 5.2 标注格式

```text
{ source: <sha256>, truth: { cap, intervals, labels, meta }, license, annotator, confidence }
```

媒体不进仓库；仓库只存标注、来源哈希与本地路径映射。标注必须覆盖失败类，而不是只标“正常样例”。

### 5.3 指标

- 边界：容差内 precision / recall / F1；
- 类别：accuracy、`unknown` 比例、混淆矩阵；
- 区域：IoU 命中的 precision / recall；
- 结构：边界 F1、边界数量误差、无结构时的弃权率；
- 校准：置信级别与实际正确率的一致性；
- 成本：每媒体耗时与峰值内存。

### 5.4 门槛与反过拟合规则

1. **不变量必须先过**：全宽条带不得输出 overlay；未验证证据不得驱动破坏性动作；缺 provider 不得伪装有结论。
2. **统计门槛按能力单独设**，不用一个总分掩盖退化。
3. **跨语料净收益**：任何阈值/算法变更必须在所有语料上不低于基线（允许 epsilon），且在至少一类失效上显著改善。
4. **留出集只用于验收**，不参与调参；发现留出退化时回退，而不是继续调。
5. **代码评审检查素材名**：源码、测试、标定工件中不得出现具体项目/文件名分支。
6. **测试从失效类生成**：每个告警码至少一个合成负例，不依赖真实素材。

## 6. 落地结构

### 6.1 能力包

- `packages/breakdown` 增加**有效性字段与标准告警码**，先做加性变更，不破坏现有记录；
- 每个 cap 自带 `validatedOn`（语料层、标注版本）与 `calibrationId`；`paramsHash` 纳入标定版本，换标定自动失效旧缓存；
- 增加 T0 合成 bench 与失败类回归集；真实语料标注放独立目录，媒体按路径映射。

### 6.2 宿主与消费者

- `openfilm breakdown card` 增加“已知 / 未知 / 未测”三态展示，缺测不补零；
- Agent 技能按 4.2 消费矩阵取数：破坏性操作前检查状态与告警；
- 素材评估卡 v0 只声明已验证维度：镜表、有效帧率、运动原始量、拍点；构图/干净度显示为“未验证”，直到 provider 到位。
- 完整卡的投影结构、缺口表达与按成本增强的协议见 [SPEC-018](2026-11-27-complete-card-enrichment-design.zh-CN.md)；本文件提供其字段状态与消费门控的语义。

### 6.3 素材“可用性”而不是“标签”

评估输出应是可执行的 affordance，并带门控：

| Affordance | 依赖证据 | 未满足时 |
| --- | --- | --- |
| 可按镜选段 | `shots` 边界 `exact` | 显示“结构未验证” |
| 可慢放/变速 | `cadence` 有效帧率 `estimated` | 建议先补帧 |
| 可安全裁切 | 区域解释无 `overlay_candidate`，且覆盖度足够 | 禁止自动裁切 |
| 可干净复用 | OCR 覆盖 + 无水印/字幕/UI 证据 | 显示“未验证”，不宣称干净 |
| 可卡点剪辑 | 拍点序列 `estimated` | 退化为手动标记 |
| 可景别匹配 | 人脸 provider + 景别 `estimated` | 显示“未测” |

## 7. 分阶段任务与验收

| 阶段 | 任务 | 验收 |
| --- | --- | --- |
| M1（P0） | 区域竞争解释、全宽条带拒绝、黑边不变量；边界/类别拆分；禁止窗口时长 | T0 合成不变量全过；无 `full-frame-band` 类误报 |
| M2（P0） | 跨语料标注与标定；运动噪声底、有效帧率不确定度、BPM 候选 | T1 留出集不退化；标定工件可复现 |
| M3（P1） | `sections` 模型选择与弃权 | 多流派语料 boundary F1 达标；无结构时正确弃权 |
| M4（P1） | OCR/人脸 provider 适配与语义门控 | T3 语义 precision 达标；缺 provider 时状态正确 |
| M5（P2） | 跨能力联合置信、告警码、消费矩阵接入 CLI/技能 | 破坏性操作零未验证放行 |

## 8. 不做与风险

- 不做按素材的特判、按项目的阈值、按文件名的分支；
- 不把“检测不到”写成“没有”；不把缺 provider 的维度写成空值；
- 不自动裁切、擦除、删段；不引入模型权重；不承诺未测维度；
- 风险：provider 成本与许可、标定语料授权、置信语义漂移、多假设带来的计算开销；均以“先弃权、后增强”的方式控制。

## 9. 开放问题

1. 标定工件与 cap 版本如何绑定：`paramsHash` 是否包含 `calibrationId` 与 provider 版本？
2. 每个失效类的最低标注量是多少，才能给出可信的 precision 下界？
3. `hypothesis` 是否落盘缓存，还是每次按需重算？缓存失效粒度按源 sha 还是按标定版本？
4. provider 输出是概率时，如何与几何证据融合：约束排除优先，还是概率校准后融合？
5. “干净”的负向结论需要多大覆盖度（帧数、区间、分辨率）才能对外声明？
6. 消费矩阵是否需要在契约层加 `destructive: true` 标记，还是由宿主策略表维护？
