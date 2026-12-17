---
id: SPEC-028
type: spec
status: 待审
implementation: 未实现
date: 2026-12-10
related: [SPEC-000, SPEC-014, SPEC-018, SPEC-019, SPEC-022, SPEC-023, SPEC-024, SPEC-025, SPEC-026, SPEC-027, R-515, R-520, R-521, R-525, R-526, R-527, R-528, R-529, R-530]
---

# 技能文档与命令对齐设计

> 日期：2026-12-10
> 基线：`feat/design-agent-autoedit`，基于 `dev` 1256dcf（0.5.0-custom.1）；上游基线是 `main`（OpenFilm 0.4.0）。本文的代码引用都以该分支为准；R-525 分支上的文件单独注明。
> 范围：设计，本文不改代码。
> 关联：R-530 已在 SPEC-000 §8 登记（"修正技能文档与 CLI 的漂移，并加自动检查；新命令与其技能文本同一 PR 交付"）。同批设计：[SPEC-024 编辑操作 CLI](2026-12-10-edit-ops-cli-design.zh-CN.md)、[SPEC-025 素材语义](2026-12-10-material-semantics-design.zh-CN.md)、[SPEC-026 参考到计划](2026-12-10-reference-to-plan-design.zh-CN.md)、[SPEC-027 目标审查与完成](2026-12-10-target-review-and-done-design.zh-CN.md)。R-525 分支上的 SPEC-023 `docs/superpowers/specs/2026-12-04-host-plan-card-design.zh-CN.md` 与 SPEC-022 `docs/superpowers/specs/2026-12-02-harness-question-loop-design.zh-CN.md` 不在本分支。
> 不做什么：不决定自主模式（copilot / autopilot，归 SPEC-026）；不写 R-525 M4 的计划技能正文（归 SPEC-026）；不实现 `inspect --shots/--quality`（归 SPEC-025）；不改上游 `publish` 的行为。

## 0. 结论

1. **技能文本和命令已经分叉，且有两处直接矛盾。** 上游 `film` 技能说"不要剪、裁、重编码出新文件"，而本分支的 `breakdown derive` 正是做这件事的唯一入口；上游技能叫 agent 手删用过的素材，手删派生件会让 `derive` 返回一个已不存在的缓存文件。
2. **漂移的主因是"命令先进、技能后补"。** SPEC-019（range/derive）与 SPEC-018（enrich）各加了一组子命令，两份设计都没有提到技能文本；`breakdown` 技能仍停在 SPEC-014 交付时的 6 个子命令，实际有 12 个。
3. **帮助文本本身也不全。** `SYSTEM_PROMPT.md:6` 告诉 agent "`openfilm <command> --help` 列出选项"，但 `breakdown` 帮助漏了大半实现的选项，`models` 帮助漏了 `--language`/`--chars`，顶层用法行只列 12 个 breakdown 子命令中的 6 个。所以单靠解析 `--help` 做检查不够。
4. **有三类"接受但不做事"的选项。** `inspect --shots/--quality` 明写"尚未计算"；目录上的 `inspect --audio` 被丢掉；共享的 `parseArgs` 表让每个命令都接受所有命令的选项。
5. **方案：** 加一个分支自有的最小命令登记表 `packages/openfilm/src/commands.mjs`，由它生成或校验帮助文本、驱动按命令的参数解析；加一个测试 `packages/openfilm/src/skill-commands.test.mjs`，把所有技能与帮助中的 `openfilm …` 片段解析到登记表，并反查"每个命令都有技能文本"。该测试跑在 `pnpm test` 与上游 CI（`test-os.yml` → `scripts/ci-test.mjs`）里，失败即红。
6. **规则：** SPEC-024..027 新增的每个 CLI 命令或子命令，同一个 PR 必须带登记表条目、帮助文本和技能文本；检查会让缺任何一项的 PR 失败。
7. **上游文件怎么改是主人决策（D-1）。** 推荐混合做法：分支内容写进分支自有技能，上游技能只在与分支行为矛盾的行上做最小修改。

## 1. 现象与证据

### 1.1 技能如何到达 agent

- `ownSkills`（`packages/openfilm/src/skills.mjs:735`）取所有启用插件的 `requires` 与 `skills`；没有插件启用时用 `WITHOUT_PLUGINS`。
- `CORE_SKILLS = ['film','media','breakdown','canvas']`（skills.mjs:681）与 `WITHOUT_PLUGINS = ['film','media','breakdown']`（skills.mjs:727）里的 `breakdown` 是分支加的；`plugins/edit/openfilm.json` 的 `requires` 也被分支加了 `breakdown`。核心技能目录是 `manual/`（skills.mjs:220）。
- `asRun` 用正则 `` /`openfilm(?=[\s`])/g ``（skills.mjs:870）把反引号里的 `openfilm …` 改写成 agent 实际要跑的命令名。这条约定也是本文检查的提取规则：反引号里以 `openfilm` 开头的片段就是命令。
- 新增分支自有技能的先例：`manual/breakdown/`（`SKILL.md` + 5 种语言的 `openfilm.json`，order 3），外加改 CORE_SKILLS、WITHOUT_PLUGINS 与 edit `requires` 三行（SPEC-014:514-515）。

### 1.2 漂移清单

归属列："上游"指文件或段落在 `main` 上已存在、分支未改过；"分支"指分支新增的文件或段落。类型：缺失 / 过时 / 矛盾 / 空选项（接受但不做事）。

| # | 文档位置 | 文档说 | 实际（位置） | 类型 | 归属 | 修法 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `manual/film/SKILL.md:57` | "Never cut, crop or re-encode media into new files" | `derive.mjs:3` "the only place a range becomes a file"；配方 `trim`/`trim-audio`（derive.mjs:18-21），`--mode exact` 重编码（:49-60），产物在 `assets/derived/`（:71） | 矛盾 | 上游 | 本行加一个例外："除非用 `openfilm breakdown derive`"（见 D-1） |
| 2 | `manual/film/SKILL.md:13` | "delete the pieces you made them from" | 手删派生件后 `.film/derived.json` 条目还在，`deriveAsset` 命中 `index.get(id)` 直接返回 `{ cached: true }`（derive.mjs:126-128）；正确路径是 `derive --rm/--gc`，被引用时 `removeDerived` 拒绝（:259） | 矛盾 | 上游 | 本行加："派生件用 `openfilm breakdown derive --rm`/`--gc`，不要手删" |
| 3 | `manual/film/SKILL.md:90` | `look`、`look 4.5`、`look 3-6`、`look --full`、`look --loudness=-14` | `look --json` 存在（look.mjs:35，仅限非 `--full` 且目标是项目） | 缺失 | 上游 | 写进分支自有技能（#14），上游行不动 |
| 4 | `manual/breakdown/SKILL.md:42` | `look --json`："overlaps, missing media, dropped source audio" | `look-json.mjs` 有 7 个代码：overlap、missing-media、out-of-range、source-audio-dropped、reference-used、music-not-analyzed、synthetic-disclosure | 过时 | 分支 | 列全 7 个代码与 `--full` 限制 |
| 5 | `manual/breakdown/SKILL.md`（全文 44 行） | 只有 open、status、find、card、probe、index | `breakdown-cli.mjs:1881` 分派 12 个子命令；缺 ranges、propose、confirm、reject、derive（`--recipe trim\|trim-audio`、`--mode copy\|exact`、`--confirm`、`--list/--show/--rm/--gc --dry-run`）、enrich plan/run/status、`probe --range t0:t1 --cap <id>` | 缺失 | 分支 | 补"区间与派生""完整卡增强"两节 |
| 6 | `plugins/color/skills/color/SKILL.md:82` | `look apply <clip…\|all> --look <slug> [strength]` | 只认 `--strength`（grade.mjs:876 `options(words, ['look','strength'])`，帮助 :1057 `[--strength <0-100>]`）；位置参数 `60` 被当成片段名：带 `all` 时被静默忽略（`chosen`，:150），否则报 "there is no clip 60" | 过时 | 分支（Templates 段 68-91 由 349e2f8 加入） | 改成 `[--strength <0-100>]` |
| 7 | `plugins/color/skills/color/SKILL.md:74` | `look make <clip\|picture>` | 也接受 `video` 与 `--frames <n>`（grade.mjs:790，帮助 :1050，范围 1–48 见 :757） | 缺失 | 分支 | 按帮助概要行补齐 |
| 8 | `bin/openfilm.mjs:17`（USAGE） | `breakdown open\|status\|find\|card\|probe\|index` | 12 个子命令（breakdown-cli.mjs:28 帮助、:1881 分派） | 过时 | 分支 | 由登记表生成该行 |
| 9 | `breakdown-cli.mjs:28-50`（`BREAKDOWN_HELP`） | 每个子命令只列部分选项 | find（:369-388）有 used、unused、origin、kind、q、min/max-duration、luma、warmth、speech、music、warnings、no-warnings、analyzed、unanalyzed、sort、limit、all；probe（:704-712）有 `--budget S\|M\|L\|XL`（默认 M，:739）、`--max-seconds`；index（:1325）有 wait、`--max-minutes`（默认 2，:1336）、force；ranges（:835）有 used、claimed、include-proposed、limit；propose（:963）有可重复的 evidence、competing，及 confidence、by；confirm/reject（:1068）有 because；derive（:1142）有 allow-generation、proposal | 缺失 | 分支 | 帮助由登记表生成，或测试逐项比对 |
| 10 | `bin/openfilm.mjs:102-103` | `--shots`、`--quality` "accepted … (not computed yet)" | inspect.mjs:87 注释为 L2/P1 工作，:92 绑定为未使用的 `_shots`、`_quality`；镜头列表已由 `breakdown probe --shots` 提供 | 空选项 | 分支 | 退出码 2，`next` 指向 `breakdown probe --shots`（§3.4） |
| 11 | `bin/openfilm.mjs:101` | `--audio` 读响度与峰值 | 目标是目录时走 `inspectPath(target, { root: target })`（:258），inspect.mjs:169 没有 audio 选项，选项被丢掉 | 空选项 | 分支 | 目录也传 `audio`，或对目录报错 |
| 12 | `bin/openfilm.mjs:219-224` | 各命令帮助只列自己的选项 | 一张共享 `parseArgs` 表：`render --write`、`look --shots` 都被接受后忽略 | 空选项（结构性） | 上游文件、分支扩充 | 按命令取选项表（D-2） |
| 13 | `bin/openfilm.mjs:113-129`（models 帮助） | 列出 capability、inputs、refs、seconds、ratio、max-cost、privacy、via、model | models-cli.mjs:76-78 还接受 `--chars`、`--language` | 缺失 | 分支 | 补进帮助 |
| 14 | 无任何技能 | — | `inspect`、`manifest`、`models`、`doctor` 只有帮助；edit 插件 `skills: []`，`edit add`/`edit look` 只有帮助 | 缺失 | 分支 | 写进分支自有技能，或进白名单并写明理由（§3.3 规则 c） |
| 15 | `packages/openfilm/SYSTEM_PROMPT.md:6` | "`openfilm <command> --help` lists its options" | #9、#13 说明帮助不全；`publish` 没有 COMMAND_HELP 条目，`publish --help` 打出总用法，且不在 OWN（:190），先走插件分派 | 过时 | 上游 | 修帮助而不是改这句；`publish` 只记录，不改 |
| 16 | R-525 分支 `packages/openfilm/src/plan.mjs:536`（`PLAN_HELP`） | `plan show\|check\|answer\|approve\|reject`，`reject --revise`、`--reason`、`--note`、`--json` | 没有技能文本；SPEC-023 §6.9 计划在上游 `manual/film/SKILL.md` 加"Before changing the cut: the plan"一节，属 M4（SPEC-023:666），最后做 | 缺失 | 分支 | 位置按 D-1，正文归 SPEC-026 |

已核对、未发现漂移：`plugins/canvas/skills/canvas/SKILL.md:13-14`（`canvas`、`canvas apply`、`canvas add`、`canvas --help`，canvas.mjs:62 处理 `add`）；`manual/media/SKILL.md` 中的 `get`、`get my-media --prompt --kind`、`music-search`、`sfx-search`、`sticker`、`--take`、`--via`、`--model`、`--fresh`；color 技能里 `filter` 的位置参数 `[strength]`（帮助 :1074 就是位置参数）；`skills/openfilm/SKILL.md:8` 的 `npx -y openfilm@latest`。apps/desktop 与 studio 源码里没有面向 agent 的 `openfilm breakdown/look/inspect` 文本。

### 1.3 为什么会漂移

- SPEC-014 交付 `breakdown` 技能时带了 6 个子命令，做得对。之后 SPEC-018（enrich）与 SPEC-019（ranges/propose/confirm/reject/derive）全文没有一处提到 SKILL，命令进了代码，技能没跟上。
- 帮助文本是手写字符串（`COMMAND_HELP`、`BREAKDOWN_HELP`），选项定义散在各子命令的 `wordsOf` 里，两边没有共同来源。
- 没有任何测试把技能文本与命令对照：在测试里搜 `COMMAND_HELP`、`BREAKDOWN_HELP`、`USAGE` 都没有结果。
- `check:docs`（`scripts/check-docs.mjs`）只扫 `docs/`，且不在任何 workflow 里；`custom-release.yml` 只跑 `pnpm typecheck` 与 `pnpm --filter @openfilm/desktop test`。

## 2. 目标与非目标

### 2.1 目标

1. 修掉 §1.2 的 16 条漂移，两处矛盾（#1、#2）优先。
2. 每个命令、子命令、选项只有一个定义来源（分支命令）或一个可比对的来源（上游与插件命令）。
3. 一个自动检查，在 `pnpm test` 与上游 CI 里运行，失败即红；它能抓到 §1.2 的每一类问题。
4. 从 SPEC-024 起，新命令与其技能文本同一 PR 交付，由检查强制。

### 2.2 非目标

- 不改写上游技能的风格与结构，不把上游技能翻成中文，不重排 `CORE_SKILLS` 的顺序。
- 不给上游命令（open、look、render、get、publish、skills、update）补新功能；`publish` 缺帮助与不在 OWN 是上游问题，只记录。
- 不检查技能的语义是否"写得好"，只检查命令形状：命令、子命令、选项、占位符能否对上。
- 不做 `--help` 的多语言化；帮助保持英文。

## 3. 方案

### 3.1 最小命令登记表

新增分支自有文件 `packages/openfilm/src/commands.mjs`，只放数据，不放行为：

```js
/** Every command the fork owns: its subcommands, flags, and where its text lives. */
export const COMMANDS = {
  breakdown: {
    skill: 'breakdown',
    subcommands: {
      find: { flags: { used: 'boolean', kind: 'string', limit: 'string', /* … */ } },
      probe: { flags: { shots: 'boolean', range: 'string', cap: 'string', budget: 'string', 'max-seconds': 'string' } },
      derive: { flags: { recipe: 'string', mode: 'string', confirm: 'boolean', list: 'boolean', rm: 'string', gc: 'boolean', 'dry-run': 'boolean' } },
      // … 12 in all
    },
  },
  inspect: { skill: 'breakdown', flags: { json: 'boolean', audio: 'boolean' } },
  manifest: { skill: 'breakdown', flags: { write: 'boolean', check: 'boolean', json: 'boolean' } },
  models: { skill: 'breakdown', subcommands: { list: {}, explain: {} }, flags: { /* … language, chars … */ } },
};
```

（字段名、`skill` 的取值在实现计划里定稿；上面只示意形状。）

谁消费它：

- `breakdown-cli.mjs` 各子命令的 `wordsOf` 改为读 `COMMANDS.breakdown.subcommands[sub].flags`，不再各写一份。
- `BREAKDOWN_HELP` 的选项段与 USAGE 第 17 行的子命令列表由登记表生成，或由测试逐项比对（实现时二选一，生成更省事）。
- `bin/openfilm.mjs` 的 `parseArgs` 按 `RAW[0]` 取该命令的选项表，替换 :219-224 的共享表（D-2）。上游命令（look、render、open 等）的选项表照搬它们 COMMAND_HELP 里列出的选项，行为不变，只是不再接受别的命令的选项。

不登记的命令及其比对来源：

| 命令 | 来源 |
| --- | --- |
| open、look、render、skills、skill、update、doctor | 测试里子进程跑 `node bin/openfilm.mjs <cmd> --help`，解析选项行（`bin/openfilm.mjs` 是脚本，import 会直接执行，不能 import `COMMAND_HELP`） |
| get 的动词 | `studio/server/get.mjs:72` 的 `VERBS` + `src/library-search.mjs` 的 `LIBRARY_VERBS` + `studio/server/media-library-get.mjs:19` 的 `MY_MEDIA` |
| 插件命令 color、edit、canvas | 子命令来自插件 `package.json` 的 `bin`（`plugin-commands.mjs`）；选项与占位符来自子进程 `<cmd> --help` 的概要行 |
| plan（R-525 合入后） | `PLAN_HELP`（`packages/openfilm/src/plan.mjs:536`，R-525 分支）或并入登记表 |

只解析 `--help` 的方案被否决：#9、#13 说明帮助本身漏了大半选项，以帮助为准会把漏洞当成标准。

### 3.2 提取规则

扫描范围：`packages/openfilm/manual/*/SKILL.md`、`packages/openfilm/plugins/*/skills/*/SKILL.md`、`packages/openfilm/SYSTEM_PROMPT.md`、`skills/openfilm/SKILL.md`，以及 §3.1 表中的各段帮助文本。

1. **长片段**：反引号里以 `openfilm` 开头、后跟空白或反引号的片段，与 `asRun`（skills.mjs:870）同一规则；`openfilm@latest` 视同 `openfilm`。
2. **短片段**：反引号里第一个词是"本技能的主命令"的子命令（breakdown 技能 → `breakdown`，color → `color`，canvas → `canvas`），或是顶层命令（film 技能里的 `look 4.5`）。例：breakdown 技能里的 `probe --shots` 解析为 `openfilm breakdown probe --shots`。主命令优先，所以 color 技能里的 `look make` 是 `color look make`，不是顶层 `look`。
3. **分词**：`<…>`、`[…]` 是占位，`…` 是省略；`a|b` 拆成多个候选，每个都必须能解析；`--flag=value` 与 `--flag value` 等价；数字、时间（`4.5`、`3-6`、`t0:t1`）算位置参数。
4. 片段里有 `{`、`$` 或换行的跳过（是 JSON 或 shell 示例，不是命令）；跳过数在测试输出里打出来，防止悄悄变多。

### 3.3 检查规则

测试文件 `packages/openfilm/src/skill-commands.test.mjs`（分支自有），每条规则一个 `test`：

| 规则 | 内容 | 抓到的条目 |
| --- | --- | --- |
| a | 每个提取出的片段能解析到"命令 → 子命令 → 选项"；技能片段里的占位必须出现在该子命令帮助概要行里 | #6（`[strength]` 不在 `look apply` 概要行）、#7 |
| b | 帮助与用法里子命令位置的 `a\|b\|c` 列表必须等于登记的子命令集合 | #8 |
| c | 每个登记的命令与子命令至少出现在一个会交付给 agent 的技能里（按 `ownSkills` 的规则算），否则必须在 `ALLOW_UNDOCUMENTED` 里并附一句理由 | #5、#14、#16 |
| d | 每个登记的选项出现在其 `--help` 里 | #9、#13 |
| e | 不允许"接受但不做事"的选项：没有行为的选项不登记，按命令解析（D-2）后传入即报错；帮助文本里不得出现 "not computed yet"、"accepted for" 这类字样；对 #10、#11 各加一个调用用例（`inspect --shots` 退出码 2，目录 `inspect --audio --json` 的结果带响度） | #10、#11、#12 |
| f | 技能里写"never/不要"的规则若与登记表中 `writes: 'file'` 类命令冲突（目前只有 `derive`），该行必须写明例外 | #1、#2 |

规则 f 是窄规则：登记表给会写文件的子命令打一个标记，测试在上游 film 技能里搜 "Never cut, crop or re-encode" 与 "delete the pieces"，要求同一行提到 `breakdown derive`。它只防这两处被以后的上游合并冲掉，不做通用的语义检查。

`ALLOW_UNDOCUMENTED` 初始只放 `doctor`（理由：给人用的环境检查，agent 不需要主动调用）。`inspect`、`manifest`、`models` 与 edit 插件的 `add`/`look` 都应写进技能，不进白名单。

### 3.4 空选项的处理

- `inspect --shots`、`--quality`：本文决定，不留作待决策。从 `inspect` 的选项表里去掉；为了不让旧调用静默成功，保留识别并以退出码 2 结束，`next` 指向 `openfilm breakdown probe --shots`。真正实现归 [SPEC-025](2026-12-10-material-semantics-design.zh-CN.md)，实现时再登记回来。
- 目录上的 `inspect --audio`：`inspectPath` 加 `audio` 选项并传下去（inspect.mjs:169），每个文件读响度；目录很大时慢是可预期的，帮助里写明。
- 共享 `parseArgs` 表：见 D-2。

### 3.5 在哪里运行

- `packages/openfilm/package.json` 的 `test` 脚本已经包含 `src/*.test.mjs`，新测试自动进入 `pnpm test`，不改脚本。
- 上游 `ci.yml` 在 PR 和 push 到 main 时运行；它的 `changes` 任务只在改动全部落在 `docs/`、`.changeset/`、顶层 `*.md`、LICENSE、issue 模板时跳过测试。`packages/openfilm/manual/**/SKILL.md` 与插件技能都在 `packages/` 下，算代码改动，会触发 `test-os.yml` → `node scripts/ci-test.mjs <shard>/3`，即各包的 `test` 脚本。只改技能文本的 PR 也会跑这项检查，不需要改上游 workflow。
- 测试必须快且不依赖网络：子进程只跑 `--help`；规则 e 的两个调用用例放进 inspect 现有的测试文件，沿用其夹具（目录用例需要 ffmpeg 时按该文件现有的跳过方式处理）。
- 可选：根目录加 `pnpm check:skills`，单跑 `node --test packages/openfilm/src/skill-commands.test.mjs`，方便写技能时自查。`custom-release.yml` 不跑 openfilm 包测试，这是已有缺口，本文不改它（开放问题 2）。

### 3.6 新命令同 PR 交付规则

适用于 [SPEC-024](2026-12-10-edit-ops-cli-design.zh-CN.md)、[SPEC-025](2026-12-10-material-semantics-design.zh-CN.md)、[SPEC-026](2026-12-10-reference-to-plan-design.zh-CN.md)、[SPEC-027](2026-12-10-target-review-and-done-design.zh-CN.md) 及之后所有新增 CLI 命令、子命令或选项的 PR：

1. **同一个 PR** 必须同时包含：登记表条目（或插件 `bin` 与帮助概要行）、`--help` 文本、交付给 agent 的技能文本。
2. 技能文本至少写：何时用、一个完整的反引号示例、输出里 agent 要读的字段、失败时的 `next`。
3. 选项不准"先占位后实现"。未实现的选项不登记、不进帮助、不进技能。
4. 检查（§3.3 规则 a–d）会让缺任何一项的 PR 在 CI 里失败；写进白名单需要在 PR 描述里说明理由，由评审确认。
5. 各 SPEC 的实施计划里，"技能文本"是每个带命令的任务的完成条件之一，不单列为最后一个里程碑。R-525 的 M4 是现存的反例：`plan` 命令已在 R-525 分支落地，技能文本排在最后（SPEC-023:666）。R-525 合入 `dev` 前，规则 c 会让它失败，除非 M4 一并完成或 `plan` 暂进白名单（开放问题 1）。

### 3.7 各文档的修法

技能落点按 D-1 的推荐写出；若 D-1 选别的选项，只换落点，内容不变。

- **`manual/breakdown/SKILL.md`（分支）**：补"区间与派生"一节（ranges、propose、confirm、reject、derive 及其选项，派生件只用 `derive --rm/--gc` 删）；补"完整卡增强"一节（enrich plan/run/status）；补 `probe --range t0:t1 --cap <id>`；把 `look --json` 的 7 个代码列全并写明 `--full` 时无 JSON；补 `inspect`、`manifest`、`models` 各一行用法。技能正文预计从 44 行增长到 90 行左右（film 技能是 94 行）。
- **edit 插件**：`plugins/edit/openfilm.json` 的 `skills` 目前为 `[]`。SPEC-024 会给 edit 加命令，届时新增 `plugins/edit/skills/edit/SKILL.md`，`edit add`、`edit look` 一并写进去；在那之前 `edit add`/`edit look` 写进 breakdown 技能的一节，因为 edit 的 `requires` 已带 `breakdown`。
- **`plugins/color/skills/color/SKILL.md` Templates 段（分支）**：:82 改为 `[--strength <0-100>]`；:74 改为 `<clip|picture|video> … [--frames <n>]`，与帮助概要行一致。
- **`manual/film/SKILL.md`（上游）**：只改 :13 与 :57 两行，各加一个指向 `openfilm breakdown derive` 的例外分句，措辞保持上游的英文风格。:90 不动，`look --json` 写在 breakdown 技能里。
- **帮助文本（分支）**：USAGE :17 与 `BREAKDOWN_HELP` 由登记表生成；models 帮助补 `--language`、`--chars`；inspect 帮助删去 `--shots`/`--quality` 两行。
- **`SYSTEM_PROMPT.md:6`（上游）**：不改；帮助补全后这句话重新成立。

## 4. 测试与验收

| # | 验收项 | 验证方式 |
| --- | --- | --- |
| 1 | 新测试在当前分支（修复前）失败，并报出 §1.2 的 #1、#2、#5、#6、#7、#8、#9、#13、#14 | 先写测试，`node --test packages/openfilm/src/skill-commands.test.mjs`，记录失败列表 |
| 2 | 修复后该测试通过 | 同上 |
| 3 | 每条规则都能抓到一个人为制造的漂移：在临时副本里删一个子命令的技能行、改一个选项名、在用法行删一个子命令 | 测试内用内存中的文本副本做负例，不改仓库文件 |
| 4 | `openfilm look --shots`、`openfilm render --write` 报错并打出该命令的用法 | 子进程调用，断言退出码非 0 |
| 5 | `openfilm inspect <file> --shots` 退出码 2，输出含 `breakdown probe --shots` | inspect 测试 |
| 6 | 目录 `inspect --audio --json` 的每个 asset 带响度字段 | inspect 测试（无 ffmpeg 时跳过） |
| 7 | 现有测试全部通过，breakdown 各子命令行为不变 | `pnpm --filter openfilm test` |
| 8 | 只改一个 SKILL.md 的 PR 会触发 CI 测试 | 看 `ci.yml` 的 `changes` 输出 |
| 9 | 文档检查通过 | `pnpm check:docs` |

## 5. 里程碑

| 里程碑 | 内容 | 完成条件 |
| --- | --- | --- |
| M1 检查先行 | `commands.mjs`（breakdown、inspect、manifest、models）与 `skill-commands.test.mjs`；规则 a–d、f；当前漂移暂列在测试内的 `KNOWN_DRIFT` 表里，测试对表外的漂移失败 | 验收 1、3；`KNOWN_DRIFT` 条目与 §1.2 一一对应 |
| M2 修文本 | §3.7 所有技能与帮助修改；清空 `KNOWN_DRIFT` | 验收 2、9 |
| M3 修空选项 | 按命令解析（D-2）；inspect `--shots/--quality` 退出码 2；目录 `--audio` | 验收 4–7；规则 e 打开 |
| M4 接入新 SPEC | SPEC-024..027 的实施计划引用 §3.6；R-525 合入时 `plan` 进登记表 | 第一个新命令 PR 按 §3.6 通过检查 |

M1 先合入，之后任何 PR 都不能再加新漂移；M2、M3 可以分开合，互不依赖。`KNOWN_DRIFT` 只允许变短，测试同时断言表里的每一条仍然真实存在，修掉后不删条目会失败。

## 待决策

### D-1 上游技能文件就地修改，还是只用分支自有技能覆盖

- **问题**：#1、#2 的矛盾在上游 `manual/film/SKILL.md` 里；R-525 M4 的计划技能，SPEC-023 §6.9 也打算写进这个文件。改上游文件会在以后合并上游时产生冲突；不改，agent 会同时读到"never cut … into new files"和分支技能里的 `derive`。
- **选项**：
  - A. 就地修改：分支内容直接写进上游技能。
  - B. 只覆盖：上游文件一字不动，分支内容全部写进分支自有技能（breakdown 或新建一个），在其中声明"以下规则优先于 film 技能"。
  - C. 混合：分支内容写进分支自有技能；上游文件只改与分支行为直接矛盾的行（目前是 :13、:57 两行），每处只加一个例外分句。
- **推荐**：C。B 不可靠：agent 同时读到两条相反的规则，上游那条写的是 "Never"，分支技能里的"优先"声明没有机制保证生效。A 让每次上游合并都可能在 film 技能上冲突。C 把上游改动压到两行，冲突面最小，规则 f 还能在上游合并冲掉这两行时报警。
- **影响**：决定 §3.7 的落点，以及 R-525 M4 计划一节放在哪里：按 C，它放进分支自有技能，film 技能里只在与之矛盾的行上加例外。计划一节的正文归 SPEC-026。
- **默认**：C。

### D-2 共享 `parseArgs` 表是否改为按命令的选项表

- **问题**：`bin/openfilm.mjs:219-224` 是上游结构，分支往里加了 inspect、manifest、models 的选项。按命令拆表后，以前被静默忽略的选项（如 `look --shots`）会报错，这改变上游命令的行为，也让这个上游文件与 `main` 的差异变大。
- **选项**：
  - A. 按命令拆表，未知选项报错并打出该命令的用法。
  - B. 保留共享表，运行时对"本命令不用的选项"打一行警告到 stderr，退出码不变。
  - C. 只给分支命令（inspect、manifest、models）单独解析，上游命令维持原状。
- **推荐**：A。agent 传错选项时最需要的是失败和用法，B 的警告混在输出里容易被忽略；C 留下 `render --write` 这类静默忽略。改动集中在一处：`options:` 改为按 `RAW[0]` 取表，上游命令的表内容与原来相同。
- **影响**：M3 的范围；agent 已有的错误调用会从"静默成功"变成"报错"，这正是目的。合并上游时这一处可能冲突。
- **默认**：A。

## 开放问题

1. R-525 合入 `dev` 的时间若早于 M4 计划技能完成，`plan` 是先进 `ALLOW_UNDOCUMENTED`，还是把 M4 的技能部分提前？取决于 SPEC-026 定稿的节奏。
2. `custom-release.yml` 不跑 openfilm 包测试，发版前这项检查只在上游 CI 里跑。是否在发版流程里加一步 `pnpm --filter openfilm test` 或 `pnpm check:skills`，留给发版流程的负责人决定。
3. 插件命令的选项来自 `--help` 概要行，概要行本身漏写时检查抓不到。color 的 `LOOK_COMMANDS`（grade.mjs:1047）与 `options(words, allowed)` 未导出；若插件也要进登记表，需要改插件代码，本文先不做。
4. 上游 `publish` 不在 OWN（:190）且没有 COMMAND_HELP 条目，是否向上游报告，由维护者决定；本检查对 `publish` 只核对技能里没有引用它。
