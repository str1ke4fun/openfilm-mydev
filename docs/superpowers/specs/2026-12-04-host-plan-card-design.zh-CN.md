---
id: SPEC-023
type: spec
status: 待审
implementation: 已实现（M1–M2）
date: 2026-12-04
related: [SPEC-022, SPEC-014, RES-021, RES-023, R-503, R-511, R-515, R-525]
---

# 宿主侧计划卡与 `plan.json` 确认门设计

> 日期：2026-12-04
> 范围：桌面聊天里的计划卡、`.film/plan.json`、宿主侧批准/修改/拒绝、Agent 恢复。
> 关联契约：[SPEC-022](2026-12-02-harness-question-loop-design.zh-CN.md)；证据：[RES-021](../research/2026-12-02-harness-question-loop.zh-CN.md)、[RES-023](../research/2026-12-02-other-design-verification.zh-CN.md)。
> 编号说明：本文件用 `SPEC-023`。`SPEC-021` 在 dev 上已被「首启模型可见性」占用；模板库尚未定号，Phase 4 开始时再取下一个 `SPEC-xxx`。
> 不做什么：不改 ACP，不改 Claude/Codex/Pi 适配器，不做 DSH SDK 适配器，不做 harness plan mode，不在本轮把计划卡放进 Studio 工作台。

## 0. 结论

路线 B 的实现边界只有一句话：**计划是项目里的一个文件，计划卡是宿主对它的读模型和确认门；Agent 仍然通过文件工具写计划，宿主只负责展示、记录决定、发一条短消息恢复 Agent。**

具体决定：

1. **计划卡不依赖 harness 的 plan mode。** Claude 的 `ExitPlanMode`、Codex 的 plan review 都是 `session/request_permission`，不是 `elicitation/create`；OpenFilm 还会丢弃计划正文、强制 `bypassPermissions`、丢掉 `plan` / `collaboration_mode` 偏好。路线 A 只能当临时补丁，不能作为计划卡的主路径。
2. **`.film/plan.json` 是唯一事实源。** Claude、Codex、Pi、DSH `acp`、DSH `sdk`、headless 都读写同一个文件；有提问通道时，问题走 harness 原生通道；没有通道时，问题留在 `plan.json` 里由计划卡回答。
3. **批准是宿主写文件，不是 Agent 自己说“已批准”。** 只有 `decisions[]` 里 `via: "host"` 的计划决定才算数；Agent 自己写 `status: "approved"` 会被忽略并给出告警。
4. **批准计划不等于批准破坏性操作。** 批准只写 `plan.json` 并发一条恢复消息；之后的删除、静音、换 BGM、付费等仍走现有 dry-run / 确认门。
5. **v1 只做桌面聊天。** Studio 工作台是后续入口，不在本轮增加第二个确认入口。

## 1. 现象与证据

这一节只列会影响实现的已验证事实，完整验证过程见 [RES-023](../research/2026-12-02-other-design-verification.zh-CN.md)。

| 事实 | 证据 | 对本设计的影响 |
| --- | --- | --- |
| ACP 提问闭环已经可用 | `apps/desktop/src/agents.mjs:942` 声明 `elicitation.form`；`:1380-1385` 收 `elicitation/create`；`local-agents-ipc.mjs:312-318` 发 `{kind:'question'}`；`local-agent-run.ts:652` 收、`:1015` 回 | 原生提问通道保留；计划卡不重复实现 wire 协议 |
| Claude `AskUserQuestion` / Codex `request_user_input` / Pi `ask` 都走 elicitation | `claude-agent-acp` 的 `acp-agent.js`；`codex-acp/dist/index.js`；`pi-agent.mjs:369` | 0–3 个阻塞问题可以直接复用现有提问卡 |
| Claude 的计划确认是 permission，不是 elicitation | `claude-agent-acp/dist/permissions/presentation.js`：`ExitPlanMode` 的 `toolCall.title = "Approve Plan"`，计划正文在 `toolCall.content` / `rawInput.plan`，`_meta.permission.title = "Ready to code?"` | 路线 A 不能覆盖 DSH/headless，且语义不对 |
| Codex 的计划确认也是 permission | `codex-acp/dist/index.js`：`planImplementationPermissionRequest` 用 `session/request_permission`，`_meta.codex.kind = "plan_review"`，计划在 `rawInput.plan` | 同上 |
| 现有权限卡不显示计划正文 | `local-agent-run.ts:653-661` 只保留 `toolCall.title` 和 `options`；`AgentPermissionCard.tsx` 只渲染标题 | 路线 A 需要另改权限投影；路线 B 不受影响 |
| OpenFilm 强制全放行并丢弃计划偏好 | `local-agent-store.ts:329-339`：`claude: { mode: 'bypassPermissions' }`，`DROPPED_PREFS = new Set(['plan','collaboration_mode'])` | 不能依赖 plan mode；计划卡必须由宿主驱动 |
| DSH `acp` 没有提问通道，`sdk` 有 | `dsh --profile acp` 的 `--dump-config` 无 `tool-ask-user`；`dsh-acp` 只桥接 `session/request_permission`；`sdk` profile 有 `tool-ask-user` 与 `user-question/ask` | 一个计划卡覆盖两种 profile；无通道时问题留在 `plan.json` |
| `plan.json` / `openfilm plan` / 计划卡都还不存在 | `openfilm --help` 无 `plan`；`packages/openfilm/src` 无 `plan.mjs`；P3-1…P3-9 未勾选 | 本设计是新建模块，不是改现有实现 |
| 提问卡缺 `detail` 与多选 | `LocalAgentQuestion` 有 `multi` 字段但 `TurnQuestionCard` 只做单选；没有 `detail` | 计划卡先自带问题区；原生提问卡的 `detail` / `multi` 作为 M3 补强 |

结论：**路线 A 的四个前提——计划确认走 elicitation、权限卡能显示正文、OpenFilm 会进入 plan mode、所有 harness 都有同一事件——没有一个成立。** 路线 B 不依赖其中任何一个。

## 2. 目标与非目标

### 2.1 目标

- 任何 harness 的 Agent 都能在改片前写出一份可机读的计划，并让用户在桌面聊天里看到。
- 用户能在同一张卡上回答阻塞问题、批准、要求修改或拒绝。
- 批准后 Agent 能继续，且继续的依据是 `plan.json` 里的决定，不是聊天记录。
- 计划过期、无效、被改过时，批准按钮不可用，并说明原因。
- 没有提问通道时，Agent 明确停住，不静默执行。

### 2.2 非目标

- 不做开放式问卷；计划卡不是问题列表。
- 不做无人确认的自动成片。
- 不改 harness 的 plan mode，不要求用户先切模式。
- 不做 DSH SDK 适配器、MCP `ask_user` 桥、上游 DSH 补丁。
- 不做多用户协作的确认归属；`decidedBy` 预留，不填真实账号。
- 不做 Studio 工作台的第二个计划确认入口。
- 不做模板库（另立 SPEC 与需求；见 [edit-plan-template Phase 4](../plans/2026-12-02-edit-plan-template.zh-CN.md#8-phase-4模板库-v1p1先写-spec-021)）。

## 3. 术语

| 术语 | 含义 |
| --- | --- |
| `PlanFile` | `.film/plan.json` 的完整 JSON，schema 为 `openfilm.plan/0` |
| `PlanView` | 宿主读出来的只读视图：`plan` + 派生状态 + 校验问题 + 新鲜度 |
| 阻塞问题 | `questions[]` 里 `blocking: true` 的问题；未回答时计划不能批准 |
| 宿主决定 | `decisions[]` 里 `questionId: null`、`via: "host"` 的记录，`answer` 为 `approve` / `revise` / `reject` |
| 恢复消息 | 批准/修改/拒绝后，宿主通过现有聊天回合发给 Agent 的短消息 |
| 新鲜度 | 计划是否仍对应当前 `film.html` / 素材；由 `baseRev` 或 mtime 判断 |

## 4. 总体架构

```text
任意 harness 的 Agent
  │  文件工具写 .film/plan.json（草稿 / pending）
  ▼
桌面主进程
  ├─ PlanWatcher：轮询/监听 .film/plan.json
  ├─ openfilm/plan：解析、校验、派生状态、新鲜度
  └─ plan IPC：watch / read / answer / decide
  │  IPC 事件（PlanView）
  ▼
聊天渲染进程
  ├─ plan-store：按项目保存 PlanView
  ├─ PlanCard：问题、镜头、preserve、步骤、批准/修改/拒绝
  └─ 恢复：走现有发送路径，发一条短消息，生成新的 Agent 回合
  │
  ▼
Agent 读 .film/plan.json 的 decisions，继续执行
  └─ 破坏性操作仍走原有 dry-run / 确认门
```

关键点：

- **不新增 stdin 通道。** 批准/修改/拒绝都是普通 IPC 写文件。
- **不把计划塞进 ACP 事件。** PlanWatcher 直接读项目文件，因此 DSH `acp`、headless、Studio 之外的 Agent 都能用。
- **恢复走现有回合。** 复用 `runLocalAgentTurn` 的会话、流式事件、日志和中断处理；计划卡不自己维护一条 Agent 通道。
- **CLI 是同一份读模型的另一个入口。** `openfilm plan show/check/answer/approve` 与桌面读同一个文件、同一套校验。

## 5. 数据契约

### 5.1 位置

```text
<project>/.film/plan.json
```

- 项目根是最近的 `film.html` 所在文件夹（`packages/openfilm/src/shared.mjs` 的 `locate()` / `homeFor()`）。
- 不存在时视为“没有计划”，不是错误。
- 写入必须原子：使用 `packages/openfilm/studio/server/atomic.mjs` 的 `writeAtomic()`，避免 Windows 上读到半截文件。
- 计划文件属于工具目录 `.film`；`film` 技能要明确允许 Agent 读写它，其他 `.film` 文件仍不改。

### 5.2 `openfilm.plan/0`

```json
{
  "schema": "openfilm.plan/0",
  "revision": 3,
  "status": "pending",
  "createdAt": "2026-12-04T09:12:00.000Z",
  "updatedAt": "2026-12-04T09:20:31.000Z",
  "brief": {
    "goal": "把 3 分钟访谈剪成 45 秒预告",
    "kind": "trailer",
    "duration": 45,
    "ratio": "16:9",
    "audience": "发布会观众",
    "delivery": "online"
  },
  "shots": [
    {
      "id": "s1",
      "role": "primary",
      "source": "assets/interview.mp4",
      "range": [12.4, 18.9],
      "why": "主角第一次说出主题",
      "evidenceIds": ["a3"],
      "confidence": "exact"
    }
  ],
  "preserve": [
    {
      "clipId": "c2",
      "sourceRange": [0, 12.5],
      "track": "A1",
      "reason": "原声采访，不能静音"
    }
  ],
  "questions": [
    {
      "id": "q1",
      "header": "画幅",
      "question": "预告用横屏还是竖屏？",
      "options": [
        { "label": "16:9", "description": "发布会大屏" },
        { "label": "9:16", "description": "手机信息流" }
      ],
      "default": "16:9",
      "blocking": true,
      "multi": false,
      "detail": null
    }
  ],
  "decisions": [
    {
      "id": "d1",
      "questionId": "q1",
      "answer": "16:9",
      "via": "host",
      "at": "2026-12-04T09:21:02.000Z"
    }
  ],
  "steps": [
    {
      "id": "p1",
      "op": "trim",
      "target": "c2",
      "why": "只保留主题句",
      "destructive": true
    }
  ],
  "baseRev": "sha256:5f0c…"
}
```

### 5.3 字段与校验

| 字段 | 类型 | 必填 | 规则 |
| --- | --- | --- | --- |
| `schema` | string | 是 | 必须是 `openfilm.plan/0` |
| `revision` | integer | 是 | `>= 0`；每次宿主或 Agent 写入 +1 |
| `status` | string | 是 | `draft` / `pending` / `approved` / `rejected` / `expired`；只作提示，宿主以派生状态为准 |
| `createdAt` / `updatedAt` | ISO string | 是 | 可解析的时间 |
| `brief.goal` | string | 是 | 非空；一句话说明这次要做什么 |
| `brief.kind` | string | 否 | 例如 `trailer` / `recut` / `montage` |
| `brief.duration` | number | 否 | 秒，`> 0` |
| `brief.ratio` | string | 否 | `16:9` / `9:16` / `1:1` 等 |
| `brief.audience` / `brief.delivery` | string | 否 | 展示用 |
| `shots[]` | array | 否 | 每项 `id` 唯一；`source` 必须是项目内相对路径；`range` 为 `[t0,t1]`，`0 <= t0 < t1`；`confidence` 为 `exact` / `partial` / `guess` |
| `preserve[]` | array | 否 | `clipId` 对应 `film.html` 里的 clip `id`；`sourceRange` 同上；`track` / `reason` 为字符串 |
| `questions[]` | array | 否 | `id` 唯一；`options` 每项有 `label`；`blocking: true` 最多 3 个；`multi` 为布尔；`detail` 为可选长文本 |
| `decisions[]` | array | 否 | `questionId` 必须存在于 `questions`，或为 `null` 表示计划决定；`via` 为 `option` / `text` / `host` / `skipped` / `timeout`；`at` 为 ISO 时间 |
| `steps[]` | array | 否 | 每项 `op` / `target` / `why`；`destructive` 为布尔 |
| `baseRev` | string | 否 | `sha256:` 前缀；有则精确比较，无则用 mtime 兜底 |

校验分两级：

- **错误（`error`）**：`schema` 不对、JSON 坏了、必填字段缺失或类型错、`blocking` 超过 3 个、`source` 越出项目、`range` 非法、`clipId` 在片子中不存在、`questionId` 指向不存在的问题。出错时计划卡只读，批准/修改/拒绝按钮全部禁用。
- **告警（`warning`）**：未知字段、`status` 与派生状态不一致、`baseRev` 缺失、`options` 为空、`steps` 为空、镜头素材不存在。告警不阻断，但显示在卡片折叠区。

未知字段保留并告警，方便后续 schema 演进；校验器不回写、不删除。

### 5.4 决定与状态派生

`decisions[]` 同时承载问题回答和计划决定：

- 问题回答：`questionId` 非空，`answer` 是选项 label 或自由文本。
- 计划决定：`questionId: null`，`answer` 为 `approve` / `revise` / `reject`，`via` 必须是 `host`。

状态不是直接读 `status`，而是按以下顺序派生：

```text
invalid          校验有 error
approved         最新一条 host 计划决定是 approve
rejected         最新一条 host 计划决定是 revise / reject
draft            plan.status === 'draft'（Agent 还在写）
expired          没有 host 决定，且新鲜度检查失败
question_pending 没有 host 决定，且仍有 blocking 问题没有回答
pending          其余情况（计划完成，等待批准）
absent           plan.json 不存在
```

`status` 字段只用于 Agent 表达“我还在写”或“我写完了”；**Agent 写 `status: "approved"` 不会让卡片变成已批准**。没有 `via: "host"` 的计划决定时，派生状态最高到 `pending`，并给 `approval-not-host` 告警。

`draft` 优先于 `expired` / `question_pending`：Agent 还在写计划时，不提前弹问题，也不要求计划已经对应当前片子。`expired` 只用于还没有 host 决定的状态；一旦用户批准或拒绝，决定按当时状态保留，不再被后续 `film.html` 变化改写成过期。问题回答里 `via: "timeout"` 不算已回答，`via: "skipped"` 算已回答（Agent 按默认值继续）。

### 5.5 新鲜度与 `baseRev`

`baseRev` 由宿主或 CLI 计算，不由 Agent 编造。定义：

```text
filmRevision(project) = "sha256:" + sha256(
  "film.html\0" + bytes(film.html) + "\0" +
  "assets.json\0" + (bytes(.film/assets.json) 或空) + "\0" +
  对 plan.shots[*].source 去重排序后，每项：
    "media\0" + 相对路径 + "\0" + size + "\0" + mtimeMs + "\n"
)
```

`preserve[]` 不单独列 `source`：它引用的是 `film.html` 里已有的 clip，`film.html` 的字节和 assets 清单已经覆盖了这一层；要判断被保留片段引用素材的变化，走 `film.html` 的哈希。

判断顺序：

1. `plan.baseRev` 存在：与当前 `filmRevision(project)` 比较；不等即 `expired`。
2. `plan.baseRev` 不存在：比较 `film.html`、`.film/assets.json`、计划引用素材的 mtime；任意一个晚于 `plan.updatedAt` 超过 2 秒即 `expired`。
3. 两者都无法判断（例如 `film.html` 不存在）：给 `freshness-unknown` 告警，不阻断只读，但禁用批准。

`baseRev` 缺失是允许的；`plan check` 会提示“未盖时间戳，建议重新提交”，但不会自动写文件。宿主批准时如果 `baseRev` 缺失且 mtime 检查通过，可以批准，并在决定里记录 `baseRevAtApproval`，便于事后追溯。

### 5.6 并发与版本

- 所有写入（Agent 写、宿主回答、宿主决定、CLI 写）都必须：
  1. 读取当前 `revision`；
  2. 要求调用方给出 `expectedRevision`；
  3. 不匹配时返回 `plan-changed`，不写入；
  4. 匹配时 `revision + 1`、更新 `updatedAt`、`writeAtomic()`。
- Agent 不一定会用 CLI 写，可能直接覆盖文件；宿主侧因此以 `revision` + `updatedAt` + 文件内容哈希做变更检测，不假设 Agent 遵守并发协议。
- 同一项目多个窗口：每个窗口订阅同一个 `PlanView`；谁先写谁成功，后写者收到 `plan-changed` 并刷新。

## 6. 模块设计

### 6.1 `packages/openfilm/src/plan.mjs`（新）

纯 Node、无新依赖，和 `manifest.mjs` / `breakdown-cli.mjs` 同级。导出：

| 导出 | 作用 |
| --- | --- |
| `PLAN_SCHEMA = 'openfilm.plan/0'` | schema 常量 |
| `planPath(project)` | `<project>/.film/plan.json` |
| `readPlan(project)` | 读文件；返回 `{ plan, error, bytes }`，坏 JSON 不抛 |
| `validatePlan(plan, { project })` | 返回 `{ errors, warnings }`，每条 `{ code, path, message }` |
| `deriveStatus(plan, { project, freshness })` | 按 §5.4 派生 |
| `filmRevision(project, plan)` | 按 §5.5 计算 |
| `planFreshness(project, plan)` | 返回 `{ stale, reason, changed[] }` |
| `planView(project)` | 组合读取、校验、新鲜度、派生状态，返回 `PlanView` |
| `writePlan(project, plan, { expectedRevision })` | 原子写；返回新 `PlanView` 或 `plan-changed` |
| `answerQuestion(project, { questionId, answer, expectedRevision })` | 追加问题决定；校验问题存在、未回答，派生状态是 `question_pending` / `pending` |
| `decidePlan(project, { action, note, expectedRevision, decidedBy })` | 追加 host 计划决定；校验 blocking、新鲜度、`action`，且派生状态是 `pending` |
| `formatPlan(view)` | CLI 的人类可读输出 |
| `planCommand(args, { run })` | `openfilm plan` 子命令入口 |

`PlanView` 形状：

```ts
interface PlanView {
  project: string;
  plan: PlanFile | null;
  status: 'absent' | 'invalid' | 'draft' | 'question_pending'
        | 'pending' | 'approved' | 'rejected' | 'expired';
  revision: number | null;
  problems: Array<{ level: 'error' | 'warning'; code: string; path?: string; message: string }>;
  freshness: { stale: boolean; reason?: string; changed: string[]; baseRev: string | null };
  updatedAt: string | null;
  planHash: string | null;
}
```

`planHash` 是文件字节的 sha256 前缀，用于宿主判断“内容真的变了”，避免 mtime 抖动触发重渲染。

### 6.2 `openfilm plan` CLI（`packages/openfilm/bin/openfilm.mjs`）

新增命令面，加入 `OWN`、`USAGE`、`COMMAND_HELP`：

```text
openfilm plan show   [project] [--json]
openfilm plan check  [project] [--json] [--coverage]
openfilm plan answer <questionId> <value> [project] [--multi a,b] [--json]
openfilm plan approve [project] [--note "..."] [--json]
openfilm plan reject  [project] [--reason "..."] [--revise] [--json]
```

行为：

| 命令 | 读/写 | 退出码 |
| --- | --- | --- |
| `show` | 只读；`plan.json` 不存在时输出 `no plan`，退出 0 | 0 读到；1 坏文件 |
| `check` | 只读；输出 error/warning、新鲜度；`--coverage` 在 M3 加，M1 传该参数返回 `coverage not implemented` | 0 无 error；1 有 error 或过期；2 用法错 |
| `answer` | 写 `decisions[]`；问题不存在或已回答时报错 | 0 写成功；1 校验失败；2 用法错 |
| `approve` | 写 host 计划决定；要求无 blocking、未过期、无 error | 0 写成功；1 被拒绝；2 用法错 |
| `reject` | 写 host 计划决定；`--revise` 表示要求修改 | 同上 |

`--json` 输出 `PlanView` 加 `ok`。CLI 不阻塞 stdin；没有交互式问卷。`plan init` 暂不做，理由见 §13。

`packages/openfilm/package.json` 增加：

```json
"./plan": "./src/plan.mjs"
```

桌面主进程用 `import { planView, decidePlan, answerQuestion } from 'openfilm/plan'`。

### 6.3 桌面主进程：`apps/desktop/src/plan-watch.mjs`（新）

职责：只做“读项目文件并推事件”，不碰 ACP。

```ts
createPlanWatcher(project, send): {
  start(): Promise<PlanView>;
  stop(): void;
  refresh(): Promise<PlanView>;
}
```

实现要点：

- 监听 `.film` 目录（不存在时监听项目根，等 `.film` 出现后切换）；`fs.watch` 不可用或事件丢失时，用 750 ms 轮询兜底。
- 每次读到新内容，比较 `planHash`：没变不发事件；变了发 `{ project, view }`。
- 坏 JSON、权限错误、项目被删都变成 `PlanView.status = 'invalid'` 或 `'absent'`，不让 watcher 崩溃。
- 事件优先级：`plan` 事件只更新计划卡，不干扰 `permission` / `question` 事件。
- 停止时关闭 watcher、清定时器；项目关闭、窗口销毁、应用退出都要 stop。

### 6.4 桌面主进程：`apps/desktop/src/plan-ipc.mjs`（新）

注册 `desktop:plan:*`，由 `main.mjs` 在 `registerLocalAgentIpc` 旁边调用：

```ts
registerPlanIpc(ipcMain, {
  trusted: fromPage,
  isAgentWorking: (project) => localAgents?.isWorking(project) ?? false,
  log,
});
```

| IPC | 入参 | 出参 |
| --- | --- | --- |
| `desktop:plan:watch` | `{ project }` | `{ ok, view }`；开始/复用 watcher |
| `desktop:plan:unwatch` | `{ project }` | `{ ok }`；引用计数减一 |
| `desktop:plan:read` | `{ project }` | `{ ok, view }` |
| `desktop:plan:answer` | `{ project, questionId, answer, expectedRevision }` | `{ ok, view }` 或 `{ ok:false, code }` |
| `desktop:plan:decide` | `{ project, action, note?, expectedRevision }` | `{ ok, view }` 或 `{ ok:false, code }` |
| 事件 | `desktop:plan:event` | `{ project, view }` |

安全与边界：

- 只接受 `trusted(event.senderFrame)` 的调用，和现有 IPC 一致。
- `project` 必须是项目根：`resolve(locate(project).root) === resolve(project)`，且 `film.html` 存在；不接受任意路径。
- `answer` / `decide` 前检查 `isAgentWorking(project)`：Agent 还在跑时返回 `{ ok:false, code:'agent-busy' }`，避免批准和 Agent 写入互相覆盖。
- 错误码统一：`no-plan`、`plan-invalid`、`plan-stale`、`plan-changed`、`agent-busy`、`no-question`、`blocking-questions`。
- 主进程不发送恢复消息；它只写决定，恢复由渲染进程走现有回合路径。

`registerLocalAgentIpc` 增加一个返回值：

```ts
isWorking: (project) => boolean
```

按 `entry.cwd` 是否在项目内、`entry.running > 0` 或 `entry.turn` 未完成判断。

### 6.5 preload 与渲染进程桥

`apps/desktop/src/preload.cjs` 增加：

```js
plan: {
  watch: (project) => invoke('desktop:plan:watch')({ project }),
  unwatch: (project) => invoke('desktop:plan:unwatch')({ project }),
  read: (project) => invoke('desktop:plan:read')({ project }),
  answer: (project, questionId, answer, expectedRevision) =>
    invoke('desktop:plan:answer')({ project, questionId, answer, expectedRevision }),
  decide: (project, action, note, expectedRevision) =>
    invoke('desktop:plan:decide')({ project, action, note, expectedRevision }),
  onEvent: on('desktop:plan:event'),
},
```

`apps/desktop/chat/src/lib/desktop-bridge.ts` 增加 `PlanView`、`PlanFile`、`PlanProblem`、`PlanDecision` 类型，以及：

```ts
interface DesktopBridge {
  plan: {
    watch(project: string): Promise<{ ok: boolean; view: PlanView }>;
    unwatch(project: string): Promise<{ ok: boolean }>;
    read(project: string): Promise<{ ok: boolean; view: PlanView }>;
    answer(project: string, questionId: string, answer: string | string[], expectedRevision: number): Promise<PlanResult>;
    decide(project: string, action: 'approve' | 'revise' | 'reject', note: string | null, expectedRevision: number): Promise<PlanResult>;
    onEvent(fn: (event: { project: string; view: PlanView }) => void): () => void;
  };
}
```

类型与 `openfilm/plan` 共用一份定义：`plan.mjs` 旁边放 `plan.d.mts`，渲染进程 `import type { PlanView } from 'openfilm/plan'`。不要在两个地方手写两份 schema。

### 6.6 渲染进程：`apps/desktop/chat/src/lib/plan-store.ts`（新）

- 按 `project` 保存 `{ view, loading, error }`，外部 store 模式，和 `local-agent-run` 的 turn store 相同。
- 项目打开时 `plan.watch(project)`，关闭时 `unwatch`；`useProjectPlan(project)` 首次读取 `plan.read`，之后只收事件。
- 收到 `plan-changed` 时刷新，不弹错误；只有 `status: 'invalid'` 且用户点了“查看问题”才展开错误。
- 同一项目多个聊天窗口共享一个 store 实例；`planHash` 不变不重渲染。

### 6.7 渲染进程：`apps/desktop/chat/src/components/PlanCard.tsx`（新）

放在 composer 上方，和 `LocalAgentQuestionCard` / `AgentPermissionCard` 同一个卡片槽。优先级：

```text
permission > question > plan
```

理由：权限/提问是当前回合正在阻塞的事件；计划卡是项目级、可以稍后处理。计划卡在其它卡片存在时折叠成一行“计划等待确认”，不抢焦点。

卡片结构：

```text
┌ 计划 · 把 3 分钟访谈剪成 45 秒预告        [待确认] ┐
│ 45s · 16:9 · trailer                              │
│                                                   │
│ 镜头 (3)                                          │
│  s1  assets/interview.mp4 12.4–18.9  exact        │
│      主角第一次说出主题                            │
│  ...                                              │
│                                                   │
│ 保留                                              │
│  c2  原声采访 0–12.5  A1                          │
│                                                   │
│ 需要你决定 (1)                                    │
│  画幅： ( ) 16:9  ( ) 9:16      [回答]            │
│                                                   │
│ 步骤 (2)   p1 trim c2 · 破坏性                    │
│                                                   │
│ ⚠ 计划基于 09:20 的片子；film.html 之后变过       │
│                                                   │
│ [批准并继续]  [要求修改]  [拒绝]                  │
└───────────────────────────────────────────────────┘
```

交互规则：

- **批准并继续**：仅当 `status === 'pending'`、无 error、无未回答 blocking、未过期时可用。点击后二次确认？不需要；按钮文案已经明确，且不执行破坏性操作。
- **继续执行**：只出现在 `status === 'approved'` 但恢复消息没有发出去（会话启动失败、窗口关闭）时；重发同一条恢复消息，不再写决定。
- **要求修改**：展开一个文本框，必填理由；写入 `revise` 决定，然后发恢复消息。
- **拒绝**：写入 `reject` 决定；不恢复 Agent，卡片变成“已拒绝”，可折叠。
- **问题回答**：单选用 radio/选项按钮，多选用 checkbox，自由输入用输入框；回答后立即写 `decisions[]`，但**不自动批准**。用户仍需点批准。
- **长计划**：正文区 `max-height: 40vh` 滚动；镜头/步骤超过 8 条时默认折叠，显示计数。
- **过期**：卡片顶部黄色提示，列出变化的文件；批准/回答禁用；提供“重新读取”按钮；不自动 rebase。
- **无效**：红色提示，显示前 5 条 error；批准/回答禁用；提供“查看原始 JSON”链接（打开 `.film/plan.json`）。
- **无障碍**：`role="dialog"`，标题 `aria-labelledby`，状态变化 `aria-live="polite"`；数字键只用于问题选项，不用于批准。
- **i18n**：文案键 `plan.*`，中文/英文各一份；不把计划内容翻译，计划本身是 Agent 写的。

### 6.8 批准后的恢复：`apps/desktop/chat/src/lib/plan-actions.ts`（新）

```ts
answerPlan(project, questionId, answer): Promise<void>
decidePlan(project, action, note): Promise<void>
```

`decidePlan` 流程：

1. 调 `bridge.plan.decide(project, action, note, view.revision)`。
2. 失败：按错误码提示（`plan-changed` 刷新卡片；`agent-busy` 提示等当前回合结束；`plan-stale` 显示过期）。
3. 成功：用恢复提示词走**现有发送路径**（`runLocalAgentTurn` / composer 的发送函数），新增一个 `origin: 'plan'` 选项：
   - 仍然创建正常的 `LocalAgentTurn`，流式事件、日志、中断、恢复都复用；
   - 聊天记录里显示一条 notice 行（“计划已批准，Agent 继续”），不显示成用户自己说的话；
   - `meta` 带 `{ planRevision, planAction }`，便于日志排查。
4. 恢复消息的模板（英文，Agent 按用户语言回复）：

```text
approve:
The person approved plan revision {{revision}} in .film/plan.json.
Read its plan decisions and continue with the approved plan.
Do not change what the plan says to preserve. Destructive edits still need their own dry-run and confirmation.

revise:
The person asked for changes to plan revision {{revision}}: {{note}}
Revise .film/plan.json and stop again for approval. Do not edit the film yet.

reject:
The person rejected plan revision {{revision}}: {{note}}
Do not edit the film. Wait for a new brief.
```

恢复消息是用户可见动作的延续，不是秘密通道；用户能在聊天里看到这条 notice 和后续回复。

### 6.9 Agent 侧：`packages/openfilm/manual/film/SKILL.md`

在 `film` 技能里新增一节“Before changing the cut: the plan”，内容要点：

- 什么时候必须写计划：改变叙事顺序、删除/静音已有片段、换 BGM、批量改动、超过一个镜头的新剪辑；单镜头微调不需要。
- 计划写到哪里：`.film/plan.json`，schema 为 `openfilm.plan/0`；`film` 技能明确允许写这个文件。
- 先写 `brief` / `shots` / `preserve` / `steps`，再决定问不问问题。
- 只问 0–3 个会改变剪法的问题；给选项和默认值；不要做成开放式问卷。
- 有提问通道：用 harness 原生提问；拿到答案后写进 `decisions[]`。
- 没有提问通道：把问题留在 `questions[]`，`blocking: true`，把 `status` 设为 `pending`，回复“计划已写好，等你确认”，然后**结束回合**，不要继续改片。
- 不要自己写 `status: "approved"` 或 `via: "host"` 的决定；批准只能由宿主或用户做。
- 批准后读 `decisions[]`，按计划执行；破坏性操作仍走 dry-run。

### 6.10 与现有提问通道的关系

| 场景 | 问题走哪 | 答案谁写 | 计划卡显示什么 |
| --- | --- | --- | --- |
| Claude / Codex / Pi，有 elicitation | 现有 `TurnQuestionCard` / `LocalAgentQuestionCard` | Agent 收到答案后写 `decisions[]` | 计划摘要 + 已记录的决定；未回答的 blocking 仍显示 |
| DSH SDK，有 `user-question/ask` | 同一套 `onQuestion`（适配器未来实现） | 同上 | 同上 |
| DSH `acp` / headless，无通道 | `plan.json` 的 `questions[]` | 宿主 `answerPlan` 写 `decisions[]` | 卡片内直接回答 |
| 没有计划、只是临时提问 | 现有提问卡 | 现有路径 | 不显示计划卡 |

计划卡不重复渲染正在显示的提问卡：如果 `localTurn.state.question` 非空，计划卡只显示摘要和“有 1 个问题正在提问卡上”。

## 7. 状态机

| 状态 | 谁写 | 用户看到 | 允许动作 | 下一步 |
| --- | --- | --- | --- | --- |
| `absent` | — | 不显示 | — | Agent 写文件 |
| `draft` | Agent | “计划生成中”折叠条，可展开 | 只读 | Agent 改 `status: pending` |
| `question_pending` | 派生 | 问题区展开 | 回答；不批准 | 回答完变 `pending` |
| `pending` | Agent / 派生 | 完整计划 + 批准按钮 | 批准 / 修改 / 拒绝 | 写 host 决定 |
| `approved` | 宿主 | “已批准”+ 决定时间 | 只读；未恢复时显示“继续执行” | Agent 继续 |
| `rejected` | 宿主 | “已拒绝/需修改”+ 理由 | 只读；可要求重新生成 | Agent 重写，`revision + 1` |
| `expired` | 派生 | 过期提示 + 变化文件 | 只读；可重新读取 | Agent 重写计划 |
| `invalid` | 派生 | 错误列表 | 只读；打开原始 JSON | Agent 修文件 |

转换规则：

- `absent → draft/pending`：Agent 写入；宿主收到事件。
- `draft → pending`：Agent 把 `status` 改为 `pending`；如果 Agent 忘了改，但计划有 `brief.goal` 且没有 blocking 未答，宿主仍可按 `pending` 展示，并给 `status-not-pending` 告警。
- `pending → question_pending`：有 blocking 问题没有对应 decision。
- `question_pending → pending`：所有 blocking 问题都有 decision。
- `pending → approved/rejected`：只由 host 决定触发。
- `draft` / `question_pending` / `pending` → `expired`：新鲜度失败；已有 host 决定不撤销，批准按钮禁用。
- 任意 → `invalid`：校验 error；不自动修复。

## 8. 失败恢复

| 失败 | 行为 | 恢复 |
| --- | --- | --- |
| `plan.json` 坏 JSON | 卡片显示 invalid；不删文件 | Agent 或用户修文件；watcher 自动重读 |
| 计划在用户阅读时被改 | `revision`/`planHash` 变化；卡片刷新；点击批准返回 `plan-changed` | 重新阅读后再决定 |
| 计划过期 | 批准/回答禁用；列出 `film.html` / 素材变化 | Agent 重写计划；不自动 rebase |
| Agent 还在工作 | `decide` / `answer` 返回 `agent-busy`；按钮禁用 | 等当前回合结束 |
| 回合已结束、会话已关 | 恢复消息走现有发送路径；没有会话时新建/恢复会话 | 复用 `runLocalAgentTurn` 的 resume 逻辑 |
| 恢复消息发送失败 | notice 行显示错误；`plan.json` 仍是 approved | 用户可重试“继续”；不重复写决定 |
| 多窗口同时批准 | 第一个成功；第二个 `plan-changed` | 刷新后看到已批准，不再显示按钮 |
| 项目被删/移走 | watcher 报 absent；卡片消失 | 重新打开项目 |
| watcher 失败 | 计划仍可用 CLI 读写；聊天不显示卡片 | 重启应用；不阻断 Agent |
| Agent 自写 approved | 派生状态仍是 pending；`approval-not-host` 告警 | 用户正常批准 |
| 用户关闭窗口 | 文件保留；下次打开重新读 | 不自动恢复 Agent |
| 提问卡与计划卡同时存在 | 提问卡优先；计划卡折叠 | 回答后计划卡展开 |

## 9. 兼容与回滚

- **不改 ACP**：`CLIENT_CAPABILITIES`、`formQuestions`、`formContent`、`onPermission`、`onQuestion` 都不动；路线 B 是旁路。
- **旧项目不受影响**：没有 `.film/plan.json` 就没有卡片；`openfilm plan show` 输出 `no plan`。
- **旧计划**：`schema` 不认识时 `invalid`，不猜测迁移；未来 `openfilm.plan/1` 在 `plan.mjs` 里加迁移函数。
- **DSH `acp`**：没有提问通道也能用；问题在计划卡里回答。
- **headless**：CLI 与桌面读同一份文件；没有桌面时用 `plan show/check/answer/approve`。
- **回滚**：移除 `main.mjs` 的 `registerPlanIpc` 和渲染进程的 `PlanCard` 即可；`plan.json` 留在项目里，不影响 Agent 运行。也可以用 `OPENFILM_PLAN_CARD=0` 关闭 watcher。
- **无新依赖**：只增加文件、IPC、组件和 CLI；不引入 watcher 库。

## 10. 测试与验收

### 10.1 单元测试

| 文件 | 用例 |
| --- | --- |
| `packages/openfilm/src/plan.test.mjs` | schema 必填/类型；blocking > 3；重复 id；`source` 越界；`range` 非法；`clipId` 不存在；坏 JSON；未知字段告警；`status` 与派生不一致；Agent 自写 approved 被忽略 |
| 同上 | `decidePlan`：approve 需要无 blocking、未过期、无 error、派生状态为 `pending`；`revision` 冲突；`answerQuestion` 重复回答；`revision + 1` 与 `updatedAt`（`agent-busy` 在 IPC 层测试） |
| 同上 | `filmRevision`：同样的 film.html 稳定；film.html 变、assets.json 变、素材 mtime 变各自触发 stale；`baseRev` 缺失时 mtime 兜底；mtime 容差 2 秒 |
| `packages/openfilm/src/plan-cli.test.mjs` | 五个子命令的 stdout/`--json`/退出码；空项目；坏计划；过期计划；`--multi`；`approve` 被 blocking 拒绝 |
| `apps/desktop/src/plan-watch.test.mjs` | 文件创建/修改/删除；坏 JSON；hash 不变不重复发；stop 后不再发；`.film` 后创建 |
| `apps/desktop/src/plan-ipc.test.mjs` | 非项目路径拒绝；未 watch 的 read；decide 的 revision 冲突；`isAgentWorking` 为真时拒绝；事件只发给订阅的 sender |
| `apps/desktop/src/local-agent-store.test.mjs`（扩展） | `isWorking(project)` 只统计该项目；项目路径边界（子目录不算另一个项目） |

### 10.2 组件与手工冒烟

组件层没有现成的 React 测试基建时，至少用手工清单；有基建则加 `PlanCard` 的渲染测试：

- [ ] `pending`：完整计划、批准可用。
- [ ] `question_pending`：blocking 问题未答，批准禁用；回答后启用。
- [ ] `expired`：批准禁用，变化文件列出。
- [ ] `invalid`：错误列表，批准禁用。
- [ ] `draft`：折叠条，只读。
- [ ] 长计划滚动、折叠、窄屏不横向溢出。
- [ ] 批准后 notice 行出现，Agent 新回合开始。
- [ ] 修改/拒绝后不启动执行回合。
- [ ] 提问卡与计划卡同时存在时优先级正确。

### 10.3 端到端

- [ ] Claude Code：写计划 → 停住 → 卡片出现 → 批准 → 继续；破坏性操作仍弹权限/确认。
- [ ] Codex：同上；确认计划确认事件不参与本流程。
- [ ] Pi：同上。
- [ ] DSH `acp`：无提问卡；计划卡回答问题；批准后恢复。
- [ ] headless：`openfilm plan check` / `answer` / `approve`；不阻塞 stdin。
- [ ] 计划过期：改 `film.html` 后批准被拒。
- [ ] 计划被 Agent 改写：批准返回 `plan-changed`，刷新后可批准新版本。
- [ ] 关闭窗口再打开：计划仍在，卡片恢复。
- [ ] 两个窗口同时批准：只有一个成功。
- [ ] 杀 harness：计划保留，恢复消息可重试。
- [ ] `OPENFILM_PLAN_CARD=0`：无卡片，CLI 仍可读写。

### 10.4 命令

```bash
node --test packages/openfilm/src/plan.test.mjs
node --test packages/openfilm/src/plan-cli.test.mjs
node --test apps/desktop/src/plan-watch.test.mjs
node --test apps/desktop/src/plan-ipc.test.mjs
node --test apps/desktop/src/local-agent-store.test.mjs
node --test apps/desktop/src/agents.test.mjs
pnpm typecheck
pnpm check:docs
```

## 11. 实施里程碑

| 里程碑 | 内容 | 落点 | 完成标准 |
| --- | --- | --- | --- |
| **M1 核心与 CLI** | schema、读取、校验、派生状态、新鲜度、五个子命令、导出 `openfilm/plan` | `packages/openfilm/src/plan.mjs`、`plan.test.mjs`、`plan-cli.test.mjs`、`bin/openfilm.mjs`、`package.json` | CLI 能对 fixture 完成 show/check/answer/approve/reject；单测全绿 |
| **M2 计划卡** | watcher、IPC、preload、bridge 类型、plan-store、PlanCard、App 接线、恢复消息 | `apps/desktop/src/plan-watch.mjs`、`plan-ipc.mjs`、`main.mjs`、`preload.cjs`、`chat/src/lib/plan-store.ts`、`plan-actions.ts`、`chat/src/components/PlanCard.tsx`、`App.tsx`、i18n | Claude 写计划→卡片→批准→继续跑通；无计划项目无变化 |
| **M3 问题与检查** | 无通道问题回答、多选、`detail` 折叠、`plan check --coverage`、`TurnQuestionCard` 的 `multi` / `detail` | `plan.mjs`、`TurnQuestionCard.tsx`、`desktop-bridge.ts`、`local-agent-run.ts` | DSH `acp` 下计划卡回答问题并批准；多选答案正确回传 |
| **M4 技能与收口** | `film` 技能“先提案后确认”、文档、手工矩阵、回归 | `packages/openfilm/manual/film/SKILL.md`、本文档、测试记录 | Agent 在无通道时停住；四类 harness 冒烟通过 |

依赖：M2 依赖 M1 的 `PlanView`；M3 依赖 M2 的卡片；M4 最后做，避免技能先于能力上线。

## 12. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Agent 不按技能写计划 | 卡片不出现，回到旧行为 | 技能明确“改剪法前必须写”；计划卡缺失不阻断工作；后续可在执行破坏性 op 时检查 `plan.json` |
| Agent 自写 approved | 用户误以为已批准 | 只认 `via: "host"`；派生状态与告警 |
| Agent 在批准后继续写 plan | 决定被覆盖 | 恢复消息要求读决定；写入需 `revision`；宿主读回并告警 |
| 计划太长 | 卡片挡住聊天 | 折叠、40vh 滚动、只显示摘要 |
| 文件监听在 Windows 上丢事件 | 卡片不更新 | 750ms 轮询兜底；手动刷新按钮 |
| 多窗口竞争 | 重复批准 | revision 检查；后写者 `plan-changed` |
| 计划与原生提问重复 | 用户看到两套问题 | 提问卡优先；计划卡只显示未在提问卡上的问题 |
| 计划批准被误解为 ops 批准 | 破坏性操作被放行 | 文案与技能都写明；执行仍走 dry-run/确认门 |

## 13. 开放问题

| 问题 | 当前决定 | 何时再定 |
| --- | --- | --- |
| 计划卡放桌面聊天还是 Studio 工作台？ | v1 只放桌面聊天；Studio 只读 `plan.json` | Studio 工作台改版时 |
| 批准后同回合继续还是新回合？ | Agent 必须先结束回合；批准后新回合。Agent 还在跑时不允许批准 | M2 冒烟后确认 |
| `plan init` 要不要从 snapshot 播种？ | v1 不做；Agent 直接写文件。`plan init` 需要 `snapshot` 模块，另立任务 | M3 之后 |
| 是否支持 DSH `exit_plan_mode`？ | 不做；DSH SDK 适配器单独立项 | DSH 成为主 harness 时 |
| 多用户确认归属 | 不做；`decidedBy` 预留 `person` / `host` | 协作版本 |
| 计划是否自动过期删除？ | 不删除；只标记 `expired` | 需要清理策略时 |
| 是否需要计划 diff / coverage？ | `plan check --coverage` 作为 M3 只读检查，不做自动 diff | M3 |

## 14. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-12-04 | 初稿 | 把路线 B 落成可实现的宿主侧计划卡设计：`plan.json`、watcher、IPC、卡片、恢复消息、测试与里程碑 |
| 2026-12-10 | 重编号为 SPEC-023，登记 R-525 | dev 上 SPEC-020/022 已被占用；本文件的 `openfilm.plan/0` 计划形状取代 [RES-016](../research/2026-11-25-workspace-intake-and-plan-confirmation.zh-CN.md) §6 的 `openfilm.plan/1` + `approval{}`，RES-016 正文不改 |
