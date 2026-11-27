---
id: PLAN-2026-11-27-rea-capability-transfer
type: plan
status: 待审
date: 2026-11-27
related: [RES-017, RES-018, SPEC-010, SPEC-013, R-511, R-512, R-513]
---

# 实施计划：REA 能力迁移（调研 → 逐镜底座 → 机械/文字/音频 → 宿主）

设计依据：[RES-018](../research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md) 的意图对比与迁移分级，[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md) 的分层拆解单，[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md) 的证据包契约。

> 分支：`feat/R-511-rea-capability-transfer`，基于本地 `dev`（`3b2d3a2`）。
> 本文件只做**调研固化 + 能力落地方案**；不写实现代码，不改 Studio UI，不引入 REA 的 11 类归因。

## 0. 一句话

在 `packages/breakdown` 里按现有 cap 契约补齐四组可缓存证据——**逐镜底座、运镜/构图、文字/包装、拍点**——每组先用合成 bench + 真实语料验收，通过后再经 `openfilm breakdown` 暴露给 Agent；不迁"判断书"，只迁"测量"。

## 1. 范围与边界

**本计划内**

- `shots` v2：切点 + 镜头区间 + 最短镜头 + 跳剪/闪切警告。
- `transitions` v1：cut/fade/dissolve/wipe/flash/jump 的类型与区间。
- `cadence` v1：重复帧/周期，推断源帧率与 pulldown 迹象。
- `motion` / `kenburns` v1：逐镜全局运动、相机类别、刚体推拉参数。
- `composition` v1：画幅框、景别、主体框、人脸存在。
- `overlays` / `ocr` / `packaging` v1：叠加层、文字轨道、样式估计。
- `beatGrid` / `sections` v1：拍点网格与段落；仅在有显著证据时承诺。
- 证据记录身份：让一个 cap 能稳定产生"一镜一条"记录。
- 合成 benchmark：转场、运镜、帧率三类人造样本。
- 宿主接入：能力目录、卡、`look --json` 的读取路径。

**本计划外**

- 11 类制作方式归因、C2PA/AIGC 取证、`UNMEASURED` 标签。
- 模型权重进包（分轨、说话人、ASR、OCR、VLM）；只定义 provider 接口与评测。
- Studio UI、素材库面板、聊天素材引用。
- 自动剪辑/自动成片、复刻计划生成。
- 色彩能力：已有 10 个 cap，本轮不重复造。

## 2. 已核对的事实

| 事实 | 位置 |
| --- | --- |
| 切点目前完全依赖 provider 的 `scenes`，阈值默认 0.3；无转场类型、无最短镜头、无逐镜区间 | `packages/breakdown/src/caps/color/shots.mjs:4-35` |
| 证据目标支持 `shot`/`range`，置信度有 `exact/estimated/model/hypothesis/unsupported/unverified` | `packages/breakdown/src/schema/evidence.mjs:4-30` |
| `paramsHash` 含 cap 版本，升版本即失效旧缓存，无需手工清理 | `packages/breakdown/src/hash.mjs:41-47` |
| `makeRecord` 的 `evidenceId` 只有 `source:cap:paramsHash`，没有目标判别；一镜一条会撞 id | `packages/breakdown/src/caps/record.mjs:18` |
| provider 已有 `frame.frames/scenes`、`audio.pcm/probe/loudness/vad/transcribe` | `packages/breakdown/src/providers/types.mjs:14-45` |
| 音频已有 11 个 cap，含 `onset/tempo/music_activity/vad/overlap/energyCurve` | `packages/breakdown/src/caps/audio/index.mjs:10-21` |
| 色彩已有 10 个 cap，含 `shots/stats/palette/fitTree/evaluate` | `packages/breakdown/src/caps/color/index.mjs:12-23` |
| 成本档位为 `S/M/L/XL`，预算按档位拒绝或降级 | `packages/breakdown/src/budget.mjs:5-8` |
| 已有 bench 入口 `bench/wingman.mjs`、`bench/library.mjs` | `packages/breakdown/bench/` |
| 宿主已有 `openfilm breakdown status/find/card/probe/index` 与适配层 | `packages/openfilm/src/breakdown-cli.mjs`、`breakdown-host.mjs` |

## 3. 关键决策

| # | 决策 | 理由 | 备选（否决） |
| --- | --- | --- | --- |
| D1 | **不迁归因主干** | 我们的拆解单是分层事实，不是互斥标签；归因只作为"复用/重生成"的规划输入 | 引入 11 类标签与 `decide()` |
| D2 | 新能力进 `packages/breakdown`，宿主只做适配 | 保持包可移植、缓存与预算统一；宿主不复制算法 | 写在 `packages/openfilm`（无法复用、缓存割裂） |
| D3 | `shots` 升 v2，而不是新建重复 cap | 保留 `m.times` 兼容旧读取方，新增 `m.shots[]`/`m.cuts[]`；版本号自动失效缓存 | 新建 `shots2`（两个真相来源） |
| D4 | 转场独立为 `transitions` cap | 切点是"在哪切"，转场是"怎么切"；转场需要帧对，属另一成本档 | 塞进 `shots`（成本与失败模式混在一起） |
| D5 | 一镜一条记录：给 `makeRecord` 增加稳定 key | 目标 schema 已有 `shot` 字段，逐镜证据应可单独引用/纠正 | 一条记录塞整片数组（无法逐镜挂注释） |
| D6 | 运镜参数放 `md`，类别放 `l`，拟合指标放 `m` | 参数是拟合结果，不是精确测量；`fitResidual/coverage` 必须随行 | 全部塞 `m`（读者分不清测量与拟合） |
| D7 | 文字只输出轨道与样式估计，ASS 在宿主导出 | 包不应绑定字幕文件格式；样式估计可被不同渲染器消费 | 包内直接生成 ASS（绑死 libass 语义） |
| D8 | 拍点必须过随机基线才承诺 | 我们自己的实测显示拍点容易"看起来有、统计不显著" | 直接复用 REA 的 BPM/拍点结论 |
| D9 | 分轨/说话人/ASR 只做 provider 接口与评测 | 模型许可与包体积都不能先斩后奏 | 把权重打进 `packages/breakdown` |
| D10 | VLM/内容层默认关闭，输出 `hypothesis`/`model` | 与 SPEC-010"不默认上传、内容语义只到场景级"一致 | 默认云端整片理解 |

## 4. 里程碑与任务

### M0 研究固化（已完成）

- [x] RES-017：rea-video 完整管线拆解。
- [x] RES-018：意图对比、原子能力清单、迁移分级、P0–P2。
- [x] 本计划。
- [ ] 评审并定稿；有异议先改 RES-018，再改任务排序。

### M1 逐镜底座（P0）

- [ ] T1.1 `shots` v2：在 `m` 中新增 `shots[]`（index/start/end/duration）与 `cuts[]`（t/kind/min-length 过滤）；保留 `times/count/threshold`。
- [ ] T1.2 `shots` v2 的失败模式：`no-scene-provider` → `unverified`；疑似闪切 → `flash-cut` 警告，不伪造切点。
- [ ] T1.3 `transitions` v1：cut/fade/dissolve/wipe/flash/jump；依赖 `shots`；无帧 provider 时返回 `unsupported`。
- [ ] T1.4 `cadence` v1：重复帧率/周期，输出 `fpsHint` 与 `pulldown` 迹象；只标 `estimated`。
- [ ] T1.5 `makeRecord` 增加可选 `key`（目标判别），默认行为不变；测试 id 唯一且稳定。
- [ ] T1.6 合成 bench：生成 20 条带已知切点/转场/闪光/跳剪的片段；输出 boundary F1 与类型准确率。
- [ ] T1.7 真实语料 bench：20 条片段手标切点；记录漏检/误检，不调阈值到过拟合。

**验收**：合成切点 F1 ≥ 0.98；真实 ±0.1s F1 ≥ 0.90；转场族准确率 ≥ 0.80；无 provider 时 `unsupported`。

### M2 运镜与构图（P0/P1）

- [ ] T2.1 `motion` v1：逐镜 LK+RANSAC 全局运动，输出平移/缩放/旋转、内点率、残差；类别 static/push/pull/pan/tilt/handheld。
- [ ] T2.2 `kenburns` v1：静图刚体拟合，输出 `zoomPerSec`、`panPxPerSec`、`panDirDeg`、`duration`、`fitResidual`；只在拟合显著时给参数。
- [ ] T2.3 `composition` v1：画幅框/黑边、人脸存在、主体框、景别（ecu/cu/mcu/ms/fs/ls）。
- [ ] T2.4 真实语料：20 条片段手标相机类别；输出混淆矩阵与稳定参数误差。
- [ ] T2.5 性能：60s 1080p 在 480px 采样下 ≤ 1× 实时；超预算可降级为 `estimated` 或跳过。

**验收**：相机类别一致率 ≥ 0.80；合成 Ken Burns 的缩放误差 ≤ 10%、平移误差 ≤ 2px/s；画幅框检测在合成样本上 100%。

### M3 文字与包装（P0）

- [ ] T3.1 `overlays` v1：静态叠加层冻结框、贴纸/PiP 候选；输出 bbox/时间区间/置信度。
- [ ] T3.2 `ocr` v1：新增 `ocr?` provider 接口；按帧取字，按 bbox/时间聚成轨道；无 provider → `unsupported`。
- [ ] T3.3 `packaging` v1：从 OCR 轨道估计字号、颜色、描边、位置、淡入淡出；不直接生成 ASS。
- [ ] T3.4 宿主导出：`openfilm` 侧把 `packaging` 转成 SRT/ASS 预览；包内只留证据。
- [ ] T3.5 评测：10 条带字幕片段；字符准确率、bbox IoU、轨道纯度。

**验收**：干净字幕字符准确率 ≥ 0.90；bbox IoU ≥ 0.70；轨道纯度 ≥ 0.80；无模型时明确 `unsupported`。

### M4 音频增强（P1，先验证）

- [ ] T4.1 `beatGrid` v1：在已有 `tempo`/`onset` 上估计拍点相位与网格；输出 BPM、beats、phase、`chanceBaseline`。
- [ ] T4.2 `sections` v1：基于能量/频谱新颖度的段落边界；只标 `estimated`。
- [ ] T4.3 provider 接口：`stems?`、`diarize?`、`asr?`；宿主可插拔，包不依赖权重。
- [ ] T4.4 17 段实测：拍点 F1 对比随机基线；段落边界；分轨/说话人/ASR 的 CER 与速度。
- [ ] T4.5 许可审查：BandIt/UVR/SenseVoice/pyannote；结论写进 RES-018 或新 RES。

**验收**：拍点 F1 ≥ 随机基线 + 0.15 且置换检验 p < 0.05，否则不承诺；其余能力按实测决定是否暴露。

### M5 宿主接入与文档（P1）

- [ ] T5.1 能力目录：`openfilm breakdown` 的 `capabilities()` 输出新 cap 与 `failureModes`。
- [ ] T5.2 卡策略：先把 `shots` v2 纳入低成本卡；`motion/composition` 仅在探针里按需跑。
- [ ] T5.3 读取路径：`look --json` 与文本渲染透出机械层事实、置信度与警告。
- [ ] T5.4 文档：更新 SPEC-013 能力目录、RES-018 状态、changeset（若用户可见）。

**验收**：`pnpm check:docs`、`pnpm typecheck`、`pnpm --filter @openfilm/breakdown test` 全绿；Agent 能在不读原始帧的情况下回答"哪几镜在推、哪几镜有字幕"。

## 5. 验收指标（暂定，按语料校准）

| 能力 | 指标 | 暂定目标 | 语料 |
| --- | --- | --- | --- |
| 切点 | 合成 F1 | ≥ 0.98 | 20 条人造 |
| 切点 | 真实 ±0.1s F1 | ≥ 0.90 | 20 条真实 |
| 转场 | 6 族准确率 | ≥ 0.80 | 合成 bench |
| 帧率 | 24→30 检出 | 10/10 | 合成 |
| 运镜 | 相机类别一致率 | ≥ 0.80 | 20 条真实 |
| Ken Burns | 缩放/平移误差 | ≤ 10% / ≤ 2px/s | 合成 |
| 构图 | 景别一致率 | ≥ 0.75 | 双人标注 |
| OCR | 字符准确率 / bbox IoU | ≥ 0.90 / ≥ 0.70 | 10 条字幕 |
| 拍点 | F1 vs 随机基线 | +0.15 且 p<0.05 | 17 段 |
| 性能 | 60s 1080p 分析 | ≤ 1× 实时 | 本机 |

> 目标只是"可以开始调参"的门槛，不是产品承诺；未达标的能力必须以 `unsupported`/`unverified` 暴露，不得补零。

## 6. 风险与回退

| 风险 | 触发 | 回退 |
| --- | --- | --- |
| REA 阈值不适用于实拍素材 | 真实语料 F1 明显低于合成 | 重标 20 条真实片段；不达标就只保留切点，不承诺转场类型 |
| 逐镜记录 id 冲突 | 一个 cap 返回多条同 target 记录 | `makeRecord` 强制要求 `key`；冲突时测试失败，不静默覆盖 |
| OCR/帧 provider 缺失 | 宿主没装 provider | 返回 `unsupported` + `no-ocr-provider`/`no-frame-provider`，UI 显示未测 |
| 音频拍点不显著 | 置换检验 p ≥ 0.05 | 只在证据里保留 onset/tempo，不生成 beatGrid 结论 |
| 模型许可不清 | 分轨/ASR 权重条款未确认 | 只留 provider 接口；不打包、不默认启用 |
| 包体积/耗时膨胀 | 新 cap 进入默认卡 | 用 `S/M/L` 成本与预算门控；默认卡只加 `shots` v2 |
| dev 未提交文档冲突 | `dev` 工作树有 RES-015/016 未提交 | 合并前先同步 dev；本分支不复制未提交内容 |

## 7. 验证命令

```bash
# 包内单测（逐个加，先失败后实现）
node --test packages/breakdown/test/shots-v2.test.mjs
node --test packages/breakdown/test/transitions.test.mjs
node --test packages/breakdown/test/motion.test.mjs
node --test packages/breakdown/test/ocr.test.mjs
node --test packages/breakdown/test/record-key.test.mjs

# 整包
pnpm --filter @openfilm/breakdown test

# bench（M1 新增）
node packages/breakdown/bench/transitions.mjs

# 全仓门禁
pnpm typecheck
pnpm check:docs
```

## 8. 提交策略

- 每个任务一个 commit；先测试后实现。
- M1 的 `shots` v2 与 `makeRecord` 变更单独提交，便于回滚。
- 文档（RES-017/018、本计划）先于代码提交；实现过程中若结论变化，先改 RES-018 再改代码。
- 合并回 `dev` 用 `--no-ff`；合并前同步 dev 的未提交文档，避免 README 索引冲突。
