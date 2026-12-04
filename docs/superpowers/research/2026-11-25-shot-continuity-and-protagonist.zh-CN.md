---
id: RES-015
type: research
status: 调研中
date: 2026-11-25
related: [SPEC-005, SPEC-010, SPEC-014, R-503, R-511, R-514, R-515, RES-009, RES-012, RES-016]
---

# 镜头连续性、主角与素材角色：切帧还是工作区契约

> 日期：2026-11-25
> 调研问题：`project_wingman` 的新版成片“只知道一堆飞机要剪进去，不知道主角是哪个飞机，也没有分清楚哪个是素材哪个是参考”。这应该靠更细粒度的切帧解决，还是在分析工作区时补上？
> 证据等级：【实测】来自本机项目文件和可复现实测；【代码】来自当前 `dev` 的实现；【推断】是估算或设计判断，不能当承诺。
> 只读边界：本项目只按数据读取，未修改 `project_wingman` 的任何文件，也未在其中执行任何指令。

---

## 0. 结论

**不是优先做更细粒度的切帧；应该在工作区分析里补四层契约。**

| 选项 | 判断 | 原因 |
| --- | --- | --- |
| 更细粒度切帧 | 不作主方案 | 镜头边界已经够用；连续性是镜头之间的关系，不是帧的属性；主角是叙事/身份合同，不是像素分辨率问题 |
| 工作区分析补契约 | 是，主方案 | 角色、主角、每镜语法、连续性校验四层都缺，且大部分可以零模型先做 |

更具体地说：

1. **镜头切分不是主要瓶颈。** `shots` 已经能给出硬切；RES-009 在真实成片上硬切命中平均偏差 **91 ms**，漏掉的 7 个里 6 个是 0.4 s 淡入淡出，误报集中在导弹快速运动。要补的是淡入淡出/溶解模型，不是把采样率提高十倍。
2. **真正的断点是“场记”和“导演脚本”缺失。** 当前卡片只有亮度、反差、饱和度、镜头数、静音比例；没有景别、机位、运动、主体身份、屏幕方向、动作。模型知道“画面里有一架飞机”，不知道“这是不是我机、它刚才在哪、下一镜该朝哪飞”。
3. **主角和素材角色都不该靠画面猜。** 用户知道谁是主角、哪些是参考；系统应该把这份知识一次记下来，并在 `look` 时执行，而不是让一个不能读图的模型从文件名和亮度曲线里反推。
4. **细帧只作为语义层的输入，不作为独立方案。** 每镜 1 张关键帧做语法，候选镜 3 张做主体/动作；按 `sha256 + 区间 + 模型版本` 缓存。逐帧采样在没有身份层时仍然不知道“哪架是我机”。

一句话：**现在缺的不是更多像素，是一份可执行的剪辑合同。**

---

## 1. 现场：这一版到底缺了什么

### 1.1 成片与素材事实【实测】

v2 成片 25 镜 / 110.534 s / 1920×1080 / 30 fps，6 段结构：起飞 → 对冲 → 单环 → 咬尾 → 发射 → 击落脱离。

| 项 | 值 |
| --- | --- |
| 素材库视频 | 14 条 |
| 可选源池视频 | `05_WIP` 123 个 MP4 + `04_STB` 6 个 MP4，共 129 个 |
| 全项目媒体 | 350 个文件，按 sha256 去重后 187 个唯一内容 |
| 成片取用 | 25 镜；其中 **17 镜来自 6 条源素材**，8 镜来自另外 8 条 |

17 镜的来源集中度：

| 源 | 用了几镜 | 成片镜号 |
| --- | ---: | --- |
| `01_takeoff/catapult` | 2 | 3–4 |
| `02_headon/pass` | 2 | 7–8 |
| `03_dogfight/a` | 4 | 9–12 |
| `03_dogfight/b` | 4 | 13–16 |
| `04_strike/missile` | 3 | 18–20 |
| `04_strike/fall` | 2 | 22–23 |
| **合计** | **17/25** | |

交付说明自己写了这个风险：

> “25 镜由 6 段源素材反复取段，局部可能有重复机位；如果某镜要换，直接在库里换文件并改 `film.html` 对应 `<video>` 即可。”

可选素材并不少：129 个视频里只收了 14 条，17/25 镜又集中在 6 条。这不是“没有镜头可用”，而是**没有可检索的语义覆盖**——系统不知道另外 115 个视频里哪些有主角、哪些是同一机位、哪些能接在上一镜后面。

### 1.2 这一版是怎么选段的【实测】

交付说明 §8 写得很直接：

> “本模型不能读图：选段依据是 breakdown 卡片（亮度/反差/饱和度/镜头数/静音比例）、逐 0.5s 亮度曲线、旧版已验证剪点，以及 `look` 的稳定性检查；构图、机型一致性、哪一镜更好看仍需人在 Studio 扫一遍。”

也就是说，选段依据是**物理信号 + 文件名 + 旧剪点**。它没有：

- 每镜的景别、机位、运动、主体、动作、屏幕方向；
- “我机”和“敌机”的主体身份；
- 镜头之间的方向、动作、景别节奏；
- 素材/参考的角色合同。

### 1.3 索引实际能看到什么【实测 + 代码】

| 位置 | 内容 | 对本问题的限制 |
| --- | --- | --- |
| `.film/cards.json` | 29 条（19 视频 + 10 音频），全部在 `assets/` 下 | 没有图片；`01_CHA`、`02_ENV`、`04_STB`、`05_WIP` 不在索引里 |
| `.film/analysis/cards/*.color.json` | 原始卡有 `runs`，例如 34.78 s / 9 段、46.79 s / 5 段、41.83 s / 8 段 | 有镜头边界，但没有语义；摘要层把边界丢了 |
| `.film/analysis/workspace.json` | 只有 `schema`、`version`、`createdAt`、`openfilm` | `open` 只建目录和清单，不做分析 |
| `.film/assets.json` | **不存在** | 没有产品级的角色/来源/版权清单 |
| `assets/library.json` | agent 手写的 `openfilm.library/1`，187 条 `project_media` | 有 `source` 92、`reference` 32、`library` 25、`excluded` 20、`example` 12、`deliverable` 6；**没有 `role`/`origin` 字段** |

`cards.json` 的摘要只保留镜头数量，不保留边界：`packages/openfilm/src/card-summary.mjs:104` 写的是 `shots: runs.length`。原始卡的 `runs` 是有的，但代理拿到的是摘要，不是边界表。

breakdown 的索引范围也不是全项目：`packages/openfilm/studio/server/files.mjs:261-262` 只把 `assets/` 当媒体区遍历，项目根下只收 HTML 页面。所以 `01_CHA` 的 49 张参考图、`02_ENV`、`04_STB`、`05_WIP` 对 breakdown 是不可见的；图片本身也不在 `media()` 的视频/音频过滤里。

### 1.4 产品其实已经有“角色”和“参考告警”，但没有接上【代码】

`openfilm manifest` 已经存在：

- `packages/openfilm/src/manifest.mjs:50` 的 `manifestFor` 用 `inspectPath(root, { root })` 扫描**整个项目**，不只 `assets/`；
- `packages/openfilm/src/inspect.mjs:39` 的 `inferRole` 按路径/文件名推断角色，表里有 `参考`、`演示`、`demo`、`sample`、`example`、`弃用`、`废片` 等；
- `manifest.mjs:77` 明确保留人改过的 `role`/`origin`/`rights`，重扫不会覆盖；
- `manifest.mjs:142` 的 `--check` 会对 `reference`/`example` 被 `film.html` 使用报 `reference-used`。

`look --json` 也已经会读 `.film/assets.json` 并报 `reference-used`（`packages/openfilm/src/look-json.mjs:173`）。

但这条链在 `project_wingman` 上断了：

1. **没有 `.film/assets.json`。** 项目里只有 agent 手写的 `assets/library.json`；两者 schema 不同，`look` 读不到。
2. **`look` 在缺清单时静默。** `readAssets` 捕获异常后返回 `[]`（`look-json.mjs:26-30`），所以没有 manifest 也不会报警；只有显式跑 `openfilm manifest --check` 才会得到 `missing-manifest`。
3. **film 技能没提 `manifest`。** `packages/openfilm/manual/film/SKILL.md` 讲的是 trim、页面、`#t=`，没有“开剪前先建素材清单”的步骤；agent 自然绕过了它。
4. **库改名把角色线索洗掉了。** 14 条库视频的源路径全部落在 `04_STB`/`05_WIP`，但进库后改成 `a.mp4`、`b.mp4`、`fall.mp4`、`level.mp4`；`manifest` 再扫时，库内路径默认是 `primary`。原始路径里的 `参考`/`demo` 与库内路径的 sha256 相同，但 manifest 只按路径保存角色，不按 sha256 继承角色。
5. **`reference-used` 只比精确路径。** `manifest.mjs:140-145` 用 `resolve(root, asset.path)` 和 `film.html` 的绝对路径比较；如果只有源池里的 `咬尾参考-1.mp4` 被标成 `reference`，而时间线用的是 `assets/library/03_dogfight/a.mp4`（同一个 sha256），告警不会触发。

这不是“产品没有能力”，而是**能力没有进入剪辑流程，且角色没有跨路径继承**。

### 1.5 “连续性”到底分几层

把“镜头没有连续性”拆开，才能判断切帧有没有用：

| 层 | 问的问题 | 现状 | 更细帧能解决吗 |
| --- | --- | --- | --- |
| 镜头边界 | 哪里是切点？ | `shots` 有；硬切 91 ms；淡入淡出是缺口 | 不能；要淡入淡出/溶解模型 |
| 每镜语法 | 景别、机位、运动、主体、动作、屏幕方向是什么？ | 无 | 部分；1–3 张关键帧足够 |
| 主体身份 | 这架是我机、敌机，还是不明？ | 无 | 不能；要命名主体 + 参考图 + 跨镜匹配 |
| 镜头关系 | 方向翻了吗？跳切了吗？同机位重复吗？ | 无 | 不能；这是镜头之间的比较 |
| 叙事节拍 | 主角缺席太久吗？这一拍有覆盖吗？ | 无 | 不能；要 beat 和 presence 策略 |
| 素材角色 | 这是素材、参考、示例还是弃片？ | 只在 agent 的 `library.json` 里 | 完全不能；要项目级清单 |

**连续性是关系，不是帧属性。** 一帧里没有“和上一镜方向相反”这个信息；只有把镜头当成带标签的节点，才能检查相邻镜头的屏幕方向、景别跳变、同源重复和主角出场。

---

## 2. 为什么“更细粒度切帧”不是答案

### 2.1 先把“切帧”拆成三件事

| 说法 | 实际含义 | 判断 |
| --- | --- | --- |
| 镜头切分（shot boundary） | 找出硬切/淡入淡出/溶解的时间点 | 硬切已够用；补淡入淡出模型，不是提高帧率 |
| 抽帧密度（keyframe sampling） | 每镜抽 1 张、3 张，还是每秒 30 张 | 1 张做语法，3 张做主体/动作；逐帧是浪费 |
| 物理落盘（per-shot files） | 把每条素材切成“一镜一文件” | 不做；与 `film.html` 的 trim 模型冲突，复制字节、丢失出处 |

`packages/openfilm/manual/film/SKILL.md:57` 已经把产品边界写死：

> “Cut a long recording by trimming it: every clip of it is the same file with its own `#t=`. Never cut, crop or re-encode media into new files; CSS crops.”

所以“切帧”在产品里应该表达为**索引区间**，不是生成新文件。

### 2.2 硬切已经够用，缺的是淡入淡出

RES-009 的实测：28 个内部切点对 20 个剪辑点，13 个命中，precision 0.464 / recall 0.650 / F1 0.542，命中平均偏差 **91 ms**；7 个漏报里 **6 个带 0.4 s fade**；15 个误报里 **10 个**落在导弹飞行段（快速运动）。

这说明：

- 硬切的边界精度已经到“可剪”的量级；
- 真正漏的是**渐变转场**，而渐变转场是“切点模型”问题，不是“采样密度”问题；
- 导弹段的误报是“快速运动被当成切点”，同样不是靠更密采样解决，而是靠运动补偿/阈值模型。

如果“更细粒度切帧”指的是“把淡入淡出也切出来”，那应该做**淡入淡出/溶解检测**；如果指的是“每帧都取”，那不会改善这三类错误。

### 2.3 主角不是像素分辨率问题

`01_CHA` 有 `ally_fighter` 31 张、`enemy_fighter` 18 张参考图，说明项目自己已经把“我机/敌机”分开了。但成片素材是实拍/生成视频，机型和涂装未必清晰，单帧里也不一定有可判别标记。

在这种素材上：

- “主角”首先是**叙事角色**（我机/敌机/僚机），不是“画面里最像某张参考图的飞机”；
- 同一架敌机在不同镜头里可能只出现一个点，VLM 也未必能稳定识别；
- 用户知道答案，系统应该让用户一次确认，而不是每镜重新猜；
- 对“只有敌机”的镜头，可能是主角 POV 或反应镜，不能简单判为“主角缺席”。

所以主角需要的是**主体合同 + 参考图 + 每镜 presence**，不是更高分辨率。

### 2.4 密采样的成本量级【推断】

按 187 个唯一媒体、约 70 分钟总时长估算：

| 采样策略 | 帧数量级 | 说明 |
| --- | ---: | --- |
| 8 帧/视频 | 约 1,500 帧 | RES-012 的全库粗看方案 |
| 1 帧/秒 | 约 4,200 帧 | 全片均匀 |
| 2 帧/秒 | 约 8,400 帧 | 更密 |
| 30 帧/秒 | 约 126,000 帧 | 逐帧，不现实 |

RES-012 实测 812 帧本地 VLM 约 GPU 15–40 分钟。1,500 帧大致同一量级，8,400 帧要数小时，逐帧则没有剪辑收益。**只有候选镜需要 1–3 张；全库逐帧既贵又不产生跨镜关系。**

---

## 3. 应该在工作区补什么：四层契约

### 3.1 第一层：素材角色合同（P0，零模型）

**目标**：在任何剪辑之前，项目里有一份“每个文件是干什么的”清单。

**已有**：`openfilm manifest` 扫全项目、按路径/文件名推断角色、保留人工覆盖、`--check` 报 `reference-used`。

**建议补**：

1. **把 `manifest` 写进 film 技能的开剪步骤**：`openfilm open` 之后、第一次 `look` 之前，要求 `.film/assets.json` 存在；没有就先 `--write`。
2. **`look --json` 增加 `no-asset-manifest` 警告**，而不是静默返回空数组。
3. **角色按 sha256 继承**：库文件如果和源池文件同 sha256，而源路径被标成 `reference`/`example`，库文件在人工确认前应继承这个角色，或至少报 `role-inherited`；用户显式改成 `primary` 才算“提升为素材”。
4. **项目级文件夹规则**：`01_CHA`、`02_ENV`、`04_STB`、`05_WIP` 这种项目命名，产品不能硬编码；在 manifest 里允许一次性的 `path → role` 规则，或者让用户在 Studio 里确认后写回每个 asset 的 `role`。
5. **明确三个正交轴**，不要混在一个 `role` 里：

| 轴 | 回答 | 例子 |
| --- | --- | --- |
| asset role | 这个文件能不能上时间线？ | `primary` / `reference` / `example` / `discard` |
| subject role | 画面里的是谁？ | `protagonist` / `antagonist` / `supporting` / `unknown` |
| shot role | 这一镜在叙事里做什么？ | `establishing` / `action` / `reaction` / `insert` |

**验收**：

- 成片用到的每个资产都有 `role`；
- `reference-used` 为 0，或者每一条都有用户显式“提升为素材”的决定；
- 重扫 `manifest` 不覆盖用户改过的角色；
- 库文件改名/换目录后，角色仍能通过 sha256 或 `origin.path` 追溯。

**成本**：L0 扫描 350 个路径 / 187 个唯一内容，ffprobe + sha256，无模型；分钟级。

### 3.2 第二层：主角/主体合同（P0，用户确认）

**目标**：系统知道“我机、敌机、僚机”分别是哪个主体，以及本片的主角是谁。

建议新增 `.film/editorial.json`（人或 agent 写、产品读）：

```json
{
  "schema": "editorial-brief/0",
  "protagonist": {
    "subjectId": "ally_fighter",
    "name": "我机 / 神鹰洞幺",
    "refs": ["01_CHA/ally_fighter"]
  },
  "antagonist": {
    "subjectId": "enemy_fighter",
    "name": "敌机",
    "refs": ["01_CHA/enemy_fighter"]
  },
  "beats": [
    { "id": "takeoff", "goal": "起飞", "protagonist": "required" },
    { "id": "headon", "goal": "对头", "protagonist": "required" },
    { "id": "dogfight", "goal": "缠斗", "protagonist": "required" },
    { "id": "strike", "goal": "发射/命中", "protagonist": "required" },
    { "id": "egress", "goal": "脱离", "protagonist": "required" }
  ],
  "continuity": {
    "screenDirection": "keep-within-beat",
    "maxSameSourceRun": 2,
    "maxSameShotSizeRun": 3
  }
}
```

**复用画布主体库**：`packages/openfilm/studio/server/canvas-characters.mjs` 已经支持 `kind: person|object|place`、最多 12 张图、角色 `face|body|expressions|turnaround|other`。飞机用 `object` + `body`/`turnaround`/`other` 即可；`face`/`expressions` 对人更自然，对飞机略 awkward，但不阻塞。

**注意**：

- `01_CHA/ally_fighter` 31 张、`enemy_fighter` 18 张，不要全塞进 12 张上限；选 3–6 张代表性角度（侧面、俯视、仰视、涂装特写）。
- 不要从文件名自动判定“主角”。`01_CHA` 已经给了强线索，但仍要用户确认；VLM 只能给 `hypothesis`。
- 允许“本片没有单一主角”或“主角是一对僚机”；`protagonist` 可以是数组，不要锁死单值。

**验收**：

- 每个项目有 `protagonist`，或者显式 `null` + 理由；
- 每镜的 `subjects` 能标出主角 `lead` / 在场 `present` / 背景 `background` / 未验证 `unverified`；
- POV/反应镜可以没有主角，但要在 beat 策略里说明。

### 3.3 第三层：每镜语义故事表（P1，按需 VLM）

**目标**：让不能读图的 agent 用一张文本表回答“哪一镜有主角、朝哪飞、什么景别、接不接得上”。

建议产物：

- `.film/analysis/story.json`：机器读，`story-table/0`；
- `.film/analysis/story.md`：同一份表的人读视图，不手改。

最小 schema：

```json
{
  "schema": "story-table/0",
  "version": 1,
  "createdAt": "2026-11-25T00:00:00.000Z",
  "subjects": {
    "ally_fighter": { "name": "我机", "refs": ["01_CHA/ally_fighter"] },
    "enemy_fighter": { "name": "敌机", "refs": ["01_CHA/enemy_fighter"] }
  },
  "shots": [
    {
      "id": "s03",
      "source": "assets/library/01_takeoff/catapult.mp4",
      "sha256": "…",
      "in": 1.2,
      "out": 5.2,
      "keyframes": [{ "t": 2.0, "file": "cache/story/…jpg" }],
      "size": "medium",
      "angle": "low",
      "move": "push",
      "subjects": [
        { "id": "ally_fighter", "presence": "lead", "confidence": 0.82 }
      ],
      "action": "catapult launch",
      "screenDirection": "ltr",
      "onScreenText": null,
      "origin": "vlm",
      "model": "…",
      "confidence": 0.74
    }
  ]
}
```

**字段分两批**：

| 批次 | 字段 | 来源 |
| --- | --- | --- |
| 确定性 | `source`、`sha256`、`in`、`out`、`duration`、`keyframes`、卡片亮度/反差/饱和度/静音 | 现有 `probe`/`shots`/卡片，零模型 |
| 语义 | `size`、`angle`、`move`、`subjects`、`action`、`screenDirection`、`onScreenText` | VLM `describe`，受 JSON Schema 约束 |

**采样策略**：

- 每镜 1 张关键帧做语法（景别/机位/运动/方向）；
- 候选镜 3 张（开头/中段/结尾）做主体 presence、动作匹配、屏幕方向；
- 快速动作/导弹段可自适应加帧，但只在候选镜上；
- 缓存键：`sha256 + in/out + model/version + prompt version`；换模型才重算。

**分层**：

1. 先描述 `assets/library/` 的 14 条视频（约 100 镜），够剪这一版；
2. 用户要在 129 个源里换镜时，再按需描述候选；
3. 不默认描述全库 187 个媒体。

**验收**：

- agent 不开视频就能回答“哪些镜有 ally_fighter、屏幕方向 ltr、景别 medium”；
- 每条语义都有 `origin`、`model`、`confidence`；
- 低置信度镜在 Studio 里有 contact sheet 可人工确认；
- 人工改过的描述不会被重跑覆盖。

### 3.4 第四层：`look` 的连续性校验（P1/P2）

**目标**：在合成前把“明显不接”的剪法报出来，而不是靠人扫全片。

建议在 `look --json` 增加以下 warning（全部 advisory，默认不阻断渲染）：

| code | 检查 | 方法 | 优先级 |
| --- | --- | --- | --- |
| `no-asset-manifest` | 没有 `.film/assets.json` | 文件存在性 | P0 |
| `reference-used` | 参考/示例上时间线 | 现有 manifest 检查；按 sha256 继承后更可靠 | P0 |
| `same-source-repeat` | 同一源在短窗口内反复取段 | 纯时间线 + 源路径，零模型 | P0 |
| `jump-cut` | 相邻镜同源且区间接近/关键帧相似 | 时间线 + 关键帧 hash | P0 |
| `protagonist-absent` | 连续 N 镜/整个 beat 没有主角 | story table + editorial brief | P1 |
| `subject-unverified` | 该镜主体未识别/低置信度 | story table | P1 |
| `screen-direction-flip` | 相邻镜主方向相反 | story table；光流交叉验证 | P1 |
| `shot-size-run` | 连续 4 镜同一景别 | story table；风格规则，仅提示 | P2 |
| `coverage-gap` | 某个 beat 没有可用候选 | story table + beat 策略 | P2 |

**为什么这些必须分开**：

- `same-source-repeat`/`jump-cut` 是**确定性**的，不需要 VLM，P0 就能做；
- `protagonist-absent`/`screen-direction-flip` 依赖 story table，P1；
- `shot-size-run` 是风格判断，不该默认报错，最多提示。

**验收（用 v2 成片做回归）**：

- `same-source-repeat` 应报出 6 条源承担 17/25 镜；
- `reference-used` 在角色继承后，应报出至少 5 条文件名带 `参考`/`demo` 的库条目；若把 `04_STB` 整目录标为 storyboard/example，则会到 8 条；
- `subject-unverified` 在还没有 story table 时应报 25/25，而不是假装通过；
- 任何 warning 都不自动删镜/换镜，只给人或 agent 下一步依据。

---

## 4. 优先级与路线

| 阶段 | 做什么 | 依赖 | 成本 | 能回答什么 |
| --- | --- | --- | --- | --- |
| P0-a | `manifest` 进 film 技能；`look` 报 `no-asset-manifest` | 无 | 天级 | 有没有角色清单 |
| P0-b | 在项目上跑 `manifest --write`；用户确认 `01_CHA/02_ENV/04_STB/05_WIP` 的角色 | P0-a | 分钟级 + 人工确认 | 哪些是素材/参考/示例 |
| P0-c | 暴露镜头边界表；加 `same-source-repeat`/`jump-cut` | 现有 `shots`/`runs` | 天级 | 同源重复、跳切 |
| P0-d | `editorial.json` + 画布主体（我机/敌机） | 用户确认 | 天级 | 主角是谁 |
| P1-a | `describe` 每镜 1–3 关键帧；生成 story table | 本地 VLM/云 opt-in | 周级 | 景别/机位/主体/动作/方向 |
| P1-b | `protagonist-absent`/`subject-unverified`/`screen-direction-flip` | P1-a | 周级 | 主角覆盖、方向连续 |
| P2-a | 主体 embedding/跨镜 track；候选检索 | P1-a | 后续 | 换镜时找“同主体、同方向”的替代 |
| P2-b | 淡入淡出/溶解检测 | 独立模型 | 后续 | RES-009 的 6/7 漏报 |

**建议顺序**：P0 全部先做，因为不依赖模型，而且能立刻把“参考上时间线”“同源重复”变成可执行告警；P1 再做语义表，因为它是成本和效果的分水岭；P2 的主体 track 和转场模型不要提前。

---

## 5. 成本与边界【推断】

| 项 | 估算 | 说明 |
| --- | --- | --- |
| `manifest` | 分钟级，0 模型 | 350 路径 / 187 唯一；ffprobe + sha256 |
| 镜头边界表 | 秒–分钟级 | 现有 `shots`；不重算颜色/音频 |
| 每镜 1 关键帧 | 约 1,000 帧（按 1,000 镜估） | 只描述 library/候选，不描述全库 |
| 每候选 3 帧 | 约 3,000 帧 | 仅候选镜；按需 |
| 本地 VLM | 1,000 帧约 20–50 分钟 GPU；3,000 帧约 1–2 小时 | 以 RES-012 812 帧 15–40 分钟外推 |
| 存储 | 每张 JPEG 50–100 KB；3,000 张约 150–300 MB | 可缓存/可清理 |
| 云 VLM | 显式 opt-in，按 token/图计费 | 默认本地；云只作 fallback |

**边界**：

- 不做逐帧 caption；不做全库 30 fps 描述；
- 不物理切成一镜一文件；
- 不自动删镜/换镜/重排；
- 不把 VLM 描述当 ground truth；`origin`/`confidence` 必须保留；
- 不硬编码 `01_CHA`/`04_STB` 这类项目命名；
- 不在没有用户确认时把参考图/参考视频“提升”为素材。

---

## 6. 风险与开放问题

### 6.1 风险

| 风险 | 表现 | 缓解 |
| --- | --- | --- |
| VLM 幻觉 | 把友机说成敌机、把俯冲说成爬升 | JSON Schema + confidence + 人工抽检；低置信度标 `unverified` |
| 参考图 vs 实拍域差 | 设计图与画面机型/涂装不一致 | 只用参考图做主体候选，不直接当分类器；允许用户改 |
| 小目标/遮挡 | 远距空战里飞机只有几个像素 | 标 `background`/`unverified`，不强行判主角 |
| 屏幕方向误判 | 云层/海面运动干扰 | VLM 初判 + 光流/轨迹交叉验证；只在同 beat 内报 |
| 过度阻断 | 每个风格问题都报错 | warning 默认 advisory；只有用户策略可升为 gate |
| 角色双真相 | `library.json` 与 `assets.json` 冲突 | 迁移到一个真相；`library.json` 只保留库结构，角色进 manifest |
| 隐私/版权 | 参考图/素材来源不清 | `origin`/`rights` 保留；云 VLM opt-in |

### 6.2 开放问题

1. 主角是单个主体、一对僚机，还是“我机 + 敌机”双主？`editorial.json` 要不要允许数组？
2. 景别/机位/运动/方向用固定 enum 还是自由文本？固定 enum 更好校验，但空战素材可能有“桶滚/剪式”这类动作，需要扩展。
3. 每镜 1 张还是 3 张？是否按运动量自适应（静止 1 张、快速动作 3 张）？
4. 屏幕方向用 VLM 还是光流？建议 VLM 初判、光流复核，但需要 20 镜 bench 定阈值。
5. 连续性是“同一 beat 内保持方向”，还是全片保持？空战里故意对头/翻转是叙事手段，规则要能表达“有意反向”。
6. story table 放 `.film/analysis/story.json` 还是 `.film/story.md`？建议 JSON 为真相、MD 为视图，避免双写。
7. 项目文件夹语义怎么表达？`.film/assets.json` 里加 `rules`，还是每个 asset 手改 `role`？前者可复现，后者更直观，可能两者都要。
8. `assets/library.json` 和 `.film/assets.json` 怎么迁移？建议 library 只管“库内组织”，角色/来源/版权进 manifest；库条目的 `source` 路径用于 sha256 继承。
9. 云 VLM 的 gate 放在哪？项目级 opt-in、单次确认，还是模型配置级？
10. 怎么评测？需要一份 20–50 镜的空战 bench，标注主体、景别、方向、动作，测 presence precision/recall 和方向翻转准确率；否则只能凭观感。

---

## 7. 如果重跑 `project_wingman`：演示这套合同怎么用（不改项目）

1. **角色**：`openfilm manifest --write`；把 `01_CHA`、`02_ENV` 标为 `reference`，`04_STB` 标为 `example`/storyboard，`05_WIP` 按文件标 `primary` 或 `reference`（`参考`/`demo` 优先参考），`assets/library` 标 `primary`；成片/旧版标 `deliverable`/`discard`。
2. **主角**：从 `01_CHA/ally_fighter` 选 3–6 张建 `object` 主体“我机”，从 `enemy_fighter` 建“敌机”；用户确认“我机”是主角，“敌机”是对手；`ally_voice` 9 条作为台词来源，不是画面主体。
3. **故事表**：先对 14 条库视频做镜头切分 + 每镜 1 张关键帧；对候选镜补 3 张，标景别/机位/运动/主体/动作/屏幕方向。
4. **选段**：按 beat 选“有主角、方向一致、景别递进”的镜；同一源不连续用超过 2 镜；优先用未用过的 115 个源里的候选，而不是反复取 6 条。
5. **校验**：`look --json` 应报 `same-source-repeat`（6 源/17 镜）、`reference-used`（角色继承后至少 5 条）、`subject-unverified`（没有 story table 时 25/25）；修完后这些应为 0 或有明确理由。

这不是修这一版片子，而是说明：**同样的 25 镜，如果先有角色、主角、故事表和连续性检查，选段依据会从“亮度曲线 + 文件名”变成“主体 + 方向 + 节拍 + 覆盖”。**

---

## 8. 证据索引

| 事实 | 位置 |
| --- | --- |
| v2 成片 25 镜 / 110.534 s；17/25 来自 6 源；模型不能读图 | `project_wingman/.film/report.md` §3、§8 |
| 14 条库视频源路径全部在 `04_STB`/`05_WIP`；参考/示例不进库的规则 | `project_wingman/assets/LIBRARY.md` |
| 187 条 `project_media`，status 分布，无 `role`/`origin` | `project_wingman/assets/library.json` |
| 29 条 cards（19 视频 + 10 音频），全在 `assets/` | `project_wingman/.film/cards.json` |
| 原始卡有 runs（9/5/8 段） | `project_wingman/.film/analysis/cards/*.color.json` |
| workspace 只有 schema/version/createdAt/openfilm | `project_wingman/.film/analysis/workspace.json` |
| `shots` 使用 scene provider，缺失时 `no-scene-provider` | `packages/breakdown/src/caps/color/shots.mjs:17` |
| `runsFromShots` 写空 labels | `packages/breakdown/src/materialize.mjs:47-55` |
| 摘要只保留 `shots: runs.length` | `packages/openfilm/src/card-summary.mjs:104` |
| `open` 不分析 | `packages/openfilm/src/workspace.mjs:137` |
| 媒体只遍历 `assets/`，根目录只收 HTML | `packages/openfilm/studio/server/files.mjs:261-262` |
| `manifest` 全项目扫描、保留人工角色、`reference-used` | `packages/openfilm/src/manifest.mjs:50,77,142` |
| `inferRole` 的 `参考`/`demo` 等规则 | `packages/openfilm/src/inspect.mjs:39,53` |
| `look` 缺 manifest 时静默；`reference-used` 按精确路径 | `packages/openfilm/src/look-json.mjs:26,173` |
| film 技能只讲 trim，不提 manifest | `packages/openfilm/manual/film/SKILL.md:57` |
| 画布主体库：3 种 kind、5 种 picture role、最多 12 张 | `packages/openfilm/studio/server/canvas-characters.mjs:29,33` |
| RES-009 硬切 91 ms、6/7 漏报是 fade、10/15 误报在导弹段 | [RES-009](2026-11-24-breakdown-on-project-wingman.zh-CN.md) |
| RES-012 812 帧 VLM 15–40 分钟、全库 8 帧/视频 | [RES-012](2026-11-24-semantic-capability-gaps.zh-CN.md) |

---

## 9. 机械层问题清单

这一节只记“数据与管道接错/没接”的问题，不展开工作流。它们与“要不要先向用户确认剪辑计划”分开：即使计划确认做了，下面这些断链仍会让执行结果不可复核。

| ID | 断链 | 现场证据 | 最小修复 | 优先级 |
| --- | --- | --- | --- | --- |
| M-01 | 工作区没有 `.film/assets.json`，film 技能也不要求先生成 | `project_wingman` 无该文件；`packages/openfilm/manual/film/SKILL.md` 全文无 `manifest` | 在 `film`/`breakdown` 技能的开场步骤加 `openfilm manifest --write`；`look` 缺 manifest 时给 warning | P0 |
| M-02 | `look` 缺 manifest 时静默当成“没有素材” | `packages/openfilm/src/look-json.mjs:26` 的 `readAssets` catch 后返回 `[]` | 区分“没有 manifest”和“manifest 为空”，前者报 `missing-manifest` | P0 |
| M-03 | 库内硬链接/改名后角色与来源丢失 | `assets/library.json` 无 `role`/`origin`；14 条库视频的源都在 `04_STB`/`05_WIP`，但 manifest 只看当前路径 | 库条目保留 `source`，按 `sha256` 继承 `role`/`origin`；manifest 与 library 单向合并 | P0 |
| M-04 | `reference-used` 只比较精确路径，硬链接/改名可绕过 | `packages/openfilm/src/look-json.mjs:173` 用 resolved path 集合 | 同时按 `sha256` 比较；报告命中的参考条目和它在时间线上的位置 | P0 |
| M-05 | breakdown 只索引 `assets/` 下的媒体，项目素材目录不可见 | `packages/openfilm/studio/server/files.mjs:261-262`；`project_wingman/.film/cards.json` 29 条全在 `assets/` | 索引范围改为 manifest 的候选素材，不只 `assets/`；只读扫描，不移动文件 | P0 |
| M-06 | 图片不进入 breakdown/cards；文件夹语义（`01_CHA`、`02_ENV`、`04_STB`、`05_WIP`）不推断 | `media()` 只收 video/audio；`inspect.mjs` 的 `inferRole` 只看文件名关键词 | 图片按角色入 manifest；目录规则作为可覆盖的 `rules`，不硬编码项目名 | P1 |
| M-07 | 卡摘要丢掉镜头边界 | `packages/openfilm/src/card-summary.mjs:104` 只保留 `shots: runs.length` | 摘要保留 `runs`（起止秒、时长、关键帧路径），或提供按需读取的 `card --runs` | P1 |
| M-08 | `open` 只建空工作区，不做任何分析 | `packages/openfilm/src/workspace.mjs:137`；`workspace.json` 只有 schema/version/createdAt/openfilm | 把“扫描/摘要”做成显式步骤，写入 `.film/analysis/workspace.json`；不要假装已经分析过 | P1 |
| M-09 | 两份“真相”：`assets/library.json` 与 `.film/assets.json` | 前者有 187 条 `project_media`，后者不存在；字段与状态互不对应 | 定一个权威：manifest 管角色/来源/版权，library 管库内组织；给出迁移与 `--check` 冲突报告 | P1 |
| M-10 | 没有 per-shot 语义表，也没有连续性 warning | 无 story table；`look --json` 的 warnings 只有 overlap/out-of-range/missing-media 等，没有 `same-source-repeat`/`jump-cut`/`subject-unverified` | 先加零模型的 `same-source-repeat`、`jump-cut`；语义表与 `subject-unverified` 放 P1 | P1/P2 |

**M-01–M-05 是同一根链条**：没有 manifest → `look` 静默 → 参考素材可进时间线 → breakdown 又只看 `assets/`，于是“素材/参考”在数据层就不可判定。修复顺序应先 M-01/M-02，再 M-03/M-04，最后 M-05。

**M-09 是设计债，不是 bug**：当前 `library.json` 的 `status`（source/reference/library/excluded/example/deliverable）已经接近角色，但它描述的是“库内状态”，不是“这次剪辑里能不能用”。不要直接把它改名成 `role`；应保留两层，并在 manifest 里写清楚继承规则。

工作流层的“接手时是否先确认计划、为什么这次 26 分钟没有询问”见 [RES-016](2026-11-25-workspace-intake-and-plan-confirmation.zh-CN.md)。机械层修完不等于对齐问题解决：即使 manifest 和 `look` 都正确，如果 agent 不在执行前把角色、保留项和破坏性变更给用户看，用户仍然只能在成片之后返工。
