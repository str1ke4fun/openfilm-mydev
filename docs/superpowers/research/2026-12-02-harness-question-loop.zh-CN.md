---
id: RES-021
type: research
status: 待审
date: 2026-12-02
related: [SPEC-007, SPEC-014, SPEC-022, R-503, R-511, R-515]
---

# Harness 提问通道与计划卡：调研与设计结论

> 日期：2026-12-02
> 对象：OpenFilm 桌面（`apps/desktop`）接上的本地 harness，以及 DSH 0.2.2-rc.5。
> 方法：读 OpenFilm 与 DSH 源码、看 DSH 的 `--dump-config`，并用本地 `dsh --profile sdk` 跑一次最小提问-回答探针。
> 口径：本文给证据与验证清单，不改代码；设计契约见 [SPEC-022](../specs/2026-12-02-harness-question-loop-design.zh-CN.md)，实现任务落在 [计划 P3](../plans/2026-12-02-edit-plan-template.zh-CN.md#7-phase-3计划卡与确认门m3p0p1)。

## 0. 结论

1. **OpenFilm 已经有“Agent 提问 → 聊天卡 → 同一回合回答”的闭环**，走 ACP `elicitation/create`。链路在代码里是完整的，Claude Code、Codex、Pi 都接在这条链上。
2. **DSH 默认的 `--profile acp` 不透传提问。** 它是 automation-only：不挂 `ask_user_question`，不把 `user-questions` 桥成 ACP elicitation；OpenFilm 又给 DSH 配了 `approve: true`，权限请求也被自动答掉。所以 DSH 在 OpenFilm 里目前既不问用户，也不让用户确认。
3. **DSH 的 `--profile sdk` 原生支持提问，已在本地跑通。** host 在 `initialize` 声明 `capabilities.userQuestions: true`，server 发 `user-question/ask`，host 回 `{answers}` 或 `{cancelled: true}`，工具返回后模型继续。
4. **计划卡不应该依赖 harness 的 plan mode。** 计划卡是宿主读 `.film/plan.json` 渲染的“批准 / 修改”门；harness 的提问通道只负责 0–3 个阻塞问题。两者分开，才能既让计划卡不是问卷，又在没有提问通道时降级。
5. **推荐顺序**：先把计划卡做成宿主侧能力（对所有 harness 可用），同时用现有 ACP elicitation 接阻塞问题；DSH 先走 `plan.json` 停住。DSH 要获得原生提问，优先推动 `dsh-acp` 支持 elicitation；如果 DSH 是主 harness，再做 SDK 适配器。

## 1. 范围与口径

- 本地 DSH：`0.2.2-rc.5`（`dsh --version`）。
- 实测 profile：`dsh --profile sdk`；对照 `dsh --profile acp --dump-config`。
- 实测环境：Windows 11，Node 侧 stdio JSON-RPC。
- 没有实测：完整 OpenFilm 桌面接 DSH SDK；Claude Code / Codex 的 plan mode 确认事件；生产模型服务的稳定性。
- 诚实限制：SDK 探针第一次跑通后，后续重试遇到模型服务网络超时（`api.deepseek.com`、`ark.cn-beijing.volces.com` 连不上），不是协议失败。本文引用的输出是第一次成功那轮。

## 2. OpenFilm 现状：提问链路已经存在

### 2.1 客户端能力与处理器

`apps/desktop/src/agents.mjs` 在 ACP 握手里声明表单 elicitation：

```js
// apps/desktop/src/agents.mjs:942
export const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} },
  auth: { terminal: true },
  session: { notices: {} },
  _meta: { parameterizedModelPicker: true, ... },
};
```

`AgentSession` 处理 `elicitation/create`，把它交给 `onQuestion`：

```js
// apps/desktop/src/agents.mjs:1380
.onRequest(acp.methods.client.elicitation.create, async (ctx) => {
  const questions = formQuestions(ctx.params);
  if (!questions || !this.opts.onQuestion) return { action: 'decline' };
  const answers = await this.opts.onQuestion({ message: ctx.params.message ?? '', toolCallId: ctx.params.toolCallId ?? null, questions });
  return answers ? { action: 'accept', content: formContent(questions, answers) } : { action: 'decline' };
})
```

`formQuestions` 已经能读 Claude Code 的 `AskUserQuestion` 和 Codex 的 `request_user_input`：选项在 `oneOf` 的 `const` 里，自由输入字段用 `_meta._askUserQuestionCustomAnswer.questionId` 或 `_meta.codex.role === 'user_note'` 标记（`agents.mjs:880-937`）。

Pi 的 `ask` 工具也走同一入口：

```js
// apps/desktop/src/pi-agent.mjs:369
const reply = await client.createElicitation({
  sessionId: sessionOf(), toolCallId, mode: 'form', message: questions[0]?.question ?? '',
  requestedSchema: { type: 'object', properties },
});
```

### 2.2 桌面 IPC 与聊天卡

`apps/desktop/src/local-agents-ipc.mjs` 把 `onQuestion` 变成一个请求，等页面回答：

```js
// local-agents-ipc.mjs:312
onQuestion: (ask) => new Promise((resolve) => {
  const requestId = randomUUID();
  pending.set(requestId, (answers) => { pending.delete(requestId); tellAsking(); resolve(answers); });
  send(entry, key, { kind: 'question', requestId, ...ask });
  tellAsking();
  noticeAsking(entry, requestId);
}),
```

页面侧在 `apps/desktop/chat/src/lib/local-agent-run.ts:652` 收到 `kind === 'question'`，在 `:1015` 的 `answerLocalAgentQuestion` 回传；卡片是 `apps/desktop/chat/src/components/TurnQuestionCard.tsx:109` 的 `LocalAgentQuestionCard`。主进程的 `handle('desktop:local-agents:answer', ...)` 在 `local-agents-ipc.mjs:488` 解析挂起的请求。

这条链路的方向是 **Agent → 用户**。`apps/desktop/src/studio-process.mjs:82` 的 `askAgent` 是反方向：**Studio → Agent 的模型**，不要和提问卡混用。

### 2.3 DSH 的 OpenFilm 配置

```js
// apps/desktop/src/agents.mjs:101
deepseek: { label: AGENT_DEFINITIONS.deepseek.name, args: ['--profile', 'acp'], login: null, approve: true, ... }
```

`approve: true` 意味着 `session/request_permission` 会被 `allowOption` 直接选一个 allow 选项（`agents.mjs:1374-1378`、`:1170`）。DSH 在 OpenFilm 里连权限确认都不会到用户面前。

另外，OpenFilm 的模型菜单目前不提供 plan mode：`apps/desktop/chat/src/state/local-agent-store.ts:338` 的注释写明 “picks the menu no longer offers: plan mode”，changelog 也记录了 “the model menu has no Mode”。所以不能假设用户会先切到 plan mode，再靠 `exit_plan_mode` 弹确认。

## 3. DSH：ACP 没有，SDK 有

### 3.1 `--profile acp` 是 automation-only

`dsh-acp` 的源码头部：

```text
* Automation-only Agent Client Protocol server over JSON-RPC stdio.
```

它只桥接一个 server → client 请求：

```js
// @deepseek-ai/dsh-acp/lib/index.js:1111
return conn.request(methods.client.session.requestPermission, params);
```

`dsh --profile acp --dump-config` 里也没有 `tool-ask-user`。DSH 的 `dsh-plan-mode` 要求 `userQuestions` 服务：

```js
// @deepseek-ai/dsh-plan-mode/lib/index.js:264-265
const interaction = ctx.get("userQuestions");
if (interaction === void 0) throw new Error(
  "no user-questions channel is available to review the plan; ask the user to switch the session mode instead"
);
```

所以在 `--profile acp` 下，`ask_user_question` 不存在；即使强行进入 plan mode，`exit_plan_mode` 也会因为没有 answerer 而失败（`NO_PROVIDER`，见 `dsh-user-questions/lib/index.js:706`）。

### 3.2 `--profile sdk` 原生支持提问

`--profile sdk` 的 profile patch 里有 `tool-ask-user`（`dsh-sdk-app/cordis.patch.yml:77`）。SDK server 的说明是：

> An initialized client advertising `capabilities.userQuestions` handles questions for this server's exact owned root Agents. The server forwards the shared `user-questions/request` event as a `user-question/ask` RPC and validates the answer before a tool or approval consumes it.

host 的返回形状是 `{ answers: [{ id, selected, custom? }] }` 或 `{ cancelled: true }`；非法批次返回 `BAD_ANSWER`，host 没声明能力则返回 `NO_PROVIDER`。

### 3.3 实测输出

最小探针：启动 `dsh --profile sdk`，`initialize` 时声明 `capabilities.userQuestions: true` 和 `approvalRequests: true`，发一条会触发 `ask_user_question` 的 prompt，回答第一个选项，等会话 idle 后 `shutdown`。

```text
INIT {"serverInfo":{"name":"deepseek-harness-sdk-runtime","version":"0.0.1"}}
STATUS running
QUERY {"kind":"prompt","messageId":"e36102af-..."}
EVENT assistant/message
EVENT tool/call
ASK requestId=f651b2fc-... sessionId=probe-...
QUESTION {"id":"aspect_ratio","header":"Aspect Ratio","question":"Which aspect ratio should the video be?","options":["16:9 (Recommended)","9:16"]}
ANSWERED [{"id":"aspect_ratio","selected":["16:9 (Recommended)"]}]
EVENT tool/result
EVENT assistant/message
STATUS idle
```

这证明协议闭环是通的：问题从 harness 到 host，答案回到工具，模型继续，会话正常结束。

### 3.4 但 SDK 不是 ACP

SDK 的方法名与事件形状和 ACP 不同：`session/query`、`session/prompt`、`session/wait`、`session/status`、`session/event`、`session/query.completed`、`shutdown`。OpenFilm 现在的 `AgentSession` 只讲 ACP，所以“透传”不是加一个 handler，而是加一条 transport：

- **问题/权限**：`user-question/ask` / `approval/request` 可以直接映射到现有的 `onQuestion` / `onPermission`，成本低。
- **事件**：`session/event` 要翻译成 OpenFilm 聊天能消费的 ACP `session/update`（assistant text、tool call、tool result、usage、error、turn end）。这是主要成本，也是必须先验证的部分。
- **MCP**：ACP 按会话传 `mcpServers`（`agents.mjs:1416`）；SDK profile 的工具来自 composition，没有 per-session MCP mount。要保留用户的 connector，需要生成 profile patch 或接受“SDK 会话不带 per-session connector”的限制。
- **模型**：`initialize` 接收 `provider`、`model`、`reasoningEffort`、`maxTokens`；OpenFilm 的模型菜单要映射到 DSH 的路由，缺 key/坏路由要有可读错误。
- **持久化**：`session/resume` 可以恢复历史；需要验证恢复后 plan、question、approval 的状态。

## 4. Claude Code / Codex / Pi：代码路径已接，确认事件待验证

已知：

- `CLIENT_CAPABILITIES` 声明 `elicitation.form`。
- `formQuestions` / `formContent` 明确处理 Claude 的 `AskUserQuestion` 与 Codex 的 `request_user_input`。
- Pi 的 `ask` 工具直接调用 `createElicitation`。
- Claude 和 Codex 的 agent 定义没有 `approve: true`（`agents.mjs:67-86`），所以 `session/request_permission` 会走 `onPermission` 到 UI。

未验证：

- Claude Code 的 plan 确认（`ExitPlanMode`）在 ACP 里到底是 `session/request_permission` 还是 `elicitation/create`；plan 正文在 assistant message、权限参数，还是都不在。
- Codex 的 plan / collaboration 确认走哪条路径。
- 多问题、自由输入、跳过、取消在真实 Claude/Codex 会话里的行为。
- 如果 plan 确认走 permission，OpenFilm 的权限卡是否足够显示计划；如果不够，仍要宿主侧 `plan.json` 卡。

这些未验证项决定了“现有 UI 是否已经够用”，所以放在本轮验证清单里（§6.2）。

## 5. 设计结论

### 5.1 两层，不要混成一层

| 层 | 作用 | 承载 | 依赖 harness？ |
| --- | --- | --- | --- |
| **计划卡** | 展示“这是什么任务、打算怎么剪、什么不能动”，让用户批准/修改 | `.film/plan.json` + 宿主 UI | 否。所有 harness 都能用 |
| **阻塞问题** | 只问答案会改变剪法的 0–3 个问题 | harness 原生提问（ACP elicitation / DSH SDK userQuestions） | 是。没有通道就降级 |

计划卡不是问卷：它展示的是一份结构化提案，操作是“批准 / 修改”，不是从头回答一串问题。阻塞问题也不是问卷：它们只在 Agent 已经看过素材、已经能提出计划之后，针对真正的分叉点问。

### 5.2 计划卡契约

沿用计划 P3-1 的 `openfilm.plan/0`，并明确几个字段：

```json
{
  "brief": { "goal": "...", "kind": "promo|vlog|tutorial|...", "duration": 30, "ratio": "16:9", "audience": "...", "delivery": "..." },
  "shots": [{ "id": "s1", "role": "primary", "source": "media/a.mp4", "range": [1.2, 4.8], "why": "...", "evidenceIds": [], "confidence": "exact" }],
  "preserve": [{ "clipId": "c3", "sourceRange": [0, 12.5], "track": "A1", "reason": "interview" }],
  "questions": [{ "id": "q1", "question": "成片要 16:9 还是 9:16？", "header": "画幅", "options": [{ "label": "16:9", "description": "横屏" }, { "label": "9:16" }], "default": "16:9", "blocking": true }],
  "decisions": [{ "id": "d1", "questionId": "q1", "answer": "16:9", "via": "option", "at": "2026-12-02T..." }],
  "steps": [],
  "baseRev": "..."
}
```

规则：

- `questions` 最多 3 个 `blocking: true`；每个问题必须有默认值或明确“必须由用户决定”。
- 问题只在答案会改变 `shots`、`preserve`、`duration`、`ratio`、BGM/原声处理时出现；否则 Agent 自己按默认值决定，并写进 `decisions`。
- `decisions` 记录回答的来源（`option` / `text` / `skipped` / `timeout`）和时间；计划卡和后续回合都读它。
- 计划卡展示 `brief`、`shots`、`preserve`、`steps` 和 `edit apply --dry-run` 的 diff；操作是 Approve / Revise / Reject。
- `baseRev` 与当前 snapshot 不一致时，计划卡拒绝批准，要求重新生成。

### 5.3 有提问通道时

1. Agent 先读 snapshot、素材卡，写 `plan.json` 草稿。
2. Agent 调 harness 的 `ask_user_question`（或等价工具）问 0–3 个阻塞问题；问题带 `options`、`default`、`header`，必要时带 `detail`（例如计划全文）。
3. OpenFilm 把问题渲染成 `TurnQuestionCard`，同一回合等待；答案回到 harness，Agent 继续把 `decisions` 写进 `plan.json`。
4. Agent 停下来，计划卡展示最终计划；用户批准后，OpenFilm 发一条短消息（例如“批准计划，按 plan.json 执行”）恢复 Agent。
5. 破坏性 ops 仍然走 `edit apply --dry-run` 和确认门；计划批准不等于执行批准。

### 5.4 没有提问通道时

适用于 DSH `--profile acp`、headless、或者任何不声明 elicitation 的 harness：

1. Agent 写 `plan.json`，`questions[]` 里保留未回答的问题，`decisions[]` 为空或 `pending`。
2. Agent 在回复里明确“计划已写入 `.film/plan.json`，等待确认”，然后结束回合；不假装已经问过，也不静默执行。
3. 用户在计划卡里回答问题、批准或修改；OpenFilm 把答案写进 `decisions[]`，再发一条短消息让 Agent 继续。
4. 如果用户在 CLI/headless 下，`openfilm plan show` 读计划，`openfilm plan answer` 写答案；不要做阻塞式 stdin 问卷。

### 5.5 `exit_plan_mode` 只作为增强

DSH SDK 的 `exit_plan_mode` 已经把完整计划放在 `detail` 里，问 Approve / Keep planning：

```js
questions: [{
  id: REVIEW_ID, header: 'Plan review',
  question: 'Approve this plan and leave plan mode?',
  detail: args.plan,
  options: [{ label: APPROVE_LABEL }, { label: KEEP_PLANNING_LABEL }],
  intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: exec.callId },
}]
```

如果走 DSH SDK，并且 Agent 已经在 plan mode，这就是现成的计划确认卡；`TurnQuestionCard` 需要支持 `detail` 的折叠展示。但它不是主路径：OpenFilm 目前不提供 plan mode，不能要求用户先切模式。宿主侧 `plan.json` 卡仍然是所有 harness 的共同路径。

### 5.6 传输路径对比

| 路径 | 机制 | 覆盖 | 代价 / 风险 |
| --- | --- | --- | --- |
| **A. ACP elicitation（现有）** | Agent 发 `elicitation/create` → `onQuestion` → 聊天卡 | Claude Code、Codex、Pi | 已实现；DSH `acp` 不发 |
| **B. DSH SDK 适配器** | `dsh --profile sdk` + `user-question/ask` / `approval/request` | DSH 原生提问 + plan review | 新 transport；`session/event` → ACP update 的映射是主要成本；MCP 不能按会话挂 |
| **C. MCP `ask_user` 桥** | OpenFilm 提供 MCP server，agent 调 `ask_user`，工具阻塞并回调 Studio | 任何支持 MCP 的 ACP agent | 保留 ACP 事件翻译和 per-session MCP；但要新 MCP server + 本地回调 + 超时/取消；DSH `exit_plan_mode` 仍不可用，会和它冲突 |
| **D. 上游 DSH ACP** | 给 `dsh-acp` 加 `userQuestions` answerer，转成 ACP `elicitation/create`；acp profile 挂 `tool-ask-user` | 所有 ACP 客户端 | 最干净；不在本仓库，需要 DSH 配合 |

推荐：

- **本轮**：A + 宿主侧计划卡。计划卡不依赖 harness；阻塞问题有通道就用，没有就写 `plan.json` 停住。
- **如果 DSH 是主 harness**：优先 D；需要原生 plan review 再做 B。
- **不建议先做 C**：它等于再造一条提问通道，还要和 DSH 的 plan mode 打架。只有无法改 DSH、又必须让 DSH 提问时才考虑。

## 6. 待验证清单

这些是进入实现前必须回答的问题。每一项都给出方法、通过标准和阻塞关系。

### 6.1 DSH

| ID | 问题 | 方法 | 通过标准 | 阻塞 |
| --- | --- | --- | --- | --- |
| DSH-V1 | SDK `session/event` 能否完整翻译成 OpenFilm 的聊天事件？ | 在临时项目里跑一次真实剪片任务，记录 `session/event` 与现有 ACP `session/update` 的序列，做字段对照 | assistant 文本、tool call 开始/结束、tool result、usage、error、turn end 都不丢；顺序不乱；没有重复消息 | 是（决定 B 是否可行） |
| DSH-V2 | `user-question/ask` 能否在真实桌面里走通？ | 让 OpenFilm 的 DSH 入口临时走 `--profile sdk`，问一个单选 + 一个多选 + 自由输入，用 `TurnQuestionCard` 回答 | 卡片显示 header/question/options；自由输入映射到 `custom`；跳过返回空 `selected`；取消返回 `{cancelled:true}`；回合不挂起 | 是（决定 P3-8 形状） |
| DSH-V3 | `exit_plan_mode` 的 `detail` 能否显示完整计划？ | 用 `/plan` 或 session mode 进入 plan mode，让 Agent 产出计划并调用 `exit_plan_mode`；捕获 `detail` | 计划全文可见；Approve 离开 plan mode 并继续；Keep planning 留在 plan mode；取消变成 `ASK_CANCELLED`，不离开 plan mode | 是（决定是否支持 plan review） |
| DSH-V4 | `approval/request` 是否要暴露给用户？ | 用 `approvalRequests: true` 触发一次工具审批，映射到现有权限卡；分别测 `allowed-once` / `rejected` / `cancelled` | 破坏性动作不被静默放行；审批记录可审计；`approve: true` 的旧行为有明确开关 | 否（可与 V2 并行） |
| DSH-V5 | per-session MCP connector 能否保留？ | 对比 ACP 的 `session/new` `mcpServers` 与 SDK profile 的静态 MCP 配置；跑一个 connector 工具 | connector 工具可用；不能按会话挂载时，文档写清限制；不把 key 写进 profile | 是（决定 B 的产品完整性） |
| DSH-V6 | provider/model/key 如何映射？ | `initialize` 传 `provider`/`model`/`reasoningEffort`/`maxTokens`；测缺 key、坏路由、超时 | 错误可读；日志不出现 key；模型菜单能映射；失败不留下半初始化会话 | 是（决定 B 能否上线） |
| DSH-V7 | `session/resume` 恢复后 plan/question 状态是否还在？ | 重启桌面后 `session/resume`，检查历史、plan.json、未回答的问题 | 历史不重复；plan 与 questions 可继续；不复制 turn | 否（可后补） |
| DSH-V8 | 能否上游 `dsh-acp` 支持 elicitation？ | 读 `dsh-acp` 的服务注入；原型一个 `userQuestions` answerer，发 ACP `elicitation/create`；在 acp profile 挂 `tool-ask-user` | `ask_user_question` 在 `--profile acp` 下走通；`exit_plan_mode` 可用；automation 模式不回归 | 是（决定 D 是否优先于 B） |

### 6.2 Claude Code / Codex

| ID | 问题 | 方法 | 通过标准 | 阻塞 |
| --- | --- | --- | --- | --- |
| CC-V1 | Claude Code 的 plan 确认是 permission 还是 elicitation？ | 在 OpenFilm 里让 Claude 进入 plan mode，产出计划并确认；抓 ACP 帧 | 明确事件类型；拿到 plan 正文所在字段；决定用权限卡还是计划卡 | 是（决定现有 UI 是否够用） |
| CC-V2 | Codex 的 plan / collaboration 确认走哪条路径？ | 同上，用 Codex 的 plan/collaboration 模式 | 同 CC-V1 | 是 |
| CC-V3 | Claude 的多问题 / 自由输入 / 跳过在真实会话里是否正常？ | 让 Claude 问 2 个问题，其中一个需要自由输入；分别测选择、自由输入、跳过、关闭 | `formQuestions` 能解析；`formContent` 回填正确；跳过不挂起；关闭等于跳过 | 否（回归） |
| CC-V4 | Codex 的 `request_user_input` 同上 | 同上，检查 `_meta.codex.role === 'user_note'` | 同 CC-V3 | 否（回归） |
| CC-V5 | `approve: true` 是否会让计划确认被自动放行？ | 检查 Claude/Codex 的 agent 定义与 `allowOption` 行为；用破坏性计划验证 | 计划确认不被自动放行；如果被放行，改成显式确认 | 是（安全门） |
| CC-V6 | 计划正文是否在 assistant message 里？ | 抓一次完整计划回合，检查 message / permission params / elicitation params | 宿主能拿到计划正文；拿不到就由 `plan.json` 提供 | 否（决定计划卡内容来源） |

### 6.3 跨 harness

| ID | 问题 | 方法 | 通过标准 |
| --- | --- | --- | --- |
| X-V1 | headless 降级是否可用？ | 在没有 Studio 的临时项目里让 Agent 写 `plan.json` 并停住；用 `openfilm plan show/answer` 继续 | 不阻塞 stdin；计划可读；回答后能恢复 |
| X-V2 | `plan.json` 的 `questions/decisions` 是否能被 `plan check` 校验？ | 写坏 plan、缺 default、超过 3 个 blocking、baseRev 不一致 | 每种错误有可读信息；破坏性执行被拒绝 |
| X-V3 | 超时 / 取消 / 进程退出怎么收尾？ | 在提问卡出现时关闭窗口、杀死 harness、断网 | 不留下挂起的 pending；计划标记未确认；不执行破坏性 ops |
| X-V4 | 本地回调 / 适配器的安全边界 | 检查 token、端口、日志、profile | 不把 key 写进仓库；回调只绑定本机；超时自动失败 |

## 7. 对现有计划的影响

- **P3-5 确认门**：不再写“Studio 打开时走 `ask` 事件”。改成“宿主确认通道 + `plan.json` 降级”；`ask` 只指 `local-agents-ipc` 的 `question`，不是 `studio-process` 的 `ask`。
- **P3-7 计划卡技能文本**：补“计划本身用 `plan.json` + 确认卡，不要做成问题列表；没有提问通道就停住，不假装已确认”。
- **新增 P3-8**：统一 ACP 与 DSH SDK 的 question 形状，给 `TurnQuestionCard` 加 `detail` / `multi`，把答案写回 `decisions[]`。
- **新增 P3-9**：先做 §6 的 DSH 与 Claude/Codex 验证，再决定是否立项 DSH SDK 适配器。
- **SPEC-007 M3-5**：加一条更正说明，指向本文；保留原文，不删历史结论。

## 8. 开放问题

1. DSH 是不是 OpenFilm 的主 harness？如果是，D（上游 ACP）和 B（SDK 适配器）的优先级会反过来。
2. DSH 是否接受上游补丁？如果不接受，B 的成本再高也得做，或者接受 DSH 只能走 `plan.json` 降级。
3. 计划卡放在桌面聊天里，还是 Studio 工作台里？两者都能读 `plan.json`，但确认动作只能有一个入口。
4. 计划批准后，是否允许 Agent 在同一个回合继续执行，还是必须新开回合？这决定 `decisions[]` 的持久化时机。
5. 多用户 / 协作场景下的确认归属；本轮不做，但 schema 要留 `decidedBy`。

## 9. 证据清单

| 证据 | 位置 |
| --- | --- |
| OpenFilm 声明 form elicitation | `apps/desktop/src/agents.mjs:942` |
| OpenFilm 处理 `elicitation/create` | `apps/desktop/src/agents.mjs:1380` |
| 权限自动放行 | `apps/desktop/src/agents.mjs:1374-1378`、`:1170` |
| DSH 用 `--profile acp` | `apps/desktop/src/agents.mjs:101` |
| question 事件与回答 | `apps/desktop/src/local-agents-ipc.mjs:312`、`:488`；`apps/desktop/chat/src/lib/local-agent-run.ts:652`、`:1015` |
| 提问卡 | `apps/desktop/chat/src/components/TurnQuestionCard.tsx:109` |
| Pi 的 `ask` | `apps/desktop/src/pi-agent.mjs:369` |
| `studio-process` 的 `ask` 是反方向 | `apps/desktop/src/studio-process.mjs:82` |
| DSH ACP 是 automation-only | `@deepseek-ai/dsh-acp/lib/index.js:1011`；只桥接 `requestPermission` 在 `:1111` |
| DSH plan mode 需要 `userQuestions` | `@deepseek-ai/dsh-plan-mode/lib/index.js:264-265` |
| DSH SDK 的 `tool-ask-user` | `@deepseek-ai/dsh-sdk-app/cordis.patch.yml:77` |
| DSH SDK 的 user questions 协议 | `@deepseek-ai/dsh-sdk-jsonrpc-server/README.md` 的 “Native user questions” |
| `NO_PROVIDER` | `@deepseek-ai/dsh-user-questions/lib/index.js:706` |
| 本地实测 | 本文 §3.3；`dsh 0.2.2-rc.5`，第一次 SDK 探针成功；后续重试遇到模型服务网络超时，不是协议失败 |

## 10. 状态与下一步

- 本文状态：**待审**。它不直接改代码，也不登记新的 `R-xxx`；设计契约在 [SPEC-022](../specs/2026-12-02-harness-question-loop-design.zh-CN.md)。
- 评审通过后：
  1. 按 P3-9 做 DSH-V1…V8 与 CC-V1…V6，先出验证报告，再决定 DSH 路径。
  2. 如果验证支持 B，单独写 DSH SDK 适配器 spec / 分支；不要塞进 Phase 3 的实现任务。
  3. 如果验证支持 D，先在 DSH 侧提补丁；OpenFilm 只保留 ACP 客户端能力。
- 如果评审认为需要独立 spec，再登记新的 `R-xxx` 与 `SPEC-0xx`；本文保留为证据。
