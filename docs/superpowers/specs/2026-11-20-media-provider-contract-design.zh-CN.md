---
id: SPEC-004
type: spec
status: 待审
implementation: 已实现（P0；P1 的预算与 route.when、P2 的用户 catalog 已实现；diarization 与签名未做）
date: 2026-11-20
related: [R-509, R-503, R-504, R-505, R-507, R-508]
---

# 媒体 Provider / 模型实现契约

> **实现进展（2026-12-04 回填）**：P0 契约已实现。`defined.mjs` 的扁平 provider 校验、`media/capabilities.mjs` 的能力匹配与诊断、`media/execute.mjs` 的候选链/回退/幂等键、`media/errors.mjs` 的统一错误词表与 `media/catalog.mjs` 的 catalog 合并均在 `packages/openfilm/studio/server/providers/media/`。未做：P1 的 diarization 与预算、P2 的用户 catalog / 命名路线 / 企业签名。
>
> **实现进展（2026-12-05 回填）**：P1 预算与 P2 用户 catalog 的契约切片已实现。`.film/settings.json` 的 `budget.maxUsd` 可读写，`patchProjectSettings` 保留未知字段（`mediaRoutes` 不再被编辑器 PATCH 抹掉）；`maxUsd: 0` 在 `routePlanFor` 里翻成 `max-cost: free`，正数放行付费模型。`route.when` 由 `whenMatches` 实现并在 `evaluateCandidate` 中执行，失配记为 `capability-mismatch` 并附 detail，不新增诊断码。用户 catalog 走 `loadUserCatalog`/`mergeCatalogs`：按 id 合并 provider、用户 routes/fallback 优先、未知字段保留、catalog 版本高于 2 拒绝。定义服务的模型元数据在表单里原样往返，身份字段（id/name/capability/voices）不会被元数据覆盖。未做：diarization（无 adapter 请求/解析 speaker）、企业签名校验与命名路线（签名路线见 SPEC-003 进展）、精确金额与预算确认（`needsConfirmation` 仍是未被设置的钩子）。
>
> 状态：设计草案 v0.2（按 LLM 侧同构重写）  
> 关联：R-509、R-503、R-504、R-505、R-507、R-508、ADR-015、ADR-016、ADR-017、ADR-018  
> 日期：2026-11-20  
> 关系：`media-providers.zh-CN.md` 是总览；本文是实现契约，回答“provider 怎么配、adapter 怎么选、路由怎么判、失败怎么恢复”。  
> 范围：`openfilm get` 的图片、视频、TTS、音乐、音效、ASR、抠图、搜索、翻译，以及这些能力在 Settings、画布、agent 和 CLI 中的统一入口。  
> 不涉及：harness/LLM provider 的配置写入（见 `harness-providers.zh-CN.md`）；任意 HTTP 服务的通用调用（见 `custom-services.mjs`）。

## 0. 结论

1. **媒体 provider 直接复用 LLM 侧的扁平形状：`id + api + baseURL + apiKeyEnv + models[]`。** 不再引入 `ProviderDefinition` / `ProviderInstance`，也不把账号或额外身份做成核心概念。
2. **`api` 是协议选择器。** `openai-media`、`fal-queue`、`media-json`、`local` 等 adapter 读取同一个 provider 条目；`baseURL` 只决定请求发到哪里。
3. **`models[]` 是扁平数组。** 每项带 `capability`，UI 再按能力分组；不再用 `models: { image: [...], video: [...] }` 作为新格式。
4. **key 按 provider id 存。** 一个 provider 一把 key；需要两个地址就写两个 provider 条目，不额外包一层。
5. **模型能力是路由的第一等公民。** `io/limits/features/spec` 归一化成 `ModelCapabilities`，由纯函数匹配。
6. **Route 是有序候选链。** `{ provider, model }` 第一项主选，其余备选；resolver 不做自动排名。
7. **`--via/--model` 默认钉住。** 显式指定时默认不换 provider；回退必须显式开启或由能力策略允许。
8. **付费生成默认不静默回退。** ASR、翻译、搜索、抠图可自动回退；图片、视频、TTS、音乐、音效默认手动或确认后回退。
9. **任务已接收后不能换 provider 重提。** `ctx.checkpoint()` 是 accepted 信号；之后只能恢复或继续等待。
10. **首启是状态，不是教程。** 每个 provider 显示 `ready / key-missing / invalid-key / unreachable / no-models / capability-mismatch`，并给出 `what / why / next / where`。

## 1. 与 LLM / harness 侧的对应关系

| LLM / harness | 媒体侧 | 复用内容 | 不能照搬的内容 |
| --- | --- | --- | --- |
| `HarnessProvider.id` | `MediaProvider.id` | 选择、key、回执的身份 | 媒体 provider 还要声明模型清单 |
| `HarnessProvider.api` | `MediaProvider.api` | 选择协议 adapter | 媒体协议更多，不能只有一个 OpenAI 兼容 |
| `HarnessProvider.baseURL` | `MediaProvider.baseURL` | 连接地址 | 媒体还有异步任务、文件下载、签名 URL |
| `HarnessProvider.apiKeyEnv` | `MediaProvider.apiKeyEnv` | 只存变量名 | 媒体 key 的权限/配额差异更大 |
| `HarnessModel[]` | `MediaModel[]` | 模型清单 | 媒体模型有输入/输出、时长、参考图、音色、隐私、成本 |
| 默认模型 | Route 第一候选 | “默认只是偏好” | 媒体路线按能力分别配置，并允许项目覆盖 |
| `--dump-config` | `refresh()` + `probe()` | 读有效状态，不猜 | 媒体探测不能偷偷跑一次付费生成 |
| provider catalog | `media.catalog.json` | 随包 provider 预设 | 媒体 catalog 还要声明模型能力与默认路线 |
| key store | provider key store | 只存引用/密文，UI 只显示来源和 last4 | 媒体 key 按 provider id，不按厂商/额外分层 |

**边界：** 两套设计共享“扁平 provider、adapter 由 api 选择、状态机、密钥不落日志”的原则，但不共享 TypeScript 类型、JSON 文件或 IPC 路由。

## 2. 核心不变量

1. **一个请求只在一个 provider/model 上产生一次“已接收”的任务。** 没有 `accepted` 证据时才可以换候选。
2. **resolver 是纯函数。** 输入是请求、路由设置、provider 快照；输出是候选、跳过原因和执行策略。不发请求、不读密钥值、不写设置。
3. **模型不满足硬条件就不进入可执行候选。** 运行前失败优于扣费后失败。
4. **回退不能跨过隐私边界。** `privacy: local` 不能自动去云端；`unknown` 不能当作 `free` 或 `local`。
5. **回退不能跨过付费确认。** `--yes` 只对当前候选和当前价格档有效；换到更贵候选要重新确认。
6. **key 不进入回执、日志、URL 和错误文本。** 诊断只显示来源、last4 和脱敏后的服务错误。
7. **旧配置不会被静默删除。** provider 删除、模型下架、catalog 升级都要保留可解释的 `missing` 状态。
8. **画布节点的 `via/model` 不被全局路线静默改写。** 全局变化只影响“没有钉住”的请求；重跑时先提示再换。
9. **`api` 失败要能定位。** 是协议不兼容、地址错误、key 错误、模型不存在，还是模型能力不匹配，必须分开报。

## 3. 分层与代码边界

```text
CLI / Agent / Canvas / Settings
              │
              ▼
        MediaRequest + Requirement
              │
              ▼
      Route Resolver（纯函数）
        ├─ 展开 { provider, model } 候选
        ├─ 能力匹配
        ├─ 成本/隐私过滤
        └─ 生成 RoutePlan + 诊断
              │
              ▼
      Route Executor（有副作用）
        ├─ 逐个 attempt
        ├─ accepted 守卫
        └─ 回执 attempts[]
              │
              ▼
      Provider Registry
        providers: { id → api + baseURL + apiKeyEnv + models[] }
              │
              ▼
      Adapter by api（协议实现）
        run(provider, verb, args, ctx) / refresh(provider) / probe(provider)
              │
              ▼
      Media file / text / timed words / receipt
```

### 3.1 四层对象

| 层 | 谁维护 | 是否可联网 | 作用 |
| --- | --- | --- | --- |
| `MediaProvider` | catalog + 用户设置 | 否 | 一条连接：协议、地址、key 引用、模型清单 |
| `MediaModel` | provider 条目 + 运行时发现 | 否 | 一个模型及其能力、限制、成本、隐私 |
| `Route` | 全局/项目/CLI | 否 | 某能力的有序候选 |
| `Attempt` | 执行器 | 是 | 实际调用的一次记录，失败/成功/跳过 |

`MediaAdapter` 是代码，不是用户配置；它由 `provider.api` 选择。`RuntimeProvider` 是把扁平 provider 适配成现有 `Provider` 形状的薄包装。

### 3.2 为什么不再加一层

- provider 已经携带 `baseURL`、`apiKeyEnv`、`models[]`；再加上一层 instance 只会让 key、状态、路由、UI 各多一层。
- 需要两个地址时，写两个 provider：
  ```json
  { "media-primary": { "api": "openai-media", "baseURL": "https://a.example.com/v1" },
    "media-backup":  { "api": "openai-media", "baseURL": "https://b.example.com/v1" } }
  ```
- 这两条配置在 schema 上没有额外的身份分类；`id` 只是配置名。UI 可以显示为两条连接，但不需要引入新概念。
- 如果某个网关有独立签名/异步协议，新增一个 `api` adapter，而不是复制 provider 或写厂商专用分支。

## 4. 接口契约

### 4.1 能力与请求

```ts
type Capability =
  | 'image' | 'video' | 'tts' | 'music' | 'sfx' | 'asr'
  | 'cutout' | 'image-search' | 'video-search' | 'translate' | 'web-search';

type MediaVerb = Capability | 'voice' | 'web-fetch';

type MediaInput =
  | 'text' | 'image' | 'video' | 'audio'
  | 'voice-sample' | 'mask' | 'markup' | 'url' | 'lines';

type MediaOutput =
  | 'image' | 'video' | 'audio' | 'text' | 'timed-words' | 'urls';
```

`voice` 归一化为 `tts`，`web-fetch` 归一化为 `web-search`，与现有 `kindOf()` 一致。能力名称进入 route/settings；verb 仍保留给 adapter 的 `run()`，避免破坏现有调用点。

### 4.2 MediaProvider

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

- `id` 全局唯一；key、route、回执都用它。
- 同一个 `api` 可以有多个 provider 条目；它们只是不同地址/不同 key 的连接，不引入额外层级。
- `baseURL` 只允许 `https:` 或本机 `http:`；禁止用户名/密码、`file:`、`data:`。
- `enabled: false` 的 provider 不进入自动候选；手动 `--via` 仍可见并给出原因。
- `models` 可以来自 catalog、用户设置或 adapter 的 `refresh()`；合并时按 `model.id` 去重。

### 4.3 MediaModel

```ts
interface MediaModel {
  id: string;
  name?: string;
  capability: Capability;

  io?: { inputs: MediaInput[]; outputs: MediaOutput[] };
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
    diarization?: boolean;       // P1
    orientation?: string[];
    license?: string;            // 搜索类
    safeSearch?: boolean;        // 搜索类
  };

  cost?: { kind: 'free' | 'metered' | 'unknown'; note?: string };
  privacy?: 'local' | 'cloud' | 'either' | 'unknown';
  quality?: 'draft' | 'standard' | 'premium';
  latency?: 'fast' | 'normal' | 'slow';

  source?: 'catalog' | 'discovered' | 'merged';
  status?: 'ready' | 'degraded' | 'unknown' | 'unavailable';
}
```

**能力归一化。** resolver 不直接读散落字段，而是先调用 `toCapabilities(model)`，得到一份只读快照：

```ts
interface ModelCapabilities {
  inputs: Set<MediaInput>;
  outputs: Set<MediaOutput>;
  maxSeconds?: number;
  maxRefs?: number;
  maxBytes?: number;
  maxChars?: number;
  languages?: Set<string>;
  voices?: number;
  firstFrame?: 'optional' | 'required';
  lastFrame?: boolean;
  features: Set<
    | 'reference-images' | 'reference-videos'
    | 'audio-input' | 'audio-output' | 'voice-clone' | 'dialogue'
    | 'timed-words' | 'diarization' | 'transparent' | 'mask' | 'markup'
  >;
}
```

推导规则：

- `spec.refs > 0` → `reference-images`，`maxRefs` 取 `spec.refs`；
- `spec.clip` → `reference-videos`；
- `spec.frames === true` → `firstFrame: optional` + `lastFrame: true`；`'first'` → `firstFrame: optional`；`'first-required'` → `firstFrame: required`；
- `spec.voice` → `voices` 上限；`spec.needs === 'audio'` → `audio-input`；
- `spec.transparent` / `spec.mask` / `spec.markup` / `spec.formats` 进入 features；
- `io` 显式声明优先于推导；`limits` 和 `spec` 同时存在时取更严格的限制；
- 没有 `cost/privacy` 的模型是 `unknown`，自动路由不能把它当作免费或本地；
- `status: unknown` 的发现模型不参与自动回退；作为主选时必须由用户显式选择/确认。
### 4.4 MediaAdapter 与 RuntimeProvider

```ts
interface MediaAdapter {
  api: string;
  capabilities: Capability[];
  run(provider: MediaProvider, verb: MediaVerb, args: Record<string, unknown>, ctx: RunContext): Promise<RunResult>;
  refresh?(provider: MediaProvider): Promise<MediaModel[]>;
  probe?(provider: MediaProvider): Promise<ProbeResult>;
}
```

现有 `get.mjs` 期待 `Provider` 形状，所以增加一个薄包装：

```ts
interface RuntimeProvider extends Provider {
  provider: MediaProvider;
  adapter: MediaAdapter;
  modelFor(capability: Capability, requested?: string): MediaModel | null;
}
```

`RuntimeProvider` 必须满足：

- `id = provider.id`，`name = provider.name`；
- `env = provider.apiKeyEnv`，key 由现有 `keys.mjs` 按 `provider.id` 取出；`keysUrl/billingUrl/pricingUrl` 原样透传给 UI；
- `models` 由扁平 `models[]` 按 `capability` 分组，供旧 UI/`get.mjs` 读取；`features.dialogue` 映射为旧字段 `dialogue`，避免 TTS 对话逻辑丢失；
- `verbs` 由模型能力推导；`tts` 额外包含 `voice`，`web-search` 额外包含 `web-fetch`，保持现有 `get` 行为；
- `run(verb, args, ctx)` 内部调用 `adapter.run(provider, verb, args, { ...ctx, provider })`；
- `refresh()` 调用 `adapter.refresh(provider)`，失败不抛，保留旧清单；
- `probe()` 调用 `adapter.probe(provider)`，不能产生付费生成。

`RunContext` 增加可选字段：

```ts
interface RunContext {
  // 现有字段：key/model/root/signal/say/read/link/handOff/keep/checkpoint/resume/scope...
  provider?: MediaProvider;
  route?: { capability: Capability; candidateIndex: number; candidateCount: number };
  attempt?: { id: string; startedAt: number };
  idempotencyKey?: string;
}
```

适配器必须遵守：

- 真正提交任务后，**立即**调用 `ctx.checkpoint(job)`；这是“已接收”的唯一可靠信号。
- `ctx.resume` 存在时优先恢复，不得重新提交。
- `run()` 返回的文件路径只能落在 `assets/` 下；结果统一走现有 `RunResult`。
- `refresh()` 不抛异常；失败时保留上次的模型清单并标记 `status: degraded`。
- `probe()` 不能产生付费生成；没有免费探测端点时返回 `unknown`，不要假装成功。

### 4.5 请求要求（Requirement）

从 `verb + args + 项目设置` 归一化出路由要求：

```ts
interface MediaRequirement {
  capability: Capability;
  inputs: MediaInput[];
  output: MediaOutput;

  seconds?: number;
  refs?: number;
  bytes?: number;
  chars?: number;
  language?: string;
  voices?: number;

  aspectRatio?: string;
  resolution?: string;
  format?: string;
  transparent?: boolean;
  mask?: boolean;
  markup?: boolean;
  needsTimedWords?: boolean;

  maxCost?: 'free' | 'metered';
  privacy?: 'local' | 'cloud' | 'either';
  quality?: 'draft' | 'standard' | 'premium';
}
```

示例：

- `video --audio a.wav --duration 8 --aspect-ratio 9:16` → `inputs: ['text','audio']`，`seconds: 8`，`aspectRatio: '9:16'`；
- `tts --voice-sample x.wav --language zh` → `inputs: ['text','voice-sample']`，`language: 'zh'`；
- `asr --src a.mp4` → `inputs: ['video']`，`output: 'timed-words'`（如果字幕需要时间戳）；
- `image --ref a.png --ref b.png` → `inputs: ['text','image']`，`refs: 2`。

**注意：** `audio` 和 `voice-sample` 是不同输入。ASR 需要 `audio`（或 `video`），TTS 克隆需要 `voice-sample`；不能用“都叫音频”来匹配。

### 4.6 Route / RoutePlan / Attempt

```ts
interface RouteEntry {
  provider: string;            // MediaProvider.id
  model: string;               // MediaModel.id
  enabled?: boolean;
  when?: {
    inputs?: MediaInput[];
    minSeconds?: number;
    maxSeconds?: number;
    privacy?: 'local' | 'cloud' | 'either';
    maxCost?: 'free' | 'metered';
    quality?: 'draft' | 'standard' | 'premium';
  };
}

type Route = RouteEntry[];      // 第一项主选，其余备选

interface RoutePlan {
  capability: Capability;
  candidates: EvaluatedCandidate[];
  fallback: 'manual' | 'retryable' | 'always';
  maxAttempts: number;
  source: 'cli' | 'project' | 'global' | 'legacy' | 'none';
  diagnostics: RouteDiagnostic[];
}

interface EvaluatedCandidate {
  candidate: RouteEntry;
  status: 'usable' | 'skipped' | 'invalid';
  reasons: RouteDiagnostic[];
  model?: MediaModel;
}

interface RouteDiagnostic {
  code:
    | 'provider-missing' | 'provider-disabled' | 'unsupported-api' | 'key-missing'
    | 'model-missing' | 'model-unavailable' | 'capability-mismatch'
    | 'cost-exceeded' | 'privacy-violation' | 'circuit-open'
    | 'no-route';
  provider?: string;
  model?: string;
  detail: string;
  next?: string;
  where?: string;
}
```

`Attempt` 是执行结果，不是候选：

```ts
interface Attempt {
  id: string;
  provider: string;
  model: string;
  startedAt: number;
  endedAt?: number;
  status: 'ok' | 'failed' | 'skipped';
  code?: string;
  message?: string;            // 已脱敏
  retryable?: boolean;
  accepted?: boolean;          // 服务是否已接收任务
  fallbackFrom?: number;
}
```

## 5. 路由算法

### 5.1 候选来源优先级

从高到低：

1. `--via/--model` 显式指定；
2. 项目 `.film/settings.json` 的 `mediaRoutes[capability]`；
3. 全局 `providers.json` 的 `routes[capability]`；
4. v1 的 `use[verb] + model[verb]`（迁移后作为一条候选）；
5. 没有路由 → `no-route`，不猜。

`--via` 的语义：

- 有 `--via`：只把该 provider 作为第一候选；默认 `fallback: manual`。
- 有 `--via` 且显式 `--fallback retryable|always`：第一候选固定，之后的候选来自项目/全局 route，且排除重复的 provider/model。
- 只有 `--model`：provider 来自当前 route 的第一候选；如果该 provider 没有这个模型，报 `model-missing`，不偷偷换 provider。
- 没有 `--via`：按 route 顺序执行。

### 5.2 候选展开

```ts
function expandCandidates(verb, req, sources): RouteEntry[] {
  const pinned = sources.cli.via
    ? [{
        provider: sources.cli.via,
        model: sources.cli.model ?? firstModelOf(sources.cli.via, req.capability),
      }]
    : null;

  const base = pinned
    ?? sources.project?.[req.capability]
    ?? sources.global?.[req.capability]
    ?? sources.legacy?.[req.capability]
    ?? [];

  return dedupeBy(base, (c) => `${c.provider}\0${c.model}`);
}
```

去重键包含 provider 和 model；同一 provider 的不同模型可以同时作为候选，但同一组合不能重复。`enabled: false` 的候选保留在计划里并标 `skipped`，方便 UI 解释“为什么没试”。

### 5.3 资格匹配

`evaluateCandidate` 的顺序很重要，先做便宜且确定的检查，再做能力检查：

```ts
function evaluateCandidate(candidate, req, registry, now, position): EvaluatedCandidate {
  const provider = registry.provider(candidate.provider);
  if (!provider) return skip('provider-missing');
  if (provider.enabled === false) return skip('provider-disabled');
  if (!registry.key(provider)) return skip('key-missing');
  if (provider.cooldownUntil && provider.cooldownUntil > now) return skip('circuit-open');

  const model = registry.model(provider, candidate.model);
  if (!model) return skip('model-missing');
  if (model.status === 'unavailable') return skip('model-unavailable');
  // discovered-but-undescribed models may be a primary choice, never an automatic fallback
  if (model.status === 'unknown' && position > 0) return skip('model-unknown');

  const caps = toCapabilities(model);
  const mismatch = match(model, caps, req);
  if (mismatch.length) return skip('capability-mismatch', mismatch);

  return { candidate, status: 'usable', model, reasons: [] };
}
```

`match()` 必须返回**所有**硬失败原因，而不是第一个：

```ts
function match(model: MediaModel, caps: ModelCapabilities, req: MediaRequirement): RouteDiagnostic[] {
  const reasons = [];
  if (!req.inputs.every((i) => caps.inputs.has(i))) reasons.push(inputUnsupported(...));
  if (!caps.outputs.has(req.output)) reasons.push(outputUnsupported(...));
  if (req.seconds != null && caps.maxSeconds != null && req.seconds > caps.maxSeconds) reasons.push(tooLong(...));
  if (req.refs != null && caps.maxRefs != null && req.refs > caps.maxRefs) reasons.push(tooManyRefs(...));
  if (req.bytes != null && caps.maxBytes != null && req.bytes > caps.maxBytes) reasons.push(tooLarge(...));
  if (req.chars != null && caps.maxChars != null && req.chars > caps.maxChars) reasons.push(tooManyChars(...));
  if (req.language && caps.languages && !caps.languages.has(req.language)) reasons.push(languageUnsupported(...));
  if (req.voices != null && caps.voices != null && req.voices > caps.voices) reasons.push(tooManyVoices(...));
  // aspectRatio/resolution/format/transparent/mask/markup/timedWords ...
  if (req.maxCost === 'free' && model.cost?.kind !== 'free') reasons.push(costExceeded(...));
  if (req.maxCost == null && model.cost?.kind === 'unknown') reasons.push(costUnknown(...));
  if (req.privacy === 'local' && model.privacy !== 'local') reasons.push(privacyViolation(...));
  return reasons;
}
```

软条件不阻塞，只进入 `warnings`：

- 质量低于偏好；
- 延迟高于偏好；
- 模型未被服务列出；
- 价格未知但用户手动选择。

### 5.4 计划生成

```ts
function planRoute(verb, args, settings): { req, plan } {
  const req = requirementOf(verb, args);
  const expanded = expandCandidates(verb, req, settings);
  const evaluated = expanded.map((c, i) => evaluateCandidate(c, req, registry, Date.now(), i));
  const usable = evaluated.filter((c) => c.status === 'usable');
  const fallback = settings.fallback?.[req.capability]
    ?? defaultFallbackFor(req.capability);

  return {
    req,
    plan: {
      capability: req.capability,
      candidates: usable,
      fallback: settings.cli.pinned ? (settings.cli.fallback ?? 'manual') : fallback,
      maxAttempts: Math.min(settings.maxAttempts ?? usable.length, usable.length),
      source: settings.routeSource,
      diagnostics: evaluated.flatMap((c) => c.reasons),
    },
  };
}
```

**重要：** `candidates` 里只放可执行项；跳过项留在 `diagnostics`，异步 UI 仍能显示。这样执行器不需要重复判断，错误信息也已经准备好。

### 5.5 执行与回退

```ts
async function runRoute(root, verb, args, options) {
  const { req, plan } = planRoute(verb, args, settings);

  if (!plan.candidates.length) {
    throw noRoute(req.capability, plan.diagnostics);
  }

  const attempts: Attempt[] = [];

  for (let i = 0; i < plan.candidates.length; i++) {
    const { candidate, model } = plan.candidates[i];
    const attempt = newAttempt(candidate, model, i);

    if (needsConfirmation(verb, model, i, options)) {
      const approved = await approve({ ...spendOf(model), candidateIndex: i });
      if (!approved) {
        attempt.status = 'skipped';
        attempt.code = 'confirmation-required';
        attempts.push(attempt);
        throw new GetError('The person did not approve this paid run.', 1, 'confirmation');
      }
    }

    try {
      const result = await registry.runtime(candidate.provider).run(verb, args, {
        ...ctx,
        route: { capability: req.capability, candidateIndex: i, candidateCount: plan.candidates.length },
        attempt: { id: attempt.id, startedAt: attempt.startedAt },
        idempotencyKey: idempotencyKey(req, candidate, args),
        checkpoint: (job) => {
          attempt.accepted = true;
          return ctx.checkpoint?.(job);
        },
      });

      attempt.status = 'ok';
      attempts.push(attempt);
      return { result, provider: candidate.provider, model: candidate.model, attempts, fallbackUsed: i > 0 };
    } catch (e) {
      const err = normalizeMediaError(e);
      attempt.status = 'failed';
      attempt.code = err.code;
      attempt.message = redact(err.message);
      attempt.retryable = err.retryable;
      attempt.accepted = attempt.accepted || err.accepted === true;
      attempts.push(attempt);

      if (attempt.accepted || err.code === 'job-in-flight') {
        throw recoverable(candidate, attempt, err);
      }

      if (!canFallback(plan, err, i)) {
        throw exhausted(candidate, attempts, plan);
      }
    }
  }

  throw exhausted(null, attempts, plan);
}
```

`canFallback()`：

```ts
function canFallback(plan, err, index) {
  if (index + 1 >= plan.candidates.length) return false;
  if (plan.fallback === 'manual') return false;
  if (plan.fallback === 'always') {
    return !['invalid-request', 'auth', 'moderation', 'capability-mismatch', 'confirmation-required', 'cost-exceeded', 'privacy-violation', 'job-in-flight'].includes(err.code);
  }
  return err.retryable === true;
}
```

### 5.6 回退矩阵

| 能力 | 默认 | 自动回退 | 原因 |
| --- | --- | --- | --- |
| `asr` | `retryable` | 429/5xx/超时/连接失败 | 幂等、相对便宜 |
| `translate` | `retryable` | 同上 | 幂等；结果要标 `madeWith` |
| `image-search` / `video-search` / `web-search` | `retryable` | 同上 | 只读检索 |
| `cutout` | `retryable` | 同上 | 幂等，但质量可能不同 |
| `image` | `manual` | 显式开启 | 付费、创作差异 |
| `tts` / `music` / `sfx` | `manual` | 显式开启 | 付费、音色/风格差异 |
| `video` | `manual` | 显式开启；提交后禁止 | 最贵、长任务；重复提交会重复扣费 |

`always` 不是“任何错误都换”。请求本身错误（400/401/403/审核/能力不匹配）应该修输入或配置，换 provider 也不能解决。

### 5.7 “已接收”守卫

这是媒体侧和 LLM 侧最大的不同，必须单独实现：

- provider 在真正提交后调用 `ctx.checkpoint(job)`；
- 执行器一旦看到 `attempt.accepted === true`，后续任何错误都只允许：
  - 继续轮询/恢复同一 job；
  - 告诉用户“任务可能已完成并已扣费，请重试恢复”；
  - 不允许换候选重新提交。
- `ctx.resume` 存在时，适配器必须先恢复；恢复失败也不能换 provider，除非用户明确选择“放弃并重新生成”。
- 回执里保留 `accepted: true`，UI 用“恢复”而不是“重试”按钮。

### 5.8 幂等与缓存

- `idempotencyKey = hash(capability, verb, providerId, modelId, normalizedArgs, inputHashes)`。
- 同一 key 的重跑优先走 `mediaTransfer` 的 journal；不重新提交。
- 回退到另一个候选时使用**新的** key，因为 provider/model 变了。
- 默认不做跨用户、跨项目的产物缓存；媒体内容可能敏感，缓存策略必须显式开启。
- `--fresh` 生成新的 key；只用于用户明确要“再来一版”。

## 6. Provider 配置、catalog 与迁移

### 6.1 文件与优先级

| 层 | 路径 | 作用 |
| --- | --- | --- |
| 代码 adapter | `studio/server/providers/adapters/*.mjs` | 按 `api` 实现协议 |
| 随包 catalog | `studio/server/providers/media.catalog.json` | provider 预设、模型能力、默认路线 |
| 用户 catalog（P2） | `~/.openfilm/media.catalog.json` | 企业覆盖或用户自建预设 |
| 用户设置 | `~/.openfilm/providers.json` | provider 覆盖、key、路线、回退、开关 |
| 项目设置 | `<project>/.film/settings.json` | 项目级 `mediaRoutes` |
| CLI | 参数 | 本次运行的钉住/覆盖 |

合并顺序：代码 adapter 默认 → 随包 catalog → 用户 catalog → 用户设置 → 项目 route → CLI。后者覆盖前者，但**不删除**前者的模型定义；被覆盖的项保留来源，UI 可以显示“来自 catalog / 被本地覆盖”。

### 6.2 `providers.json` v2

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

### 6.3 从 v1 迁移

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
- `use[verb] = 'auto'` 按旧逻辑忽略，不迁移成假路由。
- 旧 provider 模块的 `models` 按 verb 分组，迁移时拍平成 `models[]`，每项补 `capability`。
- 未知字段保留；迁移失败不阻断启动，显示“设置需要修复”，保留原文件副本。
- 旧 key 继续有效：默认 provider id 不变。

### 6.4 项目覆盖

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

- 只影响当前项目，不写全局。
- provider 不存在时回退全局并警告，不阻断打开项目。
- `.film/settings.json` 随项目复制/导出，路线随项目走；这是可复现性的一部分。
- 项目设置里不存 key。

## 7. 探测、状态机与首启

### 7.1 Provider 状态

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

### 7.2 探测原则

- `probe()` 只做低成本、非生成性的检查：`/models`、key 校验、本地进程/模型存在性。
- 没有免费探测端点时返回 `unknown`，不发起一次付费生成来“测试”。
- `refresh()` 只更新模型清单，失败不抛；状态标 `degraded`，保留上次结果。
- 探测结果带 `checkedAt`、`latencyMs`、`source`；UI 显示“2 分钟前检查”。
- 熔断只影响自动回退；用户手动选择仍可尝试，但要走付费确认。

### 7.3 首启流程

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

## 8. CLI、Agent 与 UI 契约

### 8.1 CLI

保留现有参数，新增解释性参数：

```sh
openfilm get image --prompt "..." --via media-primary --model image-v1
openfilm get video --prompt "..." --fallback retryable
openfilm get asr --src a.mp4 --max-cost free
openfilm models list --capability image --json
openfilm models explain image --inputs text,image --ratio 16:9 --refs 6
```

语义：

- `--via provider`：钉住 provider，默认不回退。
- `--model model`：钉住模型；没有 `--via` 时只影响当前 route 的第一 provider。
- `--fallback manual|retryable|always`：覆盖该能力默认策略。
- `--max-cost free|metered`：路由前过滤；`unknown` 不满足 `free`。
- `--privacy local`：只允许本地模型；不能自动回退云端。
- `--no-fallback`：等价于 `manual`。
- `models explain`：不生成、不扣费，输出候选、跳过原因和建议。

### 8.2 回执

```json
{
  "provider": "fal",
  "model": "seedance-2.0",
  "route": "video",
  "candidates": [
    { "provider": "media-primary", "model": "video-v1" },
    { "provider": "fal", "model": "seedance-2.0" }
  ],
  "attempts": [
    {
      "provider": "media-primary",
      "model": "video-v1",
      "status": "failed",
      "code": "rate-limited",
      "retryable": true,
      "accepted": false
    },
    {
      "provider": "fal",
      "model": "seedance-2.0",
      "status": "ok",
      "accepted": true
    }
  ],
  "fallbackUsed": true
}
```

规则：

- `attempts` 不含 key、Authorization、完整 URL query、签名地址。
- 失败原因保留 provider 错误码/摘要；UI 可展开。
- `fallbackUsed` 让 agent 在回复时说明“主选失败，已用备选”。
- 画布节点的 `made/by` 记录最终 provider/model；历史保留 attempts。
- 恢复的 job 要标 `resumed: true`，不要伪装成新生成。

### 8.3 UI

Settings → Services：

```text
能力路线
  图片    [主媒体网关 · Image v1]  [+ 备选]
          ↳ fal.ai · FLUX.2 [pro]    [设为备选] [移除]
  视频    [fal.ai · Seedance 2.0]   [+ 备选]
  转写    [OpenAI · Whisper]        [+ 备选]

服务连接
  [主媒体网关] 已连接 · 3 个模型 · OpenAI 兼容     [测试] [编辑]
  [fal.ai]     已连接 · 8 个模型 · fal queue       [测试] [编辑]
  [OpenAI]     未连接                               [连接]
  [本地服务]   2 个模型已启用                        [管理]

本项目的路线
  [ ] 使用项目覆盖（只写 .film/settings.json）
```

控件规则：

- 能力行可拖拽排序；主选/备选/不可用状态清楚。
- 模型详情显示能力徽章：输入、输出、参考图上限、最长时长、语言、音色、成本、隐私。
- “测试”只做 probe，不做付费生成。
- 失败卡统一 `what / why / next / where`，至少给一个可操作按钮。
- 不做显式教程；解释放在控件旁、状态卡和可展开诊断里。
- 画布节点已有 `via/model` 时，不因全局路线变化而静默改写；失败时提示“改用备选？”。

### 8.4 错误契约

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

## 10. 代码骨架

### 10.1 新增模块

```text
packages/openfilm/studio/server/providers/
  contract.mjs                 # 加可选 MediaModel 能力字段、provider 上下文
  index.mjs                    # 保留 chooseProvider；新增 resolveRoute/runRoute/explainRoute
  adapters/
    openai-media.mjs           # OpenAI 兼容：images/speech/transcriptions
    fal-queue.mjs              # fal queue 协议
    media-json.mjs             # 自定义网关的最小 JSON 协议
    local.mjs                  # 本地服务
  media/
    types.mjs                  # MediaProvider/MediaModel/Route/Attempt 类型
    capabilities.mjs           # toCapabilities() / match()
    catalog.mjs                # 读取、校验、合并 media.catalog.json
    registry.mjs               # providers -> RuntimeProvider
    route.mjs                  # 纯函数 resolver
    execute.mjs                # attempt/fallback/accepted 守卫
    health.mjs                 # probe/refresh/熔断
    errors.mjs                 # 统一错误码与 redact
```

现有 `providers/*.mjs` 可以有两种过渡方式：

1. 先加 `api` 映射，内部继续调用旧模块；
2. 再把旧模块按协议合并到 `adapters/*`，厂商差异变成 provider 配置。

第一版不必一次性删掉所有旧模块，但新配置和 resolver 不能依赖厂商名。

### 10.2 修改点

| 文件 | 改动 | 风险 |
| --- | --- | --- |
| `studio/server/keys.mjs` | `ProviderSettings` v2、扁平 providers、迁移 | 旧文件兼容 |
| `studio/server/providers/index.mjs` | provider registry、`resolveRoute`、`runRoute` | 不要破坏 `chooseProvider` |
| `studio/server/providers/contract.mjs` | `MediaModel` 能力字段、provider 上下文 | 旧 adapter 不写也能跑 |
| `studio/server/providers/adapters/*.mjs` | 按 `api` 实现协议，支持 `baseURL` | 逐个 adapter 冒烟 |
| `studio/server/get.mjs` | 用 `runRoute` 替代单次 `provider.run`，写 attempts | 付费确认不能重复 |
| `studio/server/project-settings.mjs` | `mediaRoutes` | 项目文件兼容 |
| `studio/ui/src/lib/providers.ts` | v2 state、扁平 providers、routes | 旧字段保留 |
| `studio/ui/src/components/settings/ModelsSection.tsx` | 能力行 + 候选排序 + provider 卡 | 不做教程 |
| `studio/ui/src/components/canvas/*` | 默认路线/备选/不可用标记 | 不静默改节点 |

### 10.3 最小可行顺序

1. `types.mjs` + `capabilities.mjs` + `route.mjs` 的纯函数和单测。
2. `keys.mjs` v2 + v1 迁移 + 写回兼容。
3. `execute.mjs` 串起现有 `provider.run`，先只支持图片/ASR 两条路线。
4. `media.catalog.json` + OpenAI 兼容 provider 条目。
5. UI 能力行和 provider 卡。
6. 视频 `accepted` 守卫、恢复、回退策略。
7. 命名路线、多 provider 预设（P2）。

### 10.4 测试

**纯函数：**

- `toCapabilities()`：`spec.refs`、`spec.clip`、`spec.voice`、`limits` 的合并。
- `match()`：图片参考图过多、视频时长超限、TTS 语言不支持、ASR 输入不是音频。
- `expandCandidates()`：CLI 钉住、项目覆盖、全局、legacy、去重。
- `canFallback()`：manual/retryable/always；accepted 后永远 false。
- v1 → v2 → v1 写回。

**集成（本地 mock）：**

- 主选 503、备选成功 → `fallbackUsed: true`，attempts 两条。
- 主选 429、备选 401 → `fallback-exhausted`，两个原因都可见。
- 参考图 6 张、模型最多 4 张 → 运行前 `capability-mismatch`，不发请求。
- 视频提交后断网 → 不换 provider；恢复同一 job。
- OpenAI 兼容 provider + fal provider → 各自使用自己的 key。
- 本地模型失败 + `privacy: local` → 不自动回退云端。
- 删除 provider → route 变 `provider-missing`，不静默改能力。

**UI：**

- 能力行可排序；主选/备选状态正确。
- 同一 `api` 添加第二个 provider；key 来源分别显示。
- 失败卡显示 `what/why/next/where`。
- 项目覆盖开关只写 `.film/settings.json`。
- 没有显式教程时，用户仍能从状态卡完成连接/修复。

## 11. 分阶段与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| 0 | 现有 provider 能力清点 | 每个模型有 `capability/io/limits` 或可推导；没有“音频模型出现在非音频候选” |
| 1 | 扁平 provider schema + resolver + v1 迁移 + attempts | 现有用户升级后选择不变；`models explain` 能解释 |
| 2 | 能力匹配 + ASR/翻译/搜索自动回退 | 429/5xx 可自动换；400/401/审核不换 |
| 3 | catalog + `baseURL/api/models[]` + OpenAI/fal 兼容 adapter | 网关不改核心 resolver 即可接入 |
| 4 | 付费确认 + accepted 守卫 + 恢复 | 视频提交后断网不会重复扣费 |
| 5 | 项目覆盖 + 成本/隐私 + UI 路线编辑 | 项目间互不影响；本地不静默上云 |
| 6 | 命名路线 + 多 provider 预设 + 企业 catalog 签名（P2） | 可按 fast/quality/local 预设 |

**P0 验收线：** OpenAI 兼容 provider 能通过 `api + baseURL + key` 接入，模型进入能力候选；主选失败时用户能看到原因；视频任务已接收后不会换 provider 重提。

## 12. 开放问题

| 问题 | 影响 | 建议 |
| --- | --- | --- |
| 成本档是否足够，还是要精确估算？ | 精确价格容易过期 | 第一版只做 free/metered/unknown；金额只做可选估算 |
| 模型能力由 catalog 还是 `/models` 决定？ | 冲突会导致错误路由 | catalog 声明“允许 + 能力”，`/models` 只补充存在性；冲突时 catalog 赢并提示 |
| `unknown` 成本模型能否自动回退？ | 可能产生意外费用 | 不能；只能手动选择或显式 `--allow-unknown-cost` |
| 本地失败是否允许自动上云？ | 隐私边界 | 默认不允许；项目级显式开关 + 二次确认 |
| 同一 provider 多 key 是否允许？ | 串用/审计 | 默认一个 provider 一把 key；需要第二把 key 就加一个 provider 条目 |
| `always` 的边界？ | 可能把请求错误当成可回退 | 只对非请求错误回退；400/401/403/审核/能力不匹配不换 |
| 是否需要命名路线？ | UI 复杂度 | P2；先做每能力一条有序路线 |
| 是否把模型能力暴露给 agent 自选？ | agent 可能绕过用户路线 | 提供只读 `models list/explain`；执行仍走 route |
| catalog 热更新/企业签名？ | 供应链安全 | P2；先随包固定 + 显示来源版本 |
| 搜索类结果是否缓存？ | 版权/时效 | 默认不缓存；只缓存 URL 元数据，不缓存第三方素材 |

## 13. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-20 | v0.2：改为 LLM 同构的扁平 provider；删除 ProviderDefinition/Instance 分离 | 媒体 provider 直接是 `api + baseURL + models[] + key`，不引入额外层级 |