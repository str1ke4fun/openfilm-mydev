# OpenFilm 能力边界：LLM 之外的感知服务、没走过的旅程，以及音乐 / 长片叙事 / 个人工作流的缺口

> 状态：分析（不锁定实现）
> 日期：2026-11-20
> 依据：`openfilm-agent-tools-report.zh-CN.md`（工具与旅程）、`openfilm-cli-filmhtml-atomic-contract.zh-CN.md`（命令契约）、两次真实回合复盘（`openfilm-agent-editing-atomic-model.zh-CN.md` §11，下称**回合 A：混剪**；`openfilm-agent-run-project-wingman.zh-CN.md`，下称**回合 B：wingman**），以及 `packages/openfilm` 源码
> 关联：R-503（`docs/design/clip-perception.zh-CN.md`）。本文不重复 R-503 的 manifest / role / coverage 设计，只在需要时引用
> 标记：**[代码]** 有文件行号；**[实测]** 本机命令结果；**[文档]** 来自已有复盘；**[推断]** 未验证，列在开放问题

## 0. 结论

1. **主 LLM 之外，OpenFilm 给 agent 的“感知”服务只有一类真正在听内容：ASR（转写）。** 其余是检索（素材库、网页）、物理量（帧、波形、响度）和生成（TTS、音乐、图像、视频）。产品里**没有**音频理解、音乐结构、说话人分离、画面描述、视频问答这类动词；provider 合约的 `Verb` 联合类型里也没有（`providers/contract.mjs:28`）。[代码]
2. **能接外部分析服务的唯一通道是 `openfilm get call`**（自定义服务，`studio/server/custom-services.mjs`）。它能调任何 HTTP 服务，但返回原样文本，agent 要自己解析；产品不知道返回的是节拍还是镜头。[代码]
3. **本机没有配置任何第三方服务。** `~/.openfilm/` 下只有 `library/` 与 `skill-catalog/`，没有 `providers.json`；所以两次回合能用的“外援”只有：本地素材库、OpenFilm 网关（需余额）和本地模型（需先下载）。[实测] 桌面端另有一个 168 字节的密钥库 `studio-secrets`，本文未读取。
4. **底层 API 支持、但产品没接出来的能力不少：** ElevenLabs Scribe 的说话人分离与音频事件标注被显式关掉（`tag_audio_events='false'`，`providers/elevenlabs.mjs:122-143`）；Gemini 能理解视频和音频，产品只用它转写和生成；本地 MediaPipe 人脸关键点只用于美颜（`src/vision-analyzer.mjs`、`vision-face.mjs`）；ffmpeg 镜头切点和“镜头表”只在 Studio 画布 UI 里（`studio/server/clip-tools.mjs:92`、`CanvasView.tsx:1289-1306`），CLI 没有。[代码]
5. **两次回合只走了“读 skill → 读项目 → ffprobe → 搜曲/取曲 → 写 film.html → look”这条窄路。** `get asr`、`render`、`look --full`、`--loudness`、自定义服务、MCP、画布镜头表、模板、生成、调色都没用到（§2）。
6. **问题 a（音乐）：需要音频预处理，而且应作为只读、可缓存的“音频档案”交给 agent，而不是让模型现场写 librosa。** 闭环的关键不在“agent 亲手改音频”，而在两件事：时间线能表达混音（目前只有 `volume`/`muted`/淡入淡出，没有闪避和音量自动化），以及 `look` 能用数字验证“切点落在拍上、高潮对上了、原声没丢”（§4a）。
7. **问题 b（长片主线）：根因是 agent 拿到的是“采样”而不是“索引”。** 回合 A 每 10 秒 1 帧、镜头切点检测失败；回合 B 的模型根本不能读图。两次都没有“谁在画面里”“这段讲什么”的结构化表示。需要分层索引（镜头 → 场景 → 章节）、主体出场时间线和一张能塞进上下文的文字“故事表”（§4b）。
8. **问题 c（个人工作流）：存储类功能已有（Saved、Mine、画布模板、主体库、社区库、标记），理解类功能缺失（按内容检索、拆解参考片、从自己的片子提炼模板），而且已有的大多只对人开放，agent 用不上**（`library-search.mjs:6` 明确模板“由人在 Studio 里挑，不归 agent”）。建议先补“理解缓存 + agent 只读入口”，不要先做大型素材管理系统（§4c）。

## 1. 主 LLM 之外的服务清单

### 1.1 按“帮 agent 知道什么”分类

| 类别 | 服务 / 命令 | 告诉 agent 什么 | 不告诉什么 | 证据 |
|---|---|---|---|---|
| 听：语音 | `get asr`（8 家云 + 本地 Whisper） | 说了什么、每个词的时间；VTT 只在 ≥0.12s 停顿处可剪 | 谁在说、说话以外的声音、音乐 | `get.mjs:72-154`；`local-asr.mjs:3-9,73` |
| 听：物理量 | `look` 的波形与声音列表、`--loudness` | LUFS、true peak、每秒一条刻度的波形图 | 节拍、段落、情绪、人声/伴奏 | `look.mjs:359,481`；`loudness.mjs` |
| 看：静帧 | `look`（12 帧联系表、单帧、区间）、`look assets/x.mp4` | 图片，需模型能读图 | 镜头边界、运动、人物身份 | `look.mjs:25-240,431-495` |
| 看：渲染检查 | `look --full`（渲染后） | 白闪、跳帧、闪烁、6s 以上静止、黑场 | 内容 | `watch.mjs:7-68` |
| 看：确定性 | `look` 打乱顺序双绘 | 页面是否违反“画面只取决于 t” | — | `shared.mjs:421-436` |
| 查：素材库 | `get music-search` / `sfx-search` / `sticker` | 标签、energy 1-5、时长、885 首有 bpm；可选语义检索（multilingual-e5-small，RRF 合并） | 曲子内部结构（前奏、高潮在哪） | `library-search.mjs`；`library-semantic.mjs`；`library/audio.json` 6658 条 |
| 查：自己的素材 | `get my-media` | 文件名、文件夹、生成时的 prompt | 素材内容 | `media-library.mjs` |
| 查：网页 | `get web-search` / `web-fetch`（brave、keenable、tavily） | 外部资料 | — | `providers/*.mjs` |
| 查：素材搜索 | `get image-search` / `video-search`（pexels、pixabay、网关） | 可下载的图片/视频 | — | 同上 |
| 转换 | `get translate`（google、openai） | 字幕翻译 | — | 同上 |
| 加工 | `get cutout`（本地 BiRefNet） | 抠像结果 | — | `local-models.json` |
| 生成 | `tts`、`voice`、`sfx`、`music`、`image`、`video` | 返回 dur、vtt（tts）、attack/peakDb（sfx） | — | `get.mjs:72-154` |
| 自定义 | `get call` | 任何 HTTP 服务的原样回复 | 产品不理解回复含义 | `custom-services.mjs:1-70` |
| 外部连接器 | MCP | 由人接入的第三方工具 | — | 工具报告 §2.5 |
| 人的 agent 看图 | 画布“镜头表” | 每个镜头的景别、机位、镜头、运动、光线、动作 + 剪辑节奏 | — | `CanvasView.tsx:885-919,1289-1306`；**仅 Studio UI** |
| 本地 ffmpeg 派生 | 画布 clip-tools：trim / audio / crop / shots / join；`derived.mjs`：海报、帧、波形、响度缓存 | 镜头切点（scene score） | — | `clip-tools.mjs:92-134`；**仅 Studio UI** |

一句话：**能“理解内容”的只有 ASR（文字层）和读图（取决于主模型）。** 音乐和视频的语义理解，产品内没有对应服务。

### 1.2 provider × 动词

| provider | 动词 | 与“理解”有关的备注 |
|---|---|---|
| openfilm 网关 | tts、sfx、music、asr、image-search、image、video | 代跑 openai/google/fal/openrouter 模型，从 OpenFilm 余额扣费 |
| local | asr（Whisper small 267MB / large-v3-turbo 1103MB）、cutout（BiRefNet-lite 113MB） | 设置 → 服务 → 本地服务里下载 |
| elevenlabs | voice、tts、sfx、music、asr（Scribe v3/v2） | API 支持说话人分离和音频事件；代码只要词级时间戳，事件标注设为 `'false'`（`elevenlabs.mjs:122-143`） |
| google | voice、tts、image、video（Gemini Omni）、asr（gemini-3.5-transcribe）、translate | Gemini 能看视频、听音频；产品只用来逐字转写（`google.mjs:103-130`） |
| mimo | voice、tts、asr（MiMo-V2.5-ASR） | 按 `silencedetect -20dB/0.4s` 切成 ≤30s 送出，时间按字数均分（`mimo.mjs:36-116,182-222`），词级时间是估的 |
| doubao | voice、tts、sfx、music、asr | — |
| groq | voice、tts、asr | — |
| openai | image、asr、translate | — |
| fal | image、video、music、sfx | — |
| openrouter、volcengine | image、video | — |
| azure、cartesia、inworld | voice、tts | — |
| brave、keenable、tavily | web-search、web-fetch | — |
| pexels、pixabay | image-search、video-search | — |

provider 合约的动词是封闭集合：`'voice'|'tts'|'sfx'|'music'|'asr'|'cutout'|'image-search'|'video-search'|'image'|'video'|'translate'|'web-search'|'web-fetch'`（`providers/contract.mjs:28`）。第三方 provider 可以放在 `<sharedHome>/providers/<id>/provider.mjs` 加进来（`providers/added.mjs`），**但只能实现这些动词**。想加“音频分析”provider，得先在合约里加动词。

### 1.3 一次服务调用怎么走

```text
agent（Shell）
  └─ openfilm get <verb> … [--via <provider>] [--model <id>] [--yes]
       ├─ my-media、--take ................ CLI 进程内直接处理
       ├─ music-search / sfx-search / sticker  Studio 在线 → POST /api/get/library；否则 CLI 内
       └─ 其余服务类 ....................... POST 127.0.0.1:4747/api/get（x-studio-key，见 ~/.openfilm/run.json）
              │  Studio 没开就拉起
              ▼
           providers/index.mjs:74-138 按人在设置里的选择和已有密钥挑服务
              │  花钱的动作先在 Studio 里让人确认（--yes 表示人已同意）
              ▼
           本地模型 / 第三方 API / OpenFilm 网关
              ▼
           文件写进项目（assets/…）+ 旁注（.vtt、dur、peakDb…）+ .film/media-made.json
              ▼
agent 读文件或 CLI 输出（一次性返回，不流式）
```

media skill 规定的顺序是：先 `my-media`，再 CC0 库，最后连接的服务；`--via` / `--model` 只在人要求时用（`manual/media/SKILL.md`）。

`get call` 是旁路：人在设置里登记一个服务（url、key、鉴权模板、≤2000 字说明），agent 调用时 Studio 带上密钥，只能发送项目内文件（≤200MB），600 秒超时，只能请求同一主机，回复原样返回（`custom-services.mjs:1-70`）。**这就是今天接一个“音频分析服务”的唯一路径**，代价是没有缓存、没有结构化结果、`look` 也不会用它。

### 1.4 本机配置现状

| 项 | 状态 | 证据 |
|---|---|---|
| `~/.openfilm/providers.json`（第三方密钥） | 不存在 | [实测] `ls` 退出码 1 |
| `~/.openfilm/` 内容 | 只有 `library/`、`skill-catalog/` | [实测] |
| 桌面端密钥库 | `AppData\Roaming\OpenFilm Dev\studio-secrets`，168 字节，未读 | [实测] 存在；内容未知，可能存有网关登录态或少量密钥 |
| 本地 Whisper / BiRefNet | 未确认是否下载 | [推断] 两次回合都没调用 |
| 自定义服务（`get call`） | 未发现登记 | [推断] |
| MCP | 两次回合都是 `mcpServers=[]` | [文档] wingman §0、混剪 §11.4 |
| 主模型能力 | DeepSeek V4.1 Flash：`image=false`、`audio=false` | [文档] wingman §1；混剪 §11.2 |

所以用户判断“音频分析接口我们应该没有配置”是对的，而且更彻底：**产品里本来就没有音频分析接口可配**，只有 ASR 可配，这台机器上 ASR 也没配。

### 1.5 底层支持、产品没接出来的能力

| 能力 | 已有的底层 | 产品现状 | 接出来的成本 |
|---|---|---|---|
| 说话人分离 | ElevenLabs Scribe 支持 diarization | 未请求 | 低：改请求参数 + VTT 加 `<v 说话人>` |
| 音频事件（笑声、爆炸、音乐） | Scribe `tag_audio_events` | 显式关掉 | 低：同上，事件写成独立 cue |
| 视频 / 音频理解 | Gemini 多模态 | 只用来转写和生成 | 中：要新动词（如 `describe`）和输出格式 |
| 镜头切点 | `clip-tools.mjs:92` 的 ffmpeg scene score | 只在画布 UI | 低：CLI 包一层 `openfilm shots` |
| 镜头表（景别/运动/动作） | 画布把镜头静帧发给人的 agent（`CanvasView.tsx:885-919`） | 只在 UI；依赖人的 agent 能读图 | 中：CLI 化，且要允许换一个能看图的模型 |
| 人脸检测 | 本地 MediaPipe FaceLandmarker（`vision-analyzer.mjs`），模型随包分发、不联网（`vision-models.mjs`） | 只给美颜 / 抠像用 | 中：能回答“这帧有几张脸、在哪”，不能回答“是谁” |
| 素材语义检索 | multilingual-e5-small 经网关 `POST /v1/library/search` | 只检索 CC0 库的文字元数据 | 中：对自己的素材也要先有文字描述才能检索 |

## 2. 两次回合走过与没走过的步骤

两次回合的共同路径：`openfilm` 无参 → 读 `film` / `media` skill → 列目录、读 `film.html` → 手写 `ffprobe` / `ffmpeg` / Python 分析 → `music-search` 取曲（回合 A）或从项目里选曲（回合 B）→ 写 `film.html` → 反复 `look`。

| 步骤 | 回合 A：混剪 | 回合 B：wingman | 本来能得到什么 |
|---|---|---|---|
| `get asr` 转写原声 / 无线电 | 未用 | 未用（台词来自文本文件） | A：原声里的对白、游戏音乐与音效位置；B：VO 的实际词级时间，用来对口型和让位 |
| `look assets/x.mp4` 看单个素材 | 未用（自己抽帧拼图） | 未用 | 平台联系表 + 波形；30s 以上有声素材会提示 `get asr`（`look.mjs:501-510`） |
| `look --loudness=-14` | 未用 | 未用（look 自己给了建议） | 交付响度差值；B 最终 −16.5 LUFS / −0.2 dBTP 未修 |
| `render` | 未做 | 未做 | 成片 mp4，`look --full` 的前提 |
| `look --full` | 未做 | 未做 | 黑场、闪烁、跳帧、长时间静止。B 靠手写 ffmpeg 亮度检测才发现黑尾镜 |
| 画布镜头切点 / 镜头表 | 未用（CLI 没有入口） | 未用 | A 失败的 scene 检测本可直接复用 `clip-tools.mjs` |
| 画布主体库（characters） | 未用 | 未用 | 主角图片作为 @ 参考；目前只服务生成 |
| 模板（14 个内置） | 不可用（skill 不许 agent 挑） | 不可用 | — |
| Saved 收藏 / 画布模板 | 未用 | 未用 | 人存过的片段、分组 |
| 标记（`.film/markers.json`） | 未用 | 未用 | 人标的关键时刻；film / media skill 没提标记，agent 不知道它存在 |
| `get video-search` / `image-search` | 未用 | 未用 | 补镜头 |
| `get image` / `video` / `tts` / `sfx` | 未用 | 未用 | 补画面、标题、VO、音效；花钱，需确认 |
| `get translate` | 未用 | 未用 | 双语字幕 |
| 调色插件、画布插件 | 未用 | 未用 | 统一不同来源素材的色调 |
| `get call` 自定义服务 | 未登记 | 未登记 | 接外部节拍 / 镜头 / 视频理解服务 |
| MCP 连接器 | `mcpServers=[]` | `mcpServers=[]` | — |
| 读图 | 用了（`read_image`，虽然声明 `image=false`） | 失败（模型不接受图片） | B 的“盲剪”直接来自这里 |

所以两次回合体验到的是 OpenFilm 的**编辑核心**（时间线状态 + `look` 自检），没体验到的是**感知外设**（ASR、渲染检查、画布分析）和**素材外设**（生成、搜索、模板、个人库）。后者里有一部分本可以弥补两次的问题：`get asr`、`look --full`、画布镜头切点。

## 3. 能力边界图

| 层 | 问题 | 现在 | 证据 / 说明 |
|---|---|---|---|
| L0 技术探测 | 多长、什么编码、有没有音轨 | **有**，但靠 agent 自己跑 `ffprobe` | 没有 `probe` 命令；R-503 §5.1 提议 `inspect` |
| L1 素材盘点 | 有哪些素材、各是什么角色 | **没有** | 两次都是 agent 列目录 + 读文件名 |
| L2 时间结构 | 镜头从哪到哪 | **只在 UI** | `clip-tools.mjs:92-134`；A 手写失败，B 手写成功 |
| L3a 语音 | 说了什么 | **有**（需配置） | 8 家 + 本地 Whisper；本机未配 |
| L3b 说话人 / 音频事件 | 谁说的、哪里是爆炸 | **没有**（底层有） | §1.5 |
| L3c 音乐结构 | 拍、小节、段落、高潮 | **没有** | 库里 885 首有 bpm，仅此而已 |
| L4a 画面描述 | 这个镜头拍了什么 | **依赖主模型读图**；画布镜头表只在 UI | B 的模型不能读图 |
| L4b 主体身份 | 主角是谁、何时出场 | **没有** | 人脸检测只给美颜；主体库只给生成 |
| L5 叙事 | 主线、章节、起承转合 | **没有**，全靠模型 | — |
| 编辑：画面 | 剪、排、变速、裁切、CSS 动画 | **有**，很完整 | `film.html` 契约 |
| 编辑：混音 | 音量、静音、变速、淡入淡出 | **部分**：无闪避、无音量自动化、无 EQ | `film-doc.mjs:174-268`；`sound-engine.mjs:2-3` 效果链“目前为空” |
| 验证：一致性 / 结构 | 同 t 同画面、重叠、越界 | **有** | `look` |
| 验证：内容 | 原声丢没丢、切点在不在拍上、主角有没有出场 | **没有** | 混剪 §12 P0 |
| 交付 | 渲染、响度 | **有** | `render`、`loudness.mjs` |

## 4a. 音乐理解：要不要预处理，剪的时候怎么闭环

### 4a.1 现状

- agent 对一首曲子能知道的：库元数据（标签、energy、时长、885 首有 bpm）、`look` 的响度和波形图。波形图每秒一条刻度“用来对拍”（`look.mjs:359,481`），但要靠模型读图；DeepSeek 这类不能读图的模型拿不到。[代码]
- 回合 A 自己用 librosa 算出 120.00 BPM、0.035s 相位、32s 段落，然后把切点量化到 2s/4s 网格。它的原话是“without hearing the track… matching the exact ‘hit’ is guesswork”。[文档] 混剪 §11.7
- 回合 B 用 BGM 的响度曲线找到 54-66s 的峰值，把导弹发射放在 53.8s。这是对的，但只用了一个能量峰。[文档] wingman §9.5
- 时间线能做的混音：`volume`、`muted`、`speed`、overrides 里的 `fade:[in,out]`（`film-doc.mjs:174-268`、`shared.mjs:218-387`）。没有闪避（VO 来时音乐自动压低）、没有音量曲线、没有 EQ。声音效果链“目前为空”（`sound-engine.mjs:2-3`）。film skill 禁止把素材剪成新文件或重新编码。[代码]

所以“只会套模板和看响度”的判断准确。原因不在模型，而在模型能拿到的音乐信息只有一个数（bpm）和一条曲线（响度）。

### 4a.2 判断：需要预处理，而且要做成只读的“音频档案”

理由：

1. **音乐结构是确定的计算，不该每回合让模型现写。** 回合 A 现场写 librosa 才拿到 bpm 和段落（混剪 §11.4，10:03-10:04），同一回合手写的 scene 检测还因 `-v error` 失败。同一首曲子在同一项目里会被反复用，应该算一次、缓存、按指纹失效（已有 `media-fingerprint.mjs`）。
2. **文本模型只能用数字和文字理解音乐。** 一份拍点 / 小节 / 段落 / 能量的 JSON，加一行文字摘要，对 `image=false`、`audio=false` 的模型也有效。
3. **“音乐听起来怎样”需要音频模型，但这是锦上添花。** 情绪、乐器、人声有无这类描述，交给一个能听音频的模型（如 Gemini）生成短摘要即可；剪辑最依赖的拍、段落、高潮，用专门的 MIR 模型更准、更便宜。

建议的档案内容（与 R-503 §5.4 的 `beats` 对齐，补上剪辑真正要用的字段）：

```jsonc
// .film/cache/audio/<fingerprint>.json（缓存，不进 film.html）
{
  "src": "assets/bgm.m4a", "fingerprint": "f1-…", "duration": 133.6,
  "tempo": 120.0, "meter": 4,
  "beats": [0.035, 0.535, …], "downbeats": [0.035, 2.035, …],
  "sections": [ { "in": 0, "out": 16.0, "label": "intro", "energy": 2 },
                { "in": 48.0, "out": 64.0, "label": "build", "energy": 4 },
                { "in": 64.0, "out": 96.0, "label": "chorus", "energy": 5 } ],
  "hits": [ { "t": 64.03, "kind": "drop", "strength": 0.92 } ],   // 能量突变、重拍
  "vocals": [ [32.0, 60.0] ],          // 有人声的区间（用分离或人声检测）
  "loudnessCurve": { "step": 0.5, "lufs": [ … ] },
  "brief": "前 16 秒弦乐铺底，48 秒鼓组进入，64 秒全编制爆发…"   // 可选，音频模型生成
}
```

`look assets/bgm.m4a` 在文字输出里加一行摘要，比如 `♪ 120 BPM 4/4 · intro 0-16 · build 48-64 · drop 64.0 · vocals 32-60`，模型不读图也能用。

### 4a.3 在哪里算：四种做法对比

| 做法 | 能给什么 | 准确度 | 部署 / 成本 | 与现有代码的契合 | 评价 |
|---|---|---|---|---|---|
| A. 本地 DSP（ffmpeg + 规则：起音、能量、静音） | 能量曲线、起音点、静音区、粗 bpm | 低到中；复杂编曲的拍容易错 | 零依赖，免费 | 高：`loudness.mjs`、`derived.mjs` 已用 ffmpeg | 作为兜底和能量曲线来源 |
| B. 本地 MIR 模型：Beat This!（拍 / 重拍，MIT，有社区 ONNX 版本） | 拍、重拍、拍号 | 高（ISMIR 2024） | 小模型几十 MB 级 [推断]；离线 | **很高**：OpenFilm 已随包带 onnxruntime-web 1.31.1，并用它跑 MODNet / BiRefNet（`vision-matting.mjs`） | **首选做拍点** |
| C. 本地 / 自建服务：All-In-One（`allin1`，MIT，Python + PyTorch，内含音源分离） | bpm、拍、重拍、段落边界与标签（intro/verse/chorus/bridge/outro） | 高 | 重：需要 Python、PyTorch、分离模型；适合自建服务 | 中：经 `get call` 或新 provider 接入 | 段落标签最完整，适合做成可选服务 |
| D. 能听音频的云模型（Gemini 等） | 文字描述：情绪、乐器、人声、哪里是高潮 | 描述好；时间点不可靠 [推断] | 按次计费，需上传音频 | 中：google provider 已有，但缺“理解”动词 | 只用来写 `brief`，不用来定时间 |

推荐组合：**B 定拍点 + A 定能量和静音 + 规则把能量突变对齐到最近的重拍得到 `hits` 和粗段落**，作为内置、离线、免费的默认；C 和 D 作为人可选择的增强服务，结果写进同一份档案。许可证、模型体积和中文/游戏音乐上的准确率要先实测（开放问题 1、2）。

### 4a.4 “agent 亲自处理音频”在 OpenFilm 里是什么意思

OpenFilm 的规则是素材不剪、不重新编码，一切编辑都是时间线状态（film skill）。所以 agent 处理音频不是“拿 ffmpeg 改 wav”，而是三件事：

1. **选段**：用 `#t=in,out` 取曲子的哪一段、`at` 放在哪里，切点对齐 `beats` / `downbeats` / `sections`。
2. **混音**：每条声音的音量随时间变化，VO 来时音乐让位，转场处交叉淡化。
3. **验证**：渲染出来的混音，拍和高潮是否真的落在想要的画面上。

第 1 件今天能做，只是缺数据。第 2 件缺表达能力：没有闪避和音量曲线，回合 B 只能把三档固定音量（0.35 / 0.4 / 0.45）写死（wingman §9.2）。第 3 件缺验证器。

### 4a.5 闭环设计

```text
OBSERVE   openfilm look assets/bgm.m4a      → 音频档案（拍、段落、hits、人声区间、brief）
          openfilm look assets/clip.mp4     → 源视频音轨档案（对白区间、音乐区间、事件）
PLAN      把叙事节点映射到段落：开场 ↔ intro，冲突升级 ↔ build，高潮 ↔ drop
          决定原声：保留 / 降低 / 替换（R-503 不变量 4：原声丢失要报警）
COMPOSE   写 film.html：切点吸附到 downbeat；VO 区间对音乐闪避；段落交界交叉淡化
VALIDATE  openfilm look --beats   → 每个切点离最近拍多远；高潮 hit 落在哪个 clip
          openfilm look           → 原声丢失、music-not-analyzed、VO 与人声重叠
DELIVER   openfilm render → 对渲染后的混音再算一次档案
          openfilm look --full    → 比对“计划的 hit 时刻”与“混音里实际的能量峰”是否一致
```

`look --beats` 的文字输出示例（模型不读图也能用）：

```text
♪ bgm.m4a 120 BPM · 17 cuts: 14 on downbeat, 2 on beat, 1 off (c7 at 41.27s, 0.23s after beat)
♪ drop 64.03s lands in clip d1 (missile launch) ✓
! vo-3 26.5-29.1s overlaps vocals 26.0-31.0s in bgm, bgm not ducked
```

需要新增的契约（按依赖顺序）：

| 项 | 内容 | 依赖 |
|---|---|---|
| 音频档案 | `look <audio>` 生成并缓存；`--json` 输出 | Beat This! ONNX + ffmpeg |
| `look --beats` | 切点对拍报告、hit 落点、未分析警告 | 音频档案 |
| 闪避 / 音量曲线 | 例如 `<audio data-duck="#vo" data-duck-db="-12">`，或 overrides 里的 `volume` 关键帧；render 与预览都要支持 | `film-doc.mjs`、`sound-engine.mjs`、render 混音 |
| 源音轨盘点 | 对有音轨的源视频跑 ASR + 音频事件，原声里有音乐 / 对白要报出来 | `get asr`（开启 Scribe 事件标注或本地分类） |
| 渲染后复核 | 对成片混音再跑档案，与计划比对 | `render` |
| skill 规则 | 没有档案不能声称“卡点”；改音乐前先盘点（混剪 §12 P0） | 以上 |

## 4b. 长视频的时间线与主角：为什么两次主线都剪得差

### 4b.1 两次回合里 agent 实际“知道”什么

| | 回合 A：混剪 | 回合 B：wingman |
|---|---|---|
| 素材 | 1 条 731s 游戏录像 | 14 个短视频 + 剧本 + 9 句台词 |
| 看画面的方式 | 每 10s 抽 1 帧，共 73 帧，拼 3 张联系表读图 | 不能读图（`image=false`），读图失败 |
| 结构信息 | scene 检测失败（0 个切点） | 自己跑 ffmpeg 拿到切点、亮度、冻结帧 |
| 叙事来源 | 源片时间顺序 + 静帧印象 | 剧本 6 段 + **文件名**（“起飞”“对头”“咬尾”“导弹命中”） |
| 主角 | 无概念 | 无概念：分不出画面里是我机还是敌机 |
| 结果 | A/B/C/D 各 32s 的格子，镜头选择由格子决定，至少一处同一区间被复用（混剪 §11.6） | 按剧本顺序铺，跳过缠斗示意图，删掉一个近黑尾镜；名为“起飞参考”“咬尾参考-1”“击落参考”“激烈空战demo”的文件被直接剪进成片，配乐取自 `style_and_story_refs` 目录（wingman §8.4） |

两次的共同点：**agent 没有一张“这段素材里每一段讲了什么、主角在不在”的表。** A 看到的是每 10 秒 1 帧的稀疏样本，两帧之间的镜头变化全部丢失；B 看到的是文件名。主线差是必然结果，跟模型的叙事能力关系不大。

B 还暴露了 R-503 §1.2 的问题：参考片和 demo 被当成正片素材，因为没有素材角色。

### 4b.2 根因

1. **采样不是索引。** 固定间隔抽帧对长片无效：731s 里一个 2s 的击落镜头大概率被跳过。应以镜头为单位，每个镜头至少一个关键帧和一行描述。
2. **没有“谁”。** 产品没有主体识别。人脸检测（MediaPipe）只服务美颜；主体库（`canvas-characters.mjs`，人物 / 物体 / 地点 + 图片）只服务生成的 @ 参考。空战素材的主角是飞机，人脸检测本来也帮不上。
3. **没有“说了什么”和“谁说的”。** 两次都没用 ASR；就算用了，也没有说话人分离。
4. **主模型能力决定上限。** 文本模型不能看图时，画面理解必须由别的模型完成，再以文字交给它。现在画布镜头表只会把图发给“人的 agent”，回合 B 的 DeepSeek 拿到也看不了。
5. **上下文放不下原始证据。** 73 张图或 731s 逐帧都不现实；需要压缩成文字表。按 731s 约 150 个镜头、每镜头约 40 token 估算，全片故事表约 6k token [推断]，完全放得下。
6. **没有叙事验证。** `look` 不知道主角在 0-30s 有没有出场，也不知道高潮镜头是否被用。

### 4b.3 建议：分层索引 + 主体时间线 + 故事表

```text
L2 镜头   shots：in/out、关键帧、运动量（clip-tools 的 scene score 直接复用）
            └─ 每镜头描述：景别、机位、运动、主体、动作（画布镜头表的同一套提问）
L3 场景   相邻镜头按画面相似度 + 对白连续性 + 地点合并
L4 章节   场景按叙事功能归组：起飞 / 接敌 / 缠斗 / 击杀 / 脱离
主体轨    每个镜头里出现了哪些主体（我机、敌机、飞行员…），置信度
声音轨    ASR + 说话人 + 音频事件（爆炸、导弹告警、无线电）
```

交给 agent 的是一张文字故事表（`look assets/long.mp4 --story` 或 manifest 的一部分），例如（示意，内容为虚构）：

```text
# assets/2026-10-05_15-08-39.mp4 · 731s · 148 shots · 9 scenes
S3  212.0-318.4  缠斗  主体: 我机(F-14) 92%, 敌机(Su-57) 61%   声音: 导弹告警×3, 无线电 "Fox two"
  sh41 212.0-214.6  中景 尾随 我机左转压坡度，敌机在前方偏右
  sh42 214.6-215.8  特写 座舱 飞行员抬头
  …
```

agent 选段时引用 `sh42`，`look` 据此做三项叙事检查：

- **主角出场**：每个章节里主角出现的时长占比，低于阈值报警。
- **高潮覆盖**：音频档案的 `hits` 与带“击落 / 爆炸”标签的镜头是否被用上。
- **重复与跳跃**：同一镜头是否用了两次；按源时间倒序跳切时提示。

### 4b.4 谁来生成镜头描述和主体

| 做法 | 优点 | 缺点 | 适用 |
|---|---|---|---|
| 人的 agent 读图（画布镜头表现有路径） | 零新增服务 | 主模型不能看图时失效；每次都花主模型 token | 主模型能读图时 |
| 新增 `describe` 动词，走 google / openai / openrouter / 网关的视觉模型 | 与主模型解耦；结果缓存后反复用 | 要改 provider 合约；按次计费，需确认 | **默认推荐** |
| 视频原生理解（Gemini 直接看整段视频） | 能理解运动和因果 | 时间点精度和长片上限要实测；上传整段素材 | 做章节和摘要，不做精确切点 |
| 本地嵌入模型（如 CLIP / SigLIP 类）与主体库图片做相似度 | 离线、免费；适合“这是不是我机” | 只能比对，不会描述；需新模型下载 | 主体轨 |
| 本地人脸检测 + 聚类 | 已有 MediaPipe 检测 | 需要再加人脸特征模型；对空战、动画、产品片无用 | 真人 vlog、访谈 |

主体轨的输入应复用画布主体库：人已经在那里放了“我机”“主角”的图片，识别时用同一组图片做比对，结果回写成主体出场时间线。这样“主角是谁”由人定义一次，生成和剪辑共用。

### 4b.5 成本控制

- **按需，不在导入时全量跑。** 人点“分析”或 agent 第一次 `look` 一个长素材时触发；先跑免费的镜头切点，描述只对关键帧做。
- **分级采样。** 每镜头 1 张关键帧；运动量大的镜头 2-3 张；静止镜头合并。
- **缓存按指纹。** 素材不变就不重算（`media-fingerprint.mjs` 已有）。
- **花钱就确认。** 描述走付费服务时沿用现有确认门（工具报告 §4.5）。

## 4c. 个人工作流：缺什么

### 4c.1 已有的个人库

| 模块 | 是什么 | 人能用 | agent 能用 | 证据 |
|---|---|---|---|---|
| Saved | 人自己的库，`~/Movies/OpenFilm/Saved`；收藏一个 clip、一组或一页，带 `saved.json` 与 `files/` | 是 | 间接：经 Mine | `saved.mjs` |
| 素材库记录 | 跟随 Saved 的文件身份与最近文件夹 | 是 | 否 | `asset-library.mjs` |
| Mine（`get my-media`） | 把 Saved 里的素材给 agent 检索 | — | 是，**只按名称、文件夹、生成 prompt 匹配** | `media-library.mjs`；atomic model §5.5 |
| 内置模板 | 14 个（beat-cut、travel-vlog、product-promo…），`saved.json` v2 分组 + 预览 | 是 | **否**：“由人在 Studio 里挑，不归 agent” | `library/templates/`；`library-search.mjs:6` |
| 画布模板 | 人把画布上的一组存下来，在任何项目里再放下 | 是 | 否 [推断] skill 未提 | `canvas-templates.mjs` |
| 主体库 | 人物 / 物体 / 地点，名字 + 简介 + 图片，用作生成的 @ 参考 | 是 | 仅生成 | `canvas-characters.mjs` |
| 社区库 | 审核过的社区目录，按内容寻址 | 是 | 部分：CC0 音乐 / 音效 / 贴纸可搜 | `community-library.mjs` |
| 标记 | `.film/markers.json`，片子或 clip 上命名、着色的位置 | 是 | **否**：film / media skill 都没提 | `markers.mjs` |
| 派生缓存 | 海报、帧、波形、响度 | 是（UI） | 否 | `derived.mjs` |
| 画布镜头表 | 把镜头静帧发给人的 agent，写景别 / 机位 / 运动 / 节奏，或写重拍 prompt | 是 | 否（只在 UI） | `CanvasView.tsx:1289-1306` |

### 4c.2 评估

| 工作流 | 判断 | 说明 |
|---|---|---|
| 素材库管理 | **存储有，理解没有** | 能收藏、跨项目复用、去重（指纹）。缺：按内容检索（“找我所有日落镜头”）、素材角色（正片 / 参考 / demo / 弃用，回合 B 的问题）、来源与版权字段。Mine 只按名字搜，等于 agent 只能靠文件名猜。 |
| 模板管理 | **有，但对 agent 关闭，且是固定时长** | 内置模板的时长手工写死（如 beat-cut 每 0.6s 交替 shock / rgb-split），不随音乐拍点伸缩。没有“我的风格”预设（常用字体、调色、转场、节奏），也不能把自己做好的片子提炼成模板。 |
| 视频理解 / 拆解 | **只有 UI 里的零件** | 镜头切点、镜头表、ASR 都存在，但没有一条“拆解参考片 → 得到结构 → 套到我的素材”的流程，也没有 CLI 入口。`get video --video` 的帮助里说 “references/ is the place for another's footage”，说明产品已有参考片的位置约定，只是没有拆解它的工具。 |
| 主体 / 角色管理 | **有，只服务生成** | 主体库是最接近“主角管理”的东西，应扩展到识别（§4b.4）。 |
| 项目内标注 | **有，agent 看不见** | 人在标记里写的“这里是高潮”agent 读不到。这是成本最低的改进：skill 里提一句，`look` 输出标记列表。 |

结论：**不是缺“一系列个人工作流”，而是缺两样东西：内容理解的缓存，以及 agent 对已有个人数据的读权限。** 没有前者，素材库只能按文件名管理；没有后者，人花时间整理的模板、主体和标记对 agent 不存在。做一个大而全的素材管理系统（DAM）既昂贵，也解决不了这两点。

### 4c.3 建议的个人工作流（只列三条，都建立在 §4a / §4b 的档案上）

1. **素材入库即分析（按需）。** 入库时记角色（目录名 `reference/`、`参考`、`demo` 给初值，人一键改），长素材在人点“分析”时生成镜头、故事表、音频档案。Mine 的检索加上描述文本，复用现有语义检索（e5-small + RRF）。
2. **参考片拆解 → 结构模板。** 对 `references/` 里的片子跑镜头 + 音频档案 + 镜头表，输出“结构模板”：段落、每段时长占拍数、镜头景别分布、转场类型、字幕位置。agent 用它约束新片的节奏（以拍和段落为单位，不是秒），而不复制参考片画面。
3. **我的风格与模板对 agent 开放（只读）。** 允许 agent 列出和套用人的画布模板、Saved 分组和内置模板，套用时说明“用了哪个模板”。是否放开由人决定，与 `library-search.mjs:6` 的现行原则冲突，需要产品取舍（开放问题 6）。

## 5. 优先级

排序依据：先修“免费、已有零件、能直接改善两次回合”的，再做需要新模型或新付费服务的。与混剪 §12、wingman §10、R-503 §9 重叠的项只标引用。

| 优先级 | 项 | 解决 | 依赖 / 规模 |
|---|---|---|---|
| P0 | 配好已有服务：下载本地 Whisper，或在设置里接一家 ASR | 两次都没用到的唯一“听”能力 | 不改代码 |
| P0 | `openfilm shots`：把 `clip-tools.mjs` 的 scene score 包成 CLI + JSON | 回合 A 的 scene 检测失败；长片按镜头索引 | 小 |
| P0 | 音频档案 + `look <audio>` 一行摘要（Beat This! ONNX + ffmpeg 能量） | 问题 a 的数据缺口 | 中；复用 onnxruntime-web |
| P0 | skill 增补：读标记、读档案、无档案不许说“卡点”、改音乐前盘点 | 低成本改变 agent 行为 | 小；同混剪 §12 P0 |
| P0 | 素材角色（参考 / demo 默认不上时间线） | 回合 B 剪进了“参考”“demo” | 见 R-503 P0 |
| P1 | `look --beats`、原声丢失警告、`--json` | 问题 a 的验证闭环 | 中；同 R-503 §5.3 |
| P1 | 闪避与音量曲线进 `film.html` 契约，预览与渲染一致 | 混音表达力（wingman 三档固定音量） | 中到大：`film-doc`、`sound-engine`、render |
| P1 | 打开 Scribe 的说话人分离与音频事件 | 源音轨里对白 / 爆炸 / 音乐的位置 | 小 |
| P1 | `describe` 动词（视觉模型写镜头描述），加进 provider 合约 | 问题 b：主模型不能看图时也有画面理解 | 中；付费需确认 |
| P1 | 故事表（`look --story` 或 manifest 一部分）+ 镜头 id 引用 | 问题 b：主线 | 依赖 shots、describe |
| P2 | 主体轨：主体库图片做相似度比对，生成出场时间线；`look` 主角出场检查 | 问题 b：主角 | 中；新增本地嵌入模型 |
| P2 | 参考片拆解 → 结构模板；Mine 按描述检索 | 问题 c | 依赖 P1 档案 |
| P2 | 段落标签（All-In-One 自建服务或 `get call`）、音频 `brief`（音频模型） | 问题 a 增强 | 可选服务 |
| P3 | 模板 / 画布模板 / Saved 分组对 agent 只读开放 | 问题 c | 产品决策 |

**最小闭环（只做 P0 的前四项）**：agent 在动手前能拿到镜头表、音频档案和人的标记，skill 要求它引用这些数据；不需要新付费服务，也不改 `film.html` 契约。

## 6. 开放问题

1. **拍点模型的准确率**：Beat This! 在游戏原声、电子乐、无鼓的配乐上的表现要用项目里的真实 BGM 实测（例如 Daredevil、`community-music-action-strike.m4a`）；模型体积与 ONNX 版本的许可证要逐个核对。
2. **段落识别**：All-In-One 的段落标签是流行歌曲结构（verse / chorus），对配乐、游戏音乐是否有意义？可能只保留“能量段落 + 突变点”。
3. **闪避的表达方式**：属性（`data-duck`）、overrides 关键帧、还是单独的“混音轨”？要保证预览、`look`、render 三处一致，且人能在 Studio 里改。
4. **`describe` 的输出格式与费用**：每镜头一行文字够不够？长片按镜头计费的单价和总价要实测；是否走网关统一计费。
5. **主体识别的范围**：只做“与主体库图片比对”，还是做开放式识别？前者可控、离线，后者需要云模型。
6. **模板对 agent 开放的边界**：`library-search.mjs:6` 的原则是模板归人挑。开放后如何避免回合 A 那种“格子化”结果？一种做法是只开放结构模板（节奏、段落），不开放视觉效果包。
7. **故事表放哪里**：放 R-503 的 manifest 里，还是单独缓存？建议缓存在 `.film/cache/`，manifest 只记引用，人的修改（角色、主体纠正）单独保存，不被重新分析覆盖。
8. **`get call` 的定位**：是长期的“接任意分析服务”通道，还是过渡方案？若长期保留，需要约定返回格式（例如声明返回的是 beats / shots JSON），`look` 才能用。

## 7. 需求登记建议

按 `docs/design/README.md` 的约定，在 `docs/openfilm-custom-client.zh-CN.md` §8 续号登记（现有到 R-508）：

| 编号（建议） | 标题 | 对应本文 |
|---|---|---|
| R-509 | 音频档案与 `look --beats`：拍点、段落、hits、闭环验证 | §4a |
| R-510 | 混音表达：闪避与音量曲线 | §4a.5 |
| R-511 | 长片索引：shots CLI、`describe` 动词、故事表 | §4b |
| R-512 | 主体轨：主体库用于识别与主角出场检查 | §4b.4 |
| R-513 | 个人工作流：参考片拆解、结构模板、个人库对 agent 只读开放 | §4c |

R-503（素材盘点、角色、coverage）保持原范围；本文的 R-509 至 R-513 依赖它的 manifest 和 `look --json`。

## 参考

- Beat This!（CPJKU，ISMIR 2024，MIT）：<https://github.com/CPJKU/beat_this>；ONNX 版本示例：<https://huggingface.co/nilsbc/beat-this-onnx>
- All-In-One Music Structure Analyzer（MIT）：<https://github.com/mir-aidj/all-in-one>
