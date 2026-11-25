---
id: PLAN-2026-11-25-breakdown-workspace-open
type: plan
status: 已实施
date: 2026-11-25
related: [SPEC-014, SPEC-013, R-515]
---

# 实施计划：素材工作区显式初始化（`openfilm breakdown open`）

设计依据：[SPEC-014](../specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md) §5.2、§5.6、§5.8、§6.2、§6.5、§7、§9、§11。上一轮实现见 [PLAN-2026-11-25-breakdown-tool-adapter](2026-11-25-breakdown-tool-adapter.zh-CN.md)。

> 本文件先做**工具侧**：新增 `openfilm breakdown open`、`.film/analysis/workspace.json`，把“进入拆解工作区”变成一次显式、幂等、毫秒级的动作；同时抽出 `status` 已有的统计逻辑供它复用。Studio 的首次打开弹窗与素材面板“分析”按钮**不在本轮实现**，但契约写在 §13，并同步回写 SPEC-014 的 A 期。

## 0. 一句话

进入工作区时做 1+2（建目录 + 工作区清单 + 媒体/卡状态汇总），分析（3）永远只在用户点按钮/弹窗或 agent 显式调 `card`/`index` 时发生；`open` 不拿分析锁、不做分析，`status`/`find` 仍然零写盘。

## 1. 范围与边界

**本计划内**

- `packages/openfilm/src/workspace.mjs`：`workspace.json` 的 schema/版本/读写；`projectReport(host)` 统计；`openWorkspace(host)`。
- `packages/openfilm/src/breakdown-cli.mjs`：把 `projectUsage` 与 `status` 的统计抽到 `workspace.mjs`；新增 `open` 子命令、帮助、信封、退出码。
- `packages/openfilm/bin/openfilm.mjs`：`USAGE` 增加 `open`，与 `breakdown` 分派一致（不新增分支）。
- `packages/openfilm/manual/breakdown/SKILL.md`：第一步改为 `open`，写清“何时 `card`、何时 `index`、agent 不被 UI 按钮阻塞”。
- 测试：`workspace.test.mjs` 新增；`breakdown-cli.test.mjs`、`skills.test.mjs` 增量。
- SPEC-014 的事实回写（§12）与本计划的登记。

**本计划外**

- Studio 的 `POST /workspace/open`、`/workspace/prompted`、`/files/analyze` 与 `ProjectFrame` 弹窗（A 期，契约见 §13）。
- 素材面板的“分析 12/28”按钮、单素材“分析这一段”、进度/暂停 UI（A 期）。
- 后台分析守护进程、自动分析、设置项。
- 任何 `card`/`probe`/`index` 的语义变化（只复用抽出的统计函数）。
- `workspace.json` 的版本迁移实现（v1 之前没有旧文件；只做“读不懂就重写、版本更高就不动”）。
- Studio 索引器（SPEC-013 §9.3）本身。

## 2. 已核对的事实

| 事实 | 位置 |
| --- | --- |
| 现在第一次写盘发生在 `withAnalysisLock` 的 `mkdir`，锁在分析之前 | `packages/openfilm/src/breakdown-host.mjs:118-121` |
| 证据 store 的构造函数不建目录，写的时候才建 | `packages/breakdown/src/store/directory.mjs:36-…` |
| `openCards().flush()` 才 `mkdir` `.film`，`card`/`index` 用得到 | `packages/openfilm/src/cards-store.mjs:108-115` |
| `openfilm open` 已经 `mkdir .film` 并写 `.film/opened`，因此 **`.film` 是否存在不能当作“首次”** | `packages/openfilm/bin/openfilm.mjs:344-345` |
| `status` 的覆盖/计数/未分析已用的计算都在命令内联，可原样抽出复用 | `packages/openfilm/src/breakdown-cli.mjs:246-303` |
| `projectUsage(project)` 已是导出的纯读函数 | `packages/openfilm/src/breakdown-cli.mjs:49-67` |
| CLI 已有统一的信封、失败与用法辅助 | `packages/openfilm/src/breakdown-cli.mjs:69-147` |
| `writeAtomic` 已处理 Windows rename 重试 | `packages/openfilm/studio/server/atomic.mjs:38`、`cards-store.mjs:9,115` |
| 版本号的读取方式已有先例 | `packages/openfilm/src/doctor.mjs:19` |
| 技能正文与测试固定了现有前缀与命令示例 | `packages/openfilm/manual/breakdown/SKILL.md`、`packages/openfilm/src/skills.test.mjs:386-417` |
| 素材面板/抽屉已存在，但未接 breakdown | `packages/openfilm/studio/ui/src/components/library/LibraryDrawer.tsx:122`、`components/ProjectView.tsx:2042` |
| 全仓库没有 `workspace.json` 或“打开工作区”实现 | `grep workspace` 只命中无关注释 |

## 3. 关键决策

| # | 决策 | 理由 | 备选（否决） |
| --- | --- | --- | --- |
| D1 | 新增显式 `openfilm breakdown open`，只做 1+2 | 让“进入工作区”可观测、可测试、可版本化；不把副作用埋在 `card` 里 | 让 `status`/`find` 顺手初始化（只读命令变写命令） |
| D2 | 首次判定看 `.film/analysis/workspace.json` 是否存在，不看 `.film` | `openfilm open` 已建 `.film/opened`；`.film` 存在不代表工作区打开过 | 用 `.film` 目录判断（老项目全被误判为“首次”） |
| D3 | `workspace.json` 只存 `schema/version/createdAt/openfilm/promptedAt`，不存绝对路径、不存统计 | 统计是可变的派生值，写进清单会立刻过期；绝对路径破坏可移植 | 把 `analyzed/total` 写进清单（每次分析都要改它） |
| D4 | `open` **不拿** `withAnalysisLock` | 分析正在跑时进入工作区不能被堵 2 分钟；创建目录/写一个小清单与证据写入不冲突 | 所有写命令统一拿锁（会让 `open` 排在 `index` 后面） |
| D5 | `open` **永不**触发分析，也不写 `cards.json` | 1+2 必须保持毫秒级，否则不能挂在项目打开上 | 首次打开顺带跑 `index`（28 源 43 s、113 源约 399 s） |
| D6 | `promptedAt` 只由 Studio 的“弹窗已显示”端点写；CLI 不写 | Agent 没有弹窗；“弹过”是 UI 事实，不是分析事实 | CLI `open` 也写（agent 一跑，用户再也看不到首次提示） |
| D7 | 统计逻辑抽成 `projectReport(host)`，`status` 与 `open` 共用 | 两个命令的 `analyzed/stale/failed/unanalyzed` 必须永远一致；避免复制 | `open` 自己数一遍（迟早漂移） |
| D8 | 取消“面板打开自动启动索引”，改为按钮/弹窗显式触发 | 用户已确认；也消掉 SPEC-014 §11.2 的 CPU 风险 | 面板可见就自动跑（打开面板即吃满 CPU） |
| D9 | Agent 的深度分析沿用 `card`/`index`，不新增 `analyze` 命令 | 已有语义、预算、锁与暂停；多一个名字只会分叉 | `breakdown analyze --all/--path`（与 `index`/`card` 重复） |
| D10 | `open` 的失败只影响工作区清单；`status`/`find` 仍可用 | 只读路径不能因为清单写失败而断掉 | 清单缺失时拒绝所有命令 |

## 4. 文件地图

| 文件 | 动作 | 作用 |
| --- | --- | --- |
| `packages/openfilm/src/workspace.mjs` | 新 | `WORKSPACE_SCHEMA/VERSION`、`workspaceFile`、`readWorkspace`、`openWorkspace`、`projectUsage`、`projectReport` |
| `packages/openfilm/src/workspace.test.mjs` | 新 | 清单创建/幂等/损坏/更新版本/并发/统计与锁 |
| `packages/openfilm/src/breakdown-cli.mjs` | 改 | 从 `workspace.mjs` 引入 `projectUsage`/`projectReport`；新增 `open`；帮助与分派 |
| `packages/openfilm/src/breakdown-cli.test.mjs` | 改 | `open` 的信封、人类行、退出码、不分析、不写 `promptedAt` |
| `packages/openfilm/bin/openfilm.mjs` | 改 | `USAGE` 的 `breakdown` 行加入 `open` |
| `packages/openfilm/manual/breakdown/SKILL.md` | 改 | 第一步 `open`；`card`/`index` 的使用边界 |
| `packages/openfilm/src/skills.test.mjs` | 改 | 断言技能正文与打印文本含 `breakdown open` |
| `docs/superpowers/specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md` | 改 | §5.2/§5.6/§5.8/§6.2/§6.5/§6.7/§6.10/§7/§9/§11/§12 |
| `docs/superpowers/plans/2026-11-25-breakdown-workspace-open.zh-CN.md` | 新 | 本文件 |

## 5. 模块设计

### 5.1 `workspace.json`

位置：`.film/analysis/workspace.json`（与证据同根，`analysisDir(project)` 已存在）。

```json
{
  "schema": "breakdown-workspace/0",
  "version": 1,
  "createdAt": "2026-11-25T10:12:03.000Z",
  "openfilm": "0.4.0"
}
```

- `version` 是**工作区布局版本**，与 `cards-index` 的 `version`、`summaryVersion` 无关。
- `promptedAt`（ISO 时间）只由 Studio 写；CLI 读到了也原样保留。
- 不写项目路径、不写统计、不写锁信息。
- 原子写：`writeAtomic(file, text + '\n')`；创建目录用 `mkdir(dirname(file), { recursive: true })`。
- 只新增，不覆盖：已存在且可解析则原样返回；损坏则重写并给 `warnings:['workspace-corrupt']`；`version > WORKSPACE_VERSION` 则不动并给 `warnings:['workspace-newer']`。
- 两个进程同时首次 `open`：都以相同内容写；`createdAt` 允许不同（后写者胜），文件始终是完整 JSON。

### 5.2 `projectReport(host)`

从 `statusCommand` 原样抽出，返回值只多不少：

```js
/**
 * @returns {Promise<{
 *   coverage: { analyzed: number, total: number, unanalyzedUsed: number },
 *   counts: Record<'none'|'running'|'partial'|'done'|'stale'|'failed', number>,
 *   unanalyzedUsed: string[],
 *   index: any,
 *   warnings: string[],
 *   used: { clips: number },
 * }>}
 */
export async function projectReport(host)
```

规则：

- `media = await host.media()`；`usage = projectUsage(host.project)`；`coverage = libraryCoverage(cards.raw, media, [...usage.byPath.keys()])`。
- `counts` 按 `stateOf(cards.get(path), file)` 逐项计数；`index = cards.raw.index ?? { state:'idle', done:0, total:0, by:'cli' }`。
- `warnings` 只含 `cards-index-corrupt`；工作区清单的告警由 `openWorkspace` 追加。
- `status` 的输出字段与人类行**逐字不变**；用现有 `breakdown-cli.test.mjs` 的 `status` 用例做回归。
- `find`/`index` 继续只用到 `projectUsage`，行为不变。

### 5.3 `openWorkspace(host)`

```js
export const WORKSPACE_SCHEMA = 'breakdown-workspace/0';
export const WORKSPACE_VERSION = 1;
export function workspaceFile(project): string   // join(analysisDir(project), 'workspace.json')
export async function readWorkspace(project): Promise<{ workspace, state: 'missing'|'ok'|'corrupt'|'newer' }>
export async function openWorkspace(host, {
  openfilm = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
} = {}): Promise<{
  file: string, created: boolean, workspace: any,
  coverage, counts, unanalyzedUsed, index, warnings,
}>
```

- 顺序：读/建清单 → `projectReport(host)`；清单创建失败直接抛错（由 CLI 映射为 `workspace-failed`）。
- `created` 只在本次真正写入时为 `true`；损坏重写算 `created:true` 且带 `workspace-corrupt` 告警（调用方以此决定是否弹窗）。
- **不调用** `host.cardsOf`、`engine.probe`、`index`；测试用一个“被调用就抛错”的假 host 证明。
- 不加锁；不写 `cards.json`；不写 `.lock`。

### 5.4 CLI `open`

```js
/** @param {Context} ctx @param {string[]} words */
async function openCommand(ctx, words)
```

- `open` 不接受位置参数；`--json`、`--help` 与其它子命令一致；带多余位置参数 → 退出 2。
- `project = lookProject([], ctx.cwd)`；找不到 → `noProject(ctx, 'open')`（退出 2，`next:["openfilm open <cwd>"]`）。
- `host = await ctx.makeHost({ project })`；`result = await openWorkspace(host)`。
- 人类行：

```text
project    G:\…\project_wingman
workspace  .film/analysis/workspace.json  opened
cards      12/28 analyzed · 16 unanalyzed · index idle
next       openfilm breakdown index --max-minutes=2
```

已存在时第二行是 `already open`；`total === 0` 时 `next` 为 `openfilm breakdown find --json`；有未分析素材时 `next` 为 `index --max-minutes=2`；全部已分析时为 `find --used --json`。
- JSON 信封：`schema/ok/command:'open'/project/created/workspace/coverage/counts/index/used/warnings/next/costMs`。
- 失败映射：写清单失败 → `error.code:'workspace-failed'`，退出 1。

### 5.5 `bin/openfilm.mjs`

只改用法文本，让顶层帮助列出 `open`：

```text
openfilm breakdown open|status|find|card|probe|index   what the footage is, from stored material cards (--json)
```

分派分支不需要改（`breakdown` 已整体转交）。

### 5.6 技能改动

`packages/openfilm/manual/breakdown/SKILL.md`（英文）：

- `## Before you choose` 第一条改为：

```md
- `openfilm breakdown open --json` once when you enter the material flow. It
  creates `.film/analysis/workspace.json` and reports `analyzed/total`; it
  never analyzes anything and is safe to run during a running analysis.
```

- 新增一段：

```md
## When the person asks to analyze
- `openfilm breakdown index --max-minutes=2 --json` (or `--wait` only when
  they asked for the whole library now). It stops with `index.state:"paused"`
  and can be run again.
- Never run `index` to answer "what is in my footage"; use `find` + `card`.
- A UI button or first-open dialog may start the same analysis. Do not start a
  second one; `busy` means one is already running.
```

- 保留“只 `card` 候选 3–8 个”“`index` 只在用户明确要求时”的现有规则。

## 6. `open` 命令规格

```bash
openfilm breakdown open [--json]
```

| 结果 | 人类输出 | JSON |
| --- | --- | --- |
| 首次 | `workspace … opened` | `created:true` |
| 已存在 | `workspace … already open` | `created:false` |
| 无媒体 | `cards 0/0` | `coverage.total:0` |
| 不是项目 | stderr + `next openfilm open <cwd>` | `ok:false,error.code:'no-project'`，退出 2 |
| 清单不可写 | stderr | `ok:false,error.code:'workspace-failed'`，退出 1 |

约束：

- **不**创建 `.film/analysis/.lock`；**不**创建 `.film/cards.json`；**不**写证据。
- 分析正在跑（锁存在）时 `open` 仍在 1 s 内返回。
- 重复调用幂等；`createdAt` 与 `promptedAt` 不被覆盖。

## 7. 状态、锁与失败模式

| 情况 | 行为 |
| --- | --- |
| `.film` 不存在 | `mkdir -p` 到 `.film/analysis`，写清单，`created:true` |
| `.film` 存在但没有 `workspace.json` | 视为首次，写清单，`created:true`（关键回归） |
| 清单损坏（非 JSON / schema 不符） | 重写，`created:true`，`warnings:['workspace-corrupt']` |
| 清单 `version` 更高 | 不覆盖，`created:false`，`warnings:['workspace-newer']`，统计照常 |
| 清单不可写（权限/只读盘） | `workspace-failed`，退出 1；`status`/`find` 不受影响 |
| 分析锁被占用 | `open` 不等待、不报错，照常返回 |
| `cards.json` 损坏 | `projectReport` 给 `warnings:['cards-index-corrupt']`，统计按空索引 |
| 两个窗口同时首次打开 | 两个 `createdAt` 之一胜出；文件完整；`promptedAt` 由 A 期端点二次读后写 |
| 项目没有媒体 | 清单仍创建；`total:0`，UI 不弹窗 |

## 8. 测试矩阵

| 层 | 文件 | 覆盖 |
| --- | --- | --- |
| 单元 | `src/workspace.test.mjs` | 清单创建、幂等、`.film` 但无清单、损坏、更新版本、并发、无媒体、统计与 `status` 一致、不写 `cards.json`/证据、锁被占用时不等 |
| 单元 | `src/breakdown-cli.test.mjs` | `open` 信封（created true/false）、人类行、`--json`、no-project 退出 2、拒绝位置参数、假 host 证明不调 `cardsOf`、不写 `promptedAt` |
| 单元 | `src/cards-store.test.mjs` | 现有用例继续通过（`stateOf`/`libraryCoverage` 未改） |
| 技能 | `src/skills.test.mjs` | 正文与打印文本含 `openfilm breakdown open`；`index` 仅在用户要求时 |
| 文档 | `pnpm check:docs` | 计划与新链接 |
| 真实项目 | 手工 | 见 §10 |

## 9. 任务清单

每个任务先写失败测试，再实现，再跑验证命令；通过后单独提交。

### T1 抽出 `projectReport` 与 `projectUsage`

- [x] 新增 `workspace.mjs`，把 `projectUsage` 移入；`projectReport(host)` 从 `statusCommand` 原样抽出。
- [x] `breakdown-cli.mjs` 改为引用；`status` 输出逐字不变；`find`/`index` 不变。
- [x] 现有 `breakdown-cli.test.mjs` 全绿。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
node --test packages/openfilm/src/workspace.test.mjs
```

提交：`Breakdown: share one project report between status and open`

### T2 工作区清单

- [x] `WORKSPACE_SCHEMA/VERSION`、`workspaceFile`、`readWorkspace`、`openWorkspace`；原子写、损坏重写、版本更高不动。
- [x] `workspace.test.mjs` 覆盖 §8 的全部单元用例，特别是“`.film` 在、清单不在 → created:true”和“锁被占时 `open` 不等”。

验证：

```bash
node --test packages/openfilm/src/workspace.test.mjs
```

提交：`Breakdown: keep a workspace manifest at the analysis root`

### T3 CLI `open`

- [x] `openCommand`、帮助、分派、信封、退出码；`bin` 的用法行。
- [x] `breakdown-cli.test.mjs` 增量；假 host 的 `cardsOf` 被调用即失败。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
node packages/openfilm/bin/openfilm.mjs breakdown --help
```

提交：`Breakdown: open the analysis workspace on entry`

### T4 技能

- [x] `SKILL.md` 第一步 `open`；“何时 `index`”一段；不改 `openfilm.json` 与技能顺序。
- [x] `skills.test.mjs` 增量断言。

验证：

```bash
node --test packages/openfilm/src/skills.test.mjs
node packages/openfilm/bin/openfilm.mjs skill openfilm/breakdown
```

提交：`Breakdown: teach agents to open the workspace first`

### T5 SPEC-014 回写

- [x] 按 §12 修改既有章节；新增 §7.5；A 期契约写入 §5.2/§5.6/§5.8/§9/§13。
- [x] 变更记录加一行，指向本计划。

验证：

```bash
pnpm check:docs
```

提交：`Docs: record the explicit workspace entry in SPEC-014`

### T6 验收

- [x] 真实项目（`project_wingman`，28 源）：
  - 首次 `open` 在 100 ms 量级完成，建出 `.film/analysis/workspace.json`；
  - 第二次 `open` 返回 `created:false`，`createdAt` 不变；
  - `cards.json` 的 mtime 不变、证据目录没有新版本；
  - 统计与 `status --json` 的 `coverage/counts` 逐项相等；
  - 在 `index` 运行中再跑一次 `open`，1 s 内返回。
- [x] 临时项目（无 `.film`）：`open` 后只有 `.film/analysis/workspace.json`，没有 `.lock`、没有 `cards.json`。
- [x] 全量验证。

验证：

```bash
pnpm typecheck
pnpm check:docs
pnpm check:pack
node scripts/audit-public.mjs --no-secrets
```

提交：`Breakdown: verify the workspace entry on a real project`

> 说明：`pnpm audit:public` 需要本机安装 gitleaks；未安装时先跑 `--no-secrets`，并把这一限制写进验收记录，不假装全量通过。

## 10. 验收与退出指标

1. 空项目（无 `.film`）跑 `open`：创建 `.film/analysis/workspace.json`，耗时 < 100 ms；目录里没有 `.lock`、没有 `cards.json`。
2. `.film` 已存在但无清单的老项目：`open` 返回 `created:true`，证明判定不依赖 `.film`。
3. 第二次 `open`：`created:false`；`createdAt`、`promptedAt` 原样保留。
4. 分析锁被占用时：`open` 在 1 s 内返回，不产生 `busy`。
5. `status --json` 与 `open --json` 的 `coverage.counts` 在真实项目上逐项一致。
6. `status`/`find` 在无清单项目上仍然零写盘（跑前跑后 `.film` 内容不变）。
7. 技能正文与打印文本都含 `openfilm breakdown open`；`index` 仍标注“只在用户明确要求时”。
8. `pnpm typecheck`、`pnpm check:docs`、`pnpm check:pack` 通过；`audit-public --no-secrets` 不因本轮改动新增告警。
9. 没有新增 Studio HTTP 路由、UI 组件或聊天引用改动（A 期契约不算实现）。

### 实测记录（2026-11-25，Windows 11 / Node 24.19）

| 场景 | 结果 |
| --- | --- |
| 空项目（只有 `film.html`，无 `.film`）首次 `open` | `created:true`，进程内 `costMs` 118 ms（含 Node 启动的墙钟约 0.5 s）；`.film` 下只有 `analysis/workspace.json`，无 `.lock`、无 `cards.json` |
| 同上第二次 `open` | `created:false`，`costMs` 104 ms，`createdAt` 不变 |
| 真实项目 `project_wingman`（28 源，`cards.json` 113 条目） | 首次 `open` `costMs` 335 ms、`created:true`；第二次 `costMs` 160 ms、`created:false`；`cards.json` 的 sha256 与 mtime 前后不变；`.film/analysis` 只多出 `workspace.json` |
| 真实项目 `status --json` vs `open --json` | `coverage` 与 `counts` 逐项相等（28/28，`done:28`，`used.clips:31`） |
| 无清单项目的 `status`/`find` | 退出 0，`.film` 文件哈希前后一致（零写盘） |
| `index --force --wait` 运行中（`.lock` 存在、`index.state:"running"`）跑 `open` | 进程内 124 ms、墙钟 503 ms 返回，`exit 0`，无 `busy`；分析随后 `done 2/2` |
| 关联测试 | `breakdown-cli`/`workspace`/`skills`/`cards-store`/`breakdown-host` 共 80 项全绿 |
| 全量检查 | `pnpm typecheck`、`pnpm check:docs`（29 文档 / 226 链接）、`pnpm check:pack` 通过；`audit-public --no-secrets` 无新增告警（8 条 private-path 告警均来自本计划之外的既有文档；本机未装 gitleaks，未跑密钥扫描） |

> 与计划的偏差：T1–T3 的实现落在同一批文件中，合并为一个提交 `Breakdown: open the analysis workspace on entry`；其余提交与计划一致。

## 11. 风险与开放问题

1. **并发首次打开**：两个请求可能都写清单。内容相同，最后写者胜；`createdAt` 以胜出者为准。弹窗去重由 A 期的 `promptedAt` 二次读后写负责，不在本轮。
2. **`open` 被误用为分析入口**：技能与帮助必须写清“`open` 不分析”；测试用假 host 防回归。
3. **只读项目/权限不足**：`open` 退出 1 但 `status`/`find` 仍可用；技能要说明这种项目只能读已有卡。
4. **工作区清单与证据版本混淆**：`workspace.version` 只是布局版本；`cards-index/0` 与 `summaryVersion` 各自独立，不要合并。
5. **以后加字段**：只加可选字段，不改已有语义；`version` 升级时写迁移，不在读路径上猜。
6. **Windows 上目录与文件同时被占用**：沿用 `writeAtomic` 的重试；`open` 不加锁，失败时重试一次再报 `workspace-failed`。
7. **Agent 重复调用**：幂等且毫秒级；技能写明“进入流程一次即可”，但不禁止重复。
8. **`.film` 被写进 git**：与本轮无关；`openfilm open` 已经在建 `.film/opened`，项目模板应继续忽略 `.film/`。

**开放问题**

- 未来是否给 `open` 加 `--analyze` 便捷开关？当前否决：会把 1+2 与 3 混在一个命令里。
- `workspace.json` 是否记录 `lastOpenedAt`？当前不加：没有消费方，且会让每次打开都写盘。

## 12. 回写 SPEC-014 的实施细化

只改事实与已定细节，不改方向：

- **§5.2**：工具条的状态芯片改为“分析 `analyzed/total`”按钮；删除“面板打开自动启动索引”。
- **§5.6**：索引状态与恢复增加“首次打开弹窗（仅当 `promptedAt` 缺失且有未分析素材）”“按钮触发”“busy 提示”。
- **§5.8**：数据流增加 `ProjectFrame → POST /workspace/open → openWorkspace → workspace.json`；分析由 `/files/analyze` 启动。
- **§6.2**：命令表新增 `open` 一行（写 `workspace.json`，不分析，S，不拿锁）；表下补一句“`open` 是进入流程的第一步”。
- **§6.5**：技能提纲第一步改为 `open`；增加“用户要求分析时才 `index`”。
- **§6.7**：把“面板触发是 A 期 UI 的事”改为“按钮/弹窗显式触发”，并写明不自动跑。
- **§6.10**：增加 `workspace-failed`、`workspace-corrupt`、`workspace-newer` 三种情况。
- **§7.5（新）**：`workspace.json` 的 schema、字段、创建/重写规则、与 `cards-index` 的关系。
- **§9**：A 期退出指标加入“首次打开弹窗一次”“按钮分析”“单素材分析”；B 期退出指标加入 `open`。
- **§11.2**：冷跑风险改写为“只在显式触发时发生”；删除“是否增加后台分析设置”的开放问题。
- **§12**：变更记录加一行，指向本计划。

## 13. A 期契约（不在本计划实现）

### 13.1 端点

```text
POST /api/projects/:id/workspace/open
  200 { workspace, created, shouldPrompt, coverage, counts, index }
  shouldPrompt = !workspace.promptedAt && coverage.total > 0 && coverage.analyzed < coverage.total

POST /api/projects/:id/workspace/prompted
  200 { workspace }        // 幂等；只在弹窗实际显示时调用；二次读后写，保留其它字段

POST /api/projects/:id/files/analyze
  body { scope: 'unanalyzed' | 'all' | 'path', path?, maxMinutes? = 2 }
  202 { run, total }; 409 { code: 'busy' }   // 复用 withAnalysisLock 与 index 的循环，不写第二份

POST /api/projects/:id/files/analyze/stop
  202 { stopped: boolean }                    // 文件之间协作式停止；不打断正在跑的能力
```

- `open` 用显式 POST，不挂在 `GET /api/projects/:id` 上：GET 不写盘。
- `ProjectFrame` 在项目 id 变化时调一次 `workspace/open`；`shouldPrompt` 为真才弹窗。
- 进度复用 `cards.json` 的 `index { state, done, total }` 与现有 `cards` 事件；不新增状态端点。

### 13.2 弹窗

- 标题：“分析素材工作区？”；正文按数据生成：“28 个素材中 12 个已分析。全部分析约需 N 分钟，可随时暂停。”
- 按钮：“现在分析”（→ `analyze { scope:'unanalyzed', maxMinutes:2 }`）/“稍后”（→ `workspace/prompted`）。
- 弹窗显示时即调用 `workspace/prompted`，刷新不重复弹；换机器也会记住（存在项目内）。
- 五语：`en/es/ja/ko/zh-CN`；文案键放现有 i18n 文件，中文只在 `zh-CN.ts`。
- 0 素材或全部已分析：不弹。

### 13.3 面板按钮

- 工具条：`分析 12/28`；点击 → `analyze { scope:'unanalyzed' }`；运行中 `分析中 15/28 · 暂停`；`busy` 显示“另一个分析正在进行”，不弹错误。
- 单素材：`ResourceInspector` 增加“分析这一段” → `analyze { scope:'path', path }`。
- 卡片面状态点与“未分析 N”筛选沿用 SPEC-014 §5.3/§5.4。
- **不再**在面板打开时自动启动索引；A 期退出指标相应改为“按钮点击后 ≤ 2 s 出现进度”。

## 14. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-25 | 初稿：显式 `open`、`workspace.json`、共享 `projectReport`、技能与 T1–T6；A 期弹窗/按钮契约。 |
| 2026-11-25 | T1–T6 完成：`workspace.mjs`、CLI `open`、技能、SPEC-014 回写与真实项目验收；实测记录见 §10。 |
