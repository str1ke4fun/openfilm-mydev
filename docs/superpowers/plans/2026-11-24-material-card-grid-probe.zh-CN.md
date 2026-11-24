---
id: PLAN-2026-11-24-material-card-grid
type: plan
status: 待审
date: 2026-11-24
related: [SPEC-011, RES-006, R-512]
---

# 实验计划：素材卡粗网格分辨率

设计依据：[SPEC-011](../specs/2026-11-24-audio-evidence-model-design.zh-CN.md) §6（素材卡）与 §12 第 10 条。

> 本文件只定义实验，**不推进实现**。SPEC-011 在结果出来前继续使用 1 s 特征 + 10 s 聚合；实验通过后才改默认值或加分类覆盖。

## 0. 一句话

在现有测试语料上，用同一套粗扫能力扫 9+1 种网格配置，回答一个问题：**1 s 特征 + 10 s 聚合够不够？** 对话密集素材是否需要 2 s 网格，音乐素材是否需要小节级聚合。

## 1. 问题与边界

**问题**

- Q1：不同网格下，粗区间标签与边界的质量差多少？
- Q2：对话密集素材是否必须在更细的 hop 下才能保住边界？
- Q3：音乐素材按小节聚合，是否值得多付一次 tempo 估计的成本？
- Q4：1 s 网格的 CPU 成本是否还能守住 < 3 s/分钟？

**本计划内**

- 语料分层、人工粗标、网格扫描、指标计算、默认值决策；
- 只测 SPEC-011 §6.2 允许的 S 级能力（probe / loudness / silence / vad / music_activity / hpss / onset，tempo 可选）。

**本计划外**

- 任何探针能力（stems / asr / chords / melody / events）；
- 视觉卡；
- 产品代码与 `film.html` 改动；
- 用 LLM 判断“这段像什么”。

## 2. 语料

全部位于 `.dev/audio-research/wav/`，不进 git。总量约 58 分钟。

| 类 | 候选文件 | 时长 | 用途 |
| --- | --- | --- | --- |
| 纯音乐（带唱） | `hook_test_48k.wav` | 374.1 s | 主测；已有段落/hook 结果可对照 |
| 纯音乐 | `awakening_music.wav`、`daredevil_music.wav`、`dual_wielder_music.wav`、`zero_music.wav` | 240.5 / 321.9 / 213.6 / 310.2 s | 泛化 |
| 对话密集 | `english_731.wav` | 731.1 s | 主测（取前 5 分钟） |
| 对话密集 | `project_wingman.wav`、`wingman_openmotion.wav` | 109.4 s ×2 | 泛化 |
| 静音 / 底噪 | `digital_silence.wav`、`silent_named.wav` | 150.5 / 310.2 s | 静音误报 |
| 混合短素材 | `douyin_2077.wav`、`meme.wav`、`bts.wav`、`film_charge.wav`、`film_zero.wav`、`quiet_game.wav`、`quiet_screen.wav` | 9.8–163.8 s | 边界碎片、短素材开销 |

类标签是**假设**，T1 用 VAD / 现有输出复核后才固定；无法归类的素材剔除并记录原因。

## 3. 假设与判定

| 假设 | 内容 | 判定阈值 | 失败动作 |
| --- | --- | --- | --- |
| H1 | 1 s / 10 s 在整体上与最优配置差距不大 | 标签 F1 比最优低 ≤ 0.03，边界 F1（±1 s）≥ 0.80 | 若差 > 0.05，默认值改为最优低成本配置 |
| H2 | 对话密集素材需要 ≤ 2 s hop | 2 s hop 相对 1 s：标签 F1 降 ≥ 0.05 或边界 F1 降 ≥ 0.07 | 若差异 < 0.03，维持统一网格，不加分类覆盖 |
| H3 | 音乐按小节聚合值得 | 边界 F1 增益 ≥ 0.05，且额外成本 < 0.5 CPU s/分钟，且 tempo 规则度 ≥ 0.9、无八度歧义 | 任一不满足：音乐不启用小节聚合 |
| H4 | 1 s hop 成本可接受 | ≤ 3 CPU s / 音频分钟（16 kHz 单声道）；48 kHz 立体声 ≤ 2× | 超 6 s/分钟：默认降为 2 s hop，不再按类覆盖 |

## 4. 网格配置

| 配置 | 特征 hop | 聚合窗口 | 说明 |
| --- | --- | --- | --- |
| G1 | 1 s | 5 s | 细 hop + 短窗 |
| G2 | 1 s | 10 s | **当前默认** |
| G3 | 1 s | 15 s | 细 hop + 长窗 |
| G4 | 2 s | 5 s | 中 hop + 短窗 |
| G5 | 2 s | 10 s | 对话密集候选 |
| G6 | 2 s | 15 s | 中 hop + 长窗 |
| G7 | 4 s | 5 s | 粗 hop + 短窗 |
| G8 | 4 s | 10 s | 粗 hop + 长窗 |
| G9 | 4 s | 15 s | 最省 |
| G10 | 1 s | 小节 | 仅音乐；需 tempo，按下拍聚合 |

所有配置使用同一组能力与同一段音频；G10 只在 `ibiRegularity ≥ 0.9` 且 tempo 无八度歧义时运行。

## 5. 人工标注

- **样本**：`hook_test_48k`（全段）、`english_731`（前 300 s）、`project_wingman`、`digital_silence`、`meme`、`film_charge`，共约 20 分钟。
- **粒度**：1 s 帧，每帧给并发标签集合（speech / music / singing / sfx / silence / noise）；区间边界标到 0.5 s。
- **规则**：唱词标 `music + singing`；语音压 BGM 标 `speech + music`；听不清是否有人声标 `singing-ambiguous`，不强行二选一。
- **复核**：抽 10% 由第二人复核，分歧率 > 15% 时先修标注协议，不进入评测。
- **产物**：`bench/card/labels.csv`，字段 `asset,start,end,labels,note`。

## 6. 指标

| 指标 | 定义 | 用途 |
| --- | --- | --- |
| 边界 F1 | 卡片的 run 边界 vs 人工边界，容差 ±1 s 与 ±2 s | Q1 / Q2 |
| 标签 F1 | 1 s 帧上逐类 P/R/F1，macro 平均 | Q1 / Q2 |
| 标签集完全匹配 | 10 s 块内标签集合完全一致的占比 | 并发标签是否被压平 |
| 碎片率 | 每分钟 run 数；合并前后的边界数 | 迟滞参数是否合适 |
| 成本 | 墙钟 CPU s / 音频分钟、峰值 RSS | Q4 |
| 预筛召回 | 以人工 `speech` / `music` 区间为真值，卡片检索后进入候选的比例 | 卡片能否替代全量细看 |

## 7. 任务

- [ ] **T1 语料分层**：复核每段素材的类别与可用性，产出 `bench/card/materials.csv`（asset, class, duration, note）。
- [ ] **T2 人工标注**：按 §5 产出 `bench/card/labels.csv`；记录复核分歧率。
- [ ] **T3 扫描器**：实现 `card_grid_probe.py`，参数 `--hop --agg --bar --out`；只调用 §1 允许的能力。
- [ ] **T4 网格扫描**：对 G1–G10 跑全部语料，产物落 `out/card/<config>/<asset>.json`。
- [ ] **T5 指标**：实现 `card_grid_eval.py`，输出 `out/card_grid.csv` 与按类汇总表。
- [ ] **T6 决策**：按 §3 的假设逐条判定，写 `out/card_grid_report.md`（含每类推荐配置与否决理由）。
- [ ] **T7 回写**：只改 SPEC-011 §6.2 的默认网格（或新增分类覆盖表）；实验报告作为 appendix 链接，不改探针能力。

## 8. 复现命令

脚本在 T3/T5 才存在；下面是接口契约，不是当前可执行命令。

```bash
cd .dev/audio-research

# 单配置、单素材
python card_grid_probe.py --wav wav/hook_test_48k.wav --hop 1 --agg 10 --bar off \
  --out out/card/G2

# 全量扫描（G1–G9；G10 单独按 tempo 条件跑）
python card_grid_probe.py --wav-dir wav --configs G1,G2,G3,G4,G5,G6,G7,G8,G9 \
  --out out/card

# 指标
python card_grid_eval.py --cards out/card --labels bench/card/labels.csv \
  --materials bench/card/materials.csv --out out/card_grid.csv
```

## 9. 停止条件

- 标注不足 15 分钟或覆盖 < 4 类 → 结论只写 `hypothesis`，不改 SPEC-011。
- 所有配置边界 F1（±1 s）< 0.75 → 卡片边界只能作“建议区域”，不得当作切点；在 SPEC-011 §6.5 记录。
- 1 s hop 成本 > 6 CPU s/分钟 → 默认改 2 s hop，暂停分类覆盖，先做性能优化。
- 同一素材的两次扫描结果不一致（缓存键或迟滞导致）→ 先修确定性，再继续评测。

## 10. 交付

- `out/card_grid_report.md`：问题、配置、结果表、逐条假设判定、推荐默认值与分类覆盖。
- `out/card_grid.csv`：机器可读的逐配置逐素材指标。
- SPEC-011 §6.2 / §6.6 的最小改动（如需要）。
