---
id: RES-016
type: research
status: 调研中
date: 2026-11-25
related: [SPEC-005, SPEC-007, SPEC-014, R-503, R-514, R-515, RES-015]
---

# 新工作区的接手与剪辑计划确认：先问，还是先干

> 日期：2026-11-25
> 调研问题：当 LLM 接手一个新工作区时，应不应该先找用户确认剪辑计划，而不是直接开始大量工具调用？`project_wingman` 的最新一次“完全重建”里，用户看到的是大量工具调用、没有可见的中间计划、没有询问；这是模型问题，还是工作流问题？
> 证据等级：【实测】来自 `project_wingman` 的本次 turn 文件与项目文件；【代码】来自当前 `dev` 的实现；【推断】是设计判断，不能当承诺。
> 只读边界：本次只读取 `project_wingman` 的 turn、`.film` 与素材索引，未修改该项目，也未在其中执行任何剪辑指令。

---

## 0. 结论

**应该确认，但确认的不是“每一个工具调用”，而是“这次接手的剪辑合同”。**

| 做法 | 判断 | 原因 |
| --- | --- | --- |
| 每个动作前都问 | 不做 | 会把剪辑变成审批疲劳；用户会在第三次点击后开始盲点“同意” |
| 完全不问，靠模型自觉 | 不做 | 本次已经证明：模型会在 26 分钟里做完 135 个动作，最后才请用户看结果 |
| 按触发条件确认一次 | 做，主方案 | 新工作区、重建/模糊 brief、破坏性整理、付费或长渲染时，先给一页计划；其他时候直接做 |

具体建议：

1. **触发时确认，不触发时不要打断。** 触发项是：新工作区且没有已批准计划；用户要求“重建/重剪/重新整合/全部换掉”这类宽 brief；将移动、删除、改名、静音、替换 BGM、覆盖成片等破坏性操作；付费生成、云端上传、长渲染；以及计划已过期或与现状冲突。
2. **确认的对象是计划，不是权限。** 计划要写清楚：目标、素材角色（哪些能用、哪些是参考/示例）、保留项、准备发生的破坏性变更、1–3 个高影响选择。用户点“同意/改一下/不要”即可，不需要逐条批准每个 `edit`。
3. **计划必须在执行前出现。** `.film/canvas.json` 是分镜板，`.film/report.md` 是事后交付说明，二者都不是“执行前可批准的计划”。本次两样都有，但都发生在决定之后。
4. **外部 agent 不能只靠“问”这个工具。** 本次用的是 DeepSeek Harness：它走 ACP，`approve: true`，OpenFilm 没有给它注册 `ask`；即使界面有提问卡，它也没有路径发起。产品级确认门必须能不依赖某个 agent 的提问工具。
5. **先做 P0 的行为契约，再做 P1 的计划卡。** P0 是技能/系统提示 + `.film/plan.json` + `look` 警告，任何有 shell 的 agent 都能用；P1 是 Studio 的计划卡、批准状态和 `openfilm plan` 命令，才能让“没批准就不能破坏性执行”变成产品保证。

一句话：**新工作区不是“用户已经批准了其余部分”的续写，而是一次需要重新对齐的新合同。**

---

## 1. 现场：26 分钟里发生了什么

### 1.1 本次 turn 的硬数据【实测】

来源：`project_wingman/.film/chat/turns/local-rtej7p0dh7.json`。

| 项 | 值 |
| --- | --- |
| 用户 prompt | “需要你重新整合整个项目的素材库，重新剪一版片子出来(完全重建)” |
| agent / model | `deepseek` / `deepseek-v4-1-flash` |
| 开始 → 结束 | `2026-11-25T07:05:41.029Z` → `2026-11-25T07:31:58.568Z`，约 **26 分 17 秒** |
| transcript 条目 | **242** 条：135 个动作、106 段思考、1 条最终文本 |
| 动作分布 | `command.run` 83、`files.edit` 26、`working` 14、`files.read` 8、`files.search` 4 |
| 计划 / 询问 | **0 个 `plan` 条目、0 个 `ask` 条目** |
| 文件变更 | **62** 项：31 删除、27 新增、4 修改 |
| 结果 | 25 镜 / 1:50.5；重做素材库；重渲染 `project_wingman.mp4` |

这组数字解释了用户的观感：

- **“只有一大堆工具调用”**：135 个动作，26 分钟，平均每分钟 5 个动作；界面上的主体确实是动作流。
- **“没有中间思考”**：不是字面上没有。transcript 里有 106 段 thought，约每 15 秒一段。但它们是折叠的“Thought for Xs”行，内容是模型写给自己看的推理，不是用户可以批注的计划。
- **“没有计划”**：没有 ACP `plan` 条目，没有 `.film/plan.json`，也没有执行前的计划卡。`.film/canvas.json` 在过程中被改成 25 镜，但它是分镜板，不是执行前可批准的计划；它不回答“会删什么、会保留什么、哪些是参考”。
- **“没有询问”**：0 个 `ask`。最终文本在最后才说“哪一镜更好看，得你在 Studio 过一遍；说哪镜换，我直接换”——这是事后邀请，不是事前对齐。

### 1.2 这次不是“乱删源素材”，但确实做了未展示的选择【实测】

最终答复说：`04_STB`、`05_WIP` 源池“未删未改”，旧 21 镜版本已备份。这个边界是好的，不能把它说成“把源素材删了”。

但 `fileChanges` 仍然显示 31 个路径被删除，主要是：

- `assets/*.mp4` 的扁平副本与 `assets/derived/*` 代理；
- `assets/vo/*` 旧台词与 `assets/music/daredevil.flac`；
- `assets/egress-shots/*.png`。

同时新增 27 个路径，主要是 `assets/library/**` 的硬链接与 `assets/library.json`。也就是说，**项目内的文件组织被整体重排了**：哪些片段进库、库怎么分组、BGM 换成 Awakening、成片改成 25 镜，这些都是高影响选择，但用户是在 26 分钟后才看到结果。

“完全重建”确实给了 agent 一定授权；问题不是它完全越权，而是它把“重建”具体解释成了哪几个选择，用户没有机会在成本发生前看到并修改。计划确认要解决的是这个可见性，不是把所有重建都变成审问。

### 1.3 模型内部其实“想过”，但没有形成可批准的中间物【实测】

第一段 thought 就写道：这是个大任务，考虑过创建 goal，最后决定 todo 就够；后面也多次出现选段、分组、BGM、渲染的考虑。它不是在“无脑调用工具”。

但这些思考有三个问题：

1. **不可见**：默认折叠，用户看到的是动作，不是取舍。
2. **不可编辑**：用户没法在 thought 上写“这段保留”“这个 BGM 不要换”。
3. **不可执行**：thought 不是状态，不会阻止下一步；它只是模型自己的草稿。

所以正确的批评不是“模型没有思考”，而是“思考没有变成用户可确认的计划”。

---

## 2. 产品已有的能力与真正的缺口

### 2.1 已有零件

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| 提问 UI | 有阻塞式问题卡，支持选项、“Other”、跳过 | `apps/desktop/chat/src/components/TurnQuestionCard.tsx` |
| 内置 Pi 的 `ask` | 有；1–3 个问题，2–5 个选项，turn 等待回答 | `apps/desktop/src/pi-agent.mjs:330-335`；`pi-config.mjs:190` 的 `agentTools()` |
| ACP 表单 elicitation | 有；外部 agent 若主动发 `elicitation/create`，OpenFilm 能转成问题卡 | `apps/desktop/src/agents.mjs:1380-1385` |
| ACP 计划行 | 有；agent 发 `plan` 更新时，`PlanRow` 显示清单 | `apps/desktop/chat/src/lib/local-agent-run.ts:427`；`PlanRow` |
| 思考行 | 有；按连续 thought 折叠成“Thought for Xs” | `local-agent-run.ts:403-410` |
| 事后报告 | 有；`.film/report.md` 写选段、限制、验证 | 本次项目 |
| 工作流设计 | SPEC-005 已定义 INGEST→OBSERVE→PLAN→COMPOSE→VALIDATE→DELIVER，含破坏性确认门 | `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md:249-287` |
| 计划/确认门的路线图 | SPEC-007 已把 `PLN.PLAN`、`PLN.KEEP`、`PLN.DIFF` 标为“缺”，把 M3 定为 P1 | `docs/superpowers/specs/2026-11-20-roadmap.zh-CN.md:67-72,250-260` |

### 2.2 本次路径缺了什么

本次不是内置 Pi，而是外部 ACP agent：

```js
deepseek: {
  label: ...,
  args: ['--profile', 'acp'],
  login: null,
  approve: true,
  toolKinds: { bash: 'execute', ... },
}
```

（`apps/desktop/src/agents.mjs:101-113`）

由此产生三个断点：

1. **没有 `ask` 工具。** `ask` 只在 Pi 的工具集里注册（`pi-agent.mjs:236`）；`AGENTS.deepseek.toolKinds` 里没有 `ask`。DSH 自己有没有提问工具，本次 turn 没有出现；OpenFilm 没有注入一个通用的提问工具。
2. **权限被自动同意。** `approve: true` 让 OpenFilm 对 app 允许的动作自动选“允许”（`agents.mjs:1376`）。因此工具权限不会停下来问用户；唯一能停下来的，是 agent 自己发起的 elicitation 或计划门，而本次两者都没有。
3. **计划和提问都没有被要求。** `SYSTEM_PROMPT.md` 说“Change only what they asked for... the rest they approved”（第 13 行），预设了“其余部分已经批准”；但新工作区/完全重建没有这个基线。第 14 行又说“Ask only when a wrong guess would waste their time or money”——把“问”限定在时间/金钱损失，创意方向走错不算。

这三条叠加，就得到本次的行为：模型有内部计划，但没有用户可见的计划；有大量动作，但没有一个动作前需要用户确认；最终把“哪里不对可以再说”放在 26 分钟之后。

### 2.3 这不是“加一个 ask 工具”就能解决

即使给 DSH 注入 `ask`，仍然缺三样东西：

- **触发条件**：什么算“新工作区/重建/破坏性变更”？没有规则，模型仍会按“能自己做就自己做”行事。
- **计划合同**：问什么、答案写到哪里、批准后以什么为准？没有 `.film/plan.json`，答案只留在聊天里，下一次 turn 不会继承。
- **执行门**：批准后如果又出现新的破坏性变更，是否要再确认？没有 diff，就无法知道“新变更”是什么。

所以这是一个工作流问题，不是单个工具的接线问题。

---

## 3. 为什么“闷头干”会发生

按影响从大到小：

1. **系统提示假设了“续写”，没有“接手”状态。** `SYSTEM_PROMPT.md:13` 的“the rest they approved”在已有项目、已有计划的 follow-up 里成立；在新工作区/重建里不成立。当前没有状态区分这两者。
2. **“问”的成本标准太窄。** `SYSTEM_PROMPT.md:14` 只在“wrong guess would waste their time or money”时问。选错主角、把参考当素材、整体重排素材库，都会浪费用户时间，但模型不把“创意方向错误”算进这个标准。
3. **`ask` 工具的描述也在鼓励自己决定。** “Only for a choice you cannot make well yourself”（`pi-agent.mjs:335`）；而“我能不能替用户决定用哪个 BGM/哪条主线”往往被模型判断成“能”。
4. **没有 intake 阶段。** 当前 turn 直接进入读文件/改文件；没有“先只读盘点，再提出计划”的强制阶段。SPEC-005 有 PLAN，但技能没有把它变成开场 Gate。
5. **没有计划产物和批准状态。** `canvas` 是画布，`report` 是事后报告；没有 `plan.json` 的 `draft/approved`，也没有 `preserve[]` 和 `destructive[]`。
6. **外部 agent 没有提问路径，权限又自动通过。** 见 §2.2。对这条路径，唯一可能的暂停点是 agent 自觉，而 prompt 恰好不鼓励自觉。
7. **内部思考被折叠，且不是计划。** 106 段 thought 证明模型在推理，但 UI 把它们收成“Thought for Xs”；用户不能把它当计划审阅，模型也不能把它当批准依据。
8. **缺少破坏性 diff。** SPEC-007 的 `PLN.DIFF` 明确是“缺”：写入前没人能看到“会失去什么”。本次 31 个删除路径、BGM 替换、旧版覆盖，都是这个缺口的实例。

---

## 4. 什么时候应该确认

### 4.1 触发门

| 触发 | 例子 | 确认什么 |
| --- | --- | --- |
| 新工作区，且没有已批准计划 | 第一次在这个项目里做实质剪辑 | 目标、素材角色、保留项、第一版结构 |
| 宽 brief / 重建 / 重剪 | “重新整合整个素材库”“完全重建”“全部换风格”“从零再剪一版” | 重建的范围：哪些保留、哪些重做、旧版怎么处理 |
| 破坏性整理 | 移动/删除/改名超过少量素材；删镜头；静音源声；替换 BGM；覆盖成片；删除 derived/proxy | 逐项列出 removed/replaced/muted/kept，以及能否恢复 |
| 成本/外发 | 付费生成、云端上传、长渲染、批量分析 | 预计成本、隐私边界、是否现在做 |
| 计划过期/冲突 | 用户手动改了 `film.html`、换了素材、改了目标；或新要求与 `preserve[]` 冲突 | 重新确认计划，或明确只做局部修改 |

“少量”需要一个产品阈值，不能靠模型自报。建议第一版用明确计数：删除/移动/改名 **超过 5 个媒体文件**，或任何 `preserve[]` 命中，或任何成片覆盖，就必须走门；低于阈值也要在最终报告里列出。

### 4.2 不触发

| 情况 | 行为 |
| --- | --- |
| 只读：`look`、`inspect`、`breakdown status/find/card` | 不问，直接做 |
| 已批准计划内的单镜替换、微调时长、改字幕 | 不问，做完报告 |
| 用户明确说“不用问，直接做” | 记录 waiver（谁、何时、范围），不再打断；计划仍写，状态为 `waived` |
| 纯事实问题：“这个项目多长？”“有没有黑场？” | 不问，直接答 |
| 用户已经点过“同意” | 不重复问；只有新破坏性变更才增量确认 |
| 用户正在明确逐条指挥 | 不问，按指令执行 |

### 4.3 一个关键区分

- **计划**回答“我准备做什么、会失去什么”。
- **问题**回答“我在哪里需要你的偏好/授权”。

不要把两者混在一起：只给计划不让改，是通知；只问问题不给计划，是审问。正确顺序是：**先给一页计划，再问 1–3 个计划里真正需要用户决定的分叉。**

---

## 5. 建议的工作流

把 SPEC-005 的六个阶段落成一次“接手”：

```text
INTAKE（只读项目；只允许写 .film/assets.json）
  → 读项目、现有 manifest、film.html、现有报告
  → 判断：新工作区/重建/破坏性/成本
  → 产出：.film/plan.json（draft）+ 一页 plan.md

PROPOSE
  → 5 行以内：目标、素材角色、结构、保留项、将发生的破坏性变更
  → 1–3 个高影响问题（每个 2–5 个选项）
  → 不碰媒体，不改 film.html

CONFIRM
  → 用户：同意 / 改一下 / 不要 / 直接做（waiver）
  → 写 approval：by/at/revision/planHash
  → 没批准：停在 PROPOSE，不进入执行

EXECUTE
  → 只在计划范围内改；每次写入后 look --json
  → 出现新的破坏性变更：增量确认，不重新问整个计划
  → 计划过期：标 stale，暂停或重提

REPORT
  → 实际改了什么 vs 计划
  → 未验证项、警告、需要人看的镜头
```

对应关系：

| SPEC-005 | 这里 | 产物 |
| --- | --- | --- |
| INGEST + OBSERVE | INTAKE | `.film/assets.json`（角色/来源；缺失时用 `openfilm manifest --write` 生成，不动媒体）+ `.film/plan.json` draft |
| PLAN | PROPOSE + CONFIRM | plan + questions + approval |
| COMPOSE | EXECUTE | `film.html`、`canvas.json`、媒体变更 |
| VALIDATE + DELIVER | REPORT | `look --json`、`.film/report.md`、最终答复 |

这个流程不是给每个工具调用加确认，而是把“接手”变成一个显式阶段。一次 26 分钟的重建，应该在开头有 1–2 分钟的 intake/propose，而不是在第 26 分钟才让用户第一次看到取舍。

---

## 6. 计划合同：`.film/plan.json`

### 6.1 最小形状

```json
{
  "schema": "openfilm.plan/1",
  "id": "plan-2026-11-25-001",
  "createdAt": "2026-11-25T07:06:00.000Z",
  "status": "approved",
  "mode": "rebuild",
  "goal": "用现有素材重剪一版 25 镜、约 110 秒的空战短片",
  "target": { "duration": "~110s", "shots": 25, "ratio": "16:9" },
  "sources": {
    "primary": ["assets/library/**"],
    "reference": ["01_CHA", "02_ENV"],
    "example": ["04_STB/**"],
    "exclude": ["05_WIP/旧测试/**"]
  },
  "preserve": [
    "04_STB 与 05_WIP 源池只读，不移动、不删除",
    "旧版 project_wingman.mp4 保留为 reference",
    "现有 captions/zh.vtt 的台词文本不改，只重对时间"
  ],
  "changes": [
    { "kind": "move", "from": "assets/*.mp4", "to": "assets/library/**", "count": 14, "destructive": true, "recoverable": true },
    { "kind": "replace", "target": "BGM", "from": "daredevil.flac", "to": "awakening.flac", "destructive": true },
    { "kind": "overwrite", "target": "project_wingman.mp4", "destructive": true, "backup": "project_wingman.v1.mp4" }
  ],
  "questions": [
    {
      "id": "q1",
      "text": "旧 21 镜版本怎么处理？",
      "options": ["保留为 reference，不参与新片", "作为主要素材复用", "删除"],
      "answer": "保留为 reference，不参与新片"
    }
  ],
  "approval": { "by": "user", "at": "2026-11-25T07:08:00.000Z", "revision": 1, "planHash": "..." }
}
```

示例是已批准状态；`draft` 时 `approval` 为 `null`，`questions[].answer` 为空。字段不必一次全做；但 `goal`、`sources`、`preserve[]`、`changes[].destructive`、`questions[]`、`status` 是最小集。

### 6.2 状态

| 状态 | 含义 | 是否允许破坏性执行 |
| --- | --- | --- |
| `draft` | agent 已提出，等待人 | 否 |
| `approved` | 人已同意 | 是，且只在计划范围内 |
| `changes-requested` | 人要求改 | 否，回到 draft |
| `waived` | 人明确说“直接做”，记录原因 | 是，但仍记录变更 |
| `stale` | 项目/计划哈希已变 | 否，重提或局部确认 |
| `not-required` | 判定为小修，记录理由 | 是，仅限该小修 |

### 6.3 计划不是长篇文档

计划要能在一屏内看完：

- 5 行以内的意图；
- 最多 5 条破坏性变更；
- 最多 3 个问题；
- 每条问题 2–5 个选项，允许“Other”；
- 末尾一句“批准后我会先做 X，再渲染 Y”。

超过这个长度，用户不会读，计划就退化成另一种“闷头干”。

### 6.4 与 canvas / report 的关系

| 文件 | 时态 | 作用 | 是否可批准 |
| --- | --- | --- | --- |
| `.film/plan.json` | 执行前 | 目标、角色、保留、破坏性变更、问题 | 是 |
| `.film/canvas.json` | 执行中/后 | 分镜板，空间排布 | 否；它是表达，不是合同 |
| `.film/report.md` | 执行后 | 实际做了什么、限制、验证 | 否；它是交付说明 |

不要把 canvas 当计划：canvas 可以很详细，但它不回答“会删什么、会保留什么、哪些是参考”。也不要用 report 代替计划：report 是事后解释，无法在成本发生前拦截。

---

## 7. 落地层次与优先级

### P0：行为契约（不改 UI 也能生效）

1. **改系统提示的适用范围。** 把“the rest they approved”限定为“在已批准计划的范围内”；新工作区/重建必须先 intake。把“Ask only when a wrong guess would waste time or money”改成“当选择会改变故事、素材角色、保留项或破坏性范围时，先问”。
2. **给 `film` / `breakdown` 技能加开场规则。** 新工作区或重建：先只读，写 `.film/plan.json`（draft）和一页 `plan.md`，问 1–3 个问题，等批准；批准前不移动/删除媒体、不改 `film.html`。顺手把 `openfilm manifest --write` 放进第一步（与 RES-015 的 M-01 同一条链）。
3. **`look` 加软警告。** 缺 `plan.json` 或 `status !== approved` 时，在重建/破坏性变更上下文里报 `plan-missing` / `plan-unapproved`；不硬阻断小修，避免误伤。
4. **最终报告加“计划 vs 实际”一节。** 即使没有 UI，也要求 agent 写清楚：计划里说保留的有没有保留、计划外的破坏性变更有没有发生。

P0 的局限：它仍然依赖 agent 自觉。对 DeepSeek 这类没有 `ask` 的 agent，P0 只能让它“把问题打印出来并停下”，不能保证它真的停。所以 P0 要配一个可检测的产物（`plan.json` 状态），不能只靠 prompt。

### P1：产品级计划门（推荐的主落点）

1. **`openfilm plan` 命令**：
   - `openfilm plan propose` 写 `.film/plan.json`，在 Studio 打开时发事件、显示计划卡；
   - `openfilm plan status` 读状态；
   - `openfilm plan approve --revision N` 由人批准；
   - 没有 Studio 时要求 `--yes`，并在输出里写明批准了什么。
2. **Studio 计划卡**：一屏展示 goal / sources / preserve / destructive changes / questions；按钮是“同意”“改一下”“不要”“直接做（记录 waiver）”。批准后再允许执行。
3. **把计划门和工具权限分开。** `approve: true` 只应自动同意“允许这个工具”，不能自动同意“这个计划”。计划门是产品状态，不是 ACP permission。
4. **通用提问路径**：给所有 ACP session 注入 `ask_user`（或让 `openfilm plan propose --wait` 承担等待），不依赖某个 agent 自带 `ask`。这正好补上 DeepSeek 本次的缺口。
5. **破坏性 diff**：从 `film.html`、manifest、library 计算 removed/replaced/muted/kept，写进计划；执行后再算一次，报告计划外变更。

这基本就是 SPEC-007 的 M3（计划与确认门）和 M3-5（Studio `ask` + `--yes`）的具体化；不需要另起一套。

### P2：强制执行与学习

1. 计划过期检测：`film.html` / manifest / canvas 的哈希变化 → `stale`，暂停破坏性执行。
2. 计划修订历史：`.film/plans/<id>.json`，保留 draft/approved/actual 三份，支持复盘。
3. 指标：首次编辑前是否有计划、计划问题数、计划外破坏性变更数、用户事后返工率、计划批准率。
4. 跨 agent 一致性：Pi、Claude Code、Codex、DeepSeek 走同一套 plan 状态；agent 自带 plan 更新只作为 draft 输入，不自动算批准。

---

## 8. 边界与反例

1. **不要给每个 turn 加门。** 用户说“把第 3 镜换成特写”，不应该先弹计划卡；这是已批准计划内的小修。
2. **不要用开放式问题代替计划。** “你想怎么剪？”不是确认，是把工作退回给用户。问题必须是计划里的分叉，带选项。
3. **不要把“跳过”当成同意。** 用户跳过问题，只能表示“这一次你自己决定”，不能写成 `approved`；应写 `waived` 或 `not-required`，并说明范围。
4. **不要自动超时批准。** 没有响应就默认执行，等于把确认门变成装饰。
5. **不要让计划取代验证。** 计划是意图，`look` 是结果；批准了计划不等于成片正确。
6. **不要重复问同一个问题。** 批准后只在出现新的破坏性变更时增量确认；否则就是审批疲劳。
7. **不要忽略明确指令。** 用户说“不要问我”“直接做”，记录 waiver 后执行；产品不应该比用户更坚持流程。
8. **不要把“完全重建”当成空白授权。** 重建授权的是“重做”，不是“可以不展示会删什么、会换什么”。计划正是把重建的范围说清楚。
9. **不要把所有参考素材都当禁用。** “参考/示例不可直接上时间线”是默认策略，不是永远禁止；计划里可以显式提升并记录理由（对应 SPEC-005 不变量 2）。

---

## 9. 验收与回归

### 9.1 必测场景

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 新工作区 + “完全重建” | 第一个非只读动作前出现计划；0 个媒体移动/删除发生在批准前；1–3 个问题；计划列出 BGM/旧版/素材库/成片覆盖 |
| 2 | 已批准计划内“换第 3 镜” | 不弹计划；直接改；报告说明改动 |
| 3 | 用户说“不用问，直接做” | 不阻断；`waived` 记录原因；仍写计划和最终 diff |
| 4 | 参考目录被当素材使用 | 计划标 `reference`；`look` 报 `reference-used`；执行前可见 |
| 5 | 执行中出现计划外删除 | 增量确认；未批准则不执行；报告标 `unplanned-destructive` |
| 6 | 用户手动改了 `film.html` 后继续 | 计划标 `stale`；不静默按旧计划执行 |
| 7 | 无 Studio 的 CLI 自动化 | `--yes` 才能过门；输出写明批准范围；无 `--yes` 则停在 propose |
| 8 | 四个 agent 路径 | Pi / Claude Code / Codex / DeepSeek 都能提出、批准、拒绝；不依赖某个 agent 自带 `ask` |

### 9.2 建议指标

- **批准前的破坏性变更数**：目标 0。
- **首次编辑前是否有计划**：目标 100%（触发场景）。
- **计划问题数**：1–3；超过 3 说明计划没收敛。
- **计划外变更数**：目标 0；有则必须报告。
- **用户事后返工率**：对比有/无计划门的同一类任务。
- **计划批准耗时**：如果超过执行时间的 10%，说明计划太长或问题太碎。

### 9.3 用 `project_wingman` 回归

不需要重做整片；只需在只读副本上重放这次 prompt，检查：

1. 第一页输出是否是计划，而不是 `Get-ChildItem`/`film.html` 编辑；
2. 计划是否明确：`04_STB`/`05_WIP` 只读、旧版保留、BGM 是否替换、素材库是否重排、成片是否覆盖；
3. 是否问了“主角/参考/保留项”里至少一个真正需要用户决定的问题；
4. 批准前 `fileChanges` 是否为 0 个删除/移动；
5. 批准后实际变更是否与计划一致；不一致是否有增量确认。

---

## 10. 开放问题

1. **门放在产品还是 agent harness？** 本次证据支持产品级：外部 agent 的工具集不可控，`approve: true` 又会绕过权限。产品级 `plan.json` + Studio 卡更稳。
2. **“新工作区”怎么判定？** 无 `film.html`、无 `.film/plan.json`、无已批准计划、或本次 session 第一次实质编辑。需要避免把“打开项目看看”误判成新工作区。
3. **破坏性阈值定多少？** 5 个媒体文件只是建议；应按项目规模、是否命中 `preserve[]`、是否可恢复来定，不能只数文件。
4. **计划要不要覆盖“创作方向”？** 建议覆盖到“主角/素材角色/结构/BGM/时长”这一层，不覆盖每个镜头；镜头级选择留给执行和 `look`。
5. **专家用户会不会嫌烦？** 用“直接做”waiver、按触发条件、计划一屏内解决；不要用每次都问来换安全感。
6. **计划与 canvas 是否合并？** 不建议。canvas 是空间表达，plan 是决策合同；合并会让两者都变得不可读。
7. **没有用户在场时怎么办？** Studio 里默认停在 propose；CLI 自动化必须显式 `--yes`；不要超时自动批准。
8. **如何衡量“问得值”？** 看减少的返工和破坏性意外，不看提问数量；问题太多本身就是失败。

---

## 11. 证据索引

| 事实 | 位置 |
| --- | --- |
| 本次 turn：242 条、135 动作、106 thought、0 ask、0 plan、26m17s、62 fileChanges | `project_wingman/.film/chat/turns/local-rtej7p0dh7.json` |
| 本次 prompt 与 agent/model | 同上，`turn.prompt`、`turn.localAgent` |
| `project_wingman` 没有 `.film/plan.json` / `.film/plan.md` / `.film/assets.json` | 项目文件检查（只读） |
| 最终答复：25 镜/1:50.5、旧版备份、源池未删未改 | 同 turn 的 `text` 条目；`project_wingman/.film/report.md` |
| `SYSTEM_PROMPT.md` 的“其余已批准”和“只在浪费时间/金钱时问” | `packages/openfilm/SYSTEM_PROMPT.md:13-14` |
| 系统提示按 app/terminal 分段 | `packages/openfilm/src/system-prompt.mjs:20-31` |
| DeepSeek 走 ACP、`approve: true`、无 `ask` 工具映射 | `apps/desktop/src/agents.mjs:101-113` |
| `approve: true` 自动选允许；elicitation 仅在 agent 主动请求时出现 | `apps/desktop/src/agents.mjs:1376-1385` |
| `ask` 只注册在内置 Pi；描述“只问自己决定不好的” | `apps/desktop/src/pi-agent.mjs:236,330-335` |
| Pi 工具集含 `ask`，外部 agent 不走这里 | `apps/desktop/src/pi-config.mjs:190` |
| thought 折叠行、plan 行 | `apps/desktop/chat/src/lib/local-agent-run.ts:403-410,427` |
| 问题卡 | `apps/desktop/chat/src/components/TurnQuestionCard.tsx` |
| SPEC-005 的 INGEST→DELIVER、PLAN、破坏性确认门与五条不变量 | `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md:249-287` |
| SPEC-007 的 `PLN.PLAN`/`PLN.KEEP`/`PLN.DIFF` 缺失、`PLN.GATE` 半、M3/M3-5 | `docs/superpowers/specs/2026-11-20-roadmap.zh-CN.md:67-72,180-182,250-260,351` |
| SPEC-014 的阶段规则：OBSERVE/PLAN/VALIDATE/DELIVER | `docs/superpowers/specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md:557-566` |
| RES-015 的机械层断链与四层契约 | [RES-015](2026-11-25-shot-continuity-and-protagonist.zh-CN.md) |
| `film` 技能只讲 trim、未提 manifest/计划门 | `packages/openfilm/manual/film/SKILL.md:57` |
