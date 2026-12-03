---
id: PLAN-2026-11-27-range-and-derived-assets
type: plan
status: 已完成
date: 2026-11-27
related: [SPEC-019, SPEC-017, SPEC-018, RES-020, R-519, R-520, R-521]
---

# 实施计划：素材区间与派生资产

Spec：[SPEC-019 素材范围与派生资产](../specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)
依赖：[SPEC-017](../specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md) 的消费门、[SPEC-018](../specs/2026-11-27-complete-card-enrichment-design.zh-CN.md) 的完整卡与预算、[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md) 的证据包契约。

> 分支：`feat/R-511-rea-capability-transfer`，作为 SPEC-016/017/018/019 机械层大版本的一部分落地。
> 范围：本计划落地 SPEC-019 的 **M1（区间证据与查询）与 M2（派生资产与回收）**；M3（Studio API/UI、B 类配方、跨项目仓库）按 §4 顺延。
> 硬约束：区间不产生新文件；源 sha256 不变；派生件必须有 `derivedFrom + recipe + generation`；同 key 幂等；LLM 只提案，工具才执行；缺测不补零。

## 0. 交付定义

| 问题 | 命令 / 字段 |
| --- | --- |
| 这条素材哪几段能用、为什么？ | `openfilm breakdown ranges <path> --json` → `ranges[]`（`t0/t1`、`claim`、`confidence`、`boundary`、`evidenceIds`、`warnings`） |
| 区间里的边界、响度、语音、镜头是什么？ | `probe --cap range.boundary\|range.loudness\|range.speech\|range.shots --range t0:t1` |
| 这条素材在成片里被用了哪一段？ | `status` / `workspace` 的 `byRange`（`media/a.mp4#3200-6800`） |
| 谁提出了区间、确认了吗？ | `propose` / `confirm` / `reject` + `.film/proposals.json` |
| 物化出哪个文件、从哪来、第几代？ | `derive` → `derived-asset/0` 与 `.film/derived.json` |
| 重复物化会不会多出文件？ | 同 `derivationKey` 返回同一 id/path，`cached: true` |
| 派生件能不能安全清理？ | `derive --gc --dry-run`、`derive --rm <id>` 只删未被引用的派生件 |

**不交付**：Studio 区间条与物化按钮、B 类配方（响度归一/裁切）、C 类内容修改、跨项目内容寻址仓库、真实 VAD/VLM 区间语义。

## 1. 任务（M1–M2，按 TDD 顺序）

### 1.1 区间 schema 与身份

- [x] 新建 `packages/breakdown/src/schema/range.mjs`
  - `RangeRefSchema`（`range-ref/0`）：`source{sha256,path?,duration}`、`t0/t1`、`frames{t0,t1,fps,deltaMs}`、`boundary{mode,confidence,warnings}`。
  - `RangeProposalSchema`（`range-proposal/0`）：`source`、`range`、`claim`、`confidence`、`because`、`evidenceIds[]`、`competing[]`、`createdBy`、`createdAt`。
  - `DerivedAssetSchema`（`derived-asset/0`）与 `DerivedIndexSchema`（`derived-index/0`）：`derivedFrom`、`recipe`、`generation`、`createdBy`、`license`、`synthetic`。
  - `normalizeRange({ t0, t1, duration, fps, mode })`：毫秒归一、帧对齐、`deltaMs`、越界/倒置/过短报错、`range-not-frame-aligned` 警告。
  - `derivationKey({ parentSha256, t0, t1, recipe })`：`sha256(parent + ms(t0) + ms(t1) + recipe.id@version + canonicalJson(params))`；`derivedId = drv_ + key.slice(0,16)`。
- [x] 新建 `packages/breakdown/test/range.test.mjs`
  - 归一化：毫秒、帧对齐、越界、倒置、最小长度。
  - `derivationKey`：参数顺序无关、同 key 幂等、配方版本变化换 key。
  - schema 解析：缺 `derivedFrom/recipe/generation` 的派生件非法。
- [x] `packages/breakdown/src/schema/index.mjs` 注册四个 schema；`src/index.mjs` 导出公共函数。

### 1.2 区间 cap

- [x] 新建 `packages/breakdown/src/caps/video/range-boundary.mjs`
  - 只解码首尾窗口：帧对齐、首尾黑帧、淡入淡出、音频切点（过零/爆音）。
  - `confidence: exact` 仅当帧率已知且所有帧检查完成；缺帧 provider 时为 `unsupported`，缺帧率时为 `estimated`。
- [x] 新建 `packages/breakdown/src/caps/audio/range-loudness.mjs`
  - 区间 PCM → 集成响度/true peak；没有精确 provider 时 `estimated` + `loudness-approximated`。
- [x] 新建 `packages/breakdown/src/caps/audio/range-speech.mjs`
  - 有 VAD provider：与区间相交的语音段、`speechPct`、首尾是否切在语音中段；无 provider：`unsupported` + `vad-model-missing`。
- [x] 新建 `packages/breakdown/src/caps/video/range-shots.mjs`
  - 依赖 `shots`，把镜头切点过滤到区间内；`shots` 不可用时 `unsupported`。
- [x] `caps/video/index.mjs`、`caps/audio/index.mjs` 注册，但不进默认卡。
- [x] 新建 `packages/breakdown/test/range-caps.test.mjs`：合成帧/PCM 的首尾黑帧、淡入、切点、无 VAD、镜头过滤。

### 1.3 引擎与宿主

- [x] `executeCaps` 把已完成的记录放进共享 `derived`（`records:<capId>`），供依赖 cap 读取，不额外解码。
- [x] `engine.probe(id, { source, target, force })`：`target.type === 'range'` 时缓存键含 `rangeKey`；命中返回 `cached: true`，否则写新版本。
- [x] `breakdown-host.mjs`：`probe(id, { source, range, level, wallMs })` 构造 `{type:'range',t0,t1}`；`range.*` 没有区间时报 `HostError('invalid-range')`。
- [x] 测试：同区间二次 probe 命中、不同区间不命中、源 sha 变化失效。

### 1.4 CLI 区间命令

- [x] `probe` 增加 `--range t0:t1`；信封增加 `target` 与 `cached`。
- [x] `ranges <path> [--used] [--claimed <claim>] [--include-proposed] [--limit N]`：读已存证据，按 `(t0,t1)` 分组，弱置信度聚合，附 `used` 计数与 `next`。
- [x] `propose <path> --from --to --claim --because [--evidence]… [--confidence]`：写 `range.proposal` 证据与 `.film/proposals.json`（`proposed`）。
- [x] `confirm <proposalId>` / `reject <proposalId> [--because]`：只迁移状态，不物化。
- [x] 测试：`ranges` warm 读取、`--used` 过滤、提案状态机、非法迁移。

### 1.5 使用统计与卡摘要

- [x] `workspace.projectUsage` 增加 `byRange`（解析 `film.html` 的 `#t=`；无片段记整片）。
- [x] `status`/`workspace` 的 JSON 加 `byRange`（加性，不改旧字段）。
- [x] `cards.json` 条目增加可选 `ranges{confirmed,used,proposed,derived}`；`index`/`propose`/`derive` 刷新摘要。
- [x] 测试：`byRange` 与 `#t=` 一致；卡片摘要不覆盖未知字段。

### 1.6 派生资产

- [x] 新建 `packages/openfilm/src/derived-store.mjs`：`.film/derived.json`（`derived-index/0`）、原子写、损坏读空并报告。
- [x] 新建 `packages/openfilm/src/derive.mjs`
  - `recipe` 注册表 v1：`trim`（A）、`trim-audio`（A）；`copy` 只在校验通过时使用，否则 `copy-fallback`。
  - `deriveAsset({ project, source, range, recipe, params, confirm, allowGeneration, run })`：幂等、临时文件 + 原子 rename、sha256/bytes、血统、代次上限 2。
  - `deriveList` / `deriveShow` / `removeDerived` / `collectGarbage`：只删未被引用的派生件，源永不删除。
- [x] CLI：`derive <path> --from --to --recipe [--mode] [--confirm] [--allow-generation]`、`derive --list/--show/--rm/--gc [--dry-run]`；错误码 `invalid-range`、`source-changed`、`needs-confirmation`、`generation-limit`、`already-exists`、`ffmpeg-missing`。
- [x] 测试：注入 runner 物化、同 key 幂等、源 sha 不变、父源变化、代次上限、GC 引用保护。

### 1.7 导出、文档与发布

- [x] `packages/breakdown/src/index.mjs` 与 `schema/index.mjs` 导出；`node packages/openfilm/scripts/sync-breakdown.mjs`。
- [x] 回填 SPEC-019「实现进展」与 README 状态；本计划勾选并标 `已完成`。
- [x] 新增 changeset：`openfilm` minor（机械层大版本，0.4.0 → 0.5.0）。
- [x] `node scripts/check-docs.mjs`、相关测试、两个 typecheck、vendor check 全绿。

## 2. 关键接口

```js
// packages/breakdown/src/schema/range.mjs
export function normalizeRange({ t0, t1, duration, fps, mode }); // { t0, t1, frames?, boundary, warnings }
export function derivationKey({ parentSha256, t0, t1, recipe });  // hex
export const RangeRefSchema, RangeProposalSchema, DerivedAssetSchema, DerivedIndexSchema;

// packages/breakdown/src/index.mjs
engine.probe(id, { source, target: { type: 'range', t0, t1 }, force }); // { records, cached }

// packages/openfilm/src/derive.mjs
export async function deriveAsset(options); // { asset, cached, costMs }
export async function collectGarbage(project, { dryRun, now }); // { keep, collect }
```

## 3. 验证命令

```sh
node --test packages/breakdown/test/range.test.mjs packages/breakdown/test/range-caps.test.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs packages/openfilm/src/derive.test.mjs
node --test packages/openfilm/src/workspace.test.mjs
node packages/openfilm/scripts/sync-breakdown.mjs --check
node scripts/check-docs.mjs
pnpm --filter @openfilm/breakdown typecheck
pnpm --filter openfilm typecheck
```

## 4. 顺延项

| SPEC-019 阶段 | 未做内容 | 原因 |
| --- | --- | --- |
| M2 余项 | `look` 的 6 个区间/派生警告全量接入 | 需要卡片摘要与证据读模型先稳定；先由 `ranges`/`status` 暴露 |
| M2 余项 | `copy` 模式的容器级精确切、B 类配方（响度归一/裁切） | 需要 ffmpeg 实测与配方参数校准 |
| M3 | Studio 区间条、证据抽屉、物化按钮、`/ranges`/`/derive` HTTP | 依赖 SPEC-014 Studio 面 |
| M3 | 跨项目内容寻址仓库、C 类内容修改、`--adopt` 改父级 | v1 明确不做 |
