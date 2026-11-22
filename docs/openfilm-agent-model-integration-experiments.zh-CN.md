# 需要额外接入模型的 Agent 能力：差分实验清单与接入判断

> 状态：调研 / 实验计划（不锁定实现）
> 日期：2026-11-20
> 依据：`docs/openfilm-agent-ooda-r.zh-CN.html`、`docs/openfilm-capability-boundary-analysis.zh-CN.md`、`docs/design/clip-perception.zh-CN.md`（R-503）、`docs/openfilm-agent-editing-atomic-model.zh-CN.md` §11，以及 `packages/openfilm` 当前源码
> 标记：**[代码]** 有文件或行号；**[实测]** 已跑过的命令；**[推断]** 未实测；**[需核对]** 依赖外部文档、许可或服务字段
> 一句话：**这份文档只回答“哪些能力必须再接一个模型、接什么、接上以后能测到什么程度”，不代替 R-503 的 manifest / role / coverage 设计。**

## 0. 先回答三个问题

### 0.1 “0.5 s 网格标对白 / 音乐 / 音效 / 静音”要不要接音频识别模型？

要，但不是“一个模型直接吐出四个标签”。这条需求应拆成五个子能力：

| 子能力 | 要不要新模型 | 现在源码能不能做 | 说明 |
| --- | --- | --- | --- |
| 每 0.5 s 的响度 | 不要 | 能，但产品没暴露 | `ffmpeg` 的 `ebur128` / `astats` 或解码 PCM 自己算 RMS / LUFS-M；现有 `loudness.mjs` 只算整段 integrated LUFS [代码] |
| 静音区间 | 不要 | 能，但产品没暴露 | `ffmpeg silencedetect` 或 0.5 s RMS 阈值；不需要模型 |
| 对白 / 语音区间 | 不要新模型，接 VAD 更稳 | 部分能 | 本地 Whisper / Scribe 有词级时间戳，可由词间停顿反推语音区间；部分云 ASR 只有行级 [代码]；加 Silero VAD 会更稳 |
| 音乐 / 音效 / 爆炸 / 告警 / 笑声 | **要** | 不能 | 需要 AudioSet 类音频 tagging 模型，或云端音频事件服务 |
| “本音频由 AI 生成”类声明 | 不要新模型 | 能，但产品没做检查 | 现有 ASR 转写 + 文本匹配 + 容器元数据即可；**“检测声明”不等于“检测音频是不是 AI 生成”** |

所以准确说法是：

- **0.5 s 是输出网格，不是模型原生粒度。** YAMNet 的原生 hop 约 0.48 s，PANNs 常见 1 s，云端事件服务时间戳更粗或更细；都要重采样 / 聚合到 0.5 s。
- **四类不是互斥的。** 真实素材常常“对白 + 音乐 + 音效”同时存在。建议输出“主类 + 多标签 + 置信度”，不要强行只留一个标签。
- **事件要单独打点，不要被 0.5 s 网格吃掉。** 爆炸、枪声、告警的起音可能只有几十毫秒；事件检测用更细的 hop（50–100 ms），再映射到网格上做摘要。
- **“AI 声明检测”与“AI 音频检测”是两件事。** 前者是找文字/元数据里的声明，现有 ASR 就能做；后者是判断音频是否合成，当前没有可靠、通用、可商用的模型。

### 0.2 有哪些模型可以选？

先给结论，详细对比见 §3.4：

| 需求 | 首选（免费 / 离线） | 备选（云端 / 快速验证） | 不建议作为第一版 |
| --- | --- | --- | --- |
| 语音 / 静音 | Silero VAD（MIT，很小，30 ms 级） | 现有 Whisper / Scribe | 用 Whisper 硬判音乐和静音 |
| 音乐 / 音效 / 事件 tagging | **YAMNet**（Apache-2.0，约 4 MB，AudioSet 521 类，0.48 s hop） | ElevenLabs Scribe 的 audio events；Gemini 音频理解 | 直接用大 VLM 做 0.5 s 精确打标 |
| 更高准确率的音频事件 | PANNs CNN14（MIT，模型较大） | Scribe / 自建服务 | AST / BEATs 直接塞进 Electron 主进程 |
| 零样本自定义标签 / 音频检索 | CLAP（许可需核对权重卡） | Gemini / Qwen-Audio | 用中文 prompt 直接喂 CLAP 期待稳定结果 |
| 音乐拍点 / 重拍 | **Beat This!**（MIT，ONNX 可试） | 自建 Python 服务；All-In-One 段落标签 | Essentia（AGPL，分发前必须过法务） |
| 说话人分离 | pyannote.audio（代码 MIT，模型条款需核对） | Scribe diarization；WhisperX + pyannote | 本地 Whisper 单独做 diarization |
| 画面描述 | 主模型读图；否则云端 VLM | Gemini / GPT / Qwen-VL / OpenRouter | 现有 MediaPipe 视觉栈（它只做分割/人脸，不做描述） |
| 主体 / 主角 | CLIP / SigLIP 嵌入 + 主体库比对 | GroundingDINO / OWLv2 / 云视觉 | 人脸聚类用于空战、动画、产品片 |
| 源分离 / ducking | Demucs / Spleeter（MIT 系） | 自建分离服务 | 只接模型、不改时间线契约 |
| 合成音频检测 | ASVspoof / AASIST 系研究模型 | 商业检测 API（需评估） | 把检测分数当事实、自动删声明 |

### 0.3 “只要接入模型，就马上能测对应功能完成程度吗？”

**不能。** 要分层看（模型 → 工具 → Agent → 成片）：

| 级别 | 测什么 | 接上模型后能否马上测 |
| --- | --- | --- |
| L0 模型质量 | 分类准确率、事件召回、拍点 F1、DER、时间误差 | **能**，只要有标注素材和一个最小推理脚本 |
| L1 工具正确性 | 命令能跑、输出 schema 稳定、时间轴正确、缓存生效、区间查询正确 | **还不能**，要加 verb / CLI / provider / schema / cache |
| L2 Agent 行为 | Agent 会不会调用、会不会引用结果、会不会因此少做整块决策 | **还不能**，要改 skill / system prompt，并设计任务与评分 |
| L3 成片结果 | 选段、切点、混音、交付是否变好 | **还不能**，要有人工评分或可验证的成片检查 |

当前源码的实际状态是：

- **ASR 已通**：`get asr` 有完整 provider 路径，本地 Whisper 有词级时间戳；但只出文字，不出说话人、音乐、事件。[代码：`studio/server/get.mjs:95`、`src/local-asr.mjs:67-74`、`studio/server/providers/local.mjs:21-23`]
- **响度已通**：`loudness.mjs` 能算整段 integrated LUFS / true peak；`look` 能报每条声音一个峰值；但没有 0.5 s 分段响度。[代码：`src/loudness.mjs:44`、`src/look.mjs:248-273`]
- **音频语义没通**：provider 的 `Verb` 是封闭集合，没有 `audio-map`、`beats`、`describe`、`diarize`。[代码：`studio/server/providers/contract.mjs:28`]
- **`get describe` 不存在**：当前 `get` 的 verb 只有 `voice/tts/sfx/music/asr/cutout/image-search/video-search/image/video/web-search/web-fetch/call`；OODA 里的 `get describe` 是建议，不是现状。[代码：`studio/server/get.mjs` 的 `VERBS`]
- **`look --json` 不存在**：当前 `look` 没有 JSON 选项；OODA 里“文本模型走 `look --json`”需要先实现。[代码：`src/look.mjs`、`bin/openfilm.mjs`]
- **拍点 / 段落检测没实现**：源码里没有 Beat This! 或其他 beat 代码；OODA 里是选型建议。[代码搜索无结果]
- **Scribe 事件被显式关掉**：`tag_audio_events` 写死为 `'false'`，也没有解析事件字段。[代码：`studio/server/providers/elevenlabs.mjs:130`]
- **视觉栈不是描述模型**：`vision-analyzer.mjs` 只做人物分割、人脸关键点、抠像、美颜；没有“这个镜头是什么”的语义描述。[代码：`src/vision-analyzer.mjs`、`src/vision-models.mjs`]

因此，**接上模型只等于 L0 可以开跑**。要测“功能完成程度”，至少还要补 L1 的工具面；要测“Agent 是否真的用起来”，还要补 L2 的引导和评测。

## 1. 差分实验怎么设计

这里的“差分实验”指：**同一素材、同一任务、同一主模型，只改变一个能力，比较基线（baseline）与处理组（treatment）的可观测差异。**

### 1.1 四个固定

1. **固定素材**：同一批 fixture，带人工标注或可自动验证的 ground truth。
2. **固定任务**：同一句用户请求、同一 system prompt / skill 版本、同一 temperature。
3. **固定评分**：感知指标（F1、召回、误差）+ 行为指标（调用次数、token、整块决策次数）+ 人工评分。
4. **只改一个变量**：例如“有没有 YAMNet 事件标签”，不要同时换模型和换 skill。

### 1.2 实验阶梯

建议按“增量能力”做阶梯，而不是一次上全套：

| 阶梯 | 能力 | 目的 |
| --- | --- | --- |
| E0 | 0.5 s 响度 + 静音 + ASR 语音区间（零新模型） | 先测“物理量 + 文字”能回答多少问题 |
| E1 | AI 声明检测（ASR + 元数据） | 测“合规声明”是否可见、Agent 是否处理 |
| E2 | YAMNet 音频 tagging（新模型） | 测事件/音乐/音效带来的增量 |
| E3 | Scribe 事件 / diarization（云端） | 测云端质量上限与成本 |
| E4 | Beat This! 拍点 / 重拍（新模型） | 测音乐结构对切点的增量 |
| E5 | `describe` 视觉描述（新模型） | 测主模型看不见时的画面理解 |
| E6 | 主体嵌入 / 主角轨（新模型） | 测“主角是谁、在不在”的增量 |
| E7 | 源分离 + ducking（新模型 + 新契约） | 测混音能力，不是单纯感知 |

### 1.3 建议 fixture

不要一开始标 731 s 全片。先做 2–5 分钟的分层抽样：

| Fixture | 内容 | 标注 |
| --- | --- | --- |
| F1 游戏 / 空战 | 对白、无线电、爆炸、告警、音乐、静音混合 | 0.5 s 主类 + 多标签 + 事件起止 |
| F2 访谈 / 口播 | 干净人声、停顿、轻音乐床 | 语音区间、静音、音乐区间 |
| F3 音乐 | 已知 BPM / 重拍 / drop 的 2–3 首 BGM | 拍点、重拍、段落、hits |
| F4 AI 声明 | TTS 音频，12–16 s 有“本音频由 AI 生成” | 声明区间、文字、元数据 |
| F5 多人对话 | 2–3 人交替说话 | 说话人、词级时间、重叠语音 |
| F6 长片 | 731 s 游戏录像 | 100 个镜头边界、关键帧、主体出现 |

标注建议放在 `docs/experiments/fixtures/` 或 `.dev/fixtures/`，只提交清单与 sha256，不提交版权素材；10% 双人标注，Cohen's kappa ≥ 0.8 才用于验收。

## 2. 需求总表

| 编号 | 需求 / 原子 | 要不要模型 | 当前源码基础 | 接模型后能否马上测 L0 | 端到端还差什么 | 建议优先级 |
| --- | --- | --- | --- | --- | --- | --- |
| M1 | 0.5 s 音频地图（对白/音乐/音效/静音 + 响度） | 音乐/音效要；响度/静音/对白不要 | ASR、响度、波形有；无分段、无事件 | 能 | `audio-map` verb、schema、缓存、`look` 文本/JSON、skill | **P0** |
| M2 | 事件打点（爆炸/告警/笑声） | 要 | 无 | 能 | 同 M1，加事件 schema 与阈值 | **P0** |
| M3 | AI 声明检测 | 不要新模型 | `get asr`、ffprobe 元数据 | 能 | 声明匹配、`look` warning、处置决策记录 | **P0** |
| M4 | 拍点 / 重拍 / 段落 / hits | 要 | 只有整首 BPM 元数据；无拍点代码 | 能 | `beats` verb、缓存、切点吸附、`look --beats` | P1 |
| M5 | 说话人分离 | 要 | ASR 有词级时间；无 speaker | 能 | `diarize` 参数/verb、VTT `<v>`、cues schema | P1 |
| M6 | 画面描述（`describe`） | 要 | 主模型可读图；无 describe verb；视觉栈只做分割/人脸 | 能 | 新 verb、provider、缓存、shot 表、skill | P1 |
| M7 | 镜头表 / 切点 | 可不接模型；想更稳再接 | Studio 有 ffmpeg scene；CLI 无 | 能 | `shots --json`、阈值、失败修复 | P1 |
| M8 | 主体 / 主角轨 | 要 | 有人脸/人物分割；无身份嵌入 | 能 | 嵌入模型、主体库、per-shot 时间线 | P2 |
| M9 | 音频 brief / 视频章节 | 要 | 无 | 能 | 新 verb、长音频/视频上传、成本门 | P2 |
| M10 | 源分离 / ducking | 要 | 只有 `volume` / `muted`；无 stem / duck | 能（分离质量） | `film-doc`、`sound-engine`、render、预览、契约 | P3 |
| M11 | OCR / 屏幕声明 / 水印 | 要 | 无 | 能 | `ocr` verb 或并入 `describe` | P2 |
| M12 | 合成音频检测 | 要，但不可靠 | 无 | 能（仅研究指标） | 不能作为事实；只能 signal + 人工确认 | 暂不做 |

## 3. 重点：0.5 s 音频地图

### 3.1 目标输出

不要给 Agent 1462 行（731 s / 0.5 s）原始网格；**缓存里存全量 JSON，文本视图按区间压缩**。

```jsonc
{
  "src": "assets/a.mp4",
  "duration": 731.136,
  "grid": 0.5,
  "model": { "id": "yamnet", "version": "1.0", "taxonomy": "openfilm-audio-1" },
  "segments": [
    {
      "in": 2.5,
      "out": 3.0,
      "primary": "sfx",
      "tags": ["explosion"],
      "lufsM": -6.8,
      "peakDb": -0.4,
      "scores": { "explosion": 0.91, "speech": 0.02 }
    }
  ],
  "events": [
    { "in": 2.5, "out": 3.0, "label": "explosion", "score": 0.91, "source": "yamnet" }
  ],
  "disclosures": [
    { "in": 12.4, "out": 15.8, "text": "本音频由AI生成", "source": "asr", "confidence": 0.93 }
  ],
  "provenance": { "c2pa": false, "tags": { "comment": "AI generated" } }
}
```

文本视图示例：

```text
♪ a.mp4 731s · 0.5s grid · 1462 cells → 213 ranges
  0.0-2.5   speech+music   -18.1 LUFS-M  peak -3.2
  2.5-3.0   sfx:explosion   -6.8 LUFS-M  peak -0.4  (0.91)
  3.0-7.5   speech          -17.4 LUFS-M  peak -5.1
  7.5-9.0   silence         -inf
  events: explosion 2.5-3.0 (0.91) · alarm 18.0-19.2 (0.77) · laughter 42.0-43.5 (0.83)
  disclosure: 12.4-15.8 "本音频由AI生成" (asr 0.93)
```

Agent 默认读压缩区间；要细节时再按区间取，例如 `openfilm audio-map --src assets/a.mp4 --range 12-18 --json`。全量网格只留在缓存里，不整段塞进上下文。

### 3.2 五段流水线

```text
decode
  → 0.5 s frames (PCM)
  → loudness / RMS / peak per frame            （不需要模型）
  → silence by threshold                        （不需要模型）
  → speech intervals: ASR words + VAD           （Whisper 已存在；VAD 可选）
  → audio tagging: YAMNet / PANNs / Scribe      （需要模型或云服务）
  → taxonomy mapping + smoothing + events       （规则）
  → disclosure / provenance                      （ASR + 元数据，不需要模型）
```

关键设计：

- **响度用 LUFS-M（momentary）或 RMS dBFS，不要用 integrated LUFS。** 0.5 s 段上报 integrated 没有意义；现有 `loudnessOf` 是整段 integrated，不能直接复用为分段值。[代码：`src/loudness.mjs:44`]
- **静音是规则，不是模型。** 用 RMS 阈值 + 最短静音时长（例如 0.3 s）+ 滞后，避免字间停顿被切成静音。
- **对白区间用 ASR 词级时间 + VAD 合并。** 现有 Whisper 输出 `words[]`，可以按词间停顿合并成区间；VAD 用来补 ASR 漏掉的轻声/气声。[代码：`src/local-asr.mjs:67-74`]
- **音乐/音效用多标签模型，再做编辑分类。** 模型输出的是 AudioSet 类分数，不是“对白/音乐/音效/静音”；四类映射是后处理。
- **事件在细粒度检测，网格只做摘要。** 事件 onset 不量化到 0.5 s；切点要用 onset，不要用网格中心。
- **声明检测独立于 tagging。** 即使没有任何音频模型，ASR + 关键词 + 元数据也能做 M3。

### 3.3 四类映射与事件词表

建议不要直接把 AudioSet 527 类丢给 Agent；维护一个约 20 个编辑标签的映射：

| 编辑标签 | AudioSet / 模型类（示例） | 说明 |
| --- | --- | --- |
| `speech` | Speech, Conversation, Narration, Male speech, Female speech, Child speech | 对白、旁白、无线电 |
| `music` | Music, Background music, Pop music, Singing, Musical instrument | 音乐、歌声、配乐 |
| `sfx` | Explosion, Gunshot, Alarm, Siren, Laughter, Applause, Footsteps, Engine, Vehicle, Aircraft, Wind, Rain, Impact, Glass | 音效与环境声 |
| `silence` | 由 RMS / VAD 判定，不依赖 AudioSet | 静音 |
| 事件 | `explosion`, `gunshot`, `alarm`, `siren`, `laughter`, `applause`, `impact`, `glass`, `engine`, `aircraft`, `footsteps` | 单独 `events[]` |

规则：

- 保留 raw top-k 标签与分数，供审计；Agent 只看编辑标签。
- 连续同标签合并；短于 0.2 s 的事件丢弃或降为 `weak`；间隔小于 0.2 s 的同类事件合并。
- 主类按“语音 > 事件 > 音乐 > 静音”或按任务配置的优先级选；同时保留 `tags`。
- 文案说“检测到爆炸声（0.91）”，不要说“这里是爆炸”；概率不是事实。

### 3.4 模型对比

| 模型 / 服务 | 任务 | 许可 | 运行方式 | 时间粒度 | 中文素材 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| **YAMNet** | AudioSet 521 类 tagging | Apache-2.0 | TFLite / ONNX；可离线 | 0.975 s 窗，0.48 s hop | 类别是英文本体，中文靠映射；语音/音乐/事件可用 | **第一版首选**：小、快、粒度接近 0.5 s |
| PANNs CNN14 | AudioSet 527 类 tagging | MIT | PyTorch / ONNX；离线 | 常见 1 s / 10 s | 同上 | 准确率升级；模型较大，Windows WASM 单线程要实测 |
| AST | AudioSet tagging | MIT | PyTorch / ONNX；离线 | 10 s 输入 | 同上 | 太重，不适合第一版 |
| BEATs | AudioSet tagging / 嵌入 | MIT | PyTorch；离线 | 10 s 输入 | 同上 | 强，但部署成本高 |
| CLAP | 零样本分类 / 检索 | 代码 MIT，权重卡需核对 | ONNX / PyTorch；离线 | 约 10 s 窗 | 英文 prompt 更稳 | 适合自定义标签与相似检索，不适合精确 0.5 s |
| Silero VAD | 语音 / 非语音 | MIT | ONNX；离线 | 30 ms 级 | 语言无关 | 对白/静音的最佳补充 |
| Whisper | 语音转写 | MIT | 已集成 | 词级 | 支持中文 | 只做语音，不做事件；不要用它判音乐 |
| **Scribe** | ASR + audio events + diarization | 商业服务 | 云端 | 事件/词级 | 需实测 | **最快云端验证**；当前代码关掉了 events [代码]；事件类别有限，爆炸/告警未必覆盖 [需核对] |
| Gemini 音频 | 音频理解 / 摘要 | 商业服务 | 云端 | 秒级，时间戳粗略 | 支持 | 适合 brief / 章节，不适合精确切点 |
| Qwen2-Audio | 音频理解 | Apache-2.0 | 7B 级，需 GPU / 独立服务 | 秒级 | 中文较好 | 重；适合自建服务，不适合 Electron 内置 |
| All-In-One | 音乐段落标签 | MIT | Python / PyTorch | 段落级 | 语言无关 | 段落增强；需 Python 服务 |
| Beat This! | 拍点 / 重拍 | MIT | ONNX / PyTorch | 拍级（几十 ms） | 语言无关 | 音乐结构首选；需实测项目 BGM |

YAMNet 的 AudioSet 本体包含 `Explosion`、`Alarm`、`Laughter`，正好覆盖需求里的三类事件；但输出是多标签分数，仍要映射、阈值和时间平滑。

> 许可备注：上表是工程初筛，不是法务结论。打包进安装包前，逐个核对**代码许可 + 权重许可 + 训练数据条款**；Essentia 是 AGPL，分发前必须单独评审；部分 HF 权重是 CC-BY-NC，不能商用。

### 3.5 “AI 声明”与“AI 音频检测”要分开

| 问题 | 需要什么 | 现状 | 建议 |
| --- | --- | --- | --- |
| 音频里有没有说“本音频由 AI 生成”？ | ASR + 文本匹配 | `get asr` 已有 | **现在就能做**；加 `look` warning |
| 文件元数据里有没有 AI 声明？ | ffprobe / 容器标签 | `ffprobe` 已有 | 读 `comment`、`description`、`title`、`encoder`、`©too` 等 |
| 画面里有没有“AI 生成”字样？ | OCR | 无 | P2；PaddleOCR / EasyOCR / 云 OCR |
| 这段音频是不是 AI 合成的？ | 合成音频检测模型 | 无 | **不要作为事实**；最多给低置信 signal |
| 有没有 C2PA provenance？ | C2PA 验证器（不是模型） | 无 | 可选；`c2pa-node` / `c2patool` [需核对许可] |

声明匹配词表示例（中英混合，做全半角/空格归一化）：

```text
本音频由AI生成 / 本视频由AI生成 / 由人工智能生成 / AI生成 / 合成语音 /
虚拟主播 / 数字人 / AI voice / AI-generated / generated by AI / synthesized /
deepfake / voice clone
```

处置原则（与 R-503 §1.1 一致）：

1. 识别到声明 → 标 `syntheticContentDisclosure`；
2. **不要自动删除**；它可能是法规或平台要求的标识；
3. 询问人：保留在片头/片尾、移到 credits/描述、替换为有授权的 TTS、还是确认删除；
4. 在 plan / 导出说明里记录决策与理由；
5. `look` 在删除后仍能报告“曾检测到声明，已按用户选择删除”。

> 中国《人工智能生成合成内容标识办法》自 2025-09-01 施行，要求显式/隐式标识；具体适用请法务确认。工程上不要把“检测不到声明”当成“不是 AI 生成”。

### 3.6 为什么“接上模型”还不够

以新增 `audio-map` 为例，完整接入面是：

1. **合约**：`studio/server/providers/contract.mjs` 的 `Verb` 联合类型加 `audio-map`（当前是封闭集合）。[代码：`contract.mjs:28`]
2. **命令**：`studio/server/get.mjs` 的 `VERBS` 加 `audio-map`、`--src`、`--range`、`--grid`、`--json`、`--force`。[代码：`get.mjs:95` 附近是 `asr` 的写法]
3. **CLI / Studio**：`bin/openfilm.mjs` 的帮助与参数解析；`/api/get` 的路径；可能还要 `look` 的只读入口。
4. **provider**：本地 `providers/local.mjs` 的 `ALL` 加 `audio-map`；`src/local-run.mjs` 加 `audio-map` 分支；新推理模块 `src/local-audio.mjs`。
5. **模型清单**：`library/local-models.json` 加模型文件、大小、sha256；下载 / 校验 / 开关复用现有 `local-models.mjs`。
6. **缓存**：`.film/cache/audio/<sha256>.json`；key 含 `model + version + taxonomy + grid + params`；`media-fingerprint.mjs` 可复用。
7. **输出**：`segments[] / events[] / disclosures[]` 的 schema；`receipt` 里给计数和 warning；文本视图按区间压缩。
8. **Agent 引导**：`manual/film/SKILL.md` 与 `SYSTEM_PROMPT.md` 告诉 Agent 什么时候看音频地图、怎么引用区间、整块静音前先看段。
9. **测试**：fixture + 指标 + 回归；没有 fixture 的模型接入只能算 demo。

只做第 4 步（模型能跑）时，你测到的是 **L0 模型质量**；第 1–3、5–7 步做完才是 **L1 工具**；第 8–9 步做完才是 **L2/L3 功能**。

如果只是想先验证“云端音频 tagging 值不值得接”，可以走现有的 `get call`：它能把项目内文件发给人在设置里登记的服务（≤200 MB，600 s 超时，只请求同一主机），不需要改 `Verb` 合约。[代码：`studio/server/custom-services.mjs:32-38`] 但它没有缓存、没有结构化 schema、`look` 也不会读结果；只适合做 L0 模型质量实验，不适合当产品功能。

### 3.7 音频地图的验收指标

| 指标 | 定义 | 建议通过线 |
| --- | --- | --- |
| 四类 macro-F1 | 0.5 s 网格，主类与人工标注比 | ≥ 0.70（第一版） |
| 事件 recall @ ±0.5 s | 爆炸/告警/笑声等，起止容差 0.5 s | ≥ 0.60 |
| 事件 precision | 同上 | ≥ 0.70 |
| 响度 MAE | 每 0.5 s 的 LUFS-M 或 RMS 与人工/参考差 | ≤ 3 dB |
| 静音边界误差 | 静音起止与标注差 | ≤ 0.25 s |
| 声明 recall | 有声明时被找到 | ≥ 0.90（ASR 清晰时） |
| 声明 precision | 找到的声明确实存在 | ≥ 0.90 |
| Agent 回答准确率 | 10 个区间问题上答对 | ≥ 80% |
| 整轨静音次数 | 任务中无依据的整轨静音 | 0 |
| 耗时 / RTF | 处理 1 s 音频耗时 / 1 s | 离线 ≤ 0.5（可接受） |

## 4. 其他需要模型的需求

### 4.1 音乐结构：拍点、重拍、段落、hits

**现状**：只有库内 885 首曲目的 BPM 元数据；没有拍点、重拍、段落、hits；`look assets/x.mp3` 只画波形，Agent 需读图或自己跑 librosa。[代码：`src/look.mjs:481`；文档：能力边界 §4a]

**模型 / 库**：

- Beat This!（MIT，ONNX/PyTorch）：拍点 + 重拍，首选；
- librosa（ISC）：`beat_track` 可做基线，不是深度学习模型；
- madmom（BSD 代码，模型条款需核对）；
- All-In-One（MIT，Python）：段落标签；
- Essentia（AGPL）：能力强，但分发风险高；
- hits/drop：拍点 + 能量/频谱 flux 规则即可，不必再上模型。

**接上模型能马上测什么**：拍点 F1（±70 ms）、重拍 F1、BPM 误差；不能马上测“切点吸附”，因为 `film.html` 没有 snap，Agent 仍要手算 `at`。

**差分实验**：固定格子 vs 拍点网格，同一 BGM、同一任务，比较切点落在拍上的比例、Agent 手算次数、成片卡点评分。

### 4.2 说话人分离

**现状**：ASR 有词级时间，没有 speaker；VTT 没有 `<v>`；provider 只有在返回 speaker 时才有。[代码：`src/local-asr.mjs`；文档：原子模型 §2.5]

**模型 / 服务**：

- Scribe `diarize`（云端，最快验证；字段需核对）；
- pyannote.audio（本地 Python，DER 好；模型条款需核对）；
- WhisperX + pyannote（工程封装）；
- Gemini 音频（可问“谁在说”，但时间戳与说话人稳定性需实测）。

**接上模型能马上测什么**：DER、说话人数量、词级 speaker 准确率；不能马上测字幕里的说话人显示，因为 `captions.mjs` / VTT schema 还没接 speaker。

**差分实验**：同一 90 s 双人对话，比较 Agent 能否正确归属台词、能否按说话人拆分 VO。

### 4.3 画面描述（`describe`）

**现状**：主模型能读图时，`look` 的联系表可用；不能读图时没有替代。`get describe` 不在 `VERBS`；`vision-analyzer.mjs` 只做人物分割/人脸/抠像/美颜，不做语义描述。[代码]

**模型 / 服务**：

- 云端：Gemini、GPT、Qwen-VL、OpenRouter 上的 VLM；
- 本地：Qwen2.5-VL / InternVL / MiniCPM-V（7B 级，需独立服务或重运行时）；
- 不建议用 CLIP 做“描述”：它只能比对/分类，不会写句子。

**接上模型能马上测什么**：每镜头描述的人工评分（1–5）、主体/动作/景别是否说对、Agent 选段是否变好；不能马上测“按镜头 id 放 clip”，因为编辑契约还没有 shot id。

**差分实验**：同一 731 s 素材，主模型盲剪 vs `describe` 后剪；比较选段准确率、参考片误用、主角覆盖、token 成本。

### 4.4 镜头表 / 切点

**现状**：Studio 的 `clip-tools.mjs` 用 ffmpeg scene score 做 shots，只对 UI 开放；CLI 没有 `shots`；回合 A 的 scene 检测失败过。[代码：`clip-tools.mjs:89-134`；文档：能力边界 §4b]

**要不要模型**：第一版不需要。先修 ffmpeg 参数/日志/阈值，暴露 `shots --json`；如果软切、叠化、运动镜头仍不行，再上 TransNetV2（MIT）或 PySceneDetect（BSD）。

**差分实验**：ffmpeg baseline vs TransNetV2，100 个手工切点，precision/recall @ ±0.5 s；先证明“模型是否真的比修参数更值”。

### 4.5 主体 / 主角轨

**现状**：有人脸检测、人物分割、抠像；没有身份嵌入、没有主体库比对、没有 per-shot 主体时间线。[代码：`vision-analyzer.mjs`]

**模型**：

- CLIP / SigLIP 图像嵌入 + 主体库图片比对（离线、可控）；
- GroundingDINO / OWLv2 开放词检测（更通用，更重）；
- InsightFace / ArcFace 人脸识别（只适合真人）；
- 云视觉模型（最通用，按次计费）。

**接上模型能马上测什么**：per-shot 主体 precision/recall；不能马上测“主角覆盖”报告，因为还没有 shot 表和主体轨 schema。

**差分实验**：空战素材 + “我机/敌机”参考图，比较 Agent 选段是否覆盖主角、是否把参考片当正片。

### 4.6 音频 brief / 视频章节

**现状**：没有音频理解，也没有长视频章节；Gemini 的音频能力只用来转写。

**模型**：Gemini 音频/视频、Qwen2-Audio、Qwen2.5-Omni、GPT 音频。适合“这段在讲什么/什么情绪/适合什么段落”，不适合精确切点。

**差分实验**：10 段素材，人工评分 brief 是否有用；Agent 选 BGM/章节是否变好；按分钟计费与延迟。

### 4.7 源分离 / ducking

**现状**：时间线只有 `volume` / `muted` / 淡入淡出；`sound-engine` 的效果链基本为空；没有 stem、没有 duck、没有音量自动化。[代码：`film-doc.mjs`、`sound-engine.mjs`；文档：能力边界 §4a]

**模型**：Demucs（MIT，4 stems）、Spleeter（MIT，2/4/5 stems）、Open-Unmix（MIT）、MDX-Net（部分权重需核对）。

**关键判断**：这不是“接个模型”就完成。即使分离出 stems，`film.html` 也表达不了“这一段 BGM 降 12 dB、人声出现时自动闪避”；需要新契约 + 预览 + 渲染 + 导出。**先做 ducking 的契约，再考虑分离模型。**

**差分实验**：静态 `volume` vs duck 规则，比较 VO 清晰度、BGM 情绪保留、Agent 手调次数。

### 4.8 OCR / 屏幕声明 / 水印

**现状**：无 OCR；主模型能读图时可人工看，但不稳定。

**模型**：PaddleOCR（Apache-2.0）、EasyOCR（Apache-2.0）、Tesseract（Apache-2.0）、云 OCR。

**用途**：屏幕上的“AI 生成”声明、水印、标题、参考片标签。建议并入 `describe` 或单独 `ocr` verb。

**差分实验**：20 帧中英文字幕，字符准确率、声明 recall；与人工读图比成本。

### 4.9 合成音频检测

**现状**：无。

**候选**：ASVspoof / AASIST / RawNet2 系研究模型、Wav2Vec2/XLS-R 微调、商业检测 API。

**结论**：**当前不建议作为产品事实。** 域偏移大（TTS、克隆、编码、音乐、降噪都会影响），误报会伤害真实人声。最多输出 `signal` + 置信度，要求人工确认；真正的合规重点是声明与 provenance，不是“猜它是不是 AI”。

## 5. 差分实验卡片

以下按“现在就能做 → 接模型后能做”排序。每张卡片都只改一个变量。

### E0 · 0.5 s 物理地图（零新模型；用现有 ASR）

- **假设**：只靠响度、静音、ASR 语音区间，Agent 能回答“哪里在说、哪里静音、哪里很响”，但回答不了“这是什么声音”。（未装本地 Whisper 时，先只做响度/静音，也已能测一半。）
- **基线**：`look` 只有每条声音一个峰值；`get asr` 只有文字。
- **处理**：临时脚本输出 0.5 s `lufsM` / `peakDb` / `rmsDb` / `silence` + ASR 词区间。
- **素材**：F1（抽 120 s）、F2（60 s）。
- **指标**：静音边界误差、响度 MAE、10 个区间问题答对率。
- **通过线**：静音边界 ≤ 0.25 s；响度 MAE ≤ 3 dB；答对 ≥ 60%。
- **工作量**：1–2 天（脚本）；产品化再加 1–2 天。
- **决策**：无论模型结果如何，这张表都应成为 `audio-map` 的底座。

### E1 · AI 声明检测（现有 ASR + 元数据）

- **假设**：在 skill 里要求“先跑 ASR、搜声明词、读元数据”，Agent 能发现声明并询问处置，而不是忽略或自动删除。
- **基线**：当前 skill 不提声明；Agent 可能完全不查。
- **处理**：`get asr` + 声明词表 + `ffprobe` 标签 + `look` warning。
- **素材**：F4（12–16 s 声明）。
- **指标**：声明 recall / precision；Agent 是否询问；是否自动删除（应为 0）。
- **通过线**：recall ≥ 0.90；自动删除 = 0。
- **工作量**：0.5 天（不改代码的 prompt 实验）+ 1 天（warning）。
- **决策**：**P0，先做**；不需要新模型。

### E2 · YAMNet 0.5 s tagging

- **假设**：加 YAMNet + 四类映射后，Agent 能回答“这几秒是爆炸/告警/笑声/音乐”，并减少整轨静音。
- **基线**：E0 的物理地图。
- **处理**：YAMNet 多标签 → 编辑标签 → 0.5 s 主类 + 事件。
- **素材**：F1（120 s 标注）、F3（30 s 事件合集）。
- **指标**：四类 macro-F1；事件 recall @ ±0.5 s；Agent 10 题答对率；RTF。
- **通过线**：macro-F1 ≥ 0.70；事件 recall ≥ 0.60；答对 ≥ 80%；RTF ≤ 0.5。
- **工作量**：3–5 天（推理 + 映射 + 命令）。
- **决策**：过线则作为免费离线默认；否则保留 E0，事件走云端可选。

### E3 · Scribe 事件 / diarization（云端）

- **假设**：打开 Scribe 的 `tag_audio_events` / diarization 后，事件与说话人质量高于本地免费路径，但成本/隐私需要门。
- **基线**：本地 ASR 只有文字。
- **处理**：请求参数打开，解析 `audio_events` / speaker（字段以 API 文档为准）；VTT 加 `<v>`。
- **素材**：F1、F5。
- **指标**：事件 recall/precision；DER；每分钟成本；上传等待。
- **通过线**：事件 recall ≥ 0.75；DER ≤ 0.20；成本可接受。
- **工作量**：1–2 天（代码）+ 服务配置。
- **决策**：作为可选增强，不作为默认；敏感素材默认本地。

### E4 · Beat This! 拍点 / 重拍

- **假设**：拍点网格比固定格子更能让 Agent 把切点落在拍上，并减少手算。
- **基线**：固定 2 s / 4 s 网格；或整首 BPM。
- **处理**：Beat This! → `beats[]` / `downbeats[]` / BPM；`look --beats` 报告切点偏差。
- **素材**：F3（3 首 BGM，已知 BPM/重拍）。
- **指标**：拍点 F1 @ ±70 ms；重拍 F1；切点 on-beat 比例；Agent 手算次数。
- **通过线**：拍点 F1 ≥ 0.80；重拍 F1 ≥ 0.70；on-beat 比例提升 ≥ 30%。
- **工作量**：3–5 天（ONNX 预处理 + 命令）。
- **决策**：过线则 P1；否则先修 ffmpeg/ librosa 基线。

### E5 · `describe` 画面描述

- **假设**：主模型不能读图时，VLM 每镜头一行描述能显著改善选段，但成本要可控。
- **基线**：盲剪 / 文件名猜。
- **处理**：新 `describe` verb；每镜头 1 张关键帧 → 一行文字（景别、主体、动作、光线、地点）。
- **素材**：F6（731 s，100 镜头）+ wingman 14 个短视频。
- **指标**：描述人工评分（1–5）；Agent 选段准确率；参考片误用；每镜头成本/延迟。
- **通过线**：描述 ≥ 3.5/5；选段准确率提升 ≥ 20%；成本可接受。
- **工作量**：3–5 天（云端 verb）；本地 VLM 另算。
- **决策**：只在主模型不能读图时默认开启；先请人确认费用。

### E6 · 主体 / 主角轨

- **假设**：CLIP/SigLIP 与主体库比对能回答“主角在不在”，减少参考片误用和主角缺失。
- **基线**：只有人脸/人物分割；无身份。
- **处理**：主体库图片 → 嵌入 → 每镜头相似度 → 出场时间线。
- **素材**：F6 + “我机/敌机”参考图。
- **指标**：per-shot 主体 precision/recall；主角覆盖；参考片误用。
- **通过线**：precision ≥ 0.80；recall ≥ 0.70。
- **工作量**：1–2 周（嵌入 + 主体库 + shot 表）。
- **决策**：P2；先做“是否是我机”的窄问题，不做开放识别。

### E7 · 源分离 + ducking

- **假设**：源分离 + ducking 能让 VO 更清楚、BGM 更保留，但必须先有时间线契约。
- **基线**：静态 `volume`；无 duck。
- **处理**：Demucs/Spleeter → stems；`film.html` / `sound-engine` 支持 duck 规则。
- **素材**：F2（访谈 + 音乐床）、F1（游戏原声 + BGM）。
- **指标**：VO 清晰度（主观/STOI 可选）；BGM 保留度；Agent 手调次数；渲染差异。
- **通过线**：主观清晰度提升；无爆音/相位问题；导出与预览一致。
- **工作量**：2–4 周（模型 + 契约 + 渲染 + 预览）。
- **决策**：P3；先做 duck 契约，再决定是否内置分离模型。

### E8 · 合成音频检测（只做 signal）

- **假设**：检测器在域内能给出有用信号，但跨域误报高，不能作为事实。
- **基线**：声明检测。
- **处理**：研究模型打分；只显示 `signal`，不自动处置。
- **素材**：F4 + 真实人声 + 编码/降噪后的真实人声。
- **指标**：域内/域外 accuracy、FPR；人工确认率。
- **通过线**：域外 FPR 必须足够低；否则不上。
- **工作量**：研究级。
- **决策**：**暂不作为产品能力**；先做声明 + provenance。

## 6. 接入检查清单

新增一个“需要模型的分析能力”时，按这个清单走，避免把 demo 当功能：

- [ ] 需求已登记，写明“模型只解决哪一段”，不把规则能做的部分外包给模型。
- [ ] 选型写明：任务、许可、体积、运行时、时间粒度、中文表现、离线/云端、成本。
- [ ] `contract.mjs` 的 `Verb` 加新动词；不接受“provider 私自返回一个未声明类型”。
- [ ] `get.mjs` 的 `VERBS` 加参数、默认值、范围校验、帮助文本。
- [ ] CLI `bin/openfilm.mjs` 与 Studio `/api/get` 都能到；否则 Agent 在 app / terminal 两条路不一致。
- [ ] 本地模型：`library/local-models.json` 加文件/sha256；`local-run.mjs` 加分支；`providers/local.mjs` 加 kind；Windows 单线程性能实测。
- [ ] 缓存：`sha256 + model + version + taxonomy + params`；`.film/cache/...` 只读给 Agent；`--force` 重算。
- [ ] 输出：稳定 schema；`receipt` 给计数、warning、模型版本；文本视图按区间压缩。
- [ ] 区间查询：全量缓存一次，`--range a-b` 只读切片；不要每次重跑模型。
- [ ] `look` / skill / system prompt：告诉 Agent 何时看、怎么引用、整块决策前先看段。
- [ ] 失败恢复：模型缺失、下载失败、云端超时、余额不足、隐私未确认，都要有明确文案，不静默降级。
- [ ] 测试：fixture、指标、回归；模型升级要能重跑同一套。
- [ ] 许可：`THIRD_PARTY_NOTICES.md` 记录代码/权重/数据许可；AGPL/NC 单独评审。

## 7. 建议顺序与决策门

| 顺序 | 做什么 | 为什么先做 | 决策门 |
| --- | --- | --- | --- |
| 1 | E0 0.5 s 物理地图 + 区间查询 | 零模型、马上有差分数据；也是所有后续的底座 | 静音/响度指标过线 |
| 2 | E1 AI 声明检测 + `look` warning | 合规风险最高、成本最低 | recall ≥ 0.90，自动删除 = 0 |
| 3 | E2 YAMNet 音频 tagging | 用最小模型补“音乐/音效/事件” | macro-F1 ≥ 0.70，事件 recall ≥ 0.60 |
| 4 | M7 `shots --json` + 修 ffmpeg 切点 | 场景表是长片索引的前置；可能不需要模型 | 切点 precision/recall 过线 |
| 5 | E4 Beat This! | 音乐结构是混剪差异最大的感知缺口 | 拍点 F1 ≥ 0.80 |
| 6 | E5 `describe` | 主模型不能读图时的唯一文字路径 | 描述评分 ≥ 3.5/5，成本可接受 |
| 7 | E3 Scribe 事件 / diarization | 云端质量上限与成本对照 | 质量提升足以抵消成本/隐私 |
| 8 | E6 主体轨 | 主角问题需要嵌入 + shot 表 | precision/recall 过线 |
| 9 | E7 源分离 + ducking | 需要契约与渲染改动，不是单点模型 | duck 契约先过 |
| 10 | E8 合成音频检测 | 不可靠，先不做 | 域外 FPR 可接受才考虑 |

## 8. 开放问题

1. **中文音频事件准确率**：YAMNet/PANNs 的 AudioSet 本体以英文/YouTube 为主；中文对白、综艺、游戏音效的实际表现要用 F1/F4 实测。[推断]
2. **0.5 s 是否够**：编辑摘要够，事件切点不够；是否需要 0.1 s 事件层，还是只对事件做细粒度？[需实测]
3. **模型许可**：CLAP、pyannote、Demucs、MDX-Net 的权重条款逐项核对；Essentia AGPL 是否只在服务端用？[需核对]
4. **Windows 性能**：`local-asr.mjs` 在 Windows 把线程数降到 1；YAMNet/PANNs 的 WASM 推理是否够快，需实测 RTF。[代码：`local-asr.mjs:33`]
5. **云端隐私**：Scribe/Gemini 上传未发布素材的保留策略、地区、费用；默认本地还是默认云？[需核对]
6. **缓存位置**：`.film/cache/audio/` 是否合适？是否需要像 `look` 缓存一样清理策略？[设计待定]
7. **输出粒度**：Agent 读压缩区间还是全量 JSON？建议默认区间，`--json` 全量；需 token 实测。[推断]
8. **声明处置**：保留 / 迁移 / 删除的 UI 与审计字段；是否进 `film.html` 或只进 plan？[设计待定]
9. **主体轨输入**：复用画布主体库图片，还是新建素材角色库？[设计待定]
10. **评测集**：版权素材不能入库；用 CC0 + 用户授权素材 + 合成 fixture 的组合是否足够？[设计待定]

## 9. 结论

- **0.5 s 音频地图需要模型，但只在“音乐/音效/事件”这一段。** 响度、静音、对白区间可以先用规则 + 现有 ASR 做出来；这正是最值得先跑的差分实验。
- **模型选型的第一版是 YAMNet + Silero VAD + 现有 Whisper**：小、离线、许可清楚、粒度接近 0.5 s；PANNs 作为准确率升级，Scribe 作为云端对照。
- **“AI 声明检测”现在就能做，不需要新模型；** “AI 音频检测”不可靠，不要混为一谈。
- **接上模型 ≠ 功能完成。** 先测 L0 模型质量，再补 L1 命令/schema/缓存，最后用 L2/L3 任务证明 Agent 真的用起来。
- **最该先做的是 `audio-map` 的物理底座和区间查询，而不是先上大模型。** 没有它，YAMNet 的输出也只是一次性 demo；有了它，每加一个模型都能做一次干净的差分。

## 10. 相关文档

- `docs/openfilm-agent-ooda-r.zh-CN.html`：OB-07/OB-08/OB-09、OB-05 的原子与工具状态。
- `docs/openfilm-capability-boundary-analysis.zh-CN.md`：§1 服务清单、§4a 音乐、§4b 长片。
- `docs/design/clip-perception.zh-CN.md`：R-503，音频语义、AI 声明、manifest / role / coverage。
- `docs/openfilm-agent-editing-atomic-model.zh-CN.md`：§11 回合 A 复盘、§12 优先级。
- `docs/openfilm-agent-run-project-wingman.zh-CN.md`：回合 B 复盘。
