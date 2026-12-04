---
id: PLAN-2026-11-25-breakdown-tool-adapter
type: plan
status: 已完成
date: 2026-11-25
related: [SPEC-014, SPEC-013, RES-010, R-515]
---

# 实施计划：素材卡工具侧打通（openfilm 适配）

设计依据：[SPEC-014](../specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md) §4、§6、§7、§8，以及 [SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md) §9.1/§9.4。

> **回填（2026-12-04）**：工具侧已实现并合入 `dev`；原任务复选框未逐项维护，以 SPEC-014 的「实现进展」所列模块为准。
>
> 本文件只做**工具侧**：把 `packages/breakdown` 的卡与证据接进 `openfilm` CLI，让 Agent 能读、能筛、能按需建卡。**不做** Studio UI、`/files/cards`、素材库面板、聊天素材引用（SPEC-014 的 A 期与 D 期）。

## 0. 一句话

在 `openfilm` 里新增 `breakdown-host` 适配层、`.film/cards.json` 读模型、`openfilm breakdown` 五个只读/按需命令和一个核心技能；打包时把 `@openfilm/breakdown` 的源码 vendored 进 npm 包，保证 `npx openfilm` 与本地检出行为一致。

## 1. 范围与边界

**本计划内**

- `packages/breakdown` 的四个最小缝合点（探针落库、卡缓存标记、anchor 进卡、能力目录带失败模式）。
- `packages/openfilm/src/breakdown-host.mjs`：项目 → `SourceRef`、媒体枚举、provider/store/budget 装配、锁。
- `packages/openfilm/src/card-summary.mjs`：卡 → 用户层摘要（UI 与 CLI 共用，纯函数）。
- `packages/openfilm/src/cards-store.mjs`：`.film/cards.json` 的读写、合并、失效、原子写。
- `packages/openfilm/src/breakdown-cli.mjs`：`status` / `find` / `card` / `probe` / `index`。
- `bin/openfilm.mjs` 的命令注册、`OWN`、用法行；`manual/breakdown/` 技能与 `skills.mjs` 的挂载。
- 打包：vendor 生成脚本、`files`、`zod` 依赖、`pnpm check:pack` 与 tarball 安装验证。

**本计划外**

- SPEC-014 A 期：`/files/cards`、`api.cards`、`MediaPool` / `ResourceInspector`、索引芯片、i18n。
- SPEC-014 D 期：聊天 `file` ref 带卡、`origin` 与生成记录联动、保存库反查。
- 图片卡（RES-011 P0）、VAD 模型、ASR、VLM、语义标签。
- `--color-tree`：look 树仍归 color 插件（`openfilm color …`），`breakdown` 不重复造门面。
- `film.html` 格式、证据 schema、`look --json` 形状。

## 2. 已核对的事实

| 事实 | 位置 |
| --- | --- |
| 卡引擎已完整：`createBreakdown`、`materialize`、`registry`、预算 | `packages/breakdown/src/index.mjs`、`materialize.mjs` |
| 卡按 `sha256 × cap × paramsHash × inputFingerprint` 缓存；全命中时不重写卡 | `materialize.mjs:224-289`、`materialize.mjs:362-366` |
| `materialize` 不返回"是否全命中"，`capabilities()` 不含 `failureModes` | `materialize.mjs:322-370`、`index.mjs:57-66` |
| `runCapabilities` 只跑不落库，探针结果不会进 store | `execute.mjs:57-95` |
| 默认色彩卡 caps 为 `shots/stats/palette`，**不含 anchor**，因此 `labels.cast` 永远为空、`warmth` 不可得 | `caps/color/index.mjs:26`、`materialize.mjs:73` |
| ffmpeg provider 已实现 `frames` / `scenes` / `pcm` / `loudness` / `probe` | `providers/ffmpeg.mjs` |
| 包内没有 VAD 模型；缺 provider 时 `vad` 记录为 `unsupported` + `vad-model-missing` | `caps/audio/vad.mjs:18-27` |
| CLI 已有"先于全局 parseArgs 分派"的先例（`get`），退出码 0/1/2 | `bin/openfilm.mjs:190-205`、`bin/openfilm.mjs:189` |
| 媒体枚举与真实路径解析已有实现 | `studio/server/files.mjs:201`（`listFiles`）、`readable`、`kindOf` |
| `.film/media.json` 路径 → `f1-…`；`.film/media-made.json` 以 fp 为键 | `studio/server/media-index.mjs:39`、`studio/server/media-made.mjs:50-76` |
| 原子写与 Windows 重试已有实现 | `studio/server/atomic.mjs` |
| 项目定位已有实现 | `src/plugin-look.mjs:41`（`lookProject`） |
| 用量事实以 `lookWarnings` 的 clips 为准 | `src/look-json.mjs`、`src/look.mjs:255-262` |
| 技能挂载：`CORE_SKILLS` / `WITHOUT_PLUGINS` / `ownSkills` | `src/skills.mjs:681`、`:727`、`:731-742` |
| 技能测试固定列表 | `src/skills.test.mjs:386-393`、`studio/server/core-skills.test.mjs:22-32` |
| `openfilm` 是发布包；`@openfilm/breakdown` 是 `private: true`，未发布；`openfilm` 不依赖它 | 两个 `package.json` |
| `check:pack` 禁止 `workspace:` 范围、私有包、测试与 `scripts/` | `scripts/check-pack.mjs` |

## 3. 关键决策

| # | 决策 | 理由 | 备选（否决） |
| --- | --- | --- | --- |
| D1 | **prepack 时 vendor** `packages/breakdown/src` 到 `packages/openfilm/vendor/breakdown/`，并把 `zod` 加为 `openfilm` 的运行时依赖 | 不需要发布第二个 npm 包、不改 release 流程；源码可读、栈可追；`files` 能带上 vendor | 发布 `@openfilm/breakdown`（要 npm 所有权与发布流程）；esbuild 单文件（多一个构建工具，调试变差） |
| D2 | 在包里新增 `engine.probe(id, opts)`：跑能力并**按与 `materialize` 相同的键**落库 | 探针必须"写一次证据、读很多次"，键公式只能有一处 | 宿主复制 `cacheKey/paramsHash/inputFingerprint` 三行（会漂移） |
| D3 | `colorCardCaps` 加入 `'anchor'` | `warmth` 是 SPEC-014 §4.2 的必传字段，现状永远拿不到 | 宿主显式传 caps（其他宿主会不一致，卡定义漂移） |
| D4 | `.film/cards.json` 本阶段只由 CLI 写；未来 Studio 索引器复用同一模块与锁 | A 期不做，先让工具侧闭环；写入方唯一 | CLI 与未来的 Studio 各写一份（必然竞态） |
| D5 | 失效的**热判断**用 `size + mtime`；`fp` 只用于来源（`media-made.json`）与改名迁移 | `media-index` 自己就用 size+mtime 判断"要不要重读"；不必每次读卡都算 fp | 每次读卡都算 `f1-…`（多三次磁盘读） |
| D6 | `index` 本阶段**前台运行**，默认最多 2 分钟，到点写 `paused` 返回；`--wait` 取消时间上限 | 后台进程没有 UI 可看进度，失败也无人汇报；A 期的 Studio 索引器才负责后台化 | CLI 里 fork 守护进程（失败静默、锁更难收） |
| D7 | `breakdown` 在 `bin` 里**先于全局 `parseArgs` 分派**，子命令各自解析选项 | `find --music=20:50`（区间）与 `probe --music`（开关）同名不同型，全局选项表无法表达 | 改名 `--probe-music`（与 spec 的 Agent 用法不一致） |
| D8 | v0 只给**视频与声音**建卡；图片不进 `status` 计数、不进 `find`、`card` 明确报 `not-supported` | 图片卡（单帧 vs 多帧）仍是 open question；先不把未验证路径暴露给 Agent | 顺手把图片也扫了（会让 `total` 与"未分析"失真） |
| D9 | 探针只保留 `shots` / `vad` / `music`；look 树留给 `openfilm color` | 避免两个命令产出同一种树 | `probe --color-tree`（与 color 插件命名空间重叠） |
| D10 | 技能挂载：`CORE_SKILLS` 加 `breakdown`，`WITHOUT_PLUGINS` 加 `breakdown`，`edit.requires` 加 `breakdown`；不改任何既有 `openfilm.json` 的 `order` | edit 是默认打开的剪辑工作台；无插件时 CLI 仍是核心能力 | 只改 `CORE_SKILLS`（不授予，Agent 拿不到） |

## 4. 文件地图

| 文件 | 动作 | 作用 |
| --- | --- | --- |
| `packages/breakdown/src/caps/color/index.mjs` | 改 | `colorCardCaps` 加 `anchor` |
| `packages/breakdown/src/materialize.mjs` | 改 | 返回值加 `cached` |
| `packages/breakdown/src/index.mjs` | 改 | `capabilities()` 加 `failureModes`；新增 `probe()` |
| `packages/breakdown/test/card-caps.test.mjs` | 新 | 默认色彩卡含 `cast`/`warmth` 来源 |
| `packages/breakdown/test/probe-store.test.mjs` | 新 | 探针落库、键与 `materialize` 一致、不改变已存卡 |
| `packages/openfilm/src/inspect.mjs` | 改 | `inspectFile` 接受已知 `sha256`，避免热路径重复整文件哈希 |
| `packages/openfilm/scripts/sync-breakdown.mjs` | 新 | 复制 breakdown 源码；`--check` 检测漂移 |
| `packages/openfilm/package.json` | 改 | `files` 加 `vendor`；`dependencies` 加 `zod`；`prepare`/`prepack` 跑同步 |
| `packages/openfilm/.gitignore` | 改 | 忽略 `vendor/` |
| `packages/openfilm/src/breakdown-host.mjs` | 新 | 宿主适配 |
| `packages/openfilm/src/card-summary.mjs` | 新 | 卡 → 摘要 |
| `packages/openfilm/src/cards-store.mjs` | 新 | `cards.json` 读写 |
| `packages/openfilm/src/breakdown-cli.mjs` | 新 | 五个命令、信封、退出码 |
| `packages/openfilm/bin/openfilm.mjs` | 改 | `OWN`、用法行、分派 |
| `packages/openfilm/manual/breakdown/SKILL.md` | 新 | 技能正文（英文） |
| `packages/openfilm/manual/breakdown/openfilm.json` | 新 | 五语元数据，`order: 3` |
| `packages/openfilm/src/skills.mjs` | 改 | 三个常量/入口 |
| `packages/openfilm/plugins/edit/openfilm.json` | 改 | `requires` 加 `breakdown` |
| `packages/openfilm/src/skills.test.mjs` | 改 | 顺序与新技能断言 |
| `packages/openfilm/studio/server/core-skills.test.mjs` | 改 | "前五"列表与 canvas 下标 |
| `packages/openfilm/src/card-summary.test.mjs` | 新 | 公式与 `null` 规则 |
| `packages/openfilm/src/cards-store.test.mjs` | 新 | 读写/合并/损坏/失效 |
| `packages/openfilm/src/breakdown-host.test.mjs` | 新 | SourceRef、媒体枚举、来源、锁 |
| `packages/openfilm/src/breakdown-cli.test.mjs` | 新 | 五命令、信封、退出码、筛选 |

## 5. 模块设计

### 5.1 包内缝合点

```js
// packages/breakdown/src/index.mjs
capabilities(): { id, version, cost, confidenceCap, deps, failureModes }[]

/**
 * Run one capability and write its records to the store under the same cache
 * key materialize() would use. `target` defaults as materialize()'s:
 * clip for color caps, file for audio caps.
 * @returns {Promise<{ id: string, records: EvidenceRecord[], costMs: number }>}
 */
probe(id, { source, params?, target?, budget? }): Promise<...>
```

规则：

- `probe` 不读缓存（探针就是要重新看）；写入用 `version = (previous?.version ?? 0) + 1`。
- 目标与指纹必须与 `materializeOne` 逐字一致：`inputFingerprint({ target, tech: source.tech, duration: source.duration })`。
- `materialize` 增加 `cached: boolean`：所有卡对应的 caps 全部命中才为 `true`；空 caps 视为 `false`。
- `colorCardCaps = ['shots', 'stats', 'palette', 'anchor']`。

测试（`packages/breakdown/test/`）：

1. 默认 `materialize` 产生的色彩卡必有 `labels.cast.wb`（合成 provider）。
2. `engine.probe('shots', …)` 后，`store.get(cacheKey)` 能读到记录；随后 `materialize` 全命中、`cached:true`。
3. `capabilities()` 的每一项都有 `failureModes` 数组。
4. `probe` 不覆盖已有卡的 `costMs`。

### 5.2 `breakdown-host.mjs`

```js
export const ANALYSIS_DIR = '.film/analysis';
export function analysisDir(project): string
export async function loadBreakdown(): Promise<typeof import('../vendor/breakdown/index.mjs')>
export function sourceRefOf(asset, { path, abs, bytes }): SourceRef          // 纯函数
export function originOf({ made, role }): 'generated' | 'found' | 'reference' | 'example' | 'imported'
export async function createBreakdownHost({ project, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe',
  providers, vad, inspect = inspectFile, list = listFiles }) → BreakdownHost

/** @typedef {{
 *   project: string,
 *   engine: any,
 *   store: EvidenceStore,
 *   storeDir: string,
 *   media(): Promise<{ path, abs, size, mtime, kind }[]>,
 *   lookup(key, { sha256? }): Promise<{ path, abs, size, mtime, kind }>,
 *   sourceOf(file, { sha256? }): Promise<SourceRef>,
 *   recordsOf(sha256): Promise<EvidenceRecord[]>,
 *   madeOf(fp): string | undefined,
 *   cardsOf(source, { force?, budget? }): Promise<{ cards, skipped, costMs, cached }>,
 *   close(): Promise<void>
 * }} BreakdownHost */
```

装配规则：

- `store = createDirectoryStore({ dir: analysisDir(project) })`；目录按需创建（`mkdir -p`）。
- `providers = createFfmpegProviders({ ffmpeg, ffprobe })`；可选 `vad` 覆盖 `providers.audio.vad`。
- `engine = createBreakdown({ providers, store })`；默认预算 `createBudget({ level: 'L' })`，单次调用由调用方传入 `wallMs`。
- `media()`：`listFiles(project)` → 只保留 `video`/`audio`；`abs = readable(project, path)`；按路径排序。
- `lookup(key)`：
  - 形如 `/^[0-9a-f]{6,64}$/` → 在 `cards.json` 的 `sha256` 前缀里找；找不到 → `not-found`。
  - 否则按项目相对路径解析；绝对路径必须落在项目内；`listFiles` 里没有 → `not-media`。
- `sourceOf(file, { sha256 })`：`inspectFile(abs, { sha256 })`；`sha256` 已知时不再整文件哈希。
- `sourceRefOf`：
  - `id` = 项目相对 `/` 路径；`uri` = `pathToFileURL(abs).href`。
  - `sha256` / `bytes` / `duration` 来自 `AssetRecord` 与 `stat`。
  - `tech` 只映射 inspect 拿得到的字段：`width/height/fps/codec/audio{sr,ch,codec}`；缺的留空。
- `originOf`：`media-made.json` 的 `verb` 优先（`MADE` → `generated`，`FOUND` → `found`），其次 `inspect` 的角色（`reference`/`example`），其余 `imported`。
- `recordsOf(sha)`：`store.list({ source: sha })` → `sets.flatMap(s => s.records)`。
- `cardsOf(source, { force, budget })`：`engine.materialize(source, { force, budget })`；按 `inspect` 的 `video`/`hasAudio` 决定跑哪些 kind，缺流的一侧不跑，由调用方记 `no-video-stream` / `no-audio-stream`。

测试：

1. `sourceRefOf` 的字段映射（含无音轨、fps 缺失）。
2. `media()` 跳过 `.film`、隐藏目录、图片；符号链接用 `readable` 解析。
3. `originOf` 的四级优先级。
4. `lookup` 支持 sha 前缀、拒绝项目外绝对路径、`not-media`。
5. 锁：同一目录第二个 `withAnalysisLock` 等待超时后抛 `busy`；10 分钟前的锁可接管。

### 5.3 `card-summary.mjs`

```js
export const SUMMARY_VERSION = 1;
export function summarizeCard(card, records = null): ColorSummary | AudioSummary | null
export function summarizeColor(card, records = null): ColorSummary
export function summarizeAudio(card, records = null): AudioSummary
export function facetConfidence(records, caps): Confidence
```

色彩（全部 `null` 优先，不补 0）：

| 字段 | 公式 |
| --- | --- |
| `brightness` | `round(signature.Lp[1])`，`Lp` 缺失或非有限 → `null` |
| `warmth` | `clamp(round(300 * log2(wb[2] / wb[0])), -100, 100)`；`wb` 为 `[r,g,b]`，任一非正 → `null` |
| `saturation` | `round(chromaMean)` |
| `contrast` | `round1(contrast)` |
| `highlightsClippedPct` | `round1(clippedHiPct)` |
| `skinPct` | `round1(skinPct)` |
| `palette` | `labels.palette` 前 5 个合法 `#rrggbb`；无 → `[]` |
| `shots` | `signature.shotCount`；卡 warning 含 `no-scene-provider` → `null`（不写 0） |
| `confidence` | `facetConfidence(records, ['stats','palette','shots','anchor'])` |

声音：

| 字段 | 公式 |
| --- | --- |
| `speechPct` / `musicPct` / `silencePct` | `round1(ratio * 100)`；`musicPct` 先取 `shares.music`，缺则 `signature.musicRatio` |
| `loudnessLufs` / `truePeakDbfs` | `round1(...)` |
| `onsetsPerMin` | `round(...)` |
| `tempoBpm` | `round(signature.tempo)`；缺失 → `null` |
| `tempoAmbiguous` | `labels.tempoAmbiguous` 为 0/1 → 布尔；否则 `null` |
| `musicRuns` | `runs` 中 `labels.music === 1` 的 `[round1(start), round1(end)]` |
| `confidence` | `facetConfidence(records, ['probeAudio','loudness','silence','onset','tempo','music_activity'])` |

`facetConfidence`：

- 无记录 → `unverified`；全部 `unsupported` → `unsupported`；否则取所用记录中最弱者（`exact < estimated < model < hypothesis`）。
- `unsupported` / `unverified` 不参与排序，只在上面两条规则里出现。

测试：完整卡、缺 stats、缺 VAD、tempo 歧义、空 palette、`wb` 非正、`records=null`、输入卡不被修改（`Object.freeze` 深拷贝）。

### 5.4 `cards-store.mjs`

```js
export const CARDS_SCHEMA = 'cards-index/0';
export const CARDS_VERSION = 1;
export function cardsFile(project): string
export function emptyCards({ now = Date.now() } = {}): CardsIndex
export async function openCards(project): Promise<{
  raw: any,                       // 保留未知字段
  get(path): Entry | undefined,
  set(path, entry): void,
  patch(fields): void,
  flush(): Promise<void>,
  corrupt: boolean,
}>
export function stateOf(entry, { size, mtime }): 'none' | 'done' | 'partial' | 'stale' | 'failed'
export function libraryCoverage(index, usedPaths): { analyzed, total, unanalyzedUsed }
```

规则：

- 文件缺失/不可解析 → 空索引，`corrupt: true`（损坏），`index.state:'idle'`。
- 写入：`writeAtomic(cardsFile(project), JSON.stringify(raw, null, 2) + '\n')`；`rename` 失败按 `atomic.mjs` 的重试。
- 合并：`set(path, entry)` 把新条目并进旧条目（`{...old, ...entry}`），未知字段保留；顶层未知字段同样保留。
- 失效：`stateOf` 比较 `entry.size/mtime` 与当前 `stat`；不同 → `stale`（数值仍留在文件里，读取方按 `null` 展示）。
- `libraryCoverage`：`total` 只数视频/声音；`analyzed` = `done`；`unanalyzedUsed` = 被 `film.html` 用到且 `state` 为 `none`/`failed`/`stale` 的条目。
- 条目形状见 §6.4；`summaryVersion` 在顶层，落后时由下一次 `card`/`index` 重写该条。

### 5.5 `breakdown-cli.mjs`

```js
export const BREAKDOWN_HELP: string;
export async function breakdownCommand(argv, {
  run = 'openfilm',
  cwd = process.cwd(),
  makeHost = createBreakdownHost,
} = {}): Promise<{ code: 0 | 1 | 2, lines: string[] }>
```

- 先在 `argv[0]` 取子命令，再按子命令建 `parseArgs` 选项表（解决 D7 的 `--music` 同名冲突）。
- `--json` 时 stdout 只有一个 JSON 对象；否则输出人类行（英文）。错误在 `--json` 下也在对象里，非 JSON 时写 `stderr` 并给退出码。
- 退出码：`0` 成功（含空结果）、`1` 运行失败、`2` 用法/不是项目/参数错误。
- 所有写命令（`card`/`probe`/`index`）在 `withAnalysisLock` 内执行；`status`/`find` 不加锁、不写盘。

### 5.6 `bin/openfilm.mjs`

- `OWN` 加 `'breakdown'`（避免被插件命令解析吃掉）。
- `USAGE` 增加一行：`openfilm breakdown status|find|card|probe|index   what the footage is, from stored material cards (--json)`。
- 在 `get` 分支旁增加：

```js
} else if (RAW[0] === 'breakdown') {
  const { breakdownCommand } = await import('../src/breakdown-cli.mjs');
  const result = await breakdownCommand(RAW.slice(1), { run: RUN });
  for (const line of result.lines) console.log(line);
  process.exitCode = result.code;
}
```

- 不加进 `noFfmpeg()` 硬门禁：`status`/`find` 必须无 ffmpeg 也能用；缺工具时由 `card` 的 `coverage` 与 `warnings` 表达。

### 5.7 技能

`packages/openfilm/manual/breakdown/SKILL.md`（英文，frontmatter 只需 `name` + `description`）正文按 SPEC-014 §6.5 的提纲，额外写清：

- 只读 `find`/`status` 不写盘；`card` 会建卡；`probe` 会写证据；`index` 会写索引。
- `probe` 只给候选片段；`index` 只在用户明确要求时。
- `speechPct:null` ≠ 0%；`state:"stale"` 不得引用数值；`no-scene-provider` 时镜头数为 `null`。
- 结论引用格式：`path（sha 前 12 位，实测/估计）`。
- 本版本的卡只覆盖视频与声音，图片不在内。

`manual/breakdown/openfilm.json`：五语 `title`/`summary`/`details`，`order: 3`，`icon` 与 media 区分（如 `scan`）。**不改** canvas / color 插件的 `order`；Studio 目录同序时按名字排序，`breakdown` 在 `color` 前。

`skills.mjs` 三处：

```js
export const CORE_SKILLS = Object.freeze(['film', 'media', 'breakdown', 'canvas']);
export const WITHOUT_PLUGINS = Object.freeze(['film', 'media', 'breakdown']);
```

`plugins/edit/openfilm.json` 的 `requires` 追加 `"breakdown"`（放在 `media` 之后）。

测试改动（是规格变更，不是顺手改测试）：

- `src/skills.test.mjs:389`：期望 uid 序列改为 `film, media, breakdown, canvas, color`。
- `studio/server/core-skills.test.mjs:22-32`：列表取前五；color 从 `core[3]` 变 `core[4]`。
- 新增断言：无插件时 `promptSkills` 含 `breakdown`；edit 打开时也含；`openfilm skill openfilm/breakdown` 可打印且含 `` `openfilm breakdown find` ``。

### 5.8 打包

`packages/openfilm/scripts/sync-breakdown.mjs`：

- 源：`packages/breakdown/src/**/*.mjs`（48 个文件，约 280 KB）。
- 目标：`packages/openfilm/vendor/breakdown/src/…`，逐字节复制；不改 import（`zod` 保持包名）。
- `--check` 对比每个文件的 sha256 与缺/多文件，漂移则退出 1；`--force` 清空目标再复制。
- `package.json`：
  - `"files"` 加 `"vendor"`；
  - `"dependencies"` 加 `"zod": "^4.6.6"`；
  - `"prepare": "node scripts/sync-breakdown.mjs && npm run build:ui"`；
  - `"prepack": "node scripts/sync-breakdown.mjs && node scripts/product.mjs official"`。
- `.gitignore` 加 `vendor/`（生成物不进 git）。
- `breakdown-host.mjs` 用 `loadBreakdown()` 动态 import `../vendor/breakdown/index.mjs`；缺失时给出可执行的修复提示（`pnpm install` 或直接跑同步脚本）。

## 6. 命令规格

### 6.1 `status`

```bash
openfilm breakdown status [--json]
```

- 读 `cards.json` + `film.html` 用量；不写盘。
- `coverage = { analyzed, total, unanalyzedUsed }`。
- 人类行：项目路径、`analyzed/total`、`stale`/`failed` 计数、索引状态、未分析但已用的路径（最多 5 条）、`next` 建议。

### 6.2 `find`

```bash
openfilm breakdown find [filters] [--json]
```

| 选项 | 含义 |
| --- | --- |
| `--used` / `--unused` | `film.html` 是否用到（`used.clips > 0`） |
| `--origin generated,found,imported,reference,example` | 逗号分隔 |
| `--kind video,audio` | 逗号分隔 |
| `--min-duration=SEC` / `--max-duration=SEC` | 闭区间 |
| `--luma=MIN:MAX` / `--warmth=MIN:MAX` / `--speech=MIN:MAX` / `--music=MIN:MAX` | 数值区间；对应值 `null` 的条目不匹配 |
| `--warnings` / `--no-warnings` | 有/无告警 |
| `--analyzed` / `--unanalyzed` | `done`/`partial` 与 `none`/`failed`/`stale` |
| `--q=TEXT` | 只匹配文件名（不区分大小写） |
| `--sort=path,duration,luma,warmth,speech,music,used` | 默认 `path`；`used` 降序；空值恒排最后 |
| `--limit=N` / `--all` | 默认 50 |

空结果 `ok:true`，`media: []`。

### 6.3 `card`

```bash
openfilm breakdown card <path 或 sha 前缀> [--force] [--json]
```

- 缺卡则建两张卡（或按流存在的单张），写证据 store 与 `cards.json`。
- `cached` 来自 `materialize` 的 `cached`；`--force` 重跑所有 caps。
- `coverage` 为该卡的 `{color, audio}`；`cards` 原样回两张 `material-card/0`。
- 证书失败（路径不在项目内、sha 找不到）→ `not-media` / `not-found`，退出 1。
- 图片 → `not-supported`，退出 1。

### 6.4 `probe`

```bash
openfilm breakdown probe <path> --shots|--vad|--music [--budget M] [--max-seconds 120] [--json]
```

- 至少一个探针开关；没有 → 退出 2 并打印三个开关。
- 默认 `--budget M`、`--max-seconds 120`；`--budget XL` 在 stderr 打一行成本提示。
- 结果：`{ command:'probe', probe, media:{path,sha256}, cost, evidence:[{cap,version,confidence,m}], warnings, costMs }`。
- 探针**不写** `cards.json`；`card` 的已存数值不变。
- 无 VAD provider 时 `--vad` 成功返回 `confidence:'unsupported'` + `vad-model-missing`（`ok:true`，不伪造 0）。

### 6.5 `index`

```bash
openfilm breakdown index [--wait] [--max-minutes=2] [--force] [--json]
```

- 媒体 = `assets/` 下视频与声音；排序"已用优先，其次路径"。
- 每完成 8 个或 2 秒 flush 一次 `cards.json`，`index.state` 走 `running → paused|done`。
- 到 `--max-minutes` 停下写 `paused` 并 `ok:true`；`--wait` 取消上限（仍受顶层预算/进程约束）。
- 本阶段**不 fork 后台进程**（D6）；文档与技能都写清"命令会占用终端直到到点或完成"。

### 6.6 信封

```json
{
  "schema": "openfilm.breakdown/0",
  "ok": true,
  "command": "find",
  "cached": true,
  "costMs": 4,
  "coverage": { "analyzed": 42, "total": 113, "unanalyzedUsed": 2 },
  "warnings": [],
  "next": ["openfilm breakdown card assets/interview-01.mp4 --json"]
}
```

- 失败：`{ schema, ok:false, command, error:{ code, message } }`；`code` ∈ `no-project` / `not-media` / `not-found` / `not-supported` / `no-provider` / `analysis-failed` / `budget-exceeded` / `busy`。
- `cached`：`status`/`find` 恒 `true`（只读）；`card` 看 materialize；`probe` 恒 `false`；`index` 看整轮是否全部命中。
- `next` 只给命令，不给评价。

### 6.7 条目形状

```json
{
  "fp": "f1-3a9c2e7b5d104f8a9c2e7b5d104f8a9c",
  "sha256": "9f2c4b7a…",
  "size": 128334112,
  "mtime": 1763270400000,
  "kind": "video",
  "duration": 214.6,
  "origin": "imported",
  "state": "done",
  "at": "2026-11-25T09:06:40.000Z",
  "costMs": 19820,
  "warnings": [],
  "coverage": {
    "color": { "ran": ["shots", "stats", "palette", "anchor"], "skipped": [], "reasons": {} },
    "audio": { "ran": ["probeAudio", "loudness", "silence", "stereo", "hpss", "onset", "tempo", "music_activity"], "skipped": [], "reasons": {} }
  },
  "color": { "brightness": 46, "warmth": -18, "saturation": 21, "contrast": 12.4, "highlightsClippedPct": 0.8, "skinPct": 4.1, "palette": ["#1a1c22", "#5a4c3d", "#c8b79a", "#2f3a44", "#6b6f72"], "shots": 7, "confidence": "exact" },
  "audio": { "speechPct": null, "musicPct": 3, "silencePct": 12, "loudnessLufs": -17.3, "truePeakDbfs": -1.2, "onsetsPerMin": 34, "tempoBpm": null, "tempoAmbiguous": null, "musicRuns": [[0, 12.4], [18, 44.2]], "confidence": "estimated" }
}
```

`find` 的 `media[]` 就是该条目加上 `used: { clips }`。

## 7. 状态、锁与失败模式

| 情况 | 行为 |
| --- | --- |
| 不是项目（无 `film.html`） | `no-project`，退出 2，`next` 给 `openfilm open <folder>` |
| 缺 ffmpeg/ffprobe | `status`/`find` 正常（读已有卡）；`card` 得到 `coverage.reasons` 里的 `error: spawn … ENOENT`，`state:'partial'`，`ok:true` |
| 无 VAD 模型 | `speechPct:null` + `vad-model-missing`，绝不写 0 |
| 文件被改 | 读取时 `state:'stale'`；`card --force` 重算 |
| 两个进程写 | `.film/analysis/.lock`（pid + 时间）；等 10 s 仍占用 → `busy`；锁超过 10 分钟可接管 |
| `cards.json` 损坏 | 当空索引读，`warnings:['cards-index-corrupt']`；下一次写命令重建条目 |
| 探针超时 | `budget-exceeded`，不写半份证据（先跑完再统一 `put`） |
| 索引到点 | `index.state:'paused'`，已完成的条目全部落盘 |

## 8. 测试矩阵

| 层 | 文件 | 覆盖 |
| --- | --- | --- |
| 包 | `packages/breakdown/test/card-caps.test.mjs` | anchor 进卡、默认卡有 cast、`cached` 标记 |
| 包 | `packages/breakdown/test/probe-store.test.mjs` | 探针落库、键一致、不覆盖卡 |
| 单元 | `src/card-summary.test.mjs` | 公式、`null`、置信聚合、纯函数 |
| 单元 | `src/cards-store.test.mjs` | 读写、合并、未知字段、损坏、失效、原子写 |
| 单元 | `src/breakdown-host.test.mjs` | SourceRef、媒体枚举、来源、查找、锁 |
| 单元 | `src/breakdown-cli.test.mjs` | 五命令、筛选、排序、信封、退出码；合成 provider + 临时项目，无 ffmpeg |
| 集成 | 真实项目手工 | `find` 与 `look` 用量一致；`probe --shots` 与 `clip-tools.shotTimes` ±1 帧；缓存热路径延迟 |
| 文档 | `pnpm check:docs`、`pnpm audit:public` | 新文档登记、技能英文 |
| 打包 | `pnpm check:pack`、临时目录 `npx` | vendor + zod 可解析 |

CLI 测试的注入点：`breakdownCommand(argv, { cwd, makeHost })`，`makeHost` 返回

```js
{
  project: tmp,
  engine: createBreakdown({ providers: syntheticProviders, store: createMemoryStore() }),
  store, storeDir,
  media: async () => [...],
  lookup: async (key) => ...,
  sourceOf: async (file) => syntheticSource(...),
  recordsOf: async () => [...],
  madeOf: () => undefined,
  cardsOf: async () => ({ cards, skipped: [], costMs: 1, cached: true }),
  close: async () => {},
}
```

## 9. 任务清单

每个任务先写失败测试，再实现，再跑验证命令；通过后单独提交。

### T1 包的缝合点

- [ ] `colorCardCaps` 加 `anchor`；`materialize` 返回 `cached`；`capabilities()` 带 `failureModes`；新增 `engine.probe`。
- [ ] 新增 `card-caps.test.mjs`、`probe-store.test.mjs`。

验证：

```bash
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
```

提交：`Breakdown: surface probe persistence, anchor cards and failure modes`

### T2 vendor 与依赖

- [ ] `scripts/sync-breakdown.mjs`（`--check`/`--force`）、`.gitignore`、`files`、`zod`、`prepare`、`prepack`。
- [ ] `breakdown-host.mjs` 的 `loadBreakdown()` 缺失时给可执行提示。

验证：

```bash
node packages/openfilm/scripts/sync-breakdown.mjs
node packages/openfilm/scripts/sync-breakdown.mjs --check
```

提交：`Breakdown: vendor the evidence package into openfilm`

### T3 `card-summary.mjs`

- [ ] 实现三个导出与 `SUMMARY_VERSION`。
- [ ] `card-summary.test.mjs` 覆盖 §8 的全部用例。

验证：

```bash
node --test packages/openfilm/src/card-summary.test.mjs
```

提交：`Breakdown: summarize material cards for people and agents`

### T4 `cards-store.mjs`

- [ ] `openCards` / `stateOf` / `libraryCoverage` / 原子写 / 未知字段保留。
- [ ] `cards-store.test.mjs`。

验证：

```bash
node --test packages/openfilm/src/cards-store.test.mjs
```

提交：`Breakdown: keep the cards index as a derived read model`

### T5 宿主适配

- [ ] `breakdown-host.mjs`：`sourceRefOf`、`originOf`、`media`、`lookup`、`sourceOf`、`recordsOf`、`cardsOf`、`withAnalysisLock`。
- [ ] `inspectFile` 接受已知 `sha256`。
- [ ] `breakdown-host.test.mjs`。

验证：

```bash
node --test packages/openfilm/src/breakdown-host.test.mjs packages/openfilm/src/inspect.test.mjs
```

提交：`Breakdown: adapt openfilm projects to the evidence package`

### T6 CLI 骨架与 `status`

- [ ] `breakdown-cli.mjs`：帮助、子命令分发、信封、错误码、`status`。
- [ ] `bin/openfilm.mjs`：`OWN`、`USAGE`、分派分支。
- [ ] `breakdown-cli.test.mjs` 的 `status` 用例与退出码。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
node packages/openfilm/bin/openfilm.mjs breakdown --help
```

提交：`Breakdown: add the openfilm breakdown command`

### T7 `find`

- [ ] 全部筛选、排序、`--limit`/`--all`、用量 join、空结果。
- [ ] 测试：`--used` 与 `look` 计数一致；`--speech=0:100` 不含 `speechPct:null`。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
```

提交：`Breakdown: find footage by card facts`

### T8 `card`

- [ ] 建卡、`--force`、sha 前缀、`cached`、`cards.json` 条目写入、锁。
- [ ] 测试：热路径 `cached:true`；探测前后卡数值不变。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
```

提交：`Breakdown: build and store a material card on demand`

### T9 `probe`

- [ ] 三个开关、预算/秒数、证据落库、VAD 缺失的诚实返回、`cards.json` 不变。
- [ ] 测试：`probe --shots` 后 `card` 仍返回旧 `costMs`；`probe` 无开关退出 2。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
```

提交：`Breakdown: probe finalists without changing their cards`

### T10 `index`

- [ ] 批量、flush、`--max-minutes`、`--wait`、`--force`、`paused`/`done`。
- [ ] 测试：3 个合成文件 → `done`；上限 0 → `paused` 且已写部分条目。

验证：

```bash
node --test packages/openfilm/src/breakdown-cli.test.mjs
```

提交：`Breakdown: index a project's footage with a time budget`

### T11 技能与挂载

- [ ] `manual/breakdown/SKILL.md` + `openfilm.json`。
- [ ] `CORE_SKILLS` / `WITHOUT_PLUGINS` / `edit.requires`。
- [ ] 两个技能测试更新。

验证：

```bash
node --test packages/openfilm/src/skills.test.mjs
node --test packages/openfilm/studio/server/core-skills.test.mjs
node packages/openfilm/bin/openfilm.mjs skill openfilm/breakdown
```

提交：`Breakdown: teach agents to read footage cards`

### T12 打包与验收

- [ ] `pnpm check:pack`；tarball 装到临时目录，验证 `vendor` + `zod` 可加载、`openfilm --version` 正常。
- [ ] 真实项目跑 `status`/`find`/`card`/`probe`/`index`；记录热/冷路径耗时。
- [ ] SPEC-014 的实施细化回写（见 §12）。

验证：

```bash
pnpm check:pack
pnpm typecheck
pnpm check:docs
pnpm audit:public
```

提交：`Breakdown: verify the packaged command end to end`

## 10. 验收与退出指标

1. 真实项目（≥10 个视频/声音，优先复用 RES-010 的 113 源语料）：
   - `openfilm breakdown index --wait` 写全 `.film/analysis/` 与 `.film/cards.json`；
   - 第二次 `find` 在 2 s 内返回，`cached:true`；
   - `card` 热路径 1 s 内返回。
2. `find --unused` 的计数与 `openfilm look --json` 的 clips 用量一致。
3. `probe --shots` 的切点与 `clip-tools.shotTimes` 在三段真实素材上逐点相差 ≤ 1 帧。
4. `probe` 前后，`cards.json` 里该文件的 `color`/`audio` 数值不变。
5. `openfilm skills` 列出 `openfilm/breakdown`；无插件时 `openfilm` 的系统提示也列出；`openfilm skill openfilm/breakdown` 打印正文。
6. 缺 VAD 时 `speechPct:null` + `vad-model-missing`；缺 ffmpeg 时 `status`/`find` 仍可用。
7. `pnpm check:pack` 通过；从 tarball 安装后 `npx openfilm breakdown status` 可运行。
8. `pnpm typecheck`、`pnpm check:docs`、`pnpm audit:public` 通过。
9. 没有新增 Studio HTTP 路由、UI 组件或聊天引用改动。

## 11. 风险与开放问题

1. **vendor 漂移**：生成物不进 git，靠 `prepare`/`prepack` 与 `--check` 保证。CI 若在不跑 `prepare` 的环境里跑单测，`loadBreakdown()` 的提示要能直接指向修复命令。
2. **anchor 进卡的成本**：多一次像素遍历，但帧已 memo；在 113 源上复测冷跑总时长，若增幅 > 10%，把 anchor 的 `stride` 参数显式调大。
3. **`scenes` 是全片解码**：卡冷跑的大头。`index` 的 2 分钟上限是产品保护，不是性能承诺。
4. **锁的跨平台**：Windows 上删除被占用的锁文件可能 EPERM；`withAnalysisLock` 用 `writeAtomic` 的同一套重试。
5. **`--music` 同名**：只能靠"子命令各自 `parseArgs`"解决；以后加子命令时不要把它并回全局选项表。
6. **index 前台运行**：与 SPEC-014 §6.2 "默认不阻塞"不同（D6）。A 期 Studio 索引器落地前，这是有意的偏差，必须写进技能，避免 Agent 以为命令立刻返回。
7. **整文件哈希**：首次 `card`/`index` 必须算 `sha256`；热路径靠 `cards.json` 已有的 sha + size/mtime。若未来加"仅凭 fp 建卡"，必须单独评审缓存键。
8. **镜头数语义**：`signature.shotCount` 是"段数"（切点 + 1），与 `runs` 对齐；技能不写"切点数"，避免和 `clip-tools` 的口径混淆。
9. **`cards.json` 体积**：500 条约 300–500 KB；`find` 一次读入可接受。超过 2000 条再考虑分片。
10. **图片**：v0 明确不建卡；若用户问"这张图什么颜色"，技能应回答"当前版本不分析图片"，而不是让 Agent 猜。

## 12. 回写 SPEC-014 的实施细化

计划实现时同步修改 SPEC-014（只改事实与已定细节，不改方向）：

- §6.2 / §6.7：`index` 本阶段前台运行、`--wait` 取消时间上限；后台索引归 A 期 Studio。
- §6.2：`probe` 去掉 `--color-tree`；look 树仍由 `openfilm color` 提供。
- §6.5：技能 `order: 3`；**不改** canvas/color 的 `order`（现状 canvas 插件 2、color 插件 3，目录同序按名字排）。
- §6.10：`no-project` 的退出码改为 2，与 CLI 现有契约（"2 not a project"）一致。
- §7.3：热失效判断用 `size + mtime`，`fp` 只用于来源与迁移。
- 变更记录加一行，指向本计划。

## 13. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-25 | 初稿：工具侧范围、包内四个缝合点、vendor 打包、宿主适配、摘要与读模型、五个命令、技能、T1–T12 任务与验收。 |
