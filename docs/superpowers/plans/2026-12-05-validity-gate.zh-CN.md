---
id: PLAN-2026-12-05-validity-gate
type: plan
status: 已完成
date: 2026-12-05
related: [SPEC-017, SPEC-016, SPEC-013, RES-018, RES-019, R-511, R-517]
---

# 实现计划：SPEC-017 的 M2/M3/M4/M5

Spec：[SPEC-017 拆解证据的有效性、弃权与消费门控](../specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md) §3、§4、§5、§6、§7
总计划：[2026-12-05-design-docs-closure.zh-CN.md](2026-12-05-design-docs-closure.zh-CN.md) §L4
前置：[2026-11-27-breakdown-evidence-validity.zh-CN.md](2026-11-27-breakdown-evidence-validity.zh-CN.md) 的 M1 已完成（`validity.mjs`、三态卡、区域竞争与转场/段落弃权）。

## 现状与范围

M1 已经提供：5 态消费模型、`gate()`、12 个告警码、`tag-card/1` 的 affordances、全宽条带不变量、转场 margin 弃权、段落无结构弃权。剩下的是：

- **M2 标定**：没有标定工件，置信级别与实际正确率从未一起量过；`paramsHash` 不含标定版本。
- **M3 sections**：单一特征的 novelty 阈值在长音乐上只找到结尾淡出（RES-019 §3.5）。
- **M4 provider**：OCR/人脸接口已存在但本环境无 provider；需要把“缺失即 unsupported”的契约测死，而不是伪造语义。
- **M5 联合置信**：低有效帧率仍可能让 motion 以原置信度进入卡片；`gate()` 的拒绝理由不带证据 ID；CLI 不展示被挡住的破坏性动作。

**本轮不做**：T1 真实标注语料（无授权）、新模型权重、Studio UI、OCR/人脸 provider 本体。合成 T0 上能验证的就验证，不能验证的写进未做项，不把“机制就绪”说成“跨语料达标”。

## 任务

### C1 标定工件（M2）

1. [x] `packages/breakdown/src/calibration.mjs`：固定分桶边缘 `[0, .5, .6, .7, .8, .9, 1]`；`bucketOf(score)`；`nominalScore(state)`（`exact .99`、`estimated .80`、`hypothesis .50`、`unverified .20`）；`calibrate({ id, layer, source, samples })` → `calibration/0` 工件（每桶 n/accuracy/meanScore、ECE、`calibrationId`）；空语料、越界分数、非布尔 correct 一律报错。先写失败测试。
2. [x] `packages/breakdown/bench/calibration.mjs`：跑 `bench/synthetic/cases.mjs` 的 6 个转场合成例，匹配预测与真值（±0.1 s），把每条的声明置信映射为 `nominalScore`，产出 `bench/results/2026-12-05-calibration.json` 并打印 ECE。
3. [x] 标定接进缓存键：`createBreakdown({ calibrationId })` → `ctx.paramsHash` 末尾吸收标定版本；记录只在提供了标定时带可选 `calibrationId`（加性 schema）。测试：有/无标定得到不同 `paramsHash`，记录字段只在有标定时出现。

### C2 sections 多子集稳定性（M3）

4. [x] `packages/breakdown/src/caps/audio/sections.mjs`：在 8 带能量之外增加 chroma（12 折）与线性能量两个特征子集；各自求 novelty 峰；只有 ≥2 个子集在 ±1 s 内一致才升级为边界（`estimated`），单子集支持给 `hypothesis` + `unstable-structure`；无峰保持现有弃权。`m` 记录 `subsets`、每条边界的 `support` 与分数；段落带 `energyP50`。
5. [x] 测试：4 s 300 Hz + 4 s 3000 Hz 的合成 PCM 在 4 s 附近由 ≥2 个子集确认；4 s 单音 + 4 s 噪声只有能量子集看到变化，因此留作 `candidates` 而不发布边界；稳态噪声仍 `insufficient-structure`；同一 PCM 输出确定。

### C3 provider 缺失契约（M4）

6. [x] 复核并补测：无 OCR provider 时 `ocr` 返回 `unsupported` + `no-ocr-provider` 且不读帧；无人脸 provider 时 `composition` 的景别为 `unsupported` + `no-face-provider`；有 provider 的空结果不得写成“干净”（保留 `estimated`，不产生负向结论）。不新增 provider。

### C4 联合置信与 CLI 门控（M5）

7. [x] `packages/breakdown/src/joint.mjs`：`jointOf(records)` 读取 `cadence` 的 `duplicateRatio`/`fpsHint`，对 `motion`、`kenburns` 记录降为 `hypothesis` 并加 `low-effective-fps`；输入输出纯函数，不修改原记录。
8. [x] `validity.gate()` 接受 `evidenceId`，拒绝理由前缀 `evidence <id>: `；`tag-card` 的 affordances 传入证据 ID；破坏性 affordance（`delete-source`、`reframe`、`clean-reuse`）在非 exact 时保持 blocked。
9. [x] CLI `breakdown card` 文本输出在 `gap` 行后追加 `blocked  <action>  <reason>` 行（只列 blocked 的破坏性动作）；`--json` 的 `tagCard.affordances` 已含状态，不改结构。
10. [x] 测试：`gate` 理由含 evidenceId；低有效帧率把 exact motion 降为 hypothesis；卡片里 `delete-source`/`reframe` 被挡且理由可读；CLI 文本出现 blocked 行、JSON 不出现伪造放行。

### C5 收尾

11. [x] 回填 SPEC-017 `implementation` 与进展说明、勾选本计划、总计划 L4 状态与闭环报告；数字只引用 `bench/results/2026-12-05-calibration.json`。`pnpm check:docs`、两个 typecheck、breakdown 全量测试、vendor 同步、openfilm 相关测试。提交。

## 验证命令

```sh
node --test packages/breakdown/test/calibration.test.mjs
node --test packages/breakdown/test/sections.test.mjs
node --test packages/breakdown/test/validity.test.mjs packages/breakdown/test/tag-card.test.mjs
node packages/breakdown/bench/calibration.mjs
node --test packages/breakdown/test/*.test.mjs
node packages/openfilm/scripts/sync-breakdown.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs packages/openfilm/src/breakdown-host.test.mjs
pnpm --filter breakdown typecheck
pnpm --filter openfilm typecheck
pnpm check:docs
```

## 风险与口径

- T0 合成的 ECE 只证明“声明置信与合成准确率一致”，不等于 T1 泛化；报告必须分开写。
- 联合置信只处理有可观测协变量（重复帧/帧率）的一条链路，不对未知耦合做猜测。
- `delete-source` 没有对应命令；门控落在卡片 affordance 与公共 `gate()`，未来任何删除/覆盖命令必须调用它。这一点写进报告，不冒充已接进一个不存在的命令。
