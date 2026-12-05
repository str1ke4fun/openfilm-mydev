---
id: SPEC-015
type: spec
status: 已实现
implementation: 已实现（2026-12-05）
date: 2026-11-23
related: [R-516, RES-014, RES-013, SPEC-000]
---

# 色彩复刻：参考片模板与一键同款

> 基线：`dev`，`ea6f0d0`（七个插件已默认打开）。
> **实现进展（2026-12-05 回填）**：M1–M5 完成，`docs/superpowers/plans/2026-11-23-color-replication.zh-CN.md` 的 22 项任务全部勾选，分支 `feat/design-docs-closure`。落地：`src/color/look.mjs`（清单校验、强度插值、确定性 CTF 编译）、`plugins/color/look.mjs`（参数拟合、置信度、跨场景测量）、`quality.mjs` 与 `look check`、CLI `look make|list|show|rm|apply|check`、`/looks` 路由、ColorDesk Looks 页签、合成基准 `bench/synth.mjs` 与基线结果 `bench/results/2026-12-05.json`。残差 LUT 与真实素材/人眼 2AFC 基准按设计后置，见报告「未做项」。
> 关联：[RES-014](../research/2026-11-23-color-replication.zh-CN.md)、[RES-013](../research/2026-11-23-color-decomposition-survey.zh-CN.md)、R-516、SPEC-000 §8.11。
> 范围：调色链、ColorDesk、color 插件 CLI/HTTP、评测工具；不改页面渲染器与成片编码器。
> 不做什么：不训练神经网络，不做生成式重打光，不做颗粒/暗角等空间效果，不把 LUT 当作唯一模板内容。

## 0. 结论

1. 新增“**look 模板**”作为一等资产：`look-template.json` 是事实来源（清单内嵌 `openfilm.look` v1 `tree`），确定性编译为 CTF；模板可命名、可存库、可跨项目复制、可给强度。
2. 模板只收**内容无关**的色层（白平衡倾向、色调曲线、饱和度、色相映射、分离色调）与可选的**残差 LUT**；内容相关的曝光/光源在应用时按素材重新平衡。
3. 两种模板：`layer`（ACEScct，全能力，视频与成片）与 `screen`（页面/静帧可画的子集，命名 `filter-look-*`）。页面用的永远是 `screen` 变体，并标注是否精确。
4. 提取默认走**参数拟合**（CDL / GradingTone / RGB 曲线 / 色相曲线），残差 LUT 只在参数层误差仍高时启用，并向恒等收缩；LLM 只产出结构化意图与初值，数值优化器收敛。
5. 评测拆两条线：合成基准测“拆得准不准”（算子识别、参数/函数空间误差、跨场景泛化、置信度校准）；真实素材测“复刻得保不保真”（配对 ΔE00/SSIM，非配对分布指标 + 人眼 2AFC）。
6. 首轮交付聚焦：模板格式、编译、应用、强度、CLI/HTTP、ColorDesk 的 Looks 页签、配对检查与指标库；残差 LUT、最优传输、人眼平台后置。

## 1. 现象与证据

- 调色台已有五个页签与完整的 ACEScct 算子链，但“匹配参考”只写一组逐通道 CDL：`plugins/color/grade.mjs:550-563` 用均值/标准差求 `slope/offset`，斜率夹在 0.6–1.7，没有饱和度、曲线、色相选择。
- 参考入口窄：`grade.mjs:532-544` 只认 film 内的镜头或项目里的一张图，图片只取第 0 秒；不能拿一段参考视频当模板来源。
- 没有模板资产：ColorDesk 只能“导出整条链为 65³ `.cube`”（`ColorDesk.tsx:342-352`），或把导入的 `.cube` 追加到屏幕空间（`:354-369`）；没有名称、来源、统计、强度、可复用清单。
- 没有保真度指标：`measure.mjs:40-89` 是镜头级摘要（IRE、白点、肤色、饱和度、对比度），不能回答“复刻后与参考差多少”。
- 页面/静帧边界明确：`page-grade.mjs:110-136` 跳过色相曲线与 LUT3D 并报告；模板必须携带 `screen` 变体。
- 插件门控已解除：`dev` 上 color 默认打开（`ea6f0d0`），本轮设计可以直接以调色台为入口。

## 2. 目标与非目标

### 2.1 目标

- 从“参考镜头 / 参考图片 / 参考视频”生成一个**可编译、可复核**的模板，保存为 `look.json`。
- 一键把模板应用到选中镜头或整片，支持 0–100% 强度，结果写入现有 `--of-lut` 链，可在预览、成片副本、页面三种通路工作。
- 模板跨项目/跨机器可携带：清单与编译产物随片保存，不依赖本机缓存。
- 给出复刻保真度报告：配对时逐像素 ΔE00/SSIM，非配对时 Lab 分位数/直方图距离，并可人眼对比。
- 为拆解能力提供可重复的合成基准与评分，能区分“算子选错”“参数不准”“换场景失效”。

### 2.2 非目标

- 不做神经网络模型与训练集。
- 不做空间效果（暗角、辉光、柔焦、颗粒）与内容感知局部调色。
- 不改变 ACEScct 工作空间、输出变换或成片编码参数。
- 不把“任意 `.cube`”自动包装成模板；外部 LUT 仍走现有导入路径。
- 不承诺页面/静帧与视频预览逐像素一致；只承诺 `screen` 变体可画并报告近似。

## 3. 用户流程

```text
选中镜头 / 打开 ColorDesk → Looks 页签
  → “从参考新建”：选参考（镜头 / 图片 / 视频），可选输入变换
  → 系统取帧、分析、拟合，展示：模板名、算子摘要、前后缩略、置信度、警告
  → 保存为模板（写入片内 looks/templates/<slug>/look.json 与编译产物）
  → 选中目标镜头（或整片）→ 选择模板 → 强度滑杆 → 应用
  → 失败时停在预览，模板已保存、链未改；可重试、换参考或手动微调
  → “检查保真度”：有参考时给逐像素/结构指标；没有时给分布指标与并排对比
```

命令行同构：

```sh
openfilm color look make <clip|picture|video> --name amber-night [--input rec709] [--frames 6]
openfilm color look list
openfilm color look apply <clip…|all> --look amber-night [--strength 0.8]
openfilm color look check <clip…> --look amber-night [--to <clip|picture|video>] --json
openfilm color look rm <slug>
```

## 4. 状态与失败恢复

| 状态 | 含义 | 用户看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| 取帧失败 | 文件缺失/编码不支持/权限 | 文件名、ffprobe 摘要、建议“换文件或先转码” | 重新选参考；模板不生成 | `look make` 输出 |
| 输入未知 | 参考是 log/HLG/PQ 但未声明 | 默认按 SDR rec709 处理并警告；可 `--input` 覆盖 | 指定输入后重算 | 清单 `source.input`、`analysis.warnings` |
| 拟合失败 | 算子参数越界、样本太少 | 失败算子与索引；不写 CTF，清单留在临时目录 | 放宽约束、换参考、只保留参数层 | 编译校验错误 |
| 置信度低 | 跨镜头不一致、残差高、参数触边 | 模板标“低置信度”，默认强度降到 50% | 手动微调后另存 | `analysis.confidence` |
| 应用被拒 | 目标是页面/静帧而模板只有 layer | 说明“该模板需要视频通路”，提供 `screen` 变体或取消 | 生成近似或换模板 | `look apply` 错误 |
| 编译失败 | CTF schema/范围校验失败 | 字段路径与期望范围 | 修正清单或参数后重编译 | `lookCtf` 抛错 |
| 检查无配对 | 参考与素材不是同一场景 | 只给分布指标，标 `paired:false` | 换配对参考或看人眼对比 | 报告 JSON |
| 中断 | 进程被杀/磁盘满 | 原子写入，旧模板与链不受影响 | 重试；临时文件可清理 | `look.json.tmp` |

规则：所有写盘先写 `<name>.tmp` 再 `rename`；应用模板走现有 `write()`（可撤销），先写文件再改 `film.html`；失败时链保持原样。

## 5. 方案

### 5.1 模板清单

```json
{
  "version": 1,
  "slug": "amber-night",
  "name": { "en": "Amber night", "zh-CN": "琥珀夜" },
  "kind": "layer",
  "space": "acescct",
  "source": {
    "type": "clip",
    "ref": "film.html#s12",
    "sha1": "…",
    "input": "rec709",
    "seconds": [1.2, 2.4, 3.6],
    "width": 960
  },
  "tree": [
    { "type": "cdl", "name": "look-white", "slope": [1.03, 1.0, 0.94], "offset": [0.004, 0, -0.006], "power": [1, 1, 1], "saturation": 1.0 },
    { "type": "tone", "name": "look-tone", "style": "log", "contrast": 0.12, "highlights": 0.04, "shadows": -0.03 },
    { "type": "hueCurve", "name": "look-hue", "hueHue": [[0, 0], [0.55, 0.58], [1, 1]] }
  ],
  "strength": { "default": 1, "steps": [0.25, 0.5, 0.75, 1] },
  "analysis": {
    "reference": { "luma": { "median": 0.41 }, "white": { "kelvin": 4200 }, "saturation": { "mean": 0.34 } },
    "fit": { "deltaE00_p50": 1.1, "deltaE00_p95": 3.8, "residual": false },
    "confidence": 0.78,
    "warnings": [],
    "screen": { "exact": false, "skipped": ["GradingHueCurve"] }
  },
  "created": "2026-11-23T12:00:00.000Z",
  "tool": { "name": "openfilm", "version": "0.4.0" }
}
```

规则：

- **`tree` 是唯一事实源（C1 裁决，2026-12-05）。** 节点类型 `matrix` / `cdl` / `tone` / `rgbCurve` / `hueCurve` / `lut1d` / `lut3d` 一一映射到 CTF writer；CTF 与 LUT 都是编译产物。`ops` 字段不再使用。SPEC-012 的语义节点（`channelMix` / `saturation` / `toneCurve`）由 SPEC-012 降阶到这些原生节点，不新增文件格式。
- 未知字段保留，未知 `type` 拒绝。
- `kind=screen` 时 `tree` 只能是 `matrix`、`cdl`（含 saturation）、`lut1d`、逐通道曲线；其它节点必须在 `make` 时转换或报错。
- `space` 首版只允许 `acescct`；`display` 留给后续“直接套在成片上的滤镜”语义。
- `residual` 若存在，是 `residuals/<slug>-33.cube` 的相对路径，并记录 `strength` 与收缩系数。
- 清单不含密钥、不含绝对路径；`sha1` 用于溯源。

### 5.2 文件与模块

| 模块 | 改动 | 风险 |
| --- | --- | --- |
| `packages/openfilm/src/color/look.mjs`（新） | 清单校验、`compileLook(look, strength)`、`lookCtf`、`screenOpsOf`、确定性哈希 | 新格式，需要 golden 测试 |
| `packages/openfilm/src/color/edit.mjs` | 增加 `lut3dXml`（残差用） | CTF 手写易错，需编译回读校验 |
| `packages/openfilm/src/color/chain.mjs` | `lookOf(url)`、`withLookLayers` 辅助 | 现有 `roleOf` 不变 |
| `packages/openfilm/plugins/color/look.mjs`（新） | 取帧、分层拟合、置信度、写清单 | 算法主战场 |
| `packages/openfilm/plugins/color/quality.mjs`（新） | ΔE00、Lab 分位数、直方图/一维 Wasserstein、SSIM、时间稳定性 | 指标体系要固定 |
| `packages/openfilm/plugins/color/grade.mjs` | `referenceOf` 支持视频文件与多帧；`planMatch` 可复用 quality 的统计 | 向后兼容 |
| `packages/openfilm/plugins/color/server.mjs` | 新增 `/looks` 路由 | 鉴权沿用插件路由 |
| `packages/openfilm/plugins/color/skills/color/SKILL.md` | 增加 `look` 命令与使用边界 | 技能文案 |
| `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx` | Looks 页签：列表、新建、应用、强度、检查 | UI 复杂度 |
| `packages/openfilm/studio/ui/src/lib/clip-color.ts` | `lookWrite`（纯写入模型） | 撤销栈 |
| `packages/openfilm/studio/ui/src/lib/look.ts`（新） | 模板类型、清单读取、强度格式化 | 与 `clip-color` 分工 |

### 5.3 提取流水线

1. **归一化**：参考若是 film 内镜头，复用其链到 ACEScct；若是图片/视频，按 `--input` 选输入变换（默认 SDR rec709 反输出）。
2. **取帧**：每镜 25/50/75% 三点；参考视频按场景切分（首版用镜头边界检测，无则等间隔 6 帧）。降到 960 宽测色，保留原宽复核。
3. **稳健锚点**：中性灰/白点、黑位、高光肩部、肤色带；用分位数与截尾均值，不用全图均值。
4. **参数拟合**（默认）：
   - 白平衡：中性灰或最亮 3% 的色度，求 CDL offset 与轻微 slope；
   - 色调：在 log 亮度上拟合 contrast/black/shadow/highlight，`GradingTone`；
   - 饱和度：在 ACEScct 拟合 CDL `sat` 与 `lumSat/satSat` 曲线；
   - 色相：按色相分箱的 hue/sat 偏移，拟合 `GradingHueCurve`；分箱不足时跳过并警告；
   - 目标函数：17³ ACEScct 采样节点 + 中性灰/肤色重点权重的加权 ΔE00，正则项约束参数幅度与曲率。
5. **残差**（可选）：参数层误差 `p95 > 3` 时，拟合 33³ LUT，向恒等收缩 `λ∈[0,1]`；报告残差前后指标。
6. **置信度**：跨帧/跨场景一致性、色域覆盖、残差、参数是否触边；低于 0.5 时默认强度 50%，并在 UI 标出。
7. **输出**：清单 + `layer` CTF + 能画时的 `screen` CTF；写清单最后一步原子 rename。
8. **LLM（可选层）**：技能把用户话术与参考摘要转成 `intent`（色温方向、对比、色相带），作为初值与参数范围；LLM 不生成 XML、不直接给 LUT。

### 5.4 强度与编译

- 强度 `t∈[0,1]` 在参数空间插值：
  - CDL：`slope→1+(s-1)t`、`offset→offset·t`、`power→1+(p-1)t`、`sat→1+(sat-1)t`；
  - GradingTone：各控制量乘 `t`；
  - 曲线：每个点向恒等插值；
  - LUT：与恒等逐节点混合。
- 每个强度编译成一个文件：`looks/look-<slug>-<pct>.ctf`、`looks/filter-look-<slug>-<pct>.ctf`。
- 编译必须确定性：同一清单与强度得到同一字节；`lookCtf` 的 golden 测试记录 SHA-256。
- `compileLook` 只产出 XML 文本；执行仍走现有 `parseColorTransform` + `compile` / `bake`，不新增求值器。

### 5.5 应用

- 目标为视频镜头：模板作为 `layer` 插在 input 与 output 之间；同 slug 的旧层先移除，再次应用是替换。
- 目标为页面/静帧：使用 `screen` 变体；没有时拒绝并说明（不悄悄跳过）。
- 应用顺序：input → look 层 → 用户自己的层 → output → filter。多个模板按应用顺序叠加；UI 只显示当前选中的主模板，其余仍可在链里看见。
- 写入走 `clip-color.ts` 的纯函数：`lookWrite(clips, text, url, strength)` 返回新的 `style` 与要写的文件；调用现有 `write()`，因此可撤销。
- 文件已存在且哈希一致则复用，不重复写。

### 5.6 CLI / HTTP / UI

**CLI**（color 插件，`openfilm color look …`）：

| 命令 | 作用 | 主要输出 |
| --- | --- | --- |
| `make` | 从参考生成模板 | `look.json` 路径、算子摘要、置信度、警告 |
| `list` / `show` | 列出/打印模板 | 名、kind、来源、强度步、置信度 |
| `apply` | 应用到镜头或整片 | 每个镜头：链变化、前后 IRE/白点/饱和度 |
| `check` | 保真度检查 | JSON：配对/非配对指标、缩略图路径 |
| `rm` | 删除模板 | 删除清单与未被引用的编译产物；被引用时只解除引用 |

**HTTP**（`/api/plugins/color/…`，浏览器/受信页面可写，agent 只读或按插件路由规则）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `GET` | `/looks` | 片内模板清单 |
| `POST` | `/looks` | 生成：`{ ref, name, input?, kind?, frames? }` |
| `POST` | `/looks/apply` | 应用：`{ look, clips, strength }` |
| `POST` | `/looks/check` | 检查：`{ look, clips, to? }` |
| `DELETE` | `/looks/:slug` | 删除 |

**UI**：ColorDesk 新增 `looks` 页签（位于 `styles` 之后）：

1. 顶部卡片：当前模板、来源缩略、置信度徽标、强度滑杆（默认清单的 `default`）。
2. 列表：片内模板与库模板分区；卡片显示 kind、算子数、警告。
3. 操作：“从参考新建”“应用到选中/整片”“检查保真度”。
4. 只读细节：算子摘要、跳过项（页面不可画）、拟合误差、创建时间。
5. 无模板时给空状态与一个示例参考，不自动生成。

### 5.7 保真度检查

- **配对**（参考与素材同场景）：
  - 同一归一化时刻各取帧，素材经“输入 + look”到显示空间，参考经反输出到同一空间；
  - 指标：ΔE00 p50/p90/p95/p99、>2/>5 比例；SSIM（亮度，480p）；过曝/欠曝比例变化；逐帧时间稳定性。
- **非配对**：Lab 分位数（5/25/50/75/95）差、3D 直方图距离（首版 16³ 直方图交集 + 每通道一维 Wasserstein；sliced-Wasserstein 留研究项）、scope 摘要差；明确标 `paired:false`。
- 报告写入 `looks/templates/<slug>/check-<timestamp>.json`，UI 可展开；不自动改链。
- 基线对比：同一命令可加 `--baseline match|none|filter:<id>`，输出并排报告。

### 5.8 兼容与回滚

- 新文件全部在 `looks/` 下，旧片不受影响；旧 `match`/`filter` 路径保留。
- 清单 `version` 不匹配时只读展示、拒绝编译；不自动迁移。
- 应用失败不改 `film.html`；已写文件可复用，无脏状态。
- 删除模板不删除仍在链里引用的文件；只提示哪些镜头在用。
- 页面/静帧仍走 `pageStages`；`screen` 变体若含不可画算子，编译时拒绝而不是静默近似。

## 6. 测试与验收

### 6.1 自动化

- 清单校验：必填、未知算子、`kind=screen` 的算子白名单、路径越界。
- 编译 golden：同一清单 × 强度 {0, 0.25, 0.5, 0.75, 1} 的 SHA-256 固定；`t=0` 为恒等（编译回读校验），`t=1` 与直接算子一致。
- 强度：参数插值端点与单调性（同一像素不出现反向跳变）。
- 页面：`screen` 模板经 `pageStages` 无 `skipped`；`layer` 模板在页面上被拒绝并给出原因。
- 指标：ΔE00 过 Sharma 测试向量；Lab 分位数与一维 Wasserstein 的手算 fixture；SSIM 对恒等为 1。
- 提取：合成算子（已知 CDL/Tone/Hue）在映射回函数空间后 ΔE00 p95 ≤ 阈值；跨场景泛化误差不超过同场景 2 倍。
- 参考：`referenceOf` 接受视频文件多帧；图片仍取第 0 秒但可指定秒数。
- 写入：`lookWrite` 纯函数；应用后链顺序正确；撤销恢复原链。
- 命令：

```sh
node --test packages/openfilm/src/color/look.test.mjs
node --test packages/openfilm/plugins/color/quality.test.mjs
node --test packages/openfilm/plugins/color/look.test.mjs
node --test packages/openfilm/plugins/color/grade.test.mjs
pnpm --filter openfilm typecheck
pnpm --filter @openfilm/desktop typecheck
node scripts/check-docs.mjs
```

### 6.2 手工冒烟

- [ ] 干净环境：color 插件默认打开，Looks 页签可见。
- [ ] 参考为 film 内镜头：生成模板 → 应用同场景另一镜头 → 预览无明显断层。
- [ ] 参考为项目图片：只取一帧，模板可用，警告“单帧参考”。
- [ ] 参考为外部视频：取帧成功；编码不支持时错误可读。
- [ ] 页面/静帧：`screen` 模板可画；`layer` 模板被拒并说明。
- [ ] 强度 0 / 50 / 100：预览与成片副本一致；0 等于不调。
- [ ] 检查：配对报告有 ΔE00/SSIM；非配对标 `paired:false`。
- [ ] 删除模板：被引用时只解除引用，不破坏链。
- [ ] 换机器：复制整片目录，模板仍可应用。

### 6.3 评测交付

- 合成基准：至少 20 个真值 look × 6 类素材；报告算子 F1、参数误差、函数空间 ΔE00、跨场景泛化、置信度 ECE。
- 真实基准：至少 10 段参考；配对与非配对各一组；与 `match`、库滤镜最近邻、人工模板对比。
- 结果表保存到 `packages/openfilm/plugins/color/bench/results/<date>.json`，文档只引用，不手抄。

## 7. 开放问题

| 问题 | 影响 | 需要谁决定 |
| --- | --- | --- |
| UI 放新页签还是并入 `styles`？ | 入口与信息密度 | 产品 |
| 模板是否进共享库（跨项目）还是只随片？ | 复用与管理 | 产品 |
| 首版是否实现残差 LUT？ | 表达力/页面兼容/评测难度 | 工程 |
| `--frames` 默认 3 还是 6？ | 成本与稳定性 | 色彩/工程 |
| 置信度阈值与默认强度降级规则 | 用户体验 | 产品/色彩 |
| 配对检查的对齐方式（归一化时间 vs 光流） | 指标可信度 | 研究 |
| 人眼 2AFC 的平台与样本量 | 结论强度 | 研究 |

## 8. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-23 | 首版：模板格式、提取、应用、指标与评测设计 | 用户要求深化“参考片→模板→素材”闭环；RES-014 给出证据与方法比较 |
| 2026-12-05 | C1 裁决：清单改名 `look-template.json`，`ops` 收敛为内嵌 `openfilm.look` `tree`；CTF/LUT 是产物 | 与 SPEC-012 共用事实源，避免两套文件格式（路线图 C1/C7） |
