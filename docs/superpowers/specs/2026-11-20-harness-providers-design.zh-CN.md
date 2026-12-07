---
id: SPEC-002
type: spec
status: 待审
implementation: 部分实现（P0 与 P1 的 desktop 同步已实现；多 harness provider 表单未做）
date: 2026-11-20
related: [R-502, R-506, R-507, R-508]
---

# Harness Provider 配置（多 harness；DSH 为首个实现）

> **实现进展（2026-12-04 回填）**：P0 已实现。DSH 的读取 / overlay 写入 / 默认模型 / 密钥注入 / 探测、内置 provider 一键应用和分阶段连接状态由 `apps/desktop/src/model-platform.mjs` 与 [SPEC-020](2026-12-03-harness-autolink-design.zh-CN.md)、[SPEC-021](2026-12-04-harness-model-visibility-design.zh-CN.md) 落地（`~/.dsh` 文件不被改写，key 只注入子进程）。未做：P1 的“同步到 DSH 桌面 profile”与多 harness provider 表单；旧面板 `HarnessProviders.tsx` 已被模型管理页取代，属遗留组件。
>
> **实现进展（2026-12-05 回填）**：P1 的“同步到 DSH 桌面 profile”已实现。模型管理页的 DSH 标签新增「同步到 DSH Desktop」按钮：二次确认后调用 `harness.sync({ from: 'acp', to: 'desktop' })`，把 OpenFilm overlay 写入 `~/.dsh/profiles/desktop/cordis.patch.yml`，先备份原文件、只写 `apiKeyEnv` 变量名、密钥不落盘；按钮回报目标路径与备份路径。`desktop-bridge` 补 `sync`/`backup` 类型；遗留组件 `HarnessProviders.tsx`、`HarnessProvidersHost.tsx`、`ProviderRow.tsx` 已删除。多 harness provider 表单仍未做（当前只有 DSH 有可写 provider adapter）。
>
> 状态：设计草案 v0.2（待审）  
> 关联：R-502、R-506、R-507、R-508、ADR-007、ADR-011、ADR-012  
> 日期：2026-11-20  
> 范围：交付包要连接多个 harness；provider 配置是 adapter 能力，不是所有 harness 都一样。DSH 是第一个可读写 provider 的实现。

## 0. 结论

1. 在 OpenFilm 里新增 **Harness Providers** 面板；首个支持 DSH 的 `acp` profile。用户不再需要让 dev 手改 `cordis.patch.yml`。
2. **读取**用 `dsh --profile acp --dump-config`，拿“组合后的有效配置”，而不是只读某一层文件。
3. **写入默认不改 DSH 的用户文件**，而是生成 OpenFilm 托管的 overlay，用 `dsh --profile acp --patch <overlay>` 启动。这样可回滚、可审计、不与 DSH 自己的 GUI 抢文件。
4. `--patch` 的 `config` 是**替换**而不是深合并；overlay 必须包含完整的 provider map，不能只写新增的那一个。
5. 密钥由 OpenFilm 安全存储，启动 DSH 时按 provider 的 `apiKeyEnv` 注入子进程环境；**不回写** DSH 的 `.credentials.yaml`。
6. 默认模型（`agent-default-model`）和 ACP 模型（`acp`）分开显示、分开修改。
7. **provider 配置不是所有 harness 都有。** Claude/Codex/Cursor 等先做“状态 + 登录 + 打开配置入口”；谁有 adapter 能力，谁才显示可编辑的 provider 表单。
8. **内置 provider 目录要能让首次运行一次打通。** 按 harness + provider 匹配；能自动应用就自动应用，缺 key 才问，不需要用户先懂 YAML。
9. **连接状态必须分阶段。** 至少区分 absent / found / cli-broken / needs-login / profile-missing / provider-missing / key-missing / model-invalid / testing / ready / failed；不能只有“成功/失败”。
10. 先做 P0：DSH 读取/编辑/默认模型/密钥/探测 + 内置 provider 一键应用；P1 再做“同步到 DSH 桌面 profile”和多 harness provider adapter。

## 1. 现状

### 1.1 OpenFilm 怎么启动 DSH

`apps/desktop/src/agents.mjs`：

```js
deepseek: {
  label: AGENT_DEFINITIONS.deepseek.name,
  args: ['--profile', 'acp'],
  login: null,
  approve: true,
  toolKinds: { ... },
}
```

会话启动时走 `starting(cli.path, [...spec.args, ...])`，然后 `AgentSession` 用 `childEnvironment()` 继承用户 shell 环境。也就是说：

```text
OpenFilm
  → dsh --profile acp
      → ~/.dsh/profiles/acp/cordis.patch.yml
          → llm-pi-ai.config.providers
          → agent-default-model.config
          → acp.config
```

### 1.2 DSH 的 profile 结构

本机实测的 `~/.dsh/profiles/acp/cordis.patch.yml`：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      fatfish-co:
        displayName: 公司肥鱼
        apiKeyEnv: FATFISH_CO_API_KEY
        api: openai-responses
        baseURL: https://ark.cn-beijing.volces.com/api/v3
        models:
          - id: deepseek-v4-1-flash-261017
            name: deepseek-v4-1-flash
            contextWindow: 1048576
            maxTokens: 393216
- id: agent-default-model
  config:
    provider: fatfish-co
    model: deepseek-v4-1-flash-261017
- id: acp
  config:
    provider: fatfish-co
    model: deepseek-v4-1-flash-261017
```

`desktop` profile 还有 `testfatfish`、`sonnet2deep`、`grok-lt` 等 provider；OpenFilm 用的是 `acp`，所以**默认应该改 `acp`**。如果用户希望 DSH NEXT 桌面应用也看到同一套 provider，可以显式“同步到 desktop”。

### 1.3 实测到的关键事实

| 事实 | 证据 |
| --- | --- |
| `dsh` 支持 `--patch <path>` 额外 overlay，应用在 profile 层之后 | `dsh --help` |
| `dsh --dump-config` 可以不启动应用，打印组合后的完整配置 | `dsh --profile acp --dump-config`，本机 405 行 |
| `dsh --dump-config-schema` 可打印 profile 条目/补丁的 JSON Schema | `dsh --help` |
| overlay 的 `config` 是整体替换，不是深合并 | 只写一个 `openfilm-test` provider 的 overlay 后，`fatfish-co` 从 dump 中消失 |
| provider 的密钥不写在 `cordis.patch.yml`，只写 `apiKeyEnv` 引用 | 文件内容 |
| DSH 自己的 onboarding 通过 `credentials.set` 把密钥存到 profile 引用下 | DSH asar 内文案 |
| 本机 `.credentials.yaml` 的 `refs` 是明文（不要在日志/报告里展开） | 本机实测；本文不记录任何值 |

**结论：** overlay 方案可行，但必须生成“完整快照”，不能做增量 patch。

### 1.4 OpenFilm 已有的模型配置

OpenFilm 自己的 Pi agent 已经有一套成熟的 BYOK：

- `apps/desktop/src/agent-roster.mjs`
  - `readChoices` / `writeChoices`（`agents.json`）
  - `saveOwnModel` / `removeOwnModel` / `probeModel`
  - `BYOK_FORMATS`：`responses` / `chat` / `anthropic`
  - `keyAddress()`：只允许 https 或本机 http
- `apps/desktop/src/pi-config.mjs`
  - `PI_APIS`、`modelsJson()`、`providerOf()`（`byok-<id>`）
- 密钥：`byok-keys`，由调用方的 `seal` / `unseal` 封装；会话通过 `OPENFILM_BYOK_KEY_n` + pipe（`KEYS_FD`）交给 Pi，不放进全局环境。

这套可以复用“表单、探测、密钥封装”的交互，但**不能直接复用 Pi 的配置格式**：DSH 只认自己的 `llm-pi-ai` provider 结构和 `apiKeyEnv`。

### 1.5 多 harness 能力矩阵

交付包不是“DSH 专用包”。它带多个 harness adapter，但每个 adapter 的能力不同：

| 能力 | DSH | Claude Code / Codex / Cursor 等 | OpenFilm / BYOK |
| --- | --- | --- | --- |
| 探测 | ✅ `detectAgentInstallation` | ✅ 现有 `AGENTS` 表 | ✅ 内置 |
| 登录/状态 | DSH 自己/API key | ✅ harness 自己的 login/status | ✅ OpenFilm 账号/自有 key |
| provider 读取 | ✅ `--dump-config` | 大多没有统一接口；先读状态 | ✅ `agents.json` / `byok-keys` |
| provider 写入 | ✅ `--patch` overlay | 先不做；打开 harness 自己的配置入口 | ✅ `saveOwnModel` |
| 密钥注入 | ✅ 子进程 env | 由 harness 自己管理 | ✅ `OPENFILM_BYOK_KEY_n` + pipe |
| 默认模型 | ✅ `agent-default-model` / `acp` | 由 harness 自己管理 | ✅ BYOK 模型 |

adapter 草案（不要一开始就抽象过度）：

```ts
interface HarnessAdapter {
  id: string;
  label: string;
  detect(): Promise<HarnessState>;
  connect?(): Promise<void>;
  status(): Promise<HarnessState>;
  providers?: {
    read(): Promise<HarnessProvider[]>;
    write(next: HarnessProvider[]): Promise<void>;
    probe(provider: HarnessProvider): Promise<ProbeResult>;
  };
}
```

没有 `providers` 的 adapter，UI 显示“由 Claude Code 自己管理”，并提供打开其登录/配置的入口；不要显示一个不能保存的表单。
## 2. 目标与非目标

### 2.1 目标

- 在 OpenFilm GUI 里看到每个 harness 的连接状态、provider 列表、模型、默认模型、密钥来源。
- 对 DSH：新增/编辑/删除 provider，不需要编辑 YAML。
- 修改默认模型和 ACP 模型。
- 首次运行自动匹配内置 provider；能自动应用就自动应用，缺 key 才问。
- 输入/替换/清除 API key；key 不出现在日志、诊断报告、导出文件里。
- 保存前可“测试连接”；保存后可“重新读取”验证。
- 配置变更可回滚；DSH 文件被外部修改时能发现冲突。
- 失败时显示阶段、原因、证据位置、下一步；不是二元“连接失败”。

### 2.2 非目标

- 不修改 DSH 的安装目录、不 patch 它的 `app.asar`。
- 不接管 DSH 自己的登录/订阅/额度。
- 不实现所有 provider 的 native auth（Bedrock、Vertex ADC 等）；先支持 `openai-responses`、`openai-completions`、`anthropic-messages`。
- 不默认写 `~/.dsh/.credentials.yaml`。
- 不为所有 harness 伪造 provider 编辑能力；没有 adapter 的 harness 只显示状态和打开入口。
- 不保证 DSH 升级后内部字段不变；用 `--dump-config-schema` 和冒烟测试兜底。

## 3. 方案比较

| 方案 | 做法 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- | --- |
| A. 直接改 `cordis.patch.yml` | 解析/改写 ACP 用户层 | 单一事实源；DSH GUI 可能直接可见 | 与 DSH GUI/onboarding 抢文件；YAML `!!js` 风险；冲突多 | 不作为默认 |
| B. OpenFilm overlay + `--patch` | 生成完整 provider 快照，启动时叠加 | 非侵入、可回滚、可审计、与 DSH 文件解耦 | 必须全量生成；可能与 DSH 外部变更漂移 | **推荐默认** |
| C. 调 DSH 内部配置 API | 复用 `credentials.set` / config service | 最符合 DSH 语义 | 未公开/未文档化；版本风险 | 待调研，若稳定则优先 |

**推荐：B 为默认，A 作为“显式同步到 DSH”动作，C 作为后续调研。**

## 4. 推荐架构

### 4.1 分层

```text
UI
  Settings → Agents → DeepSeek Harness → Providers
  首次运行状态面板 → Provider 行
        │
        ▼
IPC（main.mjs / local-agents-ipc.mjs）
  desktop:harness:read
  desktop:harness:save
  desktop:harness:probe
  desktop:harness:key
  desktop:harness:sync
  desktop:harness:backup
        │
        ▼
harness-profile.mjs（纯函数，可单测）
  detectProfile()
  dumpConfig()
  parseProviders()
  applyEdits()
  buildOverlay()
        │
        ├─ harness-keys.mjs（safeStorage 封装）
        └─ agents.mjs（启动时加 --patch / 注入 env）
```

### 4.2 数据模型

```ts
type HarnessId = 'deepseek' | 'claude' | 'codex' | 'cursor' | 'openfilm' | (string & {});
// 新增 harness 只扩展联合类型/注册 adapter，不改已有分支

type HarnessProvider = {
  id: string;                 // DSH 的 provider key，例如 fatfish-co
  displayName?: string;
  api: 'openai-responses' | 'openai-completions' | 'anthropic-messages' | string;
  baseURL: string;
  apiKeyEnv?: string;         // 只存引用名，不存值
  models: HarnessModel[];
  origin: 'dsh' | 'openfilm'; // 来自 DSH 用户层，还是 OpenFilm overlay 添加
};

type HarnessModel = {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<'text' | 'image' | 'audio'>;
};

type HarnessProfile = {
  harness: HarnessId;
  profile: 'acp' | 'desktop';
  path: string;
  hash: string;               // 读取时的文件/内容哈希，用于冲突检测
  providers: HarnessProvider[];
  defaultModel: { provider: string; model: string } | null;
  acpModel: { provider: string; model: string } | null;
  keyStatus: Record<string, 'openfilm' | 'dsh' | 'env' | 'missing'>;
};
```

### 4.3 读取

1. 找到 `dsh`（复用 `detectAgentInstallation('deepseek')`）。
2. 跑 `dsh --profile acp --dump-config`，超时 10s。
3. 用 `yaml` 的 `parseDocument` + 自定义 tag 解析 `!!js`：

```js
import YAML from 'yaml';

const JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: (value) => String(value) };
const doc = YAML.parseDocument(text, { customTags: [JS_TAG] });
const entries = doc.toJS({ maxAliasCount: 100 });
const llm = entries.find((e) => e?.id === 'llm-pi-ai');
const providers = llm?.config?.providers ?? {};
```

4. 提取 `agent-default-model.config` 和 `acp.config`。
5. 只把 provider 子树的纯数据返回给 UI；不要把整个 dump 发给渲染进程（含路径、插件配置，没必要）。

**为什么不直接读 `cordis.patch.yml`：** 它只是用户层，看不到 bundle 默认值；`--dump-config` 才是最终生效的配置。

依赖：`apps/desktop/package.json` 需要把 `yaml` 提为直接依赖（当前它只是 Vite 的传递依赖，不能从应用代码里直接 `import`）。

### 4.4 写入：overlay 生成

overlay 路径建议：

```text
%APPDATA%\OpenFilm\harness\dsh-acp.patch.yml
```

内容：

```yaml
# Generated by OpenFilm. Do not edit by hand.
# source: C:\Users\...\.dsh\profiles\acp\cordis.patch.yml
# sourceHash: <sha256>
- id: llm-pi-ai
  config:
    providers:
      fatfish-co: { ...完整定义... }
      testfatfish: { ...完整定义... }
- id: agent-default-model
  config:
    provider: fatfish-co
    model: deepseek-v4-1-flash-261017
- id: acp
  config:
    provider: fatfish-co
    model: deepseek-v4-1-flash-261017
```

生成步骤：

1. 读当前有效配置（4.3）。
2. 在内存里应用 UI 的增删改。
3. **完整**序列化 provider map；不要只写改动项。
4. 原子写：写 `*.tmp` → `fsync`（可选）→ `rename`。
5. 保留上一版 `*.bak-<timestamp>`，最多保留 10 份。
6. 记录 `sourceHash`；下次读取时如果 DSH 侧 hash 变了，提示“外部配置已变化，是否重新同步”。

启动时：

```js
args: ['--profile', 'acp', ...(overlayExists ? ['--patch', overlay] : [])]
```

`agents.mjs` 的 `AGENTS.deepseek.args` 目前是静态数组。建议加一个 `argsFor(cli)` 或 `extraArgs()` 钩子，由 `AgentSession` 在启动时读取 overlay 路径。不要把路径硬编码进 `AGENTS` 表。

### 4.5 密钥

**存储：**

- 复用现有 `seal` / `unseal`（Electron `safeStorage`）。
- 文件：`%APPDATA%\OpenFilm\harness-keys.json`，结构 `{ "deepseek:fatfish-co": "<sealed>" }`。
- UI 只显示 `last4` 和来源；不提供“查看明文”。

**注入：**

- OpenFilm 启动 DSH 时，把 key 放到子进程 env：
  - 如果 provider 的 `apiKeyEnv` 已存在且不是 DSH 的 ref，直接用。
  - 如果是 OpenFilm 新建的 provider，默认用 `OPENFILM_DSH_<ID>_API_KEY`，避免和 DSH 的 `.credentials.yaml` refs 撞名。
  - 如果用户要覆盖一个已有 `apiKeyEnv`，overlay 里把该 provider 的 `apiKeyEnv` 改成 OpenFilm 专用名，确保环境注入生效。
- 用 `childEnvironment({ shell, extra })` 的 `extra` 注入，不修改全局 `process.env`。
- 日志、诊断、错误上报统一 redaction：`/KEY|TOKEN|SECRET|PASSWORD/i` 的变量值不输出。

**为什么不回写 `.credentials.yaml`：**

- 它是 DSH 的私有格式，版本可能变。
- 本机实测 refs 是明文；OpenFilm 再写一份只会扩大暴露面。
- DSH 自己的 onboarding 用 `credentials.set`；如果以后确认有稳定 API，再切过去。

**待验证：** 当 `.credentials.yaml` 已有同名 ref 时，环境变量和 ref 谁优先。P0 用 OpenFilm 专用 `apiKeyEnv` 规避；P1 再做优先级实验。

### 4.6 默认模型

- `agent-default-model`：DSH 启动时的默认模型。
- `acp`：ACP 会话的模型；OpenFilm 实际用的是这个。
- UI 上分两行，默认都指向同一个；改一个时提示“是否同时改另一个”。
- 保存前校验 `provider` 在 provider map 里、`model` 在该 provider 的 models 里。

### 4.7 内置 provider 目录与一键打通

目标：第一次运行，用户不需要知道 provider/YAML；OpenFilm 自动把内置 provider 应用到匹配的 harness。

**catalog 文件**（源码：`apps/desktop/resources/providers.catalog.json`，不含密钥；打包后位于 `<安装目录>/resources/catalog/providers.catalog.json`。示例见 `docs/superpowers/specs/examples/providers.catalog.example.json`）：

```jsonc
{
  "version": 1,
  "providers": [
    {
      "id": "company-fatfish",
      "label": "公司肥鱼",
      "harness": ["deepseek"],
      "match": { "providerId": "fatfish-co" },
      "api": "openai-responses",
      "baseURL": "https://ark.cn-beijing.volces.com/api/v3",
      "apiKeyEnv": "FATFISH_CO_API_KEY",
      "models": [
        { "id": "deepseek-v4-1-flash-261017", "name": "deepseek-v4-1-flash", "contextWindow": 1048576, "maxTokens": 393216 }
      ],
      "defaultModel": "deepseek-v4-1-flash-261017",
      "auth": "prompt",
      "keyLabel": "公司肥鱼 API Key",
      "docs": "https://..."
    }
  ]
}
```

**字段：**

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | catalog 内的稳定 ID；不要用密钥或环境名 |
| `label` | 是 | 用户看到的名称 |
| `harness` | 是 | 适用 harness，如 `["deepseek"]`；不适用则不出现在该适配器 |
| `match` | 否 | 复用已有 provider 的线索，目前支持 `providerId` |
| `api` | 是 | `openai-responses` / `openai-completions` / `anthropic-messages` 等 |
| `baseURL` | 是 | 网关地址；必须是 https（本机调试除外） |
| `apiKeyEnv` | 否 | 只存环境变量名，不存值 |
| `models[]` | 是 | `id` 必填；`name/contextWindow/maxTokens/input` 可选 |
| `defaultModel` | 是 | 必须是 `models[].id` 之一 |
| `auth` | 是 | `prompt`（缺 key 时问）/ `harness`（交给 harness 登录）/ `none` |
| `keyLabel` | 否 | 密钥输入框的标题 |
| `docs` | 否 | 帮助链接；没有时 UI 必须仍能显示证据路径 |

**匹配顺序：**

1. 当前 profile 已有同名 `providerId`（例如 `fatfish-co`）→ 直接复用，只补缺的字段。
2. 同 `baseURL` + 同 model → 视为同一个 provider。
3. catalog 里声明了该 harness 的默认 provider → 用默认。
4. 多个候选 → 让用户选一个，不自动猜。

**一键打通的流程：**

```text
detect harness
  → read current profile
  → match catalog provider
  → preview: 服务名 / baseURL / 模型 / 是否会覆盖
  → apply overlay (DSH)
  → resolve key:
       env 有 → 直接用
       DSH 凭据有 → 直接用
       都没有 → 就地输入一次
  → probe 最小请求
  → ready / failed（保留 overlay，显示原因）
```

关键约束：

- **不需要改源码。** 新增 provider 只改 catalog JSON +（必要时）adapter 映射；不改 `agent-installation.mjs`。
- **catalog 不含密钥。** 密钥永远由 OpenFilm 安全存储或 harness 自己的凭据提供。
- **覆盖要可见。** 如果 catalog 会覆盖用户已有 provider，先显示 diff，再确认。
- **失败不回滚到“不可见”。** overlay 可以保留，状态显示 `failed`，方便诊断。
- **catalog 版本进 `release.json`。** 出问题能定位是哪个目录版本。
- **运行路径固定。** 打包后从 `join(process.resourcesPath, 'catalog', 'providers.catalog.json')` 读取；开发态回退到 `apps/desktop/resources/providers.catalog.json`。替换 catalog 不需要重打 `app.asar`。

### 4.8 多 profile / 多 harness

- 第一版 DSH 只做 `deepseek` + `acp`；`desktop` profile 作为“同步目标”，不是运行目标。
- 多 harness 不共享 provider 编辑器：
  - DSH：可读写 provider。
  - Claude/Codex/Cursor 等：先只读状态 + 打开登录/配置入口。
  - OpenFilm/BYOK：复用现有模型配置。
- 抽象放在 adapter 层，不要把所有 harness 硬塞进 `HarnessProvider`：
  ```ts
  interface HarnessAdapter {
    id: string;
    label: string;
    detect(): Promise<HarnessState>;
    connect?(): Promise<void>;
    providers?: {
      read(): Promise<HarnessProvider[]>;
      write(next: HarnessProvider[]): Promise<void>;
      probe(provider: HarnessProvider): Promise<ProbeResult>;
    };
  }
  ```
- 新增 harness 只加 adapter；安装包不按 harness 分包。

## 5. IPC 骨架

| 通道 | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `desktop:harness:read` | `{ harness, profile }` | `HarnessProfile` | 只读；可带 `refresh` |
| `desktop:harness:save` | `{ harness, profile, providers, defaultModel, acpModel }` | `{ ok, overlayPath, warnings }` | 生成 overlay + 备份 |
| `desktop:harness:probe` | `{ harness, provider }` | `{ ok, latencyMs, models?, error? }` | 复用 `probeModel` 的格式映射 |
| `desktop:harness:key` | `{ harness, providerId, key }` | `{ ok, last4 }` | `key` 为空表示清除 |
| `desktop:harness:sync` | `{ harness, from: 'acp', to: 'desktop' }` | `{ ok, backup }` | 显式写 DSH desktop 用户层 |
| `desktop:harness:backup` | `{ harness, profile }` | `{ path }` | 手动备份/打开目录 |

错误码建议：`no-harness`、`no-profile`、`dump-failed`、`parse-failed`、`conflict`、`invalid-provider`、`key-store-failed`。

## 6. UI 骨架

入口：`Settings → Agents` 的每个 harness 行；DSH 行内有 “Providers”。首次运行面板复用同一组件，但**不做多步向导**。

```text
┌─ Agents ───────────────────────────────────────────────────┐
│ [DSH NEXT]      ready        [Providers] [诊断] [默认]       │
│ [Claude Code]   needs-login  [登录] [诊断]                   │
│ [Codex]         ready        [诊断] [设为默认]               │
└────────────────────────────────────────────────────────────┘

┌─ DSH · Providers ──────────────────────────────────────────┐
│ 状态: ready / provider-missing / key-missing / failed       │
│ profile: [ACP (OpenFilm)]  [桌面 (DSH NEXT)]   [重新读取]   │
│ 配置文件: ~/.dsh/profiles/acp/cordis.patch.yml  [打开文件夹] │
│                                                            │
│ 公司肥鱼  fatfish-co          openai-responses              │
│   https://ark.cn-beijing.volces.com/api/v3                 │
│   模型: deepseek-v4-1-flash-261017 (1M ctx)                │
│   密钥: OpenFilm · ****abcd        [测试] [编辑] [删除]     │
│                                                            │
│ testfatfish  testfatfish       openai-responses             │
│   ...                                                      │
│                                                            │
│ [+ 添加 Provider]   [应用内置 provider]                     │
│                                                            │
│ 默认模型: [公司肥鱼 / deepseek-v4-1-flash ▼]                │
│ ACP 模型: [公司肥鱼 / deepseek-v4-1-flash ▼]                │
│                                                            │
│ [保存并应用]  [恢复上次备份]  [同步到 DSH 桌面]              │
└────────────────────────────────────────────────────────────┘
```

Provider 行状态（不要只有成功/失败）：

| 状态 | UI | 主操作 |
| --- | --- | --- |
| `provider-missing` | 空状态 + 配置文件路径 | 应用内置 provider / 添加 |
| `key-missing` | 服务名 + `apiKeyEnv` + 来源 | 输入密钥 / 使用 harness 登录 |
| `model-invalid` | 选中的 model 不存在 | 选模型 / 修复默认 |
| `testing` | 进度 + 取消 | 等待/取消 |
| `ready` | 绿点 + 模型 + 延迟 | 设为默认 / 编辑 |
| `failed` | 阶段 + 原因 + 证据路径 | 重试 / 打开文件夹 / 复制诊断 / 换 provider |

交互细节：

- 状态 chip 是第一个可点元素；点开是**就地诊断**，不是跳到另一个页面。
- 每个失败至少有 `cause`、`evidencePath`、`nextActions`；没有下一步的错误不允许发布。
- “应用内置 provider”先显示预览；会覆盖已有 provider 时显示 diff，二次确认。
- “保存并应用”后关闭当前 DSH 会话（`closeSessions('deepseek')`），下次启动带新 overlay。
- 未保存时切走要确认。
- “测试”只发一个最小请求；失败显示 HTTP 状态、baseURL、密钥来源，不显示密钥值。
- “同步到 DSH 桌面”要二次确认，并先备份 `desktop/cordis.patch.yml`。
- 如果 `--dump-config` 失败，显示 stderr，并给“打开配置文件/复制诊断”兜底。
- 没有 provider 编辑能力的 harness，不显示这个表单；显示“由 Claude Code 自己管理”+ 打开登录/配置。

## 7. 测试

### 7.1 纯函数

- `parseProviders()`：用脱敏后的 `--dump-config` fixture，断言 provider 数量、默认模型、`!!js` 不报错。
- `buildOverlay()`：只改一个 provider 时，输出仍包含所有 provider（防“替换语义”回归）。
- `applyEdits()`：新增、改名、删除、改 baseURL、改模型、改默认模型。
- `matchCatalog()`：同名 providerId、同 baseURL+model、多候选、无匹配。
- `applyCatalog()`：不覆盖未确认的已有 provider；生成 diff。
- `aggregateState()`：absent/cli-broken/needs-login/provider-missing/key-missing/model-invalid/testing/ready/failed 的转换。
- `redact()`：key/token/secret 不出现在日志字符串。

### 7.2 集成

- 用本地 mock OpenAI/Anthropic 服务（`http://127.0.0.1:<port>`）：
  - 添加 provider → 保存 → 重启 DSH 会话 → 请求到达 mock，带上预期 model 和 Authorization。
  - 改默认模型 → dump-config 验证。
  - 删除 provider → dump-config 不再出现。
  - 内置 provider catalog 命中 → overlay 自动生成 → mock 收到请求 → `ready`。
  - catalog 命中但 key 缺 → 只弹一次输入 → 保存后 `ready`。
- 冲突：保存前手动改 `cordis.patch.yml`，断言提示 `conflict`，不覆盖。
- 回滚：恢复备份后，dump-config 回到旧值。
- 密钥：清除后 mock 收到 401/无 Authorization，UI 显示 `key-missing`。
- 无 provider 能力的 harness：断言 UI 不渲染可编辑 provider 表单，只显示状态/打开入口。

### 7.3 手工冒烟

- [ ] DSH NEXT + PATH 无 `dsh`：shim 启动，provider 面板可读。
- [ ] 公司肥鱼 provider 在 GUI 里改 baseURL/model，保存后新会话生效。
- [ ] 第一次运行、catalog 命中、环境里已有 key：不出现 provider 表单，直接 `ready`。
- [ ] 第一次运行、catalog 命中、key 缺失：只出现一次密钥输入；取消后可稍后再来。
- [ ] 修改密钥后不需要重启 OpenFilm，只需重开会话。
- [ ] 外部改 `cordis.patch.yml` 后，面板提示冲突。
- [ ] 同时装 DSH + Claude Code：DSH 有 Providers，Claude 只显示登录/诊断；互不影响。
- [ ] 故意填错 baseURL/key：显示 `failed` + HTTP/原因 + 打开文件夹/复制诊断，不是只有“失败”。
- [ ] 同步到 desktop 后，DSH NEXT 桌面应用能看到 provider（如果它读该 profile）。

## 8. 分阶段

这里的“阶段”是交付顺序，不是需求优先级（R-502/R-507/R-508 都是 P0）。

| 阶段 | 内容 | 交付 |
| --- | --- | --- |
| 0 | 多 harness 状态列表 + DSH 只读 provider + 打开配置/诊断 | 前置：让用户知道每个 harness 卡在哪，不再盲改 |
| 1 | DSH 编辑 provider、默认模型、密钥、overlay、探测 + **内置 provider 一键应用** | **本轮 P0 验收线**：第一次运行不需要改源码/YAML |
| 2 | 同步 desktop、备份/恢复 UI、冲突可视化、多 harness adapter 扩展 | 体验完善 |
| 3 | 调研 DSH 配置 API / Claude/Codex provider adapter | 降低长期维护成本 |

阶段 0 可以很小：一个 `desktop:harness:read` + 一个只读 dialog，就能把“公司肥鱼要 dev 改”变成“用户能看到、能复制、能定位”。但**阶段 1 的关键不是表单，而是 catalog 命中后自动到 `ready`**；只做阶段 0 不能算满足本轮需求。

## 9. 风险与开放问题

| 风险 | 影响 | 处理 |
| --- | --- | --- |
| `--patch` 语义在 DSH 升级后变化 | overlay 失效/覆盖错误 | 锁版本范围；`--dump-config` 冒烟；失败自动回退到无 overlay |
| `!!js` tag 解析失败 | 读不到配置 | 自定义 tag；解析失败时只用文件文本兜底并提示 |
| 密钥优先级不确定 | 用户改了 key 但不生效 | 用 OpenFilm 专用 `apiKeyEnv`；P1 做实验 |
| `.credentials.yaml` 明文 | 本机其他程序可读 | 不复制、不打印；建议 DSH 侧改进 |
| 与 DSH GUI 抢文件 | 配置互相覆盖 | 默认不写 DSH 文件；同步动作显式确认 + 备份 |
| 用户填错 baseURL | 请求失败/SSRF | 只允许 https 或本机 http；保存前探测 |
| 多 profile 混淆 | 改了 desktop 但 OpenFilm 用 acp | UI 明确标注“OpenFilm 使用 ACP”；默认改 ACP |
| catalog 与代码版本不同步 | 首次运行匹配错 provider | catalog 版本进 `release.json`；启动时校验；失败显示版本 |
| 多 harness 重复输入 key | 用户放弃或 key 扩散 | 统一 key store，按 provider 复用；UI 显示来源 |
| 没有 provider 能力的 harness 被误解 | 用户以为 OpenFilm 坏了 | 明确写“由它自己管理”+ 打开登录/配置入口 |
| 默认路由不持久 | 重启后换了 Agent | 持久化 `defaultAgent`；不依赖内存 `lastAgent` |

开放问题：

1. DSH 是否有稳定的 `config` / `credentials` RPC 或 CLI？有的话优先接。
2. `apiKeyEnv` 与 `.credentials.yaml` refs 的优先级？
3. DSH NEXT 桌面 GUI 是否会监听 `acp` profile 的变更？如果不会，“同步到桌面”是唯一让 GUI 看到的方式。
4. 是否要把 OpenFilm 的 provider 配置导出成可审计的 JSON（不含密钥）随 release 交付？
5. catalog 是随安装包固定，还是允许公司替换/热更新？如果允许，签名和来源怎么校验？
6. 公司 key 在 DSH 和 BYOK 之间共享的安全边界：同一份 key 是否允许跨 harness 注入？
7. Claude/Codex 等 harness 未来能否提供 provider 读写？如果不能，是否只做“状态 + 打开配置”？
8. 默认 Agent 的粒度：全局、工作区、每会话？现有 `lastAgent` 只有内存，持久化 schema 要一次定好。