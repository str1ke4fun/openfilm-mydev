---
id: RES-023
type: research
status: 已实测
date: 2026-12-02
related: [SPEC-014, SPEC-017, SPEC-018, SPEC-019, SPEC-022, RES-021, RES-022]
---

# 其余设计文档中可验证项的实测

> 日期：2026-12-02
> 口径：`feat/R-511-rea-capability-transfer` @ `cf8640b` 工作树；ffmpeg 9.0.1（gyan.dev）；Node v24.19.0；Windows 11 + Git Bash。
> 方法：先扫 `docs/superpowers/specs/` 的「实现进展 / 开放问题 / 风险 / 待实测」，再挑出**不依赖人工标注、不依赖外部 harness、本机可跑**的项做实测。工作文件在 `.dev/`，未提交。
> 图例：✅ 通过｜◐ 部分/有偏差｜❌ 未通过｜⏸ 本机不可验证。

## 0. 结论

1. **SPEC-014 §11.1 的打包最高风险已解除。** `pnpm check:pack` 通过；`openfilm` 的发布包不再声明 `@openfilm/breakdown` 依赖，而是由 `prepack` 把 `packages/breakdown/src` 同步到 `vendor/breakdown/src`。把 tarball 解包后直接运行 `bin/openfilm.mjs breakdown status` 成功，说明发布形态不依赖私有 workspace 包。`sync-breakdown --check` 也确认 vendored 副本与源一致。
2. **SPEC-014 §11.2 的打开延迟达标，但“首屏卡可见”在这台项目上不等于“素材库可用”。** `project_wingman` 上 `status/open/find` 的 `costMs` 为 247–327 ms、墙钟 0.64–1.03 s，远低于 10 s；但当前覆盖率只有 **1/25**，而 `.film/cards.json` 里存的 `index` 摘要仍写着 `done 28/28`。素材目录重组后，旧卡按路径已对不上，只有 1 个文件靠 fp 命中。UI 应以 `coverage` 为准，并在摘要与现状不一致时提示重建。
3. **SPEC-014 §11.4 的“两套镜头切分”仍是真实差异。** 在 3 段硬切素材上，Canvas 的 `shotTimes` 给出 `[0, 2.0, 4.0]`，卡片 `shots` 给出切点 `[1.95, 3.95]`（差 50 ms，等于半帧/一帧的 scdet 时间戳口径）；在无切点的 10.1 s 素材上，Canvas 回退为 4 张均匀剧照 `[0, 2.53, 5.05, 7.57]`，卡片则只有 1 个镜头。两者语义不同、实现未共享。
4. **SPEC-017 M1 的全宽条带/黑边不变量成立。** 合成视频实测：整幅宽条带 → `tracks: []`、`rejectedBands: 1`、警告 `full-frame-band`；上下黑边 → `rejectedBands: 2`；含条带 + 真实 logo 时只返回 logo 轨道，条带不进入 `overlays`。
5. **SPEC-018 M1–M2 的落地描述基本属实。** `card --json` 带 `tag-card/1`；`enrich status`/`plan`/`run` 可用；`motion` 计划自动授权并执行，卡 `revision` 17→18、预算 `used` 1；同一计划重跑报 `plan-stale`（`card-changed`）；相关 4 个测试文件共 **52/52** 通过。
6. **发现两个投影层限制。** ①多记录字段只投影第一条记录的 `m`：`overlays` 有 `tr0`/`tr1` 两条证据，`tagCard.facts.overlays.value` 只保留第一条轨道，其余丢失。②`enrich plan --gap text --tool ocr` 在缺 `frame.ocr` 时直接报 `tool-unavailable`，错误信息没有指出缺的是哪个 provider（卡片侧写的是 `no-ocr-provider`）。
7. **其余待验证项需要外部条件**：SPEC-017 的跨语料标定/OCR provider、SPEC-016 的真实 F1 与 veto、SPEC-011 Q10 的网格实验、SPEC-022 的多 harness 冒烟，本机无法在无人干预下给出结论（见 §9）。

## 1. 扫描结果

| 文档 | 明确待验证项 | 本机可验证 | 处理 |
| --- | --- | --- | --- |
| SPEC-014 §11.1 打包 | `check:pack` + 发布包解析 breakdown | ✅ | §3 |
| SPEC-014 §11.2 打开延迟 | 首屏卡 <10 s（缓存恢复） | ✅ | §4 |
| SPEC-014 §11.4 镜头切分 | Canvas 与卡片同一实现/一致性 | ✅ | §5 |
| SPEC-017 M1 | 全宽条带拒绝、黑边不变量 | ✅ | §6 |
| SPEC-018 M1–M2 | tagCard / plan / run / 预算 / 过期 | ✅ | §7 |
| SPEC-018 M3–M5 | 计价、真实 provider、Studio UI | ❌ 未实现 | 文档已标顺延 |
| SPEC-016 §12.1 | 真实语料边界 F1 < 0.85 才自研 cutTrack | ⏸ 无标注集 | §9 |
| SPEC-016 §12.2 | YuNet/RapidOCR/PaddleOCR 许可与 Windows 可用性 | ⏸ 需安装/联网 | §9 |
| SPEC-017 §7 M2 | 跨语料标定、噪声底、BPM 候选 | ⏸ 无标注集 | §9 |
| SPEC-011 §12.10 | 1 s 特征 + 10 s 聚合是否够 | ⏸ 计划要求人工粗标 | §9 |
| SPEC-022 §6.2 | Claude/Codex/Pi/DSH 冒烟 | ⏸ 需外部 harness | RES-021 已列清单 |
| SPEC-015 | 色彩复刻 | ❌ 未实现 | 文档已标 0/22 |
| SPEC-019 | 区间与派生 | — | 已完成，见 [RES-022](2026-12-02-range-and-derived-assets-verification.zh-CN.md) |

## 2. 复现环境

- 合成素材放在 `.dev/verify-other/assets/`：`overlay-band-static.mp4`（纯色 + 整幅宽条带）、`letterbox-static.mp4`（上下黑边）、`overlay-both.mp4`（条带 + logo + 运动块）、`cuts6.mp4`（红/蓝/绿各 2 s）。
- 真实项目为 `G:/bin/video_ai/video_ai_project_optimized/project_wingman`（只读调用为主；`open` 会写一个 workspace 清单）。
- 发布包验证在 `.dev/pack-verify/`：`pnpm pack` 产物 58,219,646 B。

## 3. SPEC-014 §11.1：打包门

```text
node packages/openfilm/scripts/sync-breakdown.mjs --check
→ breakdown vendor is current

pnpm check:pack
→ openfilm@0.4.0: … files
→ The packages hold what they should.  (exit 0)

tar -xzf openfilm-0.4.0.tgz; node package/bin/openfilm.mjs breakdown status --json
→ {"ok":true,"command":"status"}  (exit 0)
```

检查解包后的 `package/package.json`：dependencies 只有 `@mediapipe/tasks-vision`、`onnxruntime-web`、`playwright-core`、`zod`，**没有 `@openfilm/breakdown`**；`package/vendor/breakdown/src/` 完整存在；`grep -r "@openfilm/breakdown" package/bin package/src package/vendor` 无命中。

结论：SPEC-014 的二选一里实际采用了“打包时把用到的子集收进 `packages/openfilm/vendor/breakdown/`”这一支，且 `prepack` 会自动同步。剩余限制：本次没有做真正断网的 `npx` 全新安装（playwright-core 等依赖体积大），只验证了“解包后 CLI 不依赖私有包即可运行”。

## 4. SPEC-014 §11.2：`project_wingman` 热路径

| 命令 | 墙钟 | `costMs` | 结果 |
| --- | --- | --- | --- |
| `breakdown status --json` | 0.64–1.00 s | 327 | `coverage.analyzed=1 total=25`；`counts.none=24 done=1` |
| `breakdown open --json` | 0.66–1.03 s | 304 | 同上；`index.state=done done=28 total=28` |
| `breakdown find --json` | 0.81 s | 247 | 25 个媒体；仅 `deck.mp4` 靠 fp 命中一张旧卡 |

时间目标（<10 s）**通过**。但同一份报告里：

- `.film/cards.json` 保存的 `index` 摘要仍是 `done 28/28`、`by: cli`（2026-11-25 的旧目录布局：`assets/takeoff_deck.mp4`、`assets/vo/*.mp3`）；
- 当前项目媒体已变成 `assets/library/**`，`status` 只认到 1 张卡（`deck.mp4` 的 fp 与旧条目相同）；
- `find` 列出全部 25 个媒体，其中 24 个 `state: none`，但 `used.clips` 显示 23 个被成片引用。

这是“卡按路径存、文件被移动/重组后按路径失配”的直接后果。`status` 能靠 fp 救回 1 个，但**首屏如果读 `cards.json` 的 `index` 摘要，会显示 28/28，与实际 1/25 矛盾**。建议：

1. 首屏与 `status` 都只信 `coverage`，`index` 摘要标注 `at` 并在 `at` 早于媒体 mtime 时显示“需重建”；
2. 卡查找先按 fp，再按路径；命中 fp 但路径不同的，标记 `moved` 并允许一次重键；
3. 素材重组后提供“按 fp 重链”的 `index --relink`，避免整库重跑。

## 5. SPEC-014 §11.4：两套镜头切分

`clip-tools.mjs` 用 ffmpeg `scene_score` + “中位数 + 10×MAD”阈值，取最多 24 个最强切点，且**无切点时回退为均匀剧照**；`breakdown` 的 `shots` 用 scdet 阈值 0.3 + 最短镜头 0.35 s，无切点时返回单镜头。

| 素材 | Canvas `shotTimes` | 卡片 `shots` | 差异 |
| --- | --- | --- | --- |
| `cuts6.mp4`（2 s 硬切） | `[0, 2.0, 4.0]` | 切点 `[1.95, 3.95]` | 50 ms（scdet 时间戳取切点前一帧） |
| `boundary10.mp4`（无明显硬切） | `[0, 2.53, 5.05, 7.57]`（均匀剧照回退） | 单镜头 `[0, 10.1]` | 语义不同 |

结论：两者**不是同一实现，也不是同一语义**。有硬切时差半帧到一帧，通常可接受；无切点时 Canvas 的“剧照点”不应被当成“镜头边界”与卡片对齐。建议 C 期抽共享函数时明确区分 `shotBoundaries`（卡片/剪辑用）与 `stillTimes`（Canvas 预览用），不要让 `times` 一个字段承担两种含义。

## 6. SPEC-017 M1：全宽条带与黑边

| 合成素材 | 证据 | 判定 |
| --- | --- | --- |
| 纯色 + 整幅宽条带 | `m.tracks=[]`、`m.count=0`、`m.rejectedBands=1`、`warnings=["full-frame-band"]` | ✅ 条带未被当成 overlay |
| 上下黑边（letterbox） | `tracks=[]`、`rejectedBands=2`、`warnings=["full-frame-band"]` | ✅ 黑边未被当成 overlay |
| 条带 + 真实 logo + 运动块 | 只返回 logo 轨道（`bbox≈[0.05,0.667,0.15,0.333]`, `static:true`, `kindHint:"logo"`）和运动块轨道；无整幅宽轨道 | ✅ 条带被过滤，真实装饰保留 |

实测代价：4 s、320×180 素材 `probe --cap overlays` 为 234–250 ms，`confidence: estimated`。这与 SPEC-017 §7 M1 的“无 `full-frame-band` 类误报”验收一致。

补充观察：移动的红块会被聚成一条 `static:false, animation:"scale"` 的轨道并作为 sticker 返回。对“画面里本来就有运动物体”的素材，`overlays` 可能把运动物体当装饰；这是 `estimated` 的合理边界，但如果下游用它判断“干净复用”，应要求 `static:true` 或人工复核。

## 7. SPEC-018 M1–M2：完整卡与增强

**卡投影。** `breakdown card assets/boundary10.mp4 --json` 返回 `tag-card/1`：

- `revision=17`，10 个字段按固定顺序；`structure/audio/beat/color` 为 `known`，`cadence/motion/overlays/sections` 为 `unknown(not-probed)`，`text` 为 `unsupported(no-ocr-provider)`、`subject` 为 `unsupported(no-face-provider)`；
- `affordances`：`display/search/cut-by-shot/style-report` 为 `allowed`，`delete-source` 为 `limited`，`speed-change/reframe/clean-reuse/music-structure-edit` 为 `blocked`；
- 缺 provider 的字段在 `unknowns` 里给 `reason`，不给零值；`unknown` 字段给工具/成本选项。与 SPEC-018 §3/§5 一致。

**计划与执行。**

```text
breakdown enrich plan assets/boundary10.mp4 --gap motion --json
→ planId=ep_f3ca…；consent=auto；money=null；expiresAt=+24h；budget 0/50
breakdown enrich run ep_f3ca… --json
→ ok；evidence=[motion]；revision 17→18；budget 1/50
breakdown enrich run ep_f3ca… --json   （第二次）
→ plan-stale: "card-changed"; plan it again
breakdown enrich plan … --gap text --tool ocr --json
→ tool-unavailable: "no tool in this environment can fill text"
```

测试：`tag-card.test.mjs`、`enrich.test.mjs`、`enrich-store.test.mjs`、`breakdown-cli.test.mjs` 合计 **52/52 通过**（含 SPEC-019 的 propose/confirm/derive 用例）。

**限制 1：多记录字段只投影第一条。** 对含两条 overlays 证据的素材，`tagCard.facts.overlays.evidence` 列出 `tr0`、`tr1`，但 `value` 只有 `tr0` 的 bbox/动画。其它多记录字段（如 `shots.cuts` 本身是数组，不受影响；`overlays` 恰好多条）会被静默截断。建议投影层对多记录字段明确二选一：聚合（`tracks: [...]`、`count`）或声明“只报最优记录”，并把证据 id 与值一一对应。

**限制 2：缺 provider 的错误码不具名。** `enrich plan --gap text --tool ocr` 的 `tool-unavailable` 没有说 `frame.ocr` 缺失，而卡片的 `unknowns` 写的是 `no-ocr-provider`。建议统一为 `provider-missing` + `provider: "frame.ocr"`，或直接复用卡片的原因码。

## 8. 建议修正顺序

1. **P1**：卡片索引增加“按 fp 重链/移动检测”，首屏以 `coverage` 为准；`index` 摘要带 `at` 与过期提示（SPEC-014 §11.2/§11.5）。
2. **P1**：明确 Canvas `stillTimes` 与卡片 `shotBoundaries` 的语义和共享实现（SPEC-014 §11.4）。
3. **P2**：`tagCard` 对多记录字段做聚合或显式“best record”声明（SPEC-018）。
4. **P2**：`enrich plan` 的缺 provider 错误带上 provider 路径，与卡片原因码统一（SPEC-018）。
5. **P2**：`overlays` 把运动物体误报为装饰时，在 `estimated` 之外再给 `static` 提示；`clean-reuse` 门只接受 `static:true`。

## 9. 仍未验证

- **SPEC-017 M2（跨语料标定）**：需要带标注的留出集和 `validatedOn/calibrationId` 工件；本机没有标注语料，无法给 precision 下界。
- **SPEC-016 §12.1（cutTrack F1）**：需要真实语料的镜头边界真值；合成素材不能代替。
- **SPEC-016 §12.2（OCR/人脸 provider 选型）**：YuNet/RapidOCR/PaddleOCR 的许可、体积、Windows 可用性需要实际安装与联网验证；本环境无这些 provider，`text` 一直是 `unsupported`。
- **SPEC-011 §12.10（网格分辨率）**：计划 `2026-11-24-material-card-grid-probe` 仍为“待审”，且要求人工粗标；没有标注前不应改默认 1 s/10 s。
- **SPEC-022 §6.2（多 harness 冒烟）**：Claude/Codex/Pi/DSH 的提问卡需要外部 harness 进程和交互；RES-021 §6 已给出待验证清单。
- **SPEC-018 M3–M5**：计价、真实 provider、Studio UI 未实现，无法实测。

## 10. 复现

```bash
# 工作目录
cd .worktrees/feat/R-511-rea-capability-transfer

# 打包门
node packages/openfilm/scripts/sync-breakdown.mjs --check
pnpm check:pack

# 真实项目热路径（只读；open 会写 workspace 清单）
cd "/g/bin/video_ai/video_ai_project_optimized/project_wingman"
node <worktree>/packages/openfilm/bin/openfilm.mjs breakdown status --json
node <worktree>/packages/openfilm/bin/openfilm.mjs breakdown open --json
node <worktree>/packages/openfilm/bin/openfilm.mjs breakdown find --json

# SPEC-017 条带/黑边
cd .dev/verify-other
node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/overlay-band-static.mp4 --cap overlays --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/letterbox-static.mp4 --cap overlays --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/overlay-both.mp4 --cap overlays --json

# SPEC-018 卡、计划、执行
cd ../range-e2e
node ../../packages/openfilm/bin/openfilm.mjs breakdown card assets/boundary10.mp4 --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown enrich plan assets/boundary10.mp4 --gap motion --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown enrich run <planId> --json

# 镜头切分对比
cd ../verify-other
node shots-compare.mjs assets/cuts6.mp4
cd ../range-e2e && node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/boundary10.mp4 --cap shots --json
```

原始 JSON 在 `.dev/verify-other/`（`probe-*.json`、`wingman-*.json`、`card-both.json`）与 `.dev/range-e2e/`（`card.json`、`plan-motion.json`、`run-motion*.json`）。
