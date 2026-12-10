---
id: RES-022
type: research
status: 已实测
date: 2026-12-02
related: [SPEC-019, SPEC-013, SPEC-011, RES-020, R-519, R-520, R-521]
---

# 区间与派生资产：实测与实现核对

> 日期：2026-12-02
> 口径：`feat/R-511-rea-capability-transfer` @ `cf8640b`（2026-11-27）；ffmpeg 9.0.1-full_build（gyan.dev）；Node v24.19.0；Windows 11 + Git Bash。
> 方法：合成 1080p30 语料上跑 ffmpeg 基准与 `openfilm breakdown` 端到端；再读代码核对 [SPEC-019](../specs/2026-11-27-range-and-derived-assets-design.zh-CN.md) 的验收项。所有工作文件在 `.dev/`，未提交。
> 结论图例：✅ 通过｜◐ 条件通过/部分实现｜❌ 未通过/未实现｜⏸ 未验证（缺模型或语料）。

## 0. 结论

1. **SPEC-019 §15 的问题有答案了：`-c copy` 不能从任意帧开始。** 输入 seek 复制只能从上一个关键帧起，请求 `[3.2, 6.8)` 实际得到源 `[3.0, 6.867)`：多 6 帧前卷、2 帧后卷，容器 3.944 s（请求 3.6 s）。`-avoid_negative_ts make_zero` 会让前卷直接可见；输出 seek 则直接丢掉 0.8 s。重编码是帧精确的（108 帧、3.600 s、首帧与源 3.2 s 的 PSNR 55.6 dB）。**默认必须重编码；`copy` 只能作为关键帧对齐且经过验证的快路径。**
2. **当前分支的 `derive` 真实路径 100% 失败。** 临时文件名为 `<output>.tmp-<hex>`（以 `.mp4.tmp-…` 结尾），ffmpeg 无法从扩展名选择 muxer，报 `Unable to choose an output format`。现有 `derive.test.mjs` 全部注入 `run`，因此测试绿而命令不可用。
3. **成本目标只达成一项。** `ranges` 在 109 s/1080p30 级素材上有卡 192–195 ms（薄过 200 ms），无卡 304–413 ms；`range.boundary` 342–371 ms（目标 <300 ms）；`range.loudness` 10 s 355 ms（目标 <200 ms，近 2×）；`range.shots` 每个新区间都重跑整片 shots（110 s 素材约 2.0–2.1 s）并新增一个证据版本，违背"不重跑整卡"。derive 10 s <5 s 达成（CRF18 veryfast 约 1.5 s；CRF14 medium 约 2.9 s；copy 75 ms）。
4. **验收 A1–A10：A2、A3、A4、A7 通过；A1 条件通过；A5、A9 部分；A6、A8 未实现；A10 测试 19/19、typecheck 与 `check:docs` 均通过。**
5. **实现与设计有 10 处实质偏差**（§6 逐条列）：默认 copy、`mode` 不进 derivationKey、代次从 0 起、派生不做帧对齐、精确档用的是 generation 档的 CRF18、GC 无过期/父级保护、A 类消费门默认不生效、`look` 没有任何区间警告、`parentChanged`/`lineage` 没有字段、错误码命名不一致。
6. **另发现证据层通用缺陷：`confidenceCap` 检查方向反了。** `exact` 在 `estimated` 上限下被接受，`model`/`hypothesis` 反而被拒绝。范围能力声明 `estimated` 却产出 `exact`，所以今天看不出来；这会影响所有 cap。

## 1. 语料与工程

| 文件 | 规格 | 用途 | sha256 |
| --- | --- | --- | --- |
| `boundary10.mp4` | 1920×1080 / 30 fps / 10.0 s（容器 10.1 s）；0–0.5 s 黑场、1 s 淡入、2–5 s 语音、三段不同色调 testsrc2；关键帧每 1.0 s | 边界、切点、derive 语义 | `7654a01fe431a638f7aa07c660d9a864ee9a2d6ccc7611f273d6a30977f70210` |
| `perf110.mp4` | 1920×1080 / 30 fps / 110.000 s / 3300 帧 / 129,991,088 B；关键帧每 1.0 s | 成本基准（对应 SPEC-019 §13.3 的 109.433 s/1080p30 量级） | `efad5e5044e3b54c26e5a63139ce749d50ba0ea44342619227dbe9e68f87f311` |

端到端工程：`.worktrees/feat/R-511-rea-capability-transfer/.dev/range-e2e/`，媒体放在 `assets/`（`listFiles` 只扫描 `assets/` 下的媒体；`media/` 不会被识别）。

## 2. SPEC-019 §15：流复制边界实测

请求 `[3.2, 6.8)`（帧 96–204，共 108 帧），源关键帧在 3.0 s 与 6.0 s：

| 输出 | ffmpeg 方式 | 视频帧数 | 视频时长 | 首帧对应源时刻 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `out_copy_in.mp4` | `-ss 3.2 -i src -t 3.6 -c copy -avoid_negative_ts make_zero`（与 `recipeArgs` copy 完全相同） | 116 | 3.867 s | **3.000 s**（源帧 90） | 前卷 6 帧、后卷 2 帧；容器 3.944 s；前卷可见 |
| `out_copy_in_noav.mp4` | 同上但无 `-avoid_negative_ts` | 116 | 3.733 s | 关键帧 3.0 s 起 | 写 `elst` 只隐藏部分前卷，存储流仍含前卷 |
| `out_copy_out.mp4` | `-i src -ss 3.2 -t 3.6 -c copy` | 86 | 2.867 s（从 0.800 s 起） | 4.000 s | 跳到下一关键帧，直接丢 0.8 s |
| `out_copy_inkf.mp4` | 同输入 seek 加 `-copyinkf` | 116 | 3.867 s | 3.000 s | 无变化 |
| `out_reenc.mp4` | libx264 veryfast CRF18 + AAC 192k | 108 | 3.600 s（从 0 起） | 3.200 s（与源帧 96 PSNR 55.59 dB） | 帧精确 |

要点：

- 关键帧间隔决定 worst-case 前卷（本例 1 s GOP → 最多 1 s；舍入后本例 0.2 s）。前卷长度 = `t0 - 上一个关键帧`；后卷 = 把 `t1` 所在帧解码完所需的下一个关键帧之前的帧数。
- MP4 的 `elst`/`stss` 能改变"播放从哪开始"，但不能把预卷字节从文件里去掉；`make_zero` 把负时间戳平移到 0，播放器就会显示预卷。
- 该 ffmpeg 构建在相同命令下重复输出字节完全一致（copy 与 CRF18 都是）；确定性与是否有 `-bitexact` 无关，但跨机器/版本仍应加 `-map_metadata -1 -fflags +bitexact -flags +bitexact`。
- **对 SPEC-019 的直接修订**：`copy` 不能是默认档。可行策略是：(a) 默认 `visually-lossless` 重编码；(b) `copy` 仅在 `t0` 对齐关键帧、且输出首帧=源 `t0` 帧、输出时长=请求时长时使用；(c) 否则回退并写 `copy-fallback`。当前实现三者都没有。

## 3. 成本实测

`costMs` 为命令行/引擎报告值（不含 Node 启动）；墙钟另注。

| 场景 | 目标（SPEC-019 §6.4） | 实测 | 判定 |
| --- | --- | --- | --- |
| `ranges`，10 MB 素材，无卡 | warm < 200 ms | 200 / 207 / 220 / 245 ms | ❌（边缘） |
| `ranges`，110 s/130 MB，无卡 | warm < 200 ms | 304 / 377 / 413 ms | ❌ |
| `ranges`，110 s，合成卡（sha 复用） | warm < 200 ms | 192 / 194 / 195 ms | ✅（余量 ~5 ms） |
| `range.boundary`，单区间，引擎 | < 300 ms | 342 / 371 / 371 ms | ❌（超 14–24%） |
| `range.boundary`，CLI + 卡 | < 300 ms | 509 ms（含 ffprobe 约 80 ms） | ❌ |
| `range.loudness`，10 s，引擎 | < 200 ms | 355 ms | ❌（近 2×） |
| `range.loudness`，10 s，CLI + 卡 | < 200 ms | 518 ms | ❌ |
| `range.shots`，每个新区间 | 不重跑整卡 | 1,994–2,125 ms（每次重跑整片 shots） | ❌ |
| `derive` 10 s 1080p，CRF14 medium | < 5 s | 2.83–3.14 s（中位 2.90 s） | ✅ |
| `derive` 10 s 1080p，CRF18 veryfast | — | 1.50–1.61 s（中位 1.51 s） | — |
| `derive` 10 s copy（关键帧对齐） | — | 75 ms | — |

分解：

- 110 s 素材 `sha256` 约 346 ms（`sha256sum`），`ffprobe` 约 81 ms。`ranges` 无卡时的 300–413 ms 主要就是全文件哈希；有卡时复用 `cards.json` 的 sha 后降到约 192–195 ms。**A1 只在"素材已有卡"时成立。**
- `range.shots` 重跑整片：同一素材连续三次新区间探测都约 2.0–2.1 s，且 `.film/analysis/<sha>/shots/` 下每次新增一个版本（观察到 `v2/v4/v6/v8`，内容同为 787 B）。原因是 `engine.probe` 只对顶部区间 cap 查缓存，依赖 cap 每次照跑并 `version+1`。
- `range.boundary` 只解码首尾各 0.5 s 窗口；纯 ffmpeg 窗口成本约 171 + 145 ms，引擎 342–371 ms，多出来的部分是采样/进程开销。loudness 只跑 ebur128，纯 ffmpeg 10 s 约 91 ms，引擎 355 ms，说明 CLI/引擎封装有可压缩空间。

## 4. 端到端（合成素材）

1. `breakdown open --json`：`byRange` 正确得到 `assets/boundary10.mp4#3200-6800`；再加一条 `#t=3.3,3.4` 后得到两个键，A7 成立。
2. `probe --cap range.boundary --range 3.2:6.8`：`target.type=range`，首次 `costMs=597`、`cached=false`；二次 `cached=true`、`costMs=198`。换区间 `3.3:3.4` 首次 `cache=false`、二次命中。缺 `--range` 报 `invalid-range`。A2 成立。
3. `propose` 写入提案（无新文件），`confirm`/`reject` 状态正确；`ranges` 显示提案状态、`used` 计数、以及 `cuts-shot` 警告。`ranges` 前后除重定向文件外没有新项目文件（A1 的"不产生新文件"成立）。
4. `derive` 真实命令：`ffmpeg-failed`，临时文件后缀 `.mp4.tmp-<hex>` 无法选 muxer（见 §6.1）。
5. 用注入 `run` 的 harness 绕开后缀问题，验证模块其余逻辑：
   - 同 key 二次调用 `cached: true`、同一 id/path（A3）；
   - 请求 `--mode exact` 时返回已缓存的 copy 结果（同一 id），证明 `mode` 不在身份里；
   - 源 sha 前后一致（A4）；
   - 代次：源派生得到 `generation 0`；从派生件再派生即使第一次也要求 `--allow-generation`，报 "generation 0"；继续派生得到 1、2；
   - GC（film 引用最上层派生件时）：`keep=[最上层]`，同时把它的父级和祖父级列入 `collect`；恢复 film 后一次 `--gc` 把全部派生件立即删除（无过期条件）。A8 不成立。
6. `look --json`：film 正在使用带 `cuts-shot` 警告的 `3.2–6.8`，`warnings: []`。A6 不成立。
7. `breakdown ranges` 读取 3.2–6.8 的汇总置信为 `estimated`（来自提案），而 `range.boundary` 记录本身是 `exact`；两条口径没有统一。

## 5. 验收对照

| 项 | 判定 | 证据 |
| --- | --- | --- |
| A1 `ranges` 无新文件，warm <200 ms | ◐ 条件通过 | 有卡 192–195 ms；无卡 304–413 ms（10 MB 素材也无卡 200–245 ms） |
| A2 range target + 二次缓存 | ✅ | §4.2；`target.type=range`，二次 `cached=true` |
| A3 derivationKey 幂等 | ✅（模块）/❌（命令） | harness 同 id/path；真实 CLI 因临时文件后缀失败 |
| A4 源 sha 不变 | ✅ | derive 前后 `7654a01f…70210` 不变 |
| A5 血统可追溯 + `parentChanged` | ◐ | `derivedFrom` 有 sha/path/range；全仓库无 `parentChanged` 字段与检测 |
| A6 淡入/语音中段触发 `look` 警告 | ❌ | `look --json` 空 warnings；6 个区间警告码均未实现 |
| A7 `byRange` 与 `#t=` 一致 | ✅ | 单区间与双区间均正确 |
| A8 GC 只清未引用且过期 | ❌ | 立即收集；不保护父级；不看提案状态；无 `gcDays` |
| A9 B 类需确认，C 类拒绝 | ◐ | 只有 A 类配方；`--proposal` 时校验 `confirmed`；不传 `--proposal` 则无证据门；C 类无显式拒绝码 |
| A10 测试/typecheck/check:docs | ✅ | 19/19 测试通过；`pnpm typecheck` 通过；`pnpm check:docs` 通过（43 文档、359 链接、0 错误） |

## 6. 实现与 SPEC-019 的偏差

### 6.1 P0：`derive` 真实路径不可用

- `derive.mjs:146` 以 `${output}.tmp-${hex}` 命名，最终成为 `…mp4.tmp-abcdef`；`derive.mjs:152` 直接把该路径交给 ffmpeg，未给 `-f mp4`。
- 实测：`Unable to choose an output format for '…mp4.tmp-…'`。
- 测试全部注入 `run`（`derive.test.mjs` 每例都有 `run:`），因此没有覆盖真实 ffmpeg。
- 建议：临时名用 `<output>.part` 并加 `-f <format>`，或临时名保留扩展名；补一个不注入 `run` 的集成测试（1 s 素材即可）。

### 6.2 P0：默认档与回退

- SPEC §7.2：默认 `visually-lossless`；`copy` 只在边界/容器验证通过时使用，否则回退并写 `copy-fallback`。
- 实现 `RECIPES`（`derive.mjs:18-21`）默认 `copy`，无验证、无回退、无警告；`recipeArgs` 的 copy 正是 §2 测出前卷的写法。
- 后果：默认 derive 的输出比请求早 0.2 s、长 0.34 s（本例）。这是把"新增字节"做成错误内容。
- 建议：默认改 `visually-lossless`（CRF14/preset medium），copy 需 `t0` 关键帧对齐并校验首帧与时长。

### 6.3 P1：身份不含 `mode`

- `derive.mjs:106-123` 的 `params` 默认 `{}`，`mode` 在 `:112` 单独解析，未进入 `params`/`derivationKey`。
- 实测：先 copy 再请求 `--mode exact` 返回同一 id 的缓存 copy 文件。
- SPEC §4.3 的 `recipe.params` 明确包含 `{ mode, audio, fps }`。
- 建议：把 `mode`（及声明的 audio/fps 策略）放进 `params` 再算 key；老索引可用版本号迁移。

### 6.4 P1：代次编号与门槛

- `derive.mjs:131-136`：`parent ? parent.generation + 1 : 0`。
- SPEC §4.3：`generation = parent.generation + 1`，源视为 0 → 第一次派生应为 1，上限 2 只在"二次派生"之后需要 `--allow-generation`。
- 实测：源派生为 0；从派生件再派生一次（按 SPEC 应为 2）在没有标志时被拒，且错误信息写 "generation 0"。
- 建议：无父时 `generation = 1`；只有 `generation > 2` 才需要标志；错误信息报告实际代次。

### 6.5 P1：派生不做帧对齐

- `derive.mjs:117` 调 `normalizeRange` 时不传 `fps`；`spanOf`（`breakdown-cli.mjs:155-165`）也只做毫秒圆整。
- SPEC §4.1/§4.3：先毫秒，再按源 fps 对齐到帧；RangeRef 应带 `frames` 与 `deltaMs`。
- 后果：`derive` 的 span 与 probe 的 span 可能差半帧；派生资产里没有 `frames`/边界置信。
- 建议：derive 读取 `source.tech.fps` 后归一化；`derivedFrom.range` 记录对齐后的帧号与 `deltaMs`。

### 6.6 P1：精确档用了 generation 档参数

- `derive.mjs:61`：`libx264 veryfast CRF18`，无 `-map_metadata -1`/`+bitexact`；`visually-lossless` 档不存在。
- SPEC §7.2：`visually-lossless` = CRF14 medium；`generation` = CRF18 veryfast。
- 后果：`--mode exact` 不是"视觉无损"，而是给生成模型用的档；`derived.json` 也未记录 ffmpeg 版本（schema 有 `ffmpeg` 字段但从未写入）。

### 6.7 P1：GC 条件不完整

- `derive.mjs:211-224` 只看 film 的 `byPath` 与任意状态的提案 `derivedIds`；没有父级保护、没有 `gcDays`。
- SPEC §9.3：未引用 **且** 不是其他派生件的父级 **且** `createdAt` 超过 `gcDays`（默认 30）。
- 实测：film 引用子件时父件被列 collect；恢复 film 后新建几秒的派生件立即被删。
- 另：`referencedIds` 把 rejected 提案也算引用（CLI `--proposal` 门只挡新建，不挡 GC 保留）；SPEC 只算 confirmed/materialized。
- 建议：GC 增加 `gcDays`（默认 30）、父级保留、提案状态过滤；`--gc` 输出每件的保留/收集原因。

### 6.8 P1：A 类消费门默认不生效

- SPEC §8.2：`derive` A 类要求 `range.boundary=exact` 且无 `competing`，并需"已用/已确认"。
- `breakdown-cli.mjs:1249-1255` 只在显式 `--proposal` 时校验 confirmed；不传就只凭 `--confirm` 直接派生。`confirm` 的 `next` 建议（`:1096`）正是不带 `--proposal` 的 derive，所以正常流不会绑定提案。
- 实测：3.2–6.8 的提案处于 rejected，仍可派生；用 3.3–3.4 的已确认提案去派生 3.2–6.8 也能走到 ffmpeg，说明没有校验 span 与提案一致。
- 建议：A 类派生必须有 confirmed 提案（或显式 `--used` 证据），并校验 span/source 与提案一致；`next` 带上 `--proposal`。

### 6.9 P1：`look` 没有区间警告

- SPEC §5.6 的 6 个码（`range-boundary-unsafe`、`range-mid-speech`、`range-not-frame-aligned`、`derived-missing`、`derived-parent-changed`、`derived-generation-high`）在 `packages/` 中均无实现；`look-json.mjs` 的已知码只有原有 7 个。
- 实测：film 使用带 `cuts-shot` 的范围，`look --json` 为空。
- `parentChanged` 也没有承载字段：`DerivedAssetSchema` 无 `lineage` 对象，`derivedFrom` 只记录创建时 sha，无法表达"父源已变"。
- 建议：先在 `ranges` 汇总里把已有证据转成警告，再在 `look` 读取 film 的 `#t=` 并映射；派生索引加 `lineage: { parentChanged, parentSha256AtCreation }`。

### 6.10 P1：`confidenceCap` 检查方向反了

- `execute.mjs:6-21`：rank `exact=0 … hypothesis=3`，判定 `got > max` 才报错，等于"比上限更弱才报错"。
- 实测（直接调用 `validateCapabilityRecords`，cap=`estimated`）：`exact` 接受、`estimated` 接受、`model` 拒绝、`hypothesis` 拒绝。
- SPEC-013 §7.4 / SPEC-011 §7.4 的语义是"结果落在上限内"（置信不得强于上限）。
- 现状 `range.boundary`/`range.shots`/`range.loudness` 都声明 `confidenceCap: 'estimated'`，却产出 `exact`，靠这个反向检查"过关"；同时 SPEC-019 §4.1/§13.2 又期望 `range.boundary` 为 `exact`，文档本身也需要统一。
- 建议：先决定每个 range cap 的意图（boundary 是否真能 `exact`），再把 `assertConfidence` 改成"强于上限即拒绝"，并补测试。

### 6.11 P2：噪声项

- `range.speech` 在无 VAD 模型时 `confidence: unsupported`，但 `m.speechPct` 仍是 `0`；读者可能把"未测量"当 0%。建议 `null` 或省略。
- 错误码与 SPEC 不一致：`unknown-recipe` vs `recipe-unsupported`；`already-exists` 以 `cached: true` 表达但没有 code；`proposal-not-confirmed` 是新增码，文档未登记。
- `range.shots` 的 `shots[0].end = 10.1` 超过源视频 10.0 s（容器时长 10.1 s 被当成帧时长）；建议按帧数钳制。
- `ranges` 的提案条目把提案 id 放进 `evidenceIds`（`prop_…`），与证据 id 语义混用。
- `derivedPathOf` 对派生件再派生会不断把父文件名叠进新文件名（实测出现三段文件名），可读性差但不影响正确性。

## 7. 建议顺序

1. **P0**：修临时文件后缀；补真实 ffmpeg 集成测试；把默认档改为 `visually-lossless`，copy 加验证与 `copy-fallback`。
2. **P1**：`mode` 进入 `derivationKey`；代次从 1 起；derive 帧对齐；GC 的过期/父级/提案状态；A 类证据门与 span 校验；`look` 区间警告与 `lineage.parentChanged`。
3. **P1**：统一 `confidenceCap` 语义并修正检查方向（同时决定 range cap 是否应为 `exact`）。
4. **P2**：依赖 cap 跨探测复用（range.shots 不重跑整片）；`ranges` 有卡路径保持 <200 ms、无卡路径想办法避免整文件哈希；loudness/boundary 的封装开销；`speechPct` 的未测量表示；错误码对齐。

## 8. 限制

- 单机（Windows 11/Git Bash）、单 ffmpeg 构建；数值是量级证据，不是 CI 门槛。
- 合成素材（testsrc2 + flite），不是 `project_wingman`；真实素材的 GOP/码率/音轨会让 copy 前卷更大。
- 没有 VAD 模型，`range.speech` 一直 `unsupported`，语音中段（A6 的 `range-mid-speech`）只能从 `silencedetect` 侧面观察（本素材语音约 2.23–5.0 s，切点 3.2 s 落在语音中段）。
- 没有 B/C 类配方，A9 只能验证到"提案状态门"和"A 类无门"。
- M3（Studio UI、容器级精确 copy）未验证。

## 9. 复现

```bash
# 工作目录
cd .worktrees/feat/R-511-rea-capability-transfer/.dev/range-e2e

# 打开、range 探测与缓存
node ../../packages/openfilm/bin/openfilm.mjs breakdown open --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/boundary10.mp4 --cap range.boundary --range 3.2:6.8 --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/boundary10.mp4 --cap range.boundary --range 3.2:6.8 --json

# 提案与派生（当前会在 ffmpeg 后缀处失败）
node ../../packages/openfilm/bin/openfilm.mjs breakdown propose assets/boundary10.mp4 --from 3.2 --to 6.8 --claim clean-edges --because "test" --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown derive assets/boundary10.mp4 --from 3.2 --to 6.8 --recipe trim --confirm --json

# 绕开后缀问题的模块级 harness（注入 run，其余逻辑为真实代码）
node harness-derive.mjs
node harness-probe.mjs

# 成本
node ../../packages/openfilm/bin/openfilm.mjs breakdown ranges assets/perf110.mp4 --json
node ../../packages/openfilm/bin/openfilm.mjs breakdown probe assets/perf110.mp4 --cap range.loudness --range 20:30 --json
```

原始 ffmpeg 输出与解析脚本在 `/d/openfilm/.dev/range-research/`（`bench.mjs`、`bench2.mjs`、`parse-elst.mjs`、`bench-results.json`、`out_*.mp4`）。
