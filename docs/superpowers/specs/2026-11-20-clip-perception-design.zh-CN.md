---
id: SPEC-005
type: spec
status: 调研中
implementation: 未实现
date: 2026-11-20
related: [R-503]
---

# 剪片感知：素材全片盘点、二次观察与参考片排除

> **实现进展（2026-12-04 回填）**：未实现。本文的 OBSERVE-C（全片盘点、场景/运动结构、音频语义、音乐结构、素材角色与参考片排除）没有对应代码；已落地的只有既有 OBSERVE-S（文件、时长、分辨率、音轨、响度、帧表）。
>
> 状态：调研中（不锁定实现）  
> 关联：R-503  
> 日期：2026-11-20  
> 本文回答三个真实问题：AI 声明没被处理、参考片段被剪进成片、缺少素材 full-picture 与音乐/视频观察。

## 0. 结论

这不是“模型不够聪明”的单点问题，而是 **OBSERVE 能力不完整**：

- 现有 OpenFilm 对 **OBSERVE-S（结构观测）** 很完整：文件、时长、分辨率、音轨、响度、帧表。
- 对 **OBSERVE-C（内容感知）** 只覆盖“静帧 + 声音物理量”，缺少：
  1. 全素材盘点（full-picture）；
  2. 镜头边界/运动/场景结构；
  3. 音频语义（ASR、口播/音乐比例、AI 声明、静音）；
  4. 音乐结构（段落、节拍、drop/climax）；
  5. 素材角色（正片/参考/示例/弃用）与来源；
  6. 合规/政策标记（AI 生成声明、版权、水印）。

**最小可行闭环**不是“更自动地剪”，而是让 Agent 在动手前必须交出一份可验证的**素材清单 + 角色 + 覆盖计划**，并在 `look` 里对“参考片被用”“原声被丢”“AI 声明被忽略”“音乐没分析”给出警告。

## 1. 三个症状

### 1.1 音频里的“本音频由 AI 生成”没有被处理

现象：用户给的音频里有明确的合成内容声明，Agent 没有识别、没有询问、也没有在成片/导出说明里处理。

直接原因：

- 没有对音频做 ASR/语义观察；模型（如 DeepSeek V4.1 Flash）没有音频输入能力。
- 媒体路由只按 verb 选 provider，不检查模型是否声明 `audio` 输入；模型能力必须由 `media-providers.zh-CN.md` 的 `MediaModel.io/limits` 决定，不能靠先验猜。
- `look` 只报响度（LUFS/dBTP），不报“说了什么”。
- 平台没有“合成内容声明”这一类 policy flag。

设计上要避免一个错误默认：**不要自动剪掉 AI 声明。** 它可能是法规/平台要求的标识。正确行为是：

1. 识别到声明；
2. 标为 `syntheticContentDisclosure`；
3. 询问用户：保留在片头/片尾、移到 credits/描述、替换为有授权的 TTS、还是确认删除（并记录理由）；
4. 在导出/发布检查里保留这个决策。

### 1.2 参考片段/录像示例被剪进成片

现象：素材目录里同时有“参考片”“示例”“教程录像”和真正的拍摄素材；Agent 把它们都当成可用 b-roll。

直接原因：

- OBSERVE-S 只看到“这是一个视频文件”，没有“它在创作里扮演什么角色”。
- 没有 `role` / `origin` / `rights` 元数据。
- `film`/`media` skill 没有“先盘点、再排除”的默认流程。

设计上：

- 入库时给每个素材一个初始 `role`：`primary` / `reference` / `example` / `music` / `sfx` / `graphic` / `discard` / `unknown`。
- 目录名、文件名、用户标签、来源元数据都可以作为初始分类依据（`reference/`、`参考/`、`sample`、`example`、`tutorial`、`demo`）。
- `reference`/`example` 默认**不可直接上时间线**；要用必须显式 `promote`，并记录理由。
- `look`/compose 检测到 reference 被使用时给警告；发布前检查再次拦截。

### 1.3 缺少 full-picture，音乐/视频观察不足

现象：Agent 抽了 73 帧、算了 120 BPM、看了几张联系表，但仍然像“排格子”；没有回答“这 731 秒里有哪些可用段落、哪些从未被观察、音乐的高潮在哪、参考片是哪几段”。

直接原因：

- 观测是“采样”，不是“建档”：没有 shot list、没有 coverage map、没有素材清单。
- 音乐只有 BPM/RMS，没有段落/能量曲线/人声比例。
- 没有“哪些素材从没被看过”的负空间检查。

设计上：

- 新增只读的 `inspect` / `manifest` 原子，产出结构化素材档案。
- Agent 在 COMPOSE 前必须引用 manifest 的片段 ID，而不是凭文件名猜。
- 成片后用 coverage 报告回答：每个源用了哪些区间、哪些区间没看、参考片是否被误用、音乐段落是否对齐。

## 2. 已有资料与代码

不要把已有结论重写一遍，先读这些：

| 文档 | 直接相关的章节 |
| --- | --- |
| `docs/superpowers/research/2026-11-20-agent-editing-atomic-model.zh-CN.md` | §2.5 OBSERVE-S/OBSERVE-C；§8 能力边界；§10 调优矩阵；§11 模板化混剪复盘；§12 补成原子能力的优先级 |
| `docs/superpowers/research/2026-11-20-agent-run-project-wingman.zh-CN.md` | §10.1 P0（ACL 预检、`look --json`、视觉能力不匹配）；§10.2 P1（素材 manifest/probe、`--quality`、`--duration`、silent 建议、ducking）；§10.3 P2（语义索引、节拍网格、转场、字幕卡） |
| `docs/superpowers/research/2026-11-20-agent-tools-report.zh-CN.md` | 工具清单与边界 |
| `docs/superpowers/research/2026-11-20-cli-filmhtml-atomic-contract.zh-CN.md` | 命令/文件契约 |

代码入口：

| 文件 | 作用 |
| --- | --- |
| `packages/openfilm/src/look.mjs` | 抽帧、联系表、`--full`、moments、响度、警告 |
| `packages/openfilm/src/samples.mjs` | `sheetTimes` / `momentTimes` 采样 |
| `packages/openfilm/src/vision-analyzer.mjs` | 视觉分析 |
| `packages/openfilm/src/vision-assets.mjs` | 视觉素材 |
| `packages/openfilm/src/local-asr.mjs` | 本地 Whisper 转写、词级时间戳 |
| `packages/openfilm/src/loudness.mjs` | LUFS / true peak |
| `packages/openfilm/src/media-fingerprint.mjs` | 媒体指纹/去重 |
| `packages/openfilm/src/film-doc.mjs` | `film.html` 文档模型 |
| `packages/openfilm/src/system-prompt.mjs` | Agent 系统提示 |

已有复盘的关键结论（§11）：

- Agent 真的做了 73 帧联系表、BGM RMS、120 BPM、32s 段落；不是瞎编。
- 但它没有真正“听”过原声/音乐；`scene` 检测失败后没有修复；最终把 39 条 video 全部 `muted`，只留一条 BGM。
- 平台缺的是 scene/beat/audio-semantics/provenance 原子，以及“原声丢失”“参考片误用”的验证。

## 3. 能力模型

把 OBSERVE 拆成可实现的五层，每层都只读、可缓存、可 JSON 化：

| 层 | 回答的问题 | 产出 |
| --- | --- | --- |
| L0 技术探测 | 这是什么文件？多长？什么编码？有没有音轨？ | `probe` |
| L1 全片盘点 | 项目里到底有哪些素材？各自什么角色？哪些重复/损坏？ | `manifest` |
| L2 时间结构 | 镜头从哪到哪？哪里是黑场/静止/转场？ | `shots` |
| L3 音频语义 | 说了什么？是口播还是音乐？哪里静音？音乐段落/节拍？ | `transcript` / `audio-map` |
| L4 编辑语义 | 哪个片段适合开场/高潮/结尾？哪个是参考不能直接用？ | `coverage` / `role` / `plan` |

`look` 仍然是“把状态变成证据”的入口；新增能力优先做成 `look` 的选项或独立只读命令，不要先做重量级 UI。

## 4. 数据模型（草案）

项目内新增 `assets.manifest.json`（或 `.film/assets.json`，二选一，需与现有 `.film` 约定对齐）：

```jsonc
{
  "version": 1,
  "generatedAt": "2026-11-20T12:00:00Z",
  "assets": [
    {
      "id": "a1",
      "path": "assets/2026-10-05_15-08-39.mp4",
      "sha256": "...",
      "role": "primary",
      "origin": "camera",
      "rights": "unknown",
      "duration": 731.136,
      "width": 1920,
      "height": 1200,
      "fps": 60,
      "video": { "codec": "h264", "bitrate": 108000000 },
      "audio": { "codec": "aac", "channels": 2, "sampleRate": 48000, "loudness": -14.0, "peak": -1.5 },
      "shots": [
        { "in": 0.0, "out": 4.2, "keyframe": "cache/a1/0.jpg", "score": 0.8 }
      ],
      "speech": { "hasSpeech": true, "language": "zh", "musicRatio": 0.2 },
      "policy": {
        "syntheticContentDisclosure": [
          { "in": 12.4, "out": 15.8, "text": "本音频由AI生成" }
        ],
        "watermark": false,
        "copyrightRisk": "unknown"
      },
      "quality": { "blur": 0.1, "exposure": 0.5, "shake": 0.2 }
    }
  ],
  "coverage": {
    "timeline": 128.0,
    "sources": [
      { "assetId": "a1", "used": [[0, 4], [10, 14]], "observed": [[0, 731.136]] }
    ]
  }
}
```

字段原则：

- `role` 决定“能不能直接上时间线”；`origin` 决定“能不能公开/商用”；`rights` 决定“发布前要不要确认”。
- `observed` 与 `used` 分开：看过不等于用了，用了不等于看过。
- `policy` 是声明/风险，不是自动裁决；需要用户确认。

角色枚举：

| role | 含义 | 默认行为 |
| --- | --- | --- |
| `primary` | 正片/主素材 | 可用 |
| `reference` | 参考片、风格参考 | 不可直接用；需 `promote` |
| `example` | 教程/示例/演示录像 | 不可直接用；需 `promote` |
| `music` | 音乐 | 可作 BGM；需音乐结构分析 |
| `sfx` | 音效 | 可用 |
| `graphic` | 图片/图形/字幕卡 | 可用 |
| `discard` | 弃用/测试片 | 默认排除 |
| `unknown` | 未分类 | 先观察，不自动使用 |

## 5. 命令与契约（草案）

### 5.1 `openfilm inspect`

```sh
openfilm inspect <file-or-dir> --json
openfilm inspect <file> --shots --audio --quality
```

只读，不写项目文件；输出 `manifest` 的单个 asset 或目录汇总。

### 5.2 `openfilm manifest`

```sh
openfilm manifest <project> --write
openfilm manifest <project> --json
openfilm manifest <project> --check
```

- `--write` 生成/更新 `assets.manifest.json`。
- `--check` 只校验，不写；用于 CI/发布前。
- 需要保留用户的 `role` 覆盖，不被重新扫描覆盖。

### 5.3 `openfilm look --json`

把现有的人类可读输出变成机器可读：

```json
{
  "ok": true,
  "duration": 128.0,
  "warnings": [
    { "code": "source-audio-dropped", "asset": "a1", "message": "source audio is not in the film" },
    { "code": "reference-used", "asset": "r1", "message": "reference clip used at 00:32" },
    { "code": "synthetic-disclosure", "asset": "a1", "at": 12.4, "text": "本音频由AI生成" },
    { "code": "music-not-analyzed", "asset": "m1", "message": "BGM has no beat map" }
  ],
  "coverage": { ... }
}
```

### 5.4 `openfilm shots` / `openfilm beats`

```sh
openfilm shots <file> --json
openfilm beats <file> --json
```

- `shots`：场景切点、关键帧、黑场/静止。
- `beats`：BPM、拍点、能量段落、drop/climax 候选、speech/music 比例。

这两个是 §12 里已经点名的 P0 缺口；先做只读 JSON，再谈 UI。

## 6. 工作流

```text
INGEST
  → 复制/登记素材，计算 sha256，读元数据
  → 初始 role（目录/文件名/用户标签）
  → 写 manifest

OBSERVE
  → 技术探测（L0）
  → 全片盘点（L1）：去重、损坏、黑场、静音
  → 时间结构（L2）：shots
  → 音频语义（L3）：ASR、music/speech、beats、AI 声明
  → 形成 full-picture 摘要（每个素材 3–5 行）

PLAN
  → 选段：引用 manifest 的 shot/segment id
  → 角色检查：reference/example 不能直接用
  → 音乐结构：高潮/段落与选段对齐
  → 原声决策：保留/替换/混音，写理由

COMPOSE
  → 时间线只引用已观察的片段
  → 破坏性操作（删原声、覆盖素材）走确认门
  → 每次写入后 `look --json`

VALIDATE
  → 原声丢失、参考片误用、AI 声明、音乐未分析、覆盖缺口
  → 失败时标“未验证”，不静默交付

DELIVER
  → 导出 + 发布检查清单
```

关键不变量：

1. **没有 manifest，不允许批量 compose。** 至少要有 asset 级 role 和 duration。
2. **reference/example 默认不可用。** 使用必须显式提升并记录。
3. **AI 声明不默认删除。** 识别 → 询问 → 记录决策。
4. **原声丢失必须警告。** 只要源视频有音轨、所有 video clip 都 muted、且没有同 src 的 `<audio>`，就报。
5. **音乐没分析不能假装对齐。** 没有 beats 就标 `music-not-analyzed`。

## 7. UI 骨架

### 7.1 素材板（Material Board）

在 Studio 侧栏或工作台增加“素材”视图：

```text
[全部] [正片] [参考] [示例] [音乐] [弃用] [未分类]
┌──────────────┬──────────────┬──────────────┐
│ 缩略图        │ 缩略图        │ 缩略图        │
│ 00:12:31     │ 00:03:08     │ 00:02:14     │
│ 正片 · 已看  │ 参考 · 排除  │ 音乐 · 120BPM│
└──────────────┴──────────────┴──────────────┘
```

每个卡片显示：role、时长、是否已观察、是否有音轨、是否有 AI 声明、是否被时间线使用。

### 7.2 Full-picture 面板

```text
素材总览
  8 个素材 · 12 分 31 秒 · 3 个参考（默认排除） · 1 个音乐
  已观察 72% · 已使用 18%
  警告：2 个素材从未观察；1 个参考片被使用；1 段 AI 声明未处理
```

### 7.3 片段详情

- 来源/角色/权利。
- shot list，关键帧。
- 音频：转写、music/speech、beats。
- “为什么选它”：Agent 的 plan 引用。
- “从时间线移除”“标为参考”“提升为可用”。

## 8. 验收用例

### 8.1 AI 声明

- 输入一段音频，12.4–15.8s 有“本音频由AI生成”。
- `inspect --audio` 返回 `policy.syntheticContentDisclosure`。
- Agent 在 plan 里必须提及，并询问处理方式。
- 若用户选择保留，导出说明/字幕里有记录；若删除，记录理由和操作者。
- `look` 在删除后仍能报告“曾检测到声明，已按用户选择删除”。

### 8.2 参考片

- 目录：`footage/`（正片）+ `reference/`（参考）+ `examples/`（示例）。
- `manifest` 初始 role：primary/reference/example。
- Agent 直接使用 reference 时，compose 拒绝或要求 `--allow-reference`。
- 成片 `look` 报 `reference-used`，发布检查拦截。

### 8.3 Full-picture

- 731s 源视频：manifest 有 shots、关键帧、音频语义；full-picture 摘要能回答“哪些段落是座舱/编队/爆炸/花/日出”。
- Agent 的 plan 引用 shot id，而不是“第 3 个文件”。
- 成片 coverage 显示每个源的使用区间与未观察区间。

### 8.4 音乐

- BGM 120 BPM、32s 段落、drop 在 64s。
- `beats` 输出拍点/段落/能量；Agent 的选段与 drop 对齐。
- 没分析时 `look` 报 `music-not-analyzed`，不允许声称“卡点”。

## 9. 分阶段

| 阶段 | 内容 | 依赖 | 价值 |
| --- | --- | --- | --- |
| P0 | `inspect`/`manifest`（L0/L1）、role、`look --json` 警告、ASR（本地 Whisper） | 现有 ffprobe/ffmpeg/local-asr | 先让“参考片/AI 声明/未观察”可见 |
| P1 | `shots`、`beats`、coverage、full-picture 摘要 | ffmpeg scene、音频分析 | 让 Agent 有结构化选段依据 |
| P2 | 素材板 UI、语义索引、参考片自动分类、policy 工作流 | Studio UI、vision/audio 模型 | 非专业用户可用 |
| P3 | 发布合规检查、平台标签、版权/水印识别 | 外部服务/规则库 | 可交付/可审计 |

## 10. 开放问题（先调研，不写死）

1. **ASR**：本地 Whisper 的中文准确率/速度是否够？是否需要云端 ASR？成本/隐私怎么取舍？
2. **音频事件**：口播/音乐/环境声/静音的分类，用现成模型还是规则（能量/频谱）？
3. **音乐结构**：BPM/beat 已有；drop/climax/段落识别用什么库？是否要引入 `librosa`/外部服务？
4. **镜头边界**：`ffmpeg select=scene` 的失败模式（`-v error` 压掉 `showinfo`）怎么修？是否要 keyframe/光流？
5. **参考片识别**：目录名/文件名/用户标签/元数据，哪个最可靠？误判怎么让用户一键改？
6. **AI 声明政策**：中国/平台对生成内容标识的要求；保留、迁移、删除的边界；是否需要导出元数据？
7. **模型能力匹配**：Agent 没有音频输入时，如何把 ASR/音频摘要塞进上下文而不爆 token？
8. **成本**：全片 ASR + shots + beats 的耗时/费用；是否按需（用户点“分析”）而不是每次导入都跑？
9. **缓存/失效**：素材变了（sha256 变）如何只重算受影响部分？
10. **与 `film.html` 的关系**：manifest 是项目文件还是缓存？能否被 Agent 写？建议只读 + 用户覆盖。

## 11. 最后一句话

这次的问题不是“Agent 不会剪”，而是“Agent 没被要求先看清楚再剪”。**把“看/听/盘点/角色/合规”做成只读、可验证、可 JSON 化的原子，Agent 的自由创作才有地基。**