# project_wingman 全流程测试报告（DSH test-fish）

> 日期：2026-11-21
> 分支：`feat/design-docs-landing`（worktree `.claude/worktrees/feat+design-docs-landing`，基线 `715c3a6`）
> 约束：只在分支/worktree 内操作；没有读取、合并或改动主检出里未提交的修复。

## 1. 结论

- 用 DSH 的 `test-fish` provider（模型 `deepseek-v4-1-flash-261017`）在 `project_wingman` 上跑通了
  canvas → 素材导入 → `film.html` 剪辑 → 调色 → `look --json` → `render --loudness=-14` → 再次验证的全流程。
- 最终成片：`project_wingman.mp4`，182 MB，109.433s，1920×1080，30fps；响度 **-14.3 LUFS / -1.7 dBTP**；`look --full` exit 0（8 条提示均为设计/源素材/未跑 ASR，已逐条解释）。
- 媒体层的三条虚构 key 调用（image / TTS / ASR）全部得到真实 403，CLI 退出码 1、错误文本可读、没有重试、没有产生素材。
- canvas 的“调用服务”落在真实节点字段上：21 个 `make=image` 节点带 `via=test-403`、`model=img`；21 个 `make=video` 节点按顺序接入 cut。
- 本轮发现并修复了一个真实产品 bug（模型菜单的后台探测没有带 DSH 的 `--patch` overlay），新增回归测试并通过。
- 工具调用统计见 §6；会话内 82 次调用、9 次失败（7 次 canvas 脚本 + 2 次 render 终止后的 `find`），均无未解决阻塞。agent 启动的 render 因 1440p 长 GOP 源过慢并在 35s 处遇 ffmpeg SIGSEGV，由宿主用 1080p 代理接管完成（§7）。
- **平台价值验证（不是“写了个 bug 平台”）**：修复后菜单真实列出 `test-fish`，DSH 会话实际模型与菜单一致；媒体 provider v2 对 image/TTS/ASR 三种能力都走到真实 HTTP 入口并统一报 403；canvas 的服务选择写在真实节点字段（`via`/`model`），不是文案；最终由同一 CLI 产出可播放的 1080p 成片。

## 2. 环境

| 项 | 值 |
| --- | --- |
| DSH provider | `test-fish`，`api: anthropic-messages`，`baseURL: https://ark.cn-beijing.volces.com/api/compatible` |
| DSH model | `deepseek-v4-1-flash-261017`（overlay 的 `agent-default-model` 与 `acp` 都指向它） |
| overlay | `~/.config/OpenFilm Dev/harness/dsh-acp.patch.yml` |
| key | `TEST_FISH_API_KEY`（只记录变量名，不记录值） |
| 媒体 mock | `http://127.0.0.1:4760/v1`，provider `test-403`，虚构 key（只记录后四位），所有请求返回 403 |
| 项目 | `/mnt/g/bin/video_ai/video_ai_project_optimized/project_wingman` |
| 旧片备份 | `/tmp/wingman-previous-1795270095/`（旧 film.html 与 canvas.json，未覆盖原素材） |
| 桌面端 | Electron dev flavor，Playwright 驱动；chat 会话实际模型可在 composer 看到 `deepseek-v4-1-flash-261017` |

## 3. 平台入口与模型切换

- 统一模型平台（Claude Code / Codex / DSH）能列出 DSH 的 provider、当前默认模型、key 来源；key 只显示来源与后四位。
- 切换 DSH provider 后，overlay 被重写，`agent-default-model` 与 `acp` 都指向 `test-fish/deepseek-v4-1-flash-261017`。
- 实际聊天会话的 `session/new` 返回的 model option 就是 test-fish；composer 显示 `deepseek-v4-1-flash-261017`。

## 4. 本轮修复

### 4.1 模型菜单探测没有带 DSH overlay（真实 bug，已修复）

- 现象：overlay 保存后，模型菜单仍列出 `deepseek-official/deepseek-v4-flash` 等默认模型；选中后真实会话拒绝：
  `This agent no longer offers ["deepseek-official","deepseek-v4-flash"]. Choose a model again.`
- 根因：共享后台 catalog 的 `openProbeSession` 启动 DSH 时没有传 `launchHarness` 的 `--patch` 与 key 环境，
  探测到的是 DSH 自带 profile 的模型；真实会话带 overlay，两者不一致。
- 修复：`apps/desktop/src/local-agents-ipc.mjs` 的 `openProbeSession` 传入 `args` / `extraEnv`；
  `apps/desktop/src/main.mjs` 在 `harness.save` 后刷新 `deepseek` 的 catalog。
- 回归测试：`apps/desktop/src/local-agents-ipc.test.mjs` 用假 DSH 验证探测参数与上报模型；修复前失败、修复后通过。
- 提交：`f2969c2 fix(desktop): the model menu probes DSH with its saved overlay`。

### 4.2 其他已在分支内的修复

- 应用内置 provider 后弹窗不关闭 → 成功后关闭。
- 非 ASCII key 进入 HTTP header 触发 `ByteString` 错误 → 保存/探测前拒绝并给出可读错误。
- `harness:probe` 只允许已保存的 provider / sealed key / 仍被 profile 引用的环境变量。

## 5. 小闭环结果

### 5.1 Canvas

- 结果：78 个节点、63 条边、6 个分组（段1 起飞 … 段6 击落与脱离）。
- 结构：29 个 note、21 个 `make=image`、21 个 `make=video`、1 个 cut；21 条 video→cut 边（order 0..20）。
- 服务选择：21 个 image 节点均为 `via=test-403, model=img`，`preset=storyboard`；未实际生成。
- head note 最初写的是旧 `usedService=fal.ai`，与节点不一致；本轮已通过 `canvas apply` 改为 `via=test-403 / model=img`，并注明视频节点只是计划。

### 5.2 媒体层 403

| 命令 | 退出码 | 输出首行 | mock 命中 |
| --- | --- | --- | --- |
| `openfilm get image --via test-403 --model img --out probe403 --prompt test` | 1 | `The media gateway answered 403: {"error":{"message":"invalid api key (mock 403)","type":"authentication_error"}}` | `POST /v1/image` |
| `openfilm get tts --via test-403 --model tts --out probe-voice --text 测试 --voice v1` | 1 | 同上 | `POST /v1/tts` |
| `openfilm get asr --via test-403 --model asr --src assets/vo/1_brief.mp3 --force` | 1 | 同上 | `POST /v1/asr` |

mock 日志显示请求带 `Authorization`（`auth:true`），每次调用前有 `/v1/models` 能力探测。

### 5.3 剪辑

- `film.html`：21 个 `<video>`，全部带 `#t=` 裁剪；4 个 speed、14 个 volume、7 个 muted、12 个 fade。
- 21 个镜头首尾相接：0.0 → 109.433s，无重叠/空洞。
- 4 个慢源（dogfight_a、dogfight_b、fall、headon_pass：含 2560×1440 / 60fps / 1890×1080 长 GOP）改用 `assets/derived/` 的 1080p、`-g 15` 代理；原始 `assets/` 文件未改动。其余 10 个源仍用原文件。
- 声音：9 条 VO + 1 条 BGM（`daredevil.flac#t=70,179.433`，volume 0.45，fade 2s/4s）。
- 字幕：`captions/zh.vtt`，57 行，含 STYLE 与 `<v>` 说话人；时间戳已修正（不再出现 `00:00:83.000` 这类秒数越界）。

### 5.4 调色

- 先量后调：2/22/40/60/80/100s 六帧的 mean/sd/RGB/saturation。
- 统一 look：`.grade { filter: contrast(1.12) saturate(0.90) brightness(0.96) sepia(0.06) hue-rotate(-6deg) }`。
- 两档例外：`.g-bright`（s9，偏亮）与 `.g-flat`（s11/s12/s13/s21，偏灰）。
- 稳定性：同一 t 两次绘制哈希一致；`look` 报 `6 frames draw …`。

### 5.5 发布

- `openfilm look --json`：`ok=true`，`duration=109.433`，`mix={lufs:-16.9, dbtp:0.1}`。
- warnings（4 条，均为 `source-audio-dropped`）：s5/s6/s15/s18 的源视频有静音音轨但被 muted；按设计保留静音，靠 VO/BGM。
- `openfilm render --loudness=-14`：agent 内两次启动（libx264，bwrap 无 GPU）在 1440p 长 GOP 段落只有约 0.25 fps；dmesg 还显示 **ffmpeg SIGSEGV（`vf#0:0`，signal 11）**，崩在 1050 帧（35.0s，dogfight_a 段），单独解码 `dogfight_a` 0–6s 正常，说明不是源坏帧。改用 `assets/derived` 1080p 低 GOP 代理后，宿主以 `h264_nvenc` 完成。
  结果：`project_wingman.mp4`，182 MB（190,487,562 B），109.433s，1920×1080，30fps，H.264 + AAC 2ch，13.9 Mbps；3283 帧，924.5s。
  响度：源混音 -16.9 LUFS（`look --json` 报 0.1 dBTP；render 的响度分析报 0.8 dBTP，测量点不同）→ 归一后 **-14.3 LUFS / -1.7 dBTP**（目标 -14）。
  独立复核：`ffmpeg -filter_complex ebur128=peak=true` → I=-14.3 LUFS，true peak=-1.7 dBFS，LRA=11.2 LU。
- `openfilm look --full --loudness=-14`：exit 0，逐帧看完；8 条提示，均有解释：
  - `black` 31.6–32s、47.1s、66.1s、82.3s：四段之间的 0.4s 淡出/淡入到黑，设计如此。
  - `jumping frame` 31.63s：同一淡入淡出边界的 1–2 帧。
  - `white flash` 35.2s、35.5s、96.6s：源素材加力/阳光高光。
  - `no transcript beside it`：还没对成片跑 ASR，不是错误。
- 人工抽帧（2/40/60/90/105s）：非黑帧，字幕、调色、VO/BGM 正常；dogfight_a/b 源画面是山地/云层，与“海面”文案有差异（§9）。

## 6. 工具调用统计

会话日志口径（`.film/logs/local-7arwm3k2ck.jsonl`，agent 被停止前的完整 turn）：**82 次工具调用**。

| 工具 | 次数 | 用途 |
| --- | ---: | --- |
| bash | 66 | 盘点、canvas、403、film.html、look/OCR、render、诊断 |
| write | 3 | `canvas_build.py`、`film_build.py`、`.film/report.md` |
| job_output | 12 | 轮询后台 look / render |
| job_list | 1 | 查看后台任务 |

按主用途归类（一条命令可能跨类，取主用途；完整 82 条见附录 A）：

| 用途 | 次数 | 典型命令/动作 |
| --- | ---: | --- |
| canvas 分镜 | 14 | `openfilm canvas`、`canvas apply`、21 镜脚本、校验节点/边 |
| 403 媒体测试 | 1（内含 3 个服务调用） | `openfilm get image/tts/asr --via test-403` |
| look / 看片 / 稳定性 | 6 | `openfilm look 2 22 40 60 80 100`、两次哈希、`look --json` |
| 剪辑构建 | 3 + 1 write | `film_build.py`、film.html、zh.vtt |
| 素材盘点 | 3 | `ffprobe` 批量、README/剧本目录 |
| OCR / 画面统计 | 6 | `identify`、`convert`、`tesseract psm11` |
| render / 发布 | 2（均过慢被宿主终止） | `openfilm render --loudness=-14` |
| 诊断 / 进度 | 18 | `find` chunk、`ps`、`free`、`du`、时间戳 |
| 后台任务轮询 | 13 | `job_output` / `job_list` |
| 其他 | 16 | 读 SPEC/源码、provider 配置、日志、清锁 |

失败 9 次：canvas 生成脚本 7 次（`/tmp` 跨调用丢失 2 次、段号 KeyError 3 次、apply JSON/参数 2 次），render 被终止后的 `find` 2 次（exit 2，目录被清理）；没有未解决的失败。

最终渲染由宿主在同一项目上执行一次（`openfilm render --loudness=-14 --workers 1`，复用/重建 chunk），不计入 agent 的 82 次。

Turn A（研究/计划，22:09–22:14）另有 33 次工具调用（读 skills、盘点素材、探测 canvas/provider），未计入本表；两轮合计 115 次。Turn A 的逐条记录在 `agent-thoughts-all.md` 的 A 部分。

## 7. 运行中发现的问题

1. **bash 工具的 `/tmp` 每次调用都是新的**：DSH 的 bash 在 `bwrap --tmpfs /tmp` 里跑，跨调用的 `/tmp/make_canvas.py`、`/tmp/canvas-now.json` 会消失。教训：脚本与中间产物放项目目录。
2. **bash 有 PID namespace**：agent 看不到宿主上的 render 进程（`ps` 只有自己），只能靠 job 输出/产物文件判断。
3. **1440p 长 GOP 源逐帧 seek 过慢 + ffmpeg 崩溃**：`dogfight_a`、`dogfight_b`、`fall`、`headon_pass` 是 2560×1440 / 60fps / 长 GOP；软件 WebGL 下 CSS filter + 逐帧 seek 只有约 0.25 fps，单个 7s chunk 要 10+ 分钟。
   - 更严重的是 dmesg 记录到 **ffmpeg SIGSEGV（`vf#0:0`，signal 11）**，位置在 1050 帧（35.0s，dogfight_a 的 s8）；单独解码 `dogfight_a` 0–6s 正常，排除源坏帧。
   - 处理：用 ffmpeg 生成 `assets/derived/` 下的 1080p、`-g 15` 低 GOP 代理（原文件未改动），把 `film.html` 的对应 4 个源指向代理，再以 `h264_nvenc` 重渲；完成 182MB 成片。
   - 这是本轮最有价值的“工具/工作流修复”：不是模型错，是素材编码、沙箱无 GPU 与 ffmpeg 编码链路的组合限制。
   - 进一步确认：agent 的 bash 跑在 `bwrap --dev /dev` 的沙箱里，看不到 `/dev/nvidia*`，所以 agent 启动的 render 是软件 WebGL + libx264；宿主进程能访问 GPU，最终 render 使用 `h264_nvenc`（CQ 18）。同一项目、同一 CLI，沙箱内外速度差异很大。
4. **test-fish 模型不支持图片输入**：`read_image` 失败；agent 改用 ImageMagick 统计 + tesseract OCR 验证画面/字幕。
5. **canvas 节点 kind 是 `image`/`video`**，不是 `picture`；服务选择字段是 `via`/`model`。
6. **VTT 生成脚本** 一度写出 `00:00:83.000`（秒 >59），已修正。
7. **模型菜单 stale pick**：overlay 保存后旧模型选择仍留在 localStorage，已由 catalog 刷新丢弃（§4.1）。

## 8. 原型覆盖关联

对照 `docs/superpowers/research/OpenFilm-用户旅程与Agent旅程-单页原型.html`：

- 本轮实测覆盖：`ACQ.IMAGE/VOICE`（服务选择、403 路径）、`APLN.PLAN`（canvas 计划）、`AEDIT.ADD/TRIM/MOVE/SPEED`（film.html）、`AUTH.FRAME`（look）、`AFIN.COLOR/VOL/VTT`、`AVAL.LOOK/FULL/LOUD/RENDER`。
- 仍未覆盖：`OBS.SNAP`、`PER.INDEX`、`PLN.DIFF/GATE`、`EDIT.TXN`、`FIN.DUCK`、`VAL.MAN`（与既有覆盖报告一致）。

## 9. 证据

- `project_wingman/.film/canvas.json`（78 节点/63 边；head note 已改为 test-403/img）
- `project_wingman/film.html`、`captions/zh.vtt`
- `project_wingman/.film/logs/local-7arwm3k2ck.jsonl`（本轮完整工具调用）
- `project_wingman/.film/agent-thoughts-all.md`（两轮原始 thinking：Turn A 23 段/33 次调用 + Turn B 79 段/82 次调用，246KB）
- `project_wingman/.film/agent-thoughts-summary.md`（中文阶段导航与关键决策）
- `project_wingman/.film/agent-thoughts-turn1.md`、`agent-thoughts.md`（分轮）
- `project_wingman/.film/report.md`（agent 自述交付说明）
- `project_wingman/.film/mock403.log`（403 请求与 auth 证据）
- 渲染成片：`project_wingman/project_wingman.mp4`（182 MB，109.433s，1920×1080，30fps）
- 成片 12 帧联系表 + 波形：`project_wingman/.film/cache/look/project_wingman-0-109.433s.png`
- 成片抽帧：`/tmp/final-2.jpg`、`final-40.jpg`、`final-60.jpg`、`final-90.jpg`、`final-105.jpg`

### 已知限制（人工看帧发现）

- `dogfight_a` / `dogfight_b` 的源画面是山地/云层，不是剧本写的开阔海面；本版按“可用素材优先”剪，未用生成补海面。若必须严格海上背景，需要在 canvas 的 picture 节点真正调用图像服务重做背景（本轮只做 403 适配，不生成）。
- 片头/片尾没有片名卡；字幕是单条全片 VTT，不是逐 VO 的独立字幕文件。

## 附录 A：82 次工具调用逐条记录

> 来自 `.film/logs/local-7arwm3k2ck.jsonl`；`job_output`/`job_list` 是 DSH 的后台任务轮询。命令只保留首行，完整参数在会话日志里。

| # | 工具 | 状态 | 用途 / 命令 |
| ---: | --- | --- | --- |
| 1 | bash | ok | Inventory assets with duration and tracks |
| 2 | bash | ok | Read project notes and list references |
| 3 | bash | ok | Read current canvas node ids |
| 4 | bash | ok | Inspect configured provider ids |
| 5 | bash | ok | Check audio fade support in spec |
| 6 | bash | ok | Read clip overrides spec |
| 7 | bash | exit 1 | Generate and apply canvas storyboard |
| 8 | bash | exit 2 | Re-read old canvas and apply storyboard |
| 9 | bash | exit 2 | Build and verify 21-shot canvas |
| 10 | write | ok | write（import json, sys） |
| 11 | bash | exit 1 | Apply canvas plan and verify |
| 12 | bash | exit 2 | Fix segment mapping and apply canvas |
| 13 | bash | ok | Check live canvas node count |
| 14 | bash | exit 1 | Diff canvas file and live board ids |
| 15 | bash | exit 2 | Apply canvas using live board and verify |
| 16 | bash | ok | List old canvas nodes with kinds and groups |
| 17 | bash | ok | Apply canvas removing group last |
| 18 | bash | ok | Inspect canvas schema and wires |
| 19 | bash | ok | Check shot nodes and edges |
| 20 | bash | ok | Run three 403 provider probes and record results |
| 21 | write | ok | write（import os, json） |
| 22 | bash | ok | Generate film.html and captions |
| 23 | bash | ok | Inspect film tail and captions |
| 24 | bash | ok | Fix VTT timestamps and run first look |
| 25 | bash | ok | Inspect contact sheet dimensions and OCR captions |
| 26 | bash | ok | Read look options |
| 27 | bash | ok | Render six single frames for color measurement |
| 28 | bash | ok | Measure luminance, contrast, RGB and saturation |
| 29 | bash | ok | Apply per-clip grade and re-look |
| 30 | bash | ok | Measure graded frames |
| 31 | bash | ok | Measure highlight and shadow clipping |
| 32 | bash | ok | OCR frames to verify captions |
| 33 | bash | ok | OCR bottom caption area |
| 34 | bash | ok | OCR captions with contrast boost |
| 35 | bash | ok | Verify frame stability and record look JSON |
| 36 | bash | ok | Read render help and verify canvas edges |
| 37 | job_output | ok | 等待/查看后台任务 |
| 38 | job_output | ok | 等待/查看后台任务 |
| 39 | bash | ok | Render final film at -14 LUFS |
| 40 | bash | ok | Validate timeline, audio, captions and file references |
| 41 | job_output | ok | 等待/查看后台任务 |
| 42 | bash | ok | Check render progress and processes |
| 43 | job_output | ok | 等待/查看后台任务 |
| 44 | job_list | ok | 等待/查看后台任务 |
| 45 | bash | ok | Check render logs |
| 46 | job_output | ok | 等待/查看后台任务 |
| 47 | bash | ok | Check for render output chunks |
| 48 | bash | ok | Look for render processes |
| 49 | bash | ok | Count tool calls from session log |
| 50 | job_output | ok | 等待/查看后台任务 |
| 51 | bash | ok | Find recent render cache files |
| 52 | bash | ok | Inspect seek cache progress |
| 53 | job_output | ok | 等待/查看后台任务 |
| 54 | bash | ok | Check render progress timestamps |
| 55 | bash | ok | Check frame cache |
| 56 | bash | ok | Locate render command source |
| 57 | bash | ok | Read render command implementation |
| 58 | bash | ok | Find render handler code |
| 59 | bash | ok | Read render/look dispatch |
| 60 | bash | ok | Find film render implementation |
| 61 | bash | ok | Search render function across source |
| 62 | bash | ok | Read render start and progress |
| 63 | bash | exit 2 | Check render chunks again |
| 64 | bash | ok | Check CPU/memory and render resume state |
| 65 | bash | ok | Read pre-render look summary |
| 66 | write | ok | write（# project_wingman 交付说明） |
| 67 | bash | ok | Check render chunk progress |
| 68 | job_output | ok | 等待/查看后台任务 |
| 69 | job_output | ok | 等待/查看后台任务 |
| 70 | bash | exit 2 | Check render chunk count |
| 71 | bash | ok | Inspect dogfight_b and fall streams |
| 72 | job_output | ok | 等待/查看后台任务 |
| 73 | bash | ok | Check render progress |
| 74 | job_output | ok | 等待/查看后台任务 |
| 75 | bash | ok | Inspect render resume state after kill |
| 76 | bash | ok | Read resume.json keys |
| 77 | bash | ok | Resume final render at -14 LUFS |
| 78 | job_output | ok | 等待/查看后台任务 |
| 79 | bash | ok | Check render state and timestamps after second kill |
| 80 | bash | ok | Check OOM and memory limits |
| 81 | bash | ok | Test decode of dogfight_a problem area |
| 82 | bash | ok | Clear stale render lock and partial chunk |
