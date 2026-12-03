---
id: RES-003
type: research
status: 调研中
date: 2026-11-23
related: [R-512, SPEC-010, R-503, RES-001, RES-005]
---

# 音频拆解实测：17 段素材上的 L0–L5 能力边界

> 日期：2026-11-23
> 关联：[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512、R-503、[RES-001](2026-11-23-audio-breakdown-research.zh-CN.md)
> 调研问题：RES-001 给出了六层拆法与工具选型；这些工具在本项目真实素材上到底能做到什么？哪些指标达标，哪些必须降级为“候选/未知”？
> 证据等级：本机实测。17 段音视频来自 `project_wingman` 与 `C:\Users\<you>\Videos`；原始 JSON、分析脚本与运行参数见 §12。
> 结论边界：样本小，且只有 `project_wingman` 有可用的语音文本参考；音乐边界、拍点、声音事件、说话人均无人工真值。因此本文区分“实测值”“自洽性”和“不可测”，不把后者写成准确率。
> 产品路径：本文的 ASR 数字来自 faster-whisper + CUDA float16 + large-v3（含 VAD），不是 Studio 实际运行的 transformers.js WASM + q8 + large-v3-turbo。产品链路的复核见 [RES-005](2026-11-23-product-asr-path-validation.zh-CN.md)。

## 0. 结论

1. **L0 是可靠的，但“响度正常”不等于“有人声”。** `ffmpeg ebur128` 在 17 段素材上均给出稳定结果；`无声.mp4` 实测 −15.0 LUFS，文件名与内容不符；`digital_silence`、`short_clip` 为 −70 LUFS 的数字静音；`quiet_game` 为 −47.9 LUFS。L0 只能回答“有没有信号、多响”，不能回答“有没有人说话”。
2. **Silero VAD 是整条链路的关键开关，不是可选项。** 四段纯音乐 VAD 均为 0.0%；对 `project_wingman` 的 9 段有声台词，VAD 时间召回 87.2%、精确率 98.5%，但边界 F1@±0.3 s 只有 **0.652**（草案要求 0.90）。把阈值从 0.5 提到 0.8，召回降到 70.0%，精确率只升到 99.3%。
3. **没有 VAD 的 Whisper 会在音乐和静音上稳定编造字幕。** large-v3 在 310 秒纯音乐上输出 14 段“詞曲 李宗盛”，在数字静音上输出 6 段“由 Amara.org 社群提供的字幕”，在屏幕录制上输出 6 段“MING PAO CANADA // MING PAO TORONTO”。加 VAD 后这三个文件均为 0 段。`no_speech_prob`、`compression_ratio`、`avg_logprob` 在真实语音与幻觉之间大量重叠，**不能替代 VAD 门控**。
4. **中文 CER 未达到草案阈值。** large-v3 在 `project_wingman` 上全句 CER **27.59%**、覆盖句 CER **22.22%**；`wingman_openmotion` 为 25.86% / 20.37%。small 模型为 36.21% / 31.48%。错误集中在呼号与军事术语：`神鹰洞幺→神鹰动妖`、`两拐号→两管号`、`Su-57→速武器`、`电磁频谱→电磁屏不`、`脱离返航→脱离反航`。
5. **领域提示词能改善一个文件，但不能当作通用解。** 加入从剧本整理的术语提示后，`wingman_openmotion` 的全句 CER 从 25.86% 降到 **18.10%**，`project_wingman` 完全不变（27.59%）。提示词包含评测台词里的词，因此 18.10% 是乐观值；产品里必须记录提示词来源，并用未参与提示的词复测。
6. **词级时间戳：起点可用，终点不可用。** small 与 large 的同一个词起点漂移中位数 **0.10 s**、最大 0.42 s；终点漂移中位数 **0.20 s**、最大 0.70 s。large 的首词相对 VTT 句首中位数 **+0.01 s**，末词相对句尾 **−0.24 s**。可以用词起点做定位；不能用词终点或 ASR 段尾当 L1 边界。
7. **AI 声明必须当元数据剥离，否则 CER 会被放大三倍。** 9 段实际台词每段都带“音频由AI生成”，VTT 和剧本都没有。不剥离时 large-v3 文档级 CER 为 **75%**（87/116 字），剥离后为 **26.7%**。声明应写入 `speech.disclosure[]`，而不是当作识别错误。
8. **VTT 不是逐字稿，更不是音频真值。** `project_wingman` 的 10 段带 voice 标签的字幕里，66.5–69.2 的“霹雳幺两，一发离架”在 VTT 和剧本里都有，但 VAD 为 0、AST 语音概率 0.054、四种 ASR 运行在该区间没有任何词。把它算成 ASR 漏识别会误判；正确做法是标 `script` 与 `audio` 冲突。
9. **互斥的 `kind` 表达不了“说话时有 BGM”。** 规则分段把 `project_wingman` 分成 63.5% music + 33.8% speech（互斥）；但在 AST 判为 Speech 的 10 秒窗口里，Music 的平均概率仍有 **0.383**。`film_zero` 0.348、`film_charge` 0.370、`english_731` 0.280。Audio Map 需要 `hasSpeech`/`hasMusic` 这类并存标记，而不是只有一个 `kind`。
10. **BPM/拍点只能标“估计”，而且工具分辨率会改变结论。** librosa 在 22.05 kHz/hop 256 下对四段纯音乐给出稳定 BPM（30 秒窗口 ±2 BPM 占比 0.73–1.00），但换 `start_bpm=60` 后全部给出接近一半的 BPM（57.4–74.9），八度歧义真实存在。把分析从 16 kHz/hop 512 换到 22.05 kHz/hop 256，BPM 最多变化 **3.4**，已经超过“≤1 BPM”的草案阈值。没有人工拍点真值，拍点 F1 与 BPM 误差都不可测。
11. **AudioSet AST 只能做粗分类，不能支撑“飞机/爆炸”这类事件断言。** 纯音乐与成片的 top-1 主要是 Music / Speech / Silence；Aircraft 全片最高 7.2%（`silent_named`）、Explosion 最高 32.0%（`silent_named`）、Boom 最高 43.5%（`english_731`），从未达到“事件 top-3 ≥0.70”的草案要求。L4 对动作声音应默认 `unknown`。
12. **L5“卡点”没有统计证据。** 7 段素材、9–29 个切点的场景切换检测中，±80 ms 命中率相对随机基线最高的是 `meme`（55.6% vs 32.3%，lift 1.72，n=9，p=0.129）与 `project_wingman`（46.4% vs 30.8%，lift 1.51，n=28，p=0.060）；7 次检验中没有一个通过 p<0.05，更不用说多重比较校正。`film_charge` 甚至低于随机基线（27.3% vs 39.4%）。相位平移 57–260 ms 可把命中率抬到 44–64%，说明结果主要受拍点网格相位与小样本影响，不能据此声称“剪辑踩点”。

**一句话结论**：L0 和 VAD 门控可以进入产品；L2 能给出带置信度的候选转写，但达不到“干净中文 ≤10% CER”；L3/L4/L5 只能作为 `estimated`/`unknown` 的辅助证据。P3 的产品承诺应建立在“事实 + 不确定性 + 警告”上，而不是“能听出卡点和声音事件”。

## 1. 语料与方法

### 1.1 语料

17 段素材覆盖纯音乐、成片、整活、竖屏、英文对白、屏幕录制、数字静音和命名误导。`project_wingman` 有手工 `.vtt`，其余没有；只有它是 L1/L2 的语音参考。

| 名称 | 时长 | 类型 | 选择理由 |
| --- | --- | --- | --- |
| `zero_music` | 310.2 s | 纯音乐 | 管弦乐，检验 VAD 误报、ASR 幻觉、BPM |
| `daredevil_music` | 321.9 s | 纯音乐 | 同上，节奏更密 |
| `awakening_music` | 240.5 s | 纯音乐 | 同上，动态范围大 |
| `dual_wielder_music` | 213.6 s | 纯音乐 | 同上，节拍稳定 |
| `project_wingman` | 109.4 s | 中文成片 | 对白 + 配乐，有手工 VTT；主评测集 |
| `wingman_openmotion` | 109.4 s | 中文成片 | 同一内容的另一版剪辑，检验字幕复用 |
| `film_zero` | 92.7 s | 动作成片 | 音乐驱动剪辑，L5 切点-拍点 |
| `film_charge` | 78.6 s | 动作成片 | 同上，节奏更快 |
| `bts` | 96.7 s | 花絮 | 无对白、笑声/音乐混合 |
| `meme` | 53.8 s | 整活 | 短切、音乐与喊叫混合 |
| `douyin_2077` | 18.2 s | 竖屏短视频 | 英文歌曲、快切 |
| `silent_named` | 310.2 s | 命名误导 | 文件名“无声”，实际 −15 LUFS 且有对白 |
| `digital_silence` | 150.5 s | 数字静音 | 有音轨但 −70 LUFS，检验 ASR 幻觉 |
| `quiet_screen` | 163.8 s | 屏幕录制 | 低信息音频，检验 VAD 与幻觉 |
| `quiet_game` | 90.0 s | 屏幕录制 | −47.9 LUFS，接近静音 |
| `english_731` | 731.1 s | 英文对白 | 长素材、英文语音、跨语言 |
| `short_clip` | 9.9 s | 短片段 | 极短素材，检验最小长度行为 |

### 1.2 工具链与参数

| 层 | 工具 / 模型 | 关键参数 | 版本 |
| --- | --- | --- | --- |
| L0 | `ffmpeg ebur128`、`silencedetect`、`ffprobe` | 集成 LUFS、true peak、LRA、静音阈值 −35 dB / 0.5 s | ffmpeg 9.0.1 |
| L1 | Silero VAD（faster-whisper 内置） | 16 kHz，threshold 0.5 / 0.8，min_silence 0.5 s | faster-whisper 1.2.1 |
| L2 | faster-whisper `small`、`large-v3` | CUDA float16，`language=zh`，`word_timestamps=True`，VAD on/off | ctranslate2 4.8.1 |
| L2 | large-v3 + `initial_prompt` | 术语提示，见 §4.1 | 同上 |
| L3 | librosa `beat_track` | 22.05 kHz，hop 256，tightness 100，`start_bpm` 120 / 60 | librosa 0.11.0 |
| L4 | AST `MIT/ast-finetuned-audioset-10-10-0.4593` | 16 kHz，10 s 窗口，top-8 | transformers 4.57.6 |
| L5 | `ffmpeg` scene select + librosa 拍点 | scene 阈值 0.2/0.3/0.4，容差 ±80/150/250 ms | 同上 |

硬件：RTX 5060 Laptop GPU（8 GB）、驱动 617.42；Python 侧 NumPy 2.4.2、SciPy 1.17.1、soundfile 0.14.0、torch 2.11.0+cu128。

### 1.3 真值边界

- **有真值的只有语音文本与时间**：`project_wingman/captions/zh.vtt`，13 条 cue（10 条 `<v>` 台词 + 3 条屏幕文字），其中 9 条台词在音频里真实存在。
- **没有真值**：音乐/环境声边界、BPM、拍点、AudioSet 事件、说话人、画内/画外。对这些项，本文只报告自洽性、相对基线和“不可测”，不报告准确率。
- **VTT 也不是逐字稿**：它漏掉音频里的 AI 声明，并包含一条没有声音的台词（§4.4）。所有 CER 都以“VTT 台词文本”为参考，因此 CER 同时包含识别错误和参考文本错误。

## 2. L0 物理量

| 名称 | 时长 | 集成 LUFS | true peak (dBTP) | LRA (LU) |
| --- | --- | --- | --- | --- |
| `zero_music` | 310.2 | −10.7 | +0.2 | 4.9 |
| `daredevil_music` | 321.9 | −10.9 | −1.2 | 14.0 |
| `awakening_music` | 240.5 | −12.1 | −0.6 | 10.0 |
| `dual_wielder_music` | 213.6 | −11.5 | +0.5 | 7.9 |
| `project_wingman` | 109.4 | −14.3 | −1.7 | 11.2 |
| `wingman_openmotion` | 109.4 | −17.2 | −2.8 | 12.3 |
| `film_zero` | 92.7 | −10.7 | **+0.8** | 3.3 |
| `film_charge` | 78.6 | −10.3 | **+0.8** | 4.5 |
| `bts` | 96.7 | −13.6 | 0.0 | 9.2 |
| `meme` | 53.8 | −13.7 | **+1.0** | 8.7 |
| `douyin_2077` | 18.2 | −8.7 | +0.1 | 2.6 |
| `silent_named` | 310.2 | −15.0 | +0.3 | 10.2 |
| `digital_silence` | 150.5 | **−70.0** | — | 0.0 |
| `quiet_screen` | 163.8 | −16.1 | −2.3 | 10.0 |
| `quiet_game` | 90.0 | −47.9 | −31.0 | 15.2 |
| `english_731` | 731.1 | −16.3 | −0.2 | 10.7 |
| `short_clip` | 9.9 | −70.0 | — | 0.0 |

观察：

1. **数字静音可被确定性识别。** `digital_silence` 与 `short_clip` 均为 −70 LUFS、LRA 0；`quiet_game` −47.9 LUFS，接近数字静音但仍非零。
2. **true peak 已超过 0 dBTP 的素材不少。** `film_zero`、`film_charge` +0.8，`meme` +1.0，`zero_music` +0.2，`dual_wielder_music` +0.5。交付链路如果没有 0 dBTP 限制，转码/平台侧仍可能削波。
3. **文件名不是事实。** `无声.mp4` 是 −15.0 LUFS、10.2 LU 的节目声，既有对白也有音乐；`project_wingman` 与 `wingman_openmotion` 同一内容但响度差 2.9 LU、true peak 差 1.1 dB。
4. **L0 不提供“有没有人声”。** `quiet_screen` 为 −16.1 LUFS，但 VAD 为 0；`bts` 为 −13.6 LUFS，VAD 也为 0。响度正常只说明有信号。

## 3. L1 时间分段

### 3.1 VAD 对 VTT 台词

参考：10 条 `<v>` 台词中 9 条有真实音频（总计 41.38 s）；被排除的 66.5–69.2 见 §4.4。匹配按区间重叠计算，边界 F1 为起点/终点分别贪婪匹配。

| 模型 | 参考 | 时间召回 | 时间精确率 | F1@±0.3 s | F1@±0.5 s | F1@±1.0 s |
| --- | --- | --- | --- | --- | --- | --- |
| Silero VAD 0.5 | 9 条有声台词（41.38 s） | **87.2%** | **98.5%** | **0.652** | 0.739 | 0.783 |
| Silero VAD 0.8 | 同上 | 70.0% | 99.3% | 0.583 | 0.625 | 0.708 |
| Silero VAD 0.5 | 含缺失台词的 10 条（44.08 s） | 81.9% | 98.5% | 0.625 | 0.708 | 0.750 |

结论：

- **时间覆盖好，边界精度差。** 87.2% 的台词时长被覆盖，几乎不误报（98.5%），但 0.3 s 容差下 F1 只有 0.652，离 0.90 很远；要到 ±1.0 s 才到 0.783。VAD 的时间戳适合“定位到句”，不适合“精确切句”。
- **阈值 0.8 代价高。** 召回从 87.2% 掉到 70.0%，精确率只从 98.5% 升到 99.3%。默认阈值 0.5 更合理；需要“宁可漏报”时再按素材调高，并把阈值写进 provenance。
- **唱歌/英文对阈值极敏感。** `douyin_2077` 的 VAD 覆盖率从 46.2%（0.5）掉到 4.3%（0.8）；`english_731` 从 62.3% 掉到 31.8%。固定 0.8 会让唱歌和英文对白几乎消失。

### 3.2 VAD 的误报与漏报

| 素材 | VAD@0.5 | VAD@0.8 | 现象 |
| --- | --- | --- | --- |
| 四段纯管弦乐 | 0.0% | 0.0% | 音乐不触发 VAD；可作为“音乐无人声”的正例 |
| `bts` | 0.0% | 0.0% | 花絮整段音乐/笑声，VAD 完全不触发；但有 1 段 ASR“呜” |
| `meme` | 3.6% | 3.1% | 只有约 1.9 s 人声区间；ASR 仍产出跨 0.8–26.6 s 的长段 |
| `douyin_2077` | 46.2% | 4.3% | 英文歌曲被 VAD 当人声；AST 却 100% 判 Music |
| `english_731` | 62.3% | 31.8% | 正常英文对白，0.8 阈值砍掉一半 |
| `silent_named` | 6.1% | 5.1% | 310 s 里约 18.5 s 语音；文件名“无声”不可信 |

**关键失败模式：ASR 段边界不能当 VAD 边界。** `meme` 的 VAD 只有 0.75 s + 1.19 s 两段，large-v3 却输出 0.8–26.6 s 的单个段，文字覆盖了 26 秒。Whisper 的段时间戳是“这句话属于哪个解码窗口”，不是声音活动区间；L1 必须用 VAD 区间（加 padding），不能把 ASR 段首尾抄进 Audio Map。

### 3.3 kind：互斥分类不成立

规则分段（能量 + VAD）在选中素材上的覆盖率：

| 素材 | music | speech | ambient | silence |
| --- | --- | --- | --- | --- |
| `project_wingman` | 63.5% | 33.8% | 2.3% | 0.5% |
| `wingman_openmotion` | 64.0% | 33.8% | 1.8% | 0.5% |
| `film_zero` | 71.8% | 26.4% | 2.2% | 0% |
| `film_charge` | 67.5% | 31.2% | 1.9% | 0% |
| `bts` | 97.7% | 0% | 1.0% | 1.6% |
| `meme` | 90.2% | 2.8% | 7.4% | 0% |
| `douyin_2077` | 49.6% | 49.6% | 2.8% | 0% |
| `silent_named` | 11.3% | 6.0% | 1.3% | 81.6% |
| `english_731` | 33.2% | 62.8% | 3.3% | 0.75% |

这些百分比互斥相加为 100%，但真实音频不是互斥的：

- AST 判为 Speech 的 10 秒窗口里，Music 平均概率：`project_wingman` **0.383**、`film_charge` 0.370、`film_zero` 0.348、`wingman_openmotion` 0.358、`english_731` 0.280。语音和配乐同时存在。
- `project_wingman` 的对白段全程有 BGM，规则却把 63.5% 标成纯 music、33.8% 标成纯 speech。
- `douyin_2077` 被规则对半分成 music/speech，VAD 也认唱歌为人声，但 AST 的 Speech 概率只有 0.070、top-1 100% Music。这是“带人声的音樂”，不是“说话”。

**设计含义**：Audio Map 至少要有 `hasSpeech`、`hasMusic`、`hasVocals`、`hasAmbient` 四个并存布尔/置信度，再加一个 `dominant`。只给一个 `kind` 会把“说话时的 BGM”丢掉，也会把唱歌误标成 speech。

## 4. L2 语音语义

### 4.1 中文 CER

参考：`project_wingman` 10 条台词，去标点后 116 个汉字；其中 9 条有音频（108 字）。CER 为字符级 Levenshtein（S/I/D）除以参考字数；“覆盖句 CER”只统计有 ASR 输出的 9 条。

| 模型 / 条件 | `project_wingman` 全句 | 覆盖句 | `wingman_openmotion` 全句 | 覆盖句 | 文档级 CER | S/I/D（project） | RTF |
| --- | --- | --- | --- | --- | --- | --- | --- |
| small + VAD | 36.21% | 31.48% | 34.48% | 29.63% | 35.34% | 30/0/12 | 25.7× |
| large-v3 + VAD | **27.59%** | **22.22%** | 25.86% | 20.37% | 26.72% | 23/0/9 | 12.1× |
| large-v3 + VAD + 术语提示 | 27.59% | 22.22% | **18.10%** | **12.04%** | 26.72% | 21/0/11 | 13.2× |

- **large-v3 比 small 好 8.6–9.3 个百分点**，但两者都高于草案的“干净中文 ≤10%”。速度上 large-v3 仍有 12–13× 实时，109 秒素材约 8–9 秒；产品不必为了速度退回 small。
- **术语提示不是万灵药。** 提示词为“两拐号，神鹰洞幺，霹雳幺两，一发离架，截击航线，电磁频谱，脱离返航，Su-57，C2，目视到导弹命中，研判，允许起飞。”它对 `wingman_openmotion` 有效（25.86%→18.10%），对 `project_wingman` 完全无效。提示词来自剧本，属于“看过答案”的乐观设置；上线前要用剧本里没有的术语做留出测试。
- **错误高度集中在专名。** 主要替换：`神鹰洞幺→神鹰动妖/动腰`（多次）、`两拐号→两管号`、`Su-57→速武器`、`电磁频谱→电磁屏不`、`脱离返航→脱离反航`、`目视到→视到`。这些词在通用中文语料里罕见，靠更大的通用模型不会自动解决；需要术语表/热词/后处理。
- **插入为 0，删除 9–12 字。** 删除主要来自缺失的 66.5–69.2 台词（8 字）和少量尾字；没有出现大规模“加词”，说明 VAD 门控后幻觉基本被压住。

### 4.2 词级时间戳

对同一段 `project_wingman`，按“词与字幕 cue 重叠 ≥50%”把词分配到 9 条有声台词，再比较同一 cue 内首词起点和末词终点：

| 模型对 | 起点漂移中位数 | 起点最大 | 终点漂移中位数 | 终点最大 |
| --- | --- | --- | --- | --- |
| small vs large-v3 | **0.10 s** | 0.42 s | **0.20 s** | 0.70 s |
| small vs large-v3+提示 | 0.10 s | 0.40 s | 0.26 s | 0.72 s |
| large-v3 vs large-v3+提示 | 0.02 s | 0.12 s | 0.06 s | 0.10 s |

- **起点达到“中位数 ≤100 ms”的草案线，终点没有。** 起点中位数 0.10 s 正好压线，最大 0.42 s；终点中位数 0.20–0.26 s，最大 0.70 s。用词起点做“这句话大概从哪开始”可以；用词终点做剪辑切点不行。
- **VTT 句尾有 padding。** large-v3 末词相对 VTT 句尾中位数 −0.24 s，首词相对句首 +0.01 s。字幕 cue 通常比语音长，不能把 cue 尾当语音终点。
- **同模型 + 不同提示的词时间几乎一致**（0.02/0.06 s），说明漂移主要来自模型规模，而不是提示词。

### 4.3 无 VAD 时的幻觉

| 素材 | small 无 VAD | large-v3 无 VAD | 加 VAD 后 | 典型文本 |
| --- | --- | --- | --- | --- |
| `zero_music`（纯音乐） | 24 段 | 14 段 | **0** | `字幕by索兰娅`、`Zither Harp`、`詞曲 李宗盛` |
| `quiet_screen`（屏幕录制） | 6 段 | 6 段 | **0** | `请不吝点赞 订阅 转发 打赏支持明镜与点点栏目`、`MING PAO CANADA // MING PAO TORONTO` |
| `digital_silence`（−70 LUFS） | 0 段 | 6 段 | **0** | `由 Amara.org 社群提供的字幕` |
| `bts`（花絮） | 7 段 | 4 段 | 1 段（`呜`） | `字幕by索兰娅`、`中文字幕志愿者 李宗盛` |
| `meme`（整活） | 6 段 | 9 段 | 2 段（歌词） | `我会将这些战斗事件…`、`装逼我要你飞起来` |
| `douyin_2077`（歌曲） | 6 段 | 6 段 | 2 段（歌词） | `so get away another way…` |

- **VAD 是唯一可靠的判别器。** 对纯音乐、数字静音、屏幕录制，加 VAD 后幻觉全部归零；不加 VAD 时两个模型都会编字幕。
- **`no_speech_prob` 不可用。** large-v3 在真实语音上的 `no_speech_prob` 中位数是 **0.686**（范围 0.012–0.686），在幻觉上是 0.4–0.83；真实语音反而更高。small 的真实语音中位数 0.16，幻觉 0.06–0.99，也大量重叠。**绝对阈值不能跨模型复用。**
- **`compression_ratio` 也不可靠。** large-v3 真实语音中位数 1.46，幻觉 0.64–0.95，幻觉反而更低；small 的 `字幕by索兰娅` 出现过 2.27–7.0 的高值，但同一模型其他幻觉只有 0.65–1.02。
- **`avg_logprob` 同样重叠。** 幻觉的 logprob 常在 −0.1 到 −0.9 之间，真实语音也能到 −0.9。不要用“低置信过滤”替代 VAD。
- **VAD 不能区分“唱歌”和“说话”。** `douyin_2077` 的 VAD 46.2% 是歌声，AST 却 100% Music；`meme` 的 2 段也是歌词/喊叫。产品应把这类段标为 `vocal`（带音乐的人声），不要写进 `speech` 的对白时间线。

### 4.4 AI 声明与 VTT 冲突

- **AI 声明存在，但字幕没有。** `project_wingman` 的 9 段实际台词，每段结尾都被 ASR 识别出“音频由AI生成”（6 字，共 54 字）；VTT 和 `空战台词.txt` 都没有。large-v3 的 `disclosureMentions=9`，small 也是 9。
- **不剥离会毁掉 CER。** 把词直接拼接、不剥离声明时，large-v3 文档级 CER 为 **75%**（87/116）；剥离后为 **26.72%**。这不是识别错误，而是“音频里有、字幕里没有”的合规信息；必须单独存 `speech.disclosure[] = [{start,end,text,confidence,source:"asr"}]`，并在文本渲染里显式标注。
- **VTT 有一条“幽灵台词”。** 66.5–69.2 的“霹雳幺两，一发离架”同时出现在 VTT 和剧本第 22 行，但：
  - VAD 在该区间没有区间；
  - AST 在 60–70 s 窗口的 Speech 概率只有 **0.054**，top-1 是 Music（0.465）；
  - small、large-v3、large-v3+提示、large-v3 无 VAD 四种运行在该区间 **没有任何词**；small/large 的长段（57.7–84.4 s）跨越了它，但词时间戳为空。
- **结论：VTT/剧本是候选文本，不是音频真值。** 对齐时要把“有文本、无音频”标成 `conflict` 或 `script-only`，不能算 ASR 漏识别；反过来，“有音频、无文本”的 AI 声明要标 `audio-only`。

## 5. L3 音乐结构

### 5.1 BPM 与自洽性

22.05 kHz / hop 256，`start_bpm=120`，30 秒窗口：

| 素材 | 全片 BPM | IBI 抖动 | 拍点 onset 置信度 | 30 s 窗口 ±2 BPM 占比 | 窗口 BPM CV | `start_bpm=60` 的 BPM |
| --- | --- | --- | --- | --- | --- | --- |
| `zero_music` | 123.05 | 64 ms | 2.93 | 0.73 | 0.137 | 61.52 |
| `daredevil_music` | 123.05 | 37 ms | 2.44 | 0.91 | 0.007 | 62.26 |
| `awakening_music` | 114.84 | 75 ms | 2.62 | 0.88 | 0.008 | 69.84 |
| `dual_wielder_music` | 114.84 | 20 ms | 5.06 | 1.00 | 0.000 | 57.42 |
| `project_wingman` | 123.05 | 72 ms | 2.41 | 0.75 | 0.020 | 73.83 |
| `wingman_openmotion` | 123.05 | 79 ms | 2.45 | 0.75 | 0.020 | 72.79 |
| `film_zero` | 99.38 | 98 ms | 2.52 | 0.67 | 0.131 | 61.52 |
| `film_charge` | 147.66 | 53 ms | 2.45 | **0.33** | 0.149 | 74.90 |
| `bts` | 129.20 | 62 ms | 3.97 | **0.50** | 0.186 | 63.80 |
| `meme` | 117.45 | 53 ms | 2.74 | 1.00 | 0.000 | 70.79 |
| `douyin_2077` | 126.05 | 79 ms | 2.13 | 1.00 | 0.000 | 63.80 |

观察：

1. **纯音乐最稳定。** 四段管弦乐的窗口自洽性 0.73–1.00；`dual_wielder_music` 的 IBI 抖动只有 20 ms、窗口 CV 0，是“节拍稳定”的正例。
2. **动作成片不稳定。** `film_charge` 只有 0.33 的窗口落在 ±2 BPM 内，前后半段 BPM 从 147.66 掉到 103.36；`bts` 从 166.71 掉到 132.51。这类素材的“全片一个 BPM”本身就是错误抽象，应该分窗报告或标 `estimated`。
3. **八度歧义真实存在。** 换 `start_bpm=60` 后，所有素材都落在半速/低八度区间（57.4–74.9），包括纯音乐。报告 BPM 时应同时给出 `bpmCandidates`（主值 + 半速/倍速）和选择理由，不能只给一个数。
4. **工具分辨率会改变结论。** 把分析从 16 kHz/hop 512 换到 22.05 kHz/hop 256，BPM 变化最大 **3.4**（`film_charge` 144.23→147.66），多数素材 2–3 BPM。16 kHz/hop 512 把拍间隔量化到 32 ms；按 BPM 折算，120 BPM 附近约 8 BPM、147 BPM 附近约 11 BPM。在“≤1 BPM”的目标下，采样率/hop 必须写进 provenance，否则两次运行不可比。
5. **没有人工拍点真值，所以不能报拍点 F1 或 BPM 误差。** 上表只是“同一工具的自洽性”，不是“与真实节拍的误差”。`within2` 高只能说明窗口间一致，不能说明 BPM 对。

### 5.2 对 L5 的影响

L5 的切点-拍点距离直接继承 L3 的网格。由于 BPM 存在八度歧义、相位未定、帧分辨率敏感，任何“卡点”结论都必须同时报告 BPM 候选、拍点来源和相位；否则同一个视频换一个 hop 就可能从“对齐”变成“不对齐”。实测中 `film_charge` 正是这样：16 kHz/hop 512 网格下 ±80 ms 命中率 **54.5%**，看起来像卡点；22.05 kHz/hop 256 网格下只有 **27.3%**，低于 39.4% 的随机基线。`film_zero` 反向变化（9.1%→27.3%）。同一批切点、同一容差，只因拍点网格变化就得出相反结论。

## 6. L4 声音事件

AST 以 10 秒窗口输出 top-8，下表统计 top-1 类别占比和关键事件的最大概率：

| 素材 | top-1 Music | top-1 Speech | top-1 Silence | 最高事件概率 |
| --- | --- | --- | --- | --- |
| `zero_music` | 94% | 0% | 3% | — |
| `daredevil_music` | 97% | 0% | 3% | Aircraft 1.4% |
| `awakening_music` | 96% | 0% | 4% | — |
| `dual_wielder_music` | 95% | 0% | 5% | — |
| `project_wingman` | 64% | 36% | 0% | Boom 7.1% |
| `wingman_openmotion` | 73% | 27% | 0% | Boom 4.9% |
| `film_zero` | 90% | 10% | 0% | Pink noise 11.7% |
| `film_charge` | 88% | 12% | 0% | Pink noise 21.8% |
| `bts` | 60% | 0% | 0% | — |
| `meme` | 67% | 33% | 0% | Boom 9.6% |
| `douyin_2077` | 100% | 0% | 0% | — |
| `silent_named` | 3% | 16% | 78% | Explosion 32.0% |
| `digital_silence` | 0% | 0% | 100% | — |
| `quiet_screen` | 6% | 0% | 94% | — |
| `quiet_game` | 0% | 0% | 100% | White noise 16.0% |
| `english_731` | 15% | 82% | 0% | Boom 43.5% |
| `short_clip` | 0% | 0% | 100% | — |

观察：

1. **粗分类可用。** 纯音乐、数字静音、英文对白的 top-1 与人工预期一致；`project_wingman` 的 64% Music + 36% Speech 也与“对白 + 配乐”相符。
2. **动作事件不可用。** Aircraft 全片最高只有 7.2%（且出现在 78% Silence 的 `silent_named`），Explosion 最高 32.0%（同一文件），Boom 最高 43.5%（`english_731`）；Gunfire/Machine gun 在所有窗口都是 0。没有任何一个飞机/爆炸/枪声窗口达到 0.70；AST 的 AudioSet 头在游戏混音上不可信。
3. **“Pink noise 21.8%”是危险信号。** 在 `film_charge` 这种爆炸/引擎很多的素材上，最高事件是“粉红噪声”，说明模型把宽频能量当成了噪声类，而不是事件类；不能拿 top-1 当“这里有什么声音”。
4. **结论：L4 默认 `unknown`。** 只保留 Music/Speech/Silence 的粗粒度提示；事件层要么换 YAMNet/PANNs + 人工抽检，要么在 Audio Map 里明确写 `events: []`、`eventsStatus: "unsupported"`，不要让 Agent 补全。

## 7. L5 音画关系

### 7.1 切点检测的不确定性

`ffmpeg select='gt(scene,T)'` 对阈值极敏感：

| 素材 | cuts @0.2 | cuts @0.3 | cuts @0.4 |
| --- | --- | --- | --- |
| `project_wingman` | 54 | 28 | 15 |
| `wingman_openmotion` | 47 | 29 | 21 |
| `film_zero` | 29 | 11 | 10 |
| `film_charge` | 29 | 11 | 10 |
| `bts` | 25 | 18 | 13 |
| `meme` | 12 | 9 | 8 |
| `douyin_2077` | 31 | **2** | 1 |

`douyin_2077` 在 0.3 阈值下只检测到 2 个切点，而 0.2 下有 31 个；竖屏快切的画面差异小、转场多，固定阈值不可用。L5 的统计因此同时受“切点漏检”和“拍点误差”影响。

### 7.2 切点-拍点对齐

方法：取 scene 0.3 的切点，找最近的拍点，距离 ≤80 ms 记为命中；随机基线用 4000 个均匀随机时间在同一拍点网格上计算；p 值为单侧二项检验；相位扫描 0–IBI 共 201 个偏移。

| 素材 | 切点 n | 命中率 ±80 ms | 随机基线 | lift | p（单侧） | 最佳相位 | 最佳相位命中率 | 最近拍点中位数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `project_wingman` | 28 | 46.4% | 30.8% | 1.51 | 0.060 | 0 ms | 46.4% | 111 ms |
| `wingman_openmotion` | 29 | 34.5% | 31.3% | 1.10 | 0.423 | 163 ms | 44.8% | 116 ms |
| `film_zero` | 11 | 27.3% | 26.6% | 1.03 | 0.593 | 189 ms | 45.5% | 124 ms |
| `film_charge` | 11 | 27.3% | **39.4%** | **0.69** | 0.873 | 57 ms | 63.6% | 109 ms |
| `bts` | 18 | 33.3% | 33.0% | 1.01 | 0.576 | 194 ms | 44.4% | 131.5 ms |
| `meme` | 9 | 55.6% | 32.3% | 1.72 | 0.129 | 0 ms | 55.6% | 69 ms |
| `douyin_2077` | 2 | 0.0% | 32.3% | 0.00 | 1.000 | 260 ms | 50.0% | 642 ms |

结论：

1. **没有任何一段达到统计显著。** 最接近的是 `project_wingman`（p=0.060，n=28）和 `meme`（p=0.129，n=9）；7 次检验的 Bonferroni 阈值约为 0.007，全部不通过。`meme` 的 lift 1.72 看起来高，但 n=9，一个切点就能改变 11 个百分点。
2. **`film_charge` 低于随机基线。** 命中率 27.3% 对基线 39.4%，lift 0.69。这说明“动作片一定卡点”是先验偏见，不是数据。
3. **相位扫描能大幅抬高命中率。** `film_charge` 平移 57 ms 后从 27.3% 到 63.6%，`film_zero` 平移 189 ms 后到 45.5%，`bts` 平移 194 ms 后到 44.4%。这更像拍点网格相位/半拍歧义，而不是“剪辑师卡点”；而且 201 次相位搜索本身会放大最大命中率，不能当显著性证据。
4. **`douyin_2077` 不可测。** 0.3 阈值只剩 2 个切点，最近拍点中位数 642 ms，基本随机；快切素材需要更可靠的镜头检测（TransNetV2/PySceneDetect 自适应阈值）后再谈卡点。
5. **产品规则：没有显著证据就写 `unknown`。** 至少要求 n≥20 个切点、p<0.01、且最佳相位在 0 附近与全片一致；否则 Audio Map 只记录“切点列表 + 拍点列表”，不生成“aligned”结论，更不允许 Agent 说“卡点/踩点”。

## 8. 阈值对照

RES-001 §6.4 的草案阈值 vs 本次实测：

| 项 | 草案阈值 | 实测 | 判定 |
| --- | --- | --- | --- |
| 语音段边界 F1（VAD vs VTT） | ≥0.90 @±0.3 s | 0.652 @±0.3 s；0.739 @±0.5 s | **未达标** |
| 语音/音乐边界 F1 | ≥0.80 @±0.3 s | 无人工边界，未测 | **不可测** |
| 中文 CER（干净） | ≤10% | 27.59%（全句）/22.22%（覆盖句） | **未达标** |
| 中文 CER（噪声场景） | ≤25% | 未单独构造噪声集；本次全句 27.59% 已超干净线 | **未测**（无余量） |
| 词级时间漂移 | 中位数 ≤100 ms | 起点 0.10 s；终点 0.20–0.26 s | 起点压线；**终点未达标** |
| 拍点 F1 | ≥0.80 @±50 ms | 无人工拍点，未测 | **不可测** |
| BPM 误差 | ≤1 BPM | 无人工 BPM；工具分辨率本身变化 2–3.4 BPM | **不可测/仪器不达标** |
| 事件 top-3 | ≥0.70 | Aircraft 最高 7.2%；Explosion 32.0%；Boom 43.5% | **未达标** |
| 问答准确率 D vs A | +25 个百分点 | 未做 Agent 评测 | **未测** |
| 幻觉率 | ≤10% | 无 VAD 时 pure music 的 14 段全部为幻觉；有 VAD 时 0 段 | 取决于门控；**未做问答级统计** |

**阶段门禁的读法**：SPEC-010 写的是“阈值达标或明确不达标”。本次已经给出明确不达标项，因此 P3 不能对外承诺“精确分段/卡点/事件识别”；可以交付的是 L0、VAD 门控、带置信度的转写、多标签分段、以及“未知/冲突”警告。

## 9. 失败模式清单

| 失败 | 触发条件 | 实测证据 | 产品处理 |
| --- | --- | --- | --- |
| 纯音乐上编字幕 | 无 VAD 的 Whisper | `zero_music` 14 段“詞曲 李宗盛” | 强制 VAD；`audio-vad-empty` 警告 |
| 数字静音上编字幕 | 无 VAD；模型不同 | large 6 段 Amara，small 0 段 | 先跑 L0；−70 LUFS 直接 skip ASR |
| 屏幕录制上编字幕 | 低信息音频 | `quiet_screen` 6 段 MING PAO | VAD 门控；不要把 ASR 输出当“有人说话” |
| 唱歌被当说话 | VAD 过阈值；AST 判 Music | `douyin_2077` VAD 46.2%、AST Speech 0% | 标 `vocal`，不写 `speech` 对白 |
| ASR 段跨越大段静音 | Whisper 解码窗口 | `meme` 0.8–26.6 s 段，VAD 仅 1.9 s | L1 用 VAD 区间，不用 ASR 段 |
| 字幕有、音频无 | VTT/剧本过时 | 66.5–69.2 无 VAD、无词、AST 0.054 | 标 `conflict`，不算 CER 删除 |
| 音频有、字幕无 | AI 声明/后加旁白 | 9 段“音频由AI生成” | `audio-only` + `disclosure[]` |
| 文件名误导 | 目录名/文件名当事实 | `无声.mp4` −15 LUFS 有对白 | 只信测量，不信命名 |
| BPM 八度错误 | 节拍器/半拍 | 所有素材 `start_bpm=60` 给半速 | 输出候选，不输出单值 |
| 动作事件幻觉 | AST 在混音上 | Aircraft 最高 7.2%、Pink noise 21.8% | L4 默认 `unsupported` |
| “卡点”过度承诺 | 小样本 + 相位搜索 | 7 段无一显著；`film_charge` 低于基线 | 要求 n/p/相位；否则 `unknown` |

## 10. 产品建议

### 10.1 必须做

1. **ASR 之前强制 VAD。** 没有 VAD 时，pure music/静音/屏幕录制都会稳定产生字幕；这不是“低置信”，而是完全错误。VAD 为空时直接输出 `speech: []`，并写 `audio-vad-empty`。
2. **L1 用多标签，不用互斥 kind。** 每段记录 `hasSpeech/hasMusic/hasVocals/hasAmbient` + `dominant` + 置信度；`project_wingman` 的 63.5% music / 33.8% speech 不能表达“对白下有 BGM”。
3. **L1 边界用 VAD 区间，不用 ASR 段。** VAD 区间加 100–200 ms padding；ASR 段只提供文本和时间锚点。词起点可用于定位，词终点不用于切点。
4. **AI 声明单独存。** `speech.disclosure[]` 记录区间、文本、来源；文本渲染中显式显示；与 VTT/剧本交叉校验，缺失时告警。
5. **VTT/剧本降级为候选。** 三种状态：`script+asr`（一致）、`conflict`（文本有/音频无或反之）、`uncertain`（低置信）。66.5–69.2 是 `conflict` 的实测样例。
6. **BPM/拍点标 `estimated` + 候选。** 记录 `sampleRate`、`hopLength`、`startBpm`、`bpmCandidates`、窗口稳定性；全片 BPM 只在窗口自洽性 ≥0.75 时给单值，否则分窗。
7. **L4 事件默认 `unsupported`。** 保留 Music/Speech/Silence 粗分类；Aircraft/Explosion/Gunfire 等动作事件不进“确定事实”，只在有人工抽检时开放。
8. **L5 报告 n、chance、lift、p、相位。** 不满足 n≥20、p<0.01、相位一致时输出 `unknown`；任何“卡点/踩点”文案都必须有这四项证据。
9. **警告码覆盖实测失败。** 现有 `audio-not-analyzed`、`transcript-stale`、`beats-not-analyzed`、`audio-claim-unverified` 四个都成立；建议新增 `audio-vad-empty`、`audio-vtt-conflict`、`audio-ai-disclosure`、`audio-vocal-in-music`、`audio-cut-beat-inconclusive`。
10. **不要信文件名、目录名、封面文字。** `无声.mp4`、`闲人`、`final_final` 都可能与内容不符；只有 L0–L2 的测量结果能进事实层。

### 10.2 可以延后

1. **说话人分离**：本次未测；pyannote 模型 gated，单人/双人项目可以先跳过，用 VAD 段 + 文本渲染。
2. **LALM/云端增强**：本次未上传音频；在隐私、计费、结构化输出校验完成前，不作为默认路径。
3. **Demucs 分离**：可能改善“唱歌 vs 说话”和“对白下 BGM”，但本次未测；先用 AST + VAD 的 `vocal` 标记兜底。
4. **Beat This!/All-In-One**：本次用 librosa 做基线；专用模型可能改善拍点，但在没有人工真值前，不能把“更好的模型”当成“达标的证据”。

### 10.3 对 SPEC-010 P3 的影响

- **可以交付**：L0 物理量、VAD 门控、L2 候选转写（带 CER 置信度）、L1 多标签存在性、L3 估计 BPM、失败/冲突警告。
- **不能承诺**：0.90 的语音边界 F1、≤10% 的干净中文 CER、≥0.80 的拍点 F1、动作事件 top-3、统计显著的“卡点”。
- **验收口径**：把 P3 的退出条件从“指标达标”改为“指标达标或明确标为 `estimated`/`unsupported`，且 Agent 不在无证据时断言”。本次报告给出了后者所需的失败样例与警告码。

## 11. 开放问题

1. **人工真值缺失。** 音乐边界、拍点、事件、说话人都没有标注；下一步应至少标 3 段（纯音乐、动作片、访谈）的边界/拍点/事件，才能把“自洽性”升级为“准确率”。
2. **CER 样本太小。** 116 字、两个文件、同一内容；需要 ≥10 分钟、多说话人、多口音、不同录音条件的测试集。当前 22–28% 不能外推到所有中文素材。
3. **提示词的合法性。** 本次提示词来自剧本，属于乐观设置；需要“剧本中不存在的术语”留出测试，并记录 prompt hash。
4. **VAD 对唱歌/说唱/耳语。** 本次只看到“唱歌被当人声”；需要更多样本，决定是否引入 Demucs 或专用 singing detector。
5. **词终点校准。** Whisper 的终点系统性偏早/偏晚？本次只能看到相对 VTT 的 −0.24 s，无法区分模型偏差和字幕 padding；需要人工词边界。
6. **BPM 八度与相位。** 需要人工标注的 downbeat/拍点，才能判断“半速”是模型错误还是音乐本身的双拍感；也需要比较 Beat This!。
7. **镜头检测。** scene 阈值在竖屏快切上失效（31→2）；需要 TransNetV2/PySceneDetect 或自适应阈值，否则 L5 的 n 和基线都不可信。
8. **多重比较。** L5 的 7 次检验和 201 次相位搜索都会膨胀假阳性；正式评测应预注册主检验，或使用分层模型/置换检验。
9. **true peak 过 0 dBTP。** 需要确认是母版本身过载还是 ffmpeg 测量口径；交付链路应加 limiter 并复测。
10. **LALM 的边际价值。** 本次没有条件上传云端；需要在不含敏感素材的样本上比较“Audio Map 文本 vs LALM 描述 vs 两者结合”的问答准确率和幻觉率。

## 12. 复现

### 12.1 脚本与输出

脚本位于本机 `.dev/audio-research/`（`.dev/` 被 git 忽略；仓库只保留本报告与参数）：

| 脚本 | 作用 | 主要输出 |
| --- | --- | --- |
| `l0l1_probe.py` | L0 响度/静音 + L1 VAD/规则分段 + 特征/联络表 | `out/l0l1.json`、`out/*.png` |
| `vtt_eval.py` | VAD vs VTT 的召回/精确率/边界 F1 | `out/vtt_eval.json` |
| `asr_run.py` | faster-whisper small/large、VAD/无 VAD、词时间戳 | `out/asr_*.json` |
| `asr_prompt_run.py` | large-v3 + 术语提示 | `out/asr_large_prompt.json` |
| `cer_eval.py` | 中文 CER、S/I/D、覆盖句、AI 声明 | `out/cer_asr_*.json` |
| `beat_probe.py` | librosa BPM/拍点/窗口稳定性 | `out/beats.json` |
| `cut_beat.py` | 场景切点 + 切点-拍点距离/基线/相位 | `out/cut_beat.json` |
| `ast_probe.py` | AST 10 秒窗口 top-8 | `out/ast.json` |

### 12.2 关键命令

```bash
python l0l1_probe.py
python vtt_eval.py
python ast_probe.py

python asr_run.py --model small --tag small \
  --files project_wingman wingman_openmotion film_zero meme bts douyin_2077 \
  zero_music digital_silence quiet_screen silent_named english_731
python asr_run.py --model models/whisper-large-v3 --tag large \
  --files project_wingman wingman_openmotion
python asr_run.py --model models/whisper-large-v3 --tag large_novad \
  --no-vad --files zero_music quiet_screen digital_silence bts meme douyin_2077
python asr_prompt_run.py

python cer_eval.py out/asr_small.json project_wingman wingman_openmotion
python cer_eval.py out/asr_large.json project_wingman wingman_openmotion
python cer_eval.py out/asr_large_prompt.json project_wingman wingman_openmotion

python beat_probe.py
python cut_beat.py
```

### 12.3 参数与版本

- ffmpeg 9.0.1；faster-whisper 1.2.1；ctranslate2 4.8.1；transformers 4.57.6；librosa 0.11.0；NumPy 2.4.2；SciPy 1.17.1；soundfile 0.14.0；torch 2.11.0+cu128。
- ASR：CUDA float16，`language=zh`，`word_timestamps=True`，VAD threshold 0.5（除特别注明），`initial_prompt` 见 §4.1。
- L3：22.05 kHz，hop 256，`tightness=100`，`start_bpm=120`（对照 60）。
- L5：scene 阈值 0.3（敏感性 0.2/0.4），拍点容差 ±80 ms（另算 ±150/250 ms），随机基线 4000 次。
- 原始 JSON 位于 `.dev/audio-research/out/`；报告中的每个数字都能在这些文件里回查。

## 13. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-23 | 初稿 | 完成 RES-001 提出的本机实测：17 段素材、L0–L5、CER/边界/拍点/事件/卡点；给出 P3 的可交付边界与失败样例 |
