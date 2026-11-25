---
id: PLAN-2026-11-24-portable-evidence
type: plan
status: 已完成
date: 2026-11-24
related: [SPEC-013, SPEC-011, SPEC-012, R-513, RES-006, RES-007, RES-008]
---

# 实现计划：可移植证据能力包（M0–M2）

Spec：[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md) §11 的 M0–M2。

**目标：** 在 `feat/R-513-portable-evidence-package` 分支上落地独立 Node 包 `packages/breakdown`：冻结契约、可替换的四个接口、色彩与音频能力库、可移植的 `materialize` 与缓存。M3（模型能力）与 M4（openfilm adapter）不在本计划内，SPEC-013 §11 保留。

**技术栈：** Node ≥ 22.18 ESM、JSDoc + `@ts-check`、zod v4、`node --test`；零构建；参考 Provider 只依赖系统 `ffmpeg`/`ffprobe`（测试不需要）。

## 任务

### M0 包骨架与契约

- [x] `packages/breakdown/package.json`、`tsconfig.json`、`pnpm-workspace.yaml` 已包含 `packages/*`
- [x] 六个 schema（`source-ref/0`、`evidence/0`、`material-card/0`、`openfilm.look/1`、`audio-map/0`、`annotation/0`、`intent/0`）及 `z.toJSONSchema` 导出 — `src/schema/`
- [x] `registry`（依赖排序、环检测、`confidenceCap` 校验）、`budget`、`hash`（`paramsHash` / `inputFingerprint` / `cacheKey`）
- [x] `context` / `execute`：共享 `derived`、帧/PCM/probe 记忆、逐条合同校验
- [x] `synthetic` Provider 与确定性 `syntheticSource`
- [x] `memory` Store（版本化、卡片）
- [x] `schema.test.mjs`、`registry.test.mjs`

### M1 色彩

- [x] 基础：sRGB/线性转换、CIEDE2000、memoized fit
- [x] 能力：`stats`、`palette`、`anchor`、`shots`、`fitTree`、`evaluate`、`annotate`、`bakeLut`、`coverage`、`stability`
- [x] 参考 Evaluator（`apply` / `annotate` / `compile`）与 17³ LUT 烘焙
- [x] `ffmpeg` FrameProvider（RGB24、`scenes()`）
- [x] `color-baseline.test.mjs`：合成 48×27×8 上 anchor 均值 ΔE ≈ 16.7、树 ≈ 4.9、bakeLut ≈ 1.1

### M2 音频 T0/T1

- [x] DSP 基底：radix-2 FFT、Hann STFT、谱流、谱平坦度、中值滤波 HPSS、自相关 tempo、能量门限静音、立体声 mid/side
- [x] 能力：`probeAudio`、`loudness`、`silence`、`stereo`、`hpss`、`onset`、`tempo`、`music_activity`、`vad`、`overlap`、`energy_curve`
- [x] 模型缺失时 `vad` 返回 `unsupported` + `vad-model-missing`，`overlap` 降级为 `unverified`
- [x] `ffmpeg` AudioProvider（`pcm`、`probe`、`loudness` ebur128）
- [x] `audio-baseline.test.mjs`：静音/立体声/HPSS/onset/tempo/music_activity/loudness/VAD 边界

### 卡片、缓存与可移植性

- [x] `materialize`：卡片能力集、依赖过滤、预算、缓存、版本化写回、`coverage.ran/skipped/reasons`
- [x] `directory` Store：`<dir>/<sha>/<cap>/<paramsHash>.v<n>.json`、`<dir>/cards/...`
- [x] 顶层 `createBreakdown`（`run` / `materialize` / `card` / `register`）
- [x] `portability.test.mjs`：同源两次物化幂等、内存/目录 Store 互换一致、注册新能力即生效、预算拒绝、缺 Provider 时 `:no-provider`
- [x] `README.md`（英文）与 `models/manifest.json`（空清单，未验证模型不登记）

### 不在本计划内

- [ ] M3：Silero ONNX VAD、section/chords/melody、`stems`/`events` 占位
- [ ] M4：`breakdown-host.mjs`、CLI、`createAnalysisIndexer`、`.film/analysis/` 索引

## 验证

```sh
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
pnpm check:docs
```

结果：测试 35 通过 / 0 失败；`tsc --noEmit` 无输出；文档检查通过。测试只用合成 Provider，不需要 ffmpeg、素材或网络。真实成片复核（project_wingman）见 [RES-009](../research/2026-11-24-breakdown-on-project-wingman.zh-CN.md)；素材库 init 复核见 [RES-010](../research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md)。两次真实媒体复核各补齐回归测试，测试数从 30 变为 32、再变为 35。

## 备注

- `tsconfig.json` 只纳入 `src/**/*.mjs`，并暂时关闭 `noImplicitAny`（DSP 代码依赖推断）；可空性和属性检查仍为严格模式。运行时契约由 zod 保证。
- `materialize` 在任一能力缓存缺失时重跑全部请求能力，避免部分缓存导致依赖状态不完整。
- `tempo` 报告倍频歧义而不是隐藏；`music_activity` 是音调能量启发式，卡片分享值不与模型结果等价。
