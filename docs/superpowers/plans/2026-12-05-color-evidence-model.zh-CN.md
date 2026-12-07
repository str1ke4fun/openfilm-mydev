---
id: PLAN-2026-12-05-color-evidence-model
type: plan
status: 已完成
date: 2026-12-05
related: [SPEC-012, SPEC-015, SPEC-017, RES-008, R-511]
---

# 实现计划：色彩证据模型（SPEC-012 的剩余面）

Spec：[SPEC-012](../specs/2026-11-24-color-evidence-model-design.zh-CN.md)
总计划：[2026-12-05-design-docs-closure.zh-CN.md](2026-12-05-design-docs-closure.zh-CN.md) §L2
前置：L1 已闭环；`packages/breakdown` 的原子能力（stats / palette / anchor / fitTree / evaluate / annotate / coverage / stability / bakeLut）与 `material-card/0` 已在并有测试。

## 现状与范围

调研（2026-12-05）确认：SPEC-012 的**原子层已经存在**，缺的是它定义的证据形状与任务面：

- 没有 `color-card/0`：`material-card/0` 的 `labels` 是测量值，不是 §3.3 的 `key/contrast/saturation/cast` 词表，也没有独立警告。
- 没有树文档：`fitTree` 的 `md.tree` 只活在证据记录里，没有 anchor + annotations + sourceStats + confidence 的 `openfilm.look` 文件。
- 没有任务视图：§7.1 的接受/降级/拒收规则与 §7.2 的 apply 规划（amount 0.75、联合 + 调色板距离）都没有代码。
- 没有调色板距离，也没有把卡片与树数字固定下来的评测。

本计划只补这些面；不重写已有能力，不新增训练，不接 LLM 自动规划，不改 `film.html`。`src/color/decompose.mjs` 的职责已由 `packages/breakdown` 的 caps 承担（2026-11-25 的工具适配裁决），本轮不再另起一套。

## 任务

### M1 色彩卡（`color-card/0`）

1. [x] `packages/breakdown/src/caps/color/stats.mjs`：补 `chromaP50`、三带 AB 均值（shadow `<p25`、mid `p25–p75`、high `>p75`）、四色相份额（warm/green/cool/magenta，基于 Lab 色相角）。先写分位与边界的失败测试。
2. [x] `packages/breakdown/src/schema/color-card.mjs`：`color-card/0` zod schema（source/tech/sample/signature/tags/warnings/coverage/palette）。
3. [x] `packages/breakdown/src/caps/color/card.mjs`：`colorCardOf(materialCard)` 纯投影；§3.3 的 `key/contrast/saturation/cast/hue` 词表与 §3.3 的警告（`sparse-highlights`、`near-neutral`、`single-shot`、`magenta-dominant`；`mixed-shots`/`ambiguous-transfer` 只在证据存在时给）。
4. [x] `materialize.mjs` 的 color 卡带上新测量（`chromaP50`、`bands`、`hueShares`），不改既有字段。
5. [x] 测试：每个标签阈值两侧、每个可推导警告、`color-card/0` schema 往返。

### M2 树文档与语义

6. [x] `schema/look.mjs`：`LookTreeSchema` 增加可选 `annotations` 与 `sourceStats`（SPEC-012 §5.4），不放松既有节点校验。
7. [x] `packages/breakdown/src/caps/color/tree.mjs`：`colorTreeOf({tree, annotations, evaluation, coverage, signature})` 组装树文档：anchor 可见视图、annotations、sourceStats、`confidence.fitResidual`（mean/p90/p95/over5）、`confidence.coverage`（fill/samples/shots）、`untested`。
8. [x] 测试：`annotate` 只吃树（不传 frames）也能出语义；树文档能过 schema；缺 annotations/coverage 时明确标记不完整，不编造。

### M3 两个任务视图

9. [x] `packages/breakdown/src/color-tasks.mjs`：
    - `verdictOf({ fit, coverage })`：§7.1 的接受表（≤1.5 且 over5≤2% → accept；≤3 且 fill≥0.95 → accept-tail；否则拒收并给出补样本/逐镜头/LUT 的下一步）。覆盖不足（fill<0.95）**不得**给 accept。
    - `planBreakdown(card)`：卡片警告 → 初始请求（fitTree vs fitPerShot；mixed-shots 才逐镜头）。
    - `planApply({ sourceTree, targetCard, amount = 0.75 })`：请求目标 anchor、crossTransfer、evaluate，并要求联合 + 调色板两个距离。
10. [x] `caps/color/palette.mjs`：`paletteDistance(a, b)`（最近邻 ΔE00 均值，对称）；恒等调色板为 0。
11. [x] 测试：§7.1 三档与边界（A 型 2.60/13.1%/0.974 → tail；B 型 1.39/1.4%/1.0 → accept；fill 0.9 → 拒收）；apply 默认 0.75；调色板距离恒等与位移。

### M4 评测与收尾

12. [x] `packages/breakdown/bench/color-evidence.mjs`：合成场景（已知 key/contrast/cast/色相）→ 色彩卡标签一致率；fitTree 的 p95；coverage 判定；palette 距离。结果写 `packages/breakdown/bench/results/2026-12-05.json`。
13. [x] `packages/breakdown/test/color-evidence.test.mjs`：基准阈值（卡一致率、树 p95、拒收路径）与确定性。
14. [x] `packages/openfilm/scripts/sync-breakdown.mjs` 同步 vendor；跑 breakdown 与 openfilm 相关测试。
15. [x] 回填 SPEC-012 `implementation`、本计划勾选、总计划 L2 状态与闭环报告（数字只引用结果文件）。

## 验证命令

```sh
node --test packages/breakdown/test/color-baseline.test.mjs packages/breakdown/test/card-seams.test.mjs
node --test packages/breakdown/test/color-evidence.test.mjs
node packages/breakdown/bench/color-evidence.mjs
node packages/openfilm/scripts/sync-breakdown.mjs
node --test packages/openfilm/src/card-summary.test.mjs packages/openfilm/src/breakdown-cli.test.mjs
pnpm --filter openfilm typecheck
pnpm check:docs
```

## 分支

`feat/design-docs-closure`，工作树 `.worktrees/feat/design-docs-closure`。每步先写失败测试，通过后提交；M1–M4 各自可回滚。
