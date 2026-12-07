---
id: PLAN-2026-12-05-enrichment-cost-providers
type: plan
status: 已完成
date: 2026-12-05
related: [SPEC-018, SPEC-017, R-514, R-515]
---

# 实现计划：SPEC-018 的 M3/M4（成本、预算、冲突与 provider 审计）

Spec：[SPEC-018 完整素材卡与分层增强协议](../specs/2026-11-27-complete-card-enrichment-design.zh-CN.md) §3.3、§4、§5.2–§5.4、§6
总计划：[2026-12-05-design-docs-closure.zh-CN.md](2026-12-05-design-docs-closure.zh-CN.md) §L5
前置：M1–M2 已落地（`tag-card/1` 投影、工具目录、`enrich-plan/0`、`enrich-plans/0` 台账与 CLI `enrich plan/run/status`）。

## 现状与范围

已落地：8 个工具声明三维成本（`wallMs` / `money:null` / `effects`）；计划绑定源、卡版本、工具版本与参数哈希；宿主按日运行次数预算、授权级别与审计；每次运行重投影卡片。

缺口：

- **货币成本**：`money` 恒为 `null`；没有价目表、没有按片长的报价、没有“未知价升授权”。
- **预算授权**：只数运行次数，不累计金额；未知价与超过阈值的计划不改变授权级别。
- **实记成本**：只写 `actualCostMs`；金额、provider 与每条证据的版本没有回写，`enrich status` 无法回看估算与实际。
- **幂等**：同一计划第二次运行会因卡 revision 改变被判 stale；没有“已运行即命中缓存、不重复计费”。
- **冲突**：`tag-card/1` 已有 `conflict` 状态，但投影从不产生；同级别不相容证据被“取最好的一条”盖掉。
- **provider 审计**：计划不记录 provider 路径与版本；版本变化不会让计划失效。

**本轮不做**：真实厂商 OCR / 人脸 / ASR 客户端与联网调用（没有凭据与授权，也无可复现的服务）。provider 接入以“统一 enrich 协议 + 注入式 provider + 审计字段”验证；厂商实现与真实计费在报告里列为未测。Studio 缺口 UI 仍归 SPEC-019/路线图。

## 任务

### C1 定价与授权（M3）

1. [x] `packages/breakdown/src/enrich/pricing.mjs`：价目表 `enrich-prices/0`
   ```json
   { "schema": "enrich-prices/0", "currency": "USD", "humanLimit": 0.25,
     "entries": [{ "tool": "ocr", "perMinute": 0.05, "source": "vendor 2026-12" }] }
   ```
   `parsePrices(raw)` 校验并原样保留未知字段；`quoteFor(tool, { durationSec, prices })` 返回
   `{ amount, currency, source } | null`；金额 = `perMinute × durationSec / 60`，保留 6 位小数；无条目、时长为 0/未知、币种缺失 → `null`（未知，不是免费）。先写失败测试。
2. [x] `catalog.mjs`：本地工具（未联网、未上传）的 `cost.money` 改为 `{ amount: 0, currency: 'USD', source: 'local' }`；目录仍不内置任何厂商单价。`consentFor(tool, { money, humanLimit })`：
   上传原片 → `human`；`money === null` → 至少 `confirm`；金额 ≥ `humanLimit` → `human`；联网 → `confirm`；否则 `auto`。旧调用（不传 money）按工具声明计价。
3. [x] `plan.mjs`：`buildPlan({ ..., durationSec, prices, providerVersion })` 计算 `cost.money` 与 `consent`；计划补 `cost.class`、`cost.confidenceCap`、顶层 `effects`、`tool.provider`；`binding.paramsHash` 吸收 `providerVersion`（无则 `null`）。`planMatches` 增加当前 `toolVersion`/`providerVersion` 校验，返回 `tool-changed` / `provider-changed`。
4. [x] 测试：12.5 s、0.05 USD/min 的 OCR 报价 0.010417 USD 且保留 source；未定价的 face 授权升到 `confirm`；本地 vad 为 `auto` 且 0；`humanLimit: 0.01` 时 OCR 升 `human`；同输入同价目表得到同一 planId，价目表变化改变 money 但不改变绑定。

### C2 预算授权与实记成本（M3）

5. [x] `packages/openfilm/src/enrich-store.mjs`：`budget` 扩为 `{ day, runs, money: { [currency]: amount } }`；新增可选 `limits: { runs?, money?: { [currency]: amount } }`。`checkBudget(book, { now, limit, money })` 返回 `{ ok, reason: 'runs' | 'money', ...spent/planned/limit }`，任一超限即拒绝；`noteRun(book, { now, money })` 同时累计次数与金额；未知金额不累计，但次数照计。
6. [x] 宿主读取价目表：`createBreakdownHost` 读取项目 `.film/enrich-prices.json`（缺省空表），`buildEnrichPlan` 传 `durationSec`、`prices` 与 provider 版本；解析失败按 `tool-unavailable` 之外的 `prices-invalid` 报错，不静默当作免费。
7. [x] CLI：`enrich plan` 人类行显示 `money  <amount> <currency>  (<source>)` 或 `money unknown`；`enrich run` 把计划金额交给 `checkBudget`，超额退出 1 并写清 spent/planned/limit，不调动 probe；运行记录写 `actualCostMs`、`actualMoney`、`provider`，审计写 `tool{id,version}`、`provider`、`providerVersion`、`costMs`、`money` 与 `records[{cap, version, evidenceId}]`。`enrich status` 每行计划附 `planned → actual` 成本。
8. [x] 幂等：计划已 `ran` 且当前 source sha 与绑定一致 → 返回 `cached: true`，不 probe、不计预算；计划状态 `ran` 但源已变 → 仍判 stale。
9. [x] 测试：把 `limits.money` 调低到计划金额之下 → `budget-exceeded`、`probe` 零调用、预算不变；同一 plan 第二次运行命中缓存且 `budget.runs` 不变；实际金额与 provider 审计写入台账；`enrich status` 回看估算与实际。

### C3 冲突可见（M4）

10. [x] `tag-card.mjs`：同一 `cap` 的可消费记录若置信级别相同且 `m/md/l` 内容不同 → 字段 `state: 'conflict'`、`reason: 'evidence-conflict'`、`evidence` 保留双方、`alternatives [{ evidence, confidence, value }]`，不选边；该字段进入 `unknowns`；卡级 `warnings` 加 `evidence-conflict`；affordance 以 `hypothesis` 计（破坏性动作被挡），理由带证据 ID。不同 cap 共用字段（如 `ocr` 与 `packaging`）不误报。
11. [x] `schema/tag-card.mjs`：`FactSchema` 增加可选 `alternatives`（加性 strictObject 数组）。
12. [x] 测试：两条同 cap 同置信不同 `m` 的 `motion` 记录 → `conflict` 且双方 evidence 都在；`ocr` + `packaging` 不同 payload 不报冲突；冲突字段出现在 `unknowns`，`style-report` 被挡；同级别同 payload 的重复记录不报冲突。

### C4 统一 enrich 协议与 provider 审计（M4）

13. [x] provider 版本：宿主沿 `tool.provider` 路径读取 provider 对象上的 `version`（无则 `null`）；计划与审计记录它；版本变化使旧计划返回 `provider-changed`。不新增厂商 SDK。
14. [x] 端到端测试（CLI 注入 provider `frame.ocr` v2；宿主层同时断言 G10 否决不可被注入绕过）：CLI 侧 `enrich plan --gap text` 报价并要求 `confirm` → `enrich run --confirm` 后 `text` 从 `unknown` 变 `known`，审计含 provider v2、金额与证据记录版本；再次运行命中缓存；`limits.money` 拒绝时不调用 provider。真实宿主对 `ocr` 维持 SPEC-016 §10.3 `veto`（本构建没有能通过实拍语料门槛的 OCR provider），宿主测试断言即使注入 provider 也不放行、不写证据；宿主层"probe 填充字段"由 `stats`→`color` 用例覆盖。
15. [x] 报告写明：协议与审计已验证，真实厂商 OCR/人脸/ASR 客户端未实现也未测（无凭据与可复现服务）。

### C5 收尾

16. [x] 回填 SPEC-018 的 `implementation` 与进展、勾选本计划、总计划 L5 状态与闭环报告；`pnpm check:docs`、两个 typecheck、breakdown 全量测试、vendor 同步、openfilm 相关测试。提交。

## 验证命令

```sh
node --test packages/breakdown/test/enrich.test.mjs
node --test packages/breakdown/test/tag-card.test.mjs
node --test packages/breakdown/test/*.test.mjs
node packages/openfilm/scripts/sync-breakdown.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs packages/openfilm/src/breakdown-host.test.mjs
pnpm --filter breakdown typecheck
pnpm --filter openfilm typecheck
pnpm check:docs
```

## 风险与口径

- 目录不写厂商价格；金额只来自项目价目表。没有价目表时计划显示 `money unknown`，这是“未知”，不是免费。
- 冲突规则只比较同一 cap 的同级证据；“不同工具各自描述同一字段”不算冲突，交回字段的合并顺序。
- 幂等以计划为粒度：卡 revision 变了要重新 `enrich plan`；已运行的同一计划重跑不重复计费。
- 真实 provider 未测：报告分开写“协议/审计已验证”和“厂商客户端未实现”。
