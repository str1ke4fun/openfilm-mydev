---
id: SPEC-011
type: spec
status: 草案
implementation: 部分实现（schema、L0/L1 与 audio-map/0 生产者）
date: 2026-11-24
related: [SPEC-010, RES-006, R-512]
---

# 音频证据模型与原子能力：面向 LLM 的机械层拆解

> **实现进展（2026-12-05 回填）**：部分实现。`packages/breakdown/src/schema/audio.mjs` 有音频证据 schema，`caps/audio/` 有 L0/L1 原子能力（响度、静音、立体声、HPSS、onset、tempo、music_activity、VAD、overlap、energy_curve、chords、melody，`stems`/`events` 为模型缺失占位）。**Audio Map 生产者已落地**：`packages/breakdown/src/audio-map.mjs` 的 `buildAudioMap({ source, records })` 把证据投影为冻结的 `audio-map/0`——边界取 sections/silence/music_activity/vad/chords 的并集，基础段挂 `silence`/`music`/`speech`/`chord:<root>:<quality>` 标签并引用证据 ID，`items` 收 onset 事件与拍点；`queryAudioMap` / `segmentAt` 返回原始段（边界可逆），`joinAudioVisual` 只按 `(sha256, t0, t1)` 返回配对、不合并卡。宿主新增 `audioMapOf(source)`，只重排已有音频证据、不测量。仍未做：§5 的 `audio-evidence/0` 完整 M/L/R 分层文件与独立 `intent`、音乐结构命名、文本投影与 `openfilm audio ask` CLI、按原子评测。

> 关联：[SPEC-010](2026-11-23-reference-breakdown-design.zh-CN.md) 的 Audio Map、[RES-006](../research/2026-11-24-audio-as-readable-tree.zh-CN.md) 的树表示与可逆边界、R-512。
> 日期：2026-11-24
> 范围：音频侧的证据模型、原子能力目录、数据结构、两个任务视图（逆向拆解 / 剪辑素材理解）。
> 不做什么：不新增模型训练；不把“LLM 能听”当默认能力；不把意图写进分析缓存；不改 `film.html` 协议。

## 0. 结论

1. **证据与意图分离。** 分析层只回答“这个区间里有什么、多确定、怎么测的”，不回答“拿它干什么”。意图（用原声 / 叠 BGM / 出字幕 / 找 hook）由 planner 写入独立的 `intent` 层，并必须引用证据 ID。
2. **证据分三层：M（测量）/ L（标签）/ R（关系），外加独立的 I（意图）。** 复合结论（hook、卡点、同款）只能由原子证据推导，不能凭空生成。
3. **并发不是特例，是默认。** 一个区间可以同时有 speech、music、singing、sfx；分类用“标签集合 + 分数”，不用互斥 `kind`。用户列的六种情况就是标签组合（§3.2）。
4. **机械层优先，但“细”必须可证伪。** 每个原子能力声明自己的时间粒度、成本、置信度上限与失败模式；细粒度结论没有基准就标 `unverified`，不进入默认视图。
5. **原子能力 = 纯函数。** 输入（音频引用 + 区间 + 配置）→ 输出（证据集）；有版本、有参数哈希、可缓存、可重算、只读。
6. **粒度阶梯固定为：文件 → 段落 → 乐句/话语 → 基础段 → 拍/小节 → 事件 → 帧 → 采样。** 每条证据挂在它能负责的最细一级，不制造假精度。
7. **两个任务视图共用一份证据。** 逆向拆解读全量标签与关系；剪辑素材理解只读“原声候选 / 叠加候选”，最终取舍是意图，不是分析结论。
8. **LLM 的接口是树 + 区间查询 + 决策引用。** LLM 不产生测量值；它的每个判断都要带 `because: [evidenceId...]`，无引用即视为假设。
9. **评测按原子做，不存在“整体音频理解分”。** 每个能力有自己的基准与置信度校准；任务质量另用任务集评。
10. **缓存键 = 源指纹 × 能力 ID × 参数哈希 × 输入 stem 指纹。** 结果不可变，重跑产生新版本，旧版本保留以便复现。
11. **两级分辨率：入库跑素材卡，读区间时再跑探针。** 卡是索引（粗标签 + 覆盖情况 + 成本），不是语义标签；探针结果以 `refines` 合并，不覆盖卡。
12. **机械卡与模型版本解耦；LLM 标注是独立覆盖层。** 卡只随源指纹与能力版本变化。LLM 访问过素材后的标注按 `(asset, 区间)` 存为覆盖层，读取时最新版本优先，不写回证据图（§6.7）。
13. **音频卡与视觉卡分开，时间轴是唯一连接键。** 不生成合并卡；跨模态读取按 `(asset, 区间)` 现场 join，按需查询（§6.7）。

## 1. 原则

| # | 原则 | 推论 |
| --- | --- | --- |
| P1 | 证据任务无关 | 同一段音频的分析结果可被字幕、剪辑、复刻、检索复用 |
| P2 | 意图任务相关 | 同一段音频在不同任务下有不同取舍，取舍不写回证据 |
| P3 | 多标签并发 | 禁止把区间压成单一类别；允许 `speech .8 + music .6` |
| P4 | 证据可追溯 | 每个标签 → 证据 → 方法 → 参数 → 模型版本，链路完整 |
| P5 | 细而不假 | 细粒度必须附带误差与基准；否则降级到粗粒度 |
| P6 | 成本显式 | 每个能力标 S/M/L/XL，调度器按任务模板选，不默认全跑 |
| P7 | 只读缓存 | 分析结果不手改；人工修正以“覆盖记录”追加，不改原记录 |

## 2. 三层证据模型

```text
M  measurement   数值 / 区间 / 曲线（rms、f0、chroma、onset、LUFS…）
L  label         分类假设（speech、music、singing、sfx、silence、和弦名、动机 ID）
R  relation      实体之间的关系（重叠、ducking、卡点、重复、因果）
I  intent        任务意图（keep / overlay / subtitle / hook），不属于分析缓存
```

- **M → L**：标签必须引用一组测量；没有测量支撑的标签只能是 `hypothesis`。
- **L → R**：关系引用两个以上的标签或区间；关系不引入新测量。
- **L/R → I**：意图引用标签或关系；意图不引用原始曲线。
- **反向禁止**：意图不得改写测量；发现证据错误时追加“修正记录”，保留原值。

## 3. 时间模型与标签词表

### 3.1 粒度阶梯

| 级别 | 典型单位 | 由谁产生 | 存储 |
| --- | --- | --- | --- |
| file | 全片 | probe / loudness | 汇总 |
| section | 8–60 s | section、VAD 聚合 | region |
| phrase | 2–8 s | 话语分段、乐句 | region |
| segment | 0.25–2 s | 所有边界取并集 | segment（基础段） |
| beat / bar | 0.58 / 2.32 s | tempo、downbeat | grid |
| event | 10–500 ms | 词、音符、onset、瞬态 | item |
| frame | 10–23 ms | f0、rms、chroma | feature sidecar |
| sample | 1/48000 s | 波形 | 二进制 |

基础段（segment）是**边界并集**切出的非重叠区间；并发标签挂在基础段上。事件（词、音符）可以跨基础段，单独存为 `items` 并引用所在段。段落（section）是基础段的父级。

### 3.2 标签词表（v0）

| 用户场景 | 标签组合 | 关系 |
| --- | --- | --- |
| 纯语音 | `{speech}` | — |
| 语音压 BGM | `{speech, music}` | `overlap(speech, music)` |
| 纯音乐 | `{music}` | — |
| 带唱词的音乐 | `{music, singing}` 或 `{singing}`（无伴奏） | `overlap(singing, music)` |
| 音效 | `{sfx}` | — |
| 静音 | `{silence}` | — |
| 无法判定 | `{noise}` 或空 | `needs-review` |

规则：

- `singing` 是**一等标签**，不是 `music` 的子类：它同时携带“有词”和“有音高”两种证据；
- `speech` 与 `singing` 互斥于同一人声层，但可以分别出现在不同 stem 或不同区间；
- `music` 指器乐/节奏/和声内容；歌曲区间通常是 `music + singing`；
- `sfx` 与 `music` 可以并发；`silence` 不能与任何有声标签并发（能量阈值定义）。

## 4. 原子能力目录

成本：S < 1 s/分钟；M = 秒级/分钟；L = GPU 秒级/分钟；XL = 分钟级/分钟。

### 4.1 T0 容器与物理量

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 支撑意图 |
| --- | --- | --- | --- | --- | --- | --- |
| `probe` | 容器、编码、声道、采样率、时长、指纹 | file | — | S | exact | 全部 |
| `loudness` | LUFS、true peak、LRA | file | — | S | exact | 混音、母带 |
| `silence` | 静音区间 | segment | — | S | exact | 切片、留白 |
| `stereo` | 声道布局、mid/side 宽度、相关性 | frame→file | — | S | exact | 空间、单声道检测 |
| `clipping` | 削波/直流偏移区间 | event | — | S | exact | 质控 |

### 4.2 T1 时间与元素

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 支撑意图 |
| --- | --- | --- | --- | --- | --- | --- |
| `vad` | 语音概率、语音区间 | frame→segment | — | S | estimated | 字幕、原声 |
| `music_activity` | 音乐概率、音乐区间 | frame→segment | — | S | estimated | BGM、复刻 |
| `hpss` | 谐波/打击能量比 | frame | — | S | exact | 音色、分离决策 |
| `onset` | 起音点、密度 | event | — | S | exact | 卡点、鼓型 |
| `tempo` | BPM、拍序列、八度歧义标记 | beat | onset | S | estimated | 剪辑、和弦 |
| `downbeat` | 下拍、小节网格 | bar | tempo | S | estimated | 结构、卡点 |
| `section` | 段落边界与类型（结构标签） | section | hpss+chroma | M | estimated | 复刻、hook |
| `stems` | vocals/drums/bass/other | file | — | L | approximate | 内容分析 |
| `stem_activity` | 每 stem 的能量曲线与活跃区间 | segment | stems | S | estimated | 配重、原声判断 |
| `space` | 混响时间/干湿比、声场宽度 | section | — | M | hypothesis | 复刻 |

### 4.3 T2 内容

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 支撑意图 |
| --- | --- | --- | --- | --- | --- | --- |
| `asr` | 文本、词/句时间、置信度 | event/segment | vad | XL | candidate | 字幕 |
| `langid` | 语言与置信度 | segment | asr 或独立 | S | estimated | 字幕 |
| `diarization` | 说话人聚类（不含身份） | segment | vad | L | estimated | 多说话人 |
| `svd` | 唱词人声检测、voiced ratio、f0 稳定度 | frame→segment | stems | M | estimated | singing 标签 |
| `lyrics_align` | 用户文本 → 逐词时间 | event | stems + 文本 | M | exact（时间）/ exact（文本来自用户） | 歌词 |
| `chords` | 逐拍/逐小节根音 + 性质 | beat/bar | stems + downbeat | M | estimated | 复刻、调性 |
| `bass_root` | 逐拍低音 MIDI/音级 | beat | stems | S | estimated | 和弦校验 |
| `melody` | 音高轮廓、音级序列 | event | stems | M | estimated | 动机、复刻 |
| `motif` | 动机重复（引用 melody 区间） | section | melody | M | estimated | hook |
| `drum_pattern` | kick/snare/hat 事件与型 | event/bar | stems+onset | M | estimated | groove、复刻 |
| `events` | AudioSet 事件标签 | segment | — | L | hypothesis | 音效、场景 |

### 4.4 T3 关系

| 能力 | 输出 | 粒度 | 依赖 | 成本 | 置信度上限 | 支撑意图 |
| --- | --- | --- | --- | --- | --- | --- |
| `overlap` | 并发标签的重叠区间与比例 | segment | L | S | exact | 语音压 BGM |
| `ducking` | 音乐在语音下的增益变化（若可测） | event | overlap + stem 曲线 | M | hypothesis | 混音复刻 |
| `energy_curve` | 短期响度曲线、落点、平台 | frame→section | — | S | exact | 剪辑、hook |
| `hook` | hook 候选（引用 energy + vocal + motif） | section | 多个 | S | estimated | 复刻 |
| `repetition` | 段落/乐句相似度、重复对 | section | chroma/timbre | M | estimated | 结构、hook |
| `cut_sync` | 切点与拍点关系（需视频切点） | event | tempo + 外部 | S | not-significant | 卡点 |

**原子性规则**：`hook`、`cut_sync` 这类能力**不产生新测量**，只做聚合与评分；它们必须列出所引用的原子证据 ID，否则不出结论。

## 5. 数据结构

### 5.1 顶层

```json
{
  "schema": "audio-evidence/0",
  "source": {
    "path": "2026-10-05_15-58-59.mkv",
    "sha256": "…",
    "duration": 374.112,
    "streams": [{"kind": "audio", "codec": "flac", "sr": 48000, "ch": 2}]
  },
  "capabilities": [
    {"id": "demucs.htdemucs", "version": "4.1.0", "params": "sha256:…", "status": "ok", "cost_ms": 0}
  ],
  "grids": {
    "frame": {"hop_s": 0.01, "n": 37411},
    "beats": [0.0, 0.58, 1.16],
    "bars": [{"index": 0, "start": 0.0, "end": 2.32}]
  },
  "boundaries": [0.0, 13.57, 76.8, 126.2, 177.5, 227.5, 293.9, 338.8, 359.2, 374.112],
  "segments": [
    {"id": "s0", "start": 0.0, "end": 13.57, "section": "sec0"}
  ],
  "sections": [
    {"id": "sec0", "start": 0.0, "end": 13.57, "label": "intro", "labelStatus": "estimated"}
  ],
  "evidence": [],
  "labels": [],
  "relations": [],
  "items": [],
  "features": [],
  "warnings": []
}
```

### 5.2 证据记录

```json
{
  "id": "e17",
  "cap": "chords",
  "kind": "hypothesis",
  "origin": "audio",
  "target": {"type": "bar", "id": "bar9"},
  "value": {"root": "F#", "quality": "min", "bass": "F#2"},
  "unit": null,
  "confidence": {"class": "estimated", "score": 0.74},
  "method": {"name": "pyin-bass + chroma-template + viterbi", "version": "0.1"},
  "paramsHash": "sha256:…",
  "derivedFrom": ["e3", "e9", "e12"],
  "costMs": 1820,
  "status": "ok"
}
```

- `origin`：`audio` / `video` / `text` / `human`；允许跨模态引用，但外部证据必须带来源路径或 ID。
- `kind`：`measurement`（可直接复现）或 `hypothesis`（模型判断）。
- `status`：`ok` / `low-confidence` / `unavailable` / `failed` / `skipped`。
- `derivedFrom` 形成 DAG；禁止循环。

### 5.3 标签与关系

```json
{
  "id": "l21",
  "segment": "s4",
  "label": "singing",
  "score": 0.58,
  "confidence": "estimated",
  "evidence": ["e31", "e32"],
  "method": "svd:vocals-stem",
  "status": "accepted"
}
```

```json
{
  "id": "x3",
  "type": "overlap",
  "subjects": ["l21", "l20"],
  "value": {"seconds": 49.4, "ratio": 1.0},
  "evidence": ["e31", "e33"],
  "confidence": "exact"
}
```

### 5.4 细粒度曲线（sidecar）

`features[]` 只存指针，不存数组：

```json
{"id": "f7", "cap": "melody", "target": {"type": "range", "start": 177.5, "end": 227.5},
 "path": "features/evenflow/melody_177.5_227.5.npz", "sha256": "…", "sr": 22050, "hop": 256}
```

JSON 保持小（目标 < 200 KB/分钟）；曲线走 sidecar，按内容哈希缓存。

### 5.5 意图（独立文件，不进分析缓存）

```json
{
  "schema": "audio-intent/0",
  "task": "breakdown | edit | subtitles | hook",
  "source": {"audioMap": "…/evenflow.audio.json", "visualMap": "…/shot-map.json"},
  "decisions": [
    {
      "id": "d1",
      "question": "这一段是否保留为原声？",
      "target": {"segment": "s4"},
      "answer": "keep",
      "because": ["l21", "x3", "v12"],
      "confidence": "estimated",
      "by": "planner"
    }
  ],
  "requests": [{"cap": "chords", "range": [76.8, 126.2], "reason": "d1"}]
}
```

- `because` 不能为空；引用可以跨模态（`v12` 来自视觉图）。
- `requests` 只能请求目录里已有的能力；调度器负责成本与依赖。

## 6. 两级分辨率：素材卡与按需探针

### 6.1 为什么需要两级

全量精细分析的成本不可接受，LLM 也不需要一开始就拿到所有曲线。正确的形态是数据库的“索引 + 行”：

- **素材卡（material card）**：入库时对每个素材跑一次的粗扫描，回答“整段素材大致由什么构成、在哪几段、有多确定”；
- **按需探针（probe）**：LLM 想读某个区间时，才对该区间跑指定能力，返回细粒度证据。

卡是索引，不是语义标签；探针是行，不是另一套系统。两者写入同一份证据图，卡只是它的低分辨率投影。

### 6.2 素材卡运行什么

- **运行时机**：素材入库一次；源文件指纹变化时重算；能力参数或能力实现版本变化时按需重算。**模型版本不触发卡片重算**——卡只依赖机械能力，与 LLM 模型无关（§6.7）。
- **运行能力**（只允许 S 级）：`probe`、`loudness`、`silence`、`stereo`、`vad`、`music_activity`、`hpss`、`onset`；`tempo` 可选。
- **禁止运行**：`stems`、`asr`、`chords`、`melody`、`events`——这些是探针能力。
- **粒度**：1 s 帧特征 → 10 s 聚合 → 合并成运行段（带迟滞，避免碎片）。
- **成本目标**：< 3 s CPU / 分钟；GPU 不参与。

```json
{
  "schema": "material-card/0",
  "asset": {"sha256": "…", "path": "…", "duration": 374.112},
  "tech": {"codec": "flac", "sr": 48000, "ch": 2, "lufs": -22.1, "truePeak": -10.4},
  "shares": {"speech": 0.11, "music": 0.82, "singing": 0.31, "sfx": 0.04, "silence": 0.07},
  "runs": [
    {"start": 0.0, "end": 13.6, "labels": {"music": 0.90, "sfx": 0.20}, "conf": "estimated"},
    {"start": 76.8, "end": 126.2, "labels": {"music": 0.86, "singing": 0.58, "speech": 0.21}, "conf": "estimated"}
  ],
  "signature": {"lufs": -22.1, "onsetRate": 2.4, "centroidHz": 1800, "tempo": [103.36, "ambiguous"]},
  "coverage": {"ran": ["probe", "loudness", "vad", "music_activity", "hpss", "onset"],
               "skipped": ["stems", "asr", "chords"]},
  "warnings": ["singing-ambiguous", "tempo-octave-ambiguous"],
  "costMs": 2100
}
```

`shares` 是时长占比，不是帧占比；`runs` 是合并后的粗区间；`signature` 供“找相似素材”用，不做语义解释。

### 6.3 三个工具动词

| 动词 | 作用 | 成本 | 返回 |
| --- | --- | --- | --- |
| `card(asset)` | 读素材卡；不存在则生成 | S | 卡片 JSON |
| `probe(asset, range, caps, budget)` | 对区间跑指定能力 | 按能力 | 证据子集 |
| `search(query)` | 在卡片索引上检索 | S | 素材 / 区间候选 |

`search` 只查卡片：`has(speech)`、`music-only`、`silence > 20%`、时长/响度范围、相似 signature。它不替代探针，只负责把候选缩到值得细看的区间。

### 6.4 合并规则

- 探针结果**不覆盖**卡片记录；新增 `refines` 关系（fine refines coarse），卡片保留原值；
- 卡片 `coverage` 明确列出 `ran / skipped`；LLM 不能把 `skipped` 当成“没有”；
- 探针按 `(asset, cap, paramsHash, range)` 缓存；同一区间重复请求直接命中；
- 卡片可由证据图重算，二者不一致时以证据图为准。

### 6.5 卡片的边界

- **卡片不是语义标签**：不写“访谈 / 歌曲 / vlog / 广告”，这些需要任务上下文与视觉；
- **唱词在粗分辨率下是不确定的**：可能表现为 `music+speech` 或 `mixed`，必须带 `singing-ambiguous` 警告；定性要等 `svd` 探针；
- **卡片不替代任务视图**：逆向拆解读 segments/labels，剪辑读候选，卡片只负责“先看哪里”。

### 6.6 评测

| 对象 | 指标 | 目标 |
| --- | --- | --- |
| 卡片 | 粗区间标签 F1（speech / music / silence） | 与人工粗标一致率 ≥ 85% |
| 卡片 | 成本 | < 3 s CPU / 分钟 |
| 卡片 | 候选压缩比 | 检索后需细看的区间 ≤ 全片 30% |
| 探针 | 按原子能力评测 | 见 §10 |
| 两级联动 | prefilter recall | 相关区间进入候选的比例 ≥ 95% |

### 6.7 LLM 标注覆盖层与视觉卡

**LLM 标注不进卡片。** 模型升级不影响机械卡；但 LLM 一旦“访问过”某段素材并给出了标注，读取时就以这份标注的最新版本为准，下一次访问时再追加更新。

```json
{
  "schema": "material-annotation/0",
  "asset": {"sha256": "…"},
  "runs": [
    {"start": 76.8, "end": 126.2,
     "labels": {"singing": 0.90, "speech": 0.10},
     "origin": "llm",
     "model": "…",
     "version": 3,
     "supersedes": 2,
     "createdAt": "2026-11-24T09:15:00Z"}
  ]
}
```

- **键**：`(asset.sha256, start, end)`。不按模型 ID 分键，避免模型升级让旧标注全部失效；`model` 只作溯源。
- **优先级**：同一区间有 LLM 标注 → 读 `llm:latest`；机械卡值并列返回，不删除、不改写。
- **更新**：LLM 下次读同一区间时追加新 `version`，旧版本保留；不做后台批量重标。
- **引用**：`intent.decisions` 引用 LLM 标注时必须标 `origin: llm`，不得当作测量值；置信 < 0.6 的标注不能单独作为取舍依据。

**视觉卡与音频卡分开。** 两者是独立文件、独立刷新、独立成本：

| | 音频卡 | 视觉卡 |
| --- | --- | --- |
| schema | `material-card/0` | `visual-card/0`（另立 spec） |
| 入库能力 | vad / music_activity / hpss / onset… | 镜头切分、关键帧、场景标签 |
| 刷新 | 源指纹 / 能力版本 | 视觉能力版本 |

- **唯一连接键**：`(asset.sha256, t0, t1)`；跨模态读取由编排层按区间 join，不生成合并卡。
- **原因**：合并会强制统一粒度与刷新节奏，一次视觉重算会连带污染音频卡缓存；按需查询只在任务需要时 join。
- **查询形态**：`card(asset)` 分别返回音频卡与视觉卡；`probe(asset, range, caps)` 的 `caps` 决定走哪一侧。

## 7. 两个任务视图

### 7.1 逆向拆解（breakdown）

- 读全量：`segments + labels + relations + items`；
- 视觉侧提供镜头切点、人物、口型、画面文字，写入 `origin: "video"` 的证据；
- LLM 要回答的只是“这个区间里哪些部分存在”，而这句话在数据里就是**基础段的标签集合**；
- 重建视频 = 证据 + 视觉 + 意图，不要求任何单一能力“理解整片”。

### 7.2 剪辑素材理解（edit）

- 源素材通常不混音，扫描层（T0 + 廉价 T1）已足够；
- 输出的是**候选**，不是决定：

```text
material candidates
  0.0-5.2    speech .91  sfx .12   [in-frame? → visual]
  5.2-12.0   music .88            [BGM candidate]
  12.0-18.4  silence .97          [可留白]
```

- “原声 / 叠加”的判定需要视觉（是否画内）与意图（成片风格）；音频层只提供 `speech / music / sfx / silence` 与重叠关系；
- `intent.decisions` 记录取舍与引用，供回放与审计。

## 8. LLM 接口

### 8.1 文本投影（默认视图）

```text
audio evenflow  374.1s  scan+deep  lufs -22.1
  grid    103.36 BPM* 164 bars  estimated
  segments
    0.00-13.57   music .90  sfx .20
    13.57-76.80  music .92  speech .04
    76.80-126.20 music .86  singing .58  speech .21
    126.20-177.50 music .93
    177.50-227.50 music .88  singing .64  speech .12
    227.50-293.90 music .90
    293.90-338.80 music .87  singing .61  speech .10
    338.80-359.20 music .84
    359.20-374.11 silence .96
  relations
    76.80-126.20  overlap(singing, music) 1.00
    177.50-227.50 overlap(singing, music) 1.00
  coverage  ran: probe,vad,stems,section,svd,energy  skipped: asr,chords,melody
```

- 每行只给“存在什么 + 分数”；证据 ID 用 `--with-evidence` 才展开；
- `coverage` 让 LLM 知道什么没测，避免把“没跑”当成“没有”。

### 8.2 区间查询

`audio ask --range 76.8-126.2 --what labels|relations|evidence|features`

- 只返回该区间的证据，默认不含曲线；
- 查询结果与主文件同源，不产生第二份真相。

### 8.3 决策规则

1. 没有 `labels` 支撑的结论，标 `inferred-by-llm`，不得写入 `intent` 之外的产物；
2. 每个 `decision.because` 至少引用一个证据；引用 `skipped` 的能力要显式写“未测”；
3. 低置信（score < 0.6）的标签不能单独作为取舍依据，必须并列其他证据或请求补测。

## 9. 能力选择与成本

| 层级 | 内容 | 默认触发 |
| --- | --- | --- |
| `scan` | T0 + vad / music_activity / hpss / onset / tempo / stereo | 入库时每个素材一次（生成素材卡） |
| `deep` | stems / stem_activity / section / space / diarization / events | 逆向拆解、复刻任务的探针 |
| `content` | asr / svd / chords / bass / melody / motif / drum_pattern / lyrics_align | 任务需要时的探针 |
| `targeted` | 任意能力的区间重跑 | 查询、补测 |

`scan` 只在入库时跑，是 §6 素材卡的来源；`deep` / `content` 不在入库时跑，只在 `probe(range)` 中触发。选择由**任务模板 + 卡片证据**决定；LLM 可以通过 `intent.requests` 请求，但不直接调用模型。所有 `skipped` 必须记录原因，供 `coverage` 展示。

## 10. 评测

- **原子评测**：每个能力独立基准（合成 + 真实），指标在 RES-006 / PLAN-2026-11-24-music-reading-probe 里定义；
- **素材卡**：粗区间标签 F1、入库耗时、候选压缩率、预筛召回（§6.6），与原子评测分开统计；
- **证据完整性**：对任务模板检查 `coverage` 是否满足（例如字幕任务缺 `asr` 即不完整）；
- **决策质量**：在 20–30 个短任务上，人工评 `intent.decisions` 的正确性与引用是否成立；
- **成本**：每能力的中位耗时、每分钟成本、缓存命中率；
- **校准**：置信度分桶后的实际正确率，偏差 > 0.25 的能力不得输出数值置信度。

## 11. 与现有文档的关系

- SPEC-010 §5.6 的 Audio Map 是**文件级**投影；本 spec 定义其内部证据模型，不改变产品承诺；
- RES-006 的三层（骨架/内容/事实）升级为 M/L/R + I；文本树与只含声音的 `film.html` 仍是投影；
- `film.html` 协议不变；`intent` 导出的声音 film 只使用 `audio` + `#t` + `at` + `volume` + `fade`；
- 现有 `audio-map.json` 字段保留，新增 `segments/labels/relations/items/features`，旧字段可由新结构派生。

## 12. 开放问题

1. **标签词表是否够用？** v0 只有 speech / singing / music / sfx / silence / noise；环境声、掌声、笑声是否需要一等标签？
2. **`singing` 与 `speech` 的边界**由谁定：SVD 模型、f0 稳定度，还是用户任务？需要标注集。
3. **基础段的最小时长**：0.25 s 是否合理？太细会让标签碎片化，太粗会丢并发边界。
4. **跨模态证据的 ID 空间**：视觉证据是否复用同一 `evidence` 数组，还是单独 `visual-evidence` 文件后合并？
5. **`space`（混响/声场）**是否需要独立能力，还是并入 `stem_activity` 的描述符？
6. **置信度分数**：用校准概率还是序数（low/med/high）？前者更可算，后者更稳。
7. **人工修正**的存储：追加覆盖记录（推荐）还是版本化整份 map？
8. **成本上限**：单分钟素材的 `deep + content` 预算定在多少秒，决定默认跑哪些能力。
9. ~~卡片刷新~~ → **已定**：机械卡与模型版本无关；LLM 标注是独立覆盖层，按 `(asset, 区间)` 取最新版本，下次访问时更新（§6.7）。
10. ~~粗网格~~ → **待实测**：1 s 特征 + 10 s 聚合在实验前不变；对话密集是否要 2 s、音乐是否要小节级，见 [PLAN-2026-11-24-material-card-grid](../plans/2026-11-24-material-card-grid-probe.zh-CN.md)，结果出来前不推进。
11. ~~卡片与视觉卡合并~~ → **已定**：不合并，音频卡与视觉卡分开，时间轴为唯一连接键，按需查询（§6.7）。
