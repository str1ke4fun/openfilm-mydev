---
id: PLAN-2026-12-05-design-docs-closure
type: plan
status: 已完成（L7 HOLD）
date: 2026-12-05
related: [SPEC-000, SPEC-002, SPEC-003, SPEC-004, SPEC-006, SPEC-008, SPEC-011, SPEC-012, SPEC-013, SPEC-015, SPEC-016, SPEC-017, SPEC-018, SPEC-019]
---

# 设计文档逐份闭环计划（2026-12-05）

> 分支：`feat/design-docs-closure`（worktree `.worktrees/feat/design-docs-closure`），从 `dev` `6c80deb` 起。
> 依据：[设计路线图](2026-12-04-design-roadmap.zh-CN.html)（2026-12-04 状态回填）、各 SPEC 的「实现进展」与既有计划。
> 原则：一次只闭环一份 SPEC；每份都走「计划 → 失败测试 → 实现 → 全量验证 → 报告 → 提交」。未验证不写「已实现」。

## 0. 范围与非目标

本轮把路线图中**可执行**的剩余面逐份做完：

| 顺序 | SPEC | 剩余面 | 计划 |
| --- | --- | --- | --- |
| L1 | SPEC-015 | 色彩模板、提取、应用、指标、基准（22 项） | [2026-11-23-color-replication.zh-CN.md](2026-11-23-color-replication.zh-CN.md) |
| L2 | SPEC-012 | 色彩证据树、卡片、覆盖率、逐镜头、两个任务视图 | 本文件 §L2，落定后另拆计划 |
| L3 | SPEC-016 | G10 真实语料评测门、失败能力 veto、成本档、bench 真值 | 本文件 §L3 |
| L4 | SPEC-017 | M2 标定、M5 联合置信与 CLI 门控、M3 sections、M4 provider | 本文件 §L4 |
| L5 | SPEC-018 | M3 货币成本/实记成本/预算授权、M4 真实 OCR/人脸/ASR | 本文件 §L5 |
| L6 | SPEC-013 | M3 音频模型档、M4b analysis indexer | 本文件 §L6 |
| L7 | SPEC-019 | M3 Studio 面（区间条、物化按钮、容器级精切、B 类配方、6 个警告） | 本文件 §L7 |
| L8 | SPEC-011 | Audio Map 生产者、M/L/R + intent、音乐结构 | 本文件 §L8 |
| L9 | SPEC-008 | releases/assets 迁移、CLAUDE.md 与 workflow 路径收口 | 本文件 §L9 |
| L10 | SPEC-002/003/004/006 | P1/P2 收尾：DSH desktop profile、预算、用户 catalog、模型卡、风险清单 | 本文件 §L10 |

**暂不做**（等产品定调，不做成代码）：SPEC-014 A/C/D Studio 透传、SPEC-005 单独立项、SPEC-007 方向性材料。它们的状态与依赖保留在路线图，不在本计划里勾选。

## 1. 全局验证门（每份 SPEC 收尾都跑）

```sh
node --test <本 SPEC 新增与改动的测试文件>
pnpm --filter openfilm typecheck
pnpm --filter @openfilm/desktop typecheck   # 只在本 SPEC 改到 desktop 时
pnpm check:docs
pnpm --filter openfilm build:ui             # 只在本 SPEC 改到 UI 时
```

报告写到 `docs/superpowers/plans/YYYY-MM-DD-<feature>-report.md`，列出：落地项、测试输出、未做项、已知缺口、提交列表。只有报告与验证都齐，才把 SPEC 的 `implementation` 从「未实现」改成「部分实现 / 已实现」。

## 2. C1 裁决（SPEC-015 × SPEC-012，先于代码）

路线图 C1：色彩模板的事实源分裂为 `look.json` 与 `openfilm.look` 树。本轮裁决：

1. **一个容器。** 模板清单文件是 `looks/templates/<slug>/look-template.json`（原计划的 `look.json`）。改名的原因见路线图 C7：顶层 `openfilm look` 是成片检查命令，`look --json` 是它的输出，模板文件不再共用 `look.json` 这个名字。
2. **树是唯一真值。** 清单的 `tree` 字段是 `openfilm.look` v1 节点数组；`compileLook` 只从 `tree` 编译，CTF 是产物，LUT 是高保真叶子。`grade-template.json` 不再单独定义（SPEC-012 §11 已按此收敛）。
3. **v1 节点就是 CTF 原生节点。** `matrix` / `cdl` / `tone` / `rgbCurve` / `hueCurve` / `lut1d` / `lut3d` 一一映射到 `edit.mjs` 的 writer。SPEC-012 的语义节点（`channelMix` / `saturation` / `toneCurve`）是同一容器上的**降阶视图**，由 012 实现 lowering 到上述原生节点，不新增文件格式。
4. **强度在参数空间插值**（SPEC-015 §5.4），编译确定性由 golden 哈希守住。

这条裁决写进本文件与 015 计划；012 实现时引用同一裁决，不再另立格式。

## 3. 循环模板

每份 SPEC 按同一形状闭环：

1. **计划**：确认剩余里程碑与文件地图；有既有计划就直接勾选，没有就补一节任务清单。
2. **失败测试**：先写能复现缺口的测试（纯函数优先；外部服务用本地 mock）。
3. **实现**：最小改动通过测试；不改变既有命令/字段语义。
4. **验证**：本文件 §1 的门 + 该 SPEC 的验收命令；用真实项目数据做一次冒烟（有 fixture 时）。
5. **报告与提交**：报告 + `implementation` 回填 + 一次提交；每份 SPEC 独立可回滚。

## L1 · SPEC-015 色彩复刻

按 [2026-11-23-color-replication.zh-CN.md](2026-11-23-color-replication.zh-CN.md) 的 M1–M5 执行，C1 裁决替换其中 `look.json` 的文件名与 `ops` 字段为 `look-template.json` + `tree`。验收：golden 哈希、ΔE00 Sharma 向量、`screen` 拒绝路径、`lookWrite` 链顺序、CLI/HTTP 冒烟。

## L2 · SPEC-012 色彩证据模型

> 状态：已完成（2026-12-05）。逐镜头拟合与 `flat-highlight-curve`/`ambiguous-transfer` 警告延后，见闭环报告 §L2。

前置：L1 的 `tree` 容器与编译器。

1. `src/color/decompose.mjs`：`probe` / `sample` / `stats` / `palette` / `shots` 的纯函数层（先测签名与分位）。
2. `color-card/0`：卡片生成与 `tags`/`warnings`/`coverage`；缓存键 = 源指纹 × 工具 ID × 参数哈希。
3. 树：`anchor` / `fitTree` / `evaluate` / `annotate`；覆盖率 `mean/p90/over5/fill` 与六态置信复用 SPEC-017。
4. 两个任务视图：breakdown 与 apply 的 planner；`amount` 默认 0.75；跨素材结果必须同时报联合距离与调色板距离。
5. 评测：卡一致率、树保真、跨素材与决策质量；数字进 `bench/results/`，文档只引用。

验收：合成算子恢复 ΔE00 p95 达阈值；span 覆盖不足时拒绝给「接受」；`annotate` 只读树不读原片。

## L3 · SPEC-016 真实语料评测门

> 状态：已完成（2026-12-05）。RES-019 的 14 段判定冻结为真值表；`expose` 6 / `candidate` 2 / `veto` 5，宿主与 CLI 在运行前拒绝 veto。逐项计划见 [2026-12-05-eval-gate.zh-CN.md](2026-12-05-eval-gate.zh-CN.md)，记录见闭环报告 §L3。

1. 评测门 G10：固定语料、固定真值、固定阈值；失败能力写入 `vetoed` 清单。
2. CLI/调度器读取 `vetoed`，失败能力不暴露给 LLM 请求。
3. 成本档位与 bench 真值表；`probe --cap` 保持向后兼容。

验收：一个已知失败能力在评测门后被 veto，请求它得到可读拒绝；通过能力仍可用。

## L4 · SPEC-017 有效性与门控

> 状态：已完成（2026-12-05；T1 未测）。M2 标定只跑了 T0 合成语料（ECE 0.1634，`cal_0cf7b749abd510ac`）；M3 sections 改为三视图共识；M4 补齐 provider 缺失契约；M5 联合置信、证据 ID 与 CLI blocked 行落地。逐项计划见 [2026-12-05-validity-gate.zh-CN.md](2026-12-05-validity-gate.zh-CN.md)，记录见闭环报告 §L4。

1. M2 跨语料标定：置信分桶、ECE、区域竞争。
2. M3 sections：区间切分与 per-section 证据。
3. M4 provider：真实 provider 接入与失败降级。
4. M5 联合置信 + `gate()` 接进 CLI 与破坏性操作（删除、覆盖、物化）。

验收：低置信/覆盖不足的结果不能通过 gate；`gate()` 的拒绝理由可读且带证据 ID。

## L5 · SPEC-018 完整卡增强

> 状态：已完成（2026-12-05；真实厂商客户端未测）。M3 落地价目表 `enrich-prices/0`（按片长报价、未知价升授权、运行次数与金额双预算、实记金额与 provider 回写、同计划重跑命中缓存）；M4 统一 enrich 协议补齐 provider 版本绑定/审计与同级冲突可见。真实 OCR / 人脸 / ASR 联网客户端与计费未实现也未测（无凭据与可复现服务），宿主对 OCR 维持 G10 `veto`。逐项计划见 [2026-12-05-enrichment-cost-providers.zh-CN.md](2026-12-05-enrichment-cost-providers.zh-CN.md)，记录见闭环报告 §L5。

1. M3：货币成本、实记成本回看、预算授权；`money: null` 只在无定价时出现。
2. M4：统一 enrich 协议下的 OCR / 人脸 / ASR 接入点、provider 版本审计与冲突可见；真实厂商客户端不在本轮。

验收：预算超限时 `enrich` 拒绝而不是静默截断；同一输入重复运行命中缓存。

## L6 · SPEC-013 能力包

> 状态：已完成（2026-12-05；ONNX 模型未测）。M3 音频语义档补齐 `chords`（chroma 三和弦）、`melody`（YIN 轮廓）与 `stems`/`events` 占位；M4b 落地 `createAnalysisIndexer`、宿主 `indexAnalysis()` 与 `.film/analysis/index.json`（内容摘要可重建且稳定）。Silero/Demucs/AST 模型与真实推理未实现也未测。逐项计划见 [2026-12-05-audio-tiers-and-indexer.zh-CN.md](2026-12-05-audio-tiers-and-indexer.zh-CN.md)，记录见闭环报告 §L6。

1. M3：`chords`、`melody` 纯 JS 估计器与 `stems`/`events` 占位；`vad` 维持注入式 provider 契约。
2. M4b：`createAnalysisIndexer` 与 `.film/analysis/` 索引；M4a（host + CLI）已由 SPEC-014 工具侧落地。

验收：包在无本机缓存时可重放；indexer 重建结果与既有证据一致。

## L7 · SPEC-019 区间与派生的 Studio 面

> 状态：HOLD（2026-12-05，等 C3 裁决）。SPEC-019 的 M1–M2 数据接口已落地；M3 的区间条、物化按钮、容器级精切、B 类配方与 6 个 look 警告都挂在同一个 Studio 面上。路线图 C3 的裁决原文是：「不要在 014 与 019 里各写一套 UI 契约。先维持 HOLD，等透传设计立项时写一份统一的 Studio 面 spec，引用 `tag-card/1` 与 range 契约；在此之前两处只保留数据接口。」本轮不另写第二套 UI 契约，M3 拆成独立计划后再做（届时 `range-boundary-unsafe` / `range-mid-speech` / `range-not-frame-aligned` / `derived-missing` / `derived-parent-changed` / `derived-generation-high` 与容器级 trim 可先于 UI 落地）。

1. M3：区间条、物化按钮、容器级精切、B 类配方、6 个 look 警告。
2. 只读数据接口先行；UI 遵循路线图 C3 的统一 Studio 面裁决，不另写第二套契约。

验收：区间可查询、可重跑、可按需物化；删除派生资产不破坏源素材。

## L8 · SPEC-011 Audio Map 生产者

> 状态：已完成（2026-12-05）。`buildAudioMap` 把已有音频证据投影为 `audio-map/0`（边界并集、基础段多标签、items、置信与 coverage）；`queryAudioMap`/`segmentAt` 返回原始段，`joinAudioVisual` 只按 `(sha256, t0, t1)` 配对、不合并卡；宿主 `audioMapOf(source)` 只重排证据不测量。M/L/R 独立分层、intent 与文本投影/CLI 留给后续计划。逐项计划见 [2026-12-05-audio-map-producer.zh-CN.md](2026-12-05-audio-map-producer.zh-CN.md)，记录见闭环报告 §L8。

1. `audio-map/0` 从 L0/L1 证据产出可查询的树；边界可逆。
2. M/L/R + intent 与音乐结构；与视觉卡按 `(asset.sha256, t0, t1)` join，不合并卡。

验收：音频树能回答「某区间的响度/语音/音乐结构」，并可反向定位到时间边界。

## L9 · SPEC-008 文档与路径收口

> 状态：已完成（2026-12-05）。`docs/releases/` → `docs/ops/releases/` 与 workflow 的四处在同一提交改完；品牌图片迁到 `docs/assets/`，22 个根 README 与 `CONTRIBUTING.md` 同步，README 图片目标全部存在；`CLAUDE.md` 目录地图改回事实路径。根目录遗留文档（`docs/design/`、`docs/openfilm-*.md`）的归档未做，留待单独确认。记录见闭环报告 §L9。

1. `docs/releases/` → `docs/ops/releases/` 的迁移与 workflow 同一次提交；或按路线图 C5 先改 CLAUDE.md 回到事实路径。
2. `docs/assets/` 迁移与 README 图片链接同步。

验收：`pnpm check:docs`、workflow 路径、README 链接三方一致。

## L10 · 首启与 Provider 收尾

> 状态：已完成（2026-12-05；SPEC-006 批量 compose 项因无该入口未做）。三项依次独立提交：SPEC-002 P1 同步 DSH desktop profile 并删除遗留 `HarnessProviders.tsx`；SPEC-003/004 补预算、用户 catalog、UI 模型元数据与 defined 模型元数据往返（diarization 生产接线与企业签名路线留待条件成熟）；SPEC-006 落地首次导入/删原声/导出的风险清单、能力/成本/隐私模型卡，以及聊天与向导共用的环境准备面板。记录见闭环报告 §L10。

1. SPEC-002 P1：同步 DSH desktop profile；删除遗留 `HarnessProviders.tsx`。（已完成）
2. SPEC-003/004 P1/P2：预算、用户 catalog、UI 模型元数据、diarization、企业签名路线。（前三项已完成；后两项留待条件成熟）
3. SPEC-006：剪辑风险清单、能力/成本/隐私模型卡、环境准备入口。（已完成；批量 compose 无入口，未做）

验收：新增设置可回滚；未知字段往返不丢；UI 元数据编辑不泄露 key。

## 4. 进度

| 循环 | 状态 | 报告 |
| --- | --- | --- |
| L1 SPEC-015 | 已完成（2026-12-05） | [closure report](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L2 SPEC-012 | 已完成（2026-12-05） | [closure report §L2](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L3 SPEC-016 | 已完成（2026-12-05） | [closure report §L3](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L4 SPEC-017 | 已完成（2026-12-05；T1 未测） | [closure report §L4](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L5 SPEC-018 | 已完成（2026-12-05；真实厂商客户端未测） | [closure report §L5](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L6 SPEC-013 | 已完成（2026-12-05；ONNX 模型未测） | [closure report §L6](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L7 SPEC-019 | HOLD（2026-12-05，等路线图 C3 的统一 Studio 面裁决） | — |
| L8 SPEC-011 | 已完成（2026-12-05；M/L/R 分层与 intent 未做） | [closure report §L8](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L9 SPEC-008 | 已完成（2026-12-05；遗留文档归档未做） | [closure report §L9](2026-12-05-design-docs-closure-report.zh-CN.md) |
| L10 首启与 Provider 收尾 | 已完成（2026-12-05；diarization/签名未做，批量 compose 无入口） | [closure report §L10](2026-12-05-design-docs-closure-report.zh-CN.md) |
