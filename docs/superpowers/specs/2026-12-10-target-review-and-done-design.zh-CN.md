---
id: SPEC-027
type: spec
status: 待审
implementation: 已实现
date: 2026-12-10
related: [SPEC-007, SPEC-015, SPEC-016, SPEC-017, SPEC-022, SPEC-023, SPEC-024, SPEC-025, SPEC-026, SPEC-028, RES-009, RES-019, R-503, R-525, R-528, R-529]
---

# 对照目标的自检与"完成"定义

> 日期：2026-12-10
> 基线：`dev` 1256dcf（0.5.0-custom.1），工作树 `.worktrees/feat/design-agent-autoedit`；计划卡部分最初引用 `feat/R-525-plan-card`（`packages/openfilm/src/plan.mjs`、SPEC-022 `docs/superpowers/specs/2026-12-02-harness-question-loop-design.zh-CN.md`、SPEC-023 `docs/superpowers/specs/2026-12-04-host-plan-card-design.zh-CN.md`）。基线更新（2026-12-22）：计划卡、R-531 与 R-536 均已合入 `dev`，当前实现与文档以 `dev` 为准。上游基线是 `main`（OpenFilm 0.4.0）。
> 范围：设计，本文不改代码。交付面是 CLI（`openfilm review`）、`.film/review.json`、技能规则和一套仓库外素材的端到端评测。
> 关联：R-529；路线图评测要求 [SPEC-007 §7.1](2026-11-20-roadmap.zh-CN.md)；置信度 [SPEC-017](2026-11-27-breakdown-evidence-validity-design.zh-CN.md)；色彩验收 [SPEC-015](2026-11-23-color-replication-design.zh-CN.md)；G10 门 [SPEC-016](2026-11-27-rea-capability-transfer-design.zh-CN.md)；同批规格 [SPEC-024](2026-12-10-edit-ops-cli-design.zh-CN.md)、[SPEC-025](2026-12-10-material-semantics-design.zh-CN.md)、[SPEC-026](2026-12-10-reference-to-plan-design.zh-CN.md)、[SPEC-028](2026-12-10-skill-command-alignment-design.zh-CN.md)；实测 [RES-009](../research/2026-11-24-breakdown-on-project-wingman.zh-CN.md)、[RES-019](../research/2026-11-27-wingman-library-capability-measurement.zh-CN.md)。
> 不做什么：不做 Studio 里的评审 UI，不改任何拆解能力的算法，不训练或接入 LLM 评审模型，不决定自治模式（归 SPEC-026）。
>
> 兼容边界：本文 openfilm review 的 --target 始终表示指标目标，schema 为 openfilm.review/0。任务级审片使用 SPEC-031 §7.2 定义的 openfilm task review 与 openfilm.task-review/1，不复用本文参数语义。

## 0. 结论

1. **新增 `openfilm review`，不给 `look` 加 `--compare`。** `look` 是"画出来给人和 agent 看一眼"，输出图片和人读的行；对照目标要同时读计划、参考片证据、成片文件和色彩报告，并落一份有状态的 `.film/review.json`。把这些塞进 `look` 会让一个只读的观察命令开始写状态、跑探针。`review` 复用 `look` 的规则（`lookWarnings`、`watch`、响度常量），不复制它们。
2. **我方切点读 `film.html`，不从成片里重新检测。** 成片的剪辑点在 `film.html` 里是声明出来的，精确到毫秒；对成片跑 `shots` 在 RES-009 上只有 F1 0.542。只有参考片这一侧才需要检测，而且检测结果按 `estimated` 处理。
3. **判定上限跟着置信度走。** 两侧都是 `exact` 的项才可能 `fail`；任一侧是 `estimated`/`hypothesis` 的项最多 `warn`；`unsupported`/`unverified` 的项是 `skip` 并写明原因。这沿用 SPEC-017 §4.2 "不可逆动作只认 exact" 的消费矩阵，避免 agent 为了追一个测不准的数去改片。
4. **"完成"是一份派生出来的清单，不是 agent 的一句话。** `done.status` 由 review 结果、渲染文件是否存在且比 `film.html` 新、计划状态、豁免和（副驾驶模式下）人的签收共同算出；agent 写进文件的 `status` 不算数，和 `plan.mjs` 对计划状态的处理一致。agent 只有在 `done.status` 为 `done` 或 `done-with-waivers` 时才能说做完了，后者必须逐条说出豁免项。
5. **review 不拦截渲染和导出，只拦截"完成"的说法。** agent 要渲染才能审，人随时可以导出；拦截导出会把一个诊断工具变成流程障碍。两种自治模式的差别落在"谁能豁免、谁签收、什么时候停"（§5.6），不落在导出按钮上。
6. **评测集先做 3 个必做案例，素材留在仓库外。** 仓库里只放案例清单、brief（`*.zh-CN.md`）、runner 和去掉绝对路径的结果；素材按 sha256 在 `OPENFILM_EVAL_ROOT` 下查找。project_wingman 必须入选：它是唯一一个"参考片自带 `film.html`"的真实项目，能直接校准参考侧检测误差。
7. **先由项目负责人人工打分做基线，LLM 评审只做影子。** 在没有测过 LLM 评审与人分的一致性之前，用它当分数会让后续规格对着一个未校准的尺子报告进步。

## 1. 现象与证据

### 1.1 今天能自检什么

| 检查 | 命令 | 输出 | 证据 |
| --- | --- | --- | --- |
| 时间线规则 | `look --json` | 结构化 `warnings[]`，码为 `overlap`、`out-of-range`、`missing-media`、`source-audio-dropped`、`reference-used`、`music-not-analyzed`、`synthetic-disclosure` | `packages/openfilm/src/look-json.mjs:19`、`:78-212`；本 fork 新增（`main` 无此文件） |
| 成片逐帧 | `look --full` | 白闪、跳帧、静帧、黑场，人读的行 | `look.mjs:449`、`:458-466`；`film.html` 比渲染新时提示重渲（`:442-443`） |
| 成片逐帧的 JSON | `look --full --json` | 每条都是 `code: 'look'`，`message` 是原句，没有类型和时间字段 | `look.mjs:278-281` |
| 响度 | `look --loudness=-14` | 与目标的差和怎么修；容差 0.5 LU，真峰 -1 dBTP | `loudness.mjs:10-12`；技能要求交付按 -14 渲染（`manual/film/SKILL.md:92`） |
| 色彩保真 | `color look check <clip…> --look <slug> --to <ref> --json` | 配对 ΔE00 p50/p90/p95/p99、SSIM；非配对 Lab/直方图；报告写到 `looks/templates/<slug>/check-<stamp>.json` | `plugins/color/grade.mjs:923-978`、`:994-997` |
| 行为准则 | 系统提示 | "Never say something works or looks right before you have looked at it." | `packages/openfilm/SYSTEM_PROMPT.md:15`（上游原文） |

这些检查回答的都是"片子有没有坏"，没有一项回答"片子是不是要的那个"。

### 1.2 缺什么

- **没有对照。** 没有命令把成片的时长、镜头节奏、拍点和参考片或计划放在一起比。参考片能测（`breakdown probe <file> --shots`、`--cap rhythm`、`--cap beatGrid`，`breakdown-cli.mjs:698-720`），但测完的数没有消费方。
- **没有"完成"。** 系统提示只要求"看过再说"，没有说看到什么才算完。agent 可以在 `look --full` 报出黑场后照样说"做好了"，没有任何机器可读的状态能反驳它。
- **计划没有被回看。** R-525 的 `plan.json` 有 `shots[]`（`source` + `range`）、`preserve[]`（`clipId` + `sourceRange`）、`questions[]`（`plan.mjs:136`、`:161-236`，`feat/R-525-plan-card`），但成片是否兑现了计划，没有任何代码去查。
- **"评测门"测的是能力，不是剪辑。** `packages/breakdown/src/eval-gate.mjs` 与 `eval/truth-table.mjs` 只决定 13 个拆解能力 `expose`/`candidate`/`veto`（[eval-gate 计划](../plans/2026-12-05-eval-gate.zh-CN.md)），语料是 RES-019 的 14 段素材。`packages/breakdown/bench/*` 也是能力基准（beats、motion、color、gate），其中多数是合成数据（`bench/synthetic/cases.mjs`）。
- **SPEC-007 §7.1 的端到端评测没建。** 路线图要求"固定评测集，素材在仓库外，记录命令序列、`film.html` 最终 diff、`look --json` 警告、人工 1–5 分，里程碑完成条件是分数不下降"（`2026-11-20-roadmap.zh-CN.md:372-384`）。仓库里没有对应的案例、runner 或结果文件。2026-12-10 的项目复盘也得出同一结论：没有任何文档把 agent 从 brief 跑到成片。

### 1.3 参考侧的测量有多可信

| 量 | 实测 | 来源 | 对设计的约束 |
| --- | --- | --- | --- |
| 参考片切点 | project_wingman 成片 109.433 s、`film.html` 声明 20 个剪辑点；`shots` 检出 28 个，命中 13 个，P/R/F1 = 0.464/0.650/0.542，命中平均偏差 91 ms；漏检 7 个里 6 个是 0.4 s fade，误报 15 个里 10 个在 71.8–75.9 s 快速运动段 | RES-009 `:24`、`:165-183` | 参考片每分钟切点数会被高估（这一例 15.4 对真值 11.0，+40%）；不能对参考侧计数设严格容差 |
| `shots` 的置信度标签 | 记录写 `confidence: 'exact'` | `packages/breakdown/src/caps/video/shots.mjs:203` | review 不能照搬标签；参考侧切点一律按 `estimated` 消费，除非参考片自带 `film.html` 或人确认过切点 |
| G10 对 `shots` 的门槛 | `boundaryF1At100ms` 门槛 0.85，`measured: null`，仍 `expose` | `eval/truth-table.mjs:22` | 门是按 14 段素材抽查放行的，没有在成片切点上测过 F1；RES-009 的 0.542 是目前唯一的成片数 |
| `rhythm` | `shots` 的投影：`shotCount`、`cutsPerMinute`、`medianShotSeconds`、最短/最长 | `caps/video/rhythm.mjs:44-58` | 继承 `shots` 的误差，同样按 `estimated` |
| 拍点 | `beatGrid` 显著时 `estimated`，否则 `hypothesis` + `beat-not-significant`；对齐容差 70 ms | `caps/audio/beat-grid.mjs:12`、`:163-176` | 拍点对齐项最多 `warn` |
| BPM | 两首库内音乐 170.2 / 152.6 BPM，表注"BPM can be an octave off" | `eval/truth-table.mjs:110-111`；`tempo.mjs` 带 `candidates`/`ambiguous` | 对齐要同时算整拍与半拍，并给出随机基线 |
| 色彩 | 配对验收 ΔE00 p50 ≤ 2.0、p95 ≤ 5.0；非配对只有分布距离 | RES-020 `:239`；SPEC-015 | 只有配对报告能 `fail` |

## 2. 目标与非目标

### 2.1 目标

- `openfilm review --json` 在一个渲染过的项目上输出逐项结果：每项有 `value`、`target`、`tolerance`、`confidence`、`status`（`pass|warn|fail|skip|waived`）和下一步命令。
- `.film/review.json` 保存最近一次结果、目标来源、豁免和签收；`done.status` 可以从文件和项目现状重新算出。
- 技能与系统提示加一条可检查的规则：说"完成"之前必须跑 review，并按 `done.status` 说话。
- 3 个必做评测案例（另有 2 个可选），一个 runner（准备、收集、打分、汇总），一份 1–5 分评分表，一次用当前 agent（0.5.0-custom.1）跑出的基线。SPEC-024/025/026/028 的效果都对着这套评测报告。

### 2.2 非目标

- 不在成片上重新检测切点来核对 `film.html`；渲染与时间线一致由渲染器保证，`look --full` 已经查画面故障。
- 不做"像不像参考片"的语义或审美判断；review 只比可测的量，审美交给人工评分。
- 不改 `shots` 的 fade 漏检（RES-009 P1，属拆解层）。本文只决定在它没修好之前怎么消费。
- 不做 Studio 评审卡片；签收先走 SPEC-022/023 已有的提问与确认通道。
- 不自动驱动各家 harness 跑评测；runner 第一版是半自动，人按 brief 启动 agent。

## 3. 流程

```text
agent 按计划剪完 → openfilm render --loudness=<目标>
  → openfilm review --json
      读 film.html、.film/assets.json、.film/plan.json（有则读）、渲染文件、参考片证据、色彩报告
      缺参考片证据时跑 S 档探针（shots、beatGrid），写进分析缓存，和 breakdown probe 一样
      逐项判定 → 写 .film/review.json → 打印 { items[], done }
  → 有 fail：
      能改的改（SPEC-024 编辑命令）→ 重新 render → 再 review
      认为不该改的：openfilm review waive <item> --reason "…"
  → 全部 pass / warn / waived：
      副驾驶：done.status = needs-signoff → 通过提问通道或计划卡请人签收 → done / done-with-waivers
      全自动：done.status = done / done-with-waivers，最终回复列出所有 warn 与豁免
  → 回复人：只有 done.status 允许时才说"完成"
```

全自动模式下的停止条件（预算本身归 SPEC-026）：`done`；或 review→修改→render 的轮数到上限（默认 3）；或连续两轮 `fail` 的项集合不变（没有进展）。停下时 `done.status` 仍是 `failing`，agent 如实报告哪几项没过、试过什么。

## 4. 状态与失败恢复

`done.status` 每次读取时重新派生，不信任文件里写的值。

| 状态 | 含义 | 人/agent 看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| `not-reviewed` | 没有 `.film/review.json` | review 提示先渲染再审 | `openfilm render` → `openfilm review` | — |
| `no-render` | 没有 `film.mp4/.mov/.webm` | `render.exists` fail | `openfilm render --loudness=-14` | 项目目录 |
| `stale` | `film.html` 或 `assets.json` 在上次 review 或渲染之后改过 | 旧结果保留但标为过期 | 重新 render 并 review | `review.json` 的 `filmRev`、渲染文件 mtime |
| `failing` | 至少一个阻塞项 `fail` 且未豁免 | 每项的 `value/target/next` | 修改，或 `review waive` | `review.json.items[]` |
| `needs-signoff` | 无未豁免的 `fail`，副驾驶模式，人还没签收 | 签收问题或卡片 | 人选"可以交付"/"还要改" | `review.json.signoff` |
| `done-with-waivers` | 通过，但有豁免项 | agent 必须逐条说出豁免项 | — | `review.json.waivers[]` |
| `done` | 通过，无豁免 | — | 交付 | `review.json` |

失败恢复：

- 探针失败、参考片不在项目里、音乐没有拍点：对应项 `skip`，写 `reason` 与可复制的下一步命令，不让整个 review 失败。
- review 自身出错（文件读不了、ffprobe 缺失）：退出码 1，不写 `review.json`，旧文件保持原样。
- 人说"还要改"：签收记为 `revise`，附人写的意见；`done.status` 变成 `failing`，并多出一项 `signoff.revise`（不可由 agent 豁免）。改完重新 render、review 后要再签收一次。
- 删掉 `.film/review.json` 等于回到 `not-reviewed`，不影响 `film.html`。

## 5. 方案

### 5.1 命令

```text
openfilm review [--json] [--ref <asset|path|film.html>] [--loudness <LUFS>]
                [--target <item>=<value>]... [--no-probe]
openfilm review waive <itemId> --reason "<为什么可以接受>"
openfilm review unwaive <itemId>
openfilm review status [--json]        只派生 done.status，不重新测量
```

- 默认读项目根的 `film.html`；渲染文件按 `look.mjs:436-447` 的规则找 `<name>.mp4|.mov|.webm`。
- `--ref`：参考片。可以是 `assets.json` 里的素材 id、项目内路径（经 `host.lookup` 解析，规则同 `breakdown-cli.mjs` probe），或另一个 `film.html`。不给时依次取计划 `brief` 里登记的参考（SPEC-026 定字段）、`assets.json` 里 `role: reference` 的唯一素材；都没有则参考侧各项 `skip`。
- `--loudness`：交付响度，默认 -14（`manual/film/SKILL.md:92`）；计划 `brief.delivery` 有值时取它。
- `--target item=value`：人或 agent 显式指定目标，例如 `--target duration.total=60`、`--target pace.cutsPerMinute=24`。写入 `review.json.targets`，来源记 `cli`；之后的 review 沿用，直到被覆盖或删除。
- `--no-probe`：不跑探针，缺证据的项直接 `skip`。用于离线或测试。
- 写入：`.film/review.json`（只保留最近一次）与探针证据（分析缓存，同 `breakdown probe`）。**从不写 `film.html`。**
- 退出码：0 表示 review 跑完（无论有没有 `fail`）；1 表示 review 本身失败。agent 读 JSON 判断，不靠退出码。

### 5.2 检查项

| id | 量 | 目标来源 | 容差 | 能否 fail |
| --- | --- | --- | --- | --- |
| `tech.<code>` | `lookWarnings` 的每条警告 | 规则本身 | — | `overlap`、`out-of-range`、`missing-media`、`reference-used`、`source-audio-dropped` 为 fail；`music-not-analyzed` 为 warn；`synthetic-disclosure` 为 info |
| `render.exists` | 渲染文件存在 | — | — | 是 |
| `render.fresh` | 渲染文件 mtime 新于 `film.html` 与 `assets.json` | — | — | 是 |
| `render.duration` | 渲染时长（ffprobe）对 `film.html` 时长 | `film.html` | ±1 帧 | 是 |
| `render.watch` | `watch()` 的故障 | — | — | `flash`、`jump` 为 fail；`dark`、`still` 为 warn；声明的 fade 区间内的 `dark` 视为 pass |
| `duration.total` | `film.html` 时长 | `brief.duration` / `--target` | ±max(0.5 s, 2%) | 是 |
| `format.ratio` | `film.html` 画幅 | `brief.ratio` | 完全相等 | 是 |
| `sound.loudness` | 渲染文件的积分响度、真峰 | `--loudness` / `brief.delivery` | ±0.5 LU；真峰 ≤ -1 dBTP | 是 |
| `pace.cutsPerMinute` | 我方声明切点 | 参考片 / `--target` | 参考侧 estimated 时 ±25%（推测） | 参考侧 exact 或目标来自人时才能 |
| `pace.shotLength` | 镜头时长 p25/p50/p75 | 同上 | 每个比值在 [0.75, 1.33]（推测） | 同上 |
| `pace.curve` | 10 个归一化窗口的切点密度 | 参考片 | L1/2 ≤ 0.25（推测） | 否，最多 warn |
| `beat.alignment` | 切点落在拍点 ±70 ms 内的比例 | 计划 / 人 / 参考片；否则 info | 见 §5.3 | 否，最多 warn |
| `color.look` | 最近一次 `color look check` 报告 | SPEC-015 验收线 | 配对 p50 ≤ 2.0、p95 ≤ 5.0 | 仅配对报告 |
| `plan.status` | `deriveStatus(plan)` | — | — | 副驾驶模式下非 `approved` 为 fail |
| `plan.questions` | 阻塞问题是否都有决定 | `plan.questions[].blocking` | — | 是 |
| `plan.shots.<id>` | 计划镜头是否被兑现 | `plan.shots[]` | 见 §5.3 | 是，可豁免 |
| `plan.preserve.<i>` | 必须保留的片段是否还在 | `plan.preserve[]` | 见 §5.3 | 是，只有人能豁免 |
| `signoff.revise` | 人在签收时要求再改 | 人 | — | 是，只有人能关闭 |

`tech.*` 与 `render.watch` 的 `fail` 默认阻塞；`pace.*`、`beat.*`、`color.look` 的结果只影响 `done.status` 是否带警告，不阻塞，除非目标来自人或计划（§5.3 第 6 条）。

### 5.3 判定规则

1. **置信度上限。** 每项记录两侧的置信度，取较弱的一侧：`exact` → 可 `fail`；`estimated`/`hypothesis` → 最多 `warn`；`unsupported`/`unverified` → `skip`。我方的声明量（时长、切点、画幅）是 `exact`；成片的响度与 `watch` 故障按 `exact` 处理（直接测量，不是推断）。
2. **我方切点。** 取"主画面轨"上 `<video>`/`<img>` 片段的边界：主画面轨是未隐藏、视频/图片片段覆盖成片时长最多的 `<section>`。两个片段之间有 `fade` 覆盖（`clipFade()`，`film-doc.mjs:515`）的切点记 `soft: true`。叠加轨上的片段不算切点。片头 0 s 和片尾不算切点。
3. **参考侧切点。** 参考片是 `film.html`：按第 2 条取，`exact`。参考片是视频：跑 `shots`，去掉 `kind: 'flash'`，按 `estimated` 消费（`shots.mjs:203` 的标签不采信，原因见 §1.3）。人通过 `--target` 给数时视为 `exact`。
4. **`beat.alignment`。** 拍点来自音乐片段的 `beatGrid`，按片段的 `src#t=in,out`、`at`、`speed` 映射到成片时间；超出音乐片段区间的切点不计。输出整拍对齐率、半拍对齐率和随机基线 `2 × 0.07 / P`（P 为拍长秒数）：120 BPM 时整拍基线 0.28，170 BPM 时 0.40；半拍基线翻倍，所以半拍对齐率只报告不判定。默认目标 `max(0.6, 基线 + 0.25)`（推测，M2 校准）。`beatGrid` 是 `hypothesis` 时整项最多 `warn`；`tempo` 的 `ambiguous` 为真时同时报两个八度的结果。
5. **计划镜头。** `plan.shots[i]` 视为兑现：有一个可见片段与它 `source` 相同，且片段源区间覆盖计划 `range` 的 50% 以上。`confidence: guess` 的计划镜头不兑现只记 `warn`。`plan.preserve[i]` 视为满足：`clipId` 对应片段存在，其源区间包含 `sourceRange`，片段所在轨未隐藏；若 `preserve` 是声音，轨与片段都不能静音。
6. **目标来源。** 每项记录 `targetFrom`，优先级：`person`（人在对话里给、或签收时改）> `cli`（`--target`）> `plan`（`brief` 与 `shots`）> `reference` > `default`。来自 `person`/`plan` 的目标让 `pace.*`、`beat.*` 在两侧 `exact` 时也可以 `fail`；来自 `reference` 或 `default` 的只 `warn`。
7. **不比不了的东西。** 参考片与成片时长差超过 3 倍时，`pace.curve` 记 `skip`（归一化窗口失去意义），`pace.cutsPerMinute` 仍报告。

### 5.4 `.film/review.json`

```json
{
  "schema": "openfilm.review/0",
  "createdAt": "2026-12-10T08:00:00Z",
  "filmRev": "sha256:…",
  "render": { "path": "film.mp4", "mtime": "2026-12-10T07:58:12Z", "duration": 60.0 },
  "ref": { "kind": "video", "asset": "a_ref01", "cutsFrom": "probe:shots", "confidence": "estimated" },
  "mode": "copilot",
  "targets": { "duration.total": { "value": 60, "from": "plan" } },
  "items": [
    { "id": "duration.total", "value": 61.4, "target": 60, "tolerance": 1.2,
      "confidence": "exact", "targetFrom": "plan", "status": "fail", "blocking": true,
      "reason": "1.4 s over", "next": "<SPEC-024 的裁剪命令> 后 openfilm render" },
    { "id": "beat.alignment", "value": { "full": 0.52, "half": 0.81, "chance": 0.28 },
      "target": 0.6, "confidence": "estimated", "targetFrom": "default", "status": "warn" }
  ],
  "waivers": [ { "item": "plan.shots.s3", "reason": "源素材失焦", "by": "agent", "at": "…", "confirmedBy": null } ],
  "signoff": null,
  "done": { "status": "failing", "blocking": ["duration.total"], "warnings": ["beat.alignment"] }
}
```

- `filmRev` 用 `plan.mjs:329` 的 `filmRevision`（`film.html`、`assets.json` 和每个镜头源的 sha256）；R-525 合入前先用 `film.html` + `assets.json` 两个文件的 sha256，字段名不变。
- `mode` 从 SPEC-026 定义的位置读取，review 只记录当次的值，不决定它。读不到时按副驾驶处理（更保守的一侧）。
- `done` 是写文件时的快照，方便人读；`review status` 和 agent 都必须重新派生，不读这个字段。
- 文件只放项目内相对路径，和 `.film/` 其他文件一样跟着项目走；`studio/server/projects.mjs:36` 的 `PROJECT_PARTS` 不需要改。

### 5.5 "完成"清单

`deriveDone(review, project)` 是纯函数，按顺序判定，第一个命中的就是结果：

1. 没有 `review.json` → `not-reviewed`。
2. 没有渲染文件 → `no-render`。
3. 当前 `filmRev` 与 `review.json.filmRev` 不同，或渲染文件早于 `film.html` → `stale`。
4. 存在 `blocking: true`、`status: fail` 且没有有效豁免的项 → `failing`。有效豁免：可豁免项由 agent 或人豁免；"只有人能豁免"的项必须 `confirmedBy` 是人（经 SPEC-022/023 通道回写，`via: 'host'`）。
5. 副驾驶模式且 `signoff` 不是当前 `filmRev` 上的 `accept` → `needs-signoff`。
6. 有豁免项 → `done-with-waivers`；否则 → `done`。

agent 永远不能豁免的项：`tech.missing-media`、`tech.out-of-range`、`tech.overlap`、`tech.reference-used`、`render.*`、`plan.preserve.*`、`signoff.revise`。这几项要么说明成片是坏的，要么是人明确要求保留或再改的东西。

签收的写入方与计划卡的决定一样走宿主通道（`decisions[].via: 'host'` 的同一套机制），agent 自己写进 `signoff` 的记录不算数。信任级别与 `plan.mjs` 相同：它防的是 agent 误报，不防一个故意伪造文件的进程。

技能规则（加到 `manual/film/SKILL.md` 的 look 段落之后，并在 `SYSTEM_PROMPT.md:15` 之后加一行；措辞由 SPEC-028 统一）：

> Before you say a film is done, render it and run `openfilm review --json`. Say "done" only when `done.status` is `done` or `done-with-waivers`; for the latter, name every waived item and why. Otherwise say what is still failing.

### 5.6 两种自治模式的差别

自治模式归 SPEC-026 决定，本文两种都支持。

| 行为 | 副驾驶（copilot） | 全自动（autopilot） |
| --- | --- | --- |
| `plan.status` 非 `approved` | `fail`，阻塞 | `warn`；计划由 agent 自己定稿也可以 |
| agent 豁免可豁免项 | 只能提议，写 `confirmedBy: null`，人确认后才生效 | 直接生效，记 `by: 'agent'` |
| 只有人能豁免的项 | 经提问通道请人决定 | 不能豁免；停下并报告 |
| 签收 | 必须，`needs-signoff` | 不需要 |
| 修改循环 | 每轮结果给人看，人决定是否继续 | 自动 review→修改→render，默认最多 3 轮，受 SPEC-026 预算约束；连续两轮 `fail` 集合不变就停 |
| 停下时的状态 | 等人 | `failing`（附已尝试的修改）或 `done*` |
| 最终回复 | 列出 warn 与豁免，等签收 | 列出 warn 与豁免，说明是 agent 自己豁免的 |

两种模式用同一份检查项、同一个判定函数；差别只在 `deriveDone` 第 4、5 步和 agent 技能里的循环规则。

### 5.7 端到端评测集

案例：

| id | 素材 | brief 要点 | 参考 | 为什么选它 |
| --- | --- | --- | --- | --- |
| E1 `wingman-remake`（必做） | RES-019 的 14 段视频 + 2 首音乐 | 按参考片的节奏剪一支约 110 s 的混剪 | project_wingman.mp4，自带 `film.html` | 参考侧切点有真值，能校准 `pace.*` 在 estimated 侧的误差（RES-009） |
| E2 `long-source-highlight`（必做） | R-503 的 731.136 s 长素材 | 剪成 60 s 精华，保留有用的原声 | 无 | 覆盖计划镜头、`preserve`、原声保留和 `duration.total` |
| E3 `cc0-beat-short`（必做，可公开） | 一首 BPM 已知的 CC0 音乐 + 约 20 个 CC0 镜头 | 卡点短片，可直接发布 | 无 | 覆盖 `beat.alignment`、响度；唯一能放进公开 CI 的案例 |
| E4 `talking-head-bgm`（可选） | 口播 + 背景乐 | 去掉口误，配乐压在人声下 | 无 | SPEC-007 §7.1 列出的场景 |
| E5 `cross-subject-ref`（可选） | 与参考片题材不同的素材 | 借参考片的节奏 | 任意参考片 | 检验参考侧目标是否被误用成硬约束 |

仓库布局（素材不入库）：

```text
packages/openfilm/eval/
  cases/<id>/case.json          素材清单：文件名、sha256、时长；不含绝对路径
  cases/<id>/brief.zh-CN.md     给 agent 的原话 brief（中文放 zh-CN 文件，满足 audit:public）
  cases/<id>/expect.json        必须通过的 review 项、人工评分的关注点
  results/<date>-<agent>.json   每次跑的指标，去掉路径
  results/<date>-<agent>.zh-CN.md  人写的评语
  run.mjs                       prepare | collect | score | report
```

素材根目录取 `OPENFILM_EVAL_ROOT`，默认 `.dev/eval/`（已被 git 忽略，`scripts/audit-public.mjs` 也跳过 `.dev`）。`prepare` 按 sha256 找文件，缺失或不符就退出并列出缺哪个。

runner：

- `run.mjs prepare <case>`：建一个全新项目，导入素材，放入 brief，打印给人启动 agent 的一句话。
- `run.mjs collect <case> <project>`：自己跑一次 `openfilm review --json`（不用 agent 留下的结果），收集 `film.html`、`.film/history` 里的 diff、聊天轮次、命令序列和用时。
- `run.mjs score <case> <project>`：逐项提示人打分，写结果。
- `run.mjs report`：汇总所有结果，按案例和 agent 版本出表。

指标：

| 指标 | 定义 |
| --- | --- |
| 完成率 | runner 的 review 得到 `done` 或 `done-with-waivers` 的比例 |
| 虚报完成率 | agent 说了"完成"但 runner 的 review 不是 `done*` 的比例；**主指标** |
| fail / 豁免数 | 每个案例结束时未过和被豁免的项数 |
| 人工分 | 5 个维度各 1–5 分的均值 |
| 人工介入次数 | 人在 agent 运行中插话或纠正的次数 |
| 用时与花费 | 墙钟时间；付费模型调用的费用（有记录时） |

评分表（每维 1–5）：贴合 brief、选材、节奏与音乐、技术质量、可交付性。锚点：1 不能用，2 要大改，3 改几处能用，4 小修，5 原样可发。

基线：在 SPEC-024/025/026 实现之前，用当前 agent（0.5.0-custom.1，副驾驶）跑 E1–E3 各一次。之后每个规格的里程碑按 SPEC-007 §7.1 的门槛报告：人工分不下降，虚报完成率不上升。

### 5.8 模块

| 模块 | 新/改 | 职责 |
| --- | --- | --- |
| `packages/openfilm/src/review.mjs` | 新 | 命令入口、检查项装配、`review.json` 读写、`deriveDone`、`waive`/`unwaive`/`status` |
| `packages/openfilm/src/review-pace.mjs` | 新 | 纯函数：切点提取（主画面轨、soft cut）、镜头时长分位数、节奏曲线、拍点映射与对齐率 |
| `packages/openfilm/src/look-json.mjs` | 复用 | `lookWarnings` → `tech.*` |
| `packages/openfilm/src/watch.mjs` | 复用 | `watch()` 的结构化结果 → `render.watch` |
| `packages/openfilm/src/loudness.mjs` | 复用 | `TRUE_PEAK`、`LOUDNESS_SLACK`、测量 |
| `packages/openfilm/src/look.mjs` | 改 | `structuredFor`（`:278-281`）改为输出 `flash`/`jump`/`still`/`dark` 码和 `at`/`end` 时间，`look --full --json` 顺带受益；`look` 行为不变 |
| `plan.mjs`（R-525） | 复用 | `readPlan`、`deriveStatus`、`filmRevision` |
| `breakdown` host probe | 复用 | 参考片 `shots`、`beatGrid`、`tempo` 证据；G10 拒绝照旧生效 |
| `plugins/color/grade.mjs` 报告 | 复用 | 读最新的 `check-*.json`；review 不跑色彩检查，只给出该跑的命令 |
| `packages/openfilm/bin/openfilm.mjs` | 改 | `review` 加入 `OWN`（`:190`）和帮助 |
| `manual/film/SKILL.md`、`SYSTEM_PROMPT.md` | 改 | §5.5 的规则；`SYSTEM_PROMPT.md` 是上游文件，只加一行 |
| `packages/openfilm/eval/*` | 新 | §5.7 |

不做 Studio UI；Studio 里的 agent 照样通过 CLI 调 review。

### 5.9 兼容与回滚

- 新命令、新文件，不改 `film.html` 格式，不改现有命令的默认输出。`look --full --json` 的 `code` 从 `'look'` 变成具体码，`message` 原样保留；本分支 `packages/` 下没有按 `code === 'look'` 判断的代码（2026-12-10 grep）。
- 老项目没有 `plan.json`：`plan.*` 各项 `skip`，其余照常。
- 回滚：删 `review` 命令与技能里那一段即可；`.film/review.json` 留在项目里无害。
- `SYSTEM_PROMPT.md` 的一行改动在合并上游时可能冲突，冲突时以上游为准再补回这一行。

## 6. 测试与验收

自动：

- `review-pace.test.mjs`：手写 `film.html` 夹具覆盖多轨（叠加轨不算切点）、隐藏轨、fade（soft cut）、`speed ≠ 1` 的拍点映射、音乐片段外的切点被排除、120/170 BPM 的随机基线数值。
- `review.test.mjs`：
  - 置信度上限：参考侧 `estimated` 时 `pace.*` 不出现 `fail`；`unsupported` 为 `skip`。
  - `targetFrom` 优先级与持久化。
  - `deriveDone` 的 7 个状态各一个夹具；改 `film.html` 后变 `stale`；agent 写的 `signoff` 与 `done.status` 被忽略。
  - 豁免：不可豁免项拒绝 `waive` 并退出 1；副驾驶下 agent 豁免 `confirmedBy: null` 不生效。
  - 两种模式下 `plan.status` 的阻塞差异。
  - `--no-probe` 时参考侧项 `skip` 且不写证据。
  - review 失败时旧 `review.json` 不被覆盖。
- `look.test.mjs`：`--full --json` 输出结构化码。
- 校准（M2，不进 CI）：wingman 成片对它自己的 `film.html`，记录检测侧与声明侧的 `cutsPerMinute`、镜头时长分位数、节奏曲线距离，写成 research 文档，用它定 §5.2 里标"推测"的容差。

人工：

- [ ] 在一个真实项目上故意留一处黑场、一处越界片段，review 分别给出 `warn` 与 `fail`，`next` 命令能直接执行。
- [ ] 副驾驶模式下，agent 在无 `fail` 后发起签收，人选"还要改"后状态回到 `failing`。
- [ ] 全自动模式下 3 轮内停下，最终回复列出所有豁免。
- [ ] E1–E3 基线各跑一次，`report` 出表，结果文件无绝对路径，`pnpm audit:public` 通过。

## 7. 里程碑

每个里程碑一个 PR，分支 `feat/R-529-*`。

- **M1 review 核心**：`review.mjs`；`tech.*`、`render.*`、`duration.total`、`format.ratio`、`sound.loudness`；`look.mjs` `structuredFor` 结构化；`review.json` 读写；`OWN` 与帮助。验收：§6 中相关单测、`pnpm typecheck`、`pnpm check:docs`。
- **M2 节奏与拍点**：`review-pace.mjs`；`pace.*`、`beat.alignment`、参考侧探针与置信度上限；wingman 校准并写 research 文档，回填 §5.2 的容差。
- **M3 计划与色彩**：R-525 合入后接 `plan.*`；读取色彩检查报告生成 `color.look`。R-525 未合入时本里程碑顺延，不阻塞 M4。
- **M4 完成清单**：`deriveDone`、`waive`/`unwaive`/`status`、签收走 SPEC-022/023 通道、两种模式的差异、全自动停止规则；技能与系统提示规则（与 SPEC-028 同步措辞）。
- **M5 评测集**：E1–E3 的 `case.json`、brief、`expect.json`，`run.mjs` 四个子命令；E3 素材的 CC0 来源记录。
- **M6 基线**：用 0.5.0-custom.1 跑 E1–E3，结果入 `eval/results/`，并写一份 research 文档报告基线与 review/人工分的对应情况。

M1、M5 互不依赖，可以并行；M6 需要 M1、M4、M5。

## 待决策

### D-1 参考片节奏默认是否成为目标

- **问题**：有参考片、但计划和人都没给节奏目标时，`pace.*` 要不要对着参考片判定？
- **选项**：A. 参考片是默认节奏锚点，只 `warn`；B. 只报告参考片数值，不给状态；C. 参考片节奏是硬目标，可 `fail`。
- **推荐**：A。时长、画幅、响度以 brief 为准，镜头覆盖以计划为准，节奏默认看参考片，显式指定的目标优先。参考侧切点是 `estimated`（RES-009 F1 0.542），C 会让 agent 追一个测不准的数。
- **影响**：A 下 agent 会看到节奏警告并可能据此调整；E5 用来检查这种调整是否越界。
- **默认**：A。

### D-2 review 不通过时是否拦截导出/渲染

- **问题**：`done.status` 为 `failing` 时，`render`、Studio 导出要不要拒绝执行？
- **选项**：A. 从不拦截渲染和导出，只拦截"完成"的说法；B. 拦截导出，允许渲染；C. 都拦截，需要 `--force`。
- **推荐**：A。review 要渲染文件才能审，拦渲染是死循环；人随时导出是人的权利。全自动模式下 agent 在预算内继续迭代，停下时如实报告。
- **影响**：A 下"完成"的约束只靠技能规则和评测里的虚报完成率来保证，没有硬拦截。B/C 要改 `render` 与 Studio 导出，超出本文范围。
- **默认**：A。

### D-3 评测案例用哪些真实项目、存哪里

- **问题**：必做案例的素材来源和存放位置。
- **选项**：A. wingman（E1）+ R-503 长素材（E2）放私有目录 `OPENFILM_EVAL_ROOT`（默认 `.dev/eval`），另做 CC0 的 E3 作为公开案例；B. 只用 CC0 素材，全部可公开；C. 素材放 git LFS 或私有仓库。
- **推荐**：A。wingman 是唯一参考片自带 `film.html` 的真实项目，R-503 是已知的长素材场景，二者都不能公开；E3 让公开 CI 至少有一个端到端案例。B 失去参考侧真值，C 增加一套存储和权限维护。
- **影响**：E1、E2 只能在有素材的机器上跑；CI 只跑 E3 和单测。
- **默认**：A。

### D-4 谁打分

- **问题**：人工 1–5 分由谁打，LLM 评审何时可以替代？
- **选项**：A. 项目负责人给基线打分，LLM 评审只做影子，测到一致性（例如每个维度 ≥ 80% 的案例与人分相差 ≤ 1）后再讨论替代；B. 直接用 LLM 评审打分；C. 多人打分取均值。
- **推荐**：A。基线必须是人定的尺子；B 的分数未校准，C 目前没有第二个评分人。
- **影响**：每次评测要占负责人时间（3 案例 × 5 维度）；影子 LLM 评审的费用计入"用时与花费"。
- **默认**：A。

## 开放问题

- 在 wingman 上，检测切点与声明切点之间哪个节奏统计量最接近：`cutsPerMinute`（RES-009 高估 40%）、镜头时长中位数，还是归一化节奏曲线？M2 校准后决定 `pace.*` 的主项与容差。
- review 的逐项结果与人工分的相关性有多高？M6 基线后才能看；相关性低的项应降为只报告。
- 用渲染文件 mtime 判断新旧在复制、解压、同步盘上会失真。是否让 `render` 写一个带 `filmRev` 的旁路文件？需要先统计误判次数。
- `shots` 在参考片的 fade 处漏检（RES-009 漏检 7 个中 6 个是 fade）会让参考侧镜头时长偏长多少？需要在 E1 上量。
- `beat.alignment` 的默认目标 `max(0.6, 基线 + 0.25)` 是推测值；要在 E3 和几支公开卡点片上量实际对齐率后再定。
