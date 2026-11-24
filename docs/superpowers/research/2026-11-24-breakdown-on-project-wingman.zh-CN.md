---
id: RES-009
type: research
status: 调研中
date: 2026-11-24
related: [SPEC-013, SPEC-011, SPEC-012, R-513, R-511, R-512, RES-003, RES-008]
---

# 用 project_wingman 实测可移植拆解包：一张卡、一棵树与已知真值的对照

> 日期：2026-11-24
> 关联：[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[SPEC-011](../specs/2026-11-24-audio-evidence-model-design.zh-CN.md)、[SPEC-012](../specs/2026-11-24-color-evidence-model-design.zh-CN.md)、R-513、R-511、R-512、[RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-008](2026-11-24-color-tree-on-real-clips.zh-CN.md)
> 调研问题：把 `packages/breakdown` 放到一段真实成片上，能否跑通两张卡、一棵树和全部音频探针；结果与独立已知真值差多少；真实媒体会暴露哪些合成测试看不到的问题？
> 证据等级：新增一轮可复现实测（`packages/breakdown/bench/wingman.mjs`），素材是用户本机的 `project_wingman.mp4`（190 MB，未入库）；对照真值来自同项目的 `film.html` 与 `.dev/audio-research/` 里早先的 Python 结果。
> 结论边界：单段 1080p SDR 成片、单机 Windows、Node 24；只测色彩与音频 T0/T1，不测 VAD 模型、ASR、stems、10-bit/HDR，也不测宿主 `openfilm` 的 Evaluator 一致性。

## 0. 结论

1. **端到端跑通。** 109.433 s、1920×1080@30、H.264 + AAC 2ch 48 kHz 的成片，色彩卡冷跑 **5842.970 ms**、音频卡冷跑 **4409.321 ms**；同进程第二次物化分别为 **4.071 ms / 7.728 ms**，两张卡除 `costMs` 外逐字段一致（`identical=true`）。
2. **音频卡达到 M2 成本门槛。** 4409 ms / 1.824 min = **2.42 s/分钟**，低于 SPEC-013 的 3 s/分钟；色彩卡 **3.20 s/分钟**，SPEC 没有色彩成本门槛，瓶颈是全片 1080p 解码（`shots` 2842 ms + `stats` 2970 ms），不是采样后的色彩 DSP（`palette` 14 ms）。
3. **已知真值精确命中。** 时长 109.433 s；1920×1080@30 H.264、BT.709、tv range、8-bit；AAC 48 kHz 2ch；整体响度 **-14.3 LUFS**、真峰 **-1.7 dBTP**、LRA **11.2**——与 Python 音频树逐项一致。
4. **真实成片抓出两个真实缺陷。** `audioOf` 把容器采样率当成 PCM 采样率，导致 48 kHz 源在 8 kHz 解码时所有时间轴缩短为 1/6；`stereo` 默认走单声道 PCM，导致相关性恒为 1、宽度恒为 0，却仍标 `exact`。两个都已修复并加了回归测试；包内测试 **32/32 通过**，`tsc --noEmit` 无输出。
5. **色彩树在这段成片上成立，但不如 RES-008 干净。** 全片 `fitTree` 逐像素 ΔE00 均值 **1.193**（p50 0.922 / p90 2.475 / p99 4.325 / max 22.835，`over5` 0.7%），只做锚是 **9.921**，树拿到 **88%** 的误差下降；前 40% 拟合 **0.992**，盲迁移到尾段 **1.643**（`over5` 3.7%）。尾部退化与分段调色、转场帧和快速运动相符；RES-008 两段素材的增益是 97%。
6. **镜头数量对上了，切点构成没对上。** 检测到 28 个内部切点，与 Python 在阈值 0.3 下的 28 个一致；但对 `film.html` 的 20 个剪辑点只有 13 个命中（precision 0.464 / recall 0.65 / F1 0.542，命中平均偏差 **91 ms**）。漏掉的 7 个里 **6 个带 0.4 s fade**；15 个误报里 **10 个**落在 71.8–75.9 s 的导弹飞行段（快速运动）。
7. **tempo 未达标，但诚实。** 读出 **172.538 BPM** vs librosa **123.0**，`ambiguous=true`、候选 172.5/186.9/203.9。换 16 kHz、22.05 kHz 仍是 203.9/204.2；根因不是采样率，而是自相关“最短强峰”在完整混音上锁到了细分/重音。合成 click 测试 ±3 BPM 通过，说明公式没错，混音上的估计器不够。
8. **静音是语义差异，不是数值错误。** -60 dBFS 数字静音判为 0 段；Python 的 0–0.5 s 是自适应阈值裁出的“安静开场”。`energy_curve` 显示 0 s 为 **-34.243 dBFS**、0.25 s 为 -26.435、0.5 s 为 -15.712（BGM 淡入），确实不是数字静音。产品若需要“开场留白”，应新增自适应安静区间能力，而不是改数字静音阈值。
9. **降级路径有效。** `vad` 返回 `unsupported` + `vad-model-missing`，`overlap` 返回 `unverified` + `no-vad`，没有把缺失模型伪造为结果；`music_activity` 86.0 s vs Python 69.5 s，只能当粗标（8 kHz 下比例 0.788，16 kHz 升到 0.946）。
10. **M0–M2 的“可跑、可缓存、可解释”在真实成片上成立。** 下一优先级不是继续加能力，而是淡入淡出切点、tempo 估计、自适应安静语义，以及一条不提交素材的真实媒体回归入口。

## 1. 素材、环境与跑法

### 1.1 源片

| 项 | 值 |
| --- | --- |
| 文件 | `G:/bin/video_ai/video_ai_project_optimized/project_wingman/project_wingman.mp4` |
| 大小 / sha256 | 190,487,562 bytes / `a901e6583acf…` |
| 时长 | 109.433 s |
| 画面 | 1920×1080、30 fps、H.264、BT.709、tv range、8-bit |
| 音频 | AAC、48 kHz、2ch |
| 内容 | 21 个 `<video>` 片段拼成的完整成片：起飞、空中格斗、导弹发射/命中、返航；BGM 从 `daredevil.flac#t=70,179.433` 截取并压在 0.45 音量 |

### 1.2 已知真值从哪来

- **剪辑点**：`film.html` 的 21 个 clip 共 20 个 `at=` 边界；另有 9 段 VO 和 1 条 BGM，但这里只把视频边界当“剪辑点”真值。
- **音频**：`.dev/audio-research/out/audio_tree_project_wingman.txt`，早先 Python 链路的结果——-14.3 LUFS / -1.7 dBTP、music 69.5 s、librosa tempo 123.0 BPM、阈值 0.3 下 28 个 scene cuts。Python 的 silence 0–0.5 s 使用自适应阈值，这一点在对比时必须单独说明。
- 这些真值不是新包的参考实现，而是**独立先验**；因此它们既能验证数值，也能暴露语义差异。

### 1.3 跑法

```sh
node packages/breakdown/bench/wingman.mjs \
  --video "G:/bin/video_ai/video_ai_project_optimized/project_wingman/project_wingman.mp4" \
  --json "$TEMP/wingman-breakdown-report.json"
```

默认参数：`--sr 8000`、`--fps 1`、`--width 96 --height 54`、`--max-frames 110`；分析输出写到系统临时目录 `<tmp>/openfilm-breakdown/wingman`，每次默认清空 `analysis/`，保证第一遍是冷跑。基准脚本只吃本机素材，不向仓库写入任何媒体或分析产物。

环境：Windows 11、Node v24.19.0、pnpm 9.15.9、ffmpeg/ffprobe 9.0.1。单机单次计时，下面所有毫秒数只作量级参考。

## 2. 源片事实与两张卡

### 2.1 `probeAudio` / 技术标签

`probeAudio` 与参考 `probe` 都返回与 ffprobe 一致的技术标签（见 §1.1 表），`confidence=exact`。这也说明 Provider 的容器探测与产物指纹走的是同一条路径。

### 2.2 色彩卡

冷跑 **5842.970 ms**，热跑 **4.071 ms**，`identical=true`；`coverage.ran=[shots, stats, palette]`，没有 skipped。

| 字段 | 值 |
| --- | --- |
| `Lp`（亮度分位） | 3.95 / 44.01 / 83.00 |
| `chromaMean` / `chromaP95` | 7.61 / 17.27 |
| `contrast` | 23.7 |
| `shotCount` | 29（28 个内部切点） |
| 调色板 | `#45545b` 32.1%、`#7b888b` 29.2%、`#151e24` 20.0%、`#bdc0bb` 17.9%、`#966549` 0.9% |

调色板与成片观感一致：低饱和的青灰机身、深色座舱/海面、浅灰高光，加一点暖色火焰。`#966549` 只占 0.9%，说明暖色只出现在导弹尾焰等局部。

### 2.3 音频卡

冷跑 **4409.321 ms**，热跑 **7.728 ms**，`identical=true`；8 个卡片能力全部 `ran`。

| 字段 | 值 |
| --- | --- |
| `lufs` / `truePeak` | -14.3 / -1.7 |
| `onsetCount` / `onsetPerMin` | 169 / 92.659 |
| `tempo` / `tempoAmbiguous` | 172.538 / true |
| `musicRatio` | 0.788 |

`loudness` 标记 `exact`，因为使用的是 Provider 的 ebur128 测量；`tempo` 与 `music_activity` 标记 `estimated`，符合能力上限。

## 3. 色彩：树在成片上的拟合与跨时间迁移

### 3.1 全片 `fitTree` 能力

调用公开能力 `fitTree({maxFrames:110})`，共 109 帧、3 个 op，耗时 **4147.912 ms**（含 1 fps 抽帧解码）：

| 指标 | 值 |
| --- | ---: |
| 均值 ΔE00 | **1.193** |
| p50 / p90 / p99 | 0.922 / 2.475 / 4.325 |
| max | 22.835 |
| `over5` / `over10` | 0.7% / 0.1% |
| 只做锚的均值 | 9.921（p90 14.768） |
| `improvement` | **0.88** |
| `confidence` | model |

### 3.2 头部拟合 → 尾部盲迁移

把 0–40% 当作拟合段、40%–结尾当作留出段：

| 阶段 | 帧数 | 均值 ΔE00 | p50 | p90 | p99 | `over5` | 耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 头部拟合 | 44 | **0.992** | 0.774 | 1.851 | 4.061 | 0.6% | 386 ms 拟合 + 215 ms 评估 |
| 尾部迁移 | 66 | **1.643** | 1.093 | 3.554 | 7.124 | 3.7% | 307 ms |

### 3.3 怎么读这组数

- **树确实在这段成片上工作。** 0.88 的误差下降意味着“规范中性锚 → 目标成片”这段差距里，88% 被 3 个可读 op 吃掉了；`over5` 只有 0.7%，绝大多数像素落在 5 ΔE 以下。
- **但这不是“还原作者的调色步骤”。** 拟合目标是最终渲染的像素分布，成片本身已经包含 CSS `grade/g-bright/g-flat` 与逐段滤镜。全局单树拟合的是这段成片的平均 look，不区分 s9 的 `g-bright`、s11–s13 的 `g-flat`；尾部 1.643 明显高于头部 0.992，正是分段调色与转场/运动帧的代价。RES-008 的 97% 增益来自两段风格更统一的素材，这里不能直接类比。
- **尾部 3.7% 的 `over5` 是真实长尾。** 其中包含快速运动的导弹段和 fade 帧；单像素 max 22.8 属于极端尾部，不是整帧失败。
- **求值器仍是同一套参考实现。** 这里的 ΔE 是“规范 Evaluator 下树与目标帧”的残差，不是宿主 `openfilm` Evaluator 与规范 Evaluator 的一致性；后者仍是 SPEC-013 §10.2 的未完成项。

## 4. 音频：逐能力结果与真值对照

### 4.1 总表

| 能力 | 结果 | 对照 | 判定 |
| --- | --- | --- | --- |
| `probeAudio` | 1920×1080@30 H.264 / AAC 48k 2ch / 109.433 s | ffprobe | 一致 |
| `loudness` | -14.3 LUFS / -1.7 dBTP / LRA 11.2 | Python 音频树 | 一致 |
| `silence`（-60 dBFS） | 0 段、比例 0、总时长 109.433 | Python 自适应 0–0.5 s | 语义不同 |
| `stereo` | 2ch、width 0.584、correlation 0.492、未反相 | 成片为立体声混音 | 合理 |
| `hpss` | harmonic 0.825 / percussive 0.175 | 无独立真值 | 量级合理 |
| `onset` | 169 个、92.659/min | 无独立真值 | 仅参考 |
| `tempo` | **172.538 BPM**，ambiguous，候选 172.5/186.9/203.9 | librosa **123.0** | **失败** |
| `music_activity` | 86.016 s，比例 0.788 | Python music 69.5 s | 偏大 16.5 s |
| `vad` | `unsupported`，`vad-model-missing` | 无模型 | 诚实降级 |
| `overlap` | `unverified`，`no-vad` | 依赖 VAD | 诚实降级 |
| `energy_curve` | 0.25 s 窗；0 s = -34.243 dBFS | 与淡入一致 | 合理 |

### 4.2 tempo 为什么错

- 8 kHz：172.538 BPM，lag 13；候选 172.538 / 186.916 / 203.908，分数 0.376 / 0.364 / 0.342，`ambiguous=true`。
- 16 kHz：203.908 BPM，候选 203.908 / 224.299 / 172.538；22.05 kHz：204.198 BPM，候选 204.198 / 224.618 / 172.783。三档都不是 123.0，且都标记歧义。
- 时间分辨率不是主因：`stft` 的 `maxFrames:4096` 会把 hop 从 128 抬到 214（8 kHz）或 427（16 kHz），但换算成秒都在 **26.7 ms** 左右，三档一致；改变采样率并没有改变帧率。
- 更可能的原因是自相关“最短强峰”策略：在 123 BPM（拍周期 0.488 s，8 kHz/lag 18）之外，混音里的细分与重音给出了更强的 lag 13（0.348 s）。合成 click 上 ±3 BPM 通过，说明公式与 STFT 没错，是**混音上的峰值选择**不成立。
- 这条失败被完整暴露为 `ambiguous=true` + `tempo-ambiguous`，没有伪装成确定值；这符合 SPEC-013 的诚实性要求，但 M2 的“音频结构指标复现”不能把 tempo 算作达标。

### 4.3 静音与音乐活动

- `silence` 的 `exact` 只承诺“数字静音”。这段成片的开场是 BGM 2 s 淡入：`energy_curve` 从 -34.243 dBFS 起步，0.5 s 到 -15.712；Python 的 0–0.5 s 是自适应阈值下的“近静音/安静段”。两者都对，但**不是同一个量**。如果产品要用“留白/开场空镜”，需要新增 `quiet` 或自适应 `silence` 能力，并在卡片里写明阈值语义。
- `music_activity` 以音调能量为特征，8 kHz 下 86.0 s（0.788）、16 kHz 下 103.4 s（0.946）、22.05 kHz 下 104.3 s（0.953）。采样率越高，高频 tonal 成分越多，比例越偏高；它只能作为粗标，不能替代 Python 的 16 段音乐区间。

## 5. 镜头切点：数量对上，构成没对上

### 5.1 对 `film.html` 20 个剪辑点

| 指标 | 值 |
| --- | ---: |
| 检测到的内部切点 | 28 |
| 命中（±0.35 s） | 13 / 20 |
| precision / recall / F1 | 0.464 / 0.650 / 0.542 |
| 命中平均绝对偏差 | **0.091 s** |
| 漏检 | 7.75、19.25、31.585、47.141、60.141、66.141、82.277 |
| 误报 | 18.067、25.533、41.6、71.8、71.9、72、72.1、73.8、73.9、74、74.233、75.7、75.8、81.6、86.167 |

- **7 个漏检里 6 个是带 `fade` 的转场**：s5（19.25，fade 0.4）、s8（31.585）、s11（47.141）、s13（60.141）、s14（66.141）、s18（82.277）。0.4 s 的淡入把帧间差摊薄，0.3 阈值看不到。
- **7.75 是弱硬切**：s2 `takeoff_top` → s3 `takeoff_catapult`，没有 fade；阈值降到 0.2 时能检出。
- **15 个误报中 10 个落在 71.8–75.9 s**，即 s15 `missile_flight` 的快速运动段；另有 41.6 与 86.167 是对同一切点的重复检出，18.067 是 s4 爬升段的运动，81.6 是 s17 命中前的运动/fade。
- 检测到 28 个内部切点，与 Python 阈值 0.3 的 28 个数量一致；但两个标尺不同：`film.html` 标的是“剪辑点”，Python 标的是“场景变化”，后者包含素材内部切换。数量一致不能当作逐点一致。

### 5.2 阈值敏感性

| 阈值 | 切点数 | precision | recall | F1 | 仍漏 |
| --- | ---: | ---: | ---: | ---: | --- |
| 0.30 | 28 | 0.464 | 0.650 | **0.542** | 7.75、19.25、31.585、47.141、60.141、66.141、82.277 |
| 0.20 | 54 | 0.259 | 0.700 | 0.378 | 19.25、31.585、47.141、66.141、82.277 |
| 0.15 | 73 | 0.205 | 0.750 | 0.323 | 19.25、31.585、47.141、66.141、82.277 |

降阈值只能救回 7.75，其他 fade 仍漏，同时把导弹段和运动帧的误报从 15 个放大到 40+。**问题不是阈值，而是缺少淡入淡出模型**；下一步应做 fade/dissolve 检测（双阈值 + 长窗能量斜坡 + 前后帧差持续期），而不是继续调 0.3。

## 6. 真实成片抓出的两个缺陷

### 6.1 `audioOf` 用错采样率（已修复）

- **症状**：修复前，同一段 109.433 s 成片报 `silence.total=18.239 s`（正好 1/6），silence 段丢失，tempo 213.6，music 14.3 s，onset/min 555.957。
- **根因**：`audioOf` 从 `probe()` 拿容器采样率 48000，但 Provider 按请求的 `sr=8000` 解码；所有“样本数 / sr”的时间轴都短了 6 倍。
- **修复**：`audioOf` 直接使用 `ctx.params.sr` 作为 PCM 采样率；Provider 契约明确为“`pcm` 返回 `opts.sr` 下的样本”。
- **回归测试**：`timings use the PCM rate, not the container rate`（伪 Provider 报容器 48 kHz、实际返回 8 kHz 样本，断言 total=3 s 且 gap 在 1–2 s）。

### 6.2 `stereo` 默认单声道（已修复）

- **症状**：修复前 `stereo` 报 `channels=1, width=0, correlation=1`，但置信度是 `exact`——把一个单声道解码结果当成了立体声事实。
- **根因**：`audioOf` 为省成本默认 `ch=1`，`stereo` 没有显式要求双声道；ffmpeg `-ac 1` 确实只返回一个声道。
- **修复**：`stereo` 调用 `audioOf(ctx, {ch:2})`；`stereoMetrics` 对单声道仍返回保守值，但不再由 `stereo` 主动触发。
- **回归测试**：`stereo asks the provider for both channels`（伪 Provider 模仿 ffmpeg 的 `-ac`，断言返回 2ch、反相时 correlation < -0.95、`phaseInverted=true`）。

### 6.3 测试结果与教训

- `pnpm --filter @openfilm/breakdown test`：**32 通过 / 0 失败**；`typecheck` 无输出。
- 这两个缺陷都**不可能被纯合成 Provider 发现**：合成 Provider 按请求返回正确的 `sr` 和声道数，正好绕过了真实 Provider 的两个行为。真实成片不是“更逼真的测试”，而是**契约边界的测试**。
- 建议保留一条不提交素材的真实媒体冒烟入口：用环境变量指向本地文件，无文件时 skip；至少断言“时间轴总长 ≈ 容器时长”与“stereo 的 `channels` 等于容器声道数”。

## 7. 成本、缓存与产物

### 7.1 卡片成本

| 卡片 | 冷跑 | 热跑 | 每分钟 | 主要成本 |
| --- | ---: | ---: | ---: | --- |
| 色彩 | 5842.970 ms | 4.071 ms | 3.20 s/min | `shots` 2842 ms（全片 1080p 场景扫描）+ `stats` 2970 ms（1 fps、96×54 抽帧解码）+ `palette` 14 ms |
| 音频 | 4409.321 ms | 7.728 ms | **2.42 s/min** | `loudness` 两次调用共 6301 ms（卡片 + 探针）、`pcm` 4 次 593 ms、`hpss` 1174 ms；其余 DSP < 1 s |

- 音频卡满足 M2 的 `<3 s/分钟`；色彩卡没有 SPEC 门槛，但 3.20 s/min 说明 1080p 全片解码是主成本，采样尺寸不是。
- 场景阈值扫描额外跑了 2 次全片 `scenes()`（共 8578 ms，其中 2 次约 5.5 s 是扫描实验），不计入产品卡片成本。
- 8 kHz 是成本最优默认值：同一段音频在 22.05 kHz 下单卡冷跑升到 **6453.664 ms**（3.54 s/min），已经越过 M2 门槛；16 kHz 单次 4208 ms，但 tempo/music 并没有变准。默认 8 kHz 应在文档中写成**成本选择**，不是精度选择。

### 7.2 缓存与产物

- 同源第二次 `materialize`：4.071 ms / 7.728 ms，两张卡 `identical=true`（比较时剔除 `costMs`）。
- 目录 Store：**13 个文件、61,453 bytes**（2 张卡 + 11 个证据集；`fitTree` 走 `runCapabilities`，不写卡片），版本化路径为 `<sha>/<cap>/<paramsHash>.v<n>.json`。
- 进程 RSS 约 **101 MB**（两张卡 + 全部探针跑完后的进程级读数，不是单卡峰值）。
- Provider 调用：`probe` 3 次 129 ms、`frames` 4 次 8490 ms、`scenes` 3 次 8578 ms、`pcm` 4 次 593 ms、`loudness` 2 次 6301 ms。`frames`/`scenes` 的多次调用来自卡片、探针与扫描实验，不能直接相加成单卡成本。

## 8. 边界与未验证

- **单段素材**：只有 project_wingman 一段成片；结论不能外推到动画、LOG、HDR、手机竖屏或低码率素材。
- **色彩**：sRGB 8-bit SDR；10-bit/HDR/ACEScct、蒙版、特效、时间曲线未测；树是全局单树，没有 per-shot 合成；ΔE 用参考 Evaluator，宿主一致性仍未验收。
- **音频**：无 Silero VAD 模型，`vad`/`overlap` 只能降级；无 ASR、stems、chords、melody；`tempo` 在混音上失败；`music_activity` 是启发式；`silence` 只认数字静音。
- **切点**：只对照 `film.html` 的 20 个剪辑点与 Python 的 28 个场景切点；未对照人工逐帧标注，也没有区分硬切/淡入/叠化/闪白。
- **计时**：单机单次，Windows 文件缓存、ffmpeg 版本、CPU 都会影响毫秒数；可比的是量级与瓶颈位置，不是绝对值。
- **未提交产物**：基准的 JSON 与 `analysis/` 留在系统临时目录，仓库只保留脚本与本文。

## 9. 对 SPEC-013 与下一步的影响

1. **M0–M2 的真实媒体退出证据补齐。** `packages/breakdown` 在真实 1080p 成片上完成了“两张卡 + 一棵树 + 全部音频探针”，缓存幂等、诚实降级、成本门槛（音频）均成立；SPEC-013 的变更记录应补这一条。
2. **P1：淡入淡出切点。** 0.3 阈值对硬切足够（命中偏差 91 ms），但对 0.4 s fade 系统性漏检；先做 fade/dissolve 检测，再谈提高切点召回。验收可用本片的 6 个 fade 边界 + 导弹段的 10 个运动误报。
3. **P1：tempo 估计器。** 在完整混音上，当前“最短强峰”会锁到细分；可试对数 tempo 先验（60–200）、谐波求和/梳状滤波、或 onset 包络上的 DP beat tracking。验收用本片 123.0 BPM，同时保留 `ambiguous` 输出。
4. **P1：安静区间语义。** 把 `silence`（数字静音）与 `quiet`（自适应/相对阈值）分开，卡片写清阈值；否则“开场 0–0.5 s”这类产品读法会持续误读。
5. **P2：真实媒体冒烟测试。** 环境变量指向本地文件，无文件 skip；只断言契约级事实（时长、声道、时间轴总长），不提交素材。
6. **P2：per-shot 树评估。** RES-008 已显示 per-shot 在异质素材上收益集中；本片的分段调色（`g-bright`/`g-flat`）正好是下一个检验场景，但先不要把 `fitPerShot` 塞进卡片默认路径。
7. **M3/M4 不变。** 本次没有模型、没有宿主 adapter；不要用这份报告宣称 VAD、ASR、自动出卡或 `.film/analysis/` 已完成。

## 10. 复现

```sh
# 全量：两张卡 + 色彩探针 + 音频探针 + 对照检查
node packages/breakdown/bench/wingman.mjs \
  --video "G:/bin/video_ai/video_ai_project_optimized/project_wingman/project_wingman.mp4" \
  --json "$TEMP/wingman-breakdown-report.json"

# 只看音频，换采样率做敏感性
node packages/breakdown/bench/wingman.mjs --video "<clip>" --only audio --sr 16000 \
  --out "$TEMP/openfilm-breakdown/wingman-sr16k" --json "$TEMP/wingman-sr16k.json"
```

预期输出：`duration/tech/lufs/truePeak/vad-honest/overlap-honest/scene-count-python` 为 ok；`tempo` 为 **FAIL**（172.5 vs 123.0）；`silence` 与 `cuts` 为 info。若把 `tempo` 或 `cuts` 改成“必须通过”，应先完成 §9 的 P1，而不是放宽检查。

包内回归：

```sh
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
pnpm check:docs
```
