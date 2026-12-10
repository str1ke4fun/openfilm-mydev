---
id: PLAN-2026-12-02-edit-plan-template
type: plan
status: 待审
date: 2026-12-02
related: [SPEC-007, SPEC-014, SPEC-016, SPEC-017, SPEC-018, SPEC-019, SPEC-022, R-503, R-511, R-517, R-518, R-519, R-520, R-521, RES-021]
---

# 实施计划：可复现剪辑、计划卡与模板库

设计依据：[SPEC-007 路线图](../specs/2026-11-20-roadmap.zh-CN.md) §1.1–1.5、§2、§3；[SPEC-014 素材卡与 Agent 闭环](../specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md) §0、§5–6；[SPEC-016 REA 能力迁移](../specs/2026-11-27-rea-capability-transfer-design.zh-CN.md)；[SPEC-017 证据有效性](../specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md)；[SPEC-018 完整卡增强](../specs/2026-11-27-complete-card-enrichment-design.zh-CN.md)；[SPEC-019 区间与派生资产](../specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)；[RES-020 成片流缺口](../research/2026-11-27-film-workflow-graph.zh-CN.md)；[SPEC-022 Harness 提问通道与计划确认](../specs/2026-12-02-harness-question-loop-design.zh-CN.md)；[RES-021 Harness 提问通道与计划卡](../research/2026-12-02-harness-question-loop.zh-CN.md)。

> 本计划只做拆解，**暂不推进实现**。Phase 0 在 `feat/R-511-rea-capability-transfer` 收口；Phase 1–3 在 dev 之后新开 `feat/R-5xx-*` 分支；Phase 4 必须先写模板库 SPEC 并登记新的 `R-xxx`，本计划只给范围与验收，具体契约在 SPEC 定稿后细化。注意 `SPEC-021` 已在 dev 上被「首启模型可见性」占用，`R-522` / `R-523` 用于首启向导与模型可见性，`R-525` 分配给宿主侧计划卡；模板库落地时按当时 dev 取下一个空闲编号。

## 0. 一句话

先把 Agent 的“看”和“改”变成机器可读的契约，再把“计划”变成可确认的文件，最后才把参考片拆解沉淀成可验证的模板。

## 1. 目标与非目标

**目标**

1. Agent 能在不手写 `film.html` 的情况下，按 clip 和源区间做可复现的时间线修改，并在执行前看到破坏性 diff。
2. Agent 在开始剪之前，能产出一张可机读、可确认的计划卡：任务类型、目标、候选镜头与区间、必须保留项、待确认问题。
3. 参考片/用户视频能被拆成**可验证、可追溯、应用前有 diff** 的模板；模板库不建在未验证能力上。

**非目标**

- 不做自动成片、自动套模板、无人确认的破坏性修改。
- 不把“热门视频”的源片、帧、音频存进模板库；不做近似复刻。
- 不在本轮做 VLM/人脸/ASR 的广泛接入；OCR 只为 overlay/字幕等明确缺口服务。
- 不做 B 类二创配方（抠像、局部重绘、换背景、生成补帧）；这些是另一条契约。
- 不做 Studio 的模板 UI、跨项目模板仓库；Phase 4 只做 CLI 与文件契约。
- 不用更长的提示词代替状态、diff 与确认门。

## 2. 现状核对

| 事实 | 证据 |
| --- | --- |
| Agent 的主要动作是直接读写 `film.html`、页面与 `assets/`，不是全部走 CLI | `packages/openfilm/manual/film/SKILL.md` |
| CLI 现有命令：`open/look/render/get/inspect/manifest/models/skills/skill`；R-511 加 `breakdown`；插件可加 `openfilm <name>` | `packages/openfilm/bin/openfilm.mjs` 的 `USAGE` 与 `OWN` |
| `look --json` 已有；`snapshot --json` 没有 | `packages/openfilm/src/look.mjs`、`src/look-json.mjs`；全仓库无 snapshot 命令 |
| 素材卡明确“不是描述”，不回答人/物/场景（语义层缺口） | `packages/openfilm/manual/breakdown/SKILL.md` |
| `manifest` 与 role、`reference-used` 检查已有；`plan.json`、`preserve[]`、破坏性 diff 没有 | `packages/openfilm/src/manifest.mjs`；SPEC-007 §1.4 |
| `edit` 只有 `add`；`applyOps` 是 Studio 内部实现，没有稳定 CLI | `packages/openfilm/plugins/edit/`；SPEC-007 §1.5 |
| R-511 的 13 个 cap 只有 4 组可用；`probe --cap` 没有消费门；G10 评测门与 veto 未落 | SPEC-016「实现进展」；RES-019 §1 |
| `range`/`derive` 的 M1–M2 已有；M3 Studio/UI、B 类配方、6 个 look 警告未接 | SPEC-019「实现进展」 |
| 计划卡没有文件承载；`PLN.BRIEF/ASK` 只靠 SYSTEM_PROMPT | SPEC-007 §1.4 |
| 提问通道因 harness 而异：Claude/Codex/Pi 走 ACP elicitation；DSH `acp` 不透传，`sdk` 可透传 | RES-021 §2–3；SPEC-022 §1 |

## 3. 总体顺序与依赖

```
Phase 0  R-511 消费门与能力收口
   │
   ├──> Phase 1  项目状态可读（snapshot / look --json / skill）
   │        │
   │        └──> Phase 3  计划卡与确认门
   │                 │
   └──> Phase 2  时间线动作与 diff
                    │
                    └──> Phase 3
                              │
                              └──> Phase 4  模板库 v1
```

顺序理由：

- **Phase 0 先做**：模板和计划都必须建立在“证据可被消费”的前提上；否则会把误报沉淀成模板。
- **Phase 1 与 Phase 2 可并行**：一个解决“看见什么”，一个解决“怎么改”；Phase 2 的 `--dry-run` diff 是 Phase 3 确认门的前提。
- **Phase 3 在两者之后**：没有 snapshot 无法填 preserve，没有 ops 无法算破坏性 diff。
- **Phase 4 最后**：模板的“应用”必须复用 Phase 2 的 diff 与 Phase 3 的计划卡；提取必须复用 Phase 0 的评测门。

## 4. Phase 0：R-511 消费门与能力收口（P0，合并前）

**目标**：合并 R-511 之前，失败/不确定的能力不能在默认路径上被当成事实；评测门挡住未达标能力。

- [ ] **P0-1 消费门接入 `probe --cap` / CLI**
  - 做什么：把 SPEC-017 的 `gate(actionId, evidence)` 接进 `breakdown probe`、`find`、`card` 摘要与后续 `edit` 消费点；`unsupported`、`model`、`hypothesis` 按消费矩阵标注或阻断；`--json` 带 `gate`/`warnings`。
  - 落点：`packages/openfilm/src/breakdown-cli.mjs`、`packages/openfilm/src/breakdown-host.mjs`、`packages/breakdown/src/validity.mjs`。
  - 验收：`unsupported` 不被渲染成 0/空；`model`/`hypothesis` 不能驱动破坏性动作；`probe --cap --json` 能看出每个事实的消费级别。
- [ ] **P0-2 默认卡与能力暴露收口**
  - 做什么：默认卡只保留 `shots` v2；`transitions` 类型/时长不进默认卡；失败能力不注册，或只以 `unsupported` 暴露；注册表标注 `inCard/exposed/deprecated`。
  - 落点：`packages/breakdown/src/caps/video/index.mjs`、`packages/openfilm/src/card-summary.mjs`。
  - 验收：默认卡不含未验证类型；能力列表能区分“可用/候选/不可用/缺 provider”。
- [ ] **P0-3 G10 评测门与 veto**
  - 做什么：每个 cap 有合成 bench + 真实语料指标；bench 不再硬编码 `project_wingman` 真值；未达标 cap 不暴露；评测结果可复现。
  - 落点：`packages/breakdown/bench/`、能力注册表。
  - 验收：评测命令可复现；失败 cap 的 `probe` 返回明确原因，而不是给数字。
- [ ] **P0-4 RES-019 P0 修复**
  - 做什么：overlay 拒绝整幅宽/高条带；letterbox 只在低方差、黑电平、连续长度同时满足时计黑边；embeddedAssets 只在 OCR 或尺寸/边缘证据充分时输出，否则 `unverified`。
  - 落点：`packages/breakdown/src/caps/video/overlays.mjs`、`composition.mjs`、`embedded-assets.mjs`（或对应文件）。
  - 验收：RES-019 的 4 段抽帧样本不再出现整幅条带/深色纹理误报；`embeddedAssets` 不与 overlay 误报联动。
- [ ] **P0-5 合并与发布卫生**
  - 做什么：解决 dev 工作树未提交文档与 R-511 改动的重叠；合并后跑全量相关测试；changeset 从 0.4.0 → 0.5.0；补 release notes。
  - 验收：`pnpm typecheck`、`pnpm check:docs`、目标测试通过；版本号一致；无未提交冲突文件。

## 5. Phase 1：项目状态可读（M0，P0）

**目标**：Agent 不需要自己拼 `film.html` + `assets` + markers，也能一次拿到项目当前状态；技能不再把它推向块级决策。

- [ ] **P1-1 `snapshot --json`**
  - 做什么：新增 `openfilm snapshot --json`（或 `openfilm look --snapshot`），输出 `{ ok, rev, tracks[], clips[], assets[], captions[], markers[], versions[], locked[], personEdits[] }`；字段与 `film-doc` 解析一致。
  - 落点：`packages/openfilm/src/snapshot.mjs`（新）、`bin/openfilm.mjs`、`src/film-doc.mjs`、`studio/server/markers.mjs`、`auto-versions.mjs`、`person-edits.mjs`。
  - 验收：一个含 locked、人改、字幕、markers 的 fixture 能一次拿全；`--json` 与人类输出字段一一对应；不写盘。
- [ ] **P1-2 `look --json` 补齐**
  - 做什么：复用现有 `structuredLook`，补齐 `warnings / clips / mix / files / quality`；把区间/派生相关警告码接入 `look-json.mjs`；与插件 look 的 JSON 外形一致。
  - 落点：`packages/openfilm/src/look.mjs`、`src/look-json.mjs`、`src/plugin-look.mjs`。
  - 验收：人类文本里的每条警告在 JSON 中都有对应；区间/派生 fixture 能报出对应 warning code。
- [ ] **P1-3 警告码首批**
  - 做什么：`overlap`、`out-of-range`、`missing-media`、`source-audio-dropped`、`music-not-analyzed`；补 fixture 与测试。
  - 落点：`src/look.mjs`、`src/problems.mjs`。
  - 验收：重叠、缺素材、全静音无同源音频分别报对应码。
- [ ] **P1-4 技能 G1–G7 修订**
  - 做什么：按 SPEC-007 §2.3 改 `film`、`media`、`breakdown` 技能与 `SYSTEM_PROMPT`：先列可用段再切/删/备用；hidden 备用轨不算空轨；按镜头/节拍/停顿裁；结构修改后必须看改动区间；写入前列 preserve 与破坏性 diff；明确“首版/删原声/换 BGM/付费必须问”；拿到素材后按“盘点 → 分段 → 选段”走。
  - 落点：`packages/openfilm/manual/film/SKILL.md`、`manual/media/SKILL.md`、`manual/breakdown/SKILL.md`、`SYSTEM_PROMPT.md`。
  - 验收：技能测试里的命令示例仍可打印；731 秒案例不再把有用原声整块静音（人工判读）。

## 6. Phase 2：时间线动作与 diff（M1 + M3-4，P0）

**目标**：Agent 能按 clip 和源区间改时间线，不手算、不整份重写；所有破坏性改动先出 diff。

- [ ] **P2-1 `openfilm edit` 子命令**
  - 做什么：`edit split <clip> <t>`、`trim <clip> --in --out`、`move <clip> --at [--track]`、`remove <clip>`、`insert <file> --at --track [--src-range a-b]`、`speed <clip> <x>`、`detach <clip>`；包装 `studio/server/ops.mjs` 的 `applyOps` 与 `editProjectFilm`。
  - 落点：`packages/openfilm/plugins/edit/`、`bin/openfilm.mjs`。
  - 验收：切点两侧源区间连续；淡入淡出/motion 跟随切；每个命令有单元测试；输出 clip 链接与 `{rev, changed[]}`。
- [ ] **P2-2 `--ripple`**
  - 做什么：删除或改长度后，同轨后面的 clip 合拢；locked 轨不动。
  - 落点：`plugins/edit/`。
  - 验收：ripple 后同轨无空洞、无重叠；locked 轨保持原位。
- [ ] **P2-3 `edit apply ops.json`**
  - 做什么：读 `ops.json`；每个 op 带 `opId`；`--base-rev` 不一致拒绝；全成或全不成；`.film/ops-log.json` 记录 opId 以便幂等重放。
  - 落点：`plugins/edit/apply.mjs`（新）、`studio/server/ops.mjs`。
  - 验收：同一 `ops.json` 跑两次 `film.html` 不变；baseRev 冲突退出非 0；中途失败不改文件。
- [ ] **P2-4 `--dry-run` 破坏性 diff**
  - 做什么：打印 `{removed[], replaced[], muted[], shortened[], kept[]}` 与受影响时长；与 preserve 交集时退出非 0；输出可被计划卡消费。
  - 落点：`plugins/edit/apply.mjs`、`src/plan.mjs`（Phase 3）。
  - 验收：删除 preserve 内原声的 ops 在 dry-run 中被列出并阻断正式执行；只读/不碰 preserve 的改动不触发确认。
- [ ] **P2-5 `edit stash / unstash`**
  - 做什么：移到 hidden `bin` 轨 / 放回；hidden 不计时长、不显示、不发声。
  - 落点：`plugins/edit/`。
  - 验收：stash 后片子时长不变；unstash 能指定 at/track；空 bin 轨不留在 film.html。
- [ ] **P2-6 技能与帮助更新**
  - 做什么：`film` 技能改为优先用 `edit` 命令；`openfilm edit --help` 列全子命令；契约注明这些是 Agent 的稳定接口，`applyOps` 仍是内部实现。
  - 验收：技能示例可执行；帮助与实现一致。

## 7. Phase 3：计划卡与确认门（M3，P0/P1）

**目标**：Agent 先提出“这是什么任务、打算怎么做、什么不能动”，用户确认后再改；计划卡是文件 + 宿主确认卡，不是问卷。阻塞问题走 harness 的提问通道；没有通道时写 `plan.json` 并停住，不假装已确认。

- [ ] **P3-1 `.film/plan.json` schema**
  - 做什么：定义 `openfilm.plan/0`：`brief{goal,kind,duration,ratio,audience,delivery}`、`shots[]{id,role,source,range,why,evidenceIds,confidence}`、`preserve[]{clipId,sourceRange,track,reason}`、`questions[]{id,header,question,options,default,blocking,multi,detail}`、`decisions[]{id,questionId,answer,via,at}`、`steps[]`、`baseRev`；形状见 SPEC-022 §5.1。
  - 落点：`packages/openfilm/src/plan.mjs`（新）、JSON Schema、测试。
  - 验收：schema 校验通过；坏 plan 给出可读错误；plan 与 snapshot 的 clip id 对得上。
- [ ] **P3-2 `openfilm plan` 命令面**
  - 做什么：`plan show --json`（读/校验）、`plan init`（从 snapshot 播种）、`plan check`（preserve/role/coverage/questions）、`plan answer`（写 `decisions[]`）、`plan approve`（批准并记录 decision）；Agent 用文件工具写 plan，CLI 只读/校验/记录决定。
  - 落点：`src/plan.mjs`、`bin/openfilm.mjs`。
  - 验收：空项目能 init；已有 plan 不被覆盖；`plan check` 能报缺镜头、缺素材、越界。
- [ ] **P3-3 preserve 默认值**
  - 做什么：从 snapshot 自动填入已有音乐、源声、VO、locked 轨、人改的值；用户/Agent 可追加，不可悄悄删除。
  - 落点：`src/plan.mjs`、`src/snapshot.mjs`。
  - 验收：fixture 的 BGM、原声、locked 轨全部进 preserve；删除 preserve 项需要显式动作。
- [ ] **P3-4 role 检查**
  - 做什么：`primary/reference/example/music/sfx/graphic/discard/unknown`；`reference`/`example` 上时间线报 `reference-used`；`edit insert` 需 `--allow-reference`。
  - 落点：`src/manifest.mjs`、`plugins/edit/`、`look.mjs`。
  - 验收：目录 role 推断正确；reference 上片被拦截/警告；用户改过的 role 不被重扫覆盖。
- [ ] **P3-5 确认门**
  - 做什么：首版、删除/静音 preserve、换 BGM 必须确认。确认走宿主通道，不假设 harness 有 plan mode：
    1. 有提问通道（ACP `elicitation/create` 或 DSH SDK `user-question/ask`）时，渲染确认卡/提问卡，同一回合回答；
    2. 没有通道（DSH `--profile acp`、headless）时，把 `plan.json` 的 `decisions[]` 标为 `pending` 并停住；用户确认后由宿主发一条短消息恢复，或在 `openfilm plan approve` 后由下一回合继续；
    3. 付费沿用现有门；不要在 CLI 里做阻塞式 stdin 问卷。
  - 落点：`studio/server/`、`plugins/edit/`、`src/plan.mjs`；宿主挂接点见 P3-8。
  - 验收：未确认的破坏性 ops 被拒绝；确认后执行且记录 decision；非破坏性小改动不触发；DSH `acp` 下不会静默执行。
- [ ] **P3-6 coverage 检查**
  - 做什么：`plan check --coverage` 对比 plan.shots 与当前 film.html：计划未用、片子多出、区间不符、素材未验证；输出可读列表与退出码。
  - 落点：`src/plan.mjs`、`src/look.mjs`。
  - 验收：fixture 能报“计划里的镜头未用”“用了未验证素材”“区间被改”。
- [ ] **P3-7 计划卡技能文本**
  - 做什么：`film`/`breakdown` 技能加入“先提案后确认”：Agent 先填任务类型、目标、候选镜头/区间、preserve、0–3 个阻塞问题；问题只在答案会改变剪法时问，给选项和默认值；计划本身写 `plan.json`，用确认卡批准/修改，不要做成问题列表；没有提问通道时明确“写 plan 并停住”，不假装已确认。
  - 验收：技能示例能生成可校验的 plan；阻塞问题超过 3 个被视为不合规；技能不会把计划卡写成开放式问卷；无通道时不会静默执行破坏性 ops。

- [ ] **P3-8 宿主提问通道适配**
  - 做什么：把 ACP `elicitation/create` 与 DSH SDK `user-question/ask` 统一成 `onQuestion` 的 `questions[]` 形状；`TurnQuestionCard` 支持 `detail`（计划全文）与 `multi`；答案映射回各自 wire shape（ACP form content / DSH `{answers}`）；取消、跳过、超时落成 `decisions[]` 的状态；没有通道时 UI 不显示空卡。
  - 落点：`apps/desktop/src/agents.mjs`、`apps/desktop/src/local-agents-ipc.mjs`、`apps/desktop/chat/src/lib/local-agent-run.ts`、`apps/desktop/chat/src/components/TurnQuestionCard.tsx`、`src/plan.mjs`。
  - 验收：Claude Code、Codex、Pi 的现有提问回归；DSH SDK fixture 能走通单选、多选、自由输入、跳过、取消；计划确认卡能显示 `detail`；无通道时计划保持 `pending`。

- [ ] **P3-9 Harness 提问通道验证（先做，决定 P3-8 的最小实现与 DSH 路径）**
  - 做什么：按 [RES-021 §6](../research/2026-12-02-harness-question-loop.zh-CN.md#6-待验证清单) 跑验证，先出报告再写代码。
  - **DSH**：DSH-V1 SDK `session/event` → 聊天事件的字段对照；DSH-V2 真实桌面里的 `user-question/ask` 往返；DSH-V3 `exit_plan_mode` 的 `detail` 与 Approve/Keep planning；DSH-V4 `approval/request`；DSH-V5 per-session MCP connector；DSH-V6 provider/model/key；DSH-V7 `session/resume`；DSH-V8 上游 `dsh-acp` elicitation 原型。
  - **Claude Code / Codex**：CC-V1 Claude plan 确认是 permission 还是 elicitation；CC-V2 Codex 的 plan/collaboration 确认；CC-V3 Claude 多问题/自由输入/跳过；CC-V4 Codex `request_user_input`；CC-V5 `approve: true` 是否会放行计划确认；CC-V6 计划正文所在字段。
  - 验收：每个验证项有录屏/日志/帧记录与结论；明确“现有 UI 够用 / 需要 P3-8 / 需要 DSH SDK 适配器 / 需要上游 DSH 补丁”；没有结论的项不进入实现。

## 8. Phase 4：模板库 v1（P1，先写模板库 SPEC）

**前置**：写 `docs/superpowers/specs/2026-12-xx-template-library-design.zh-CN.md`（编号取当时 dev 的下一个空闲 `SPEC-xxx`），在 SPEC-000 §8 登记新的 `R-xxx`；本计划只给范围，schema/命令名在 SPEC 定稿。

**目标**：把参考片/用户视频的机械结构与色彩沉淀成可验证模板；应用前生成计划草案与 diff，不自动改片。

- [ ] **P4-0 模板库 SPEC 与需求登记**
  - 内容：模板格式、提取证据、应用契约、评测指标、权利与隐私、失败模式；明确“不存源片、不自动套用、hook 需语义/留存数据校准”。
- [ ] **P4-1 模板 schema**
  - 做什么：`openfilm.template/0`：`kind{structure|color|packaging|mixed}`、`source{sha256,ranges,origin,rights}`、`structure{shots,rhythm,cadence,motion,beatGrid,sections}`、`style{colorTree,params}`、`method{caps,versions,calibration}`、`confidence`、`coverage`、`eval`；只存测量与参数，不存媒体。
  - 验收：schema 校验；无媒体路径；来源 sha 与区间可追溯。
- [ ] **P4-2 提取命令**
  - 做什么：`openfilm template extract <source> --from --to --out`，只调用 Phase 0 判定可用的 cap；不可用/低置信直接拒绝或标 `unsupported`；记录 evidence id。
  - 验收：一个自有/参考视频能产出模板；`transitions` 类型、`sections` 等未达标能力不会进入模板。
- [ ] **P4-3 模板存储与校验**
  - 做什么：项目内 `templates/`（或 `.film/templates/`）；`template list/show/check`；版本、来源、权利字段；不写绝对路径。
  - 验收：模板可跨项目复制；check 能报 schema/来源/置信问题。
- [ ] **P4-4 应用提案与 diff**
  - 做什么：`openfilm template apply <template> --to <project> --dry-run`：把模板的节奏/段落/色彩映射到候选素材，输出 plan 草案 + `edit apply --dry-run` 的 diff；绝不直接改片。
  - 验收：应用只产生提案；用户确认后才走 Phase 3 的确认门；diff 列出 removed/replaced/shortened/kept。
- [ ] **P4-5 模板评测**
  - 做什么：跨素材留出；色彩 ΔE、切点节奏相关、镜长分布、结构边界 F1；每类模板有阈值，不达标不进库；评测报告可复现。
  - 验收：至少一个模板通过留出评测；低于阈值的模板被拒绝并说明原因。
- [ ] **P4-6 用户自有/参考视频路径**
  - 做什么：用户选自己的视频或授权参考片；提取前确认权利；同一套模板格式与评测；不默认上传。
  - 验收：自有视频可提取、可应用 dry-run；未授权来源被拒绝。
- [ ] **P4-7 热门视频路径（延后）**
  - 做什么：只做结构与节奏提取，不存源片/帧/音频；hook 只作为代理指标（前 3 秒切点密度、首镜时长、运动、OCR 文本、音乐能量），未与留存数据对齐前不叫“hook”；权利/平台条款另行评估。
  - 验收：不放行源片入库；报告明确“代理指标，不是 hook 结论”。

## 9. 暂不做

- Studio 模板 UI、跨项目模板仓库、模板市场。
- B 类二创配方（抠像、局部重绘、换背景、生成补帧）。
- 广泛 VLM/人脸/ASR 接入；只做 OCR 等明确缺口。
- 自动套模板、自动成片、无人确认的破坏性修改。
- 以“热门视频”为默认语料；先自有/参考视频。
- 用提示词长度替代状态、diff、确认门。

## 10. 验收与验证命令

每个 Phase 结束至少跑：

```bash
pnpm typecheck
pnpm check:docs
node --test packages/openfilm/src/look.test.mjs packages/openfilm/src/look-json.test.mjs
node --test packages/openfilm/plugins/edit/*.test.mjs
node --test packages/openfilm/src/plan.test.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs
pnpm check:pack
```

Phase 0 额外：

```bash
node --test packages/breakdown/test/*.test.mjs
node --test packages/openfilm/src/breakdown-host.test.mjs
```

Phase 4 额外：模板提取/应用/评测的 fixture 命令与跨素材留出报告；报告落 `.film/` 或测试临时目录，不进仓库。

## 11. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| R-511 与 dev 未提交文档冲突 | Phase 0-5 先解决工作树重叠；合并前不新开依赖 R-511 的分支 |
| 计划卡退化成问卷 | 只允许 0–3 个阻塞问题；默认值先填，用户改而不是从零回答；计划本身用 `plan.json` + 确认卡，不用问题列表 |
| DSH `acp` 没有提问通道 | 不假装能问；写 `plan.json` 并停住；DSH 走 SDK 适配或上游 ACP elicitation；验证见 RES-021 §6 |
| 计划卡被 harness plan mode 绑架 | 计划卡由宿主读 `plan.json` 渲染；`exit_plan_mode` 只作为增强；不要求用户先切 plan mode |
| 宿主确认被自动放行 | 检查 `approve: true` 与 `allowOption`；计划确认和破坏性 ops 不能被自动答；CC-V5/DSH-V4 必须通过 |
| 模板库建在误报上 | Phase 0 评测门先行；模板提取只调用已判定可用 cap；低置信拒绝入库 |
| 模板应用越权 | 只产出 plan 草案 + dry-run diff；确认门在 Phase 3，不在模板命令里 |
| 热门视频权利/条款 | 只存测量；不存源片；默认自有/授权素材；单独评估 |
| 上下文膨胀 | snapshot/plan 只给摘要 + 引用；详细证据按需 `probe`/`card` |
| 回滚 | 每个 Phase 独立分支；`edit apply` 原子写 + ops-log；plan/template 都是普通 JSON，可删除/重建 |

## 12. 执行顺序（评审通过后）

1. `feat/R-511-*`：Phase 0，合并回 dev。
2. `feat/R-5xx-project-state`：Phase 1。
3. `feat/R-5xx-edit-ops`：Phase 2。
4. `feat/R-5xx-plan-gate`：Phase 3（依赖 2、3）。先做 P3-9 验证，再决定 P3-8 的最小实现；DSH SDK 适配器如果立项，单独开分支，不塞进这个 Phase。
5. 模板库 SPEC + `feat/R-5xx-template-library`：Phase 4（依赖 1–4）。

> 分支名里的 `R-5xx` 只是占位。`R-522` / `R-523` 已在 dev 上用于首启向导与首启模型可见性，`R-525` 已分配给宿主侧计划卡；每条线落地前先在 SPEC-000 §8 取下一个空闲编号并登记。
