---
id: SPEC-031
type: spec
status: 待审
implementation: 已实现
date: 2026-12-16
related: [SPEC-030, SPEC-029, SPEC-019, SPEC-023, SPEC-024, SPEC-025, SPEC-026, SPEC-027, SPEC-028, R-531, R-532, R-533, R-534, R-535, ADR-019, RES-025, RES-026]
---

# OpenFilm 全自动剪片详细设计

> 本文细化 [SPEC-030 全自动剪片指导性设计](2026-12-16-autonomous-editing-design.zh-CN.md) 登记的 R-531～535，并作为观察接口、提交事务和任务级审片的唯一详细契约。适用于桌面宿主、第三方 Harness、CLI 和 Studio。实现基线为 `dev`；新增命令、字段、路由、目录与性能预算已随 R-531 合入 `dev`（最初在 `feat/R-531-auto-edit`；2026-12-22 基线统一），现有代码验证范围见 §1。

| 要评审的决策 | 阅读位置 | 对应验收 |
| --- | --- | --- |
| 用什么版本恢复任务，如何处理用户中途修改 | §2～3 任务与数据契约 | T03、T06、T10 |
| 能否取到同一份素材、声音与真实时间位置 | §4 观察，§5 上下文 | T01～05 |
| 能否低成本生成候选、比较和撤回 | §6 试剪与提交 | T06～10 |
| 哪些内容由 Agent 复看，怎样证明交付完成 | §7 审片与交付 | T11～13 |
| 怎样持续积累有用的经验，又保留创作选择 | §8 经验库与两个循环 | T14～15 |
| 从单个切点到 30 秒成片如何集成，失败时如何停稳 | §9～10 端到端流程与测试 | E1、E2、E3 |

## 1. 现象与证据

用户选中一段访谈，要求「开门的画面早一点，留住他说的最后几个字，我刚改好的字幕别动」。完成这次任务需要同时回答四个问题。可以改哪条轨？原声怎样延续？预览对应哪份字幕？用户在试剪期间改了字幕，该基于哪一版继续？

### 1.1 先验证现有内核能完成的部分

下面是一份可直接传给 `filmHtml` 的 `FilmValue`。样例刻意将人声放到独立音轨，两条画面片段的音量均为零。字幕使用独立的 VTT 文件。

```json
{
  "stage": {"w": 1920, "h": 1080},
  "tracks": [
    {"clips": [
      {"id": "face", "src": "assets/talk.mp4", "time": [2, 10.73], "volume": 0},
      {"id": "door", "src": "assets/door.mp4", "at": 8.73, "time": [12, 15.27], "volume": 0}
    ]},
    {"clips": [{"id": "a2", "src": "assets/talk.mp4", "sound": true, "time": [2, 14]}]},
    {"clips": [], "captions": {"src": "captions/zh.vtt"}}
  ]
}
```

候选 A 使用现有 `props` 操作。三个修改一起提交给编辑内核。缩短人物画面，提前开门片段的成片起点，同时把开门素材的源入点前移相同长度。这样门打开之后的动作仍与原版同步。

```json
[
  {"op": "props", "edits": [
    {"clip": "face", "prop": "end", "value": 10.4},
    {"clip": "door", "prop": "at", "value": 8.4},
    {"clip": "door", "prop": "start", "value": 11.67}
  ]}
]
```

在 `dev` 内存中实测 `filmHtml → readFilmFile → applyOps → filmHtml → readFilmFile`，对每个候选分别深拷贝原始 `value`，序列化时保留原始 HTML 作为第二个参数。用 `clipSpan` 按各源时长 20 秒核算区间，用 `revOf` 取得版本。B 将上述三个值依次换为 `10.60`、`8.60`、`11.87`。

| 版本 | 人物画面结束 | 开门源入点 | 开门画面结束 | 主片文本版本 |
| --- | ---: | ---: | ---: | --- |
| 原版 | 8.73 s | 12.00 s | 12.00 s | `9021553a5ff87910` |
| A | 8.40 s | 11.67 s | 12.00 s | `0f52cab7535aac3d` |
| B | 8.60 s | 11.87 s | 12.00 s | `8a0cb0476729a4d1` |

两版读回的 `a2` 和字幕轨声明均与原版一致。这验证了时间线表达、编辑和序列化。实验没有解码真实媒体、读取 VTT 内容或试听混音。以上版本值仅适用于该样例与序列化版本。若原声仍绑在人物视频上，先由 Agent 明确选择拆出原声或改用其他接法，预演要报告声音变化。

### 1.2 设计要补齐的接缝

以下路径除桌面端和另有说明者外，均相对 `packages/openfilm/`。

| 已核对的实现 | 对详细设计的约束 |
| --- | --- |
| `src/workspace.mjs:59` 与 `src/breakdown-cli.mjs:924` 按区间端点计数 | 旧 `used` 保留原义，另给完整的相交查询。部分重叠反例见 [SPEC-029 §1.2](2026-12-16-mechanical-observation-design.zh-CN.md) |
| `src/look.mjs:545`、`src/look-json.mjs:48`、`src/breakdown-cli.mjs:787` 的输出存在字幕入口与证据 ID 遗漏 | 先贯通已有证据。只读摘要独立于取样、建卡和增强 |
| `studio/server/ops.mjs:102` 在输入上执行编辑，`studio/server/film.mjs:152` 允许部分操作按新版本重放 | 每个候选独享副本。正式提交时严格核对基线，重建候选产生新 ID |
| `studio/server/history-previews.mjs:12` 的已保存版本预览在 Windows 和 Linux 上复制完整工程 | 高频试剪只保存候选 HTML、差异和依赖清单，按需读取媒体 |
| `apps/desktop/chat/src/App.tsx:879`、`:986` 和 `apps/desktop/src/local-agents-ipc.mjs:362` 已有消息准备、插话降级、图片过滤和提示日志 | 在实际发送前准备上下文，排队重发要刷新。新增材料与普通提示日志分开 |
| `studio/server/film.mjs:30` 的 `revOf` 只看主片文本。`src/render-resume.mjs:56` 对大文件使用文件属性 | 主片文本、素材内容、渲染配置分别标识。正式核验需要内容依据 |

## 2. 目标、职责与调用边界

同一组工程事实供桌面和终端查询。Agent 可以直接查看一个明确的片段，也可以从简报生成初剪。人只委托局部改动时，无需补齐整片计划。执行层在提交处保护授权范围和用户修改，保留因证据不足而暂停的进度。机械层接受明确坐标与操作，跳切、留白、重复和踩拍均由 Agent 判断。

```text
桌面会话 ── GET context ─┐                  ┌─ 现有清单、素材卡、证据、字幕
终端 CLI ── context ─────┴─ 共享只读查询 ───┴─ 主片、候选和导出物
                                ↓
第三方 Harness 中的 Agent ← 文本、可用附件、可继续查询的引用
          │             ↑                     ↑
          │        Skill 和经验卡         结果与未核验项
          ↓                                   │
任务执行器 → 试剪 → 局部对比 → 受控提交 → 回读、审片与交付
```

### 2.1 服务与模块

下列新增模块位于 `src/auto-edit/`。CLI 和 Studio 共享同一实现，读取已有工程不依赖桌面运行。`bin/openfilm.mjs` 分发新子命令，在 `--help` 与插件手册同步声明实际可用能力。

| 模块与责任 | 建议函数 | 现有依赖与副作用 |
| --- | --- | --- |
| `observation.mjs`，R-531 | `readSnapshot`、`uses`、`sources`、`readWindow` | `workspace`、`film-doc`、`manifest`、`breakdown-host` 和已有 VTT 解析器。只读 |
| `context.mjs`，R-532 | `projectContext`、`materialContext`、`formatContext` | 读取快照和允许访问的任务字段，按预算组织文本与引用。只读 |
| `tasks.mjs`，R-532～534 | `openTask`、`amendTask`、`resumeTask`、`taskStatus` | 保存委托、版本与进度。权限判断读取宿主有效决定 |
| `trials.mjs`、`preview.mjs`，R-533 | `propose`、`preview`、`compare`、`discard` | `applyOps`、`filmHtml`、`look`、`render`。写候选与预览缓存 |
| `commit.mjs`，R-533 | `commit`、`reconcile`、`undo` | 共用项目写入协调器、版本检查、历史保留与操作回执 |
| `review.mjs`，R-534 | `observeResult`、`recordAssessment`、`deliveryStatus` | 汇总测量、评价与实际文件。仅显式检查或评价请求写记录 |
| `experience.mjs`，R-534～535 | `findCases`、`recordFeedback` | 读取已发布的本地案例包。项目内反馈单独保存，跨项目处理另行授权 |

### 2.2 与其他分支的关系

计划卡最初在 `feat/R-525-plan-card` 的 `942de67`，SPEC-024～028 最初属于 `feat/design-agent-autoedit` 的 `058ae9b`；两者现已合入 `dev`（2026-12-22 基线统一）。具体调整如下。

| 接口 | 接入约定 |
| --- | --- |
| SPEC-023、026 计划与自治 | 适配 `planView`、`revision`、`planHash`、`preserve` 和有效决定。`plan.baseRev` 保持其组合摘要语义。任务自己的 `filmRev` 使用 Studio 格式。没有计划卡也能用用户明确的局部委托 |
| SPEC-024 编辑 | 共用操作词表、差异、类型化逆操作和 `opId`。`.film/ops.jsonl` 是唯一权威追加账本；本 SPEC 的 intent、快照和 receipt 是事务证据/可重建投影。`filmHash` 是唯一受控提交 CAS，`filmRev` 仅显示 |
| SPEC-025 语义 | 已有描述和索引按能力注册。缺执行器时显示未覆盖范围，仍可看源片 |
| SPEC-027 审片 | 保留 `openfilm review --target item=value` 的指标目标语义与 `openfilm.review/0`。任务级审片独立使用 `openfilm task review` 和 `openfilm.task-review/1`；状态投影见 §7.2，不复用同名参数 |
| SPEC-028 手册 | 命令、帮助、可用模态和费用声明由同一能力表生成。Skill 的示例仅调用已启用的入口 |

## 3. 共享数据契约与任务状态

### 3.1 标识、版本与失效范围

| 字段 | 定义和使用位置 |
| --- | --- |
| `projectId`、`taskId` | 宿主项目标识与工程内任务 ID。终端由当前工程根目录解析任务，未绑定时仅返回工程事实。读旧工程无需创建 ID 文件 |
| `filmRev`、`filmHash` | `filmHash` 是主片完整字节 SHA-256，也是所有受控写入唯一 CAS 键。`filmRev` 为其前 16 位，仅作显示与旧查询兼容；不得作为最终提交守卫 |
| `taskRev`、`policyRev` | 用户修改委托时递增 `taskRev`。授权范围、模式和预算改变时更新由宿主提供的 `policyRev`。授权只从宿主当前有效策略读取；进度变化另用 `seq`，避免一次预览使自己的候选过期 |
| `assetRef`、`sourceHash` | 清单资产 ID 或当前项目相对路径，加可用的内容 SHA-256。相同字节的不同引用保留各自用途。未知哈希使用 `null`，不能声称已核验同源 |
| `depsHash`、`depsStatus` | 按项目相对路径与角色稳定排序后，对目标实际读取依赖的内容摘要清单计算 SHA-256。`depsStatus` 为 `complete`、`partial` 或 `unverified`；只有 `complete` 可声称候选预览与导出依赖等价 |
| `target` | `main` 指读取时的主片，`candidate` 以任务与候选 ID 定位，`artifact` 以产物 ID 和文件摘要定位。所有回执带实际解析的版本 |
| `snapshotId`、`fileState` | `snapshotId` 仅由内容摘要与查询版本构成，可跨机器复现；本机 size、mtime、inode、ctime 等易变属性放在单独的 `fileState`，不能进入内容身份摘要 |
| `opId`、`requestHash`、`baseHash` | `opId` 唯一标识一次意图。`requestHash` 摘要任务、候选与规范化操作，不含基线；`baseHash` 独立保存并用于 CAS。对象键排序、数组顺序保留，忽略展示格式与请求时间 |

首次摘要仅读已有内容指纹和文件属性，未验证项带 `verification=unverified`。预览按实际访问补齐依赖并给出 `depsStatus`。正式提交检查基线及候选涉及的依赖并集。强校验使用当前内容或由宿主管理的不可变副本。依赖清单无法封闭的动态页面可以试览，但标记 `partial`；不能据此证明预览等于导出，也不能宣称托管一致性。

单独修改 VTT 会使相关字幕、预览和审片记录失效，即使 `filmRev` 未变。仅新增一张无关素材卡只刷新摘要。修改明确保护范围后，旧候选保留供查看，提交前必须重新验证授权。旧版本事实可作为历史证据，当前结论按实际版本重新派生。

### 3.2 任务文件与写入责任

任务仅在明确创建时落盘，状态文件使用同目录临时文件和原子替换。拟议目录如下。

```text
.film/auto-edit/tasks/<taskId>/
  task.json                          委托、来源、任务版本、授权引用、交付目标
  progress.json                      当前阶段、seq、最后确认的工程版本、续跑位置
  trials/<trialId>/base.html          本轮基准文本，多个候选共用
  trials/<trialId>/<candidateId>/    candidate.json、film.html、dependencies.json
  reviews/<reviewId>.json            每轮核验与评价的快照
  artifacts/<artifactId>.json        文件路径、摘要、规格、来源版本
  feedback/<eventId>.json            任务内显式反馈及未知原因的撤回
.film/auto-edit/operations/<opId>/    intent.json、before.html、after.html、receipt.json（事务证据与可重建投影；权威状态见 ops.jsonl）
.film/ops.jsonl                       唯一权威追加操作账本，含提交/撤回/恢复事件
.film/cache/auto-edit/<cacheKey>/     可重建的局部预览与采样
```

`duplicateProject` 创建新 `projectId` 时不得把源项目的 `.film/ops.jsonl`、`.film/auto-edit/tasks/`、`operations/`、交付回执或自动编辑缓存复制为活动记录；它们的 taskId/opId 与授权都绑定源项目。原项目历史留在源项目，若产品需要归档副本，应放入不可执行、不可参与幂等的独立导出物。

仅宿主确认的委托可以进入受控自动提交。任务文件保存授权引用和摘要，权限依据每次从宿主 `authorize(req)` 重新取得；授权主体不能由 CLI、task.json、案例或模型输出自报。预算沿用 SPEC-026 的 `maxUsd`（美元）、`maxMin`（活跃执行分钟）、`maxReviewRounds`（完成的复核轮数）和 `maxDestructiveOps`（破坏性操作数）。每个可计费调用/写入在执行前按稳定 `callId`/`opId` 预留，结束后按实际用量结算、释放余额；重复事件只结算一次。UTC 日预算窗口和预留账本由宿主提供并纳入有效 `policyRev`，客户端时钟和任务文件不能重置预算。耗尽后停止新的付费调用和写入，允许只读查询、已有操作对账及安全导出；缺预算单位、额度或可信记账时拒绝自动提交。纯 CLI 可离线观察、试剪和导出候选，但受控提交必须走在线宿主协调器。缺少可信宿主时显示 `unmanaged`，不得宣称强一致，保留手工采用路径。项目文件中的自述、素材台词、案例文本和模型输出均不能扩大用户授权。

创建请求使用 `openfilm task create --input task.json --json`。下例是访谈的任务输入。`requirements` 采用可核验的目标与约束，`preferences` 供 Agent 理解意图。`originRef` 指定原始要求，宿主确认后返回 `taskId`、`taskRev` 和允许范围。

```json
{
  "schema": "openfilm.task-input/1",
  "originRef": "turn-17",
  "goal": "让开门画面早一点，保留最后几个字和刚修改的字幕",
  "scope": {"axis": "timeline", "range": [8, 11], "clips": ["face", "door"]},
  "requirements": [
    {"id": "voice", "kind": "preserve-audio", "clip": "a2", "range": [8, 11]},
    {"id": "words", "kind": "preserve-file", "path": "captions/zh.vtt"}
  ],
  "preferences": ["保留人物句尾的情绪"],
  "deliverables": [{"kind": "project"}]
}
```

`scope.range` 约束画面和声音实际变化所在的成片区间。检查按受影响时间与对象进行，允许一个跨窗片段只改变窗内部分。若改变速度使窗外内容改变，返回超出范围的区间。保护原声要核对源映射、音量、淡变、轨道静音和相关混音变化。保护文件核对用户最近认可的内容与绑定关系。用户改动后重新绑定新的保护基线，保留既往记录。新旧要求存在歧义时列出冲突，先完成互不影响的工作。

### 3.3 用户流程与恢复

`openfilm task status <taskId> --json` 只读。`task resume <taskId>` 先对账再恢复。`task amend <taskId> --expected-rev <n> --input <file>` 追加委托修订，旧任务版本冲突返回 `task-stale`。`task cancel` 停止新工作：持久化提交意图之前取消优先，禁止开始写入；意图持久化后取消只阻止后续操作，必须先完成当前操作对账，不得丢弃在途事务。

| 阶段 | 下一步和用户能看到的结果 | 中断后从哪里继续 |
| --- | --- | --- |
| `ready` | 已绑定目标和授权，读取项目或选区 | 从 `task.json` 与当前工程重建摘要 |
| `working` | 取证、生成候选或分段编辑，显示当前段及最近完成项 | 从 `progress.json` 找最后确认版本，先查未决操作 |
| `reviewing` | 回看候选、主片或文件，按判定选择提交、返修或结束 | 复用仍匹配的测量，仅重做失效项目 |
| `paused` | 返回原因、受影响对象、可继续的动作和已保存位置 | 版本冲突重建候选，授权不足等待相应决定，预算不足保留已有结果 |
| `completed` | 交付清单及适用版本可读 | 后续工程变化保留历史结论，查询时单列当前是否仍匹配 |
| `cancelled` | 已停止排队任务，列出仍有效的文件和操作 | 新委托可引用已保留的版本。取消期间已发出的提交仍需对账 |
| `reconcile-required` | 某次写入的最终状态无法从主片和权威日志唯一确定 | 只允许查询、恢复或人工处理；禁止新写入，直到对账完成 |

候选状态 `committing` 表示事务已经进入受控写入，不是终态：权威日志确认后转 `committed`；确认主片仍为基线且可安全放弃时转 `commit-failed` 或 `cancelled`；证据冲突时任务/操作转 `reconcile-required`，候选保留 `committing` 直到恢复结论落定。崩溃恢复结果不是候选的新版本状态。已提交候选不可再次采用；相同 `opId` 只返回原回执，重新采用必须从当前基线创建新候选并使用新 `opId`。`trial refresh` 创建新候选并记录 `parentCandidateId`，旧审片只保留历史，不自动迁移；新候选必须重新审片。

每个阶段都可读取 `nextActions`。Agent 自行选择调查、试剪和返修顺序。明确操作可直接预演，简单任务不要求生成多个候选或完整分镜表。

## 4. R-531 机械观察与结果回读

### 4.1 读取协议

新命令的 `--json` 在标准输出写一个对象，进度写标准错误。公共字段为 `schema`、`command`、`ok`、`status`、`data`、`warnings[]` 和 `nextActions[]`。失败附 `error={code,message,retryable,where,expected?,actual?}`。成功含合法的空结果退出 0，运行失败退出 1，参数或工程错误退出 2。单项缺数据而请求仍可回答时，`ok=true`、`status=partial`，缺失字段单列。`ok` 只描述本次调用，任务交付状态由 §7 派生。现有 `openfilm.breakdown/0` 和 `look` 结果按增量字段兼容。

| 函数 | 输入 | 输出 |
| --- | --- | --- |
| `readSnapshot` | 工程、可选任务、目标 | `snapshotId`、版本、清单、轨道、覆盖统计、各部分读取状态 |
| `uses` | 素材引用、源区间、指定目标 | 每次相交的 `clipId`、轨、相交源区间、对应成片区间、速率、使用状态和匹配依据 |
| `sources` | 指定目标和成片窗口 | 每条轨在窗口内的源切片、独立声音、覆盖层、字幕引用及无法映射的原因 |
| `readWindow` | 目标、时间轴、区间、字段和相邻 cue 数量 | 带时间轴的帧引用、字幕原文、声音记录、相交使用、覆盖与证据缺口。只复用现有资料 |
| `sample` | 明确的目标、请求时刻或区间、流和输出规格 | 实际采样、图片格子对应表或声音片段、精度、缓存位置、耗时。允许写取样缓存 |

字段级输入输出统一如下：`uses` 使用 `sourceRef`、`sourceRange`、`target`，每个 `intersections[]` 返回 `source`、`timeline`、`speed`、`visibility` 和 `match`；`match` 仅为 `direct`、`content`、`lineage`。`data` 同时返回 `complete`、`coveredSec` 与 `uncovered`；查询不完整时 `uncovered=null`，空列表只有在完整查询时才证明未使用。`sources` 的窗口参数为 `timelineRange`。`readWindow` 的邻句参数名为 `neighborCues`，按 cue 数量分别取前后上下文，不推断句子边界。`sample` 必须区分请求时间、实际时间、精度和输出目标。SPEC-029 §4 的字段名只作概念说明，不形成第二套接口。

### 4.2 区间算法

对外使用秒与左闭右开区间 `[from,to)`，`axis` 为 `source` 或 `timeline`。输入拒绝非有限值、负值和 `to <= from`。复用 `src/film-doc.mjs:472` 的 `clipSpan` 和 `:507` 的 `sourceAt`。内部用原始时间基准计算，比较端点时使用同一精度。输出同时保留请求值、实际边界与舍入信息。帧样本能读到展示时间戳时同时给出 `pts` 和 `timeBase`，否则仅声明采样请求与估计精度。

1. 解析目标文本，按轨和片段展开 `clipId`、`at`、`from`、`to`、`speed` 与可见、静音、禁用标记。按引用路径分组，未解析项另存。没有卡片时仍从时间线读取显式边界。
2. 候选源窗口 `[q0,q1)` 和片段 `[s0,s1)` 相交时，取 `lo=max(q0,s0)`、`hi=min(q1,s1)`。`lo >= hi` 没有重叠。成片从 `at+(lo-s0)/speed` 到 `at+(hi-s0)/speed`。反查先裁到片段的成片范围，再把相对于片段起点的时间交给 `sourceAt`。
3. 逐次出现分别返回。另将重叠源区间排序后取并集，计算 `coveredSec` 与 `uncovered[]`，避免重复计长。存在可能影响查询的未知终点时只报告已证实覆盖，`uncovered=null`。空结果只有在 `complete=true` 时才能证明未引用。
4. 默认查直接引用。`match=content` 可扩展到已核验同内容副本，`match=lineage` 仅对可证明时间映射的派生配方回溯。每行标出依据。用途和授权始终按实际引用判断。
5. 静图仅返回展示窗口。页面末帧保持单列，无法确定遮挡或混音贡献时返回 `unknown`。排序依次按成片起点、轨道、片段 ID，同一帧上的多轨全部保留。

以 [SPEC-029](2026-12-16-mechanical-observation-design.zh-CN.md) 的独立双倍速样例为例，`uses` 的 `data` 如下。该样例与 §1 的单倍速访谈使用不同时间线。

```json
{
  "axis": "source", "query": [12, 16], "complete": true,
  "intersections": [
    {"clipId": "door", "track": 0, "source": [12, 14], "timeline": [9, 10],
     "speed": 2, "match": "direct", "visibility": "unknown"}
  ],
  "coveredSec": 2, "uncovered": [[14, 16]]
}
```

### 4.3 字幕、声音和证据定位

- `look` 文本和 JSON 共用字幕发现函数。显式绑定与同名 VTT 分别标记，短片也可读取已有字幕。`src/captions.mjs:71` 的 `readVtt` 解析 cue，按时间取相交项与前后邻项。无稳定 ID 时用字幕内容版本和原序号定位。源字幕与成片字幕分别声明时间轴，只有已知映射才转换。
- `breakdown probe` 在每条记录补 `evidenceId`、`target` 与方法版本，`look` 允许按已验证源身份直接读取记录。索引缺失、尚未测量、环境不支持、证据冲突、已过期分别返回原因。保留原记录的 `confidence`，不把估计边界变成剪辑许可。
- 声音区分源音轨、片段独听、目标混音和交付文件。返回实际覆盖时间、通道、测量单位、是否静音与可用产物。全片平均响度不可填入局部数值。没有音频、没有测量和当前 Harness 无法试听分别标记。
- 查询不得隐式调用 `open`、`card`、`probe`、`index`、`enrich run` 或 `look` 重新解码。`nextActions` 给出需要的目标、费用状态、写缓存、上传与授权要求。Agent 明确选择后再走现有分析路径。

## 5. R-532 项目与素材上下文

### 5.1 统一查询入口

命令中的任务、候选和游标 ID 为示例。CLI 在当前项目中解析对象。桌面路由从受信的项目注册表取得工程目录。两者使用同一套参数校验、排序和返回结构。

```text
openfilm context project --task t17 --json
openfilm context project --task t17 --since cursor1 --json
openfilm context material --source assets/door.mp4 --range 11.67:15.27 --neighbors 1 --json
openfilm context material --task t17 --timeline 8:11 --target main --json
openfilm context material --task t17 --timeline 8:11 --target candidate:cA --json
openfilm context material --query 推门 --limit 8 --json
GET /api/projects/{id}/context?view=project&task=t17&since=cursor1
POST /api/projects/{id}/context/material
```

素材查询三种入口互斥。`source` 配源区间，`timeline` 配目标，`query` 配检索范围。未指定目标默认主片，指定候选或产物须校验项目、任务与归属，找不到时返回 `target-missing`。桌面 POST 只读，用请求体传长查询与多项引用。`--fields` 限制展开字段，`--cursor` 翻页，`--since` 只用于工程增量。

| 结果分组 | 关键字段与来源 |
| --- | --- |
| `project` | `projectId`、`snapshotId`、`filmRev`、画幅、实际时长、轨道概况与显式选区。选区来自本轮用户引用或调用参数 |
| `task` | `taskId`、`taskRev`、`goal`、`requirements`、`preferences`、`deliverables`、授权范围、进行中候选、未决操作和上次有效检查。没有绑定时为 `null` |
| `inventory` | 按媒体类型与用途分组的数量、参考片清单、已用未分析项、建卡分母与缺失项。静图单列。每条用途保留 `role`、`origin`、声明来源及当前限制 |
| `changes` | 旧新版本、对象、改变的字段和出处。人工提醒复用 `keptNote`，其余差异按前后值计算，无法归因的作者写 `unknown` |
| `materials[]` | 引用、源窗口、命中理由、带时间的帧、相邻台词、声音、使用交集、证据 ID、缺口和可补充动作 |
| `coverage` 与 `page` | 查过的字段、文件数与时间覆盖、未解析项、`omitted`、`nextCursor`、`complete`。查询未覆盖的范围不作否定推断 |

内容检索先匹配已登记字段。将文件名与人工描述、转写、生成提示、模型描述分开返回，保留命中文字和时间码。仅路径命中时返回文件候选，不凭文件名虚构区间。按显式引用优先、命中字段和稳定路径排序，允许 Agent 展开未命中素材。向量服务缺失时仍能按已有字段查询。

### 5.2 摘要生成与变化投递

1. **读取。** 在查询开始和结束读取相关版本。中途有变化时重读一次，仍不一致返回 `snapshot-unstable` 和可用分项。旧游标与当前任务、会话或版本不兼容时，增量退回全量短摘要并标 `resetReason`。翻页遇到数据变化返回 `cursor-stale`，从新快照首屏重新查询。
2. **裁剪。** 优先保留原话、明确约束、保护对象、最新人工修改和版本。其次给选区前后、相关引用和缺口。其余候选分页。建议首轮自动附加文本上限 4 KiB，增量 2 KiB，每次最多附两张已有图片，均受通道实际剩余容量限制。这是实验初值，仅限制自动附加。用户原话和主动附件优先，硬条件放不下时附完整记录的读取入口并标 `constraintsTruncated`，提交仍以完整要求检查。
3. **组装。** `App.tsx` 保留用户原话与显式引用，`local-agent-run.ts` 在会话恢复结果和模型选项确定后请求上下文。`desktop:local-agents:prompt` 与 `steer` 新增可选 `context` 参数，包含 `summary`、`snapshotId`、`attachmentRefs` 和 `omitted`。主进程在能力过滤后组装实际文本和图片块。准备阶段是纯数据计算，不得更新会话游标、`skillsGiven` 或已撤回提醒等一次性状态。
4. **确认。** 游标按项目、任务、会话和实际 Harness 会话 ID 分开保存。只有消息实际发送成功或 `steer` 明确确认加入当前回合后，才以幂等 `deliveryId` 一次性提交游标、引用集合及会话提醒状态。排队、失败或 fallback 重试不提交副作用；插话转排队时重新取快照，不重复发送过期材料。并发响应按轮次序号更新，旧响应不得回退游标。
5. **恢复。** 会话恢复失败或更换模型通道时重建短摘要。建议桌面自动读取等待上限先取 300 ms，超时仍送原话和已有提醒，附可重查的入口。CLI 没有隐式聊天上下文，显式绑定任务才显示委托。发送记录只能证明送达，审片证据另见 §7。

日志分为两类：`operational` 仅记录请求 ID、任务/快照/交付引用、状态、错误、大小与耗时，不写原话、转写、图片路径或模型正文，默认保留 30 天；`model-payload` 含实际发送给模型的完整请求，默认不持久化，仅在用户显式开启诊断时保存，最长保留 7 天并可提前删除。任务委托和用户明确保存的审片证据属于项目数据，不混入普通运行日志，按项目删除规则处理。发给第三方的材料遵守项目外发授权。无图片通道时提供获准访问的引用和文字依据，无音频通道时将听感列为未核验。

## 6. R-533 试剪、比较、提交与撤回

### 6.1 操作协议和状态

```text
openfilm trial create --task t17 --base-hash sha256:<完整摘要> --json
openfilm trial propose tr1 --ops a.json --json
openfilm trial propose tr1 --ops b.json --json
openfilm trial preview cA --timeline 7.5:9.5 --mode sheet,mix --json
openfilm trial compare tr1 --targets base,cA,cB --anchor a2 --source-time 10.73 --before 1 --after 1 --json
openfilm trial commit cA --base-hash sha256:<完整摘要> --op-id submit17 --json
openfilm trial status tr1 --json
openfilm trial discard cB --json
openfilm trial undo submit17 --base-hash sha256:<完整摘要> --op-id undo17 --json
```

`create` 返回 `trialId`、`taskRev`、`baseHash` 和仅供显示的 `filmRev`，并返回依赖清单。`propose` 接受 §1 的操作数组，读同一份基线独立计算。候选 ID 在项目内唯一，反查所属任务。候选内容不可变，任何修订返回新 ID 和 `parentCandidateId`。`preview`、`compare` 只写缓存和关联记录。审片可按需要发生，预览次数不决定提交权限。

| 状态 | 进入条件 | 可继续动作 |
| --- | --- | --- |
| `proposed` | 操作有效，完成序列化与回读 | 预览、比较、修改成新候选、提交或丢弃 |
| `stale` | 目标基线、受保护文件、任务或相关依赖变化 | 只读旧差异，`trial refresh <candidateId>` 基于当前工程重算为新候选。目标不唯一则返回待重新定位对象 |
| `committing` | 完整意图已保存，正式写入待对账 | 按原 `opId` 查询或恢复；未完成前禁止并行重复采用 |
| `committed` | 写入后已回读，回执可查 | 参照提交版本复核、继续编辑或撤回。其他同基线候选标为过期 |
| `commit-failed` | 能证明主片仍为基线且没有提交事件 | 修复原因后从当前基线创建新候选；旧候选不复用不同 `opId` 重提 |
| `discarded` | 未采用的候选被放弃 | 清理未引用缓存，保留已有评价用到的差异摘要 |

崩溃后无法唯一判定的 `reconcile-required` 属于任务/操作对账状态，不是候选状态；对应候选保持 `committing`，禁止自动重试写入。取消在 intent 持久化前优先于提交；之后只阻止后续工作，先对账当前事务。已提交候选只能查询原回执；再次提交需基于当前 `filmHash` 创建新候选及新 `opId`。刷新候选保留 `parentCandidateId` 仅表示谱系，旧 `reviewId` 不继承，新候选必须重新审片。

### 6.2 生成候选与局部预览

`applyOps(structuredClone(base.value), ops)` 执行后，通过 `filmHtml(result, base.text)` 序列化，重新 `readFilmFile`。从回读值比较新增、删除、移动、裁切、声音、轨道、字幕和自动适配的变化。按实际改变的时间映射求 `affectedRanges`。对全局画幅、关键帧或无法限定的依赖扩大观察范围，并标明原因。无变化返回 `no-change`，主片、历史和预算保持不变。

§1 的 A 在 `data` 中应至少返回以下差异。`unchangedBindings` 指工程声明，外部文件内容另行校验。

```json
{
  "trialId": "tr1", "candidateId": "cA", "state": "proposed",
  "baseHash": "sha256:<完整基线摘要>", "baseRev": "9021553a5ff87910",
  "candidateHash": "sha256:<完整候选摘要>", "candidateRev": "0f52cab7535aac3d",
  "affectedRanges": [[8.4, 8.73]],
  "changed": [
    {"clipId": "face", "sourceEnd": [10.73, 10.4]},
    {"clipId": "door", "at": [8.73, 8.4], "sourceStart": [12, 11.67]}
  ],
  "unchangedBindings": ["a2", "captions/zh.vtt"],
  "reviewed": false
}
```

**预览目标。** 新增不可变 `TargetView = {root, entry: 'film.html', filmText, filmHash, origin}`。主片和候选都解析为该视图；候选以项目根为逻辑根，但入口文本来自候选快照。`open`、`fileOf`、`host.folderFiles`、`pages.servable`、`render`（含字幕）及 `src/shared.mjs` 的 `locate` 均须接收同一个 `TargetView`，不能只在一个入口替换文件。页面相对资源、混音与渲染使用同一解析结果。首期允许在隔离的项目依赖快照上实现；未完成贯通前不得宣称候选预览已可用。不得建立指向主片的可写链接。

预览能力按 `target × 字幕模式 × 页面/字体/远程依赖` 逐项给出 `exact|partial|unsupported`：

| 目标 | 字幕模式 | 页面/字体/远程依赖 | 能力与回执规则 |
| --- | --- | --- | --- |
| `main`、`candidate`、`artifact` | 渲染器原生字幕或项目内字幕层 | 静态页面；全部相对资源与字体 fallback 可解析；无影响画面的未核验远程依赖 | 依赖摘要完整且预览/导出设置相同为 `exact` / `depsStatus=complete` |
| 任一目标 | 可渲染但使用的字体 fallback 与导出环境不同 | 可读取但呈现可能变化 | `partial`，列出实际字体链和差异，不能称预览等于导出 |
| 任一目标 | 字幕可解析但走不同烧录/合成路径 | 其余依赖可读 | `partial`；记录字幕模式，不能把旧式烧字幕结果冒充一致 |
| `candidate`、`artifact` | 任一 | 动态页面、影响画面的远程资源或依赖可读但无法固定内容 | `partial` / `depsStatus=partial`；不得签发预览等于导出证明 |
| `candidate`、`artifact` | 旧式烧字幕依赖磁盘主片，或目标只能解析到 main | 任一 | `unsupported`；禁止静默回退至主片 |
| 任一目标 | 任一 | 必需资源缺失、越界或违反路径安全规则 | `unsupported`；拒绝渲染并返回缺失/拒绝原因 |

无从判断依赖内容时 `depsStatus=unverified`，不得提升为 `exact`。响应包含各维度、未解析依赖和原因。上述能力描述的是预览事实，不是剪辑建议或质量门槛。

路径访问限制在项目根、宿主管理的只读快照和自动编辑缓存根；交付写入路径必须由宿主显式授权。先规范化并验证父目录 realpath，再用同一打开句柄读取、校验文件身份和计算摘要；拒绝 `..` 越界、UNC/设备路径、Windows ADS、保留设备名及指向允许根之外的符号链接。媒体链接只读，不得作为 artifact 写入入口。最终替换前再次核对句柄身份和目标目录。

声音回执明确标记 `mixMode=local-mix|full-mix` 与 `normalized=true|false`。局部混音不等价于全片混音；只有 `full-mix` 且完整覆盖依赖、归一化设置一致时，才可与导出比较等价。局部预览本身不推断全片响度。

**窗口对齐。** `compare` 默认比较同一试剪的目标。`base` 指 `base.html`。示例 `a2` 的源 10.73 秒在三版皆为成片 8.73 秒，前后各取一秒。若不同版本改了速度或前面删掉一段，逐版反查锚点后分别截取。锚点被删返回 `anchor-missing`，有多个匹配时返回 `anchor-ambiguous` 和候选位置。调用方可改用明确的逐版窗口。声画保持原速，跨边界淡变和字幕按完整时间线求值后截取。

**缓存。** 键包含目标内容摘要、依赖摘要、实际窗口、取样模式、分辨率、帧率、混音/响度参数、LUT 内容与设置、字幕模式、字体 fallback 的实际解析链、操作系统/架构及 ffmpeg/渲染器版本。输出按 `sheet`、`mix`、`video` 分开，分别记录 `requestedRange`、`actualRange`、`files`、精度和失败原因。临时输出验证完成后才进入缓存。缓存条目使用 lease/引用计数防止清理运行中目标；配置容量配额和显式 `prune`，无引用时按 LRU 回收。Windows `EBUSY` 删除失败记为待清理 tombstone，后续重试，不影响主片或回执。基线、权威操作账本与受保护成果不属于可清缓存。

### 6.3 正式写入与故障对账

Studio、CLI 与桌面编辑统一调用 `withFilmLock` / `commitFilm`，显式传入由 `authorize(req)` 派生的 `actor`，不得经人工编辑路由伪装成人工操作。项目级锁跨进程共享，覆盖 Studio、CLI、字幕写入和历史切换；锁租约只有确认持有进程已失效后才能回收。进程内 Promise 队列不算跨进程协调。Studio 在线时 CLI 必须经宿主服务提交，无法连接则 fail-closed，不得静默 spawn 子进程直写。所有受控写入方均遵守该锁时，`filmHash` CAS 才能提供托管一致性；无法约束的外部直接写入者一律标 `unmanaged`。

提交顺序固定为：① 持锁并取得宿主授权、读取完整基线和预算；② 写 `intent.json` 并 fsync；③ 写 `before.html`、`after.html` 及依赖清单并 fsync；④ 在锁内重比 `baseHash`、原子替换主片并同步文件和父目录；⑤ 向 `.film/ops.jsonl` 追加并 fsync 权威提交事件；⑥ 写 `receipt.json` 与任务进度投影并 fsync。权威事件至少含 `kind`、`opId`、`taskId`/`candidateId`、`actor`、`policyRev`/授权引用、`requestHash`、`baseHash`/结果 `filmHash`、预算预留与结算引用、操作和逆操作摘要。平台不能保证相关文件和目录同步时，返回 `durability=best-effort` 并降级为 `unmanaged`，不得作为无人值守强一致提交。`receipt.json` 和任务进度均可从权威日志及事务证据重建，不参与幂等判定。

1. 先对账已有 `opId`。同 ID、同 `requestHash` 且已有权威提交事件时返回原结果和 `replayed=true`；同 ID、不同 `requestHash` 返回 `opid-reused`。`baseHash` 独立用于 CAS：过期返回 `base-stale`，不得将基线变化误报为 ID 重用。已有未完成 intent 时必须先对账。
2. 在同一锁内重新读取主片、有效授权、任务修订、依赖和锁定状态。按差异核验保护项、素材用途、允许范围与预算预留。主片变化返回 `base-stale`，依赖变化返回 `dependency-stale`。不得静默把旧操作重放到新片段。
3. 依上述顺序持久化事务证据、主片和权威日志。任何步骤失败均停止后续写入；在权威日志可确认前不得报告提交成功，也不得再次写主片。
4. 从权威提交事件生成 `receipt.json`，返回 `opId`、前后完整哈希、显示用 `filmRev`、实际差异、受影响区间、预算结算、`depsStatus`、durability 及可撤回状态。任务进度是可重建投影。

| 恢复时观察到的状态 | 恢复处理 |
| --- | --- |
| intent 存在、权威事件缺失，主片仍为 `baseHash` | 确认无外部变化后，按当前授权决定继续或安全中止；取消时释放预算预留。继续仍使用原 `opId` |
| intent 存在、权威事件缺失，主片精确等于 `afterHash` | 不再写主片；核验依赖和授权后补记一次权威事件、结算预算并重建回执 |
| intent 存在，主片既非 `baseHash` 也非 `afterHash` | 任务/操作进入 `reconcile-required`，保留三份内容和差异，停止覆盖，要求恢复决策 |
| 无 intent、无 receipt，但主片已变化 | 视作外部或未记录写入，进入 `reconcile-required`；不得自动覆盖或补造归属 |
| 权威事件存在、receipt 缺失 | 只从日志与证据重建 receipt，不再次写主片或重复记账 |
| 权威日志尾部损坏、记录冲突或操作归属无法确定 | 保留原始日志和事务证据，进入 `reconcile-required`；不得静默截断日志或重放写入 |
| 权威事件与 receipt 存在，当前主片已是后续版本 | 返回原提交结果和当前版本，历史审片是否适用另行派生 |

撤回是有独立 `opId` 的新操作，使用 `filmHash` CAS。按每类 op 定义类型化逆操作和守卫：仅当受影响语义字段仍满足提交后的预期状态，才还原该字段；已是 before 状态则跳过；发生同字段后续修改、ID/轨道身份变化或映射歧义时返回 SPEC-024 的 `undo-blocked`。`split`、`track-layout`、字幕/关键帧和自动适配必须有专用逆操作，不能只靠通用字段 diff。先预演全部逆操作，再验证受影响语义投影等于该操作的 before 投影并通过 CAS 提交。不得要求整片 `filmHash == beforeHash`（这会误伤无关人工修改），也不得用整片历史覆盖后续修改。

## 7. R-534 主动审片与交付判定

### 7.1 从操作结果进入复看

每个操作回执提供 `affectedRanges`、变化的轨道与片段、相邻内容引用、可取样目标和 `nextActions`。宿主自动计算可由当前数据确定的差异。Agent 根据问题选择复看范围。Skill 给出可选方法与容易遗漏的反例。

| Skill 建议位置 | 触发场景 | 提供给 Agent 的方法 | 宿主可以自行核验 |
| --- | --- | --- | --- |
| `manual/breakdown/SKILL.md` | 未命中、证据不完整、重复使用 | 区分检索过的字段与未看素材。按需观察相邻区间，查重复位置 | 文件身份、时间映射、覆盖、证据是否过期 |
| `manual/film/SKILL.md` | 访谈、动作衔接、声画错开 | 比较人物尾部反应和下一镜准备动作。保留原声时试听完整句尾 | 轨道是否改变、是否静音、接缝时间、保护对象 |
| `manual/film/SKILL.md` | 跨段重排、字幕改写或交付文件 | 连看上下文，检查否定和指代。字幕变长时看换行，交付时观察实际导出 | 文本差异、文件可解码性、真实时长和规格 |
| `manual/media/SKILL.md` | 缺镜或缺声音 | 先比较现有素材的另一种组织方式。需要新媒体时核对成本与授权 | 提供者可用性、费用状态、外发和生成权限 |

方法页按场景读取。执行层保留机器可查的材料入口，允许没有加载 Skill 的终端 Agent 取得相同事实。手册中的命令、参数和副作用通过命令注册表校验。缺少对应执行器时隐藏操作入口并保留缺口说明。

### 7.2 记录谁检查了哪一版

```text
openfilm task review run --task t17 --target candidate:cA --range 7.5:9.5 --json
openfilm task review assess --task t17 --review rv1 --input @assessment.json --json
openfilm task review run --task t17 --target main --json
openfilm task review run --task t17 --target artifact:out1 --json
openfilm task review status --task t17 --json
```

任务级审片使用 `openfilm task review`，目标 `main|candidate:<id>|artifact:<id>` 是被观察对象；它与 SPEC-027 的 `openfilm review --target item=value`（指标目标）完全分离。SPEC-027 原命令及其 `openfilm.review/0` schema 不改含义。每轮 `run` 写入不可变的 `reviews/<reviewId>.json` 测量记录。`assess` 在 `reviews/<reviewId>/assessments/<eventId>.json` 追加评价事件，注明依据与覆盖窗口。`status` 只派生当前结论。对话中看到的判断需要随目标版本保存，摘要变化不会篡改原始记录。下例展示候选审片的局部结果。

```json
{
  "schema": "openfilm.task-review/1", "reviewId": "rv1", "taskId": "t17", "taskRev": 1,
  "target": {"kind": "candidate", "id": "cA", "filmHash": "sha256:<完整摘要>", "filmRev": "0f52cab7535aac3d"},
  "scope": {"axis": "timeline", "range": [7.5, 9.5]},
  "provided": [{"ref": "sheet1", "modality": "image"}],
  "checks": [
    {"id": "voice-mapping", "state": "pass", "by": "host", "refs": ["diff-A"]},
    {"id": "subtitle-content", "state": "unknown", "reason": "dependency-unverified"}
  ],
  "assessments": [
    {"by": "agent", "question": "句尾表情是否完整", "refs": ["sheet1"], "answer": "需要比较稍晚切入的版本"},
    {"by": "agent", "question": "尾音听感", "state": "unreviewed", "reason": "no-audio-channel"}
  ],
  "delivery": "pending"
}
```

CLI 的 `--json` 输出统一为 `openfilm.cli-result/2`（SPEC-032 §5.8）：上列 `openfilm.task-review/1` 载荷位于 `data`，`data.familySchema` 保留族 schema（`openfilm.task/1`），领域状态（如 `data.delivery`）也留在 `data`；顶层 `status` 只有 `ok|partial|error`。实际持久化还包含 `createdAt`、`policyRev`、目标和依赖完整摘要、测量方法及版本、实际检查范围和证据引用。`provided` 只表示材料送达。`checks` 记录可复算的检查。`assessments` 是人或 Agent 对指定材料作出的评价。未提供图像或音频通道时，相应的主观项保留 `unreviewed`。用户明确要求试听确认时，缺少试听证据会使该要求保持未满足。

### 7.3 交付状态怎样算

每项要求存储 `id`、`originRef`、`kind`、适用目标、范围、期望值、允许误差和所需证据。只把用户明确要求、授权与正式写入保护列为必须满足项。时长容差来自同一份已确认要求，计划检查、试剪与导出复用。节奏接近参考、黑场、静帧、重复和拍点偏差默认作为建议。Agent 可调整自己的草稿，无需逐条向用户申请豁免。

| 项目 | 通过依据 | 遇到缺口时 |
| --- | --- | --- |
| `preserve-audio` | 指定源内容完整覆盖所需时段，声音轨映射、音量、淡变与静音状态满足要求。对成片听感另记评价 | 映射缺失或混音来源不确定为 `unknown`，实际被静音为 `fail` |
| `preserve-file` | 核对已确认的文件内容摘要和引用、字幕时间及绑定方式 | 用户更新后旧检查为 `stale`，刷新保护基线并重做相关检查 |
| `required-range`、`excluded-range` | 逐项确认源区间、成片位置、顺序、持续时间、可见或可听条件。用实际相交范围检测禁用内容，含可定位的派生来源 | 只有时间线引用无法证明可见时保留未知。两项独立要求使用同一片段时显式核对是否允许共享 |
| `role` 与权限 | 按实际引用、有效用途和本次授权核对。参考用途在未获准入片时只能参与观察 | 用途冲突或缺失时标出相应文件与位置，不凭目录猜测授权 |
| `project` 与 `file` | 工程重读可解析，所需依赖存在。文件由指定版本生成，按真实字节探测时长、规格、流和解码结果 | 同路径换文件、截断、只生成局部预览或只交付了部分产物时保留未完成项 |

`openfilm task review status` 按以下优先顺序派生任务级交付结果。单个 `look.ok`、`render` 退出码或 Agent 的一句「完成」只作为相应事件。

1. 有未决提交、授权失效、用户拒绝或超出允许范围，返回 `blocked` 和恢复位置。
2. 已完成的检查与当前目标、依赖或任务修订不匹配，返回 `stale` 和需要重做的项目。
3. 有已证实未满足且可返修的要求，返回 `needs-revision`。缺必要产物、检查未知或范围未覆盖时返回 `pending`。同时存在时列出所有原因。
4. 必须满足项全部通过、产物完备、无未决操作，返回 `ready`。受控宿主保存签收记录后返回 `delivered`，任务进入 `completed`。仅请求可编辑工程时无需导出 MP4。非托管运行可输出报告和交付物，标记 `managed=false`。

与 SPEC-027 的旧状态投影保持显式映射，任务状态不反向写入 `.film/review.json`：

| SPEC-027 `openfilm.review/0` / `done.status` | SPEC-031 `openfilm.task-review/1` | 说明 |
| --- | --- | --- |
| `not-reviewed`、`no-render` | `pending` | 缺审片或必要产物；保留具体 `reason` |
| `stale` | `stale` | 主片、依赖或产物版本不匹配 |
| `failing` | `needs-revision` | 必须项失败，或用户要求返修 |
| `needs-signoff` | `blocked` | 等待宿主取得人类签收；Agent 不得自行写签收 |
| `done`、`done-with-waivers` | `ready` | 无豁免或存在显式豁免，具体项目列于 `waivers[]` |
| 无对应旧状态 | `delivered` | 只由宿主在交付签收持久化后产生，不从旧 review 推断 |

映射只用于兼容显示和报告；完整 `task-review/1` 是任务级记录的权威 schema。`ready` 不等于 `delivered`，`done*` 也不能代替宿主交付回执。

用户要求文件时，在已核对版本上调用渲染器，先写独立输出路径，完整解码与规格检查后登记 `artifactId`、`path`、`fileHash`、`filmHash`、`depsHash`、渲染设置和检查记录。保留上一次有效文件，失败时复用仍与输入匹配的渲染分块。只检查局部时不能把结论扩展到全片。任务恢复时针对指定文件重新核验，避免误取目录里最新的 MP4。

返修预算来自当前任务的有效授权，记录已用时间、计费调用与复核轮次。每轮以失败项、目标差异和证据版本比较进展。相同失败在同一方案上重复时，向 Agent 提供可换的动作。无可用方案或预算耗尽时暂停，交代已保留的版本、还差的要求和下一步。付费、上传或扩大范围沿用现有同意路径。

## 8. R-535 案例库与跨项目经验验证

### 8.1 在线检索和离线生产的分工

首版先用少量人工经验卡运行 R-534。离线处理在独立工作目录中按授权读取获准的成片和项目反馈，输出有版本的本地案例包。桌面和 CLI 只读取可用包。默认查询不上传工程、台词和图片，离线任务失败也不影响当前剪片。

| 数据对象 | 必备字段 | 何时更新 |
| --- | --- | --- |
| 来源 `Source` | `sourceId`、来源与指纹、授权的分析/展示/派生范围、有效期、分组、采集时间、可比的曝光数据 | 入库、许可变化或撤回时 |
| 拆解 `Observation` | `sourceId`、区间、镜头与声音事件、测量方法及版本、可信度、缺口、证据引用 | 文件或测量器改变时重算相关项 |
| 案例 `Case` | `caseId`、前景信息、剪辑问题、前后镜头、原声与画面切点差、已见结果、解释及依据 | 解释模型或人工纠正更新时重做解释，保留测量 |
| 经验 `Card` | `cardId`、版本、适用范围、前提、可选做法、代价、反例、复看问题、支持与相反案例、验证状态 | 经留出任务验证后发布、收窄、拆分或撤回 |
| 反馈 `Feedback` | `eventId`、任务与经验版本、命中原因、是否送达、是否采用、候选差异、返修及明确原因 | 每次任务内产生事件，跨项目复用需另有许可 |

每个版本包包含 `manifest.json`、`cards.jsonl`、`cases.jsonl`、可选的索引以及来源到案例、案例到经验的引用表。清单列出内容摘要、模型与索引版本、适用范围及撤回列表版本。另维护单调递增的全局 `revocationLedgerRev`；检索可用集为全局撤回集合与包内撤回集合的并集，任何旧包不得覆盖全局撤回。撤回采用两阶段：先记 `revoking` 并立即禁止检索/送达，再清除包、派生案例、向量索引和缓存引用，核验完成后记 `revoked`。版本导入校验引用、内容摘要及撤回版本后才更新当前指针。项目任务固定包版本，但撤回始终优先。不可用案例不得通过回退旧包、缓存或别名重新显示。

反馈事件以 `eventId` 幂等；同时保存规范化 payload hash。同 ID 同 payload 重放为 no-op，同 ID 不同 payload 返回 `event-id-conflict`，不得覆盖既有反馈。

### 8.2 大循环怎样从视频得到可试验的建议

| 阶段 | 离线过程 | 产出和检查 |
| --- | --- | --- |
| Observe 观察 | 导入有许可的热门成片、可比普通成片和自有试剪对照，标记题材、时长、时间窗与曝光口径 | 按创作者、系列、同源素材和近重复片段分组，先隔离评测集。缺曝光数据的样本仅保留可见热度 |
| Orient 判断 | `breakdown` 生成可复用证据。以切点或一组动作截取相邻镜头及跨切点声音，解释当前问题和选择 | 文字、画面向量、声音事件、时长变化及声画差分开索引。模型解释引用证据，混音无法确认原声时保留未知 |
| Decide 决策 | 在同类问题中按手法聚类，抽典型、相反和失败案例，按独立作品与作者报告支持数 | 生成可验证假设、预期收益、反例与预先选定的评测方案。只靠热度得到的关联保留为待验证 |
| Act 行动 | 生成候选包，在隔离项目上对比仅 Skill、加案例、加归纳经验和反例 | 固定简报、素材、模型、工具与预算。随机化候选展示顺序，评审者看不到组别 |
| Review 复核 | 核对简报符合度、返修分钟数、风格多样性和误改情况，定位失败环节 | 经人工复核后发布、缩小适用范围或退回。版本记录保留样本范围、观察结果和退回原因 |

### 8.3 在线检索与项目内循环

```text
openfilm experience find --task t17 --query 访谈转现场且保留句尾原声 --limit 3 --json
openfilm experience show interview-cut --version 2 --json
```

1. **先筛范围。** 读取当前任务可用的个人、团队和公共包。只保留仍获准使用的案例，按可用素材条件筛选。无授权或无结果时返回空集合和可用范围。
2. **分路找案例。** 文字检索问题和台词，视觉检索场景与动作，结构检索记录切点相对句尾的时间差、景别与动作阶段。缺模态时跳过相应索引。首版可仅用文字与结构。
3. **合并与解释。** 先按 `caseId`、规范来源指纹与版本做别名归一和去重；同一案例在每路只保留最佳 rank。然后将有效检索通道的前若干名按倒数排名融合，建议实验初值为每路前 20 项、每项贡献 `1 / (60 + rank)`，排名从 1 开始。融合分数相同时按稳定 `caseId` 排序。保留不同接法和可用反例，返回命中字段与出处。窗口与融合参数按留出集校准，排序分数只用于检索。
4. **回到本次任务。** Agent 在 Observe 阶段读工程与用户要求，Orient 阶段查相关经验，Decide 选一个可比较的差异，Act 调用 §6，Review 按 §7 回看。用户没有表达偏好时，撤回只记录为撤回。

以下为人工草稿的示意内容。实际发布包通过状态过滤，普通 `find` 只返回已发布且仍可用的版本。

```json
{
  "cardId": "interview-cut", "version": 2, "state": "draft",
  "question": "如何在访谈句尾切入现场",
  "conditions": ["可独立保留原声", "现场画面能说明当前话题"],
  "options": ["提前进入准备动作", "保留表情后接动作中段"],
  "risk": "人物表情可能改变这句话的含义",
  "reviewQuestions": ["尾音是否完整", "笑意是否仍能看见"],
  "supportCaseIds": [], "counterCaseIds": [], "validation": "untested"
}
```

反馈事件分别记录 `retrieved`、`provided`、`tried`、`adopted`、`reverted` 与明确的 `userReason`，使用事件 ID 去重。执行器故障与剪辑选择不佳分别统计。授权撤回时先使受影响来源不可查询，再沿引用表移除派生片段、缓存与向量，重建索引并重新审查依赖这些来源的经验。普通任务保存最少的版本与处理记录。

## 9. 端到端流程与宿主集成

### 9.1 E1 访谈改剪

以 §1 的 12 秒工程开始，另准备两条真实测试媒体和一份有句尾字幕的 VTT。用户选区 `[8,11)`。以下为拟议的验收流程。

| 时点 | Agent 或宿主动作 | 可核对的结果 |
| --- | --- | --- |
| 接手 | 宿主建立 `t17`，在首轮提供主片版本、选区、字幕变化和保护范围 | Agent 能区分 `face`、`door` 与独立原声 `a2`，看到 `c7` 的文本与时间 |
| 取证 | Agent 读成片窗口与开门源区间，按需取连续帧 | 能追溯到同一动作的源时间和成片位置，明确当前会话能否试听 |
| 试剪 | 在 `tr1` 上生成 A、B 并作局部对照 | 与 §1 的时间一致，独立原声和字幕不变。未提交时主片字节与历史不变 |
| 用户插入修改 | 在预览完成后修改外部 VTT 的 `c7`，只替换文字 | `filmHash` 不变但旧 `depsHash` 失效。采用 A 时返回 `dependency-stale`，显示字幕变化 |
| 恢复与选择 | 在新字幕版本上重建候选，重新观察接缝。Agent 选择保留笑意的 B，或给出支持另一版的依据 | 旧评价保留于历史。正式写入含用户最新字幕引用，提交差异只影响允许的画面窗口 |
| 交付 | 检查新主片与保护项，返回可编辑工程和未核验项 | 已验证的原声映射与主观听感分开说明。任务没有要求 MP4，无需生成整片文件 |

### 9.2 E2 无人值守的 30 秒参考混剪

测试委托明确要求一份可编辑工程和一份 MP4。测试输入给定时长 `30.00 ± 0.10 s`（包含边界，即 `[29.90,30.10]`）、画幅 `1920 × 1080`、指定音乐、一条仅可观察、禁止入片的参考片、必用的 `take-a` 源 `[3,5)` 和禁用的 `take-b` 源 `[10,12)`。这些参数仅适用于本用例。Agent 可自行组织镜头数、节奏、叙事顺序和转场。

1. 宿主绑定用户原话、允许范围、交付目标和可用预算。存在可用计划卡时读取已确认内容并核验版本。前次批准失效且本次没有等价委托时保留草稿，给出需要确认的具体范围。
2. Agent 先查素材覆盖和参考片可观察范围，再根据候选缺口取样。分段决定哪些画面和声音进入时间线。生成内容、上传或付费能力不在委托内时，可在已有素材中重排。
3. 每段记录 `segmentId`、作用窗口、取材依据、已采用 `opId`、实际主片 `filmHash` 和待检查项。重排导致后段时刻改变时按片段引用重新定位。有意重用镜头时仍核对用户明确的禁用区间。
4. 故障注入时固定在第 2 个提交事务的 `after-film-replace-before-ops-append` 点中断进程；恢复时切换 Harness，显式恢复同一任务和 `opId`。新会话应得到已应用的段落、本次保护范围、未决操作和下一步。只补齐权威日志/回执，不重复写片或重复插入段落。另对所有事务 failpoint 运行恢复矩阵。
5. 初次导出并登记 artifact 后、`task review run` 之前，在单独轨迹中以新字节替换相同路径文件。审片/交付必须按句柄重算 `fileHash`，标旧 artifact 为 `stale` 并拒绝签收，随后重新导出和核验。
6. 按最终 MP4 的 `ffprobe format.duration` 核验时长，须落在 `[29.90,30.10]`；按 `v:0` 的实际 `width`、`height` 核验为 `1920×1080`，不使用时间线声明代替文件测量。30.20 秒必须 `fail`。
7. 使用 `uses` 的完整查询及可见画面证据，断言 `take-a` 的源 `[3,5)` 全区间出现在成片；断言 `take-b` 的 `[10,12)` 在任意速率、任意部分重叠、任意轨道和可证明派生来源下均无交集；断言参考片及其内容等价副本零入片。身份或查询不完整时不得判通过，返回 `unverified`。
8. 交付工程、指定 MP4、各要求的核验结果和未核验的主观项。若只有参考片且不存在任何获准可用画面，返回素材缺口和可恢复点，保留用户现有工程。

固定 Harness 矩阵随每次 E2 结果保存为 `harnessCapabilities`：

| 能力项 | CLI 纯文本基线 | 桌面图像通道 | 多模态通道 | 缺失/未知处理 |
| --- | --- | --- | --- | --- |
| 文本输入、命令工具、工程授权访问 | 必须支持 | 必须支持 | 必须支持 | 不满足则该轨迹不具 E2 资格 |
| 图像输入 | 不支持 | 支持 | 支持 | Agent 不得声称看过画面，保留视觉项未核验 |
| 音频输入/试听 | 不支持 | 可不支持 | 支持 | Agent 不得声称试听；只有用户要求试听时阻断交付 |
| 跨轮任务恢复 | 由 OpenFilm task 状态提供 | task 状态加 Harness 会话 | task 状态加 Harness 会话 | 必须经恢复读取，不依赖私有 prompt 历史 |
| 联网/外发与费用回报 | 按宿主策略显式声明 | 按宿主策略显式声明 | 按宿主策略显式声明 | `unknown` 按禁用处理，预算只从宿主记账 |

E2 至少固定执行 CLI 纯文本和一个图像输入配置；可选多模态配置单列，不与基线合并。能力声明、Harness/模型版本、工具列表、允许外发策略和预算均写入结果，不允许由模型自述代替。

### 9.3 桌面与 CLI 如何共用一次提交

只读请求与本地候选可离线。桌面、CLI 和 HTTP adapter 只做协议转换，全部调用同一 `auto-edit` service 层；禁止三端分别实现授权、试剪、review 或提交逻辑。受控任务由 Studio 为已绑定项目提供下列拟议接口。宿主从当前连接和已生效委托中取得项目、actor 与允许范围，调用方不能指定自己是用户。无法连接宿主时，写入路由 fail-closed。

| 接口 | 请求与结果 | 失败处理 |
| --- | --- | --- |
| `POST /api/projects/{id}/auto-edit/tasks` | 提交 §3.2 的委托草稿和原始引用，返回任务 ID、修订与授权状态 | 无有效委托时仍可建立草稿与预演。缺少的决定由宿主向用户呈现 |
| `GET /api/projects/{id}/auto-edit/context` | 项目/素材上下文、目标、游标与字段选择 | 只读；部分字段不可用时返回覆盖状态，不隐式分析 |
| `GET /api/projects/{id}/auto-edit/tasks/{taskId}`、`PATCH /api/projects/{id}/auto-edit/tasks/{taskId}`、`POST /api/projects/{id}/auto-edit/tasks/{taskId}/cancel` | 查询、修订或取消任务；更新需带 `expectedTaskRev` | 修订冲突 409；取消遵守 §3.3 的在途事务优先级 |
| `POST /api/projects/{id}/auto-edit/tasks/{taskId}/trials`、`POST /api/projects/{id}/auto-edit/trials/{trialId}/candidates` | 建立试剪和不可变候选 | 共享 `createTrial`/`propose` service；基线冲突返回 409 |
| `POST /api/projects/{id}/auto-edit/candidates/{candidateId}/preview`、`POST /api/projects/{id}/auto-edit/trials/{trialId}/compare` | 指定预览目标、窗口、字幕/混音模式 | 返回 `previewCapability`、`depsStatus`；unsupported 不回退主片 |
| `POST /api/projects/{id}/auto-edit/tasks/{taskId}/commit` | `candidateId`、`baseHash`、`taskRev`、`opId`。宿主核对候选内容与保存的操作，重算差异后返回正式回执 | 版本冲突 409，授权不足 403，操作无效 422。连接中断后以原 ID 查状态 |
| `GET /api/projects/{id}/auto-edit/operations/{opId}`、`POST /api/projects/{id}/auto-edit/operations/{opId}/undo` | 查询操作或申请类型化撤回 | 仅确认没有项目内记录时返回 `absent`。网络失败不等于缺少记录；undo 使用新 `opId` 与当前 `filmHash` |
| `POST /api/projects/{id}/auto-edit/tasks/{taskId}/reviews`、`POST /api/projects/{id}/auto-edit/reviews/{reviewId}/assessments`、`GET /api/projects/{id}/auto-edit/tasks/{taskId}/review-status` | 创建 task review、追加评价、派生状态 | 只写 `openfilm.task-review/1`，不复用 SPEC-027 指标 review |
| `POST /api/projects/{id}/auto-edit/experience/find`、`GET /api/projects/{id}/auto-edit/experience/{cardId}` | 按任务授权检索案例和经验卡 | 只返回撤回账本过滤后的已发布版本 |
| `POST /api/projects/{id}/auto-edit/tasks/{taskId}/deliver` | `taskRev`、完整 `filmHash`、`artifactIds`、`reviewIds`、`deliveryId`。复检授权、文件内容和所有必要条件，保存签收回执 | 过期、缺失或未知时返回逐项原因。重复的同一交付请求只读原回执 |

CLI 的 `trial commit` 和撤回候选都进入同一个提交入口。`openfilm task deliver --task <taskId> --delivery-id <id> --json` 向宿主提交当前明确选定的版本与产物。若同一交付类型有多个有效文件，需显式选定 `--artifact <id>`。委托、申请、允许和拒绝分别留存，未接通托管通道时 CLI 标出本次可执行范围。完成的签收记录存入 `deliveries/<deliveryId>.json`，历史报告按签收时的版本展示。

## 10. 测试与验收

### 10.1 自动化回归矩阵

以下为新增能力实现后应运行的用例。纯函数测试固定时基和输入文件，集成测试使用临时工程。事务故障注入点固定为 `before-intent-fsync`、`after-intent-fsync`、`after-snapshot-fsync`、`after-film-replace-before-ops-append`、`after-ops-append-before-receipt`；注入后强制关闭进程并从另一进程恢复。真实模型评分另列，避免把模型是否选 A 当成工程正确性的断言。

| 编号 | 操作与异常 | 预期结果 |
| --- | --- | --- |
| T01 | 查询 §4.2 的 2 倍速片段、与其相邻的区间及重复使用的副本 | 重叠返回 `[9,10)`，相邻无重叠，多次使用逐次可见，并集时长只计一次 |
| T02 | 空卡库、图片、短视频 VTT、无声素材、缺 VAD，查询前后比较目录 | 首读不产生分析、上传或项目文件。字幕可发现，静图可列出，无声和未测可区分 |
| T03 | 同路径换源、只改外部字幕、只改无关卡片各一次 | 换源使相关证据失效，改字幕仅使相关依赖失效，改无关卡片不废弃可用候选 |
| T04 | 桌面文本、带图、终端三种调用读取同一窗口，超出摘要容量后翻页 | 工程事实一致。图片通道按能力降级。省略项可找回，过期游标提示重查 |
| T05 | 上下文准备后发送失败/排队/steer 确认、重复 delivery ack、会话重开和读取超时 | 准备阶段不改 `skillsGiven`、游标或提醒状态；仅 ack 后幂等提交一次。operational 日志无文本正文，model-payload 默认不落盘；诊断开启时按 7 天策略清理 |
| T06 | 用 §1 输入分别生成 A 和 B，两版交替预览后丢弃 | 时间和差异符合 §1、§6。基线未被原地修改，预览产物不互相覆盖 |
| T07 | 同画面改两种声音接法，另测跨边界淡出、页面、字体、字幕和调色 | 匹配窗口与完整渲染对应片段对照，比较帧位置和未压缩混音。无法等价时明确返回限制 |
| T08 | Studio 与 CLI 两进程同时提交相同 `filmHash`，或提交时人改了轨道 | 共享锁/CAS 下只有一个基线变更生效，后续请求需重建。受保护轨和人工修改不丢失 |
| T09 | 在每个固定 failpoint 崩溃，覆盖权威日志缺失、receipt 丢失、重复 `opId` 和不同 request | 按 §6.3 恢复；只应用一次、预算只结算一次。同 ID 不同内容返回 `opid-reused`，无 intent/receipt 但主片已变时进入 `reconcile-required` |
| T10 | 采用后分别修改无关字幕、同一片段入点，再撤回 | 前者保留字幕并恢复本次变化，后者指出冲突，未预演前不覆盖 |
| T11 | 有意留黑、错拍或重复，另测参考片误用与禁用源部分重叠 | 创作观察不拦截。明确用途与禁用要求未满足时不能签收 |
| T12 | 主片没变，同路径替换导出文件，或拿旧局部预览申请交付 | `openfilm task review status` 返回相应失效或缺失原因，只有重新核验实际文件才能完成 |
| T13 | 图像送达但没有试听通道，分别测试有、无明确试听要求 | 均不声称听过。仅在试听是必要条件时保留对应未完成项 |
| T14 | 缺向量索引、案例包损坏、授权撤销、退回旧包 | 仍能按现有能力剪辑。撤销的材料不会从旧包或缓存重新出现 |
| T15 | 相同反馈事件重放、用户改回却没有说明、同系列跨评测集 | 事件只计一次，不推断用户长期偏好，泄漏的样本组从评测移除 |
| T16 | Artifact 路径含 `..`、UNC、ADS、设备名、越界符号链接或检查后替换文件 | 写入被拒绝；摘要和最终写入使用同一已验证句柄；媒体只读链接不可写 |
| T17 | candidate TargetView 组合静态/动态页面、本地/缺失字体、不同字幕路径、远程依赖及局部/全片混音 | 每项按能力矩阵得到 `exact|partial|unsupported`；`depsStatus` 准确，局部 mix 不冒充 full-mix/normalized |
| T18 | 无 intent/receipt 而主片内容已变；锁持有进程退出；坏掉的 JSONL 尾行 | 前者和日志歧义均 `reconcile-required`，不覆盖；锁仅在确认 owner 失效后回收；原始日志留证 |
| T19 | 全局撤回版本高于任务固定包，清理过程中断，旧包/索引/缓存回退 | `revoking` 即停止检索与送达；完成级联清理后才 `revoked`；任何旧包不可复活内容 |
| T20 | E2 构造 `take-a [3,5)`、禁用 `take-b [10,12)`、参考内容和边界时长/分辨率 | 前者完整可见覆盖；后两者零交集/零复用；仅实际 MP4 满足时长和 `v:0` 规格才通过 |
| T21 | E3 分别缺素材、撤授权、耗尽预算、不可用模型 | 任务安全暂停并返回恢复点；不扩大授权、不继续付费、不覆盖主片、不报告 `ready/delivered` |

### 10.2 整体验收与效果评估

E1 在带图桌面和纯文本终端分别执行，记录每次实际送达的素材、生成的候选、保留的用户改动和未核验项。E2 按 §9.2 固定 Harness 能力描述、工件替换时机和事务注入点。对同一用例分别运行正常、进程中断恢复、同路径产物替换四条轨迹。固定测试工程须能从最终文件追溯到主片、权威操作事件和来源。E3 对四种停止原因分别注入故障，按下表验收：

| E3 故障 | 必须停止的动作 | 保留与恢复结果 |
| --- | --- | --- |
| 必要素材缺失/换源 | 不得以未核验替代物继续生成或签收 | 保留既有候选；返回精确路径/区间和可恢复点 |
| 宿主撤销授权 | 不启动新模型/媒体调用或写入；先对账已持久化提交 | 保留权威日志、预算结算与主片；授权恢复后重新校验 `policyRev` |
| 预算耗尽 | 不再发起计费调用或自动提交；释放/结算预留遵循幂等账本 | 保留当前 task/trial 与未完成项，返回超额原因和宿主给出的下一步 |
| 模型不可用 | 仅执行已明确允许的有限重试；无可用模型时停止自治决策 | 保留进度和已有候选，不把空结果当完成，允许换 Harness 后恢复 |

上述停止轨迹均不得进入 `ready` 或 `delivered`，只读检查和安全对账仍可用。

效果评估按同一素材、简报、预算和模型逐步增加上下文、试剪、Skill、案例和经验卡。另设相同输入条件下的模型对照。按题材记录可交付比例、人工介入次数、返修分钟数、盲评偏好、风格多样性、输入量、调用成本和耗时。检索报告另列前若干名中能找到相关案例与反例的比例。评估者可选两版都合适或两版都不合适。公开样本规模和分组结果，基线建立前不承诺模型收益。

R-534 两项主观指标按固定盲评集计算：

| 指标 | 分子 / 分母 | 盲评与报告口径 |
| --- | --- | --- |
| 简报符合度 | 被评成片中满足的、可评估的必需 brief 条目数 / 全部可评估必需条目数；不可评估条目另报，不计入分母 | 至少两名不知道 Agent/版本/实验组的评审者独立判断；分歧由第三人裁决。按条目及项目同时报告比例和置信区间 |
| 接缝问题发现率（召回率） | Agent 在未提示问题位置前识别出的、与裁决标签匹配的接缝缺陷数 / 盲评集人工裁决确认的全部接缝缺陷数 | 由独立剪辑师先标出缺陷类型与时间窗；评审者看不到 Agent 标记和实验组。并报告误报数/全部 Agent 标记数，避免只靠过度报错提高召回 |

标注者先用独立校准集统一 rubric、匹配窗口和缺陷分类；锁定定义后冻结盲测集。通过阈值在盲测前按校准结果预注册，本文不预设虚构的效果阈值，也不得根据盲测结果回调。每轮同时报告分子、分母、不可评估数、评审者一致性和阈值版本。若评审者一致性未达预注册标准，该批结果标为不可判定，不用于宣称提升。

## 11. 兼容、回滚与开放问题

| 交付顺序 | 可单独启用的能力 | 回滚与保留 |
| --- | --- | --- |
| P0 · R-531、532 | 先提供双向时间查询与只读上下文，再在桌面发送短摘要 | 关闭自动附加后保留原有消息和 CLI。旧工程无需建卡或迁移 |
| P1 · R-533 | 先开放候选、差异和局部预览，再接受控提交 | 停止新写入，先处理未决意图。保留历史版本、回执和用户主片 |
| P1 · R-534 | 开放主动复核入口、人工经验卡和交付报告 | 禁用新增建议，保留已经生效的用户要求与检查记录。未接通核验时不声明受控交付成功 |
| P2 · R-535 | 先做获准案例的本地检索，再评估向量化与离线聚合 | 指向仍有效的旧包，或退到 Skill。授权撤销继续有效 |

**需要样本决定的参数。** §5 的上下文大小、图片数量与等待时间由首轮成功率、重复查询和等待实测校准。§6 的预览一致性需用多种页面与字幕依赖的真实项目验证，特别关注局部混音和全片响度归一化的差异。§8 的检索窗口和融合参数依赖留出集。以上均属于实现试验，不能作为硬性剪辑规则。

**验证边界。** 本文已用现有编辑内核验证 §1 的工程变换。新增模块、命令、IPC 扩展、受控并发、真实媒体预览和经验库已随 R-531 合入 `dev`（最初在 `feat/R-531-auto-edit`）；跨 Harness 恢复与效果评估仍需按本节矩阵验证。讨论依据见 [RES-025](../research/2026-12-16-agent-editing-layers-review.zh-CN.md) 和 [RES-026](../research/2026-12-16-agent-context-trials-learning.zh-CN.md)。
