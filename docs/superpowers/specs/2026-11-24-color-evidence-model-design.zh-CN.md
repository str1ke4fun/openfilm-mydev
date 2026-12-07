---
id: SPEC-012
type: spec
status: 草案
implementation: 已实现（2026-12-05，证据层）
date: 2026-11-24
related: [SPEC-010, SPEC-011, R-511, RES-002, RES-004, RES-007, RES-008]
---

# 色彩证据模型与原子能力：粗打标 + LLM 按需拆解

> **实现进展（2026-12-05 回填）**：证据层已落地。`stats` 补 `chromaP50`、三带 AB 均值与四色相份额；`color-card/0`（§5.5 词表与可推导警告）由 `colorCardOf` 从 `material-card/0` 投影；`openfilm.look` 树增加 `annotations`/`sourceStats`，`colorTreeOf` 组装 anchor 视图、`fitResidual`（mean/p90/p95/over5）、`coverage` 与 `untested`；`color-tasks.mjs` 给出接受表门控（fill 0.95 地板、0.98 才给 accept）、初始探针与 apply 规划（amount 0.75、联合 + 调色板距离）；合成评测与结果见 `packages/breakdown/bench/results/2026-12-05.json`。**未实现**：逐镜头拟合（`planBreakdown` 以 `deferred` 明示）、`flat-highlight-curve`/`ambiguous-transfer` 警告（尚无证据生产者）、LLM 自动规划。闭环证据见 [L2 报告](../plans/2026-12-05-design-docs-closure-report.zh-CN.md)。

> 关联：[SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md) 的 P2 色彩拆解/复刻、[SPEC-011](2026-11-24-audio-evidence-model-design.zh-CN.md) 的音频证据模型（同构的姊妹设计）、[RES-007](../research/2026-11-24-color-as-readable-tree.zh-CN.md) 的 `openfilm.look` 树、[RES-008](../research/2026-11-24-color-tree-on-real-clips.zh-CN.md) 的两段真实片段实测、R-511。
> 日期：2026-11-24
> 范围：色彩侧的证据模型、粗打标（色彩卡）、原子能力目录、锚/树/覆盖率的数据结构、拆解与同款应用两个任务视图、LLM 接口与评测。
> 不做什么：不新增训练；不让 LLM 做像素数学或直接“看图调色”；不做空间/时间层（蒙版、颗粒、暗角、转场、运动）；不承诺 10-bit、HDR、ACEScct（本轮只测 sRGB 8-bit）；不改 `film.html`。

## 0. 结论

1. **粗打标与拆解分离。** 素材入库时只跑便宜的确定性扫描，产出一张**色彩卡**（签名 + 粗标签 + 警告 + 覆盖情况）；树拟合、逐镜头、LUT 烘焙都是按需探针，由 LLM 看卡片后决定叫不叫。
2. **色彩卡是索引，不是语义标签。** 卡里的标签（低照度、冷调、低饱和）是**内容条件下的测量归类**，不写“电影感 / 赛博朋克 / 某个调色师风格”。后者只能作为 LLM 覆盖层，且必须引用证据。
3. **LLM 的职责是规划与解释，不是测量。** 拆解链路是 `card → 选工具 → 拟合 → 渲染对比 → 再选工具`；每一步的数值都来自工具，LLM 只决定顺序、判断是否够用、把结果翻译成人话。
4. **树是源，LUT 是交付叶子。** 二者都由工具产出，LLM 不手写节点、不手调曲线。`openfilm.look` 树是唯一可编辑真值；LUT 只为高保真/实时渲染存在。
5. **锚与树成对。** 锚是内容归一化（不是风格），版本化；树离开锚不可求值。树文件必须记录锚 ID 与公式，换素材时按同一锚公式重算。
6. **语义必须对树求值。** 白点、黑位、灰阶、三带偏色、局部色度增益、`mixLeak` 由 `annotate(tree)` 探针生成，不读节点参数。RES-008 已实测参数与语义会读反：A 的 `saturation` 0.875 < B 的 1.15，但 A 的实测色度 p50 16.09 > B 的 5.76。
7. **覆盖率是一等公民。** 只报均值 ΔE 会掩盖失败：A 均值 2.60、但 >5 ΔE 像素 13.1%、17³ 填充率 0.974；B 均值 1.39、>5 ΔE 1.4%、填充率 1.0。格式必须同时记录 mean/p90/over5 与覆盖率。
8. **逐镜头按需启用。** 由卡片的镜头异质性触发，不默认拆。实测：B 20 段里 8 段可单独拟合，per-shot 平均 0.998 vs 全局 1.291，但收益集中在 2–4 帧小镜头；A 单镜头无收益（3.351 vs 2.556）。
9. **两级分辨率。** 卡片回答“先看哪里、大概是什么”；探针回答“这一段到底偏多少、曲线长什么样”。探针结果以 `refines` 合并，不覆盖卡片。
10. **缓存键 = 源指纹 × 工具 ID × 参数哈希 × 输入指纹（区间/树哈希）。** 分析结果不可变；重跑产生新版本，旧版本保留。
11. **两个任务视图共用一份证据。** 逆向拆解读全量证据与树；同款应用读目标锚 + 源树 + 差异报告；意图（应用/调整/比较）独立存放，不写回证据图。
12. **评测按原子做。** 卡、每个工具、树保真、跨素材、决策质量分开报告；不接受“整体色彩理解分”。当前实测边界：跨素材迁移约把风格距离减半（116.95→52.9；84.77→42.35），不能承诺“完全同款”。
13. **默认验收按覆盖度门控。** 同素材均值 ≤1.5 ΔE 只对覆盖充分（v0：17³ 填充率 ≥0.98 且 >5 ΔE 像素 ≤2%）的素材成立（B 1.0 / 1.4%）；否则允许到约 3 ΔE 并如实报告尾部（A 0.974 / 13.1%），而不是判失败或改口径。

## 1. 原则

| # | 原则 | 推论 |
| --- | --- | --- |
| P1 | 证据任务无关 | 同一段素材的色彩证据可被拆解、同款、检索、质检复用 |
| P2 | 意图任务相关 | 同一棵树在“拆解报告”和“应用预览”里的取舍不同，取舍不写回证据 |
| P3 | 测量优先 | 数值只能由工具产生；LLM 的描述是 `hypothesis`，必须引用证据 ID |
| P4 | 可追溯 | 每个数 → 工具 → 参数 → 版本 → 源指纹，链路完整 |
| P5 | 覆盖优先于均值 | 低覆盖结论必须降级或标注，不得只报好看的平均误差 |
| P6 | 成本显式 | 每个能力标 S/M/L/XL，按任务模板与卡片决定，不默认全跑 |
| P7 | 只读缓存 | 分析结果不手改；人工/LLM 修正以覆盖记录追加，不改原记录 |
| P8 | 可读树优先，LUT 兜底 | 先拟合 `openfilm.look` 树；尾部或实时需求再烘焙 LUT |

## 2. 证据模型：M / Md / L / R + I

```text
M   measurement   实测数值（分位、色度、Lab 投影、色相份额、ΔE、覆盖率）
Md  model         拟合产物（锚、树、LUT），可由参数与版本复现
L   label         粗标签与风格描述（低照度、暖高光、低饱和…），必须引用 M/Md
R   relation      关系（镜头一致性、树/LUT 差异、跨素材距离、锚-树配对）
I   intent        任务意图（breakdown / apply / compare / adjust），不属于分析缓存
```

推导规则：

- **M → Md**：模型必须声明训练输入（样本证据 ID、锚 ID）与参数；给定同一输入可复现。
- **Md → L**：标签必须引用一组测量或模型；没有引用的标签只能是 `hypothesis`。
- **L/Md → R**：关系引用两个以上证据；关系不引入新测量。
- **L/R → I**：意图引用标签、关系或模型；意图不得改写证据。
- **反向禁止**：意图不得改测量；发现证据错误时追加“修正记录”（新版本证据 + `supersedes`），保留原值。

与 [SPEC-011](2026-11-24-audio-evidence-model-design.zh-CN.md) 的差异：音频只有 `measurement / hypothesis` 两类，色彩多一层 `model`（树/锚/LUT），因为色彩侧的主产物是拟合出来的函数，而不是逐区间标签。

## 3. 测量模型与词表

### 3.1 粒度阶梯

| 级别 | 典型单位 | 由谁产生 | 存储 |
| --- | --- | --- | --- |
| library | 整个素材库 | 卡签名检索 | 索引 |
| clip | 全片 | `stats`、`anchor`、`fitTree` | 证据 / 树 |
| shot | 镜头 | `shots`、`shotSignature`、`fitPerShot` | 证据 |
| range | 任意区间 | `probe(range)` | 证据 |
| frame | 采样帧 | `sample` | 帧指纹 / 缩略图 |
| pixel | 像素对 | `fit*` / `evaluate` | 派生，不单独存 |

树的定义域是 clip（或 shot）；卡片是 clip 级低分辨率投影；探针可以只针对某个 range/shot。

### 3.2 统计口径（v0，版本化）

- **采样**：320×180、stride 3、50 帧均匀采样（与 RES-008 一致）；卡片可用更少帧，但必须记录。
- **分区**：按片段亮度分位切分，shadow `< p25`、mid `p25–p75`、high `> p75`；三带的 Lab 均值即“zone cast”。
- **色差**：CIEDE2000；Lab 参考白与公式版本固定，写入 `method.version`。
- **色度**：Lab `chroma = hypot(a, b)` 的分位；局部色度增益用中性基点的局部 Jacobian，不用暖/冷对差。
- **色相份额**：`warm / green / cool / magenta` 四桶，基于 Lab 色相角；只作粗描述，不用于精确分类。
- **调色板**：k=5 的 Lab 主色与占比；距离用最近邻匹配后的均值。

### 3.3 粗标签词表（v0）

| 维度 | 取值 | 规则（v0 阈值，待校准） |
| --- | --- | --- |
| key | `low` / `mid` / `high` | 按 `Lp50`：<30 / 30–60 / >60 |
| contrast | `low` / `mid` / `high` | 按 `Lp95 − Lp5`：<40 / 40–70 / >70 |
| saturation | `low` / `mid` / `high` | 按 `chromaP50`：<8 / 8–15 / >15 |
| cast | `neutral` / `warm` / `cool` / `magenta` / `green` | 按每带 `(a,b)` 相对中性；距离 >3 才命名，方向取主导轴 |
| hue | `warm` / `green` / `cool` / `magenta` | 四桶份额；只报份额，不互斥分类 |

特殊警告（不是标签）：

- `sparse-highlights`：`Lp95 < 60`，高光段几乎没有样本；
- `near-neutral`：`chromaP50 < 4`，拟合色度几乎不可辨识；
- `mixed-shots`：镜头间签名距离超过阈值（v0 用中位数 + MAD 规则），提示可能需要 per-shot；
- `single-shot`：整片 1 个镜头，per-shot 无意义；
- `magenta-dominant`：有彩色像素的品红份额 >0.6，灰世界 WB 会吃掉一部分本征偏色；
- `flat-highlight-curve`：拟合曲线的支撑区间不到 0.5，上半段是外推；
- `ambiguous-transfer`：`primaries`/`transfer`/`range` 缺失或互相矛盾。

### 3.4 标签与语义读数是两件事

- **卡片标签** = 对原片统计的粗归类（`low-key`、`high-contrast`）。
- **树语义读数** = 对树求值的探针（白点 0.724、灰阶 L、局部色度增益 0.29）。
- **风格描述** = LLM 或人工写的 `hypothesis`（“暗场蓝紫、品红主导”），必须引用上述两者。
- **节点参数** 不是任何一者：`saturation: 0.875` 不能翻译成“饱和度 87.5%”。

## 4. 原子能力目录

成本：S < 1 s/片分钟；M = 秒级/片分钟；L = GPU 秒级/片分钟；XL = 分钟级/片分钟。所有能力是纯函数：输入（源引用 + 目标 + 配置）→ 输出（证据集）。

### 4.1 T0 容器与物理量

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 失败模式 |
| --- | --- | --- | --- | --- | --- | --- |
| `probe` | 编码、宽高比、fps、primaries、transfer、range、bit depth | file | — | S | exact | 元数据缺失 → `ambiguous-transfer` |
| `sample` | 采样帧、时间戳、帧指纹 | frame | probe | S | exact | seek 失败、可变帧率 |
| `stats` | L 分位、色度分位、三带 Lab、色相份额、对比度 | clip/range | sample | S | exact | 暗场导致高光带为空 |
| `palette` | k=5 主色 Lab/占比 | clip/range | sample | S | exact | 大面积单色时无区分度 |
| `shots` | 切点、镜头区间、关键帧 | shot | — | S | estimated | 闪白/快速转场误切 |

### 4.2 T1 结构与稳定性

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 失败模式 |
| --- | --- | --- | --- | --- | --- | --- |
| `shotSignature` | 每镜头 stats + 调色板 | shot | shots + sample | S | exact | 镜头过短（<2 帧） |
| `heterogeneity` | 镜头间签名距离（均值/最大）、建议是否拆分 | clip | shotSignature | S | exact | 相似镜头被误判为异质 |
| `stability` | 偶数帧/奇数帧留出、偶/奇参数最大差 | clip | fitTree | M | exact | 采样间隔大于镜头长度 |
| `coverage` | 17³ 填充率、样本数、>5 ΔE 占比 | clip | fitTree | S | exact | 训练/评估重叠（必须显式标记） |

### 4.3 T2 拆解与生成

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 失败模式 |
| --- | --- | --- | --- | --- | --- | --- |
| `anchor` | `canonical-neutral-v1` 参数（WB、desat、CDF）与规范色度 | clip | stats | S | exact | 近中性/大面积单色时锚不稳定 |
| `fitMatrix` | 3×4 矩阵 + 残差 | clip | anchor + sample | S | model | 单色素材欠定 |
| `fitSaturation` | 标量 + 网格搜索区间 | clip | fitMatrix | S | model | 与矩阵共线（参数别名） |
| `fitCurves` | 17 点/通道 + 支撑区间 | clip | fitMatrix + sat | S | model | 上半段无样本 → 外推平台 |
| `fitTree` | 两次 pass 的完整树 + 残差 + 覆盖率 | clip | anchor + sample | M | model | 收敛差、覆盖低 |
| `fitPerShot` | 每镜头参数/树 + 与全局对比 | shot | shots + heterogeneity | M | model | 镜头太短（<3 帧） |
| `annotate` | 白/黑/中灰、灰阶 L、三带投影、局部色度增益、`mixLeak` | tree | fitTree | S | exact | 语义被误读为节点参数 |
| `evaluate` | ΔE00 mean/p50/p90/p99/max/over5/over10 + 签名 | clip | fitTree + sample | S | exact | 训练集重叠（须报泛化另测） |
| `bakeLut` | 17³/33³ LUT + 体积 + 尾部误差 | clip | fitTree | M | model | 覆盖不足时格子间伪影 |
| `crossTransfer` | 目标锚 + 源树渲染；联合距离/调色板距离 | clip × clip | anchor ×2 + tree | M | exact | 内容域差异导致偏色方向失衡 |

### 4.4 T3 关系与裁决

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 失败模式 |
| --- | --- | --- | --- | --- | --- | --- |
| `compare` | 树 vs 锚 vs LUT 的 ΔE 与体积 | clip | evaluate + bakeLut | S | exact | 把 LUT 当独立真值 |
| `diff` | 两棵树/两片的参数与签名差 | 2 clips | trees | S | exact | 参数别名导致“差很多”误读 |
| `calibrate` | 由 residual + coverage 生成置信等级 | evidence | evaluate + coverage | S | exact | 用均值掩盖尾部 |
| `validate` | 时间留出、跨素材验收 | clip | evaluate + stability | M | exact | 留出样本不足 |
| `search` | 按卡签名检索相似素材 | library | color-card | S | exact | 签名过粗 |

### 4.5 原子性规则

1. **拟合工具只出参数与残差，不出自然语言。** 描述由 `annotate` + LLM 覆盖层完成。
2. **`annotate` 只读树，不读原片。** 这样语义读数与内容解耦，可跨素材比较。
3. **`evaluate` 必须同时返回 mean/p90/over5/样本覆盖。** 17³ 填充率由 `coverage` 能力单独给出；缺任一视为不完整证据。
4. **关系工具不引入新测量。** `compare`、`diff`、`calibrate` 只能聚合已有证据。
5. **LLM 不能直接写证据。** 它只能发 `requests`，由调度器调用工具；结果写入证据图。

### 4.6 拟合默认参数（v0，来自 RES-008）

- 矩阵：3×4 最小二乘，向单位矩阵加 ridge `λ = 0.05`；
- 饱和度：网格 `0.30–2.00`，步长 `0.025`；
- 曲线：17 点/通道，线性插值基函数，端点斜率外推，PAVA 保序；
- 两次 pass：第二 pass 仅在 MSE `< 0.995 ×` 第一 pass 时采用；
- 锚：灰世界 WB + 亮度 CDF 到 `0.95·p^2.2` + 保亮度色度到 `0.05`（线性）。

这些是**工具默认值**，不是承诺；LLM 可以请求参数覆盖，但必须写入 `params` 与 `paramsHash`。

## 5. 数据结构

### 5.1 顶层：`color-evidence/0`

```json
{
  "schema": "color-evidence/0",
  "source": {
    "path": "reference/r1.mp4",
    "sha256": "…",
    "duration": 374.2,
    "tech": {"width": 1920, "height": 1200, "fps": 60,
             "primaries": "bt709", "transfer": "bt709", "range": "tv", "bitDepth": 8}
  },
  "sample": {"frames": 50, "size": [320, 180], "stride": 3, "times": [3.74, 78.58]},
  "grids": {"shots": [{"id": "s0", "start": 0.0, "end": 374.2}]},
  "anchors": [],
  "trees": [],
  "evidence": [],
  "labels": [],
  "relations": [],
  "sidecars": [],
  "warnings": []
}
```

`trees[]` 只存指针与哈希；完整树是独立文件。曲线、LUT、调色板走 sidecar（§5.4）。

### 5.2 证据记录

```json
{
  "id": "e12",
  "cap": "evaluate",
  "kind": "measurement",
  "origin": "color",
  "target": {"type": "clip", "id": "c1"},
  "value": {"treeHash": "sha256:…", "meanDE": 2.602, "p90": 5.84, "over5": 0.131},
  "confidence": {"class": "exact", "score": null},
  "method": {"name": "evaluate/ciede2000", "version": "0.1"},
  "paramsHash": "sha256:…",
  "derivedFrom": ["e03", "e05", "e09"],
  "coverage": {"samples": 720000, "shots": 1},
  "costMs": 2400,
  "status": "ok"
}
```

- `kind`：`measurement` / `model` / `hypothesis`。
- `origin`：`color` / `video` / `human`；LLM 产生的描述 `origin: "llm"`，`kind: "hypothesis"`。
- `status`：`ok` / `low-confidence` / `unavailable` / `failed` / `skipped`。
- `derivedFrom` 形成 DAG；禁止循环。

### 5.3 标签与关系

```json
{
  "id": "l7",
  "target": {"type": "clip", "id": "c1"},
  "label": "low-key",
  "score": 0.9,
  "confidence": "estimated",
  "evidence": ["e01", "e02"],
  "method": "card-signature/0",
  "status": "accepted"
}
```

```json
{
  "id": "x3",
  "type": "shot-consistency",
  "subjects": ["s1", "s2"],
  "value": {"meanDE": 0.6, "maxDE": 1.1},
  "evidence": ["e08", "e09"],
  "confidence": "exact"
}
```

### 5.4 树、锚与 sidecar

树文件沿用 `openfilm.look` v1，并吸收 RES-008 的建议字段：

```json
{
  "kind": "openfilm.look",
  "version": 1,
  "id": "led-visualizer",
  "space": "srgb",
  "amount": 1,
  "source": {"type": "single-clip", "file": "…", "duration": 374.2,
             "frames": 50, "anchor": "canonical-neutral-v1"},
  "anchor": {"wbGains": [1.2677, 1.1892, 0.6633], "desat": 0.6198,
             "measured": {"medianChromaAfterTone": 0.0807}},
  "ops": ["channelMix", "saturation", "toneCurve"],
  "annotations": {
    "generator": "tree-semantics/0",
    "white": [0.724, 0.724, 0.768],
    "black": [0.022, 0.042, 0.081],
    "grayRampL": [2.89, 2.89, 2.93, 3.65, 5.38, 8.4, 13.22, 24.58, 57.27],
    "cast": {"shadow": [0.51, -5.52], "mid": [1.22, -7.04], "high": [4.17, -13.69]},
    "chromaGain": {"warm": 0.29, "cool": 0.27},
    "mixLeak": 0.36
  },
  "sourceStats": {"generator": "signature/0", "Lp50": 8.26, "chromaP50": 16.09},
  "confidence": {
    "structure": "canonical",
    "fitResidual": {"meanDE": 2.602, "p90": 5.84, "over5": 0.131},
    "coverage": {"lut17Fill": 0.974, "samples": 720000, "shots": 1}
  },
  "untested": ["sRGB 8-bit only; ACEScct, 10-bit and HDR are not tested"]
}
```

- `ops` 在真实文件里是节点数组；示例只写节点名。
- `annotations` 必须由求值器生成，生成器版本变化则旧注释作废。
- `sourceStats` 只描述来源，不参与求值。
- LUT sidecar：`{"path": "…cube", "size": 17, "shaper": "srgb", "fill": 0.974}`。

### 5.5 色彩卡：`color-card/0`

```json
{
  "schema": "color-card/0",
  "asset": {"sha256": "…", "path": "C:/Users/<you>/Videos/2026-10-05_15-58-59.mkv", "duration": 374.2},
  "tech": {"width": 1920, "height": 1200, "fps": 60,
           "primaries": "bt709", "transfer": "bt709", "range": "tv", "bitDepth": 8},
  "sample": {"frames": 50, "size": [320, 180], "stride": 3},
  "signature": {
    "Lp5": 3.1, "Lp50": 8.26, "Lp95": 50.48, "contrast": 47.38,
    "chromaP50": 16.09, "chromaP90": 27.17,
    "shadowAB": [4.72, -14.29], "midAB": [5.07, -12.68], "highAB": [2.01, -3.66],
    "hueShares": {"warm": 0.05, "green": 0.029, "cool": 0.078, "magenta": 0.843}
  },
  "palette": {"k": 5, "path": "sidecars/c1-palette.json"},
  "shots": {"cuts": 0, "medianSeconds": 374.2},
  "tags": {"key": "low", "contrast": "mid", "saturation": "high",
           "cast": {"shadow": "magenta", "mid": "magenta", "high": "magenta"}},
  "warnings": ["sparse-highlights", "single-shot", "magenta-dominant"],
  "coverage": {"ran": ["probe", "sample", "stats", "shots", "palette"],
               "skipped": ["anchor", "fitTree", "bakeLut"]},
  "costMs": 5200
}
```

卡片用真实签名（A 的原片）作示例；`palette` 走 sidecar，避免大数组进卡。

### 5.6 风格描述覆盖层：`look-annotation/0`

LLM 对树的自然语言描述不进证据图，按 `(asset.sha256, treeHash)` 存为覆盖层：

```json
{
  "schema": "look-annotation/0",
  "asset": {"sha256": "…"},
  "treeHash": "sha256:…",
  "description": "暗场、蓝紫/品红主导；白点只到 0.724；高光段没有数据",
  "labels": ["low-key", "magenta-dominant"],
  "evidence": ["l7", "e12"],
  "origin": "llm",
  "model": "…",
  "version": 2,
  "supersedes": 1,
  "createdAt": "2026-11-24T10:00:00Z"
}
```

优先级：读取时 `llm:latest` 与机械证据并列返回，不删除、不改写。置信 <0.6 的描述不得单独作为取舍依据。

### 5.7 意图：`color-intent/0`

```json
{
  "schema": "color-intent/0",
  "task": "apply",
  "source": {"tree": "looks/led-visualizer.tree.json", "treeHash": "sha256:…"},
  "decisions": [
    {"id": "d1", "question": "是否直接应用全局树？", "answer": "apply",
     "because": ["e12", "x3"], "confidence": "estimated", "by": "planner"}
  ],
  "requests": [
    {"cap": "evaluate", "target": {"type": "clip", "id": "c2"},
     "params": {"treeHash": "sha256:…", "amount": 0.75}, "reason": "d1", "budget": "S"}
  ]
}
```

- `because` 不能为空；可跨模态引用（视觉证据 ID）。
- `requests` 只能请求目录里已有的能力；调度器负责成本、依赖与缓存。

## 6. 两级分辨率：色彩卡与按需探针

### 6.1 为什么需要两级

全量拆解的成本不可接受，LLM 也不需要一开始就拿到所有曲线。正确形态是数据库的“索引 + 行”：

- **色彩卡**：入库时每素材跑一次的粗扫描，回答“大致什么调子、哪里可能有问题、值不值得拆”；
- **探针**：LLM 要看某段/某片时，才对目标跑指定能力，返回细粒度证据。

卡片是索引，不是标签；探针是行，不是另一套系统。两者写入同一份证据图，卡片只是它的低分辨率投影。

### 6.2 卡片运行什么

- **运行时机**：素材入库一次；源指纹变化时重算；能力参数/实现版本变化时按需重算。LLM 模型版本不触发重算。
- **运行能力**（只允许 S 级）：`probe`、`sample`、`stats`、`shots`、`palette`；`shotSignature` 可选。
- **禁止运行**：`anchor`、`fitTree`、`fitPerShot`、`bakeLut`、`evaluate`——这些是探针能力，成本与用途都不同。
- **采样**：v0 用 320×180 均匀抽 24–50 帧；关键帧可用 `shots` 的输出。
- **成本目标**：< 5 CPU s/片分钟（v0，待实测校准）；GPU 不参与。

### 6.3 三个工具动词

| 动词 | 作用 | 成本 | 返回 |
| --- | --- | --- | --- |
| `card(asset)` | 读色彩卡；不存在则生成 | S | 卡片 JSON |
| `probe(asset, target, caps, budget)` | 对全片/镜头/区间跑指定能力 | 按能力 | 证据子集 |
| `search(query)` | 在卡片索引上检索相似素材 | S | 素材 / 镜头候选 |

`search` 只查卡片：`low-key`、`high-chroma`、`magenta > 50%`、镜头时长、签名近邻。它不替代探针，只负责把候选缩到值得细看的目标。

### 6.4 合并规则

- 探针结果**不覆盖**卡片记录；新增 `refines` 关系（fine refines coarse），卡片保留原值；
- 卡片 `coverage` 明确列出 `ran / skipped`；LLM 不能把 `skipped` 当成“没有”；
- 探针按 `(asset, cap, paramsHash, target)` 缓存；同一目标重复请求直接命中；
- 卡片可由证据图重算；两者不一致时以证据图为准。

### 6.5 卡片的边界

- **卡片不是语义标签**：不写“电影感 / 赛博朋克 / 广告调色”，这些需要任务上下文与风格描述层；
- **卡片是内容条件下的统计**：同一调色换内容（暗场 vs 日光）会得到不同的卡，不能把卡当成调色参数；
- **近中性与稀疏高光必须显式警告**：否则下游会把“测不出”当成“没有”；
- **卡片不替代任务视图**：拆解读证据与树，同款读目标锚与差异；卡片只负责“先看哪里”。

### 6.6 卡片评测

| 对象 | 指标 | 目标 |
| --- | --- | --- |
| 卡片 | 粗标签与人工粗标一致率（key / contrast / cast 方向） | ≥ 85% |
| 卡片 | 成本 | < 5 CPU s/片分钟 |
| 卡片 | 候选压缩比 | 检索后需细看的目标 ≤ 全片 30% |
| 卡片 | 预筛召回 | 相关镜头进入候选的比例 ≥ 95% |

### 6.7 与视觉卡、音频卡的关系

- 色彩卡是未来 `visual-card/0` 的**色彩分节**；`shots`/关键帧与灯光、构图共用结构，但本 spec 只定义色彩字段。
- 音频卡与视觉卡分开（[SPEC-011](2026-11-24-audio-evidence-model-design.zh-CN.md) §6.7）；唯一连接键是 `(asset.sha256, t0, t1)`，跨模态按需 join，不生成合并卡。
- LLM 标注是独立覆盖层（§5.6），不影响机械卡刷新。

## 7. 两个任务视图

### 7.1 逆向拆解（breakdown）

```text
参考片
  → card：签名 + 粗标签 + 警告 + coverage
  → planner 选工具：
      shots ≥ 2 且 heterogeneity 超阈值 ? fitPerShot : fitTree
  → anchor → fitTree（两次 pass）→ evaluate
  → 判定：
      均值 ≤1.5 且 over5 ≤2%      → 接受
      均值 ≤3 且 fill ≥0.95        → 接受 + tail-warning
      均值 >3 或 fill <0.95        → 加样本 / perShot /（fill 高时）bakeLut
  → annotate（树语义）→ calibrate（置信）
  → 输出：tree + annotations + evidence + 报告
```

planner 的默认策略（v0，阈值可配置）：

| 条件 | 下一步 |
| --- | --- |
| `meanDE ≤ 1.5` 且 `over5 ≤ 2%` | 接受树（B：1.39 / 1.4%） |
| `meanDE ≤ 3` 且 `fill ≥ 0.95` | 接受 + `tail-warning`，报告 `over5`（A：2.60 / 13.1% / 0.974） |
| `meanDE > 3` 或 `fill < 0.95` | 先加样本或 perShot；仍不达标且 `fill ≥ 0.95` 时考虑 LUT 叶子 |
| `p90 > 8` | 检查尾部：高光/阴影是否有样本；优先补样本，不把平台解释成风格 |
| `flat-highlight-curve` | 报告覆盖边界，不把平台解释成风格 |
| 镜头 ≥2 且异质性高 | `fitPerShot`，与全局比较后取优 |

关键：**接受与否是证据判断，不是 LLM 的主观感觉**；LLM 可以请求重跑，但不能把 3.5 ΔE 说成“基本一致”。

### 7.2 同款应用（apply）

```text
目标素材
  →（可选）card：判断内容域是否与源片接近
  → anchor(目标) → 应用源树（amount 默认 0.75）
  → evaluate：目标片自身签名 vs 源片签名（joint / palette）
  → 可选：per-shot 强度、局部排除（后续版本）
  → 输出：渲染预览 + 差异报告 + 树/LUT
```

- `amount` 默认 0.75（RES-002：调色板距离最低；1.0 反而更差）。
- 跨素材迁移的上限如实报告：RES-008 实测联合距离约减半（52.9 vs 116.95；42.35 vs 84.77），不是等号。
- 应用失败要能归因：`anchor` 不稳定、树在目标内容上外推、还是强度/局部问题。

### 7.3 比较与检索（compare / search）

- `diff(treeA, treeB)`：参数差 + 渲染差 + 签名差；参数差必须配 `annotate` 读数，避免被别名误导。
- `search(card)`：在卡片索引上找相似素材/镜头，供“这个风格在库里还出现在哪”类问题。
- 检索只返回候选与距离，不返回“同款”结论；结论属于意图层。

## 8. LLM 接口

### 8.1 文本投影（默认视图）

```text
color led-visualizer  374.2s  srgb/8bit/bt709/tv
  card   low-key  mid-contrast  high-chroma  magenta-dominant  sparse-highlights
  look   white .724  black .022-.081
         cast shadow(0.5,-5.5) mid(1.2,-7.0) high(4.2,-13.7)
         chromaGain .29/.27  mixLeak .36
  fit    meanDE 2.60  p90 5.84  over5 13.1%  holdout 3.29-3.42  fill .974  shots 1
  tree   led-visualizer/v1  1.24 KB  confidence estimated
  warn   flat-highlight-curve, sparse-highlights
```

- 每行只给“是什么 + 多少”；证据 ID 用 `--with-evidence` 才展开。
- `warnings` 与 `coverage` 必须在默认视图里，避免 LLM 把“没测”当成“没有”。

### 8.2 工具请求

LLM 通过 `intent.requests` 请求能力，不直接执行：

```json
{"cap": "fitPerShot", "target": {"type": "clip", "id": "c1", "shots": [9, 14, 16]},
 "params": {"knots": 17}, "reason": "d2", "budget": "M"}
```

调度器负责依赖（例如 `fitTree` 自动先跑 `anchor`）、缓存与成本上限；未在目录中的能力直接拒绝。

### 8.3 决策规则

1. 没有 `evidence` 支撑的结论标 `inferred-by-llm`，不得写入 `intent` 之外的产物；
2. 每个 `decision.because` 至少引用一个证据；引用 `skipped` 的能力要显式写“未测”；
3. 节点参数不能当语义读；风格描述必须来自 `annotate` 读数或 `look-annotation` 覆盖层；
4. 低置信（score <0.6）的标签/描述不能单独作为取舍依据，必须并列其他证据或请求补测；
5. 跨素材结论必须带联合距离与调色板距离两个数，不能只说“很像”。

## 9. 能力选择与成本

| 层级 | 内容 | 默认触发 |
| --- | --- | --- |
| `scan` | `probe` / `sample` / `stats` / `shots` / `palette` | 入库时每个素材一次（生成色彩卡） |
| `deep` | `anchor` / `fitTree` / `evaluate` / `annotate` / `stability` | 逆向拆解任务 |
| `apply` | 目标 `anchor` + 应用树 + `evaluate` | 同款应用任务 |
| `targeted` | `fitPerShot` / 区间重拟合 / 更高分辨率曲线 / `bakeLut` | 判定不达标、用户补测 |

`scan` 只在入库时跑；`deep` / `apply` / `targeted` 只在任务需要时触发。选择由**任务模板 + 卡片证据**决定；LLM 可以请求，但不直接执行工具。所有 `skipped` 必须记录原因。

## 10. 评测

- **原子评测**：每个能力独立基准（合成色卡 + 真实片段），指标与数据见 RES-002 / RES-007 / RES-008；
- **卡片**：粗标签一致率、入库耗时、候选压缩率、预筛召回（§6.6）；
- **树保真**：
  - 覆盖充分（v0：fill ≥0.98 且 over5 ≤2%）时，同素材 `meanDE ≤1.5`；
  - 覆盖不足或尾部高时允许到约 3 ΔE，但必须同时报告 `over5` 与 `fill`（A 2.60 / 13.1% / 0.974）；
  - 时间留出 ≤1.3× 训练误差；偶/奇参数最大差 ≤0.05；
  - 树/LUT 对比必须给体积与尾部（当前树为 LUT 的 1.35–1.58× 均值误差、1/740–1/780 体积）。
- **跨素材**：报告联合距离与调色板距离的相对变化；当前目标不是“等于源片”，而是“明显偏向源风格”（约减半）。
- **证据完整性**：拆解任务缺 `annotate` 或 `coverage` 即不完整；应用任务缺目标 `anchor` 或 `evaluate` 即不完整。
- **决策质量**：20–30 个短任务，人工评 `intent.decisions` 的正确性与引用是否成立。
- **成本**：每能力中位耗时、每片分钟成本、缓存命中率。
- **校准**：置信度分桶后的实际正确率；偏差 >0.25 的能力不得输出数值置信度。

## 11. 与现有文档和代码的关系

- [SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md) §5.3 的 `grade-template.json` 在本设计中收敛为 `openfilm.look` 树 + LUT 叶子的形式：树是源，LUT 是叶子；模板的 `perShot`/`confidence`/`palette` 字段映射到树与证据。
- **C1 裁决（2026-12-05）**：[SPEC-015](2026-11-23-color-replication-design.zh-CN.md) 的模板清单是 `looks/templates/<slug>/look-template.json`，其中的 `tree` 字段就是本文的 `openfilm.look` v1 节点数组。本文的语义节点（`channelMix` / `saturation` / `toneCurve`）降阶到 015 的 CTF 原生节点（`matrix` / `cdl` / `tone` / `rgbCurve` / `hueCurve` / `lut1d` / `lut3d`），共用同一编译器与同一文件；不另立 `grade-template.json`。
- [SPEC-011](2026-11-24-audio-evidence-model-design.zh-CN.md) 是姊妹设计：同一套 M/L/R/I、卡片 + 探针、LLM 请求；音频卡与视觉卡不合并。
- [RES-002](../research/2026-11-23-color-breakdown-research.zh-CN.md)：17 点曲线 + 饱和度优于简单 ops，默认强度 0.75。
- [RES-004](../research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md)：空间/时间层不在本文范围；蒙版与特效是后续 P2-B。
- [RES-007](../research/2026-11-24-color-as-readable-tree.zh-CN.md)：节点注册表、求值语义、编译契约；本文不重复格式细节。
- [RES-008](../research/2026-11-24-color-tree-on-real-clips.zh-CN.md)：本文所有实测默认值与验收阈值的来源。
- 代码落点：`packages/openfilm/src/color/{grading,ops,page-grade}.mjs`、`video-lut.mjs`、`studio/ui/src/lib/grade.ts`、`clip-tools.mjs`；新工具宿主建议 `packages/openfilm/src/color/decompose.mjs`。
- `film.html` 不变；分析结果是缓存/附属文件。

## 12. 开放问题

1. **卡片采样网格**：24 帧、50 帧还是按镜头关键帧？需要独立的 color-card-grid 探针（对照音频的 PLAN-2026-11-24-material-card-grid）。
2. **粗标签阈值**：`key/contrast/saturation` 的 v0 阈值是否经得起 10–20 段语料校准？
3. **锚的替代**：灰世界 WB 在品红主导素材上会吃掉偏色（A 的 84.3% 品红），是否需要分位数 WB 或双锚？
4. **per-shot 合并**：多镜头树如何合成一棵可交付的树——加权、分段树，还是只保留全局树 + 镜头表？
5. **LUT 验收**：`fill ≥0.95` 是否足够？17³ 与 33³ 的切换门槛与交付格式待定。
6. **工作空间**：本轮只测 sRGB 8-bit；ACEScct/10-bit/HDR 何时进入，是否需要第二套树语义。
7. **跨渲染器语义漂移**：RES-007 实测两渲染器 mean 0.0456 / max 1.33 ΔE；`annotate` 是否必须绑定求值器版本？
8. **视觉卡范围**：色彩卡是 `visual-card/0` 的一节，还是独立文件？灯光/构图与色彩的刷新节奏是否一致？
9. **风格描述的边界**：`look-annotation` 允许 LLM 写多主观的词（“赛博朋克”），还是只允许受控词表？
10. **同款承诺**：联合距离减半可接受吗？是否需要在 UI 上明确“约一半”而不是“同款”？
11. **成本**：单分钟素材的 `deep` 预算定在多少秒？50 帧 320×180 在当前机器上的实测能否压到 <5 s/分钟？

## 13. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-24 | 首版：粗打标（色彩卡）+ 原子能力 + 证据模型 + 两个任务视图；基于 RES-002/004/007/008 的实测值定默认参数与验收阈值 |
