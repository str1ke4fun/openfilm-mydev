# OpenFilm 路线图与技术栈

> 日期：2026-11-20
> 交叉对象：
> - 目标形态：`F:\yudao\jianying-demo\OpenFilm-用户旅程与Agent旅程-单页原型.html`（下称“原型”），J1–J12 旅程、人类 48 + Agent 48 原子、RULES、Q1–Q23、API 建议
> - 现状：本仓库代码（`packages/openfilm`）
> - 诊断：`docs/openfilm-agent-ooda-r.zh-CN.html`（两层诊断：工具粒度 / 决策引导）、`docs/openfilm-capability-boundary-analysis.zh-CN.md`、`docs/design/clip-perception.zh-CN.md`（R-503）
>
> 状态标记：**有** = 代码里已有且 Agent 能用；**半** = 有但粒度不够或只有 Studio 能用；**缺** = 没有；**引导** = 只能靠提示词/skill 约束。标“待核”的是没逐行验证的判断。

## 0. 结论

1. 原型的人类泳道大部分已经落地：版本、回收站、代理、重链、FCPXML/NLE、续渲、调色、画布、人改优先的合并都在代码里。差距集中在 **Agent 泳道**。
2. Agent 泳道的差距可以归成两类，和 OODA-R 的两层诊断一致：
   - **工具层**：Agent 观察只能“整块看”（整文件 ASR、每个声音一个峰值、没有镜头/节拍/声音分段），行动只能“整块改”（`edit add` 只追加，其余靠手写 film.html）。Studio 内部已经有 `applyOps`，只是没开放给 Agent。
   - **引导层**：skill 里“删片段”“不留空轨”“裁剪”这类规则说的是块级动作，没有告诉模型何时该细看、何时该留备用、何时该问人。
3. 所以优先级是：**先把已有的内部能力开放成稳定 CLI 契约（便宜、收益大），再补观察粒度，再建计划与确认门，最后做理解增强**。原型里的 `project.snapshot --json`、`look --json`、`timeline.apply(ops[])` 三个“建议 EVENT”就是第一批要做的事，原型 Q17 也已把它们标为 P0。

## 1. 原型 × 现状：Agent 8 域逐项对照

下表按原型 J12 的 Agent 域排列。“证据”列给出代码位置或原因。

### 1.1 AOBS 盘点

| 原子 | 原型要求 | 状态 | 证据 / 差距 |
| --- | --- | --- | --- |
| OBS.FILM | 读 film.html | 有 | Agent 用文件工具直接读 |
| OBS.SNAP | 一次拿全项目状态 | 缺 | 没有 `project.snapshot --json`；Agent 要自己拼 film.html + assets + markers |
| OBS.ASSET | 素材清单 | 半 | 只有目录；没有 R-503 的 manifest / role |
| OBS.CAP | 字幕状态 | 有 | 同名 VTT，`studio/server/captions.mjs` |
| OBS.VER | 版本 | 有 | `studio/server/auto-versions.mjs`：Agent 回合开始前存 `agent` 版本 |
| OBS.LOCK | locked 与人的修改 | 有 | locked 轨在契约里；`studio/server/person-edits.mjs` 做三方合并，人改的值保留，并通知 Agent |

### 1.2 APER 感知

| 原子 | 原型要求 | 状态 | 证据 / 差距 |
| --- | --- | --- | --- |
| PER.PROBE | 技术探测 | 有 | `look.mjs` 内 ffprobe |
| PER.ASR | 词级转写 | 半 | `get asr` 只能整文件；不能按区间转 |
| PER.SHEET | 联系表 | 有 | `look` |
| PER.AUDIO | BPM / beat / 人声区间 / LUFS | 半 | 文本里每个声音只有一个峰值 dB，加整片 LUFS / true peak；没有 beats、人声/音乐分段 |
| PER.LIGHT | 亮度 / 黑场 / 冻结 | 半 | `look --full` 逐帧查白闪、跳帧、静止、黑场（`look.mjs:408`），但只有人类文本，没有结构化区间 |
| PER.INDEX | 视觉/声音索引 | 缺 | 原型 J8 的 `visualIndex` / `audioIndex` 没有实现；`clip-tools` 的 scene 检测被 `-v error` 压掉 showinfo |

### 1.3 AACQ 获取

| 原子 | 状态 | 证据 / 差距 |
| --- | --- | --- |
| ACQ.MINE / LIB / SEARCH | 有 | `get my-media`、music/sfx/sticker 免费库 |
| ACQ.IMAGE / VOICE | 有 | `get image`、`get tts`（带词级 VTT） |
| ACQ.VIDEO | 有 | `studio/server/get.mjs:537–540`：要 Studio 确认，拒绝/超时不做，`--yes` 才跳过 |

这一域和原型一致，路线图里不安排新工作，只保留回归测试。

### 1.4 APLN 计划

| 原子 | 原型要求 | 状态 | 证据 / 差距 |
| --- | --- | --- | --- |
| PLN.BRIEF | 复述 goal/duration/ratio/preserve… | 引导 | 只能靠 SYSTEM_PROMPT |
| PLN.KEEP | 结构化 `preserve[]` | 缺 | 没有文件或命令承载“必须保留”的清单 |
| PLN.DIFF | 破坏性 diff：removed/replaced/muted/kept | 缺 | 写入前没人能看到“会失去什么” |
| PLN.PLAN | 计划卡，确认后写 | 缺 | 没有 `plan` / `plan.approve` 事件 |
| PLN.ASK | 只问 1–3 个阻塞问题 | 引导 | SYSTEM_PROMPT:14 偏向“自己做合理选择”，没说何时必须问 |
| PLN.GATE | 首版与破坏性变更必须确认 | 半 | 只有付费视频有门（ACQ.VIDEO）；删镜、静音源声、换 BGM 没有门 |

### 1.5 AEDIT 编排

| 原子 | 原型要求 | 状态 | 证据 / 差距 |
| --- | --- | --- | --- |
| EDIT.ADD | 追加 | 有 | `plugins/edit/add.mjs`，追加到同类最后一轨末尾；不幂等 |
| EDIT.TRIM / MOVE / SPEED | 精确改 at / `#t=` / speed | 半 | Agent 只能手写 film.html，手算时间 |
| EDIT.OPS | 批量原子 ops | 半 | `studio/server/ops.mjs:102 applyOps` 已支持 set/move/insert/remove/split/props/track/reorder/captions/keyframes 等，`edit add` 内部也在用；没有 CLI 入口，契约 §7 写明“不是给 agent 的稳定 API” |
| EDIT.TXN | opId 幂等、单事务 undo | 半 | `editProjectFilm(root, baseRev, ops)` 有 baseRev 和原子写；没有 opId，回合级撤销靠 auto-versions |

原型没有、但两层诊断认为必须补的编排原子：**SPLIT**（按时刻切）、**REMOVE --ripple**（删并合拢）、**DETACH**（分离原声成 `<audio>`）、**STASH**（放入备用区，不删）、**SNAP**（吸附到镜头/节拍/停顿）。

### 1.6 AAUTH 画面

| 原子 | 状态 | 证据 |
| --- | --- | --- |
| AUTH.FRAME / PAGE / DET | 有 | `frame(t)` 契约；`look` 检查确定性 |
| AUTH.MOTION | 有 | `src/clip-motion.mjs` |
| AUTH.OVER | 有 | `src/overrides.mjs` |
| AUTH.CANVAS | 有 | `plugins/canvas`、`canvas apply` 全成或全不成 |

这一域也和原型一致，不安排新工作。

### 1.7 AFIN 收尾

| 原子 | 原型要求 | 状态 | 证据 / 差距 |
| --- | --- | --- | --- |
| FIN.COLOR / BAL / LUT | input / balance / match / filter | 有 | `plugins/color` |
| FIN.VOL | clip 音量、静音 | 有 | `volume` / `muted`，加 clip 首尾淡入淡出 |
| FIN.DUCK | duck / 按节拍 | 缺 | 一个 clip 只能有一个音量，不能“这一段压低 12 dB”；`src/sound-engine.mjs` 的 clip 效果链是空的（文件头注释写着 “its chain, empty today”） |
| FIN.VTT | 词级 VTT，跟随 speed | 有 | captions / transcripts |

### 1.8 AVAL 验证

| 原子 | 原型要求 | 状态 | 证据 / 差距 |
| --- | --- | --- | --- |
| VAL.LOOK / FULL / LOUD | 抽帧、全片、响度 | 有 | `src/look.mjs`、`src/loudness.mjs` |
| VAL.LOOK `--json` | ok / warnings / clips / mix / quality | 缺 | 核心 `openfilm look` 只出人类文本；`--json` 只在插件 look 约定里（`src/plugin-look.mjs:6`） |
| VAL.RENDER | 范围试片、10 秒块续渲 | 有 | `src/render-ranges.mjs`、`src/render-resume.mjs` |
| VAL.MAN | 交付清单：路径、规格、来源/授权、未做项 | 缺 | render 和导出都不写交付 manifest |
| VAL.COLLAB | 人优先 | 有，且比原型强 | 原型 J5 写“单写者，Agent 排队”；代码是三方合并，人改的值保留，Agent 在下一条命令里被告知 |

### 1.9 人类泳道：只记差异

人类 8 域大多已有对应实现：`projects.mjs`、`trash.mjs` / `recycle-bin.mjs`、`proxies.mjs`、`media-reconnect.mjs`、`asset-library.mjs`、`fcpxml.mjs` / `nle.mjs`、`exports.mjs`、`canvas*.mjs`、`markers.mjs`、`saved.mjs`、`plugins/screening`。和路线图有关的差异只有三处：

1. **人能做、Agent 不能做**：Studio 时间线能切、移、删、改速，靠的是 `applyOps`；Agent 没有同等入口。这是 1.5 节的同一个问题。
2. **人的资产 Agent 看不到**：Saved（`saved.mjs`）没有 Agent CLI；`library-search.mjs:6` 不让 Agent 搜模板；markers 只是时间点 `{id,t,clip?,name?,color}`，不能标区间。
3. **放映批注**（J5，`annotation {t, region, clipId, text}`）：`plugins/screening` 已有，批注能否以结构化形式交给 Agent，待核。

## 2. 差距归到两层

把第 1 节的“缺”和“半”去重后，归到 OODA-R 的两层。每一条都写成“现在只能整块 X，需要能按段 X”。

### 2.1 工具层：观察粒度

| 编号 | 现在 | 需要 | 对应原型原子 |
| --- | --- | --- | --- |
| O1 | `look` 文本里每个声音一个峰值 | 按区间给文字事实：每段是人声、音乐、环境声还是静音，响度多少 | PER.AUDIO |
| O2 | `get asr` 整文件转写 | `get asr --src f --range a-b`，结果带源时间 | PER.ASR |
| O3 | 没有镜头边界 | `shots`：切点、关键帧、黑场/静止区间 | PER.INDEX / LIGHT |
| O4 | 只有 BPM 估计 | `beats`：拍点、小节、段落、能量曲线 | PER.AUDIO |
| O5 | 只有人类文本 | `look --json`、`project.snapshot --json` | OBS.SNAP / VAL.LOOK |
| O6 | 只有目录 | manifest + role（R-503） | OBS.ASSET |
| O7 | markers 只能标点，Saved/模板对 Agent 关闭 | 区间标记、Saved 只读 CLI、模板只读 | — |

### 2.2 工具层：行动粒度

| 编号 | 现在 | 需要 | 对应原型原子 |
| --- | --- | --- | --- |
| A1 | `edit add` 只追加 | `edit split / trim / move / remove / insert / speed / detach`，按 clip id 和源时间操作 | EDIT.TRIM / MOVE / SPEED |
| A2 | 手写 film.html，手算后续 clip 的 at | `--ripple`：删或改长度时后面的 clip 自动合拢 | EDIT.OPS |
| A3 | 切点靠估 | `--snap shot|beat|pause`：吸附到 O3/O4/O1 的边界 | — |
| A4 | 不用就只能删 | 备用区：`edit stash / unstash`，存在 hidden 轨或 `.film/bin.json` | — |
| A5 | 多步修改各写一次 | `edit apply ops.json`：opId 幂等、baseRev 冲突检测、全成或全不成 | EDIT.OPS / TXN |
| A6 | 一个 clip 一个音量 | 区间音量 / duck：在 clip 上写音量包络 | FIN.DUCK |

### 2.3 引导层

| 编号 | 现在的原文 | 问题 | 改成 |
| --- | --- | --- | --- |
| G1 | film SKILL:13 “删片段” | 只给了整块删除 | 先列可用段，再决定切、删、备用 |
| G2 | film SKILL:43 “不留空轨” | 和“备用区”冲突 | hidden 的备用轨不算空轨 |
| G3 | film SKILL:57 裁剪 | 没说按什么边界裁 | 优先吸附到镜头、节拍、停顿 |
| G4 | film SKILL:90 “Each look is a turn” | 让模型少看 | 结构修改后必须看改动区间；文字事实不算一次 look |
| G5 | SYSTEM_PROMPT:13 “只改被要求的” | 对，但没说怎么保留 | 写入前列 preserve 与破坏性 diff |
| G6 | SYSTEM_PROMPT:14 “合理选择” | 和“问人”没有边界 | 首版、删原声、换 BGM、付费必须问；其余按默认 |
| G7 | media SKILL 只讲获取 | 没讲拿到素材后怎么看 | 加“盘点 → 分段 → 选段”流程 |

## 3. 路线图

### 3.1 排序依据

1. **先做便宜且能马上减少错误的事**：引导文本和 JSON 契约不需要新依赖。
2. **行动粒度排在观察粒度之前**：Agent 看得再细，如果改的时候只能整份重写，细节也落不到 film.html 里。而且行动层大部分是把现成的 `applyOps` 开放出来，成本最低。两条线可以并行，观察层的 `look --json` 放进第一批。
3. **门排在工具之后**：破坏性 diff 需要 ops 才能算出来，没有 ops 就只能比较整份文本。
4. **理解增强最后**：描述服务、主角识别这些依赖云服务或较重的模型，成本和隐私要先定。

工作量用 S / M / L 表示：S 约几天，M 约一到两周，L 超过两周，都只是量级估计。

### 3.2 总览

| 里程碑 | 主题 | 内容 | 工作量 | 依赖 |
| --- | --- | --- | --- | --- |
| M0 | 契约与引导 | G1–G7 文本修改；`look --json` 首版；`project snapshot --json` | S | 无 |
| M1 | 行动粒度 | A1、A2、A4、A5：`openfilm edit` 子命令和 `edit apply` | M | M0 的 JSON 约定 |
| M2 | 观察粒度 | O1、O2、O3、O4：audio-map、区间 ASR、shots、beats；A3 吸附 | M–L | M0；A3 依赖 M1 |
| M3 | 计划与确认门 | O6 manifest + role；plan / preserve / 破坏性 diff；区间 markers、Saved / 模板只读 | M | M1 的 ops；M2 可选 |
| M4 | 声音收尾 | A6 区间音量 / duck；平台响度预设 | M | M1、M2 的 audio-map |
| M5 | 理解与交付 | 描述服务、主角/人物、`look --story`、coverage、交付 manifest | L | M2、M3 |
| M6 | 合规与外部 | AI 生成声明、来源/授权检查、Resolve XML、云项目 | L | M3、M5 |

### 3.3 M0：契约与引导（P0）

**目标**：不加新依赖，先让 Agent 拿到机器可读的状态，并让 skill 不再把它推向块级决策。

| 项 | 做什么 | 技术 | 落点 |
| --- | --- | --- | --- |
| M0-1 引导修改 | 按 2.3 节改 G1–G7 | Markdown | `manual/film/SKILL.md`、`SYSTEM_PROMPT.md`、media SKILL |
| M0-2 `look --json` | 输出 `{ ok, duration, clips[], mix:{lufs,dbtp}, warnings[{code,clip?,t?,message}], files[] }` | 复用 `look.mjs` 已算出的数据；和 `plugin-look.mjs` 的 `--json` 用同一外形 | `src/look.mjs`、`bin/openfilm.mjs` |
| M0-3 警告码 | 首批：`overlap`、`out-of-range`、`missing-media`、`source-audio-dropped`、`music-not-analyzed` | 规则判断，R-503 §6 不变量 4、5 | `src/look.mjs`、`src/problems.mjs` |
| M0-4 项目快照 | `openfilm snapshot --json`：tracks、clips（含源区间、音量、静音）、assets、captions、markers、versions、locked、待告知的人改 | `film-doc.mjs` 解析 + `markers.mjs` + `auto-versions` + `person-edits` | 新命令，或 `openfilm look --snapshot` |
| M0-5 JSON 契约文档 | 字段、版本号、兼容规则 | JSON Schema（draft 2020-12），测试里校验 | `docs/` + `*.test.mjs` |

**验收**

- `look --json` 的每个字段在人类文本里都有对应，测试比对两者。
- 一个 clip 重叠、一个缺素材、一个视频全静音且无同源 `<audio>` 的 fixture，分别报出对应警告码。
- 在 R-503 §8 的 731 秒案例上重跑，Agent 不再把有用原声整块静音（人工判读）。

### 3.4 M1：行动粒度（P0）

**目标**：Agent 能按段改时间线，不手算、不整份重写。

| 项 | 做什么 | 技术 | 落点 |
| --- | --- | --- | --- |
| M1-1 子命令 | `openfilm edit split <clip> <t>`、`trim <clip> --in --out`、`move <clip> --at [--track]`、`remove <clip>`、`insert <file> --at --track [--src-range a-b]`、`speed <clip> <x>`、`detach <clip>` | 包装 `studio/server/ops.mjs` 的 `applyOps` 和 `film.mjs` 的 `editProjectFilm`，和 `plugins/edit/add.mjs` 同一写法 | `plugins/edit/*.mjs` |
| M1-2 `--ripple` | 删除或改长度后，同轨后面的 clip 合拢；被 locked 的轨不动 | 在 ops 之上算出一组 `move`，再一起提交 | `plugins/edit/` 内部函数 |
| M1-3 `edit apply` | 读 `ops.json`；每个 op 带 `opId`；带 `--base-rev`，不一致就拒绝 | 已有 baseRev；opId 记在 `.film/ops-log.json`，重放时跳过 | `plugins/edit/apply.mjs` |
| M1-4 备用区 | `edit stash <clip>` 移到名为 bin 的 hidden 轨；`unstash <clip> --at --track` 放回 | hidden 轨契约已有：不显示、不发声、不计时长 | `plugins/edit/` |
| M1-5 输出 | 每个命令打印改动的 clip 链接，`--json` 打印 `{rev, changed[], warnings[]}` | 和 M0-2 同一外形 | 同上 |

**验收**

- 每个子命令有单元测试：切点两侧源区间连续、淡入淡出和 motion 跟着切（`ops.mjs` 的 `splitFades` / `splitMotion` 已有）。
- 同一 `ops.json` 跑两次，film.html 不变。
- locked 轨上的 op 被拒绝，错误信息给出轨 id。
- Studio 打开时 Agent 用这些命令写，人的修改仍被 `person-edits` 保留。
- 契约 §7 改成：这些子命令是 Agent 的稳定接口，`applyOps` 仍是内部实现。

### 3.5 M2：观察粒度（P0 → P1）

**目标**：Agent 能回答“这个素材 0–731 秒里，哪些段有人说话、说了什么、哪里换镜头、音乐的拍点和段落在哪”，并且答案是文字，不需要模型自己能听或能看。

所有分析结果按媒体指纹缓存，只读，可重算：`.film/cache/analysis/<指纹>/{audio-map,shots,beats}.json`，指纹用 `src/media-fingerprint.mjs`。

| 项 | 做什么 | 技术（首选 → 备选） | 落点 |
| --- | --- | --- | --- |
| M2-1 audio-map | 把一个声音切成段：`speech` / `music` / `ambient` / `silence`，每段带起止、短期响度 | ffmpeg `silencedetect` + `ebur128` 短期响度 → Silero VAD（MIT，ONNX，约 2 MB）判人声 → 可选 YAMNet（Apache-2.0）判音乐/环境声；云端可开 Scribe `tag_audio_events`（现在是 false） | `src/audio-map.mjs` |
| M2-2 区间 ASR | `get asr --src f --range a-b`，时间戳换算回源时间 | 现有 `src/local-asr.mjs`（本地 Whisper）+ ffmpeg `-ss/-t` 截段；云端 Scribe 同样截段 | `studio/server/get.mjs`、`local-asr.mjs` |
| M2-3 shots | 切点、每段关键帧、黑场、静止区间 | 修 `clip-tools` 的 `-v error` 压掉 showinfo；或改用 ffmpeg `scdet` 滤镜读 `lavfi.scd.score`；`blackdetect`、`freezedetect` → 渐变转场多时可选 TransNetV2（ONNX，许可待核） | `src/shots.mjs`，`clip-tools.mjs` 复用 |
| M2-4 beats | BPM、拍点、小节首拍、能量曲线 | Beat This!（MIT，ONNX，跑在已打包的 onnxruntime-web 上）+ `ebur128` 短期响度作能量 | `src/beats.mjs` |
| M2-5 段落 | intro / verse / chorus / drop 候选 | All-In-One（MIT，Python + PyTorch，较重）作可选本地服务；没装时只给能量曲线上的突变点，并标 `estimated` | 可选，`local-models.mjs` 管理下载 |
| M2-6 区间文字事实 | `look a-b` 与 `look a-b --json` 列出区间内每个 clip 用到的源区间里的段、转写、切点、拍点 | 读 M2-1 到 M2-4 的缓存；没分析过的写 `not-analyzed`，不猜 | `src/look.mjs` |
| M2-7 吸附 | M1 命令加 `--snap shot|beat|pause`，在给定时刻 ±容差内找最近边界 | 读同一缓存 | `plugins/edit/` |

**输出预算**：区间事实按段合并，一行一段，默认每个 clip 最多 20 行，超出时给“还有 N 段，用更小区间再看”。这回答 R-503 开放问题 7（没有音频输入的模型怎么拿到音频信息又不撑爆上下文）。

**验收**

- 一个“前 10 秒说话、中间音乐、最后静音”的 fixture，audio-map 的边界误差在 0.3 秒内。
- 区间 ASR 的时间戳与整文件 ASR 同一句的时间差在 0.1 秒内。
- 修复后 scene 检测在 R-503 的 731 秒素材上给出非空切点。
- Beat This! 在 3 首已知 BPM 的 CC0 曲目上 BPM 误差 ≤ 1，首拍对齐误差 ≤ 50 ms。
- 没有分析结果时，`look --json` 报 `music-not-analyzed`，Agent 回复里不出现“卡点”。
- 模型（如 DeepSeek V4.1 Flash，无音频输入）在 731 秒案例里能保留至少一段有用原声，并用 `edit split` + `stash` 处理其余段。

### 3.6 M3：计划与确认门（P1）

**目标**：原型 RULES 里的“默认保留”和“破坏确认”从提示词变成机制。

| 项 | 做什么 | 技术 | 落点 |
| --- | --- | --- | --- |
| M3-1 manifest + role | R-503 的 `assets.manifest.json`：指纹、时长、音轨、role（primary / reference / example / music / sfx / graphic / discard / unknown）、来源；用户改过的 role 不被重扫覆盖 | ffprobe + `media-fingerprint.mjs` + 目录名/文件名规则；M2 缓存挂在 asset 上 | `src/manifest.mjs`，`openfilm manifest --write/--check/--json` |
| M3-2 role 检查 | reference / example 上时间线时报 `reference-used`；`edit insert` 需要 `--allow-reference` | M1 命令内检查 + `look` 警告 | `plugins/edit/`、`look.mjs` |
| M3-3 preserve | `.film/plan.json` 里的 `preserve[]`：clip id、源区间、轨；Agent 回合开始时自动填入已有音乐、源声、VO、locked 轨、人改的值 | JSON；从 snapshot 推出默认值 | `src/plan.mjs` |
| M3-4 破坏性 diff | `edit apply --dry-run` 打印 `{removed[], replaced[], muted[], shortened[], kept[]}` 和受影响时长；碰到 preserve 时退出码非 0 | 对比 apply 前后的 FilmValue，按 clip id 归类 | `plugins/edit/apply.mjs` |
| M3-5 确认门 | 首版、删除或静音 preserve 里的东西、换 BGM：Studio 打开时走和 `get video` 一样的 `ask` 事件；没有 Studio 时要求 `--yes`，并在回复里写明 | 复用 `get.mjs` 的确认路径 | `studio/server/`、`plugins/edit/` |
| M3-6 区间 markers | marker 增加可选 `end`；`openfilm markers list/add --json` | `markers.mjs` 的 `parseMarkers` 兼容旧数据 | `studio/server/markers.mjs` + CLI |
| M3-7 Saved / 模板只读 | `openfilm saved list/show --json`；去掉 `library-search.mjs:6` 对模板的限制，改成只读可搜 | `saved.mjs` | CLI |

**验收**

- 目录 `footage/ reference/ examples/` 的 fixture，manifest 初始 role 分别为 primary / reference / example。
- 一组删除了 preserve 内原声的 ops：`--dry-run` 列出它，正式执行在没确认时被拒绝。
- 只读和不碰 preserve 的小改动不触发确认（原型 Q16）。

### 3.7 M4：声音收尾（P1）

**目标**：Agent 能写“这一段音乐压低，说完再起来”，并且结果确定、可在 Studio 里看到和改。

| 项 | 做什么 | 技术 | 落点 |
| --- | --- | --- | --- |
| M4-1 音量包络契约 | clip 上的音量随时间变化，写在 film.html 里，和画面 motion keyframes 同一种写法 | 扩展 `src/clip-motion.mjs` 的关键帧到 `volume`；在混音图（`src/shared.mjs` mixGraph）里按包络乘增益 | `film-doc.mjs`、契约文档 |
| M4-2 自动 duck | `openfilm edit duck <music-clip> --under <voice-clip|track> --by -12 --attack 0.2 --release 0.5` | 读 M2-1 audio-map 的 speech 段，算出包络点写入 M4-1；不用实时 sidechain 压缩器，因为写出来的包络人能看、能改，预览和导出一致 | `plugins/edit/` |
| M4-3 效果链 | 给 `sound-engine.mjs` 的 clip 链加第一个处理器（增益包络），为以后的 EQ / 降噪留位置 | 纯 JS，逐样本，保持现有“同样输入同样输出”的约束 | `src/sound-engine.mjs`、`sound-worklet.ts`、`sound-render.mjs` |
| M4-4 响度预设 | 默认 -14 LUFS / -1 dBTP；播客 -16、电视 -23 由导出预设覆盖（原型 Q14） | `src/loudness.mjs` | `exports.mjs` |

**验收**

- 同一个 duck 设置，预览 worklet 与导出的样本逐位一致（沿用 `sound-engine.test.mjs` 的做法）。
- 人声段内 BGM 短期响度比人声低至少 10 LU。
- Studio 时间线能显示并拖动包络点（UI 工作量另计）。

### 3.8 M5：理解与交付（P2）

**目标**：长视频里 Agent 能说出“讲了什么、谁是主角、每段在故事里的作用”，交付时给出可追溯的清单。

| 项 | 做什么 | 技术（首选 → 备选） | 落点 |
| --- | --- | --- | --- |
| M5-1 镜头描述 | 每个 shot 一两句文字描述，缓存到 M2 的分析目录 | Gemini 视频理解（云端，按需、用户开启，计费前确认）→ 本地：关键帧走现有 `vision-analyzer.mjs` 的视觉 provider | `src/describe.mjs`，`get describe --src f [--range]` |
| M5-2 人物 / 主角 | 每个 shot 里出现的人脸，跨 shot 聚类成“人物 1、人物 2”，统计出镜时长 | 人脸检测用现有 vision 模型（`vision-models.mjs` 里已有）；身份向量需要另选模型，InsightFace 的预训练权重限非商用，要选许可宽松的 ArcFace / FaceNet ONNX，许可待核 | `src/subjects.mjs` |
| M5-3 `look --story` | 按时间线列出每段：源、描述、转写摘要、人物、音乐段落 | 读 M2、M5-1、M5-2 缓存，纯文本拼接 | `src/look.mjs` |
| M5-4 coverage | 每个源：看过的区间、用了的区间、从没看过的区间（R-503 §4 `observed` / `used`） | 记录 `look`、`get asr`、`describe` 访问过的源区间 | manifest 的 `coverage` |
| M5-5 交付 manifest | render 结束写 `<out>.manifest.json`：路径、规格、响度、每个素材的来源与授权、付费 receipt、未做项 | render / exports 末尾汇总 manifest + `look --json` | `src/render.mjs`、`studio/server/exports.mjs` |

**验收**

- 731 秒案例：`look --story` 能回答“哪些段落是座舱/编队/爆炸/花/日出”（R-503 §8.3）。
- 一段双人访谈素材，主角出镜时长排序和人工标注一致。
- 每个 render 产物旁都有 manifest，缺授权的素材在 `notDone` 或 `warnings` 里出现。

### 3.9 M6：合规与外部（P3）

- AI 生成内容声明（R-503 §1.1）：在 M2-2 转写里识别，标 `syntheticContentDisclosure`，走 M3-5 的确认门；不默认删除。
- 来源与授权：发布前检查 manifest 的 `rights`，不明的先问人（原型 J11 MANIFEST 分支）。
- NLE：现有 FCPXML / Premiere 之外补 Resolve（原型 Q19）。
- 云项目、团队空间（原型 Q2）：复用同一个 Project 对象，另做同步。

这一批依赖外部规则和服务，等前面稳定后再定范围。

## 4. 技术栈总表

| 能力 | 首选 | 备选 / 可选 | 运行位置 | 许可 / 成本 | 用于 |
| --- | --- | --- | --- | --- | --- |
| 探测、截段、滤镜 | ffmpeg / ffprobe（已有） | — | 本地 | LGPL/GPL 构建，沿用现状 | 全部 |
| 静音、响度 | `silencedetect`、`ebur128`、`astats` | — | 本地 | 免费 | M0、M2-1、M4 |
| 人声检测 | Silero VAD（ONNX） | Scribe `tag_audio_events` | 本地 / 云 | MIT / 按量计费 | M2-1 |
| 音频事件分类 | 能量与频谱规则 | YAMNet（ONNX 转换） | 本地 | 免费 / Apache-2.0 | M2-1 |
| 转写 | 本地 Whisper（`local-asr.mjs`，已有） | ElevenLabs Scribe（已接） | 本地 / 云 | 免费 / 按量计费 | M2-2 |
| 镜头切点 | ffmpeg `scdet`、`blackdetect`、`freezedetect` | TransNetV2（ONNX） | 本地 | 免费 / 许可待核 | M2-3 |
| 节拍 | Beat This!（ONNX） | — | 本地，onnxruntime-web（已打包） | MIT | M2-4 |
| 音乐段落 | 能量突变点 | All-In-One（Python + PyTorch） | 本地可选服务 | MIT，安装体积大 | M2-5 |
| 镜头描述 | Gemini 视频理解 | 关键帧 + 现有视觉 provider | 云 / 本地 | 按量计费，需用户开启 | M5-1 |
| 人脸与人物 | 现有 vision 模型做检测 | 许可宽松的 ArcFace / FaceNet ONNX 做聚类 | 本地 | 许可待核；避开非商用权重 | M5-2 |
| 编辑操作 | `studio/server/ops.mjs` `applyOps` + `film.mjs` `editProjectFilm`（已有） | — | 本地 Node | — | M1、M3、M4 |
| 声音处理 | `src/sound-engine.mjs`（纯 JS，预览与导出共用） | — | 本地 | — | M4 |
| 契约 | JSON Schema 2020-12，带 `version` 字段 | — | — | — | M0 起所有 `--json` |
| 测试 | `node:test`（现有 `*.test.mjs` 写法）+ 媒体 fixture | — | CI | — | 全部 |

选型原则：

1. **默认本地、离线、免费**。云服务只做可选增强，开启前说明费用和上传内容。
2. **ONNX 优先**。onnxruntime-web 已经在包里，新模型尽量走同一个运行时，不引入 Python。All-In-One 是唯一的例外，放在可选服务里。
3. **分析结果都是缓存**。按指纹失效（R-503 开放问题 9），不写进 film.html。
4. **写进 film.html 的东西必须确定**。duck 写成包络点而不是实时压缩器，就是这条原则的结果。

## 5. 原型开放问题的建议决议

只列和路线图有关的。原型给出的推荐答案基本可以采纳，下表写出采纳与否和落到哪个里程碑。

| 问题 | 原型推荐 | 建议 | 里程碑 |
| --- | --- | --- | --- |
| Q3 版本保留多久 | 最近 50 个 / 30 天 | 采纳；Agent 回合版本已由 `auto-versions.mjs` 创建，只需加清理策略 | M0 之外，单独小项 |
| Q11 时间码 | 底层秒，3 位小数，左闭右开 | 采纳；M1 所有子命令按这个解析参数 | M1 |
| Q12 overrides 与 locked 优先级 | override 永远生效，Agent 不碰 locked | 采纳；代码的三方合并已做到，原型文案要更新（见第 6 节） | — |
| Q14 响度默认值 | -14 / -1 dBTP，播客 -16，电视 -23 | 采纳 | M4-4 |
| Q15 放映批注粒度 | 先存 region + clipId | 采纳；批注加进 snapshot | M0-4 |
| Q16 审批门范围 | 破坏性与首版必须确认，其余自动 | 采纳；“破坏性”按 M3-4 的 diff 判定，不靠模型自报 | M3 |
| Q17 snapshot / look JSON | P0 | 采纳 | M0 |
| Q20 my-media 能否按画面搜 | 不能 | 短期采纳；M5-1 有了镜头描述后，可以开放“按描述搜”，仍然不按像素搜 | M5 |
| Q21 ASR / TTS 统一 VTT | 统一成同名 VTT | 采纳；区间 ASR 的结果合并进同名 VTT，而不是另起文件 | M2-2 |

## 6. 原型需要同步修改的地方

原型是目标形态，下面几处和代码或诊断不一致，迭代时建议改原型：

1. **J5 / VAL.COLLAB**：原型写“单写者，人优先，Agent 排队”。代码是 `person-edits.mjs` 的三方合并，Agent 可以同时写，人改的值保留，Agent 下一条命令里被告知。原型应改成这个模型。
2. **J8 / PER.AUDIO**：原型的 `audioIndex {asr, bpm, beats[], voiceRegions[], musicRegions[]}` 看起来像已有能力，实际只有整文件 ASR 和响度。建议在原型里标“M2 规划”。
3. **J9 / K4**：原型写“edit add 追加到末轨，或直接改 film.html”。M1 之后应改成“edit 子命令或 `edit apply`；直接改 film.html 只作兜底”。
4. **J11 / VAL.LOOK**：原型 API 表把 `look --json` 列在 `openfilm look` 的参数里，现状只有插件 look 有。M0 完成前标“规划”。
5. **J12 Agent 矩阵缺的原子**，建议补进 AEDIT 和 APER，保持“动词 + 对象 + 参数”命名：
   - `EDIT.SPLIT`、`EDIT.REMOVE`（带 ripple）、`EDIT.DETACH`、`EDIT.STASH`、`EDIT.SNAP`
   - `PER.RANGE`（按区间观察）、`PER.SHOTS`、`PER.BEATS`、`PER.AUDIOMAP`
   - `FIN.ENV`（音量包络，FIN.DUCK 建在它上面）
   每域 6 个原子的约定会被打破，可以把 AEDIT 拆成“落位”和“精修”两个域。

## 7. 迭代方式

### 7.1 每个里程碑用同一套评测收尾

建一个固定的评测集，放在仓库外的素材目录，脚本和期望结果放在仓库里：

| 案例 | 来源 | 主要检查 |
| --- | --- | --- |
| 长素材混剪 | R-503 的 731 秒案例 | 原声取舍、镜头选段、coverage |
| 口播 + BGM | 新建：5 分钟口播 + 一首 CC0 音乐 | 区间 ASR、duck、去停顿 |
| 参考片混入 | R-503 §8.2 目录结构 | role、`reference-used` |
| 卡点短片 | 3 首已知 BPM 的 CC0 曲目 + 20 个短镜头 | beats、`--snap beat` |
| 人改与 Agent 同时写 | Studio 打开，人改字幕时 Agent 改时间线 | person-edits 合并、preserve |

每个案例记录：Agent 的命令序列、film.html 的最终 diff、`look --json` 的警告、人工打分（1–5）。里程碑完成的条件是评测分数不下降，并且该里程碑针对的案例分数上升。

### 7.2 用两层诊断给新问题分类

以后每遇到一个 Agent 做错的案例，先问两个问题再决定改哪里：

1. **工具层**：它能不能以足够细的粒度看到需要的信息？能不能以足够细的粒度做出想做的改动？不能，就进第 2.1 或 2.2 节的表。
2. **引导层**：工具够用，但它没用、用错、或不知道该问人？那就改 skill 或 SYSTEM_PROMPT，进第 2.3 节的表。

两层都够但仍然做错，才算模型能力问题。

### 7.3 文档维护

- 本文是路线图的唯一来源；原型和 OODA-R 页面引用这里的里程碑编号（M0–M6）和差距编号（O1–O7、A1–A6、G1–G7）。
- 每完成一项，把第 1 节对应行的状态改成“有”，并写上代码位置。
- 新增 CLI 子命令时，同步更新 `docs/openfilm-cli-filmhtml-atomic-contract.zh-CN.md`。
