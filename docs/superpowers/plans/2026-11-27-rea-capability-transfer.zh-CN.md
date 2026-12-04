---
id: PLAN-2026-11-27-rea-capability-transfer
type: plan
status: 已实施
date: 2026-11-27
related: [RES-017, RES-018, SPEC-010, SPEC-013, SPEC-016, R-511, R-512, R-513]
---

# 实施文档：REA 能力迁移（逐镜 → 机械 → 文字 → 音频 → 宿主）

设计依据：[SPEC-016](../specs/2026-11-27-rea-capability-transfer-design.zh-CN.md)（能力契约与算法）、[RES-018](../research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md)（意图边界与迁移分级）、[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)（拆解单字段）、[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md)（证据包与 provider 契约）。

> 分支：`feat/R-511-rea-capability-transfer`，基于本地 `dev`（`3b2d3a2`）。
> **回填（2026-12-04）**：代码已随 R-511 合入 `dev`；只剩 §10 未决项的评审任务未关闭。
>
> 当前状态：**文档阶段**。本文件是可执行的实施方案，不代表代码已落地；代码按 §3 的任务顺序、先测试后实现。
> 硬约束：不迁 11 类制作方式归因；不把模型权重打进包；不默认上传素材；不新增 `film.html` 协议；不重复实现色彩能力。

## 0. 交付定义

完成后应能回答下面这些问题，并且每个答案都能追到一条 `evidenceId`：

| 问题 | 能力 | 典型输出 |
| --- | --- | --- |
| 这条片子有几个镜头？每镜从哪到哪？ | `shots` v2 | `m.shots[]`、`m.cuts[]`、`minShotSeconds` |
| 镜头之间的切换是硬切还是叠化/划像/淡入淡出？ | `transitions` | `m.events[].kind/duration/params` |
| 节奏有多快？ | `rhythm` | `cutsPerMinute`、中位/最短/最长镜头 |
| 有没有 24→30 之类的重复帧？ | `cadence` | `duplicateRatio`、`period`、`fpsHint` |
| 哪几镜在推/拉/摇/移？参数多少？ | `motion` / `kenburns` | `md.zoomPerSec/panPxPerSec/panDirDeg` |
| 画幅、景别、主体位置如何？ | `composition` | `letterbox`、`subjectBox`、`l.shotScale` |
| 哪些区间有字幕/贴纸/PiP/截图？ | `overlays` / `ocr` / `packaging` / `embeddedAssets` | 轨道、bbox、样式估计 |
| 音乐的拍点在哪？段落怎么分？ | `beatGrid` / `sections` | `bpm`、`beats`、`p`、`boundaries` |

**不交付**：制作方式概率、AIGC 取证、自动剪辑、成片决策、Studio 面板、OCR/人脸/分轨模型本体。

## 1. 分支、基线与前置

| 项 | 值 |
| --- | --- |
| 工作树 | `D:\openfilm\.worktrees\feat\R-511-rea-capability-transfer` |
| 分支 | `feat/R-511-rea-capability-transfer` |
| 基线 | 本地 `dev` = `3b2d3a2`；分支首个提交 `ccd310e`（RES-017/018 + README） |
| 包 | `packages/breakdown`（Node ≥22.18，ESM，`zod` 是唯一运行时依赖） |
| 宿主 | `packages/openfilm`，通过 `scripts/sync-breakdown.mjs` 把包源码 vendored 到 `vendor/breakdown/src`（已 gitignore） |
| 基线门禁 | 开工前先跑 §11 的“基线”命令，确认全绿 |

**已知前置风险**

- `dev` 工作树里的 RES-015/016 与 README 修改是**未提交**状态；本分支没有复制它们。合并回 `dev` 前先同步，避免 README 索引冲突。
- `packages/openfilm/vendor/` 不在 git 中；改了 `packages/breakdown` 后必须跑 `sync-breakdown.mjs`，否则宿主测试读旧代码。
- 新 cap 默认不进材料卡；`openfilm breakdown card/index` 的行为不应因本分支改变（`shots` v2 仍属于 color card，输出向后兼容）。

## 2. 文件地图

### 2.1 新增

| 文件 | 作用 | 首次出现 |
| --- | --- | --- |
| `packages/breakdown/src/caps/video/index.mjs` | `videoCapabilities`、`registerVideoCapabilities`、`videoCardCaps` | M1 |
| `packages/breakdown/src/caps/video/shots.mjs` | `shots` v2（从 `caps/color/shots.mjs` 迁入并升版） | M1 |
| `packages/breakdown/src/caps/video/rhythm.mjs` | 节奏统计 | M1 |
| `packages/breakdown/src/caps/video/transitions.mjs` | 转场类型与区间 | M1 |
| `packages/breakdown/src/caps/video/cadence.mjs` | 重复帧/帧率证据 | M1 |
| `packages/breakdown/src/caps/video/common.mjs` | 镜头窗口采样、亮度/直方图/块差、时间轴工具 | M1 |
| `packages/breakdown/src/caps/video/motion.mjs` | 逐镜全局运动 | M2 |
| `packages/breakdown/src/caps/video/kenburns.mjs` | 刚体推拉拟合 | M2 |
| `packages/breakdown/src/caps/video/composition.mjs` | 画幅/景别/主体框 | M2 |
| `packages/breakdown/src/caps/video/overlays.mjs` | 叠加层/贴纸/PiP 候选 | M3 |
| `packages/breakdown/src/caps/video/embedded-assets.mjs` | 照片/截图/录屏/画中画候选 | M3 |
| `packages/breakdown/src/caps/text/index.mjs` | `textCapabilities` 注册 | M3 |
| `packages/breakdown/src/caps/text/ocr.mjs` | OCR 轨道（走 provider） | M3 |
| `packages/breakdown/src/caps/text/packaging.mjs` | 包装样式估计 | M3 |
| `packages/breakdown/src/caps/audio/beat-grid.mjs` | 拍点网格与显著性 | M4 |
| `packages/breakdown/src/caps/audio/sections.mjs` | 段落边界 | M4 |
| `packages/breakdown/src/vision/gray.mjs` | RGB→灰度、直方图、均值/方差 | M2 |
| `packages/breakdown/src/vision/flow.mjs` | Harris 角点、金字塔 LK、相似变换 + RANSAC | M2 |
| `packages/breakdown/src/vision/tracks.mjs` | bbox/IoU/时间连续性聚类（OCR、叠加层共用） | M2 |
| `packages/breakdown/bench/metrics.mjs` | 边界 F1、事件匹配、IoU、字符准确率 | M1 |
| `packages/breakdown/bench/synthetic/cases.mjs` | 合成样本生成器与真值 | M1 |
| `packages/breakdown/bench/transitions.mjs` | 切点/转场/帧率 bench | M1 |
| `packages/breakdown/bench/motion.mjs` | 运镜/Ken Burns/构图 bench | M2 |
| `packages/breakdown/bench/text.mjs` | OCR/包装/叠加层 bench | M3 |
| `packages/breakdown/bench/beats.mjs` | 拍点/段落 bench + 随机基线 | M4 |
| `packages/breakdown/bench/corpus.zh-CN.md` | 真实语料路径、标注协议、许可说明（不提交媒体） | M1 |
| `packages/breakdown/test/record-key.test.mjs` | `evidenceId` key 行为 | M1 |
| `packages/breakdown/test/shots-v2.test.mjs` | 镜头区间、最短镜头、闪切、无 provider | M1 |
| `packages/breakdown/test/rhythm.test.mjs` | 节奏派生 | M1 |
| `packages/breakdown/test/transitions.test.mjs` | cut/fade/dissolve/wipe/flash/jump | M1 |
| `packages/breakdown/test/cadence.test.mjs` | 重复帧与 24→30 | M1 |
| `packages/breakdown/test/metrics.test.mjs` | bench 指标自身正确 | M1 |
| `packages/breakdown/test/vision.test.mjs` | 灰度、角点、LK、RANSAC | M2 |
| `packages/breakdown/test/motion.test.mjs` | 平移/缩放/静止/失败 | M2 |
| `packages/breakdown/test/kenburns.test.mjs` | 线性推拉参数与 `not-rigid` | M2 |
| `packages/breakdown/test/composition.test.mjs` | 黑边、人脸、景别、无 provider | M2 |
| `packages/breakdown/test/overlays.test.mjs` | 静态贴纸/PiP 候选 | M3 |
| `packages/breakdown/test/ocr.test.mjs` | 轨道聚类、文本变化、无 provider | M3 |
| `packages/breakdown/test/packaging.test.mjs` | 字号/颜色/位置估计 | M3 |
| `packages/breakdown/test/embedded-assets.test.mjs` | 截图/画中画候选与空结果 | M3 |
| `packages/breakdown/test/beat-grid.test.mjs` | 120 BPM、显著性、无脉冲 | M4 |
| `packages/breakdown/test/sections.test.mjs` | 段落边界 | M4 |

### 2.2 修改

| 文件 | 改动 |
| --- | --- |
| `packages/breakdown/src/caps/record.mjs` | `makeRecord` 增加可选 `key`，拼到 `evidenceId` 末尾；默认行为不变 |
| `packages/breakdown/src/index.mjs` | 注册 `video`/`text` 能力；`AUDIO_CAPS` 加 `beatGrid`、`sections`；导出新 helper（按需） |
| `packages/breakdown/src/caps/color/index.mjs` | 移除 `shotsCapability`（迁到 video）；`colorCardCaps` 不变 |
| `packages/breakdown/src/caps/audio/index.mjs` | 注册 `beatGrid`、`sections`；`audioCardCaps` 不变 |
| `packages/breakdown/src/caps/audio/tempo.mjs` | 把 `m` 写入 `ctx.derived.set('audio.tempo', m)`，供 `beatGrid` 复用 |
| `packages/breakdown/src/caps/audio/onset.mjs` | 把 `m` 写入 `ctx.derived.set('audio.onsets', m)` |
| `packages/breakdown/src/providers/types.mjs` | `FrameProvider` 增加 `faces?`、`ocr?`；`AudioProvider` 增加 `stems?`、`diarize?`（`transcribe?` 已有） |
| `packages/breakdown/src/providers/synthetic.mjs` | 增加脚本化帧 provider、OCR/人脸 provider、合成转场/运动样本 helper |
| `packages/breakdown/bench/wingman.mjs` | 注册表加入 `videoCapabilities`/`textCapabilities`；时间统计加入新 provider 调用 |
| `packages/openfilm/src/breakdown-cli.mjs` | `probe` 增加 `--cap <id>`；帮助文本更新；旧 `--shots/--vad/--music` 保留 |
| `packages/openfilm/src/breakdown-cli.test.mjs` | `--cap` 解析、未知 id、预算与 JSON 输出测试 |
| `packages/openfilm/src/breakdown-host.mjs` | 仅在需要时透传 provider；算法不变 |
| `docs/superpowers/specs/2026-11-24-portable-evidence-package-design.zh-CN.md` | 能力目录同步新 cap（M5） |
| `docs/superpowers/README.zh-CN.md` | 已登记 SPEC-016；M5 补阅读顺序 |

### 2.3 明确不动

- `packages/breakdown/src/schema/evidence.mjs`：字段已够用；不新增 schema 版本，不改 confidence 枚举。
- `packages/breakdown/src/budget.mjs`：成本档位不变。
- `packages/breakdown/src/materialize.mjs`：默认卡集合不变；不为新 cap 新建 card kind。
- `packages/breakdown/src/caps/color/*`（除 `index.mjs` 的 shots 迁出）：色彩算法不动。
- `packages/openfilm/src/film-doc.mjs`、`look-json.mjs`、`film.html`：本轮不碰。
- `patches/`、`setup/`：构建输入，不涉及。

## 3. 实施顺序与任务

顺序原则：**先身份与镜头，再帧差/转场，再视觉运动，再文字，再音频，最后宿主**。每个任务先写失败测试，再实现，再跑本节“验证”。

### M0 文档固化

- [x] RES-017：rea-video 管线拆解。
- [x] RES-018：意图对比、原子能力、迁移分级。
- [x] SPEC-016：本设计。
- [x] 本实施文档。
- [ ] 评审：确认 §10 未决项；有异议先改 SPEC-016，再改任务排序。

**完成标准**：`node scripts/check-docs.mjs` 通过；文档无代码变更。

### M1 逐镜底座（P0）

#### T1.1 `makeRecord` 稳定 key

**文件**：`src/caps/record.mjs`、`test/record-key.test.mjs`

**步骤**

1. 测试：无 `key` 时 `evidenceId === source:cap:paramsHash`；有 `key` 时追加 `:s1`；同一 cap 两条不同 key 的 id 不相等。
2. 实现：解构 `key`，`evidenceId` 用模板拼接；JSDoc 增加 `key?: string`。
3. 不加全局去重（重复 key 由 cap 测试和实现自觉保证）；不在 core 里抛错，避免影响旧 cap。

**验证**：`node --test packages/breakdown/test/record-key.test.mjs`

**完成标准**：旧记录 id 逐字不变；新 key 行为稳定。

#### T1.2 `shots` v2

**文件**：`src/caps/video/shots.mjs`（`git mv` 自 `caps/color/shots.mjs`）、`src/caps/video/index.mjs`、`src/caps/color/index.mjs`、`test/shots-v2.test.mjs`

**步骤**

1. 测试用例：
   - 场景 provider 返回 `[2, 4]`，时长 6 → `shots` 为 `[0,2],[2,4],[4,6]`，`times/count` 保留。
   - 无 `scenes` → 单条 `unverified` + `no-scene-provider`；`m.times=[]`。
   - 相邻切点 0.2s → 合并短镜头并给 `short-shot-merged`；0.05s 闪切保留并给 `flash-cut`。
   - 有帧 provider 时 `cuts[].refined=true`；无帧 provider 时 `false`。
2. 实现：
   - 取 `provider.scenes(ctx.source, {threshold})`，排序、去重、过滤 `(0, duration)`。
   - 用 `ctx.sampleFrames({start:t-0.2,end:t+0.2,fps:10,max:6,width:320})` 在候选切点附近找相邻帧最大差异点；成功则替换 t，`refined:true`。
   - 按 `minShotSeconds`（默认 0.35）合并；闪切阈值 0.1s。
   - 写入 `ctx.derived.set('video.shots', shots)` 与 `video.cuts` **仅当 shots 为 verified**；无 provider 时不写，避免下游把“未测”当成“没有切点”。
   - 记录单条，`confidence:'exact'`（provider 无结果时 `unverified`）。
3. `video/index.mjs` 导出 `videoCapabilities`，`registerVideoCapabilities(registry)`；`color/index.mjs` 删除 shots 注册，`colorCardCaps` 保持 `['shots','stats','palette','anchor']`。

**验证**：`node --test packages/breakdown/test/shots-v2.test.mjs`；`pnpm --filter @openfilm/breakdown test`

**完成标准**：旧 `times/count/threshold` 字段不变；`shots[]` 覆盖 `[0,duration]` 且非重叠；卡片 `coverage.ran` 不变。

#### T1.3 `rhythm`

**文件**：`src/caps/video/rhythm.mjs`、`test/rhythm.test.mjs`

**步骤**

1. 测试：3 个镜头（4s/6s/2s，总 12s）→ `shotCount=3`、`cutsPerMinute=10`、`medianShotSeconds=4`、`shortest=2`、`longest=6`。
2. 实现：`deps:['shots']`，读 `ctx.derived.get('video.shots')`；缺失 → `unverified` + `missing-shots`。
3. 单条记录，`target:{type:'file'}`，`confidence:'exact'`；不足 2 镜给 `too-few-shots` 但仍输出计数。

**验证**：`node --test packages/breakdown/test/rhythm.test.mjs`

#### T1.4 `transitions`

**文件**：`src/caps/video/transitions.mjs`、`src/caps/video/common.mjs`、`test/transitions.test.mjs`

**步骤**

1. 测试样本（合成 provider，见 §5.1）：
   - 硬切 → `kind:'cut'`
   - 0.4s 叠化 → `kind:'dissolve'`，时长误差 ≤ 0.15s
   - 0.5s 淡黑 → `kind:'fade'`，`to:'black'`
   - 左→右划像 → `kind:'wipe'`，`direction:'left-right'`
   - 单帧白闪 → `kind:'flash'`
   - 相似场景内运动不连续 → `kind:'jump'`
   - 无帧 provider → `unsupported` + `no-frame-provider`
2. 实现：
   - `deps:['shots']`；读 `video.cuts`：`undefined`（shots 未测）→ `unverified` + `missing-shots`；空数组（确认无切点）→ `events:[]`（`exact`）。
   - 每个切点取 `[t-0.8,t+0.8]`，最多 20 帧，320px；锚帧 A=t 前 2 帧、B=t 后 2 帧。
   - `common.mjs` 提供 `lumaOf`、`histogramDistance`、`blockDiff`、`linearBlendResidual`、`wipeScore`。
   - 分类顺序：fade → flash → dissolve → wipe → jump → cut；分数接近时 `ambiguous:true` 并降为 `kind:'cut'`。
   - `m.events[]` 单条记录；`confidence:'estimated'`；`m.count`；写入 `ctx.derived.set('video.transitions', events)`。
3. 不写回 `shots`；转场是独立事件记录。

**验证**：`node --test packages/breakdown/test/transitions.test.mjs`；`node packages/breakdown/bench/transitions.mjs`

#### T1.5 `cadence`

**文件**：`src/caps/video/cadence.mjs`、`test/cadence.test.mjs`

**步骤**

1. 测试：合成 30fps 序列每 5 帧重复 1 帧（24→30 观感）→ `period≈5`、`fpsHint≈24`、`pulldown.pattern='24->30'`；纯 30fps 无重复 → `duplicateRatio≈0`、无 `pulldown`；短于 2s → `too-short`；无帧 provider → `unsupported` + `no-frame-provider`。
2. 实现：2–3 个 10s 窗口；`ctx.sampleFrames({start,end,fps:min(sourceFps,30),max:120,width:96,height:54})`；相邻灰度差 < 阈值记重复；统计间隔众数。
3. `confidence:'estimated'`；`target:{type:'file'}`。

**验证**：`node --test packages/breakdown/test/cadence.test.mjs`

#### T1.6 合成 bench 与指标

**文件**：`bench/metrics.mjs`、`bench/synthetic/cases.mjs`、`bench/transitions.mjs`、`test/metrics.test.mjs`

**步骤**

1. `metrics.mjs`：`boundaryF1(pred,truth,tol)`、`matchEvents`、`iou`、`levenshtein`/`charAccuracy`、`round`。
2. `cases.mjs`：给定 `{width,height,fps,frames,paint}` 生成 `FrameProvider`，并返回 `truth`；提供 cut/fade/dissolve/wipe/flash/jump 六类。
3. `transitions.mjs`：跑 `createBreakdown`，按 §5.2 汇总；`--json` 输出逐例与汇总；低于门槛时退出码 1。
4. `metrics.test.mjs`：已知数组的 F1/IoU/字符准确率断言。

**验证**：`node --test packages/breakdown/test/metrics.test.mjs`；`node packages/breakdown/bench/transitions.mjs`

#### T1.7 真实语料 bench

**文件**：`bench/corpus.zh-CN.md`、`bench/transitions.mjs`（`--manifest` 分支）

**步骤**

1. 20 条片段：口播、混剪、广告、Vlog、教程各 4 条；标注切点与转场类型，双人复核。
2. 标注 JSON 提交到 `bench/ground-truth/transitions/*.json`；媒体不进仓库，manifest 只写相对路径与 sha256。
3. 跑 `--manifest`，输出 ±0.1s/±0.5s F1、类型混淆矩阵、漏检/误检清单。
4. 阈值只在 10 条调参集上调整，另 10 条测试集只跑一次。

**验证**：`node packages/breakdown/bench/transitions.mjs --manifest packages/breakdown/bench/corpus.json --json out.json`

**M1 退出**：合成 F1 ≥ 0.98；真实 ±0.1s F1 ≥ 0.85（目标 0.90）；转场族准确率 ≥ 0.70（目标 0.80）；无 provider 时 `unsupported`。未达标则先实现 `cutTrack`（§10 Q1），暂不暴露转场细分，不阻塞 M2 的运镜与构图。

### M2 运镜与构图（P0/P1）

#### T2.1 视觉核心（纯函数）

**文件**：`src/vision/gray.mjs`、`src/vision/flow.mjs`、`src/vision/tracks.mjs`、`test/vision.test.mjs`

**步骤**

1. `gray.mjs`：`toGray(frame)`（BT.601，0–1）、`meanVar`、`histogram`、`resizeBox`。
2. `flow.mjs`：
   - `cornerPoints(gray,w,h,{maxCorners=200,quality=0.01,minDistance=6})`：Harris/Shi–Tomasi + 非极大抑制。
   - `trackLK(prev,next,w,h,points,{levels=3,window=15,iterations=5})`：3 层金字塔，双线性采样，逐点 2×2 解；返回 `{x,y,ok,err}`。
   - `fitSimilarity(src,dst,rng)` + `ransacSimilarity(...,{threshold=1.5,iterations=200})`：Umeyama 2D，返回 `{scale,rotation,tx,ty,inlierRatio,residualPx}`。
3. `tracks.mjs`：`clusterBoxes(items,{iou=0.5,gap=0.5})`，把 OCR/叠加层逐帧框聚成轨道。
4. 测试：整数平移 3px → 中位位移误差 < 0.5px；1.05× 缩放 → scale 误差 < 2%；20% 外点 → RANSAC 内点率 > 0.7。

**验证**：`node --test packages/breakdown/test/vision.test.mjs`

#### T2.2 `motion`

**文件**：`src/caps/video/motion.mjs`、`test/motion.test.mjs`

**步骤**

1. `deps:['shots']`；无帧 provider → `unsupported` + `no-frame-provider`。
2. 每镜采样最多 24 帧（480px 灰度，8fps）；相邻帧 `trackLK` + `ransacSimilarity`；取中位变换，累计为每秒速率。
3. 输出：`m:{frames,inlierRatio,residualPx,intensity}`、`md:{model:'similarity',zoomPerSec,panPxPerSec,panDirDeg,rotationDegPerSec}`、`l:{movement,handheld}`。
4. 类别规则：缩放 > +2%/s 推、< −2%/s 拉；平移 > 8px/s 摇/移；内点率 < 0.5 或残差 > 2px → `handheld`；否则 `static`。
5. 一镜一条，`key:'s'+index`，`target:{type:'shot',shot:index,t0,t1}`；失败镜头 `unverified` + `tracking-lost`，不伪造参数。
6. `ctx.derived.set('video.motion.series', series)` 供 `kenburns` 使用。

**测试**：合成平移 2px/帧@10fps → `panPxPerSec≈20`、`movement:'pan'`；缩放 1.01/帧 → `push-in`；重复静止帧 → `static`；无纹理 → `tracking-lost`。

**验证**：`node --test packages/breakdown/test/motion.test.mjs`

#### T2.3 `kenburns`

**文件**：`src/caps/video/kenburns.mjs`、`test/kenburns.test.mjs`

**步骤**

1. `deps:['motion']`；读 `video.motion.series`；无 series → `unsupported` + `missing-motion`。
2. 对每镜的缩放/平移序列做线性拟合；`coverage` 为有效帧比例；`residualPx` 为拟合残差。
3. 输出 `md:{zoomPerSec,panPxPerSec,panDirDeg,duration,residualPx,coverage}`；只有当 `coverage ≥ 0.8`、`residualPx ≤ 0.6`、`R² ≥ 0.98` 才给参数与 `l.motion='ken-burns'`。
4. 否则 `estimated` + `not-rigid`，`md` 只保留诊断量；不返回 `hypothesis`（cap 上限为 `model`，`hypothesis` 比上限弱，会被 `execute` 拒绝）。
5. 一镜一条，`key:'s'+index`。

**测试**：合成 1.0→1.2 线性缩放 4s → `zoomPerSec≈0.05`（误差 ≤ 10%）；有前景运动的镜头 → `not-rigid`。

**验证**：`node --test packages/breakdown/test/kenburns.test.mjs`

#### T2.4 `composition`

**文件**：`src/caps/video/composition.mjs`、`test/composition.test.mjs`

**步骤**

1. `deps:['shots']`；无帧 provider → `unsupported` + `no-frame-provider`。
2. 每镜取 3 帧（320px），检测上下左右黑边：边缘行/列均值 < 16 且方差低；输出归一化 `letterbox`。
3. 若 `providers.frame.faces` 存在：取 `faces(source,{start,end,max:32})`，输出 `faceAreaRatio`、`subjectBox`；否则省略并给 `no-face-provider`。
4. 景别按人脸框高度/面积占画幅的比例映射（>0.5 ecu、>0.3 cu、>0.18 mcu、>0.08 ms、>0.02 fs、其余 ls）；`confidence:'estimated'`，cap 上限 `hypothesis`。
5. 一镜一条，`key:'s'+index`。

**测试**：合成上下黑边 → `letterbox.top/bottom≈0.12`；fake face 大框 → `close-up`；无 faces → 无 `shotScale` 且有警告。

**验证**：`node --test packages/breakdown/test/composition.test.mjs`

#### T2.5 运镜 bench 与性能

**文件**：`bench/motion.mjs`

**步骤**

1. 合成：平移/缩放/静止/Ken Burns 各 5 条，输出类别准确率与参数误差。
2. 真实：20 条手标相机类别，输出混淆矩阵；15 条调参、5 条测试。
3. 性能：60s 1080p、480px、8fps 采样，记录 `costMs/duration`；目标 ≤ 1× 实时。
4. 超预算时只降级采样率，不改算法；降级参数写进报告。

**M2 退出**：相机类别一致率 ≥ 0.70（目标 0.80）；Ken Burns 缩放误差 ≤ 10%、平移误差 ≤ 2px/s；画幅框合成样本 100%；60s 分析 ≤ 1× 实时。

### M3 文字、包装与嵌入素材（P0）

#### T3.1 `overlays`

**文件**：`src/caps/video/overlays.mjs`、`test/overlays.test.mjs`

**步骤**

1. 无帧 provider → `unsupported` + `no-frame-provider`。
2. 按镜头每 0.25s 采样（160×90，最多 120 帧）；计算 8×8 块的时间方差与边缘能量。
3. 低时间方差 + 高边缘/对比的连通块 → 候选；用 `tracks.mjs` 按 IoU/时间聚类。
4. 每条轨道一条记录，`key:'tr'+index`，`target:{type:'range',t0,t1}`；`m:{bbox,static,kindHint,animation}`、`l:{overlay}`；写入 `ctx.derived.set('video.overlays', tracks)`。
5. 没有候选时返回一条 `m:{tracks:[],count:0}` 的汇总记录（`estimated`），不把“没有”当成 `skipped`。

**测试**：静态红块覆盖在变化背景上 → 一条 static 轨道；无叠加层 → 空汇总。

**验证**：`node --test packages/breakdown/test/overlays.test.mjs`

#### T3.2 `ocr` 与 provider 接口

**文件**：`src/caps/text/ocr.mjs`、`src/caps/text/index.mjs`、`src/providers/types.mjs`、`src/providers/synthetic.mjs`、`test/ocr.test.mjs`

**步骤**

1. `FrameProvider.ocr?(src,{start,end,fps,max,width,height}) => Promise<{t,text,bbox:[x,y,w,h],confidence}[]>`；bbox 归一化。
2. 无 provider → `unsupported` + `no-ocr-provider`；不调用 `sampleFrames`。
3. 按 IoU > 0.5 且时间间隔 < 0.5s 聚轨道；同轨道文本变化 > 编辑距离阈值时切分。
4. 每条轨道一条记录，`key:'tr'+index`；`m:{text,bbox,frames,perFrameConfidence}`、`l:{script}`（Han/Latin 粗判）。
5. `synthetic.mjs` 增加 `createSyntheticOcrProvider({tracks})` 供测试/bench。
6. `ctx.derived.set('text.tracks', tracks)` 供 `packaging`/`embeddedAssets`。

**测试**：三帧同文本同框 → 1 条轨道；文本在中间变化 → 2 条；无 provider → `unsupported`。

**验证**：`node --test packages/breakdown/test/ocr.test.mjs`

#### T3.3 `packaging`

**文件**：`src/caps/text/packaging.mjs`、`test/packaging.test.mjs`

**步骤**

1. `deps:['ocr']`；读 `text.tracks`；空 → `unsupported` + `no-ocr-text`；无帧 provider → `unsupported` + `no-frame-provider`。
2. 每条轨道取首/中/尾 3 帧（320px）；在 bbox 内按亮度分位分离文字像素与背景，估计主色、描边色、字号（bbox 高 × 画幅高 × 0.85）、位置（九宫格）、淡入淡出（轨道首尾置信度/不透明度变化）。
3. 只输出 `md`，不生成 ASS；每条轨道一条记录，`key:'tr'+index`，`confidence:'model'`；样式冲突给 `style-ambiguous`。

**测试**：黑底白字固定框 → `colorHex≈#FFFFFF`、`strokeColorHex≈#000000`、`position:'bottom-center'`；字号误差 ≤ 20%。

**验证**：`node --test packages/breakdown/test/packaging.test.mjs`

#### T3.4 `embeddedAssets`

**文件**：`src/caps/video/embedded-assets.mjs`、`test/embedded-assets.test.mjs`

**步骤**

1. `deps:['overlays']`；`video.overlays` 缺失（上游未测）→ `unsupported` + `missing-overlays`；轨道为空 → 空汇总；可选读 `text.tracks`（有 OCR 时）。
2. 对面积 > 15% 的轨道，计算框内冻结比例、边缘直线度、UI 文本密度、边框/缩放动画。
3. 分类：冻结高 + 边缘整齐 + UI 密度高 → `screenshot`；有播放/进度条特征 → `screen-recording`；有边框且运动 → `pip`；其余 `photo`。
4. 每条候选一条记录，`key:'a'+index`，`target:{type:'range'}`；`m:{bbox,freezeRatio,uiChromeScore}`、`l:{kind}`。
5. 不做来源/版权/生成方式判断。

**测试**：静态截图框 → `screenshot`；无候选 → 空汇总；无 OCR 时警告 `no-ocr-provider` 但仍可判截图。

**验证**：`node --test packages/breakdown/test/embedded-assets.test.mjs`

#### T3.5 文字 bench

**文件**：`bench/text.mjs`

**步骤**

1. 合成：字幕/贴纸/PiP/截图各 5 条，已知 bbox 与文本。
2. 真实：10 条带字幕片段，标字符与 bbox；双人复核。
3. 指标：字符准确率（Levenshtein）、bbox IoU、轨道纯度。
4. 未达标阈值见 §7；OCR 未达标时只暴露 `estimated` + `low-confidence`。

**M3 退出**：干净字幕字符准确率 ≥ 0.85（目标 0.90）；bbox IoU ≥ 0.70；轨道纯度 ≥ 0.80；无 provider 明确 `unsupported`；轨道记录 id 唯一。

### M4 音频增强（P1，先验证）

#### T4.1 复用 `tempo`/`onset` 的派生值

**文件**：`src/caps/audio/tempo.mjs`、`src/caps/audio/onset.mjs`

**步骤**

1. `tempo.run` 在返回前 `ctx.derived.set('audio.tempo', m)`；`onset.run` 同理写 `audio.onsets`。
2. 不改变现有记录字段与置信度；只增加进程内共享。
3. 测试：现有 audio-baseline 全绿；新增断言两个 cap 同一次 `executeCaps` 后 derived 有值。

**验证**：`node --test packages/breakdown/test/audio-baseline.test.mjs`

#### T4.2 `beatGrid`

**文件**：`src/caps/audio/beat-grid.mjs`、`test/beat-grid.test.mjs`

**步骤**

1. `deps:['tempo','onset']`；读 derived，缺失时用 `audioOf` + `estimateTempo`/`onsetTimes` 重算（保证单独 `probe` 也能跑）。
2. 以 BPM 周期生成相位候选（0..period，步长 10ms），选与 onset 峰值重合度最高的相位。
3. 拍点 F1；用随机平移/打乱 onset 做 200 次置换，得到 `chanceBaseline.f1` 与 `p`。
4. `p < 0.05` → `confidence:'estimated'`；否则 `confidence:'hypothesis'` + `beat-not-significant`；`m.bpm/beats/phase/chanceBaseline/significance`。
5. 无脉冲（`tempo.reason='no-pulse'`）→ `estimated` + `no-pulse`，不输出 `beats`。
6. cap 上限 `hypothesis`，允许 weakest 结论；不得把 `p` 当 BPM 置信度。

**测试**：120 BPM click 8s → `bpm≈120`、拍点 F1 > 0.8、`p<0.05`；白噪声 → `hypothesis` + `beat-not-significant`；静音 → `no-pulse`。

**验证**：`node --test packages/breakdown/test/beat-grid.test.mjs`

#### T4.3 `sections`

**文件**：`src/caps/audio/sections.mjs`、`test/sections.test.mjs`

**步骤**

1. 无 deps；无音频 provider → `unsupported` + `no-audio-provider`；`audioOf` 取 mono；STFT（1024/512）；按 1s 窗聚合频带能量。
2. 自相似矩阵 + checkerboard kernel novelty；峰值间距 ≥ 4s；合并 < 2s 段。
3. 输出 `m:{method:'novelty',boundaries,segments}`；`confidence:'estimated'`；无显著峰 → `no-structure`。

**测试**：3s 低音 + 3s 高音 + 4s 静音 → 边界在 3s/6s ±1s；稳态噪声 → `no-structure`。

**验证**：`node --test packages/breakdown/test/sections.test.mjs`

#### T4.4 provider 接口与 17 段实测

**文件**：`src/providers/types.mjs`、`bench/beats.mjs`

**步骤**

1. `AudioProvider` 增加 `stems?(src,{model})`、`diarize?(src,{maxSpeakers})`；`transcribe?` 已有，补 JSDoc。
2. `bench/beats.mjs` 复用 RES-003 的 17 段；输出拍点 F1、随机基线、p 值、BPM 误差。
3. 分轨/说话人/ASR 只做“provider 存在/缺失”的契约测试，不评估模型准确率（没有权重）。
4. 许可审查：BandIt/UVR/SenseVoice/pyannote；结论写进 RES-018 或新 RES。

**M4 退出**：拍点 F1 ≥ 随机基线 + 0.15 且 `p<0.05`；否则不暴露拍点结论，只保留 `onset/tempo`。段落按实测决定是否默认开启。

**实测（2026-11-27）**：`node bench/beats.mjs` 合成 click 90/120/140 BPM → F1 0.774/0.970/0.811，随机基线 0.337/0.364/0.392，均 `p=0.005`；BPM 误差 0.71/0.97/1.11；白噪声 `p=0.93` → `hypothesis`；静音 → `no-pulse`。段落 3 s/6 s 边界 F1 1.0，稳态噪声 → `no-structure`。17 段真实语料没有人工拍点真值，`bench/beats-corpus.json` 只报 BPM 差值与缺失跳过，不报 F1；媒体不进仓库。结论：`beatGrid` 可以暴露，但上限保持 `estimated`；`sections` 不进 cheap card，按需运行。

### M5 宿主接入与文档（P1）

#### T5.1 注册与 kind

**文件**：`src/index.mjs`

**步骤**

1. `createBreakdown` 调用 `registerVideoCapabilities`、`registerTextCapabilities`。
2. `AUDIO_CAPS` 加 `beatGrid`、`sections`；`kindOf('beatGrid'|'sections') === 'audio'`。
3. `capabilities()` 自动列出新 cap；无需改 Registry。

**验证**：`node --test packages/breakdown/test/registry.test.mjs`；新增断言 `capabilities()` 包含新 id。

#### T5.2 CLI `--cap`

**文件**：`packages/openfilm/src/breakdown-cli.mjs`、`packages/openfilm/src/breakdown-cli.test.mjs`

**步骤**

1. `probe` 新增 `cap: {type:'string'}`；与 `--shots/--vad/--music` 互斥，且总数只能一个。
2. `--cap <id>` 直接作为 cap id；未知 id 由 `registry.get` 抛错，CLI 转成 `analysis-failed`。
3. 帮助文本：`probe <path> [--shots|--vad|--music|--cap <id>] [--budget S|M|L|XL]`。
4. JSON 输出沿用 `evidence[]`/`warnings[]`；新 cap 的 `m/md/l` 原样透出（`evidence` 目前只透 `m`，需加 `md/l`，或保留 `m` 并把拟合放 `m`？**决定**：`breakdown probe --json` 的 `evidence[]` 增加 `md/l`，与证据契约一致）。

**测试**：`breakdown probe a.mp4 --cap motion --json` 调用 `host.probe('motion', …)`；`--cap nope` 返回失败；`--cap motion --shots` 报“one probe at a time”。

**验证**：`node --test packages/openfilm/src/breakdown-cli.test.mjs`

#### T5.3 宿主探针与渲染

**文件**：`packages/openfilm/src/breakdown-host.mjs`、`packages/openfilm/src/breakdown-host.test.mjs`

**步骤**

1. `probe` 不再只特判 `vad`；通用路径调用 `engine.probe(id,{source,budget})`；缺 provider 由 cap 自己返回 `unsupported`。
2. `recordsOf`/`probe` 的返回值保留 `m/md/l`。
3. 宿主不注入 OCR/人脸 provider；`--cap ocr` 在默认宿主上返回 `unsupported` + `no-ocr-provider`，这是预期答案。

**验证**：`node packages/openfilm/scripts/sync-breakdown.mjs`；`node --test packages/openfilm/src/breakdown-host.test.mjs`

#### T5.4 文档与索引

**文件**：`docs/superpowers/specs/2026-11-24-portable-evidence-package-design.zh-CN.md`、`docs/superpowers/research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md`、`docs/superpowers/README.zh-CN.md`

**步骤**

1. SPEC-013 §7 能力目录补新 cap 与成本/失败模式。
2. RES-018 的 P0/P1/P2 状态更新为“已迁移/评测中/未迁移”。
3. README 阅读顺序加 SPEC-016（已加则跳过）。
4. 用户可见变化加 changeset（若 `openfilm` 包对外可见）。

**验证**：`pnpm check:docs`；`pnpm audit:public`

**M5 退出**：`pnpm --filter @openfilm/breakdown test`、`pnpm --filter @openfilm/breakdown typecheck`、`pnpm --filter openfilm test`、`pnpm check:docs` 全绿；Agent 能通过 `breakdown probe --json` 在不读原始帧的情况下回答“哪几镜在推、哪几镜有字幕”。

**验证记录（2026-11-27，R-511）**

- `pnpm --filter @openfilm/breakdown test`：132 通过；`pnpm --filter @openfilm/breakdown typecheck`、`pnpm typecheck`：通过。
- 宿主与 CLI：`node --test src/breakdown-cli.test.mjs src/breakdown-host.test.mjs` 35 通过；`--cap` 任意 id、未知 id 失败、`--cap` 与旧开关互斥、`unsupported` 探针不落库均有断言。
- `pnpm check:docs`：通过（35 篇文档、277 条链接）。
- `pnpm --filter openfilm test`：**未全绿**，7 项失败，均不在本分支改动的文件内：
  - `studio/server/stage.test.mjs` 4 项（文字盒宽度、层的半像素位置）与 `studio/server/clip-export-regressions.test.mjs` 1 项（字幕保留所选位置）在基线 `3b2d3a2`（`dev` 工作树，本分支的 merge-base）上逐项复跑同样失败，是本机字体度量差异，不是本分支引入；
  - `src/video-effects.test.mjs`、`studio/project-title.test.mjs` 各 1 项单独复跑通过，是全量长跑下的偶发时序。
- `node scripts/audit-public.mjs --no-secrets`：仅 8 条既有本机私有路径发现，与基线一致（本机未装 gitleaks）。

## 4. 测试矩阵

| 能力 | 正常路径 | 边界 | 缺失 provider | 置信上限 | 关键断言 |
| --- | --- | --- | --- | --- | --- |
| `record` | 无 key / 有 key | 重复 key 由 cap 保证 | — | — | 旧 id 不变；新 id 唯一 |
| `shots` | 3 镜 | 0.2s 短镜、0.05s 闪切 | 无 `scenes` → `unverified` | exact | 区间覆盖、非重叠、`times` 兼容 |
| `rhythm` | 3 镜 | 1 镜、0 时长 | 无 shots → `unverified` | exact | cuts/min、中位数 |
| `transitions` | 6 类 | 模糊转场 → `ambiguous` | 无帧 → `unsupported` | estimated | 类型、区间、`ambiguous` |
| `cadence` | 24→30 | 短于 2s、VFR | 无帧 → `unsupported` | estimated | period/fpsHint |
| `motion` | 平移/缩放/静止 | 无纹理、遮挡 | 无帧 → `unsupported` | estimated | 速率、类别、`tracking-lost` |
| `kenburns` | 线性推拉 | 前景运动 → `not-rigid` | 无 motion → `unsupported` | model | 参数误差、R² |
| `composition` | 黑边+人脸 | 无人脸、无黑边 | 无帧 → `unsupported` | hypothesis | letterbox、景别、警告 |
| `overlays` | 静态贴纸/PiP | 移动背景、无候选 | 无帧 → `unsupported` | estimated | bbox、轨道、空汇总 |
| `ocr` | 同文本多帧 | 文本变化切分 | 无 OCR → `unsupported` | estimated | 轨道数、文本、bbox |
| `packaging` | 黑底白字 | 样式冲突 | 无 OCR/帧 → `unsupported` | model | 颜色、字号、位置 |
| `embeddedAssets` | 截图/PiP | 无候选 | 无 overlays → `unsupported` | estimated | kind、冻结比例 |
| `beatGrid` | 120 BPM click | 白噪声、静音 | 无音频 → `unsupported` | hypothesis | BPM、F1、p、警告 |
| `sections` | 三段音频 | 稳态噪声 | 无音频 → `unsupported` | estimated | 边界、`no-structure` |

**通用断言**

- 每条记录通过 `EvidenceRecordSchema`，`confidence ≤ cap.confidenceCap`（`execute.mjs` 已强制）。
- 每个 cap 的多条记录 `evidenceId` 唯一；逐镜记录的 `target.shot` 与 `key` 后缀一致。
- 无 provider 时返回 `unsupported`/`unverified`，不得返回全 0 或空数组冒充测量。
- `ctx.derived` 只做进程内共享；测试不得依赖跨 `createBreakdown` 实例的 derived。

## 5. Bench harness

### 5.1 合成样本

`bench/synthetic/cases.mjs` 用纯函数画帧，不依赖 ffmpeg、文件或网络。每个 case 返回：

```js
{ name, provider, source, truth: { transitions:[{t0,t1,kind}], shots:[...], motion:{...}, ... } }
```

样本清单：

| 组 | 样本 | 真值 |
| --- | --- | --- |
| 切点/转场 | hard-cut、fade-black、fade-white、dissolve、wipe-lr、wipe-tb、flash、jump | 类型、区间、方向 |
| 帧率 | 30fps 每 5 帧重复、纯 30fps、24fps 原生 | period、fpsHint、pulldown |
| 运动 | 平移 2px/帧、缩放 1%/帧、静止、随机抖动 | 类别、速率 |
| Ken Burns | 线性 zoom 1.0→1.2、线性 pan | zoomPerSec、panPxPerSec、duration |
| 构图 | 上下黑边、左右黑边、fake face 大/中/小 | letterbox、shotScale |
| 文字 | 静态字幕、文本变化、贴纸、PiP、截图 | bbox、text、kind |
| 音频 | 120 BPM click、白噪声、静音、三段能量 | bpm、beats、p、boundaries |

**注意**：合成帧的 `t` 由 `fps` 决定；切点真值必须与帧索引对齐，避免“算法对、标注错”。

### 5.2 指标

`bench/metrics.mjs`：

- `boundaryF1(pred, truth, tol)`：一对一匹配，匹配距离 ≤ tol；未匹配计 FP/FN。
- `matchEvents(pred, truth, tol)`：按区间中点匹配；返回 `{tp,fp,fn,typeConfusion}`。
- `iou(a,b)`：归一化 bbox。
- `charAccuracy(pred, truth)`：`1 - levenshtein / max(len)`。
- `classification(pred, truth)`：准确率 + 混淆矩阵。
- `beatF1(predBeats, truthBeats, tol=0.05)`。
- `chanceBaseline(onsets, beats, n=200, rng)`：随机平移/打乱后的 F1 分布，返回均值与 p 值。

### 5.3 命令行

```bash
# 合成：切点/转场/帧率
node packages/breakdown/bench/transitions.mjs --json out/transitions.json

# 合成 + 真实清单：运镜/构图
node packages/breakdown/bench/motion.mjs --manifest packages/breakdown/bench/corpus.json --json out/motion.json

# 文字/包装（合成 + 10 条真实）
node packages/breakdown/bench/text.mjs --manifest packages/breakdown/bench/corpus.json --json out/text.json

# 拍点/段落（17 段）
node packages/breakdown/bench/beats.mjs --manifest packages/breakdown/bench/audio.json --json out/beats.json
```

约定：

- bench 不是 `node --test` 的一部分；`bench/*.mjs` 以 `#!/usr/bin/env node` 开头。
- 每个 bench 输出“逐例 + 汇总 + 门槛结论”；低于 §7 门槛时退出码 1。
- `--json` 路径默认写到系统临时目录；不接受项目内相对路径，避免把媒体/报告混进仓库。
- 真实媒体不提交；`corpus.json` 只写 `path`（相对/绝对由用户提供）、`sha256`、`groundTruth` 路径。缺失文件时 bench 报 `missing-media` 并跳过该例，不失败整轮。

### 5.4 真实语料与标注

| 语料 | 数量 | 标注 | 存放 |
| --- | --- | --- | --- |
| 切点/转场 | 20 | 双人标切点、转场类型/区间 | `bench/ground-truth/transitions/*.json` |
| 运镜/构图 | 20 | 双人标相机类别/景别 | `bench/ground-truth/motion/*.json` |
| 字幕/包装 | 10 | 字符、bbox、样式 | `bench/ground-truth/text/*.json` |
| 嵌入素材 | 10 | 区间、kind | `bench/ground-truth/embedded/*.json` |
| 拍点/段落 | 17 | RES-003 已有标注 | `bench/ground-truth/audio/*.json` |

标注协议：

- 时间以秒为单位，保留 3 位；切点取第一帧新内容的显示时间。
- 转场区间取“开始混合”到“完全新内容”；硬切 `t0=t1`。
- 双人分歧 > 0.1s 或类型不一致的样本进仲裁；仲裁前不计入指标。
- 调参集/测试集固定，测试集只在最终验收跑一次；任何阈值改动都要重跑调参集并记录。

## 6. 宿主接入

### 6.1 能力注册

`createBreakdown` 内置注册三个区：

```text
color  → stats/palette/anchor/fitTree/evaluate/annotate/bakeLut/coverage/stability
video  → shots/rhythm/transitions/cadence/motion/kenburns/composition/overlays/embeddedAssets
text   → ocr/packaging
audio  → probeAudio/loudness/.../beatGrid/sections
```

`colorCardCaps` 仍是 `['shots','stats','palette','anchor']`；`shots` 从 video 区注册但仍在 color card 集合中。`audioCardCaps` 不变。

### 6.2 CLI

```bash
openfilm breakdown probe <path> --shots          # 快捷方式
openfilm breakdown probe <path> --cap transitions --json
openfilm breakdown probe <path> --cap motion --budget M --json
```

- 旧快捷方式行为不变；`--cap` 是通用入口。
- `--json` 的 `evidence[]` 透出 `cap/version/confidence/m/md/l/warnings`，不裁剪拟合字段。
- 未知 cap、预算不足、缺 provider 都走现有错误/`unsupported` 路径，不新增 exit code。

### 6.3 不做的宿主工作

- 不把新 cap 塞进 `breakdown status/find/card/index` 的默认卡。
- 不实现 `film.html` 字段、不实现 `look --json` 机械层投影（等 SPEC-010 拆解单）。
- 不加载 OCR/人脸/分轨模型；宿主默认没有这些 provider。
- 不做 Studio UI。

## 7. 验收门禁

| 能力 | 门槛（必须） | 目标 | 语料 |
| --- | --- | --- | --- |
| 切点 | 合成 F1 ≥ 0.98；真实 ±0.1s F1 ≥ 0.85 | 真实 ≥ 0.90 | 20 条合成 + 20 条真实 |
| 转场 | 6 族准确率 ≥ 0.70 | ≥ 0.80 | 合成 + 真实 |
| 帧率 | 24→30 检出 10/10 | period 误差 0 | 合成 |
| 运镜 | 相机类别一致率 ≥ 0.70 | ≥ 0.80 | 20 条真实 |
| Ken Burns | 缩放误差 ≤ 10%；平移误差 ≤ 2px/s | 缩放 ≤ 5% | 合成 |
| 构图 | 画幅框合成 100%；景别一致率 ≥ 0.75 | ≥ 0.85 | 合成 + 双人标注 |
| OCR | 字符准确率 ≥ 0.85；bbox IoU ≥ 0.70 | ≥ 0.90 | 10 条字幕 |
| 拍点 | F1 ≥ 随机基线 + 0.15 且 p < 0.05 | +0.25 | 17 段 |
| 段落 | 边界 F1 ≥ 0.60 | ≥ 0.75 | 17 段 |
| 性能 | 60s 1080p ≤ 1× 实时 | ≤ 0.5× 实时 | 本机 |

**否决规则**：任一“门槛”不达标 → 该能力不进入默认暴露；只保留 `unsupported`/`estimated` + 警告，或退回上一阶段。不得用调参集结果冒充测试集结果。

## 8. 风险与回退

| 风险 | 触发 | 回退 |
| --- | --- | --- |
| provider `scenes` 跨版本不稳定 | 真实 F1 低且不同 ffmpeg 差异大 | 实现 `cutTrack`（96px HSV+像素差）；仍不达标则只输出 `times`，不细分转场 |
| 转场分类过拟合 | 合成 0.95、真实 0.6 | 只暴露 `cut/not-cut`；`kind` 固定 `cut` + `ambiguous` |
| 逐镜 id 冲突 | 同一 cap 重复 key | 测试失败；cap 用 `s{index}`/`tr{index}`/`a{index}` 保证唯一 |
| OCR/人脸 provider 缺失 | 宿主没装模型 | `unsupported` + `no-ocr-provider`/`no-face-provider`；UI/Agent 显示“未测” |
| 拍点不显著 | `p ≥ 0.05` | 只保留 `onset/tempo`，`beatGrid` 标 `hypothesis` + 警告 |
| 模型许可不清 | 分轨/ASR 权重条款未确认 | 只留 provider 接口；不打包、不默认启用 |
| 包体积/耗时膨胀 | 新 cap 进入默认卡 | 默认卡不变；成本门控 + 探针手动触发 |
| 旧缓存污染 | 升版后旧记录被读 | `paramsHash` 含版本，自动失效；不手工删缓存 |
| dev 未提交文档冲突 | README/RES-015/016 未提交 | 合并前同步 `dev`；本分支不改未提交内容 |
| 宿主 vendor 漂移 | 改了包没 sync | `sync-breakdown.mjs --check` 入门禁；CI/发布前必须 0 drift |

## 9. 提交、合并与发布

### 9.1 提交粒度

| 提交 | 内容 |
| --- | --- |
| `docs: add SPEC-016 and implementation plan` | SPEC-016、本文件、README 索引（当前） |
| `feat(breakdown): give records a stable key` | T1.1 |
| `feat(breakdown): shots v2 with intervals and min length` | T1.2 + T1.3 |
| `feat(breakdown): transitions and cadence` | T1.4 + T1.5 + T1.6 |
| `feat(breakdown): global motion and Ken Burns` | M2 |
| `feat(breakdown): composition` | T2.4 |
| `feat(breakdown): overlays, OCR and packaging` | M3 |
| `feat(breakdown): beat grid and sections` | M4 |
| `feat(openfilm): probe any capability by id` | T5.2 + T5.3 |
| `docs: update capability catalogue` | T5.4 |

每个提交必须带对应测试；先失败后实现。不要在一个提交里混入无关格式化。

### 9.2 合并前检查

```bash
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
node packages/openfilm/scripts/sync-breakdown.mjs --check
pnpm --filter openfilm test
pnpm check:docs
pnpm audit:public
```

合并回 `dev` 用 `--no-ff`；合并前先同步 `dev` 的未提交 RES-015/016 与 README，解决索引冲突。`dev` 不 push（origin 是上游）。

### 9.3 发布影响

- `@openfilm/breakdown` 是 private 包，不发布；`openfilm` 的 vendored 源码变化会进包。
- `shots` v2 改变缓存键（版本 2），旧项目首次 `card` 会重算；这是预期迁移成本。
- 新 cap 不改变默认卡输出；除 `probe --cap` 外无用户可见行为。
- 若加 changeset，写“breakdown probe 支持按能力 id 运行；镜头证据增加区间/转场/运镜/OCR/拍点”，不承诺未达标指标。

## 10. 未决项

| # | 问题 | 当前倾向 | 决策点 |
| --- | --- | --- | --- |
| Q1 | 是否自研 `cutTrack` | 先用 provider `scenes` + 局部细化；真实 F1 < 0.85 再自研 | M1 退出 |
| Q2 | 人脸/OCR provider 选型 | 不选型，先留接口；YuNet/RapidOCR/PaddleOCR 许可与体积实测后再定 | M3 前 |
| Q3 | 17 段是否足够拍点评测 | 先跑；不足扩到 30 段 | M4 |
| Q4 | 逐镜 id 稳定性 | 接受重切后 key 变化；注释用 `(sha256,t0,t1)` 键 | M1 评审 |
| Q5 | `rhythm` 是否进卡 | 先探针；`find` 增加节奏过滤后再进卡 | M5 |
| Q6 | 分轨/说话人许可 | 未确认前只留 provider | M4 |
| Q7 | ffmpeg `scenes` 跨版本差异 | bench 记录 ffmpeg 版本；差异大时自研 | M1 |
| Q8 | `--cap` 与快捷开关并存 | 保留旧开关 + 新 `--cap`；不废弃旧开关 | M5 |
| Q9 | 景别阈值 | 先用通用阈值；双人标注后校准 | M2 |
| Q10 | 宿主是否注入 OCR provider | 本轮不注入；由外部宿主/后续插件提供 | M5 |

## 11. 命令速查

### 基线（开工前）

```bash
git -C D:\openfilm\.worktrees\feat\R-511-rea-capability-transfer status --short
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
node packages/openfilm/scripts/sync-breakdown.mjs --check
```

### 单测（按任务）

```bash
node --test packages/breakdown/test/record-key.test.mjs
node --test packages/breakdown/test/shots-v2.test.mjs
node --test packages/breakdown/test/rhythm.test.mjs
node --test packages/breakdown/test/transitions.test.mjs
node --test packages/breakdown/test/cadence.test.mjs
node --test packages/breakdown/test/metrics.test.mjs
node --test packages/breakdown/test/vision.test.mjs
node --test packages/breakdown/test/motion.test.mjs
node --test packages/breakdown/test/kenburns.test.mjs
node --test packages/breakdown/test/composition.test.mjs
node --test packages/breakdown/test/overlays.test.mjs
node --test packages/breakdown/test/ocr.test.mjs
node --test packages/breakdown/test/packaging.test.mjs
node --test packages/breakdown/test/embedded-assets.test.mjs
node --test packages/breakdown/test/beat-grid.test.mjs
node --test packages/breakdown/test/sections.test.mjs
```

### 整包与宿主

```bash
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
node packages/openfilm/scripts/sync-breakdown.mjs
node --test packages/openfilm/src/breakdown-cli.test.mjs
node --test packages/openfilm/src/breakdown-host.test.mjs
pnpm --filter openfilm test
pnpm check:docs
pnpm audit:public
```

### Bench

```bash
node packages/breakdown/bench/transitions.mjs --json out/transitions.json
node packages/breakdown/bench/motion.mjs --manifest packages/breakdown/bench/corpus.json --json out/motion.json
node packages/breakdown/bench/text.mjs --manifest packages/breakdown/bench/corpus.json --json out/text.json
node packages/breakdown/bench/beats.mjs --manifest packages/breakdown/bench/audio.json --json out/beats.json
```

## 12. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-27 | 初稿：范围、文件地图、M0–M5 任务、测试矩阵、bench、宿主、验收与合并策略 |
