---
id: RES-006
type: research
status: 调研中
date: 2026-11-24
related: [RES-001, RES-003, RES-005, SPEC-010, R-512]
---

# 音频逆向为可读树：Audio Map 的树形表示与可逆边界

> 日期：2026-11-24
> 关联：[RES-001](2026-11-23-audio-breakdown-research.zh-CN.md)、[RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-005](2026-11-23-product-asr-path-validation.zh-CN.md)、[SPEC-010](../specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512
> 调研问题：原项目用 code2video 的思路，把视频表示为 `film.html`——一个可读、可编辑、可渲染的源。音频能否同样逆向，拆成 LLM 可读的树或代码？
> 证据等级：本仓库协议与代码现状 + RES-001/RES-003/RES-005 的本机实测 + 一次文本树渲染（109.4 秒中文素材，50 行）+ 一次成品音乐全链路实测（6 分 14 秒，Demucs 分离 + 段落 / hook 树，35 行；见 §4.1）。没有做“树→重新合成”的闭环实测。
> 结论边界：文本树在两个素材上渲染；成品音乐那次用的是脚本直连（Demucs/PyTorch），不是产品 WASM 路径；产品路径要先补 VAD 才能得到同样的骨架（[RES-005](2026-11-23-product-asr-path-validation.zh-CN.md)）。

## 0. 结论

1. **能逆向出“树”，不能逆向出“程序”。** `film.html` 的完备性来自页面：页面是可执行代码，能在任意 `t` 画出任意画面。音频协议没有等价的“声音页”，声音只能来自文件。所以音频的“代码”只能是**对素材的编排**（哪段素材、何时、多大声、怎么淡入淡出），不是**生成波形的程序**。
2. **正确的类比对象是 `film.html` 的 sound 段，而不是整个 `film.html`。** 声音模型只有六个可逆参数：文件、源区间 `#t=in,out`、`at`、`speed`、`volume`、`fade`。这本身就是一个混音树；把参考音频逆向成这组参数加素材，才是同构的逆向。
3. **树分三层：骨架、内容、事实。** 骨架是流与区域（speech / music / ambient / silence / events），内容是素材与 `.vtt` 词，事实是每层的方法、置信度与警告。只给骨架会幻觉，只给文本会丢时间，只给音频又回到黑盒。
4. **可逆性逐层递减。** L0/L1 结构可逆（VAD 时间召回 87.2%、精确率 98.5%，但边界 F1@±0.3 s 只有 0.652）；L2 文本是候选（中文 docCER 25.9–33.6%）；L3 拍点只能 `estimated`（BPM 八度歧义、无人工真值）；L4 事件只能 `unknown`（从未达到 0.70）；L5 卡点没有统计证据（无一次 p<0.05）。
5. **没有源分离，就没有“还原”，只有“描述”。** 混合成品无法拆回原始音轨；要得到可重新渲染的树，必须先有分离后的 stem（Demucs，MIT）或用户已有的分轨素材。本项目已在一次 6 分 14 秒成品音乐上跑通 htdemucs：4 条 stem 求和与原混音的相关为 0.9993、残差 −53.7 dB，证明分离层可以作为树的内容叶子；但这是与原曲相加近似一致的**新分轨**，不是原始工程（§4.1）。产品必须把 **同款重排 ≠ 原音还原** 写清楚。
6. **树应复用 `film.html` 的词汇，而不是发明第二套 DSL。** 可编辑投影 = 只含声音轨的 `film.html`（`<section>` + `<audio>` + `at` / `volume` / `#t` + `fade` override + `data-audio` 角色）；事实与缓存放 `audio-map.json`；给 LLM 读的是确定性生成的文本投影。三者同源，避免两份真相。
7. **文本投影足够小。** 109.4 秒中文素材的树是 **50 行 / 2,205 字符 / 约 630 tokens / 2,470 字节**，是同一 run 的 ASR JSON（12,681 字节）的 **1/5**。10 分钟密集对白按比例约 3–4k tokens，适合“整段摘要 + 按区间追问”，不适合整库塞进上下文。
8. **协议已经留了口子。** 声音的时间数据（拍点、词时间）在 SPEC 里被明确写成 “data, not API”；`data-*` 对 film 无语义，可承载角色、来源、置信度。Audio Map 因此不需要改 `film.html` 协议即可落地；只有 ducking、EQ、压缩这类混音处理是现有原语表达不了的。
9. **不建议加“声音页”。** 让 LLM 写 DSP 生成波形，可靠性和可编辑性都不如“素材 + 编排”；真要做，那是独立的合成能力，不是拆解逆向。
10. **产品路径**：P0 `audio-map.json` + 文本树 + 区间查询；P1 只含声音的 `film.html` 投影与 `openfilm audio` CLI；P2 可选 stem 分离与“树→渲染”闭环评测。现有 RES-003 的实测值决定了 P0 只能承诺“结构事实 + 候选文本”，不能承诺“听清每个字”或“踩点”。
11. **只做 hook 识别与复用时，现状够到“候选 + 窗口”，不够到“排序 + 理由”。** 6 分 14 秒成品音乐上给出了 9 段、4 个 hook 候选和具体 16 秒窗口，且两个段落边界与强拍对齐；但 hook 分数是能量代理，H1/H2 并列，缺少真值与显著性模型（§4.2）。

## 1. 类比：`film.html` 可逆，但可逆的是什么

`film.html` 是“编辑”，页面是“画面”。一个 clip 由三样东西决定：素材与源区间、在时间线的位置、以及 CSS/页面代码。视频的逆向不是反编译页面，而是**重新表达**——切点、布局、时长、色彩可以测，页面源码不可恢复。SPEC-010 的“同款复刻”就是这个含义。

音频在 `film.html` 里的对应物是 sound 段：

```html
<section>
  <audio id="bed" src="assets/bed.mp3#t=0,10" at="2" volume="0.5"></audio>
</section>
```

它有且只有六个可逆参数：`src`（文件）、`#t=in,out`（源区间）、`at`（开始时间）、`speed`（0.1–100，保音高）、`volume`（线性增益）、`fade: [in, out]`（在 `overrides` 里，按 film 秒）。多轨之间叠加；最终由 `mix()` / `renderSound()` 求和（`amix normalize=0`），可再经过整片 bus 的增益与限幅。

因此：

| | 视频 | 音频 |
| --- | --- | --- |
| 源 = 骨架 | clip + 位置 + 时长 | clip + `at` + `#t` + `speed` |
| 源 = 内容 | 页面代码（任意可执行） | 素材文件（波形） |
| 逆向能恢复 | 骨架可测，代码重写 | 骨架可测，素材只能**已有 / 分离 / 换新** |
| 逆向不能恢复 | 原页面源码 | 被混合掉的原始音轨、混音处理 |

**核心不对称：视频的“内容”是代码，音频的“内容”是波形。** 这是本问题所有边界的来源。

## 2. 音频源模型能表达什么

`film.html` 的 sound 原语（`src/shared.mjs` 的 `audioClips` / `mixGraph`）与树的叶子一一对应：

| 原语 | `film.html` | 树里的叶子 | 可逆？ |
| --- | --- | --- | --- |
| 文件 | `<audio src>` | `asset` + `sha256` | 可（指纹） |
| 源区间 | `#t=in,out` | `source: {in, out}` | 可（切点分析） |
| 位置 | `at` | `at` | 可（VAD/起音） |
| 变速 | `speed`（atempo） | `speed` | 可（若源已对齐） |
| 增益 | `volume` | `gain`（线性） | 部分（需响度包络分解） |
| 淡入淡出 | `overrides='[{"fade":[in,out]}]'` | `fade: [in, out]` | 部分（短淡变可测） |
| 轨道静音/隐藏 | `muted` / `hidden` | `muted` | 可（人工） |
| 求和 | `amix normalize=0` | 多流并发 | 否（求和不可逆） |
| 整片响度 | `--loudness=-14` / bus | `bus: {lufs, peak}` | 可（重测） |
| 插件处理链 | `chain`（已注册的 processor，今天没有 clip 用） | `effects[]` | 否（需知道原链） |
| ducking | **没有** | `duck: {under, gain, attack, release}` | 否（协议未表达） |
| EQ / 压缩 / 混响 | **没有** | `effects[]` | 否 |
| 合成 | **没有**（页面无声音） | — | 否 |

**含义**：这棵树能表达“编排”，不能表达“音色处理”。任何超出这张表的节点，都是协议承诺不了的东西，不应该出现在 v0 树里。

## 3. 树形表示

### 3.1 三层

1. **骨架**：`stream`（按角色分）→ `region`（时间区间）。允许并发流：RES-003 已证明“说话时有 BGM”，互斥的 `kind` 表达不了（AST 在 speech 窗口的 Music 平均概率仍有 0.383）。
2. **内容**：每个 region 指向素材与源区间；语音附 `.vtt` 词；可选附 stem。
3. **事实**：每个节点带 `method`、`confidence`、`status` 与警告；`estimated` 不能写成确定。

### 3.2 JSON v0（缓存与查询的规范形式）

```json
{
  "version": 0,
  "source": { "path": "project_wingman.mp4", "sha256": "…", "duration": 109.433 },
  "l0": { "lufs": -14.3, "truePeak": -1.7, "method": "ffmpeg ebur128", "confidence": "exact" },
  "streams": [
    {
      "role": "speech", "method": "silero-vad + whisper-large-v3", "confidence": "candidate",
      "regions": [
        { "start": 0.572, "end": 5.956, "text": "两管号区域发现敌机", "words": [], "conf": 0.89, "status": "asr" }
      ]
    },
    { "role": "music", "method": "energy+rules", "confidence": "estimated", "regions": [{ "start": 0.5, "end": 1.0 }] },
    { "role": "disclosure", "method": "text-match", "confidence": "exact", "regions": [{ "start": 3.93, "end": 5.63, "text": "音频由AI生成" }] }
  ],
  "grid": { "bpm": 123.05, "beats": [0.0, 0.488, 0.976], "method": "librosa", "confidence": "estimated" },
  "relations": { "cuts": [3.267, 14.267], "cutToBeat": { "median": 0.111, "hit80": 0.464, "p": 0.06 }, "confidence": "not-significant" },
  "warnings": ["speech-boundary-f1-low", "events-below-threshold", "beats-octave-ambiguous"]
}
```

### 3.3 文本投影（LLM 读的就是这个）

由 JSON **确定性**生成，不经过模型。109.4 秒素材的实测输出（节选；完整 50 行在 `.dev/audio-research/out/audio_tree_project_wingman.txt`）：

```text
audio project_wingman  109.4s  -14.3 LUFS  peak -1.7 dBTP
  l0  ffmpeg ebur128 / ffprobe  exact
  streams
    speech  [silero vad 0.5 + whisper large-v3]  21 utterances  conf=mean word p (uncalibrated)
      0.27-1.63  "两管号区域发现敌机"  conf 0.89  src=asr
      1.63-2.55  "一批一架"  conf 0.94  src=asr
      2.55-3.93  "研判为美金F2辆"  conf 0.82  src=asr
      …
      57.74-84.35  "目视到导弹命中"  conf 0.99  src=asr  guard=sparse
    disclosure  [asr text match]  9 segments  3.93-5.63, 8.87-10.75, …
    music  [estimated]  16 regions  69.5s
      0.50-1.00
      6.00-6.50
      29.00-55.50
      … 13 more
    silence  [exact]  1 regions  0.5s
      0.00-0.50
    events  [ast audioset]  11 windows  top-1 only, confidence shown
      0.00-10.00  Music 0.47, Speech 0.44, Boom 0.04
      …
  beats  [librosa]  bpm 123.0  217 beats  ibi 0.488s  regularity 0.072  estimated
  relations  [scene cuts + beats]  cuts 28@0.3  median cut→beat 0.111s  hit@±80ms 0.464  not-significant
```

渲染器的几条硬规则（实测已用上）：

- **一行一个区域**，行首是 `start-end`，后跟文本与 `conf`，不再展开词；词只在区间查询时给。
- **每条事实带 `src=`**，取值是 `asr` / `vad` / `rules` / `ast` / `librosa` / `scene`。
- **AI 声明单独成流**，不从 speech 里删掉，也不当台词；它是元数据（RES-003 #7）。
- **可疑区间加 `guard=`**：本次 26.6 秒只有 6 个字的“目视到导弹命中”被标 `sparse`，提示下游不要把它当一句完整台词。
- **不写散文**。LALM 生成的“紧张的战斗氛围”这类句子不进树；要进，必须带 `model`、`confidence`、`verified`。

### 3.4 可编辑投影（只含声音的 `film.html`）

```html
<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=1920, height=1080"></head>
<body>
<section data-audio="speech" data-source="vad+asr" data-confidence="candidate">
  <audio id="vo-1" src="stems/voice.wav#t=0.57,5.96" at="0.57" volume="0.9"
         overrides='[{"fade":[0.05,0.1]}]'></audio>
</section>
<section data-audio="music" data-source="rules" data-confidence="estimated">
  <audio id="bed" src="stems/music.wav" at="0" volume="0.35"></audio>
</section>
</body>
</html>
```

要点：

- `data-audio` / `data-source` / `data-confidence` 对 film 无意义，只给人和 Agent 看，不破坏协议。
- `fade` 走 clip 自己的 `overrides`，不是新属性。
- 只含声音的 film 按 SPEC 是合法 film：没有画面的时刻是黑场，声音照常混合与导出。
- **ducking 表达不了**：音乐在语音下自动降 6 dB，需要预处理成 stem 的增益自动化，或者等协议加 processor。v0 树若写 `duck`，必须同时说明“渲染端未实现”，否则就是承诺不了的能力。

**本机已验证**：把上面的示例交给严格解析器 `readFilmFile()`，返回 0 个 problems，并解析出两条 track、两个 clip，保留 `data-audio`，正确读出 `src`、`time: [0.57, 5.96]`、`at`、`volume` 与 `overrides[].fade`。也就是说，P1 的“只含声音的 film”不是设想，是当前解析器已经接受的合法输入。

### 3.5 规范形式选谁

| 形式 | 用途 | 不建议 |
| --- | --- | --- |
| `audio-map.json` | 缓存、版本、区间查询、跨工具 | 手改；它是派生物 |
| 文本投影 | LLM 上下文、人读 | 当唯一存储；丢精度 |
| 只含声音的 `film.html` | Studio 编辑、渲染、Agent 改写 | 当分析事实的来源；HTML 不适合承载置信度与词 |

**建议：JSON 为规范形式，文本与 HTML 都是从它生成的投影。** 不要让 LLM 从 HTML 里“读事实”，也不要让编辑器解析 JSON 当时间线；各有各的入口。

## 4. 逐层可逆性

| 层 | 逆向操作 | 实测证据（RES-003 / RES-005） | 结论 | 树里怎么写 |
| --- | --- | --- | --- | --- |
| L0 物理量 | 测时长、LUFS、true peak、LRA | 17 段稳定；静音 −70 LUFS 可辨 | **可逆** | `exact`，直接写 |
| L1 时间分段 | VAD + 静音 + 能量/频谱规则 | 语音时间召回 87.2%、精确 98.5%；边界 F1@±0.3 s **0.652**（草案 0.90） | **部分可逆** | 区域给 `estimated`；边界标 `±0.3s` |
| L2 语音语义 | ASR + 对齐 | large-v3 docCER 26.7% / 25.9%；产品 31.9% / 33.6%；词起点中位漂移 0.10 s，词终点不可用 | **候选** | 文本 + `conf`；不得称逐字真值 |
| L3 音乐结构 | BPM、拍点、段落、hook | BPM 换 `start_bpm=60` 全部近似减半（57.4–74.9）；分辨率改变 BPM 最多 3.4；无人工真值。成品音乐实测（§4.1）能给出 9 段与 4 个 hook 候选，两个边界与强拍偏差 ≤ 0.02 s，但段落与 hook 仍无真值 | **估计** | `grid`、段落、hook 一律 `estimated`；不吸附切点 |
| L4 声音事件 | AudioSet 分类 | 纯音乐/成片 top-1 主要是 Music/Speech/Silence；Aircraft 最高 7.2%、Explosion 32.0%、Boom 43.5%，未达到 0.70 | **不可断言** | 默认 `unknown`；只有过阈值的才写标签 |
| L5 音画关系 | 切点-拍点、画内/画外 | 7 次检验无一次 p<0.05；最好 `meme` 55.6% vs 32.3%，p=0.129 | **不可断言** | `relations` 只给原始统计与 `not-significant` |
| 音色/效果 | 分离、反卷积、参数估计 | 未做；混合不可逆 | **不可逆** | 不写；除非有 stem 与原链 |

**一句话**：树能可靠回答“什么时候有声音、是什么大类、多响、文本候选是什么”；不能可靠回答“每个字是什么、拍点在哪、这是什么事件、是否卡点”。

### 4.1 成品音乐实测：6 分 14 秒《Evenflow》（2026-11-24）

上面 109 秒素材是带对白的成片；这一节补上最难的一类：**一首完整的、有配器与人声的成品音乐**。源文件是 `2026-10-05_15-58-59.mkv`（音乐播放器可视化界面的屏幕录制），时长 374.112 s，正在播放 "Evenflow"，音轨 FLAC 48 kHz 立体声，视频 h264 1920×1200 60 fps。除文件名外没有任何真值。

前 13.6 s 是近乎静音的钟表前奏（混音 −51.0 dB，其它分轨 −60 至 −129 dB），所以下面所有节拍、段落、hook 都是在这首曲子上自动得到的。

**逐层结果**

| 层 | 本次实测 | 判定 |
| --- | --- | --- |
| L0 | −22.1 LUFS，true peak −10.4 dBFS，LRA 11.6；母带无削波余量 | exact |
| L1 | 混音 VAD = 0 s / 374 s；0–13.6 s 与 359.2–374.1 s 为低能量头尾 | 无语音；头尾可判 |
| L2 | 混音 ASR 全为幻觉；vocals stem 上 6 个 VAD 岛（78.1–114.6 s），ASR 只给低置信碎片 | 人声存在，词不可用 |
| L3 | 103.36 BPM（`start_bpm=60` → 63.02），regularity 0.068，164 小节；调性 F#m 23.1 / C#m 22.7 / Bm 22.2 | 全部 `estimated` |
| L3b | 9 段；177.5 s 与 227.5 s 两个边界落在强拍上（偏差 −0.02 s / 0.00 s） | 段落可用，无真值 |
| L4 | AST 只在 0–13.6 s 给出 clock / tick-tock（0.18 / 0.16），其余窗口无可断言项 | 仍不可断言 |
| 分离 | Demucs htdemucs 4.1.0（44.1 kHz，4 stem）：求和与原混音 corr 0.9993，残差 −53.7 dB | 加法分解成立 |

**树（35 行，2,887 字节；完整文件 `out/hook_test_tree.txt`）**

```text
audio "Evenflow"  374.1s  @2026-10-05_15-58-59.mkv
  master  flac 48k stereo | -22.1 LUFS  TP -10.4 dBFS  LRA 11.6 | no limiting (peak -10.4 dB)
  grid    103.36 BPM*  4/4  164 bars  beat 0.580s  regularity 0.068 | *start_bpm=60 -> 63.02 (ambiguous)
  key     F# minor*  (F#m 23.1 / C#m 22.7 / Bm 22.2)
  speech  none | Silero VAD 0/374s on mix | ASR on mix = hallucination only
  stems   demucs htdemucs | sum-vs-mix corr 0.9993, residual -53.7 dB
  form
       0.0-  13.6  intro              mix  -51.0 | voc -128.6 drum  -53.0 bass  -77.5 other  -60.4 | bar    1.9 (off -1.86s)
      13.6-  76.8  build              mix  -33.0 | voc  -98.2 drum  -46.1 bass  -57.3 other  -36.6 | bar   13.1 (off +0.52s)
      76.8- 126.2  vocal A            mix  -29.5 | voc  -37.4 drum  -45.1 bass  -39.2 other  -36.6 | bar   77.1 (off -0.26s)
     126.2- 177.5  climax 1           mix  -25.4 | voc  -86.2 drum  -40.0 bass  -37.9 other  -29.2 | bar  125.1 (off +1.14s)
     177.5- 227.5  vocal B / climax 2 mix  -24.5 | voc  -31.7 drum  -43.1 bass  -45.7 other  -29.4 | bar  177.5 (off -0.02s)
     227.5- 293.9  breakdown          mix  -27.5 | voc  -78.1 drum  -35.7 bass  -56.1 other  -31.2 | bar  227.5 (off +0.00s)
     293.9- 338.8  climax 3           mix  -24.6 | voc  -34.8 drum  -41.5 bass  -49.4 other  -29.6 | bar  292.9 (off +1.01s)
     338.8- 359.2  tail               mix  -25.9 | voc  -46.2 drum  -41.1 bass  -42.4 other  -29.7 | bar  338.3 (off +0.53s)
     359.2- 374.1  outro              mix  -52.4 | voc -140.9 drum  -98.1 bass  -68.5 other  -61.6 | bar  358.7 (off +0.52s)
  hooks
    H1   177.5- 227.5  vocal B / climax 2 score  6.10  mix  -24.5  voc  -31.7  win  189.5- 205.5 (-24.4)  [loudest sustained section]
    H2   293.9- 338.8  climax 3           score  6.08  mix  -24.6  voc  -34.8  win  309.5- 325.5 (-24.2)  [high energy + vocal stem active]
    H3    76.8- 126.2  vocal A            score  5.10  mix  -29.5  voc  -37.4  win   95.5- 111.5 (-28.8)  [high energy + vocal stem active]
    H4   126.2- 177.5  climax 1           score  3.92  mix  -25.4  voc  -86.2  win  160.5- 176.5 (-24.3)  [high energy instrumental climax]
  vocals
    active  76.8-126.2  level with bed (-37.4 vs -36.6 dB)
    active  177.5-227.5 (-31.7 vs -29.4)
    active  293.9-338.8 (-34.8 vs -29.6)
    vad     6 speech-like islands 78.1-114.6 s (vocals stem only)
    asr     fragments only 77-115 s, low confidence: "Riding the endless sky" /
            "With the sunrise cut on..." / "And I trust that..." (unstable)
    note    other windows -> "Thank you" / "(c) transcript ..." (hallucination)
  sfx
    0-13.6   clock / tick-tock (AST .18/.16) over a 48 dB-silent bed
  facts
    tempo/key/boundaries = estimated; vocal identity = unknown; no ground truth
  unrecoverable
    exact instruments, exact lyrics, chord voicing, mix chain, source samples
```

**读数**

1. **结构边界比预期准。** 九个段落里有四个边界直接落在自动检测的强拍上（177.5 s 偏差 −0.02 s，227.5 s 为 0.00 s），说明 103.36 BPM 网格的相位是可用的。另外两个边界（126.2 s、293.9 s）差约一拍（+1.14 s / +1.01 s），所以边界仍标 `estimated`，允许 ±1 小节。
2. **hook 排序是能量代理，不是“抓耳”判定。** H1 6.10 与 H2 6.08 实际并列；H4 是纯器乐高潮（vocals −86 dB），说明“副歌 hook”与“drop”可以通过 vocal 活跃度分开，但当前分数没有建模重复度或记忆点——改用音色做段落特征后，段落之间的相似度低于阈值，重复计数为 0（chroma 上则饱和，所有段落都像 A）。这是方法边界，不是实现 bug。
3. **人声分轨“测得到、听不清”。** 人声只在 3 段活跃，且与伴奏电平几乎持平（如 −31.7 vs −29.4 dB），说明人声嵌在混音里，不是可分离的清唱。唯一一组可用歌词碎片在 77–115 s，其余窗口输出的是 Whisper 在音乐上的幻觉模板：`Teksting av Nicolai Winther` / `I don't know.` / `Thank you for watching.` / `© transcript Emily Beynon`。树里这些只能记成 `hallucination`，不能当歌词。
4. **前奏是真实音效。** 0–13.6 s 在 48 dB 的静音底上出现 clock / tick-tock 标签，这是本曲唯一有事件证据的段落；它同时说明 L4 在“干净、孤立”的声音上仍可过阈值，只是整段音乐上过不了。
5. **母带余量足够。** true peak −10.4 dBFS、无 limiting，意味着直接裁切 hook 片段不会削波，重排时也留有 10 dB 的再处理空间。

### 4.2 只做“识别高潮片段并复用”够不够

把需求拆成两件事看：

| 需求 | 现在有什么（§4.1 实测） | 够不够 | 差什么 |
| --- | --- | --- | --- |
| 找出高潮段 | 9 段结构 + 能量曲线 + stem 活跃度 + 16 s 窗口（189.5 / 309.5 / 95.5 / 160.5 s） | **够用于候选列表** | 无人工真值；H1/H2 并列；边界 ±1 小节 |
| 判断哪段更抓耳 | 能量 + 人声在场 | **不够** | 缺显著性 / 重复度 / 记忆点模型；本曲 4 段没有可测重复 |
| 剪出来直接用（二创） | 切点、淡入淡出、母带余量、明确版权前提 | **够** | 需授权；短片段的行为需产品侧规则 |
| 分轨重排 | 4 stem、逐段电平、加法可重建（0.9993） | **基本够** | 分离有泄漏；原混音处理链未恢复 |
| 重新生成 / 翻唱对齐 | BPM（八度待定）、调性 top-3、段落与能量目标 | **只能当提示词** | BPM 与调性未消歧，需人工确认 |

结论：**如果目标是“找到高潮段并把它用作剪辑素材”，当前分析已经够用**——候选段、具体 16 秒窗口、切点与电平都有，且在这个素材上自洽。**如果目标是“自动排序哪段最适合复用 / 判断它为什么抓耳”，还不够**，因为 hook 分数只是能量代理，没有显著性模型与人工标注；H1 与 H2 的 0.02 差距没有意义。

要把“够用”变成“可交付”，最小补齐是：

1. 用 5–10 首有分段标注的曲子，测段落边界与 hook 排序的准确率，校准阈值；
2. 给 hook 分数加重复度（先解决段落相似度阈值，再数重复），或直接用副歌识别模型；
3. 在复用侧明确“原曲片段”与“分离 stem”的许可与音质边界，写进产品文案。

和弦 / 低音 / 旋律 / 动机的评测与实现流程见 [PLAN-2026-11-24-music-reading-probe](../plans/2026-11-24-music-reading-probe.zh-CN.md)。

## 5. 闭环：树 → 声音

正向“树 → 声音”不是问题：它就是 `mix()` / `renderSound()` 今天做的事，每部 film 都在跑。真正要定义的是**逆向的验收**，有两种闭环：

### 5.1 描述闭环（不重新合成）

参考音频 → 树 → 问题集（谁在什么时候说话、哪里是音乐、哪里静音、有没有 AI 声明、响度多少）。验收：

- 语音：CER（同一参考 VTT）与边界 F1；
- 结构：music/silence 区间与人工标注的 F1；
- 事件：precision@k（只有过阈值才有意义）；
- 幻觉：没有证据的断言数必须为 0。

RES-003 已给出这条闭环的基线：边界 F1 0.652、中文 CER 25.9–33.6%、事件与拍点不达标。**P0 的承诺只能建立在这组数字上。**

### 5.2 重排闭环（有 stem 时）

参考音频 → 分离/已有 stem → 树 → 只含声音的 `film.html` → 渲染 → 与参考比较。验收指标（草案，尚无实测）：

- 短期响度包络（100 ms 窗）RMSE ≤ 3 LU；
- 区域边界 F1 ≥ 0.9（对人工构造的测试素材）；
- 语音重转写 CER 不比单次转写恶化超过 5 个百分点；
- 若参考有拍点标注，拍点相位误差 ≤ 50 ms；
- 有 stem 真值时，逐 stem SI-SDR。

代价与限制：

- Demucs CPU 约 1.5× 时长（RES-001），4 条 stem 让素材体积与缓存翻倍。本项目已在 GPU 上跑通一次 6 分 14 秒素材（htdemucs 4.1.0，44.1 kHz；4 stem 求和相关 0.9993、残差 −53.7 dB）；CPU 路径与本项目语料上的 SI-SDR 仍未测。
- 分离不是完美：人声与伴奏互相泄漏，混响与重叠说话无法完全拆开。
- 即便分离成功，原混音里的 EQ、压缩、混响、自动化也已丢失；重排得到的是“同结构的新混音”，不是原混音。

**这就是产品必须区分“拆解”和“同款复刻”的原因。** 拆解只对已有分轨成立；对混合成品，输出是“结构 + 候选文本 + 建议”，不是原始工程。

## 6. 文本成本与上下文预算

| 指标 | 数值 |
| --- | --- |
| 素材时长 | 109.433 s |
| 树 | 50 行 / 2,205 字符 / 2,470 字节 / 约 630 tokens |
| 同一 run 的 ASR JSON | 12,681 字节 |
| 压缩比 | 5.1× |
| 语音区域 | 21 条（另有 9 条 AI 声明单独成流） |
| 音乐区域 | 16 段（3 秒网格，估计） |
| 事件窗口 | 11 个（10 秒窗） |

§4.1 的成品音乐（374 s）是另一种形态：树 **35 行 / 2,887 字节**，而同 run 的 `audio-map.json` 是 **18,088 字节**（含逐 0.5 s 曲线、分轨统计与 novelty 序列）。两者的差距说明：**曲线留在 JSON 当缓存，给 LLM 的文本只需要段落与 hook**。音乐素材的树比同时长的对白树更短，因为没有逐句文本。

10 分钟密集对白按线性外推约 **3–4k tokens**。建议：

- 默认只给**摘要 + 每流前 N 条**（例如每流 20 行），完整树留在磁盘；
- 细节走 `openfilm audio ask <src> --range a-b`，只返回该区间；
- 不要把整库的树拼进一个提示词；按素材/时间段检索。

## 7. 风险与失败模式

1. **语义幻觉。** LALM 的“紧张氛围/飞机掠过”最容易写成事实。规则：LALM 只生成候选标签，必须带 `model/confidence/verified`，未验证不进树。
2. **过度信任 ASR。** docCER 25.9–33.6% 意味着每 3–4 个字就可能有 1 个错；树里的文本必须标 `candidate`，引用要带时间与不确定性。
3. **互斥 kind 的误导。** 说话时有 BGM 是常态；树必须允许 `speech` 与 `music` 并发，不能用单一 `kind` 覆盖。
4. **拍点吸附。** 在拍点 F1 达标前，不要自动把切点吸附到拍点；`estimated` 就是 `estimated`。
5. **承诺渲染端做不到的事。** `duck`、EQ、压缩在现有 `film.html` 里没有原语；树里出现就必须标“未实现”，或者先加 processor。
6. **两份真相。** JSON 与 HTML 同时手改会漂移；规定 JSON 为规范形式，HTML 只由导出器生成。
7. **上下文膨胀。** 长素材的逐词树会淹没提示词；用摘要 + 区间查询，不做整库拼接。
8. **隐私与许可。** 云端 LALM 要说明上传内容与费用；Demucs/Beat This! 的许可与运行环境（Python/PyTorch）与产品 WASM 栈不一致，落地前要单独评估。

## 8. 产品路径

| 阶段 | 内容 | 产出 | 退出指标 |
| --- | --- | --- | --- |
| P0 | `audio-map.json` v0 + 文本投影 + `openfilm audio map/text` + `look --json` 警告 | 结构事实、候选文本、方法/置信度 | 无 `.vtt` 时能回答“何时说话/音乐/静音、多响、有无 AI 声明”；边界 F1 与 CER 如实标注不达标 |
| P1 | 只含声音的 `film.html` 投影 + `openfilm audio ask --range` + Studio 时间线显示 | 可编辑投影、区间查询 | 树可被导出为合法 film 并渲染；区间查询返回时间与 `src` |
| P2 | 可选 stem 分离 + 重排闭环评测 + `duck` 方案 | 分离缓存、闭环报告、ducking 设计 | 重排指标达到草案阈值，或明确“只做描述” |

涉及模块（与 SPEC-010 §5.6 对齐）：

- `packages/openfilm/src/audio-map.mjs`（新）：分析、缓存、查询、警告；
- `packages/openfilm/src/audio-map-text.mjs`（新，或并入上者）：确定性文本投影；
- `packages/openfilm/src/audio-film.mjs`（新，P1）：JSON → 只含声音的 `film.html`；
- `packages/openfilm/src/look-json.mjs`：`audio-not-analyzed` / `transcript-stale` / `beats-not-analyzed` / `audio-claim-unverified`；
- `packages/openfilm/studio/server/get.mjs`：`audio map|text|ask` verb 与超时；
- 模型条目：VAD（Silero ONNX）、可选事件/拍点；都走 `local-models.json` 的 SHA-256 校验。

**不建议**在 v0 改 `film.html` 协议；`data-*` 与 sidecar 已经够用。ducking/EQ 若要做，单独走 spec。

## 9. 开放问题

1. Demucs 在本项目语料上的分离质量（SI-SDR、对语音 CER 的影响）是多少？值不值得引入 Python/PyTorch 依赖？
2. 重排闭环的阈值定在哪？“同结构”到什么程度算可接受？
3. LLM 直接编辑树与直接编辑 `film.html`，哪个更少出错？需要 A/B。
4. `duck` 用预烘焙的增益自动化、注册 processor，还是协议新原语？三者的可编辑性与成本不同。
5. 树放在素材级还是影片级？参考片是一个混合文件，成片是多个 clip 的求和；两者的 `audio-map` 语义要分开。
6. 10 分钟以上素材的增量分析与缓存失效：VAD/ASR 分段能否复用？
7. 中文逐字时间在树上是否完全不写？如果写，必须标“插值/不可信”，否则又会回到 RES-005 的逐句 CER 伪影。

## 10. 复现

### 10.1 脚本与输出

| 脚本 | 作用 | 输出 |
| --- | --- | --- |
| `.dev/audio-research/audio_tree.py` | 把 `l0l1.json` + `asr_large.json` + `ast.json` + `beats.json` + `cut_beat.json` 渲染成文本树，统计行数/字符/token | `out/audio_tree_project_wingman.txt` |
| `.dev/audio-research/hook_probe.py` | 成品音乐的 L0/L1、beat 网格、novelty 边界、8 s 重复块、能量落点、AST 10 s 窗 | `out/hook_probe.json`、`out/hook_test_sheet.png` |
| `.dev/audio-research/structure_probe.py` | 两种 `start_bpm` 的网格、下拍相位、8 小节段、A/B/C 重复标签 | `out/structure.json` |
| `.dev/audio-research/segment_v2.py` | 音色特征（MFCC + 频带 + centroid）的分段与 hook 排序；chroma 在循环和弦上会饱和，故不用 | `out/segments_v2.json` |
| `.dev/audio-research/stem_probe.py` | 每条 stem 的 RMS 曲线、活跃区间、频谱特征 | `out/stems.json` |
| `.dev/audio-research/build_hook_tree.py` | 汇总以上结果 + 分离 stem，生成段落 / hook / 树与 `audio-map.json` | `out/hook_test_tree.txt`、`out/hook_test_audio_map.json` |

成品音乐流水线（先分离，再分析；中间 wav 与 stem 在 `.dev/audio-research/wav/` 与 `out/demucs/`）：

```bash
cd .dev/audio-research
python -m demucs -n htdemucs --repo out/demucs_repo -d cuda -o out/demucs wav/hook_test_48k.wav
python hook_probe.py && python structure_probe.py && python segment_v2.py
python stem_probe.py && python build_hook_tree.py
# out/hook_test_tree.txt: 35 lines, 2,887 bytes
```

`--repo out/demucs_repo` 是本地权重目录（`htdemucs.yaml` + `955717e8-8726e21a.th`，84,141,911 字节），用来绕开 HF 下载；校验方式见 §10.3。

```bash
cd .dev/audio-research
python audio_tree.py project_wingman
# out/audio_tree_project_wingman.txt: 50 lines, 2205 chars (104 cjk), ~629 tokens
```

只含声音的 `film.html` 示例用 `readFilmFile()` 验证（在 `packages/openfilm` 下）：

```bash
node --input-type=module -e "import {readFilmFile} from './src/film-doc.mjs'; const r=readFilmFile(\`…示例 HTML…\`); console.log(r.problems)"
# []
```

### 10.2 输入来源

- `out/l0l1.json`：17 段素材的 L0/L1（RES-003）；
- `out/asr_large.json`：faster-whisper large-v3 + VAD 的 `project_wingman` 运行；
- `out/ast.json`：AST AudioSet 10 秒窗；
- `out/beats.json` / `out/cut_beat.json`：librosa 拍点与切点统计；
- `2026-10-05_15-58-59.mkv`：6 分 14 秒成品音乐（§4.1），音频为 FLAC 48 kHz 立体声；
- `out/demucs/htdemucs/hook_test_48k/{vocals,drums,bass,other}.wav`：htdemucs 分离结果（44.1 kHz）；
- `out/hook_probe.json`、`out/segments_v2.json`、`out/structure.json`、`out/stems.json`：§4.1 的中间事实。

### 10.3 版本

- ffmpeg 9.0.1；faster-whisper 1.2.1 + ctranslate2 4.8.1；transformers 4.57.6（AST）；librosa 0.11.0；demucs 4.1.0（htdemucs 权重 sha256 前缀 `8726e21a`）。
- Node v24.19.0；Windows 11。
- 本树用的是 RES-003 的 CUDA 路径，不是产品 WASM 路径；产品路径的差异见 RES-005。

## 11. 和声 / 旋律实测（2026-11-24 探针）

计划：[`PLAN-2026-11-24-music-reading-probe`](../plans/2026-11-24-music-reading-probe.zh-CN.md)。全部代码与产物在 `.dev/audio-research/`，未进 git。

**合成基准（24 首，8 首 hold-out）**

- 基准构建 202 项检查 0 失败；和弦消融 108 个配置中 24 个并列逐小节根音 1.000，最差 0.832，基准已饱和。
- 和弦 / 低音 hold-out：冻结默认 `other` 配置逐拍 / 逐小节根音 1.000、性质 1.000、边界 F1 1.000、低音 onset/note F1 1.000（`exact`，仅对合成真值，且使用真值拍网格）；`mix` 配置逐拍根音 0.994，作为并列配置的对照保留。
- 旋律 hold-out：RPA 0.9999、音符 F1 0.890、动机出现召回 1.000（`exact`，仅对合成真值）。

**真实曲目（374 s 成品音乐）**

- 和弦：103.359 BPM / 640 拍 / 160 小节；4 小节 loop `E–F#m–A–A` ×4 从第 78 小节；小节 conf 中位 0.314，86.3% 的小节 <0.5。
- 没有人工和弦 / 低音标注（模板 `annotations/evenflow.yaml` 为 0/25 小节、0/104 拍），真实根音、性质、旋律 RPA 全部 `unavailable`。
- 稳定性（§5.4）：同网格换 chroma 源逐拍根音翻转 21.4%；`start_bpm=60` 锁到 51.68 BPM，翻转 42.9–43.1%。没有 ≤10% 的配置，真实和声只能记 `hypothesis`。
- 调性（H4）：120 网格 F# minor 0.964 / C# minor 0.731 / B minor 0.730，margin 0.2328；60 网格 `other` 第二名变为 B minor，margin 0.0344。结论写 F# minor，档位 `estimated`，不写唯一确定调性。
- 旋律：守卫通过（voicedRatio 0.52 / f0Stability 1.00），但非 vocal 段仍有 0.807 音符/秒、中位 MIDI 54.2；vocal 段仅 1.686 音符/秒、中位 MIDI 72.2。守卫没有定位人声，真实旋律记 `hypothesis`。
- 动机：10 个检测结果中 4 个两次出现都在已知 vocal 段内，但未经人耳复核，只能叫候选（`out/melody_review_real.md`）。
- 交叉校验：vocal 段 244 个旋律音中 167 个（68.4%）不在预测和弦音内，超过 40% 警戒线，至少一方不可靠。

**决策**：合成侧方法可用；真实侧因无人标注、稳定性不通过（21.4% / 42.9–43.1% 翻转）与真实置信度无法校准，**不进入树**（T9/T15 不做），不改 `audio-map.json`、`film.html` 或 Studio UI。合成校准只对 `mix` 配置不通过（gap 0.275–0.460）；冻结默认 `other` 的 gap 为 0.132–0.222（1 桶仅 3 个样本），但基准饱和，不能替代真实校准。若后续只有一位标注者，结论必须写明“单人标注，无一致性数据”。

完整表格、误差候选与复现命令：`.dev/audio-research/out/music-reading-report.md`。

## 12. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-24 | 初稿 | 回答“音频能否像 film.html 一样逆向为可读树/代码”：给出三层表示、逐层可逆边界、两种闭环、文本成本与产品路径 |
| 2026-11-24 | 补 §4.1 / §4.2 与结论 11 | 成品音乐全链路实测（6 分 14 秒，Demucs 分离 + 段落 / hook 树），并回答“只做 hook 识别与复用是否够用” |
| 2026-11-24 | 补 §11 和声 / 旋律实测 | 执行 `PLAN-2026-11-24-music-reading-probe`：合成基准通过，真实侧无人标注、稳定性与校准不通过，暂不集成 |
| 2026-11-24 | 复核补记 | 原 hold-out 跑的是排序首选 `mix` 而非冻结默认 `other`；补跑默认配置后指标 1.000、校准 gap 0.132–0.222。真实侧结论与“不集成”不变 |
