---
id: PLAN-2026-12-18-agent-autoedit-contract-hardening
type: plan
status: 已实施
date: 2026-12-18
related: [SPEC-032, R-536, SPEC-031, SPEC-030, SPEC-029, SPEC-019]
---

# 实施计划：全自动剪片契约闭环与安全修正

Spec：[SPEC-032 全自动剪片契约闭环与安全修正](../specs/2026-12-18-agent-autoedit-contract-hardening-design.zh-CN.md)
基线：`dev`（R-531/R-525 已合入；R-536 修复分支为 `fix/R-536-autoedit-contract-gaps`，基于 `dev`）。下文路径（除注明外）都相对包根 `packages/openfilm/`；评审时已按 SPEC-032 §1.3 逐条核对这些文件与行为。

> 分支：`fix/R-536-autoedit-contract-gaps`，基于 `dev`；实施与文档变更为 SPEC-032 修复成果，已按 `--no-ff` 合入 `dev`（2026-12-22 基线统一，SPEC-032 与本计划已纳入版本库并由主工作树同步）。
> 状态说明（2026-12-22）：T1–T17 代码与文档任务已实施并合入 `dev`；SPEC-032 §7.2 的完整 Studio/renderer/桌面端到端验收仍需在有 renderer 的环境中执行并回填。
> 范围：只落实 SPEC-032 §5.1–§5.10 与 §7.1 的要求；不改 SPEC-030 产品范围，不重做 R-535 经验方案，不新增 Studio UI 页面，不给 CLI 增加绕过宿主授权的路径。
> 硬约束：先写失败测试再实现；每个任务通过后单独提交；`film.html` 的受控写入只经 Studio 宿主；禁止把 key 写入 argv、日志、响应、工程文件或测试快照；设计文档不直接改代码；`--json` 输出单行、stdout 无噪声；SPEC-032 与本计划以及 `docs/superpowers/` 文档统一在仓库分支中维护，合入 `dev` 后由主工作树同步。

## 0. 验收对照

| SPEC-032 | 修正后的可验证行为 | 负责任务 | 验证 |
| --- | --- | --- | --- |
| §5.1 文法 | 裸 ops 数组与 `{ops:[]}` 均可解析；`invalid-json` 与 `invalid-input` 区分并给 `where/details`；`--task` 规范、与 `--task-id` 冲突报 `conflicting-options`；`trial list` 无参可用 | T1、T14、T15 | `edit-cli.test.mjs`、`trial-cli.test.mjs`、registry parser smoke |
| §5.2 host | `auto-edit doctor` 只读报告发现/身份/绑定/能力；host client 仅访问 loopback 且校验 health home；`edit/apply`、`edit/undo` 路由复用 `hostContext`/`requireDelegated`；key 不入日志 | T10、T11、T12 | `host-client.test.mjs`、`doctor-cli.test.mjs`、`studio/server/auto-edit.test.mjs` |
| §5.3 守卫 | `runGuard` 被 dry-run/apply/commitCandidate/undoCommitted/Studio 路由调用；task 与 plan preserve 共同生效；`hits[]` schema 一致；`baseline-required` 与 `task bind-file` | T3、T4 | `guard.test.mjs`、`edits.test.mjs`、`tasks.test.mjs`、`task-cli.test.mjs`、`trials.test.mjs` |
| §5.4 保真 | 属性级 patch 不动 `at=0`/`24.200`；raw/content 版本分开；receipt 双版本；undo 字节往返；refresh 确定性幂等 | T5、T6、T15 | `film-doc.test.mjs`、`commit.test.mjs`、`edits.test.mjs`、`trials.test.mjs` |
| §5.5 观测 | media/library alias + ffprobe provenance；`clipCount = total = resolved+unresolved`；track 计数闭合；sound clips 可见 | T7 | `observation.test.mjs`、`observe-cli.test.mjs` |
| §5.6 sample | showinfo 单次解码取帧与 PTS；`decoded-pts` 仅在有 PTS 时；静音过滤与 `--include-muted`；`mix-unavailable` gap 无占位 | T8 | `observation.test.mjs`、`observe-cli.test.mjs`、`observe-cli.test.mjs` |
| §5.7 diff/preview | `changed[]` 统一 schema 含 volume/fade；effective capability；空文件不 exact；cache key 含 renderer/candidate/deps | T6、T9 | `edits.test.mjs`、`preview.test.mjs` |
| §5.8 JSON | 全部 CLI `--json` 输出 `openfilm.cli-result/2`；`status` 仅 `ok/partial/error`；`error.exitCode` 等于退出码；错误 nextActions 非空且 id 在 registry | T13、T14 | `core.test.mjs`、`command-registry.test.mjs`、各族 `*-cli.test.mjs` |
| §5.9 context | 无变化空 changes；UTF-8 字节 budget；截断可续/不可续；`--fields` 按资源；task seq 单调 | T16 | `context.test.mjs`、`context-cli.test.mjs`、`tasks.test.mjs` |
| §7.2 端到端 | Wingman 副本只读巡检、Studio 确认/拒绝/重放、formatRebase、并发 undo 阻断 | 全部 + 手工 | 见 §2 手工脚本 |

## 1. 任务（TDD 顺序）

### 1.1 P0：写入正确性与保真

- [x] **T1 输入规范化与 task 旗标**（`src/auto-edit/edit-cli.mjs`、`src/auto-edit/core.mjs`）
  - 先写测试 `src/auto-edit/edit-cli.test.mjs`：`apply`/`diff`/`gate` 接受 `[op,...]` 裸数组；`{ops:[...]}` 保持；语法错返回 `code:'invalid-json'`、`where:'input'`、`details.reason:'syntax'`；合法 JSON 但结构错（`42`、`{ops:1}`、`{foo:1}`）返回 `code:'invalid-input'`、`where:'ops'`、`details:{expected:'ops[] | {ops:[]}', actual:'number'|'object'}`；`--task` 与 `--task-id` 同值通过、异值 `conflicting-options` 退出码 2。
  - 在 `core.mjs` 加 `normalizeOpsInput(value, {what})` 与 `normalizeTaskFlags(opts)`；`edit-cli.mjs` 的 `apply`/`diff`/`gate` 改用它们；`loadJsonInput` 保留 JSON 解析职责，不再对数组抛“结构必须为对象”，只在 `JSON.parse` 失败时抛 `invalid-json`。
  - 兼容 `--task-id`：`COMMON_VALUES` 同时接受两旗标；写命令 help 标明 `--task` 规范、`--task-id` 弃用；`input.taskId` 仍可作为 JSON 字段。
  - 验证：`node --test src/auto-edit/edit-cli.test.mjs src/auto-edit/core.test.mjs`。

- [x] **T2 dry-run 与 apply 共用前置管线 + base 校验**（`plugins/edit/apply.mjs`）
  - 先写测试 `src/auto-edit/edit-cli.test.mjs`（经 CLI）与 `src/auto-edit/edits.test.mjs`（直接导入 `runOpsWrite`）：对错误 `baseHash`/`baseRev`，dry-run、真实 apply、trial commit 都返回 `base-stale`（退出码 3），`details` 含 `requestedBaseHash/currentBaseHash/baseMatch:false`，且 `film.html`、`.film/ops.jsonl`、op 目录无新增/改写；dry-run 命中锁定轨时返回 `locked-track` 信息而不写；dry-run 不写 intent/before/after。
  - 重构 `runOpsWrite`：抽出 `prepareWrite({root, io, command, action, opId, ops, requestedBaseHash, requestedBaseRev, rebase, expect, dryRun, confirm, note, taskId, candidateId, now})`，顺序固定为 `normalizeOpsInput` → 读当前 film（raw text/value/`filmHash`/`contentHash`）→ base 校验（raw 精确；`--rebase` 仅普通 apply 允许并记 warning；候选不 rebase）→ `applyOpsChecked` → `classifyChanges` → `runGuard`（T3）→ 授权（dry-run 用 `mode:'dry-run'` 预览，不抛 `needs-confirm`；真实写用 `prepareAuthorization`）→ 返回值。真实 apply 只在最后一步进入现有 `commitFilm`。
  - dry-run/真实响应都带 `requestedBaseHash/currentBaseHash/baseMatch/contentMatch`；保留现有 `baseHash/baseRev/filmHash/filmRev/opsHash/diff/changed/preserveHits/destructive/confirm/warnings` 字段名（`changed` 用 T6 的新 schema）。
  - 验证：`node --test src/auto-edit/edit-cli.test.mjs src/auto-edit/edits.test.mjs`。

- [x] **T3 统一守卫 `runGuard` 接入写门**（新 `src/auto-edit/guard.mjs`、`src/auto-edit/edits.mjs`、`plugins/edit/apply.mjs`、`plugins/edit/gate.mjs`、`src/auto-edit/trials.mjs`）
  - 先写测试 `src/auto-edit/guard.test.mjs`（新）+ 扩 `src/auto-edit/edits.test.mjs`/`src/auto-edit/trials.test.mjs`：带 `preserve-audio` task requirement 的任务下，仅改该 clip volume、裁短、删除、mute、移动的 dry-run 与真实 apply 都返回 `preserve-hit` 退出码 4，`details.hits[]` 每项含 `{requirementId, source:'task', object, property, before, after, range, severity:'block'}`；仅改未保护 clip 不命中；已批准 plan preserve 命中 `source:'plan'`；两者同时命中都列出；半开区间边界（`[1,2)` 与 `[2,3)` 不相交）与 `unknown` 映射（无法界定时 `severity:'unknown'` 并阻断）有测试；日宿主 policy 拒绝时同码。
  - 新建 `guard.mjs`，导出 `runGuard({root, before, after, ops, taskId, candidateId, plan: null, hostPolicy: null, scope, lockedTracks})`：内部调用 `edits.mjs` 的 `checkGate`（把其中 `preserve-audio`/`preserve-file` 逻辑保留并复用）、`plugins/edit/diff.mjs` 的 `preserveHitsFor`/`normalizePreserveItem`；task requirements 由 `tasks.mjs` 读取（任务存在且含 `requirements`/`scope`）；plan 由 `readPreserve(root)` 给出；锁定轨用 `assertUnlockedTracks` 同源检查；输出 `{ok, hits, affectedRanges, outsideRanges, checked}`，命中统一规范化到 §5.3 schema。
  - `apply.mjs`：`runOpsWrite` 的真实写路径把原 `readPreserve`/`preserveHitsFor` 块替换为 `runGuard`；dry-run（经 T2 管线）也调用 `runGuard`。`edit gate` 只读报告改为调用同一 `runGuard` 并把 `hits/checked` 写进报告，不抛错。
  - `trials.mjs`：`commitCandidate` 在 `commitFilm` 前用 `runGuard` 检查候选 ops（`taskId`/`candidateId` 来自候选），命中抛 `preserve-hit` 退出码 4 并带同 schema `hits`；`undoCommitted` 对撤销 ops 走同一检查（撤销受保护内容同样命中，除非原操作就是被要求的恢复）。
  - 取消“无调用方的导出即完成”状态：`edits.mjs checkGate` 保留导出给 `guard.mjs` 与既有测试，新增注释说明唯一生产入口是 `runGuard`。
  - 验证：`node --test src/auto-edit/guard.test.mjs src/auto-edit/edits.test.mjs src/auto-edit/trials.test.mjs src/auto-edit/edit-cli.test.mjs`。

- [x] **T4 preserve-file 基线绑定与 `baseline-required`**（`src/auto-edit/tasks.mjs`、`src/auto-edit/task-cli.mjs`、`src/auto-edit/guard.mjs`、`src/auto-edit/edits.mjs`、`src/auto-edit/review.mjs`）
  - 先写测试 `src/auto-edit/tasks.test.mjs`/`task-cli.test.mjs`/`guard.test.mjs`/`review.test.mjs`：`normalizeRequirements` 保留并规范化 `sha256`（64 hex 小写，非法值报 `invalid-arguments` 退出码 2），`preserve-file` 缺 `path` 报错；未绑定 requirement 使 dry-run/apply/commit 返回 `preserve-hit`（`details.reason:'baseline-required'`，退出码 4）或独立 `baseline-required` 退出码 4（二选一，测试锁定前者 `preserve-hit` + `details.reason`）；`task bind-file` 首次无 `--confirm` 返回 `needs-confirm` 退出码 4 带 `details.confirm.{required,token,summary}`；带 token 绑定成功写 `sha256/size/boundAt/boundBy/boundSource/boundRev`，`taskRev`/`seq` 各 +1；同 token 重放幂等 `replayed:true` 不增 rev；`--expected-rev` 过期 `task-stale` 退出码 3；`--sha256` 与实际文件不符 `file-changed` 退出码 4；绑定后改文件字节，守卫返回 `preserve-hit`（`property:'file-sha256'`，`details.reason:'file-changed'`）；`task amend` 改动该 requirement 的 `path`/`sha256` 清空绑定字段并在守卫回到未绑定。
  - `tasks.mjs`：`normalizeRequirements` 支持 `sha256/hash/expectedHash` → `sha256`；新增 `bindFileBaseline(root, {taskId, requirementId, expectedRev, sha256?, confirm?, actor?, now})`，校验项目路径用 `safeProjectPath`/`sha256File`，token 用 `edits.mjs` `confirmToken({action:'task.bind-file', taskId, requirementId, path, sha256, size, expectedRev})`；绑定写用现有原子写；amend 中对 `path`/`sha256` 的改动清除 `bound*` 字段并在结果 warning 记 `baseline-cleared`。
  - `task-cli.mjs`：加 `bind-file` 子命令与 help（`--task`、`--requirement`、`--expected-rev`、`--sha256`、`--confirm`、`--json`）；`TASK_CLI_HELP` 同步（T13 后改由 registry 生成）。
  - `edits.mjs`/`guard.mjs`：`preserve-file` 分支在 `req.sha256` 缺失时产 `severity:'block'`、`property:'file-sha256'`、`details.reason:'baseline-required'`，且跳过磁盘比较；有 hash 时用 `sha256File` 比对项目文件，并保留 `preserveProjection` 绑定检查。
  - `review.mjs`：`expected-hash-missing` 的 `unverified` 保留，`nextActions` 指向 `bind-file`（T13 后接 registry）。
  - 验证：`node --test src/auto-edit/tasks.test.mjs src/auto-edit/task-cli.test.mjs src/auto-edit/guard.test.mjs src/auto-edit/review.test.mjs`。

- [x] **T5 字段级序列化、raw/content 版本、receipt 与类型化 undo**（`src/film-doc.mjs`、`src/auto-edit/core.mjs`、`src/auto-edit/commit.mjs`、`src/auto-edit/edits.mjs`、`plugins/edit/apply.mjs`）
  - 先写测试 `src/film-doc.test.mjs`、`src/auto-edit/core.test.mjs`、`src/auto-edit/commit.test.mjs`、`src/auto-edit/edits.test.mjs`：只改 volume 时输出仍含 `at="0"`，未改 clip 的 `24.200`、属性顺序、引号风格逐字不变；新增/删除属性只动对应片段；不可安全 patch 的旧标签（构造属性跨行/含模板片段的标签）抛 `serialize-unsafe` 且不写文件；新插入 clip 用 `clipTag`；语义无变化的 ops 返回 `noOp:true` 且文件字节不变；`semanticFilmValue`/`filmContentHashOf` 对纯格式化差异给出相同 `contentHash`、不同 `filmHash`；提交仅改 volume 后 receipt 的 `rawHashAfter` 与旧 `afterHash` 相等语义、新增 `contentHashBefore/After`、`contentRevBefore/After`、`bytesChanged`、`semanticChanged`；无并发时 undo 后 `filmHash` 与提交前完全一致；外部无关字段被改后 undo 保留它；同字段被改后 undo 返回 `undo-blocked` 退出码 4 且 `details.conflicts[]` 指出字段。
  - `film-doc.mjs`：重写 `filmHtml` 的 changed-clip 分支为属性级 patch（解析旧标签属性跨度 → 只替换逻辑值变化的属性片段 → 保持其余字节）；新增并导出 `patchClipTag(oldText, beforeClip, afterClip)` 便于单测；无法解析时抛错不降级。
  - `core.mjs`：加 `semanticFilmValue(value)`、`filmContentHashOf(value)`、`contentRevOf(hash)`（`rev:<16hex>` 或既有约定，与测试一致）；保留 `filmHashOf`/`filmRevOf` 原义。
  - `commit.mjs`：`eventFromIntent`/`receiptFromEvent` 增加 `rawHashBefore/After`、`contentHashBefore/After`、`contentRevBefore/After`、`bytesChanged`、`semanticChanged`、`formatRebase?`、`proposedBaseHash?`；`commitFilm` 计算 after value 的语义 hash 並与 before 比较；`noOp` 时直接返回 no-op receipt 不写文件；读旧 ledger 缺新字段时 `reconcile` 以 `beforeHash/afterHash` 回填。
  - `trials.mjs`：`commitCandidate` 记录候选 `baseContentHash`；当前 raw 不等于候选 `baseHash` 但 `contentHash` 相等时在当前 film 文本上重放候选 ops 并传 `formatRebase:true`、`proposedBaseHash:c.baseHash`、`baseHash:当前 raw`；`contentHash` 不等仍 `base-stale`。候选 stale 判定改为语义/依赖（`candidateState` 相关读取处统一）。
  - `edits.mjs`/`apply.mjs`：`planUndo`/`applyInverse` 产出的逆 ops 经新 serializer；`apply.mjs` 的 `--base-hash`/`--base-rev` 仍按 raw 校验，`contentMatch` 写入响应。
  - 验证：`node --test src/film-doc.test.mjs src/auto-edit/core.test.mjs src/auto-edit/commit.test.mjs src/auto-edit/edits.test.mjs src/auto-edit/trials.test.mjs`。

- [x] **T6 统一 `changed[]` 差异 schema**（`src/auto-edit/edits.mjs`、`plugins/edit/diff.mjs`、`src/auto-edit/trials.mjs`）
  - 先写测试 `src/auto-edit/edits.test.mjs`：`diffFilm` 产出（或新导出 `changedEntries`）对 volume、track mute、clip volume=0、fade、speed、`time` 源范围、`at`/track 移动、`captions.src` 各给一项 `{clipId, track, property, before, after, class, range}`；`classifyChanges().changed` 与之在 property-level 等价；`formatDiff` 文本包含 `volume` 与 `fade` 行；propose（`trials.mjs`）、`edit diff`、apply 输出与 `commitFilm` receipt 的 diff 用同一数组结构（对同一 before/after 比较 `deepStrictEqual` 的规范化子集）。
  - `edits.mjs`：给 `diffFilm` 的每条 clip 字段变化补 `track` 与 `range`（受影响时间线区间或 `null`），并输出 `changed[]` 数组项；`plugins/edit/diff.mjs` `classifyChanges` 的 `changed` 改为从该数组归纳（保留 `kind`/`byFit` 辅助字段）或在 `raw.changed` 上补齐 `property/class/range`；`formatDiff` 增加属性级输出。
  - `trials.mjs` propose/compare 与 `commitFilm` 的 `diff` 字段直接复用 `diffFilm` 结果。
  - 验证：`node --test src/auto-edit/edits.test.mjs src/auto-edit/trials.test.mjs src/auto-edit/trial-cli.test.mjs src/auto-edit/commit.test.mjs`。

### 1.2 P0：观测与预览可信

- [x] **T7 旧工程解析链、provenance 与计数恒等**（`src/auto-edit/observation.mjs`、`src/auto-edit/observe-cli.mjs`）
  - 先写测试 `src/auto-edit/observation.test.mjs`（用临时项目 fixture 构造：时间线 35 clip = 25 视频 + 9 VO + 1 bgm，`cards.json` 给 25 视频，9 VO 在 `assets/library.json` 有条目 `source↔path`，`.film/media.json` `files` 同时有旧/新键；另测最小 Wingman 形状）：VO clip 解析出 `sourcePath/provenance:{duration:'media'|'library-alias'}` 且 `resolved:true`；去掉映射时 unresolved 且 `reason` 指明尝试过的路径；同名 basename 不同目录不互相命中；路径逃逸/绝对外部路径拒绝；ffprobe 注入（fake runner）成功时 `provenance.duration:'ffprobe'`，超时/失败保持 unresolved 且不编造 duration；`film.clipCount === coverage.clips.total === resolved + unresolved`，各 track `counts.clips` 之和等于 total，音频轨含 sound clips 且每项有 `muted/audible/stream/resolved`；同一 unresolved item 明细只出现一次。
  - `observation.mjs`：`projectFacts` 读 `.film/media.json`（`files` 映射）与 `assets/library.json`（`openfilm.library/1` `entries[].path/source`）；抽 `resolveSourcePath(root, facts, ref)` 实现 §5.5 顺序并在命中处填 `provenance`；`buildModel` 对缺 duration 的已定位文件注入 `probeMedia(abs, {timeout})`（可注入 runner；默认 `ffprobe -v error -show_entries format=duration:stream=codec_type,... -of json`，5s 超时）；模型保留 `track.kind/stream/muted/audible/resolved`；`readSnapshot` 由同一 model 计算 `film.clipCount` 与 `coverage.clips`；unresolved 去重与 warning 摘要。
  - `observe-cli.mjs`：输出按 §5.5 增字段（`sourcePath/provenance/counts/tracks[].clips`），旧字段保留；`summary` 行数同步。
  - 验证：`node --test src/auto-edit/observation.test.mjs src/auto-edit/observe-cli.test.mjs`；可选真 fixture：设 `OPENFILM_WINGMAN_FIXTURE=D:\tmp\wingman-autoedit` 跑只读 observe（不改原目录）。

- [x] **T8 sample：单次解码取 PTS、静音过滤、mix gap**（`src/auto-edit/observation.mjs`、`src/auto-edit/observe-cli.mjs`）
  - 先写测试 `src/auto-edit/observation.test.mjs`、`src/auto-edit/observe-cli.test.mjs`（注入 fake ffmpeg/ffprobe runner，捕获 argv 与 stderr）：视频采样只调一次 `ffmpeg`，参数含 `-frames:v 1` 与 `-vf ...showinfo...`，stderr 带 `pts_time:3.504` 时 item 的 `decodedPts===3.504`、`precision==='decoded-pts'`、`actualTimelineTime` 按 clip 起点与 speed 计算；showinfo 无 PTS 时 `decodedPts:null`、`precision:'frame-estimate'`（有 fps）或 `'seek-estimate'`，永不标 `decoded-pts`；fade/scale 宽度参数仍写入 `-vf`；`output.sha256` 与写出 PNG 一致；旧别名 `requestedTime/actualTime` 与 `requestedTimelineTime/actualTimelineTime` 同值。
  - 再写音频测试：默认跳过 `clip.muted:true`、track `muted`/`hidden`、`audible:false`、`disabled`、无自有音轨的 clip，`skipped` 有计数；`--include-muted` 才导出并标 `muted:true,audible:false,reason`；无 mix 产物时 `gaps` 含 `{code:'mix-unavailable'}` 且 `items` 无 `kind:'mix'` 占位；有注入 mix 渲染时才有 `kind:'mix'` item。
  - `observation.mjs`：删除 `probePts` 作为帧时间来源；`sample` 的 `runVideo` 改为上述单命令，解析 showinfo（正则匹配 `pts_time:\s*(-?[0-9.]+)`，取最后一帧）；item 字段按 §5.6 重排，旧字段作别名一版；`sample` 选项加 `includeMuted`；`overall` 仅在全部 item `decoded-pts` 且无 gap 时为 `exact`（保留旧枚举兼容映射并在测试锁定）。
  - `observe-cli.mjs`：`sample` 增加 `--include-muted`，help 与 registry 描述同步；文本输出按新字段。
  - 验证：`node --test src/auto-edit/observation.test.mjs src/auto-edit/observe-cli.test.mjs`。

- [x] **T9 preview effective capability 与 cache key**（`src/auto-edit/preview.mjs`）
  - 先写测试 `src/auto-edit/preview.test.mjs`：无 renderer → `status` 非 exact、`capabilityOverall` 非 exact（`partial`/`unavailable`）、`files:[]`、`reasons` 含 `renderer-unavailable`/`render-unavailable`、`nextActions` 含 `provide-renderer` 与 `inspect-structural-diff`；注入成功 renderer 返回文件 → `capabilityOverall:'exact'` 且 `files` 每项带 `sha256`、`renderer:{id,version,executed:true}`；renderer 报错/返回空文件/文件缺 hash/目标 hash 与请求候选不符/实际窗口不符 → `capabilityOverall` 降级且 `reasons` 有对应 `dimension`；`depsStatus!=='complete'` 不 exact；`previewKey` 在 renderer id/version、candidateHash、depsHash、contentRev 变化时不同；缓存命中时若 renderer 元数据不符不返回旧产物。
  - `preview.mjs`：`previewTarget` 在渲染后计算 `effective`（§5.7 条件）；`result.json`/返回对象加 `renderer`、`outputs:{files,hashes,verified}`、`effectiveCapability`（或直接作为 `capabilityOverall`）；`files:[]` → `files:[]` 时 `status:'unavailable'` 或 `'partial'`（测试锁定：`files:[]` 且无 renderer → `unavailable`，有 renderer 但无文件 → `partial`）；`render-unavailable` 进 `reasons`；`previewKey` 参数补 `renderer` 实际值、`candidateHash`、`baseHash`、`contentRev`、`window`、`includeMuted`；`previewCandidate` 传候选 hash 与 `contentRev`。
  - `studio/server/auto-edit.mjs` 的 candidate-preview 路由若调用 `previewTarget`，只透传新字段不重算（回归测试）。
  - 验证：`node --test src/auto-edit/preview.test.mjs studio/server/auto-edit.test.mjs`。

### 1.3 P1：CLI ↔ Studio 宿主闭环

- [x] **T10 Studio `edit/apply` 与 `edit/undo` 路由**（`studio/server/auto-edit.mjs`）
  - 先写测试 `studio/server/auto-edit.test.mjs`（复用现有 startStudio/HTTP 测试夹具）：无 key 调 `POST /api/projects/{id}/auto-edit/edit/apply` → 401，`error.code==='unauthenticated'` 且 film 字节不变；agent key 且未开 autopilot/策略拒绝 → 403 `authorization-required`；person key 首次 dry-run/apply 无 confirm → 200/`needs-confirm`（按现有 HTTP envelope 与 `httpStatusForError` 约定，测试锁定）带 token 与 summary；带匹配 token 的 apply 成功后 film 变更、`ops.jsonl` 恰一条新事件、receipt 中 `opId` 一致；同 `opId` 重放返回原 receipt 且不重复记账；错误 `baseHash` → 409 `base-stale` 退出码 3；`edit/undo` 同套：无 auth 401、person confirm、成功 undo、同字段并发 `undo-blocked` 409/422 按 `STATUS_*` 约束、撤销未授权 agent 未开 autopilot 403；`/api/projects/{id}/auto-edit/edit/apply` 对非 loopback Host 头的处理沿用现有 server 行为（测试记现状）。
  - `studio/server/auto-edit.mjs`：`matchAutoEditRoute` 加 `edit/apply`、`edit/undo`（POST）；handler 复用 `hostContext`/`requireDelegated`/`commitGrant`/`actorOf`，调 `plugins/edit/apply.mjs` 的 `runOpsWrite`/`runUndo`（导出或从现有模块引入）并传 `io:{authorize: host.authorize}`、`requireHost:true`、`actor`、`policyRev`、`dryRun`；dry-run 的授权预览由 `host.authorize` 返回 `{decision:'needs-confirm', token,...}` 不抛错；错误映射沿用 `httpStatusForError`/`errorResponse`，在 error 载荷保留 `exitCode/details`；`ALLOWED_METHODS` 同步。
  - 验证：`node --test studio/server/auto-edit.test.mjs`。

- [x] **T11 CLI host client 与 gate 接入**（新 `src/auto-edit/host-client.mjs`、`plugins/edit/gate.mjs`、`src/auto-edit/edit-cli.mjs`、`src/auto-edit/trial-cli.mjs`、`src/auto-edit/review.mjs`）
  - 先写测试 `src/auto-edit/host-client.test.mjs`（新，用 node:http 起最小假 Studio 或 `startStudio` 临时端口）：`discoverHost` 读临时 `OPENFILM_HOME/run.json` + health home 匹配返回 origin/identity；`run.json` 缺失时回退 `127.0.0.1:${OPENFILM_STUDIO_PORT}` 且 health home 不符即 `host-unavailable`（`details.reason:'home-mismatch'`）；`run.json` origin 非 loopback（如 `http://192.168.1.5:4747`）被拒 `non-loopback`；health 502/超时 `timeout`；key 不在 URL、错误消息、warnings、nextActions 中出现（用哨兵 key 字符串断言整个响应与 stderr 不含它）；401 → `host-auth-failed` 退出码 4；403 → `authorization-required` 退出码 4；409 `base-stale` → 退出码 3；`needs-confirm` → 退出码 4 并带 token/summary；同 op-id 网络重试只发同一 opId（假服务器计数）；`GET /api/projects` 用 realpath 匹配 projectId，不匹配 `host-project-mismatch` 退出码 4；身份选择：`OPENFILM_AGENT` 设/不设、run.json `keyKind:'agent'` 时用 agent key，`~/.openfilm/key` 时用 person key。
  - `host-client.mjs`：实现 `discoverHost()`（依赖 `studio/server/projects.mjs` `studioHome()/studioKey()/agentKeyOf()` 与 `studio/client.mjs` 的 `running()` 语义，可注入 `fetchImpl`/`home`/`env` 便于测试）、`resolveProjectId(host, projectRoot)`（realpath 相等匹配）、`createHostClient({projectRoot, env, fetchImpl, now})` 返回 `{host, identity, authorize(request), request(route, body), report()}`；`authorize` 实现 gate 的 hostFn 契约：按 `request.action` 映射路由与 body，`edit.apply`→`edit/apply`（`dryRun` 时带 `dryRun:true`）、`edit.undo`/`trial.undo`→`edit/undo`、`trial.commit`→`task-commit`、`task.review`→`task-reviews`、`task.deliver`→`task-deliver`、`task.amend/cancel/resume`→对应既有路由、`operation.undo`→`operation-undo`；把 HTTP 响应/错误转成 `{verdict,...}` 由 `interpretVerdict` 消费或抛映射后的 `AutoEditError`。超时（默认 15s，可配）抛 `host-unavailable` retryable 并提示“同 op-id 重试返回原 receipt”。
  - `gate.mjs`：`resolveHost(io)` 若 `io.authorize`/`io.host` 存在保持原样；新增 `defaultHostFor(io)` 不改变纯函数默认；`hostUnavailable()` 的 `nextActions` 增加 `start-studio`、`run-auto-edit-doctor`、`use-offline-candidate`（T13 后接 registry）。`edit-cli.mjs`/`trial-cli.mjs`/`review.mjs` 在构造 `io` 时，对需要宿主的写动作在未注入 `authorize` 时用 `createHostClient` 的 `authorize`；只读/离线动作不构造 host client（避免无谓 health 请求）。`edit gate` 报告 `host:{available,identity,projectBound}` 用 `discoverHost().report()`（只读、无写）。
  - 验证：`node --test src/auto-edit/host-client.test.mjs src/auto-edit/edit-cli.test.mjs src/auto-edit/trial-cli.test.mjs src/auto-edit/review.test.mjs`。

- [x] **T12 `openfilm auto-edit doctor` 与 bin 路由**（新 `src/auto-edit/doctor-cli.mjs`、`src/auto-edit/cli.mjs`、`bin/openfilm.mjs`）
  - 先写测试 `src/auto-edit/doctor-cli.test.mjs`（新）：无 `film.html` 的路径 → `invalid-arguments`/`project-not-found` 退出码 2；无 host 的临时项目 → `status:'partial'` 退出码 0，`data.project.filmHash/contentRev` 正确、`data.host.available:false`、`data.host.error.details.reason:'no-host'`、`capabilities` 中 `edit.apply` 不可用且 `nextActions` 含 `start-studio`/`run-auto-edit-doctor`/`use-offline-candidate`；假 Studio 在线（person/agent）→ `host.available:true`、`identity` 对应、`binding.projectId` 匹配、`edit.apply` 可用；项目不在 Studio 列表 → `binding.projectId:null` 且 `nextActions` 含 `open-project-in-studio`；整个调用前后项目目录与 `run.json` 字节不变（只读断言）；哨兵 key 不出现在 stdout/JSON 中。
  - `doctor-cli.mjs`：解析 `--project <path>`（必填）、`--json`、`--help`；用 `discoverHost()`/`resolveProjectId()`（注入可替换以测试）+ `observation` 读取 film hash/contentRev + `dependencySummary`；输出 `openfilm.cli-result/2`（T13 接入前先用统一 `result.mjs`，T13 合并时改为直接调用），`data` 字段按 SPEC-032 §5.2；能力清单来自 `command-registry`（T13）或临时常量，T13 后切 registry；不写 `run.json`/工程。
  - `bin/openfilm.mjs`：在固定选项解析器之前加 `else if (RAW[0] === 'auto-edit') { await autoEditCli('auto-edit', RAW.slice(1), {cwd, out: console.log, err: console.error}) }`（`cli.mjs` 的 `LOADERS` 加 `'auto-edit': './doctor-cli.mjs'`，`AUTO_EDIT_HELP` 加对应行）；USAGE 增 `openfilm auto-edit doctor --project <path> [--json]`；`--json` 时跳过 `updateNotice` 网络检查。现有顶层 `doctor` 分派不动。
  - 验证：`node --test src/auto-edit/doctor-cli.test.mjs src/auto-edit/observe-cli.test.mjs`；手工冒烟 `node bin/openfilm.mjs auto-edit doctor --project <tmp> --json` 单行输出。

### 1.4 P1：Agent 命令协议与幂等

- [x] **T13 command registry、`openfilm.cli-result/2` 与错误 actions**（新 `src/auto-edit/command-registry.mjs`、`src/auto-edit/core.mjs`）
  - 先写测试 `src/auto-edit/core.test.mjs`、新 `src/auto-edit/command-registry.test.mjs`：`cliResult({command,status,data,warnings,nextActions})` 产出 `{schema:'openfilm.cli-result/2',command,ok,status,data,warnings,nextActions}`，`ok === (status !== 'error')`；`cliError({command,error})` 的 `status:'error'`、`error.exitCode` 来自 `AutoEditError.exitCode`、`error.details` 来自 `e.data`（有则带）、`nextActions` 按 `ERROR_ACTIONS[code]` 自动填充且非空；未知 code 回退 `inspect-error`/`report-issue` 并带原始 code；`ACTIONS` 每个条目有 `summary` 与 `command`/`studio` 至少其一；`ERROR_ACTIONS` 引用的 id 全在 `ACTIONS`；registry 每族有 `family/summary/sideEffects/requires/subcommands[]`，每个子命令 `usage/examples[]` 可被对应 parser 解析（T14 实现 parser 接入后启用全量断言）；`ACTIONS` 覆盖 `host-unavailable`（`start-studio`/`run-auto-edit-doctor`/`use-offline-candidate`）、`base-stale`（`observe-project`/`refresh-candidate`）、`baseline-required`（`bind-file-baseline`）、`needs-confirm`（`confirm-with-token`）、`authorization-required`（`request-studio-approval`）、`preserve-hit`（`revise-candidate`/`amend-task-requirement`）、`undo-blocked`（`inspect-conflict`/`new-edit`）、`cursor-stale`（`reopen-first-page`）、`clip-unresolved`（`repair-source-path`/`reselect-media`）、`renderer-unavailable`（`provide-renderer`/`inspect-structural-diff`）、`needs-budget`/`over-budget`（`reduce-fields-or-raise-budget`）等。
  - `core.mjs`：保留旧 `envelope`/`errorEnvelope` 供 Studio HTTP 与内部使用；新增 `CLI_RESULT_SCHEMA`、`cliResult`、`cliError`；`AutoEditError.toJSON()` 增加 `exitCode` 与 `details`（来自 `e.data`）——确认现有 `core.test.mjs` 断言同步更新；`nextActionsFor(code, ctx)` 查询 registry。
  - `command-registry.mjs`：导出 `FAMILIES`、`ACTIONS`、`ERROR_ACTIONS`、`renderHelp(family, {sub})`、`sideEffectsOf(family, sub)`、`examplesOf(family, sub)`、`parseTargetOf(command)`；内容涵盖 `observe/context/task/edit/trial/plan/review/experience/auto-edit doctor` 全部子命令（含 task review run/assess/status、task deliver、task bind-file、trial list/refresh/new-revision、edit apply/diff/gate/log/undo 等），每项写明副作用与 host/renderer 需求。
  - 验证：`node --test src/auto-edit/core.test.mjs src/auto-edit/command-registry.test.mjs`。

- [x] **T14 CLI 全族迁移到 `cli-result/2`、registry help 与 parser smoke**（`src/auto-edit/cli.mjs`、`observe-cli.mjs`、`context-cli.mjs`、`context.mjs` 内嵌输出、`task-cli.mjs`、`review.mjs`、`edit-cli.mjs`、`trial-cli.mjs`、`experience-cli.mjs`、`bin/openfilm.mjs`、`skills/openfilm/`、`docs/superpowers/specs/2026-12-16-autonomous-editing-detailed-design.zh-CN.md` 的示例段）
  - 先写/改测试：各族 `*-cli.test.mjs` 断言 `schema==='openfilm.cli-result/2'`、顶层只有固定键、原 data 字段在 `data` 下且 `data.familySchema` 保留原族 schema、`status` 仅 `ok|partial|error`、错误 `error.exitCode` 等于退出码、错误 `nextActions` 非空且 id 全在 `ACTIONS`；`--json` 模式 stdout 恰一行 JSON（用 spawn CLI 或 io 捕获 stdout 断言无 update 文本/help 文本混入）；`--help` 为文本且由 registry 渲染（与 `renderHelp` 输出相等）；registry 每个示例喂给对应 parser（`parseArgs` 或导出 `parseArgs` 的解析函数）不报未知选项/缺参数；`--task` 写法出现在 `edit`/`trial`/`task review`/`task deliver` help。
  - 统一做法：各 CLI 模块的 `envelope({schema: <family>, ...})` 改为 `cliResult({command, status, data: {...原data, familySchema:<family>}, warnings, nextActions})`；`errorEnvelope` 改为 `cliError({command, error, nextActions})`；`cli.mjs` 顶层捕获同样输出 `cli-result/2`。`context.mjs` 项目查询/材料查询的结果对象作为 `data`（保留 `schema:'openfilm.context/1'` 在 `data.familySchema`）。
  - help：删除各 `*-HELP` 手写常量，改由 `renderHelp('<family>')` 生成（`edit-cli`、`trial-cli`、`task-cli`、`review`、`observe`、`context`、`experience`、`cli.mjs` 顶层）；`plan --help` 不再递归调自身进程；`bin/openfilm.mjs` USAGE 由 registry 生成或与 registry 测试对齐（测试断言 USAGE 各行是 registry usage 的子集）。
  - `bin/openfilm.mjs`：`--json` 时跳过 `updateNotice`；banner/keptNote/进度继续走 `console.error`；`doctor` 分派保持原样。
  - 文档：用 `grep -n "task review\|task deliver\|--task-id\|cli-result\|openfilm\.auto-edit/1" skills/openfilm docs/superpowers/specs/2026-12-16-autonomous-editing-detailed-design.zh-CN.md` 找出示例并改为 registry 文法（`--task`、`trial list`、`openfilm.cli-result/2` 读取 `data`）；不改 SPEC-032 已定的契约。
  - 验证：`node --test src/auto-edit/*-cli.test.mjs src/auto-edit/review.test.mjs src/auto-edit/experience-cli.test.mjs`；`node scripts/check-docs.mjs`（工作树内 `pnpm check:docs`）覆盖文档链接。

- [x] **T15 refresh 幂等与 `trial list` 可选参数**（`src/auto-edit/trials.mjs`、`src/auto-edit/trial-cli.mjs`）
  - 先写测试 `src/auto-edit/trials.test.mjs`/`trial-cli.test.mjs`：连续两次 `refreshCandidate(root, id)` 对同一 stale 候选得到同一新候选 ID，第二次 `replayed:true` 且候选目录/文件 mtime 与内容不变、`parentCandidateId` 链不加深；已有 `proposed` 候选且 base/deps/taskRev 未变时 `refresh` 返回自身 `replayed:true`；改 film 语义、deps、taskRev 或 rendererRev 任一后 ID 变化且新候选 `parentCandidateId` 指向旧候选、旧候选保留；`--new-revision --reason` 必须带非空 reason（缺 → 退出码 2），首次新 ID 与默认刷新不同、再次带同 reason 得到同 revision（幂等）、不同 reason 得新 revision 且 revision 递增；`committing` → `reconcile-required`；`committed/discarded` 原错误；`trial list` 无参数返回项目内全部 trials 的候选（每项带 `trialId`），给 `<trialId>` 只列该 trial，`--task-id` 过滤仍生效；列表 JSON 在 `data` 下。
  - `trials.mjs`：`refreshCandidate` 按 SPEC-032 §5.4 实现 `refreshIdFor(...)`（`c_` + sha256(canonicalJson({kind:'refresh', parentCandidateId, taskId, trialId, ops, baseHash:currentRaw, baseContentHash, depsHash, taskRev, rendererRev, intent, reason?, revision?})).slice(0,12)`）；已存在同 ID 候选：`requestHash` 相同返回该候选 `replayed:true`；不同 `candidate-id-collision`；`proposed` 且未变直接返回；`--new-revision` 计算该 parent 下已有 revision 数 + 1；写候选时记录 `refreshReason`、`rendererRev`（如有）、`baseContentHash`；`listTrialCandidates(root, trialId|null, {taskId})` 支持 `null` 时遍历 trial 索引。
  - `trial-cli.mjs`：`list` 的 `opts._` 允许 0 或 1；`refresh` 增加 `--new-revision` 与 `--reason`；help/registry 同步。
  - 验证：`node --test src/auto-edit/trials.test.mjs src/auto-edit/trial-cli.test.mjs`。

- [x] **T16 context cursor/budget/fields 与 task seq 单调**（`src/auto-edit/context.mjs`、`src/auto-edit/context-cli.mjs`、`src/auto-edit/tasks.mjs`）
  - 先写测试 `src/auto-edit/context.test.mjs`/`context-cli.test.mjs`/`tasks.test.mjs`：无变化时 `--since <cursor>` 返回 `changes:[]`、`changes.source:'none'`（有 keptNote 时 `'human'`），输出无 `[unknown]` 行；变化时 item 仅在字段不同处产生；cursor 绑定 `filterHash`（含 `fields`、selection、view、stateKey），`--fields` 变化导致旧 cursor reset/stale；预算截断（小 `--budget`）时若仍有未输出材料且已包含 >0，返回 `truncated:true, resumable:true, page.nextCursor` 非空，把该 cursor 传给下一次调用得到后续材料且 offset 推进、最终 `complete:true`；单条超预算场景 `resumable:false, page.nextCursor:null` 且 `nextActions` 含 `reduce-fields-or-raise-budget`；`budget` 输出 `{bytes, unit:'utf8-bytes', used}`；`--fields clipCount,tracks` 只返回这些键（不返回未请求 clips/materials），`queriedFields` 与实际键排序相等；非法字段 `invalid-arguments` 退出码 2 并列出允许值；`tasks.test.mjs`：进度 patch 显式 `seq` 等于当前值或更低被拒（退出码 2 `seq-regression`），省略时 +1；amend/bind/review/deliver 的 `--expected-rev` 过期 `task-stale` 退出码 3；幂等重放（同请求摘要）不重复写、seq 不回退。
  - `context.mjs`：`diffState` 仅在不同处产出 item 且 `source` 由调用方给 `none|human`；`projectContext` 的 `sinceUsed` 分支在无变化时置 `changes:{from,to,source,items:[]}`（删掉无条件 `[unknown]`）；`validateSince` 的 `filterHash` 包含 `fields`/view/selection；新增 `FIELDS.project`/`FIELDS.material` 并导出 `projectProjection(obj, fields)`；`packContext` 截断路径产出 `resumable/page.nextCursor`（或 `resumable:false`）与动作，cursor 用 `encodeCursor` 绑定已输出 offset 与同一 `filterHash/stateKey`；结果加 `budgetUnit:'utf8-bytes'` 字段（保持旧字段名以 `data` 迁移）；材料查询 `page` 按 §5.9 统一。
  - `context-cli.mjs`：`--fields` 按资源传给校验；help 由 registry 渲染并写明字节单位；输出接入 T14 的 `cliResult`。
  - `tasks.mjs`：`mergeProgress` 的 `seq` 规则改为只接受省略（`progress.seq + 1`）或 `patchSeq === progress.seq + 1`；其余显式值抛 `seq-regression` 退出码 2；所有写入口（`amendTask`/`patchProgress`/`resumeTask`/`cancelTask`/`bindFileBaseline`）保持 `taskRev` 递增与 CAS；幂等重放抛/返回原结果不写。
  - 验证：`node --test src/auto-edit/context.test.mjs src/auto-edit/context-cli.test.mjs src/auto-edit/tasks.test.mjs src/auto-edit/task-cli.test.mjs`。

### 1.5 P2：边缘与收尾

- [x] **T17 durability 矩阵与文档收尾**（`src/auto-edit/commit.mjs` tests、`docs/superpowers/README.zh-CN.md`、SPEC-031/SPEC-032 状态）
  - 先写/扩 `src/auto-edit/commit.test.mjs`：`writeAtomic`/ledger 追加在 `fsync:true` 与 best-effort 路径的失败注入（mock fs 失败）下，要么完整落盘要么保持旧文件（无半写）；`commitFilm` 在 `--no-fsync`/best-effort 与强制 fsync 两种模式下 receipt `warnings` 如实标注 `durability:'fsync'|'best-effort'`；reconcile 对缺 durability 字段的旧事件兼容。
  - 文档：若 R-536 完成并合并，把 SPEC-032 frontmatter 的 `status`/`implementation`、`docs/superpowers/README.zh-CN.md` 索引行（状态与关联）与 SPEC-031 示例修订一起更新；运行 `pnpm check:docs`（工作树）与 `node D:/openfilm/scripts/check-docs.mjs`（主 checkout 的 SPEC-032/本计划）。
  - 验证：`node --test src/auto-edit/commit.test.mjs`；`pnpm typecheck`；`pnpm check:docs`。

## 2. 验证命令

在 R-536 工作树根 `D:\openfilm\.worktrees\fix\R-536-autoedit-contract-gaps` 下：

```bash
# 逐任务（在 packages/openfilm 下）
cd packages/openfilm
node --test src/auto-edit/edit-cli.test.mjs src/auto-edit/core.test.mjs src/auto-edit/edits.test.mjs
node --test src/auto-edit/guard.test.mjs src/auto-edit/tasks.test.mjs src/auto-edit/task-cli.test.mjs src/auto-edit/review.test.mjs
node --test src/film-doc.test.mjs src/auto-edit/commit.test.mjs src/auto-edit/trials.test.mjs src/auto-edit/trial-cli.test.mjs
node --test src/auto-edit/observation.test.mjs src/auto-edit/observe-cli.test.mjs src/auto-edit/preview.test.mjs
node --test src/auto-edit/host-client.test.mjs src/auto-edit/doctor-cli.test.mjs src/auto-edit/command-registry.test.mjs
node --test studio/server/auto-edit.test.mjs
node --test src/auto-edit/context.test.mjs src/auto-edit/context-cli.test.mjs src/auto-edit/experience-cli.test.mjs

# P0/P1 全量相关回归（原评审基线 42bf0a9 为 199/199）
node --test src/auto-edit/*.test.mjs studio/server/auto-edit.test.mjs studio/server/server.test.mjs studio/client.test.mjs src/film-doc.test.mjs src/plan.test.mjs src/plugin-commands.test.mjs

# 类型检查与文档检查（工作树根）
cd ../.. && pnpm typecheck && pnpm check:docs
# 主 checkout 同步后复核
node D:/openfilm/scripts/check-docs.mjs
```

手工端到端（SPEC-032 §7.2，Windows，执行后回填结果）：

```text
1. 复制 Wingman 副本到临时目录（不动 D:\tmp\wingman-autoedit 原件），记录 film.html MD5。
2. 无 Studio：openfilm auto-edit doctor --project <copy> --json → partial/exit 0，project.filmHash 正确，host.available=false，nextActions 含 start-studio/diagnose；
   openfilm observe --project <copy> --json → clipCount 闭合（26/35 类计数一致）、VO resolved 或原因明确；
   openfilm edit apply <ops.json> --dry-run --json → 仍按预期校验但不写；真实 apply → host-unavailable，film MD5 不变。
3. 开 Studio（person key）并打开项目：
   doctor → host.available=true、identity=person、binding.projectId 匹配；
   edit apply 无 confirm → needs-confirm/exit 4 带 token；错 token/错 baseHash → 不改片；
   正确 token → 提交一次，ops.jsonl 一条，film 只改目标字段；同 op-id 重放返回原 receipt。
4. undo：无并发还原字节 hash；先手工改同字段再 undo → undo-blocked，保留手工值。
5. 格式保真：手工在 film.html 写 24.200/at="0"，refresh+commit 候选验证未触碰属性逐字不变；语义不变格式刷新 → formatRebase:true。
6. 无 renderer 的 preview → files:[] 且 capabilityOverall 非 exact；接 Studio renderer → exact 且 files 带 sha256/renderer 版本。
7. 记录 doctor/observe/context/sample/preview/edit/undo 的 stdout 行数与 JSON schema。
```

## 3. 非目标

- 不改 Studio UI 页面与桌面壳 IPC 协议（除 `run.json` 既有字段外不新增桌面 → CLI 通道）。
- 不将 CLI `--json` 协议改动推给 Studio HTTP API（HTTP 保持 `openfilm.auto-edit/1`）；`openfilm doctor` 环境体检保持纯文本；`plan`/`review` 顶层渲染命令保持原语义。
- 不引入 tokenizer 计数、不实现跨项目经验（R-535）、不自动修复/迁移旧工程清单、不增加媒体格式支持。
- 不重写 op ledger/receipt 历史格式；旧事件字段缺失按兼容读取处理，不迁移旧文件。
- 不在本计划内做 Windows 打包/发布（合并后另走 release 流程）。
