---
id: RES-019
title: project_wingman 素材库上的迁移能力实测
type: research
status: 调研中
date: 2026-11-27
related: [SPEC-016, RES-018, RES-010, RES-003, R-511]
---

# project_wingman 素材库上的迁移能力实测

> 范围：R-511 分支迁入的 13 个新能力，在 `project_wingman/assets/library` 的 14 段视频与 2 首音乐上逐项运行，并抽取关键帧人工核对。
> 语料：`G:\bin\video_ai\video_ai_project_optimized\project_wingman\assets\library`，索引 `library.json`（25 个文件；14 视频 241.7 s，11 个声音 562.4 s）。媒体为硬链接，不进仓库。
> 环境：Windows 11，ffmpeg/ffprobe 9.0.1-full_build-www.gyan.dev，Node v24.19.0，分支 HEAD `c6faedf`。
> 方法：直接走 `packages/openfilm/vendor/breakdown` 的 `createBreakdown` + `createFfmpegProviders`，预算 `XL`，用 `run()` 不落盘（不写项目 `.film/analysis`）；每个能力单独运行，依赖（如 `shots`）会重复执行。对 4 个片段抽帧核对，帧图与原始 JSON 在本地 `out/wingman-frames/`、`out/wingman-eval*.json`。
> 缺失 provider：本轮没有 OCR、人脸、VAD、分轨、说话人、ASR provider；这几个能力按设计返回 `unsupported`，不计入准确率。

一句话结论：**镜头结构、重复帧/实际帧率、拍点已经能在真实素材上给出可用的数字；转场类型、构图黑边、overlay/嵌入素材在没有 OCR 与更强门控时误报明显；段落切分在整首音乐上基本失效。**

---

## 1. 效果判定

| 能力 | 本素材库结果 | 判定 |
| --- | --- | --- |
| `shots` / `rhythm` | 14 段共 29 个切点、43 个镜头；单镜头片段正确；闪光切点带 `flash` 标记与 `flash-cut` 警告 | **可用** |
| `cadence` | 重复帧比例 0.017–0.832，实际帧率提示 5–30；60 fps 文件实际只有 5 fps 的独有帧 | **最有用的一类信号** |
| `motion` | 43 镜：static 14、handheld 17、pan 5、push-in 4、pull-out 1、追踪失败 2 | **可用**；只回答镜头运动，不回答主体运动，阈值偏保守 |
| `kenburns` | 43 镜中 1 镜判为刚性 Ken Burns | 可用但命中很少 |
| `transitions` | 29 个事件与切点一一对应；类型 wipe 19 / dissolve 6 / fade 2 / cut 2；抽帧为硬切的镜头被判成 wipe | **位置可用，类型与时长不可信** |
| `composition` | 无人脸 provider，景别全部缺失；黑边仅命中 2 处，抽帧确认均为误报 | **暂不可用** |
| `overlays` | 4 段发现轨道：`wide` 命中真实“可灵AI”水印；`deck`/`catapult`/`fall` 为误报 | **候选可用**；需 OCR 与尺寸门控 |
| `embeddedAssets` | 1 个（`deck` 的 “photo”），来自同一条 overlay 误报 | **暂不可用** |
| `packaging` / `ocr` | `unsupported` + `no-ocr-provider`；`a.mp4` 画面内有内嵌中文字幕也读不到 | **不可用**（等 provider） |
| `beatGrid` | `awakening` 170.2 BPM、`daredevil` 152.6 BPM，p=0.005，683/819 拍 | **可用**；注意倍频与人工听校 |
| `sections` | 两首 240 s+ 的音乐各只找到 1 个边界（237 s、318 s） | **不可用** |
| 成本 | 14 段视频 + 2 首音乐、每能力单独跑一遍，共 147.0 s | 可接受；接入素材卡时应共享依赖 |

---

## 2. 逐段结构

| 文件 | 时长 s | 切点 | 切/分 | 中位镜长 s | 运动标签（按镜） | 转场 | 重复帧 | 实帧率 |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| `01_takeoff/deck` | 3.251 | 0 | 0 | 3.251 | static | 0 | 0.469 | 16 |
| `01_takeoff/top` | 5.062 | 0 | 0 | 5.062 | static | 0 | 0.832 | 5 |
| `01_takeoff/catapult` | 15.302 | 0 | 0 | 15.302 | static | 0 | 0.465 | 16 |
| `01_takeoff/climb` | 22.546 | 1 | 2.66 | 11.273 | static/static | 1 | 0.765 | 7 |
| `02_headon/wide` | 8.011 | 0 | 0 | 8.011 | pan | 0 | 0.202 | 24 |
| `02_headon/pass` | 7.100 | 1 | 8.45 | 3.550 | pan/pull-out | 1 | 0.355 | 19 |
| `03_dogfight/a` | 34.783 | 7 | 12.07 | 4.000 | ?/handheld×3/pan/handheld/push-in/pan | 7 | 0.132 | 26 |
| `03_dogfight/b` | 46.788 | 4 | 5.13 | 5.138 | push-in/pan/handheld/push-in/handheld | 4 | 0.275 | 22 |
| `04_strike/launch` | 5.062 | 0 | 0 | 5.062 | push-in | 0 | 0.201 | 24 |
| `04_strike/missile` | 22.546 | 6 | 15.97 | 3.167 | handheld×4/static/handheld/static | 6 | 0.017 | 29 |
| `04_strike/impact` | 4.156 | 2 | 28.87 | 0.439 | static/?/handheld | 2 | 0.000 | 30 |
| `04_strike/fall` | 41.833 | 7 | 10.04 | 1.217 | static×5/handheld×2/static | 7 | 0.473 | 16 |
| `05_egress/level` | 10.542 | 1 | 5.69 | 5.271 | handheld/handheld | 1 | 0.252 | 22 |
| `05_egress/outro` | 14.675 | 0 | 0 | 14.675 | handheld | 0 | 0.199 | 24 |

说明：

- `?` 是 `tracking-lost` 或过短闪光镜，没有运动标签；`impact` 的 2 个“切点”都是 `flash`，不是镜头切换。
- `shots.count` 是切点数，镜头数 = 切点 + 1；上表按镜头数展开运动标签。
- `cadence` 的实帧率是在 96×54 采样上按重复帧比例反推的提示值，不是容器帧率；它直接回答“这段素材能不能做慢动作”。

---

## 3. 关键问题与证据

### 3.1 overlay / embeddedAssets：一条真水印，三条误报

| 片段 | 轨道 bbox（归一化） | 判定 | 抽帧证据 |
| --- | --- | --- | --- |
| `wide` | `[0.85, 0.889, 0.15, 0.111]` | **真阳性**：右下角“可灵AI”水印 | 抽帧右下角水印与 bbox 重合；左上角更小的同款水印未被发现 |
| `deck` | `[0, 0.444, 1, 0.556]` | **误报**：整幅中段天空/机身带 | 抽帧无画中画、无水印；整幅宽度不应作为 overlay |
| `catapult` | `[0.2, 0.222, 0.2, 0.222]` | **误报**：云层区块 | 抽帧该区域只是天空 |
| `fall` | `[0.75, 0.667, 0.25, 0.333]` | **误报**：逆光海面 | 抽帧无 logo |
| `pass` | 无轨道 | **漏检**：画面是带播放器 UI 的录屏（进度条、按钮、侧栏都在） | 抽帧可见整条 Bilibili 播放器；静态 UI 未形成稳定块 |
| `a` | 无轨道 | **漏检**：底部有内嵌中文字幕 | 抽帧可见字幕；需要 OCR 才能确认是“字幕”而不是任意色块 |

`embeddedAssets` 唯一的输出来自 `deck` 的同一条带，判成 `photo`（`freezeRatio 0.6`、`uiChromeScore 0.15`）。没有 OCR 时它无法区分“画中画照片”和“背景里一块稳定区域”。

### 3.2 转场：位置对，类型与时长不对

- 29 个转场事件与 29 个切点一一对应，说明“这里发生了变化”是可信的。
- 类型分布：wipe 19、dissolve 6、fade 2、cut 2；时长 1.28–1.52 s，几乎等于分析窗口长度，而不是画面里真实的过渡长度。
- 抽帧核对：
  - `a` 在 10.2 s 处是干净硬切，报告为 `wipe top-bottom`（0.65）；
  - `pass` 在 2.5 s 处是干净硬切，报告为 `wipe top-bottom`（0.90）；
  - `impact` 的 2.9–3.0 s 是爆炸闪光，报告为两条 `wipe`。
- `fall` 在 1.05 s、1.78 s 两处判成 `cut`（0.95），说明分类器能识别“没有混合”的情况；问题在快速运动/闪光/相似画面下把硬切读成 wipe/dissolve。

### 3.3 构图：黑边是暗部误判，景别没有输入

- `catapult` 报 `bottom 0.111`，抽帧底部是深色甲板，没有黑边；
- `fall` 第 1、8 镜报 `top 0.028`，抽帧顶部是天空/云，不是黑边；
- 没有 face provider，`shotScale` 全部缺失；`composition` 目前只剩一个不可靠的 letterbox。
- 代码上 `barLength` 只按行/列平均亮度计数，深色但有纹理的区域也会被当成黑边；需要“低方差 + 黑电平 + 连续行”三个条件同时成立。

### 3.4 运动：镜头运动可用，但会被阈值吃掉“慢推”

- `catapult` 15.3 s 弹射镜头：`zoomPerSec 0.13`、`panPxPerSec 0.01`、`intensity 0.03`，判 `static`；镜头确实基本固定，主体（飞机）在动，这个标签对“镜头运动”是对的，但对剪辑语义“这段在动”不够。
- `climb` 第 2 镜 `panPxPerSec 5.06`、`zoomPerSec 0.45`，低于 `PAN_THRESHOLD`/`ZOOM_THRESHOLD`，判 `static`；这类缓慢推拉会被丢。
- `b`、`missile` 的大量 `handheld` 与 `rotationDegPerSec` 一致，符合空战镜头的抖动感。

### 3.5 拍点与段落

| 音乐 | BPM | p | 拍数 | 段落边界 |
| --- | ---: | ---: | ---: | --- |
| `audio/music/awakening.flac` | 170.213 | 0.005 | 683 | `[237]`（237–240.5 s 尾巴） |
| `audio/music/daredevil.flac` | 152.623 | 0.005 | 819 | `[318]`（318–321.9 s 尾巴） |

- 两首都过了置换检验（p=0.005），但 170.2 ≈ 2×85.1，存在倍频歧义；没有人工拍点真值，只能报 BPM 不能报 F1。
- `sections` 在整首音乐上只找到结尾淡出，没有主歌/副歌结构；`NOVELTY_MIN 0.2` / `PEAK_RATIO 0.35` 对密集配乐过严，或 50–3800 Hz、8 个对数带的特征不够区分段落。

### 3.6 重复帧是这个素材库最值得先用的信号

- `top` 是 60 fps 容器，但重复帧比例 0.832，实帧率提示 5；`climb` 30 fps 文件提示 7。
- `deck`、`catapult`、`fall` 的重复帧比例都在 0.46–0.47，提示 16 fps。
- 这意味着素材里有大量 AI 生成/转码产生的复制帧：慢动作、逐帧微调、精确到帧的切点都要先看 `fpsHint`，否则会在重复帧上做无效操作。
- `impact` 的 0.000 不应解读为“帧率完整”：它的两个切点都是闪光，采样窗口很短，样本不足。

---

## 4. 建议的修复顺序

| 优先级 | 问题 | 建议 |
| --- | --- | --- |
| P0 | overlay 把整幅宽/高条带当成轨道 | 拒绝 `w >= 0.9` 或 `h >= 0.9` 的轨道；再要求边缘/文字证据 |
| P0 | letterbox 把深色纹理当黑边 | 行/列同时满足低方差、黑电平、连续长度才计为黑边 |
| P0 | embeddedAssets 被 overlay 误报带偏 | 只在 OCR 存在或轨道尺寸/边缘证据充分时输出，否则给 `unverified` |
| P1 | 转场类型与时长 | 用切点前后各 3–5 帧的静态/混合证据区分 hard cut；不要用固定窗口长度当 `duration` |
| P1 | sections 在整首音乐上失效 | 用 2–4 首有段落标注的音乐做 bench，放宽 `PEAK_RATIO` 或改用时序嵌入/色度特征 |
| P1 | OCR 缺失 | 这是本素材库最大的语义缺口：内嵌字幕与播放器 UI 都读不到；先把 OCR provider 接进宿主，再谈 `packaging` |
| P2 | 慢推/慢拉被判 static | 降低 `ZOOM_THRESHOLD` 或在 `motion` 增加 `slow-push` 标签，保留原始 `zoomPerSec/panPxPerSec` 给消费方 |
| P2 | beatGrid 倍频 | 输出 `bpmCandidates: [bpm, bpm/2, bpm*2]` 或让消费方按场景选择，不把单一 BPM 当结论 |

## 5. 复现

```bash
node out/wingman-eval.mjs            # 14 视频 + 2 音乐，输出 out/wingman-eval*.json
ffmpeg -ss 1 -i .../wide.mp4 -frames:v 1 out/wingman-frames/wide.png
```

- `out/wingman-eval.json`：逐段紧凑结果；`out/wingman-eval-raw.json`：每个能力的原始 `records`。
- `out/wingman-frames/`：`deck`、`wide`、`catapult`、`fall` 与 `a`、`pass`、`impact` 转场附近的抽帧。
- 本实测只调用 `run()`，不写项目证据库；`openfilm breakdown probe` 的落盘路径另由 `breakdown-host.test.mjs` 覆盖。
