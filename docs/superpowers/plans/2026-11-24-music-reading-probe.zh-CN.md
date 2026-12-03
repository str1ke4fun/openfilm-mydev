---
id: PLAN-2026-11-24-music-reading-probe
type: plan
status: 待审
date: 2026-11-24
related: [RES-006, SPEC-010, R-512]
---

# 实现计划：音乐可读化探针（和弦 / 低音 / 旋律 / 动机）

研究依据：[RES-006](../research/2026-11-24-audio-as-readable-tree.zh-CN.md) §4.1 的成品音乐实测与 §4.2 的复用评估；产品边界：[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)。

## 0. 一句话

在 `C:\Users\<you>\Videos\2026-10-05_15-58-59.mkv`（6 分 14 秒成品音乐）与一套合成基准上，给“逐小节和弦 / 低音根音”和“主旋律轮廓 / 动机重复”各建一条可测、可复现、可证伪的分析链路；达不到阈值就如实标注为不可用，不进入树。

## 1. 范围

**本计划内**

- P1：逐拍 / 逐小节和弦识别 + 低音根音提取；
- P2：人声旋律轮廓 + 动机（motif）重复检测；
- 两者的合成基准、真实曲目评测、置信度校准、树与 `audio-map.json` 的节点契约。

**本计划外**

- 歌词与唱法（P3，实验设计见 §13.1，需另立计划）；
- stem 音色语义（P4，方向讨论见 §13.2）；
- 任何产品代码改动、`film.html` 协议改动、Studio UI 改动；
- 用 LLM 直接“听”或生成音乐描述。

**硬约束**

- 所有代码与产物只放在 `D:\openfilm\.dev\audio-research\`，不进 git，不提交模型或音频；
- 文本树与 JSON 的既有字段不破坏；新增字段一律可选；
- 结论只能是 `exact` / `estimated` / `hypothesis` / `unavailable` 四档，不允许“听起来像”。

## 2. 现状与可复现起点

已有产物（均为本机实测，见 RES-006 §4.1、§10）：

| 项 | 路径 | 说明 |
| --- | --- | --- |
| 源音频 | `.dev/audio-research/wav/hook_test_48k.wav` | 48 kHz 立体声，374.112 s |
| 分轨 | `.dev/audio-research/out/demucs/htdemucs/hook_test_48k/` | vocals / drums / bass / other，44.1 kHz |
| 拍网格 | `out/structure.json` | 103.36 BPM（`start_bpm=60` → 63.02），164 小节 |
| 调性 | `out/hook_test_audio_map.json` | F#m 23.1 / C#m 22.7 / Bm 22.2，未消歧 |
| 段落 | `out/segments_v2.json` | 9 段，含 4 个 hook 候选 |
| 树 | `out/hook_test_tree.txt` | 35 行 / 2,887 字节 |

环境：ffmpeg 9.0.1、librosa 0.11.0、demucs 4.1.0、Python + numpy/soundfile；GPU 可用（CUDA）。新增依赖只允许 `torchcrepe`（可选）、`basic-pitch`（可选，需先评估依赖与许可）。

## 3. 假设与判定

| 假设 | 内容 | 判定阈值 | 失败动作 |
| --- | --- | --- | --- |
| H1 | 低音 stem 的 pyin 根音 + `other` 的 chroma 模板 + Viterbi，可在逐小节上恢复和弦 | 合成：根音 ≥ 85%、性质 ≥ 75%；真实：根音 ≥ 70% | 真实 < 60% 时只输出“段落和弦集合”，不出逐小节 |
| H2 | vocals stem 的 f0 轮廓可支持音级序列与动机匹配 | 合成：RPA ≥ 80%、音符 F1 ≥ 0.70；真实清唱段：RPA ≥ 65% | 真实 < 55% 时禁用动机结论，只留带 guard 的轮廓 |
| H3 | 动机重复可由 4–6 gram + DTW 检出 | 合成：召回 ≥ 0.80、误报 ≤ 10%；真实：人工复核相似度 ≥ 0.75 | 误报 > 20% 时降级为“候选相似段”，不命名动机 |
| H4 | 和弦证据可消解当前 F#m / C#m / Bm 的三方并列 | 胜出调性的和弦解释率比第二名高 ≥ 10 个百分点 | 未达阈值则维持 `ambiguous`，不写唯一调性 |

**总停止条件**：H1 与 H2 都低于失败下限时，停止本方向，在 RES-006 写“机械侧可读化止步于段落级”，不再投入更细的转写。

## 4. 数据与真值

### 4.1 合成基准（主评测集）

用 numpy 加法合成生成，不依赖任何 SoundFont 或第三方音频资产，保证可复现与无许可问题。

| 维度 | 取值 |
| --- | --- |
| 和弦进行 | ① i–VI–III–VII；② I–V–vi–IV；③ IV–V–iii–vi；④ ii–V–I–vi |
| 调性 | C 大调、A 小调、F# 小调（覆盖当前曲目） |
| 速度 | 90、103.36、120 BPM |
| 长度 | 每首 16 小节，4/4 |
| 音色 | 两套：`synth`（失谐锯齿 pad + 正弦贝斯 + 噪声 hat/click）与 `plain`（正弦 pad + 方波贝斯），用于测方法对音色的敏感性 |
| 旋律 | 8 小节动机 M1、其变奏 M1'、对比动机 M2；带 30–80 ms 的微时序偏移 |
| 数量 | 4 进行 × 3 调 × 2 音色 = 24 首；8 首留作 hold-out，仅用于最终验收 |

真值 JSON（每首一份）：

```json
{
  "id": "prog2-Cmaj-103-synth",
  "sr": 44100,
  "bpm": 103.36,
  "key": "C major",
  "beats": [0.0, 0.58, 1.16],
  "bars": [{"index": 0, "start": 0.0, "end": 2.32}],
  "chords": [{"start": 0.0, "end": 2.32, "root": "C", "quality": "maj"}],
  "bass": [{"onset": 0.0, "offset": 2.32, "midi": 36}],
  "melody": [{"onset": 0.0, "offset": 0.58, "midi": 64}],
  "motifs": [{"id": "M1", "occurrences": [[0.0, 9.28], [16.24, 25.52]]}]
}
```

生成脚本必须固定随机种子；任何一首的拍数、小节数、和弦数与真值不一致即视为基准构建失败。

### 4.2 真实曲目（域外评测集）

- 主素材：`2026-10-05_15-58-59.mkv`（374 s，已知段落与 hook）；
- 另加 2 首用户本地曲目（风格尽量不同：至少一首非电子、含真实乐器）；
- 标注范围：每首取 60–90 s（优先含 hook 的段落），标注逐小节和弦、逐拍低音根音；
- 标注格式与 §4.1 相同，只填 `chords` / `bass` / `bars`；
- **标注必须由有听觉的人完成**。Agent 只能生成标注模板、回放片段与校验脚本，不能代替听辨；若只有一位标注者，报告中必须写明“单人标注，无一致性数据”。

### 4.3 可选公开标注集

Isophonics / RWC / Billboard 等只在许可与获取方式都明确时使用；不作为本计划的验收前提。使用前必须记录来源、许可与子集范围。

## 5. 指标

### 5.1 和弦

| 指标 | 定义 | 容差 |
| --- | --- | --- |
| 逐拍根音准确率 | 拍中心时刻的根音与真值一致 | 严格相等 |
| 逐小节根音准确率 | 小节内多数拍正确 | 严格相等 |
| 性质准确率 | 根音正确的拍里，maj/min 正确 | 严格相等 |
| 边界 F1 | 和弦变化点与真值匹配 | ±1 拍 |
| 置信度校准 | 按 conf 分桶（0.5/0.6/0.7/0.8+）后的实际准确率 | 桶内 \|acc − conf\| ≤ 0.15 |

### 5.2 低音

| 指标 | 定义 | 容差 |
| --- | --- | --- |
| note onset F1 | 与真值音符起点匹配 | ±50 ms |
| 音高准确率 | 匹配音符的 MIDI 相差 | ±1 半音 |
| 八度错误率 | 相差 12 的整数倍 | 单独统计，不计入正确 |

### 5.3 旋律

| 指标 | 定义 | 容差 |
| --- | --- | --- |
| RPA（raw pitch accuracy） | 有声帧的音高正确率 | ±50 cents |
| 有声检测准确率 | voiced / unvoiced 分类 | — |
| 音符 F1 | 音符起点与音高同时匹配 | ±50 ms、±1 半音 |
| 动机召回 / 误报 | 真值动机出现是否被检出 / 是否有假动机 | DTW 相似度 ≥ 0.75 |

### 5.4 稳定性

对每个结论同时跑两组配置：`start_bpm=120` 与 `60`；chroma 源取 `mix` 与 `other`。**逐拍结论翻转率 > 10% 的配置不得作为默认配置**，翻转率必须写进报告。

## 6. 方法

### 6.1 和弦 + 低音根音

```python
# bass root: frame f0 -> per-beat median pitch class
f0, voiced, _ = librosa.pyin(y_bass, fmin=30, fmax=250, sr=22050,
                             frame_length=2048, hop_length=256)
midi = librosa.hz_to_midi(f0)
root_beat = median_pitch_class(midi, beats)          # one hypothesis per beat

# harmony: beat-synchronous chroma on the harmonic stem
chroma = librosa.util.sync(
    librosa.feature.chroma_cqt(y=y_other, sr=22050, hop_length=512),
    beats, aggregate=np.median)
chroma = chroma / np.maximum(np.linalg.norm(chroma, axis=0, keepdims=True), 1e-9)

# templates: 24 major/minor triads, root prior from bass, key prior from §2
score = chroma.T @ templates.T
score[:, non_bass_roots] *= 0.75                     # bass prior, lambda tuned
score[:, non_diatonic]  *= 0.85                      # key prior, tuned
path = viterbi(score, self_transition=0.9, n_states=24)
```

输出两层：逐拍序列（保留半小节换和弦）与逐小节多数投票。置信度 = 最佳状态与次佳状态的分数差，经合成集校准后映射到 0–1。

**消融矩阵**（每个配置在合成集上跑一遍）：

| 变量 | 取值 |
| --- | --- |
| chroma 源 | `mix` / `other` / `other + bass` |
| 低音先验 | on / off，λ ∈ {0.75, 0.9} |
| 调性先验 | on / off |
| 平滑 | Viterbi / 无平滑 / 中值滤波 |
| 模板集 | 三和弦 / 三和弦 + 七和弦 |

默认配置由 16 首训练子集选定，8 首 hold-out 只跑一次；禁止用 hold-out 调参。

### 6.2 主旋律轮廓

```python
# vocal line: f0 -> notes -> scale degrees (key-relative, no absolute pitches)
f0, voiced, prob = librosa.pyin(y_vocals, fmin=65, fmax=1000, sr=22050)
notes = segment_notes(f0, voiced, min_dur=0.08, max_gap=0.05)
degrees = to_scale_degrees(notes, key)               # 1..7 + chromatic marks

# guards: decide whether a melodic claim is allowed at all
if voiced_ratio < 0.35 or f0_stability < 0.5:
    label = "not-melodic"                            # rap / shout / heavy bleed
```

- **人声线**：默认 pyin；`torchcrepe` 作为可选第二意见，两者 RPA 差 > 10 个点时报告中并列，不择一。
- **器乐线**：默认不做。只有 basic-pitch 的依赖与许可评估通过后，才在 `other` stem 上尝试，且结论只进 `hypothesis`。
- **动机匹配**：按小节切块，4–6 gram 完全匹配 + DTW 相似度 ≥ 0.75 合并；动机编号只在相似度与人工复核都通过时写，否则写“相似段”。
- **交叉校验**：旋律音级落在当前和弦之外的比例作为 sanity 指标；> 40% 时降置信度并报告“和弦或旋律至少一方不可靠”。

## 7. 任务清单

### WP1 合成基准（可先行，无依赖）

- [ ] T1 `synth_bench.py`：按 §4.1 生成 24 首 wav + 真值 JSON；`--seed`、`--out`、`--only` 参数；`out/bench/{wav,truth}/`。
  - 验收：重复运行字节一致（wav 头时间戳除外，用 hash 比对 PCM）；每首 `len(beats) == 64`、`len(bars) == 16`。
- [ ] T2 `synth_check.py`：校验 wav 与真值一致（拍数、小节数、和弦边界在 wav 中可闻变化），输出 `out/bench/check.json`。

### WP2 和弦 + 低音（依赖 T1 做评测，核心可并行）

- [ ] T3 `harmony_probe.py`：实现 §6.1；输入 `--stems`、`--name`、`--source mix|other|other+bass`、`--start-bpm`；输出 `out/harmony_<name>.json`。
  - 验收：合成集上无异常；每拍都有 root 或 `null`（低音静音时允许 null）。
- [ ] T4 `eval_harmony.py`：按 §5.1/§5.2 算指标，支持 `--truth`、`--pred`、`--ablation`；输出 `out/eval_harmony.json` 与 CSV。
- [ ] T5 消融实验：跑 §6.1 的矩阵，选默认配置并写进 `harmony_probe.py` 的 `CONFIG` 常量；报告 hold-out 一次成绩。
- [ ] T6 真实集标注：生成 `annotations/evenflow.yaml`、`annotations/track2.yaml`、`annotations/track3.yaml` 模板与 60–90 s 回放片段；由人填写；`annotate_check.py` 校验时间轴与拍网格一致。
- [ ] T7 真实集评测：输出逐曲指标、置信度校准表、与合成集的差距；明确写出“单人标注/双人标注”。
- [ ] T8 调性消歧：用 T3 的和弦序列按 H4 判定 F#m / C#m / Bm，写 `out/key_evidence.json`；未达阈值则保持 `ambiguous`。
- [ ] T9 集成：`build_hook_tree.py` 增加 `harmony` 节点与树行；既有行不改顺序、不改内容。
  - 验收：旧树与新树 diff 只增不减；`out/hook_test_audio_map.json` 增加 `harmony` 键且不影响既有键。

### WP3 旋律 + 动机（依赖 T1）

- [ ] T10 `melody_probe.py`：实现 §6.2；输出 `out/melody_<name>.json`，含音符、音级、guard 值。
- [ ] T11 `eval_melody.py`：按 §5.3 算 RPA / 音符 F1 / 动机召回，输出 `out/eval_melody.json`。
- [ ] T12 动机检测：实现 4–6 gram + DTW，合成集上测召回与误报；阈值写入配置。
- [ ] T13 真实集：对 3 个 vocal 段（76.8–126.2 / 177.5–227.5 / 293.9–338.8）出轮廓；产出人工复核清单（每段 10 个音符时间点）。
- [ ] T14 可选器乐线：评估 basic-pitch 的依赖、许可与输出质量；不通过则记录“不做”，不留半成品。
- [ ] T15 集成：树增加 `melody` 行与动机行；动机 ID 与 hook 候选建立引用关系（只引用，不改 hook 分数）。

### WP4 报告

- [ ] T16 `out/music-reading-report.md`：指标表、消融表、稳定性翻转率、真实集误差样例（各 5 条）、go/no-go 结论。
- [ ] T17 把结论回写 RES-006（新增一节“和声/旋律实测”），跑 `pnpm check:docs`。

## 8. 输出契约

### 8.1 JSON

```json
{
  "harmony": {
    "method": "pyin-bass + chroma-template + viterbi",
    "confidence": "estimated",
    "key": {"best": "F# minor", "margin": 0.11, "evidence": "chords"},
    "grid": {"bpm": 103.36, "bars": 164, "source": "librosa"},
    "chords": [
      {"bar": 9, "start": 18.57, "end": 20.89, "root": "F#", "quality": "min",
       "bass": "F#2", "confidence": 0.74}
    ],
    "loop": {"sequence": ["F#min", "Dmaj", "Amaj", "Emaj"], "repeats": 8, "firstBar": 9}
  },
  "melody": {
    "method": "pyin-vocals + scale-degree + ngram-dtw",
    "confidence": "estimated",
    "sections": [
      {"start": 177.5, "end": 189.1, "degrees": [3, 5, 6, 5, 3, 2, 1],
       "guards": {"voicedRatio": 0.62, "f0Stability": 0.71}}
    ],
    "motifs": [
      {"id": "M1", "occurrences": [[177.5, 188.4], [293.9, 304.8]], "similarity": 0.84}
    ]
  }
}
```

### 8.2 文本树（只增两段）

```text
harmony  F# minor*  estimated  margin .11
  loop   F#m - D - A - E   x8  (bar 9-40)  conf .72
  bar  9  F#m  bass F#2  conf .74
melody  scale degrees  estimated
  177.5-189.1  3 5 6 5 | 3 2 1 -   M1
  293.9-305.5  3 5 6 5 | 3 2 1 -   M1 repeat sim .84
```

规则：每个节点必须带方法、置信度与守卫值；`null` 与 `unavailable` 必须显式写出，不能省略。

## 9. 验收与 go/no-go

| 检查 | 通过 | 有条件通过 | 不通过 |
| --- | --- | --- | --- |
| 合成根音 | ≥ 85% | 75–85%（标 low） | < 75% 修方法 |
| 真实根音 | ≥ 70% | 60–70%（逐小节标 low） | < 60% 只出段落和弦集合 |
| 真实性质 | ≥ 60% | 50–60%（只写 maj/min，不写七和弦） | < 50% 只写根音 |
| 合成旋律 RPA | ≥ 80% | 70–80% | < 70% 修方法 |
| 真实旋律 RPA | ≥ 65% | 55–65%（只出轮廓，不出动机） | < 55% 停用旋律节点 |
| 稳定性 | 翻转率 ≤ 10% | 10–20%（报告并降置信度） | > 20% 换默认配置 |
| 校准 | 各桶偏差 ≤ .15 | ≤ .25 | > .25 重映射置信度 |

**hold-out 只允许跑一次**；跑之前必须把配置冻结并写进报告。

## 10. 风险与停止条件

1. **基准太干净。** 合成音色比真实混音简单，指标会虚高。对策：两套音色 + 1 首“带混响与压缩”的变体；报告同时给合成与真实成绩，不合并。
2. **拍网格错误会污染全部结论。** 先跑 §5.4 的稳定性；翻转率不合格时先修网格，不做和弦/旋律。
3. **和弦词汇不匹配。** v0 只认 maj/min，遇 sus/七和弦/转位会错；这些错误必须计入“性质错误”，不能悄悄映射成最近三和弦。
4. **人声泄漏到 `other`。** 用 `mix` 与 `other` 两个源的消融量化泄漏影响；`other` 源若在 vocal 段 chroma 漂移明显，和弦只在器乐段给逐小节。
5. **旋律守卫误杀。** 说唱/气声段被标 `not-melodic` 是预期行为，不是失败；报告中要区分“无旋律”与“没测到”。
6. **单人标注偏差。** 无第二标注者时，结论只能称“与单人标注一致”，不能称“准确率”。
7. **过度拟合 hold-out。** 一旦用 hold-out 调参，该 hold-out 作废，需另留一组。

**停止条件**：任一 WP 在两次方法迭代后仍低于“不通过”线，停止该 WP，把负结果写进 RES-006，不进入集成。

## 11. 复现命令

```bash
cd D:/openfilm/.dev/audio-research

# WP1: synthetic benchmark
python synth_bench.py --seed 20261124 --out out/bench
python synth_check.py --bench out/bench

# WP2: harmony (synthetic + real)
python harmony_probe.py --stems out/demucs/htdemucs/hook_test_48k --name evenflow
python eval_harmony.py --truth out/bench/truth --pred out/bench/pred --out out/eval_harmony.json

# WP3: melody
python melody_probe.py --stems out/demucs/htdemucs/hook_test_48k --name evenflow
python eval_melody.py --truth out/bench/truth --pred out/bench/pred --out out/eval_melody.json

# integration + docs
python build_hook_tree.py
cd D:/openfilm && pnpm check:docs
```

## 12. 执行 agent 约定

- 只写 `D:\openfilm\.dev\audio-research\` 下的文件；不改 `packages/`、`apps/`、`docs/`（除 T17 的 RES-006 回写）。
- 数值优先：报告里写准确率、F1、翻转率与样本数，不写“效果不错”。
- 每个脚本固定随机种子；所有中间产物可从命令重建。
- 遇到无法判定的样本，输出 `unavailable` 并保留原始数据，不猜。
- 音频与模型权重不进 git；`.dev/` 已在忽略列表。
- 任务完成时给出：命令、输入、输出路径、指标表、与阈值的比较。

## 13. 后续（不在本计划内）

### 13.1 P3：ASR 在混音 vs 分离人声上的效果

单独计划，最小实验设计：

- 变体：① 直接混音；② Demucs vocals stem；③ vocals stem + 静音段门控；④ HPSS 谐波残差；⑤ 可选的中置声道提取；
- 指标：以用户提供的歌词为真值，算 CER/WER；幻觉段数 / 分钟（按 RES-006 的模板黑名单）；`no_speech_prob` 校准；
- 样本：3 首 × 2 个 vocal 段 × 60–90 s；
- 决策规则：若 ② 相对 ① 的 CER 绝对下降 ≥ 10 个点且幻觉率减半，则“歌词候选”必须走分离；否则 ASR 只作辅助。
- 注意：不存在“纯人声”，只能用静音段的残留能量估计泄漏；强制对齐（用户给词）仍是最可靠的歌词路径。

### 13.2 P4：stem 音色语义（待讨论）

本计划不实现。方向讨论的结论见 RES-006 的后续更新：机械侧能恢复的是“约束”（音色描述符），不是“音源身份”；是否进入树、以什么置信度进入，需要单独评审。
