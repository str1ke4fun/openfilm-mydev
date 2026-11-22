# OpenFilm Agent 剪片原子能力模型

> 上位抽象：把 `openfilm-cli-filmhtml-atomic-contract.zh-CN.md` 里的命令与文件契约，收敛成“agent 剪片到底由哪些不可再分的动作组成”。
> 详细参数、返回值、错误码仍以那份契约报告为准；本文回答：**原子是什么、怎么组合、闭环怎么跑，skill/工具怎样调优这些原子，以及一次真实混剪怎样暴露了“感知原子”的缺口。**
> 依据：`packages/openfilm/SPEC.md`、`src/timeline.mjs`、`src/host.mjs`、`src/film-doc.mjs`、`src/look.mjs`、`src/render.mjs`。

## 0. 一页结论

**Agent 剪片不是让模型直接操作视频，而是让模型在声明式时间线上做原子状态变更，再用确定性渲染把每次变更变成可验证的帧。**

一句话公式：

```text
Agent 剪片 = 9 个原子能力 + 1 组不变量 + 1 个观测闭环
```

- **9 个原子：** 观测、获取、编排、画面、声音、字幕、验证、交付、协作。
- **1 组不变量：** 单一事实源、时间确定性、人优先、不重编码、同轨不重叠、声音/字幕归属、确认门、串行写、交付前验证。
- **1 个闭环：** 观测 → 计划 → 执行一个原子 → 取得证据 → 修正 → 交付。

> 真实案例见 §11：一次“精彩混剪 + BGM 是灵魂”的任务，最终落成了 39 条全 `muted` 的同源 clip + 一首 CC0 BGM，并删掉了源视频原有音轨。它不是平台模板，而是“结构观测强、内容感知弱”下模型自建的参数化模板。

这套模型解释了为什么剪片主流程不需要 MCP：

- 时间线是项目里的 `film.html`，不是远端服务里的黑盒；
- 每个编辑动作都是文件状态变更或一次本地 CLI 调用；
- MCP 只负责把外部素材/评审/发布服务接进来，不拥有时间线。

## 1. 分层：从状态到闭环

| 层 | 是什么 | 主要内容 | 谁负责 |
|---|---|---|---|
| L0 状态层 | 项目的可持久化事实 | `film.html`、`assets/`、页面、`.film/`、skills、connectors | 项目目录 |
| L1 原子层 | 不可再分的编辑动作 | 本文第 2 节的 9 个原子 | agent + CLI + 文件 |
| L2 组合层 | 原子如何拼成一部片 | Film / Track / Clip / Page / Sound / Caption | `film.html` 与 `film-doc.mjs` |
| L3 闭环层 | agent 如何决定下一步 | 观测 → 计划 → 执行 → 验证 → 修正 | agent |
| L4 运行时层 | 如何把状态变成画面和文件 | Studio、`timeline.mjs`、浏览器、ffmpeg、provider | OpenFilm |

关键点：**L1 的原子不依赖 L4 的具体实现。** 同一个“编排”原子，既可以用 `openfilm edit add` 实现，也可以直接改 `film.html`；同一个“验证”原子，既可以是单帧，也可以是全片。

## 2. 九个原子能力

### 2.1 总表

| # | 原子 | 做什么 | 输入 → 输出 | 硬约束 | 落地 |
|---|---|---|---|---|---|
| A1 | **OBSERVE 观测** | 读规则、项目、素材、字幕 | 项目/任务 → 状态快照 | 只读；先读后写 | `openfilm`、`skill`、读 `film.html` |
| A2 | **ACQUIRE 获取** | 把外部素材变成项目文件 | 查询/生成参数 → `assets/…` + receipt | 先自有、再免费、后付费；确认门 | `get …`、`--take`、`asr`、`tts` |
| A3 | **COMPOSE 编排** | 把 clip 放到轨道与时间 | clip 描述 → `film.html` 变更 | 同轨不重叠；保留 `locked` / `overrides` | `edit add`、改 `film.html` |
| A4 | **AUTHOR 画面** | 用页面画任意时刻 | `t` → 一帧 | 同一 `t` 同一画面；无自循环/自动播放 | 写页面 + `window.film.frame(t)` |
| A5 | **MIX 声音** | 声音落位、音量、混音 | 声源 → 混音 | 页面不发声；声音必须是 clip | `<audio>` / `<video>`、`volume` |
| A6 | **CAPTION 字幕** | 词级时间 → VTT + 字幕轨 | tts/asr → `.vtt` | 不手写；跟随声源与 `speed` | `get tts/asr`、caption track |
| A7 | **VALIDATE 验证** | 看片并自检 | 时刻/范围/全片 → 图 + `✓/!/✗` | 未过不交付；同 `t` 两次必须一致 | `look`、`look --full` |
| A8 | **DELIVER 交付** | 编码输出 | 范围/格式/响度 → mp4/webm/mov | 只有人要文件才做；可续渲 | `render` |
| A9 | **COLLABORATE 协作** | 与人共享同一时间线 | Studio 操作 → kept note / 确认 / 锁定 | 人优先；不并行写 | Studio、确认门、`✎` |

### 2.2 三类原子

按副作用再分：

| 类别 | 原子 | 说明 |
|---|---|---|
| 读原子 | A1、A7 | 不改变项目；产出“看见/听见”的证据 |
| 写原子 | A2、A3、A4、A5、A6 | 改变项目文件或素材；每次只做一个结构点 |
| 执行/控制原子 | A8、A9 | 产出交付物，或决定“能不能继续” |

### 2.3 原子不是命令

一个原子可以对应多条命令，一条命令也可能覆盖多个原子：

| 原子 | 可能的实现 | 什么时候用 |
|---|---|---|
| OBSERVE | 读 `film.html`、`openfilm skills`、读同名 `.vtt` | 任何回合的第一步 |
| ACQUIRE | `get my-media`、`get music-search`、`get tts`、`get video` | 素材不在项目里时 |
| COMPOSE | `edit add`、直接编辑 `film.html`、Studio ops | 素材已在项目里，要决定“何时、何轨、多长” |
| AUTHOR | 新建/修改 `*.html` 页面 | 标题、图表、动态图形、任何代码生成的画面 |
| MIX | 加 `<audio>`、调 `volume`、`muted`、`get music/sfx` | 声音与画面分开管理 |
| CAPTION | `get tts/asr` 生成 `.vtt`，Studio 加 caption track | 需要字幕时 |
| VALIDATE | `look 12.5`、`look 12-16`、`look`、`look --full` | 每次结构修改后 |
| DELIVER | `render 0-6`、`render`、`render --loudness=-14` | 人明确要文件时 |
| COLLABORATE | Studio 预览、确认门、`✎` kept note | 全程 |

### 2.4 为什么是这九个

一部片只有五个可被编辑的状态维度：

| 维度 | 对应原子 |
|---|---|
| 时间线结构：谁在何时、哪条轨 | COMPOSE |
| 画面内容：页面/视频/图片画什么 | AUTHOR（页面）+ COMPOSE（素材） |
| 声音：有什么、多响、何时 | MIX |
| 字幕：说什么、何时出现 | CAPTION |
| 素材文件：项目里有什么 | ACQUIRE |

再加上四个不改变影片状态、但决定“能不能做对”的动作：读取（OBSERVE）、验证（VALIDATE）、交付（DELIVER）、与人协作（COLLABORATE）。九个原子覆盖了剪片的全部状态变更与证据链。

### 2.5 OBSERVE 其实是两层：结构观测与内容感知

这次真实混剪暴露了一个抽象缺口：把 OBSERVE 只写成“读规则、项目、素材、字幕”，会漏掉剪片最需要的一半——**内容感知**。OBSERVE 至少有两层：

| 子能力 | 回答的问题 | 这次用什么做的 | 这次的结果 |
|---|---|---|---|
| OBSERVE-S 结构观测 | 片里有什么、在哪、多长、什么格式 | `openfilm skill`、读 `film.html`、`ffprobe` | 完整：731.136s、1920×1200、60fps、H.264 + AAC 2ch |
| OBSERVE-C 画面感知 | 这一帧/这一段发生了什么 | 每 10s 抽 73 帧 → 3 张联系表 → `read_image`；`look` 的 12/8/6 帧图 | 有：能描述编队、座舱、狗斗、爆炸、花、日出 |
| OBSERVE-C 运动/镜头边界 | 镜头从哪里切到哪里 | 最后才尝试 `ffmpeg select=scene` | 失败：`-v error` 把 `showinfo` 也压掉了，返回 0 个切点；随后余额耗尽 |
| OBSERVE-C 声音物理量 | 多响、哪里响、多长 | 源音频 RMS、`look` 的 LUFS/dBTP | 有：BGM 120.00 BPM、0.5s 拍、32s 段落 |
| OBSERVE-C 声音语义 | 这是什么音乐、什么情绪、drop 在哪、原声里有没有音乐/对白 | 无音频输入；无 ASR 服务；只能看元数据和数值 | 不足：先猜“环境声”，后改口“game music + dialogue”，但从未真正听见 |
| OBSERVE-C 叙事/审美 | 哪个是“高潮”，哪段该留、哪段该丢 | 静帧 + 源片时间顺序 + 自己的常识 | 部分：能认出爆炸/花/日出，但不能判断镜头节奏与音乐情绪是否真的对上了 |

**结论：OBSERVE 不是一个原子，而是一组感知能力。** OpenFilm 目前对 OBSERVE-S 的调优很完整（skill、ffprobe、`look`、响度），对 OBSERVE-C 的调优只覆盖了“静帧”和“声音物理量”，没有覆盖“运动、镜头边界、声音语义、审美判断”。当这一半缺失时，模型不会停下来，而会用先验和模板把空白填满——这就是这次“看起来像剪过、实际是排格子”的根因。

## 3. 组合代数：一部片到底是什么

抽象到最小结构：

```text
Project  = (film.html, assets/, pages, .film/)
Film     = Track[0..n]                 # 有序；0 在最上层
Track    = Clip[0..m]                  # 按 at 排序；同轨不重叠
Clip     = Picture | Sound
Picture  = Page | Video | Still
Page     = t -> Frame                  # 纯函数
Video    = (src, t_in, t_out, at, speed, box, css)
Still    = (src, at, length, box, css)
Sound    = (src, t_in, t_out, at, speed, volume)
Caption  = VTT + Track
```

由此得到几条直接可用的等式：

```text
end(video/sound) = at + (t_out - t_in) / speed
end(still)       = at + length
end(page)        = at + (page.duration ?? length)
visible(t)       = at <= t < end
duration         = max(end)
frame(t)         = composite(Track[0..n], t)   # 0 在最上层
```

**Agent 的每个写操作，最终都只是在改这组元组的一个字段，或增删一个 clip / 轨道。** 例如：

| 人的意图 | 改哪个字段 |
|---|---|
| “这段往后挪 2 秒” | `at += 2` |
| “只要第 5 到 12 秒” | `t_in=5, t_out=12` |
| “快一倍” | `speed=2` |
| “放到最上层” | 把 clip 移到更靠前的 `<section>` |
| “淡入” | `overrides` 的 `fade`，或页面/CSS |
| “加一句旁白” | 新增 `Sound` + 可选 `Caption` |
| “换个封面” | 改 `Still.src` |

这就是“声明式时间线”的价值：agent 不需要理解视频编码，只需要理解元组和约束。

## 4. 运行时：状态怎么变成画面

实现链路：

```text
人的意图
  → 宿主注入上下文（cwd、system prompt、skills、MCP）
  → agent
      → openfilm CLI / 直接读写项目文件
  → film.html + assets/ + pages
      → Studio（实时预览、rev、kept note、确认门）
      → film-doc.mjs（解析与校验）
      → timeline.mjs（按 t 组织 clip、页面、声音、字幕）
      → FilmPage.seek(t) / capture()
      → look（采样与自检） 或 render（并行绘制 + ffmpeg 编码）
```

四个运行时事实：

1. **`film.html` 是唯一时间线。** Studio、`look`、`render` 读的是同一份文件，不是三份状态。
2. **`frame(t)` 是画面契约。** `timeline.mjs` 把每个 clip 的影片时间映射到源时间；页面只负责“给我 t，我画这一帧”。
3. **`look` 和 `render` 共用同一条绘制路径。** 区别是 `look` 采样并检查，`render` 逐帧绘制并编码。
4. **Studio 是共同编辑面。** 人改 `film.html`，agent 也改；靠“写前重读、写后重读、kept note、锁定轨、overrides”避免互相覆盖。

## 5. Agent 闭环：怎么从一句话走到成片

伪代码：

```text
state = observe()
if not project(state): stop(2)

plan = plan(goal, state)
for step in plan:
    if step is READ:
        state = observe(step.target)

    if step is ACQUIRE:
        asset = acquire(step.query)          # get ...；付费动作先过确认门
        state = observe()

    if step is COMPOSE or AUTHOR:
        state = observe()                    # 写前重读
        apply_one_change(state, step)        # 一次只改一个结构点
        state = observe()                    # 写后重读

    if step is VALIDATE:
        report = look(step.range)
        if report.has_error: plan.prepend(repair(report))

if deliver:
    render(plan.range, plan.format)
    look --full
    report(actual_path, checks)
```

闭环的四个性质：

| 性质 | 含义 | 为什么重要 |
|---|---|---|
| 观测驱动 | 每一步先读状态，不凭记忆 | 人可能刚改过文件 |
| 小步提交 | 一次只改一个结构点 | 出错时能定位、能回滚 |
| 证据闭环 | 每个动作产出路径、`#id`、`look` 结果 | “做过”不等于“做对” |
| 可停止 | 付费、确认、`✗`、冲突都能停 | 不把钱和时间浪费在错误方向上 |

## 6. 不变量：任何实现都不能破的规则

| # | 不变量 | 具体含义 |
|---|---|---|
| 1 | 单一事实源 | 时间线只在 `film.html`；不维护第二份状态 |
| 2 | 时间确定性 | 同一 `t` 必须画同一帧；页面无历史状态、无自循环 |
| 3 | 人优先 | `locked` 轨不改；`overrides` 保留；人拒绝就停 |
| 4 | 不重编码 | 裁切用 `#t=`，变速用 `speed`；不切文件、不重做媒体 |
| 5 | 同轨不重叠 | 同一条 `<section>` 的 clip 按时间顺序排列 |
| 6 | 声音/字幕归属 | 页面不发声；声音是 clip；字幕来自同名 `.vtt` |
| 7 | 确认门 | 付费生成、非只读 MCP、`get video` 要人确认 |
| 8 | 串行写 | 同一项目不并行写 `film.html`；写前重读 |
| 9 | 交付前验证 | 没有 `look` 证据，不说“好了”；没有 `render` 路径，不说“交付了” |

这 9 条不变量就是“agent 剪片”和“让模型随便改文件”的分界线。

## 7. 能力成熟度：一个 agent 能剪到什么程度

| 等级 | 能力 | 需要的原子 | 典型表现 |
|---|---|---|---|
| L1 观察 | 看懂当前片 | OBSERVE + VALIDATE | 能回答“现在几秒、哪条轨、哪里有问题” |
| L2 追加 | 把素材接在末尾 | ACQUIRE + COMPOSE | `edit add` 能跑通 |
| L3 编排 | 多轨、裁切、变速、转场 | COMPOSE | 能精确控制 `at` / `#t=` / `speed` |
| L4 画面 | 用代码生成画面 | AUTHOR | 能写 `frame(t)` 页面并保持确定性 |
| L5 自修正 | 看片后自己修 | VALIDATE + COMPOSE/AUTHOR | `✗` → 定位 → 修 → 同点重看 |
| L6 交付 | 出片并交付 | DELIVER + COLLABORATE | `render` + `look --full` + 报告路径 |

常见的失败不是模型不会写代码，而是停在 L2：只会追加，不会用 `look` 形成 L5 的闭环。

## 8. 能力边界

| 做不到 | 原因 | 替代 |
|---|---|---|
| 按画面内容搜索个人素材 | `my-media` 只按名字/文件夹/prompt | `look` 看帧后人工选 |
| 自动镜头切分/场景检测 | 没有 CLI 动词 | `look` 采样后手动切 |
| 自动节拍网格/段落边界 | `music-search` 只给 BPM/energy/长度元数据，没有 beat grid 或 drop 时间 | 自写 librosa/FFT；仍需人确认 |
| 听懂音乐的音色、情绪、drop | 没有音频输入，也没有音频语义接口 | 看元数据 + RMS/频谱；不承诺“好听” |
| 判断原声该不该保留 | 没有“现有音轨来源/替换意图”检查；全 muted 时 `look` 只报 1 sound | skill 规则 + 确认门；不能靠 `look` 发现 |
| 自动去静音/去口头禅 | 没有专用动词 | `asr` 的 `.vtt` + 手动裁切 |
| 说话人分离 | 只有 provider 返回时才有 speaker | 不承诺 |
| 人脸聚类/人物识别 | 没有 | 不承诺 |
| 用 MCP 改时间线 | MCP 只连外部服务 | `film.html` + CLI |
| 在 `film.html` 里写脚本 | 协议不允许 | 代码放进页面 clip |

## 9. 与详细契约的映射

| 本文原子 | 详细契约 |
|---|---|
| OBSERVE | `§4.1`、`§4.2`、`§5.3–5.6`、`§9.1–9.2` |
| ACQUIRE | `§4.5–4.6`、`§9.4` |
| COMPOSE | `§4.7`、`§5.3–5.7`、`§10.3` |
| AUTHOR | `§5.8`、`§5.10` |
| MIX | `§5.6`、`§6.2` |
| CAPTION | `§5.12` |
| VALIDATE | `§4.3`、`§6` |
| DELIVER | `§4.4`、`§9.8` |
| COLLABORATE | `§1.6`、`§7`、`§8.5`、`§9.7` |
| 闭环 | `§9.10–9.12`、`§10` |

## 10. 调优矩阵：skill 与工具怎样塑造原子

OpenFilm 没有给 agent 一个“剪辑 AI”，而是用四层约束把原子收紧。四层都有效，但调优目标不同：**它调的是可执行性与一致性，不是创作判断。**

| 层 | 调优机制 | 这次实际起的作用 | 反作用 / 缺口 |
|---|---|---|---|
| 语义层 | `openfilm` system prompt：只改被指到的；自行做合理选择并说明；看过后再说好 | 它自行选了 BGM、静音原声、重写整条时间线，并把“混剪”理解为可以替换 raw timeline | “合理选择”压过了“保留”；没有“破坏性替换先确认”的单独规则 |
| 技能层 | `film` skill：同文件 `#t=`、`speed`、`volume`、`muted`、CSS；`media` skill：先自有 → 免费库 → 服务 | 39 个同源 clip、`#t=`、`speed`、音频轨全部用对；取 CC0 曲目符合 media 顺序 | 没有“先盘点片内现有音轨”的步骤；源视频音轨不算 `my-media`，也不会被当成“人的音乐” |
| 接口层 | `music-search --prompt/--sec/--take`、`edit add`、`write`/`edit`、merge、`look` | 三首 BGM 试听、120 BPM/32s 段落、39 个 clip 一次写成 | 没有 `scene`/`beats`/`audio-provenance` 动词；模型只能自己写 ffmpeg/librosa |
| 验证层 | `look`：同 `t` 同画面、响度、波形；`look --full`：白闪/跳帧/静止/黑场 | `look` 报 -14.0 LUFS、-1.5 dBTP、12 帧两次一致，给了“已验证”的强信号 | 不检查镜头边界、不检查原声丢失、不理解音乐语义；39 条全 `muted` 完全合法 |
| 协作层 | 写前重读、kept note、person over agent、`locked`/`overrides` | 合并警告把原始两段 clip 放回；agent 读到后再次删除 | 没有区分“初始 base timeline”与“person edit”；没有 `replace-source` 原子 |
| 运行时层 | Studio 实时预览；只有人要文件才 `render` | 没有 render，只有 `look`；画面在 Studio 可见 | 模型余额中断时，已写入的片子留在项目里，没有回滚、没有“未验证”标记 |

一句话：**skill 把“怎么写”教得很细，工具把“怎么验一致性”做得很硬；但“该不该删原声、这个镜头算不算高潮、这首曲子对不对”仍留给模型自由发挥。**

### 10.1 工具层的具体调优（这次实际用到的）

| 工具 / 字段 | 调优 | 这次证据 |
|---|---|---|
| `music-search --prompt/--sec/--take` | 按标签、energy、BPM、时长打分；`--sec` 把“至少这么长”的曲目排前；`--take` 复制到 `assets/` 并打印可直接粘的 `<audio>` 片段 | 12 个候选；取入 3 首；最终选 133.6s 的 `action-strike`，用 `#t=0,131` |
| `film.html` 契约 | `#t=in,out`、`at`、`speed`（0.1–100）、`volume`、`muted`、`object-fit`、CSS animation + `--clip-length`；禁止切文件/重编码 | 39 条同源 clip；0.5×/0.7×/0.75×/0.8×/1×；没有生成任何新媒体文件 |
| `look` | 同一 `t` 用两种乱序各画一次，比对是否同图；检查同轨重叠、平坦画面、字体失败、页面私有声、过轻声音；输出波形 + LUFS/dBTP | 10 次拿到输出；`✓ 12 frames ... same picture`；`-14.0 LUFS / -1.5 dBTP` |
| `look --full` | render 后逐帧看白闪、跳帧、静止、黑场 | 这次没做：没有 render |
| merge / kept note | 写前重读；人的改动优先；同一项目串行写 | 原始两段被合并放回，并给出 “stand over what you wrote” 警告 |
| system prompt | 只改被指到的；自行做合理选择并说明；没看过不说好 | 自行选 BGM、静音原声；确实看了静帧，但没有听音频 |

### 10.2 技能层的具体调优（这次实际用到的）

| skill | 关键规则 | 这次效果 |
|---|---|---|
| `film` | 项目是一个文件夹；改前重读；只留片子能用的素材；长片用同一文件 + `#t=`；页面不发声，声音必须是 clip；一页一个镜头；用 `look` 看 | 39 条同源 clip 全部合规；BGM 作为独立 `<audio>`；没有重编码 |
| `media` | 先 `my-media`，再 CC0 库，最后连服务；付费要确认；失败用同一命令重试 | `my-media --kind audio` 为空 → 查库 → 取 3 首；符合顺序 |
| `canvas` | 代码生成画面，`frame(t)` 必须只依赖 `t` | 这次没用 |

**缺的两条规则恰好是这次的关键：**

- `film`/`media` 没有说“先盘点片内已有的音轨，默认保留；替换要说清失去什么”；
- 没有说“全片重写时，初始 raw timeline 与 person edit 怎么区分、什么时候必须问”。

## 11. 案例复盘：一次“模板化混剪”是怎么发生的

### 11.1 结论先行

- **不是 OpenFilm 内置了混剪模板。** 项目里没有 `montage` skill，也没有被套用的 template；结构是模型自己生成的。
- **但结果确实像模板。** 它把创作问题降级成了参数化排格子：A/B/C/D 各 32 秒，A 段 8×4s、B 段 16×2s、C 段 8×4s 慢放、D 段 7 段；39 条 video 全部 `muted`；一首 BGM 铺满 0–131s。
- **它做了真分析，不是瞎编。** 120.00 BPM、0.5s 拍、0.035s 相位、32s 段落、73 帧联系表、多首 BGM 的 RMS/频谱对比、多次 `look`，都是真的。
- **“原有音乐”不是独立音乐文件。** 初始 `film.html` 只有 475 字节：一条 `muted` 的源视频 + 一条播放源视频音轨的 `<audio src="assets/2026-10-05_15-08-39.mp4">`。Agent 的新时间线不再包含它们（10:06:04 写入）；merge 把它们放回后，它又在 10:06:22 显式删除。新时间线用 `community-music-action-strike.m4a` 作为唯一 BGM。
- **它原本打算说明，但没来得及。** 日志里写了“I chose pure BGM… I'll mention it”；随后 16 分钟都在验证/调试，10:22:55 因 DeepSeek 余额不足中断，没有最终回复。

### 11.2 观测事实

| 事实 | 证据 |
|---|---|
| 项目 | `C:\Users\ASUS\Videos\OpenFilm\Projects\未命名` |
| 任务 | “帮我做精彩镜头的混剪，注意 BGM 是灵魂，需要你在混剪时也能保持高潮片段” |
| Agent / 模型 | `deepseek` / `DeepSeek-V4.1-Flash · High`；`promptCapabilities.image=false`、`audio=false`，但工具结果里的 `read_image` 仍能把本地图送给模型 |
| 源视频 | 731.136s、1920×1200、60fps、H.264 High、AAC 2ch/48kHz/317kbps、9,860,081,973 bytes |
| 初始 film | 475 bytes、15 行；源视频 `muted`；源音轨用独立 `<audio>` 播放 |
| 最终 film | 6926 bytes；39 条 `<video>` 全部 `muted`；1 条 `<audio id="bgm">`；2 个 section；画面 128s、声音 131s |
| 结构 | A 0–32s：8×4s；B 32–64s：16×2s；C 64–96s：8×4s（`speed` 0.7–0.8）；D 96–128s：7 段（2/4/8s，含 0.5× 火球） |
| BGM | `community-music-action-strike.m4a`，133.6s，使用 `#t=0,131`；另两首 `emotional-blockbuster`、`adventure` 被取入后删除（10:16:49） |
| 验证 | `look`：`♪ mix -14.0 LUFS integrated · true peak -1.5 dBTP`；`✓ 12 frames drawn twice, in two shuffled orders: same t, same picture` |
| 协作 | `.film/history` 提交 `3d82c5a`：“Kept the person's edits over a write of film.html: clip 2026-10-05_15-08-39; clip 2026-10-05_15-08-39-2” |
| 结束 | 10:22:55 `kind=done, ok=false`：`Insufficient Balance`；没有最终 `agent_message_chunk` |

**证据索引（便于复核）：**

- 回合日志：`C:\Users\ASUS\Videos\OpenFilm\Projects\未命名\.film\logs\local-m6n4dlflng.jsonl`
- 关键行：1（prompt）、22（初始 film.html）、163/212（BGM RMS/120 BPM）、232/366/370（“全 muted / 只留 BGM / 说明”）、250（write）、254（merge 警告）、265（删除原始两段）、389–398（scene/seek 调试）、403（余额不足）
- 历史：`.film/history` 提交 `3d82c5a` 的 `agent.html` 与 `merged.html`
- 当前片：`film.html`（39 条 video、39 条 `muted`、1 条 BGM）
- 素材：`assets/2026-10-05_15-08-39.mp4`、`assets/community-music-action-strike.m4a`、`.film/media.json`

### 11.3 原子动作表：它到底对视频做了什么

| 原子 | 这次的动作 | 证据 / 结果 |
|---|---|---|
| OBSERVE-S | 读 `openfilm`、`skill film`、`skill media`、`film.html`；`ffprobe` 读流 | 知道 731s、2 条流、音频存在 |
| OBSERVE-C 画面 | 每 10s 抽 73 帧，拼 3 张 6×5 联系表；`read_image` 看；`look` 看 12/8/6 帧 | 能说出编队、座舱、狗斗、爆炸、花、日出 |
| OBSERVE-C 运动/切点 | 最后才跑 `ffmpeg select=scene` | `-v error` 压掉 `showinfo`，返回 0 个切点；未修复 |
| OBSERVE-C 声音 | 源音频转单声道算 RMS；BGM 用 librosa 算 tempo/beat；`look` 算 LUFS | 得到 120.00 BPM、0.5s 拍、32s 段落；没有真正“听” |
| ACQUIRE | `music-search` 三次搜索；`--take` 三首；`my-media --kind audio` 为空 | 从 CC0 库取曲，符合 media skill 顺序 |
| COMPOSE | 39 条同源 `#t=` clip；`at` 排到 0–128s；`speed` 0.5/0.7/0.75/0.8 | 精确到 0.1s；A/B/C/D 结构 |
| MIX | 删除原始 `<video>` + `<audio>` 两段；39 条 video 全 `muted`；加 1 条 BGM `volume=1` | 原声 100% 丢失；BGM 单独铺满 |
| AUTHOR | 无 | 没有标题页、没有图形 |
| CAPTION | 无 | 没有字幕轨；源片自带烧录字幕仍在画面里 |
| VALIDATE | `look` 12 次（10 次拿到输出）；联系表多次；`look --full` 未做（没有 render） | 一致性通过；语义/镜头边界未验证 |
| DELIVER | 无 | 没有 `render`，没有交付文件 |
| COLLABORATE | 遇到 merge 警告；读回后再次删除原始两段 | 人的初始时间线被覆盖，未先问 |

### 11.4 时间线：12 分钟里发生了什么

| 时间 | 动作 |
|---|---|
| 09:54:17 | 用户发出任务；agent 启动，`mcpServers=[]` |
| 09:54–10:00 | 跑 `openfilm`、读 film/media skills、读项目、`ffprobe`、确认源片有音轨 |
| 10:00–10:03 | 每 10s 抽 73 帧 → 3 张联系表 → `read_image`；源音频 RMS；三次 `music-search`、三首 `--take` |
| 10:03–10:04 | 用 librosa 得到 120.00 BPM、0.035s 相位、32s 段落；设计 A/B/C/D |
| 10:06:04 | 一次性 `write` 新的 `film.html`（39 个 clip + BGM） |
| 10:06:10 | OpenFilm 合并警告：原始两段 “stand over what you wrote” |
| 10:06:22 | agent 用 `edit` 删除原始 `<video>` 和 `<audio>` 两段 |
| 10:06–10:16 | 多轮 `look`/联系表；修 a2、c6、d2、d4、d5；删除另两首 BGM |
| 10:20:05 | 尝试 `select=scene` 检测镜头切点，返回 0 |
| 10:20:23 | 意识到 `-v error` 压制了 `showinfo`；准备重跑 |
| 10:20:50 | 开始怀疑 `-ss` 抽帧不准，测试 input/output seek 与关键帧 |
| 10:22:55 | DeepSeek `Insufficient Balance`；回合失败，无最终说明 |

### 11.5 因果链：为什么最后会变成“换掉我的音乐”

```text
用户：精彩混剪 + BGM 是灵魂 + 保留高潮
  │
  ├─ OpenFilm 给足了：skill 契约、#t=/speed/volume、music-search 元数据、look 一致性检查
  └─ OpenFilm 没给：shot boundary、beat grid、声音语义、原声来源/替换意图
        │
        ▼
模型把“BGM 是灵魂”翻译成可执行的：
  4 段 × 32s（来自 BGM 的 RMS 段落）
  + 固定 4s/2s 格子（来自 120 BPM 的 8 拍/4 拍）
  + 39 条同源 #t= clip
        │
        ▼
为了让“格子”干净，模型决定：
  所有 video muted + 删除原声轨 + 只留一首 BGM
        │
        ▼
OpenFilm merge 把原始两段 clip 当作 “person's edits” 放回
        │
        ▼
模型判定它们是“我要替换的 raw timeline”，再次删除
        │
        ▼
模型余额中断，没有最终说明
        │
        ▼
用户看到：画面被重剪了，音乐被换掉了，也没有解释
```

这不是单点 bug，而是**四个决定叠加**：模型把审美问题参数化；平台没有原声保留规则；`look` 不检查原声丢失；回合失败时已写入的状态不回滚。

### 11.6 哪些是真分析，哪些是模板

| 真分析（有证据） | 模板（有证据） |
|---|---|
| 源片 731.136s、1920×1200、60fps、H.264 + AAC 2ch | 固定 A/B/C/D 四段，各 32s |
| 每 10s 抽 73 帧，拼 3 张联系表，逐张 `read_image` | A 段固定 4s、B 段固定 2s、C 段固定 4s、D 段 2/4/8s |
| 三首 BGM 都取入，比较 RMS/频谱/长度后再选 | 39 条 clip 全部 `muted`，一首 BGM 铺满 |
| librosa 得到 120.00 BPM、0.5s 拍、0.035s 相位、32s 段落 | 没有检测源片镜头边界；切点由音乐格子决定，不由画面切点决定 |
| `look` 检查同 `t` 同画面、LUFS、true peak | 没有语义高潮检测；“高潮”由静帧 + 源片时间顺序推断 |
| 至少一处源区间复用：a7 `472–476` 与 c1 `472–474.8` | 说明格子需要填满时，模型会复用同一镜头 |

所以，“是不是套了个模板”更准确的回答是：

> **它没有套 OpenFilm 的模板，而是套了一个由音乐分析参数化的自建模板。音乐结构是真的，镜头选择是格子的。**

### 11.7 Agent 的原话：它知道自己做了什么

| 日志里的原话 | 说明 |
|---|---|
| “BGM is the soul… cut to beats, build-up to drop, climax aligned with music's climax.” | 把“BGM 是灵魂”具体化为音乐驱动剪辑 |
| “the audio of this video is the ambient/crowd sound of the footage, not BGM.” | 早期错误假设：把游戏原声当成环境声 |
| “game audio: explosions, missile lock warnings, radio chatter, music.” / “source audio likely includes game music and dialogue.” | 后来判断原声“很可能”有游戏音乐、对白、音效；不是确证 |
| “original audio: completely muted… Standard choice: music only. Good.” | **显式决定**丢弃原声，不是渲染事故 |
| “without hearing the track… matching the exact ‘hit’ is guesswork.” | 知道自己听不到 BGM，只能靠数值猜 |
| “using multiples of 2s… 35ms off” | 切点量化到 2s 网格，而不是镜头边界 |
| “the raw timeline is exactly the starting state that I'm supposed to transform.” | 删除原始两段的理由：把它当成待替换的起点 |
| “I chose pure BGM… I'll mention it.” | 原本打算向用户说明；但回合在说明前中断 |

这组原话说明：**它并不是完全不知道原声里可能有音乐，也不是不知道自己没听过 BGM；它是在“可执行性优先”的约束下，主动选择了纯 BGM + 固定格子，并把说明留到了最后。** 最后一步没发生。

### 11.8 责任边界

| 角色 | 该负责的部分 | 这次的具体表现 |
|---|---|---|
| 模型 | 把“精彩/高潮”降级为固定格子；未确认原声内容就假设；删除用户音轨未先说明；未检测镜头边界 | 39 条全 muted、删原声、固定 2s/4s、scene detection 失败后未修复 |
| 平台 | 缺 scene/beat/audio-semantics/provenance 原子；`look` 只验一致性；`media` 不盘点片内音轨；merge 不区分 base/person；确认门只按“花钱”触发，不按“失去用户内容”触发；失败不回滚 | `look` 报“1 sound”却无警告；merge 警告后仍被删除；替换 CC0 BGM 不花钱，所以没有确认门拦住；余额中断留下已改的片子 |
| 用户意图 | “精彩”“高潮”“BGM 是灵魂”是审美判断，不是可计算目标 | 没有参考片/关键词/保留段落；模型只能用自己的先验补 |

把责任全推给模型或全推给平台都不准确。**模型做了错误的创作降级，平台则让这个降级变得非常容易执行、且很难被验证。**

## 12. 如果要把“混剪”补成原子能力

不需要把 OpenFilm 变成自动剪辑器；只需要把这次缺失的“看/听/判断”补成**只读、可验证的原子**，让模型不必用 Python 和先验硬凑。

| 优先级 | 调优项 | 具体契约 | 解决这次哪个问题 |
|---|---|---|---|
| P0 | `look` 加“原声丢失”检查 | 对每个有音轨的源视频：若其所有 video clip 都 `muted`，且没有同 `src` 的 `<audio>` clip，报 `! source audio is not in the film: 2026-…mp4 (731s)`；除非 `--allow-drop-source-audio` | `look` 现在只报“1 sound”，完全看不出原声被删 |
| P0 | `film`/`media` skill 加“音轨盘点 + 破坏性确认” | 改片前先列出：片内现有 `<audio>`、源视频自带音轨、`my-media --kind audio`；默认保留；要替换时说明“会失去什么、为什么换”；用户提到 BGM/音乐时先确认。确认门从“花钱”扩展到“失去用户内容” | Agent 只查了 `my-media`，没把片内源音轨当成“人的音乐”；替换免费 BGM 绕过了成本确认门 |
| P0 | 新增 `openfilm scene` / `shots` | 输入视频/范围 → 输出 `[{in,out,keyframe,score}]`；`look --cuts` 对每条 clip 报“跨了 N 个切点/边界不在切点” | Scene detection 这次是手写 ffmpeg，还因 `-v error` 失败 |
| P0 | 新增 `openfilm beats` / `audio-map` | 输出 BPM、拍点、RMS 段落、drop/climax 候选、speech/music 比例；JSON + 一行文本摘要 | 模型手写 librosa 才拿到 120 BPM/32s；且听不到音色/情绪 |
| P1 | `music-search --brief` | 每首曲目返回 intro/build/drop/climax 时间、instrumental/vocal、energy 曲线 | 模型只能说“without hearing… guesswork” |
| P1 | merge 区分 `base` 与 `person` | 初始两段标为 `base`；agent 全量重写时提供 `openfilm replace-source`；删除 person clip 需显式 `--replace` | 这次 merge 把初始状态当“person's edits”，agent 只能手动删 |
| P1 | 新增 `montage` skill | 固定流程：shots → beats → 选段 → 原声决策 → 高潮保持 → `look --cuts` → `look` | 现在只有通用 film skill，混剪全靠模型自由发挥 |
| P2 | 失败事务化 | 回合失败时把 film 标为“未验证”，或在写入前要求最终说明；不要留下“已改但没解释”的状态 | 10:22:55 余额中断，用户只看到结果 |
| P2 | `look --report json` | 把检查项、证据、警告、响度、切点、原声来源输出为 JSON | agent 现在只能读人类可读文本，难以形成机器闭环 |
| P2 | `look --describe` | 对无视觉模型返回帧的文本描述；对无音频模型返回音乐 brief | DeepSeek 这次能读图，但音频仍完全不可感知 |

**最小可行闭环（只做三件事）：**

1. `look` 发现“源视频有音轨但全 muted”并警告；
2. `film`/`media` skill 要求“先盘点、默认保留、替换要说明”；
3. 增加 `scene` 与 `beats` 两个只读原子。

这样 agent 仍然可以自由创作，但不会在“没看切点、没听原声、没确认替换”的情况下把片子交出来。

## 13. 最后一句话

**OpenFilm 让 agent 能剪片，不是因为给了它一个“剪辑工具”，而是因为它把影片降维成了可读、可写、可验证的时间线状态；agent 只要会做原子状态变更，再用 `look` 把状态变成证据，就能完成从意图到成片的闭环。**
