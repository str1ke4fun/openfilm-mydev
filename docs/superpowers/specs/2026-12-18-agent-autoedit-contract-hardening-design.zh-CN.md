---
id: SPEC-032
type: spec
status: 待审
implementation: 部分实现
date: 2026-12-18
related: [R-536, SPEC-031, SPEC-030, SPEC-029, SPEC-019, RES-025, RES-026]
---

# 全自动剪片契约闭环与安全修正

> 本文是 R-536 对 [SPEC-031 全自动剪片详细设计](2026-12-16-autonomous-editing-detailed-design.zh-CN.md) 的实现后补充，不重做 R-531～535 的产品设计。它把实测暴露的互操作、数据正确性、保护门和可诊断性缺口转成可分阶段实施、可回归验收的要求。若本文与 SPEC-031 冲突，获批的 SPEC-032 仅在这里明示的修正点上优先，其余仍以 SPEC-031 为准。
>
> 具体实施任务、文件与验证命令见 [实施计划：全自动剪片契约闭环与安全修正](../plans/2026-12-18-agent-autoedit-contract-hardening.zh-CN.md)。

**证据边界。** 下文“实测”来自用户提供的巡检报告：分支 `feat/R-531-auto-edit`、HEAD `42bf0a9`，配套 Wingman 副本 `D:\tmp\wingman-autoedit`；报告称自动编辑单测 199/199 通过，并记录原工程 `film.html` 未被触碰。评审已对照该分支工作树 `.worktrees/feat/R-531-auto-edit`（`42bf0a9`，包根 `packages/openfilm/`）逐条核对实现位置、函数与行为；评审时主 checkout `D:\openfilm` 停在历史提交 `20e7b81`，不包含该分支实现文件；2026-12-22 已将本 SPEC 与实施计划纳入版本库并合入 `dev`，主工作树已对齐 `dev`。评审只做静态核对，未重跑 199 条单测，也未改动原工程、未在真实 Studio/renderer 上复测；Studio HTTP 端到端、桌面壳、真实经验卡和非 Windows durability 仍是实施阶段的待验证项。`host-unavailable` 是受控写入 fail-closed 的实测结果，本身不是授权绕过漏洞；缺陷是 CLI 没有可发现的宿主接入和可操作的恢复说明。

## 0. 结论

1. **保留 fail-closed。** `film.html` 的受控写入、受控交付和预算记账必须经已认证、绑定项目的 Studio 宿主；不能为改善 CLI 体验增加隐式写权限。
2. **划清操作边界。** 只读查询、候选、diff、预演、预览缓存与 task 草稿可离线；它们不得覆盖主工程。`trial refresh` 对相同输入/基线应幂等。
3. **优先消除误报与数据损坏。** dry-run 必须校验基线；任务和批准计划的保护条件必须进入同一写门；提交/撤回不得改写未授权字段；观测计数、音轨解析和帧时间应与实际证据一致。
4. **能力声明必须可证。** 没有 renderer 不得称 `exact`；没有绑定的文件基线不得称 preserve 已验证；分页省略若声称可恢复就必须给可用 cursor。
5. **建立单一 Agent 契约。** 命令解析、help、手册示例、JSON envelope、错误码和退出码有统一来源并互相校验；错误需有稳定、可理解的恢复动作。
6. **复用现有 Studio 入口，不另造传输。** 宿主接入走现有 `run.json` 发现、`/api/health` 校验和 `x-studio-key` 身份语义的 loopback HTTP；仅补缺失的 `edit/apply`、`edit/undo` 路由和 CLI host client。不新增 token 类型、不做裸端口探测、不把密钥放进参数或日志。
7. **按端到端闭环验收。** CLI、Studio HTTP/IPC、共享服务和项目账本须验证同一授权、CAS、幂等、保护、对账和撤回规则；199 条单测通过不足以证明集成可用。

## 1. 现象与证据

### 1.1 审计观察

| 级别 | 报告中的可复现观察 | 判定 | 设计响应 |
| --- | --- | --- | --- |
| 阻塞 | 受控 edit/trial 写入离线返回 `host-unavailable`；CLI 没有连 Studio 的步骤、命令或清楚帮助 | 安全拒绝正确，调用路径不完整 | 增加只读 doctor/capability 探测及认证宿主接入；失败仍不写主片 |
| 阻塞 | Wingman 时间线 35 个 clip，9 条 VO unresolved；`film.clipCount=26` 与 coverage total=35 不一致，track2 声音 clip 为 0 | 观测可能诱导错误编辑 | 兼容旧 media/card 清单；以实际媒体探测补全可验证字段；统一计数口径 |
| 高 | `preserve-audio` task requirement 未进入 edit dry-run 的保护命中，音量、裁剪、删除可通过预演 | 任务安全约束与写门脱节 | task requirement、批准 plan preserve、宿主 policy 合并进统一守卫 |
| 高 | 错误 `baseHash` 的 `edit apply --dry-run` 仍成功并回显当前 hash | dry-run 与真实提交前置校验不一致 | 统一 normalize/校验/guard/diff 流程，显式返回请求基线与当前基线 |
| 高 | 仅改 volume 的提交会删除 `at=0`；撤回将 `24.200` 规整为 `24.2`，hash 改变并使候选 stale | 序列化副作用超出授权字段 | 字段级改写和逆操作；区分 raw hash 与语义版本 |
| 中 | 同输入两次 `trial refresh` 产生不同候选 ID；refresh 是离线写候选的例外 | 候选操作不稳定、写边界难理解 | 同输入幂等；新修订必须由输入变化或显式意图触发 |
| 中 | 缺 SHA 的 `preserve-file` 长期 `expected-hash-missing`，没有绑定/恢复命令 | 未验证状态合理，恢复流程缺失 | 通过显式用户确认绑定基线；禁止静默相信当前内容 |
| 中 | sample 标记的 `pts` 与 PNG 实际解码帧时间不同 | 观测元数据不忠实 | 区分目标时间、解码 PTS 与估算值，图像和时间来自同一解码过程 |
| 中 | 无 renderer 时 preview 文件为空、`render-unavailable`，整体能力却是 `exact` | 能力字段误导 | renderer、依赖、窗口和输出验证齐全才可 `exact` |
| 中 | context 无变化仍报 `[unknown]` change；预算截断无 cursor；fields 对 project 查询无效 | 增量、分页和投影契约缺口 | 空变更为空；截断标示可否续取；按查询资源校验字段 |
| 中/低 | envelope 混用、错误缺 nextActions、diff 漏 volume、task seq 回退、静音流输出、update banner 噪声 | 自动化解析与恢复成本高 | 统一 JSON、差异、状态单调性、采样和 stderr 约定 |
| 高 | SPEC/SKILL/help 的 review/deliver 调用形式不匹配；合法裸 ops 数组被 apply 报为“无效 JSON” | 文档与运行接口无法互操作 | 以规范命令注册表生成/校验 help 与示例，接受已设计的输入形态 |

### 1.2 与 SPEC-031 的关系

- SPEC-031 §3.2 已要求纯 CLI 离线生成候选、受控提交走在线宿主；本设计不放宽该安全约束，只补完宿主发现、认证和可执行指引。
- SPEC-031 §3 示例允许 `preserve-file` 不随任务输入提供 SHA，但 §7 要核对“已确认”的文件内容。实现须补显式基线绑定；不能把任务创建时看到的任意文件默认为用户已确认版本。
- SPEC-031 §6 要求候选预览报告能力/依赖，也要求撤回用类型化逆操作。`exact` 与空预览并存、无关字段被重写都违背设计意图。
- SPEC-031 §7/§9 的调用示例与实测 CLI 文法不同（例如示例用位置参数 `task review run t17`，实现已用必填 `--task <id>`）。批准后的命令形态须由一个规范源约束，而不是继续保留相互矛盾的说明。

### 1.3 代码复核补充（`feat/R-531-auto-edit` @ `42bf0a9`）

以下事实在评审时已逐条定位；路径相对 `packages/openfilm/`。它们决定 §5 的落点，也列为实施计划的“现状锚点”。

| 事实 | 位置 | 对设计的影响 |
| --- | --- | --- |
| 审计所说的 `checkGate` 统一守卫已存在但**没有任何生产调用方**；`edit apply`/`trial commit` 只用 `preserveHitsFor` 检查已批准 plan 的 preserve 列表 | `src/auto-edit/edits.mjs:520`；`plugins/edit/apply.mjs:308-326`、`383-390`；`plugins/edit/diff.mjs:171`、`readPreserve` | 不是新写一套守卫，而是把 `checkGate` 接进 `runOpsWrite`/`commitCandidate` 并补齐 task/宿主来源 |
| `runOpsWrite` 的 dry-run 在 `readPreserve` 之前提前返回，跳过 `requestedHash` 与 `currentHash` 比较、锁定轨、task requirements/scope 与宿主授权 | `plugins/edit/apply.mjs` dry-run 分支（约 304–332 行） | dry-run/apply 必须共享同一前置管线，仅差提交步骤 |
| `loadJsonInput` 对数组输入直接抛 `the input has to be a JSON object`，再被包装成“is not valid JSON”；`apply` 随后才检查 `input.ops` | `src/auto-edit/edit-cli.mjs:144-152`、`370-373` | 语法错与结构错分开；`apply`/`diff`/`gate` 接受裸 ops 数组 |
| `AutoEditError.toJSON()` 不含 `exitCode`，丢弃 `e.data`；`errorEnvelope` 固定输出 `status:'failed'`，不补 nextActions | `src/auto-edit/core.mjs:37-46`、`90-102` | 新 envelope 统一 `status:'error'`，错误带 `exitCode` 与 `details` |
| 各命令族各自定义 envelope schema（`openfilm.edit/1`、`openfilm.context/1`、`openfilm.trial/1`、`openfilm.task/1`、`openfilm.experience/1`、`openfilm.auto-edit/1`） | `plugins/edit/apply.mjs:28`、`src/auto-edit/tasks.mjs:25`、各 `*-cli.mjs` | 统一外层 `openfilm.cli-result/2`，原载荷整体进 `data` |
| Studio 已有 `run.json` 发现、`/api/health` home 校验、`x-studio-key`（person/agent）与 `/api/projects` 列表；auto-edit 路由表已覆盖 task/trial/candidate/review/deliver/operation-undo，但**没有** CLI 直接写主片的 `edit/apply`、`edit/undo` 路由 | `studio/client.mjs` `running()`/`callerKey()`；`studio/server/server.mjs` `authorize()`、`run.json` 写入；`studio/server/auto-edit.mjs` `matchAutoEditRoute` | 宿主接入复用现有发现/鉴权，新增两个写入路由委托给共享 `runOpsWrite`/`runUndo` |
| 桌面端 Studio 以 `keepKey:true` 启动，`run.json` 只保存 agent key（`keyKind:'agent'`） | `apps/desktop/src/studio-process.mjs`；`studio/server/server.mjs` run.json 写入 | CLI 身份由所持 key 决定；agent 身份写入经 `requireDelegated`，未开 autopilot 时返回授权错误而非提权 |
| `trial list` 强制恰好一个位置参数 `<trialId>`；`refreshCandidate` 随机生成新候选 ID，只允许 `stale`/`commit-failed` | `src/auto-edit/trial-cli.mjs:300-307`；`src/auto-edit/trials.mjs:529` 起 | `list` 改为可选参数；`refresh` 确定性 ID + 重放 |
| task 进度 patch 可用显式 `seq`（`patchSeq >= 0`）回退序号 | `src/auto-edit/tasks.mjs:684-690` | `seq` 只允许单调递增；显式更低值报错 |
| `bin/openfilm.mjs` 已有顶层 `observe/context/task/edit/trial/plan/review/experience` 八族，在固定选项解析器之前分派；另有顶层 `openfilm doctor`（环境体检，纯文本） | `bin/openfilm.mjs` 约 18–35、198–220 行；`src/doctor.mjs` | `openfilm auto-edit doctor` 作为新的 `auto-edit` 族在该处分派；现有 `openfilm doctor` 不改语义 |
| `observe`/`context`/`trial` 等 update 提示与 keptNote 已走 `console.error`（stderr） | `bin/openfilm.mjs`；`src/auto-edit/cli.mjs` | stdout 单行约定基本成立，用回归测试锁定；`--json` 时跳过网络更新检查 |
| `sample` 先 `ffprobe -read_intervals` 取 PTS，再单独 `ffmpeg -ss` 抽 PNG，两者不是同一次解码；音频循环只跳过 `disabled`/无自有音轨，不跳过 muted，并固定追加 `kind:'mix'` 占位项 | `src/auto-edit/observation.mjs` `probePts`、`sample`（约 1094、1116 行起） | 单次 `ffmpeg -vf showinfo` 解码同时取帧与 PTS；静音过滤与 `--include-muted`；mix 不可用进 `gaps` |
| `previewTarget` 先算 `cap = previewCapability(...)` 并原样作为 `capabilityOverall` 返回；渲染失败只把 `status` 降为 `partial` 并给空 `files` | `src/auto-edit/preview.mjs` `previewTarget`（约 560–655 行） | 渲染后计算 effective capability；空文件永不 `exact` |
| `projectFacts` 只读 `.film/cards.json` 与 manifest/`.film/assets.json`，不读 `.film/media.json` 与 `assets/library.json`；`readSnapshot` 把 `film.clipCount` 设为已解析 clip 数，而 `coverage.clips.total` 含 unresolved | `src/auto-edit/observation.mjs:44`、`412` | 解析链加 media/library alias；计数由同一 snapshot 计算 |
| `filmHtml` 对未变 clip 复制旧文本，对任何被改 clip 整体 `clipTag(now)` 重序列化，导致未改属性丢默认/被规整 | `src/film-doc.mjs` `filmHtml` | 改为属性级 patch；无法安全 patch 时失败而不是整体重写 |

### 1.4 2026-12-22 巡检补充

以下十项来自本轮用户提供的开发分支巡检摘要。摘要没有附 commit SHA 或完整命令输出。本轮在整理本文时对当时 `dev` HEAD `4fa6271` 做了定点静态核对（早于 R-536 实施）；在该核对时点，源码确认 `src/plan-cli.mjs` 的 check 失败判定只覆盖 invalid/expired，`studio/server/server.mjs` 的 health 响应没有 protocol 字段，`src/auto-edit/context.mjs` 只搜索已注册类别与字段别名，`src/auto-edit/` 下没有 doctor CLI 或 command registry。上述 doctor CLI、command registry、health protocol 与计划 stale 检查已在后续 R-536 修复分支落地并合入 `dev`；没有复跑 Wingman 全量搜索、真实 renderer 和桌面交互检查，报告中涉及运行时结论的部分仍需按 §7 验收。

| # | 巡检观察 | SPEC-032 处理 |
| --- | --- | --- |
| 1 | undo 后语义正确，但默认属性和数字格式变化，raw film hash 不同 | §5.4 已要求无并发时撤销恢复原始字节 hash；§7.1 增加含 `at="0"`、`7.200` 的原字节回归用例 |
| 2 | 错误 `nextActions` 出现未实现的 `run-auto-edit-doctor` | §5.8 明确动作 ID、可执行命令和注册表必须一一对应；host 错误动作指向已定义的 doctor 命令 |
| 3 | `plan --help` 与 `plan help` 输出不一致，前者自我指向 | §5.8 已要求 registry 生成短/长帮助；§7.1 增加两种入口的输出等价检查 |
| 4 | 获批计划基线过期时 `plan check` 未告警 | 新增 §5.11：已批准计划的 stale 状态必须显式失败并给出安全恢复动作 |
| 5 | copilot 模式的 CLI/agent approve 返回 0，计划仍 pending | 新增 §5.12：返回显式 ignored 结果与非零退出码，不能呈现为成功批准 |
| 6 | 重复 refresh 同一 candidate 产生新记录 | §5.4 与 §7.1 已要求确定性 ID、相同请求重放和保留历史候选 |
| 7 | Wingman 注册文件中文查询未命中，字段覆盖原因不明 | 新增 §5.13：中文可搜索字段和零命中解释进入可验收契约 |
| 8 | sheet/mix renderer 不可用，preview 为 partial，真实渲染未测 | §5.7、§7.2 已要求能力降级；把真实 renderer 验收结果列为完成门槛，当前仍未验证 |
| 9 | PlanCard 与 `OPENFILM_PLAN_CARD=0` 未在桌面窗口交互验证 | 属于 SPEC-022/023 的桌面验收范围，不扩展 R-536 实现范围；在 §7.2 单独记录手工检查项 |
| 10 | `/api/health` 未返回 protocol 字段，`app:false` 被报告为非桌面宿主 | 新增 §5.14：health 明确返回 API protocol；`app` 只描述桌面进程信息，不能代替宿主可用性判断 |

## 2. 目标与非目标

### 2.1 目标

- 无可信宿主时，所有受控写入都拒绝且主工程/权威账本不变；机器响应给出宿主、身份、项目绑定或授权的具体缺项。
- dry-run 与真实写入对同一请求采用相同的 schema、base、任务/候选修订、范围、保护检查和差异计算。
- 只改被授权字段；撤回冲突字段时停止，不覆盖人工后续修改；receipt 如实记录 raw/semantic 版本及副作用。
- timeline clip、resolved/unresolved、coverage 与轨道计数可核对；缺失信息显式 unknown，不猜 duration、PTS 或素材身份。
- `exact`、`ready`、`complete` 仅在定义的证据条件满足后返回；降级时可定位原因与恢复动作。
- 所有 `--json` 命令提供版本化、单行、stdout 无噪声的稳定协议；文档示例可由 parser smoke test 验证。

### 2.2 非目标

- 不让 CLI 绕过 Studio 授权、预算、身份、项目绑定、CAS 或确认步骤。
- 不开放未认证任意本地 host/URL、非 loopback 写 API、自动提权环境变量或调用者自报 actor。
- 不把未经确认的文件现状自动当作 preserve-file 的已批准基线。
- 不保证所有旧工程都可恢复全部元数据；无法确定的资源保持 unresolved，并阻止依赖该资源的危险操作。
- 不把局部预览等同于全片导出，不以预览成功推断完整混音/响度、交付或主观质量通过。
- 不重做 R-535 跨项目经验方案，也不扩大 SPEC-030 的产品范围。

## 3. 用户流程与运行边界

### 3.1 离线/在线能力矩阵

| 操作 | 无 Studio/host | 有已认证且项目绑定的 host | 允许副作用 |
| --- | --- | --- | --- |
| observe/context/sample、task 查询、trial list/status/compare | 允许，结果可 partial | 允许 | 只读；允许生成可重建 cache |
| plan/trial propose、edit `--dry-run`、candidate preview | 允许，需报告依赖/renderer 能力 | 允许 | 独立 candidate/cache，不改主工程 |
| candidate refresh/discard、task 草稿修订、task bind-file | 允许且要求 task/candidate CAS、幂等 | 允许 | `.film/auto-edit` 活动数据，不改 `film.html` |
| edit apply/move/trim/remove/add/volume/undo、trial commit/undo | 拒绝并说明如何连接宿主 | 允许；每次重新鉴权、核对 base/范围/预算/确认 | 主片与权威账本 |
| managed deliver、需授权的 approve/review 写记录 | 仅允许 SPEC-031 明确设计的离线草稿 | 允许最终核验与签收 | 宿主管理的授权、review 或 delivery 记录 |

离线不等于无副作用：help/capability 必须列明哪些命令会更新候选、任务、预览缓存。`--unmanaged` 不得成为受控写入的授权替代。`task bind-file` 只写任务活动数据（记录用户确认的基线摘要），不改主片；它需要显式确认 token，见 §5.3。

### 3.2 CLI 用户旅程

```text
openfilm auto-edit doctor --project <path> --json
  → 只读显示项目识别（根目录、filmHash/contentRev）、Studio 发现（origin、pid、version、identity）、
    项目绑定（projectId）、可用能力与缺项；不写工程、不改登录态、不创建授权
  → 无 host：继续只读/候选操作；受控写入返回 host-unavailable 与 open-studio / doctor / 离线替代 actions
  → 有 host：openfilm edit apply --task <id> --base-hash <hash> --op-id <id> --confirm <token> --json
  → CLI host client 读取发现结果，只向 loopback origin 发送 x-studio-key；GET /api/projects 匹配 realpath 得 projectId
  → POST /api/projects/{id}/auto-edit/edit/apply → Studio hostContext（person/agent）→ 共享 runOpsWrite
  → 服务重新验证 actor、project、policy、baseHash/contentRev、range、preserve、预算与确认
  → 返回 openfilm.cli-result/2：data 含影响字段、版本（raw/content）和可对账 receipt
```

命名决定：

- `openfilm auto-edit doctor --project <path> [--json]` 是新的 `auto-edit` 命令族，在 `bin/openfilm.mjs` 固定选项解析器之前分派到 `src/auto-edit/doctor-cli.mjs`。现有顶层 `openfilm doctor`（`src/doctor.mjs`，环境体检，无参数、无 JSON）保留原语义，不合并。
- 其余命令继续用既有顶层族名 `openfilm observe|context|task|edit|trial|plan|review|experience`（`src/auto-edit/cli.mjs` 的 `AUTO_EDIT_COMMANDS`），不迁到 `auto-edit` 前缀下。
- 传输决定：仅 loopback HTTP，复用现有 Studio 认证与发现，见 §5.2；不使用 Electron IPC（CLI 是独立进程，桌面 app 的 Studio 已以 `advertise` 方式写 `run.json`，CLI 经它可达）。

## 4. 状态与失败恢复

每个错误至少提供 `code/message/retryable/where/exitCode`，适用时含 `expected/actual` 和 `details`；稳定 `nextActions` 必须有可读说明和具体动作，错误响应不得为空数组。下表中的恢复都不能绕开安全门。

| 状态 | 含义/用户所见 | 下一步 | 写入结果 |
| --- | --- | --- | --- |
| `host-unavailable` | 该操作需要已绑定 Studio；显示项目与连接探测结果 | 启动 Studio，运行 `openfilm auto-edit doctor --project <path> --json` 并绑定项目；离线候选可继续 | 主片/账本不变 |
| `host-auth-failed` | Studio 在线，但所持 key 被拒绝（401）或身份不匹配 | 运行 doctor 确认 identity；在 Studio 重新登录或设置 `OPENFILM_AGENT` 以 agent 身份调用 | 不写入 |
| `host-project-mismatch` | 本地项目根与 Studio `/api/projects` 中任何项目的 realpath 不一致 | 在 Studio 打开/登记该工程后重跑 doctor | 不写入 |
| `authorization-required` | 宿主在线，但 actor/操作/项目/额度未获授权（agent 未开 autopilot 或 policy 拒绝） | 在 Studio 审批正确范围后用原 op-id 查询或重试 | 不写入，不自动升权 |
| `base-stale` | 同时显示请求 base、当前 base、候选 base 与 contentRev | 重新观测并生成新候选，明确选择新版本 | 不静默 rebase、不替换请求 hash |
| `plan-stale` | 已批准计划绑定的语义基线或必要依赖已变化，显示计划基线与当前基线 | 重新观测并修订计划，再通过有权限的宿主审批 | plan check 不改计划、film 或审批记录 |
| `approval-ignored` | copilot 下的 approve 请求没有形成有效审批，状态仍为 pending | 在 Studio 中由具备权限的用户查看并完成审批 | 不写批准记录，不改变计划状态 |
| `needs-confirm` | 展示确认摘要、目标片段/字段/范围与短期 token 要求 | 用户核对后，以同候选/base/op-id/confirm 重试 | 未确认不写入；token 绑定摘要 |
| `preserve-hit` | 显示命中的 task/plan/policy、字段、对象和受影响区间 | 调整候选或经授权修订保护要求，再次审核 | 默认阻断并留痕 |
| `clip-unresolved` / `unknown-duration` | 显示解析来源、缺失字段和尝试过的路径 | 修复路径/清单或显式选择资源；不猜时长 | 依赖该资源的写/保护判断停止 |
| `renderer-unavailable` | 无预览产物，能力为 unavailable/partial | 接通 Studio renderer，或仅检查结构 diff | 不写主片，不生成虚假 review 证据 |
| `anchor-missing` / `clip-not-found` | 显示不匹配 ID、目标版本和允许锚点 | 重新观测、修复输入或显式换锚 | 不得以空 warning 的 `ok:true` 表示比较成功 |
| `baseline-required` | preserve-file 尚无已确认内容摘要 | 运行 `openfilm task bind-file --task <id> --requirement <reqId> --expected-rev <n>` 并按返回 token 确认 | 未绑定前不得 ready，写门阻断 |
| `cursor-stale` | cursor 所属快照与当前版本不一致 | 全量重查或取新快照首屏 | 只读；cursor 不作授权证明 |
| `undo-blocked` | 具体字段 after 预期与当前值不符 | 保留当前内容，手动恢复或生成新操作 | 不覆盖冲突字段 |

退出码沿用 SPEC-031：`0` 成功或明确定义的部分结果（`status:'partial'`）、`1` 系统/运行失败、`2` 用法/参数/项目识别错误、`3` 陈旧基线（`base-stale`、`cursor-stale`、`plan-stale` 等）、`4` 需确认/授权/保护命中/超预算/撤回受阻（`needs-confirm`、`authorization-required`、`preserve-hit`、`over-budget`、`undo-blocked`、`baseline-required`、`host-auth-failed`、`approval-ignored`）。JSON 的 `ok/status/error.code/error.exitCode` 与进程退出码必须一致；`partial` 仅在命令明确定义可用部分结果时退出 0。

## 5. 设计方案

### 5.1 CLI 文法和输入 schema

1. `edit apply`、`edit diff`、`edit gate` 接受 SPEC-031 的裸操作数组和 `{ops:[...]}` 包裹形式，进入 service 前由 `normalizeOpsInput` 规范化为单一 `{ops, expect?, baseHash?, baseRev?, taskId?, candidateId?, opId?, note?}`。`loadJsonInput` 不再把数组判成语法错：JSON 语法错误 → `invalid-json`（`where:'input'`，`details.reason:'syntax'`）；合法 JSON 但结构不符（既非非空数组也非含 `ops` 数组的对象）→ `invalid-input`（`where:'ops'`，`details:{expected:'ops[] | {ops:[]}', actual: 顶层类型}`）。两者退出码均为 2。
2. `--dry-run` 与真实操作共享 `runOpsWrite` 的同一前置管线（§5.3），dry-run 只跳过提交/持久化。响应保留 `requestedBaseHash`、`currentBaseHash`、`baseMatch`（raw 相等）与 `contentMatch`（语义相等）；不得用当前 hash 替换请求 hash。错误 base → `base-stale` 退出码 3，与真实 apply/trial commit 一致。
3. 规范 task 旗标为 `--task <id>`。兼容期接受 `--task-id` 作为别名；两者同时出现且值不同 → `conflicting-options`（退出码 2，`where:'task'`）。所有 edit 写命令 help 必须显示 `--task`、`--task-id`（弃用）、`--candidate-id`、`--base-hash`、`--base-rev`、`--op-id`、`--confirm`、`--note`、`--dry-run`、`--json`。
4. 规范审片文法：`openfilm task review run --task <id> --target candidate:<id> --json`；状态查询 `openfilm task review status --task <id> --json`。`--input` 的内联 JSON 与 `@<path>` 形式、assessment schema、必填 `answer/state` 和合法枚举（`pass/fail/unknown/skip/unreviewed`）必须写在 help 中；参数校验一次返回全部可发现的缺项（`details.missing[]`）。
5. 规范交付文法：`openfilm task deliver --task <id> --delivery-id <id> --json`。若为兼容保留重复 `deliver` 子命令，只标弃用别名，不能成为唯一可运行形式。
6. `trial list` 的 `<trialId>` 改为可选：无参数列出项目内全部 trials 的候选（每项带 `trialId`）；给 `<trialId>` 只列该 trial；`--task-id` 过滤。`edit diff <ops.json>` 表示预演操作差异，历史由 `edit log` 查询。
7. 新增 `src/auto-edit/command-registry.mjs` 作为唯一文法来源：每族导出 `family`、`summary`、`sideEffects`（`readonly|candidate|task-draft|host-write|host-managed`）、`requires`（`host|renderer|none`）、`subcommands[]`（用法行、位置参数、选项与类型、必填/互斥、示例、退出码、next step）。`cli.mjs` 各 `*-HELP` 常量由 registry 渲染，短/长 help 同源；`plan --help`、`trial --help` 不再自循环。所有示例进入 parser smoke test（§7.1）。
8. `trial refresh` 语法：`openfilm trial refresh <candidateId> [--task-id <id>] [--trial-id <id>] [--reason <text>] [--json]`；显式重算用 `--new-revision --reason <text>`（见 §5.4）。
9. 顶层 USAGE（`bin/openfilm.mjs`）补 `openfilm auto-edit doctor --project <path> [--json]` 及 `trial list`、`trial refresh --new-revision` 说明。

### 5.2 Studio host 发现与授权安全

**发现（只读）。** 复用 `studio/client.mjs` 的 `running()` 语义，新建 `src/auto-edit/host-client.mjs`：

1. 读 `OPENFILM_HOME` 或默认 `~/.openfilm/run.json`：校验 `pid` 存活、`origin` 为 loopback（`127.0.0.1`/`localhost`/`[::1]`，仅 http/https）、`GET {origin}/api/health` 返回 `product:'openfilm-studio'` 且 `home` 与当前 home tag 一致、`version` 满足 CLI 支持的协议范围。
2. 无 `run.json` 时回退 `http://127.0.0.1:${OPENFILM_STUDIO_PORT || 4747}`，同样要求 health 的 `home` 匹配当前 home；不凭“端口可连接”判可信，不读取 `filmOrigin` 或页面 origin 作为写目标。
3. 非 loopback、home 不匹配、health 超时或版本不兼容分别报 `host-unavailable`（`details.reason: 'no-host'|'non-loopback'|'home-mismatch'|'version-incompatible'|'timeout'`，退出码 1，retryable）。不提供任意 URL/环境变量覆盖写目标；`OPENFILM_STUDIO_PORT` 只允许端口、不允许 host。

**身份。** 只发送 `x-studio-key`；身份由服务端 `authorize(req)` 决定，CLI 不自报 actor。

- 有 `OPENFILM_AGENT` 时：优先用 `run.json` 的 key（桌面 Studio 的 `keepKey` 模式只有 agent key）；无则用 `agentKeyOf(studioKey())`。
- 无 `OPENFILM_AGENT` 时：用 `studioKey()`（`~/.openfilm/key`，服务端判为 `person`）；若服务端返回 401 且 `run.json` 带 `keyKind:'agent'` 的 key，CLI 可以该 key 重试一次并在结果 `data.host.identity` 标 `'agent'`；agent 身份的写入按服务端 `requireDelegated` 处理，未开 autopilot 返回 `authorization-required` 退出码 4。
- key 不做 URL 参数、不写 argv/环境之外的日志、不进错误消息或 `nextActions`；doctor 只报告 `identity: 'person'|'agent'|null` 与来源（`studio-key`/`run-json`），不输出 key 片段。

**项目绑定。** CLI 用 `findProjectRoot` + `realpath` 规范化本地项目根；带 key 调 `GET /api/projects`（返回 `{projects:[...]}`），以 realpath 相等匹配项目项得到 `projectId` 与该项目的 `root`。无匹配 → `host-project-mismatch` 退出码 4（`expected` 本地根、`actual` Studio 已知根列表摘要）；不按 basename 或顺序猜测。有多个重复项时取 Studio 返回的规范项并报告 warning。

**写入路由（新增）。** `studio/server/auto-edit.mjs` 路由表增加：

- `POST /api/projects/{id}/auto-edit/edit/apply`，body `{ops, opId, baseHash?, baseRev?, rebase?, dryRun?, expect?, confirm?, note?, taskId?, candidateId?}`；
- `POST /api/projects/{id}/auto-edit/edit/undo`，body `{undoOf|opId, newOpId?, baseHash?, taskId?, candidateId?, confirm?, note?}`。

处理流程：校验 body 形态（同 §5.1 的 `normalizeOpsInput`）→ `hostContext(root,{caller,projectId})` 构造宿主上下文 → 无 `caller` 抛 `unauthenticated`（退出码 4，HTTP 401）→ `caller==='agent'` 时 `requireDelegated(host, 'edit.apply'|'edit.undo', extra)` 并走 `commitGrant`/`confirm` 校验；`person` 由已认证 key/会话授权但确认 token 仍必需 → 以 `authorize: host.authorize`、`requireHost: true`、`actor: actorOf(host)`、`policyRev` 调共享 `runOpsWrite`/`runUndo`。dry-run 走 `mode:'dry-run'` 授权预览：宿主返回 `{decision:'needs-confirm', confirm:{required:true,token,baseHash,opsHash,reasons}}` 而不抛错；真实 apply 无匹配 confirm 时抛 `needs-confirm`（退出码 4）。错误经既有 `httpStatusForError`/`errorResponse` 映射，保留 `code/exitCode/details`。

**CLI host client。** 导出 `discoverHost()`、`createHostAuthorize({action, command, projectRoot, ...})`、`hostRequest(route, body)`，实现 `plugins/edit/gate.mjs` 的 hostFn 契约：

- `edit.apply`（非 dry-run）→ `edit/apply`；`edit.dryRun` → 同路由带 `dryRun:true`；
- `edit.undo`/`trial.undo` → `edit/undo`；`trial.commit`、`task.*`、`review.*` 等既有动作 → 对应既有 auto-edit 路由（`task-commit`、`trial-candidates`、`task-reviews`、`task-deliver`、`operation-undo` 等），由 `action` 注册表映射。
- 网络失败/超时 → `host-unavailable`（retryable，退出码 1）并提示“用同一 op-id 重试会返回原 receipt，不要新建 op-id”；HTTP 401 → `host-auth-failed`（退出码 4）；403 → `authorization-required`（退出码 4）；409/422 按 `code` 映射 `base-stale`(3)/`preserve-hit`(4)/`needs-confirm`(4)/`over-budget`(4)/`undo-blocked`(4)；404 → `project-not-found` 或 `host-project-mismatch`；5xx → `host-error`（退出码 1，retryable）。
- `resolveHost(io)` 保持可注入（测试用）；CLI 入口在未注入且 `!opts.dryRun` 或需要授权预览时默认构造 host client。`edit gate` 的只读报告可以离线：只报告 `host.available`、`host.identity`、`host.projectBound`，不触发授权。

**doctor。** `src/auto-edit/doctor-cli.mjs` 只读输出 `data`：`project {root, filmHash, contentRev, projectId|null}`、`host {available, origin, pid, version, protocol, health, identity, identitySource, error?}`、`binding {projectId, matchedBy:'realpath'|null}`、`capabilities [{id, available, reason?}]`（`observe/context/sample/edit.dry-run/trial.propose/preview/edit.apply/edit.undo/trial.commit/task.review/task.deliver/renderer/ffmpeg/ffprobe`）、`missing[]`、`nextActions[]`。一条 check 失败不使整体失败：`status:'partial'` 退出 0；项目无法识别（无 `film.html`）退出 2。doctor 不写 `run.json`、不写工程、不发写请求。

### 5.3 统一保护门与基线绑定

新建共享守卫（落点 `src/auto-edit/guard.mjs`，内部复用 `edits.mjs` 现有 `checkGate`/`preserveHitsFor`/`preserveProjection` 逻辑，不再保留无人调用的副本）：

```text
runGuard({ root, before, after, ops, taskId, candidateId, plan, hostPolicy, actor })
  → { ok, hits[], affectedRanges[], outsideRanges[], checked: { task, plan, policy, locked, scope } }
```

调用方：`plugins/edit/apply.mjs` 的 `runOpsWrite`（dry-run 与 apply、diff/gate 报告）、`src/auto-edit/trials.mjs` 的 `commitCandidate`/`undoCommitted`、`studio/server/auto-edit.mjs` 的 `edit/apply`、`edit/undo`。

输入来源与规则：

- **task requirements**：由 `taskId` 读取任务（`tasks.mjs` 的读取函数；候选也带 `taskId`），传 `requirements` 和任务 `scope`/保护字段。`preserve-audio` 核对 clip 存在性、音频字段（`src/volume/fade/sound/speed/rawSpeed/disabled`）、track `muted/hidden`、时间线/源区间覆盖与映射、受影响窗口内其他音频的 `mixProjection`；`preserve-file` 核对绑定 SHA 与 `preserveProjection` 的文件绑定；其他 kind 保留既有 `checkGate` 行为，未知 kind 记 `unknown` 并阻断相关写。
- **批准 plan preserve**：`readPreserve(root)`（仅 `status==='approved'` 生效；未批准/缺失给 warning），`preserveHitsFor` 结果并入统一 `hits[]`，`source:'plan'`。
- **宿主 policy**：host authorize 返回的 policy 与 confirm 条件并入；agent 不可解除 user/task/plan 的保护。
- **锁定轨与 scope**：`checkLockedTracks`/`assertUnlockedTracks` 与事务 `scope` 统一在管线中先于任何写入执行。
- **区间**：半开区间 `[start,end)`；相邻不相交；跨窗口 clip 只检查真实受影响部分；纯观察/无变化 ops 不计命中。
- **命中 schema**（dry-run、apply error `details.hits`、trial commit、receipt 相同）：`{requirementId, source:'task'|'plan'|'host-policy'|'locked-track'|'scope', object:{clipId?, track?, path?, range?}, property, before, after, range:[start,end]|null, severity:'block'|'unknown'}`。命中时 `preserve-hit` 退出码 4，`retryable:false`。
- **管线顺序**（`runOpsWrite` 与 `prepareCandidateCommit` 共用）：`normalizeOpsInput` → 读当前 film（raw text + parsed value + `filmHash` + `contentHash`）→ base 校验（raw hash；format-only 见 §5.4）→ `applyOpsChecked` → `classifyChanges` → `runGuard` → 授权/确认（宿主在线；dry-run 为预览）→ 仅真实写入进入 `commitFilm`。
- dry-run 不写 ledger/intent/before-after；返回 `preserveHits/hits/affectedRanges/destructive/confirm/requestedBaseHash/currentBaseHash/baseMatch/contentMatch/warnings/nextActions`。`edit gate <ops>` 是只读报告：不抛 stale/preserve/locked/destructive，按同一管线把各检查结果写进 `report`，并给 `host.available`。

**preserve-file 基线绑定。** 任务 requirement 支持 `{id, kind:'preserve-file', path, sha256?, note?, reason?}`：

- `normalizeRequirements` 对可选的 `sha256`/`hash`/`expectedHash` 规范为 64 位小写 hex；`preserve-file` 必须带非空 `path`（项目相对 posix 路径），否则 `invalid-arguments` 退出码 2。
- 缺 `sha256` 的 `preserve-file` 在守卫中是 `baseline-required`（退出码 4，`details:{requirementId, path, nextActions}`），不是 warning；`task review`/`deliver` 对它的检查保持 `unverified`/`expected-hash-missing` 并指向绑定命令。
- 新增命令 `openfilm task bind-file --task <id> --requirement <reqId> --expected-rev <n> [--sha256 <hex>] [--confirm <token>] [--json]`（`tasks.mjs` `bindFileBaseline`，`task-cli.mjs` 分派）：
  1. 校验任务存在、`expectedRev === task.taskRev`（否则 `task-stale` 退出码 3）、requirement 存在且为 `preserve-file`、路径通过 `safeProjectPath` 且文件存在可读。
  2. 未给 `--sha256` 时计算文件当前 SHA-256、大小与 mtime；给了则以所给 hex 作为“用户指定版本摘要”，必须仍与实际读取一致才可绑定（不一致 → `file-changed` 退出码 4，不写）。
  3. 无 `--confirm` 或 token 不匹配：`needs-confirm` 退出码 4，`details.confirm={required:true, token, summary:{taskId, requirementId, path, sha256, size, expectedRev}}`；token 由 `confirmToken`（`edits.mjs`）对 `{action:'task.bind-file', ...summary}` 生成。
  4. 匹配后原子更新任务：requirement 写 `sha256/size/boundAt/boundBy/boundSource:'user-confirm'/boundRev`，`taskRev+1`、`seq+1`、`updatedAt`；`--confirm` 重放同一 token 且已有的绑定摘要相同 → 幂等返回原结果（`replayed:true`），不重复增 rev。
- 守卫与 review 读文件时重新 `sha256File`：与绑定不符 → `preserve-hit`（`source:'task'`，`property:'file-sha256'`，`expected` 绑定值，`actual` 当前值，`details.reason:'file-changed'`）退出码 4；绑定后 `task amend` 改动该 requirement 的 `path`/`sha256` 需清除旧绑定并重新 `bind-file`（amend 后该 requirement 回到 `baseline-required`），`taskRev`/`seq` 递增，旧候选/review 标 stale。

### 5.4 提交保真、撤回与版本

**字段级序列化。** `src/film-doc.mjs` 的 `filmHtml(value, before)` 改为属性级 patch：

- 未变 clip 继续复制旧文本（现有行为）。
- 被改 clip：从 layout 给出的旧 clip 标签文本出发，只重写逻辑值发生变化的属性；未变属性保留原始字节（`at="0"`、`24.200`、属性顺序、引号风格、多余空白都不动）；新增属性追加在末尾，删除属性只删对应片段；自闭合/子节点结构保持不变。
- 旧标签无法安全解析属性跨度（非标准写法、标签跨行含模板片段）→ 抛 `serialize-unsafe`（退出码 1，`where:'film.html'`，`details:{clipId}`），不退回整体 `clipTag(now)`。只有新插入的 clip 才用 `clipTag` 序列化。
- 无语义变化（parsed value 前后 `canonicalJson` 相等）返回 `noOp:true`，不写文件；即使 raw 文本因外部格式化而不同也不因本操作重写。

**raw 与语义版本。** `core.mjs` 增加 `semanticFilmValue(value)`（取 `readFilmFile` 解析后的 film value：stage/keyframes/tracks/clips 的规范化投影，不含注释、格式、属性顺序）、`filmContentHashOf(value)`（`hashCanonical` 的 sha256）与 `contentRevOf(hash)`（前 16 hex，带 `rev:` 前缀语义）。字段语义：

| 字段 | 含义 | 用途 |
| --- | --- | --- |
| `filmHash` / `rawHash` | `film.html` 原始字节 SHA-256（`sha256:<hex>`） | CAS、锁、op 目录、ledger `beforeHash/afterHash`、`--base-hash` |
| `filmRev` | 兼容字段：`filmHash` 的前 16 hex | 既有 receipt/事件展示；不用于 stale 判定 |
| `contentHash` / `contentRev` | 语义投影的规范化 hash 及其前 16 hex | 候选 stale 判定、receipt 语义版本、观测/doctor 展示 |

- 候选在 propose 时记录 `baseHash`（raw）与 `baseContentHash`。候选状态 `stale` 由语义与依赖决定：当前 `contentHash !== baseContentHash`，或依赖 `depsHash`/`taskRev`/renderer 版本变化 → `stale`（`stateReason` 指明原因）。仅 raw 变化而 `contentHash` 相等（外部纯格式化）不使候选 stale。
- `commitCandidate`/`commitFilm`：当前 raw 与候选 `baseHash` 相等 → 正常提交；不相等但 `contentHash === baseContentHash` → 允许在**当前原始文本**上重放 ops（`formatRebase:true`，receipt 记 `proposedBaseHash` 与 `baseHash:当前 raw`），字段级 patch 保留外部格式化；`contentHash` 也不等 → `base-stale` 退出码 3，不静默 rebase。
- `edit apply` 的 `--base-hash`/`--base-rev` 仍按 raw 精确校验；`--rebase` 仅在无候选的普通 `edit apply` 上按既有语义允许把 base 更新到当前 raw（warning 记录），候选提交永不 rebase。
- receipt/op-event 增加 `rawHashBefore/rawHashAfter`、`contentHashBefore/contentHashAfter`、`contentRevBefore/contentRevAfter`、`bytesChanged`、`semanticChanged`、`formatRebase?`、`proposedBaseHash?`；旧字段 `beforeHash/afterHash/filmHash/filmRev` 保留原义（raw）。旧 receipt 读取与 `reconcile` 兼容缺新字段的事件。

**撤回。** `planUndo`/`applyInverse` 产出的类型化逆操作经同一字段级序列化应用：按字段 before/after 生成逆 ops（含 `fields` 恢复 volume/fade/at/speed/等、`move`、`insert`、`track`、`stage`、`keyframes`、`captions` 既有覆盖），每个受影响字段先核对当前值等于该提交 after 预期；冲突 → `undo-blocked` 退出码 4，`details.{opId, conflicts:[{clipId, track, property, expected, actual}]}`，不写。往返验收：无并发时 undo 后原始字节 hash 与提交前相同；有无关并发时目标字段恢复、并发字段保留，不要求整文件回旧 hash。

**refresh 幂等。** `refreshCandidate(root, candidateId, opts)`：

- 只对 `stale`、`commit-failed` 刷新；`proposed` 且基线与依赖未变时返回自身（`replayed:true`，不再生成新候选）；`committing` → `reconcile-required`；`committed`/`discarded` → 原有错误。基线变化（contentHash 或 depsHash/taskRev）或 `--new-revision` 时生成新候选。
- 默认新 ID 确定性：`c_` + `sha256Hex(canonicalJson({kind:'refresh', parentCandidateId, taskId, trialId, ops:old.ops, baseHash:currentRaw, baseContentHash:currentContent, depsHash, taskRev, rendererRev, intent:'default'}))`.slice(0,12)。目标候选文件已存在且 `requestHash` 相同 → 返回已存在候选（`replayed:true`），不重写、不新增 `parentCandidateId` 链；不同 `requestHash` 的 ID 冲突（理论上仅哈希碰撞）→ `candidate-id-collision` 退出码 1。
- `--new-revision --reason <text>`：必须带非空 reason；新 ID 的规范化输入含 `intent:'explicit'`、`reason` 与 `revision`（该 parent 下已有 refresh revision 数 + 1）；`parentCandidateId` 指向被刷新候选，`refreshReason` 写入 `candidate.json`；旧候选保留不删。
- 记录 `rendererRev`（如有 renderer 信息）入 requestHash 输入，使 renderer/依赖版本变化自然得到新候选。
- 离线副作用仅限 `.film/auto-edit/trials/<trialId>/candidates/<newId>/` 与 trial 索引；不改 `film.html`。

### 5.5 老工程解析与观察一致性

- 时间线身份以解析后的 `film.html` 为准。`observation.mjs` 的 `projectFacts` 扩展读取：
  1. `.film/cards.json`（`cards.value.media`，现有）；
  2. manifest 与 `.film/assets.json`（现有 `readManifest`）；
  3. `.film/media.json` 的 `files` 映射（键为旧/新两种相对路径，值为 `{duration, sha256, ...}` 等已知字段，按实际 schema 取值）；
  4. `assets/library.json`（`schema:'openfilm.library/1'`）的 `entries[]`：建立 `path ↔ source` 双向 alias（仅当条目类型/媒体种类与引用用途相容）。
- **确定性解析顺序**（每步命中即停并记录 provenance）：(a) 项目相对 posix 路径精确匹配 `cards.json`/manifest/`assets.json` 键（含去掉 `./` 前缀后的规范键）；(b) `.film/media.json` `files` 精确键；(c) `library.json` alias 反查到的规范路径（再按 (a)(b) 查）；(d) 命中的文件若存在且通过 `safeProjectPath`，用 ffprobe 读取 duration/streams（超时上限如 5s，仅对确定路径，失败记录 `ffprobe-error`）。禁止按 basename、模糊匹配或大小写归一以外的方式猜测；同名多候选 → `ambiguous-path` 保持 unresolved。
- 每个解析出的字段带来源：`provenance: {duration:'cards'|'media'|'library-alias'|'ffprobe', sha256:'...', path:'...'}`；`source` 对外字段保持既有字符串，新增 `sourcePath`、`provenance` 不破坏旧字段。
- **计数恒等**：`film.clipCount = coverage.clips.total = resolvedCount + unresolvedCount`；每轨 `counts.clips` 之和等于 `film.clipCount`；同一源文件被多 clip 引用按 clip 数计。音轨 clip 不因缺 duration 或媒体类型字段而隐去：模型保留 `track.kind`、`stream`、`muted`、`audible`、`resolved`，unresolved 的音频 clip 计入 total 与 track counts，标 `resolved:false`。`readSnapshot` 的 `film` 与 `coverage.clips` 由同一 model 一次计算（不再一处用 `model.clips.length` 一处用 `total`）。
- 同一 unresolved item 在明细中只出现一次（按 `{clipId, path, reason}` 去重）；`summary` 给数量与原因计数，`warnings` 只引用计数或前 N 条摘要，不逐条复制耗尽 budget。
- 依赖未解析资源的危险操作（trim/remove/volume 等影响该 clip 或其保护区间的写）在守卫返回 `clip-unresolved`/`unknown-duration`（退出码 4，`retryable:false`，`details.items[]`），不猜时长。

### 5.6 sample 时间与音频语义

- 视频帧采样改为**单次解码**同时取帧与时间：`ffmpeg -hide_banner -nostats -ss <sourceTime> -i <abs> -frames:v 1 -vf "showinfo[,scale=w:-2]" -f image2 <tmp.png>`，从 stderr 解析 `showinfo` 的 `pts_time`（与生成 PNG 同一解码）；解析失败时不宣称精确。
- 响应 item 字段：`requestedTimelineTime`、`actualTimelineTime`、`sourceTargetTime`、`decodedPts`（数值或 null）、`timeBase`、`seekMethod:'input-seek'|'output-seek'|'none'`、`precision:'decoded-pts'|'frame-estimate'|'seek-estimate'|'unavailable'`、`output:{kind,path,cached,sha256}`、`clipId`、`track`、`source`、`sourceTime`、`gaps?`、`target`。保留旧字段名 `requestedTime/actualTime` 作为别名一版（同值），文档标注弃用。
- `precision` 规则：`decoded-pts` 仅当 showinfo 解析到 pts 且与 `actualTimelineTime = clipTimelineStart + (decodedPts - clipSourceStart)/speed` 可算（slow-motion/变速按 speed 换算）；否则若有 fps 用 `frame-estimate`（并给 `estimate:{fps, errorBound}`）；否则 `seek-estimate`（给 `estimate:{sourceTargetTime}`）。删除独立 `probePts` 作为“实际帧时间”的功能；若保留仅用于 metadata/关键帧提示，不得写入 `decodedPts`。整体 `overall` 只有全部 item 为 `decoded-pts` 且无 gap 时才为 `exact`/`pts` 语义。
- 音频：默认只导出未静音片段。跳过条件：`clip.disabled`、`!clip.hasOwnAudio`、`clip.muted === true`、`audible === false`、所属 track `muted`/`hidden`。`--include-muted`（`observe-cli` / `sample` 选项）才包含静音 clip，item 明确 `muted:true, audible:false, reason:'muted'|'track-muted'|'track-hidden'`。过滤掉的项不出现在 `items`，在 `skipped: {muted:n, disabled:n}` 汇总。
- 不可用的 mix：不再固定追加 `{kind:'mix', precision:'unavailable', output:null}` 占位项进 `items`；改为 `gaps:[{code:'mix-unavailable', message, stream:'mix'}]`；只有真的渲染了 mix 时才产出 `kind:'mix'` item（带输出 hash）。整体 `overall` 不因缺失 mix 降级视频/音频各自结论，但 `mixAvailable:false` 显式给出。
- 缓存键包含 `filmHash`、`contentRev`、`targetIdentity`、`stream`、`times`、`range`、`width`、`mode`、`includeMuted`、采样器版本；变更即换目录。

### 5.7 候选 diff 与 preview capability

- **统一差异 schema。** `changed` 是数组，每项 `{clipId: string|null, track: number|null, property: string, before, after, class:'removed'|'added'|'replaced'|'muted'|'shortened'|'moved'|'retimed'|'volume'|'fade'|'speed'|'source-range'|'timeline'|'track'|'stage'|'keyframes'|'captions'|'field', range:[start,end]|null}`。propose/`edit diff`/apply 输出/receipt 用同一函数 `changedEntries(beforeValue, afterValue, ops)` 生成（由 `diffFilm` 的 `raw.changed` 规范化而来）。覆盖 `volume`、`mute`（clip volume=0 与 track muted）、`fade`、`speed`、源区间 `time/sourceStart/sourceEnd`、成片位置 `at/track`、字幕引用（`captions.src`/内容）；`classes` 保留为按类汇总（每项带 `clipId`），不替代明细。`formatDiff` 文本补充每个属性行（`clipId property before -> after`），含 volume/fade。
- **capability 与产物一致。** `previewTarget` 先由 `previewCapability` 给基础判定；渲染完成后计算 effective capability：
  - `renderer` 维度：注入/可用的 renderer 存在且实际执行成功、返回 renderer id/version、目标 hash 与请求候选/主片 hash 相等、时间窗 `actualRange` 与请求一致或显式覆盖；
  - `outputs` 维度：`files.length > 0`、每个文件存在可读且带 `sha256`、mime/尺寸有效、帧/音频数与窗口相符（按模式定义）；
  - `deps` 维度：`depsStatus === 'complete'`（候选/旧目标按既有更严规则）；
  - 全部满足且基础 `cap.overall === 'exact'` → `capabilityOverall:'exact'`，`status:'exact'`；任一不满足 → `capabilityOverall:'partial'`（renderer 缺失或无任何输出 → `'unavailable'`），`status` 不得为 `'exact'`，`reasons[]` 加对应 `{dimension:'renderer'|'outputs'|'deps'|'range'|'target', code, message, severity}`；`files:[]` 永远不配 `exact`/`ready`。返回 `renderer:{id,version,executed:boolean,error?}` 与 `outputs:{files:n, hashes:n, verified:boolean}`；`render-unavailable` 进 `reasons` 与 `warnings`，`nextActions` 给 `provide-renderer` 与 `inspect-structural-diff`。
  - `previewKey` 纳入 `renderer` 实际 id/version、`candidateHash`、`baseHash`、`contentRev`、`includeMuted?`、`subtitleMode`、`mixMode`、`window`；`files` 的每个条目带 `sha256`；缓存条目记录 renderer 元数据，查询命中时校验。
  - 混音 `comparableToExport` 仅在 `mixMode==='full-mix'`、`normalized===true`、`depsStatus==='complete'` 且整体 exact 时为 true；局部预览不得声称完整混音/响度 exact。
- compare 缺 anchor、renderer、候选版本或有效时间窗 → 结构化 `status:'partial'` 或错误（`anchor-missing` 退出码 4 或 2 按输入归属），带 `nextActions`；不以空 warning 的 `ok:true` 表示比较成功。

### 5.8 JSON、错误、help 与日志

所有 CLI 的 `--json` 输出统一为 `openfilm.cli-result/2`：

```json
{
  "schema": "openfilm.cli-result/2",
  "command": "edit apply",
  "ok": false,
  "status": "error",
  "data": null,
  "error": {
    "code": "base-stale",
    "message": "film.html changed since the request was prepared",
    "retryable": true,
    "where": "baseHash",
    "expected": "sha256:…",
    "actual": "sha256:…",
    "exitCode": 3,
    "details": { "requestedBaseHash": "sha256:…", "currentBaseHash": "sha256:…", "contentMatch": false }
  },
  "warnings": [],
  "nextActions": [
    { "id": "observe-project", "summary": "重新观察当前工程与版本后再生成操作", "command": "openfilm observe --project <path> --json" }
  ]
}
```

- 顶层字段固定：`schema/command/ok/status/data/error?/warnings/nextActions`。`command` 用空格分隔的规范名（`edit apply`、`trial list`、`task review run`）；`status` 固定 `ok|partial|error`（不再用 `failed`，不再混入 `active` 等领域状态；领域状态放 `data`，如 `data.operationStatus`、`data.state`）。`ok === (status !== 'error')`。
- 成功/部分成功：`error` 省略；`data` 是命令载荷（原族 schema 的 `data` 对象整体进 `data`，并在 `data.familySchema` 保留如 `openfilm.edit/1` 供迁移期识别）。不再把 data 字段平铺到顶层。错误：`data` 可为 null 或错误携带的结构化摘要（如 `details` 内），`error` 含 `code/message/retryable/where/exitCode`，适用时 `expected/actual/details`。`error.exitCode` 必须等于进程退出码；`partial` 退出码 0。
- `nextActions` 项 `{id, summary, command?, studio?, requiresConfirm?}`；`id` 必须在 `command-registry.mjs` 的 `ACTIONS` 注册表中定义（含适用条件、说明、模板命令/Studio 路径）。错误响应自动从 `ERROR_ACTIONS[code]` 补默认动作（如 `host-unavailable` → `start-studio`、`run-auto-edit-doctor`（命令为 `openfilm auto-edit doctor --project <path> --json`）、`use-offline-candidate`；`base-stale` → `observe-project`、`refresh-candidate`；`plan-stale` → `observe-project`、`request-studio-approval`；`approval-ignored` → `request-studio-approval`；`baseline-required` → `bind-file-baseline`；`needs-confirm` → `confirm-with-token`；`authorization-required` → `request-studio-approval`；`undo-blocked` → `inspect-conflict`、`new-edit`；`cursor-stale` → `reopen-first-page`）；错误不得留空数组，registry 中的每个 action command 必须由 parser 接受。
- 覆盖范围：`observe`、`context`、`sample`、`task *`、`task review run|assess|status`、`task deliver`、`edit *`、`trial *`、`plan show`、`review status`、`experience *`、`auto-edit doctor`。顶层 `openfilm doctor`（环境体检）不在范围内。Studio HTTP API 的 envelope 保持既有 `openfilm.auto-edit/1`（`{schema, ok, status, data, error, warnings, nextActions}`）作为服务端 API；CLI host client 负责把 HTTP 响应解包并映射为 `openfilm.cli-result/2`，不要求 Studio 路由改协议。
- 迁移：一次性切到 `cli-result/2`，不做新旧顶层字段双发；旧消费者读取 `data`（原 `data` 载荷字段名不变）。实施时同步更新 `skills/openfilm/` 与 SPEC-031 示例中的 JSON 读取路径与命令文法。
- `--json` 模式 stdout 恰好一行 JSON（含末尾换行），`--help` 走 stdout 文本、不混 JSON；update checker、banner、keptNote、进度/警告全走 stderr；`--json` 时跳过网络更新检查。`formatContext`/`packContext` 的文本模式不受影响。

### 5.9 context 分页、状态和动作字典

- `--since` 指向的 cursor 与当前快照 `filmHash/contentRev/depsHash/taskRev/sessionId` 及 `filterHash`（含 `fields`、selection、view）匹配且 `diffState` 无差异时：`changes: []`、`changes.source: keptNote ? 'human' : 'none'`、不输出任何 `[unknown]` 行；`diffState(prev, cur)` 只在字段真正不同时产出 item，不再无条件 `source:'unknown'`。状态不匹配 → 走既有 reset 逻辑（`warnings:[{code:'cursor-reset', resetReason}]`）或 `cursor-stale` 退出码 3（当 cursor 未过期但快照不同且未允许 reset）。
- `--budget <n>` 单位固定为 **UTF-8 字节**（`Buffer.byteLength(text, 'utf8')`），在 `--help`、`openfilm.context/1` 输出的 `budget:{bytes, unit:'utf8-bytes', used}` 和 doctor 中写明；不引入 tokenizer。
- 分页与截断：材料/资源分页 `page:{limit, offset, total, omitted, nextCursor, complete}`；预算截断时若仍有未输出的同序资源且当前包含数 > 0 → `truncated:true, resumable:true, page:{omitted, nextCursor, complete:false}`，`nextCursor` 由 `encodeCursor` 绑定 `offset = 已输出数`、`filterHash`、`stateKey`；若单条资源自身超预算或无法按序续取 → `truncated:true, resumable:false, page.nextCursor:null, page.complete:false`，动作 `reduce-fields-or-raise-budget`。`nextCursor` 非 null 时必须能被下一次同命令调用消费并推进 offset。
- `--fields` 按查询资源校验：`FIELDS.project`（如 `film,tracks,clips,materials,tasks,candidates,changes`）、`FIELDS.material`（`id,path,duration,streams,role,provenance,resolved,reason`）、`FIELDS.window`（既有），未知字段 → `invalid-arguments` 退出码 2 并列出允许值。project 查询只返回选定投影（不把未请求的 clips/materials inventory 原样塞回），`queriedFields` 与实际返回的键一致（排序后比较）；`changes` 可被字段投影筛到 `{object,kind,fields,items}` 级别而不丢整个 `changes`。
- task `seq` 单调递增：`tasks.mjs` 进度 patch 与修订入口对显式 `seq` 只接受 `patchSeq === progress.seq + 1` 或调用方省略（自动 +1）；更小或更大的显式值 → `seq-regression`/`invalid-arguments`（退出码 2），幂等重放以请求摘要判等返回原结果、不重复写入、不回退状态。`taskRev` CAS 用于 amend/bind/review/deliver/commit/resume/reconcile；payload 校验先于任何写入。
- `task create` 的 `nextActions` 至少给 `observe-project`、`propose-candidate`（带 taskId）等可执行项；动作 ID 全部有 registry 定义，测试遍历所有输出中的 `nextActions[].id` 均在 `ACTIONS` 中。

### 5.10 涉及模块和风险

下表已对照 `.worktrees/feat/R-531-auto-edit` @ `42bf0a9` 核对（路径相对 `packages/openfilm/`）。

| 模块 | 设计改动 | 主要风险 |
| --- | --- | --- |
| `src/auto-edit/guard.mjs`（新）、`edits.mjs`、`plugins/edit/apply.mjs`、`plugins/edit/gate.mjs`、`src/auto-edit/trials.mjs` | 统一 `runGuard` 接入 `runOpsWrite`（dry-run/apply/diff/gate）与 `commitCandidate`/`undoCommitted`；task/plan/host 三源保护合并 | dry-run 与 commit 仍分叉；用跨命令差分测试防回归；`checkGate` 旧测试保持 |
| `src/auto-edit/edits.mjs`、`src/film-doc.mjs`、`src/auto-edit/commit.mjs`、`src/auto-edit/core.mjs`、`plugins/edit/diff.mjs` | 属性级 patch、raw/content hash、receipt 新字段、统一 `changed[]`、类型化逆操作 | 旧 receipt 重放兼容；ledger 历史不可改写；序列化无法安全 patch 时 fail-closed |
| `src/auto-edit/observation.mjs`、`src/auto-edit/observe-cli.mjs` | media/library alias 解析 + provenance、ffprobe 补全、计数恒等、showinfo 单次解码、静音筛选、mix gap | 路径 traversal、同名歧义、探测超时；不猜 duration/PTS |
| `src/auto-edit/preview.mjs`、`src/auto-edit/trial-cli.mjs`、`src/auto-edit/trials.mjs` | effective capability、cache key/产物 hash、确定性 refresh、trial list 可选参数 | cache key 漏 candidate/dependency/renderer rev；候选目录并发写 |
| `src/auto-edit/context.mjs`、`src/auto-edit/context-cli.mjs`、`src/auto-edit/tasks.mjs`、`src/auto-edit/task-cli.mjs`、`src/auto-edit/review.mjs` | cursor/filterHash、UTF-8 字节 budget、可续取分页、按资源 fields、seq 单调、bind-file 与 baseline-required | 旧 Agent 消费方依赖既有字段；迁移期以 `data.familySchema` 辅助 |
| `src/auto-edit/command-registry.mjs`（新）、`core.mjs`、`cli.mjs`、各 `*-cli.mjs`、`bin/openfilm.mjs` | registry 驱动 help/示例/actions、`openfilm.cli-result/2`、`auto-edit doctor` 族、`--task` 别名与冲突、裸 ops 数组 | 一次性迁移面广；用 envelope 契约测试逐命令覆盖 |

### 5.11 已批准计划的 stale 检查

- `openfilm plan check` 必须区分格式/结构错误、过期、已批准但基线 stale 和有效状态。已批准计划所绑定的主片语义版本或其必要依赖版本与当前工程不一致时，返回 `status:'error'`、`error.code:'plan-stale'`、计划基线和当前基线摘要，并以退出码 `3` 结束。该状态不得仅作为普通 warning，也不得因曾经获批而继续返回通过。
- `plan check` 只读，不自动改基线、不自动 refresh、不自动重新批准。`nextActions` 必须引导重新观测/修订并由有权限的主体重新批准，且每个 action ID 均由 command registry 注册。
- 对 `draft`、`rejected`、`expired`、`invalid` 等状态沿用各自状态语义，不把它们混同成 `plan-stale`。帮助文案、文本结果和 JSON 结果使用同一状态定义。

### 5.12 copilot 下的 approve 结果

- CLI/agent 在 copilot 模式提交 approve，但当前模式不允许形成有效审批时，不得返回成功退出码。结果必须明确包含 `approvalOutcome:'ignored'`、`reason:'copilot-mode'`、实际计划状态仍为 `pending`、`effectiveDecision:null`，并返回 `approval-ignored` 错误与退出码 `4`。
- 请求不得写入批准记录、改变计划状态或伪造审批主体。重复相同请求应得到相同 ignored 结果，不产生审批副作用。
- 真正批准只可来自具备权限的宿主/用户路径。对调用者显示的提示说明如何转到有效审批入口，且不得把忽略结果格式化成“approved”。

### 5.13 中文材料查询和零命中诊断

- `context material --query` 的搜索范围是已注册的材料字段类别：`file-name`、`human-description`、`transcript`、`generation-prompt`、`model-description`。在这些已声明字段中出现的中文文本必须可按 Unicode 文本查询；至少覆盖素材卡/资产元数据中已支持的名称、标题、描述、备注、标签和摘要字段别名。不得承诺搜索任意未注册字段或媒体二进制内容。
- 搜索无匹配是合法查询结果，可保持退出码 `0`。结果必须区分“成功搜索但零命中”和“索引/字段无法读取”，并报告本次搜索的类别、注册文件数、可搜索字段数及跳过原因，避免把零命中解释成检索成功覆盖了全部内容。
- Wingman 回归 fixture 应包含中文文件名、中文描述和仅存在于不支持字段的中文文本。前两类命中，最后一类明确显示未索引原因；若 Wingman 实际使用的中文描述键不在当前别名表中，先登记该键及其类别，再加入搜索。

### 5.14 Studio health 的 protocol 协商

- `GET /api/health` 返回 `protocol:'openfilm.auto-edit/1'`，并与 `product`、`version`、`home` 同时提供。CLI 按协议兼容范围校验该字段；产品版本仅供展示与诊断，不能单独替代 API protocol 协商。
- health 缺少 protocol、protocol 无效或不兼容时，doctor 返回可区分的诊断原因；只读操作可继续，所有依赖该协议的 host 写入 fail-closed。恢复动作指向升级/匹配 Studio 与 CLI 版本，不允许通过手工指定任意 host 绕过。
- `app` 字段可选且只表示服务是否由桌面应用托管。`app:false` 仍可能是有效的 Studio HTTP 宿主，宿主可用性根据 loopback、home、身份、项目绑定和 protocol 判断。
| `src/auto-edit/host-client.mjs`（新）、`plugins/edit/gate.mjs`、`studio/server/auto-edit.mjs`、`studio/client.mjs` | loopback 发现/身份/项目 realpath 绑定、新增 `edit/apply` 与 `edit/undo` 路由、错误映射、op-id 重试指引 | 本地 key 泄漏、跨项目误路由、超时重复提交；测试强制仅 loopback 与 key 不入日志 |

## 6. 兼容、迁移与回滚

- **工程格式：** 不要求迁移 Wingman。兼容读取旧 cards/assets/media/library schema；observe 不暗中改写 manifest。任何自动补清单另设显式可撤销命令（不属于本文范围）。
- **命令：** `--task-id` 和旧交付文法短期作为别名；冲突参数 fail-fast（`conflicting-options`）。弃用提示仅在人类模式输出，JSON 模式不加噪声。
- **JSON：** 一次性切到 `openfilm.cli-result/2`；`data` 内保留原载荷与 `familySchema` 标识。Studio HTTP API 保持 `openfilm.auto-edit/1`，由 CLI host client 适配。已知外部消费者在实施计划中列清单并加读取测试。
- **候选与账本：** refresh 不删除旧候选；候选 stale 仅按语义/依赖规则改变派生状态；op-id、receipt 和 `ops.jsonl` 历史不可重写；旧事件缺 raw/content 新字段时按 `beforeHash/afterHash` 回填读取。
- **事务回滚：** 提交继续保留 before/after 原始字节证据（现有 op 目录 `before.html/after.html`）。发生 serializer/undo 缺陷时先停止新写、按 op-id 对账、检查目标字段，再选择字段级恢复；禁止用旧整片文件覆盖用户后续修改。
- **功能降级：** host、旧项目解析、renderer、保护门可分开灰度；保护门异常（无法读取 task/plan/宿主策略）时受控写拒绝，绝不回退为无门禁写入。关闭 renderer exact 时保留候选与结构 diff。

## 7. 测试与验收

### 7.1 自动化回归矩阵

- [ ] 裸 ops 数组和 `{ops:[]}` 都可解析；JSON 语法错（`invalid-json`）与合法结构错（`invalid-input`）返回不同 code/where/details。
- [ ] dry-run、真实 apply、trial commit 对错误 baseHash 返回一致 `base-stale`（退出码 3）；保留 requested/current hash 且 film/ledger 字节不变。
- [ ] 无 host 时所有主片写命令拒绝；断言 film 原字节、ledger、task progress 不变。候选/草稿/缓存仅变更许可目录。
- [ ] host client 仅访问 loopback 且校验 health home；非 loopback 配置与 home 不匹配被拒绝；key 不出现在 argv/stdout/stderr/响应；401/403/409/422/5xx 映射到约定 code 与退出码。
- [ ] `auto-edit doctor` 只读：无 host、host 在线（person/agent）、项目未在 Studio 登记三种情况输出一致结构，工程字节与 `run.json` 不变。
- [ ] HTTP `edit/apply`/`edit/undo`：未认证 401、agent 未开 autopilot `authorization-required`、person 需 confirm token、成功后仅一次 ledger 记账；同 op-id 重试返回原 receipt。
- [ ] 相同 refresh 输入得到相同 candidate ID/hash 并 `replayed:true`；输入/base/taskRev/deps/renderer 变化或 `--new-revision --reason` 产生新不可变候选且保留旧候选。
- [ ] task preserve 与 plan preserve 分别及共同覆盖 trim/remove/volume/mute/fade/移动；命中区间边界、非相交、unknown 映射、`hits[]` schema 在 dry-run/apply/commit/receipt 一致。
- [ ] preserve-file 未绑定返回 `baseline-required` 退出码 4；`task bind-file` token 确认、幂等重放、taskRev/seq 递增；绑定后文件变化 `preserve-hit`；amend 改动后回到未绑定。
- [ ] 仅改 volume 不碰 `at=0`/`24.200` 等无关字节；新插入 clip 才用 `clipTag`；无安全 patch 路径抛 `serialize-unsafe` 不改文件；无并发时 undo 恢复原始字节 hash；无关并发保留；同字段并发 `undo-blocked`。
- [ ] format-only 外部改动使 rawHash 变化、contentHash 不变：候选不 stale、commit 以 `formatRebase:true` 在当前文本重放且 receipt 记双版本；语义变化则 `base-stale`。
- [ ] Wingman fixture（合成 + 真实副本可选）的 VO 经 media/library alias 确定性解析或给明确路径原因；缺文件/重名/ffprobe 失败仍 unresolved；`clipCount = coverage.clips.total = resolved+unresolved`、track 计数恒等、sound clips 可见且带 muted/audible。
- [ ] sample 图像与 `decodedPts` 来自同一次解码（fake ffmpeg 捕获参数与 showinfo stderr）；无法解析 PTS 时不标 `decoded-pts`；静音流默认过滤，`--include-muted` 带 `muted/audible` 标签；无 mix 时 `gaps` 有 `mix-unavailable` 且无占位 item。
- [ ] 无 renderer 时 `files:[]`、`capabilityOverall` 非 exact；注入 renderer 但失败/产物缺 hash/窗口不符时降级并给 reason；成功 renderer 的候选 hash、依赖、时间窗与产物 metadata 一致；cache key 区分 renderer/candidate/deps 版本。
- [ ] propose/diff/receipt 对 volume、mute、fade、speed、源范围、成片位置、字幕引用用相同 `changed[]` 条目 schema；`formatDiff` 打印 volume/fade。
- [ ] 所有 `--json` 命令输出单行 `openfilm.cli-result/2`：`status` 仅 `ok|partial|error`、`ok` 与 status 一致、`error.exitCode` 等于进程退出码、错误 `nextActions` 非空且 `id` 均在 registry；`--json` 时 stdout 无 banner/更新提示。
- [ ] 每个 `nextActions[].id` 都能在 command registry 找到且带可执行恢复动作；`host-unavailable` 的 doctor action 对应实际实现的 `openfilm auto-edit doctor --project <path> --json`。不存在的子命令不得出现在文本或 JSON 错误提示中。
- [ ] command registry 的每个示例由对应 parser 解析通过（review/deliver/apply/flags/trial list/plan/doctor）；`--help` 文本由 registry 渲染；`--task` 与 `--task-id` 冲突报 `conflicting-options`。
- [ ] `openfilm plan --help`、`openfilm plan help` 与 `openfilm plan -h` 的帮助内容来自同一注册定义，均展示完整帮助且不存在自我引用循环。
- [ ] 已批准 plan 基线 stale 时 `plan check` 返回 `plan-stale`、退出码 3、请求/当前版本与可执行恢复动作；只读检查不改 plan、film 或审批记录。有效、expired、invalid 和 stale fixture 分别验证。
- [ ] copilot 模式由 CLI/agent 调用 approve 返回 `approvalOutcome:'ignored'`、`effectiveDecision:null`、`approval-ignored` 与退出码 4；plan 仍 pending，审批账本/事件不新增；人类有效审批路径仍通过原 host 授权验证。
- [ ] Wingman 的 44 个注册文件 fixture 覆盖中英文 filename 和已支持描述字段。中文查询命中已支持字段；零命中仍退出 0，但输出检索类别、注册/可搜索计数和未索引原因；未注册字段不得被静默计为已检索。
- [ ] `/api/health` 含受支持的 API `protocol` 且 doctor 正确区分兼容、不兼容、缺字段；`app:false` 不单独导致 host-unavailable；协议不兼容时 host 写入拒绝且读操作可用。
- [ ] context 无变化返回 `changes: []`/`source:'none'`；budget 截断可续时 `page.nextCursor` 可被下一次调用消费并推进 offset，不可续时 `resumable:false` + 动作；`--fields` 按资源校验且 `queriedFields` 与返回一致；stale cursor 正确 reset/报错；budget 单位在输出与 help 中标明。
- [ ] task `seq` 显式回退被拒、自动递增；幂等重放不重复记账不回退；`taskRev` CAS 冲突 `task-stale` 退出码 3。
- [ ] `pnpm check:docs` 校验新增文档链接/ID；命令样例 parser 校验作为代码测试实施。

### 7.2 手工端到端验收

- [ ] Windows 纯终端无 Studio：运行 `openfilm auto-edit doctor`、observe、propose、preview、所有 edit 写命令与 trial commit；受控写拒绝并给出 host 相关 nextActions，film 原 MD5 不变，能力说明准确。
- [ ] Windows Studio 登录并打开目标项目：CLI 发起需确认提交（person key）；拒绝授权、错误 token、stale base 不改片；正确确认只提交一次。
- [ ] 模拟宿主已经提交但响应超时，用同 op-id 重试只返回原 receipt；不同 op-id 对已提交候选返回已提交冲突。
- [ ] commit/undo 只更目标属性；再制造无关字段与同字段并发，分别验证保留和阻断；外部格式化后再提交候选验证 formatRebase。
- [ ] 对 Wingman 副本（`D:\tmp\wingman-autoedit` 的只读副本）跑 observe/context/sample/preview，逐条核对 VO、source paths、PTS、音轨、计数、保护和 renderer 产物；原工程只读阶段字节不变。
- [ ] 覆盖有/无 host、renderer、assets/media/library manifest、文件缺失、字幕中途修改、cursor 过期等组合，检查恢复步骤可执行。
- [ ] CLI、HTTP 路由和桌面 IPC 对相同请求走同一 service/auth/guard/CAS/预算规则，而非只 mock CLI `authorize`。
- [ ] 在可用 Windows 桌面环境实际启动 Studio 并执行一次 renderer-backed sheet/mix preview，确认产物非空且 capability 与产物一致；当前 `render-unavailable` 记录为未验收，不能宣称预览已通过真实 renderer 验证。
- [ ] 单独对 PlanCard 做桌面交互 smoke test，确认卡片实际渲染，并以 `OPENFILM_PLAN_CARD=0` 启动验证关闭开关。此项归 SPEC-022/023 桌面验收记录，不作为 R-536 的代码范围。
- [ ] Windows `best-effort` 与至少一种支持强 durability 的平台分别验收，不把单平台结果外推。

### 7.3 完成门槛

不能以单测通过宣告 R-536 完成。必须通过 P0 正确性/安全项、CLI→Studio 核心端到端确认/拒绝/重放、旧工程观测和真实 renderer 能力声明；命令示例与 parser 一致；计划 stale 与 copilot approve 返回符合本节契约；相关测试、typecheck、`pnpm check:docs` 通过。能力缺失时系统必须安全降级，不能用 `exact/ready/ok` 隐藏缺口。真实桌面 renderer 验收仍未完成时，只能报告为未验证。

## 8. 分期实施建议

| 阶段 | 范围 | 退出条件 |
| --- | --- | --- |
| P0 · 写入正确性 | dry-run base 校验、统一守卫（`runGuard`）、字段级事务/undo、raw/content 版本、diff 正确性、preserve-file 绑定 | stale/guard/并发/字节保真/bind-file 用例通过；任何歧义写入 fail-closed |
| P0 · 观测与预览可信 | Wingman media/library resolver、计数恒等、showinfo 单次解码、静音筛选、effective capability | fixture 计数闭合、VO 可解析或给明确原因、exact 仅有真实产物 |
| P1 · CLI/Studio 闭环 | `auto-edit doctor`、host client、`edit/apply` 与 `edit/undo` 路由、身份与项目绑定、op-id 对账 | host E2E 的确认/拒绝/重放全部通过 |
| P1 · Agent 命令协议 | command registry、help/示例、`openfilm.cli-result/2`、错误 actions、diff、refresh 幂等、trial list | 示例由 parser 校验；所有 JSON 命令契约一致 |
| P2 · context/边缘体验 | cursor/budget/fields、seq 单调、平台 durability、音频采样选项 | 无变化不造 change；截断可续或明确不可续 |

P0 的两条可并行，但任何写入正确性或预览能力误报都未修复前，不对外承诺安全自动剪辑。CLI host 闭环完成前，受控提交持续关闭。任务拆分、文件落点、测试文件与逐任务验证命令见[实施计划](../plans/2026-12-18-agent-autoedit-contract-hardening.zh-CN.md)。

## 9. 评审结论（原开放问题已决）

以下 7 项在 2026-12-18 评审中对照分支代码定稿；实施中若发现与代码事实冲突，须回到本文更新决定而不是在计划里静默改向。

| 问题 | 决定 | 依据 / 所需证据 |
| --- | --- | --- |
| CLI 连接 Studio 选 IPC 还是 loopback HTTP | **loopback HTTP**，复用 `studio/client.mjs running()` 的 `run.json`+health home 校验与 `x-studio-key` person/agent 语义；新增 `edit/apply`、`edit/undo` 两个 POST 路由；不新增 token 类型、不接受任意 URL/非 loopback；项目按 `/api/projects` realpath 匹配 | 桌面 app 的 Studio 已用 `advertise` 写 `run.json`（`keepKey` 只含 agent key），独立 CLI 进程无法走 Electron IPC；现有 `authorize()` 已区分 person/agent，`requireDelegated` 已覆盖 agent 写入；缺的只是编辑写路由与 CLI client |
| 是否立即迁移 `cli-result/2` | **一次性迁移**；`status` 固定 `ok|partial|error`，`error` 带 `exitCode/details`；原载荷整体进 `data` 并保留 `data.familySchema`；不双发旧顶层字段；Studio HTTP 保持 `openfilm.auto-edit/1` 由 client 解包 | 现有族 schema 有 6+ 种且错误丢失 `exitCode`/`data`；一次性迁移可由 envelope 契约测试逐命令锁定，双发会让“单一协议”目标失效 |
| `filmHash` 与格式化变更关系 | 保留 `filmHash` 为 raw 字节 CAS；新增语义 `contentHash/contentRev`；候选 stale 与 commit 重放按语义判定，raw 仅纯格式化变化时 `formatRebase:true`；receipt 双版本 | `filmHtml` 当前对改过的 clip 整体重序列化，`at=0`/`24.200` 被规整；CAS 必须对 raw 以防覆盖并发写，但候选失效不应由格式差异触发 |
| preserve-file 如何确认 | 新增 `openfilm task bind-file --task --requirement --expected-rev [--sha256] [--confirm]`；`confirmToken` 绑定 `{taskId, requirementId, path, sha256, size, expectedRev}`；未绑定守卫返回 `baseline-required` 退出码 4；绑定写 task 活动数据并增 `taskRev/seq`；amend 改动清绑定 | 现有 `normalizeRequirements` 无 sha 字段、`review.mjs` 只给 `expected-hash-missing` unverified、无恢复命令；`edits.mjs` 已有 `confirmToken`/`preserveProjection` 可复用 |
| refresh 如何表达显式重算 | 默认确定性 candidate ID（输入含 parent/ops/baseHash/contentHash/depsHash/taskRev/rendererRev/intent），存在即重放；`--new-revision --reason <text>` 才生成新 revision 并保留旧候选；`proposed` 且未变直接返回自身 | 现有 `refreshCandidate` 用 `randomId('c')` 且只接受 stale/commit-failed；幂等需确定性 ID 与 requestHash 比对 |
| context budget 单位 | **UTF-8 字节**，在 help、输出 `budget.unit:'utf8-bytes'` 与 doctor 中固定；预算截断可续给 `page.nextCursor`，不可续标 `resumable:false` 并给 `reduce-fields-or-raise-budget` | 现有 `formatContext`/`packContext` 已按字节打包，沿用最一致；tokenizer 会引入模型依赖且跨版本不稳定 |
| 旧工程文件定位范围 | 确定性顺序：精确项目相对路径（cards/manifest/assets）→ `.film/media.json` `files` → `assets/library.json` `path↔source` alias → 对已定位且存在的文件 ffprobe 补 duration/streams；记 provenance；禁止模糊 basename，同名歧义保持 unresolved | Wingman 的 `.film/media.json`（56 键含旧/新路径）与 `assets/library.json`（`entries[].path↔source`）提供确定性映射；`projectFacts` 目前不读这两个文件 |

补充决定（评审新增，非原开放问题）：

- **doctor 命名**：新增 `openfilm auto-edit doctor --project <path> [--json]`（新 `auto-edit` 族，路由在 `bin/openfilm.mjs` 固定选项解析器之前）；现有 `openfilm doctor` 环境体检不改。
- **`trial list`**：`<trialId>` 改为可选，无参数列项目内全部 trials 候选；保持 `--task-id` 过滤与位置参数兼容。
- **`edit apply` 裸 ops 数组**：在 `loadJsonInput` 层区分语法错与结构错，并接受数组输入。
- **task `seq`**：显式更低的 `seq` 拒绝，自动递增 +1；幂等重放按请求摘要返回原结果。
- **`checkGate` 地位**：升级为共享 `runGuard` 的内部实现并由 `runOpsWrite`/`commitCandidate` 真正调用；不再保留无人调用的导出作为“已完成”。

## 10. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-12-18 | 新增 R-536 / SPEC-032 草案 | 将 feat/R-531-auto-edit 的巡检问题转换为后续修改与验收基线 |
| 2026-12-18 | 评审修订：状态改 `待审`；补 §1.3 代码复核；拍板原 §9 全部 7 个开放问题并加 5 项补充决定；细化 §3.2/§5.1–§5.10 的落点、字段与规则；修正 §5.8 JSON 示例引号与 `status:'error'`；证据边界改为已对照 `.worktrees/feat/R-531-auto-edit` @ `42bf0a9` 核对；新增[实施计划](../plans/2026-12-18-agent-autoedit-contract-hardening.zh-CN.md) | 评审并完善为可实施的文档 |
| 2026-12-22 | 加入开发分支巡检补充：计划 stale 检查、copilot approve 返回、中文材料查询和 health protocol 协商；细化错误 action/help 契约与 renderer/桌面验收边界 | 将本轮报告中尚未明确覆盖的契约与未验证项纳入 R-536；证据仍需在目标提交上复测 |
| 2026-12-22 | 基线统一：R-531/R-536 已合入 `dev`，SPEC-032 与实施计划纳入版本库，主工作树同步到 `dev`；`implementation` 改为 `部分实现`（真实 Studio/renderer/桌面验收仍开放） | 避免以历史检出 `20e7b81` 或未合并分支口径评估实现覆盖率 |
