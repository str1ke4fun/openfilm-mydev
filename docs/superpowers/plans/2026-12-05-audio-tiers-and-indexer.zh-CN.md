---
id: PLAN-2026-12-05-audio-tiers-and-indexer
type: plan
status: 已完成
date: 2026-12-05
related: [SPEC-013, RES-003, RES-005, R-509]
---

# 实现计划：SPEC-013 的 M3 音频语义档与 M4b 分析索引

Spec：[SPEC-013 可移植证据包](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md) §7.2、§7.4、§11
总计划：[2026-12-05-design-docs-closure.zh-CN.md](2026-12-05-design-docs-closure.zh-CN.md) §L6
前置：M2 纯 DSP 音频档已落地（`probeAudio`/`loudness`/`silence`/`stereo`/`hpss`/`onset`/`tempo`/`music_activity`/`overlap`/`energy_curve`/`beatGrid`/`sections`）；`vad` 已按注入式 provider 与 `unsupported` 呈现落地；M4a 宿主与 CLI 已由 SPEC-014 工具侧落地。

## 现状与范围

已落地：`vad`（provider 注入，缺失 → `unsupported(vad-model-missing)`）；`sections`（频带新颖度，不命名类型）；`beatGrid`/`tempo`/`music_activity`。

缺口：

- **`chords`**：目录里没有能力，无法回答“这一段是什么和弦”。
- **`melody`**：目录里没有能力，无法给出音高轮廓。
- **`stems`/`events`**：没有占位能力，卡片与调用方无法把“模型缺失”当成一种答案。
- **分析索引**：`.film/analysis/` 只有按 `<sha>/<cap>/` 散落的证据文件；没有一份可查询、可重建、可比较的索引。

**本轮不做**：Silero/Demucs/AST 的 ONNX 模型分发与推理（包内不打包模型、没有许可与体积评估）；`section`（命名段落类型）留给有真值的阶段；`chords` 不做转位、调弦与七和弦；`melody` 不做音符切分与谱面。

## 任务

### A 音频语义档（M3）

1. [x] `packages/breakdown/src/caps/audio/chords.mjs`：chroma 模板估计三和弦。每帧（STFT 4096/2048 @8 kHz）把 65–2000 Hz 的谱峰折算到 12 个音级；对 24 个大小三和弦模板做归一化相关，取最高者；多数平滑后合并为区间。输出 `m: { method: 'chroma-template', segments: [{ t0, t1, root, quality, score }] }`，`confidence: 'estimated'`，静音帧标 `quality: 'none'`；`failureModes: ['no-tonal-content']`。
2. [x] `packages/breakdown/src/caps/audio/melody.mjs`：YIN 基频跟踪。帧长 1024/hop 256，搜索 80–1000 Hz，绝对阈值 0.15 加抛物线插值；输出 `m: { method: 'yin', contour: [{ t, f0 }], voicedRatio, median, min, max, pitchClass }`，`confidence: 'estimated'`；voiced 比例低于 0.2 时带 `mostly-unvoiced`，不伪造音高。
3. [x] `stems.mjs` / `events.mjs` 占位：没有 provider/模型时返回 `unsupported` + `stems-model-missing` / `events-model-missing`，描述符写清 `confidenceCap`（`hypothesis`；当前置信枚举没有 `approximate`）与失败模式；绝不返回空标签冒充结果。
4. [x] 注册与分类：`caps/audio/index.mjs` 注册四个能力；`index.mjs` 的 `AUDIO_CAPS` 加入 `chords`/`melody`/`stems`/`events`，使 `kindOf` 仍把它们的证据归为音频文件级。

### B 分析索引（M4b）

5. [x] `packages/openfilm/src/analysis-index.mjs`：`createAnalysisIndexer({ project })` 只读 `.film/analysis/`，产出 `analysis-index/0`：
   ```json
   { "schema": "analysis-index/0", "generatedAt": "…", "digest": "…",
     "sources": { "<sha256>": { "caps": { "stats": { "version": 2, "file": "…", "records": ["<evidenceId>…"],
       "confidence": { "exact": 2 }, "paramsHashes": ["…"] } } } } }
   ```
   只取每个 `<sha>/<cap>/` 的最新版本文件；`digest` 由除 `generatedAt`/`digest` 外的内容稳定派生，重建同一目录得到同一 digest。
6. [x] 写读：`write(index)` 在 `.film/analysis/index.json` 原子替换；`read()` 读回并校验 schema，损坏或缺省返回 `null`（不是空索引）。宿主新增 `indexAnalysis()`，在 `withAnalysisLock` 内构建并写入，返回索引。
7. [x] 测试：两次 probe 后构建索引，`sources[sha].caps` 的记录 ID 与 `recordsOf()` 一致；连续两次构建 digest 相同；写后再读 digest 相同；删除 `index.json` 后 `read()` 返回 `null`；`index.json` 本身不会被当成一个 source 目录。

### C 收尾

8. [x] 回填 SPEC-013 的 `implementation`/进展、勾选本计划、总计划 L6 状态与闭环报告；运行验证命令并提交。

## 验证命令

```sh
node --test packages/breakdown/test/chords.test.mjs packages/breakdown/test/melody.test.mjs packages/breakdown/test/audio-baseline.test.mjs
node --test packages/breakdown/test/portability.test.mjs
node --test packages/breakdown/test/*.test.mjs
node packages/openfilm/scripts/sync-breakdown.mjs
node --test packages/openfilm/src/analysis-index.test.mjs packages/openfilm/src/breakdown-host.test.mjs
pnpm --filter breakdown typecheck
pnpm --filter openfilm typecheck
pnpm check:docs
```

## 风险与口径

- `chords`/`melody` 都是估计器：只有合成信号基准，没有人工标注真值；输出 `estimated`，报告写清“能给出可解释轮廓”，不宣称准确率。
- 没有模型时 `stems`/`events` 只能 `unsupported`；不得在默认任务里出现。
- 索引是证据目录的投影：`digest` 只覆盖内容，不覆盖时间；索引缺失不等于证据为空。
