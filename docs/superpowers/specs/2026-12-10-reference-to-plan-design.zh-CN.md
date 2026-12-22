---
id: SPEC-026
type: spec
status: 待审
implementation: 已实现
date: 2026-12-10
related: [R-528, R-525, SPEC-007, SPEC-010, SPEC-016, SPEC-017, SPEC-019, SPEC-022, SPEC-023, SPEC-024, SPEC-025, SPEC-027, SPEC-028, RES-016, RES-019, RES-020]
---

# SPEC-026 / R-528 参考片到计划的链路与自治模式

> 日期：2026-12-10
> 基线：`dev` 1256dcf。计划卡代码与 SPEC-022/023 最初在 `feat/R-525-plan-card` 上，下文写作 `R-525:<路径>:<行>`，不做链接。基线更新（2026-12-22）：计划卡、R-531 与 R-536 均已合入 `dev`，当前实现与文档以 `dev` 为准。
> 范围：设计，本文不改代码。实现落在 `openfilm plan`（R-525 的 `plan.mjs`）、`breakdown probe` 的输出、film 与 breakdown 两个技能、`.film/settings.json`。
> 关联：R-528；计划卡 SPEC-023 `docs/superpowers/specs/2026-12-04-host-plan-card-design.zh-CN.md`、问题回路 SPEC-022 `docs/superpowers/specs/2026-12-02-harness-question-loop-design.zh-CN.md`（最初在 R-525 分支，已合入 `dev`）；参考片拆解 [SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md)、G10 门 [SPEC-016](2026-11-27-rea-capability-transfer-design.zh-CN.md)、置信度 [SPEC-017](2026-11-27-breakdown-evidence-validity-design.zh-CN.md)、区间 [SPEC-019](2026-11-27-range-and-derived-assets-design.zh-CN.md)；同批 [SPEC-024](2026-12-10-edit-ops-cli-design.zh-CN.md)、[SPEC-025](2026-12-10-material-semantics-design.zh-CN.md)、[SPEC-027](2026-12-10-target-review-and-done-design.zh-CN.md)、[SPEC-028](2026-12-10-skill-command-alignment-design.zh-CN.md)；实测 [RES-016](../research/2026-11-25-workspace-intake-and-plan-confirmation.zh-CN.md)、[RES-019](../research/2026-11-27-wingman-library-capability-measurement.zh-CN.md)、[RES-020](../research/2026-11-27-film-workflow-graph.zh-CN.md)。
> 不做什么：不给候选打语义分（归 SPEC-025）；不执行编辑、不做破坏性 diff（归 SPEC-024）；不做成片对照（归 SPEC-027）；不改拆解 cap 的算法和 G10 处置；不改计划卡 UI 的交互。

## 0. 结论

1. **计划草稿由确定性命令 `openfilm plan draft --from-ref` 从参考片拆解生成，LLM 不从零手写 `shots[]`。** RES-016 那次按参考片剪的会话共 135 个动作，0 次计划、0 次提问。手写的镜头表没有 evidenceId，时长是编的。命令把 `shots` 的切点、`motion`、`beatGrid` 原样抄进计划，LLM 只补目标、选材和理由。
2. **镜头分成槽位（slot）和填充（fill）两层。** 槽位来自参考片，包括位置、时长、运动和拍点；填充是我方素材的 `source + range`。现在 plan/0 的 shot 缺 `source` 或 `range` 就报错（`R-525:packages/openfilm/src/plan.mjs:169-177`），写不出"这里要一个 2.1 秒的推镜，素材还没选"。plan/0 未合并、未发布，所以原地放宽，不升 plan/1，省掉一次迁移。
3. **测不了的写进 `unknowns[]`，不写进槽位。** G10 门里 veto 的 composition、ocr、packaging、sections、embeddedAssets，以及只给位置的 transitions，都列为未知；镜头角色（开场钩子、铺垫、高潮）没有能力来源，`role` 一律为 `null`。不让草稿去猜，因为计划卡会把草稿内容当事实展示给人批准。
4. **候选由工具列出，agent 来选，批准决定能否执行。** `plan candidates <slotId>` 按时长贴合度和已确认区间排序，但不自动填。语义覆盖是 0/113（RES-020），`find --q` 只匹配路径（`packages/openfilm/src/breakdown-cli.mjs:455`），现在自动填等于按文件名猜。SPEC-025 落地后，语义分作为一个排序项接进来。
5. **R-525 M4 的技能规则在本文定稿，写进现有的 film 和 breakdown 技能，不新开技能。** `packages/openfilm/manual/` 只有 breakdown、film、media 三个技能，没有一个提到 `plan.json`。单开一个计划技能，agent 剪片时读的是 film 技能，读不到新技能里的规则。
6. **`decidedBy` 必须如实记录，agent 永远记不成 `person`。** 现在 `decidePlan` 无条件写 `via: 'host'`（`R-525:plan.mjs:490`），CLI 的 approve 又不传 `decidedBy`（:620-626），所以 agent 在 shell 里执行一次 `openfilm plan approve`，记录就和人在计划卡上点批准完全一样。不先补这个洞，后面的任何自治模式都区分不了谁批准了计划。
7. **自治模式分副驾驶和全自动两种，推荐默认副驾驶、按项目切换（D-1）。** 两种模式共用一套记录，只在"谁的决定算数"上不同。全自动模式下 agent 可以自批计划和破坏性步骤，但受预算约束，每一步都留痕。没有选"只做副驾驶"，因为 DSH 没有提问通道（`apps/desktop/src/agents.mjs:101`，`approve: true`），在这类 harness 上会话只能停在 pending。
8. **计划批准是后续两道门的输入，不能代替它们。** SPEC-024 的 `edit apply` 拿 `preserve[]` 拒绝改动，并按模式决定破坏性改动要不要确认；SPEC-027 的 `review` 拿槽位对照成片。计划批准本身不放行任何破坏性操作，沿用 SPEC-023 §0.4。

## 1. 现象与证据

### 1.1 会话里没有计划

- RES-016：一次按参考片剪片的会话，135 个动作，用时 26 分 17 秒，0 次 ask、0 次 plan、62 次文件改动。会话新增了 27 个路径（素材库硬链接），BGM 被换成 Awakening，成片 25 个镜头。在这期间，人没有在任何一个节点上看到过方案。
- 技能里没有计划。`packages/openfilm/manual/` 下三份 SKILL.md 都没有出现 `plan.json` 或 `openfilm plan`。`packages/openfilm/SYSTEM_PROMPT.md:14` 写的是 "Make sensible choices yourself... Ask only when a wrong guess would waste their time or money"，没有说什么情况下必须先给方案。
- 技能里也没有教怎么读参考片。probe 只在 `breakdown/SKILL.md:20` 出现过一次（"Probe only finalists"），讲的是给素材挑终选，与拆参考片无关。

### 1.2 计划格式已有，但装不下参考片

- 计划状态由代码派生，不信任文件里写的值。`R-525:plan.mjs:113-122` 的 `deriveFrom` 依次判断 invalid、host 决定、draft、expired、question_pending、pending。只有 `questionId === null && via === 'host'` 的决定算数（`lastHostDecision`，:94-101）。写入时必须带 `expectedRevision`；`baseRev` 是对 film.html、assets.json 以及每个 shot source 的大小和 mtime 求的 sha256。
- shot 只认 id、role、source、range、why、evidenceIds、confidence 七个键（:169-177）。`source` 必须在项目内，缺失时 `insideProject(undefined)` 返回 null，按错误处理；`range` 缺失也报错。参考片能给的是"位置加时长"，给不出我方素材，因此写不进去。
- `steps[].destructive` 只做类型校验（:276），没有任何代码读它。`plan check --coverage` 直接返回 "coverage not implemented"（:605）。
- 决定的记录方式：`decidePlan(project, {action, note, expectedRevision, decidedBy = 'person'})`（:480）。CLI 路径（:620-626）和桌面 `R-525:apps/desktop/src/plan-ipc.mjs:121` 都不传 `decidedBy`。

### 1.3 拆解能给什么，不能给什么

G10 真值表 v1（`packages/breakdown/src/eval/truth-table.mjs`，语料 res-019-wingman，14 条，见 RES-019）：

| 能力 | 处置 | 对计划的意义 |
| --- | --- | --- |
| `shots` | expose | 29 个切点、43 个镜头，0.1 秒以下的闪切单独标 `flash`（`caps/video/shots.mjs:8`）；给出槽位的位置和时长 |
| `rhythm` | expose | 由 shots 投影出 `shotCount`、`cutsPerMinute`、`medianShotSeconds`（`caps/video/rhythm.mjs:50-52`） |
| `motion` | expose | static 14、handheld 17、pan 5、pushIn 4、pullOut 1、失败 2；慢推镜可能被读成 static |
| `cadence`、`kenburns` | expose | 可作为槽位附注 |
| `beatGrid` | expose | p = 0.005；170.2 与 152.6 BPM 有倍频歧义，需要带候选值 |
| `transitions`、`overlays` | candidate | 只给位置；抽查中有硬切被判成 wipe |
| `composition`、`embeddedAssets`、`ocr`、`packaging`、`sections` | veto | 不可用 |

`packages/breakdown/src/eval/eval-gate.mjs:11-33` 规定 candidate 不进卡片，也不进 LLM 的工具列表；veto 的 cap 直接拒跑（`breakdown-cli.mjs:722`）。

另一个缺口在证据 ID 上。probe 输出的证据是 `{cap, version, confidence, m, md, l}`（`breakdown-cli.mjs:785-792`），不带 evidenceId；`ranges`（:913）和 enrich（:1700）的输出则带。记录本身是有 evidenceId 的（`record.mjs:19`，格式为 `${source.id}:${cap.id}:${paramsHash}`）。计划要引用证据，probe 就得把它输出出来。

SPEC-010（草案，部分实现）的内容轴（开场钩子、场景、叙事）至今为空。

### 1.4 各 harness 的确认能力

- DSH：`agents.mjs:101` 以 `--profile acp`、`approve: true` 启动，`requestPermission` 自动选"允许"（:1374-1378），也没有 ask 工具（SPEC-022 :28-30）。
- Claude：`apps/desktop/chat/src/state/local-agent-store.ts:363` 强制 `bypassPermissions`，`plan` 和 `collaboration_mode` 两个偏好被丢弃（:371）。
- 只有 Pi 注册了 ask（`pi-agent.mjs:236`，RES-016）。
- 桌面给每个 agent 会话设置 `OPENFILM_AGENT=app:<conversation>` 和 `OPENFILM_AGENT_NAME`（`agents.mjs:1341-1344`）。

由此可知，harness 的权限弹窗不能当作"人已确认"的通道。能当通道的只有计划卡写下的 host 决定。

推测：用户自己在终端里启动 harness 时，环境里没有 `OPENFILM_AGENT`，CLI 无法区分调用者是 agent 还是人（见开放问题）。

## 2. 目标与非目标

### 2.1 目标

- 给定参考片，`plan draft --from-ref` 输出一份 draft 计划：每个参考镜头对应一个槽位，带 evidenceIds，不可测项列在 `unknowns[]`。在 wingman 参考片上，槽位数等于 `shots` cap 给出的镜头数。
- `plan candidates` 对每个槽位最多返回 N 个候选（默认 5），附分项分数和 evidenceIds；`plan check --coverage` 报告已填槽位数与总数，以及总时长与目标时长的偏差。
- film 技能写明什么情况必须先出计划、出了计划之后怎么停；breakdown 技能写明怎么读参考片。
- `decision.decidedBy` 能区分 person、agent 和 cli，agent 无法被记成 person。
- 两种自治模式的门、预算、停止条件和记录都有明确定义，SPEC-024 和 SPEC-027 按本文读取模式与预算。

### 2.2 非目标

- 不按内容自动选材，也不给候选打语义分。SPEC-025 落地后再接入。
- 不做"参考片进、成片出"的一键流程。全自动模式下仍要逐步走计划、编辑、审片。
- 不改 G10 门的处置，candidate 和 veto 的能力不进计划。
- 不防恶意 agent。agent 能直接改 `.film/` 和 film.html，本文的记录只能让篡改事后可查，拦不住（§5.5）。
- 不改 SPEC-022、SPEC-023 的正文。它们写着"不做无人确认的自动成片"，与全自动模式冲突，这一点在 D-1 里摆出来，由负责人决定是否修订。
- 计划卡展示槽位和 unknowns 属于 R-525 M3 的 UI，本文只定数据。

## 3. 流程

```text
人：给出参考片和一句目标（"照这个节奏剪 30 秒"）
  → agent（film 技能）：识别参考片（role=reference，或路径含"参考"/references）
  → openfilm breakdown probe <ref> --shots；--cap motion；--cap beatGrid
  → openfilm plan draft --from-ref <ref> --goal "…" --write
       写入 .film/plan.json：status=draft，槽位来自参考片，填充为空
  → 对每个槽位：openfilm plan candidates <slotId> → agent 选一个，写 source/range/why
  → openfilm plan check --coverage：全部填满或标 skip
  → agent 把 status 改为 pending（R-525 现有规则）
       副驾驶：计划卡出现，agent 结束本轮；人批准、修订或拒绝后，续写消息唤醒 agent
       全自动：agent 执行 openfilm plan approve，记 via=agent，接着往下做
  → openfilm edit apply（SPEC-024）：命中 preserve 一律拒绝；破坏性改动按模式确认或计入预算
  → 渲染 → openfilm review（SPEC-027）→ 最多改 3 轮
  → 完成清单（SPEC-027 的 done.status）
失败：probe 失败 → 停在拆解，说明是哪个 cap；候选为空 → 槽位标 skip 并写原因；
      计划过期 → plan check 后重新提交，必要时重新 draft
```

没有参考片时流程从 `plan draft --goal` 开始，槽位为空，agent 按原方式写 shots；其余步骤相同。

## 4. 状态与失败恢复

计划状态沿用 R-525 的派生规则，本文只改"哪个决定算数"（§5.4），不新增计划状态。全自动模式的停止不是计划状态，而是一次 CLI 拒绝加上 agent 的最终回复。

| 状态 | 含义 | 用户看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| 参考片未拆 | 给了参考片，还没有 shots 证据 | agent 说明正在拆参考片 | `breakdown probe <ref> --shots` | 参考片的证据集 |
| draft | 槽位已生成，填充未完成 | 计划卡不弹出（draft 不上卡） | `plan candidates`，逐个填 | `.film/plan.json` |
| pending | 已提交，等待决定 | 计划卡；全自动下 agent 自批 | 批准、修订或拒绝 | `plan.json` 的 `decisions[]` |
| question_pending | 有未答的阻塞问题（至多 3 个） | 问题卡 | `plan answer` | `plan.json` 的 `questions[]` |
| approved | 最后一个有效决定是批准 | 卡上显示批准人（person 或 agent:名字） | `edit apply` | 最后一条决定的 `decidedBy`、`policy` |
| rejected | 人拒绝或要求修订 | 卡上显示原因 | agent 按原因重写 | 决定的 `note` |
| expired | film.html、素材或参考片变了 | 卡上标"已过期" | `plan check` 后重新提交 | `filmRevision` 与 `baseRev` 不等 |
| 预算用尽（全自动） | 下一步会超预算 | agent 最终回复列出原因和已花费 | 人看计划，改预算或改回副驾驶 | CLI 退出码 4 `over-budget`；`plan show --json` 的 `autonomy.spent` |

各失败点的处理：

| 失败 | 行为 | 恢复 |
| --- | --- | --- |
| `shots` probe 出错或超时 | 不写计划，报告 cap 和错误 | 重试，或人提供镜头时间表（`--shots-from <json>`） |
| 参考片时长与目标时长之比超出 0.8–1.25 | `plan draft` 退出码 2，要求选 `--keep pace` 或 `--keep count` | 带参数重跑 |
| 参考片没有音轨，或 beatGrid 失败 | 槽位不带 `beats`，`unknowns[]` 加一条 `beatGrid` | 无需恢复，计划照常 |
| 某槽位候选为空 | 槽位写 `skip: {why}` | 人在计划卡上看到并决定 |
| `plan approve` 由 `cli` 调用者执行（§5.4） | 决定照写，但在副驾驶下不算数，状态仍为 pending | 人在计划卡上批准 |
| `--write` 时已有计划 | 退出码 1 `plan-exists` | `--replace --expected-revision <n>` |

## 5. 方案

### 5.1 计划格式：plan/0 原地放宽

```json
{
  "schema": "openfilm.plan/0",
  "status": "draft",
  "goal": "照参考片节奏剪 30 秒",
  "reference": {
    "path": "assets/ref/wingman-ref.mp4", "sha256": "…", "range": [0, 31.4],
    "gate": { "version": 1, "corpus": "res-019-wingman" },
    "scale": { "keep": "count", "factor": 0.955 }
  },
  "shots": [{
    "id": "s03",
    "slot": { "at": 4.02, "duration": 2.01, "motion": "pushIn", "beats": [4.04, 4.88],
              "flags": [], "evidenceIds": ["<refId>:shots:ab12", "<refId>:motion:cd34"] },
    "role": null,
    "source": "assets/clips/run-02.mp4", "range": [12.0, 14.0],
    "why": "同为推镜，人物从左入画", "evidenceIds": ["<srcId>:range.shots:ef56"],
    "confidence": "partial"
  }],
  "unknowns": [
    { "what": "transitions", "why": "candidate：只有位置，类型不可信" },
    { "what": "composition", "why": "veto（G10 v1）" },
    { "what": "role", "why": "没有内容轴能力（SPEC-010）" }
  ]
}
```

- `slot` 是可选键，键固定为 at、duration、motion、beats、flags、evidenceIds，由 `plan draft` 写入。带 `slot` 的 shot 允许暂缺 `source`、`range`；不带 `slot` 的 shot 规则不变。
- 状态进入 pending 前，每个槽位要么有填充，要么有 `skip: {why}`；否则 `plan check` 报错 `slot-unfilled`。draft 阶段允许不全。
- `slot.evidenceIds` 在参考片证据集里找不到时报警告 `slot-evidence-missing`。槽位上出现 veto 或 candidate 能力的字段时报错 `slot-ungated`。
- `role` 允许为 `null`。`unknowns[]` 是 `{what, why}` 数组，只做展示，不参与状态派生。
- `reference.sha256` 计入 `baseRev`。参考片被替换后计划过期，与素材变化的处理方式一致。
- 决定增加两个字段值：`via` 增加 `agent`；`decidedBy` 取 `person`、`agent:<name>` 或 `cli`；agent 的决定附 `policy: {mode, settingsHash}`。

### 5.2 CLI

```text
openfilm plan draft [--from-ref <path>] [--range t0:t1] --goal "<text>" [--duration <s>]
                    [--keep pace|count] [--no-probe] [--write [--replace --expected-revision <n>]]
openfilm plan candidates <slotId> [--limit 5] [--json]
openfilm plan check --coverage [--json]
openfilm plan approve|reject ...      # 不变；decidedBy 按 §5.4 推断，不接受命令行参数
```

`plan draft --from-ref` 的算法：

1. 读取参考片的 `shots`、每个镜头区间上的 `motion`、整段的 `beatGrid` 证据；缺哪个就按 probe 的同一路径补跑，`--no-probe` 时改为报错退出。这几个 cap 只在本地计算。
2. `factor = 目标时长 / 参考时长`，目标时长默认等于参考时长。比值在 0.8–1.25 之间时默认 `keep=count`，保留镜头数、线性缩放每个时长；超出范围时必须显式给 `--keep`。`keep=pace` 保留每个镜头的时长，从尾部截掉多出的槽位。
3. 每个镜头生成一个槽位：`at`、`duration` 按 factor 缩放；`beats` 取落在该镜头内的拍点并缩放，beatGrid 有倍频候选时只取主值，另记一条 unknown；`flags` 记录 `flash` 和 `short-shot-merged`。
4. 默认只打印 JSON；带 `--write` 才写入，已有计划时必须 `--replace --expected-revision`。写出的状态固定为 draft。

`plan candidates` 只从 origin 不是 reference 或 example 的素材里找（`breakdown-cli.mjs:411`），先取 SPEC-019 已确认的区间，再取素材的 `range.shots` 镜头，最后取整条时长不短于槽位的素材。排序为加权和：时长贴合 0.4、已确认区间 0.3、运动一致 0.2、未被使用 0.1；`semantic` 一项先输出 `null`，等 SPEC-025 接入。权重是代码常量，不对用户开放。

```json
{ "ok": true, "slot": "s03", "need": { "duration": 2.01, "motion": "pushIn" },
  "candidates": [{ "source": "assets/clips/run-02.mp4", "range": [12.0, 14.0], "score": 0.82,
    "parts": { "durationFit": 1.0, "confirmedRange": 1, "motion": 0.5, "unused": 1, "semantic": null },
    "evidenceIds": ["…"] }],
  "excluded": { "reference": 1, "used": 6, "tooShort": 31 } }
```

`plan check --coverage` 输出 `{slots: {total, filled, skipped, empty}, duration: {target, planned, delta}}`。有空槽位，或 |delta| 大于 max(0.5 秒, 目标的 3%) 时退出码为 1。

### 5.3 probe 输出 evidenceId

`breakdown probe` 的每条证据增加 `evidenceId`，值取 `record.mjs:19` 已有的 ID，其他字段不变。这是只增不改的字段，读旧输出的代码不受影响。`plan draft` 和 agent 都从这里拿 ID，不自己拼。

### 5.4 谁做的决定，以及哪个决定算数

CLI 按下面的顺序推断调用者，不提供 `--decided-by` 参数（否则 agent 可以直接写 `person`）：

| 条件 | `via` | `decidedBy` |
| --- | --- | --- |
| 桌面计划卡（`plan-ipc.mjs` 显式传入） | `host` | `person` |
| 环境中有 `OPENFILM_AGENT` | `agent` | `agent:<OPENFILM_AGENT_NAME>`，没有名字时用 `OPENFILM_AGENT` 的值 |
| 没有 `OPENFILM_AGENT`，且 stdin 和 stdout 都是 TTY | `host` | `person` |
| 其他情况 | `agent` | `cli` |

`lastHostDecision` 改为 `effectiveDecision(plan, autonomy)`：

- 副驾驶：只认 `via: 'host'` 的决定，即现在的行为。
- 全自动：认 `via: 'host'` 的决定；也认 `via: 'agent'`、`decidedBy` 以 `agent:` 开头、`policy.mode` 为 autopilot 且 `policy.settingsHash` 等于当前设置哈希的决定。
- 只要出现过 host 决定，之后的 agent 决定一律不算。人拒绝之后，agent 不能再自批。
- `decidedBy: 'cli'` 在两种模式下都不算。
- 人把模式从全自动改回副驾驶后，设置哈希变了，agent 的批准自动失效，计划回到 pending。这一条不需要额外写回任何文件。

### 5.5 自治模式

`.film/settings.json` 保存由人通过 Studio 配置的期望模式与预算；它不是运行时授权凭据。受控写入必须向宿主 `authorize(req)` 查询有效 actor、scope、模式、预算和 `policyRev`。宿主确认结果构成授权；任务文件、环境变量、案例或模型输出不得提升权限。`policyRev` 是宿主单调递增的有效策略版本，任何 mode、范围、用户决定或预算变化都会使旧 revision 失效。

```json
{ "autonomy": { "mode": "copilot", "setAt": "2026-12-10T08:00:00Z",
    "budget": { "maxUsd": 0, "maxMin": 60, "maxReviewRounds": 3, "maxDestructiveOps": 10 } } }
```

宿主从设置及有效人类决定派生策略；缺少可信宿主、授权记录或当前 `policyRev` 时按未授权处理，托管自动提交 fail-closed。没有 `autonomy` 配置时按 copilot。SPEC-024 的 `OPENFILM_AUTONOMY` 只能请求降到 copilot，不能升到 autopilot；客户端不得自行把磁盘设置解释为有效授权。

| | 副驾驶 copilot | 全自动 autopilot |
| --- | --- | --- |
| 计划批准 | 只有人（host 决定） | 人或 agent；agent 的决定带 `policy` |
| 阻塞问题 | 等人回答 | 有 `default` 的问题由 agent 按默认值回答，记 `via: 'skipped'`；没有默认值时停下 |
| 破坏性改动（SPEC-024） | 每一批都要人确认（`confirm.token`） | 预算内由 agent 放行，`ops.jsonl` 记 `decision` |
| 付费调用 | 走现有 provider 确认；生成视频由人在 Studio 确认 | v1 只允许 free，见 D-4 |
| 审片豁免与签收 | 按 SPEC-027 §5.6，由人签收 | 按 SPEC-027 §5.6，agent 逐条报告豁免项 |
| 停在哪里 | 每一道门 | 预算用尽、出现无默认值的阻塞问题、计划过期、触发 SPEC-027 的停止条件 |

两种模式都不允许：改动 `preserve[]` 里的片段；删除源文件或 `assets/` 下的文件；不经人确认就生成视频（`media/SKILL.md:12`）；超出预算；把 agent 记成 person；agent 修改 `autonomy` 设置。

**预算单位与账本。** 配置字段统一为 `maxUsd`（美元）、`maxMin`（任务执行分钟）、`maxReviewRounds`（完整审片轮数）与 `maxDestructiveOps`（破坏性操作数）。金额按供应方实际计费回执记账；没有可靠单价/回执的 metered 或 unknown 能力按不可自动支出处理。分钟只计任务实际执行时间，不计等待用户/宿主的暂停时间；审片轮在完整 review 完成时计一次。宿主按稳定 `callId`/`opId` 幂等预留、结算和释放额度，避免重试重复计费。按 UTC 日的额度窗口由宿主提供，客户端时钟不可重置或延长预算。

- 破坏性改动数：按权威 `.film/ops.jsonl` 中每个唯一提交事件的 `destructive` 条目幂等累计；
- 分钟数：按宿主记录的活跃执行时间累计；
- 审片轮数：每完成一次与新鲜目标绑定的 task review 计一次，沿用默认上限 3；
- 金额：按 provider 实际费用累计，费用未知的服务不允许在 autopilot 下调用。

`plan show --json` 可投影 `autonomy: {mode, policyRev, limits, spent, exhausted[]}`，但写入门必须实时调用宿主 `authorize(req)`，不能信任该缓存投影。额度不足时不启动新计费调用或新写入；保留已完成候选和任务进度，允许只读、对账与恢复查询。发生授权撤销时立即停止新工作，先完成已持久化事务对账。

**破坏性改动的定义**（SPEC-024 的 diff 分类按此计量）：删除或静音一个在计划 `baseRev` 时已存在的片段；替换音乐；任何触及 `preserve[]` 的改动；删除 `assets/` 下的文件；整理素材库（移动、改名、硬链接替换）；覆盖人在 Studio 里做过的修改（`person-merge.mjs` 识别出的人方单元）。

**能防什么，不能防什么。** `.film/settings.json` 可被本地进程改写，不能作为授权边界。托管路径必须由宿主执行授权校验并经 SPEC-031 的跨进程锁/CAS 写入；绕过宿主的直接文件修改不属于受控提交，下一次读取必须按实际内容检测并标 `unmanaged`。Harness 文件权限仍可减少绕过机会，但不替代宿主授权与 CAS。

### 5.6 技能规则（R-525 M4 定稿）

技能正文用英文（`pnpm audit:public` 的要求），这里用中文写要点。

film 技能新增一节 "Before changing the cut: the plan"，覆盖 SPEC-023 §6.9 的草稿：

- 必须先出计划的情况：新工作区或空成片；人给了参考片；新增超过 1 个镜头，或同时改动 3 个及以上已有片段；任何破坏性改动（§5.5 的定义）；任何付费调用；整理素材。人指着某一个片段说"改这里"时不需要计划，沿用 `SYSTEM_PROMPT.md:13`。
- 给了参考片时，先 `plan draft --from-ref`，再逐槽位 `plan candidates`，最后 `plan check --coverage`。槽位不改，选不到素材就写 `skip`。
- 提问只问 0–3 个阻塞问题，每个问题尽量给 `default`。
- 提交之后经宿主读取当前 `policyRev` 与 `authorize(req)` 结果；`plan show --json` 只作展示。copilot 下结束本轮，不写 approved，不用任何方式替人批准；autopilot 且宿主授权有效时才可用 `openfilm plan approve` 自批，之后每一步遇到 `over-budget`、策略过期或无默认值的问题就停下并报告。
- 说完成之前按 SPEC-027 的完成清单。

breakdown 技能新增一节 "Reading a reference"：参考片只用 G10 expose 的能力；`unknowns[]` 原样告诉人，不把 veto 或 candidate 的结果说成事实；beatGrid 有倍频歧义时同时报两个 BPM；参考片不进候选（origin 为 reference）。

### 5.7 涉及模块

| 模块 | 改动 | 风险 |
| --- | --- | --- |
| `R-525:packages/openfilm/src/plan.mjs`、`plan.d.mts` | `slot`、`reference`、`unknowns` 校验；`effectiveDecision`；调用者推断；`draft`、`candidates`、`--coverage` 子命令；`PLAN_HELP` | 放宽校验可能放过原本该报错的计划，用 fixture 锁住旧行为 |
| `R-525:apps/desktop/src/plan-ipc.mjs` | 显式传 `decidedBy: 'person'` | 小 |
| `packages/openfilm/src/breakdown-cli.mjs` | probe 证据加 `evidenceId`；把候选查询抽成函数，供 `plan candidates` 调用 | 输出加字段，下游解析需容忍 |
| `packages/openfilm/studio/server/project-settings.mjs` | 读写 `autonomy`，写入时记 `setAt` | 旧设置没有该键，按 copilot |
| `packages/openfilm/manual/film/SKILL.md`、`manual/breakdown/SKILL.md` | §5.6 两节 | 规则先于能力上线会教 agent 调不存在的命令，所以放在 M4 |
| `packages/openfilm/bin/openfilm.mjs` | `OWN` 列表（:190）加 `plan`（如 R-525 尚未加） | 小 |
| SPEC-024 的 `plugins/edit/gate.mjs` | 读 `plan show` 的 `autonomy`，按 §5.5 放行或要求确认 | 归 SPEC-024 实现，本文只定接口 |

### 5.8 兼容与回滚

- plan/0 未发布，所以原地放宽。不带 `slot` 的计划校验结果不变，R-525 现有测试原样通过。
- 计划卡读到不认识的 `slot`、`unknowns` 只会折叠显示警告，不会变成只读；M3 的 UI 再正式展示它们。
- `edit-plan-template` 计划的 P4-4 `template apply --dry-run` 也输出计划草稿。两者共用槽位格式，模板以后作为 `--from-template` 接入同一条 draft 路径，不另写一种格式。
- 回滚：删掉 `settings.json` 里的 `autonomy` 就回到副驾驶，已有的 agent 批准因 §5.4 的规则自动失效。probe 的 `evidenceId` 是新增字段，回退时不需要迁移。`plan draft` 不写文件（除非带 `--write`），回退后最多留下一份 draft 计划，可以手工删掉。

## 6. 测试与验收

### 6.1 自动化

| 测试 | 断言 |
| --- | --- |
| `plan.test.mjs`：slot 校验 | 带 slot 无 source 的 shot 在 draft 合法；进入 pending 时报 `slot-unfilled`；带 `skip` 合法；槽位出现 `transition` 等字段报 `slot-ungated`；不带 slot 的旧 fixture 结果不变 |
| `plan.test.mjs`：调用者推断 | 有 `OPENFILM_AGENT` 时记 `agent:<name>`、`via: 'agent'`；无环境变量且非 TTY 时记 `cli`；IPC 路径记 `person`；有 `OPENFILM_AGENT` 时，任何命令行参数都不能让 CLI 记成 `person` |
| `plan.test.mjs`：`effectiveDecision` | copilot 下 agent 批准不算，状态仍为 pending；autopilot 下算；改设置哈希后失效；host 拒绝之后的 agent 批准不算；`cli` 在两种模式下都不算 |
| `plan-draft.test.mjs` | 用 shots、motion、beatGrid 的固定证据：槽位数等于镜头数；factor 0.955 时 at、duration 正确；比值 1.5 不带 `--keep` 退出码 2；`keep=pace` 截掉尾部；flash 进 flags；没有音轨时多一条 unknown；不带 `--write` 时不写文件 |
| `plan-candidates.test.mjs` | reference 和 example 不出现在候选里；短于槽位的被排除并计数；已确认区间排在同长度的整条素材前面；`semantic` 为 null |
| `plan-coverage.test.mjs` | 空槽位时退出码 1；delta 阈值边界（0.5 秒和 3%） |
| `breakdown-cli` probe 快照 | 每条证据带 `evidenceId`，且与 `record.mjs` 的 ID 一致 |
| 预算派生 | 用伪造的 `ops.jsonl`：只统计生效批准之后、`mode=autopilot` 的破坏性条目；超出时 `exhausted` 含 `maxDestructiveOps` |
| `OPENFILM_AUTONOMY` | 设置为 copilot、环境变量为 autopilot 时仍按 copilot；反过来则降为 copilot |

### 6.2 手工冒烟

- [ ] wingman 参考片：`plan draft --from-ref` 的槽位数与 RES-019 的 shots 结果一致，`unknowns[]` 列出全部 veto 和 candidate 能力。
- [ ] 副驾驶 + DSH：会话停在 pending，计划卡出现；人批准后续写消息唤醒 agent，`decidedBy` 为 person。
- [ ] 副驾驶 + Claude：agent 在 shell 里执行 `plan approve`，记录为 `agent:<name>`，状态仍为 pending。
- [ ] 全自动 + Pi：agent 自批、编辑、审片，`ops.jsonl` 每批都有 `decision`；把 `maxDestructiveOps` 设为 1，第二次删除时停下并报告 `over-budget`。
- [ ] 全自动运行中途人切回副驾驶：下一条 `edit apply` 要求确认，计划回到 pending。
- [ ] 终端模式（不经桌面启动 harness）：记录结果写进开放问题 5。
- [ ] 四种 harness 各跑一次"按参考片剪 30 秒"，记录 agent 是否先出计划（SPEC-023 M4 的手工矩阵）。

## 7. 里程碑

每个里程碑一个 PR。M1 落在 R-525 分支上（见 D-2），其余在 R-525 合入 `dev` 之后。

| 里程碑 | 内容 | 验收 | 依赖 |
| --- | --- | --- | --- |
| M1 | `decidedBy` 调用者推断、IPC 显式传 `person`；probe 证据加 `evidenceId` | §6.1 调用者推断与 probe 快照测试；Claude 冒烟中 agent 批准记为 `agent:<name>` | 无 |
| M2 | plan/0 加 `slot`、`reference`、`unknowns`；`plan draft --from-ref`；参考片计入 `baseRev` | `plan-draft.test.mjs`；wingman 冒烟 | M1 |
| M3 | `plan candidates`、`plan check --coverage` | 两份测试；wingman 上逐槽位能列出候选 | M2 |
| M4 | film、breakdown 两个技能的 §5.6 两节；SPEC-028 的漂移检查覆盖新命令 | 四种 harness 的手工矩阵 | M3 |
| M5 | `autonomy` 设置与 Studio 开关；`effectiveDecision`；预算派生与 `plan show --json` 的 `autonomy` 字段；SPEC-024 门接入 | §6.1 effectiveDecision、预算、环境变量测试；全自动冒烟 | M4、D-1、SPEC-024 M1 |

D-1 选 A 时 M5 只保留"`OPENFILM_AUTONOMY` 固定为 copilot"这一部分，其余不做。

## 待决策

### D-1 自治模式：是否提供全自动，默认是什么

- 问题：全自动意味着 agent 可以自批计划和破坏性改动。SPEC-022 :47 与 SPEC-023 §2.2 都写着"不做无人确认的自动成片"。要不要开这个口子，开了之后默认是什么？
- 选项：
  - A 只做副驾驶。最安全，也不用改前面两份规格。代价是 DSH 这类没有提问通道的 harness 每次都停在 pending，等人去点计划卡；人不在电脑前时，一次剪片只能做到计划为止。
  - B 两种都做，默认副驾驶，由人在项目设置里按项目开启全自动。人不在时也能跑完；有预算上限，不改设置就和 A 完全一样。代价是要修订 SPEC-022、SPEC-023 的非目标，并多维护一套预算逻辑。
  - C 两种都做，默认全自动。上手最顺，但新用户第一次就会遇到 RES-016 那种"BGM 被换掉、人没看过方案"的情况，与 §1.1 要解决的问题相反。
- 推荐：B。
- 影响：选 B 或 C 时，SPEC-022 的非目标需改为"默认不做无人确认的自动成片；全自动须由人按项目显式开启"，SPEC-023 §2.2 同步修改。本文不改这两份文件。SPEC-024、SPEC-027 的两种模式分支照常实现。
- 默认：负责人决定之前按 A 实现，M5 暂缓。

### D-2 R-525 M1–M2 何时合入 `dev`

- 问题：计划卡的 M1–M2 已在 `feat/R-525-plan-card` 上完成，按其计划确认后以 `--no-ff` 合入。本文 M2 之后的工作都建立在 `plan.mjs` 上，而 §0.6 的 `decidedBy` 漏洞也在这段代码里。
- 选项：
  - A 先在 R-525 分支上做本文 M1（调用者推断），然后立即合入。后续里程碑在 `dev` 上开分支，SPEC-024、SPEC-027 也能直接引用 `plan.mjs`。代价是计划卡在技能规则（M4）落地前就进了 `dev`，这段时间里 agent 不会主动用它。
  - B 等本文 M4 也完成后一起合入。技能和能力同时上线，但 R-525 分支要长期跟 `dev` 同步，三份同批规格都只能在未合并分支上开发。
- 推荐：A。
- 影响：R-525 的计划文档要把"合入前补 `decidedBy`"加进完成标准；SPEC-000 需要登记 R-525（目前只登记了 R-526 到 R-530）。
- 默认：不合入，直到 `decidedBy` 修复包含在内。

### D-3 给了参考片时，是否必须先拆解、出计划

- 问题：§5.6 把"人给了参考片"列为必须先出计划的情况。拆参考片要花时间（开放问题 2），有的人只想"大概像就行"。
- 选项：
  - A 必须。除非人明确说"不用分析参考片"，agent 都要先 `plan draft --from-ref`。槽位和证据保证"照参考片剪"可以被核对，SPEC-027 也有东西可以对照。代价是每次多一段拆解时间。
  - B 由 agent 判断。快，但会回到 RES-016 的状态：agent 自己看几帧就开剪，`review` 没有槽位可以对照。
- 推荐：A。
- 影响：film 技能的触发列表照 A 写；SPEC-027 的参考侧对照可以假定槽位存在。
- 默认：A。

### D-4 已收敛：付费调用与预算授权

未知价格或无法可靠结算的 metered/unknown 调用不得由 autopilot 发起。只有宿主能提供明确预算单位、实际用量/费用、调用幂等 ID 和当前 `policyRev` 时，调用才可进入授权预算。生成视频仍沿用独立的人类确认。

## 开放问题

1. **`beatGrid` 能否直接对参考视频的音轨运行。** RES-019 的 p = 0.005 是在库内素材上测的；参考片带人声、混音时的准确率未知。测法：在 wingman 参考片上跑 beatGrid，与人工标的拍点比对。
2. **拆一分钟参考片要多久。** `plan draft` 要跑 shots、按镜头跑 motion（43 个镜头就是 43 个区间）以及 beatGrid。测法：wingman 参考片上分 cap 计时，冷、热缓存各一次。结果决定 D-3 的代价。
3. **没有语义时候选有多准。** 测法：wingman 项目自带参考片的 `film.html`，把人实际用的素材区间当答案，统计 `plan candidates` 前 5 名的命中率。命中率太低时，M3 只列候选、不排序。
4. **技能规则的遵守率。** 测法：四种 harness 各跑 5 次"按参考片剪 30 秒"，统计先出计划的比例和平均提问数。低于 4/5 时，考虑由 CLI 强制：`edit apply` 遇到没有计划的破坏性改动直接拒绝。
5. **终端模式下能否识别 agent。** 不经桌面启动 harness 时没有 `OPENFILM_AGENT`。需要确认 Claude Code、DSH 的 shell 工具里 stdin 是不是 TTY；如果是，§5.4 会把 agent 记成 person。测法：在两种 harness 的 shell 工具里执行 `node -e "console.log(process.stdin.isTTY)"`。
6. **线性缩放是否保住节奏感。** `keep=count` 等比缩放后，切点不一定落在我方音乐的拍点上。需要比较线性缩放与"缩放后吸附到最近拍点"两种做法的 SPEC-027 拍点对齐分数，再决定要不要加 `--snap beats`。
7. **motion 误判对排序的影响。** 慢推镜会被读成 static（truth-table 备注），这会让推镜槽位的候选里混进静止镜头。需要统计 wingman 上 motion 分项错误导致前 5 名变化的比例。
