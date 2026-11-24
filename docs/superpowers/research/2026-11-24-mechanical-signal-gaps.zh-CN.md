---
id: RES-011
title: 机械信号差距：library init 还能确定性多拿到什么
type: research
status: 调研中
date: 2026-11-24
related: [SPEC-013, R-513, R-511, R-512, RES-010, RES-009]
---

# 机械信号差距：library init 还能确定性多拿到什么

> 范围：只用 ffprobe / ffmpeg / 文件元数据 / 确定性 DSP；不含模型、不含云调用。
> 基线：RES-010（`docs/superpowers/research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md`）：234 个视频+音频文件 → 113 个唯一 sha（121 个重复），195 张卡，冷启动 399,317 ms，热启动 1,266 ms，合计 5.518 s/媒体分钟。
> 实测环境：Windows 11，ffmpeg/ffprobe 9.0.1-full_build-www.gyan.dev，Node v24.19.0，worktree HEAD `82f1d77`。真实项目只读；所有 ffmpeg 产物写在 `%TEMP%\of-mech\`。
> 语料：项目内 350 个媒体文件 = 161 视频 + 73 音频 + 116 图片。RES-010 的 234 正是“视频+音频”，116 张图片被计数但从未进卡。

一句话结论：现有 init 已经能回答“它是什么编码/多长/什么颜色”，但还回答不了“它能不能用、是不是同一份素材、镜头/音乐怎么组织”。最大的机械收益不是加模型，而是**把已经付过一次解码费的帧和 PCM 复用起来**，同时**把已经被 ffprobe 读出来又丢掉的元数据留下来**。

---

## 1. 结论：P0 / P1 / P2 清单

### P0（6 项，建议进 library init 的第一批）

| 编号 | 差距 | 机械信号 | 实现 | 单分钟成本（增量） | 优先级 | 验收 |
|---|---|---|---|---|---|---|
| P0-1 | tech 只留 9 个字段；FLAC 封面被当成视频；71/161 个视频无色彩标签却无告警 | bitrate、nb_frames/duration_ts、pix_fmt、SAR/DAR、rotation、field_order、chroma_location、channel_layout、sample_fmt、容器/流 tags、attached_pic、`mp4_data_incomplete` | 一次 `ffprobe -show_format -show_streams -of json`（29 ms），选流时排除 `disposition.attached_pic` | +0.02 s/min | P0 | 161 文件普查：71 个标 `color-untagged`，9 个带封面流的音频不再产出 480×480 mjpeg tech，6 个 `bitDepth:null` 补成 8 |
| P0-2 | 颜色统计/调色板只看前 48 秒；镜头切点独立全解码；完全没有 QC | 全片 1 fps 480×270 RGB + 场景分数曲线 + 黑场/冻结/模糊/曝光/黑边 | 一个 `-filter_complex` 里 `split` 出 scene、RGB、QC 三支；`collectFrames` 去掉 `max:48` | 单次 5.18 s/109 s ≈ 2.84 s/min，替换现有 frames+scenes 2.79 s/min，净 **+0.05**；QC 边际 +0.61 s/109 s | P0 | 109.4 s 真实片段：切点 F1 不低于 0.54；颜色统计覆盖全片；合成片段的黑场/冻结/模糊事件误差 ≤0.1 s |
| P0-3 | ebur128 占冷启动 32.2%，而 PCM 已经解过一次；8 k mono PCM 不能算 LUFS | 48 k stereo PCM → LUFS/LRA/sample peak + 削波/DC/相位/立体声/点击 + 静音/起音复用 | `ffmpeg -vn -ac 2 -ar 48000 -f f32le -`，JS 做 BS.1770 K 加权；删掉 `ebur128=peak=true` 全解码 | PCM 解码 163 ms + DSP 401 ms / 109 s ≈ **0.31 s/min**，替换 loudness 1.725 s/min，净 **−1.5 s/min** | P0 | 真实片段 LUFS = −14.30（ebur128 −14.3），LRA 11.07（11.2），sample peak −1.81（true peak −1.7）；8 k 结果 −11.96 必须被拒用 |
| P0-4 | 没有 `cards.json`；没有中性时间线；EDL 里现成的用量/裁切/静音信息完全没用 | 每源：被用次数、被用秒数、裁切区间、静音、首次/末次出现；项目级时间线 | 新增派生 `library-index/0` + `timeline/0`；host adapter 读 `.film/look-pre-render.json` + `media.json` | ≈0（一次 IO） | P0 | 31 clips / 24 sources / 260.5 s 被用 / 7 个 muted / 4 条 `source-audio-dropped` 全部进入索引；删除源后索引可重建 |
| P0-5 | 身份只有 sha256；121 个重复能抓到，但“同内容不同编码/裁切/容器”抓不到；图片根本没卡 | 视频 1 fps 32×32 灰度 pHash（64 bit）；音频 chromaprint；图片 pHash | pHash 作为单次解码的第 4 条分支；音频 chromaprint 与 PCM 同一次解码；比对用 ±12 s 偏移 + 中位 Hamming | 折叠后 +0.10~0.15 s/min；单独跑是 1.48 s/min（不可接受） | P0 | 精确重复距离 0；重编码 p90 ≤8；无关片段中位 26–34。真实项目：9 组 / 31 个“不同 sha 但同画面”候选；图片 36 组精确重复 |
| P0-6 | 116 张图片（占资产 33%）只被计数，不进卡 | 尺寸、alpha、宽高比、ICC、pHash、主色、曝光/对焦、EXIF 方向 | `ffprobe` + 单帧 32×32 灰度/缩略图；`image-card/0` | 一次性约 12–30 s / 116 张（pHash 106 ms/张） | P0 | 74 个图片唯一 sha、36 个精确重复组进入索引；每张有尺寸/宽高比/pHash |

### P1（有用，但可以排第二批）

| 编号 | 差距 | 信号 | 实现 | 成本 | 验收 |
|---|---|---|---|---|---|
| P1-1 | 只有硬切，淡入/淡出/叠化缺失；RES-009 的 7 个漏检里 6 个是 0.4 s 淡入 | `scdet` 每帧分数 + 亮度斜坡 + 黑场 | 一次 `scdet=threshold=0` 拿全片分数曲线，JS 二次判定 | +0.1 s/min（复用 P0-2） | 合成 fade 的起止 ≤0.15 s；真实片段的 20 个视频编辑点 F1 ≥0.54 |
| P1-2 | 没有镜头级统计 | 镜头数、时长分布、最短/最长、运动量、静止比例、每镜头亮度/饱和/主色 | 从 P0-2 的切点+帧直接算 | ≈0 | 20 个编辑点 → 21 个镜头；时长直方图与 EDL 一致 |
| P1-3 | tempo 208.333 出现 24 次、88/108 二义、18 个无脉冲 | onset 包络 → 梳状/DP 节拍网格、beatTimes、confidence | 复用 tempo 的 onset envelope；Ellis DP beat tracker | +0.1~0.2 s/min | 合成 120 BPM 点击误差 ≤20 ms；真实片段不再输出 208.333 |
| P1-4 | SAR/旋转/遮幅/色彩空间没有规范化 | 显示宽高比、有效画面、建议变换 | 从 tech + 帧边界检测（JS），必要时 `cropdetect` 仅作校验 | ≈0（JS）；`cropdetect` 1.51 s/min 不默认跑 | 967:960 文件输出 DAR 967:540 与“非方形像素”告警；1080×1920 输出 vertical |
| P1-5 | 音频只有响度/静音/声像粗判 | 削波、DC、相位相关、通道不平衡、点击、crest factor | 从 48 k PCM 直接算 | ≈0（P0-3 的 DSP 内） | 合成反相/削波/DC 各自触发；真实片段 phase 与 stereo 卡一致 |
| P1-6 | 色彩标签缺失时静默假设 | `color-untagged`、`assumed-bt709`、10-bit/HDR 能力 | tech 告警 + stats 卡标注假设 | ≈0 | 71 个无标签片段全部带告警；不改变现有 Lp 数值 |
| P1-7 | 解码完整性/容器损坏没有记录 | ffmpeg stderr 的 corrupt/invalid 计数、`mp4_data_incomplete` | 主解码时 `-v warning` 收集 | ≈0 | 4 个 `mp4_data_incomplete` 全部标记；0 个误报 |

### P2（可做，但收益/风险比低）

- 颗粒/压缩噪声（`bitplanenoise` 或帧高频能量，1.78 s/min 起）；逐帧熵（`entropy`）；`signalstats`（11.7 s/min，明确不默认跑）。
- HDR/10-bit 真实分析（本语料全是 8-bit yuv420p，无法验证）。
- ICC/EXIF 深度解析、章节/字幕（本语料 0 章节 0 字幕）、`idet` 场序（全 progressive）。
- 镜头类型分类（建立/特写/空镜）——机械特征可做弱标签，但不建议当事实。
- 音频 downbeat/小节——机械可给候选，可靠性不足，标 P2。

---

## 2. 现有能力的精确短板（配 RES-010 / 代码事实）

### 2.1 tech 只保留 9 个字段

`packages/breakdown/src/schema/source.mjs` 的 `TechSchema` 只有 `width/height/fps/codec/primaries/transfer/range/bitDepth/audio{sr,ch,codec}`，而且是 `strictObject`。`techFromFfprobe`（`providers/ffmpeg.mjs:59`）只抄这些。被丢掉的、ffprobe 已经付过解析成本的字段包括：

- 容器：`format.bit_rate`、`format.duration`、`nb_streams`、`format.tags`；
- 视频流：`profile`、`pix_fmt`、`coded_width/height`、`sample_aspect_ratio`、`display_aspect_ratio`、`r_frame_rate`（与 avg 不同即 VFR 嫌疑）、`nb_frames`、`duration_ts`、`time_base`、`chroma_location`、`field_order`、`has_b_frames`、`level`、`rotation/side_data`、`disposition.attached_pic`；
- 音频流：`channel_layout`、`sample_fmt`、`bit_rate`、`bits_per_sample`；
- 流/容器 tags：`creation_time`、`comment`、`AIGC`、`LvMetaInfo`、`UserComment`、FLAC 的 `ALBUM/ARTIST/TITLE/TRACK/KGHASH`、`mp4_data_incomplete`。

普查（350 文件，`census-query2.mjs`）里这些“已有但被丢”的量：

| 事实 | 数量 | 备注 |
|---|---|---|
| 视频缺全部 4 个色彩标签 | **71 / 161** | range/space/transfer/primaries 同时缺；不是个别文件 |
| 非整数 fps | 34 / 161 | 如 `14460/601`、`1506250003/62760417`；tech 舍入到 3 位后仍可用，但会掩盖 VFR |
| SAR ≠ 1:1 | **1** | `967:960`，1280×720，DAR 967:540 |
| 竖屏 | 1 | 1080×1920 |
| bitDepth 解析为 null | 6 | `yuv420p` 没有 `p10` 后缀就推不出 8，应默认 8 |
| `AIGC` tag | 71 | 生成式素材标记，完全没进卡 |
| `creation_time` | 79 | 可做时间线/批次聚类 |
| `comment` / `LvMetaInfo` / `UserComment` | 40 / 33 / 33 | 可能是生成提示词/模型参数，至少应保留摘要 |
| `mp4_data_incomplete` | 4 | `空中charge`、`空中zero`、`空战zero`、`[正片v1]空战zero`；是可解释的“文件不完整”信号 |
| FLAC 音乐 tags | 6 文件 | ALBUM/ARTIST/TITLE/TRACK/DISC/KGHASH，全部丢弃 |
| 音频容器内有额外流 | **9** | 5 个 FLAC + 4 个 MP3；已确认 FLAC 的 `attached_pic` 是 mjpeg 480×480；见 2.2 |
| 章节 / 字幕 / rotation / 场序 | 0 / 0 / 0 / 全 progressive | 本语料没有，不代表其他项目没有 |

### 2.2 `techFromFfprobe` 选错流（真实、可复现）

```js
const video = (info.streams ?? []).find((s) => s.codec_type === 'video');
```

没有排除 `attached_pic`。对 FLAC：

```
$ ffprobe -show_entries stream=index,codec_type,width,height:stream_disposition=attached_pic -of json "…/小林启树 - Awakening.flac"
stream 0: codec_type=audio
stream 1: codec_type=video, codec=mjpeg, 480x480, attached_pic=1
```

结果：音频卡的 `tech` 里出现 480×480、codec=`mjpeg` 的“视频”，`bitDepth` 也可能是 8；这不是音频卡该有的形状。9 个带封面流的文件都会受影响。修法是 `find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)`。

### 2.3 颜色统计只看前 48 秒

`context.mjs:45`：

```js
const merged = { max: Number(params.maxFrames ?? 48), ...opts };
```

`collectFrames`（`frames.mjs`）是“拿到第 max 帧就 break”，不是抽样到全片。1 fps 时 `maxFrames:48` = **只分析前 48 秒**。109.4 s 的 `project_wingman.mp4` 只有 44% 进入 stats/palette；对 4 分钟素材只有 20%。这解释了为什么“全片颜色统计”看起来没问题：它其实只统计了开头。

### 2.4 镜头切点：能抓到硬切，抓不到淡入淡出

用 EDL 的 **20 个视频编辑点**（不是 31 个 clip；其中 10 个是 VO/BGM 音频点，之前用 29 点评估会误伤精度）复测：

| 方法 | 切点数 | TP | P | R | F1 |
|---|---|---|---|---|---|
| `select='gt(scene,0.3)'` 原生分辨率 | 28 | 13 | .464 | .650 | **.542** |
| `scale=96:54` 后 0.3 | 26 | 13 | .500 | .650 | **.565** |
| 原生 0.4 | 15 | 10 | .667 | .500 | **.571** |
| 原生 0.2 | 54 | 14 | .259 | .700 | .378 |
| 1 fps 帧差（96×54） | 79 | 20 | .253 | 1.000 | .404 |
| 2 fps 帧差（480×270） | 118 | 19 | .161 | .950 | .275 |

结论：
- **降分辨率不省时间**（解码占大头）：96×54 与原生切点几乎相同，时间 3.26 s vs 3.11 s；640×360/320×180 更是一模一样。
- **帧差不能替代全量 scene**：1 fps 帧差召回 100%，但 79 个候选里只有 20 个真，近真值 p50 0.736 vs 别处 p99 0.946，阈值不可分。这也说明“用已采样帧免费算切点”是个伪优化。
- 真正缺的是淡入/淡出/叠化：RES-009 的 7 个漏检里 6 个是 0.4 s 淡入；降低阈值只会增加 FP（0.2 时 F1 .378）。需要单独的亮度斜坡/分数平台判定。

### 2.5 响度：ebur128 是最大单项成本，但 PCM 已经解过

RES-010：`loudness 124,851 ms = 32.2%`，`pcm 21,395 ms = 5.5%`；scenes+loudness 合计 62.8%。而实测 PCM 解码在 8 k 和 48 k 几乎一样：

```
pcm 8k mono   -> null  106 ms  (0.06 s/min)
pcm 48k stereo-> null  163 ms  (0.09 s/min)
ebur128 peak=true     3012 ms  (1.65 s/min)
```

JS 实现 BS.1770（48 k，K 加权 + 400 ms/100 ms 门控 + 相对门限）在这条 109.4 s 片段上：

```
48kHz 2ch: LUFS=-14.30 LRA=11.07 samplePeak=-1.81 dBFS | decode=163ms dsp=401ms
 8kHz 2ch: LUFS=-11.96（错误，不能用于响度）
48kHz 1ch: LUFS=-15.37（错误，单声道丢了一个通道）
```

所以：**48 k stereo 是硬要求；DSP 约 0.22 s/min，替换 1.65–1.91 s/min。** 注意 sample peak −1.81 vs ebur128 true peak −1.7，差 0.11 dB；需要 true peak 时再做 4× 过采样（见 §6）。

### 2.6 没有任何 QC

`colorCardCaps = ['shots','stats','palette']`，`audioCardCaps = ['probeAudio','loudness','silence','stereo','hpss','onset','tempo','music_activity']`。没有黑场、冻结、模糊、曝光、黑边、削波、DC、相位、解码错误。于是卡片能说“这是 1080p 24fps 的航拍”，但不能说“这 3 秒是黑场 / 这镜头虚焦 / 这条音轨削波”。

实测这些 filter 单独跑都要一次完整解码，**绝不能逐个 spawn**：

| filter | 109.4 s 片段 | s/min |
|---|---|---|
| `blackdetect` | 3,076 ms | 1.69 |
| `freezedetect` | 2,989 ms | 1.64 |
| `blurdetect` @480×270 1 fps | 3,475 ms | 1.91 |
| `cropdetect` 1 fps | 2,760 ms | 1.51 |
| `entropy+bitplanenoise` @480×270 1 fps | 3,252 ms | 1.78 |
| `signalstats` 全片 | 21,307 ms | 11.70 |
| `astats` | 3,814 ms | 2.09 |
| `loudnorm` | 5,087 ms | 2.79 |

正确做法是像 P0-2 那样**共用一次解码**。实测 `split` 三支（scene + 1 fps 480×270 RGB + QC）总计 5,184 ms，仅比单独 scene（4,576 ms 同一轮）多 608 ms。QC 的边际成本因此是 **+0.33 s/min**，不是 5 s/min。

### 2.7 模糊指标在 96×54 完全失效

合成对照（同一 1080p 片段，一份 sharp、一份 `gblur`）：

| 分辨率 | sharp `blurdetect` | blurred `blurdetect` | 可分？ | varLap sharp | varLap blurred |
|---|---|---|---|---|---|
| 96×54 | 4.876 | 4.891 | **否** | 1133.6 | 880.6 |
| 480×270 | 4.991 | 6.479 | 是 | 189.4 | 25.4 |
| 960×540 | 未记录精确值 | 未记录精确值 | 更好（分离度更大） | — | — |

现有 stats 用的是 96×54 帧；**在这上面加 focus 检测是无效的**。必须把 QC 帧提到 480×270（相对 96×54 的 48 帧只多 2.5% 时间；全片 1 fps 也只多约 0.6 s），或者直接用 varLap（分离度 7.5×，且零额外解码）。

### 2.8 身份：sha256 只解决“字节相同”

- 234 个视频+音频文件 → 113 唯一，121 个重复：这部分 sha256 做得很好。
- 但 161 个视频文件 → 87 个唯一 sha；对其中 61 个 ≥8 s 的视频做 1 fps pHash 后，**≤4 中位距离得到 9 组、覆盖 31 个不同 sha 的文件**。也就是说至少 31 个“字节不同”的视频在画面上是同一份素材（重编码、改容器、裁切、不同导出），sha256 完全看不见。
- 典型组：
  - `c2t / 空中charge / 空中zero / 空战charge / 空战zero`（5 个，中位 0）；
  - `project_wingman.mp4 / wingman_openmotion.mp4`（中位 0，p90 4）；
  - `咬尾参考-1 / assets/derived/dogfight_a.mp4`（导出资产与源素材）；
  - `击落参考 / assets/derived/fall.mp4`；
  - `起飞参考.mkv / 起飞参考.mp4`（同内容换容器）；
  - `3月21日 (2)(1..4)` 四份 + `无声` + `做最优质的战士` 等 10 个文件组成的一簇（**单链接聚类，需复核**，见 §6）。
- 26 个 <8 s 的短视频被排除在 pHash 之外（1 fps 只有 2–7 帧），说明短视频要单独用 `fps=2` 或最少 3 帧策略。

图片更极端：116 个文件只有 **74 个唯一 sha，36 个精确重复组，42 个冗余文件（36%）**。pHASH ≤4 仍是 36 组/81 文件，几乎全是 sha 已经抓到的；只多出 2 个跨 sha 组（`我方飞机/甲板飞机`、云图变体）。所以图片的问题不是“去重算法不够”，而是**根本没进卡**。

### 2.9 读模型：没有索引、没有时间线、没有增量语义

- 证据目录是 `<sha>/<cap>/<paramsHash>.v<n>.json` + `cards/<sha>.<kind>.json`；**根目录没有 index**。
- 当前真实 store 快照：29 个 sha 目录、46 张卡（18 color + 28 audio）、324 个 JSON、475,830 字节（0.46 MB）、0 张孤儿卡、版本最高 v2。与 RES-010 的 113 源/195 卡不同，说明这份 store 被部分重建/换过 scope；**删除与 GC 语义没有在代码里定义**。
- `directory.mjs` 的 `put` 是：`readdir` 找最大版本 → `writeFile` 直接写。没有 tmp+rename，也没有锁；中断可能留下半截 JSON，`readVersion` 没有 try/catch，会直接把该 cap 读崩。
- `materialize` 只在 `!existing || !cachedAll` 时重写 card；如果只改卡片投影而不改 cap 版本，已有卡不会刷新。
- EDL 已经有完整用量：31 clips（21 video + 9 VO + 1 BGM）、24 sources、260.5 s 被用、7 个 muted、4 条 `source-audio-dropped` 警告、mix `-16.9 LUFS / +0.1 dBTP`。`media.json` 还有 31 条 `{fp,size,mtime,kind}`，全部指向存在的文件，7 条未被 EDL 使用。**这些信息今天一条都没进卡。**

### 2.10 音频布局与节拍

- 本语料 73 个音频全部 44.1 kHz / 2 ch（s16 或 fltp），没有 5.1/7.1；但 9 个容器带封面视频流。其他项目若有 5.1/7.1，当前 K 加权不能直接套（见 §6）。
- tempo：RES-010 记录 208.333 出现 24 次、88/108 二义、18 个无脉冲。机械节拍器可以做，但要明确“速度网格”而不是“音乐理解”。

---

## 3. 逐项设计草图

### A. 媒体事实（“这是什么”）

#### A1. tech v2：一次 ffprobe 拿全，选流排除封面

**算**：容器 + 每条流的完整字段 + tags + side_data + disposition。

**怎么算**：

```bash
ffprobe -v error -show_format -show_streams -of json INPUT
```

**成本**：实测 29 ms/文件（10 次最小值），对 5.5 s/min 的基线是 +0.02 s/min。

**精度/边界**：
- 视频流选择：`codec_type === 'video' && !disposition.attached_pic`；没有真视频流时 `warnings += 'no-video-stream'`。
- `bitDepth`：`bits_per_raw_sample` → `pix_fmt` 的 `p(\d{2})` → **默认 8**（本语料 6 个 null 都是 yuv420p）。
- VFR：`r_frame_rate != avg_frame_rate` 或 `|nb_frames - duration*avg_fps| > max(3, 2%*nb_frames)`；本语料 0 个候选，但字段要留。
- 色彩标签缺失：四个字段全缺 → `color-untagged`；不要静默假设，只给 `assumed-bt709` 之类显式标注。
- 旋转：`side_data.rotation` 与 `tags.rotate` 都要读；本语料 0。

**输出**（`source-ref/1` 或 `media-facts/1` 证据）：

```json
{
  "container": "mov,mp4,...", "bitrate": 9882584, "duration": 10.542,
  "video": {
    "index": 0, "codec": "h264", "profile": "Main", "width": 1920, "height": 1080,
    "pixFmt": "yuv420p", "bitDepth": 8, "fps": 30, "rFps": 30, "avgFps": 30,
    "sar": "1:1", "dar": "16:9", "rotation": 0, "fieldOrder": "progressive",
    "colorRange": "tv", "colorSpace": "bt709", "colorTransfer": "bt709",
    "colorPrimaries": "bt709", "chromaLocation": "left",
    "nbFrames": 316, "durationTs": 316, "timeBase": "1/30", "level": 40
  },
  "audio": { "index": 1, "codec": "aac", "sr": 44100, "ch": 2, "layout": "stereo", "sampleFmt": "fltp" },
  "tags": { "AIGC": true, "creation_time": "…", "comment": "…", "mp4_data_incomplete": true },
  "warnings": ["color-untagged", "attached-pic-skipped", "mp4-data-incomplete"]
}
```

**验收**：
- 合成：`ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=25 -f lavfi -i sine` 生成 5 s，tech 的 w/h/fps/ch/sr 全对。
- 真实：161 文件普查，71 个 `color-untagged`；9 个封面流音频不再出现 mjpeg tech；4 个 `mp4_data_incomplete`；1 个 967:960 的 DAR 为 967:540。

#### A2. 容器/内嵌元数据白名单

**算**：`AIGC`、`creation_time`、`comment`、`LvMetaInfo`、`UserComment`、`encoder`、`major_brand`、`mp4_data_incomplete`、FLAC 音乐 tags。

**怎么算**：从 A1 的同一份 JSON 取 `format.tags` / `stream.tags`，不用再跑 ffprobe。

**成本**：≈0。

**精度/边界**：tags 可能很大/含隐私；只存白名单 + 每个值截断（例如 512 字符）+ 原值 sha256。`LvMetaInfo/UserComment` 可能是生成提示词，标“vendor-specific, unverified”。不要把它当事实字段，只做检索提示。

**输出**：`meta: { aigc, createdAt, comment?, promptDigest?, music?: {album, artist, title, track} }`。

**验收**：71 个 AIGC、79 个 creation_time、40 个 comment、6 个 FLAC 音乐标签全部可查；没有 tags 的文件不产生空对象。

#### A3. 音频布局与显式降混

**算**：`channels`、`channel_layout`、`sample_fmt`、`bits_per_sample`；>2 ch 时记录降混矩阵并告警。

**怎么算**：A1 已有；响度路径固定 `-ac 2`，但**必须在 tech 里保留原始声道数**，否则“7.1 被当成 stereo”不可见。

**成本**：≈0。

**精度/边界**：本语料 73 个音频全是 2 ch，无法验证 5.1；因此不要声称“支持 7.1”。如果未来出现，BS.1770 需要声道权重（L/R/C=1.0，环绕=1.41，LFE=0），当前 JS 的简单求和只对 stereo 验证过。

**输出**：`audio: {ch, layout, sampleFmt}` + `warnings:['multichannel-downmix']`。

**验收**：合成 6 ch `anoisesrc` 文件 → `ch:6, layout:'5.1'`，并出现告警；响度卡标 `downmixed`。

#### A4. 图片事实

**算**：宽高、alpha、宽高比、ICC 存在性、EXIF orientation、pHash、主色、曝光/对焦。

**怎么算**：

```bash
ffprobe -v error -show_streams -of json IMG
ffmpeg -v error -i IMG -frames:v 1 -vf scale=32:32:flags=bilinear -pix_fmt gray -f rawvideo -
ffmpeg -v error -i IMG -frames:v 1 -vf scale=480:-2 -pix_fmt rgb24 -f rawvideo -
```

**成本**：pHash 106 ms/张（116 张 12.3 s）；再加 480 px 缩略图的 palette/曝光，总 <30 s 一次性。

**精度/边界**：带 alpha 的 PNG 合成到黑底会让 pHash 偏移；先按 alpha 合成到棋盘/黑底并记录 `alpha:true`。EXIF orientation 要先 `-autorotate` 再算 pHash，否则旋转 90° 的同一张图距离会很大。

**输出**：`image-card/0`（见 E5）。

**验收**：74 个唯一 sha、36 个精确组；`我方飞机.png` 与 `甲板飞机.png` 距离 ≤4；不同云图不合并（阈值 ≤4 时仅 2 个跨 sha 组）。

### B. QC / 可用性（“能不能用”）

#### B1. 黑场

**算**：连续黑帧区间。

**怎么算**（在 P0-2 的 QC 分支）：

```bash
blackdetect=d=0.4:pix_th=0.10
```

**成本**：折叠后 ≈+0.1 s/min（单独 1.69 s/min，不可接受）。

**精度/边界**：`pix_th=0.10` 对暗调夜景偏严；输出区间长度、起始/结束、`black_start/black_end`。片头/片尾黑场与“中间黑场”分开；前者是正常，后者是缺陷候选。

**输出**：`qc.black: [{start,end,duration}]`、`qc.leadingBlack`、`qc.trailingBlack`。

**验收**：合成 `color=black` 1.0 s + 1.0 s 彩条 → 区间误差 ≤0.1 s；真实片段的片头/片尾不被误判为缺陷。

#### B2. 冻结帧

**算**：画面几乎不变的连续区间。

**怎么算**：

```bash
freezedetect=n=0.001:d=1.5
```

**成本**：折叠后 ≈+0.1 s/min。

**精度/边界**：生成式素材常见“背景静止、主体微动”，`n=0.001` 可能误报；用 `d≥1.5 s` 和“整帧方差低于阈值”双重门控。图片卡（单帧）不跑 freeze。

**输出**：`qc.freeze: [{start,end,duration}]`。

**验收**：合成 `freezeframes` 2 s → 区间误差 ≤0.1 s；真实航拍片段 0 个误报（需人工抽查 10 条）。

#### B3. 对焦/模糊（480×270 是底线）

**算**：每帧清晰度分数 + 最长模糊区间。

**怎么算**：优先用 **variance of Laplacian**（在 480×270 灰度帧上，JS 计算，零额外解码）；`blurdetect` 只作交叉验证。

**成本**：≈0（P0-2 的帧已经在内存里）。

**精度/边界**：实测 480×270 上 varLap 分离度 189.4 vs 25.4，`blurdetect` 4.99 vs 6.48；**96×54 上两者都失效**（4.876 vs 4.891）。阈值必须按分辨率和内容校准：不要给全局绝对阈值，输出 clip 内百分位（p10/p50）+ 最长低于 p10×0.5 的区间，让读取方判断。低纹理场景（纯天空）天然低 varLap，需用“相对本 clip 中位数”而不是绝对值。

**输出**：`qc.focus: {p10,p50,p90, longestSoftRun, softRatio}`；`qc.blurEvents[]` 可选。

**验收**：合成 sharp/gblur 各 15 s，p50 比值 ≥3；96×54 版本必须被拒绝（不出分）。

#### B4. 曝光/削波

**算**：每帧亮度直方图的高光/阴影裁切比例。

**怎么算**：从 P0-2 的 RGB 帧直接算：luma ≥0.98 的比例（clippedHi）、≤0.02 的比例（clippedLo）；现有 `stats` 已有聚合值，但只有前 48 s 且不分区间。补：最长连续过曝/欠曝区间。

**成本**：≈0。

**精度/边界**：HDR/Log 素材的 0.98 阈值不适用；有 `color-untagged` 时只报“相对本 clip”的分位，不报绝对结论。

**输出**：`qc.exposure: {clippedHiPct, clippedLoPct, longestHiRun, longestLoRun}`。

**验收**：合成 `testsrc2` + 1 s 全白 + 1 s 全黑 → 两个 run 各 1 s ±0.1 s。

#### B5. 黑边/遮幅

**算**：持续存在的高/低置信黑边。

**怎么算**：从 480×270 帧算每行/每列的平均亮度和方差，找 ≥90% 帧都近黑且方差极低的边界；不要默认跑 `cropdetect`（1.51 s/min）。

**成本**：≈0。

**精度/边界**：夜景上下黑边、字幕黑边会混淆；要求边界在时间上稳定（≥90% 帧）且宽度 ≥2 px；输出建议 crop，不自动改画面。与 SAR/rotation 一起决定“有效画面”。

**输出**：`qc.letterbox: {top,bottom,left,right,aspect}`；`warnings:['letterboxed']`。

**验收**：合成 `pad` 2.39:1 → 检测 top/bottom 误差 ≤2 px；全屏 16:9 不误报。

#### B6. 音频 QC

**算**：sample peak、true peak（可选）、DC offset、RMS/crest、L/R 相位相关、通道不平衡、削波连续样本、点击、静音比。

**怎么算**：全部从 P0-3 的 48 k stereo PCM 直接算；不需要 `astats`/`aphasemeter`/`loudnorm`。

**成本**：≈0.1 s/min（与 LUFS 共用 DSP）。

**精度/边界**：
- 削波：`|x| ≥ 0.999` 且连续 ≥3 样本；单样本尖峰可能是合法瞬态。
- 相位：`corr(L,R)`；单声道/双单声道为 1，反相为 −1，宽立体声接近 0。报告数值，不直接判“错”。
- 点击：一阶差分超过本 clip p99.9 的 6× 且持续 <10 ms；生成式素材可能有合法瞬态。
- 8 k PCM 不能用于这些指标（高频丢失），必须 48 k。

**输出**：`qc.audio: {samplePeak, truePeak?, dc, crest, phaseCorr, channelImbalance, clipCount, clickCount, silenceRatio}`。

**验收**：合成 `sine` 反相/削波/加 DC 三个文件各自触发；真实片段 `phaseCorr` 与现有 stereo 卡一致（±0.05）。

#### B7. 解码完整性

**算**：主解码 stderr 的错误/警告计数 + `mp4_data_incomplete` tag。

**怎么算**：P0-2 的 ffmpeg 调用加 `-v warning`，收集 `Invalid data`、`corrupt`、`Error while decoding`、`non-existing PPS` 等模式；A1 的 tag 同时进入 `warnings`。

**成本**：≈0。

**精度/边界**：生成式 MP4 的 `mp4_data_incomplete` 不一定影响解码；只标“容器声明不完整”，不直接判不可用。误报成本低（只是告警）。

**输出**：`qc.decode: {errorCount, warningCount, samples[]}`、`warnings:['mp4-data-incomplete']`。

**验收**：4 个已知文件全部标记；正常文件 0 告警。

### C. 结构（“怎么剪的/怎么配的”）

#### C1. 硬切：保留全量 scene，阈值交给 JS

**算**：全片逐帧 scene 分数曲线 → 切点列表。

**怎么算**：

```bash
ffmpeg -v info -nostdin -i INPUT -filter:v "scdet=threshold=0,metadata=mode=print" -an -f null -
```

**已验证**：`threshold=0` 会逐帧输出 `lavfi.scd.mafd` / `lavfi.scd.score` / `lavfi.scd.time`。109.4 s / 30 fps 片段得到 3283 帧、耗时 2,880 ms；分数不是 0–1，而是 0–100 量级（p50 0.200、p90 2.003、p99 10.449、max 27.864）。因此切点阈值必须在这条曲线上重新校准（例如从 10 附近起步），**不能把 `select scene=0.3` 的阈值直接套过来**；两者不是同一度量。

**成本**：与现有 scenes 同级，约 1.6–2.5 s/min；复用 P0-2 的解码。

**精度/边界**：
- 0.3 阈值：28 cuts / 20 真 / F1 .542；0.4：15 cuts / 10 真 / F1 .571；96×54@0.3：F1 .565。**0.4 精度更高、召回更低**，适合“宁可少报”的库索引；0.3 适合“候选切点”。
- 0.35 s 容差；切点时间取 `pts_time`，不要用帧号×fps（VFR 会错）。
- 淡入/淡出仍是主要漏检，见 C2。

**输出**：`structure.cuts: [{t, score, type:'hard'|'unknown'}]`、`structure.sceneScoreCurve`（可选，降采样到 10 Hz）。

**验收**：真实片段 F1 ≥0.54（不劣于基线）；合成 `testsrc2` 每 2 s 硬切 → 全中、误差 ≤1 帧。

#### C2. 淡入/淡出/叠化

**算**：亮度均值斜坡 + scene 分数平台 + 黑场端点。

**怎么算**：从 C1 的分数曲线 + P0-2 的每帧 luma：
- fade-in/out：luma 在 ≥4 帧内单调上升/下降，端点接近黑（luma <0.05），且该段 scene 分数低；
- dissolve：scene 分数在 0.08–0.3 的平台持续 3–10 帧，前后镜头都继续运动（帧差非零）；
- 与 `blackdetect` 的区间对齐。

**成本**：≈+0.1 s/min（纯 JS）。

**精度/边界**：ffmpeg 没有内建 dissolve 检测；这是**启发式**，不要输出“确定是叠化”，输出 `type:'fade'|'dissolve-candidate'` + confidence。0.4 s 的淡入在 1 fps 帧上只有 0–1 个采样点，必须用全帧率 luma（C1 已解码），不能靠 1 fps 帧。误报边界：镜头内闪电/爆炸也会造成 luma 突变，需要单调性 + 端点黑双重条件。

**输出**：`structure.transitions: [{start,end,type,confidence}]`。

**验收**：合成 `fade=in:0:25` / `fade=out` 各 1 s → 起止误差 ≤0.15 s；真实片段 RES-009 的 6 个 0.4 s 淡入至少检出 4 个，且不新增 >5 个误报。

#### C3. 镜头统计

**算**：镜头数、时长分布、最短/最长/中位、运动量、静止比例、每镜头亮度/饱和/主色。

**怎么算**：C1 切点 + P0-2 帧；运动量 = 相邻 1 fps 帧差（已有）；每镜头取中点帧算 stats。

**成本**：≈0。

**精度/边界**：切点漏检会让镜头统计偏差（一个长镜头被算成一堆）；输出 `coverage`（可分析时长/总时长）让读取方知道置信度。镜头时长 <0.2 s 的合并。

**输出**：`structure.shots: {count, mean, median, p90, min, max, staticRatio, motionMean}`、`structure.shotList[]`（可选，前 N 个）。

**验收**：真实片段 20 个视频编辑点 → 21 个镜头（±2）；与 EDL 的 at/from/to 对得上。

#### C4. 机械节拍网格

**算**：onset 包络 → 全局 tempo + beatTimes + confidence；尝试 downbeat。

**怎么算**：复用 `tempo` 的 onset envelope（不要重复解码）；用梳状滤波/DP（Ellis 2007）选 beat 序列；downbeat 用低频能量 + 谐波变化，标 `unverified`。

**成本**：+0.1–0.2 s/min（纯 DSP）。

**精度/边界**：机械节拍对“有稳定鼓点”的素材可用；对 ambient/无脉冲（RES-010 18 个）应输出 `beatConfidence:0` 而不是硬给 120。88/108 二义要靠 tempogram 谐波投票，不保证解决。**不要**把 downbeat 当事实。

**输出**：`structure.beat: {bpm, beatTimes[], confidence, downbeats?}`。

**验收**：合成 120 BPM 点击 → BPM 120±1、beat 误差 ≤20 ms；真实片段不再出现 208.333；18 个无脉冲文件 `confidence <0.3`。

### D. 身份（“是不是同一份素材”）

#### D1. 视频 pHash

**算**：1 fps、32×32 灰度、2D DCT 左上 8×8、中位阈值 → 64 bit；存最多 120 帧。

**怎么算**：

```bash
ffmpeg -v error -i INPUT -vf "fps=1,scale=32:32:flags=bilinear" -pix_fmt gray -frames:v 120 -f rawvideo -
```

**成本**：单独 2,694 ms/109 s = **1.48 s/min**；作为 P0-2 单次解码的第 4 条分支，边际约 +0.1 s/min（32×32 缩放很便宜；该边际为估算，未单独计时）。

**精度/边界**：
- 精确重复 0；重编码中位 2/p90 8；裁掉前 5 s 的视频在偏移 −10 帧处中位 0；无关片段中位 26–34；PNG→JPEG 距离 0。
- **短视频**：1 fps 对 <8 s 只有 2–7 帧，无法形成中位；改用 `fps=2` 或最少 3 帧，并降低置信度。
- **单链接聚类会链式合并**：≤4 时出现一个 10 文件的大簇；必须加“时长比 0.8–1.25 + 对齐覆盖 ≥60% + 音频指纹”复核，或改用完整链接/中心点聚类。
- 纯色/天空/黑场画面 pHash 区分度低；要求至少 2 个不同镜头或音频参与。

**输出**：`identity.video: {hashes:[hex...], fps:1, frames:n}`；`dupGroup/relation` 放派生索引（E1），不放证据。

**验收**：`project_wingman` vs `wingman_openmotion` 中位 ≤4；`c2t` 组 5 个成员互相 ≤4；无关 `dogfight` vs `takeoff` 中位 ≥20；26 个短视频有 3 帧以上指纹或明确 `insufficient`。

#### D2. 图片 pHash

**算**：单帧 32×32 灰度 pHash。

**怎么算**：同 A4。

**成本**：106 ms/张。

**精度/边界**：116 文件/74 唯一/36 精确组；pHASH ≤4 只多 2 个跨 sha 组。因此图片的优先级是“先卡所有图”，不是“先做更聪明的去重”。alpha/旋转要归一化。

**输出**：`image.pHash`、`dupGroup`。

**验收**：36 个精确组全部合并；`我方飞机/甲板飞机` 距离 ≤4；不同云图不因 ≤4 被合并（当前只 2 个跨 sha 组，人工确认）。

#### D3. 音频 chromaprint

**算**：chromaprint 原始指纹（每 20 s 约 543 字节，头部 `AQAA`）。

**怎么算**：

```bash
ffmpeg -v error -i INPUT -vn -ac 1 -ar 44100 -f chromaprint -
```

生产环境建议用 `fpcalc -json`（chromaprint 官方工具）拿 duration + fingerprint；本机只验证了 ffmpeg muxer 可用，**fpcalc 未验证**。

**成本**：20 s 片段 61 ms（含 spawn）；与 PCM 同一次解码可折叠到 +0.03 s/min。

**精度/边界**：适合找“同一条音乐/同一段对白”的重编码/裁切；对变速、混音、加旁白会失效。阈值用 bit error rate，**具体阈值未在本语料验证**，标 `unverified`；建议先输出原始指纹，匹配阈值留到实现期用已知重复对校准。

**输出**：`identity.audio: {fingerprint, duration}`；`dupGroup` 派生。

**验收**：同一 FLAC 的 mp3 转码 BER 明显低于无关曲目（需先测 3 对）；不把 `daredevil.flac` 与其它 BGM 合并。

#### D4. 判定规则

```
groupId 相同，当且仅当：
  a) sha256 相同（exact），或
  b) 视频 pHash 对齐后中位 ≤4 且覆盖 ≥60% 且时长比 0.8–1.25
     且（若两者都有音频）chromaprint BER < 阈值（待校准），或
  c) 图片 pHash ≤4（先做 alpha/EXIF 归一化），或
  d) 人工确认。
5≤中位≤8 只进 `candidates`，不自动合并。
```

**误报边界**：同一场景的不同 take（同机位、同天空）可能 ≤8；`空中charge/空中zero` 这种 0 距离大概率是同一素材的不同导出。输出 `relation: 'exact'|'reencode'|'trim'|'derived'|'same-scene'`，让上层决定是否合并。

### E. 索引 / 读取模型（“怎么用起来”）

#### E1. `cards.json`（派生索引，不是证据）

**算**：每个唯一 sha 一行；每行挂 color/audio/image 卡、tech 摘要、用量、重复组。

**怎么算**：`materialize` 结束后从 store 读 card + 新证据，原子写 `analysis/index.json`；可随时重建。

**成本**：≈0（一次 IO；195 卡级别 <50 ms）。

**输出**：

```json
{
  "schema": "library-index/0", "version": 1, "generatedAt": "…",
  "stats": { "files": 350, "video": 161, "audio": 73, "image": 116,
             "unique": 113, "cards": 195, "dupGroups": 9, "imagesUnique": 74 },
  "sources": [{
    "sha256": "…", "kind": "video", "duration": 10.542, "bytes": 13000000,
    "uris": ["assets/dogfight_a.mp4"], "tech": {…},
    "cards": { "color": "cards/<sha>.color.json", "audio": "…" },
    "usage": { "clips": 3, "usedSeconds": 15.0, "muted": 0, "firstAt": 31.585, "lastAt": 60.141 },
    "dup": { "group": "g2", "relation": "derived", "of": "<sha>" }
  }],
  "groups": [{ "id": "g2", "relation": "reencode", "members": ["<sha>", "…"], "confidence": 0.9 }],
  "warnings": [{ "code": "source-audio-dropped", "clip": "s5" }]
}
```

**验收**：113 个唯一视频+音频 + 74 个唯一图片都能从索引找到卡或明确 `no-card`；索引删掉后能从 store 重建；与 store 的 46/195 卡数量对得上（按当前 scope）。

#### E2. 中性时间线

**算**：`timeline/0`：clips、track、in/out、at、muted、mix。

**怎么算**：package 不直接读 `.film/`（README 的 host-neutral 约束）；由 host adapter 把 EDL 转成 neutral timeline 传入。字段一一对应：

```
EDL clip: {id, src, kind, at, from, to, length, muted, track}
timeline clip: {id, sourceSha|src, kind, at, in:from, out:to, length, muted, track}
```

**成本**：≈0。

**精度/边界**：`src` 要解析成 sha（用 media.json + 文件 sha）；找不到源时保留 `src` 并标 `unresolved`。EDL 的 `at` 在同一时间点可能有视频+音频两条轨，不要混成一条。

**输出**：`timeline/0`（见 §5）。

**验收**：31 clips（21 video/9 VO/1 BGM）全部映射；`mix -16.9/+0.1`；4 条 warning 保留；7 个 muted 正确。

#### E3. per-source 用量

**算**：每源被用次数、被用秒数、裁切区间、静音比例、首次/末次 `at`、是否只用了片段。

**怎么算**：对 timeline 聚合；纯派生。

**成本**：≈0。

**实测**：24 sources、31 clips、260.5 s 被用、7 muted、4 条 `source-audio-dropped`、7 个 media.json 条目未被使用。

**输出**：`source.usage` + `stats.unusedSources`。

**验收**：`daredevil.flac` 109.4 s 全部被 BGM 使用；`assets/headon_wide.mp4` 标 `mutedAudioDropped`；7 个未使用条目可列出。

#### E4. 增量 / 删除 / 迁移 / 中断

**算**：
- 增量：输入指纹（sha256 + size + mtime）不变就复用卡；现有 warm 1,266 ms 已证明可行。
- 删除：索引标 `missing`，证据保留；提供显式 GC（删 sha 目录 + 对应 cards），并扫孤儿卡。
- 迁移：sha 不变，更新 `uris`；`media.json` 的 `fp/size/mtime` 只能辅助，不能替代 sha。
- 中断：`put` 改 tmp+rename；版本号用锁或内容寻址；读 JSON 加 try/catch，坏文件降级为 `corrupt` 并重算。

**成本**：≈0。

**精度/边界**：当前 `directory.mjs` 的 `put` 是 `readdir` 后直接 `writeFile`，并发/崩溃可能版本冲突或半截 JSON；`materialize` 只在 `!existing || !cachedAll` 重写卡，**改卡片投影但不改 cap 版本时旧卡不会刷新**。这两点必须在实现 P0-4 时一起修。

**输出**：`index.sources[].status: 'ok'|'missing'|'moved'`；`store` 的 journal/lock。

**验收**：杀掉进程后重启，store 可读、无半截 JSON；移走一个文件后索引标 `missing` 且不重算；移回后 `ok`；删源 + GC 后 0 孤儿卡。

#### E5. 图片卡层

**算**：116 张图片进入 `image-card/0`。

**怎么算**：A4；不做 OCR/语义标签（那是模型，不在本范围）。

**成本**：一次性 12–30 s。

**输出**：

```json
{
  "schema": "image-card/0", "sha256": "…", "width": 1344, "height": 768,
  "aspect": 1.75, "alpha": false, "icc": true, "orientation": 1,
  "pHash": "…", "palette": [{"hex":"#1b2a3c","share":0.31}],
  "exposure": { "mean": 0.42, "clippedHiPct": 0.8, "clippedLoPct": 3.1 },
  "focus": { "varLap": 210.4 }
}
```

**验收**：116 文件全部有卡（按 74 唯一 sha 去重）；36 个精确组只保留一个代表 + `members`；竖图/方图/带 alpha 的尺寸与宽高比正确。

#### E6. 报告口径

**算**：一份 `library report`：资产数、唯一数、重复组、无卡数、告警Top、可用性摘要。

**怎么算**：从 index 聚合；不新增解码。

**验收**：报告能一行回答“350 文件 → 113 视频+音频唯一 + 74 图片唯一；9 组近重；71 个色彩未标注；4 个容器不完整；0 个黑场/冻结（或具体数）”。

### F. 成本原则

**每个视频只解一次码**，在同一个 `-filter_complex` 里：

```
[0:v] split=4
  ├─ select='gt(scene,0.3)' / scdet        → 切点分数
  ├─ fps=1,scale=480:270                   → RGB 帧（stats/palette/QC/exposure/letterbox）
  ├─ fps=1,scale=32:32,format=gray         → pHash
  └─ fps=1,scale=480:270,blackdetect,freezedetect,blurdetect,metadata=print → QC 事件
```

**每个音频只解一次码**：

```
[0:a] → 48k stereo f32le（LUFS/QC/onset/tempo/spectrum）
      → chromaprint（可同命令双输出）
```

禁止：为每个 filter 单独 spawn；默认跑 `signalstats`/`astats`/`loudnorm`/`cropdetect`/`entropy`。

---

## 4. 成本重算（基线 399 s / 195 cards）

### 4.1 基线拆解（RES-010）

总时长 399,317 ms，72.37 媒体分钟 → 5.518 s/min。provider 明细：

| 项 | 总 ms | 占比 | s/min |
|---|---:|---:|---:|
| frames | 83,413 | 21.5% | 1.153 |
| scenes | 118,551 | 30.6% | 1.638 |
| pcm | 21,395 | 5.5% | 0.296 |
| loudness | 124,851 | 32.2% | 1.725 |
| 其他（probe/palette/shots 等） | 51,107 | 12.8% | 0.706 |
| **合计** | **399,317** | 100% | **5.518** |

### 4.2 P0 后

| 变更 | 基线 s/min | P0 后 s/min | 说明 |
|---|---:|---:|---|
| 视频解码（frames+scenes） | 2.791 | **2.84** | 单次解码实测 5.18 s/109.4 s；QC 边际 +0.61 s |
| 响度（loudness+pcm） | 2.021 | **0.52** | 删除 ebur128；保留已有 PCM 0.296，新增 48 k 解码 + DSP ≈0.22（长片段实测合计 0.31，基线按更保守的均值口径） |
| QC（黑/冻/模糊/曝光/黑边/解码） | 0 | **0**（含在上行） | 不新增解码 |
| 身份（pHash+chromaprint） | 0 | **0.15** | pHash 折叠；单独跑是 1.48，必须折叠 |
| tech/tags | 0 | **0.02** | 一次 ffprobe 29 ms |
| 其他 | 0.706 | **0.706** | 不变 |
| **合计** | **5.518** | **≈4.25** | **−23%** |

冷启动估算：`4.25 × 72.37 ≈ 308 s`；图片层一次性 +12–30 s → **320–338 s**。考虑本机测量波动（scene 单独跑 3.1–4.6 s）按 ±10% 计，约 **290–370 s**，相对 399 s 约 **−7% ~ −27%**，中心约 −18%。热启动仍由输入指纹命中，预计不变或更快（少一个 ebur128 子进程）。

**关键假设（需实现期验证）**：
- 单次解码 5.18 s 是在本机、本片段、`-f null` 下测得；写 RGB 到 stdout/文件会增加 IPC/序列化成本（现有 provider 已经把帧读到内存，成本结构相近）。
- 4.25 s/min 假设 pHash 分支边际 ≤0.2 s/min；若实现成独立 pass，会变成 +1.48，总成本回到 5.5 以上。
- 图片层的一次性成本不摊进“媒体分钟”，因为图片没有时长；报告里单列。

### 4.3 边界

- 基线里“其他”51 s 包含每文件进程启动；本机 spawn 约 100–300 ms，短文件占比高时波动大。任何“每文件多跑一个 ffmpeg”的方案都会吃掉收益。
- 如果只做 P0-3（PCM 响度）不做 P0-2，成本可降到约 3.8 s/min，但 QC/全片统计拿不到。
- 如果只做 P0-2 不做 P0-3，成本约 5.5 s/min（QC 免费但 loudness 仍在）。
- P1 的 fade/beat 都是纯 JS 复用，+0.1~0.3 s/min；`entropy`/`signalstats` 不默认跑。

---

## 5. 与现有 schema 的兼容方式

### 5.1 原则

1. **证据不可变、可追加**；索引/时间线是派生，可重建。
2. **新事实优先放新 capability**，不轻易改 `source-ref/0`。
3. **算法变化用版本 bump**（`cap.version` 已进 `paramsHash`），让旧证据保留、新证据另存。
4. **纯派生字段**（usage/dupGroup/report）只进 index，不写证据。

### 5.2 具体映射

| 数据 | 去处 | 兼容策略 |
|---|---|---|
| tech v2（bitrate/SAR/rotation/tags/warnings） | `media-facts/1` 新 cap；`source-ref/1` 的 `tech` 只放摘要 | 旧 `source-ref/0` 不改；新 reader 两者都能 parse。若要改 `TechSchema`，因是 `strictObject`，必须同步升 `source-ref/1`（或只在新 cap 里放扩展字段） |
| 封面流排除 / bitDepth 默认 8 | `techFromFfprobe` 修正 | 纯 bug fix；`source-ref/0` 字段不变，但已有音频卡的 tech 需重算（bump `probeAudio.version`） |
| 容器 tags / AIGC / 音乐 tags | `media-facts/1` 的 `tags` | 新 cap；不碰 card schema |
| 全片 stats / 每帧曝光 | `stats.version: 2` | 版本 bump → `paramsHash` 变 → 新证据 + 新卡；旧卡保留可读 |
| QC（黑/冻/模糊/曝光/黑边/音频/解码） | `qc/1` 新 cap；卡上放 `labels.qc` | `MaterialCardSchema.labels` 是 `z.record`，加键不破 schema；若要强类型，升 `material-card/1` |
| 结构（cuts/transitions/shots） | `structure/1` 新 cap；卡上 `labels.structure` | 同上；`shots` cap 可保留，新增 `transitions` |
| tempo 网格 | `tempo.version: 3` | 版本 bump；旧 208.333 结果保留在 v2，新卡用 v3 |
| pHash / chromaprint | `identity/1` 新 cap | 原始指纹进证据；分组进 index |
| 图片 | `image-card/0` 新 schema + `image` 卡类型 | 不改 `material-card/0` 的 `kind` enum；顶层 index 用 `cards.image` 区分 |
| 时间线 | `timeline/0` 新 schema | package 不读 `.film/`；host adapter 传入 |
| cards.json | `library-index/0` 新派生 | 可删可重建；不作为证据来源 |
| 删除/迁移 | index 的 `status/uris` | 证据按 sha 保留；GC 显式 |

### 5.3 缓存与重算

- `cacheKey = sha256 + cap.id + paramsHash(cap.id, cap.version, params) + inputFingerprint`；确认 `paramsHash` 含 `cap.version`（`materialize.mjs:234`、`context.mjs:41`）。
- **坑**：`materialize` 只在 `!existing || !cachedAll` 重写卡。只改卡片投影（例如把 `labels.qc` 加进去）而所有 cap 都命中缓存时，旧卡不会刷新。必须至少 bump 一个 card cap 的版本，或提供 `--refresh-cards`。
- `probeAudio` 修封面流后要 bump 版本，否则旧音频卡继续带 mjpeg tech。
- 新 cap 加入 `audioCardCaps`/`colorCardCaps` 后，`allowed.length` 变化 → `cachedAll=false` → 卡会重写；这是安全的。

### 5.4 不推荐

- 不要在 `material-card/0` 里塞越来越大的 `labels` 黑盒；QC/结构应该有自己的 typed cap + 可选强类型卡。
- 不要把 cards.json 当唯一真相；store 才是。否则删除/迁移会丢证据。
- 不要为了“兼容”保留错误的封面流 tech；这是 bug，不是格式。

---

## 6. 未验证 / 风险

### 6.1 已验证的边界

- 只在 **1 条真实成片**（`project_wingman.mp4`，109.433 s，EDL 20 个视频编辑点）和合成片段上验证；没有多机位/多编码/多分辨率的 ground truth。
- 语料单一：161 视频的 pix_fmt 全是 yuv420p（155 个显式 8-bit，6 个位深字段为空）、全 progressive、无 rotation、无章节/字幕、无 HDR；73 音频全 44.1 kHz/2 ch。**5.1/7.1、10-bit、HDR、VFR、旋转视频都没有实测**。
- 模糊阈值只在一条 1080p 片段上做 sharp/blur 对照；不同内容/分辨率需要重新校准。
- chromaprint 匹配阈值未校准；只验证了 ffmpeg muxer 能输出 543 B/20 s。
- `scdet=threshold=0` 已确认逐帧输出分数（3283 帧/109.4 s，2,880 ms），但它的 `score` 是 0–100 量级、与 `select scene` 的 0–1 不是同一度量；切点阈值必须重新校准。
- “9 组 / 31 文件”是单链接聚类结果；10 文件大簇可能链式过合并，必须用音频/时长/覆盖复核。
- 26 个 <8 s 视频没有 pHash（1 fps 帧数不足）；它们的身份覆盖是空白。
- BS.1770 JS 只在 48 k stereo 上验证；单声道 −15.37、8 k −11.96 都是错的，代码必须拒绝这两种输入。多声道权重未实现。
- true peak 需要 4× 过采样；当前 sample peak 比 ebur128 低 0.11 dB，不能标成 true peak。

### 6.2 实现风险

1. **schema 连锁**：`TechSchema`/`MaterialCardSchema` 是 `strictObject`；任何字段扩展都可能让旧 reader 拒绝新记录。优先新 cap + `source-ref/1`，不要原地改 `source-ref/0`。
2. **缓存失效**：算法/投影变了但 `cap.version` 没变 → 旧卡永远不刷新；封面流修复也必须 bump `probeAudio`。
3. **store 原子性**：当前 `put` 非原子、无锁；中断会留半截 JSON，`readVersion` 无容错。P0-4 必须和 tmp+rename/journal 一起做。
4. **性能回归**：把 pHash/QC 做成独立 pass 会把省下的 ebur128 全部吃回去；必须共用解码。Windows 上每文件 spawn 100–300 ms，短素材多时尤其明显。
5. **QC 误报**：生成式素材的静止背景、闪电、纯天空、暗调夜景都会触发 black/freeze/blur 的朴素阈值；必须输出“候选/置信度”，不要让库索引直接判死。
6. **近重误合并**：同场景不同 take、同天空不同镜头可能 ≤8；自动合并会丢素材。建议 ≤4 才自动分组，5–8 只进 candidates。
7. **图片 alpha/旋转**：不归一化会让同一张图距离很大；归一化又可能改变构图。需要在 `image-card/0` 里显式记录 `alpha/orientation`。

### 6.3 建议的验证顺序

1. 先做 P0-3（PCM 响度）：收益最大、风险最低、可用真实片段直接验收（−14.30 vs −14.3）。
2. 再做 P0-2（单次解码 + QC）：先用 `-f null` 验证成本，再改 provider。
3. 再做 P0-1（tech v2 + 封面流）：纯字段/bug，影响面小但涉及 schema。
4. 最后做 P0-5/P0-6（身份 + 图片）：需要阈值校准和人工复核。
5. P1 的 fade/dissolve 放在 P0-2 之后，因为它依赖同一份分数曲线。

---

## 附录 A：实际跑过的命令与原始输出（摘录）

环境：

```
$ ffmpeg -version | head -2
ffmpeg version 9.0.1-full_build-www.gyan.dev
$ node -v
v24.19.0
```

ffprobe 成本：

```
ffprobe json (1 call)      29 ms  (10 次最小值)
```

切点评估（EDL 只取 video clips，20 个点）：

```
video edit points 20
native 0.3   {"n":28,"tp":13,"p":0.464,"r":0.65,"f1":0.542}
96x54 0.3    {"n":26,"tp":13,"p":0.5,"r":0.65,"f1":0.565}
native 0.4   {"n":15,"tp":10,"p":0.667,"r":0.5,"f1":0.571}
native 0.2   {"n":54,"tp":14,"p":0.259,"r":0.7,"f1":0.378}
1fps 96x54   best th=0.18 {"n":79,"tp":20,"p":0.253,"r":1,"f1":0.404}
2fps 480x270 best th=0.25 {"n":118,"tp":19,"p":0.161,"r":0.95,"f1":0.275}
```

逐帧 scdet 分数曲线：

```
scdet=threshold=0,metadata=mode=print
3283 帧 / 109.4 s / 2880 ms
n=3283 p50=0.200 p90=2.003 p99=10.449 max=27.864
（>=0.3: 1272 帧；>=0.4: 1059 帧 —— 说明阈值需重新校准）
```

单次解码：

```
fps=1 480x270 full clip -> null            4578 ms  2.51 s/min
scene select full                          4576 ms  2.51 s/min
QC only 480x270 1fps                       5141 ms  2.82 s/min
scene + rgb 480x270 + QC one decode        5184 ms  2.84 s/min
scene + QC one decode (no rgb)             5138 ms  2.82 s/min
```

PCM / 响度：

```
pcm 8k mono -> null        106 ms  0.06 s/min
pcm 48k stereo -> null     163 ms  0.09 s/min
ebur128 peak=true         3012 ms  1.65 s/min
48kHz 2ch: LUFS=-14.30 LRA=11.07 samplePeak=-1.81 dBFS | decode=163ms dsp=401ms
 8kHz 2ch: LUFS=-11.96
48kHz 1ch: LUFS=-15.37
```

QC filter 单独成本：

```
blackdetect 3076 ms | freezedetect 2989 ms | black+freeze 5841 ms
blurdetect 480x270 1fps 3475 ms | cropdetect 1fps 2760 ms
entropy+bitplanenoise 1fps 480x270 3252 ms
signalstats 21307 ms | astats 3814 ms | loudnorm 5087 ms
```

模糊对照：

```
96x54:   sharp blurdetect 4.876  blurred 4.891  (不可分)
480x270: sharp 4.991            blurred 6.479  (可分)
480x270 varLap: sharp 189.4     blurred 25.4   (7.5x)
```

pHash / chromaprint：

```
视频 161 文件 / 87 唯一 sha；61 个 ≥8 s 可 hash；26 个 <8 s
≤4 中位：9 组 / 31 文件（跨 sha）
≤8 中位：8 组 / 34 文件（单链接出现 15 文件大簇）
pHash 单独：2694 ms / 109 s = 1.48 s/min
图片：116 文件 / 74 唯一 sha / 36 精确组 / 42 冗余
图片 pHash 106 ms/张；≤4 36 组/81 文件，跨 sha 仅 2 组
chromaprint 20 s：543 字节，61 ms，头部 AQAA
```

元数据普查（350 文件）：

```
161 video / 73 audio / 116 image
71/161 视频缺全部色彩标签；34/161 非整数 fps；1 个 SAR 967:960；1 个竖屏
155 个 bitDepth=8，6 个 null；全部 yuv420p/progressive；0 rotation/0 chapters/0 subs
4 个 mp4_data_incomplete；71 个 AIGC；79 creation_time；40 comment；33 LvMetaInfo/UserComment
9 个音频容器带额外流（FLAC 的 attached_pic 已确认）
```

EDL：

```
31 clips = 21 video + 9 VO + 1 BGM；24 sources；260.5 s 被用
7 muted；4 条 source-audio-dropped；mix -16.9 LUFS / +0.1 dBTP
media.json 31 条 {fp,size,mtime,kind}；7 条未被 EDL 使用
```

Store 快照：

```
29 sha dirs / 46 cards (18 color + 28 audio) / 324 JSON / 475,830 bytes
0 orphan cards；最高版本 v2
```

---

## 附录 B：优先级之外的两个“顺手修”

1. **`frames.mjs` 的前 48 帧**：不是抽样，是截断。修成 `fps=1` 全片或 `stride` 均匀抽样，否则所有“全片统计”都是假的。这是 P0-2 的一部分，但值得单独列出来，因为它会改变现有卡片的语义。
2. **封面流排除 + bitDepth 默认 8**：两行代码，修掉 9 个音频卡的假视频 tech 和 6 个 null 位深。属于 P0-1，但可以独立先合。

---

（完）
