---
id: RES-001
type: research
status: 调研中
date: 2026-11-23
related: [R-512, SPEC-010, R-503]
---

# 音频拆解调研：没有 .vtt 时，Agent 如何“听”到时间线

> 日期：2026-11-23
> 关联：[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512、R-503
> 调研问题：音频对 LLM 是黑盒；没有 `.vtt` 时，Agent 要么读剧本、要么瞎猜。能否把音频拆成 Agent 可读、可验证、可查询的时间线事实？
> 证据等级：外部资料 + 本仓库代码现状；本机实测结果见 [RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)，选型与原始计划保留在 §8。
> 结论边界：本文只回答“有哪些拆法、各自能做到什么、代价是什么”，不锁定最终实现。

## 0. 结论

1. **不要以“让 LLM 听”作为主路径。** 默认 Agent 模型通常没有音频输入；即使换成音频语言模型（LALM），时间定位、音乐结构和“画面内外”判断也不稳定。主路径应是：确定性工具产出带时间戳的事实 → Agent 读事实、按区间追问。
2. **音频可以拆成六层**：L0 物理量、L1 时间分段、L2 语音语义、L3 音乐结构、L4 声音事件、L5 音画关系。每层都有独立的产出、置信度和失败模式，不能混成一个“音频摘要”。
3. **可靠主干是确定性工具**：`ffmpeg`（响度/静音）、Silero VAD（人声）、Whisper/SenseVoice（转写）、Beat This!（拍点）、YAMNet/PANNs（事件）、Demucs（人声/伴奏分离）。它们本地、可缓存、可复算，输出可以逐项验收。
4. **LALM 只做可选增强**：Gemini、Qwen3-Omni、Audio Flamingo 3 能描述音色、情绪、环境声，但公开基准显示其整体准确率仍有限；AF3 权重是非商用许可，Qwen3-Omni 的本地显存需求很高。把它们放在“生成候选标签/描述”的位置，必须带 `model`、`confidence`、`verified`。
5. **时间戳是硬约束。** 没有时间戳的音频描述不能回答“什么时候”。WhisperX、SenseVoice/FunASR、TAC、AF-Next 都在补这一块；Gemini 可以通过提示词返回分段，但需要校验。没有时间戳的输出只能当“整段描述”，不能当“时间线事实”。
6. **音乐比语音更难。** MUSE 基准显示，多个音频 LLM 在部分音乐感知任务上接近随机；音乐段落、drop、情绪、乐器不能只靠 LALM。BPM/拍点用 Beat This!，结构用 All-In-One + 能量曲线，标签/情绪用 CLAP 或专用分类器，并标注 `estimated`。
7. **答案是 Audio Map**：一个按媒体指纹缓存的 JSON 时间线，包含分段、转写词、说话人、拍点、事件、响度、置信度和方法来源；再提供文本渲染、区间查询，以及给视觉模型看的“音频联络表”（波形 + 频谱 + 拍点 + 分段）。
8. **`.vtt` 不再是门槛。** 有 `.vtt` 时用它，但要与音频交叉校验；没有时现场转写；转写置信度低、或剧本与音频不一致时，标 `uncertain` 并问人，而不是拿剧本当事实。
9. **与视频的关系要显式建模**：每个镜头带音频画像（有无语音/音乐/环境声）、拍点与切点的距离、语音是否在画面内、音乐 drop 是否落在切点上。这些是“音频拆解与视频相关”的具体产出。
10. **小闭环实测已完成**：17 段素材上的 L0–L5 结果、达标情况与失败样例见 [RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)；中文 CER、词级时间戳、边界、拍点与音画关系分别给出了实测值或“不可测”的原因。

## 1. 问题与现状

### 1.1 用户看到的失败

- 没有 `.vtt` 时，Agent 会去找剧本、字幕文件或项目里的文字稿；找不到就根据文件名、目录名和常识“推断”音频内容。
- 剧本可能比素材旧：改过台词、删过段落、换过配音，剧本仍写着原来的内容。
- `.vtt` 只覆盖语音，不覆盖音乐、环境声、拍点、音量变化和声音事件；有字幕也不等于“听懂”。
- Agent 无法判断“这句话是不是画面里的人在说”“音乐是不是在切点上 drop”“这段静音是不是有意的停顿”。
- 于是出现两类错误：把参考片的音频当素材；或者把整条原声静音，只留 BGM。

### 1.2 代码现状

| 模块 | 现在能做什么 | 与“音频拆解”的差距 |
| --- | --- | --- |
| `packages/openfilm/src/inspect.mjs` | L0 探测：时长、编码、音轨、响度、角色推断 | 只有文件级事实，没有时间线 |
| `packages/openfilm/src/manifest.mjs` | `.film/assets.json`：素材清单、角色、coverage | 没有音频分段、转写、拍点 |
| `packages/openfilm/src/look.mjs` | 抽帧、联系表、整片 LUFS / true peak、部分警告 | 音频只有整片响度，没有分段 |
| `packages/openfilm/src/look-json.mjs` | `look --json`，已有 `music-not-analyzed` 等警告码 | 警告是规则判断，没有音频分析结果可读 |
| `packages/openfilm/src/loudness.mjs` | EBU R128 集成响度、true peak、限幅 | 没有短期响度曲线、静音段、语音段 |
| `packages/openfilm/src/local-asr.mjs` | transformers.js WASM Whisper，词级时间戳，30 s 分块 | 只能整文件；没有区间转写、说话人、语言置信度 |
| `packages/openfilm/studio/server/get.mjs` | `get asr --src` 生成同名 `.vtt`，已存在且未过期就跳过 | 没有 `--range`；没有和音频事实合并 |
| `packages/openfilm/studio/server/clip-tools.mjs` | ffmpeg scene score 取镜头切点 | 只有画面切点，没有音频侧证据 |
| `packages/openfilm/src/color/*`、`video-lut.mjs` | 调色、LUT、ACEScct | 与音频无关，但同属“参考片拆解” |

结论：仓库已经有“看”的地基（L0、镜头切点、联系表）和“说”的地基（ASR），缺的是**按时间组织的音频事实**，以及**音画关系**。

### 1.3 为什么“读剧本”不可靠

1. **时间不对齐**：剧本按场次写，素材按源时间走；没有词级时间戳就无法把台词落到时间线。
2. **内容可能过时**：改词、补录、删段后，剧本不会自动更新。
3. **只覆盖语音**：音乐、环境声、音效、静音、拍点都不在剧本里。
4. **没有说话人**：双人访谈、画外音、多人对话无法区分。
5. **没有置信度**：读到一个词就当真，无法表达“这里听不清”。

所以正确做法不是“禁止读剧本”，而是把剧本降级为**候选文本**：与 ASR 对齐，一致的部分标 `script+asr`，不一致的部分标 `conflict`，听不清的部分标 `uncertain`，再由 Agent 决定是否问人。

## 2. 音频能被拆成什么：六层

| 层 | 回答的问题 | 产出 | 主要方法 | 可靠性 | 失败模式 |
| --- | --- | --- | --- | --- | --- |
| L0 物理量 | 多长、多响、有没有音轨、什么编码？ | 时长、采样率、声道、集成 LUFS、true peak、短期响度曲线 | `ffprobe`、`ffmpeg ebur128`、`astats` | 高 | 静音文件、削波、响度标准不同 |
| L1 时间分段 | 哪些段是人声、音乐、环境声、静音、混合？ | `speech` / `music` / `ambient` / `silence` / `mixed` 区间 | Silero VAD、能量/频谱规则、Demucs 分离、可选分类器 | 中高 | 音乐里有人声、说话时有 BGM、噪声被当人声 |
| L2 语音语义 | 谁在说、说了什么、什么语言、什么情绪？ | 词级转写、语言、说话人、情绪、AI 声明 | Whisper / SenseVoice / FunASR、pyannote、关键词规则 | 中高（干净语音）/ 中低（噪声、重叠） | 中文 CER、专有名词、方言、重叠说话 |
| L3 音乐结构 | BPM、拍点、小节、段落、drop、调性、情绪、乐器？ | BPM、beats、downbeats、段落、能量曲线、标签 | Beat This!、All-In-One、librosa、CLAP、专用标签器 | 拍点较高；结构/情绪中低 | 自由速度、渐强、短片段、版权音乐 |
| L4 声音事件 | 有什么非语音声音？ | AudioSet 类别、时间区间、置信度、caption | YAMNet、PANNs、CLAP、LALM | 中 | 事件重叠、音乐被拆成乐器、caption 幻觉 |
| L5 音画关系 | 声音和画面怎么对应？ | 每镜头音频画像、拍点-切点距离、画内/画外语音、diegetic 线索、同步 | 镜头切点 + L1/L3/L4、主动说话人检测（可选）、SyncNet（可选） | 低到中 | 画外音、配音、拟音、音乐盖过对白 |

**设计含义**：L0–L1 必须确定性、可复算；L2–L4 允许模型参与但必须带置信度；L5 只在有足够证据时给结论，否则标 `unknown`。

## 3. 工具与模型调研

### 3.1 确定性 / 轻量工具

| 工具 | 做什么 | 许可 | 运行方式 | 关键限制 | 建议用途 |
| --- | --- | --- | --- | --- | --- |
| `ffmpeg ebur128` / `silencedetect` / `astats` | 集成/短期响度、true peak、静音段、样本统计 | 沿用现有 ffmpeg 构建 | 本地 CLI | 阈值需按素材调；静音不等于无人声 | L0、L1 的基线 |
| Silero VAD | 人声活动检测 | MIT | ONNX / PyTorch；模型约 2 MB | 8/16 kHz；官方不保证“音乐 vs 人声”分类 | L1 人声段 |
| librosa | 特征、节拍、频谱、能量 | ISC | Python | 不是实时；BPM 对复杂音乐不稳 | 分析与可视化 |
| Beat This! | 拍点、downbeat | MIT | PyTorch 2.0+；主模型约 78 MB，小模型约 8.1 MB | 页面未提供 ONNX 导出；需 Python | L3 拍点/小节 |
| All-In-One | 音乐结构分段（intro/verse/chorus/bridge/outro 等） | MIT | PyTorch + NATTEN + madmom + Demucs；Windows 需从源码构建 NATTEN | 依赖重；10 首歌 33 分钟在 RTX 4090 上约 73 秒 | L3 音乐段落（可选服务） |
| Demucs | 人声/鼓/贝斯/其他四轨分离 | MIT | PyTorch；CPU 约 1.5× 时长；GPU 约 3–7 GB | 仓库 2025-01 已归档；分离不是完美 | L1/L2 辅助：人声与伴奏能量 |
| YAMNet | AudioSet 521 类声音事件 | TensorFlow Models 仓库 Apache-2.0 | TensorFlow / TFLite / 可转 ONNX | 521 类，960 ms 帧；页面未给音乐/事件对比 | L4 事件标签 |
| PANNs | AudioSet 527 类音频 tagging / SED | MIT | PyTorch；Cnn14 0.431 mAP | 模型较大；SED 需专用变体 | L4 事件标签（备选） |
| CLAP | 音频-文本联合嵌入，零样本分类/检索 | Apache-2.0 | PyTorch / HF | 零样本标签质量依赖提示词与领域 | L3/L4 标签、相似音乐检索 |
| pyannote-audio | 说话人 diarization | 代码 MIT；`community-1` 模型需接受条款 | PyTorch；Hugging Face token | 模型 gated；DER 在 AMI 17.0、CALLHOME 26.7、DIHARD3 20.2、VoxConverse 11.2 | L2 说话人分段 |
| WhisperX | 词级对齐 + diarization | BSD-2 | PyTorch；faster-whisper；GPU 约 70× 实时（large-v2） | 对齐模型按语言；字典外字符可能没有时间 | L2 词级时间戳（可选） |
| SenseVoice / FunASR | 中文/粤语/英日韩 ASR、语言识别、情绪、音频事件 | 代码 MIT；官方权重按 FunASR Model Open Source License | Python / ONNX；非自回归 | 单次 ≤30 s；事件检测弱于专用 AED；权重许可需逐条遵守 | L2 中文快速转写（候选） |
| 本地 Whisper（现有） | 多语言 ASR，词级时间戳 | MIT | transformers.js + onnxruntime-web | 30 s 分块；中文质量待实测；无说话人 | L2 现有基线 |

### 3.2 云端 / 大型音频语言模型

| 模型 | 能做什么 | 时间戳 | 许可 / 成本 | 关键限制 |
| --- | --- | --- | --- | --- |
| Gemini API 音频 | 描述、摘要、问答、转写/翻译、说话人标签、情绪、非语音声音 | 通过提示词返回分段；需要结构化输出并校验 | 按量计费；32 tokens/秒音频（1 分钟 1920 tokens） | 音频降为 16 kbps、单声道；>20 MB 需 Files API；最长 9.5 小时 |
| Qwen3-Omni | 多语言 ASR、音频描述、音乐/环境声分析、语音对话 | README 未记录时间戳/对齐能力 | Apache-2.0；30B-A3B MoE | BF16 15 秒视频约 78.85 GB，120 秒约 144.81 GB；vLLM 只支持 thinker |
| Audio Flamingo 3 | 声音/音乐/语音理解与推理，最长 10 分钟 | 页面未记录 | 代码 MIT；**权重非商用**（NVIDIA OneWay License），基于 Qwen-2.5 研究许可 | 7B；无运行时/显存数据；商用需替换权重 |
| Audio Flamingo Next（AF-Next） | 在 AF3 基础上补时间戳定位、最长 30 分钟 | **支持 timestamp-grounded temporal audio reasoning**（论文摘要） | 需核对发布许可 | 2026-04 论文；三档规模；尚未成为稳定依赖 |
| SenseVoiceSmall | ASR + 情绪 + 事件，非 LALM | FunASR 管道可给词级时间 | 见上 | 不是通用音频问答模型 |

**判断**：如果产品要“用户可选开启云端增强”，Gemini 是目前最完整的选择（时间戳、说话人、非语音、长音频），但必须显式告知上传内容和费用；本地则优先 Whisper + 轻量分类器，不把 30B 级 LALM 作为默认依赖。

### 3.3 基准与证据

| 基准 / 论文 | 测什么 | 关键数字 | 对设计的含义 |
| --- | --- | --- | --- |
| MMAU（arXiv 2410.19168） | 语音、环境声、音乐的理解与推理，10,000 段、27 项技能 | Gemini Pro 1.5 52.97%；Qwen2-Audio 52.50% | 音频理解整体仍远未饱和 |
| MMAU-Pro（arXiv 2508.13992） | 更长的音频、空间、多音频、多跳，5,305 题、49 项技能 | Gemini 2.5 Flash 59.2%；Audio Flamingo 3 51.7% | 云端领先，但仍有约四成错误 |
| MUSE（arXiv 2510.19055） | 音乐感知与关系推理，10 项任务，对比 200 人基线 | AF3 与 Qwen 在多项任务接近随机；CoT 不稳定甚至有害 | 音乐结构/情绪不能只靠 LALM |
| BRACE（arXiv 2512.10403） | 音频 caption 质量与幻觉 | 最佳 CLAP 70.01 F1；最佳 LALM 63.19 | caption 必须做事实校验，不能直接当事实 |
| AudioCapBench（arXiv 2602.23649） | 声音/音乐/语音 caption，1,000 样本、13 模型 | Gemini 领先；OpenAI 模型幻觉率较低 | 选型要同时看准确率和幻觉率 |
| TAC（arXiv 2602.15766） | 带时间戳的音频 caption | 针对时间不一致和幻觉；TAC-V 扩展到音画 | 时间戳 caption 是可行方向，但仍是研究阶段 |
| Audio-Mind（arXiv 2605.28480） | 可审计的 agentic 音频理解 | 80.4% MMAR；82.8% MSU-Bench；输出工具证据与不确定性 | 与本文“工具证据 + 可审计”方向一致 |
| Think2Listen（arXiv 2611.21083） | 音频 agent 主动取证、比较假设 | 比同类音频 agent 高 5.08–17.67% | 多轮取证优于一次性描述 |
| SpeechAgent-R（arXiv 2608.01881） | LALM 调用外部技能/工具 | HIU-Bench 84.17 分布内 / 70.94 分布外 | 工具调用是提升方向，但仍需评测 |
| VEBench（arXiv 2605.03276） | 视频编辑知识与时间定位，3.9K 视频、257 小时 | 模型与人类编辑认知差距显著 | 视频侧同样不能假设“模型天然会拆” |
| CineTechBench（arXiv 2505.15145） | 镜头规模、角度、构图、运镜、灯光、色彩、焦距 | 7 个摄影维度，600 图 + 120 片段 | 机械化结构需要专门的评测维度 |

### 3.4 关键判断

1. **音频 LLM 是“描述器”，不是“测量仪”。** 它们擅长给候选标签和自然语言描述，不擅长给出可信的秒级边界和精确拍点。
2. **时间戳必须来自专用模型或强制对齐。** Whisper 原生时间戳是话语级；WhisperX/SenseVoice/FunASR 才有词级；LALM 的分段时间戳要校验。
3. **音乐结构用专用工具。** BPM/拍点用 Beat This!；段落用 All-In-One 或能量突变；情绪/乐器用 CLAP/专用标签器；LALM 只做补充。
4. **说话人分离是可选层。** pyannote 的模型是 gated 的，打包和首次使用都要处理许可；如果只做单人 Vlog，可以先跳过。
5. **许可要前置。** AF3 权重非商用；pyannote 模型 gated；All-In-One 依赖 NATTEN/madmom；Demucs 已归档；Essentia 等 AGPL 工具要谨慎。默认交付必须能在 MIT/Apache/BSD 范围内跑通。
6. **幻觉要可度量。** caption/描述带 `confidence` 和 `verified`，评测集里单列“事实错误率”和“时间错误率”，不能只看 BLEU/CLAPScore。

## 4. Audio Map 设计

### 4.1 文件与缓存

```text
<project>/.film/cache/analysis/<media-fingerprint>/audio-map.json
<project>/.film/cache/analysis/<media-fingerprint>/audio-contact.png
```

- 指纹用现有 `packages/openfilm/src/media-fingerprint.mjs`；素材字节变化则整份失效。
- `audio-map.json` 带 `version`、`source`（路径、sha256、时长、采样率）、`generatedAt`、`provenance[]`。
- 只读缓存；不写进 `film.html`；删除缓存即可回滚。
- 每个事实带 `method`（工具/模型 id + 版本）和 `confidence`（0–1 或 `high/medium/low`）。

### 4.2 JSON 形状（草案）

```jsonc
{
  "version": 1,
  "source": {
    "path": "assets/footage/a1.mp4",
    "sha256": "...",
    "duration": 731.136,
    "sampleRate": 48000,
    "channels": 2
  },
  "timebase": "source-seconds",
  "loudness": {
    "integrated": -14.2,
    "truePeak": -1.1,
    "shortTerm": [{ "t": 0.0, "lufs": -22.0 }, { "t": 0.1, "lufs": -21.4 }]
  },
  "segments": [
    {
      "start": 0.0,
      "end": 4.2,
      "kind": "speech",
      "confidence": 0.93,
      "methods": ["silero-vad", "whisper-large-v3-turbo"],
      "speech": {
        "text": "今天我们来聊一聊……",
        "language": "zh",
        "words": [{ "t": 0.12, "end": 0.34, "text": "今天" }],
        "speaker": "S1",
        "emotion": "neutral"
      }
    },
    {
      "start": 4.2,
      "end": 18.0,
      "kind": "music",
      "confidence": 0.81,
      "methods": ["demucs", "beat-this"],
      "music": {
        "bpm": 120.0,
        "beats": [4.2, 4.7, 5.2],
        "downbeats": [4.2, 6.2, 8.2],
        "structure": [{ "start": 4.2, "end": 18.0, "label": "verse", "confidence": 0.55 }],
        "tags": [{ "label": "calm", "score": 0.72 }]
      }
    }
  ],
  "events": [
    { "start": 12.4, "end": 15.8, "label": "Speech", "score": 0.88, "method": "yamnet" },
    { "start": 20.0, "end": 20.4, "label": "Door", "score": 0.41, "method": "panns" }
  ],
  "speech": {
    "hasSpeech": true,
    "language": "zh",
    "speakers": [{ "id": "S1", "start": 0.0, "end": 4.2, "confidence": 0.8 }],
    "disclosure": [{ "start": 12.4, "end": 15.8, "text": "本音频由AI生成", "confidence": 0.9 }]
  },
  "music": {
    "hasMusic": true,
    "bpm": 120.0,
    "beats": [4.2, 4.7, 5.2],
    "downbeats": [4.2, 6.2, 8.2],
    "structure": [{ "start": 4.2, "end": 18.0, "label": "verse", "confidence": 0.55 }],
    "tags": [{ "label": "calm", "score": 0.72 }]
  },
  "provenance": [
    { "method": "ffmpeg-ebur128", "version": "6.x", "at": "2026-11-23T10:00:00Z" },
    { "method": "whisper-large-v3-turbo", "version": "transformers.js-4.3.2", "at": "..." }
  ],
  "gaps": [
    { "start": 30.0, "end": 31.2, "reason": "low-confidence-speech", "confidence": 0.31 }
  ]
}
```

字段原则：

- `kind` 是互斥的主分类；混合段用 `mixed`，并在子字段里说明成分。
- `confidence` 不是装饰：低于阈值的事实不进 Agent 的“确定事实”，只进“候选”。
- `methods` 记录是谁产出的；同一事实多方法一致时可提高置信度。
- `gaps` 记录“分析失败/听不清/不确定”的区间，避免 Agent 把空白当静音。
- 不上时间线的素材也有 Audio Map；它属于缓存，不属于项目文档。

### 4.3 文本渲染与 token 预算

Agent 默认不读整份 JSON，而是读一段紧凑文本：

```text
a1.mp4  12:11  -14.2 LUFS  true peak -1.1 dBTP
  00:00–00:04  speech  S1  zh  今天我们来聊一聊……（0.93）
  00:04–00:18  music   120 BPM  verse  calm（0.81）
  00:18–00:20  silence
  00:20–00:20.4 sfx    Door（0.41，低置信）
  00:30–00:31  ?       低置信语音，未采用
```

- 一行一段，默认每个素材最多 20 行；超出时给“还有 N 段，用更小区间再看”。
- 需要细节时，Agent 调区间查询，而不是把整份转写塞进上下文。
- 所有行带时间范围；没有时间范围的事实不进入这个视图。

### 4.4 查询接口

```sh
openfilm audio map <src> --json
openfilm audio ask <src> --range 12.4-15.8 --json
openfilm audio events <src> --range 0-60 --min-score 0.5 --json
openfilm audio beats <src> --range 0-60 --json
```

`audio ask` 不调用 LLM，只返回该区间的事实拼接；如果区间没有分析结果，返回 `not-analyzed`，不猜。

### 4.5 音频联络表（给视觉模型）

对没有音频输入的 Agent，除了文本，还可以给一张图：

- 波形 + mel 频谱；
- 分段色块（speech/music/ambient/silence）；
- 拍点/小节线；
- 事件标记；
- 时间刻度。

视觉模型可以“看”这张图回答“哪里能量突变”“拍点和切点是否对齐”，比读 JSON 更直观。图由确定性工具生成，不依赖 LALM。

### 4.6 “不猜”规则

1. 没有 Audio Map 时，`look --json` 报 `audio-not-analyzed`，Agent 不得声称“卡点”“有 BGM”“没人说话”。
2. `.vtt` 比素材旧时，报 `transcript-stale`；Agent 要么重跑 ASR，要么标 `uncertain`。
3. 低置信语音不进入“确定事实”，只进入“候选”；Agent 引用时必须带 `confidence`。
4. 没有拍点时，不得使用“卡点/踩点/对拍”这类词；现有 `music-not-analyzed` 警告继续生效。
5. 没有主动说话人检测时，不得声称“画面里的人在说”；只能说“检测到语音，画内/画外未知”。

## 5. 与视频相关的拆解

音频拆解不是孤立的；它要回答的是“这段画面里的声音是什么、和画面怎么对齐”。

| Agent 问题 | 需要的层 | 方法 | 可靠性 | 没有证据时怎么说 |
| --- | --- | --- | --- | --- |
| 这段有没有人说话？ | L1/L2 | VAD + ASR | 高 | `unknown` |
| 谁在说？有几个人？ | L2 | 说话人分离 / ASR 分段 | 中 | `unknown` 或“检测到 1 段语音，说话人未分离” |
| 说话的人是否在画面里？ | L5 | 主动说话人检测（可选） | 低到中 | “语音在，画内/画外未知” |
| 音乐什么时候 drop？ | L3 | Beat This! + 能量曲线 + 结构 | 中 | “未分析音乐结构” |
| 剪辑是否卡在拍点上？ | L3/L5 | 切点 vs 最近拍点距离 | 中高（有拍点时） | “没有拍点，不能判断” |
| 这段环境声是什么？ | L4 | YAMNet/PANNs/CLAP/LALM | 中 | “未识别出稳定事件” |
| 这段是不是静音？ | L0/L1 | `silencedetect` + 响度 | 高 | — |
| 两段音乐是不是同一首？ | L3 | 音频指纹 / CLAP 相似度 | 中 | “未做音乐指纹” |
| 有没有 AI 生成声明？ | L2 | ASR + 关键词 | 中高 | “转写里未发现” |
| 开头 3 秒的音频 hook 是什么？ | L1–L4 | 分段 + 事件 + 响度 + 转写 | 中 | “只有音频事实，hook 判断需人工/规则” |

### 5.1 节拍与剪辑对齐

对每个画面切点 `c`，找最近的拍点 `b`：

```text
offset = min_i |c - b_i|
aligned = offset <= tolerance
```

- 建议容差：±80 ms 为“强对齐”，±150 ms 为“弱对齐”，超过则“未对齐”。
- 统计：对齐切点占比、平均偏移、按段落分布。
- 只有在拍点存在且置信度足够时才输出；否则报 `beats-not-analyzed`。

### 5.2 语音与画面

- 主动说话人检测（ASD）可以把“语音段”与“画面人脸”关联，但模型和许可成本另算。
- 没有 ASD 时，Audio Map 只记录“有语音”，不记录“谁在画面里”。
- 画外音、旁白、配音、拟音要用不同标签；不能仅凭“有语音”推断“有人在画面里说话”。

### 5.3 声音角色

- `diegetic`（画面内声源）与 `non-diegetic`（配乐/旁白）是语义判断，不是物理测量。
- 只有在有明确证据（如画面中乐器、人物口型、环境声连续性）时才标注；否则标 `unknown`。
- 这条规则用于防止 Agent 把 BGM 当成“现场音乐”，或把旁白当成“人物对白”。

## 6. 粒度探针：LLM 到底能拆到什么程度

### 6.1 实验设计

**语料**（仓库外素材目录，脚本与期望结果入库）：

| 案例 | 时长 | 主要考察 |
| --- | --- | --- |
| 中文口播 + BGM | 3–5 分钟 | 中文 CER、词级时间、语音/音乐边界 |
| 混剪长素材 | 731 秒（R-503 案例） | 原声取舍、事件、音乐段落 |
| 双人访谈 | 3–5 分钟 | 说话人分离、重叠语音 |
| Vlog 环境声 | 2–3 分钟 | 环境声、事件、画内外 |
| 30 秒广告 | 30 秒 | hook、节奏、音乐 drop |
| 纯音乐 | 2–3 分钟 | BPM、拍点、结构 |
| 无声视频 | 1 分钟 | 静音识别、无音轨 |
| AI 声明音频 | 30 秒 | 声明检测 |
| 方言/噪声 | 1–2 分钟 | 低置信、失败恢复 |
| 同一音乐两个片段 | 各 30 秒 | 音乐指纹/相似度 |

**标注**：人工标分段边界（±0.1 s）、kind、转写、说话人、拍点、结构边界、事件、画内外、hook 判断。至少两人标注 10% 做一致性检查。

**四种条件**（同一批问题）：

- A：只给剧本/`.vtt`（现状基线）。
- B：只给 Audio Map 文本。
- C：只给原始音频给 LALM（Gemini / Qwen3-Omni / AF3 中可选）。
- D：Audio Map + 区间查询 +（可选）LALM 描述。

**问题集**：事实型（有没有人说话、何时静音、BPM 多少）、定位型（drop 在哪、谁在 12–16 秒说话）、关系型（切点是否在拍点上、语音是否画内）、判断型（开头 hook 是什么、音乐情绪）。

### 6.2 指标

| 指标 | 定义 | 用途 |
| --- | --- | --- |
| 分段边界 F1 | 容差 ±0.3 s 内匹配 | L1 可靠性 |
| kind 准确率 | speech/music/ambient/silence/mixed | L1 可靠性 |
| 中文 CER | 字符错误率 | L2 转写质量 |
| 词级时间漂移 | 与人工词边界差 | L2 时间戳 |
| 说话人 DER | diarization error rate | L2 说话人 |
| BPM 误差 | 与标注 BPM 差 | L3 |
| 拍点 F1 | 容差 ±50 ms / ±100 ms | L3 |
| 结构边界 F1 | 容差 ±1 s | L3 |
| 事件 top-3 | 命中率 / mAP | L4 |
| caption 事实精度 | 人工判定“说对了没” | L4/LALM |
| 问答准确率 | 按问题类型 | A/B/C/D 对比 |
| 幻觉率 | 无依据断言占比 | A/B/C/D 对比 |
| 延迟/成本 | 秒/分钟、tokens/分钟 | 产品可行性 |

### 6.3 预期与判读

- **L1 kind**：有 VAD + 能量规则时，语音/静音边界应较稳；音乐/环境声边界更容易错。
- **L2 转写**：干净中文口播 CER 可能可接受；噪声、方言、重叠说话会显著下降。必须以本机实测为准。
- **L3 拍点**：Beat This! 在流行乐上应较稳；自由速度、古典、渐强段落会下降。BPM 不是拍点，不能互相替代。
- **L3 结构/情绪**：All-In-One 的段落标签是“候选”，不是事实；LALM 的音乐判断接近随机时不能采用。
- **L5 画内外**：没有 ASD 时应保持 `unknown`；这是最容易被模型“编”出来的一层。
- **表示对比**：预期 D > B > C > A（在时间定位和幻觉率上）；如果 C 在整体描述上更好但时间定位差，说明 LALM 适合做“描述器”而不是“测量仪”。

### 6.4 验收阈值（草案，实测后校准）

| 项 | 草案阈值 | 说明 |
| --- | --- | --- |
| 语音/静音边界 F1 | ≥ 0.90 @ ±0.3 s | 干净素材 |
| 语音/音乐边界 F1 | ≥ 0.80 @ ±0.3 s | 有 BGM 的口播 |
| 中文 CER | ≤ 10% 干净；≤ 25% 噪声 | 以人工转写为准 |
| 词级时间漂移 | 中位数 ≤ 100 ms | 与人工词边界比 |
| 拍点 F1 | ≥ 0.80 @ ±50 ms | 流行乐 |
| BPM 误差 | ≤ 1 BPM | 稳定节拍 |
| 事件 top-3 | ≥ 0.70 | 常见事件 |
| 问答准确率 | D 比 A 高 ≥ 25 个百分点 | 时间定位题 |
| 幻觉率 | D ≤ 10% | 无依据断言 |

### 6.5 失败判读

- 如果 B 明显好于 C，说明“结构化事实”比“模型听”更可靠，应继续加确定性工具。
- 如果 C 的时间定位很差但描述很好，把 LALM 限制在“整段描述/标签”，不用于边界。
- 如果中文 CER 不达标，先换 large-v3-turbo 或 SenseVoice/FunASR，再考虑云端。
- 如果音乐结构始终不稳，先把“拍点”做稳，把“段落/drop”标为 `estimated`，不要让 Agent 承诺“卡点”。

## 7. 风险与开放问题

| 问题 | 影响 | 需要谁决定 |
| --- | --- | --- |
| 本地 Whisper 中文 CER 是否够用？ | 决定是否引入 SenseVoice/FunASR 或云端 | 实测 |
| 是否允许 Python 侧车（Beat This!、All-In-One、pyannote）？ | 打包体积、Windows 兼容、首次安装 | 产品/工程 |
| 是否接受 gated 模型（pyannote）？ | 首次使用要登录/接受条款 | 产品/法务 |
| AF3 非商用权重能否进入交付？ | 许可风险 | 法务 |
| 云端上传音频/视频的告知与计费 | 隐私、成本 | 产品 |
| 音乐结构标签的置信度如何校准？ | Agent 可能过度承诺 | 算法 |
| 画内/画外要不要做 ASD？ | 成本和收益 | 产品 |
| Audio Map 的 token 预算与查询粒度 | 上下文是否爆 | 工程 |
| 缓存失效与增量重算 | 大素材分析成本 | 工程 |
| 多说话人重叠、方言、强噪声 | 转写和 diarization 质量 | 实测 |
| 音频指纹/同一音乐检测的许可 | 版权识别边界 | 法务 |

## 8. 实测计划（RES-003 已执行）

> 执行结果、参数与失败样例见 [RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)。本次已完成 P0（L0/L1/L2）与 P1 的 librosa 基线、L5 初测；未做 LALM、说话人分离、Beat This!/All-In-One。本节保留原始计划，便于对照哪些做了、哪些没做。

### P0：最小闭环（先回答“本地 Whisper 行不行”）

1. 在 设置 → 服务 → 本地服务 下载 `whisper-large-v3-turbo`（或先用 `whisper-small`）。
2. 对 `未命名` 测试项目的真实音频跑 `get asr --src`，记录：
   - 中文 CER（人工转写对照）；
   - 词级时间漂移；
   - 处理耗时/内存；
   - 失败样本（方言、噪声、重叠）。
3. 用 `ffmpeg ebur128` + `silencedetect` 生成短期响度/静音段，和 ASR 段对齐，得到 Audio Map v0（只含 L0/L1/L2）。
4. 人工标注 10 段素材，跑条件 A/B，先比较“剧本 vs Audio Map”的问答准确率。

**退出条件**：能回答“有没有人说话、何时静音、说了什么、哪段是音乐”四类问题，且错误可解释。

### P1：音乐与事件

1. 引入 Beat This!（Python 侧车或 ONNX 导出，二选一）测 BPM/拍点。
2. 引入 YAMNet 或 PANNs 做事件标签；先只保留高置信 top-3。
3. 可选：Demucs 分离人声/伴奏，改善“说话时有 BGM”的分段。
4. 把拍点、事件、音乐段落写进 Audio Map，增加 `estimated` 标记。

**退出条件**：拍点 F1、BPM 误差达到草案阈值；事件标签有人工抽检。

### P2：LALM 与音画关系

1. 可选接入 Gemini 音频（用户开启、告知上传、计费确认），用结构化输出返回分段/说话人/情绪，和本地结果交叉校验。
2. 生成音频联络表（波形 + mel + 分段 + 拍点），给视觉模型看。
3. 做切点-拍点对齐、每镜头音频画像；画内/画外先标 `unknown`，除非引入 ASD。
4. 把 Audio Map 接入 `look --json`、`get asr --range`、Agent skill，跑完整评测集。

**退出条件**：D 条件在时间定位题上显著优于 A；幻觉率可接受；Agent 不再在没有证据时声称“卡点/有人在画面里说话”。

## 9. 来源

- SenseVoice：https://github.com/FunAudioLLM/SenseVoice
- WhisperX：https://github.com/m-bain/whisperX
- OpenAI Whisper（MIT）：https://github.com/openai/whisper
- Silero VAD：https://github.com/snakers4/silero-vad
- Beat This!：https://github.com/CPJKU/beat_this
- All-In-One：https://github.com/mir-aidj/all-in-one
- pyannote-audio：https://github.com/pyannote/pyannote-audio
- Demucs：https://github.com/facebookresearch/demucs
- YAMNet：https://github.com/tensorflow/models/tree/master/research/audioset/yamnet
- PANNs：https://github.com/qiuqiangkong/audioset_tagging_cnn
- CLAP：https://huggingface.co/laion/clap-htsat-unfused
- librosa（ISC）：https://github.com/librosa/librosa
- Qwen3-Omni：https://github.com/QwenLM/Qwen3-Omni
- Audio Flamingo 3：https://github.com/NVIDIA/audio-flamingo；论文 https://arxiv.org/abs/2507.08128
- AF-Next：https://arxiv.org/abs/2604.10905
- Gemini 音频文档：https://aistudio.google.com/docs/audio
- MMAU：https://arxiv.org/abs/2410.19168
- MMAU-Pro：https://arxiv.org/abs/2508.13992
- MUSE：https://arxiv.org/abs/2510.19055
- BRACE：https://arxiv.org/abs/2512.10403
- AudioCapBench：https://arxiv.org/abs/2602.23649
- TAC：https://arxiv.org/abs/2602.15766
- Audio-Mind：https://arxiv.org/abs/2605.28480
- Think2Listen：https://arxiv.org/abs/2611.21083
- SpeechAgent-R：https://arxiv.org/abs/2608.01881
- VEBench：https://arxiv.org/abs/2605.03276
- CineTechBench：https://arxiv.org/abs/2505.15145
- PySceneDetect：https://github.com/Breakthrough/PySceneDetect
- TransNetV2：https://github.com/soCzech/TransNetV2

## 10. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-23 | 初稿 | 回应“音频对 LLM 是黑盒；没有 .vtt 只能读剧本或瞎猜”，为下一轮音频拆解提供选型与实测计划 |
