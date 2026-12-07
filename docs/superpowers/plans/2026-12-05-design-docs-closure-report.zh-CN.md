# 设计文档闭环报告（L1–L10；L7 HOLD）

> 分支：`feat/design-docs-closure`（worktree `.worktrees/feat/design-docs-closure`），基线 `dev` `6c80deb`。
> 日期：2026-12-05。计划：[总闭环计划](2026-12-05-design-docs-closure.zh-CN.md)、[SPEC-015 计划](2026-11-23-color-replication.zh-CN.md)（22/22 勾选）、[SPEC-012 计划](2026-12-05-color-evidence-model.zh-CN.md)（15/15 勾选）、[G10 计划](2026-12-05-eval-gate.zh-CN.md)（10/10 勾选）、[SPEC-017 计划](2026-12-05-validity-gate.zh-CN.md)（11/11 勾选）。
> 覆盖：L1 SPEC-015（本文 §1–§5）、L2 SPEC-012（本文 §L2）、L3 SPEC-016（本文 §L3）、L4 SPEC-017（本文 §L4）、L5 SPEC-018（本文 §L5）、L6 SPEC-013（本文 §L6）、L8 SPEC-011（本文 §L8）、L9 SPEC-008（本文 §L9）、L10 SPEC-002/003/004/006（本文 §L10）；L7 SPEC-019 HOLD，未执行。
> 口径：只有本报告列出的命令实际跑过、输出如下，才把 SPEC-015 / SPEC-012 / SPEC-016 / SPEC-017 的 `implementation` 写成「已实现」；T1 未测的部分单独列出。

## 1. 落地项

| 里程碑 | 落地 | 位置 |
| --- | --- | --- |
| M1 模板核心 | 清单 `look-template.json` 校验（未知节点、`screen` 白名单、路径越界）、参数空间强度插值、确定性 CTF 编译、golden 哈希、`lut3dXml`、`lookOf`/`withLook` | `src/color/look.mjs`、`edit.mjs`、`chain.mjs` |
| M2 参考与提取 | 外部视频/多帧/指定秒数的 `referenceOf`；`makeLook` 拟合（CDL、tone、hueCurve 参数层）、置信度与警告；CLI `look make\|list\|show\|rm\|apply\|check`；skill 文档 | `plugins/color/grade.mjs`、`plugins/color/look.mjs`、`bin/look.mjs`、`skills/color/SKILL.md` |
| M3 应用与 UI | `lookWrite` 纯函数（链顺序、同 slug 替换）、`look-template.ts`、`/looks` 路由（列/建/应用/检查/删）、ColorDesk `looks` 页签、`screen` 变体与页面拒绝路径 | `studio/ui/src/lib/clip-color.ts`、`look-template.ts`、`ColorDesk.tsx`、`Looks.tsx`、`plugins/color/server.mjs` |
| M4 指标与检查 | CIEDE2000（Sharma 向量）、Lab 分位数、一维 Wasserstein、16³ 直方图交集、SSIM、时间稳定性；`look check` 配对/非配对报告与 `--baseline none\|match\|filter:<id>` | `plugins/color/quality.mjs`、`grade.mjs` |
| M5 基准与收尾 | 确定性 PRNG、受限算子空间、24 个真值 look × 6 类素材；算子 F1、参数误差、函数空间 ΔE00、跨场景泛化、置信度 ECE、成本；基线结果与引用 | `plugins/color/bench/synth.mjs`、`bench.test.mjs`、`bench/results/2026-12-05.json` |

基准在收尾时还挖出并修掉三个真实缺陷：

1. 单侧移动的色相曲线把未动的一侧写成两点周期曲线，读取器拒绝（30/144 个拟合不可读）。
2. 拟合器按 HSV 色相测量，色相曲线求值器按 HSY 工作，约 60° 错位；修正后同场景 p95 从 1.99 降到 1.09。
3. 浏览器构建经 `look-template.ts` 引入 `src/color/look.mjs` 的 `node:crypto`，UI 打包失败；哈希辅助移进测试，`look.mjs` 保持浏览器可用。

## 2. 验证输出

```text
node --test <color tests: plugin test/*.test.mjs, quality, bench, src look/edit>
  tests 45  pass 45  fail 0
pnpm --filter openfilm typecheck        # 通过（无输出即通过）
pnpm check:docs                         # docs check ok: 44 documents, 372 internal links, 0 errors
pnpm --filter openfilm build:ui         # ✓ built in 8.27s（仅 chunk 体积提示）
```

合成基准（`bench/results/2026-12-05.json`，种子 20261205；数字以 JSON 为准）：

- 24 个真值 look × 6 类素材 = 144 次拟合。
- 算子 micro F1 0.831（P 0.730，R 0.965），macro 0.817。
- 参数：CDL slope 0.01、offset 0.00、saturation 0.03；tone amount 0.06。
- 函数空间 ΔE00：p50 0.28、p95 1.09（p90 of p95 3.19，最差 7.80），p95 > 3 的 18 行。
- 跨场景：比值 0.99、p90 1.01，100% 在 2× 内。
- 置信度：ECE 0.201，p95 ≤ 2 的接受率 72%。
- 成本：单次拟合中位数 16.1 ms（p95 19.3），整套 3.4 s。

## 3. 未做项

- 真实参考片基准（SPEC-015 §6.3：≥10 段、配对/非配对、与 `match`/库滤镜/人工模板对比）与人眼 2AFC：设计上后置，本轮只做合成线 A。
- 残差 3D LUT：schema 预留，参数层之外的增强仍未实现。
- Studio 内的目测冒烟（页签是否可见、应用后预览是否无断层）：本环境无浏览器自动化；由 `build:ui`、`/looks` 路由测试与 `clip-color.test.ts` 覆盖功能路径，界面目测留给人工。
- SPEC-012 的卡片/证据树（L2）按依赖顺序另起循环。

## 4. 已知缺口

- 算子精确率 0.73：拟合器倾向多给一条色相/色调曲线；召回高（0.965），代价是参数层略「过解释」。
- 置信度 ECE 约 0.20：准确率在 p95 ≤ 2 附近接近二值，平滑的置信线难以贴合；当前斜率是按实测标定的诚实值，不是过拟合后的漂亮值。
- 最差一行 p95 7.80 与 p90 of p95 3.19：少数低色相变化素材上仍有尾部误差，后续可考虑在色相拟合中加入覆盖不足保护。

## 5. 提交

- `26c5dd1` Docs: adopt the C1 look-template decision and the closure plan
- `d262c17` Color: a look template core (SPEC-015 M1)
- `171198d` Color: a file's reference read across it (SPEC-015 M2, reference)
- `51aeaa4` Color: fit a look from a reference, and measure it (SPEC-015 M2/M4)
- `349e2f8` Color: the look CLI — make, list, show, apply, check, rm templates
- `0a0587c` Color: look templates fitted from a shot or a picture, applied in the workbench
- `024ddf5` Color: the synthetic bench, its baseline, and SPEC-015 closed

---

## L2 · SPEC-012 色彩证据模型（2026-12-05）

### 1. 落地项

| 里程碑 | 落地 | 位置 |
| --- | --- | --- |
| M1 色彩卡 | `stats` 补 `chromaP50`、三带 AB 均值（shadow `<p25`、mid `p25–p75`、high `>p75`）、四色相份额；`color-card/0` schema；`colorCardOf` 投影 §3.3 词表（key 30/60、contrast 40/70、saturation 8/15、cast ΔE>3）与可推导警告；`materialize` 带上新测量 | `packages/breakdown/src/caps/color/stats.mjs`、`card.mjs`、`src/schema/color-card.mjs`、`src/materialize.mjs` |
| M2 树文档 | `openfilm.look` 增加可选 `annotations`/`sourceStats`；`colorTreeOf` 组装 anchor 视图、`fitResidual`（mean/p90/p95/over5）、`coverage`（lut17Fill/samples/shots）与 `untested`；`annotate` 只吃树 | `src/schema/look.mjs`、`src/caps/color/tree.mjs` |
| M3 任务视图 | `verdictOf`：accept 需 mean ≤1.5、over5 ≤2% 且 fill ≥0.98；fill ≥0.95 才到 accept-tail（≤3 ΔE）；fill <0.95 或数字缺失一律拒收。`planBreakdown`：mixed-shots 才请求 fitPerShot，并以 `deferred` 明示未实现。`planApply`：amount 0.75、联合 + 调色板距离。`paletteDistance`：对称最近邻 ΔE00 均值 | `src/color-tasks.mjs`、`src/caps/color/palette.mjs` |
| M4 评测与收尾 | 7 个 160×160×3 合成场景（5 个单色相三带场景 + 灰场 + 3-D 随机立方体对照），标签真值由绘制构造；结果 JSON 与阈值/确定性测试 | `packages/breakdown/bench/color-evidence.mjs`、`bench/results/2026-12-05.json`、`test/color-evidence.test.mjs` |

M4 期间挖出并修掉两处真实缺陷：

1. cast 词表轴向错位。原实现按 Lab 平面直接四分，把 SPEC-012 §5.5 示例中的洋红区（`a>0,b<0`，`a/|b|` 0.31–0.55）判到别的名字上；改为与示例一致的规则：`b≥0` 且 `a<0` 为 green、否则 warm；`b<0` 且 `a ≥ 0.3|b|` 为 magenta、否则 cool。
2. 接受表的覆盖门控。实现最初只有 0.95 地板，SPEC §0.13 要求 ≤1.5 行在 17³ 填充率 ≥0.98 下才成立；改为 0.98 才给 accept，0.95–0.98 落 tail 并记 `coverage-tail` 理由。

### 2. 验证输出

```text
node --test packages/breakdown/test/*.test.mjs
  tests 194  pass 194  fail 0
node packages/breakdown/bench/color-evidence.mjs
  card agreement 44/44 (100.0%) p95 controlled 0.441 cube 13.976 fill max 0.286 -> accept 0 tail 0 refuse 7
node packages/openfilm/scripts/sync-breakdown.mjs
  breakdown vendor synced: 12 written, 0 removed
node --test packages/openfilm/src/card-summary.test.mjs packages/openfilm/src/breakdown-cli.test.mjs
  tests 43  pass 43  fail 0
pnpm --filter breakdown typecheck     # 通过（无输出）
pnpm --filter openfilm typecheck      # 通过（无输出）
pnpm check:docs                       # docs check ok: 44 documents, 380 internal links, 0 errors
```

基准（`packages/breakdown/bench/results/2026-12-05.json`；数字以 JSON 为准）：

- 受控单色相场景 fitTree p95 最大 0.441；3-D 随机立方体 13.976；灰场 16.419（见缺口）。
- 全部 7 行 fill 最大 0.286，均判 refuse/`coverage-low`。合成分段场景不覆盖 sRGB 立方体，接受分支不在合成场景上伪造——它由 RES-008 的实测数字（B 1.39/1.4%/1.0、A 2.60/13.1%/0.974）在单元测试中覆盖。
- 调色板距离（对灰场）：灰场自身 0，其余场景 15.358–30.359。

### 3. 未做项

- 逐镜头拟合：`planBreakdown` 以 `deferred: ['fitPerShot']` 明示，本轮不实现。
- `flat-highlight-curve` / `ambiguous-transfer` 警告：schema 词表保留，尚无证据生产者，不凭空判。
- LLM 自动规划：`planBreakdown`/`planApply` 是确定性视图；LLM 接口（§8）未接。
- 六态置信与 `gate()`：属于 SPEC-017（L4）；本层只记录 `fitResidual` 与 `coverage` 原始证据。
- 真实素材重跑：跨素材数字沿用 RES-008，未在新代码上重测。

### 4. 已知缺口

- 灰场 fit p95 16.419：无色度锚时按通道树的已知极限；评测把它排除在受控阈值之外，同时保留为对照行。
- 立方体 fill 0.286：3-D 随机像素不是按通道树可表达的素材，这是对照而非缺陷。
- `paletteDistance` 需要带 `lab` 的色板；`material-card/0` 的 `signature.palette` 只存 hex/share，评测改读 `palette` 能力记录。

### 5. 提交

- `178e15c` Color: a color card and its zone measurements (SPEC-012 M1)
- `5cf4557` Color: a look tree carries its evidence (SPEC-012 M2)
- `58475b3` Color: the breakdown and apply task views (SPEC-012 M3)
- `0119d38` Color: the color evidence bench, and SPEC-012 closed

---

## L3 · SPEC-016 真实语料评测门（2026-12-05）

### 1. 落地项

| 里程碑 | 落地 | 位置 |
| --- | --- | --- |
| G10 真值表 | RES-019（project_wingman，14 段）的逐能力判定冻结为 `eval/truth-table.mjs`：13 行，每行 `cost`、`disposition`、可量化门槛的 `criteria`（有数值的带 `measured`，仅有抽样判定的为 `null`）、观测摘要与理由 | `packages/breakdown/src/eval/truth-table.mjs` |
| 评测门 | `gateCaps()` 把表分为 `exposed` 6 / `candidates` 2 / `vetoed` 5；`refusalFor(cap)` 给出含语料来源与理由的拒绝文本，表外能力（colour、audio atoms）一律放行 | `packages/breakdown/src/eval-gate.mjs`、`src/index.mjs` |
| 宿主 veto | `probe()` 在注册表查询后、运行算法前查门；veto 抛 `HostError('vetoed-capability', …)`，不产生记录、不落 Store | `packages/openfilm/src/breakdown-host.mjs` |
| CLI veto | `probe --cap` 在调用宿主前用同一门拒绝，JSON `error.code = vetoed-capability`；`--shots/--vad/--music` 语义不变 | `packages/openfilm/src/breakdown-cli.mjs` |
| 成本档 | `composition`、`kenburns` 的 cost 从 S 改为 SPEC-016 §8 规定的 M | `src/caps/video/composition.mjs`、`kenburns.mjs` |
| 基准 | `bench/gate.mjs` 读真值表，写 corpus、每行 disposition、vetoed 清单与 counts；无媒体读取，输出确定 | `packages/breakdown/bench/gate.mjs`、`bench/results/2026-12-05-gate.json` |
| 测试 | 门/表/基纯函数与一致性 5 例；宿主与 CLI 的 veto 路径替换原 `ocr` unsupported 断言 | `test/eval-gate.test.mjs`、`breakdown-host.test.mjs`、`breakdown-cli.test.mjs` |

### 2. 验证输出

```text
node --test packages/breakdown/test/*.test.mjs
  tests 199  pass 199  fail 0
node packages/breakdown/bench/gate.mjs
  gate RES-019: exposed 6 candidate 2 vetoed 5 -> composition, embeddedAssets, ocr, packaging, sections
node packages/openfilm/scripts/sync-breakdown.mjs
  breakdown vendor synced: 0 written, 0 removed
node --test packages/openfilm/src/breakdown-host.test.mjs packages/openfilm/src/breakdown-cli.test.mjs
  tests 46  pass 46  fail 0
pnpm --filter breakdown typecheck     # 通过（无输出）
pnpm --filter openfilm typecheck      # 通过（无输出）
pnpm check:docs                       # docs check ok: 44 documents, 387 internal links, 0 errors
```

门的分级（`packages/breakdown/bench/results/2026-12-05-gate.json`；数字以 JSON 为准）：

- `expose`（6）：shots、rhythm、cadence、motion、kenburns、beatGrid。
- `candidate`（2）：transitions（位置可用，类型/时长不可信）、overlays（1 个确证水印、3 个误报）；显式探针仍可用，卡片与 LLM 工具不进入。
- `veto`（5）：composition（letterbox 2 个误报，且无人脸 provider）、embeddedAssets、ocr、packaging、sections（边界仅 237/318 s 命中）。

### 3. 未做项

- 双标注真实语料的数值 F1：RES-019 只给出抽样判定；表内 `criteria` 保留阈值，`measured` 为 `null` 时不下结论，也不伪造指标。
- `bench/wingman.mjs` 仍硬编码 `project_wingman` 真值，未改为读同一张表。
- `candidate` 的消费门：本轮只解除显式探针限制；卡片/LLM 工具读取 `gateCaps().candidates` 的过滤尚未接线（SPEC-017 L4 的 `gate()` 一并做）。

### 4. 已知缺口

- 门是固定表的纯函数：重标定需要新增 RES 并升 `version`，代码不自行学习阈值。
- 拒绝文案是英文（代码注释与错误信息按仓库约定用英文），CLI 人类可读输出因此也是英文。

### 5. 提交

- 本条提交：Eval: the G10 truth table, a veto at host and CLI, and SPEC-016 closed

---

## L4 · SPEC-017 有效性与消费门控（2026-12-05）

### 1. 落地项

| 里程碑 | 落地 | 位置 |
| --- | --- | --- |
| M2 标定 | 固定分桶 `[0, .5, .6, .7, .8, .9, 1]`、`nominalScore`、`calibrate()`（每桶 n/meanScore/accuracy、ECE、内容派生的 `calibrationId = cal_<16 hex>`）；`createBreakdown({ calibrationId })` 把它折进 `paramsHash` 与记录的可选字段；bench 用 6 个 T0 合成转场生成工件 | `src/calibration.mjs`、`bench/calibration.mjs`、`bench/results/2026-12-05-calibration.json`、`src/index.mjs`、`src/materialize.mjs`、`src/schema/evidence.mjs` |
| M3 sections | 8 带、chroma（12 折）、线性能量三视图各自求 novelty 峰；±1 s 内 ≥2 视图一致才发布边界；单视图进 `candidates` + `unstable-structure`；`m` 带 `subsets`、`details[].support/score`、`segments[].energyP50` | `src/caps/audio/sections.mjs`（version 2） |
| M4 provider | 缺 OCR provider 不读帧、`unsupported` + `no-ocr-provider`；无人脸 provider 时 `l.shotScale = 'unsupported'` + `no-face-provider`；provider 在但空检出保留 `estimated`，不写成“干净” | `src/caps/video/composition.mjs`、`test/provider-contract.test.mjs`、`test/composition.test.mjs` |
| M5 联合置信 | `jointOf()`：`cadence.duplicateRatio ≥ 0.46` 或 `fpsHint ≤ 16` 时把 `motion`/`kenburns` 的 `exact`/`estimated` 降为 `hypothesis` + `low-effective-fps`，纯投影不改原记录；`projectTagCard()` 先过联合投影 | `src/joint.mjs`、`src/tag-card.mjs` |
| M5 门控与 CLI | `gate()` 接受 `evidenceId`，拒绝理由前缀 `evidence <id>: `；affordances 传入字段最强的证据 ID；`breakdown card` 文本在 `gap` 行后列出被挡的 `delete-source`/`reframe`/`clean-reuse`；`--json` 结构不变 | `src/validity.mjs`、`src/tag-card.mjs`、`packages/openfilm/src/breakdown-cli.mjs` |
| 测试 | 标定 7、sections 6（含三视图共识与单视图候选）、联合 5、validity/tag-card 新增 3、provider 契约 1、CLI blocked 1 | `test/calibration.test.mjs`、`sections.test.mjs`、`joint.test.mjs`、`validity.test.mjs`、`tag-card.test.mjs`、`provider-contract.test.mjs`、`breakdown-cli.test.mjs` |

### 2. 验证输出

```text
node --test packages/breakdown/test/*.test.mjs
  tests 217  pass 217  fail 0
node packages/breakdown/bench/calibration.mjs
  calibration T0 synthetic-transitions-6: cal_0cf7b749abd510ac ece 0.1634 events 6 matched 6 correct 6 missed 0
  written packages/breakdown/bench/results/2026-12-05-calibration.json
node packages/openfilm/scripts/sync-breakdown.mjs
  breakdown vendor synced: 10 written, 0 removed
node --test packages/openfilm/src/breakdown-cli.test.mjs packages/openfilm/src/breakdown-host.test.mjs
  tests 47  pass 47  fail 0
pnpm --filter @openfilm/breakdown typecheck   # 通过（无输出）
pnpm --filter openfilm typecheck              # 通过（无输出）
pnpm check:docs                               # docs check ok: 44 documents, 395 internal links, 0 errors
```

标定分级（`packages/breakdown/bench/results/2026-12-05-calibration.json`；数字以 JSON 为准）：

- 6 个事件全部匹配、全部正确；声明 `estimated`（0.8）的样本全部落在 `0.9–1` 桶，n=3、meanScore 0.9333、accuracy 1。
- 整体 ECE 0.1634，方向是**欠自信**：机制证明“声明值可以被量”，不是“声明值已经准”。
- 工件带 `layer: T0` 与语料来源；`calibrationId` 只由内容派生，样本变则 id 变。

### 3. 未做项

- T1 真实标注语料与跨语料留出评测：没有授权数据，ECE 只覆盖 T0 合成。
- 真实 OCR / 人脸 / ASR provider：本轮只把“缺失即 unsupported”的契约测死，不新增 provider。
- motion 按分辨率/帧率标定：联合置信只处理 `duplicateRatio`/`fpsHint` 这一条可观测协变量。
- `delete-source` 的实际删除命令不存在；门控落在公共 `gate()` 与卡片 affordance，未来任何删除/覆盖命令必须调用它。
- L3 遗留的 `candidate` 消费过滤（卡片/LLM 工具读取 `gateCaps().candidates`）未接线；本轮没有把 candidate 能力放进卡片路径。

### 4. 已知缺口

- 4 s 单音 + 4 s 噪声只有能量视图看到变化，因此按规则留作候选而非边界；三视图共识依赖素材在 ≥2 个特征空间都有变化，安静素材可能因此弃权。
- 标定工件是构建期 JSON；运行时只接受调用方传入的 `calibrationId`，不校验该 id 是否对应仓库内工件——缓存键正确，信任链仍靠宿主。
- `jointOf()` 只下调内存投影；存储中的 motion/kenburns 记录保持原置信，读取时需经 `projectTagCard()` 才能看到联合结果。
- sections 的 novelty 边缘窗口被屏蔽，避免首尾伪峰；这也意味着开头/结尾 2 s 内的真实边界不会发布。

### 5. 提交

- 本条提交：Validity: a calibration artifact, multi-view sections, and joint confidence (SPEC-017 closed)

## L5 · SPEC-018 完整卡增强（2026-12-05）

### 1. 落地项

- 价目表：`packages/breakdown/src/enrich/pricing.mjs` 新增 `enrich-prices/0`（单一币种、`humanLimit`、按工具 `perMinute` 与 `source`）；`quoteFor` 按片长报价并保留 6 位小数；无条目、无时长、无价目表一律 `null`——未知不是免费。
- 授权：本地工具声明 `money { amount: 0, currency: 'USD', source: 'local' }`；`consentFor` 按“上传原片 → 未知价 → 超过 humanLimit → 联网 → 本地”升到 `human`/`confirm`/`auto`。
- 计划：`buildPlan` 计算 `cost.money`/`consent`，计划带 `cost.class`、`cost.confidenceCap`、顶层 `effects`、`tool.provider`/`providerVersion`；绑定哈希吸收 provider 版本；`planMatches` 依序判 `source-changed`/`card-changed`/`tool-changed`/`provider-changed`/`plan-expired`。
- 宿主：懒读 `.film/enrich-prices.json`（损坏 → `prices-invalid`）；provider 版本沿 `tool.provider` 读取；`buildEnrichPlan` 传片长、价目表与 provider 版本；G10 `veto` 保持不变，注入 provider 也不能让被否决能力运行或写证据。
- 台账与 CLI：`enrich-store.mjs` 的预算扩为每日次数 + 分币种金额，`checkBudget` 以 `runs`/`money` 拒绝并回报 spent/planned/limit，`noteRun` 累计实际金额；`enrich plan` 显示 `money` 行；`enrich run` 超额不调 probe，成功写 `actualMoney`/`provider`/`providerVersion` 与 `records[{cap, version, evidenceId}]`，同一计划重跑 `cached: true` 不重复计费；`enrich status` 附 `planned → actual`。
- 冲突：`tag-card/1` 对同 cap、同级置信、载荷不同的记录给出 `conflict` 状态 + 双方 `evidence` + `alternatives`，不选边；卡级 `evidence-conflict` warning，affordance 按 `hypothesis` 被挡；`ocr` + `packaging` 不同 cap 不误报。
- 测试新增/更新：`enrich.test.mjs` 12 例（报价、未知价授权、humanLimit、坏表、plan 绑定与 provider 版本变化）、`tag-card.test.mjs` 13 例（冲突、重复同答、跨 cap、强度差）、`enrich-store.test.mjs` 4 例（次数预算跨日、金额拒绝、分币种累计、未知价不拦金额）、CLI 40 例（含金额预算、实记回写、缓存重跑、provider 变化 stale）、宿主 13 例（含价目表与坏表、G10 否决不可注入绕过、`stats`→`color` 填充）。

### 2. 验证输出

```text
node --test packages/breakdown/test/*.test.mjs
  tests 227  pass 227  fail 0
node packages/openfilm/scripts/sync-breakdown.mjs
  breakdown vendor synced: 2 written, 0 removed
node --test packages/openfilm/src/breakdown-cli.test.mjs packages/openfilm/src/breakdown-host.test.mjs packages/openfilm/src/enrich-store.test.mjs
  tests 57  pass 57  fail 0
pnpm --filter breakdown typecheck   # 通过（无输出）
pnpm --filter openfilm typecheck    # 通过（无输出）
pnpm check:docs                     # docs check ok: 44 documents, 399 internal links, 0 errors
```

### 3. 未做项

- 真实厂商 OCR / 人脸 / ASR 联网客户端、真实报价与账单：本仓库无凭据，也无可复现服务。验证的是协议、注入式 provider、版本审计与预算路径；换成真实客户端属接线，不改契约。
- Studio 的 `/files/cards` 缺口 UI 与 `enrich status` 之外的计划续跑/取消：归 SPEC-019/路线图。
- OCR 在本构建维持 G10 `veto`（SPEC-016 §10.3）：宿主与 CLI 在运行前拒绝，CLI 端到端填充以假宿主注入 `frame.ocr` 验证，宿主端只断言否决不可绕过。

### 4. 已知缺口

- 价目表只有单币种；跨币种计划需要多张表或换算来源，本轮不做。
- 金额预算按计划估算拒绝；实际金额若高于估算，只在运行后累计、不回溯拒绝（无法在调用前知道真实价）。
- 冲突只比较同一 cap 的同级证据；“不同工具各自描述同一字段”仍按字段合并顺序展示，不算冲突。
- 缓存命中只看计划已跑且 source sha 一致；删除/重建证据库后重跑同一计划会重新计费。

### 5. 提交

- 本条提交：Enrich: priced plans, a money budget, and visible conflicts (SPEC-018 closed)

## L6 · SPEC-013 能力包（2026-12-05）

### 1. 落地项

- `chords`（`packages/breakdown/src/caps/audio/chords.mjs`）：STFT 4096/2048 @8 kHz，把 65–2000 Hz 折算为 12 音级，对 24 个大小三和弦模板做余弦相似度；5 帧多数平滑后合并区间。静音帧 `quality: 'none'`、`root: null`；整段无音调时带 `no-tonal-content`；置信 `estimated`，不做转位、调弦与七和弦。
- `melody`（`caps/audio/melody.mjs`）：YIN 基频跟踪（1024/256 帧、80–1000 Hz、阈值 0.15、抛物线插值）；未发声帧 `f0: 0`，轮廓之外给出 `voicedRatio`、中位/最小/最大、音级；voiced 比例 < 0.2 带 `mostly-unvoiced`，无音高时中位与音级为 `null`。没有音符切分与谱面。
- `stems`/`events` 占位（`caps/audio/stems.mjs`、`events.mjs`）：没有模型时返回 `unsupported` + `stems-model-missing` / `events-model-missing`，绝不返回空 stem 图或空标签冒充“测过且为空”；描述符 `confidenceCap: 'hypothesis'`（当前置信枚举没有 `approximate`）。
- 注册与分类：`caps/audio/index.mjs` 注册四个能力；`index.mjs` 的 `AUDIO_CAPS` 纳入 `chords`/`melody`/`stems`/`events`，证据仍归为音频文件级。
- 分析索引（`packages/openfilm/src/analysis-index.mjs`）：`createAnalysisIndexer({ project })` 只读 `.film/analysis/`，按 `<sha>/<cap>/` 取最新版本，输出 `analysis-index/0`（`version`、相对 `file`、`records` 证据 ID、`confidence` 计数、`paramsHashes`）；`digest` 覆盖除 `generatedAt`/`digest` 外的内容，重建同一证据得到同一摘要；`write` 先写临时文件再原子替换，`read` 缺失或损坏返回 `null`。
- 宿主：`breakdown-host.mjs` 新增 `indexAnalysis()`，在 `withAnalysisLock` 内构建并写入索引；索引文件本身不会被误当成一个 source 目录。
- 测试新增：`chords.test.mjs` 2 例（C major → A minor 顺序命名；静音为 `none`）、`melody.test.mjs` 2 例（440 Hz 为 A 且静音不发声；全静音带 `mostly-unvoiced`）、`audio-placeholders.test.mjs` 1 例、`analysis-index.test.mjs` 1 例（与 `recordsOf` 一致、重建摘要相同、写读一致、缺失/损坏为 `null`）。

### 2. 验证输出

```text
node --test packages/breakdown/test/*.test.mjs
  tests 232  pass 232  fail 0
node packages/openfilm/scripts/sync-breakdown.mjs
  breakdown vendor synced: 6 written, 0 removed
node --test packages/openfilm/src/analysis-index.test.mjs packages/openfilm/src/breakdown-host.test.mjs packages/openfilm/src/breakdown-cli.test.mjs packages/openfilm/src/enrich-store.test.mjs
  tests 58  pass 58  fail 0
pnpm --filter breakdown typecheck   # 通过（无输出）
pnpm --filter openfilm typecheck    # 通过（无输出）
pnpm check:docs                     # docs check ok: 44 documents, 403 internal links, 0 errors
```

### 3. 未做项

- Silero VAD / Demucs stems / AST events 的 ONNX 模型分发与推理：包内不分发模型，许可与体积未评估；`vad` 仍按注入式 provider 契约工作。
- `section`（命名段落类型）与 `chords`/`melody` 的人工标注真值：只有合成信号基准，没有准确率声明。
- `chords` 不识别转位、调弦漂移与七和弦；`melody` 不做音符切分、谱面与八度歧义校正。

### 4. 已知缺口

- 和弦模板是固定 12 平均律；乐器调弦偏 >50 cent 时会错标邻近音级，`tuning-drift` 只在失败模式里声明。
- YIN 只检查单声道；复调或强伴奏下会跟到伴奏基频，`pitch-octave-error` 只是残余风险，不是自动纠正。
- 索引只取每个 cap 的最新版本，历史版本保留在目录里但不在索引里；需要历史审计时要直接读 store。
- 索引摘要只看内容，不看时间；同一证据两次构建相同，但证据变化必然改摘要，不能用来判断“是否刚跑过”。

### 5. 提交

- 本条提交：Audio: chroma chords, YIN melody, model placeholders, and an analysis index (SPEC-013 closed)

## L8 · SPEC-011 Audio Map 生产者（2026-12-05）

### 1. 落地项

- `packages/breakdown/src/audio-map.mjs`：`buildAudioMap({ source, records })` 把已有音频证据投影为冻结的 `audio-map/0`。边界取 `0`、`duration`、`sections.boundaries`、`silence.segments`、`music_activity.runs`、`vad.segments`、`chords.segments` 的并集（3 位小数、去重、排序）；基础段是这些边界的非重叠划分。
- 标签挂在基础段：`silence`（重叠 ≥ 50% 时独占区间，按 §3.2 不与有声标签并发）、`music`、`speech`、`chord:<root>:<quality>`（`quality: 'none'` 不产生标签）；分数是区间重叠比例，`evidenceIds` 记录产生标签的每条证据。`items` 收 `onset.times`（`event`）与 `beatGrid.beats`（`beat`，`value` 为序号），按时间排序。`confidence` 是 `cap → 置信枚举` 的投影，同 cap 多值时为 `mixed`；`coverage` 列出 `ran` 与已知但未跑的 `skipped`。
- 读取：`queryAudioMap(map, t0, t1)` 返回相交的**原始**段（不裁剪、不改边界）与起点在区间内的事件；`segmentAt(map, t)` 返回含该时刻的段（文件末尾返回 `null`）。`joinAudioVisual(map, visual)` 只在 `sha256` 相同且 `t0`/`t1` 完全一致时返回 `{ audio, visual }` 对，不生成合并卡。
- 导出与宿主：`packages/breakdown/src/index.mjs` 导出 `buildAudioMap`/`queryAudioMap`/`segmentAt`/`joinAudioVisual` 与 `isAudioCap`；`breakdown-host.mjs` 新增 `audioMapOf(source)`，只筛选音频证据并投影，不运行能力、不写文件。`packages/breakdown/README.md` 更新能力清单。
- 测试：`packages/breakdown/test/audio-map.test.mjs` 6 例，用手工构造的证据记录（不依赖 DSP）：边界并集与 7 段划分、标签与证据 ID、静音独占、`none` 和弦无标签、items/置信/coverage、空证据单段、区间查询返回同一段对象、视觉 join 的键与不合并、跨素材不 join。宿主测试新增 1 例：`probe('stats')` 的证据不进音频图，`silence` 证据使 `segmentAt` 可回答区间标签，重复读取结果不变。

### 2. 验证输出

```text
node --test packages/breakdown/test/audio-map.test.mjs
  tests 6  pass 6  fail 0
node --test packages/breakdown/test/*.test.mjs
  tests 238  pass 238  fail 0
node packages/openfilm/scripts/sync-breakdown.mjs
  breakdown vendor synced: 2 written, 0 removed
node --test packages/openfilm/src/breakdown-host.test.mjs
  tests 14  pass 14  fail 0
pnpm --filter breakdown typecheck   # 通过（无输出）
pnpm --filter openfilm typecheck    # 通过（无输出）
pnpm check:docs                     # docs check ok: 44 documents, 408 internal links, 0 errors
```

补充：`node --test packages/openfilm/src/*.test.mjs` 全量为 491 例，476 通过；3 个失败都在 `look.test.mjs` 的 `look --full` 截图路径（浏览器字体/渲染），该文件与 `look.mjs` 在本分支未被修改（`git diff 6c80deb` 为空），属环境预存失败，与本循环无关。

### 3. 未做项

- §5 的完整 `audio-evidence/0`（独立 `evidence`/`labels`/`relations`/`features` 数组与 `grids`）没有实现：本轮只落地冻结的 `audio-map/0` 投影；M/L/R 分层与 `intent` 文件等 schema 定稿后再做。
- 音乐结构命名（`section` 类型）与 `stems`/`asr`/`events` 探针：没有模型或真值，地图里不会伪造 `singing`/`sfx`。
- 文本投影（§8.1）与 `audio ask`/`openfilm audio` CLI：先有纯函数与 JSON，CLI 留给后续计划。
- 按原子评测与置信校准：沿用 SPEC-013 的合成基准，没有新增真值。

### 4. 已知缺口

- 地图是证据的投影：没有 `vad` 输出时不会出现 `speech`，`coverage.skipped` 是唯一提示；调用方必须把 `skipped` 当作“未测”而不是“没有”。
- 边界来自估计器时整张图的置信仍是各能力自己的枚举；没有全局自动升级，也不做边界 ±0.3 s 的误差带字段。
- `silence` 用 50% 重叠阈值独占区间；当静音检测与音乐检测边界冲突时，静音优先，证据里仍保留 silence 记录的 ID。
- join 只认完全一致的 `(sha256, t0, t1)`，不做包含/重叠匹配；这保持了“不合并卡”，但调用方要先对齐边界。

### 5. 提交

- 本条提交：Audio: an audio-map producer, reversible range queries, and a non-merging visual join (SPEC-011 closed)

## L9 · SPEC-008 文档与路径收口（2026-12-05）

### 1. 落地项

- 发布路径：`git mv docs/releases/{TEMPLATE.md,0.4.0-custom.1.md} docs/ops/releases/`；`.github/workflows/custom-release.yml` 的 4 处 release notes 路径（`${VERSION}.md`、`${TAG#v}.md` 与两处 `TEMPLATE.md` 回退）同一次改到 `docs/ops/releases/`，不再出现“文档先于构建输入迁移”的状态。`docs/ops/releases/TEMPLATE.md` 的内文同步写 `docs/ops/releases/<version>.md`。
- 品牌资源：logo（light/dark）、`openfilm.webp` 与 12 个 `docs/buttons/*.svg` 迁到 `docs/assets/`（含 `docs/assets/buttons/`）；22 个根 `README*.md` 的 135 处引用同步替换，`CONTRIBUTING.md` 的目录说明改为 `docs/assets/`。
- 导航文档：`CLAUDE.md` 的目录地图改成事实（`docs/ops/` 含 release notes 与 dev SOP，`docs/assets/` 是 README 图片）；§6 的 workflow 路径已与仓库一致，不再需要 C5 的“先改回旧路径”补救。
- 回填：SPEC-008 的 `implementation` 与进展块；本计划 L9 状态与闭环报告；路线图 C5 的“三方不一致”在仓库侧已经消解（路线图正文保留当时的判断，不回写历史）。

### 2. 验证输出

```text
pnpm check:docs
  docs check ok: 44 documents, 408 internal links, 0 errors

# workflow 路径与仓库目录一致
grep -n "docs/ops/releases" .github/workflows/custom-release.yml
  158:          NOTES="docs/ops/releases/${VERSION}.md"
  159:          ... cp docs/ops/releases/TEMPLATE.md ...
  182:          NOTES="docs/ops/releases/${TAG#v}.md"
  183:          [ -f "$NOTES" ] || NOTES="docs/ops/releases/TEMPLATE.md"

# README 图片目标全部存在（22 个 README，135 处引用，missing 0）
python: missing [] count 0
```

### 3. 未做项

- 根目录遗留文档（`docs/design/`、`docs/openfilm-*.md`、`docs/dsh-next.zh-CN.md`）没有归档：它们是迁移前的历史副本，移动会改变大量历史正文里的路径文本；属于破坏性整理，单独确认后做。
- `docs/design/research/` 的单页原型与历史计划里仍以文本形式提到 `docs/releases/`，不改写历史记录；它们不在 `check-docs` 的链接范围之外制造断链。
- 没有修改 `patches/` 中的冻结 diff（按 SPEC-008 §4.4，补丁保持基线形态）。

### 4. 已知缺口

- GitHub 上的 README 图片只能靠相对路径与本地存在性验证，未做浏览器渲染冒烟；`docs/assets/` 的路径全部经 `git mv` 保留内容，不存在重命名内容变化。
- 发布工作流只做静态路径核对，没有真正跑一次 release 构建；路径已与 `custom-release.yml` 的读取位置一一对应。
- 历史文档中的旧路径文本仍在，`git grep docs/releases` 会命中历史记录与路线图原文；这是有意的历史保留，不是迁移遗漏。

### 5. 提交

- 本条提交：Docs: move release notes under docs/ops and brand images under docs/assets (SPEC-008 closed)


## L10 · 首启与 Provider 收尾（2026-12-05）

### 1. 落地项

**SPEC-002 P1**（前序提交 `9e758f8`）

- 同步 DSH 的 `desktop` profile：只有显式调用 `setup.sync` 才把 overlay 复制进去，先做备份；删除遗留 `HarnessProviders.tsx` 与失效组件。

**SPEC-003/004**（前序提交 `51eef0e`）

- `route.when` 门控、项目预算、用户 catalog 合并与版本、defined 模型元数据往返；未知键原样保留，不泄露 key。
- 未做：diarization 生产接线、企业签名路线；依赖外部条件，留到条件成熟。

**SPEC-006**（本条提交）

- 剪辑风险清单：`packages/openfilm/studio/ui/src/lib/risk-checks.ts` 是纯规则（首次导入、首次删原声、首次导出的检查点；`openfilm.risk.seen` 记住已看过的），`components/RiskNotice.tsx` 复用了 `ConfirmDialog`。门设在 `MediaPool.importFiles`（选择器、拖放、菜单三处导入都经过它）、`ProjectView.detachAudio`、`ProjectView.askExport`；取消即中止，确认才继续。AI 披露项只在调用方明确传入 `aiDisclosure` 时出现。
- 模型卡：`lib/model-cards.ts` 从目录的 `io/limits/features/cost/privacy` 得出能力、成本、隐私徽章（固定顺序；长上下文阈值为 200k），未知词不猜。`studio/server/providers/media/runtime.mjs` 的 `groupModels` 显式透传这些字段，测试断言序列化结果不包含 key。Settings → Services 的模型菜单多一行徽章；服务未连接时的行保持原样（点它是去连接）。
- 环境准备入口：`apps/desktop/src/setup-status.mjs` 每个状态新增 `nextKeys`，与 `nextActions` 一一对应且都是 `readiness.*` 路径，`aggregate` 的行因此带上它。聊天新增 `state/environment-panel.ts`（外部 store）与 `components/EnvironmentPanel.tsx`：打开时读 `setup.read()`，可 `check()` 复检，列出每个智能体的状态、原因、证据路径与下一步；页脚通向“打开智能体设置”和“设置一个智能体”。ReadinessPanel 页脚与“稍后”状态、以及向导结果的“打开运行环境”都打开同一面板。

### 2. 验证输出

```text
node --test packages/openfilm/studio/ui/src/lib/risk-checks.test.ts \
  packages/openfilm/studio/ui/src/lib/model-cards.test.ts \
  apps/desktop/src/setup-status.test.mjs apps/desktop/src/setup-ipc.test.mjs \
  packages/openfilm/studio/server/providers/media/runtime.test.mjs
  tests 37  pass 37  fail 0

pnpm --filter openfilm typecheck          # 通过（无输出）
pnpm --filter @openfilm/desktop typecheck # 通过（无输出）
pnpm --filter openfilm build:ui           # built in 8.47s
pnpm --filter @openfilm/desktop build:shell # built in 9.65s
```

### 3. 未做项

- 批量 compose 的风险清单：当前代码没有批量 compose 入口，按“不虚构”跳过；等该入口出现时挂上同一套 `risk-checks`。
- SPEC-003/004 的 diarization 生产接线与企业签名路线：依赖外部条件，本循环不冒进。

### 4. 已知缺口

- 模型卡的覆盖面取决于目录字段的填写完整度：没有 `io/limits/features/cost/privacy` 的模型不显示卡片（符合 spec §4.2 的“不手写”）。
- 环境面板的 `nextKeys` 是下一步的名称，不含点击执行；动作仍在既有的 Settings → Agents 与向导里。
- `nextActions`（英文原文）保留在 IPC 里供诊断与外部脚本使用；面板显示的是本地化后的 `nextKeys`。
- 风险清单只记住“看过”，不按项目区分；这是首次使用提示的语义，不是逐项目的确认记录。

### 5. 提交

- 本条提交：Studio: risk checklists, model cards, and one environment panel (SPEC-006 closed)
