# OpenFilm CLI 与 film.html 原子能力调用契约

> 版本：OpenFilm 0.4.0（`openfilm --version`）
> 依据：`docs/openfilm-agent-tools-report.zh-CN.md`，并逐项对照 `packages/openfilm` 源码
> 目的：给实现者一份可以直接照抄的“剪片主流程”调用手册：每条原子能力怎么传参、返回什么、失败是什么、副作用落在哪里。
> 上位抽象：`docs/openfilm-agent-editing-atomic-model.zh-CN.md`（9 个原子能力、组合代数与 agent 闭环）

## 0. 一页结论

1. **剪片主流程没有 MCP 工具。** 时间线、素材落位、预览、渲染都不是 MCP tool；它们是 `openfilm` CLI 命令与 `film.html` 文件读写。
2. **真正的编辑 API 只有两样：**
   - `openfilm <command>`：进程调用，参数是 argv，结果走 stdout，退出码表达成败。
   - `film.html`：项目内的声明式时间线文件，直接读、直接写；结构由 `film-doc.mjs` 校验。
3. **MCP 只用于外部服务连接器**（adobe、canva、dropbox、frameio、notion、vimeo）。这些工具的 `name`、`inputSchema`、返回内容由各自 MCP server 定义，OpenFilm 不规定；正确调用方式是先 `tools/list`，再按 schema `tools/call`。
4. **主流程的最小闭环：**
   `open` → `get`（素材）→ `edit add` 或直接改 `film.html` → `look`（看片并自检）→ 修正 → `render`。
5. **stdout 给 agent，stderr 给人。** 结果行、路径、JSON receipt 在 stdout；进度、“Studio 已打开”、人改过的提示在 stderr。
6. **退出码固定三档：** `0` 完成；`1` 影片或命令失败；`2` 不是项目 / 命令或参数错误。
7. **`film.html` 是唯一事实源。** 不要维护第二份时间线状态；每次改动后以文件内容为准。
8. **同一时刻只由一个函数决定画面。** 页面 clip 必须实现 `window.film.frame(t)`；禁止自循环、自动播放、把状态藏进历史。
9. **付费与生成类动作要人确认。** `get video` 等需要 Studio 内确认；agent 已获授权才加 `--yes`。
10. **不要猜测素材内容。** `my-media` 只按名字、文件夹、生成 prompt 搜索，不按画面内容搜索；画面判断必须靠 `look`。
11. **Agent 旅程是固定的：** 进入项目 → 读规则 → 盘点素材 → 改时间线 → `look` → 人机协作 → 交付。DeepSeek（`ds`）与其他 agent 走同一条路；差异只在宿主如何注入 system prompt、skills 和 MCP，不在剪片工具本身。详见第 9 章。

## 1. 调用面与分派

### 1.1 五个调用面

| 调用面 | 形态 | 谁用 | 是否主流程 |
|---|---|---|---|
| CLI | `openfilm <cmd> [args]` | agent、脚本、人 | 是 |
| 项目文件 | 读写 `film.html`、`assets/`、`captions/` | agent | 是 |
| 插件命令 | `openfilm edit`、`openfilm canvas`、`openfilm color` | agent | 是（扩展原子能力） |
| Studio HTTP | `POST /api/get`、`POST /api/canvas`、`GET /api/kept` | CLI 内部、宿主 | 否（不要直接依赖） |
| MCP | `tools/list` / `tools/call` | 宿主桥接外部服务 | 否（只连外部服务） |

### 1.2 CLI 入口分派顺序

入口文件：`packages/openfilm/bin/openfilm.mjs`。

1. `openfilm`（无参数）：打印 system prompt + 已安装 skills，退出 `0`。
2. `openfilm --version` / `-v`：打印版本号，退出 `0`。
3. 第一个词不以 `-` 开头且不在内置命令表
   `OWN = open, look, render, get, skills, skill, update, doctor`
   则交给插件命令 `runPluginCommand`，其后的每个词原样传给插件。
4. `openfilm get ...`：在通用参数解析之前交给 `getMedia`，因为 `get` 的选项由动词自己定义。
5. 其余走 `parseArgs` + 内置命令表：`open`、`look`、`render`、`skills`、`skill`、`update`、`doctor`。

含义：**插件命令不能与内置命令重名**；`get` 的 `--xxx` 不受全局选项表限制。

### 1.3 项目定位

- `look`、`render`、`get`、`edit`、`canvas`、`color` 都围绕“当前目录所在的项目”工作。
- 项目 = 含 `film.html` 的目录，或它的子目录。
- `look` / `render` 若项目尚未被 Studio 展示（没有 `.film/opened`），会先执行一次 `open`，把提示打到 stderr，再继续。
- 不在项目内：多数命令退出 `2`，并提示 `openfilm open`；`edit add` 例外，返回 `1`。
- `open` 无参数：先找当前目录所在项目，否则找最近打开的项目，否则打开 Studio 的项目列表；**不会**把当前目录直接变成项目，除非显式写 `.`。

### 1.4 stdout / stderr 约定

| 流 | 内容 | 消费方 |
|---|---|---|
| stdout | 命令结果、路径、JSON receipt、`→` 行、`✓/!/✗` 自检行 | agent 解析 |
| stderr | 进度、Studio 打开提示、人改过的时间线提示、警告性说明 | 人 / 日志 |

标准媒体动词（`voice`、`tts`、`sfx`、`music`、`asr`、`cutout`、`image*`、`video*`）的 receipt 是**整个 JSON 文本**放在 stdout，不是多行人类可读文本。解析时按 JSON 读，不要按行猜。`my-media`、免费库与 `call` 是文本输出。

### 1.5 退出码

| 码 | 含义 | 典型来源 |
|---|---|---|
| `0` | 完成 | 命令成功；`--help`；无参数打印 prompt |
| `1` | 影片或命令失败 | `look` 自检有 `✗`；`render` 失败；`get` 未运行 |
| `2` | 用法错误 / 不是项目 | 未知选项、越界数值、缺必填参数、项目外调用 |

`look` 的 `ok === false` 会映射为 `1`；`UsageError` 映射为 `2`。`get` 由 `getMedia` 返回 `code`，CLI 原样设置 `process.exitCode`。

### 1.6 幂等、确认与“人优先”

- **生成类请求可幂等：** 同样的 `get video` 请求再次执行返回同一素材；`--force` 才重新生成。
- **转录可跳过：** `get asr` 若 `.vtt` 比源文件新，直接返回 `skip: true`；`--force` 重做。
- **付费确认：** `get video` 默认要求在 Studio 里由人确认；agent 已获明确同意才传 `--yes`。
- **人优先：** 人在 Studio 里改过的时间线会被保留；CLI 在命令输出前通过 stderr 提示 `keptNote`，agent 不应覆盖人的改动。
- **失败不猜：** 命令失败时读 stderr 与退出码，不要用“再试一次”掩盖参数错误。

## 2. CLI 通用契约

### 2.1 argv 语法

```text
openfilm <command> [positionals] [--option value] [--switch] [-o value] [-h]
```

- 位置参数按命令自己的顺序解释；`look` 的 `what` / `t` / `a-b` 可混排。
- 长选项用 `--name value` 或 `--name=value`。
- `--` 之后的词按位置参数处理，不再当选项。
- 未知选项：退出 `2`，stderr 指出是哪个选项，并打印用法。
- 同一选项重复：只有声明了 `repeat` 的选项允许多次（如 `get image --ref`、`get video --video`、`get web-search --query`）。

### 2.2 全局数值范围

这些范围在命令启动前检查，越界直接退出 `2`。

| 选项 | 范围 | 整数 |
|---|---|---|
| `--count` | 1–200 | 是 |
| `--fps` | 1–240 | 否 |
| `--scale` | 0.1–8 | 否 |
| `--samples` | 1–64 | 是 |
| `--shutter` | 0–1 | 否 |
| `--workers` | 1–64 | 是 |
| `--loudness` | -70 至 -5 LUFS | 否 |

### 2.3 `--out` 命名规则

**`get` 的 `--out`** 是名字，不是路径：

- 不能带目录，不能带扩展名。
- 最长 120 字符，必须是 macOS / Windows / Linux 都合法的文件名。
- 扩展名由命令决定：图片按 `--format`，视频 / 声音按服务返回。
- 例：`get image --out intro` 合法；`get image --out assets/intro.png` 与 `get image --out intro.png` 都退出 `2`。

**`render` 的 `--out`** 不同：它是文件路径，扩展名决定容器（`.mp4`、`.webm`、`.mov`），可以带目录。

### 2.4 帮助

- `openfilm --help`：打印总用法，退出 `0`。
- `openfilm`（完全无参数）：打印 system prompt 与可用 skills，退出 `0`；不是总用法。
- `openfilm <cmd> --help`：打印该命令帮助，退出 `0`。
- `openfilm get <verb> --help`：打印该动词的选项，退出 `0`。
- 帮助文本会按实际调用名替换 `openfilm`（例如 `npx openfilm`）。

### 2.5 结果行约定

| 前缀 | 含义 | 例子 |
|---|---|---|
| `→` | 产出文件路径 | `→ .film/cache/look/0-6.png` |
| `✓` | 通过的检查 | `✓ 12 frames drawn twice: same t, same picture` |
| `!` | 警告，不阻断 | `! every frame looks the same` |
| `✗` | 错误，通常退出 `1` | `✗ sound not found: assets/a.mp3` |
| `♪` | 声音 / 响度信息 | `♪ target -14 LUFS: ...` |
| `✎` | 人在 Studio 做过的改动 | `✎ c1 changed in Studio: fade in 0.5` |

解析时优先读完整行，不要只按前缀切；路径可能含空格。

### 2.6 JSON receipt

`get` 成功后输出一个 JSON 对象，字段随动词不同而变化。通用形状：

```json
{
  "src": "assets/audio/vo/line-1.mp3",
  "dur": 3.42
}
```

- 路径一律是**项目内相对路径**，使用 `/`。
- 时间单位是秒，允许小数。
- 计费字段在打印前被过滤；不要依赖 receipt 里出现价格。
- 多文件 verbs 返回数组字段，如 `paths` / `sizes` / `previews`。
- 失败时通常不是 JSON，而是 stderr 的错误文本 + 退出码；只有 `ok:false` 的路径才会带结构化错误。

### 2.7 错误分类

| 类型 | 退出码 | 处理 |
|---|---|---|
| `UsageError` | `2` | 改参数，不要重试同样的调用 |
| 未知命令 / 未知选项 | `2` | 先 `--help` 或 `openfilm get` 列表 |
| 不在项目内 | `2`（`edit add` 为 `1`） | 先 `openfilm open` 或在项目目录执行 |
| 影片自检失败 | `1` | 读 `✗` / `!`，改 `film.html` 或素材 |
| 渲染失败 | `1` | 读 stderr；常见是 ffmpeg、字体、显存、缺少文件 |
| 服务未连接 / 无额度 | `1` | 在 Studio Settings → Services 连接或换模型 |
| 人生成的任务被拒绝 | `1` | 不要再次未经询问地调用 |

### 2.8 执行顺序与并发

- **同一项目不要并行写 `film.html`。** CLI 与 Studio 都以文件为事实源，并发写会互相覆盖。
- 可以并行：只读的 `look`、互不相关的 `get` 素材生成。但生成类会占用服务额度，按人给的预算串行更稳。
- 每次结构性修改后重新读 `film.html`，不要复用修改前的内存副本。
- `render` 会启动多个浏览器 worker；默认按机器与帧数选择，不要无脑拉满 `--workers`。

### 2.9 路径、编码与跨平台

- `film.html` 内的 `src` 一律用 `/`；Windows 反斜杠会被规范化为 `/`。
- 含 `#`、`?` 的本地文件名不能直接作为 `src` 路径使用；用 URL 转义（`%23`、`%3F`）。
- 文本文件按 UTF-8 读写。
- `~` 只在人可读输出里出现；脚本里用绝对路径或项目相对路径。
- 项目内以 `.` 开头的目录（如 `.film`、`.git`）是工具目录；`get asr` 不接受其中的录音作为输入，因为转写会写到它旁边。

## 3. 原子能力索引

| 能力 | 调用 | 输入核心 | 产出 / 副作用 | 幂等 | 代价 |
|---|---|---|---|---|---|
| 打开项目 | `openfilm open [folder / url / .]` | 目录或仓库地址 | 创建/打开项目，Studio 展示 | 是 | 低 |
| 列 skills | `openfilm skills` | 无 | stdout 列表 | 是 | 无 |
| 读 skill | `openfilm skill <name>` | 名称 | stdout 全文 | 是 | 无 |
| 看片 | `openfilm look [what] [t / a-b]` | 项目/文件/时间 | `.film/cache/look/*.png`，自检行 | 是（只读） | 中 |
| 全片检查 | `openfilm look --full` | 项目 | 逐帧播放检查 + 联系表 | 是 | 高 |
| 渲染 | `openfilm render [a-b]` | 范围/格式/质量 | mp4/webm/mov | 是（可续） | 高 |
| 找自己的素材 | `openfilm get my-media` | 词/类型 | 列表；`--take` 复制入项目 | 是 | 无 |
| 找免费库 | `get music-search/sfx-search/sticker` | 词/时长 | 列表；`--take` 入项目 | 是 | 无 |
| 生成配音 | `get tts` | 文本/音色 | `assets/audio/vo/*` + vtt | 请求级 | 付费 |
| 找音色 | `get voice` | 语言/性别/描述 | 音色列表 | 是 | 低 |
| 生成音效 | `get sfx` | 提示词/时长 | `assets/audio/sfx/*` | 请求级 | 付费 |
| 生成音乐 | `get music` | 提示词/时长 | `assets/audio/music/*` | 请求级 | 付费 |
| 转写 | `get asr` | 项目内录音 | 同名 `.vtt` | 是（新鲜则跳过） | 付费 |
| 抠图 | `get cutout` | 图片 | `assets/image/*.png` | 请求级 | 付费 |
| 搜图 | `get image-search` | 词/数量 | `assets/image/*` | 是 | 低 |
| 搜视频 | `get video-search` | 词/方向 | `assets/video/*` + 署名 | 是 | 低 |
| 生成图 | `get image` | 词/比例/质量 | `assets/image/*` | 请求级 | 付费 |
| 生成视频 | `get video` | 词/时长/首尾帧 | `assets/video/*` | 是（同请求同结果） | 高 |
| 读网页 | `get web-fetch` | URL | `assets/fetch/*.md` | 是 | 低 |
| 调自有服务 | `get call` | service/path/body | `assets/<service>/*` 或 JSON | 取决于服务 | 取决于服务 |
| 成批入轨 | `openfilm edit add <file…>` | 项目内文件 | 追加 clip 到 `film.html` | 否（会重复添加） | 低 |
| 画布 | `openfilm canvas` | 无 / steps | 读或改画布 | 是（按 steps） | 低 |
| 调色 | `openfilm color ...` | clip / 输入 / 参考 | 写入 clip 的 layer / LUT | 是 | 中 |

## 4. 逐命令契约

### 4.1 `openfilm`、版本、skills

```text
openfilm                  # system prompt + 可用 skills
openfilm --version | -v   # 0.4.0
openfilm skills
openfilm skill <name>
openfilm skill add <github|folder>
openfilm skill remove <name>
```

| 调用 | 输入 | 输出 | 退出码 |
|---|---|---|---|
| `openfilm` | 无 | stdout：system prompt 与每个 skill 一行 | 0 |
| `--version` | 无 | stdout：版本号 | 0 |
| `skills` | 无 | stdout：项目 / 用户 / 官方 skills 列表 | 0 |
| `skill <name>` | skill 名 | stdout：`<skill name=…>` 包裹的全文 | 0 / 1 |
| `skill add` | 本地目录或 GitHub/GitLab 地址 | 安装到用户 skills；同名旧版进回收站 | 0 / 1 |
| `skill remove` | 名称 | 移到回收站 | 0 / 1 |

注意：
- `skill <name>` 输出的是**完整 SKILL.md 内容**，不是路径。需要规则时直接读这段。
- 项目内 `skills/` 优先于用户 skills，再优先于官方 skills。

### 4.2 `openfilm open`

```text
openfilm open [folder | url | .]
```

| 参数 | 必填 | 含义 |
|---|---|---|
| `folder` | 否 | 新建或打开一个影片目录；不存在则创建 |
| `url` | 否 | GitHub/GitLab 仓库或其中某个目录；复制到项目库，不带 git 历史 |
| 无参数 | — | 当前目录所在项目 → 最近打开的项目 → Studio 项目列表 |
| `.` | — | 明确把当前目录作为影片目录 |

行为：
- 新项目只创建 `film.html`（1920×1080，无轨道），不创建其它文件。
- 若当前目录是代码项目（有 `package.json` 等），会拒绝把整个目录当影片，建议 `openfilm open <name>` 建子目录。
- 启动 Studio（若未运行），打印地址；已有 Studio 页面则切到该项目，不再新开。
- 15 秒内没有页面连接时，打开人的浏览器；`OPENFILM_NO_BROWSER=1` 禁止。

返回：stdout 为人类可读的打开结果；不给 JSON。失败退出 `1` 或 `2`。

### 4.3 `openfilm look`

```text
openfilm look [what] [t | a-b] [t2 a2-b2 …] [--count n] [--full] [--loudness=n]
```

| 参数 | 默认 | 含义 |
|---|---|---|
| `what` | 当前项目 | 项目、`.html` 页面、或媒体文件 |
| `t` | — | 单个时刻；输出一张大图 |
| `a-b` | — | 时间范围；输出联系表 |
| 多个时刻/范围 | — | 全部画在同一张联系表里 |
| `--count n` | 12 / 每个范围 3 | 联系表帧数；多时刻模式下是每个范围的帧数 |
| `--full` | 否 | 逐帧观看已渲染的影片或给定视频 |
| `--loudness=n` | — | 显示当前混音距离目标 LUFS 的差距 |

输出规则：
- 单时刻：长边 ≤ 1568 px；有 alpha 用 PNG，否则 JPEG。
- 项目 / 范围：12 帧联系表，有声音时附波形；路径写在 `→` 行。
- 媒体文件：默认 12 帧联系表，有声音时附波形；单时刻给一张大图。
- 输出目录：项目内 `.film/cache/look/`。
- 有声音且时长 ≥ 30 秒、旁边没有同名 `.vtt` 时，提示用 `openfilm get asr --src <file>` 取词。

自检项（会出现在 stdout）：
- `film.duration` 必须是有限正数；`width` / `height` 必须是正整数。
- 声音文件必须存在。
- 字体加载失败是 `✗`。
- 页面仍写 `window.film.audio` 是 `!`：页面本身不发声，声音必须是 `film.html` 里的 clip。
- 文本连续 ≥ 2 帧被裁切是 `!`。
- 同一 `t` 画两次必须完全一致；不一致是 `✗`。
- 每个 clip 中点颜色完全平坦是 `!`（可能是空画面）。
- 同轨重叠是 `!`（代码里是 warning，不是硬错误）：那里播放什么未定义，仍必须当成硬问题修掉。
- 声音峰值低于 -30 dB 是 `!`。
- 人在 Studio 做的 override 找不到目标元素是 `!`。

`--full` 的额外前提：
- 对项目使用时，必须已经有渲染产物（`<project>/<name>.mp4|mov|webm`），否则退出 `2` 并提示先 `render`。
- 若 `film.html` 比渲染产物新，会提示“看的是当时的影片”。
- 检查白闪、跳帧、静止画面（≥ 6 秒）、黑场；静止画面只警告，不判错。

返回：`{ ok, lines, files }` 映射到 CLI 后，`ok:false` 退出 `1`；参数/项目错误退出 `2`。

### 4.4 `openfilm render`

```text
openfilm render [a-b] [--out file] [--fps n] [--4k] [--scale n] [--blur]
                [--samples n] [--shutter 0..1] [--alpha] [--workers n]
                [--subtitles] [--loudness=n]
```

| 参数 | 默认 | 含义 |
|---|---|---|
| `a-b` | 全片 | 只渲染这一段；单个时刻不接受 |
| `--out` | 见下 | 输出文件名（可含扩展名） |
| `--fps` | 30 | 输出帧率，1–240 |
| `--4k` | 否 | 宽度缩放到 3840，保持比例 |
| `--scale` | 1 | 额外缩放，0.1–8；与 `--4k` 同时给时 `--scale` 优先 |
| `--blur` | 否 | 运动模糊；默认 8 samples |
| `--samples` | 1 / blur 时 8 | 每帧子采样数，1–64 |
| `--shutter` | 0.5 | 快门角度比例，0–1 |
| `--alpha` | 否 | 透明输出；只能 `.webm` / `.mov` |
| `--workers` | 自动 | 浏览器 worker 数，1–64 |
| `--subtitles` | 否 | 烧录旧式字幕；有 caption track 时自动不烧 |
| `--loudness` | 不处理 | 目标 LUFS，-70 至 -5 |

输出路径：
- 全片：`<project>/<folder>.mp4`（或 `.webm` / `.mov`，按 `--out` 扩展名；`--alpha` 默认 `.webm`）。
- 范围：`.film/cache/render/<name>-<from>-<to>.mp4`（`--alpha` 时为 `.webm`）。
- `--alpha` + `.mp4`：退出 `2`，提示改用 `.webm` 或 `.mov`。

编码：
| 容器 | 视频 | 音频 |
|---|---|---|
| `.mp4` | H.264 / libx264，CRF 16，yuv420p，BT.709 | AAC 192k |
| `.webm` | VP9 / libvpx-vp9，CRF 20，yuva420p | Opus 160k |
| `.mov` | ProRes 4444 | PCM s16le |

结果行：
```text
→ out.mp4
  900 frames · 30.0 s at 30.000 fps · 1920×1080 · 4 workers · libx264 · 42.1 s
♪ sound at -14 LUFS: ... → ...
```

断点续渲：
- 每块最多 10 秒，整片至少 16 块，块按帧网格切。
- 块存在 `.film/cache/render/.chunks-<hash>/`。
- 同一输出、同一设置的再次渲染只画剩下的块。
- 停止超过 14 天的块会被清理。

### 4.5 `openfilm get` 通用契约

```text
openfilm get [verb] [--option value …] [--yes]
```

没有 `verb` 或带 `--help` 时，打印当前可用的动词（先免费库，再连接的服务），退出 `0`。

全局选项（由 CLI 层剥离，不进 provider）：

| 选项 | 作用 | 约束 |
|---|---|---|
| `--via <provider>` | 只这一次改用某服务 | 值必须是 provider id，如 `elevenlabs` |
| `--model <id>` | 只这一次改用某模型 | 值必须是该服务为该动词提供的模型 id |
| `--yes` | 人已同意付费动作 | 只有 `video` 使用它跳过 Studio 确认 |

动词级通用选项：

| 选项 | 适用 | 作用 |
|---|---|---|
| `--fresh` | `tts`、`sfx`、`music`、`image`、`video`、`cutout`、`asr` | 绕过已完成任务的复用，**再付一次**；`asr` 仍会先命中“已有转录则跳过”，要重做用 `--force` |
| `--force` | `asr`、`video` | `asr` 重做转录；`video` 重新生成而不是返回同一请求的结果 |

参数校验（`checkArgs`）：
- 未知选项 → 退出 `2`，列出该动词接受的选项。
- 必填缺失 → 退出 `2`。
- 枚举值不在列表 → 退出 `2`。
- 数值越界 / 需要整数却不是 → 退出 `2`。
- 声明为路径的选项：必须是项目内文件，且类型匹配：
  - `speech`：声音或视频文件；
  - `picture`：图片；
  - `clip`：视频。
- `--out` 必须是名字，不能带目录或扩展名。
- `--last-frame` 必须同时给 `--first-frame`。
- `--first-frame` 与 `--input-reference` 不能同时出现。

输出：
- 成功：标准媒体动词的 stdout 是一段**格式化 JSON**（`JSON.stringify(..., null, 2)`），计费字段被过滤。
- 例外：`my-media`、三个免费库动词返回人类可读行；`get call` 返回服务响应的文本。
- 失败：stderr 说明原因；退出 `1`（未运行）或 `2`（参数 / 项目错误）。
- 文件落在 `assets/<kind>/` 下；同名再次生成会覆盖旧文件，并删除旧字幕。
- 多文件结果命名为 `<out>.<ext>`、`<out>_2.<ext>`、`<out>_3.<ext>` …

### 4.6 `get` 逐动词

语音动词（`tts` / `asr`）的 receipt 由 OpenFilm 归一化，字段稳定；其余动词的 receipt 由各 provider 决定。下面给的是常见形状：路径字段以 `src` / `images` / `clips` / `pages` 为准，缺字段时以实际 JSON 为准。

#### `get voice`

```text
openfilm get voice [--language <code>] [--gender m|f] [--prompt <text>] [--limit 1..100]
```

| 选项 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `--language` | 否 | — | 语言代码，如 `zh`、`en` |
| `--gender` | 否 | — | `m` 或 `f` |
| `--prompt` | 否 | — | 音色描述 |
| `--limit` | 否 | 5 | 1–100；`--n` 是别名 |

返回：
```json
{
  "provider": "elevenlabs",
  "voices": [
    { "voiceId": "…", "name": "…", "language": "zh", "gender": "f", "description": "…" }
  ]
}
```
不同服务可能缺 `language` / `gender` / `description`。把 `voiceId` 用于 `get tts --voice`。

#### `get tts`

```text
openfilm get tts --out <name> --text <text> --voice <voiceId> [--voice <voiceId2>]
```

| 选项 | 必填 | 说明 |
|---|---|---|
| `--out` | 是 | 文件名（无目录、无扩展名） |
| `--text` | 是 | 要说的文本；多行时每行是一个对话轮次 |
| `--voice` | 是 | 音色 id；可重复；`a+b` 表示双人对白 |

落盘：`assets/audio/vo/<out>.<ext>`，并在旁边写 `<out>.vtt`。

返回（**归一化后的固定形状**）：
```json
{
  "src": "assets/audio/vo/line.mp3",
  "dur": 3.42,
  "voiceId": "…",
  "transcript": "assets/audio/vo/line.vtt"
}
```
- `transcript` 若不是路径，是一句原因（服务不提供词级时间）。
- `skip` / `note` 可选。
- **不要对 tts 产物再跑 asr**：tts 已带词级时间。

#### `get sfx`

```text
openfilm get sfx --out <name> --prompt <text> [--sec 0.5..22]
```

落盘：`assets/audio/sfx/`。

返回：
```json
{ "provider": "…", "src": "assets/audio/sfx/hit.wav", "dur": 1.8, "attack": 0.12, "peakDb": -3.1 }
```
- `sec` 只是请求值，实际 `dur` 以返回为准。
- `attack` / `peakDb` 仅在测得出时出现。

#### `get music`

```text
openfilm get music --out <name> --prompt <text> [--sec 3..300]
```

落盘：`assets/audio/music/`。

返回：
```json
{ "provider": "…", "src": "assets/audio/music/bed.mp3", "dur": 96.0 }
```
- 实际通常比 `--sec` 长；在 clip 的 `src` 上用 `#t=in,out` 截取需要的段。

#### `get asr`

```text
openfilm get asr --src <project sound|video> [--force]
```

| 选项 | 必填 | 说明 |
|---|---|---|
| `--src` | 是 | 项目内录音或带声音的视频 |
| `--force` | 否 | 即使已有较新的 `.vtt` 也重做 |

落盘：在 `--src` 旁边写同名 `.vtt`。

返回：
```json
{
  "src": "assets/audio/interview.mp4",
  "dur": 42.1,
  "text": "前 400 个字符",
  "textOmitted": 812,
  "transcript": "assets/audio/interview.vtt"
}
```
- 已有较新转录时返回 `skip: true` 与 `note`，不调用服务。
- 只在停顿 0.12 秒以上的地方切；不要按字符切。

#### `get cutout`

```text
openfilm get cutout --src <project picture> --out <name>
```

落盘：`assets/image/<out>.png`，背景透明，主体保留。

返回：
```json
{
  "provider": "…",
  "model": "…",
  "images": [
    { "src": "assets/image/person.png", "width": 1024, "height": 1536, "alpha": true }
  ]
}
```

#### `get image-search`

```text
openfilm get image-search --out <name> --prompt <text> [--n 1..8]
```

| 选项 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `--out` | 是 | — | 基础名；多张时追加 `_2`、`_3` |
| `--prompt` | 是 | — | 搜索词 |
| `--n` | 否 | 1 | 1–8；`--limit` 是别名 |

落盘：`assets/image/`。

返回：
```json
{
  "provider": "…",
  "images": [
    { "src": "assets/image/city.jpg", "width": 1920, "height": 1080, "source": "web", "credit": "…", "page": "https://…" }
  ],
  "asked": 2,
  "landed": 1
}
```

#### `get video-search`

```text
openfilm get video-search --out <name> --prompt <text> [--n 1..4] [--orientation landscape|portrait|square]
```

落盘：`assets/video/`。

返回：
```json
{
  "provider": "…",
  "clips": [
    { "src": "assets/video/wave.mp4", "dur": 8.4, "w": 1920, "h": 1080, "source": "web", "credit": "…", "page": "https://…" }
  ],
  "asked": 1,
  "landed": 1
}
```

#### `get image`

```text
openfilm get image --out <name> --prompt <text> [options]
```

| 选项 | 默认 | 取值 |
|---|---|---|
| `--ratio` | `3:2` | `16:9`、`9:16`、`1:1`、`4:3`、`3:4`、`3:2`、`2:3`、`21:9` |
| `--quality` | `low` | `low`、`medium`、`high`、`xhigh`、`max` |
| `--size` | `1k` | `1k`、`2k`、`4k` |
| `--transparent` | 关 | 开关；透明背景 |
| `--ref` | — | 项目内图片，可重复，最多 16 张 |
| `--mask` | — | 项目内 PNG；透明区域是要重画的部分 |
| `--markup` | — | 项目内图片；在上面画/写要改的地方 |
| `--format` | `png` | `png`、`gif`、`svg` |
| `--frames` | `9` | GIF 帧数，2–16 |
| `--frame-ms` | `200` | GIF 每帧毫秒，20–2000 |

落盘：`assets/image/<out>.<ext>`。

返回：
```json
{
  "provider": "…",
  "model": "…",
  "images": [
    { "src": "assets/image/cover.png", "width": 1536, "height": 1024, "alpha": false }
  ]
}
```

- `--format gif`：GIF 按影片时间循环播放，一轮时长 = `frames × frame-ms`。
- `--format svg`：矢量图，页面可以改它的形状元素。
- `--mask` / `--markup` 都要求第一张 `--ref` 作为底图。

#### `get video`

```text
openfilm get video --out <name> --prompt <text> [options] [--yes]
```

| 选项 | 默认 | 取值 / 说明 |
|---|---|---|
| `--duration` | 5 | 1–30 秒 |
| `--resolution` | 服务默认 | `360p`、`480p`、`720p`、`768p`、`1080p`、`2K`、`4K` |
| `--aspect-ratio` | 服务默认 | `16:9`、`9:16`、`4:3`、`3:4`、`1:1`、`21:9`、`9:21`、`3:2`、`2:3`、`adaptive` |
| `--first-frame` | — | 项目内图片，作为首帧 |
| `--last-frame` | — | 项目内图片，作为尾帧；必须同时给首帧 |
| `--input-reference` | — | 项目内图片，可重复；与首帧互斥 |
| `--video` | — | 项目内视频，可重复；用于改写 / 续写 / 参考 |
| `--audio` | — | 项目内录音；人物口型跟随它 |
| `--voice` | — | 项目内录音，可重复；指定说话人的音色 |
| `--force` | 关 | 同一请求也重新生成 |

确认：
- 默认必须在 Studio 里由人确认；没有页面可问时退出 `1`，提示人同意后加 `--yes`。
- 人拒绝或超时：退出 `1`，不要未经询问再次调用。
- 单次等待上限约 20 分钟（1200 秒）。

返回：
```json
{
  "provider": "…",
  "model": "…",
  "src": "assets/video/shot.mp4",
  "dur": 5.0,
  "hasAudio": true,
  "width": 1920,
  "height": 1080
}
```
- `previews` 可能由部分服务返回。
- 同一请求（同提示词、同参数、同输入版本）再次执行返回同一素材；`--fresh` 或 `--force` 才产生新的一版。

#### `get web-search`

```text
openfilm get web-search --query <text> [--query <text2>] [--query <text3>]
```

- `--query` 必填，最多 3 个，超出部分进 `ignored`。
- 只在 `OPENFILM_GET_WEB=1` 时列出/使用；通常用于自身没有 web 工具的 agent。

返回（单个查询）：
```json
{ "provider": "brave", "query": "…", "hits": [ { "title": "…", "url": "https://…", "excerpt": "…", "publishedAt": "…" } ] }
```
返回（多个查询）：
```json
{ "provider": "brave", "searches": [ { "query": "…", "hits": [] } ], "ignored": ["…"] }
```

#### `get web-fetch`

```text
openfilm get web-fetch --url <https://…> [--url <https://…>] [--url <https://…>]
```

- `--url` 必填，最多 3 个；只接受 `http` / `https`。
- 落盘：`assets/fetch/<站点>-<路径尾>-<hash>.md`。

返回（单页）：
```json
{ "provider": "…", "src": "assets/fetch/example-docs-a1b2c3.md", "url": "https://…", "title": "…", "chars": 8123, "head": "开头…" }
```
返回（多页）：
```json
{ "provider": "…", "pages": [ { "src": "…" } ], "failed": [ { "url": "…", "why": "…" } ], "ignored": [ "…" ] }
```
- 一页都没读到：抛错，退出 `1`。

#### `get call`

```text
openfilm get call --service <id> [--path /…] [--method GET|POST|PUT|PATCH|DELETE]
                     [--json '{"…":…}'] [--form name=value …] [--file name=path …]
                     [--body path] [--header 'Name: value' …] [--out name]
```

| 选项 | 说明 |
|---|---|
| `--service` | 必填；Studio Settings 里人配置的自有服务 id |
| `--path` | 相对服务 base URL 的路径，默认 `/`；可写 `{key}` 让 Studio 填 key |
| `--json` | JSON 请求体；与 `--form` / `--file` / `--body` 互斥 |
| `--form` | 表单字段，可重复 |
| `--file` | `名字=项目内路径`，可重复；multipart 上传 |
| `--body` | 项目内文件作为原始请求体 |
| `--header` | `Name: value`，可重复；禁止 Host / Content-Length / Connection / Transfer-Encoding |
| `--out` | 保存文件名；默认 `<service>-<时间戳>` |

返回是**文本**，不是 JSON：
- 文本响应 ≤ 上限：`<service> answered 200 (application/json):` 后接响应正文。
- 文本过长：保存到 `assets/<service>/<out>.json|txt`，返回路径与前 4000 字符。
- 二进制：保存到 `assets/<service>/<out>.<ext>`，返回路径与大小。
- 非 2xx：抛错，退出 `1`，正文截断后附在错误里。

#### `get my-media`

```text
openfilm get my-media [--prompt <text>] [--kind video|image|audio] [--limit 1..50] [--take <id>]
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `--prompt` | — | 按文件名、所在文件夹、生成时的 prompt 匹配 |
| `--kind` | 全部 | `video`、`image`、`audio` |
| `--limit` | 12 | 1–50；`--n` 是别名 |
| `--take` | — | 把该 id 的文件复制进当前项目 |

**关键限制：** 不按画面内容搜索，只按名字、文件夹、生成 prompt。想判断画面，用 `look`。

输出：
- 搜索：多行人类可读列表（id、名称、类型、大小、日期、使用它的项目）。
- `--take <id>`：`In the project as <path>. Use it as a clip's src in film.html.`
- 找不到：退出 `1`，提示可能被删除或磁盘未连接。

#### 免费库：`music-search`、`sfx-search`、`sticker`

```text
openfilm get music-search --prompt <text> [--sec <seconds>] [--limit 1..50] [--take <id>]
openfilm get sfx-search   --prompt <text> [--sec <seconds>] [--limit 1..50] [--take <id>]
openfilm get sticker      --prompt <text> [--limit 1..50] [--take <id>]
```

| 选项 | 说明 |
|---|---|
| `--prompt` | 搜索词；搜索时必填 |
| `--sec` | 期望时长（秒），大于 0、至多 3600；`music-search` 让至少这么长的结果排前，`sfx-search` 让接近该长度的排前 |
| `--limit` | 1–50，默认 8 |
| `--take <id>` | 复制进项目，并打印可用的 clip 标签 |

输出：
- 搜索：每个结果一行，含 id、名称、时长、速度 / 能量 / 是否循环、命中与缺失的提示词、试听文件。
- `--take`：声音进 `assets/`，贴纸进 `saved/openfilm/<id>/`；并打印 `clipTag` 形状的建议，如：
  `In film.html, on a sound track: <audio src="assets/…" ...>`。
- 贴纸是页面 clip，建议放在上层轨道。

### 4.7 `openfilm edit add`

```text
openfilm edit add <file…>
```

用途：把项目内已有的视频、图片、声音**按顺序追加**到时间线末尾。它不会创建素材，也不会改媒体文件。

| 输入 | 结果 |
|---|---|
| 视频 / 图片 | 放到最后一条“画面轨”的末尾；没有画面轨则新建一条 |
| 声音 | 放到最后一条“声音轨”的末尾；没有声音轨则新建一条 |
| 图片 | 作为 still，固定 4 秒（`#t=0,4`） |

拒绝：
- 文件不在项目内。
- 文件名含 `#` 或 `?`。
- `.html` 等不能作为素材的文件。
- 目标轨道 `locked`。
- 无法读取长度（视频 / 声音）。

轨道末尾无法确定时（该轨有页面 clip 且没有 `#t=`，或某文件读不出长度），新 clip 会放到该轨下方的新轨，从 0 开始。

输出（每行一个）：
```text
film.html#c7  assets/b-roll/city.mp4, 8.4 s from 12.0 s on track 2
```

退出码：无参数 `2`；`--help` `0`；写失败 `1`。

**不幂等：** 同一文件再执行一次会再追加一个 clip。批量导入前先读 `film.html` 确认没有重复。

### 4.8 `openfilm canvas`

```text
openfilm canvas                 # 读画布
openfilm canvas add <file…>     # 把项目文件放到画布上，排成一行
openfilm canvas apply <json|file|->   # 执行步骤
```

读画布：stdout 是 JSON：
```json
{
  "nodes": [ { "id": "n1", "kind": "image", "x": 0, "y": 0, "w": 320, "h": 180 } ],
  "edges": [ { "from": "n1", "to": "n2" } ]
}
```

`apply` 的输入是一个 JSON 数组（也可给 `.json` 文件路径，或 `-` 从 stdin 读）。**全部成功或全部不生效。**

步骤类型：

| op | 必填 | 说明 |
|---|---|---|
| `add` | `kind` | 加节点；`id` 可选但建议给，后续步骤用它引用 |
| `set` | `id` | 改节点字段 |
| `remove` | `id` | 删除节点及其连线 |
| `wire` | `from`、`to` | 连线 |
| `unwire` | `from`、`to` | 断线 |
| `version` | `id`、`path` | 把 `openfilm get` 生成的文件挂成该节点的最新版本 |

`add` 的字段：

| 字段 | 说明 |
|---|---|
| `kind` | `note`、`file`、`image`、`video`、`sfx`、`music`、`tts`、`cut`、`group` |
| `id` | ≤ 64 字符 |
| `text` | note 的文本 |
| `path` | file / 已有素材的路径 |
| `prompt` | 生成类节点的提示词 |
| `via` / `model` | 指定服务 / 模型 |
| `preset` | 画布预设 |
| `opts` | 生成参数对象（见下） |
| `name` / `color` | 显示名 / 颜色 |
| `x`、`y`、`w`、`h` | 位置与大小；不给 `x/y` 时放在输入节点右侧 |
| `group` | 所属 group 的 id |
| `inputs` | 上游节点 id 数组 |
| `around` | 围绕哪个节点摆放 |

`opts` 可用键：
`ratio`、`sec`、`frames`、`quality`、`mode`（`text` / `omni` / `first` / `firstLast` / `refs`）、`size`、`transparent`、`format`（`gif` / `svg`）、`gifFrames`（2–16）、`frameMs`（20–2000）、`mask`、`markup`、`count`（2 / 4）、`voice`、`style`、`effect`、`camera`。

输出：
```text
Done: added n1, n2. The board has 2 nodes and 1 wires; the person sees it now.
```
没有新增节点时是 `Done. The board has …`。

### 4.9 `openfilm color`

```text
openfilm color look   [clip…] [t|a-b] [--json]
openfilm color input  [clip…|all] [kind]
openfilm color balance <clip…|all>
openfilm color match  <clip…> --to <clip|picture>
openfilm color filter [clip…|all] [id|none] [strength]
```

clip 用 `film.html` 里的 `id`，或 `film.html#<id>`。`all` 表示所有有画面的视频 clip。

| 命令 | 作用 | 返回 |
|---|---|---|
| `look` | 测量成片：曝光、白点、饱和度、肤色、与前一个 clip 的跳变；生成看片图 | 人类可读行；`--json` 给结构化结果 |
| `input` | 读/设素材的输入变换（相机 log / HDR） | 行文本 |
| `balance` | 把灰度拉灰、中间调到常见曝光；写 `looks/shot-<clip>.ctf`，ASC CDL 名为 `balance` | 行文本 |
| `match` | 把各通道匹配到参考 clip / 图片；写 `looks/` 下的 ASC CDL | 行文本 |
| `filter` | 列出库滤镜，或给 clip 加一个滤镜及强度 | 行文本 |

`input` 的 kind：
`rec709`、`hlg`、`pq`、`apple-log`、`apple-log-2`、`sony-slog3`、`sony-slog3-sgamut3`、`arri-logc3`、`arri-logc4`、`canon-clog3`、`panasonic-vlog`、`fujifilm-flog`、`fujifilm-flog2`、`nikon-nlog`、`dji-dlog`、`bmd-film5`。

`filter` 的强度：0–100，省略为 100；`none` 移除。

结果写入 clip 的 `style`：`--of-lut` 链按顺序引用 `looks/…` 文件。**不要手工改这些 CTF**；改 grade 用命令，改画面用 `film.html`。

`look --json` 的形状（示意；字段随测量项出现）：
```json
{ "ok": true, "files": ["…png"], "clips": [ { "id": "c1", "luma": { "median": 0.42 }, "white": 6500, "saturation": 0.31 } ] }
```

## 5. `film.html` 完整规范

`film.html` 不是网页，是**声明式时间线**。它没有脚本、没有事件、没有动画状态；每一帧只由 `t` 决定。

解析与校验：`packages/openfilm/src/film-doc.mjs`（`readFilmFile` / `readFilm` / `parseFilm` / `filmHtml`）。

### 5.1 文件骨架

```html
<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=1920, height=1080">
  <link rel="stylesheet" href="styles/fonts.css">
  <style>
    @keyframes rise { from { translate: 0 40px; opacity: 0 } to { translate: 0 0; opacity: 1 } }
  </style>
</head>
<body>
  <section>
    <iframe src="title.html" id="title" at="0" style="left: 0px; top: 0px; width: 1920px; height: 1080px"></iframe>
  </section>
  <section>
    <video src="assets/video/city.mp4#t=2,10" id="city" at="1" style="left: 0px; top: 0px; width: 1920px; height: 1080px"></video>
  </section>
  <section>
    <audio src="assets/audio/music/bed.mp3#t=0,30" id="bed" at="0" volume="0.3"></audio>
  </section>
  <section>
    <track kind="captions" src="captions/film.zh.vtt" srclang="zh" label="中文">
  </section>
</body>
</html>
```

允许在 head 里的：`meta`、`link`、`style`、`title`、`base`（base 会被拒绝）、字体与 CSS。
**禁止：** `script`、`noscript`、任何在 clip 之外的可视元素或文本。

### 5.2 画面尺寸

```html
<meta name="viewport" content="width=1920, height=1080">
```

- `width` / `height` 必须是正整数字符串。
- 没有 viewport 时默认 1920×1080。
- 这是舞台像素；clip 的 `left/top/width/height` 都用这个坐标系。

### 5.3 轨道：`<section>`

- 每个 `<section>` 是一条轨道。
- **第一条轨道在最上层**，最后一条在最下层。
- 轨道没有类型；画面、声音、页面可以放在任意轨道。
- 同一轨道内的 clip 不能重叠。

| 属性 | 含义 |
|---|---|
| `hidden` | 该轨不画、不发声，且**不计入影片时长** |
| `muted` | 该轨的声音静音 |
| `locked` | 编辑器锁；`edit add` 会拒绝写入 |
| `id` / `class` / `title` / `lang` / `dir` / `data-*` / `aria-*` | 原样保留，不影响播放 |

字幕轨：
```html
<section>
  <track kind="captions" src="captions/film.zh.vtt" srclang="zh" label="中文">
</section>
```
- `kind` 只能是 `captions` 或 `subtitles`。
- `src` 必须是 `.vtt`。
- 字幕轨**只能有 `<track>`**，不能再有 clip；它也不计入影片时长。

### 5.4 clip 的四种元素

| 元素 | 类型 | 用途 |
|---|---|---|
| `<iframe>` | `page` | 一个网页；画面由 `window.film.frame(t)` 决定 |
| `<video>` | `video` | 视频文件；可带自己的声音 |
| `<img>` | `still` | 静态图片；必须给时长 |
| `<audio>` | `sound` | 声音文件；`<audio src="a.mp4">` 表示只取视频的声音 |

```html
<iframe src="title.html" id="title" at="0" size="1920x1080" style="left: 0px; top: 0px"></iframe>
<video src="assets/video/a.mp4#t=2,8" id="a" at="0" volume="1" speed="1" style="left: 0px; top: 0px; width: 1920px; height: 1080px"></video>
<img src="assets/image/cover.png#t=0,4" id="cover" at="3" style="left: 0px; top: 0px; width: 1920px; height: 1080px">
<audio src="assets/audio/vo/line.mp3#t=0,3.4" id="line" at="1" volume="1"></audio>
```

### 5.5 clip 属性

| 属性 | 适用 | 含义 |
|---|---|---|
| `src` | 全部 | 项目相对路径；可带 `#t=` 媒体片段 |
| `id` | 全部 | 唯一；不写时由文件名生成 |
| `at` | 全部 | 在影片上的开始秒数，默认 0 |
| `disabled` | 全部 | 不画、不发声，但仍占时长 |
| `speed` | video / sound | 0.1–100；页面和图片不能有 |
| `volume` | video / sound | ≥ 0；1 是文件原音量 |
| `muted` | video / sound | 等价于 `volume="0"` |
| `size` | page | 页面布局尺寸 `WxH`，正整数，≤ 8192 |
| `class` | 全部 | 给影片 CSS 用 |
| `style` | page / video / still | 只用于定位与外观；声音没有 `style` |
| `overrides` | 全部 | Studio 改动列表，JSON；`at` 条目只用于 page，`fade` 条目任何 clip 都可有 |

原样保留的属性：`alt`、`title`、`lang`、`dir`、`data-*`、`aria-*`。`class` 是一等属性，所有 clip 都可用。

**不要在 HTML 里写这些属性：**
`time`、`start`、`data-start`、`duration`、`end`、`track`、`width`、`height`、`rate`、`playbackrate`、`gain`、`autoplay`、`controls`、`loop`、`playsinline`、`preload`、`poster` 等。校验器会报错或给出替代写法。

### 5.6 时间与媒体片段

```text
src="a.mp4#t=2,6"      # 播放源文件的 2–6 秒
src="a.mp4#t=2"        # 从 2 秒到文件结尾
src="a.mp4#t=00:01:30,00:01:45"
```

- `at` 是**影片时间**；`#t=` 是**源文件时间**。
- 视频 / 声音：`length = (to - from) / speed`。
- 视频 / 声音不写 `#t=` 时，用文件自身时长；读不出时长则报错。
- 图片必须写 `#t=0,length`；没有长度的页面也必须写 `#t=0,length`。
- 有 `window.film.duration` 的页面，可用它作为自身长度，不必写 `#t=`。
- 页面也可用 `#t=in,out` 截取自身时间；`frame(t)` 收到的是**页面自身时间**（从 `from` 起算），不是影片时间。
- 所有时间按毫秒取整后保存。
- `disabled` 的 clip 仍计入影片时长；`hidden` 轨道不计入。

### 5.7 画面位置

只有这五个 CSS 属性决定位置，单位是舞台 px；`rotate` 是顺时针角度：

```html
style="left: 200px; top: 300px; width: 640px; height: 360px; rotate: 8deg"
```

| 属性 | 含义 | 默认 |
|---|---|---|
| `left` | 距舞台左边 | 0 |
| `top` | 距舞台上边 | 0 |
| `width` | 宽度 | 素材自身宽度 |
| `height` | 高度 | 素材自身高度 |
| `rotate` | 顺时针角度 | 0 |

- 只给 `width` 或 `height` 之一时，另一边按素材比例推算。
- 页面按 `size`（或自身尺寸）布局，再**等比适配并居中**到 box。
- 视频 / 图片的 box 就是它的显示区域；画面在 box 内怎么放由 `object-fit` 等 CSS 决定，默认 `contain`。

**禁止出现在 clip 的 `style` 里：**
`position`、`inset`、`right`、`bottom`、`margin`、`transform`、`translate`、`scale`、`z-index`、`visibility`、`display`；以及任何 `transition`。

原因：这些属性会让画面依赖历史状态或与影片自己的定位冲突，违反“画面 = f(t)”。

### 5.8 运动与 keyframes

运动用 CSS animation，写在 clip 的 `style`，keyframes 写在影片 `<style>`：

```css
@keyframes rise {
  from { translate: 0 40px; opacity: 0 }
  to   { translate: 0 0;    opacity: 1 }
}
```
```html
<iframe ... style="left: 0px; top: 0px; animation: rise .6s ease-out both"></iframe>
```

- 动画时间从 clip 的 `at` 开始，不是从影片 0 开始。
- 每个 clip 有 `--clip-length`，可用于“整段时长”的动画：
  `animation: zoom var(--clip-length) linear both`。
- `in` / `out` 动画可配合 `calc(var(--clip-length) - 0.4s)` 定位到结尾。

keyframes 里**可以**动：`translate`、`scale`、`rotate`、`opacity`，以及效果属性（`--fx-*`）。
keyframes 里**不可以**动：任何定位属性（`left`、`top`、`width`、`height`、`position`、`inset`、`right`、`bottom`、`margin`、`transform`、`z-index`、`visibility`、`display`）。

### 5.9 效果 `--fx-*`

效果是 CSS 自定义属性，clip 的 `filter` 读取它们；可直接写在 `style`，也可在 keyframes 中动画。

| 属性 | 单位 | 静止值 | 作用 |
|---|---|---|---|
| `--fx-blur` | px | 0 | 模糊 |
| `--fx-brightness` | % | 100 | 亮度 |
| `--fx-contrast` | % | 100 | 对比度 |
| `--fx-saturate` | % | 100 | 饱和度 |
| `--fx-hue` | deg | 0 | 色相旋转 |
| `--fx-grayscale` | % | 0 | 去色 |
| `--fx-invert` | % | 0 | 反相 |
| `--fx-glow` | px | 0 | 白色外发光 |
| `--fx-trim` | 数字 | 100 | 描边进度 |
| `--fx-z` | px | 0 | 沿 Z 轴位移 |
| `--fx-rx` / `--fx-ry` | deg | 0 | 绕 X / Y 轴旋转 |
| `--fx-ax` / `--fx-ay` | px | 0 | 旋转锚点（相对 box 中心） |

例：
```html
<video ... style="left: 0px; top: 0px; --fx-blur: 4px; --fx-saturate: 120%"></video>
```

### 5.10 页面契约（`<iframe>`）

页面必须暴露一个对象：

```js
window.film = {
  frame(t) { /* 画出 t 秒的完整画面，可返回 Promise */ },
  duration: 12,                 // 可选：页面自身长度，有限且 > 0
  ready: loadEverything(),       // 可选：Promise 或返回 Promise 的函数
  width: 480, height: 320,       // 可选：页面自身尺寸（CSS px）
  frameReadsOverrides: true,     // 可选：先应用 overrides 再调用 frame
};
```

| 字段 | 类型 | 含义 |
|---|---|---|
| `frame(t)` | 函数 | 画 `t ≥ 0` 的完整画面；`t` 是**页面本地秒数**，不是影片时间 |
| `duration` | 数字 | 页面自身长度；没有它页面就没有终点，必须靠 `#t=0,length` 指定 |
| `ready` | Promise / 函数 | 字体、图片、模型加载完；host 等它结束才调用 `frame` |
| `width` / `height` | 数字 | 页面自身 CSS 像素尺寸；不写则用 clip 的 `size` 或舞台尺寸 |
| `frameReadsOverrides` | 布尔 | 为真时 host 在 `frame` 前应用 overrides，页面可读取其 CSS 变量 |

**唯一规则：同一 `t` 必须得到同一画面**，与之前画过什么、调用顺序无关。

- 时间只从 `t` 读；不要用 `performance.now()`、`Date`、`Math.random` 决定画面。
- 每次重画完整画面；不要 `x += v` 累积状态。
- 用 GSAP 等库时，必须 `seek(t)` 或给显式起止值（`fromTo`），不能用会记录首次状态的 `to` / `from`。
- WebGL canvas 必须在 `frame` 内绘制，并用 `preserveDrawingBuffer: true`。
- host 在页面脚本运行前设置 `window.filmHost = { version: '0.1', name }`；存在时页面**不得自己播放**。
- 页面被当普通网页直接打开时（没有 `filmHost`），应自播放，示例见 `SPEC.md`。
- 页面本身**不发声**，也**不承载字幕**；声音与字幕都是 `film.html` 的 clip / track。

### 5.11 `overrides`

`overrides` 是人（或 Studio）对 clip 的改动，写在 HTML 属性里，值是 JSON 数组：

```html
<iframe src="title.html" id="title" at="0"
  overrides='[{"fade":[0.5,0.5]},{"at":"#subtitle","n":1,"text":"新标题","style":{"letterSpacing":"2px"}}]'></iframe>
```

两种条目：

1. **不带 `at`**：clip 自己的淡入淡出，只能有一个：
   ```json
   { "fade": [0.5, 0.5] }
   ```
2. **带 `at`**：页面内某个元素的改动，只有 `page` clip 能用：
   ```json
   {
     "at": "#title",
     "n": 1,
     "t": [20, 0],
     "s": 1.2,
     "r": 4,
     "style": { "color": "#fff", "--accent": "2" },
     "lock": true,
     "text": "新的标题",
     "split": { "by": "char", "animation": "rise .5s ease-out", "stagger": 0.04, "start": 0, "order": "forward" }
   }
   ```

| 字段 | 约束 | 含义 |
|---|---|---|
| `at` | 非空字符串，≤ 512 | CSS 选择器 |
| `n` | 整数 ≥ 1 | 第几个匹配；不写表示全部 |
| `t` | `[x, y]` | 平移，px |
| `s` | 数字 > 0，或 `[x, y]` | 缩放 |
| `r` | 数字 | 旋转角度 |
| `style` | ≤ 24 项；camelCase 或 `--custom`；值文本 ≤ 2000 或数字 | CSS 声明 |
| `lock` | 只能是 `true` | 编辑器锁，影片忽略 |
| `text` | 字符串 ≤ 2000 | 元素文本（仅纯文本元素） |
| `split` | 见下 | 按字符 / 词 / 行拆开做动画 |

`split`：
- `by`：`char` / `word` / `line`
- `animation`：CSS animation 简写，≤ 200 字符
- `stagger`：0–10 秒
- `start`：≥ 0 秒
- `order`：`forward` / `reverse` / `center` / `random`

overrides 在页面每帧画完后应用；`frameReadsOverrides: true` 时改为画前应用。

### 5.12 字幕

字幕是独立的 caption track，文件是 WebVTT：

```html
<section>
  <track kind="captions" src="captions/film.zh.vtt" srclang="zh" label="中文">
</section>
```

字幕时间从声音 clip 推导，不手写影片时间：

- 只有**可听见**的 clip 参与：`video` / `sound`，轨道未 `muted`，`volume > 0`，且未 `disabled`。
- 一条字幕行属于某个 clip，当且仅当它的某个词起点落在 clip 的 `#t=from,to` 内。
- 影片时间：
  ```text
  filmMs = at × 1000 + (sourceMs - from × 1000) / speed
  ```
- 说话人名字只在有多个说话人时显示。
- caption track 不计入影片时长，也不产生声音。

### 5.13 id、链接与路径

- `id` 在整部影片内唯一；不写时从文件名生成（`assets/audio/vo/02-turn.m4a` → `02-turn`）。
- 重复 `id` 是校验错误。
- 输出与文档里用 `film.html#<id>` 指代一个 clip；这是给人/agent 的链接，不是影片内跳转。
- `src` 是相对 `film.html` 的路径，一律 `/`。
- 文件名含 `#`、`?`、`%` 时必须 URL 转义：
  - `#` → `%23`
  - `?` → `%3F`
  - `%` → `%25`
- 含 `#` / `?` 的本地文件不要用 `edit add` 导入；先改名。
- 外部地址（`https:`、`data:`）原样保留，不做项目内文件检查。

### 5.14 常见校验错误与修法

| 你写的 | 报错 / 正确写法 |
|---|---|
| `time="2"` 或 `start="2"` | 源文件片段用 `src="a.mp4#t=2,6"`；影片起点用 `at="2"` |
| `data-start="2"` | `at="2"` |
| `duration="4"` / `end="6"` | `src="…#t=start,end"` |
| `width="640"` 属性 | 写进 `style="width: 640px"` |
| `rate="2"` / `playbackrate="2"` | `speed="2"` |
| `gain="0.3"` | `volume="0.3"` |
| `track="2"` / `data-track-index` | 把 clip 放进对应的 `<section>`；第一条在最上 |
| `autoplay` / `controls` / `loop` / `preload` / `poster` | 删除；影片自己播放 |
| 在 `film.html` 里写 `<script>` | 删除；代码放进独立的页面 clip（`<iframe src="…html">`） |
| `<base>` | 删除；路径相对 `film.html` |
| clip 外有文字或可视元素 | 删除；文字做成页面 clip |
| 同轨两个 clip 重叠 | 移到另一条轨道或调整 `at` / 时长 |
| 两个 clip 用同一 `id` | 改唯一 id |
| 图片 / 无 duration 页面没写长度 | `src="x.png#t=0,4"` |
| 未知 clip 属性 | 删除或改成上表对应写法 |
| `style` 里有 `position` / `transform` 等 | 只用 `left/top/width/height/rotate` |
| `transition` | 改用 CSS animation |
| keyframes 里动 `left/top/width/height` | 改用 `translate` / `scale` / `rotate` |
| 非 page clip 的 override 带 `at` | 只有页面 clip 能做元素级 override |
| 字幕轨里还有 clip | 字幕轨只能有 `<track>` |
| 舞台尺寸不是正整数 | 修正 viewport |

### 5.15 写回规则

优先用 `filmHtml(value, before)` 或 `edit add` / Studio ops 写回，而不是整文件重新生成：

- 未改动的文本、注释、缩进、属性顺序保持不变。
- 时间统一按毫秒取整。
- 已有 `id` 保持不变；新 clip 由 `clipIdFor(src, used)` 生成。
- 字段按固定顺序写出，便于 diff。
- 写完必须重新 `readFilmFile` 验证；不要假设写入一定成功。

## 6. 运行时语义

### 6.1 影片时长

```text
film.duration = max(0.001, 所有非 hidden 轨道上 clip 的最大结束时间)
```

- `hidden` 轨道不计入。
- caption track 不计入。
- `disabled` clip 仍计入。
- 页面有 `duration` 时用它的长度；没有则用 `#t=0,length`。
- 图片永远用 `#t=0,length`。

### 6.2 声音

- 可听见的 clip：`video`（未 `muted`、`volume > 0`）与 `sound`。
- `volume` 是线性增益；`1` 为原始电平。
- `fade` 的 `[in, out]` 在 clip 自身时间上做淡入淡出。
- 同一时刻多个声音叠加；`render --loudness` 对最终混音做 EBU R128 归一。
- 页面 clip 不发声；`window.film.audio` 会被 `look` 警告。
- 视频文件的画面与声音可以拆成两个 clip：`<video>` 与 `<audio src="同一个.mp4">`。

### 6.3 画面

- 每条轨道按顺序合成，第一条在最上。
- 页面 clip 的 `frame(t)` 完成后才截图；返回 Promise 会等待。
- 视频 clip 由 host seek 到源时间并等待 `seeked`，再截图。
- 图片 clip 在整段时长内保持不变。
- 同一 `t` 的重复绘制应一致；`look` 会用两种乱序各画一遍来验证。

### 6.4 缺文件与坏文件

- `look` 会明确报 `sound not found: …`。
- 视频 / 图片加载失败、字体加载失败、页面请求失败都会进 `✗`。
- 读不出时长：`look` / `render` 失败，提示用 `ffprobe` / `openfilm doctor` 检查。
- 页面没有 `duration` 且没给范围：`look` / `render` 退出 `2`，要求给 `t` 或 `a-b`。

### 6.5 预览与渲染的差别

| 项目 | `look` | `render` |
|---|---|---|
| 页面 | 直接打开并 seek | 多 worker 并行绘制 |
| 视频 | 浏览器解码；不支持的格式转码后看 | 同样转码后绘制 |
| 声音 | 混合后出波形 / 响度 | 混入输出文件 |
| 输出 | PNG 联系表 / 单帧 | mp4 / webm / mov |
| 用途 | 判断与自检 | 交付 |

## 7. Studio 内部 ops 与 HTTP

这一层**不是给 agent 的稳定 API**；CLI 与插件都通过它改时间线。理解它有助于判断并发、冲突和写入语义。

### 7.1 `editProjectFilm`

```js
editProjectFilm(root, baseRev, ops, { undo })
// → { text, rev, value, doc, rebased }
```

- `rev`：`sha256(text).slice(0, 16)`，用于显示与兼容旧调用。
- `baseRev`：调用者读到的版本。与当前不同时，除 `track-layout` 外，操作按 clip id 在当前文件上重放，返回 `rebased: true`；`track-layout` 遇到版本变化直接报冲突。
- 冲突：clip 或轨道已不存在、`track-layout` 遇到版本变化 → `EditError(kind: 'conflict')`。
- 非法：结果不是合法影片、操作字段不合法 → `EditError(kind: 'invalid')`。
- 写回时文件若已被改，会重新读取并再试，最多 10 次；仍冲突则报 “film.html keeps changing”。

`editProjectFilm` 的按 id 重放只用于 Studio 人工编辑与显式兼容路径。受控 Agent 写入（CLI `openfilm edit`、试剪提交与自动剪片）以完整 `filmHash` 做 CAS，经共享 `commitFilm` 协调器提交；基线过期返回 `base-stale`，不静默 rebase。完整契约见 [SPEC-024](superpowers/specs/2026-12-10-edit-ops-cli-design.zh-CN.md)。

### 7.2 op 类型

| op | 字段 | 作用 |
|---|---|---|
| `set` | `clip`、`field`、`value?` | 设置单个字段；`value` 为空则删除 |
| `move` | `clip`、`at`、`track?`、`newTrack?`、`newTrackAttrs?` | 移动 clip 到某轨某时间 |
| `insert` | `clip?` / `from?`、`at?`、`after?`、`track?`、`newTrack?`、`newTrackAttrs?`、`link?` | 插入新 clip 或复制已有 |
| `remove` | `clip` | 删除 clip |
| `split` | `clip`、`at`、`time`、`restTime`、`restId?`；或 `clip`、`left`、`right`、`rightId?` | 切开 clip |
| `props` | `edits: [{ clip, prop, value }]` | 批量改属性 |
| `fields` | `clip`、`fields` | 批量改字段 |
| `track` | `track`、`field`（`locked` / `hidden` / `muted`）、`value` | 改轨道标志 |
| `track-layout` | `at`、`from`、`to` | 重排轨道；旧 rev 上执行会冲突 |
| `reorder` | `from`、`to`、`clip?`、`below?`、`above?` | 调整顺序 |
| `captions` | `at`、`captions` | 写字幕轨 |
| `uncaptions` | `src` | 移除某字幕文件 |
| `keyframes` | `set: { name: string / null }` | 写 / 清 keyframes |
| `stage` | `w`、`h` | 改舞台尺寸 |

### 7.3 HTTP 端点

只在 `~/.openfilm/run.json` 存在且带 `x-studio-key` 时可用：

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `POST /api/get` | `{ folder, verb, args, via?, model?, yes? }` | `{ ok, text }` 或 `{ error, code }` |
| `POST /api/canvas` | `{ folder, ops?, by? }` | `{ ok, canvas: { nodes, edges }, added: [] }` |
| `GET /api/kept?folder=&agent=` | — | `{ id, line }` |
| `POST /api/kept/said` | `{ id }` | 标记已读 |

`run.json` 形状：`{ origin, key, version, pid }`。**agent 不应自己启动/直连 Studio**；用 CLI，让 CLI 处理端口、版本与确认。

## 8. MCP 连接器契约

### 8.1 它们是什么

连接器 = OpenFilm 插件目录里的 `.mcp.json`，指向服务商自己的**远程 Streamable HTTP MCP server**。人只需在 OpenFilm 里登录一次，之后所有 agent 通过本地门访问。

| 连接器 | id | URL |
|---|---|---|
| Adobe | `adobe` | `https://adobe-creativity.adobe.io/mcp` |
| Canva | `canva` | `https://mcp.canva.com/mcp` |
| Dropbox | `dropbox` | `https://mcp.dropbox.com/mcp` |
| Frame.io | `frameio` | `https://mcp.frame.io/v1/mcp` |
| Notion | `notion` | `https://mcp.notion.com/mcp` |
| Vimeo | `vimeo` | `https://mcp.vimeo.com/mcp` |

**这些不是剪片工具。** 它们用于素材存取、设计稿、评审、发布；时间线仍由 CLI + `film.html` 负责。

能力类别（**具体工具名必须以 `tools/list` 为准**，不要凭类别猜名字）：

| 连接器 | 典型能力类别 |
|---|---|
| Adobe | 素材库、设计稿、导出 |
| Canva | 设计列表、读取、导出 |
| Dropbox | 列目录、搜索、下载、上传 |
| Frame.io | 项目 / 资产、审片批注、上传新版本 |
| Notion | 搜索、读页面、写页面 |
| Vimeo | 视频列表、元数据、上传 |

不在这里写死逐工具参数表，是因为工具集会随账号、套餐、服务端版本变化；唯一可靠的契约是运行时 `tools/list` 返回的 `inputSchema`。

### 8.2 标准 MCP 调用

远端协议是标准 MCP。对任意外部客户端：

1. `initialize`：协商协议版本与能力。
2. `tools/list`：拿到 `{ name, description, inputSchema, annotations? }`。
3. `tools/call`（下面的 `search_files` **只是示意**，真实名称从 `tools/list` 取）：
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "tools/call",
     "params": { "name": "search_files", "arguments": { "query": "b-roll" } }
   }
   ```
4. 读结果：
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "result": {
       "content": [ { "type": "text", "text": "…" } ],
       "isError": false
     }
   }
   ```

规则：
- `arguments` 必须符合 `inputSchema`（含 `required`）；不要猜字段。
- 先用 `tools/list` 记下每个工具的 `name` 与 `inputSchema`；不同服务、不同版本的契约都可能变。
- `content[]` 可能含 `text`、`image`、`resource`；按 `type` 分支处理。
- 工具失败是**成功 JSON-RPC 响应**里的 `result.isError = true`，不是 HTTP 错误。
- `annotations.readOnlyHint === true` 是只读工具；其余调用前需要人确认。

### 8.3 app 自带 agent（Pi）的工具名

app 自带 agent（Pi）把连接器工具包一层；ACP / 其他 agent 拿到的是 MCP server 原始工具名，见 8.6。

```text
<server>_<tool>
```

- 只保留 `[A-Za-z0-9_-]`，其它字符替换为 `_`。
- 总长 ≤ 64 字符。
- 参数 schema：
  ```js
  { type: 'object', properties: tool.inputSchema.properties ?? {} }
  ```
- 执行：
  ```js
  client.callTool(tool.name, params ?? {}, { signal })
  ```
- 返回给模型：
  ```js
  { content: toLlmContent(result), details: {}, isError: result.isError === true }
  ```

### 8.4 本地门与鉴权

```text
http://127.0.0.1:<port>/<secret>/<connector-id>
```

- 每个请求带 secret 与 connector id；不匹配直接 404。
- 转发请求头：`accept`、`content-type`、`mcp-session-id`、`mcp-protocol-version`、`last-event-id`。
- 注入：`Authorization: Bearer <person's token>`。
- 回传响应头：`content-type`、`mcp-session-id`、`mcp-protocol-version`、`cache-control`。
- 401：刷新 token 后重试一次；仍失败返回 401，提示人重新登录。
- 服务不可达：502，JSON `{ error: "… could not be reached: …" }`。
- token 存在系统钥匙串；agent 永远看不到 token。

### 8.5 确认门

- 非只读工具调用前问人：`once` / `always` / `no`。
- `always` 只在本次 app 运行期间有效。
- 人选 `no` 时，返回：
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "result": {
      "isError": true,
      "content": [ {
        "type": "text",
        "text": "The person did not allow <tool> in <service> this time. Do not try it again unasked; say what you would have done."
      } ]
    }
  }
  ```
- 收到这段文本：停止重试，向人说明本来要做什么。

### 8.6 ACP / 其他 agent

- ACP 只在 `mcpCapabilities.http` 为真时传 http 类型的 MCP server；stdio 不通过这条门。
- Claude Code / Codex 等有自己的 MCP 配置；OpenFilm 的门只是把人的登录态借给它们，不改变它们自己的权限模型。

### 8.7 参数怎么从 `inputSchema` 来

`tools/list` 的一项（示意；真实名称与字段以服务端返回为准）：

```json
{
  "name": "search_files",
  "description": "…",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "…" },
      "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
    },
    "required": ["query"]
  },
  "annotations": { "readOnlyHint": true }
}
```

构造 `arguments` 的规则：

1. **只传 schema 里有的字段。** `required` 必须全给；可选字段只在需要时给。
2. **类型要对。** `integer` / `number` 用 JSON 数字，`boolean` 用 `true` / `false`，不要写成字符串。
3. **`enum` 只能取列出的值；有 `minimum` / `maximum` 时不要越界。**
4. **`oneOf` / `anyOf` 只选一个分支**，按该分支的字段传。
5. **ID、路径、游标来自上一次工具结果或当前项目**，不要自己编。
6. **`additionalProperties: false` 时不要加额外字段。**

对应的调用：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "search_files",
    "arguments": { "query": "b-roll", "limit": 20 }
  }
}
```

缺必填字段时不要猜：换一个工具，或明确告诉人这个工具需要什么。

### 8.8 返回值怎么读、怎么落盘

- 先看 `result.isError`。`true` 是**工具级失败**，读 `content[]` 里的文字说明；它不是 HTTP/传输失败。
- `content[]` 按 `type` 分支：
  - `text`：正文，直接读。
  - `image`：通常是 `data`（base64）+ `mimeType`；要用于影片时先保存成项目内文件。
  - `audio`：同 `image`，按 `data` / `mimeType` 落盘。
  - `resource`：读 `resource.uri` / `mimeType` / `text` 或 `blob`；需要时下载到项目。
  - `resource_link`：读 `uri` / `name` / `mimeType`；它是链接，不是已下载的文件。
- 不要假设一定有 `structuredContent`；以 `content[]` 为准。
- 工具返回的远程素材要先落到 `<project>/assets/` 或其他项目内路径，再让 `film.html` 的 `src` 指向它；不要把临时 URL 直接写进时间线。
- 工具返回的 ID、URL、版本号要原样保留，供下一次调用使用；不要重新拼。

### 8.9 每个连接器先找什么能力

下表是“搜索关键词”，不是工具名；真实工具名从 `tools/list` 取。

| 连接器 | 先在 `tools/list` 里找 | 典型输入（示意） | 典型输出（示意） | 进入剪片流程的动作 |
|---|---|---|---|---|
| Dropbox | search / list / download / upload | 路径、查询词、游标 | 文件元数据、下载内容 | 下载到 `assets/` |
| Frame.io | project / asset / comment / upload | 项目或资产 ID、文件 | 资产 URL、状态、批注 | 下载审片版本；上传新版本 |
| Vimeo | video / upload / metadata | 视频 ID、标题、隐私设置 | 视频 URL、ID、状态 | 拉取素材或发布成片 |
| Notion | search / page / database | 查询词、页面 ID、属性 | 页面块、数据库行 | 读脚本/清单；回写交付记录 |
| Canva | design / list / export | 设计 ID、导出格式 | 设计列表、导出 URL | 导出图片/页面到 `assets/` |
| Adobe | asset / library / export | 资产 ID、格式 | 资产、导出文件 | 取素材或设计稿 |

共同规则：先只读探测，再执行写入；写入类工具走 8.5 的确认门。

## 9. Agent 旅程（从被叫起到交付）

> 这一节按 agent 实际经历的顺序写，不是按 CLI 命令表写。它描述所有 agent 的共同旅程；DeepSeek（`ds`）、Claude Code、Codex、Qwen、Cursor 等走的是同一条路。模型差异只影响它是否遵守规则，不改变工具契约。

旅程不是每轮都全跑。按任务裁剪：

| 任务 | 最少要走的路 |
|---|---|
| 回答“这个片现在什么样” | 读 `film.html`，必要时 `look` 一帧；不写文件 |
| 小改一个点 | 读规则 → 读文件 → 改一个结构点 → `look` 改动附近 → 报告 |
| 从零做一段 | 读规则 → 盘点素材 → 落位 → `look` → 修正 → 必要时 `render` |
| 交付成片 | 上面全部 + `render` + `look --full` + 报告实际路径 |

### 9.1 进入项目时拿到的上下文

| 上下文 | 来源 | agent 看到什么 |
|---|---|---|
| 工作目录 | 宿主 `cwd` | 项目根，`film.html` 所在目录；所有命令都在这里跑 |
| 系统提示 | `SYSTEM_PROMPT.md` | 在 app 里：Studio 就在聊天旁边；在终端：先用 `openfilm open <folder>` 打开 Studio |
| 第一条消息 | `agentInstructions()` | 外部 agent 被告知：动手前先运行无参数 `openfilm`，并照它打印的内容做 |
| 技能列表 | `openfilm` / `openfilm skills` | 这个项目可用的 skills，以及每个 skill 依赖谁 |
| 技能正文 | `openfilm skill <name>` | `film` 是剪片规则；`media` 是素材规则；必须先整篇读 |
| MCP | `sessionSkills` | 只包含人在 Studio 登录过的外部连接器；不是剪片工具 |
| 环境变量 | 宿主 | app 内 agent：`OPENFILM_AGENT=app:<conversation>`、`OPENFILM_AGENT_NAME=<agent 名>`、`OPENFILM_RUN=<openfilm 的调用方式>`；外部 agent 至少要有可执行的 `openfilm`（或 `OPENFILM_RUN`） |
| Studio | 已打开 | 人的预览窗口；agent 的每次修改会实时播放，不需要先渲染 |

两条入口，行为不同但契约相同：

- **app 自带 agent（Pi）**：OpenFilm 的 system prompt 直接作为它的 system prompt；skills 列在后面，需要时读。
- **外部 agent（包括终端里的 `ds`、ACP agent）**：第一条消息要求它先运行 `openfilm`。无参数 `openfilm` 会打印 system prompt 加 skills 列表，退出 `0`；`openfilm --help` 只打印用法，不代替这一步。

如果宿主把 `openfilm` 放在特殊路径，`OPENFILM_RUN` 就是 agent 应该照抄的调用方式；不要假设 PATH 里的 `openfilm` 一定是这个 app 的。

**进入项目后的第一动作：**

```text
openfilm
```

期望：stdout 是工作说明和 skills 列表；退出 `0`。然后按任务读 skill：

```text
openfilm skills
openfilm skill film
openfilm skill media
```

`film` 必须在制作、修改、查看影片之前整篇读；`media` 必须在找音乐、音效、贴纸、旁白、图片、视频、转录之前读。skill 的文件夹是只读的：要用的文件复制进项目。

### 9.2 第一轮：先读，不写

第一轮只做四件事：

1. 确认当前目录是项目：有 `film.html`；没有就先 `openfilm open .`，不要凭空创建第二份时间线。
2. 读当前 `film.html`：几条 `<section>`、顺序（第一条在最上层）、已有 clip 的 `id` / `at` / `#t=` / 时长、`locked` / `hidden` / `muted` 轨道、`overrides`、字幕轨。
3. 看 `assets/` 里已有什么，避免重复下载或覆盖人的素材。
4. 用人的语言复述你要做什么；只有“猜错会浪费人的时间或钱”时才问。

不要在没读 `film.html` 的情况下假设项目是空的。人可能已经在 Studio 里剪过、锁过轨道、改过 `overrides`。

### 9.3 接单：把一句话拆成可执行字段

| 人说的话 | agent 要定的字段 | 落到哪里 |
|---|---|---|
| “做成 30 秒” | 总时长、每段 `at` 与 `#t=` | `film.html` 的 clip 时间 |
| “竖屏 / 方形” | viewport 宽高、页面 `size` | `<meta name="viewport">`、页面布局 |
| “加旁白” | 文本、音色、语言 | `get voice` → `get tts` → `<audio>` + `.vtt` |
| “配乐 / 音效” | 情绪、时长、是否有原声 | `get music-search` / `get sfx-search` / `get music` / `get sfx` |
| “加字幕” | 跟随哪条声源 | 同名 `.vtt` + caption track；不要手写字幕 |
| “用我拍的素材” | 文件名 / 文件夹 / 生成 prompt | `get my-media` → `--take` |
| “节奏快一点” | 保留区间、`speed` 或剪切点 | 同一文件的多个 `#t=`，或 `speed` |
| “给我文件” | 格式、范围、响度 | `render` |

“改什么”只改什么：人没指到的部分，视为已确认，保持原样。

### 9.4 素材：先免费、再自有、最后付费

固定顺序，不要一上来就调用付费生成：

| 顺序 | 命令 | 何时用 | 关键限制 |
|---|---|---|---|
| 0 | `openfilm get` | 先看这台机器现在能做什么 | 无参数只列能力，不产生费用 |
| 1 | `openfilm get my-media …` | 人自己的素材、以前生成过的素材 | 只按名字、文件夹、生成 prompt 搜；不按画面内容搜 |
| 2 | `get music-search` / `sfx-search` / `sticker` | 免费、离线、CC0 库够用 | 结果会说命中和缺失的提示词 |
| 3 | `get voice` / `tts` / `asr` / `music` / `sfx` / `image` / `video` / `web-search` / `web-fetch` | 需要原创、精确贴合画面、或库里没有 | 用人在 Studio 选的服务和模型 |
| 4 | `get call` | 人配置的自有服务 | 返回是文本，不是 JSON；非 2xx 退出 `1` |

操作要点：

- `--take <id>` 把选中的结果复制进项目，并打印怎么在 `film.html` 里用；以它打印的路径为准。
- `--out` 是**名字**，不是路径；落盘位置由动词决定（如 `assets/audio/vo/`、`assets/image/`、`assets/video/`）。
- 长采访、口播先用 `get asr --src <项目内音视频>` 读词，再决定剪哪里；不要逐帧猜内容。
- `get tts` 的产物已经带词级时间，**不要**再跑 `asr`。
- `get video` 默认要人在 Studio 确认；没获同意不能加 `--yes`。人拒绝或超时：退出 `1`，停止，不要换个提示词偷偷重试。
- 付费请求超时或没下载：用**完全相同的命令**再跑一次（同输出名、同提示词、同模型、同输入文件）。`--fresh` / `--force` 是“再做一版”，只有人明确要新版本时才用。
- `--via` / `--model` 只在人要求，或人选的模型做不了这件事时用；用了要告诉人用了哪个、为什么。

### 9.5 落位：两条写时间线的路

**路 A：追加，用 `openfilm edit add`。**

```text
openfilm edit add <file…>
```

- 只追加，不创建素材，不改媒体文件。
- 视频 / 图片进最后一条画面轨；声音进最后一条声音轨；没有就新建。
- 图片固定 4 秒（`#t=0,4`）。
- 不幂等：同一文件再跑一次会再追加一个 clip；批量前先读 `film.html`。
- 成功时每行打印 `film.html#<id>  <file>, <时长> from <at> on track <n>`；把这个 `#id` 当作定位依据。

**路 B：精确编排，直接改 `film.html`。**

适用：要指定轨道、指定 `at`、裁切、重叠、转场、keyframes、页面 clip、字幕轨。

写之前和写之后都必须遵守：

1. **写前立刻重读** `film.html`；人可能在上一轮之后改过。
2. **一次只改一个结构点**：加一个 clip、挪一个 clip、换一个 `src`，不要整文件重写。
3. **保留** `locked` 轨道、`overrides`、已有 `id`、人的注释、caption track。
4. **同轨不重叠**；只有必须同时出现（淡入淡出叠化）才用两条轨。
5. **素材裁切用 `#t=in,out`**，不要切文件、不要重编码；变速用 `speed`，不要重做媒体。
6. **图片必须有 `#t=0,length`**；页面 clip 必须有 `window.film.frame(t)`，且同一 `t` 必须同一画面。
7. **页面不发声、不承载字幕**；声音是独立 `<audio>` / `<video>` clip，字幕来自同名声学文件旁的 `.vtt`。
8. **写后重读并校验**：结构、时间、文件是否存在；再进入 `look`。

### 9.6 看片：`look` 是 agent 的眼睛

每次结构修改后，先看改动附近，不要直接看全片：

```text
openfilm look 12.5          # 一个时刻，全尺寸
openfilm look 12-16         # 一段
openfilm look 8.4-8.8 26.5  # 多个时刻，一张联系表
openfilm look               # 全片联系表 + 声音 + 自检
```

读结果的方式：

| 标记 | 含义 | agent 的动作 |
|---|---|---|
| `✓` | 通过 | 继续 |
| `!` | 可疑，但可能是设计 | 判断是否有意；有意就保留并在交付时说明 |
| `✗` | 硬错误 | 必须修；修完对同一时刻重跑 `look` |

硬规则：

- **同一 `t` 两次画得不一样**，是硬错误；修页面的 `frame(t)`，去掉历史状态和自循环。
- 文本被裁切、同轨重叠、缺文件、字体没加载，都要在交付前修掉。
- 有声音时看波形和响度；口播内容先看 `asr` 的词，再看画面。
- 不要在没有 `look` 的情况下说“看起来没问题”。
- `look` 是一次回合：一次能判断清楚的，不要拆成十次；一个关键时刻很重要时，单独看一帧。

注意边界：**`look` 是“一致性/物理量”的眼睛，不是“语义/审美”的眼睛。** 它不会告诉你镜头切点是否落在音乐上、原声是否被删、这个镜头是否“精彩”。一次真实混剪的复盘见 `openfilm-agent-editing-atomic-model.zh-CN.md` §11。

### 9.7 人机协作：Studio 是共同编辑面

- Studio 会实时播放 agent 的修改；**人要求文件之前不要 `render`**。
- 人可能在任何时候直接改 `film.html`。每次写前重读，写后重新校验。
- CLI 在 stderr 打印 `✎` 开头的 kept note，表示人在 Studio 改过、Studio 保留了人的版本；不要覆盖，按新内容重新应用你的改动。
- 同一项目不要并行写 `film.html`；一个 agent 写完，另一个再读。
- 只改人要求的或指到的；其余保持原样。
- 付费生成、`get video`、外部服务的非只读工具，都要过人这道门。人拒绝时停止，不要未经询问再试；说明你本来要做什么。
- 回复用人的语言，几行，讲工作本身；不贴代码、命令、路径，除非人问。用 Markdown 链接指回项目文件，例如 `[音乐](assets/music.mp3)`、`film.html#t=12.5`。

### 9.8 渲染与交付

只有人明确要文件时才渲染。

```text
openfilm render 0-6        # 先小范围试片
openfilm render            # 全片
openfilm render --loudness=-14   # 发布向成片
```

- 发布向成片默认 `--loudness=-14`，除非人指定 `-16`（播客）或 `-23`（广播）。
- 全片输出在 `<project>/<folder>.mp4`；范围输出在 `.film/cache/render/`。
- 渲染中断（崩溃、休眠）后用**相同选项**再跑，会续渲；故意取消会清掉分块。
- 渲染后 `openfilm look --full` 检查白闪、跳帧、静止、黑场；需要时再 `--loudness=-14` 检查混音。
- 交付时报告**实际输出路径**和检查结果；不要凭记忆声称成功。

### 9.9 外部连接器分支

只有任务真的需要 Dropbox、Frame.io、Notion、Adobe、Canva、Vimeo 时才走 MCP。

```text
tools/list                 # 先看工具名、描述、inputSchema
tools/call                 # 按 schema 传参
```

- 在 app 自带 agent（Pi）里，OpenFilm 把工具名包成 `<server>_<tool>`，只保留 `[A-Za-z0-9_-]`，最长 64 字符；ACP / 其他 agent 由自己的 MCP 客户端命名。两条路都以运行时 `tools/list` 的 `name` 与 `inputSchema` 为准。
- 返回形状：`{ content, details: {}, isError }`；`content` 是内容块列表，不要假设是 JSON。
- `annotations.readOnlyHint === true` 是只读工具；其余调用前要人确认。
- 人拒绝时的固定语义：`The person did not allow <tool> in <service> this time. Do not try it again unasked; say what you would have done.`
- MCP 不负责改时间线；时间线仍然只走 `film.html` 与 `openfilm` CLI。

### 9.10 停止条件

| 条件 | agent 应该做什么 |
|---|---|
| 当前目录不是项目 | 退出码 `2`；`openfilm open .` 或回到项目根，不要新建平行项目 |
| 读不到 `film.html` / 规则冲突 | 停止，向人说明缺什么；不要凭猜测剪 |
| 素材找不到、服务未连接 | 告诉人要在 Studio 连接哪个服务；不要伪造路径 |
| 付费动作失败 / 额度不足 | 停止；不要连续重试付费动作 |
| 人拒绝确认 | 停止；说明本来要做什么；不要未经询问再试 |
| `✗` 未解决 | 不要渲染、不要交付；先修 |
| 人同时改了同一处 | 重读并按新版本重新应用；不要覆盖 |
| `render` 失败 | 先 `look` 同范围；再查 ffmpeg / 显存 / workers；不要声称已交付 |

### 9.11 旅程总表

| 阶段 | Agent 的问题 | 动作 | 证据 / 产物 | 停止条件 |
|---|---|---|---|---|
| 进入项目 | 这是哪个片？ | 读 `film.html`、项目结构 | 轨道、clip、id、时长 | 不是项目 |
| 读规则 | 这个片怎么剪？ | `openfilm`、`skill film`、`skill media` | skill 全文 | 规则冲突 |
| 接单 | 人到底要什么？ | 拆成时长、画幅、声音、字幕、素材、交付 | 一段可执行计划 | 猜错会浪费钱 |
| 找素材 | 素材从哪来？ | `my-media` → 免费库 → `get` | `src`、receipt | 未连接 / 额度不足 |
| 改时间线 | 放哪条轨、几点？ | `edit add` 或改 `film.html` | `film.html#id` | 同轨重叠 / 锁定轨 |
| 看片 | 画面对吗？ | `look` 单帧 / 范围 / 全片 | PNG、联系表、自检行 | `✗` 未解决 |
| 协作 | 人改了吗？ | 重读文件、看 kept note | 新内容、`✎` | 并发冲突 |
| 交付 | 要文件吗？ | `render`、`look --full` | mp4 / webm / mov 路径 | 渲染失败 |

### 9.12 一次最小回合的调用序列

```text
openfilm                              # system prompt + skills；退出 0
openfilm skill film                   # 整篇读；改片前必须
openfilm skill media                  # 找素材前必须
# 读取 film.html，确认轨道、clip、id、locked、overrides
openfilm get                          # 现在能做什么
openfilm get my-media --prompt "..." --kind video
openfilm get my-media --take <id>     # 复制进项目
openfilm edit add assets/video/xxx.mp4   # 或直接改 film.html
openfilm look 0-6                     # 看改动附近
openfilm render 0-6                   # 只有人要文件时
openfilm look --full                  # 交付前检查
```

`get` 各动词的必填参数、落盘位置和返回 JSON 见第 4.6 节；`render` 的编码与路径见第 4.4 节；`look` 的模式见第 4.3 节。

## 10. 剪片主流程编排

### 10.1 标准闭环

```text
1. 确认项目根（含 film.html）
2. openfilm open .
3. 读 film.html：轨道、已有 clip、id、时长
4. 找素材：my-media → 免费库 → 付费 get
5. 落位：edit add（快速追加）或直接写 film.html（精确控制）
6. look：先看改动附近的范围，再看全片
7. 修正 film.html / 素材
8. render 小范围试片 → render 全片
9. 交付输出路径
```

### 10.2 每种内容放哪里

| 内容 | 做法 |
|---|---|
| 实拍 / 生成视频 | `<video src="…#t=in,out" at="…">` |
| 图片 / 定格 | `<img src="…#t=0,length" at="…">` |
| 标题、字幕卡、图表、动态图形 | 独立 `.html` 页面 + `<iframe>` |
| 旁白 | `get tts` → `<audio>` |
| 音乐 / 音效 | `get music` / `get sfx`，或免费库 `--take` |
| 字幕 | caption track + `.vtt`（由 tts/asr 生成） |
| 调色 | `openfilm color` 写 `looks/` + clip 的 `--of-lut` |

### 10.3 修改策略

- **追加素材**：优先 `openfilm edit add`，它会选轨、算末尾、打印 `film.html#id`。
- **精确编排**：直接改 `film.html` 的 `<section>` 与 clip 属性；一次只改一个结构点。
- **文字与运动**：写独立页面 clip，不在 `film.html` 里写脚本。
- **不要整文件重写**：保留人改过的内容；用局部编辑或 `filmHtml(value, before)`。
- **每次结构修改后重读文件**：`edit add` 与 Studio 都可能改了 rev。

### 10.4 自检节奏

1. 结构改完：`openfilm look <改动附近范围>`。
2. 有 `✗`：读错误，修 `film.html`，对同一时刻重跑 `look`。
3. 有 `!`：判断是否有意（静止画面、黑场、平坦色块可能是设计）。
4. 全片：`openfilm look` 看 12 帧联系表与波形。
5. 交付前：`openfilm look --full`（需先 render）或直接检查 render 输出。

### 10.5 失败处理

| 现象 | 处理 |
|---|---|
| `✗ sound not found` | 修 `src`，或用 `get` 重新落素材 |
| `!` 同轨重叠 | 移到新轨，或改 `at` / 时长；播放未定义，按硬问题处理 |
| `✗` 页面同一 t 两次不同 | 修 `frame(t)`，去掉历史状态 |
| `✗` 文本被裁切 | 改 box 尺寸 / 字号 / 页面布局 |
| `✗` 字体加载失败 | 修 `@font-face` 路径，或 `ready` 中显式 `document.fonts.load` |
| `render` 失败 | 先 `look` 同范围；再查 ffmpeg / 显存 / workers |
| `get` 未运行 | 读 stderr；不要盲目重试付费动作 |
| 编辑冲突 | 重读 `film.html`，按新 rev 重新应用 |
| 人生成任务被拒绝 | 停止；向人说明本来要做什么 |

## 11. 能力边界

### 11.1 没有的能力

| 需求 | 现状 |
|---|---|
| 按画面内容搜索个人素材 | 没有；`my-media` 只按名字、文件夹、生成 prompt |
| 自动镜头切分 / 场景检测 | 没有 CLI 动词；只能 `look` 看帧后手动切 |
| 自动去静音 / 去口头禅 | 没有；靠 `.vtt` 的停顿信息手动剪 |
| 说话人分离（diarization） | 没有；字幕的 speaker 只在 provider 返回时才有 |
| 人脸聚类 / 人物识别 | 没有 |
| 个人素材的节拍检测 | 没有；免费音乐库有 bpm 元数据 |
| 图片内容描述模型 | 没有；判断画面用 `look` |
| agent 模板市场 | 没有；只有 skills |
| 用 MCP 直接改时间线 | 没有；MCP 只连外部服务 |
| 在 `film.html` 里写脚本 | 不支持；代码必须放进页面 clip |

### 11.2 能做好的事

- 确定性画面：同一 `t` 同一画面，可并行渲染、可断点续渲。
- 精确时间线：毫秒级 `at` / `#t=`，同轨不重叠。
- CSS 运动：keyframes、`--clip-length`、效果属性。
- 声音与字幕：tts 自带词级时间，asr 生成 VTT，caption track 跟随剪辑。
- 交付编码：H.264 / VP9 / ProRes，透明输出，响度归一。

## 12. 源码索引

| 文件 | 读它了解 |
|---|---|
| `packages/openfilm/bin/openfilm.mjs` | 命令分派、全局选项、范围、退出码、help |
| `packages/openfilm/studio/client.mjs` | `get` 参数解析、Studio 启动、canvas 调用、kept 提示 |
| `packages/openfilm/studio/server/get.mjs` | `get` 动词表、参数校验、执行、receipt、落盘 |
| `packages/openfilm/studio/server/media-library-get.mjs` | `my-media` 搜索与 `--take` |
| `packages/openfilm/src/library-search.mjs` | `music-search` / `sfx-search` / `sticker` |
| `packages/openfilm/src/look.mjs` | `look` 的所有模式、自检、输出格式 |
| `packages/openfilm/src/render.mjs` | 渲染参数、编码器、输出路径 |
| `packages/openfilm/src/render-resume.mjs` | 10 秒块、≥16 块、14 天保留 |
| `packages/openfilm/src/film-doc.mjs` | `film.html` 解析、校验、时间、定位、写回 |
| `packages/openfilm/src/film-doc.d.mts` | `FilmDoc` / `FilmClip` / `FilmOverride` 类型 |
| `packages/openfilm/src/timeline.mjs` | 运行时 seek、时长、声音混合 |
| `packages/openfilm/plugins/edit/add.mjs` | `edit add` 的选轨与追加 |
| `packages/openfilm/plugins/canvas/canvas.mjs` | `canvas` 命令与步骤 |
| `packages/openfilm/plugins/canvas/add.mjs` | `canvas add` 排布 |
| `packages/openfilm/studio/server/ops.mjs` | 所有 op 类型与 `EditError` |
| `packages/openfilm/studio/server/film.mjs` | `editProjectFilm`、rev、冲突 |
| `packages/openfilm/studio/server/captions.mjs` | 字幕时间映射 |
| `packages/openfilm/studio/server/canvas.mjs` | 画布节点 / 连线模型 |
| `packages/openfilm/studio/server/custom-services.mjs` | `get call` 的请求构造与返回 |
| `packages/openfilm/plugins/color/grade.mjs` | `color` 命令与输入变换 |
| `packages/openfilm/SPEC.md` | 页面契约、帧即函数、字幕规范 |
| `packages/openfilm/SYSTEM_PROMPT.md` | agent 工作方式与人的优先级 |
| `packages/openfilm/src/system-prompt.mjs` | 按 app / terminal 切片 system prompt |
| `packages/openfilm/manual/film/SKILL.md` | 影片制作技能 |
| `packages/openfilm/manual/media/SKILL.md` | 素材获取技能 |
| `apps/desktop/src/pi-connectors.mjs` | 连接器工具包装、schema、结果 |
| `apps/desktop/src/connectors.mjs` | 本地门、token、确认、转发 |
| `apps/desktop/src/agent-skills.mjs` | skills 与 MCP 如何注入一个 agent session |
| `apps/desktop/src/pi-agent.mjs` | app 自带 agent 的 Pi harness 与 session |
| `apps/desktop/src/agents.mjs` | ACP 与 http MCP 能力 |
| `packages/openfilm/plugins/*/.mcp.json` | 连接器 URL |

---

**一句话：** 剪片主流程的原子能力在 `openfilm` CLI 与 `film.html`；MCP 只是外部服务连接器。把 `film.html` 当作唯一时间线事实源，用 `look` 验证每一帧，用 `render` 交付。
