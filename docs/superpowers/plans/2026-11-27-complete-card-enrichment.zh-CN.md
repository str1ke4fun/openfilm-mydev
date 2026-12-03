---
id: PLAN-2026-11-27-complete-card-enrichment
type: plan
status: 已完成
date: 2026-11-27
related: [SPEC-018, SPEC-017, SPEC-013, SPEC-014, RES-019, R-514, R-515, R-518]
---

# 实施计划：完整素材卡与分层增强协议

Spec：[SPEC-018 完整素材卡与分层增强协议](../specs/2026-11-27-complete-card-enrichment-design.zh-CN.md)
依赖：[SPEC-017 证据有效性](../specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md) 的字段状态与消费门控、[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md) 的证据包契约。

> 分支：`feat/R-511-rea-capability-transfer`，基线 `dev` = `3b2d3a2`。
> 范围：本计划落地 SPEC-018 的 **M1（`tag-card/1` 投影）与 M2（`enrich plan/run/status` + 宿主授权/审计）**；M3 成本估算与 M4 provider 接入按 §4 顺延。
> 硬约束：卡是投影不是事实源；缺测不补零；未知费用不得当免费；模型/工具不能自批；计划绑定 `source sha + card revision + tool/version + paramsHash`。

## 0. 交付定义

| 问题 | 命令 / 字段 |
| --- | --- |
| 这张卡现在知道什么、不知道什么？ | `openfilm breakdown card <path> --json` → `tagCard.facts`（六态） |
| 还缺什么、为什么缺、补它有什么选项？ | `tagCard.unknowns[]`（`reason`、`requiredFor`、`options[]`） |
| 现在能做什么、不能做什么？ | `tagCard.affordances[]`（`allowed / limited / blocked` + gate） |
| 补一个缺口要多久、是否联网/上传、要什么授权？ | `enrich plan` → `cost`、`effects`、`consent` |
| 谁批准、实际花了多久、证据落到哪？ | `.film/enrich-plans.json` 的 plan 记录与 `audit` |
| 卡是否随证据变化？ | `tagCard.revision` 与 `layers.enrichments` |

**不交付**：Studio UI、无限画布素材生成、VLM/ASR 工具本体、真实 provider 计费。

## 1. 任务（M1–M2，按 TDD 顺序）

### 1.1 `tag-card/1` schema 与投影

- [x] 新建 `packages/breakdown/src/schema/tag-card.mjs`
  - `FactStateSchema`：`known|partial|unknown|unsupported|conflict|not-applicable`。
  - `FactSchema`：`state`、`confidence?`、`evidence[]`、`value?`、`reason?`、`layer?`。
  - `UnknownSchema`：`field`、`state`、`reason`、`requiredFor[]`、`options[]`（`tool/provider/costClass/wallMs/money/consent`）。
  - `AffordanceSchema`：`id`、`status`（`allowed|limited|blocked`）、`gate`、`evidence[]`、`reason?`。
  - `TagCardSchema`：`schema:'tag-card/1'`、`source`、`revision`、`createdAt`、`layers`、`facts`、`unknowns`、`affordances`、`warnings`、`provenance`。
- [x] 新建 `packages/breakdown/src/tag-card.mjs`
  - `FIELD_SPECS`：字段 → caps、必需 provider、`requiredFor`。
  - `projectTagCard({ source, records, cards?, providers?, now? })`：
    - 事实按 caps 聚合；`unsupported` 记录 → `unsupported`；无记录 → `unknown(not-probed)`；缺 provider → `unsupported(no-*-provider)`。
    - `revision = 1 + records.length`（追加式证据的确定性函数）。
    - `unknowns` 只列 `unknown` / `unsupported` / `partial` / `conflict`，附选项。
    - `affordances` 由 `validity.gate` 计算（SPEC-017）。
- [x] 新建 `packages/breakdown/test/tag-card.test.mjs`
  - 只有 `shots` 证据：`structure` known，`text` unknown，`subject` unsupported；不出现补零。
  - 同一证据集两次投影的 `revision`、`facts` 顺序稳定；新增证据后 `revision` 递增。
  - `affordances`：`cut-by-shot` 在 shots `estimated` 时为 `limited`，`exact` 时为 `allowed`。

### 1.2 工具目录与计划

- [x] 新建 `packages/breakdown/src/enrich/catalog.mjs`
  - `ENRICH_TOOLS`：`ocr`、`face`、`vad`、`asr`、`vlm.describe`、`transition.classify`、`sections.model`、`motion.hires`。
  - 每个工具声明 `field`、`costClass`、`requires`、`effects`、`confidenceCap`、`consentFloor`、`cap`（可执行的 cap id 或 `null`）、`wallMs(duration)`。
  - `toolsForField(field, { providers })`：按 provider 可用性过滤；`money` 恒为 `null`（未知）。
- [x] 新建 `packages/breakdown/src/enrich/plan.mjs`
  - `buildPlan({ tagCard, field, tool, source, now })` → `enrich-plan/0`，`planId = 'ep_' + sha256(...).slice(0,16)`。
  - `planMatches(plan, { tagCard, sourceSha, now })`：源、revision、工具版本、过期时间任一不符即失效。
  - `consentFor(tool)`：`human`（上传原片）> `confirm`（联网/上传帧）> `auto`（本地证据）。
- [x] 新建 `packages/breakdown/test/enrich.test.mjs`
  - 未知费用升授权；上传原片 → `human`；本地 VAD → `auto`。
  - 同一输入 `planId` 稳定；`revision` 或源变化后 `planMatches` 失败。
  - 工具不可用时不产生选项。

### 1.3 宿主存储、预算与 CLI

- [x] 新建 `packages/openfilm/src/enrich-store.mjs`
  - `.film/enrich-plans.json`（`enrich-plans/0`）：`plans{planId → {plan,status,consent,runAt,actualCostMs,error}}`、`audit[]`、`budget{day,runs}`。
  - `checkBudget({ day, limit = 50 })`：超限返回原因，不静默降级。
  - 原子写、未知字段保留、损坏文件读为空并报告。
- [x] `packages/openfilm/src/breakdown-cli.mjs`
  - `card` 的 `--json` 增加 `tagCard`，人类行增加 `facts` 计数与 `gap` 行。
  - `enrich plan <path> --gap <field> [--tool <id>] [--json]`：读卡 → 找缺口 → 建计划 → 存盘。
  - `enrich run <planId> [--confirm] [--json]`：重新投影并校验绑定；`auto` 直接跑，`confirm|human` 无 `--confirm` 返回退出码 2 + `needs-confirmation`；跑完写审计并重投影。
  - `enrich status <path> [--json]`：卡的三态、缺口、最近计划。
  - 帮助文本与 `unknown command` 列表加入 `enrich`。
- [x] `packages/openfilm/src/breakdown-cli.test.mjs`
  - `card --json` 含 `tagCard` 且旧字段不变。
  - `enrich plan` 对 `text` 缺口返回 `consent:'confirm'`；`--tool vad` 返回 `auto`。
  - `enrich run` 未确认被拒（exit 2），带 `--confirm` 后调用 `host.probe` 并让 `revision` 递增；源 sha 变化 → `plan-stale`。
  - 预算超限 → `budget-exceeded`。

### 1.4 导出与文档

- [x] `packages/breakdown/src/index.mjs` 导出 `projectTagCard`、`parseTagCard`、`ENRICH_TOOLS`、`buildPlan`、`planMatches`。
- [x] `packages/breakdown/src/schema/index.mjs` 注册 `tag-card/1` 的 JSON Schema。
- [x] 回填 SPEC-018 的「实现进展」与索引状态；同步 SPEC-017 的消费门控引用。
- [x] `node packages/openfilm/scripts/sync-breakdown.mjs`。

## 2. 关键接口

```js
// packages/breakdown/src/tag-card.mjs
export function projectTagCard({ source, records, cards, providers, now }); // TagCard

// packages/breakdown/src/enrich/catalog.mjs
export const ENRICH_TOOLS;                          // ToolDef[]
export function toolsForField(field, { providers }); // ToolDef[]

// packages/breakdown/src/enrich/plan.mjs
export function buildPlan({ tagCard, field, tool, source, now }); // EnrichPlan
export function planMatches(plan, { tagCard, sourceSha, now });   // { ok, reason }
```

## 3. 验证命令

```sh
node --test packages/breakdown/test/tag-card.test.mjs packages/breakdown/test/enrich.test.mjs
node --test packages/breakdown/test/validity.test.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs
node packages/openfilm/scripts/sync-breakdown.mjs --check
node scripts/check-docs.mjs
pnpm --filter @openfilm/breakdown typecheck
```

## 4. 顺延项

| SPEC-018 阶段 | 未做内容 | 原因 |
| --- | --- | --- |
| M3 余项 | 真实费用估算、按项目/日累计预算、实际成本回写 | 需要 provider 价目表 |
| M4 | OCR/人脸/ASR/VAD 的真实 provider 与冲突裁决 | 依赖 SPEC-017 M4 |
| M5 | VLM、强转场、分段模型、无限画布素材生成 | 另立 spec |
| Studio | `/files/cards` 的缺口/增强 UI | 依赖 SPEC-014 Studio 面 |
