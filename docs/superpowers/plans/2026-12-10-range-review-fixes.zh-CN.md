---
id: PLAN-2026-12-10-range-review-fixes
type: plan
status: 已完成
date: 2026-12-10
related: [SPEC-019, RES-022, R-519, R-520, R-521]
---

# 实施计划：区间与派生资产的实测修正

Spec：[SPEC-019 素材范围与派生资产](../specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)
审查：[RES-022 区间与派生资产：实测与实现核对](../research/2026-12-02-range-and-derived-assets-verification.zh-CN.md)
前序计划：[2026-11-27 区间与派生资产](2026-11-27-range-and-derived-assets.zh-CN.md)

> 分支：`fix/R-519-range-review-fixes`，从 `dev` 拉起（R-511 已全部合入）。
> 范围：只落实 RES-022 §6 的 P0/P1 偏差与 §6.11 的低风险 P2 清理；不新增 Studio UI、B/C 类配方或跨项目仓库。
> 硬约束：`visually-lossless` 是默认档；`copy` 只在关键帧对齐且验证通过时使用；同一 `derivationKey` 必须包含 `mode`；代次从 1 起，只有 >2 需要 `--allow-generation`；派生帧对齐并记录 `frames/deltaMs`；GC 只回收超过 `gcDays`、未被确认引用、且不是其他派生件父级的文件；`look` 输出 SPEC-019 §5.6 的 6 个区间警告。

## 0. 验收对照

| RES-022 | 修正后的可验证行为 | 验证 |
| --- | --- | --- |
| §6.1 | 真实 ffmpeg 能写出临时文件并完成 rename；临时名保留可识别扩展名 | `derive.test.mjs` 的真实 ffmpeg 集成测试 |
| §6.2 | 默认 `visually-lossless`（CRF14/medium + bitexact）；copy 起点不在关键帧时回退重编码并给出 `copy-fallback` | `recipeArgs` 单测 + copy 回退单测 |
| §6.3 | `copy` 与 `visually-lossless` 得到不同 key/id；`recipe.params.mode` 记录档位 | `derive.test.mjs` |
| §6.4 | 第一次派生 `generation=1`；`generation=2` 不需要标志；`>2` 才拒绝且错误报告实际代次 | 代次测试 |
| §6.5 | `derivedFrom.range` 带帧对齐后的 `frames`；路径 span 使用对齐值 | 帧对齐测试 |
| §6.6 | `generation` 档才是 CRF18/veryfast；`derived.json.ffmpeg` 记录版本 | recipe 参数测试 + 索引断言 |
| §6.7 | `--gc` 默认保留 30 天内的派生件、父级与 confirmed/materialized 提案引用的派生件；输出每件原因 | GC 测试 |
| §6.8 | A 类派生必须绑定 confirmed 提案（或显式 `--used`），span/source 必须一致；`confirm` 的 `next` 带 `--proposal` | CLI 测试 |
| §6.9 | `look --json` 输出 6 个区间警告；派生条目有 `lineage.parentChanged` | `look-json` 测试 |
| §6.10 | 强于 `confidenceCap` 的结果被拒绝；range caps 的声明与产出一致 | `execute` 单测 + range caps 测试 |
| §6.11 | 未测量语音不报 `speechPct: 0`；错误码与文档对齐；`range.shots` 末尾钳制；提案 id 不与证据 id 混用；派生文件名不再逐层叠加 | 对应单测 |

## 1. 任务（TDD 顺序）

### 1.1 P0：真实路径可用

- [x] `derive.mjs`：临时文件改为 `<output>.part-<hex><ext>`（保留扩展名），失败时只删临时文件，成功后 rename。
- [x] 真实 ffmpeg 集成测试：合成 1 s 测试素材，不注入 `run`，断言输出文件存在、时长与请求误差 < 1 帧；无 ffmpeg 时 `skip`（沿用 `direct.test.mjs` 的 `hasFfmpeg` 模式）。
- [x] `RECIPES` 默认档改为 `visually-lossless`；`recipeArgs` 增加 `visually-lossless`（libx264 medium/CRF14、AAC 192k、`-map_metadata -1 -fflags +bitexact -flags +bitexact`）与 `generation`（veryfast/CRF18）；`exact` 作为 `visually-lossless` 的兼容别名。
- [x] `copy`：调用前检查 `t0` 是否落在源关键帧（ffprobe，可注入 `keyframes`）；不满足或验证失败时回退 `visually-lossless`，并在返回的 `warnings` 中加入 `copy-fallback`。
- [x] 写入 `derived.json.ffmpeg`（`ffmpeg -version` 的首行）与 `recipe.params.mode/audio/fps`。

### 1.2 P1：身份、代次与帧对齐

- [x] `derivationKey` 的 `recipe.params` 包含规范化后的 `mode`、`audio`、`fps`；`exact` 规范化为 `visually-lossless`，避免重复 key。
- [x] 无父时 `generation = 1`；`parent.generation + 1`；只有 `generation > 2` 且无 `allowGeneration` 才拒绝，错误信息报告实际代次。
- [x] `deriveAsset` 读取 `source.tech.fps`（或 `source.fps`），传给 `normalizeRange`；`derivedFrom.range` 记录 `frames`，路径 span 使用对齐后的 `t0/t1`。
- [x] CLI `derive` 把 `source.tech` 一并传给 `deriveAsset`，并在 JSON `warnings` 中透出 `range-not-frame-aligned` 等派生警告。

### 1.3 P1：GC 与证据门

- [x] `collectGarbage(project, { dryRun, gcDays = 30, now })`：
  - 只把 `confirmed`/`materialized` 提案的 `derivedIds` 视为引用；
  - film 引用、上述提案引用、父级（被任何保留件引用，传递闭包）都保留；
  - 只有 `createdAt <= now - gcDays` 且未被保留的才收集；
  - 返回 `keep/collect/deleted` 及每件 `reason`。
- [x] CLI `--gc` 增加 `--days`（默认 30）并在文本/JSON 输出原因。
- [x] `derive` A 类门：`--proposal` 必须 confirmed，且 `proposal.source.sha256/path` 与当前源一致、`proposal.range` 与请求 span 毫秒一致；没有提案时必须显式 `--used`（且 film 中确实有该路径+span 的使用）；否则 `needs-confirmation`/`proposal-not-confirmed`/`proposal-range-mismatch`。
- [x] `confirm` 的 `next` 建议带 `--proposal <id>`；`derive --show/--list` 输出 `lineage.parentChanged`（若 cards 索引的父 sha 与 `derivedFrom.sha256` 不同）。

### 1.4 P1：`look` 区间警告与 lineage

- [x] `look-json.mjs` 增加 6 个码：`range-boundary-unsafe`、`range-mid-speech`、`range-not-frame-aligned`、`derived-missing`、`derived-parent-changed`、`derived-generation-high`。
  - 从 film 的 `#t=t0,t1` 与 `.film/proposals.json`/区间证据缓存读取已有证据，不新跑模型；
  - `derived-missing`：`assets/derived/` 路径不存在；
  - `derived-parent-changed`：派生件声明的父 sha 与 `cards.json` 当前 sha 不同；
  - `derived-generation-high`：`generation >= 2`。
- [x] 派生资产 schema 增加可选 `lineage: { parentChanged: boolean, parentSha256AtCreation: string }`；`deriveList/show` 计算 `parentChanged`。

### 1.5 P1：`confidenceCap` 语义

- [x] `assertConfidence` 改为：`rank(got) < rank(cap)`（更强）即拒绝；`unsupported/unverified` 仍豁免。
- [x] 决定 range cap 意图：`range.boundary`、`range.shots`、`range.loudness` 可以产出 `exact`，声明改为 `exact`；`range.speech` 保持 `estimated`。
- [x] 补 `execute.mjs` 的接受/拒绝单测。

### 1.6 P2 清理

- [x] `range.speech` 未测量时省略 `speechPct`（或 `null`）。
- [x] 错误码：`unknown-recipe` → `recipe-unsupported`（保留旧码为 message 提示）；缓存命中在 envelope 中输出 `cached: true` 并在文档登记；`proposal-not-confirmed`、`proposal-range-mismatch` 写入 SPEC-019。
- [x] `range.shots` 的 shot `end` 按源时长/帧数钳制。
- [x] `ranges` 提案条目不再把 `prop_…` 放进 `evidenceIds`。
- [x] `derivedPathOf` 只取父文件名的主干一次，避免多段叠加。

### 1.7 文档

- [x] SPEC-019 §15 的 copy 开放问题标记为 RES-022 已答；实现状态与 §13 验收表回填。
- [x] `docs/superpowers/README.zh-CN.md` 登记 RES-022 与本计划入口。
- [x] changeset 描述默认档、代次、GC 与 `look` 警告的用户可见变化。

## 2. 验证命令

```bash
node --test packages/openfilm/src/derive.test.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs
node --test packages/openfilm/src/look-json.test.mjs
node --test packages/breakdown/test/range.test.mjs
node --test packages/breakdown/test/range-caps.test.mjs
node --test packages/breakdown/test/execute.test.mjs
pnpm typecheck
pnpm check:docs
```

## 3. 非目标

- Studio 区间条与物化按钮（M3）。
- B 类配方（响度归一、内容裁切）与 C 类内容修改。
- 跨项目内容寻址仓库。
- `range.shots` 跨探测复用与 `ranges` 性能优化（RES-022 §7.4）。
