---
id: RES-005
type: research
status: 调研中
date: 2026-11-23
related: [RES-003, RES-001, SPEC-010, R-512]
---

# 产品 ASR 路径复核：transformers.js WASM + q8 上的实测

> 日期：2026-11-23
> 关联：[RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-001](2026-11-23-audio-breakdown-research.zh-CN.md)、[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512
> 调研问题：RES-003 的结论来自 faster-whisper + CUDA float16 + large-v3（含 Silero VAD）。Studio 实际跑的是另一条链路——`packages/openfilm/src/local-asr.mjs`，transformers.js 4.3.2 + onnxruntime-web 1.31.1（WASM）+ q8 量化 + large-v3-turbo，30 秒分块、无 VAD、无提示词、Windows 上单线程。RES-003 的 CER、幻觉与时间戳结论能直接套到产品路径吗？
> 证据等级：本机实测。中文 CER 只用 `project_wingman` / `wingman_openmotion` 两个文件、同一份 VTT；速度与内存是本机 Windows 单线程数字。
> 结论边界：无法把 q8、turbo、WASM、无 VAD、无提示词各自的贡献分开；样本仍是 2 个文件、116 字/文件，不能外推到所有素材。

## 0. 结论

1. **产品路径能跑通，但速度与 RES-003 的测量栈相差约 40 倍。** 同一台机器上，109.4 秒音频：产品路径 370.3 秒 / 327.6 秒（0.30–0.33× 实时，含每次重新加载模型）；RES-003 的 faster-whisper + CUDA + large-v3 是 12.1× 实时（约 9 秒）。差距主要来自 Windows 单线程 WASM 与 q8，而不是模型本身。
2. **识别质量同量级，但明确更差。** 文档级 CER：产品 **31.9% / 33.6%**，RES-003 的 large-v3 + VAD 为 **26.7% / 25.9%**，small + VAD 为 35.3% / 34.5%。即产品在 large 与 small 之间，付出了 large 的资源却只得到接近 small 的质量。
3. **逐句 CER 46.6% / 43.1% 不能当识别质量。** 产品的中文逐字时间是 `timedWords()` 把一个 chunk 的时间按字权摊出来的，不是模型对齐；逐句 CER 与“覆盖句”都会随插值漂移，详见 §2.2。识别质量看 **docCER**（整篇拼接、与时间无关）。
4. **“覆盖句 100%”是插值造成的假象。** 基线覆盖 9/10 句（90%），产品因为每个 chunk 的字都被摊到整个时间窗，所有句子都“有字”，包括 RES-003 已确认“脚本有、音频无”的 66.5–69.2。不能再用覆盖率判断“听没听到”。
5. **无 VAD 的幻觉在产品栈上原样复现。** 2 秒数字静音：small 输出 `you`（19.5 s，1.6 GB）；large-v3-turbo 输出 `Thank you.`（102.8 s，5.5 GB）。RES-003 的“必须加 VAD 门控”对产品路径同样成立。
6. **AI 声明仍然留在文本里。** 两个文件都出现 9 次“音频由AI生成”，剥离后才得到 §0.2 的 docCER。产品需要把声明写入 `speech.disclosure[]`，而不是当台词。
7. **产品没有提示词入口。** `local-asr.mjs` 不传 `initial_prompt`，RES-003 里 large-v3 + 术语提示在 `wingman_openmotion` 上的 18.10% 在当前产品里不可达。
8. **资源代价高。** 产品路径峰值内存 4.3–5.5 GB；每次转写都新起 `local-run.mjs` 进程并重新加载 1.1 GB 模型（约 100 秒）。对 10 分钟素材，按本机速度约需 30–35 分钟。
9. **错误类型与 RES-003 一致。** 呼号与军事术语继续出错：`两拐号→两管号`、`神鹰洞幺→神鹰动摇`、`电磁频谱→电磁屏不`、`脱离返航→脱离反航`；另出现 `Su-57→送武器` 这类更重的错误。q8/turbo 没有改变错误的结构。

## 1. 方法

### 1.1 产品路径参数

`local-asr.mjs` 的实际调用（本次未改代码）：

```js
const out = await asr(audio, {
  return_timestamps: 'word',
  chunk_length_s: 30,
  stride_length_s: 5,
  language,              // 前 30 秒由模型判断
  task: 'transcribe',
});
```

- 运行时：transformers.js 4.3.2 浏览器构建 + onnxruntime-web 1.31.1，WASM，q8。
- 模型：`whisper-large-v3-turbo`（主测）、`whisper-small`（对照）。
- 线程：`threads()` 在 Windows 固定返回 1，因为运行时通过 `file:` URL 读 WASM，worker 无法取文件。
- 无 VAD、无提示词、无置信度；中文逐字时间由 `timedWords()` 生成。
- 每个文件由 `local-run.mjs` 新进程处理，模型每次重新加载。

### 1.2 对照方式

- 素材：`project_wingman`、`wingman_openmotion`（各 109.4 秒，同一剧本、两份录音）。
- 参考：与 RES-003 完全相同的 `captions/zh.vtt`（只取 voice 台词）。
- 评分：直接 `import` 同一个 `cer_eval.py`，同样的标点与 AI 声明剥离；新增 **docCER**（整篇拼接）作为识别质量指标。
- 基线：`out/asr_large.json`（large-v3 + VAD）、`out/asr_large_prompt.json`、`out/asr_small.json`。
- 幻觉探针：2 秒数字静音走 `--smoke`，两个模型各一次。

### 1.3 可比边界

| 指标 | 可比性 |
| --- | --- |
| docCER | 可比：同一参考、同一归一化、与时间无关 |
| 逐句 CER / 覆盖句 | 不可比：产品时间戳是插值，字会落到别的句子里 |
| 速度 / RTF | 不可比：CUDA float16 对 Windows 单线程 WASM |
| 幻觉 | 可比：两边都是“无 VAD 时静音/音乐上是否出字” |

## 2. 结果

### 2.1 中文 CER

| 运行 | `project_wingman` 全句 | 覆盖句 | docCER | `wingman_openmotion` 全句 | 覆盖句 | docCER | 速度 | 峰值内存 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| large-v3 + VAD（RES-003） | 27.59% | 22.22% | 26.72% | 25.86% | 20.37% | 25.86% | 12.1× 实时 | — |
| large-v3 + VAD + 术语提示 | 27.59% | 22.22% | 26.72% | 18.10% | 12.04% | 17.24% | 13.2× | — |
| small + VAD | 36.21% | 31.48% | 35.34% | 34.48% | 29.63% | 34.48% | 25.7× | — |
| **产品 large-v3-turbo q8 WASM** | **46.55%** | **46.55%** | **31.90%** | **43.10%** | **43.10%** | **33.62%** | **0.30–0.33×** | **4.3–5.5 GB** |

产品行的“全句”与“覆盖句”相同，因为覆盖率为 100%，而这 100% 本身是插值伪影（§2.2）。耗时分别为 370.3 s、327.6 s；峰值 4,277 MB、5,455 MB；输出 159 / 158 个 token、169 字（未剥离声明），归一化后 106 字，参考 116 字。

### 2.2 中文时间戳的伪影

`timedWords()` 对每个 chunk 的处理是：把这个 chunk 的时间窗 `[start, end]` 按字符权重平均分给其中的字。因此：

- 逐字时长中位数 **0.155 s**，但 159 个字里有 **24 个超过 1 s**，最长 **2.62 s**（约 17 倍中位数）。
- “音频由AI生成”在 9 条台词里各出现一次，这些字被摊到 2–3 秒/字，随后落在无关句子里：`55.0–57.9` 的“我咬住它了”只拿到一个“音”，`66.5–69.2` 的“霹雳幺两一发离架”只拿到一个“成”。
- 结果：逐句 CER 从基线的 27.6% 抬到 46.6%，覆盖句从 90% 抬到 100%，但 docCER 只从 26.7% 变到 31.9%。逐句指标测到的主要是插值误差，不是识别误差。

**结论：产品的逐字时间不能用于字幕对齐。** 字幕应使用段级时间（或按句合并的粗时间），并明确“文字候选、逐字时间不可信”。

### 2.3 无 VAD 幻觉

| 模型 | 输入 | 耗时 | 峰值 | 输出 |
| --- | --- | --- | --- | --- |
| whisper-small（q8） | 2 s 数字静音 | 19.5 s | 1,555 MB | `you` |
| whisper-large-v3-turbo（q8） | 2 s 数字静音 | 102.8 s | 5,451 MB | `Thank you.` |

RES-003 在 310 秒纯音乐、数字静音、屏幕录制上都观察到了同类幻觉（14 / 6 / 6 段）。产品路径没有 VAD，这段风险原样存在；本次只验证了静音，未重跑音乐与屏幕录制。

### 2.4 资源与速度

- 109.4 秒音频：370.3 s / 327.6 s，0.30–0.33× 实时（3.0–3.3 倍慢于实时）。
- 峰值内存：4,277 MB / 5,455 MB；smoke 时 5,451–5,455 MB。
- 模型加载：1.1 GB 模型约 100 秒（本次 smoke 的 102.8 秒几乎全在加载）。
- 每文件新进程、重新加载；10 分钟素材按本机速度约 30–35 分钟。

## 3. 差异来源

本次设计只能证明“产品路径整体更差”，不能拆分各因素。按代码与参数，候选来源是：

1. **q8 量化**：与 float16 相比精度损失，中文军事术语更容易被压到近音词。
2. **large-v3-turbo**：4 层 decoder（large-v3 为 32 层），公开发布时已知略降 WER，对领域词可能更明显。
3. **无 VAD**：静音/音乐上出字，同时把无效文本混进 CER。
4. **无提示词**：RES-003 里提示词只改善 `wingman_openmotion`（25.86% → 18.10%），产品拿不到这部分收益。
5. **Windows 单线程 WASM**：只影响速度，不影响 CER。
6. **30 s 分块 + stride 5**：分块边界可能加重重复或截断，本次未单独测量。

要拆分，需要同机对照：q8 large-v3（非 turbo）、f16 native ORT、以及带/不带 VAD 的产品路径。

## 4. 产品建议

### 4.1 必须做

1. **前置 VAD 或静音/纯音乐门控。** 没有它，音乐与静音会稳定生成字幕；RES-003 已证明 `no_speech_prob` 等指标不能替代 VAD。
2. **中文逐字时间不得用于字幕。** 用段级时间或按句合并的粗时间渲染；对外承诺写成“文字候选、时间近似”。
3. **ASR 文本按“候选 + 不确定性”呈现。** docCER 31.9–33.6%，远未达到“干净中文 ≤10%”；不能让下游 LLM 把它当逐字真值。

### 4.2 应做

4. **常驻模型或缓存加载。** 每次 100 秒加载对交互不可接受；可考虑桌面端 native ORT / 多线程 / 进程复用。
5. **提示词/热词入口，并记录来源。** 术语提示能降 CER，但 RES-003 的 18.10% 是乐观值（提示词含评测台词），必须用未参与提示的词复测。
6. **AI 声明解析成 `speech.disclosure[]`。** 与 RES-003 一致，声明不是识别错误，是合规元数据。

### 4.3 可以延后

7. 说话人分离、置信度：当前运行时都不提供，先不做承诺。
8. 模型升级（large-v3 非 turbo、f16）：先解决 VAD 与加载成本，再比较 CER 收益。

## 5. 开放问题

1. 质量差距里 q8、turbo、无 VAD、无提示词各占多少？需要 §3 的同机对照。
2. 30 秒分块与 5 秒 stride 是否造成重复/漏句？本次只看 docCER，没有分段对齐。
3. 浏览器端（Studio UI）与桌面端是否走同一条 `local-asr.mjs`？如果浏览器受 COI 限制，线程数可能同样为 1。
4. VAD 能否在 WASM 内实现（Silero ONNX），还是应在 ffmpeg/服务端预分段？这决定产品改动的位置。
5. 对 10 分钟以上的长素材，cache 复用与增量转写的收益需要实测。

## 6. 复现

### 6.1 脚本与输出

脚本位于本机 `.dev/audio-research/`（`.dev/` 被 git 忽略）：

| 脚本 | 作用 | 主要输出 |
| --- | --- | --- |
| `product_asr_run.mjs` | 按 RES-003 语料解码，经 `local-run.mjs asr` 走产品路径，记录耗时/RTF/峰值内存 | `out/asr_product_<tag>.json` |
| `product_compare.py` | 与 `asr_large.json` / `asr_large_prompt.json` / `asr_small.json` 对照，复用 `cer_eval.py` | `out/product_compare.json` |
| `fetch-model-parallel.mjs` | 并行分段下载 + SHA-256 校验（镜像单流约 30 KB/s） | `~/.openfilm/library/models/` |
| `cer_eval.py` | 同一份 VTT 的 CER / 声明剥离 | `out/cer_*.json` |

产品模型由 `library/local-models.json` 定义并校验，缓存于 `~/.openfilm/library/models/`；`modelReady()` 两个模型均为 `true`。

### 6.2 关键命令

```bash
cd .dev/audio-research
node fetch-model-parallel.mjs whisper-large-v3-turbo   # 1.1 GB，分段 + SHA-256

node product_asr_run.mjs --model whisper-small --smoke
node product_asr_run.mjs --model whisper-large-v3-turbo --smoke

node product_asr_run.mjs --model whisper-large-v3-turbo --tag large_turbo_product \
  --files project_wingman wingman_openmotion

python product_compare.py --product out/asr_product_large_turbo_product.json
```

### 6.3 参数与版本

- Node v24.19.0；Windows 11；ffmpeg（16 kHz mono f32le）。
- transformers.js 4.3.2；onnxruntime-web 1.31.1（WASM，`numThreads=1`）；q8 模型。
- `chunk_length_s=30`、`stride_length_s=5`、`return_timestamps='word'`、`task='transcribe'`，语言取前 30 秒。
- 原始 JSON：`.dev/audio-research/out/asr_product_large_turbo_product.json`、`out/product_compare.json`、`out/product_cues.txt`。

## 7. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-23 | 初稿 | 在 RES-003 之后复核产品实际 ASR 路径：large-v3-turbo q8 WASM 的中文 CER、时间戳伪影、无 VAD 幻觉、速度与内存 |
