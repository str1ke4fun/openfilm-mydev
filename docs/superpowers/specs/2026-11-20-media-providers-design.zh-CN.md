---
id: SPEC-003
type: spec
status: 待审
implementation: 已实现（P0；P1 的预算与 route.when、P2 的用户 catalog 已实现；diarization 与签名未做）
date: 2026-11-20
related: [R-509, R-503, R-504, R-505, R-507, R-508]
---

# 媒体 Provider / 模型多候选设计

> **实现进展（2026-12-04 回填）**：P0 已实现。扁平 provider（`id + api + baseURL + apiKeyEnv + models[]`）、`openai-media` / `fal-queue` / `media-json` / `local` adapter、catalog、能力匹配、有序候选、可见回退与已接收任务不重提，落在 `packages/openfilm/studio/server/providers/media/`；用户侧入口见 [SPEC-009](2026-11-22-free-media-models-design.zh-CN.md)。未做：P1 的预算上限（`project.budget.maxUsd` / `route.when.maxCost`）与 P2 的用户自建 catalog、企业 catalog 签名/热更新；模型元数据（io/limits/cost/privacy）在设置 UI 中仍不可编辑。
>
> **实现进展（2026-12-05 回填）**：P1 预算与 P2 用户 catalog 的最小平切片已实现。`project.budget.maxUsd` 进入 `.film/settings.json` 的解析与 PATCH（0 表示只用免费模型，正数允许付费模型，不按精确金额扣减）；`route.when` 的 `inputs`/`minSeconds`/`maxSeconds`/`privacy`/`maxCost`/`quality` 由 `whenMatches` 在 `evaluateCandidate` 里过滤候选；`~/.openfilm/media.catalog.json` 由 `loadUserCatalog` 读取、`mergeCatalogs` 合并（用户 provider 按 id 覆盖、路由与 fallback 用户优先、未知字段保留），`/api/providers` 的 `catalog` 显示来源与版本，版本高于本构建时回落随包 catalog 并带 `problem`；定义服务表单往返保留模型的 io/limits/cost/privacy 等元数据（修复编辑服务名会清空模型元数据的丢数据路径）。未做：diarization（没有 adapter 解析说话人，先不暴露 `--diarize`，避免能力承诺落空）、企业 catalog 签名（路线：对文件原始字节做 detached ed25519 签名，默认不启用校验证书，先保留版本闸门）、命名路线/preset、精确金额与花费记账、catalog 热更新、元数据编辑控件（本轮只保证往返不丢）。
>
> 状态：设计草案 v0.3（按 LLM 侧同构重写）  
> 关联：R-509、R-503、R-504、R-505、R-507、R-508、ADR-015、ADR-016、ADR-017、ADR-018  
> 日期：2026-11-20  
> 范围：`openfilm get` 的图片、视频、音频、TTS、音乐、音效、ASR、抠图、图片/视频搜索、翻译。  
> 不涉及：harness/LLM provider 的配置写入（见 `harness-providers.zh-CN.md`）；任意 HTTP 服务的通用调用（见 `custom-services.mjs`）。

## 0. 结论

1. **不要引入 ProviderDefinition / ProviderInstance 两层。** 媒体 provider 直接按 LLM 侧的 `HarnessProvider` 形状做：`id + api + baseURL + apiKeyEnv + models[]`，key 按 provider id 存。
2. **provider 就是一条连接配置，不是厂商或账号的抽象。** 需要两个地址就写两个 provider 条目；不需要再包一层 instance。
3. **adapter 按协议走，不按厂商走。** `api` 选择协议实现，`baseURL` 只是地址，`models[]` 是这条连接能用的模型。OpenAI 兼容、fal queue 兼容的网关只改配置，不改核心路由。
4. **模型能力是路由的第一等公民。** 每个模型显式声明 `capability + io + limits + features + cost + privacy`；路由先匹配能力，再执行。
5. **Route 是有序候选链，不是自动排名。** 一个能力可以有多个 `{ provider, model }` 候选，第一项是主选，其余是备选。
6. **`--via/--model` 默认钉住。** 显式指定时不自动换 provider；要回退必须显式开启或使用该能力的默认策略。
7. **付费生成默认不静默回退。** ASR、翻译、搜索、抠图可以自动回退；图片、视频、TTS、音乐、音效默认手动或确认后回退。
8. **长任务一旦被服务接收，不能换 provider 重提。** 回执记录 `attempts[]` 和 `accepted`；失败只能恢复或等待。
9. **catalog 是 provider 预设，不是代码注册表。** 随包提供常见 provider 条目和模型清单；用户设置覆盖同 id 的条目，路线可被项目覆盖。
10. **旧配置可以迁移。** 旧 `use[verb] + model[verb]` 变成一条候选；旧 provider 模块按 verb 分组的 `models` 拍平成 `models[]`。

## 1. 现状与证据

### 1.1 已经有的

| 能力 | 代码 | 事实 |
| --- | --- | --- |
| Provider 模块 | `packages/openfilm/studio/server/providers/*.mjs` | 每个 provider 导出 `id/name/env/verbs/models/run`，可以独立实现协议 |
| Provider 契约 | `providers/contract.mjs` | `models` 按 verb 分组；图片/视频有 `ModelSpec` |
| 选择 | `providers/index.mjs` | `chooseProvider()` 只选一个 provider；`--via` 可指定；没有候选链 |
| 设置 | `studio/server/keys.mjs` | `providers.json` 里 `use[verb]`、`model[verb]`，每个能力各一个 |
| 自动填充 | `providers/index.mjs` 的 `fill()` | 没选的能力按 provider 名称排序取第一个已连接的 |
| 运行 | `studio/server/get.mjs` | 选一个 provider，调一次 `provider.run()`；失败不会换 provider |
| 密钥 | `studio/server/keys.mjs` | 按 provider id 存，环境变量优先；app 内用 `seal/unseal` |
| 用户扩展 | `providers/added.mjs` | 用户放一个 `provider.mjs`，属于“写代码扩展” |
| UI | `studio/ui/src/components/settings/ModelsSection.tsx` | 每个能力一个 `ModelPicker` |
| 画布 | `studio/ui/src/lib/canvas.ts` | 节点保存 `via/model`；`ModelSpec` 决定参数 |

结论：**adapter 层已经存在；缺的是“扁平 provider 配置 + 模型能力 + 有序候选 + 可见回退”。**

### 1.2 缺的

| 缺口 | 现在会发生什么 | 影响 |
| --- | --- | --- |
| 每个能力只有一个选择 | 选了 fal 的图片，就不会用另一个网关 | 无法主选/备选 |
| 没有候选链 | 主 provider 失败就直接报错 | 429/5xx/余额不足时要手改设置 |
| provider 不能直接带 baseURL | OpenAI/fal 兼容网关只能改源码 | 每接一个网关都要发版 |
| 模型能力只看 verb | provider 说会 `video`，模型就会被列出 | 音频/参考图/时长不匹配，运行后才失败 |
| 没有成本/隐私策略 | 回退可能从免费跳到付费、从本地跳到云端 | 用户不知道素材去了哪 |
| 没有项目级覆盖 | 全局设置一变，所有项目都变 | 不同项目无法用不同路线 |
| 没有运行尝试记录 | 只知道最后成功/失败 | 无法解释“为什么用了另一个模型” |
| 音频能力没有统一描述 | TTS/ASR 模型只有 `id/name` | 无法按语言、音色、时长、是否支持克隆来路由 |
| UI 只呈现单选择 | 用户看不到“备选”概念 | 失败后不知道还能用谁 |

## 2. 术语

| 术语 | 含义 | 例子 |
| --- | --- | --- |
| Capability | 用户要做的媒体工作 | `image`、`video`、`tts`、`asr`、`music`、`sfx` |
| Provider | 一条连接配置：协议 + 地址 + key 引用 + 模型 | `media-primary`、`fal`、`local` |
| API / Adapter | 协议实现，由 provider 的 `api` 字段选择 | `openai-media`、`fal-queue`、`media-json`、`local` |
| MediaModel | 这条连接下的一个模型及其能力 | `seedance-2.0`、`whisper-1` |
| Route | 一个能力的有序候选列表 | `image: [media-primary/x, fal/y]` |
| Attempt | 一次实际运行尝试 | 主选 503 → 备选成功 |
| Run | 一次用户/agent 发起的完整请求 | `openfilm get image --prompt ...` |

与 LLM 侧的对应关系：

| LLM / harness | 媒体侧 | 说明 |
| --- | --- | --- |
| `HarnessProvider.id` | `MediaProvider.id` | 选择、key、回执的身份 |
| `HarnessProvider.api` | `MediaProvider.api` | 选择协议 adapter |
| `HarnessProvider.baseURL` | `MediaProvider.baseURL` | 连接地址 |
| `HarnessProvider.apiKeyEnv` | `MediaProvider.apiKeyEnv` | 只存变量名 |
| `HarnessModel[]` | `MediaModel[]` | 模型清单；媒体模型多能力字段 |
| 默认模型 | Route 第一候选 | 默认只是偏好 |
| `--dump-config` | `refresh()` / `probe()` | 读有效状态，不猜 |
| provider catalog | `media.catalog.json` | 随包 provider 预设 |

**不共享的部分：** 媒体模型有 `io/limits/features/spec/cost/privacy`；媒体任务有异步 job、文件产物和“已接收后不能重提”的语义。分层同构，字段独立。

## 3. 目标架构

```text
Settings / Project / CLI
        │
        ▼
Route Resolver（纯函数）
  ├─ 展开 { provider, model } 候选
  ├─ 能力匹配、成本/隐私过滤
  └─ 生成 RoutePlan + 诊断
        │
        ▼
Provider Registry
  providers: { id → api + baseURL + apiKeyEnv + models[] }
        │
        ▼
Adapter by api（openai-media / fal-queue / media-json / local）
        │
        ▼
Media file / text / timed words / receipt
```

### 3.1 Provider

```ts
interface MediaProvider {
  id: string;                    // media-primary, fal, local
  name: string;
  api: string;                   // openai-media | fal-queue | media-json | local
  baseURL: string;
  apiKeyEnv?: string;            // 只存变量名
  keysUrl?: string;              // 去哪里建 key
  billingUrl?: string;           // 去哪里充值
  pricingUrl?: string;           // 价格页
  models: MediaModel[];          // 扁平模型清单
  enabled?: boolean;
  origin?: 'catalog' | 'user' | 'built-in';
}
```

规则：

- `id` 唯一；key、route、回执都用它。
- 同一个 `api` 可以有多个 provider 条目，例如主网关和备用网关；但概念上它们都只是 provider。
- `baseURL` 只允许 `https:` 或本机 `http:`；禁止用户名/密码、`file:`、`data:`。
- `models` 是扁平数组，每项带 `capability`；UI 再按能力分组。
- 没有 `enabled: false` 的 provider 不进入自动候选；手动 `--via` 仍可见并给出原因。

### 3.2 MediaModel

```ts
interface MediaModel {
  id: string;
  name?: string;
  capability: Capability;        // image | video | tts | asr | music | sfx | ...
  io?: {
    inputs: Array<'text' | 'image' | 'video' | 'audio' | 'voice-sample' | 'mask' | 'markup' | 'url' | 'lines'>;
    outputs: Array<'image' | 'video' | 'audio' | 'text' | 'timed-words' | 'urls'>;
  };
  spec?: ModelSpec;              // 画布参数来源
  limits?: {
    minSeconds?: number;
    maxSeconds?: number;
    maxRefs?: number;
    maxBytes?: number;
    maxChars?: number;
    languages?: string[];
    voices?: number;
  };
  features?: {
    referenceImages?: boolean | number;
    referenceVideos?: boolean | number;
    firstFrame?: boolean | 'optional' | 'required';
    lastFrame?: boolean;
    audioInput?: boolean;
    audioOutput?: boolean;
    voiceClone?: boolean;
    dialogue?: boolean;
    timedWords?: boolean;
    diarization?: boolean;
    orientation?: string[];
    license?: string;
  };
  cost?: { kind: 'free' | 'metered' | 'unknown'; note?: string };
  privacy?: 'local' | 'cloud' | 'either' | 'unknown';
  quality?: 'draft' | 'standard' | 'premium';
  latency?: 'fast' | 'normal' | 'slow';
  source?: 'catalog' | 'discovered' | 'merged';
  status?: 'ready' | 'degraded' | 'unknown' | 'unavailable';
}
```

约定：

- `io` 是路由的主要依据；省略时由 `capability + spec` 推导。
- `audio` 与 `voice-sample` 分开：ASR 需要 `audio`（或 `video`），TTS 克隆需要 `voice-sample`。
- `spec` 继续服务画布；`limits/features` 服务路由。两者不互相替代。
- 没有 `cost/privacy` 的模型是 `unknown`；自动路由不能把它当作免费或本地。
- 运行时发现但 catalog 没描述的模型，标 `source: discovered`、`status: unknown`，只能手动选，不参与自动回退。

### 3.3 能力矩阵

| Capability | 典型输入 | 输出 | 路由关键限制 |
| --- | --- | --- | --- |
| `image` | text, image(ref), mask, markup | image | 比例、尺寸、参考图数、透明、mask/markup、格式 |
| `video` | text, image, video, audio | video | 时长、比例、首尾帧、参考图/视频、音频驱动、分辨率 |
| `tts` | text, voice-sample | audio, timed-words | 语言、音色、克隆、对话、最大字数 |
| `music` | text | audio | 时长、风格、是否带人声 |
| `sfx` | text | audio | 时长、格式 |
| `asr` | audio, video | text, timed-words | 语言、最大时长/字节、词级时间戳 |
| `cutout` | image | image(alpha) | 输入尺寸、输出格式 |
| `image-search` | text | urls | 数量、方向、授权/来源 |
| `video-search` | text | urls | 数量、方向、授权/来源 |
| `translate` | lines | text | 语言、行数、是否保留时间 |
| `web-search` / `web-fetch` | query / url | text | 数量、域名限制 |

这张表是 resolver 的输入，不是 UI 的装饰。模型不满足输入/输出/限制时，不应进入自动候选。

### 3.4 Route 与 Attempt

```ts
interface RouteEntry {
  provider: string;              // MediaProvider.id
  model: string;                 // MediaModel.id
  enabled?: boolean;
  when?: {
    inputs?: string[];
    minSeconds?: number;
    maxSeconds?: number;
    privacy?: 'local' | 'cloud' | 'either';
    maxCost?: 'free' | 'metered';
    quality?: 'draft' | 'standard' | 'premium';
  };
}

type Route = RouteEntry[];       // 第一项主选，其余备选

interface Attempt {
  id: string;
  provider: string;
  model: string;
  startedAt: number;
  endedAt?: number;
  status: 'ok' | 'failed' | 'skipped';
  code?: string;
  message?: string;              // 已脱敏
  retryable?: boolean;
  accepted?: boolean;            // 服务是否已经接收任务
  fallbackFrom?: number;
}
```

`Attempt` 是回执的一部分，不是日志里的可选字段。用户和 agent 都要能看到“主选为什么没成、备选用的是谁”。

## 4. 路由

### 4.1 优先级

从高到低：

1. **命令显式指定**：`openfilm get image --via media-primary --model image-v1`。
2. **项目覆盖**：`.film/settings.json` 的 `mediaRoutes`。
3. **全局路线**：`providers.json` 的 `routes[capability]`。
4. **旧版选择**：`use[verb] + model[verb]`（迁移后成为一条候选）。
5. **无路由**：不自动猜；返回 `no-route`，列出哪些 provider 未连接、哪些模型能力不匹配。

`--via` 是“钉住”，默认不启用其它候选；要回退必须显式 `--fallback retryable|always`，或该能力默认允许自动回退。

### 4.2 资格匹配

一个候选要同时满足：

- provider 存在、`enabled !== false`、已连接。
- provider 声明了该能力对应的模型。
- 模型 `capability` 等于本次能力。
- 模型 `io.inputs` 覆盖本次输入；`io.outputs` 覆盖本次输出。
- `limits` 覆盖本次时长、参考数、字节数、语言、音色数。
- `spec` 覆盖本次比例、尺寸、帧、格式、mask/markup 等具体参数。
- 路由 `when` 的成本/隐私/质量条件满足。
- provider 没有处于熔断冷却。

不满足时，resolver 要能回答“差在哪”：

```text
image 没有可用候选
  media-primary：模型 image-v1 最多 4 张参考图，这次给了 6 张
  fal：未连接（FAL_KEY）
  local：已连接，但模型 local-image-v1 不支持透明背景
```

这比“没有可用 provider”有用得多。

### 4.3 回退策略

| 能力 | 默认 | 允许自动回退 | 说明 |
| --- | --- | --- | --- |
| `asr` | `retryable` | 是 | 幂等、相对便宜 |
| `translate` | `retryable` | 是 | 幂等；换模型要标 `madeWith` |
| `image-search` / `video-search` / `web-search` | `retryable` | 是 | 只读检索 |
| `cutout` | `retryable` | 是 | 幂等，但输出质量可能不同 |
| `image` | `manual` | 显式 | 付费、结果有创作差异 |
| `tts` / `music` / `sfx` | `manual` | 显式 | 付费、音色/风格差异大 |
| `video` | `manual` | 显式 | 最贵、最长；提交后不能重提 |

规则：

- 只对“可重试错误”回退：429、5xx、网络超时、连接失败。
- 对 400/401/403/内容审核/参数不匹配，不回退；先修配置或输入。
- **任务已被服务接收**（`accepted: true` 或 `ctx.checkpoint` 已写）后失败：只允许恢复/继续等待，不允许换 provider 重新提交，避免重复扣费。
- 回退到不同价格档位时，如果原请求已经通过付费确认，必须重新确认；`--yes` 只对当前候选有效。
- 回退成功也要在回执和 UI 里写明；不能把备选结果伪装成主选。

### 4.4 粘性与重跑

- 画布节点保存 `via/model`；重跑同一节点优先用同一组合。
- 如果该组合不可用，显示“改用备选？”而不是静默换。
- 项目级 `mediaRoutes` 可以固定一组路线，适合需要可复现交付的项目。
- 一次运行的回执保存 `attempts` 和最终 `via/model`；下一次重跑可据此复现。

### 4.5 项目覆盖

项目设置放在 `.film/settings.json`，与 `fps/trackNames/motionBlur` 同级：

```json
{
  "mediaRoutes": {
    "image": [
      { "provider": "media-primary", "model": "image-v1" },
      { "provider": "fal", "model": "fal-ai/flux-2-pro" }
    ],
    "video": [
      { "provider": "fal", "model": "seedance-2.0" }
    ]
  }
}
```

规则：

- 项目覆盖只影响该项目，不写全局 `providers.json`。
- 项目路由里的 provider 不存在时，回退到全局并给出警告，不阻断打开项目。
- 项目导出/复制时 `.film/settings.json` 随项目走，路线也跟着走；这是有意的，方便交付可复现。
- 项目设置里不存 key。

## 5. Provider 配置与 catalog

### 5.1 文件位置

- 源码/随包：`packages/openfilm/studio/server/providers/media.catalog.json`
- 用户覆盖：`~/.openfilm/media.catalog.json`（可选，P2）
- 示例：`docs/superpowers/specs/examples/media.catalog.example.json`
- 用户设置：`~/.openfilm/providers.json`

放在 `packages/openfilm` 而不是 `apps/desktop/resources`，因为 `npx openfilm` 和桌面版共用同一个 Studio server；桌面资源目录里的文件 CLI 读不到。

### 5.2 Catalog 结构

```jsonc
{
  "version": 1,
  "providers": {
    "media-primary": {
      "name": "主媒体网关",
      "api": "openai-media",
      "baseURL": "https://media.example.com/v1",
      "apiKeyEnv": "MEDIA_PRIMARY_API_KEY",
      "models": [
        {
          "id": "image-v1",
          "name": "Image v1",
          "capability": "image",
          "io": { "inputs": ["text", "image"], "outputs": ["image"] },
          "spec": { "ratios": ["16:9", "9:16", "1:1"], "refs": 4, "sizes": ["1k", "2k"] },
          "limits": { "maxRefs": 4 },
          "features": { "referenceImages": true, "transparent": false },
          "cost": { "kind": "metered", "note": "按网关结算" },
          "privacy": "cloud",
          "quality": "standard"
        }
      ]
    }
  },
  "routes": {
    "image": [
      { "provider": "media-primary", "model": "image-v1" },
      { "provider": "fal", "model": "fal-ai/flux-2-pro" }
    ]
  }
}
```

完整示例见 `docs/superpowers/specs/examples/media.catalog.example.json`。

### 5.3 按协议接，不按厂商接

| 网关类型 | 做法 | 是否需要改核心路由 |
| --- | --- | --- |
| OpenAI 兼容（`/v1/images/generations`、`/v1/audio/transcriptions` 等） | `api: "openai-media"` + `baseURL` + key | 否 |
| fal queue 兼容 | `api: "fal-queue"` + `baseURL` + key | 否 |
| 自定义 JSON 协议 | `api: "media-json"` + `baseURL` + key；协议字段固定 | 否，前提是网关实现该协议 |
| 完全不同的签名/异步协议 | 新增一个 `api` adapter | 只加 adapter，不改 resolver |
| 只是任意 HTTP 服务，没有模型概念 | 继续用 `custom-services.mjs` 的 `openfilm get call` | 否 |

“不改核心路由”不等于“所有网关都零代码”。`api` 是协议选择器；协议不兼容时 adapter 是必要的。但 adapter 只实现协议，不复制路由、密钥、UI，也不按厂商拆模块。

### 5.4 发现与合并

- adapter 的 `refresh(provider)` 能返回模型时，以发现结果补充 `id/name/status`。
- Catalog 里的模型是“允许路由的集合 + 能力元数据”。
- 发现到但 catalog 没描述的模型：`source: discovered`、`status: unknown`，只能手动选，不参与自动回退。
- Catalog 描述但服务没返回的模型：`status: unavailable`，保留在 UI 并说明“服务未列出”，不静默删除。
- Catalog 版本进 `release.json`，启动时校验；解析失败时回退到内置定义 + 旧 `use/model`，不能让整个 Services 页面空白。

### 5.5 安全

- Catalog 不含 key；只允许 `apiKeyEnv` 名称。
- `baseURL` 只允许 https 或本机 http；禁止用户名/密码、`file:`、`data:`。
- key 按 provider id 存；修改 `baseURL` 后 UI 提示重新探测，不在日志里打印 key。
- 诊断、日志、回执不输出 key；错误响应里的 key 要 redact。
- 用户 catalog 覆盖随包 catalog 时显示来源和版本；企业分发可以只替换 catalog 文件，不重打 `app.asar`。

## 6. 设置 v2 与迁移

### 6.1 `providers.json` v2

```jsonc
{
  "version": 2,
  "keys": { "media-primary": "<sealed>", "fal": "<sealed>" },
  "providers": {
    "media-primary": {
      "name": "主媒体网关",
      "api": "openai-media",
      "baseURL": "https://media.example.com/v1",
      "apiKeyEnv": "MEDIA_PRIMARY_API_KEY",
      "enabled": true
    }
  },
  "routes": {
    "image": [
      { "provider": "media-primary", "model": "image-v1" },
      { "provider": "fal", "model": "fal-ai/flux-2-pro" }
    ],
    "asr": [
      { "provider": "openai", "model": "whisper-1" }
    ]
  },
  "fallback": {
    "image": "manual",
    "asr": "retryable"
  },
  "off": [],
  "custom": [],
  "accounts": {},
  "libraryOff": false
}
```

`providers` 只存“与 catalog 默认值不同”的字段；内置 provider 不写也能工作。`models` 可以写在 provider 条目里覆盖 catalog，也可以完全由 adapter 的 `refresh()` 提供。

### 6.2 从 v1 迁移

读取 v1：

```json
{ "keys": {}, "use": { "image": "fal" }, "model": { "image": "fal-ai/flux-2-pro" } }
```

迁移为：

```json
{
  "version": 2,
  "routes": {
    "image": [{ "provider": "fal", "model": "fal-ai/flux-2-pro" }]
  }
}
```

规则：

- 一个 `use/model` 变成一条候选，不自动加备选。
- 写回时同时写 `routes` 和旧 `use/model`（第一候选），让旧版 OpenFilm 仍能读。
- `use` 里的 `'auto'` 仍按旧逻辑忽略；不要把它迁成一条假路由。
- 旧 provider 模块的 `models` 按 verb 分组，迁移时拍平成 `models[]`，每项补 `capability`。
- 迁移失败不阻断启动；状态显示“设置需要修复”，保留原文件副本。

### 6.3 密钥

- 旧 key 仍按 provider id 存；默认 provider id 不变，所以旧 key 继续可用。
- 新 provider 条目 key 也按 provider id 存；一个 provider 一把 key。
- 同一个 `api` 的两个 provider 条目各自有 key；这不是“实例”概念，只是两条独立配置。
- 删除 provider 时，先移除指向它的路由；如果该路由没有其它候选，保留为 `provider-missing`，不要静默删能力。

## 7. CLI、Agent 与 UI

### 7.1 CLI

保留现有参数：

```sh
openfilm get image --prompt "..." --via media-primary --model image-v1
openfilm get video --prompt "..." --via fal --model seedance-2.0 --yes
```

新增：

```sh
openfilm get image --prompt "..." --fallback retryable
openfilm get image --prompt "..." --no-fallback
openfilm get asr --src a.mp4 --max-cost free
openfilm models list --capability image --json
openfilm models explain image --inputs text,image --ratio 16:9 --refs 6
```

语义：

- `--via/--model`：钉住一个组合；默认 `--no-fallback`。
- `--fallback manual|retryable|always`：覆盖该能力的默认回退策略。
- `--max-cost free|metered`、`--privacy local`：额外的路由过滤。
- `openfilm models explain`：不产生费用，解释“为什么这个能力没有候选/为什么选了这个模型”。

### 7.2 回执

`RunResult.receipt` 增加：

```json
{
  "provider": "fal",
  "model": "seedance-2.0",
  "route": "video",
  "attempts": [
    { "provider": "media-primary", "model": "video-v1", "status": "failed", "code": "rate-limited", "retryable": true, "accepted": false },
    { "provider": "fal", "model": "seedance-2.0", "status": "ok", "accepted": true }
  ],
  "fallbackUsed": true
}
```

规则：

- `attempts` 不含 key、Authorization、完整 URL query。
- 失败原因保留 provider 的错误码/摘要，UI 可展开。
- `fallbackUsed` 让 agent 在回复用户时说明“主选失败，已用备选”。
- 画布节点的 `made/by` 记录最终 provider/model；历史保留 attempts。
- 恢复的 job 要标 `resumed: true`，不要伪装成新生成。

### 7.3 UI

Settings → Services 改成两层：

```text
能力路线
  图片    [主媒体网关 · Image v1]  [+ 备选]
          ↳ fal.ai · FLUX.2 [pro]    [设为备选] [移除]
  视频    [fal.ai · Seedance 2.0]   [+ 备选]
  语音    [主媒体网关 · Voice v1]   [+ 备选]
  转写    [OpenAI · Whisper]        [+ 备选]

服务连接
  [主媒体网关] 已连接 · 3 个模型 · OpenAI 兼容     [测试] [编辑]
  [fal.ai]     已连接 · 8 个模型 · fal queue       [测试] [编辑]
  [OpenAI]     未连接                               [连接]
  [本地服务]   2 个模型已启用                        [管理]

本项目的路线
  [ ] 使用项目覆盖（只写 .film/settings.json）
```

能力行：

- 主选 + 备选按顺序显示；拖拽排序。
- 每个模型显示能力徽章：文字/图片/视频/音频、参考图数、最长时长、是否支持音频输入、成本档、隐私。
- “测试”只做轻量探测；付费生成不在这里偷偷跑。
- 失败时展开 `what/why/next/where`：最后一个 attempt 的错误、打开 provider 页面、打开日志、复制诊断。
- “本项目使用”开关写 `.film/settings.json`，不写全局。

服务卡：

- 显示 provider 名、`api`、`baseURL`、key 来源、模型数、最后探测时间。
- 同一 `api` 可以有多个 provider 条目；UI 只显示为多条连接，不引入额外层级。
- 删除 provider 前显示会影响哪些能力路线。

画布：

- 模型选择器仍按 `(provider, model)` 列出，但标出“默认路线”“备选”“不可用”。
- 节点已有 `via/model` 时，不因为全局路线变化而静默改；运行失败时提示“改用备选？”。
- `ModelSpec` 仍是画布参数的唯一来源；路由不猜测模型能力。

### 7.4 错误契约

| code | what | next | where |
| --- | --- | --- | --- |
| `no-route` | 这个能力没有可用候选 | 连接服务/添加模型/改路线 | 能力行 |
| `provider-missing` | 路线指向的 provider 不存在 | 重新选择/删除候选 | 路线编辑器 |
| `unsupported-api` | provider 的 `api` 没有 adapter | 换 `api`/新增 adapter | 服务卡 |
| `key-missing` | provider 已配置但缺 key | 输入 key/使用环境变量 | 服务卡 + `apiKeyEnv` |
| `invalid-key` | key 无效或权限不足 | 重新输入/打开 key 页面 | 服务卡 |
| `unreachable` | 地址不可达 | 检查 baseURL/网络/代理 | 服务卡 + 诊断 |
| `capability-mismatch` | 模型不支持这次输入/参数 | 换模型/改参数 | 模型详情 |
| `cost-exceeded` | 超过本次成本限制 | 放宽限制/换免费模型 | 路线行 |
| `privacy-violation` | 会越过本地隐私边界 | 改路线/显式允许云端 | 路线行 |
| `rate-limited` | 服务限流 | 稍后重试/换备选 | 服务卡 + 重置时间 |
| `quota` / `balance` | 余额或配额不足 | 充值/换服务 | billing 页面 |
| `moderation` | 内容审核拒绝 | 改提示词/素材 | 服务卡 |
| `job-in-flight` | 任务已接收，不能换 provider | 恢复/继续等待 | 运行详情 |
| `confirmation-required` | 付费候选未获确认 | 确认/换免费候选 | 确认卡 |

## 8. 健康、探测与首启

### 8.1 状态

| 状态 | 含义 | 用户看到 | 下一步 | 证据位置 |
| --- | --- | --- | --- | --- |
| `not-configured` | 还没有 provider | “图片还没有服务” | 添加连接/使用 catalog | 能力行 |
| `unsupported-api` | provider 的 `api` 没有对应 adapter | “这个协议暂不支持” | 换 `api`/新增 adapter | 服务卡 |
| `key-missing` | provider 存在但缺 key | “需要 MEDIA_PRIMARY_API_KEY” | 输入 key/使用环境变量 | 服务卡 |
| `invalid-key` | 探测明确返回 401/403 | “密钥无效或权限不足” | 重新输入/打开 key 页面 | 服务卡 |
| `unreachable` | DNS/连接/超时失败 | “地址不可达” | 检查 baseURL/网络 | 服务卡 + 诊断 |
| `no-models` | 连接成功但没有声明模型 | “服务没有可用模型” | 同步模型/catalog | 服务卡 |
| `capability-missing` | 有模型但不支持当前能力 | “这个模型不支持音频输入” | 换模型/改路线 | 模型详情 |
| `degraded` | 上次探测失败，但有旧快照 | “上次同步失败，显示缓存模型” | 重试探测 | 服务卡 |
| `ready` | 连接、key、模型都可用 | “已连接 · N 个模型” | 选择路线 | 服务卡 |

### 8.2 探测原则

- `probe()` 只做低成本、非生成性的检查：`/models`、key 校验、本地进程/模型存在性。
- 没有免费探测端点时返回 `unknown`，不发起一次付费生成来“测试”。
- `refresh()` 只更新模型清单，失败不抛；状态标 `degraded`，保留上次结果。
- 探测结果带 `checkedAt`、`latencyMs`、`source`；UI 显示“2 分钟前检查”。
- 熔断只影响自动回退；用户手动选择仍可尝试，但要走付费确认。

### 8.3 首启流程

```text
打开 OpenFilm
  → 读取 providers.json / 环境变量 / media.catalog.json
  → 有已连接 provider：能力行显示 ready，继续
  → 没有可用 provider：
      能力行显示 no-route
      服务卡显示 catalog 中匹配到的 provider（api + baseURL + key 来源）
      [使用这个 provider] → 已有环境变量则直接 probe；没有则只问一次 key
      → probe 成功：ready，默认路线指向它
      → probe 失败：显示 HTTP/原因 + “打开配置”“复制诊断”“稍后再试”
  → 用户跳过：不阻断编辑，只在该能力第一次使用时再次提示
```

关键点：

- **不要求用户选择主 harness 再打补丁。** harness 和媒体 provider 是两条独立连接；装 OpenFilm 不修改第三方 harness。
- **不静默连接。** catalog 命中只代表“有一个推荐连接”，不代表用户已经同意把素材发到那里。
- **不把失败压缩成一个“失败”。** 至少区分缺 key、key 无效、地址不可达、无模型、能力不匹配。
- **不在首启跑付费生成。** “测试连接”永远不扣费。
- **按 provider id / baseURL 匹配。** 匹配到后预填，不要求用户手抄地址。
- **多 harness 不是多媒体 provider。** 一个 harness 可以调用 OpenFilm 的媒体能力；媒体 provider 不因 harness 切换而重置。

## 9. 成本、隐私与安全

### 9.1 成本

- `cost.kind = free | metered | unknown` 是路由过滤的最小单元。
- `unknown` 不等于免费；自动路由不能把 `unknown` 放到 `free` 请求里。
- 精确价格不写进 catalog 的硬编码金额，避免过期；需要金额时只给 `pricingUrl` 和可选的 `estimate`，并标“估算”。
- `--yes` 只对当前候选有效；回退到更贵候选必须重新确认。
- 不改变现有图片/TTS 的确认节奏；第一版仍只在视频等已有确认点询问。只有“回退跨到更贵候选”才新增确认。
- 预算（P1）：`project.budget.maxUsd` 或 `route.when.maxCost`；先做“免费/付费”两档，不急着做精确金额。

### 9.2 隐私

- `privacy = local`：素材不离开本机；失败不自动回退云端。
- `privacy = cloud`：素材会发给第三方；UI 在路线和确认卡上显示。
- `privacy = unknown`：按最保守处理，不参与自动路由。
- 同一个项目可以固定 `privacy`，避免 agent 在某次运行中把素材发到云端。
- 回执记录 `privacy` 和 `provider`，方便审计。

### 9.3 安全

- `baseURL` 只允许 `https:` 或本机 `http:`；拒绝用户名/密码、`file:`、`data:`。
- key 按 provider id 存；修改 baseURL 后提示重新探测。
- 诊断、日志、回执、错误文本全部 redact key/token/签名 URL。
- 远程素材下载要限制协议、大小、重定向和目标主机，防 SSRF。
- 不把用户 prompt 全文写进普通日志；需要排障时写摘要/哈希，或由用户显式导出诊断包。
- 企业 catalog 可以替换，但必须带来源和版本；签名/热更新是 P2，先做“随包固定 + 显示来源”。

## 10. 测试与验收

### 10.1 纯函数

- `toCapabilities()`：`spec.refs`、`spec.clip`、`spec.voice`、`limits` 的合并。
- `match()`：图片参考图过多、视频时长超限、TTS 语言不支持、ASR 输入不是音频。
- `expandCandidates()`：CLI 钉住、项目覆盖、全局、legacy、去重。
- `canFallback()`：manual/retryable/always；accepted 后永远 false。
- v1 → v2 → v1 写回。

### 10.2 集成

用本地 mock 服务：

- 主选 503、备选成功 → `fallbackUsed: true`，attempts 两条。
- 主选 429、备选 401 → `fallback-exhausted`，两个原因都可见。
- 参考图 6 张、模型最多 4 张 → 运行前 `capability-mismatch`，不发请求。
- 视频提交后断网 → 不换 provider；恢复同一 job。
- OpenAI 兼容网关 + fal provider 并存 → 各自使用自己的 key。
- 本地模型失败 + `privacy: local` → 不自动回退云端。
- 删除 provider → route 变 `provider-missing`，不静默改能力。

### 10.3 UI

- 能力行可排序；主选/备选状态正确。
- 同一 `api` 添加第二个 provider；key 来源分别显示。
- 失败卡显示 `what/why/next/where`。
- 项目覆盖开关只写 `.film/settings.json`。
- 没有显式教程时，用户仍能从状态卡完成连接/修复。

### 10.4 手工冒烟

- [ ] 现有 v1 用户升级后，图片/视频/TTS 的选择不变。
- [ ] OpenAI 兼容网关作为图片主选、fal 作为备选，主选限流时回退可见。
- [ ] 两个 provider 使用不同 key，互不串用。
- [ ] 音频模型只在具备 audio 输入/输出能力时进入候选。
- [ ] 视频任务提交后断网，恢复后不会重复扣费。
- [ ] 切换项目路线不影响其它项目。
- [ ] 删除 key 后能力行显示 `key-missing`，不是“没有 provider”。

## 11. 分阶段

| 阶段 | 内容 | 交付 |
| --- | --- | --- |
| 1 | 扁平 provider schema + route resolver + v1 迁移 + attempts | 数据结构正确；现有行为不变 |
| 2 | 模型能力匹配 + ASR/翻译/搜索自动回退 + UI 候选顺序 | 解决限流/5xx 的手动切换 |
| 3 | catalog + `baseURL/api/models[]` provider 条目 + OpenAI/fal 兼容 adapter | 网关不改核心路由即可接入 |
| 4 | 成本/隐私策略 + 熔断 + 项目覆盖 | 可控、可解释 |
| 5 | 命名路线（fast/quality/local）+ 多 provider 预设 | 面向不同项目和 agent 的预设 |

阶段 1 是基础，但**阶段 3 才是“自定义 provider 真正可用”的验收线**；只做阶段 1/2 仍然要 dev 改 provider 模块才能接新网关。

## 12. 开放问题

1. 成本档是否足够，还是需要“每次预估价格”？前者可维护，后者容易过期。
2. 回退默认策略是否按能力固定，还是允许每个项目覆盖？
3. 自定义网关的模型能力由 catalog 声明，还是由网关的 `/models` 返回？两者冲突时谁赢？
4. 同一 provider 的多个 key 是否允许？还是必须拆成多个 provider 条目？
5. 本地模型失败是否永远不自动回退云端，还是给用户一个显式开关？
6. 视频/长任务“已接收”的判定：以 provider 的 checkpoint 为准，还是以 HTTP 202/任务 id 为准？
7. 自定义 HTTP 服务是否要升级成“无模型 provider”，还是继续只走 `openfilm get call`？
8. 命名路线（fast/quality/local）是否第一版就需要，还是等项目覆盖稳定后再加？
9. Catalog 是否允许热更新/企业替换？如果允许，签名和来源怎么校验？
10. 是否需要把“模型能力”暴露给 agent 的 `openfilm models` 输出，让 agent 自己选模型？还是只让 agent 用路由？

## 附录 A：示例与相关文档

- `docs/superpowers/specs/examples/media.catalog.example.json`：provider、模型、路线、回退策略的完整示例。
- `docs/superpowers/specs/2026-11-20-media-provider-contract-design.zh-CN.md`：实现契约；扁平 provider、能力归一化、路由算法、accepted 守卫与代码骨架。
- `docs/superpowers/specs/2026-11-20-harness-providers-design.zh-CN.md`：LLM/harness 侧的对应设计。
- `docs/superpowers/specs/2026-11-20-novice-onboarding-design.zh-CN.md`：模型选择卡片和失败恢复的 UI 契约。
- `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md`：为什么“音频输入能力”必须在路由层可见。

## 附录 B：预计改动点

| 文件 | 改动 | 风险 |
| --- | --- | --- |
| `studio/server/keys.mjs` | `ProviderSettings` v2、扁平 providers、迁移 | 旧文件兼容 |
| `studio/server/providers/index.mjs` | `resolveRoute()`、provider registry、回退 | 不要破坏 `chooseProvider` |
| `studio/server/providers/contract.mjs` | `MediaModel` 能力字段、provider 上下文 | 可选字段，旧 provider 不写也能跑 |
| `studio/server/providers/*.mjs` | 按 `api` 归一化，支持 `baseURL`，声明模型能力 | 逐个 adapter 冒烟 |
| `studio/server/get.mjs` | 运行 attempts、回退、回执 | 付费确认不能重复 |
| `studio/server/project-settings.mjs` | `mediaRoutes` | 项目文件兼容 |
| `studio/ui/src/lib/providers.ts` | v2 state、扁平 providers、routes | 旧 UI 字段保留 |
| `studio/ui/src/components/settings/ModelsSection.tsx` | 能力行 + 候选排序 + provider 卡 | 不做教程 |
| `studio/ui/src/components/canvas/*` | 默认路线/备选/不可用标记 | 不静默改节点 |