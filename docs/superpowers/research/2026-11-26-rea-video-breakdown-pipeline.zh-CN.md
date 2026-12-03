---
id: RES-017
type: research
status: 调研中
date: 2026-11-26
related: [SPEC-005, R-503, R-511, R-512, RES-002, RES-003, RES-008]
---

# rea-video 如何拆解一条视频：全流程调研

> 日期：2026-11-26
> 对象：`D:\rea-video`（rea-video 0.1.0，Apache-2.0，Python ≥3.10，约 28.7k 行 Python）
> 方法：逐模块静态审读源码，并与随包文档、`eval/RESULTS.md` 对账。**未在本机复跑管线**；文中的准确率、耗时、模型体积均转引自其文档，不是我们的复测。
> 行号约定：`xxx.py:NN` 相对 `D:\rea-video\rea_video\`；`docs/`、`eval/`、`skills/`、`scripts/` 相对 `D:\rea-video\`。

## 0. 摘要

- rea-video 把"拆解"拆成四层：**测量层**（切点、每镜特征、音频，确定性、可缓存）→ **判定层**（规则概率 + VLM/agent 投票，融合出结论）→ **复刻层**（每镜映射到 R01–R21 路线）→ **产物层**（`breakdown.json` IR + 报告 + 分层文档）。
- 一次 `decompose()` 只解码一次，按固定 12 个阶段跑完；此后 `finalize()` 只用已存证据重建全部结论与产物，改分类规则不需要重跑视频。这是它最值得借鉴的工程结构。
- 测量面很宽：96px 轨道切镜、15 种转场、480px 上每镜 30+ 个特征、OCR/贴纸/人脸/构图/嵌入素材、HPSS/节拍/调性/分轨/ASR/说话人。
- 判定是"规则否决 + 概率融合"：11 个标签、6 个有效组、log-pooling（确定性 0.6×权重，VLM 0.7）、冻结与刚体推拉两类硬约束、分歧显式标注、疑惑封顶 0.7。
- 复刻路线是**策略级**而非参数级：21 条路线给出原语链、候选模型和验收指标；只有 R17/R18 输出精确 ffmpeg 参数；**不提取 LUT**。
- 评测厚度与对外声称不匹配：README 主打 98.3–100%，而 `RESULTS.md` 里胶片 15.8%、整帧推镜 53.1%、SFX 等同随机，且 eval YAML 不随仓库发布。**它的强是工程结构的强，不是准确率的强。**

---

## 1. 调研对象与范围

| 项 | 值 | 依据 |
| --- | --- | --- |
| 版本 / 许可 | `0.1.0` / Apache-2.0 | `pyproject.toml:6-11` |
| Python | ≥3.10 | `pyproject.toml:10` |
| 运行时依赖 | numpy、opencv-python-headless、Pillow、PyYAML、videomd、onnxruntime | `pyproject.toml:12-19` |
| 可选依赖 | `ocr`（RapidOCR）、`asr`（sherpa-onnx） | `pyproject.toml:21-32` |
| 外部工具 | 必需 ffmpeg + ffprobe；可选 VLM API、Chrome（PDF）、capsule-cinema（复刻执行） | `media.py:40-43`、`vlm.py:3-11`、`pdf.py:34-46` |
| 测试 | **仓库不发布 `tests/`**；`AGENTS.md` 说测试是本地且被 gitignore | `AGENTS.md:9` |
| 评测 | 只随仓库发布 `eval/RESULTS.md`；`.gitignore:13-14` 忽略 `eval/*` | `RESULTS.md:176` |

本文回答三个问题：一条视频进入后**按什么顺序被拆**、**每步测了什么、拿什么证据**、**最后落成什么产物**。评价与借鉴见第 9、10 节。

---

## 2. 流水线全景

### 2.1 一次 decompose 的 12 个阶段

入口 `decompose()` 在 `pipeline.py:129`，参数默认值包括：`use_vlm=False`、`whole_vlm=True`、`ocr=True`、`workers=3`、`max_shots_vlm=60`、`stems=True`、`packaging=True`、`asr=True`、`speakers=True`、`survey=True`、`moments=True`（`pipeline.py:129-132`）。

| # | 阶段 | 关键调用 | 产物 / 去向 | 依据 |
| --- | --- | --- | --- | --- |
| 1 | 准备与取证 | `require_tools`、`video_info`、`provenance` | `info`、`prov` 贯穿全程 | `pipeline.py:133-141` |
| 2 | 建轨道 | `build_track` | 96px 灰度/HSV 缩略帧序列 | `pipeline.py:143` |
| 3 | 切镜 | `detect_shots` | `Shot[]`，含转场初判 | `pipeline.py:144` |
| 4 | survey 覆盖（可选） | `load_timeline` / `run_survey` / `shots_from_cuts` | `survey/timeline.json` 覆盖切点 | `pipeline.py:149-165` |
| 5 | 音频测量 | `analyze_audio` | `audio` 字典 | `pipeline.py:166-167` |
| 6 | 分轨（后台线程） | `extract_stems` → `refine_with_stems` | `stems/*.wav`，回写唱法字段 | `pipeline.py:168-183` |
| 7 | 静帧与联系表 | `extract_frames` / `key_sheets` | `shots/*.jpg`（1080px 首尾帧、320px 联系表） | `pipeline.py:189-210` |
| 8 | 包装分析 | `analyze_packaging` | 字幕/花字/贴纸时间轴 | `pipeline.py:212-225` |
| 9 | 逐镜取证 | `shot_features`、OCR、人脸、aspects、`deterministic`、`motion_events` | 每镜记录 | `pipeline.py:239-311` |
| 10 | 整片上下文重打分 | `video_context` + 二次 `deterministic` | 用整片转码/帧率上下文修正每镜概率 | `pipeline.py:321-326` |
| 11 | VLM 逐镜 + 整片 | `vlm_units`、`ask_json`、`WHOLE_PROMPT` | `shots[].vlm`、`whole_video_vlm` | `pipeline.py:330-416` |
| 12 | 分轨结果/说话人/ASR | `diarize`、`transcribe`、`prosody` | `speakers`、`speech` | `pipeline.py:418-459` |
| 13 | 组装与定稿 | breakdown dict、moments、memory、`finalize` | 全部文件 | `pipeline.py:460-503` |

第 9 步内部再分小步：贴纸区域裁剪 → 特征（可选择只测画面框内）→ 静态叠加层 → OCR → 嵌入素材 → 人脸 → 构图/运镜/格式 aspects → 确定性判定 → 关键帧与联系表 → 图形类镜头额外算运动事件（`pipeline.py:239-308`）。

### 2.2 数据流

```text
video.mp4
  │  ffprobe ──────────────► provenance / VideoInfo（相机、AIGC 标签、C2PA、编辑器签名）
  │  一次解码 96px ────────► 缩略帧轨道 ─► 切点/转场 ─► Shot[]
  │  一次解码 1080px ──────► 首尾帧 / 联系表 / 关键帧素材
  │  ffmpeg 立体声 22050 ──► STFT/HPSS ─► 音频事实；UVR+BandIt ─► stems
  ├─ 每镜 480px 采样 ──────► features（空间/时间/运动）+ OCR + 人脸 + aspects
  ├─ 确定性规则 ───────────► probs / evidence / facts（每标签）
  ├─ VLM（可选）───────────► label_probs + 描述 + 复刻 prompt（按缓存哈希复用）
  └─ fuse + decide ────────► 每镜结论 ─► 路线（R01–R21）─► production_plan
                                  └────► breakdown.json / report / VIDEO.md / 包装 / SFX
```

---

## 3. 阶段一：入口取证

`provenance()`（`probe.py:59-208`）从容器与流标签中抽取四类强证据：

| 证据 | 字段 | 强度处理 |
| --- | --- | --- |
| 拍摄设备 | `make`、`model`、Apple/Android 专用键 | 命中 → `hints.camera`，强证据 |
| AIGC 隐式标识 | 含 `aigc` 的键、GB 45438 JSON（`Label/ContentProducer/ProduceID`） | 标签值 1/2/3 才算强证据；自由文本必须带合法标签 |
| 生成器/编辑器/渲染器签名 | 正则表：Kling、即梦、Seedance、海螺、Veo、Sora、Runway、Pika、Vidu、PixVerse、Luma、Wan；CapCut、Adobe、DaVinci、Remotion、Blender、AE、无头浏览器、录屏器 | 按命中写入 `evidence` |
| C2PA / JUMBF | 容器 box `c2pa`/`jumb` | 仅当同时点名生成器时按 AI 证据处理 |

容器字节还会被扫描可读字符串（`probe.py:69-106`）。取证的结论只进入 `provenance`，再由判定层消费（`pipeline.py:271,325,829`）。

**边界**：平台转码经常抹掉这些标签；此时所有结论退回到像素测量与模型判断。

---

## 4. 阶段二：轨道、切点与转场

### 4.1 轨道

- 宽度固定 `THUMB_W = 96`（`shots.py:16`），灰度 float32 供差分，HSV 直方图 16×4×4 供相似度（`shots.py:101-105`）。
- 解码保留原始时间戳（VFR 用 packet pts），**不重采样帧率**（`media.py:194-221`），这是重复帧/pulldown 统计能成立的前提。

### 4.2 切点分数

```text
score = 0.6 × Bhattacharyya(HSV 直方图) + 0.4 × clip(4 × 平均像素差)
base  = 局部中值（半径 max(4, round(fps × 0.5))）
```

（`shots.py:149-152`）局部基线而非全局阈值，用来吸收整片亮度/活动水平差异。

三条接受路径（`shots.py:160-168`）：

| 路径 | 条件 |
| --- | --- |
| strong | `score > 0.30` 且 `score > 2.5·base + 0.06` 且变化像素 > 0.25 |
| relative | 变化像素 > 0.45 且 > `3·changed_base + 0.2` 且 `score > 4·base + 0.03` |
| still_swap | 前 3 帧像素完全不变（`pix_diff < 1e-3`）后换图 |

另有闪光抑制（`_brief_flash` / `_back_to_before`，`shots.py:170-173,292-310`）、短镜头合并（默认最短 0.35s，最短可保 0.12s，`shots.py:256-268`）。

### 4.3 特殊切点

| 类型 | 判据要点 |
| --- | --- |
| 跳剪 | 两侧帧相似、中间突变且不回弹；变化像素 ≥0.17，且 ≥2.5× 两侧中值（`shots.py:333-351`） |
| 锁定机位低帧率跳剪 | 仅 `fps ≤ 18` 启用；10×14 网格中"静止块"占比与行列命中（`shots.py:354-385`） |
| 淡入淡出 | 黑/白场连续 ≤2.5s，且每帧 std<4（`shots.py:180-198`） |
| 叠化 | 对 `k ∈ {0.12fps, 0.2fps, 0.45fps}` 拟合 `M = A + α(B−A)`，`α∈[0.2,0.8]`，相对残差 <0.20（`shots.py:206-229`） |
| 划像 | 6×8 块网格，多时间窗（0.3/0.6/1.0/1.6s），要求新画面占比单调增长（`shots.py:437-507`） |
| 闪光切 | 切后亮度 ≥ 两侧 +40 且 ≤1.5s 内衰减（`shots.py:388-403`） |
| MG 卡点 | 静止段 ≥0.4s 后画面突变，记为镜内 beat 而非切点（`shots.py:406-434`） |

### 4.4 转场类型

`transitions.py` 对渐变边界做三类拟合（边缘/混合/区域，`transitions.py:268-371`），再用运动签名区分移动型（`:435-450`）。可输出的类型：

`cut`、`jump`、`fade`（黑/白）、`flash`、`dissolve`、`wipe`（含 center_out/edges_in/diagonal）、`slide`（push/cover/reveal）、`whip`、`zoom`、`spin`、`shake`、`glitch`、`blur`、`effect`；survey 还能注入 `morph`、`match`（`survey.py:112-114`）。置信度直接取切点强度：硬切 `max(score, changed)`，淡变/渐变 0.5，叠化 `1−resid`，划像 `min(fits)`。

### 4.5 survey：让 agent 先看片再拆

`survey` 是可选的前置轮次（`pipeline.py:149-165`）：
1. 总览图：120×68 图块、≤240 块、0.33–3.0s 间隔（`survey.py:41-64`）。
2. 放大轮：144×81，每段 ≤18 帧、≤4s，最多 3 轮（`survey.py:384-442`）。
3. 每镜细节图，直到给出切点与关键帧（`survey.py:472-561`）。

没有 VLM 时，agent 在 `survey/` 下写 JEV 风格答案（`"cut .9"`、`"transition zoom .85"`），重跑 `survey` 汇总成 `timeline.json`（`survey.py:784-886`、`skills/rea-video/SKILL.md:34-37`）。有 timeline 后，切点以 survey 为准，转场类型默认保留检测器结果（`shots.py:525-564`）。

---

## 5. 阶段三：逐镜取证

### 5.1 分析规格

| 项 | 值 | 依据 |
| --- | --- | --- |
| 特征分析宽度 | 480px | `features.py:21` |
| 每镜采样 | ≤16 静帧 + ≤24 运动对；镜头 >12 帧时两端各裁 2 帧 | `features.py:212-220,245-246` |
| 首/尾帧 | `min(1080, 显示宽度)`，取 `start+0.05s` 与 `end−0.08s` | `pipeline.py:189-196` |
| 联系表 | 320px 解码、240px 单元格、≤8 关键帧 | `pipeline.py:73-105` |
| 渲染类补充 | 每 0.5s 一帧、12 帧条带（270px） | `motion.py:391-397` |

### 5.2 特征族

**空间**（`features.py:66-161`，按帧取中位数）：

| 字段 | 方法 | 用途 |
| --- | --- | --- |
| `noise_sigma` | Immerkær 3×3 核，屏蔽强边缘后估计 | 实拍传感器噪声 |
| `flat_ratio` | 8×8 块 std < 0.6 的占比 | 合成/图形画面 |
| `palette95` | 覆盖 95% 像素的 4-bit 颜色数 | 纯色/扁平设计 |
| `edge_density` / `axis_edge_ratio` | Sobel 强边占比、轴对齐占比 | UI/文字/矢量 |
| `dark_ratio`、`lit_*`、`detail_*`、`ink_*` | 分区亮度/纹理统计 | 暗场、精细暗部等规则输入 |

**时间**（`features.py:236-280,409-424`）：

| 字段 | 含义 | 典型用途 |
| --- | --- | --- |
| `dup_ratio` / `dup_period` / `dup_regularity` | 重复帧占比、周期、规律性 | 24→30、24→60、25→30 的 pulldown 签名 |
| `zero_pixel_ratio` | 完全不变像素占比 | 合成画面/冻结 |
| `temporal_noise` | 低幅差像素的中位差 | 传感器噪声佐证 |
| `sharp_alt` / `sharp_period` | 清晰度交替与自相关 | 插帧痕迹 |
| `pair_mad_*`、`start_end_mad` | 帧对差异分布、首尾差 | 冻结/静止判定 |

**画面框与运动**（`features.py:300-359,427-476,490-652`）：

- `picture_box` / `bar_share` / `photo_aspect`：黑边与画中画检测。
- `global_motion`：≤300 角点 + 前后向 LK + RANSAC 仿射，输出缩放、旋转、平移、残差、内点率。
- `motion_summary`：`zoom_per_s`、`pan_px_per_s`、`pan_dir_deg`、`kenburns_score`、`camera`（`static`、`static_with_subject_motion`、`planar_zoom_pan`、`handheld_like`、`smooth_move`）。
- 运动学（160px、≤6 帧）：Farneback 稠密流 → `net_zoom_pct`、`parallax_score`、`camera_traj`（推/拉/摇/俯仰）、`pose_change`、`motion_regime`（`near_static`/`camera_only`/`anchored_pose`/`articulated_action`）。

### 5.3 叠加层、文字与素材

| 项 | 方法 | 输出 |
| --- | --- | --- |
| 静态叠加层 | 全片冻结边缘像素成框 | `overlay` 层、位置带（上/中/下） |
| OCR | RapidOCR，整片 2fps、≤240 次；稀疏时每镜 1–4 帧兜底 | `text` 项（文字、置信度、bbox、带、角度），聚成字幕/标题/标签轨道 |
| 贴纸 | 10fps、160px、8px 单元；严进宽出（只收有退出/循环/PiP） | `animated_sticker`/`static_sticker`/`pip` |
| 人脸 | YuNet 320×320，阈值 0.6；Haar 兜底 | `face_presence`、中位脸面积 |
| 构图 | 主体（最大脸/最锐利块/中心）、景别阈值、机位支持、格式分类 | `aspects`：ecu/cu/mcu/ms/fs/ls；talking_head/desk/product/vlog/other |
| 嵌入素材 | 16px 块纹理/熵，矩形与亮面板 | `video_clip`/`photo_or_image`/`screen_recording`/`screenshot` |
| 运动事件 | 仅图形类镜头（180px、≤15fps、4px 单元） | 出现/消失/变化事件、缓动、扫过、颜色、层运动 |

### 5.4 每镜记录

逐镜组装为一条记录：`id`、起止帧/秒、`transition_in`、`features`、`faces`、`aspects`、`overlay`、`text`、`layers`、`embedded_assets`、`deterministic{probs,evidence,facts}`、素材路径、`vlm`（先为空）、可选 `motion`（`pipeline.py:295-308`）。这些字段构成 `breakdown.json` 的核心 IR。

---

## 6. 阶段四：音频

### 6.1 确定性链（纯 numpy）

| 环节 | 参数 / 判据 |
| --- | --- |
| 采样与 STFT | 22050Hz，1024 点 Hann，hop 256（≈11.6ms）（`audio.py:20-28`） |
| HPSS | 中值滤波 17，谐波/打击分离（`audio.py:46-63`） |
| 静音 | 低于峰值−45dB 或 −95dB（`audio.py:415-416`） |
| 人声 | 300–3400Hz 能量 + 3–8Hz 音节调制 >0.36 + 非静音占比 >0.4（`audio.py:419-440`） |
| 音高 | 40ms 帧、400–70Hz 自相关，输出中位、变异系数、性别倾向（`audio.py:129-155`） |
| 音乐床 | 词间能量高且谐波比 >0.62，或 0.3–1.0s 周期性自相关 >0.35（`audio.py:441-454`） |
| BPM | 打击型包络自相关，60–190 BPM；<75 自动倍频（`audio.py:303-318`） |
| 调性 | 12 音级 chroma 对 Krumhansl 大/小调模板（`audio.py:110-126`） |
| 段落 | 0.5s 块，前后 4s 新颖度峰值（`audio.py:336-348`） |
| SFX | 局部 p90 的 3 倍峰值、避开人声/节拍；按频谱与衰减分 whoosh/ding/impact/click/pop/hit（`audio.py:351-396`） |
| 声画同步 | 切点距 onset ≤0.08s、距节拍 ≤0.07s；`beat_synced_edit` 需 ≥4 切点且 >1.8×随机（`audio.py:504-519`） |

输出字段覆盖 `voice`（含唱法）、`music`（含 tempo/key/sections）、`sfx`、`beat_synced_edit`、`energy_curve` 等（`audio.py:460-519`）。

### 6.2 可选深加工

| 能力 | 引擎 | 产物 |
| --- | --- | --- |
| 人声/伴奏/音效分轨 | UVR MDX-Net Inst HQ 3（≈67MB）+ BandIt v2（≈149MB，CC BY-SA 4.0），CPU onnxruntime | `stems/original|vocals|music|effects.wav` |
| 说话人分离 | sherpa-onnx pyannote 3.0 + 3D-Speaker CAM++（≈35MB），阈值 0.3 | `speakers` + 每人音轨 |
| ASR | sherpa-onnx SenseVoice small int8（zh/en/ja/ko/yue），带 VAD | `speech.lines[]`（时间、文本、情绪、事件、说话人） |
| 韵律 | 在干声上测语速、停顿、F0、音量 | 每行 `rate/pause_before/f0_hz/range_st/level_db` |

分轨在后台线程跑，完成后回写唱法判断（`pipeline.py:168-183,418-459`）。

---

## 7. 阶段五：判定

### 7.1 标签体系

11 个标签（`classify.py:32-33`）：

| 标签 | 所属组 | 确定性可测？ |
| --- | --- | --- |
| `live_action` | live_action | 是 |
| `ai_video` | generated | 是 |
| `avatar` | generated | 是 |
| `cg_3d` | rendered | 是 |
| `code_render` | rendered | 是 |
| `screen_capture` | screen_capture | 是 |
| `still_motion` | still_motion | 是 |
| `static_hold` | static_hold | 是 |
| `anim_2d` | rendered | **否（UNMEASURED）** |
| `stop_motion` | live_action | **否（UNMEASURED）** |
| `film_footage` | live_action | **否（UNMEASURED）** |

文档常说"5 个语义组（生成/实拍/渲染/录屏/静止）"，代码把"静止"拆成 `still_motion` 与 `static_hold`，实际是 6 组（`classify.py:502-507`）。

### 7.2 确定性规则

`deterministic()`（`classify.py:183-485`）先按时间族分类，再逐标签加分：

1. **时间族**：`frozen`（重复率 >0.85 且帧对差极小）、`planar`（Ken Burns 分数 >0.45）、`mostly_static`（重复率 >0.5）、`dynamic`（`classify.py:199-217`）。
2. **pulldown**：重复率+周期窗口分成 `24→30`、`24→60`、`25→30?`、`interpolated`（`classify.py:341-357`）。
3. **证据项**：噪声、手持、原生高帧率、原生 30p、相机标签、AIGC 生成标签、胶片提示、零像素占比、UI 文字密度、扁平/矢量纹理（`classify.py:364-485`）。
4. **硬约束先于概率**：冻结画面下 `ai_video/live_action/avatar/cg_3d/still_motion/anim_2d/stop_motion/film_footage` ×0.05；刚体推拉下 `live_action/avatar/film_footage` ×0.2（`classify.py:528-534`）。

规则常量集中写在 `RULES`（`classify.py:93-124`），阈值注明来自特定评测集，属于经验值。

### 7.3 融合数学

```text
pooled_k = exp( 0.6 × DET_WEIGHT[k] × ln(p_det[k]) + 0.7 × ln(p_vlm[k]) )
```

其中 `DET_WEIGHT`：`static_hold 1.6`、`still_motion 1.4`、`code_render 1.0`、`screen_capture 0.6`、`cg_3d 0.5`、`live_action 0.6`、`ai_video 0.6`、`avatar 0.4`、其余 0.3（`classify.py:64-72`）。

融合顺序（`classify.py:521-579`）：
1. 无 VLM 时直接返回确定性概率。
2. 先算组内总和，取工具与读者各自的 top 组；组得分用组内代表标签的权重做 log-pooling，再乘硬约束保留率。
3. 组内细类：若读者与工具 top 组不同，按读者细类分；否则按融合细类分。
4. "有支撑标签"规则：不在工具/VLM top-2 且不在顶组成员里的标签 ×0.1。
5. 多数规则：若存在多数票，其他标签不超过多数标签的 0.8，其他组不超过该组的 0.8。

`decide()` 返回**组概率**作为置信度，而非标签自身概率（`classify.py:587-596`）。

### 7.4 疑惑与分歧

| 机制 | 行为 | 依据 |
| --- | --- | --- |
| `DOUBT_CAP = 0.7` | 24fps/转码/插帧/AI-实拍歧义时封顶 0.7，写 `uncertain` | `pipeline.py:530,592-604` |
| UNMEASURED 单读者 | 仅一方看图时同样封顶 | `pipeline.py:897-901` |
| 强评审解除疑惑 | agent 复核 ≥0.85 且同标签可解除 | `pipeline.py:892-896` |
| `disputed` | 工具与 VLM 在"是否实拍"上不一致时标注，但**不改结论** | `pipeline.py:878-888` |
| 用户纠正 | 置信度 1.0，`decided_by="user"` | `pipeline.py:864-867` |

### 7.5 VLM 与 agent 接口

- **单元**：连续跳剪片段合成一个 take（≤8 段、≤12s），其余一镜一单元（`pipeline.py:42-62`）。
- **预算**：默认 60 次；超出时按 `时长 × (1.05 − 确定性置信度)` 排序取前 N（`:54-62`）。
- **媒体**：首/中/尾三帧，或 ≤12s 480p 低码率片段（带声音时带音轨），失败降级为静音片段、再降级为三帧（`pipeline.py:341-390`）。
- **提示词**：11 标签说明 + 确定性提示（噪声、重复率、运镜、视差、pulldown、初判等）+ 要求输出 `label_probs`、`evidence`、`generator_guess`、`description`、`shot_size`、`camera_move`、`overlay_text`、`aspects`、`material_origin`、`embedded_assets`、`ai_edits`、`performance`、四种复刻 prompt（`vlm.py:308-368,462-469`）。
- **整片一次**：480p 全片 + 切点表，输出结构、钩子、叙事段、旁白、音乐、SFX、字幕、贴纸、角色/场景/道具；token 预算 `min(16000, max(6000, 2000+100×秒))`（`vlm.py:402-448`）。
- **缓存**：`SHA-1(prompt, base_url, models, max_tokens, reasoning_effort + 每个媒体文件的 SHA-1)`，原子写盘（`vlm.py:211-258`）。
- **熔断**：`MAX_DEAD_REQUESTS=2`；429 遵守 `Retry-After`（1–30s）；内容拒绝码切换模型；成功调用重置计数（`vlm.py:163-305`）。
- **Agent 闭环**：`survey → decompose --vlm → review → apply-review`；`review_answers.json` 让能看图的 agent 直接充当读者（`skills/rea-video/SKILL.md:31-58`、`pipeline.py:196-246`）。

---

## 8. 阶段六：复刻与产物

### 8.1 路线表

`plan.py:16-28` 按基础标签静态映射路线；`dance.move_of` 可把镜头切到 R04。`routing.yaml` 里的 `when:` 条件**运行时不求值**。

| 路线 | 名称 | 原语链（示例） | 验收指标 |
| --- | --- | --- | --- |
| R01 | code-graphics | `render.code_graphics` | OCR 文本匹配、布局 IoU、时间曲线误差、像素相似 |
| R02 | screen-demo | `render.web_capture`、`render.code_graphics` | OCR、布局 |
| R03 | talking-head | `audio.voice_clone`、`avatar.audio_driven` | 唇形、身份一致性、ASR WER |
| R04 | precise-motion | 动作迁移/深度/姿态/控制视频/3D 场景 | 轨迹误差、身份、卡点 |
| R05 | garment | 试衣、首帧生视频、动作迁移 | 身份、感知相似 |
| R06 | physical-text-zh | 文生图、首帧生视频 | 文字渲染准确、OCR |
| R07 | product-hero | 多参考图编辑、首/尾帧生视频 | 身份、感知相似 |
| R08 | product-multiview | 图生 3D、3D 渲染、参考视频 | 身份、相机路径 |
| R09 | complex-camera | 关键帧、首尾帧生视频 | 相机路径、切点对齐 |
| R10 | lens-look | 相机控制 | 感知相似 |
| R11 | recurring-character | 多参考、多镜头 | 身份、切点 |
| R12 | owned-footage-edit | 视频到视频编辑 | 轨迹、身份 |
| R13 | redub | 唇形重配音 | 唇形、WER |
| R14 | ambient-broll（默认） | 文生视频 | 感知相似 |
| R15 | reuse-footage | `render.compose` | 切点对齐 |
| R16 | dialogue-coupled | 原生音频视频、多参考 | 唇形、WER、身份 |
| R17 | still-motion | **精确 ffmpeg**：缩放/平移/时长 | 相机路径、感知相似 |
| R18 | static-hold | **精确 ffmpeg** | 感知相似 |
| R19 | 2d-animation | 文生图、首尾帧、多参考 | 身份、感知相似 |
| R20 | stop-motion | 首帧生视频 | 感知相似 |
| R21 | film-footage | `render.compose` | 感知相似 |

`plan_shot()` 返回 `{label, rule, route, candidates[], verify, executor, note}`，外加 `user_assets`、`references`；执行器载荷只有两类是有数值的：

- `local_ffmpeg`（R17/R18）：`{zoom_per_s, pan_px_per_s, pan_dir_deg, analysis_width: 480, duration}`；
- `code_render_spec`（R01/R02）：`{text_layers, beats, duration, scene}`。

其余路线只有候选模型与 prompt 草稿，**没有镜头级参数**（`plan.py:402-442`、`production.py:346-471`）。

### 8.2 breakdown.json

顶层键（写入点见 `pipeline.py:460-477,827-1198`）：

```text
schema/tool/lang/source/provenance        # 版本、来源、取证
summary/analysis/assets                   # 结论、耗时/解码指纹、storyboard 等
audio/global_layers/per_clip_audio        # 声音事实、全局叠加层、切点处噪声跳变
shots[]                                   # 每镜 IR（核心）
whole_video_vlm/packaging/moments         # 整片理解、包装时间轴、彩蛋
narrative/aspects/shooting_plan           # 叙事节拍、拍摄维度、翻拍建议
audio_plan/sound_sources/production_plan  # 声音方案、来源归属、生成计划
stems/speech/speakers                     # 分轨、字幕、说话人
rhythm/survey/platform_meta/video_context # survey 与平台上下文
```

每镜记录（`pipeline.py:295-308` + finalize 回写）包含：时间与切点、`features`、`deterministic`、`vlm`、`base{label,confidence,decided_by,…}`、`replication`、`assets`、`aspects`、`overlay`、`embedded_assets`、可选 `motion`。

### 8.3 输出目录

```text
out/
├─ breakdown.json          # 机器主产物（rea_video.breakdown.v1）
├─ report.md / report.html # 人读报告
├─ VIDEO.md + video/       # 分层文档（L0–L4）
├─ storyboard.jpg
├─ shots/                  # 每镜联系表、首尾帧、渲染类条带与元素图
├─ frames/                 # 代码类镜头的场景帧与图层点
├─ packaging/              # subtitles.srt、overlays.ass、timeline.json、贴纸裁图
├─ sfx/                    # sfx_NN.wav
├─ stems/                  # original/vocals/music/effects，说话人音轨
├─ moments/                # 彩蛋导出（图、慢放、导出清单）
├─ survey/                 # timeline.json 与问答文件
├─ vlm_cache/              # VLM 答案缓存
└─ audio.png
```

### 8.4 分层文档 VIDEO.md

| 层 | 内容 | 体量（文档自述） |
| --- | --- | --- |
| L0 | `VIDEO.md` front matter：是什么、怎么做的、置信度 | ≈150 tokens |
| L1 | 正文：概览、开放问题、文件地图 | ≈1k tokens |
| L2 | `video/` 主题文件；`video/timeline.md` 每镜一行 | 概览 ≈2k，含 timeline ≈4k |
| L3 | `video/shots/07.md`：单镜全量 | 按需 |
| L4 | 原始数据与媒体：`breakdown.json`、素材、音频 | `breakdown.json` ≈190k |

时间轴每行的字段：`story, seen, act, layers, camera, transition, overlay, made~, material~, remake, flag`；`~` 表示推断（`videomd.py:43-44`）。报告分两部分：拆解（结论、亮点、结构、镜头表、角色场景道具、镜头光线剪辑、包装、声音、开放问题）与复刻（路线、prompt、生成单元）。

---

## 9. 缓存与重跑

这是整套系统最值得抄的工程结构。

| 缓存 | 键 | 失效条件 | 依据 |
| --- | --- | --- | --- |
| 源文件身份 | 前 64MiB 的 SHA-256 | 文件变化 | `pipeline.py:32-36` |
| 解码指纹 | 顶层 `*.py` + `aspects/*.py` 的 SHA-1（排除 24 个 finalize-only 模块） | 测量代码变化 | `pipeline.py:112-126` |
| VLM 答案 | prompt/模型/参数 + 媒体字节哈希 | 任一变化 | `vlm.py:211-222` |
| survey 时间轴 | 版本 4 + 文件名/时长/尺寸/帧率描述符 | 描述符变化 | `survey.py:374-381` |
| moments | 源哈希 + 版本 3 | 任一变化 | `moments.py:813-820` |
| 包装版本 | `PACKAGING_VERSION = 2` | 版本提升 | `pipeline.py:531` |

`_FINALIZE_ONLY` 的 24 个模块（classify/report/plan/production/generation/review/videomd…）改动后**不用重新解码**，直接 `finalize()` 重建结论与报告（`pipeline.py:65-69,784-787`）。`apply-review`、`correct`、`moments`、`plan` 都走这条路；`decompose` 本身始终重新解码，只有 survey/VLM 命中缓存。CLI 没有 `--from/--to`，阶段开关是布尔参数（`--no-vlm`、`--no-ocr`、`--no-asr` 等，`cli.py:978-994`）。

---

## 10. 实测结果与可信度

### 10.1 随仓库发布的数字（`eval/RESULTS.md`）

| 维度 | 数字 | 样本 | 备注 |
| --- | --- | --- | --- |
| 8 类制作方式 | 98.3% / 99.6% / 98.9% | 调参 15、holdout 9、holdout2 7 | 缓存特征后 99.9/99.6/99.8 |
| 真实素材检测 | 97.6% / 99.6% / 97.2% | 同上 | holdout2 首跑只有 75.6% |
| 切点 | recall 95% / precision 94% | 9 条手标片段 | 叠化 F1 1.00 仅 2 条真值视频 |
| 音频 | 人声 5/5、BGM 4/4、BPM 2/2、调性 2/2、SFX 2/4、音乐来源 2/5 | 极小样本 | SFX precision ≈0.2（等同随机） |
| 分轨 | SDR 19.7 dB | — | BGM 泄漏 −42.5 dB |
| 转码平台视频 | 0.79 → 0.92 | 10 条开发集 | 加视觉后 99.6%，加 agent 复核 100% |
| 首跑（带货） | 46.4% → 63.9%（+视觉）→ 97.5%（+agent） | 2 条 | 数字反映的是模型能力叠加 |
| 按相机 | 固定 91.6%、平滑 98.0%、手持 90.5%、摇移推拉 53.1% | 按秒加权 | 整帧推镜是明确弱项 |
| 胶片感 | 15%–15.8% | 少量样本 | 三个 UNMEASURED 标签之一 |
| 分辨率 | 720p 97.6%、1080p 90.5% | 按秒加权 | — |

### 10.2 声称与证据的落差

- README 的准确率表只列了强项（98.3–100%），**没有列**带货首跑 46.4%、口播 75.5%、胶片 15.8%、粒子 66.7%、摇移 53.1%。
- `labels.yaml`、`holdout.yaml`、`holdout2.yaml`、`articles.yaml`、`daihuo.yaml`、`koubo.yaml`、`film.yaml` 等评测配置**均未随仓库发布**（`RESULTS.md:180-184`），集合之间有重叠，holdout 在修过两次错后也不再独立。
- 没有 `tests/`；`pyproject.toml` 指向的测试目录不随包发布。
- 因此：**这些数字只能当作者自测的自述，不能当可复现的基准。** 能独立复现的只有代码结构与算法本身。

### 10.3 已识别的脆弱点

| 位置 | 现象 |
| --- | --- |
| `shots.py:167-168` | `still_swap` 要求前帧像素完全相同，只对无损/数字合成有效 |
| `shots.py:203-204` | 叠化/划像用裁边后的缩略帧，硬切仍用未裁边帧，黑边会影响切点但不影响渐变拟合 |
| `transitions.py:459,477` | 少于 2 个中间帧或短于 0.25s 的转场一律记 `cut` |
| `transitions.py:474-476` | 闪光判据可能把白色标题卡误判为 flash |
| `features.py:413-414` | 清晰度样本 <24 时重采样签名直接返回 0 |
| `features.py:445` | 缺 `comp_block_p98` 时按 0 处理，会抬高 Ken Burns 分数 |
| `classify.py:15-17,34-35` | `anim_2d`/`stop_motion`/`film_footage` 无像素测试，只能靠看图 |
| `plan.py:16-28` | 路线静态映射，`routing.yaml` 的 `when:` 不生效 |
| `vlm.py:597-604`、`gemini.py` | 只有 `REA_VLM_*` 客户端有缓存，Gemini 客户端无缓存 |
| `survey.py:45-50` | 总览图仅 120×68，依据是单条 30s 剪辑的经验 |

---

## 11. 评价

### 11.1 做得好的地方

1. **测量与判定分离，且全部可缓存**：`decompose` 只解码一次，`finalize` 只读证据；改规则不重跑视频。这是 28.7k 行还能持续迭代的前提。
2. **测物理指纹而非画面描述**：噪声、重复帧周期、不变像素、刚体拟合、视差、位姿——都是可证伪的量，且 480px 就能算。
3. **领域知识变成硬约束**：冻结不能是视频生成、整帧刚体推拉不能是实拍/数字人；规则负责否决，模型负责描述。
4. **转场 taxonomy 细**：15 种类型，含跳剪、叠化线性拟合、划像方向、甩/旋/推/抖/故障。
5. **成本健康**：无重 GPU 栈，离线可跑；30s 视频无 VLM 约 1 分钟（`docs/cli.md:26`，未附基准）。
6. **产物为"读"设计且自认无知**：分层 VIDEO.md、每镜联系表、UNMEASURED 标签、疑惑封顶、分歧标注、RESULTS.md 列难看数字。

### 11.2 不该被它的数字骗到的地方

- 98.3% 是"8 类粗分"的准确率；真正回答"怎么拍的"依赖 VLM/agent。97.5% 的带货数字是 agent 亲眼看片后的结果，产品用户不接 agent 就回到 46.4%。
- 复刻是策略层：21 条路线给模型名和 prompt 草稿，不给镜头级参数；不提取 LUT，不测量调色曲线。
- 三个标签不可测；摇移/推拉类镜头 53.1%；胶片 15.8%；SFX 等同随机。
- 评测集不发布、互相重叠、无测试目录——**它的强是工程强，不是准确率强**。

### 11.3 一句话裁决

> 给用户现在用，选它；做可复现的证据体系，我们的色彩测量更强；赌"看懂视频"的未来，看谁先补上带真值的公开评测集。

---

## 12. 对 OpenFilm 的借鉴

### 12.1 值得借鉴的机制

| 机制 | rea-video 做法 | 我们的现状 | 建议 |
| --- | --- | --- | --- |
| 观测/判定分层 | 测量只产证据，判定可重放 | breakdown 库在 dev 工作树，main 无产品路径 | 先合并，再按此分层 |
| 解码指纹 | 测量代码哈希决定能否复用 | 无 | 在 `.film/analysis/` 落同样的指纹 |
| finalize-only | 24 个模块改动不重解码 | 无 | 报告/规划与测量解耦 |
| 每镜稳定 IR | `shots[]` 带证据、概率、复刻 | 镜头目录不存在 | 对应 [SPEC-005](../specs/2026-11-20-clip-perception-design.zh-CN.md) |
| 硬约束 | 冻结/刚体推拉否决 | 无 | 可作为分类规则模板 |
| 预算化 VLM | 按不确定度×时长选片 | 无逐镜 VLM | 控制成本可直接照搬 |
| 分层 VIDEO.md | L0–L4 按需读 | 无 | 适合作为 agent 的拆解读物 |
| 路线+验收指标 | 标签→路线→verify | 无 | 概念可借用，但要求参数级 |

### 12.2 我们比它强的地方

- **色彩**：同素材 17 点曲线 0.70 ΔE、跨素材 1.15 ΔE；可读树 2.60/1.39 ΔE，拿到 LUT 97% 的增益，体积 1.24–1.32 KB。rea-video 明确不做 LUT。
- **证据纪律**：我们的 `inspect`/`look` 会拒绝推测（`inspect.mjs:85-86` 声明不猜镜头），`shots.mjs` 没有 provider 时返回 `unverified` 而不是编造。
- **音频失败也如实记录**：VAD 边界 F1 0.652、CER 27.6%、拍点未显著——这些数字比 rea-video 的音频小节更可查，但也说明双方都还没解决音频。

### 12.3 双方共同的缺口

- 没有跨素材仍然成立的语义归因评测：rea-video 的 holdout 首跑 75.6%，我们跨素材 ΔE 翻 2–3 倍，是同一个现象。
- 没有公开、可复跑、带制作方式真值的 30 条评测集。**谁先做出来，谁的定义才算行业口径。**
- 复刻都停在"策略/近似"，没有"参数级复刻"（镜头轨迹、调色曲线、节拍网格）闭环。

---

## 13. 复现指引（如需自行验证）

```bash
# 只装核心 + OCR
pip install -e ".[ocr]"

# 1) 先让 agent 看片定切点（可选）
rea-video survey ref.mp4 -o out/ref --vlm

# 2) 全量拆解（无 VLM 也能跑）
rea-video decompose ref.mp4 -o out/ref --vlm --lang zh

# 3) 看结论
rea-video summary out/ref/breakdown.json

# 4) agent 复核
rea-video review out/ref
rea-video apply-review out/ref --by me

# 5) 评测（需要自备 labels.yaml 与视频）
rea-video eval labels.yaml -o out/eval
```

首次运行会下载 ≈67MB 人声分离模型；开 ASR 需 `pip install -e ".[asr]"`。30s 视频无 VLM 约 1 分钟（作者自述）。

---

## 附录 A：关键常量

| 常量 | 值 | 位置 |
| --- | --- | --- |
| 缩略图宽度 | 96 | `shots.py:16` |
| 切点分数 | 0.6/0.4 加权 | `shots.py:149` |
| 最短镜头 | 0.35s（可保 0.12s） | `shots.py:256-268` |
| 低帧率跳剪门槛 | 18fps | `shots.py:24` |
| 特征宽度 | 480px | `features.py:21` |
| 每镜采样 | 16 静帧 / 24 运动对 | `features.py:212-246` |
| take 合组 | ≤8 段、≤12s | `pipeline.py:39` |
| VLM 预算 | 60 镜 | `pipeline.py:130` |
| 疑惑封顶 | 0.7 | `pipeline.py:530` |
| 熔断 | 2 次全败 | `vlm.py:165` |
| 音频采样 | 22050Hz / 1024 / 256 | `audio.py:20-28` |
| BPM 范围 | 60–190 | `audio.py:303-308` |
| 说话人聚类阈值 | 0.3 | `speakers.py:93-103` |
| OCR 频率 | 2fps，≤240 次 | `packaging.py:39-40` |

## 附录 B：文件地图

| 模块 | 行数 | 职责 |
| --- | --- | --- |
| `pipeline.py` | 1227 | 编排、缓存指纹、finalize、产物写出 |
| `cli.py` | 1231 | 全部子命令 |
| `shots.py` | 629 | 轨道、切点、跳剪/淡变/叠化/划像/卡点 |
| `transitions.py` | 629 | 渐变转场分类 |
| `features.py` | 660 | 空间/时间/运动特征 |
| `classify.py` | 675 | 规则、融合、定论 |
| `vlm.py` | 604 | 逐镜/整片 VLM、缓存、熔断 |
| `plan.py` | 442 | 路线映射与复刻计划 |
| `generation.py` | 1390 | 生成单元、prompt 草稿、图片任务 |
| `production.py` | 713 | 生产计划汇总 |
| `packaging.py` | 1966 | OCR/字幕/贴纸/ASS/timeline |
| `report.py` | 1460 | report.md/html |
| `videomd.py` | — | L0–L4 分层文档 |
| `audio.py` | 633 | 音频测量 |
| `stems.py` / `effects.py` | — | 分轨与音效分离 |
| `survey.py` | 1112 | 看片定切点 |
| `moments.py` | 1181 | 彩蛋/高光 |

## 附录 C：术语

| 术语 | 含义 |
| --- | --- |
| take | 同机位跳剪合成的 VLM 分析单元（≤12s、≤8 段） |
| pulldown 签名 | 24p 转 30/60p 时重复帧的周期规律 |
| UNMEASURED | 确定性层不可测、只能看图判断的标签 |
| disputed | 工具与读者在"是否实拍"上不一致的显式标注 |
| decode fingerprint | 测量代码的哈希，决定能否复用已存证据 |
| R01–R21 | 镜头到复刻策略的路线编号 |
