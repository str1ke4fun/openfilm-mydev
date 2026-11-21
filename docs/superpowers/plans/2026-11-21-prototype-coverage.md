# 原型一致性核对（J1–J12，48 + 48 原子）

> 对照物：`docs/superpowers/research/OpenFilm-用户旅程与Agent旅程-单页原型.html`
> 当前基线：`feat/design-docs-landing`（OpenFilm 0.4.0 + 本轮改动）
> 结论先说：**原型是产品/交互设计稿，不是可执行的测试套件；现有自动化测试不是逐原子覆盖。** 下面是“功能实现 / 自动化测试”两张状态，避免把“代码里有”说成“测试覆盖了”。

## 1. 人类泳道（J2–J6，48 原子）

原型的人类原子按域为 `PRJ.*`（项目）、`MED.*`（素材）、`CAN.*`（画布）、`EDT.*`/`VIS.*`（剪辑/画面）、`COL.*`（调色）、`OUT.*`（导出）。这些是 OpenFilm 0.4 已有的 Studio 能力，本轮没有重写；本轮只新增了聊天里的模型平台和媒体 provider 路由，不改变人类时间线操作。

| 域 | 原型原子 | 功能实现 | 自动化测试 |
| --- | --- | --- | --- |
| J2 项目 | `PRJ.OPEN/LIB/META/REPO/TRASH/VERS` | 有：`projects.mjs`、`recycle-bin.mjs`、`history*` | `studio/server/projects.test.mjs`、`recycle-bin.test.mjs`、`history*.test.mjs`；**不是**每个按钮的 UI 测试 |
| J2 素材 | `MED.IMPORT/LINK/PROXY/RELINK/TRANS/LIB` | 有：`media-*.mjs`、`proxies.mjs`、`library*.mjs` | `media-*`、`proxies`、`library*` 的单测；导入/重链的 UI 行为只有部分覆盖 |
| J3 画布 | `CAN.NOTE/NODE/WIRE/VER/SEND/CHAR` | 有：`plugins/canvas`、`canvas*.mjs` | `canvas.test.mjs`、`canvas-*` 等；服务调用/节点版本的 UI 未逐项自动测 |
| J4 剪辑 | `EDT.PLACE/TRIM/MOVE/SPLIT/SPEED/FLAGS` | 有：Studio 时间线；`ops.applyOps` | `ops.test.mjs`、`timeline-*`、`feedback-editing` 等（Playwright 有负载 flake） |
| J4 画面 | `VIS.CUT/CROP/XFORM/MASK/KEY/BEAUTY` | 有：帧、裁切、变换、遮罩、关键帧、人像效果 | `studio/ui/src/lib/*`、`video-effects`、`effects-preview` 等；部分需要本地模型/素材 |
| J4 调色 | `COL.INPUT/BAL/CURVE/LUT/MATCH/SCOPE` | 有：`plugins/color`，LUT 文件 | `plugins/color/test/grade.test.mjs`、`grade.test.ts` 等 |
| J5 审片 | 放映/批注（原型 J5） | 有：`plugins/screening` | 有插件代码；没有逐原子 UI 自动化 |
| J6 导出 | `OUT.VIDEO/ALPHA/COVER/SIDE/NLE/PROJECT` | 有：`exports.mjs`、`fcpxml.mjs`、`nle.mjs`、`covers.mjs` | `exports*`、`fcpxml`、`nle-*`、`covers` 等；覆盖较好，但不是原型按钮级 |

**判断：** 人类泳道的功能面基本与原型一致（原型 J12 自己也标“大部分已落地”）；**自动化测试覆盖是代码/契约级的，不是 48 个 UI 原子的逐项验收**。要“逐原子一致”，还需要一套 Playwright 旅程测试，本轮没有做。

## 2. Agent 泳道（J7–J12，48 原子）

状态来自 `docs/openfilm-roadmap.zh-CN.md` 的逐项核对，加上本轮新增：

- ✅ 有：代码里有且 agent 能用
- ◐ 半：有但粒度不够/只有 Studio 能用
- ✗ 缺：没有
- ＋：本轮新增或加强

| 域 | 原子 | 状态 | 说明 / 本轮 |
| --- | --- | --- | --- |
| AOBS | `OBS.FILM` | ✅ | 读 film.html |
| AOBS | `OBS.SNAP` | ✗ | 没有一次拿全项目状态的 `snapshot --json` |
| AOBS | `OBS.ASSET` | ◐＋ | 本轮加 `inspect`/`manifest`（L0/L1、role、duplicate），但还没有素材板 UI/coverage 计算 |
| AOBS | `OBS.CAP` | ✅ | 字幕/转写文件 |
| AOBS | `OBS.VER` | ✅ | 自动版本 |
| AOBS | `OBS.LOCK` | ✅ | locked 轨/人改优先 |
| APER | `PER.PROBE` | ✅ | ffprobe |
| APER | `PER.ASR` | ◐ | 整文件 ASR；没有 `--range` 区间转写 |
| APER | `PER.SHEET` | ✅ | `look` 联系表 |
| APER | `PER.AUDIO` | ◐ | 只有峰值/LUFS；没有 beats/人声/音乐分段 |
| APER | `PER.LIGHT` | ◐ | `look --full` 有白闪/跳帧/静止，但只有人类文本；本轮 `look --json` 把部分 warning 结构化 |
| APER | `PER.INDEX` | ✗ | 没有镜头/声音索引原子 |
| AACQ | `ACQ.MINE/LIB/SEARCH/IMAGE/VOICE/VIDEO` | ✅ | 项目媒体、免费库、搜索、图片/语音/视频；本轮媒体 provider v2 增加能力路由、候选和回退 |
| APLN | `PLN.BRIEF` | 引导 | 只在系统提示/skill 里 |
| APLN | `PLN.KEEP` | ✗ | 没有 preserve 清单文件 |
| APLN | `PLN.DIFF` | ✗ | 没有破坏性 diff |
| APLN | `PLN.PLAN` | ✗ | 没有 plan/plan.approve |
| APLN | `PLN.ASK` | 引导 | 只靠提示词 |
| APLN | `PLN.GATE` | ◐ | 只有付费视频确认 |
| AEDIT | `EDIT.ADD` | ✅ | `edit add` |
| AEDIT | `EDIT.TRIM/MOVE/SPEED` | ◐ | agent 只能手写 film.html 手算时间 |
| AEDIT | `EDIT.OPS` | ◐ | `applyOps` 内部有，CLI 没有稳定入口 |
| AEDIT | `EDIT.TXN` | ◐ | 原子写/baseRev 有，opId 幂等/单事务撤销没有 |
| AEDIT | `EDIT.SPLIT` / `REMOVE --ripple` / `DETACH` / `STASH` / `SNAP` | ✗ | 原型/诊断要求，尚未开放 |
| AAUTH | `AUTH.FRAME/PAGE/DET/MOTION/OVER/CANVAS` | ✅ | 帧、页面、确定性、运动、覆盖、画布 |
| AFIN | `FIN.COLOR/BAL/LUT/VOL/VTT` | ✅ | 调色/平衡/LUT/音量/词级 VTT |
| AFIN | `FIN.DUCK` | ✗ | 没有区间音量/duck |
| AFIN | `FIN.ENV` | ◐ | 环境声/源音轨盘点不完整 |
| AVAL | `VAL.LOOK/FULL/LOUD/RENDER/COLLAB` | ✅ | look/full/响度/续渲/人优先 |
| AVAL | `VAL.LOOK --json` | ✅＋ | 本轮新增：`openfilm look --json`（含 7 类 warning） |
| AVAL | `VAL.MAN` | ✗ | 没有交付 manifest（路径/规格/来源/未做项） |

## 3. 本轮新增能被原型对应的点

| 原型点 | 本轮实现 | 测试证据 |
| --- | --- | --- |
| Agent 选择媒体服务/provider | 媒体 provider v2：扁平 provider、能力匹配、`--via/--model/--fallback`、accepted 守卫 | `providers/media/**` 106+ 单测；`get-route`、`providers-flat` |
| Agent 机器可读看片 | `openfilm look --json`（overlap/out-of-range/missing-media/source-audio-dropped/reference-used/not-analyzed/synthetic-disclosure） | `look-json.test.mjs`、`look.test.mjs` |
| Agent 素材盘点 | `openfilm inspect`/`manifest`、role、sha256/duplicates | `inspect.test.mjs`、`manifest.test.mjs` |
| 模型/服务管理 | 本轮新增的统一模型平台：Claude Code / Codex / DSH 的 provider、active model、key 来源、切换、测试、导入 CC-switch | `model-platform.test.mjs`（8）+ 实际 Electron 验证 |
| 服务调用失败可解释 | 虚构 key 的 `test-403`：image/TTS/ASR 均返回 403 并以退出码 1、可读错误展示 | 本轮手工 + `/tmp/mock403.log` 记录 |

## 4. 结论

- **功能点覆盖**：人类 J2–J6 的大部分能力已有；Agent 侧仍缺 `OBS.SNAP`、`PER.INDEX`、`PLN.*`、`AEDIT.*` 的 CLI 化/事务化、`FIN.DUCK`、`VAL.MAN` 等。本轮补齐了 `OBS.ASSET`（部分）、`VAL.LOOK --json`，并加强了 `ACQ` 的 provider 路由。
- **测试覆盖**：现有测试与原型**不是一一对应**；大量测试是后端/工具契约，原型的人类按钮级旅程没有完整自动化。报告里的“2629 tests”不能解释成“96 个原型原子全部通过”。
- **下一步如果要做“逐原子一致”**：按 J1–J12 建 Playwright 旅程测试（每个原子一个可重复脚本），并把上面标 ✗/◐ 的项作为功能 backlog。
