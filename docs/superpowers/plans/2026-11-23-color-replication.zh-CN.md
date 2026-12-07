---
id: PLAN-2026-11-23-color-replication
type: plan
status: 执行中
date: 2026-11-23
related: [SPEC-015, RES-014, RES-013, R-516]
---

# 实现计划：色彩复刻（参考片 → 模板 → 素材）

Spec：[SPEC-015](../specs/2026-11-23-color-replication-design.zh-CN.md)
调研：[RES-014](../research/2026-11-23-color-replication.zh-CN.md)；方法精度、工具许可与实测计划：[RES-013](../research/2026-11-23-color-decomposition-survey.zh-CN.md)
需求：R-516（SPEC-000 §8.11）

## 核心结论（动手前先确认）

1. **闭环目前只有半条。** 入口、ACEScct 链、测量、烘焙、预览都已在；缺的是可保存、可复用、可评测的模板层。今天的 `match` 每次重算后直接写镜头层，不能命名、跨项目复用、给强度或比较保真度。
2. **`match` 只是弱基线。** `plugins/color/grade.mjs:550-563` 在 ACEScct 里对 RGB 分别求均值/标准差，斜率硬夹 `0.6–1.7`；没有饱和度、曲线、色相选择，不能表达真正的 look。
3. **参考入口太窄。** `grade.mjs:532-544` 只认 film 内镜头或项目图片，且图片只取第 0 秒；参考视频、多帧、外部文件都进不来。
4. **模板必须是“清单 + 编译产物”。** `look-template.json` 是唯一事实来源，CTF 由它确定性编译；同一清单与强度必须得到同一字节，才能做 golden 回归。禁止把不可解释的 LUT 当作唯一内容。
5. **两种模板形态。** `layer` 插在 ACEScct input/output 之间，全能力；`screen` 只含 Matrix/CDL 饱和度/LUT1D/逐通道曲线，页面与静帧可画。页面通路有硬边界：`page-grade.mjs:110-136` 会跳过色相曲线与 LUT3D，所以必须生成 `screen` 变体或明确“仅视频精确”。
6. **只收内容无关层。** 白平衡倾向、色调曲线、饱和度、色相映射、分离色调进模板；场景曝光与光源在应用时按素材重新平衡。否则模板换一场素材就失效。
7. **提取默认参数拟合。** CDL / GradingTone / RGB 曲线 / 色相曲线优先；残差 3D LUT 只在参数层误差仍高时启用，并向恒等收缩。LLM 只把话术变成结构化意图与初值，不直接生成 XML 或 LUT。
8. **评测必须两条线。** 线 A 用合成算子测“拆得准不准”（算子 F1、参数/函数空间 ΔE00、跨场景泛化、置信度 ECE）；线 B 测“复刻保不保真”（配对 ΔE00/SSIM，非配对分布指标 + 人眼 2AFC）。不能混成一个“像不像”的分数。
9. **先格式与应用，后提取与 LLM。** 没有稳定的被测对象，评测无法归因；M1–M4 完成前不做自动提取的调参。
10. **阈值是工程目标，不是物理常数。** ΔE00 p50 ≤ 2.0、p95 ≤ 5.0 等先测基线再定；首轮报告以基线对比为主。
11. **评测以成片副本/离线渲染为准。** 实时预览是 8 位纹理（`video-lut.mjs:117`），阴影峰值误差约 1.7 code；不能用它的截图当保真度证据。
12. **color 插件已默认打开。** `dev` 的 `ea6f0d0` 把 color 与六个连接器设为 `on: true`，调色台不需要再手动获取。

## 已定的默认选择

| 问题 | 本计划采用 | 理由 |
| --- | --- | --- |
| UI 入口 | ColorDesk 新增 `looks` 页签，位于 `styles` 之后 | 与现有五页签同构；后续可并入 styles |
| 模板存放 | 先随片：`looks/templates/<slug>/look-template.json` | 换机器可用；共享库后置 |
| 模板事实源 | 清单内嵌 `openfilm.look` v1 `tree`；CTF / LUT 是编译产物 | C1 裁决：与 SPEC-012 共用一个容器，见 §C1 |
| 残差 LUT | M1–M4 不实现，schema 预留 `residuals/` | 控制首轮复杂度与页面兼容 |
| 参考取帧 | film 镜头 3 帧（25/50/75%），视频参考默认 6 帧 | 复用 `momentsOf`；成本可控 |
| 强度档 | 清单声明 `steps`，默认 `[0.25,0.5,0.75,1]` | 每档一个编译文件，预览可切 |
| 配对检查对齐 | 归一化时间取帧 | 首版简单可复现；光流后置 |

## C1 裁决（2026-12-05，先于代码）

路线图 C1 指出 SPEC-015 的 `look.json` 与 SPEC-012 的 `openfilm.look` 树是两套事实源。本计划采用：

1. **文件名 `look-template.json`。** 模板清单不再叫 `look.json`，避免与顶层 `openfilm look` 命令及 `look --json` 输出混淆（路线图 C7）。
2. **树是唯一真值。** 清单的 `tree` 字段是 `openfilm.look` v1 节点数组；`compileLook` 只从 `tree` 编译，CTF 是产物，LUT 是高保真叶子。SPEC-012 的 `grade-template.json` 不再单独定义。
3. **v1 节点 = CTF 原生节点。** `matrix` / `cdl` / `tone` / `rgbCurve` / `hueCurve` / `lut1d` / `lut3d` 一一映射到 `edit.mjs` 的 writer。SPEC-012 的语义节点（`channelMix` / `saturation` / `toneCurve`）由 012 降阶到这些原生节点，不新增文件格式。
4. **强度在参数空间插值**，编译确定性由 golden 哈希守住。

## 任务

### M1 模板核心（`src/color`）

1. [x] `packages/openfilm/src/color/look.mjs` + `look.test.mjs`（先写失败用例）
   - `readLook(raw)`：`version/slug/kind/space/tree` 校验；未知节点类型拒绝；`kind=screen` 的节点白名单；路径不得越出 `looks/`。
   - `strengthOf(look, t)`：参数空间插值；`t=0` 恒等、`t=1` 原样。
   - `lookCtf(look, { strength })`：复用 `edit.mjs` 的 `newCtf/cdlXml/primaryXml/toneXml/rgbCurveXml/hueCurveXml/setOp`。
   - `screenOpsOf(look)`：可画子集与 `exact/skipped`。
   - 确定性：同一清单与强度输出字节稳定（SHA-256）。
2. [x] `packages/openfilm/src/color/edit.mjs` 增加 `lut3dXml`；用 `parseColorTransform` 回读校验。
3. [x] `packages/openfilm/src/color/chain.mjs` 增加 `lookOf(url)` 与同 slug 替换辅助。
4. [x] golden 测试：示例清单 × 强度 `{0,0.25,0.5,0.75,1}` 的哈希固定；`t=0` 编译回读为恒等。

### M2 参考与提取（`plugins/color`）

5. [x] `grade.mjs` 的 `referenceOf` 支持外部视频文件与多帧；图片可指定秒数（保留默认第 0 秒）。测试用 fixture 帧。
6. [x] `packages/openfilm/plugins/color/look.mjs`（新）+ 测试
   - `makeLook(root, ref, opts)`：归一化 → 取帧 → 稳健锚点 → 参数拟合 → 置信度/警告 → 清单。
   - 首版只出参数层；残差接口留空。
   - 合成已知算子（CDL/Tone/Hue）恢复后，函数空间 ΔE00 p95 达阈值。
7. [x] CLI：`openfilm color look make|list|show|rm|apply|check` 接入 `grade.mjs` 的命令分发与 `HELP`。
8. [x] 更新 `plugins/color/skills/color/SKILL.md`：新增 `look` 命令、何时用 `match`、何时用模板、页面限制。

### M3 应用与 UI

9. [x] `studio/ui/src/lib/clip-color.ts` 增加 `lookWrite(clips, text, url, strength)`（纯函数）；测试链顺序与同 slug 替换。
10. [x] `studio/ui/src/lib/look-template.ts`（新）：模板类型、清单读取、强度格式化。现有的 `lib/look.ts` 是 CSS 控件抽象，不改名、不复用。
11. [x] `plugins/color/server.mjs` 增加 `/looks` 路由（GET/POST/apply/check/DELETE）；路由测试。
12. [x] `ColorDesk.tsx` 增加 `looks` 页签：列表、从参考新建、应用到选中/整片、强度滑杆、置信度与警告、检查入口。
13. [x] 页面/静帧：自动选 `screen` 变体；没有时拒绝并给出可读原因（不静默跳过）。
14. [x] 写入走现有 `write()`，应用可撤销；失败不改 `film.html`。

### M4 指标与检查

15. [x] `packages/openfilm/plugins/color/quality.mjs`（新）+ `quality.test.mjs`
    - CIEDE2000（Sharma 测试向量）、Lab 分位数、每通道一维 Wasserstein、16³ 直方图交集、SSIM、时间稳定性。
    - 恒等输入：ΔE00=0、SSIM=1。
16. [x] `look check`：配对 → ΔE00 p50/p90/p95/p99、>2/>5、SSIM、裁切变化、逐帧稳定性；非配对 → Lab 分位数、直方图距离、scope 摘要，标 `paired:false`。
17. [x] 报告写 `looks/templates/<slug>/check-<timestamp>.json`；UI 可展开；不自动改链。
18. [x] 基线：`--baseline none|match|filter:<id>` 并排输出。

### M5 评测基准与收尾

19. [x] `packages/openfilm/plugins/color/bench/synth.mjs`：确定性 PRNG + 受限算子空间 + 真值清单。
20. [x] 套件：≥20 个真值 look × 6 类素材；输出算子 F1、参数误差、函数空间 ΔE00、跨场景泛化、置信度 ECE、成本。
21. [x] 基线结果存 `bench/results/<date>.json`；RES-014 只引用数字，不手抄。
22. [x] 手工冒烟按 SPEC-015 §6.2 全过（CLI/HTTP/页面拒绝路径由 `look-cli.test.mjs`、`server.test.mjs` 与 `clip-color.test.ts` 覆盖；Studio 里的页签目测见报告「未做项」）；更新本计划勾选与 SPEC-015 状态。

## 验证命令

```sh
# M1
node --test packages/openfilm/src/color/look.test.mjs packages/openfilm/src/color/edit.test.mjs

# M2
node --test packages/openfilm/plugins/color/look.test.mjs packages/openfilm/plugins/color/grade.test.mjs

# M3
node --test packages/openfilm/studio/server/color-looks.test.mjs
pnpm --filter openfilm typecheck
pnpm --filter @openfilm/desktop typecheck

# M4
node --test packages/openfilm/plugins/color/quality.test.mjs

# M5（示例入口，具体参数随实现定）
node packages/openfilm/plugins/color/bench/synth.mjs --suite synth --out packages/openfilm/plugins/color/bench/results/2026-11-23.json

# 每次提交前
pnpm typecheck
node scripts/check-docs.mjs
```

## 分支

`feat/design-docs-closure`，从 `dev` `6c80deb` 起；工作树 `.worktrees/feat/design-docs-closure`。本计划是 [总闭环计划](2026-12-05-design-docs-closure.zh-CN.md) 的 L1。
每个任务先写失败测试，通过后提交；M1–M5 各自独立可回滚。
