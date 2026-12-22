---
id: SPEC-024
type: spec
status: 待审
implementation: 已实现
date: 2026-12-10
related: [R-526, SPEC-007, SPEC-022, SPEC-023, SPEC-025, SPEC-026, SPEC-027, SPEC-028, RES-016, RES-020]
---

# 编辑操作 CLI（edit ops + filmHash CAS）设计

> 日期：2026-12-10
> 基线：`feat/design-agent-autoedit`，基于 `dev` 1256dcf（0.5.0-custom.1）；上游基线 `main`（0.4.0）。`.film/plan.json` 与 `preserve[]` 引用计划卡（最初在 `feat/R-525-plan-card`，942de67）。基线更新（2026-12-22）：计划卡、R-531 与 R-536 均已合入 `dev`，当前实现与文档以 `dev` 为准。
> 范围：设计，本文不改代码。
> 关联：路线图 [SPEC-007](2026-11-20-roadmap.zh-CN.md) §3.4 M1、§3.6 M3；成片流总图 RES-020 [`2026-11-27-film-workflow-graph`](../research/2026-11-27-film-workflow-graph.zh-CN.md)；原子契约 [`openfilm-cli-filmhtml-atomic-contract`](../../openfilm-cli-filmhtml-atomic-contract.zh-CN.md) §7；计划卡 SPEC-022 `docs/superpowers/specs/2026-12-02-harness-question-loop-design.zh-CN.md`、SPEC-023 `docs/superpowers/specs/2026-12-04-host-plan-card-design.zh-CN.md`（最初在 R-525 分支，已合入 `dev`）；同批 [SPEC-025](2026-12-10-material-semantics-design.zh-CN.md)、[SPEC-026](2026-12-10-reference-to-plan-design.zh-CN.md)（自治模式归它）、[SPEC-027](2026-12-10-target-review-and-done-design.zh-CN.md)、[SPEC-028](2026-12-10-skill-command-alignment-design.zh-CN.md)。
> 不做什么：不新增编辑语义（replace、音量包络、转场不在本轮）；不改 `film.html` 格式和 Studio 面向人工编辑的 `/api/<project>/edit`；不决定自治模式。受控 Agent 写入走 SPEC-031 定义的共享 service，不复用人工编辑路由。

## 0. 结论

1. **CLI 复用 `applyOps` 与共享编辑 service，不另写一套编辑语义。** `ops.mjs` 的纯函数可由服务端与 UI 共用；受控写入由 `commitFilm` 负责，CLI 插件不得直接调用 `editProjectFilm` 落盘。另写一套操作语义会出现 RES-020 所说的“同一编辑语义两份实现会漂移”。
2. **受控提交统一经过共享写入 service，不由 CLI 插件直接落盘。** CLI、Studio 与桌面入口调用同一 service，由宿主提供 actor、当前授权与预算，并由项目级跨进程锁和 `filmHash` CAS 串行提交。不能把 Agent 写入伪装成 `/api/<project>/edit` 的人工编辑，也不能依赖 watcher 或 `person-edits` 弥补并发。宿主不可用时，CLI 可读、预演和导出候选，但托管提交 fail-closed；绕过宿主的手工文件修改只能标为 `unmanaged`。
3. **受控提交以完整 `filmHash`（SHA-256）作唯一 CAS 键。** `filmRev`（`revOf` 的前 16 位）只供显示与旧查询兼容；plan.json 的哈希用于计划失效，不替代 film CAS。
4. **`edit apply --base-hash` 默认严格：完整哈希不等就拒绝，可显式开启带守卫的 rebase（见 D-2）。** 现有 `editProjectFilm` 遇到旧基线会按 clip id 重放，只有 clip 消失才报冲突。同 src 的隐式 id 是按位置分配的，文件一变，id 可能指到另一个片段。默认严格就不会因为这一点改错片段。
5. **每次写入带 `opId`，追加到 `.film/ops.jsonl`，记录前后 `filmHash`、显示用 `filmRev`、规范化 `requestHash` 和类型化逆操作。** 该 JSONL 是唯一权威幂等账本；SPEC-031 的 intent/snapshot/receipt 是事务证据或可重建投影。同一 `opId` 第二次运行不再写文件。逆操作由共享模块按 op 类型定义，不能假定现有 UI 的通用差分覆盖所有操作。
6. **破坏性判断看 diff，不看模型自述。** `--dry-run` 按 clip id 比较前后两份 FilmValue，输出 removed / replaced / muted / shortened 等分类，并对照 `preserve[]`。命中 preserve 时两种自治模式都拒绝。其他破坏性改动在副驾驶模式下要人确认，在全自动模式下按预算执行并记录。
7. **锁定轨检查放在 CLI 层。** `applyOps` 不检查锁定轨，`add.mjs` 自己检查。CLI 统一检查，Studio 里人的编辑不受影响。
8. **技能改为“优先用 `openfilm edit`，手改 `film.html` 只作兜底”（见 D-1）。** 现在的 `film` 技能只教手改 HTML，从没提到 `edit add`。

## 1. 现象与证据

### 1.1 编辑核心已经存在，但只有 Studio 和 `edit add` 在用

- `packages/openfilm/studio/server/ops.mjs:16-32`：`Op` 联合类型，共 14 种：set、move、insert、remove、split（两种形式）、props、stage、fields、track、track-layout、reorder、captions、uncaptions、keyframes。所有 op 用 `clip` 字段按 id 寻址。
- `ops.mjs:102` `applyOps(value, ops)` 是纯函数；批末统一做 `dropEmptyTracks`、`fitFades`、`fitClipLengths`、`ownMotion`（`ops.mjs:277-281`），全是 track-layout 的批次跳过这些后处理（`ops.mjs:275`）。
- `ops.mjs:53-59` `find()` 找不到 clip 时抛 `EditError(..., 'conflict')`；`ops.mjs:44` 只有 `conflict` 和 `invalid` 两类错误。
- `ops.mjs:432-460` `setField`：`start`/`end` 写成 `time`（源内秒数），`volume`/`speed` 等于 1 时删除字段，`gainDb` 换算成 `volume`。裁剪、变速、音量都能用 `props` 表达。
- `ops.mjs:191-199`：`split` 的 `at/time/restTime` 形式要求调用方算好两半的 `time`（注释写的是“Studio works out both halves' trims”）。CLI 要自己算。

### 1.2 写入路径与基线

- `packages/openfilm/studio/server/film.mjs:30` `revOf(text)` = `sha256(text)` 前 16 位十六进制。
- `film.mjs:128-143` `changeProjectFilm`：读 → `settle`（合并外部写入）→ 改 → `replaceIfStill`（磁盘字节仍等于读到的才写，临时文件加 rename）→ `filmWritten`；不成功最多重试 10 次（`film.mjs:140`）。
- `film.mjs:152-166` `editProjectFilm(root, base, ops)`：`base` 与当前 rev 不同时，同样的 ops 按 clip id 在新文件上重放，返回 `rebased: true`；只在批次含 `track-layout` 时直接报冲突（`film.mjs:156-157`）。`docs/openfilm-cli-filmhtml-atomic-contract.zh-CN.md` §7.1（约 1273 行）写的“版本已变 → conflict”与代码不符。
- `film.mjs:67-76` `serial` 是进程内的 Map 队列，跨进程不排队。`person-edits.mjs:524-536` `replaceIfStill` 在 `readFile`（529）和 `replaceFile`（532）之间有一个很小的窗口，两个进程同时写时可能互相覆盖（推测：频率未测）。
- `studio/server/server.mjs:1286-1296` `POST /api/<project>/edit`：`EditError` 映射为 409（conflict）或 422（invalid），并附当前 `{rev, doc}`。
- `person-edits.mjs:187` `filmWritten` 把 Studio 自己写的结果记成它这一侧的版本；`person-edits.mjs:250-256` `mergeFilmWrite` 在没有记录时只记下 rev，所以在单独的 CLI 进程里它不做合并。合并只发生在开着的 Studio 进程里：`studio/server/watch.mjs:107` 收到 `film.html` 变化后调 `settleProjectFilm(root, {stable: true})`。

以上是当前实现的事实，不是受控提交的目标契约。旧版 `edit add` 直接调用 `editProjectFilm`、依赖 Studio watcher 合并的路径不得用于托管自动编辑；新入口必须经共享 service。人工在 Studio 的编辑与 Agent 提交通过同一项目锁串行化，基线已变化时由 CAS 返回 `base-stale`，不以“人优先合并”代替冲突处理。

### 1.3 现有 `edit` 插件

- `packages/openfilm/plugins/edit/package.json` 的 bin 只有 `add` 和 `look`。
- `plugins/edit/add.mjs:93` 自己检查锁定轨；`add.mjs:104` 调 `editProjectFilm(root, current.rev, ops)`，直接写文件，不需要 Studio。它不幂等，同一命令跑两次会插两遍。
- `packages/openfilm/src/plugin-commands.mjs:1-17`：插件命令拿到 `OPENFILM_PROJECT`、`OPENFILM_PLUGIN`、`OPENFILM_RUN` 环境变量。
- `packages/openfilm/bin/openfilm.mjs:182-187` `keptNotice` 只在 `get`（196 行）等少数内置命令后运行；插件命令走 190-193 行的分支，不打印“人改过的地方”提示。`studio/client.mjs:304` `keptNote(from)` 可以被插件直接调用。

### 1.4 寻址与观察

- `packages/openfilm/src/look-json.mjs:37` `structuredLook` 输出 `clips:[{id,src,kind,at,from,to,length,muted,track}]`，没有 `rev`。Agent 拿到 id 后无法证明它对应哪个版本。
- `packages/openfilm/src/film-doc.mjs:335` `clipIdFor(src, used)` 给出文件名主干，重复时加 `-2`、`-3`；`fillClipIds`（约 349 行）先占显式 id，再按文档顺序给隐式 id。`clipTag`（1094）只给它重写的 clip 写 `id`，`filmHtml`（1142）保留未改 clip 的原文。所以同一 src、没写 `id` 的多个 clip，id 由位置决定；文件在 `look --json` 和 apply 之间变化，id 可能换了对象。

### 1.5 技能、规格与路线图

- `packages/openfilm/manual/film/SKILL.md:11` 只说“改之前先读，只改你想改的”；全文 94 行讲的是手写 HTML（52-57 行讲 speed、volume、id、`#t=` 裁剪），没有提到 `openfilm edit`。
- `packages/openfilm/SPEC.md:50`：锁定轨“是人的，agent 不改它”。`applyOps` 不检查这一点（Studio UI 自己挡住锁定轨上的拖动，推测：未逐一核对）。
- `studio/ui/src/editor/undo.ts:85` `inverse(before, after, ops)` 按 clip id 算逆操作，只在 UI 里有。
- SPEC-007 §1.5（77-83 行）：EDIT.TRIM/MOVE/SPEED 为“半”；EDIT.TXN 为“半”，没有 opId，回合级撤销靠 auto-versions。§3.4 M1-1 到 M1-5（203-213 行）列了子命令、`--ripple`、`edit apply` + opId + `--base-rev`、暂存轨、`--json`；§3.6 M3-3 到 M3-5（255-259 行）列了 preserve、`--dry-run` diff、确认门；§5 Q16（351 行）规定破坏性按 diff 判定；§6（362 行）写“直接改 film.html 只作兜底”。
- RES-020 第 19-20 行：现在是“能渲染的链，不是能按计划改片的链”，缺可复现编辑（opId/baseRev）等三份契约；第 177 行：协作回路只在 Studio 进程里。
- R-525 分支 `packages/openfilm/src/plan.mjs:185-197` 校验 `preserve[]` 的 `{clipId, sourceRange:[t0,t1], track?, reason?}`；`plan.mjs:329-358` `filmRevision` 计算 `sha256:` 前缀的哈希，覆盖 `film.html`、`.film/assets.json` 和镜头素材的 size/mtime。SPEC-023 §5.4（约 243 行）规定：已批准的计划不会因为之后的 `film.html` 变化被改成过期。

## 2. 目标与非目标

### 2.1 目标

- Agent 能用一条命令对 `film.html` 做一批按 clip id 寻址的编辑，成功时 stdout 给出 `{ok, opId, rev, changed[]}` JSON，失败时给出稳定的错误码和退出码。
- 同一 `opId` 的批次重复运行时，`film.html` 字节不变。
- 基线过期时，默认不写文件，返回当前 `rev`。
- `--dry-run` 不写文件，输出按 clip 分类的 diff 和 preserve 命中。
- 锁定轨上的改动被拒绝，错误信息写出轨道号。
- Studio 开着时，人在同一回合里做的改动不丢（沿用 person-edits 合并），命令结束时打印提示。
- 每次写入在 `.film/ops.jsonl` 留一行，能按 `opId` 撤销。

### 2.2 非目标

- 新的编辑语义：replace（换素材保留时间）、音量包络、转场、关键帧曲线编辑。
- 改 `/api/<project>/edit` 或 Studio UI 的编辑路径。
- 跨进程文件锁。本轮只记录风险和测量方法。
- 自治模式的选择、预算的计量方式、确认通道的 UI（归 SPEC-026 和 SPEC-023）。
- 计划内容是否被执行到位的检查（归 SPEC-027）。

## 3. 流程

```text
Agent 运行 openfilm look --json
  → 拿到 filmHash、filmRev 和 clips[].id（新增 explicitId 字段）
Agent 写 ops（子命令，或 edit apply 读 JSON）
  → [可选] openfilm edit apply ops.json --dry-run --json
      → 输出 diff：removed / replaced / muted / shortened / moved / added / kept + preserveHits
      → 不写文件，退出码说明是否需要确认
openfilm edit apply ops.json --base-hash <sha256> --json
  → 进入共享 service 并取得项目级 withFilmLock
  → 在锁内查 .film/ops.jsonl：opId 已记录 → 返回原结果，replayed:true，不写
  → 在同一锁内读 film.html，算当前 filmHash
      → filmHash ≠ baseHash 且未开 --rebase → 退出 3，返回当前哈希，不写
      → 通用 CLI 显式 --rebase → 逐条核对 expect 守卫，不符 → 退出 3
      → 受控 auto-edit 候选不允许 rebase；过期时 refresh 并重建候选
  → 锁定轨检查 → 命中 → 退出 1（locked-track）
  → applyOps 在内存里得到 after，算 diff
      → 命中 preserve → 退出 4（preserve-hit），两种模式都不写
      → 有破坏性改动：
          副驾驶：没有匹配的 --confirm <token> → 退出 4（needs-confirm），不写
          全自动：在预算内 → 继续，decision 写入日志；超预算 → 退出 4
  → commitFilm(root, {baseHash, requestHash, actor, ops}) 写事务意图、主片及权威事件
  → 宿主通知 Studio/桌面刷新；锁内发现基线已变化则返回 base-stale，不覆盖人工编辑
  → stdout：{ok:true, opId, baseHash, filmHash, filmRev, changed[], warnings[]}
```

子命令（`edit move`、`edit split` 等）和既有 `edit add` 都是同一路径的薄包装：由共享 service 在项目锁内读当前文件、生成或校验 ops、查幂等账本并提交。Studio 在线时 CLI 通过宿主服务进入同一 service；无法连接时拒绝托管提交，不静默直写。这里的 `--rebase` 只适用于通用 CLI 的显式兼容操作，不适用于 SPEC-031 的受控候选提交。

## 4. 状态与失败恢复

| 情况 | CLI 行为 | 退出码 / `error.code` | 恢复 |
| --- | --- | --- | --- |
| `film.html` 读不出来 | 不写 | 1 / `film-invalid` | Agent 按 `problems[]` 修文件；Studio 也不会覆盖它（`film.mjs:155`） |
| ops JSON 格式错、op 未知、参数缺 | 不写 | 2 / `usage` 或 1 / `op-invalid` | 改 ops 后重跑 |
| `baseHash` 过期（严格模式） | 不写，返回当前 `filmHash` | 3 / `base-stale` | 重新读取，重算 ops |
| 指名的 clip 不在了 | 不写 | 3 / `clip-gone` | 同上 |
| `--rebase` 守卫不符 | 不写，列出不符的 clip 和字段 | 3 / `guard-failed` | 同上 |
| 锁定轨 | 不写，写出轨道号 | 1 / `locked-track` | 请人解锁，或换一条轨 |
| 命中 preserve | 不写，列出命中项 | 4 / `preserve-hit` | 改 ops，或请人修改计划（SPEC-023 流程） |
| 破坏性改动未确认（副驾驶） | 不写，返回 `confirm.token` | 4 / `needs-confirm` | 人确认后带 `--confirm <token>` 重跑 |
| 超出预算（全自动） | 不写 | 4 / `over-budget` | 按 SPEC-026 的规则停下或转人 |
| 宿主服务不可连接 | 不写 | 1 / `host-unavailable` | 保留任务和候选；恢复宿主后重试，不静默直写 |
| 项目锁暂不可用或当前哈希与提交基线不同 | 不写 | 3 / `busy` 或 `base-stale` | 锁忙时稍后重试；基线过期时重新读取并重建操作/候选，不静默重放 |
| 主片替换后权威事件追加失败 | 不报告提交成功，事务保持待对账；任务标 `reconcile-required`，禁止重写 | 1 / `reconcile-required` | 持锁核验 intent、before/after 与当前哈希后补记事件或进入人工处理 |
| 同一 `opId` 第二次运行 | 不写，返回首次结果 | 0 / `replayed:true` | 无需恢复 |
| 同一 `opId` 但 ops 内容不同 | 不写 | 2 / `opid-reused` | 换一个 `opId` |

退出码与 SPEC-023 `plan check` 对齐：0 成功，1 被拒绝，2 用法错；本文加 3（基线冲突，重读可解决）和 4（需要人或计划层决定）。区分 3 和 4，是为了让 agent 知道哪类失败可以自己重读后重试，哪类必须停下。

## 5. 方案

### 5.1 操作词表

子命令只负责把参数翻译成 `applyOps` 已有的 op。时间参数按 SPEC-007 Q11：秒，3 位小数，左闭右开。

| 子命令 | 生成的 op | 说明 |
| --- | --- | --- |
| `edit apply <file\|->` | 任意 `Op[]` | 14 种 op 全部可用；`track-layout` 只在严格模式下接受 |
| `edit add <file>…`（已有） | `insert` | 保持参数语义；写入改经共享 service，并接入 `opId` 与权威日志 |
| `edit move <id> --at <s> [--track n]` | `move` | |
| `edit trim <id> [--start s] [--end s]` | `props` `{prop:'start'\|'end'}` | 源内秒数；`setField` 写成 `time`（`ops.mjs:435-446`） |
| `edit split <id> --at <s>` | `split` `{at, time, restTime}` | CLI 由 clip 的 `at`、`time`、`speed` 算出两半；右半 id 由 `restId` 指定或自动生成 |
| `edit remove <id>…` | `remove` | 破坏性 |
| `edit speed <id> <x>` | `props` `{prop:'speed'}` | `x=1` 删除字段 |
| `edit volume <id> (<x>\|--db <n>)` | `props` `{prop:'volume'\|'gainDb'}` | `0` 计为 muted，破坏性 |
| `edit track <n> --lock\|--hide\|--mute [--off]` | `track` | Agent 只能加锁不能解锁（见 §5.5） |
| `edit move … --ripple` | 一个 `move` + 同轨后续 clip 的一组 `move` | 由 CLI 计算，`applyOps` 不变 |
| `edit stash <id>` / `edit unstash <id>` | 移到隐藏的暂存轨 / 移回 | 依赖“隐藏轨是否计入时长”，见开放问题 |
| `edit detach <id>` | `insert` 同 src 的音频 clip + 原 clip `volume 0` | M3 可选 |

不做：replace、音量包络、转场。它们需要 `applyOps` 增加新语义，不是 CLI 能组合出来的。

### 5.2 寻址与基线 CAS

- 寻址只用 clip id，即 `look --json` 的 `clips[].id`。`look --json` 增加顶层 `rev`（`revOf(text)`）和每个 clip 的 `explicitId: boolean`，让 agent 知道哪些 id 是按位置分配的。
- `filmHash`（完整字节 SHA-256）是受控写入唯一 CAS 键；`filmRev`（前 16 位）只用于显示和兼容旧查询。受控调用必须提交其读取到的 `baseHash`，在共享写入协调器持锁后再次比较完整哈希。只携带 `baseRev` 的旧调用不得宣称跨进程强一致；新 CLI 接受 `--base-hash`，`--base-rev` 仅作迁移期兼容并在结果中标明实际 CAS 能力。
- 严格模式（默认）：`baseHash` ≠ 当前完整哈希 → `base-stale`。检查必须和写入使用同一跨进程锁及基线读取，否则检查完、写入前文件变了，`editProjectFilm` 会静默 rebase。旧 `replaceIfStill` 的读—比较—rename 不是 CAS 保证。Studio 与 CLI 的受控入口改由共享 `commitFilm` 协调器校验并写入；`check` 在同一受控事务中做锁定轨、preserve 和确认门检查，抛 `EditError` 即不写。
- `--rebase`：允许在新文件上按 id 重放（现有行为），但每个被点名的 clip 必须通过 `expect` 守卫：`{src, at, time, track}` 中给出的字段在当前文件里仍然相等。守卫由 CLI 在 `look --json` 的输出上自动生成，agent 也可以手写。
- 不带 `--base-hash` 调受控 `edit apply`：报 `usage`。理由是 agent 拿着旧 id 写入的情况最难排查，强制带上比默认放行更安全。仅用于旧版兼容的 `--base-rev` 路径不能进入托管自动提交。子命令可省略参数时也必须在同一锁内完成读取与写入。

### 5.3 `edit apply` 的输入与输出

输入（文件或 stdin）：

```json
{
  "opId": "cut-intro-1",
  "baseHash": "sha256:<完整 film.html 字节摘要>",
  "ops": [
    { "op": "props", "edits": [{ "clip": "beach", "prop": "end", "value": 6.5 }] },
    { "op": "remove", "clip": "beach-2" }
  ],
  "expect": { "beach-2": { "src": "assets/beach.mp4", "at": 12 } },
  "note": "按计划步骤 p1 去掉第二段海滩"
}
```

命令行参数覆盖文件里的同名字段：`--base-hash`、迁移期兼容 `--base-rev`、`--op-id`、`--rebase`、`--dry-run`、`--confirm <token>`、`--json`。不给 `opId` 时 CLI 生成 `op_<yyyymmddHHMMss>_<4 位随机>` 并在输出里返回。

成功输出（stdout，`--json`）：

```json
{
  "ok": true, "version": 1, "opId": "cut-intro-1",
  "baseHash": "sha256:<完整 film.html 字节摘要>", "baseRev": "3f9a0c1e5b7d2a44", "rev": "9b21d07c66e0a815",
  "rebased": false, "replayed": false,
  "changed": [
    { "id": "beach", "kind": "shortened", "before": { "time": [0, 8] }, "after": { "time": [0, 6.5] } },
    { "id": "beach-2", "kind": "removed" }
  ],
  "warnings": []
}
```

失败输出与 `look --json` 一样走 stdout，加 `error`：

```json
{ "ok": false, "version": 1, "error": { "code": "base-stale", "message": "film.html changed since 3f9a0c1e5b7d2a44", "rev": "c0de44a1b2f3e900" } }
```

`EditError` 增加可选 `code` 字段承载这些错误码，`kind` 仍是 `conflict` / `invalid`，`/api/edit` 的 409/422 映射不变。

### 5.4 操作日志 `.film/ops.jsonl`

`.film/ops.jsonl` 是项目级追加日志和幂等查询的唯一权威账本；每次成功写入追加一行，不改旧行。SPEC-031 的 `operations/<opId>/` 目录只保存事务意图、前后快照和可重建回执，不得形成第二份权威状态。

```json
{"v":1,"kind":"commit","opId":"cut-intro-1","taskId":null,"candidateId":null,"at":"2026-12-10T08:31:02.114Z","run":"<OPENFILM_RUN>","actor":"agent:session-id","policyRev":"host-revision","authorizationRef":"host-grant","baseHash":"sha256:…","filmHash":"sha256:…","filmRev":"9b21d07c66e0a815","requestHash":"sha256:…","opsHash":"sha256:…","budgetReservationId":"call-or-op-id","ops":[…],"inverse":[…],"destructive":["beach-2"],"decision":null,"note":"…"}
```

- 幂等：运行前按 `opId` 查日志。规范化操作、任务与候选组成 `requestHash`，基线另存为 `baseHash`。同 ID、同 `requestHash` 且已提交 → 返回原结果，`replayed: true`，不写；同 ID、不同 `requestHash` → `opid-reused`；同请求但 CAS 基线已过期 → `base-stale`，不误报为 ID 重用。
- `inverse` 由共享逆操作模块按 op 类型生成，并带有受影响对象的前置条件。不能只用字段差分猜测 `split`、`track-layout`、字幕/关键帧和自动适配的逆操作。
- `edit undo <opId>`：以当前完整 `filmHash` 为 CAS 基线应用类型化逆操作，`opId` 记为 `undo:<opId>`。逆操作只改仍满足原 after 状态守卫的受影响字段；保留无关的后续人工修改。冲突时返回 `undo-blocked` 并列出对象、字段和后续操作。不得要求整片哈希回到历史 `beforeHash`，也不得用整片快照覆盖后续修改。
- `decision`：宿主授权范围内由 Agent 执行的破坏性改动写在这里，`{mode, reasons[], budget}`；副驾驶模式记录宿主确认引用。`note` 不得复制用户原话、字幕或模型上下文。
- 文件只追加，不轮转。一个项目一天几百批，每行几 KB，先不处理体积（列入开放问题）。
- 手工直接改 `film.html` 不进这个日志；绕过 service 的写入标记为 `unmanaged`，不享有托管提交的锁、CAS、幂等、授权或 preserve 保证。日志回答受控 service 执行过什么；整片回滚仍靠 auto-versions。

### 5.5 dry-run、preserve 与破坏性确认

dry-run 可由 CLI 在内存里计算预览 diff：`before` = 当前 FilmValue，`after` = `applyOps(before, ops)`，按 clip id 对齐。正式提交时共享 service 必须在持锁读取的权威基线上重新计算 `after`、diff、`preserveHits` 与破坏性判断；CLI 提交前的 diff 和模型自述都不是授权或提交依据。

| 分类 | 判定 | 破坏性 |
| --- | --- | --- |
| `removed` | id 在 before，不在 after | 是 |
| `replaced` | 同 id，`src` 变了 | 是 |
| `muted` | `volume` 从非 0 变为 0，或 clip 所在轨新加 `muted`/`hidden` | 是 |
| `shortened` | 源区间 `time` 变窄，或 `length` 变短 | 是 |
| `moved` | `at` 或轨道变了，区间不变 | 否 |
| `added` | id 只在 after | 否 |
| `retimed` | `speed` 变了 | 否（时长变化另记在 `shortened` 里） |
| `kept` | 字段全等 | 否 |

`--dry-run --json` 输出 `{ok, filmHash, filmRev, diff:{removed[],replaced[],muted[],shortened[],moved[],added[],retimed[],kept[]}, preserveHits[], destructive, confirm}`，不写文件。`kept[]` 只列 id。批末后处理（`fitClipLengths` 等）改到的、ops 没点名的 clip 也会出现在 diff 里，带 `byFit: true`，避免 agent 以为自己只改了点名的那几个。

**preserve。** 有 `.film/plan.json` 且计划已批准时，读 `preserve[]`。一条 preserve 被命中的条件：它的 `clipId` 落在 removed / replaced / muted 里，或 after 中该 clip 的源区间不再完整覆盖 `sourceRange`。命中就报 `preserve-hit`，两种模式都不写。理由：preserve 是人批准过的计划内容，改它等于改计划，应走 SPEC-023 的修改流程，不该由一次编辑的确认绕过。没有 plan.json，或 R-525 尚未合入时，这一步跳过，diff 照常输出，`warnings` 写 `no-plan`。

**锁定轨。** `check` 回调里拒绝：点名 clip 所在的轨是 `locked`；`move`/`insert` 的目标轨是 `locked`；`track` op 对 `locked` 设 `false`。错误信息写出“Track n is locked”，与 `add.mjs:93` 的措辞一致。

**两种自治模式的差别**（模式本身由 SPEC-026 决定，本文两种都支持）：

| | 副驾驶 | 全自动 |
| --- | --- | --- |
| 非破坏性改动 | 直接写 | 直接写 |
| 破坏性改动 | 无 `--confirm` → `needs-confirm`，返回 `confirm.token` 与原因；人确认后带 token 重跑 | 预算内直接写，`decision` 记入日志；超预算 → `over-budget` |
| 命中 preserve | 拒绝 | 拒绝 |
| 锁定轨 | 拒绝 | 拒绝 |
| `edit undo` | 同破坏性规则 | 同破坏性规则 |

`confirm.token` = `sha256(baseHash + opsHash)` 前 12 位，只绑定这一批操作与完整 CAS 基线，不替代宿主授权；操作、基线或授权变化都须重新确认。`preserve-hit` 是受保护计划命中的唯一错误码，返回命中对象与范围。自治模式和预算只能由宿主按 SPEC-026 派生的有效策略决定；`.film/settings.json`、环境变量和任务内容只能提出或降低权限，不能授予 autopilot。

### 5.6 Studio 开着与离线

两种情况必须走同一个 `commitFilm` 写入服务，区别只在服务承载方式：

- **宿主在线**：CLI、Studio 与桌面通过同一个 service 和项目级跨进程锁提交；宿主从当前连接调用 `authorize(req)` 得到 actor、policyRev 和预算，写后通知 UI 刷新。
- **宿主离线**：可以只读、预演和导出候选。托管锁/授权不可用时，自动提交 fail-closed，不再依赖进程内 `mergeFilmWrite` 或 watcher 暗中提供并发保护。非托管手工路径明确标记 `unmanaged`。
- **跨进程竞争**：两个独立进程同时提交同一 `baseHash` 时只有一个 CAS 成功；另一个收到 `base-stale` 并重读。锁文件租约与故障回收遵守 SPEC-031 §6.3，未证明持有者已失效不得抢占。
- Agent 在同一回合连续运行多批时，第二批以第一批返回的 `filmHash` 为 `baseHash`。`filmRev` 仅供显示，不能作为受控提交守卫。

### 5.7 技能改动

`packages/openfilm/manual/film/SKILL.md` 增加一节“改片用 `openfilm edit`”，放在讲 `film.html` 结构之前：

- 改片前运行 `openfilm look --json`，记下 `filmHash` 和要改的 `id`。`filmRev` 仅用于显示。
- 用子命令做单项改动，用 `edit apply` 做一批；受控提交带 `--base-hash`。
- 退出码 3 表示片子变了，重新 look 后重算；退出码 4 表示要停下，把 `error` 原样告诉人或按计划处理。
- 改动返回的 `opId` 写进回复，便于人回看或撤销。
- 手工维护者可在 ops 表达不了时直接改 `film.html`（例如新增 `<style>` 或字幕样式），改完运行 `openfilm look` 检查；Agent 不得把该路径当作受控提交，绕过 service 的改动标记为 `unmanaged`。

现有讲 HTML 结构的段落保留，作为读懂 `look` 输出和人工维护兜底的参考。技能与命令是否一致的自动检查（例如技能里提到的子命令必须存在）归 SPEC-028，本文只提供子命令清单。

### 5.8 模块

| 模块 | 新/改 | 内容 |
| --- | --- | --- |
| `packages/openfilm/plugins/edit/apply.mjs` | 新 | `edit apply`：读输入、严格/rebase、调用共享 `commitFilm`、输出 JSON |
| `packages/openfilm/plugins/edit/commands.mjs` | 新 | move / trim / split / remove / speed / volume / track / ripple / stash 到 ops 的翻译 |
| `packages/openfilm/plugins/edit/diff.mjs` | 新 | before/after 分类、preserve 命中、`destructive` 列表 |
| `packages/openfilm/plugins/edit/log.mjs` | 新 | `.film/ops.jsonl` 读写、`opsHash`、幂等查找、`edit log` / `edit undo` |
| `packages/openfilm/plugins/edit/gate.mjs` | 新 | 锁定轨检查、宿主授权/预算查询、`confirm.token` 绑定 |
| `packages/openfilm/plugins/edit/package.json` | 改 | bin 增加 `apply`、`move`、`trim`、`split`、`remove`、`speed`、`volume`、`track`、`stash`、`unstash`、`log`、`undo` |
| `packages/openfilm/plugins/edit/add.mjs` | 改 | 接 `--op-id`、写日志；锁定轨检查改用 `gate.mjs` |
| `packages/openfilm/studio/server/film.mjs` | 改 | 导出 `withFilmLock` / `commitFilm`，供 Studio 与 CLI 共用跨进程 CAS 写入 |
| `packages/openfilm/studio/server/ops.mjs` | 改 | `EditError` 增加可选 `code` |
| `packages/openfilm/studio/server/ops-inverse.mjs` | 新 | 从 `undo.ts` 挪出的 `inverse()` |
| `packages/openfilm/studio/ui/src/editor/undo.ts` | 改 | 改为导入 `ops-inverse.mjs` |
| `packages/openfilm/src/look-json.mjs` | 改 | 顶层完整 `filmHash`、显示用 `filmRev`、clip `explicitId` |
| `packages/openfilm/manual/film/SKILL.md` | 改 | §5.7 的内容 |
| `docs/openfilm-cli-filmhtml-atomic-contract.zh-CN.md` | 改 | §7.1 的冲突描述改为与代码一致，§7 指向本文 |

### 5.9 兼容与回滚

- `film.html` 格式不变；Studio 的人工编辑路由 `/api/<project>/edit` 和 UI 编辑路径不变。受控 Agent 写入使用独立的 auto-edit service 路由，二者共享底层事务协调器，但不混淆 actor 或人工编辑语义。
- `look --json` 只加字段，`version` 仍为 1；旧的读取方忽略新字段。
- `.film/ops.jsonl` 是新文件，删掉它只丢失幂等和 `undo`，片子不受影响。它应和 `.film/` 下其他文件一样被打包与备份规则覆盖（推测：现有规则按目录处理，M1 核对）。
- `edit add` 的参数和编辑语义不变；托管写入改经共享 service，接入授权、CAS 与权威日志，宿主不可用时不再静默直写。
- 回滚：去掉 `package.json` 里新增的 bin，技能恢复原文即可；`film.mjs` 的可选参数没有调用方时等于没加。`undo.ts` 的挪动单独回滚，与 CLI 无依赖。

## 6. 测试与验收

### 6.1 自动测试

测试放在模块旁边，用 `node --test packages/openfilm/plugins/edit/<name>.test.mjs` 单独运行。

| 文件 | 覆盖 |
| --- | --- |
| `plugins/edit/apply.test.mjs` | 一批 ops 写入后 `filmHash` 与新文本摘要相等；同一 `opId` 跑两次，第二次 `replayed:true` 且文件字节不变；同 ID 不同 request → `opid-reused`；`baseHash` 过期 → 退出 3 且文件不变；不带 `--base-hash` → 退出 2；受控 auto-edit stale candidate 不允许 rebase；`film.html` 读不出 → `film-invalid` |
| 同上 | 严格模式的同一次读取：在 `check` 回调里改写磁盘文件，模拟写入前被改，结果为 `base-stale` 而不是 `rebased` |
| `plugins/edit/commands.test.mjs` | 每个子命令生成的 op 与手写 op 经 `applyOps` 得到相同 FilmValue；`split` 在有 `speed` 和已裁剪的 clip 上两半时长相加等于原长；`--ripple` 只移动同轨后续 clip；`speed 1` 删除字段 |
| `plugins/edit/diff.test.mjs` | 八个分类各一例；`fitClipLengths` 改到的未点名 clip 带 `byFit`；preserve 按 `clipId` 命中与按 `sourceRange` 命中；没有 plan.json 时 `no-plan` |
| `plugins/edit/gate.test.mjs` | 锁定轨上的 clip、移入锁定轨、对锁定轨解锁都被拒绝，信息含轨道号；宿主授权缺失/撤销时拒绝写入；`confirm.token` 只绑定 `baseHash+opsHash`，不替代宿主批准；两种模式命中 preserve 都拒绝；任务文件、案例、模型输出及环境变量不能把宿主策略升级为 autopilot |
| `plugins/edit/log.test.mjs` | 追加不改旧行；类型化 `undo` 撤销本操作仍未被后续修改的字段并保留无关后续改动；后续改过同字段 → `undo-blocked`；权威事件缺失/receipt 丢失按 SPEC-031 对账 |
| `studio/server/film.test.mjs`（已有，补） | 不传新参数时 `editProjectFilm` 行为与现在一致（rebase 仍发生） |
| `studio/ui/src/editor/undo.test.ts`（已有） | 挪动 `inverse` 后原有用例全部通过 |
| `src/look-json.test.mjs`（已有，补） | `filmHash` 为完整摘要、`filmRev` 为前缀；显式 / 隐式 id 的 `explicitId` |

跨进程场景：测试里起 Studio 服务端与 CLI 两个独立进程并同时提交；共享锁与 `filmHash` CAS 只能允许一个基线写入生效。另测锁持有进程崩溃、intent 后崩溃、主片替换后日志前崩溃及 receipt 投影丢失，恢复必须按 SPEC-031 §6.3 收敛。

### 6.2 手工验收

- [ ] 宿主离线：`look --json`、预演和导出候选可用；受控 `edit apply` / `edit add` 被 fail-closed 拒绝，不改主片。
- [ ] Studio 与 CLI 两进程并发提交同一 `filmHash`；至多一个 CAS 成功，另一方得到 `base-stale`，重新读取后再决策，不静默合并或覆盖。
- [ ] 人在 Agent 两批之间通过 Studio 改片；第二批因基线过期报退出 3，Agent 重新读取并重建候选后再提交。
- [ ] 同一片段在提交期间被人工修改；共享锁保证提交顺序，过期提交不覆盖人工值，回执记录实际 actor 与基线。
- [ ] 锁定一条轨后让 agent 删除其上的 clip；被拒绝，agent 告诉人原因。
- [ ] 有已批准计划：agent 的一批会删掉 preserve 里的 clip；dry-run 显示命中，正式运行被拒。
- [ ] 副驾驶：删除 clip 停在 `needs-confirm`，人确认后带 token 完成；全自动：同样的删除直接完成，`ops.jsonl` 有 `decision`。
- [ ] `edit undo <opId>` 只撤销本操作仍满足逆操作守卫的字段；无关后续人工修改保留，同字段冲突返回 `undo-blocked`。
- [ ] Claude Code 与另一个 harness 各跑一遍：按新技能，agent 用 `openfilm edit` 而不是直接写 HTML。

## 7. 里程碑

| 里程碑 | 内容 | 主要文件 | 验收 |
| --- | --- | --- | --- |
| **M1 `edit apply` 核心** | 输入/输出 JSON、完整 `filmHash` CAS、`opId`/`requestHash` 幂等、`.film/ops.jsonl` 权威事件、锁定轨检查、退出码；`look --json` 加 `filmHash`/显示用 `filmRev`/`explicitId`；共享 service、跨进程 `withFilmLock`/`commitFilm` 与宿主 HTTP 路由；`EditError.code` | `apply.mjs`、`log.mjs`、`gate.mjs`、`film.mjs`、`ops.mjs`、`look-json.mjs`、auto-edit service/router | 同一请求同 ID 重跑不再写；宿主离线 fail-closed；过期完整哈希退出 3；锁定轨报轨道号；两进程同基线至多一个写入成功 |
| **M2 子命令** | move / trim / split / remove / speed / volume / track；`edit add` 接入共享 service、授权、CAS 与权威日志 | `commands.mjs`、`package.json`、`add.mjs` | 子命令与等价 `edit apply` 结果一致；无宿主时受控写入不落盘 |
| **M3 撤销与组合操作** | `inverse` 挪到共享模块；日志写 `inverse`；`edit undo` / `edit log`；`--ripple`；`stash` / `unstash`；可选 `detach` | `ops-inverse.mjs`、`undo.ts`、`log.mjs`、`commands.mjs` | UI 撤销测试不变；`undo` 只逆转本操作且保留无关后续修改，同字段冲突返回 `undo-blocked` |
| **M4 dry-run 与确认门** | diff 分类、preserve 命中、两种模式的确认逻辑、`confirm.token`；依赖 R-525 合入，模式来源依赖 SPEC-026 | `diff.mjs`、`gate.mjs` | §6.1 diff/gate 用例；§6.2 preserve 与两种模式手工项 |
| **M5 技能与文档** | `film` 技能新增“改片用 `openfilm edit`”；原子契约 §7.1 订正；把子命令清单交给 SPEC-028 的一致性检查 | `manual/film/SKILL.md`、`docs/openfilm-cli-filmhtml-atomic-contract.zh-CN.md` | 两个 harness 冒烟：agent 用 ops 改片 |

M1 到 M3 不依赖 R-525。M4 在 R-525 合入前可以先做 diff 部分，preserve 分支按 `no-plan` 跳过。M5 放最后，避免技能先于命令上线。

## 待决策

### D-1 Agent 还能不能直接手改 `film.html`

- **问题**：有了 ops 之后，技能是否还允许 agent 直接写 HTML。
- **选项**：
  - A. 允许，作兜底：技能写“优先 ops，ops 表达不了时才手改，改完 look”。成本低，样式、字幕样式等 ops 不覆盖的改动仍有路可走；代价是手改不进 ops.jsonl，没有 opId、幂等和 preserve 检查。
  - B. 禁止：技能不再教手改，必要时可加检测（Studio 发现非 CLI 写入时提示）。所有改动都可追溯；代价是 ops 词表必须先覆盖样式和字幕，否则 agent 卡住，M1-M3 的范围变大。
- **推荐**：A。ops 目前覆盖不了 `<style>` 和部分字幕写法，B 会让 agent 在这些情况下无路可走；SPEC-007 §6 也写的是“兜底”。
- **影响**：技能文案（M5）；SPEC-027 的完成检查是否要把“有非 CLI 写入”列为提醒。
- **默认**：A。

### D-2 已收敛：完整哈希 CAS 与显式 rebase

受控自动剪片候选以 `filmHash` 做唯一 CAS；过期候选必须 refresh，不自动 rebase。通用 CLI 的 `--rebase` 仅作为显式兼容操作，在共享锁内重新读取当前完整哈希、逐 clip 校验 `expect`，并在回执写明原基线和实际写入基线。无守卫、旧 `--base-rev` 或锁/宿主不可用时 fail-closed；任何路径都不得静默按 ID 重放。

### D-3 已收敛：按 `opId` 类型化撤回

提供 `edit undo <opId>`，作为一个新 `opId` 事务记录在权威 `.film/ops.jsonl`。逆操作按 op 类型和对象状态守卫生成，只撤销本操作实际改变且仍未被后续修改的字段；无关后续改动保留。无法安全逆转时用 `undo-blocked` 返回冲突对象，不以整片快照覆盖。

### D-4 已收敛：确认 token 不授予权限

`confirm.token` 只绑定 `baseHash+opsHash`，不承担身份认证或用户确认。宿主通过有效 `policyRev` 和宿主确认通道验证授权；CLI 自行计算 token、任务文件或 Agent 自述均不得放行破坏性提交。授权撤销后，旧 token 立即无效。

## 开放问题

| 问题 | 怎么测 | 影响 |
| --- | --- | --- |
| 隐藏轨上的 clip 是否计入片长和 `look` 的 `duration` | 在测试项目里放一条 hidden 轨，比较 `look --json` 和渲染时长 | `stash` 是否可用隐藏轨实现 |
| 跨进程锁与 CAS 的正确性 | 压测 Studio 与 CLI 并发写，并注入锁持有者退出及各事务故障点 | 是否满足 SPEC-031 §6.3 的托管提交条件；不再作为是否需要锁的决策 |
| 真实项目里隐式 id 的比例 | 对现有样例项目跑 `look --json`，统计 `explicitId:false` 且同 src 重复的 clip | 是否在首次 CLI 写入时给所有 clip 写上显式 id |
| 批末后处理改到未点名 clip 的频率 | dry-run 统计 `byFit` 项 | 是否会造成误判为破坏性 |
| ops.jsonl 的体积 | 长项目记录一周 | 是否需要轮转或压缩 |

