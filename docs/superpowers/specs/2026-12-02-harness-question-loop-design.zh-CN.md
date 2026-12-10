---
id: SPEC-022
type: spec
status: 待审
date: 2026-12-02
related: [SPEC-007, SPEC-014, R-503, R-511, R-515, R-525, RES-021]
---

# Harness 提问通道与计划确认设计

> 日期：2026-12-02
> 范围：桌面聊天、计划卡、ACP/DSH 提问通道、`plan.json` 确认状态。
> 关联证据：[RES-021](../research/2026-12-02-harness-question-loop.zh-CN.md)。
> 不做什么：不改 harness 内部的提问实现；不在本轮做 DSH SDK 适配器或上游 DSH 补丁；不把计划卡做成问卷。

## 0. 结论

1. **计划卡和阻塞问题分开。** 计划卡是宿主读 `.film/plan.json` 渲染的“批准 / 修改”门；阻塞问题是 0–3 个只在答案会改变剪法时出现的问题，走 harness 原生提问通道。
2. **有通道就用，没有就停住。** Claude Code、Codex、Pi 走现有 ACP `elicitation/create`；DSH SDK 走 `user-question/ask`；DSH `acp`、headless 走 `plan.json` 的 `pending` 降级，不假装已确认。
3. **不依赖 harness 的 plan mode。** OpenFilm 目前不提供 plan mode；`exit_plan_mode` 只作为 DSH SDK 的增强，不是计划卡的前提。
4. **确认动作只有一个入口。** 计划卡在宿主侧批准；批准后由宿主发一条短消息恢复 Agent。计划批准不等于破坏性 ops 批准，后者仍走 `edit apply --dry-run`。
5. **DSH 的路径先验证再选。** 优先上游 `dsh-acp` 支持 elicitation；如果 DSH 是主 harness，再做 SDK 适配器；MCP `ask_user` 桥不作为首选。验证清单见 RES-021 §6。

## 1. 现象与证据

- OpenFilm 已有 ACP 提问闭环：`CLIENT_CAPABILITIES.elicitation.form`（`apps/desktop/src/agents.mjs:942`）；`AgentSession` 处理 `elicitation/create` 并调用 `onQuestion`（`:1380`）；`local-agents-ipc.mjs:312` 发 `{kind:'question'}`，页面在 `local-agent-run.ts:652` 收、`:1015` 回；卡片是 `TurnQuestionCard.tsx:109`。
- Claude Code 的 `AskUserQuestion`、Codex 的 `request_user_input`、Pi 的 `ask` 都走这条链；`formQuestions` / `formContent` 已处理两者。
- DSH 默认用 `--profile acp`（`agents.mjs:101`），这个 profile 是 automation-only：没有 `tool-ask-user`，`dsh-acp` 只桥接 `session/request_permission`；`exit_plan_mode` 需要 `userQuestions`，在 acp 下会 `NO_PROVIDER`。
- DSH `--profile sdk` 有 `tool-ask-user` 和 `user-question/ask`；本地 0.2.2-rc.5 已实测 `ASK → QUESTION → ANSWERED → tool/result → assistant/message → idle`。
- OpenFilm 给 DSH 配了 `approve: true`，权限请求会被自动放行；计划确认和破坏性动作不能落在这条自动路径上。
- `studio-process.mjs:82` 的 `ask` 是 Studio → Agent 模型的请求，方向和 Agent → 用户的提问相反；不要复用。

完整证据与实测输出见 [RES-021](../research/2026-12-02-harness-question-loop.zh-CN.md)。

## 2. 目标与非目标

### 2.1 目标

- Agent 在剪之前能提出可机读的计划，用户能在计划卡上批准/修改，而不是从聊天记录里猜。
- 阻塞问题在同一回合得到回答；答案写进 `plan.json` 的 `decisions[]`。
- 没有提问通道时，Agent 明确停住，不静默执行破坏性 ops。
- 计划卡对所有 harness 可用；提问通道是增强，不是前提。

### 2.2 非目标

- 不做开放式问卷；不把计划拆成一串问题。
- 不做自动成片、无人确认的破坏性修改。
- 不在本轮实现 DSH SDK 适配器、MCP `ask_user` 桥或上游 DSH 补丁；这些由 P3-9 验证后单独立项。
- 不改 harness 的 plan mode；不要求用户先切模式。
- 不做多用户协作的确认归属；schema 留 `decidedBy`，本轮不填。

## 3. 用户流程

```text
Agent 读 snapshot / 素材卡
  → 写 .film/plan.json 草稿（brief / shots / preserve / questions）
  → 有提问通道：问 0–3 个阻塞问题 → 卡片回答 → 写 decisions
  → 无提问通道：questions 留 pending → 回复“等待确认”并停住
  → 计划卡展示计划 + dry-run diff
  → 用户批准 / 修改 / 拒绝
  → 批准：宿主发短消息恢复 Agent → Agent 执行 edit ops
  → 每个破坏性 op 仍走 dry-run + 确认门
```

## 4. 状态与失败恢复

| 状态 | 含义 | 用户看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| `planning` | Agent 正在读素材、写草稿 | 计划卡“生成中” | 等 Agent 完成或取消 | `.film/plan.json` 不存在 |
| `question_pending` | 阻塞问题等待回答 | 提问卡（单选/多选/自由输入） | 回答、跳过或关闭 | `local-agents-ipc` 的 `question` 事件 |
| `plan_pending` | 计划已写，等待批准 | 计划卡 + diff | 批准 / 修改 / 拒绝 | `plan.json` 的 `decisions[]` 为空或 `pending` |
| `approved` | 用户批准计划 | 计划卡“已批准” | 宿主恢复 Agent | `decisions[]` 有 `approve` |
| `rejected` | 用户拒绝或要求改 | 计划卡“需修改” | Agent 重写计划 | `decisions[]` 有 `reject` / `revise` |
| `expired` | `baseRev` 与当前 snapshot 不一致 | 计划卡“已过期” | 重新生成 | `plan.json` 的 `baseRev` |
| `no_channel` | harness 没有提问通道 | 计划卡提示“将按文件确认” | 用户批准后恢复 | harness profile / capabilities |

失败恢复：

- 提问超时/取消：`decisions[]` 记 `timeout` / `skipped`；计划保持 `plan_pending`，不执行破坏性 ops。
- harness 进程退出：turn 标记失败；计划保留，可重试；不留下挂起的 pending。
- `plan.json` 校验失败：`plan check` 给出字段级错误；计划卡不显示批准按钮。
- `baseRev` 冲突：拒绝批准，要求重新生成；不自动 rebase。

## 5. 方案

### 5.1 数据与接口

**`plan.json`（沿用 P3-1 的 `openfilm.plan/0`）**

```json
{
  "brief": { "goal": "...", "kind": "...", "duration": 30, "ratio": "16:9", "audience": "...", "delivery": "..." },
  "shots": [{ "id": "s1", "role": "primary", "source": "media/a.mp4", "range": [1.2, 4.8], "why": "...", "evidenceIds": [], "confidence": "exact" }],
  "preserve": [{ "clipId": "c3", "sourceRange": [0, 12.5], "track": "A1", "reason": "interview" }],
  "questions": [{ "id": "q1", "question": "...", "header": "...", "options": [{ "label": "...", "description": "..." }], "default": "...", "blocking": true }],
  "decisions": [{ "id": "d1", "questionId": "q1", "answer": "...", "via": "option|text|skipped|timeout", "at": "..." }],
  "steps": [],
  "baseRev": "..."
}
```

**问题形状（宿主内部）**

```ts
interface PlanQuestion {
  id: string;
  question: string;
  header?: string | null;
  options: Array<{ label: string; description?: string }>;
  detail?: string;      // 计划全文或长说明；DSH exit_plan_mode 用
  multi?: boolean;      // 多选
  default?: string;
  blocking?: boolean;
}
```

**通道映射**

| 来源 | 进入宿主 | 回答回传 |
| --- | --- | --- |
| ACP `elicitation/create` | `formQuestions(params)` → `PlanQuestion[]` | `formContent(questions, answers)` |
| DSH SDK `user-question/ask` | `params.questions` → `PlanQuestion[]` | `{ answers: [{ id, selected, custom? }] }` 或 `{ cancelled: true }` |
| 无通道 | `plan.json` 的 `questions[]` | 计划卡写 `decisions[]`，宿主发短消息恢复 |

**IPC**

- 沿用 `local-agents-ipc` 的 `{ kind: 'question', requestId, questions }` 与 `desktop:local-agents:answer`。
- 增加 `{ kind: 'plan', requestId, plan }`（或复用 `question` 的 `detail`）用于计划卡；不新开一条 stdin 通道。
- 取消/超时统一走 `answerLocalAgentQuestion(null)` 或 `{ cancelled: true }`。

### 5.2 涉及模块

| 模块 | 改动 | 风险 |
| --- | --- | --- |
| `apps/desktop/src/agents.mjs` | 保持 ACP elicitation；为 DSH SDK 预留 transport 接口；`detail`/`multi` 解析 | 不破坏 Claude/Codex/Pi 现有形状 |
| `apps/desktop/src/local-agents-ipc.mjs` | `question` 事件带 `detail`、`multi`；计划事件；取消/超时收尾 | pending 泄漏 |
| `apps/desktop/chat/src/lib/local-agent-run.ts` | 问题状态、答案映射、`decisions` 记录 | 与旧历史兼容 |
| `apps/desktop/chat/src/components/TurnQuestionCard.tsx` | `detail` 折叠、多选、计划批准/修改 | 卡片过长；窄屏滚动 |
| `packages/openfilm/src/plan.mjs` | `questions` / `decisions` schema、`plan check`、`plan approve` | schema 迁移 |
| `packages/openfilm/studio/server/` | 计划卡读取、批准、过期 | 与 CLI 写入竞争 |
| DSH transport（未立项） | `session/event` → ACP update、`user-question/ask`、`approval/request` | 事件保真、MCP、模型路由 |

### 5.3 兼容与回滚

- 旧 ACP 客户端不受影响：`CLIENT_CAPABILITIES` 不变；`formQuestions` 继续读 Claude/Codex 的 `_meta`。
- 旧 `plan.json` 没有 `questions/decisions` 时按空数组处理；`plan check` 警告但不阻断只读。
- DSH `acp` 继续走降级；不因为设计变更而改变现有行为。
- DSH SDK 适配器如果实现，放在 feature flag 后；失败时杀进程、turn 标记失败、保留 ACP 路径。
- 计划批准和破坏性 ops 批准分开；回滚只需删除 `.film/plan.json` 或把 `decisions` 标 `rejected`。

## 6. 测试与验收

### 6.1 自动化

- `plan.mjs`：schema 校验、`questions` 最多 3 个 blocking、`decisions` 来源、`baseRev` 冲突。
- `agents.mjs`：`formQuestions` / `formContent` 对 Claude/Codex fixture 的回归；DSH question → `PlanQuestion` 的映射；`detail` / `multi`。
- `local-agents-ipc`：question pending 的 answer / cancel / timeout；进程退出清理。
- `TurnQuestionCard`：单选、多选、自由输入、跳过、关闭、`detail` 折叠。

### 6.2 手工冒烟

- [ ] Claude Code：AskUserQuestion 单选 + 自由输入；计划确认事件类型（CC-V1）。
- [ ] Codex：request_user_input；计划确认（CC-V2）。
- [ ] Pi：ask 工具；回答后继续。
- [ ] DSH `--profile acp`：确认没有提问卡；Agent 写 `plan.json` 并停住。
- [ ] DSH `--profile sdk`（如果实现）：user-question/ask、多选、取消、`exit_plan_mode`。
- [ ] Headless：`openfilm plan show/answer`；不阻塞 stdin。
- [ ] 失败路径：关闭窗口、杀 harness、断网、`baseRev` 冲突。

完整验证项与通过标准见 RES-021 §6；P3-9 先出报告，再决定 DSH 路径。

## 7. 开放问题

| 问题 | 影响 | 需要谁决定 |
| --- | --- | --- |
| DSH 是否是主 harness？ | 决定优先上游 ACP 还是 SDK 适配器 | 产品/架构 |
| 计划卡放桌面聊天还是 Studio 工作台？ | 确认入口只能有一个 | 产品 |
| 计划批准后同回合继续还是新回合？ | `decisions` 持久化时机 | 架构 |
| `exit_plan_mode` 是否进入 v1？ | 是否支持 DSH plan review | 产品 |
| 多用户确认归属 | schema 是否加 `decidedBy` | 后续 |

## 8. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-12-02 | 初稿 | 把 RES-021 的调研结论落成可评审的设计契约 |
