---
id: RES-010
type: research
status: 调研中
date: 2026-11-24
related: [SPEC-013, SPEC-011, SPEC-012, R-513, R-511, R-512, RES-009, RES-008, RES-003]
---

# 用 project_wingman 做素材库 init：234 个文件、113 个唯一源与三次冷/热实测

> 日期：2026-11-24
> 关联：[SPEC-013](../specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[SPEC-011](../specs/2026-11-24-audio-evidence-model-design.zh-CN.md)、[SPEC-012](../specs/2026-11-24-color-evidence-model-design.zh-CN.md)、R-513、R-511、R-512、[RES-009](2026-11-24-breakdown-on-project-wingman.zh-CN.md)、[RES-008](2026-11-24-color-tree-on-real-clips.zh-CN.md)、[RES-003](2026-11-23-audio-breakdown-measurement.zh-CN.md)
> 调研问题：把 `bench/library.mjs`（只调用 `@openfilm/breakdown` 公共 API 与 ffmpeg Provider）指向一个真实的 OpenFilm 项目，按 SPEC-013 §9.3 的 init 语义走一遍，能否在合理时间内为所有视频/音频源出卡；sha256 去重、缓存、覆盖与成本在库规模上是什么量级；真实媒体会再暴露哪些合成测试看不到的问题？
> 证据等级：两轮可复现实测（`--scope all` 与 `--scope index`，各冷/热两遍），素材是用户本机的 `project_wingman`（5.2 GB，未入库）；分析产物写到项目 `.film/analysis/` 与系统临时目录。
> 结论边界：单项目、单机 Windows、Node 24、串行 `concurrency=1`；只测 S 级卡（色彩 + 音频），不测图片、模型 VAD/ASR、色彩树、宿主 adapter 与 `cards.json`。

## 0. 结论

1. **库级 init 跑通。** 扫描 234 个视频/音频文件（161 视频、73 音频，5,225,364,185 bytes），sha256 去重后 **113 个唯一源**（87 视频、26 音频），重复 **121 个（51.7% 文件、40.0% 字节）**；唯一源 3,134,756,548 bytes、4,212.685 s。
2. **全量冷跑 195 张卡、0 失败。** 87 张色彩卡 + 108 张音频卡；hash 5,488 ms、probe 6,408 ms、卡片 387,089 ms、init 合计 **399,317 ms（6.66 min）**；热跑 **1,266 ms**，195/195 卡逐字段一致，1,125/1,125 证据命中，0 次写入。
3. **成本按媒体分钟可预测。** 全量 **color 5.035 s/min、audio 2.598 s/min、合计 5.518 s/min**；索引批（28 源、735.356 s）为 4.464 / 2.063 / 4.323 s/min。音频卡仍在 M2 的 3 s/min 门槛内。
4. **覆盖完整、没有伪造。** 87/87 色彩卡有 `stats`/`palette`/`shots`，108/108 音频卡有 `loudness`/`music_activity`；0 张空卡、0 个 skip 原因；116 张图片被计数但未出卡（T0 不含图片）。
5. **库级数据抓出三个真实缺陷。** 静音卡报 `tempo=220.588` 且 `ambiguous=false`（全量 14 张 -70 LUFS）；5 分钟音乐报 `254.372 BPM` 越过 `maxBpm=220`；热跑用 6 ms 的缓存命中结果覆盖了冷跑 `costMs`。全部修复并加回归测试，包内 **35/35 通过**。
6. **修复后重建的项目库是干净的：** 18 张 `no-pulse`（14 张静音 + 4 张无脉冲环境音）返回 `tempo=null`；BPM 最大 213.333，不再越界；热跑 `putCard=0`，项目库 46 张卡 `costMs` 最小 174 ms、无 0 值。
7. **tempo 仍然不能当产品信号。** 208.333 在 90 张有 BPM 的卡里重复 **24** 次，是“最短强峰”锁到细分；88/108 张标了 `tempo-ambiguous` 或 `no-pulse`；9 条 VO 得到 43–107 BPM；`music_activity` 把 VO 判成 0.52–0.74 音乐。M3 前只能当粗筛。
8. **存储与内存都很轻。** 195 张卡 + 1,125 个证据集只有 **1,320 个文件、2,308,247 bytes（2.2 MB）**；项目索引库 324 个文件、475,830 bytes；RSS 218–236 MB。
9. **索引优先是对的。** 28 个 `media.json` 源占唯一源数的 25%、时长的 17%、卡片时间的 14%，1 分钟内出完 46 张卡；85 个 `extra` 源约 5.5 min，适合后台 `sweep`。
10. **M4 还缺三件事：** `cards.json` 读模型、图片 tier，以及把 `soon`/`sweep` 接到 watcher；本期只验证了 init 本身的可跑、可缓存、可解释。

## 1. 素材与环境

### 1.1 项目事实

| 项 | 值 |
| --- | --- |
| 项目根 | `G:/bin/video_ai/video_ai_project_optimized/project_wingman` |
| 媒体文件（`.film` 外） | **234**：161 视频 + 73 音频；另有 116 张图片、10 个其他文件 |
| 媒体字节 | **5,225,364,185**（约 4.87 GiB） |
| sha256 唯一源 | **113**：87 视频 + 26 音频；3,134,756,548 bytes |
| 唯一源时长 | **4,212.685 s**（70.2 min）；视频 2,468.539 s；音频 4,162.562 s |
| host index | `.film/media.json` 31 条（28 媒体 + 3 图片），0 缺失 |
| 扩展名 | `.mp4` 160、`.mp3` 67、`.flac` 6、`.mkv` 1 |
| 环境 | Windows 11、Node v24.19.0、pnpm 9.15.9、ffmpeg/ffprobe 9.0.1、24 逻辑 CPU |
| 参数 | `--sr 8000`、`--max-frames 48`、`--fps 1`、96×54 抽帧、`concurrency=1` |

### 1.2 `.film` 不参与扫描

项目 `.film` 自身约 5.9 GB（缓存与 turn 文件）。walk 跳过 `.film`、`.git`、`node_modules`、`.pnpm-store`、`.cache` 与点目录，避免把分析产物再当素材，也避免自己触发自己。

### 1.3 两轮口径

- **全量**（`--scope all`）：113 个唯一源 → 195 张卡，代表“整个项目库”。
- **索引**（`--scope index`）：只取 `.film/media.json` 里的 28 个媒体源 → 46 张卡，代表“Studio 启动时真正要保的”。
- 两轮都冷跑 + 热跑；冷跑前 `--clean`。全量写临时 Store，索引写项目 `.film/analysis/`。

## 2. 跑法

```sh
# 索引批（写进项目库）
node packages/breakdown/bench/library.mjs \
  --project "G:/bin/video_ai/video_ai_project_optimized/project_wingman" \
  --scope index --passes 2 --clean \
  --out "G:/bin/video_ai/video_ai_project_optimized/project_wingman/.film/analysis" \
  --report-dir "$TEMP/of-lib-index-v2"

# 全量（临时 Store，不碰项目）
node packages/breakdown/bench/library.mjs \
  --project "G:/bin/video_ai/video_ai_project_optimized/project_wingman" \
  --scope all --passes 2 --clean \
  --out "$TEMP/of-lib-all-v2/analysis" --report-dir "$TEMP/of-lib-all-v2/report"
```

- 基准只调用公共 API：`createBreakdown`、`createDirectoryStore`、`createBudget({ level: 'L' })`、`createFfmpegProviders`；不 import 内部能力。
- hash 一次、probe 一次（`probeCache` 让能力里的 `ctx.probe()` 直接命中），两遍复用同一个 SourceRef。
- 视频源按流门控：有视频 → `color`；有音频 → 追加 `audio`；纯音频 → `audio`。5 个无音轨视频只出色彩卡。
- 报告产出 `report.json`（聚合）与 `sources.csv`（每源每卡一行）。

## 3. 扫描、去重与源事实

### 3.1 去重是 init 的第一价值

| 指标 | 值 |
| --- | ---: |
| 候选文件 | 234 |
| sha256 唯一源 | 113 |
| 重复文件 | **121（51.7%）** |
| 重复字节 | **2,090,607,637（40.0%）** |
| 去重后读取 | 5.23 GB → 3.13 GB |

121 个重复里，最典型的是项目管理的 `assets/` 与工作副本并存：

- `00_BIBLE/style_and_story_refs/小林啓樹 - Daredevil.flac` = `assets/music/daredevil.flac`；
- `01_CHA/ally_voice/*.mp3` 与 `assets/vo/*.mp3` 一一对应（9 条）；
- `04_STB/head_on/对头-1.mp4`、`对头2-1.mp4`、`对头2-1_ALT2.mp4` 与 `assets/headon*` 对应；
- `05_WIP/audio/*` 又是同一批 VO。

按路径初始化会把这 121 个重复解码、抽帧、跑 DSP；按 `sha256` 只做一次。去重发生在 hash 之后、probe 之前，因此连 ffprobe 都省了。

### 3.2 源目录分布

- **index 28 源**：`assets/` 14 视频 + `assets/derived/` 4 视频 + `assets/music/daredevil.flac` + `assets/vo/` 9 条。
- **extra 85 源**：`00_BIBLE`、`01_CHA`、`04_STB`、`05_WIP/*`、根目录成片与 `场景一二三示例视频/`。
- 最长源：`daredevil.flac` 321.92 s、`05_WIP/draft_videos/无声.mp4` 310.242 s、`小林启树 - ZERO.flac` 310.219 s；根目录 `project_wingman.mp4` 109.433 s 也在 extra（成片不是 `media.json` 条目）。
- 5 个视频无音轨：`05_WIP/draft_videos/傻笑猫未配音.mp4`、两个 kling 实验片、`05_WIP/legacy_backup/微信视频2026-03-21_135628_798.mp4`、`05_WIP/merged_flat_pool/不合理起飞.mp4`、`05_WIP/merged_flat_pool/助跑起飞相对合理.mp4`。
- 87 张色彩卡、108 张音频卡：108 = 82 个带音轨的视频 + 26 个纯音频文件；另有 5 个视频没有音频流，只出色彩卡。

## 4. 冷跑、热跑与成本

### 4.1 两轮总表

| 阶段 | 全量（113 源 / 195 卡） | 索引（28 源 / 46 卡） |
| --- | ---: | ---: |
| 扫描 | 26.185 ms | 41.954 ms |
| sha256 | 5,488.450 ms | 498.717 ms |
| ffprobe | 6,408.110 ms | 2,082.705 ms |
| 冷跑卡片（`costMs` 合计） | 387,089 ms | 52,921 ms |
| **init 合计** | **399,316.577 ms（6.66 min）** | **55,559.720 ms** |
| 热跑 | 1,266.496 ms | 346.947 ms |
| 失败 | 0 | 0 |

- `init = hash + probe + 冷跑`；全量 6.66 min 处理 70.2 min 媒体，索引批不到 1 min。
- 热跑是冷跑的 **0.33%**（全量）与 **0.62%**（索引）；195/195、46/46 张卡除 `costMs` 外逐字段一致，Provider 调用为 0。
- 冷跑时 `getCard` 195 次全部未命中、`putCard` 195 次；热跑 `getCard` 195 次全命中、`putCard=0`——固定了 §6.3 的语义。

### 4.2 每分钟成本

| 口径 | 色彩 | 音频 | 全部 |
| --- | ---: | ---: | ---: |
| 全量（视频 2,468.5 s / 音频 4,162.6 s） | **5.035 s/min** | **2.598 s/min** | **5.518 s/min** |
| 索引（372.0 s / 735.4 s） | 4.464 s/min | 2.063 s/min | 4.323 s/min |

- 音频卡全量 **2.60 s/min**，仍在 M2 的 3 s/min 门槛内；索引批 2.06 s/min。
- 色彩卡占卡片时间的 54%（207.1 s / 387.1 s），平均 2.38 s/张；索引批 18 张平均 1.54 s/张。
- 单卡分布很不均：p50 **741 ms**、p90 **4,508 ms**、max **20,802 ms**（92.7 s 的 1080p `[正片v1]空战zero.mp4`）。init 的墙钟由尾部决定，不能只看平均。

### 4.3 成本构成

| Provider | 调用 | 耗时 | 占卡片时间 |
| --- | ---: | ---: | ---: |
| `frames` | 87 | 83,413 ms | 21.5% |
| `scenes` | 87 | 118,551 ms | 30.6% |
| `pcm` | 216 | 21,395 ms | 5.5% |
| `loudness` | 108 | 124,851 ms | 32.2% |
| 合计 | — | 348,211 ms | **89.9%** |

- 每张色彩卡各触发一次 `frames`（1 fps、最多 48 帧、96×54）与一次 `scenes`（全片场景扫描）；每张音频卡触发一次 `loudness`；`pcm` 每张音频卡两次（能力默认单声道 + `stereo` 请求 `{ch:2}`），靠 `pcmMemo` 复用。
- **`scenes` + `loudness` 两个全片解码调用占 62.8%。** 想再降成本，先降这两项：场景检测改采样帧、或让 `loudness` 复用 `pcm` 而不是自己解码。
- 索引批同口径为 46,225 ms（87.3%），构成一致。

### 4.4 计时波动

- 索引批同一份代码两次冷跑：**44.0 s（v1）与 53.0 s（v2）**；全量两轮 390.9 s 与 387.4 s（差 1%）。
- 单卡最慢从 19.0 s 到 20.8 s 都出现过；索引批 `assets/fall.mp4` 单卡从 4.3 s 到 5.8 s。
- 结论：s/媒体分钟在两个口径下稳定（4.3–5.6），绝对墙钟在索引规模上有约 ±20% 的机器噪声；对外只承诺量级。

## 5. 卡片覆盖与数值分布

### 5.1 色彩卡（87 张）

| 指标 | 值 |
| --- | --- |
| 覆盖 | `stats` 87/87、`palette` 87/87、`shots` 87/87；空卡 0；skip 原因 0 |
| `shotCount` | min 1 / p50 2 / p90 12 / max 30 / mean 4.391 |
| `chromaMean` | min 4.25 / p50 8.53 / p90 12.4 / max 25.11 / mean 8.992 |
| palette | 全部 5 色（min=max=5） |

- 单镜头素材 `shotCount=1` 是正常的；p90 12 与 max 30 都出现在 90 s 左右的草稿/合辑上，与“十几秒预告片式快切”相符。
- `chromaMean` 从 4.25（近灰）到 25.11（高饱和），说明卡片确实在区分素材，而不是输出同一组常数。
- **修正（2026-11-24）**：`stats`/`palette` 的采样上限是 48 帧 × 1 fps，provider 用 `-frames:v 48` 截断，因此只覆盖素材前 48 秒（92.7 s 的片段只有约 52%）。`shotCount` 来自 `scenes` 全片解码，不受影响。上表的 `chromaMean`/`Lp`/`palette` 应理解为“头部代表值”，详见 §9。

### 5.2 音频卡（108 张）

| 指标 | 值 |
| --- | --- |
| 覆盖 | `loudness` 108/108、`music_activity` 108/108；空卡 0；skip 原因 0 |
| `lufs` | min -70 / p50 -17.9 / p90 -10.3 / max -8 / mean -23.965 |
| `truePeak` | 94 张有读数（14 张静音为 -120），min -39.8 / p50 -2.1 / p90 0.5 / max 1 dBFS |
| `musicRatio` | min 0 / p50 0.696 / p90 1 / max 1 / mean 0.62 |
| `onsetPerMin` | min 0 / p50 106.449 / p90 158.416 / max 206.457 |
| `tempo` | 90 张有 BPM（41.209–213.333，p50 178.571）；18 张 `no-pulse` |
| `tempoAmbiguous` | 88/108（含 18 张 `no-pulse`） |

- 响度跨 62 LUFS：从数字静音到 -8 LUFS 的音乐/动作；`truePeak` 到 0/1 dBFS 的卡片应视为已经削波。
- `musicRatio` 中位 0.696 偏高：VO、风声、引擎声都被判成“音乐”（详见 §7）。
- `tempo` 的 90 个值里 24 个是 208.333（详见 §7），所以这列不能当 BPM 真值用。

### 5.3 索引 vs extra

| tier | 源 | 卡 | 冷跑墙钟 | 媒体时长 | 卡片成本 |
| --- | ---: | ---: | ---: | ---: | ---: |
| index | 28 | 46 | 55,228.591 ms | 735.356 s | 55,157 ms |
| extra | 85 | 149 | 332,164.597 ms | 3,477.341 s | 331,932 ms |

- index 占源数 25%、时长 17%，却只需要 14% 的卡时间；先跑 index 能在 1 分钟内让成片素材可用。
- extra 85 源主要是 legacy/草稿/实验片，按 5.5 s/min 补完约 5.5 min，适合后台 `sweep`。

### 5.4 怎么读

- 覆盖是“完整”的：每张卡都有预期的 `stats`/`palette`/`shots` 或 `loudness`/`music`，没有伪造、没有空卡。
- 数值是“粗标”：`chromaMean`、`lufs`、`onsetPerMin` 可以直接排序/筛素材；`tempo`、`musicRatio`、`shotCount` 只能当候选信号，不能当剪辑真值。

## 6. 库级数据暴露的三个缺陷

这三个都不是新能力缺失，而是“合成信号永远踩不到”的边界；全部先写失败测试再修。

### 6.1 静音被报成 `220.588 BPM`，而且 `ambiguous=false`

- **症状**：全量 108 张音频卡里有 **14 张** `lufs=-70`（ebur128 的静音读数），`signature.tempo` 全部是 **220.588**，`tempoAmbiguous=false`，`warnings` 为空。索引批 28 张里有 5 张同样。
- **根因**：静音的 onset 包络是平的，归一化自相关处处约 0；旧代码在“没有强峰”时回退到 `scores.reduce(max)`，而全零时最大值是第一个 lag，也就是最短 lag。`minLag=17`、`hop=128`、`sr=8000` 时，第一个 lag 正好给出 `60×8000/(128×17)=220.588`，即 `maxBpm` 本身。
- **修复**：先取峰，再要求峰分 `>0.1`；没有强峰时返回 `{ bpm: null, ambiguous: true, reason: 'no-pulse' }`，能力警告 `no-pulse`，卡片 `signature.tempo` 写 `null`。`tempo` 版本 1→2，旧缓存按 `paramsHash` 自然失效。
- **验证**：v2 索引批 5 个静音源全部 `null` + `no-pulse`；全量批 18 张 `no-pulse`（14 张静音 + 4 张有声但无稳定脉冲的环境音，-14.7 至 -17.7 LUFS），无一张再返回 220.588；回归测试断言 `bpm=null`、`ambiguous=true`、`reason='no-pulse'`、`warnings=['no-pulse']`。
- **语义**：`null` 比 `0` 或边界值诚实；`tempoAmbiguous=true` 仍表示“没有可信节拍”，但不再伪装成一个具体 BPM。

### 6.2 `254.372 BPM` 越过 `maxBpm=220`

- **症状**：`assets/music/daredevil.flac`（321.92 s）读出 254.372 BPM，超过配置上限；同一份音频在 RES-009 的 109 s 截段上是 172.538。`ambiguous=false`。
- **根因**：`stft` 用 `maxFrames=4096` 给长文件封顶，321.92 s × 8 kHz 的 hop 从 128 被抬到 **629**。`minLag` 用 `floor(60×8000/(220×629))=floor(3.468)=3`，lag 3 对应 `480000/(629×3)=254.372`——量化把范围下限捅穿了。长度越长 hop 越粗，越容易复现。
- **修复**：`minLag` 改 `ceil`、`maxLag` 改 `floor`，保证任何 hop 下 BPM 都落在 `[minBpm, maxBpm]` 内；补一个 `hop=627`、`minBpm=40`、`maxBpm=220` 的回归测试。
- **结果**：daredevil 变为 **152.623 BPM**（lag 5），`ambiguous=true`；索引批最大 208.333，不再越界。

### 6.3 热跑用缓存命中的 `costMs` 覆盖了冷跑卡片

- **症状**：项目库里早先一轮 init 的卡片 `costMs` 是 **6 ms**，而同一张卡的冷跑是数百毫秒。原因是第二遍物化后 `putCard` 无条件重写。
- **根因**：`materialize` 每轮结束都 `store.putCard(key, card)`；热跑卡片的 `costMs` 是命中缓存的时间，于是“卡片是不可变证据版本”的约定被自己的第二次调用破坏。
- **修复**：`materializeOne` 返回 `cachedAll`（本次全部能力都命中缓存且无预算跳过）；`materialize` 只在“卡片不存在或本次并非全命中”时写卡。补测试：同一 Store 物化两次，`putCard` 只调用一次，读回的 `costMs` 等于第一次。
- **结果**：v2 索引批热跑 `putCard=0`，项目库 46 张卡 `costMs` 最小 174 ms、最大 5,822 ms、无 0 值；热跑 46/46 卡除 `costMs` 外逐字段一致。

### 6.4 测试结果与教训

- `pnpm --filter @openfilm/breakdown test`：**35 通过 / 0 失败**；`tsc --noEmit` 无输出。
- 合成点击/静音测试能发现 6.1 的“静音”，但发现不了 **6.2 的规模效应**（需要 5 分钟以上的文件和 `maxFrames` 封顶）与 **6.3 的调用时序**（需要同一个 Store 跑两遍）。库级 init 既是性能测试，也是**生命周期测试**。

## 7. tempo 修复后仍然不能消费

修复解决的是“静音报边界值”和“越界”，不是“在混音上锁错峰”。v2 全量 90 张有 BPM 的卡里：

- **208.333 重复 24 次**（178.571 又重复 10 次）：`fall`、`dogfight_*`、`egress`、`takeoff_*`、`launch` 等动作/环境音。208.333 是 `lag=18, hop=128, sr=8000` 的结果，即自相关里最快的强周期——引擎/风噪/枪声恰好提供了这种周期性。它看起来“很像 BPM”，但没有音乐学意义。
- **9 条 VO**：8 条得到 43.1–107.1 BPM，1 条 178.571；语音的音节率被当成节拍，且大多标 `ambiguous=true`。
- **`daredevil.flac` 152.623**：RES-009 的截段真值约 123.0 BPM；全曲可能不同，但 152.6 与截段的 172.5 一样，说明“最短强峰”仍在锁细分。
- **88/108 张卡**带 `tempo-ambiguous` 或 `no-pulse`；剩下 20 张“没有歧义”的多是短素材，候选 lag 不足以分辨。
- **`musicRatio` 同样不能当分类器**：9 条 VO 全被判成 0.52–0.74 音乐；`fall`/`dogfight` 的引擎声 0.85–0.99。

结论：`signature.tempo` 只能当“有没有稳定脉冲”的粗筛，不能当 BPM 真值；产品若要节拍/卡点，必须等 M3 的 beat tracking（对数 tempo 先验 + 梳状滤波或 DP），并用 `tempoAmbiguous`/`no-pulse` 做拒识。

## 8. 存储、内存与并发

| 指标 | 全量 | 索引 |
| --- | ---: | ---: |
| 卡 | 195 | 46 |
| 证据集 | 1,125 | 278 |
| Store 文件 | 1,320 | 324 |
| Store 大小 | 2,308,247 bytes（2.2 MB） | 475,830 bytes |
| 卡片 JSON 合计 | 322,376 bytes | 65,604 bytes |
| 单卡平均 | 1.65 KB | 1.43 KB |
| 进程 RSS | 235.5 MB | 218.5 MB |

- 证据集数量正好等于“每个源的每个能力一份”：色彩 3 项、音频 8 项。全量 `87×3 + 108×8 = 1,125`，索引 `18×3 + 28×8 = 278`；没有重复写、没有空目录，和 `coverage.ran` 对得上。
- 证据集平均约 1.7 KB，卡片约 1.5 KB；2.3 MB 就装下 70 分钟素材的全部粗标，适合放进 `.film/` 跟着项目走（是否导出仍由用户决定）。
- 全程串行（`concurrency=1`），RSS 220–236 MB。195 张卡平均 2.0 s/张，但 p50 只有 0.74 s、p90 4.51 s、最慢 20.8 s——成本集中在少数 1080p 长片，不能用平均值估算单卡上限。
- 目录 Store 的写入是“一个能力一个版本文件”，热跑只读不写；项目库第二次 init 的 46 张卡全部命中，`putCard=0`，成本保留冷跑值。

## 9. 边界与未验证

- **单项目、单机、单次计时。** 索引批同一份代码两次冷跑分别是 44.0 s 与 53.0 s（v1/v2），全量最慢卡也出现过 19.0 s 与 20.8 s 两种读数；Windows 文件缓存、Defender、ffmpeg 进程启动与 CPU 频率都会影响绝对值。可比的是 s/媒体分钟与瓶颈位置。
- **图片不在卡路径里。** 116 张图片被扫描与计数，但不出卡；`media.json` 的 31 条里有 3 条是图片，`--scope index` 实际只出 28 个源。图片是否进入 T0 需要单独定（`palette`/`stats` 成本很低，但抽帧 Provider 目前只面向视频）。
- **`cards.json` 未实现。** 项目库里只有 `cards/<sha>.<kind>.json` 与证据集；宿主必须知道 sha 才能 `getCard("<sha>:<kind>")`。M4 的索引职责没有变。
- **存储布局与 SPEC-013 原文不一致（已按实现修正 §9.4）。** 实现是 `<sha>/<cap>/<paramsHash>.v<n>.json` + `cards/<sha>.<kind>.json`，没有 `color/`、`audio/` 分层，也没有 `trees/`。
- **去重的 canonical 路径不是契约。** 同一内容保留先扫描到的路径（readdir 顺序，Windows 上不保证字典序），重复项记在 `duplicatePaths`。卡片按 `sha256` 命名，不受影响；但“哪个路径代表这个源”不能当稳定事实用。
- **颜色统计只覆盖前 48 秒（2026-11-24 补充）。** `ctx.sampleFrames` 默认 `max=48`，帧 Provider 以 `-frames:v 48` 截断；1 fps 下等于只分析前 48 秒。长于 48 秒的素材，`chromaMean`/`Lp`/`palette` 是头部代表值；`shots` 走全片 `scenes` 解码，不受影响。下一批的“单次全片解码 + 480×270 采样”会一并修掉。
- **媒体事实只保留了 9 个字段。** `TechSchema` 丢掉了码率、`pix_fmt`、SAR/DAR、旋转、`chroma_location`、`field_order`、容器/流 tags 等 ffprobe 已解析的内容；71/161 个视频没有任何色彩标签却无告警，9 个音频容器的 `attached_pic` 封面会被 `techFromFfprobe` 当成视频流。详见 `.dev/research/mechanical-gaps.zh-CN.md`。
- **去重只认字节相等。** sha256 找到 121 个重复；画面级 pHash 另有 9 组、31 个“不同 sha 但同画面”的候选（其中一簇为单链接聚类，仍需复核）。这说明库里的真实冗余高于 51.7%。
- **没测宿主侧。** `soon`/`sweep`、watcher 自激保护（跑分析不得触发 `mediaIndex.soon`）、中断与恢复、并发 2、Evaluator 与宿主色彩管线的一致性，都还没接。热跑等价于“续跑”，但不是“中断后续跑”。
- **媒体边界。** 不测 HDR/10-bit/VFR/LOG/竖屏/低码率；抽帧固定 96×54、1 fps；卡片是粗标，不是逐帧真值。
- **音频边界。** 无模型 VAD/ASR；`music_activity` 是音调能量启发式；`silence` 只认数字静音（-70 LUFS 是 ebur128 的静音读数）；`tempo` 见 §7。
- **未写回项目。** 不修改 `media.json`、不生成缩略图、不清理旧的重复文件；“去重”只发生在分析侧。

## 10. 对 SPEC-013 与下一步的影响

1. **§9.3 的 init 语义在库规模上成立。** hash → sha256 去重 → probe → S 级卡，串行、可缓存、失败为 0；Store 天然支持“热跑即续跑”。SPEC-013 不需要改 init 架构，只需要补一条库级实测。
2. **成本目标仍成立。** 音频卡 2.60 s/分钟（全量）、2.06 s/分钟（索引），都低于 M2 的 3 s/分钟；色彩卡 5.04 s/分钟，约占全量卡时间的 54%。瓶颈是 `scenes` 与 `loudness` 两个全片解码调用，不是采样后的 DSP。
3. **init 应 index-first。** 28 个 `media.json` 源只占唯一源的 25%，却覆盖成片真正用到的素材；`sweep` 应先补 index tier，再在空闲时补 extra。85 个 extra 源按当前成本约 5.7 min，适合后台、可中断。
4. **M4 的最小闭环：** `createAnalysisIndexer` 读 `media.json` → 对每个源 `materialize` → 写 `cards.json`（或提供“按 sha 列卡”的读接口）；再加 watcher 自激断言。没有 `cards.json`，Studio 无法在不扫目录的情况下展示“哪些素材已有卡”。
5. **tempo 与静音语义留给 M3。** 本次只把“静音报 220.588 且不自知”和“BPM 越界”修掉；估算器本身仍会在动作/环境音上锁到 208.333。产品层不要把 `signature.tempo` 当 BPM 真值，只用 `tempoAmbiguous`/`no-pulse` 做“有没有稳定节拍”的粗筛。
6. **图片 tier 需要显式决定。** 本次“计数但不出卡”是诚实的，但 `media.json` 里 3 张图会让“31 条 vs 28 卡”看起来像丢数据；M4 应在索引里写清 `skipped: image`。
7. **SPEC-013 §9.4 已按实现修正。** 文档原先写了 `color/`、`audio/` 分层与 `trees/`，实现没有；继续按原文档做 M4 会写错路径。

## 11. 复现

```sh
# 索引批：写项目库，冷/热各一遍
node packages/breakdown/bench/library.mjs \
  --project "G:/bin/video_ai/video_ai_project_optimized/project_wingman" \
  --scope index --passes 2 --clean \
  --out "G:/bin/video_ai/video_ai_project_optimized/project_wingman/.film/analysis" \
  --report-dir "$TEMP/of-lib-index-v2"

# 全量：临时 Store
node packages/breakdown/bench/library.mjs \
  --project "G:/bin/video_ai/video_ai_project_optimized/project_wingman" \
  --scope all --passes 2 --clean \
  --out "$TEMP/of-lib-all-v2/analysis" --report-dir "$TEMP/of-lib-all-v2/report"
```

预期输出（索引批）：`unique 28/28`、`cold` 约 53 s / 46 卡、`warm` 约 0.35 s、`identical 46/46`、`tempo` 23 个值且最大 208.333、`no-pulse` 5 张、`store` 324 文件 / 475,830 bytes。全量批：`unique 113/113 (121 duplicates)`、`cold` 约 **399 s（6.66 min）/ 195 卡**、`warm` 约 1.27 s、`identical 195/195`、`failures 0`、`store` 1,320 文件 / 2,308,247 bytes、`no-pulse` 18 张。若把 `tempo` 或 `music_activity` 改成“必须通过”，应先完成 §10 的 M3，而不是放宽检查。

包内回归：

```sh
pnpm --filter @openfilm/breakdown test
pnpm --filter @openfilm/breakdown typecheck
pnpm check:docs
```
