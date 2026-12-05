# 设计文档闭环报告（L1 · SPEC-015 色彩复刻）

> 分支：`feat/design-docs-closure`（worktree `.worktrees/feat/design-docs-closure`），基线 `dev` `6c80deb`。
> 日期：2026-12-05。计划：[总闭环计划](2026-12-05-design-docs-closure.md)、[SPEC-015 计划](2026-11-23-color-replication.zh-CN.md)（22/22 勾选）。
> 口径：只有本报告列出的命令实际跑过、输出如下，才把 SPEC-015 的 `implementation` 写成「已实现」。

## 1. 落地项

| 里程碑 | 落地 | 位置 |
| --- | --- | --- |
| M1 模板核心 | 清单 `look-template.json` 校验（未知节点、`screen` 白名单、路径越界）、参数空间强度插值、确定性 CTF 编译、golden 哈希、`lut3dXml`、`lookOf`/`withLook` | `src/color/look.mjs`、`edit.mjs`、`chain.mjs` |
| M2 参考与提取 | 外部视频/多帧/指定秒数的 `referenceOf`；`makeLook` 拟合（CDL、tone、hueCurve 参数层）、置信度与警告；CLI `look make\|list\|show\|rm\|apply\|check`；skill 文档 | `plugins/color/grade.mjs`、`plugins/color/look.mjs`、`bin/look.mjs`、`skills/color/SKILL.md` |
| M3 应用与 UI | `lookWrite` 纯函数（链顺序、同 slug 替换）、`look-template.ts`、`/looks` 路由（列/建/应用/检查/删）、ColorDesk `looks` 页签、`screen` 变体与页面拒绝路径 | `studio/ui/src/lib/clip-color.ts`、`look-template.ts`、`ColorDesk.tsx`、`Looks.tsx`、`plugins/color/server.mjs` |
| M4 指标与检查 | CIEDE2000（Sharma 向量）、Lab 分位数、一维 Wasserstein、16³ 直方图交集、SSIM、时间稳定性；`look check` 配对/非配对报告与 `--baseline none\|match\|filter:<id>` | `plugins/color/quality.mjs`、`grade.mjs` |
| M5 基准与收尾 | 确定性 PRNG、受限算子空间、24 个真值 look × 6 类素材；算子 F1、参数误差、函数空间 ΔE00、跨场景泛化、置信度 ECE、成本；基线结果与引用 | `plugins/color/bench/synth.mjs`、`bench.test.mjs`、`bench/results/2026-12-05.json` |

基准在收尾时还挖出并修掉三个真实缺陷：

1. 单侧移动的色相曲线把未动的一侧写成两点周期曲线，读取器拒绝（30/144 个拟合不可读）。
2. 拟合器按 HSV 色相测量，色相曲线求值器按 HSY 工作，约 60° 错位；修正后同场景 p95 从 1.99 降到 1.09。
3. 浏览器构建经 `look-template.ts` 引入 `src/color/look.mjs` 的 `node:crypto`，UI 打包失败；哈希辅助移进测试，`look.mjs` 保持浏览器可用。

## 2. 验证输出

```text
node --test <color tests: plugin test/*.test.mjs, quality, bench, src look/edit>
  tests 45  pass 45  fail 0
pnpm --filter openfilm typecheck        # 通过（无输出即通过）
pnpm check:docs                         # docs check ok: 44 documents, 372 internal links, 0 errors
pnpm --filter openfilm build:ui         # ✓ built in 8.27s（仅 chunk 体积提示）
```

合成基准（`bench/results/2026-12-05.json`，种子 20261205；数字以 JSON 为准）：

- 24 个真值 look × 6 类素材 = 144 次拟合。
- 算子 micro F1 0.831（P 0.730，R 0.965），macro 0.817。
- 参数：CDL slope 0.01、offset 0.00、saturation 0.03；tone amount 0.06。
- 函数空间 ΔE00：p50 0.28、p95 1.09（p90 of p95 3.19，最差 7.80），p95 > 3 的 18 行。
- 跨场景：比值 0.99、p90 1.01，100% 在 2× 内。
- 置信度：ECE 0.201，p95 ≤ 2 的接受率 72%。
- 成本：单次拟合中位数 16.1 ms（p95 19.3），整套 3.4 s。

## 3. 未做项

- 真实参考片基准（SPEC-015 §6.3：≥10 段、配对/非配对、与 `match`/库滤镜/人工模板对比）与人眼 2AFC：设计上后置，本轮只做合成线 A。
- 残差 3D LUT：schema 预留，参数层之外的增强仍未实现。
- Studio 内的目测冒烟（页签是否可见、应用后预览是否无断层）：本环境无浏览器自动化；由 `build:ui`、`/looks` 路由测试与 `clip-color.test.ts` 覆盖功能路径，界面目测留给人工。
- SPEC-012 的卡片/证据树（L2）按依赖顺序另起循环。

## 4. 已知缺口

- 算子精确率 0.73：拟合器倾向多给一条色相/色调曲线；召回高（0.965），代价是参数层略「过解释」。
- 置信度 ECE 约 0.20：准确率在 p95 ≤ 2 附近接近二值，平滑的置信线难以贴合；当前斜率是按实测标定的诚实值，不是过拟合后的漂亮值。
- 最差一行 p95 7.80 与 p90 of p95 3.19：少数低色相变化素材上仍有尾部误差，后续可考虑在色相拟合中加入覆盖不足保护。

## 5. 提交

- `26c5dd1` Docs: adopt the C1 look-template decision and the closure plan
- `d262c17` Color: a look template core (SPEC-015 M1)
- `171198d` Color: a file's reference read across it (SPEC-015 M2, reference)
- `51aeaa4` Color: fit a look from a reference, and measure it (SPEC-015 M2/M4)
- `349e2f8` Color: the look CLI — make, list, show, apply, check, rm templates
- `0a0587c` Color: look templates fitted from a shot or a picture, applied in the workbench
- `024ddf5` Color: the synthetic bench, its baseline, and SPEC-015 closed
