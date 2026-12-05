---
id: SPEC-018
title: 完整素材卡与分层增强协议
type: spec
status: 草案
implementation: 已实现（2026-12-05，M1–M4；真实厂商 provider 未测）
date: 2026-11-27
related: [SPEC-013, SPEC-014, SPEC-017, RES-019, R-514, R-515, R-517, R-518]
---

# 完整素材卡与分层增强协议

> **实现进展（2026-11-27 落地 M1–M2）**：`tag-card/1` 投影、工具目录、计划、宿主存储与 CLI 已落地；M3 计价、M4 真实 provider、M5 与 Studio UI 顺延。
> - 卡与投影：`packages/breakdown/src/schema/tag-card.mjs`（六态 Fact、`unknowns`、`affordances`）与 `packages/breakdown/src/tag-card.mjs` 的 `projectTagCard`。字段顺序固定；`revision = 1 + records.length`；缺 provider → `unsupported(no-*-provider)`，有 provider 未跑 → `unknown(not-probed)`，`unsupported` 记录 → `unsupported`，`hypothesis` → `partial`；`affordances` 由 [SPEC-017](2026-11-27-breakdown-evidence-validity-design.zh-CN.md) 的 `validity.gate` 计算，不另行判断。
> - 工具目录与计划：`packages/breakdown/src/enrich/catalog.mjs`（8 个工具；三维成本 `wallMs{p50,p95}` / `money:null` / `effects{network,uploadsSource,writesEvidence}`；`consentFor`：上传原片 → `human`、联网 → `confirm`、本地 → `auto`）与 `enrich/plan.mjs`（`enrich-plan/0` 绑定 source sha + card revision + tool version + paramsHash，24 小时过期；`planMatches` 返回 `source-changed` / `card-changed` / `plan-expired`）。
> - 宿主：`packages/openfilm/src/breakdown-host.mjs` 新增 `tagCardOf`、`buildEnrichPlan`、`planStatus`；`packages/openfilm/src/enrich-store.mjs` 写 `.film/enrich-plans.json`（`enrich-plans/0`，`plans` / `audit` / `budget{day,runs}`，按 UTC 日默认 50 次，原子写，未知字段保留，损坏读空并报告）。
> - CLI：`openfilm breakdown card` 的 `--json` 新增 `tagCard`，人类行新增 `facts` 计数与 `gap` 行；`enrich plan <path> --gap <field> [--tool <id>]`；`enrich run <planId> [--confirm]`（`auto` 直跑；`confirm|human` 无 `--confirm` 退出 2 `needs-confirmation`；绑定不符 `plan-stale`；超预算 `budget-exceeded`；每次运行写审计并重投影）；`enrich status <path>` 列出三态、缺口与计划。
> - 测试：`packages/breakdown/test/tag-card.test.mjs`（8 例）、`test/enrich.test.mjs`（5 例）、`packages/openfilm/src/enrich-store.test.mjs`（4 例）、`packages/openfilm/src/breakdown-cli.test.mjs` 的 6 个 enrich 用例。
> 未落地：真实厂商 OCR / 人脸 / ASR / VAD 客户端的联网调用与真实计费（见下段）、Studio 的 `/files/cards` 缺口 UI、`enrich status` 之外的计划续跑与取消。
> 关联：[SPEC-017](2026-11-27-breakdown-evidence-validity-design.zh-CN.md) 的证据有效性、弃权与消费门控、[SPEC-013](2026-11-24-portable-evidence-package-design.zh-CN.md) 的证据包契约、[SPEC-014](2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md) 的素材卡 UI 与 Agent 闭环、[RES-019](../research/2026-11-27-wingman-library-capability-measurement.zh-CN.md) 的实测边界。
> 日期：2026-11-27
> 范围：定义“完整素材卡”的组成、模型消费契约、按成本选择增强的流程，以及宿主如何强制预算与授权。
> 不做什么：本文件不定义具体算法阈值，不实现 provider，不做无限画布的素材生成；生成只作为预留边界讨论。

> **实现进展（2026-12-05 落地 M3–M4）**：`money` 从恒为 `null` 变为“价目表可报价、无价即未知”；预算同时计次数与金额；运行回写实际金额、provider 与证据版本；同计划重跑命中缓存不重复计费；同 cap 同级别的分歧以 `conflict` + `alternatives` 呈现。真实厂商客户端仍未测。
> - 价目表与报价：`packages/breakdown/src/enrich/pricing.mjs`（`enrich-prices/0`：单一币种、`humanLimit`、按工具 `perMinute` + `source`；`quoteFor` = `perMinute × 秒 / 60`，6 位小数；无条目/无时长/无表 → `null`，未知不等于免费）。
> - 授权：`catalog.mjs` 本地工具（vad、transition.classify、sections.model、motion.hires）`money = { amount: 0, currency: 'USD', source: 'local' }`，目录仍不含任何厂商单价；`consentFor(tool, { money, humanLimit })` 顺序为上传原片 → `human`、未知价 → `confirm`、金额 ≥ `humanLimit` → `human`、联网 → `confirm`、否则 `auto`。
> - 计划：`enrich/plan.mjs` 的 `buildPlan` 吸收 `durationSec` / `prices` / `providerVersion`，输出 `cost.money`、`cost.class`、`cost.confidenceCap`、顶层 `effects`、`tool.provider`/`providerVersion`；`binding.paramsHash` 含 provider 版本；`planMatches` 依序返回 `source-changed` / `card-changed` / `tool-changed` / `provider-changed` / `plan-expired`。
> - 宿主：`breakdown-host.mjs` 懒读 `.film/enrich-prices.json`（缺失为空表；解析或读取失败 → `prices-invalid`，不当作免费）；provider 版本沿 `tool.provider` 路径读取对象上的 `version`；`probe` 仍先过 SPEC-016 §10.3 的 G10 门——注入 provider 也不能绕过 `veto`（宿主测试断言 OCR 被拒且不写证据）。
> - 台账与 CLI：`enrich-store.mjs` 的 `budget` 扩为 `{ day, runs, money }` 并支持 `limits.money`；`checkBudget` 分别以 `runs` / `money` 拒绝并回报 spent/planned/limit；`noteRun` 累计金额；`breakdown-cli.mjs` 的 `enrich plan` 显示 `money` 行、`enrich run` 超额不调 probe、成功写 `actualMoney`/`provider`/`providerVersion` 与 `records[{cap, version, evidenceId}]`，同计划重跑返回 `cached: true`，`enrich status` 附 `planned → actual`。
> - 冲突：`tag-card.mjs` 对同一 `cap`、同级置信、`m/md/l` 载荷不同的可消费记录给出 `state: 'conflict'`、`reason: 'evidence-conflict'`、保留双方 `evidence` 与 `alternatives`，不选边；字段进入 `unknowns`，卡级 warning `evidence-conflict`，affordance 按 `hypothesis` 被挡；不同 cap（如 `ocr` + `packaging`）不误报。
> - 测试：`packages/breakdown/test/enrich.test.mjs`（12 例）、`test/tag-card.test.mjs`（13 例）、`packages/openfilm/src/enrich-store.test.mjs`（4 例）、`breakdown-cli.test.mjs`（40 例）、`breakdown-host.test.mjs`（13 例）；breakdown 全量 227 例通过。
> 未测：真实厂商 OCR / 人脸 / ASR 的联网客户端、报价与账单（本仓库无凭据，也无可复现服务）。协议、注入式 provider、版本审计与预算路径已验证；换成真实客户端属于接线工作，不改变本契约。

## 0. 结论

1. **完整卡 = 廉价投影卡 + 独立探针证据。** 两者不是两个产品，而是同一张卡的两层证据；基础卡可以单独存在，探针可以脱离卡运行，合起来才是完整卡。
2. **证据记录仍是唯一事实源。** 卡是投影，不是第二份真相；增强只追加证据层，不改写基础层。
3. **模型不做成本判断，宿主做。** 模型提出“补哪个缺口、用哪个工具”，宿主用预算、费用、网络与授权策略决定能不能跑。
4. **流程固定为**：`card` 给出缺口 → 模型选缺口 → `enrich plan` 返回耗时/费用/授权级别 → 宿主审批并执行 → 证据入库 → 卡重投影。
5. **成本是三维的**：时间、金钱、影响面（是否联网、是否上传素材、是否写入证据）。只报时间会把“免费但上传原片”当成低成本。
6. **“完整”指字段都有交代，不指字段都有值。** 已知、未知、未测、冲突都算交代；缺 provider 的字段显示“可补 + 成本”，不补零、不猜。
7. **工具目录按成本分类**：本地确定性、本地长耗时、provider 感知（OCR/人脸/ASR/VAD/VLM）、重型模型分析（强转场/分段）。生成类工具是另一条契约，不混进感知增强。
8. **计划绑定卡版本与来源指纹。** 计划生成后卡变了、源变了、provider 版本变了，计划失效，必须重算。
9. **增强可缓存、可审计、可重放。** 缓存键包含源、cap 版本、参数、provider/model 版本与标定版本；每次付费调用留下授权记录与实际成本。
10. **生成素材是未来延伸，不是本文件的隐藏功能。** 无限画布里的“缺素材→写提示词→生图/生视频/TTS”是资产请求，不是证据增强；共用预算/授权骨架，但必须单独设计。

## 1. 背景：现有两层没有合起来

当前实现已经有正确的零件，但没有“完整卡”的语义：

| 现状 | 代码位置 | 问题 |
| --- | --- | --- |
| 卡只有 `color` / `audio` 两种 kind | `packages/breakdown/src/schema/card.mjs` | 结构、运镜、构图、文字、拍点不在卡里 |
| 卡级能力只有 `shots/stats/palette/anchor` 与音频那组 | `packages/breakdown/src/caps/color/index.mjs` | 新迁入的 13 个能力只能 probe |
| probe “without changing the card” | `packages/openfilm/src/breakdown-cli.mjs` | 探针结果不会进入卡，模型看不到“卡已增强” |
| 卡是低分辨率投影，探针是独立证据 | `materialize.mjs`、`schema/card.mjs` 注释 | 方向正确，但缺少合并与重投影 |
| 成本是抽象 `S/M/L/XL` + `wallMs` | `registry.mjs`、`budget.mjs` | 没有费用、联网、上传、授权级别 |
| 缺 provider 直接 `unsupported` | 各 cap | 正确，但卡里没有“可补、补它要多少钱”的表达 |

所以本轮不是重写能力，而是补一层**卡投影 + 缺口 + 增强协议**。能力注册表、证据存储、缓存、置信度都可以沿用。

## 2. 完整卡的两个组成部分

### 2.1 基础投影卡（base）

- 本地、确定性、无网络、无边际费用；总是可以跑。
- 低分辨率采样，目标是“够模型做第一轮判断”，不是最终精度。
- 输出：结构边界、有效帧率、运动原始量、音频能量/响度/静音/拍点、色彩/音频摘要。
- 允许 `hypothesis` / `unverified`：例如黑边候选、overlay 几何候选、段落候选。
- 基础卡单独可用；没有探针时，卡仍能回答“是什么、能不能粗用、还缺什么”。

### 2.2 独立探针证据（probe）

- 每个探针是一次针对性的测量/模型调用，产出独立证据记录。
- 探针不依赖卡，可以单独运行；卡也不依赖某个探针存在。
- 探针有独立参数、成本、provider 版本、置信上限与失败模式。
- 探针结果入库后，下一次卡投影把它合并进来；旧证据不删除、不改写。

### 2.3 完整卡（tag card）

- 是两层证据的**投影**，按源聚合为一张，而不是按流拆成两张。
- 每个字段带状态、置信、证据引用、来源层；缺值走 `unknowns`，不补零。
- “完整”是可审计的完整性：每个声明字段都有 `known / partial / unknown / unsupported / conflict / not-applicable` 之一。
- 卡版本 `revision` 随证据集变化；消费者拿到的卡必须能对应到一组证据记录。

## 3. 卡结构

### 3.1 `tag-card/1` 草案

```json
{
  "schema": "tag-card/1",
  "source": { "sha256": "...", "duration": 12.5, "tech": { "width": 1920, "height": 1080, "fps": 30 } },
  "revision": 3,
  "createdAt": "2026-11-27T00:00:00Z",
  "layers": {
    "base": { "caps": ["shots", "stats", "cadence", "motion"], "costMs": 4200 },
    "enrichments": [
      { "tool": "ocr", "provider": "local-ocr/1.2", "at": "...", "costMs": 800, "money": null, "consent": "auto" }
    ]
  },
  "facts": {
    "structure": { "state": "known", "confidence": "exact", "evidence": ["shots@..."], "value": { "cuts": [2.5, 7.1] } },
    "cadence": { "state": "known", "confidence": "estimated", "evidence": ["cadence@..."], "value": { "duplicateRatio": 0.47, "fpsHint": 16 } },
    "text": { "state": "unknown", "reason": "no-ocr-provider" }
  },
  "unknowns": [
    {
      "field": "text",
      "state": "unknown",
      "reason": "no-ocr-provider",
      "requiredFor": ["clean-reuse"],
      "options": [
        { "tool": "ocr", "provider": "cloud-ocr", "costClass": "provider", "wallMs": { "p50": 800, "p95": 1500 }, "money": null, "consent": "confirm" }
      ]
    }
  ],
  "affordances": [
    { "id": "shot-select", "status": "allowed", "gate": "exact", "evidence": ["shots@..."] },
    { "id": "clean-reuse", "status": "blocked", "gate": "verified-text", "reason": "text unknown" }
  ],
  "warnings": [],
  "provenance": { "engine": "breakdown@...", "calibration": "cal-2026-11", "policy": "consent/1", "providers": ["ffmpeg=9.0.1"] }
}
```

### 3.2 字段状态

| state | 含义 | 例子 |
| --- | --- | --- |
| `known` | 有达到声明置信级别的值 | 切点、响度、拍点 |
| `partial` | 只覆盖部分时长/部分帧 | 只分析了前 60 s；只 OCR 了采样帧 |
| `unknown` | 有能力补，但还没跑 | 有 OCR 工具，但未授权 |
| `unsupported` | 当前环境没有该能力/provider | 无人脸 provider |
| `conflict` | 多层证据给出不相容结论 | 基础层 `static`，增强层 `push-in` |
| `not-applicable` | 该源没有这个维度 | 静音素材的语音比例 |

`unknown` 与 `unsupported` 都进入 `unknowns`，但选项不同：前者给“可跑的工具/成本”，后者给“缺什么 provider”。

### 3.3 证据引用与冲突

- 每个字段保存 `evidence: [recordKey]`，可回溯到 `source sha + cap + params`。
- 合并顺序按置信与证据类型，而不是“后跑的覆盖先跑的”：
  - 边界类字段优先 `exact`；
  - 参数类字段优先带残差/误差的测量；
  - 语义标签只有 provider 证据足够时才升级；
  - 同级别冲突保留双方，标 `conflict`，卡消费者必须显式处理。
- 增强不能删除基础证据；即使增强更可信，也保留基础值作为对照。

## 4. 证据层与工具成本类别

| 层 | 内容 | 网络 | 典型成本 | 例子 |
| --- | --- | --- | --- | --- |
| B 基础 | 本地低分辨率投影 | 否 | 秒级 | `shots`、`cadence`、`motion` 原始量、`beatGrid`、色彩/音频摘要 |
| P1 本地长耗时 | 全片/高分辨率重复分析 | 否 | 十秒到分钟 | 全片高分辨率运镜、逐帧转场拟合、长音乐分段 |
| P2 provider 感知 | OCR、人脸、ASR/VAD、VLM | 是，可能上传帧/音频 | 调用费 + 延迟 | 字幕/UI 识别、景别、语音转写、画面语义 |
| P3 重型模型分析 | 强转场分类、结构分段、嵌入模型 | 可能是本地模型或 API | 分钟到更久 + 模型费 | 转场类型、段落、镜头语义 |
| G 生成（未来） | 生图、生视频、TTS | 是 | 高费用 + 长耗时 | 无限画布里补缺失素材 |

成本不是单一数字，而是：

```text
cost = { wallMs: {p50, p95}, money: {amount, currency, source} | null,
         effects: { network: bool, uploadsSource: bool, writesEvidence: bool, privacy: level } }
```

`money: null` 只表示“未知”，不表示免费；未知时授权级别自动升到 `confirm` 或 `human`。

### 4.1 工具声明

每个可增强工具至少声明：

- `costClass`: `local | local-long | provider | heavy | generative`
- `wallEstimate(source)`: 基于时长、分辨率、采样率的区间，不给假精度；
- `moneyEstimate(units)`: 可选，来自 provider 价目表；没有就 `null`；
- `effects`: 是否联网、上传原片/帧/音频、是否写证据；
- `confidenceCap`: 增强后该字段最多能达到的置信级别；
- `consentFloor`: 该工具允许的最低授权级别；
- `requires`: 需要的 provider/模型；
- `params`: 影响成本与结果的参数（采样率、帧数、语言等）。

### 4.2 初始工具目录

| 字段 | 工具 | 成本类 | 备注 |
| --- | --- | --- | --- |
| 文字/UI/水印 | `ocr` | provider | 必须联网或本地 OCR；上传帧 |
| 景别/人脸 | `face` | provider | 无人脸 provider 时 `unsupported` |
| 语音/说话人 | `asr` / `vad` | provider | 上传音频；VAD 可本地 |
| 画面语义 | `vlm.describe` | provider | 只能给 `model` / `hypothesis` |
| 转场类型 | `transition.classify` | heavy | 逐帧拟合；可本地 |
| 段落结构 | `sections.model` | heavy | 长音乐/长视频 |
| 高分辨率运镜 | `motion.hires` | local-long | 现有 `motion` 的全片版本 |

## 5. 增强协议

### 5.1 状态机

```text
card(rev N)
  → 模型选 gap
  → enrich plan(gap, tool?) 返回 planId + 成本/授权/影响面
  → 宿主校验预算与授权（模型不能自批）
  → enrich run(planId) 执行
  → 证据入库（带层、provider、参数、实际成本、授权记录）
  → card 重投影为 rev N+1
```

### 5.2 计划对象

```json
{
  "schema": "enrich-plan/0",
  "planId": "ep_...",
  "card": { "sourceSha": "...", "revision": 3 },
  "field": "text",
  "tool": { "id": "ocr", "version": 2, "provider": "cloud-ocr", "model": "v3" },
  "paramsHash": "...",
  "cost": {
    "class": "provider",
    "wallMs": { "p50": 800, "p95": 1500 },
    "money": null
  },
  "consent": { "level": "confirm", "reason": "uploads-source" },
  "effects": { "network": true, "uploadsSource": true, "writesEvidence": true },
  "cache": { "hit": false, "key": "..." },
  "confidenceCap": "estimated",
  "expiresAt": "..."
}
```

### 5.3 宿主强制规则

- **预算**：按调用、按卡、按项目/日累计；超限拒绝，不静默降级。
- **授权**：
  - `auto`：本地、无网络、无费用、只写本机证据；
  - `confirm`：联网、费用未知、上传帧/音频、参数显著变化；
  - `human`：超过费用阈值、上传原片、隐私敏感、生成类。
- **绑定**：`planId` 绑定 `sourceSha + cardRevision + tool/version + paramsHash`；执行前重新校验，任何一项变了就作废。
- **审计**：保存计划、授权人/策略、实际耗时、实际费用、provider 版本、结果记录键。
- **幂等**：同一计划重复执行命中缓存，不重复计费；缓存键含 provider/模型/标定版本。
- **失败**：超时、限流、provider 错误写入 `unverified` + 原因；缺口保留，卡不被污染。

### 5.4 合并与重投影

- 重投影是确定性函数：`evidence set + schema version + policy version → card`。
- 字段级合并，不做整卡替换。
- 增强证据的 `layer`、`tool`、`provider`、`consent` 必须出现在字段或卡级 provenance 中。
- 冲突不自动裁决；`conflict` 状态与双方证据都保留。
- 卡 `revision` 递增；旧 revision 可读，用于复现与审计。

## 6. 模型消费契约

模型只读卡与计划，不需要理解工具内部。卡必须让模型回答：

1. 这是什么素材？（结构、节奏、运动、音频摘要）
2. 现在能做什么、不能做什么？（affordances + gate）
3. 还缺什么、为什么缺？（unknowns / unsupported / conflict）
4. 补它有哪些选项、各要多久/多少钱/什么授权？（options）
5. 哪些结论只能提示、不能执行？（SPEC-017 的消费矩阵）

CLI/工具面：

```text
openfilm breakdown card <path> --json          # 完整卡（含 unknowns）
openfilm breakdown enrich plan <path> --gap text --tool ocr --json
openfilm breakdown enrich run <planId> --json
openfilm breakdown enrich status <path> --json
openfilm breakdown probe <path> --cap <id>     # 底层探针，仍保留
```

`probe` 仍是底层入口；`enrich` 是面向卡的缺口驱动入口。两者写同一证据库，卡的投影逻辑一致。

## 7. 未来延伸：无限画布与素材生成

这是另一条契约，不在本轮实现，但必须现在划清边界：

| 维度 | 感知增强（本文件） | 素材生成（未来） |
| --- | --- | --- |
| 缺的是什么 | 事实（文字、景别、段落） | 素材（镜头、画面、配音） |
| 输入 | 现有源的帧/音频 | 提示词、参考、约束 |
| 输出 | 证据记录 | 新资产 + 来源/提示词/模型/种子/权利 |
| 成本 | 秒到分钟；可能的调用费 | 高费用、长耗时、排队 |
| 授权 | confirm/human | 必须 human + 预算/权利检查 |
| 对卡的影响 | 字段升级 | 新源出现，另建卡；不覆盖原素材 |

预留边界：

- 生成请求使用独立的 `asset-request/0`，不复用 `enrich-plan/0`；
- 共用宿主策略：预算、授权、审计、失败处理；
- 生成资产必须标 `origin: generated`，带提示词、模型、种子、成本与使用范围；
- 永不自动替换/覆盖用户素材；生成结果先入候选区，人工确认后才进入项目；
- 无限画布里的“缺素材”可以从卡的 `affordances` 与项目覆盖度推导，但触发的是资产请求，不是证据增强。

## 8. 分阶段任务与验收

| 阶段 | 任务 | 验收 |
| --- | --- | --- |
| M1 | `tag-card/1` schema、基础层投影、字段状态、unknowns 生成 | 任意源能产出一张卡；模型能读到 known/unknown/unsupported |
| M2 | `enrich plan/run/status`、宿主预算与授权、证据分层、重投影 | 未授权 provider 调用无法执行；同一计划幂等；卡 revision 可追溯 |
| M3 | 工具目录、成本区间、实际成本记录、缓存键 | 计划给出时间/费用/影响面；未知成本升授权；估算可回看 |
| M4 | OCR/人脸/ASR/VAD 接入与冲突处理 | 缺口可被填充；provider 版本与授权可审计；冲突可见 |
| M5（另立） | VLM/强转场/分段；无限画布素材生成 | 另立 spec；不与本轮感知增强混在一起 |

## 9. 不做与风险

- 不做“模型自己决定花钱”：模型只能提议，宿主审批。
- 不做静默补值：缺测、未授权、provider 缺失都必须可见。
- 不做卡覆盖证据：证据是源，卡是投影。
- 不做生成式补素材的自动执行；本文件只预留边界。
- 风险：provider 价格波动、上传隐私、授权疲劳、估算失真、卡字段膨胀、冲突裁决复杂。控制手段：保守默认、未知升授权、按项目/日预算、实际成本回写、字段按需展开。

## 10. 开放问题

1. 卡字段存值还是只存证据引用？大素材/多增强下的卡体积与读取延迟如何取舍？
2. 授权粒度：按单次、按卡、按项目、按会话，还是按日预算？默认值怎么定？
3. 费用未知时是否允许 `confirm`，还是必须 `human`？不同 provider 是否分级？
4. 冲突字段由谁裁决：消费者、策略表，还是人工？是否需要“偏好测量/偏好语义”的项目设置？
5. 增强后卡自动重投影，还是模型显式刷新？计划绑定旧 revision 时如何提示？
6. 生成资产进入项目后，是否复用同一套卡/增强协议？其 `origin` 与权利字段如何进入卡？
