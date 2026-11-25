---
id: RES-004
type: research
status: 调研中
date: 2026-11-23
related: [R-511, SPEC-010, R-503, RES-002]
---

# 分层视觉模板生态：色彩、空间蒙版/特效、时间与封装

> 日期：2026-11-23
> 关联：[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-511、R-503、[RES-002](2026-11-23-color-breakdown-research.zh-CN.md)
> 调研问题：把视觉模板拆成色彩变换、空间蒙版/特效、时间质感、工程封装四层后，本项目各层现有可测原子能力是什么？要构建支持“任意空间蒙版与特效”的完整模板生态，应该分几步、每步用什么指标验收？
> 范围说明：**“胶片感”只是触发这轮盘点的例子，不是本路线的范围。** 目标是通用分层模板：空间层必须能承载任意蒙版（人物/肤色/天空/用户绘制/几何）与任意特效实例（暗角、颗粒、halation、色差、漏光、故障、VHS、光效……），胶片感只是其中一个预置包。
> 证据等级：本仓库代码只读审计（2026-11-23 工作树，`packages/openfilm`）+ RES-002 已有实测。本文不新增像素测量；空间层的 0.62 / 5.24 / 14.05 / 4.34 等数字来自 RES-002 §13。
> 结论边界：审计的是当前产品代码，不包含 `.dev/` 实验脚本；路线与阈值是建议草案，需产品/调色师校准。

## 0. 结论

1. **四层里只有①色彩层是“实现完整且可自动化数值测试”的。** `ctf.mjs` 覆盖 OCIO 风格 ops，`ops.mjs` 能从模板烘焙 LUT，`seekable.mjs` 用 ffmpeg `lut3d` 出片，ColorDesk 可导入导出 `.cube/.ctf/.clf`，且这些路径都有数值断言。
2. **②空间层的真实缺口是“通用的参数化效应栈 + 蒙版系统”，不是某几个胶片效果。** 现有 grain/vignette/bloom/leak 等 library 页可以作为第一批 effect type，但它们多为固定素材、只有 1 个 CSS 变量；没有 effect 实例模型、没有参数 schema、没有作用域，也没有“从参考片拟合参数”的能力。halation、色差只是首批需要补的 type 示例，不是路线终点。
3. **蒙版层比特效层更缺。** 已有 `--of-cutout` 人物抠像、`clip-mask.ts` 椭圆/矩形遮罩（羽化、反选）、逐片混合模式；但没有肤色/天空/物体语义标签、没有画笔/跟踪、没有把蒙版接入调色的统一“保护/局部调整/特效作用域”定义，也没有蒙版质量指标。
4. **③时间质感只有碎片。** 运动模糊和转场是完整能力；闪烁、门缝抖动只存在于 `film-8mm`、`projector`、`scratches` 页面内部，没有独立参数、没有逐片控制，也没有时间保真度指标。时间类效果应和空间效果一样，作为 effect 实例统一注册。
5. **④工程封装有零件、没有整包。** 调色链能持久化、滤镜目录有 66 项、copy-to 能复用文件，但**没有一份可移植的跨层模板文件**，没有 effect/mask 的 schema 与版本，没有整包导入导出，没有多层级模板目录。
6. **架构上有一道硬边界：空间/时间效果不能烘进 LUT。** RES-002 §13 实测：纯全局 LUT 0.62 ΔE，把暗角平均进 LUT 后 5.24，中心拟合角落 14.05，加 9×5 增益图才回到 4.34。模板必须分层，LUT 只是色彩层的交付物。
7. **“完整模板生态”的第 0 步不是写效果，而是把可测性从 B/C 级升级到 A 级**：色彩有 ΔE，空间要有径向/频谱/角落指标，蒙版要有 IoU，时间要有方差/PSD；否则每加一个 effect type 只能靠肉眼。
8. **建议路线 P2-A → P2-D**：色彩模板（补 `decompose.mjs` 与 CLI）→ 空间特效栈与蒙版系统（effect registry + 首批参数化效果 + 人物/几何/用户蒙版）→ 时间层（确定性颗粒、可选闪烁/门抖）→ 打包与目录（模板包、版本迁移、往返测试）。胶片感是 P2-D 里的一个预置包，不是特殊引擎。
9. **不承诺**自适应 ISP、美颜、局部色调映射；现有能力只有人物抠像可作蒙版基础。

## 1. 四层模型与对账

| 层 | 内容 | 单个文件能否表示 | 本项目状态 |
| --- | --- | --- | --- |
| ① 色彩变换 | 曲线、色偏、黑场抬升、高光滚降 | 能：3D LUT / CTF | **完整**，有数值测试 |
| ② 空间蒙版/特效 | 蒙版（人物/肤色/天空/用户/几何）、局部调整、空间特效实例（暗角、颗粒、halation、色差、漏光、故障、VHS…） | 不能：需要位置/邻域/语义运算 | **部分**：固定叠加页 + 基础几何遮罩，无统一实例模型 |
| ③ 时间质感 | 闪烁、门缝抖动、逐帧颗粒 | 不能：需要逐帧处理 | **碎片**：只烘焙在个别页面里 |
| ④ 工程封装 | 参数打包、预设、模板工程 | 能：JSON/包 | **部分**：有链与目录，无整包模板 |

## 2. ① 色彩变换：完整且可测

### 2.1 数据模型

- 调色以 CSS `--of-lut: url(...)` 链的形式存在 `film.html` 的 clip `style` 上（`src/film-doc.d.mts:67`、`src/film-doc.mjs:825`/`:833`/`:839`）；链上文件按文件名分工：`looks/in-rec709.ctf` 输入、`looks/out-rec709.ctf` 输出、`looks/filter-*.ctf` 屏幕滤镜、其余 `.ctf` 为层（`src/color/chain.mjs:22`/`:34`/`:54`）。
- 数值调色由 CTF ops 表达（`src/color/ctf.mjs:201` typedef），滑杆/色轮/曲线经 `src/color/adjust.mjs` 物化为 `GradingPrimary` + `GradingTone`（`:69` `adjustOf`、`:99` `withAdjust`），曲线 17 点（`grade.ts:13`），色相曲线 6 类（`adjust.mjs:221`）。

### 2.2 已实现的 ops

`ctf.mjs` 覆盖：Matrix、Range、Log（log2/log10/lin/cam）、Exponent、ASC CDL、ExposureContrast、GradingPrimary（log/linear/video，含逆）、GradingTone、GradingRGBCurve（含逆）、GradingHueCurve（仅正向）、FixedFunction（GamutComp13、Rec2100 surround、RGB/HSV、XYZ 系、Lin↔PQ 等）、LUT1D、LUT3D（三线性/四面体）。另有 ACES 2.0 输出变换（`src/color/aces2.mjs`）。

### 2.3 LUT 管线

| 能力 | 落点 | 说明 |
| --- | --- | --- |
| 解析 `.cube` | `ctf.mjs:962` `parseCube` | 支持 DOMAIN、1D/3D 输入范围；拒绝未知关键字/错误条目数；内部蓝轴最快 |
| 解析 `.ctf/.clf` | `ctf.mjs:210` `parseCtf` | 与 `.cube` 统一入口 |
| 烘焙 | `ops.mjs:47` `compile`、`:542` `bake` | 尺寸 2–129，默认 65；可选 log2 shaper（`0.18·2^-8 … 0.18·2^6`） |
| 导出 `.cube` | `ops.mjs:585` `cubeText` | 红轴最快，6 位小数；拒绝 shaper/1D 输出 |
| 预览 | `video-lut.mjs:78` `bindLut` | WebGL2 3D 纹理，1920 边长，RGB16F，线性采样 |
| 出片 | `seekable.mjs:375`/`:379` | ffmpeg `lut3d=…:interp=tetrahedral`，失败回退未调色 |
| UI 导入导出 | `ColorDesk.tsx:342`/`:354` | 导出 65³，导入 `.cube/.ctf/.clf` |

### 2.4 测试与缺口

已有数值测试：`ctf.test.mjs`（烘焙精度、格点顺序、尺寸校验、半浮点）、`adjust.test.mjs`（文件版 vs SVG 版）、`page-grade*.test.mjs`、`seekable.test.mjs:410-438`/`:492`、`film-graded.test.mjs`、`plugins/color/test/grade.test.mjs`、`film-doc.test.mjs:425-432`。

缺口：

- 没有命名预设/模板的保存与加载（HTTP 路由只有 frame/footage/transforms/input/balance/match）。
- `decompose.mjs` 与 CLI `color extract/apply/eval` 不存在；模板 schema 只存在于文档。
- 强度、肤色/品牌色/字幕保护、confidence 不是一等字段，只在研究脚本里。
- 色相曲线可渲染，但没有从参考片拟合色相曲线的方法。

## 3. ② 空间蒙版/特效：有素材，无统一实例模型

现有 library 素材以胶片感类效果为主，这是历史原因；它们只是 effect type 的第一批样例，不是引擎的边界。

### 3.1 现有特效素材（样例，不是全部）

| 效果 | 实现 | 可调参数 | 测试 |
| --- | --- | --- | --- |
| 颗粒（视频） | `library/effects/grain/files/grain.html:9-12`：`feTurbulence` + `mix-blend-mode: overlay`，靠 `background-position` 6 步/0.24 s 重随机 | 仅 `--amount`（默认 0.35） | 结构测试 + 试装（`library-trial.test.mjs:101`） |
| 颗粒（静帧） | `components/canvas/adjust.tsx:19`/`:178`/`:206-207`：固定格点噪声、中间调加权，最大 0.14 | 0–100 滑杆 | 无 |
| 暗角（视频） | `library/effects/vignette/files/vignette.html:9-10`：径向渐变，透明 50% → 85% 颜色 | 仅 `--color` | 结构测试 |
| 暗角（静帧） | `adjust.tsx:198-204` | ±100 滑杆 | 无 |
| 辉光/漏光/光晕 | `effects/bloom`、`light-leak`、`anamorphic-flare` 等 canvas 叠加页，screen 混合 | `--color/--amount/--speed` | 结构测试 |
| 单条片辉光 | `film-doc.mjs:309`：`drop-shadow(0 0 var(--fx-glow) …)` | 0–60 px（`MotionPanel.tsx:26`） | 字符串测试（`clip-motion.test.mjs:56-58`） |
| 其他纹理 | `halftone`、`scanlines`、`dv-camcorder`、`vhs`、`tv-static`、`sepia-paper` | 页面内固定 | 结构测试 |

**不存在**：halation（只有 `canvas-camera.ts:43` 的生图提示词）、色差/色边（`rgb-split` 是转场撕裂，不是边缘色散）、镜头畸变、独立尘埃/划痕层、逐片 `--fx-vignette/--fx-grain`、生产用 ffmpeg `vignette/noise/gblur/curves/eq`。辉光是画上去的径向雾，不是“阈值提取高光 → 模糊 → 叠加”的卷积 bloom，不能从参考片拟合。

### 3.2 实测边界（引自 RES-002 §13）

| 方案 | 全画面 ΔE | 中心 | 角落 |
| --- | ---: | ---: | ---: |
| 纯全局 LUT | **0.62** | 0.66 | 0.58 |
| 整帧 LUT（空间效果平均进颜色） | 5.24 | 6.16 | 6.15 |
| 中心裁剪 LUT | 7.96 | **1.64** | **14.05** |
| 中心 LUT + 9×5 增益图 | **3.09** | 1.56 | **4.34** |

读法：空间效果必须独立渲染；低分辨率增益图可以作为位置相关效果的兜底，但颗粒的纹理/时间感 ΔE 衡量不了，必须单独成层。这是“effect 栈”而不是“一张 LUT”的直接证据。

### 3.3 蒙版与局部调整现状

| 能力 | 现状 | 缺口 |
| --- | --- | --- |
| 人物抠像 | `--of-cutout`：人物分割、边缘细化、背景移除 | 未接入调色/特效；没有蒙版缓存与作用域 |
| 几何遮罩 | `studio/ui/src/lib/clip-mask.ts`：椭圆/矩形、羽化、反选；Inspector “faded edges” | 无画笔、无关键帧跟踪、无多遮罩布尔组合 |
| 蒙版语义 | 无肤色/天空/物体标签 | 需要分割模型或用户标注 |
| 蒙版用途 | 只用于画面遮罩/背景移除 | 没有“保护调色 / 局部调整 / 限定特效范围”的统一语义 |
| 蒙版质量 | 无度量 | 需要 IoU、边界误差、时间稳定性 |

模板里的蒙版建议统一为“区域 + 用途”：

```jsonc
{ "id": "person", "source": "of-cutout", "feather": 0.25, "track": "auto" }
```

用途由引用方声明：`protect`（排除调色）、`localGrade`（局部调色）、`effectScope`（只在该区域内外应用特效）。

### 3.4 缺口总表

- 没有 effect 实例模型（type、params、顺序、混合模式、色彩空间、作用域）。
- 没有 effect type registry / schema 校验；新增效果只能改页面 HTML。
- 没有参数化（多数只有 1 个 CSS 变量），没有“从参考片拟合参数”。
- 没有蒙版接入调色的统一语义与质量指标。
- 时间类效果没有独立参数，无法和空间效果统一打包。

## 4. ③ 时间质感：只有碎片

| 能力 | 现状 | 可测性 |
| --- | --- | --- |
| 运动模糊 | 完整：渲染期多采样（`render.mjs:253`/`:687-734`），项目设置 `samples/shutter`（`project-settings.mjs:32-48`），有测试 | 数值/回归测试 |
| 原生转场 | 完整：dissolve/crossfade/dip-black/dip-white/fade-in/fade-out/move，默认 500 ms（`transitions.ts:43`/`:48`），有测试 | 有 |
| 页面转场 | 61 个 library 转场（`light-leak`、`film-burn`、`projector` 等） | 结构测试 |
| 闪烁/门缝抖动 | 只烘焙在 `film-8mm.html:61-63`（18 fps、门抖）、`scratches.html:12-13`、`anamorphic-flare.html:61`、`transitions/projector` | 无 |
| 颗粒逐帧性 | grain 页靠 CSS 动画重随机，无固定种子、无 fps/时域统计 | 无 |
| QC | `watch.mjs:1-14` 能标记闪屏/跳帧/静帧 | 检测，不是保真度 |

缺口：没有独立的 flicker / gate weave / grain temporal 参数，没有逐帧调制 API，没有时间保真度指标（方差比、闪烁 PSD、位移）。时间类效果应作为 effect 实例注册（`type: grain/flicker/gateWeave`），和空间效果共用打包与作用域。

## 5. ④ 工程封装：有零件，没有整包

已有复用机制：

- **项目持久化**：调色链在 `film.html` 的 `--of-lut` 里，随项目保存。
- **分层文件**：`looks/group-*.ctf` 共享、`looks/shot-*.ctf` 逐条（`chain.mjs:70`/`:98`/`:107`）。
- **copy-to**：把一个 clip 的调色文件/style 复制到其他 clip（`clip-color.ts:138`、ColorDesk `:721-762`）。
- **内置目录**：66 个 `kind:"look"` 滤镜（`library/catalogs/filters.json`），ColorDesk Styles 页可套用；library 模板（如 `old-days`）已能把 grain 页打包进模板。
- **LUT 交付**：ColorDesk / `--of-lut` 导入导出 `.cube`。

缺失：

- 没有一份可移植的、跨四层的模板文件；模板 schema 尚未实现。
- 没有 effect/mask 的 type registry、schema 版本、confidence、`untested`、归属/许可字段。
- 没有整包导入导出、没有多层级模板目录、没有模板往返测试。
- 没有“从参考片 → 模板”的确定性拆解入口（`decompose.mjs`）。

## 6. 可测性分级

| 级别 | 含义 | 覆盖 |
| --- | --- | --- |
| A 自动化数值测试 | `node --test` 里有断言，能证明误差边界 | ① 色彩全部；运动模糊/转场 |
| B 实验度量，未进产品 | 研究脚本能算，产品/CI 没有 | ② 的角落 ΔE、增益图；蒙版 IoU（待建）；③ 的时域方差（待建） |
| C 结构测试 | 只验证文件存在/能加载/能试装 | ② 的颗粒/暗角/辉光页 |
| D 无度量 | — | halation、色差、③ 的闪烁/门抖保真度 |

每层的目标指标：

| 层 | 指标 |
| --- | --- |
| 色彩 | ΔE00 均值/p95、调色板距离、角落/最差格 ΔE、高光裁切、肤色 ΔE |
| 空间效果 | 径向剖面误差、角落 ΔE、增益图残差、频谱/振幅（颗粒） |
| 蒙版 | IoU、边界误差、时间稳定性（帧间抖动）、用途正确性（保护区 ΔE） |
| 时间 | 时域方差比、闪烁 PSD、门抖位移、逐帧可复现性 |
| 封装 | 导出→导入→渲染的指标可复现；schema 迁移后不漂移 |

“完整做模板生态”的第 0 步是把 B/C 升级为 A：每层都要有可复算的指标和合成真值，否则每加一个 effect type 只能靠肉眼。

## 7. 模板格式建议（v3）

在 RES-002 §7 与 §13.5 上扩展为“签名 + 全局调色 + 交付 LUT + effect 实例栈 + 蒙版 + 局部调色 + 置信度”：

```jsonc
{
  "version": 3,
  "id": "look/portra-400",
  "source": { "sha256": "…" },            // 只存哈希，不存参考帧
  "grade":   { "curves": { "points": 17, "r": [], "g": [], "b": [] },
               "mix": null, "sat": 0.80, "hueCurves": [] },
  "lut":     { "path": "cache/grades/portra-400.cube", "size": 33,
               "shaper": "log2", "bakedFrom": "grade" },
  "localGrades": [
    { "mask": "person", "grade": { "exposure": 0.1, "sat": 0.9 }, "blend": 0.8 }
  ],
  "effects": [
    { "type": "vignette", "params": { "amount": 0.52, "inner": 0.42, "outer": 1.0 },
      "space": "srgb", "blend": "normal",
      "mask": { "id": "person", "mode": "outside" },
      "fit": { "kind": "residual", "cornerDE": 4.34 } },
    { "type": "grain", "params": { "amount": 0.055, "size": 1.0 },
      "temporal": { "fps": 24, "seed": 7 } },
    { "type": "halation", "params": { "threshold": 0.85, "radius": 12, "tint": "#ff5a3c", "amount": 0.3 } },
    { "type": "gainMap", "params": { "cols": 9, "rows": 5, "space": "srgb", "data": [] } }
  ],
  "masks": [
    { "id": "person", "source": "of-cutout", "feather": 0.25 },
    { "id": "logo", "source": "user", "geometry": { "kind": "rect", "rect": [0.82, 0.05, 0.16, 0.12] }, "feather": 0.01 },
    { "id": "skin", "source": "segmentation", "protect": true }
  ],
  "delivery": { "strength": 0.75, "protect": ["skin", "logo", "captions"] },
  "confidence": { "coverage": 0.62, "stability": 0.98, "fitResidual": 0.7, "contentRisk": 0.3 },
  "fit": { "evidence": "reference-only",
           "spatialResidual": { "cornerDE": 4.34, "maxCellDE": 5.14 } },
  "untested": ["night", "HDR", "skin"]
}
```

原则：

1. `grade` 只放无记忆全局色彩；`effects` 是**有序实例栈**，每个实例有 type/params/space/blend/作用域；`masks` 是区域定义；`localGrades` 是带蒙版的调色。
2. effect type 由注册表声明 schema（参数、维度 spatial/temporal、能否拟合、默认值），模板只引用 type 名，便于扩展新特效而不改模板格式。
3. LUT 永远从 `grade` 烘焙，不把 `effects` 烘进去。
4. `fit.evidence` 记录证据类型（chart > pairs > reference-only）；`spatialResidual` 是“只做颜色”的诚实度指标。
5. 模板只存参数、增益图和遮罩几何，不存参考片画面。
6. `untested` 是产品诚实性字段，Agent 不得对未验证内容作确定断言。

### 7.1 effect type 注册表示例

| type | 维度 | 首批 | 现有素材 | 可拟合 |
| --- | --- | --- | --- | --- |
| vignette | spatial | 是 | `library/effects/vignette` | 是（径向残差） |
| grain | spatial + temporal | 是 | `library/effects/grain`、`adjust.tsx` | 是（高通 + 时域方差） |
| leak | spatial | 是 | `library/effects/light-leak` | 是（线性残差） |
| bloom | spatial | 是 | `library/effects/bloom`（需改为阈值 + 模糊） | 是 |
| halation | spatial | 是（新） | 无 | 是 |
| ca | spatial | 可选 | 无 | 近似 |
| gainMap | spatial | 是 | 无 | 是（兜底） |
| scanlines / vhs / glitch / light-rays / bokeh | spatial | 作为固定素材导入 | `library/effects/*` | 否（艺术资产） |
| flicker / gateWeave | temporal | 可选 | `film-8mm` / `projector` 内部 | 是（时域残差） |

“胶片感”就是一个包含 vignette + grain + halation + leak + 低饱和 grade 的预置包；引擎不需要为它写特例。

## 8. 渲染架构：三阶段，预览=导出

```text
color stage    全局 ops/LUT（已有：CPU 参考 + ffmpeg lut3d + WebGL2）
    ↓
spatial stage  蒙版解析 → 局部调色 → 有序 effect 栈（含作用域/混合/色彩空间）
    ↓
temporal stage 确定性逐帧 PRNG + 低频调制（闪烁/门抖）
```

- 可拟合的空间/时间效果必须在同一套帧处理器里实现，预览、导出、`.cube` 三路共用；library HTML 页保留为“艺术性固定素材”，通过 `source: fixed` 导入为 effect 实例。
- 空间阶段按“位置/邻域/语义”设计：位置相关用解析函数或低分辨率增益图；邻域相关（bloom/halation/CA）用模糊/通道缩放；语义相关（局部调色/保护）用蒙版。
- 蒙版阶段统一解析为 `Float32Array` 权重图，供局部调色和 effect 作用域复用；人物/几何/用户蒙版共用同一接口。
- 时间阶段只做逐帧、可复现的调制；所有随机量必须有 seed，保证同模板同素材可复现。

## 9. 路线与验收

| 阶段 | 内容 | 退出指标 |
| --- | --- | --- |
| P2-A 色彩模板 | `decompose.mjs`（`analyzeFrames/fitTemplate/applyTemplate/bakeCube/evaluateTemplate`）、CLI `color extract/apply/eval`、ColorDesk 强度/保护/置信度 | 沿用 RES-002 §9：留出帧平均 ΔE ≤1.5、p95 ≤4；3 段新素材 ≤2.5；palette 不得比输入恶化 >20%；肤色 ΔE ≤5 |
| P2-B 空间特效栈与蒙版 | effect registry（schema 校验）；首批参数化渲染：vignette/grain/leak/halation/ca/gainMap；蒙版：人物（of-cutout）、几何（clip-mask）、用户绘制；用途：protect/localGrade/effectScope；残差分解拟合可拟合 type | 合成手机滤镜角落 14.05 → ≤5；手绘蒙版 IoU ≥0.8（草案）；保护区肤色 ΔE ≤5；真实素材检测有误报控制（检测不到就不加）；现有固定素材可导入为 `source: fixed` |
| P2-C 时间层 | 颗粒固定种子、按 fps 逐帧；flicker/gateWeave 作为 temporal effect type；仅当残差显示时域方差才启用 | 时域方差比在 ±15% 内；无可见闪烁伪影；同模板重复渲染逐字节可复现 |
| P2-D 打包生态 | 模板包（JSON + `.cube` + preview + 归属字段）、导入导出、多层级模板目录、effect type 版本迁移；胶片感作为首个预置包 | 往返测试：导出 → 导入 → 渲染 → 指标可复现；跨项目模板可直接打开；新增 effect type 不改模板 schema |

成本与优先级：

- **便宜、建议顺手做**（各 1–2 天）：把现有 grain/vignette 页升级为参数（amount/softness/scale）；halation 用“阈值提取高光 → 模糊（偏红通道）→ screen 叠加”；色差用 R/B 通道径向缩放。
- **贵、放在残差阶段之后**：从参考片自动拟合空间/时间参数。
- **不承诺**：自适应 ISP、美颜、局部色调映射；这些依赖场景分类与语义分割，现有能力只有 `--of-cutout` 人物抠像可作蒙版基础。

## 10. 产品与治理建议

- **两个入口分开命名**：「导入 LUT/预设」（最快、最准；补“拖入 `.cube` → 预览 → 强度 → 导出”短路径）与「从参考片提取风格」（输出全局颜色 + 可选的 effect 栈候选，带 confidence；检测到暗角/颗粒时提示“只复刻了颜色”）。
- **空间特效/蒙版库**：Effect 目录按 type 分类，固定素材和可拟合参数化效果分开标注；蒙版库支持人物/几何/用户来源。
- **残差视图**：预览时显示“参考 − 结果”差异图，角落变暗/颗粒/肤色偏移一眼可见。
- **保护是一等字段**：肤色保护从 YCbCr 规则升级为人物/皮肤蒙版（复用 `--of-cutout`），模板记录 `protect` 与是否人工确认。
- **目录与版本**：多层级 look 目录沿用 `filters.json` 的形态；schema 带版本、置信度、`untested`；旧模板可迁移；effect type 注册表独立版本化。
- **归属与许可**：模板只存参考片 sha256 与参数，不存帧；导出包带 `license/attribution` 字段，防止参考片画面随模板传播。
- **Agent 约束**：Agent 不直接改像素/LUT；写模板或调用 `openfilm color`，与用户手动调节走同一套文件。

## 11. 复现

本文为代码审计，不新增测量脚本。审计范围：

- `packages/openfilm/src/color/*`（ops、CTF、adjust、chain、page-grade）、`src/video-lut.mjs`、`src/seekable.mjs`、`src/film-doc.mjs`
- `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx`、`lib/grade.ts`、`lib/clip-color.ts`、`lib/clip-mask.ts`
- `packages/openfilm/library/effects/*`、`library/transitions/*`、`library/catalogs/filters.json`
- `packages/openfilm/src/render.mjs`、`src/watch.mjs`、`studio/ui/src/lib/transitions.ts`

给出的 ΔE 数字与空间层边界均来自 [RES-002](2026-11-23-color-breakdown-research.zh-CN.md) §13 与 §12 的原始 JSON；蒙版能力来自 `--of-cutout` 与 `clip-mask.ts` 的现有实现；文档检查用 `pnpm check:docs`。

## 12. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-23 | 初稿 | 四层模型对账、可测性分级、模板 v3、P2-A…D 路线 |
| 2026-11-23 | 更正范围 | “胶片感”只是例子；改为通用分层视觉模板，空间层采用 effect 实例栈 + 蒙版系统，支持更多空间蒙版/特效 |
| 2026-11-24 | 关联 [RES-007](2026-11-24-color-as-readable-tree.zh-CN.md) | 色彩层（`grade` 节点）的可读树格式、编译契约与逆向边界 |
