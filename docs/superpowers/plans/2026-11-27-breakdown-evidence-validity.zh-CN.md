---
id: PLAN-2026-11-27-breakdown-evidence-validity
type: plan
status: 已完成
date: 2026-11-27
related: [SPEC-017, SPEC-016, SPEC-013, RES-018, RES-019, R-511, R-517]
---

# 实施计划：拆解证据的有效性、弃权与消费门控

Spec：[SPEC-017 拆解证据的有效性、弃权与消费门控](../specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md)
依据：[SPEC-016 REA 能力迁移](../specs/2026-11-27-rea-capability-transfer-design.zh-CN.md)、[RES-018](../research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md)、[RES-019](../research/2026-11-27-wingman-library-capability-measurement.zh-CN.md)。

> 分支：`feat/R-511-rea-capability-transfer`，基线 `dev` = `3b2d3a2`。
> 范围：本计划只做 SPEC-017 的 **M1 与消费门控骨架**；M2 跨语料标定、M3 结构模型选择、M4 provider 适配、M5 联合置信按 §7 顺延，不伪装成已完成。
> 硬约束：不为单条素材加特判；不引入模型权重；不改变现有 `material-card/0` 与 `evidence/0` 的必填字段；`unsupported` 不落库、不进卡。

## 0. 交付定义

完成后应能回答，且每个答案都能追到一条证据记录或一个原因码：

| 问题 | 答案来源 |
| --- | --- |
| 这条证据能拿来做不可逆操作吗？ | `validity.gate(action, evidence)` → `allowed / limited / blocked` |
| 缺测时 CLI 是否把“没测”显示成 0？ | `card` 的 known / unknown / unsupported 三态行 |
| 全宽稳定条带是否还会被报成 overlay？ | `overlays` 的 `full-frame-band` 不变量 |
| 模型区分不了转场类型时是否还硬给标签？ | `transitions` 的 `unknown` + `model-margin-low` |
| 长音乐找不到段落时是否还假装只有结尾淡出？ | `sections` 的 `insufficient-structure` + `unstable-structure` |

**不交付**：跨语料标定工件、12 个告警码的全部生产、OCR/人脸 provider 本体、消费端 Studio UI（SPEC-018 负责卡与增强）。

## 1. 任务（M1，按 TDD 顺序）

### 1.1 有效性模型

- [x] 新建 `packages/breakdown/src/validity.mjs`
  - `WARNING_CODES`：SPEC-017 §4.3 的 12 个标准告警码（冻结数组）。
  - `stateOf(confidence)`：把现有 6 值置信度收敛为 `exact|estimated|hypothesis|unsupported|unverified`；`model` 视为 `hypothesis`。
  - `CONSUMER_ACTIONS`：SPEC-017 §4.2 的操作矩阵（`display`、`search`、`cut-by-shot`、`speed-change`、`reframe`、`clean-reuse`、`delete-source`、`style-report`、`music-structure-edit`）。
  - `gate(action, { confidence, warnings?, semanticVerified? })` → `{ action, state, status, allowed, requiresHuman, reason }`。
  - `assertWarning(code)` 与 `isWarning(code)`：生产侧拼错告警码立即失败。
- [x] 新建 `packages/breakdown/test/validity.test.mjs`
  - 未验证/不支持只能展示；`estimated` 不能过 `cut-by-shot`；`exact` 才能过；`low-effective-fps` 阻断变速；`reframe` 需人确认；未知操作报错。

### 1.2 检测器不变量

- [x] `packages/breakdown/src/caps/video/overlays.mjs`
  - 触达左右两边且宽度 ≥ 0.9 的画面条带不得输出 overlay；被拒时记录 `full-frame-band`，不产生伪 overlay。
  - 测试：`packages/breakdown/test/overlays.test.mjs` 增加全宽条带用例（合成帧，条带覆盖 95% 宽度）。
- [x] `packages/breakdown/src/caps/video/transitions.mjs`
  - 最佳/次佳模型 margin 不足或窗口帧数不足时输出 `kind: 'unknown'`，`confidence: 'hypothesis'`，`warnings: ['model-margin-low']`。
  - 禁止把分析窗口长度写成 `duration`（保持现有 `spanEvent` 行为，补测试断言）。
  - 测试：`packages/breakdown/test/transitions.test.mjs` 增加“无中间帧/模型不可分”用例。
- [x] `packages/breakdown/src/caps/audio/sections.mjs`
  - 找不到稳定结构时返回 `hypothesis` + `warnings: ['insufficient-structure', 'unstable-structure']`，不再用 `estimated` 冒充。
  - 测试：`packages/breakdown/test/sections.test.mjs` 增加稳定噪声/无段落用例。

### 1.3 CLI 三态展示

- [x] `packages/openfilm/src/breakdown-cli.mjs`
  - `card` 文本模式在已有事实行之后追加三态摘要：一条 `facts` 计数行（`known n/10 · partial · unknown · unsupported`），以及每个缺口一行 `gap  <field>  <state>  <reason>`；状态来自 SPEC-018 的 `tag-card/1` 投影（`tagCard.facts` / `tagCard.unknowns`），缺测不补零。
  - `--json` 增加 `tagCard` 字段（加性，不移动既有字段）。
- [x] `packages/openfilm/src/breakdown-cli.test.mjs`
  - 断言 `card --json` 的 `tagCard.facts.text.state` 为 `unknown`/`unsupported` 且 `media` 旧字段不变。
  - 断言文本输出包含 `unknown` 与 `unsupported` 行，且不出现 `text 0` 之类的补零。

### 1.4 导出与文档

- [x] `packages/breakdown/src/index.mjs` 导出 `validity` 的公共函数与告警码。
- [x] 回填 SPEC-017 的「实现进展」与索引状态（部分实现 → 明确哪些 M 仍未做）。
- [x] `node packages/openfilm/scripts/sync-breakdown.mjs` 同步 vendor。

## 2. 关键接口

```js
// packages/breakdown/src/validity.mjs
export const WARNING_CODES;                 // string[] (12)
export function stateOf(confidence);        // 'exact'|'estimated'|'hypothesis'|'unsupported'|'unverified'
export function gate(action, evidence);     // { action, state, status, allowed, requiresHuman, reason }
export function assertWarning(code);        // throws on unknown code
```

```js
// 生产侧用法
const verdict = gate('cut-by-shot', { confidence: record.confidence, warnings: record.warnings });
if (!verdict.allowed) throw new HostError('needs-verification', verdict.reason);
```

## 3. 验证命令

```sh
node --test packages/breakdown/test/validity.test.mjs
node --test packages/breakdown/test/overlays.test.mjs packages/breakdown/test/transitions.test.mjs packages/breakdown/test/sections.test.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs
node packages/openfilm/scripts/sync-breakdown.mjs
node scripts/check-docs.mjs
```

## 4. 顺延项（不在本计划内完成）

| SPEC-017 阶段 | 未做内容 | 何时做 |
| --- | --- | --- |
| M1 余项 | 区域竞争解释的完整假设集、黑边不变量全覆盖 | 需要 T0 合成语料与标定工件 |
| M2 | 跨语料标注、运动噪声底、有效帧率不确定度、BPM 候选 | 需要 T1/T2 语料授权 |
| M3 | sections 多子集模型选择 | 依赖 M2 标定 |
| M4 | OCR/人脸/ASR/VAD 语义门控 | 依赖 provider 适配 |
| M5 | 12 告警码全部生产、联合置信、破坏性动作全链路门控 | 依赖 M1–M4 |
