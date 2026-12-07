---
id: PLAN-2026-12-05-audio-map-producer
type: plan
status: 已完成
date: 2026-12-05
related: [SPEC-011, RES-003, RES-006, R-512]
---

# 实现计划：SPEC-011 的 Audio Map 生产者

Spec：[SPEC-011 音频证据模型](../specs/2026-11-24-audio-evidence-model-design.zh-CN.md) §5.1、§6.7、§8.2
总计划：[2026-12-05-design-docs-closure.zh-CN.md](2026-12-05-design-docs-closure.zh-CN.md) §L8
前置：`audio-map/0` schema（`packages/breakdown/src/schema/audio.mjs`）；L0/L1 原子能力 `silence`、`music_activity`、`vad`、`sections`、`chords`、`onset`、`beatGrid`；`energy_curve` 只作置信度列，不产生新边界。

## 现状与范围

已落地：schema 与原子能力。缺口：`audio-map/0` 从未由证据产出；没有区间查询，也没有与视觉区间的按需 join。

本轮用**证据记录 → 地图**的纯函数补齐生产者：

- 边界是 `0`、`duration`、`sections.boundaries`、`silence.segments` 边、`music_activity.runs` 边、`vad.segments` 边、`chords.segments` 边的并集；四舍五入到 3 位、去重、排序。
- 基础段是边界并集的非重叠划分，标签只挂在段上：`silence`（独占）、`music`、`speech`、`chord:<root>:<quality>`（`quality:'none'` 不产生标签）。
- 每个标签带产生它的证据 `evidenceId`；段的 `labels` 分数是区间重叠比例（0–1）。
- `items` 来自 `onset.times`（`kind:'event'`）与 `beatGrid.beats`（`kind:'beat'`，`value` 为序号）。
- `confidence` 是 `cap → 置信枚举` 的投影；`coverage` 列出 `ran` 与已知但未跑的 `skipped`。
- 查询：`queryAudioMap(map, t0, t1)` 返回与区间相交的**原始**段（不裁剪、不改边界，便于反向定位）与中心点落入区间的事件；`segmentAt(map, t)` 返回含该时刻的段。
- join：`joinAudioVisual(map, visual)` 只在 `(sha256, t0, t1)` 完全一致时配对，返回 `{audio, visual}` 对，不生成合并卡。

**本轮不做**：`stems`/`asr`/`events` 的模型探针（没有模型）；M/L/R 独立标签文件与 `intent` 文件（schema 未定稿，由后续计划）；文本投影与 `openfilm audio ask` CLI（先有纯函数与 JSON）。`singing`/`sfx` 没有可测能力，不伪造。

## 任务

1. [x] `packages/breakdown/src/audio-map.mjs`：`buildAudioMap({ source, records })`，严格按 `AudioMapSchema` 输出；`parseAudioMap` 校验。
2. [x] 查询与 join：`queryAudioMap`、`segmentAt`、`joinAudioVisual`；区间查询返回原始边界，join 不合并。
3. [x] `packages/breakdown/src/index.mjs` 导出；`packages/breakdown/README.md` 的能力清单补一行。
4. [x] 测试 `packages/breakdown/test/audio-map.test.mjs`：用手工构造的证据记录（不依赖 DSP 结果），断言边界并集、标签比例、证据 ID、items、coverage、查询可逆与 join 键。
5. [x] 回填 SPEC-011 的 `implementation`/进展、总计划 L8 状态与闭环报告；运行验证并提交。

## 验证命令

```sh
node --test packages/breakdown/test/audio-map.test.mjs
node --test packages/breakdown/test/*.test.mjs
pnpm --filter breakdown typecheck
pnpm check:docs
```

## 风险与口径

- 地图是证据的投影，不引入新测量；没有 `vad` 能力输出时 `speech` 不会出现，`coverage.skipped` 必须能看见。
- 边界来自估计器时整张图只是 `estimated`；`confidence` 按能力记录，不全局升级。
- 查询返回原始段，调用方需要裁剪时自己裁；这是边界可逆的前提。
