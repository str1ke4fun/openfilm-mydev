---
id: SPEC-021
type: spec
status: 已实现
date: 2026-12-04
related: [R-523, R-522, SPEC-020, SPEC-002]
---

# SPEC-021 首启模型可见性：WorkBuddy 内置模型与 DSH 全量模型

## 1. 问题

首启扫描（SPEC-020）能发现 WorkBuddy 和 DSH，但两处在向导里都丢了用户已经配好的模型。

**WorkBuddy。** 扫描报告 `config.models.providers = null`，向导只提供 OpenFilm BYOK，没有「使用 WorkBuddy 自带的模型」这个选项。原因有二：

1. `bundled-agents.mjs` 的 `modelProviderCount()` 只认 `{ providers: {...} }` / `{ models: {...} }` 两种对象形状；WorkBuddy 实际写的是**数组**（每项 `{ id, name, vendor, url, apiKey, supportsToolCall, supportsImages, supportsReasoning, useCustomProtocol }`），于是整个文件被判为「形状未知」。
2. `destinationsOf('workbuddy')` 固定只返回 `openfilm-byok`，即使能读出条目也没有可写目标。

**DSH。** 这台机器的 `~/.dsh/profiles` 有：

| profile | provider | 模型 |
| --- | --- | --- |
| `acp` | 1（`fatfish-co` / 公司肥鱼） | 1 |
| `desktop` | 4（`testfatfish`、`sonnet2deep`、`grok-lt`、`fatfish-co`） | 8 |
| `sdk` | 0 | 0 |

OpenFilm 聊天以 `--profile acp --patch <overlay>` 启动 DSH，因此聊天模型菜单只列出**有效 acp profile** 里的 provider。首启扫描的 `harnessEntry()` 也只 `harness.read()` 这一套；`HarnessProviders.tsx` 还硬编码 `PROFILE = 'acp'`。结果是：模型管理页（`dshProfiles()`）能看到全部 5 个 provider，但首启向导、provider 对话框、聊天模型菜单都只能看到 1 个，而且界面上没有任何一句说明另外 4 个在哪。

## 2. 目标与非目标

目标：

- 首启向导对 WorkBuddy 提供「使用 WorkBuddy 自带模型」；选中后把该条目的地址、模型和 WorkBuddy 已存的 key 一次性复制进 OpenFilm 的密封 key store（BYOK），后续聊天可直接用。
- DSH：扫描报告列出**全部 profile 的全部 provider**（只报 id、显示名、模型 id、有无 key）；模型管理页增加「导入全部 DSH 模型」，把各 profile 的 provider 合并进 OpenFilm 的 ACP overlay，让聊天模型菜单一次列出全部已配模型。

非目标：

- 不写 WorkBuddy 的 `models.json`，也不改 DSH 自己的 profile 文件。
- 不复制 WorkBuddy 的 key 到扫描报告、IPC 返回值、日志或页面；页面只看到条目 id、名称、模型、地址和「有 key」。
- 不做 profile 之间的自动同步；首次使用 DSH 时若 OpenFilm 还没写过 overlay，会自动合成一次，之后 DSH 侧新增模型需要再点一次「导入全部 DSH 模型」。

## 3. 设计

### 3.1 WorkBuddy 内置模型

**读取（主进程）。** `bundled-agents.mjs` 新增 `readWorkBuddyModels(configDir)`，把两种形状归一到同一组条目：

```js
{ id, name, baseURL, models: [id], hasKey }   // 无 apiKey、无其他 secret
```

- 数组形状：每项即一个条目；`id` 是模型 id，`url` 是 baseURL，`name` 是显示名。
- 对象形状（`providers` / `models` map）：沿用旧行为，`id` 取 map 的键。
- 无法识别的形状：`providers: null`，`entries: []`；仍只报告存在性。
- `findWorkBuddy()` 的 `models` 变为 `{ present, providers, entries }`；`providers` 仍是条目数（保持旧测试合同）。

**导入（主进程）。** `readWorkBuddyModel(configDir, id)` 返回 `{ ok, entry: { name, baseURL, model, key } }`，**只在主进程中调用**，key 不进任何返回值。

**目的地。** WorkBuddy 有条目时，`destinationsOf('workbuddy')` 返回：

```js
[{ id: 'workbuddy-builtin', label: "WorkBuddy's own models", available: true },
 { id: 'openfilm-byok', label: "OpenFilm's own key (BYOK)", available: true }]
```

没有条目时仍只有 BYOK。`setup-flow.defaultDestination` 对 WorkBuddy 优先 `workbuddy-builtin`。

**写入。** `provider-apply.mjs` 接受 `workbuddy-builtin`：

- 不要求请求带 key（`invalid-key` 检查只对需要密钥的目的地生效）。
- 按 `provider.id` 调 `workbuddyModels.read(id)`；读到后校验 baseURL 与 key 的可打印性，再调 `roster.saveOwnModel({ name, format, baseUrl, model, key })`，格式由 `provider.api` 映射（默认 `anthropic-messages` → `anthropic`）。
- 结果只含 `providerId`、`model`、`modelId`；key 不出现。
- 失败码：`model-gone`（条目已被删除）、`key-missing`（WorkBuddy 条目没有 key）、`invalid-provider`。

**向导。** 目的地页多一项「WorkBuddy 自带模型」；凭证页在该目的地下改为条目单选列表 + API 格式下拉（WorkBuddy 文件不声明协议，默认 Anthropic messages），不需要用户再贴地址或 key。保存时发 `{ harnessId: 'workbuddy', destination: 'workbuddy-builtin', provider: { id, api }, key: '' }`。

### 3.2 DSH 全量模型

**扫描。** `model-platform.mjs` 增加公开方法 `dshProfiles()`（`publicDshProfile` 的数组，去掉 `modelDefs` 与 `last4`，只保留 `keyStatus`）。`createDiscovery` 接受注入的 `dshProfiles`；深度扫描时把它放进 `config.profiles`：

```js
config.profiles: [
  { id, name, isCurrent, source, providers: [{ id, displayName, api, models, hasKey }], defaultModel },
  ...
]
```

扫描报告仍需通过「不含 key 与 last4」的断言。`config.providers` 保持为有效 acp profile 的 provider（兼容旧消费者）。

**导入。** `model-platform.mjs` 增加 `importDshProviders()`：

- 合并顺序：当前有效 acp provider → 其余 profile 的 provider；按 id 去重（`fatfish-co` 在两套里配置不同，保留 acp 的那份）。
- `defaultModel` 若仍在合并结果中则保持不变，否则取第一个有模型的 provider 的模型。
- 通过 `applyDsh` 写 overlay（`apiKeyEnv`、`modelDefs` 原样保留，key 仍在 DSH credential store）。
- 成功后把 `active.deepseek` 记为 `acp`（聊天读的就是 overlay），返回 `{ ok, count, added, list }`。
- 没有任何 provider 时返回 `provider-missing`。

**首次自动导入。** `ensureDshOverlay()`：`dataDir/harness/dsh-acp.patch.yml` 不存在时调用 `importDshProviders()`；已存在（向导或模型管理页写过）则返回 `{ ok, skipped: true }`，不覆盖。`main.mjs` 的 `launchHarness` 在 DSH 启动前 `await` 它，因此聊天第一次探测/开会话时模型菜单就包含全部 profile 的模型，不需要先打开模型管理页。导入失败不写文件，下一次启动重试。

**IPC 与 UI。** 新通道 `desktop:models:import-dsh`；`desktop-bridge` 增加 `models.importDsh()`。模型管理页 DSH 标签下显示「OpenFilm 聊天当前 N 个 / DSH 共 M 个 provider」和「导入全部 DSH 模型」按钮；点击后刷新列表。首启向导的 DSH 行显示一行计数（profile 数 / provider 数 / 聊天可用数），让用户知道还有模型没进 OpenFilm。

### 3.3 首启向导：直接使用 DSH 已配好的模型

**问题（第二轮）。** 3.2 只把模型「显示」出来：扫描报告带了 `config.profiles`，模型管理页能导入，但向导选中 DSH 后仍然直接进目的地/凭证页，要求重新填写地址和 key。用户已经在 DSH 里配好 provider 和 key（如 `desktop` profile 的 `grok-lt`），不应再填一遍。

**流程。** 选中的 harness 是 DSH、且扫描报告里至少一个 profile 有模型（`dshChoices(entry).length > 0`）时，向导在 `start`（若需要启动）之后插入 `source` 步骤：

- 「使用 DSH 已配置的模型」：按 profile 分组列出 provider 与模型（显示名、id、有无 key、当前 profile 标记）；默认选当前 profile 的默认模型（`firstDshPick`）；多模型 provider 用下拉选择。
- 「配置一个新模型并使用 DSH」：进入原来的目的地 → 凭证流程（`openfilm-overlay` 写 overlay，`openfilm-byok` 写 BYOK）。

选已配置模型时，向导发 `{ harnessId: 'deepseek', destination: 'dsh-existing', provider: { id, profileId, model }, key: '' }`。`provider-apply.mjs` 的 `dsh-existing` 分支校验 harness 为 `deepseek`、`profileId`/`provider`/`model` 齐全，然后调用 `modelPlatform.switchDshProvider(profileId, providerId, model)`，把该 profile 应用到 ACP overlay 并设为 active；不写 DSH 自己的 profile 文件，也不涉及 key。

**返回与重试。** 目的地页的「返回」回到 `source`；结果页失败的「重试」对 `dsh-existing` 回到 `source`，其余目的地回到凭证页。

**边界。** `config.profiles` 为空（浅扫描、DSH 未安装、旧报告）时不出现 `source` 步骤，流程与原来一致；「返回」从 `source` 回 `choose`。

### 3.4 模型管理对话框的入口

`ModelPlatformHost` 原先只挂在空项目的 `ProjectStarters` 里：会话有了第一条消息之后，任何 `openProvidersDialog` 调用都没有宿主渲染，模型管理根本打不开。现在它挂在聊天根节点（`App.tsx`，与首启向导并列），空状态、ReadinessPanel 和输入框的模型菜单都能打开；模型菜单底部新增「模型服务」一行（`ModelPopover.tsx`），会话进行中也能进入模型管理的 DSH 标签执行「导入全部 DSH 模型」。

## 4. 安全不变量

1. 扫描报告、IPC 结果、日志、页面状态中不得出现任何 key 或 `last4`；WorkBuddy 只报 `hasKey`。
2. WorkBuddy 的 key 只在主进程 `provider-apply` 内部读取一次，直接交给 `roster.saveOwnModel`，不经过页面，也不回传。
3. DSH provider 的 key 仍留在 `~/.dsh/.credentials.yaml`；overlay 只写 `apiKeyEnv` 名字。
4. 向导的 key 输入框行为不变：只在组件状态中，发送后清空。
5. 不修改 `~/.workbuddy/models.json`、`~/.dsh/profiles/*`。
6. `dsh-existing` 的请求只带 profile/provider/model id，`key` 为空；这条路径不新增任何密钥字段的传输。
7. 首次自动导入只复制 provider 定义与 `apiKeyEnv` 名字，不读也不写任何 key 值。

## 5. 验收

- `bundled-agents.test.mjs`：数组形状上报 1 个条目且不含 `sk-`；对象形状仍报数量；未知形状只报存在性。
- `harness-discovery.test.mjs`：WorkBuddy 有条目时目的地含 `workbuddy-builtin`，`config.models.entries` 不含 key；DSH 深度扫描带 `config.profiles` 且无 `last4`。
- `provider-apply.test.mjs`：`workbuddy-builtin` 不需要请求 key，调用 `workbuddyModels.read` 与 `roster.saveOwnModel`，结果不含 key；条目不存在时 `model-gone`。`dsh-existing` 只调用 `modelPlatform.switchDshProvider(profileId, providerId, model)`，缺少 profile/provider/model 时报 `invalid-provider`，非 DSH harness 报 `unsupported`。
- `model-platform.test.mjs`：`importDshProviders` 合并两套 provider、去重、保留 `apiKeyEnv`、默认模型不变；`ensureDshOverlay` 在没有 overlay 时导入一次，已有 overlay 时跳过。
- `setup-flow.test.mjs`：WorkBuddy 有条目时默认目的地是 `workbuddy-builtin`。
- 向导：`dshChoices` 只保留有模型的 profile，`firstDshPick` 取当前 profile 的默认模型；`source` 步骤仅在 DSH 有可选模型时出现。
- `pnpm typecheck` 与 `pnpm check:docs` 通过。

## 6. 文件地图

| 文件 | 改动 |
| --- | --- |
| `apps/desktop/src/bundled-agents.mjs` | 模型条目解析、`readWorkBuddyModel` |
| `apps/desktop/src/harness-discovery.mjs` | WorkBuddy 目的地/条目、注入 `dshProfiles`、`config.profiles` |
| `apps/desktop/src/provider-apply.mjs` | `workbuddy-builtin` 路由与 key 条件校验、`dsh-existing` 应用 DSH profile |
| `apps/desktop/src/setup-flow.mjs` | WorkBuddy 默认目的地 |
| `apps/desktop/src/model-platform.mjs` | 公开 `dshProfiles`、`importDshProviders`、`ensureDshOverlay`、`switchDshProvider` |
| `apps/desktop/src/model-platform-ipc.mjs` | `desktop:models:import-dsh` |
| `apps/desktop/src/main.mjs` | 注入 `workbuddyModels` 与 `dshProfiles`；DSH 启动前自动导入
| `apps/desktop/chat/src/lib/setup-wizard.ts` | 报告类型、`requireKey`、`dshChoices`/`firstDshPick` |
| `apps/desktop/chat/src/components/setup/*` | 目的地、凭证页、DSH 计数、`source` 步骤（使用已配模型 / 新配模型） |
| `apps/desktop/chat/src/components/ModelPlatform.tsx` | 导入全部 DSH 模型 |
| `apps/desktop/chat/src/components/ProjectStarters.tsx` | 不再挂对话框；空状态入口保留 |
| `apps/desktop/chat/src/App.tsx` | 模型管理对话框挂在聊天根节点，会话中也能打开 |
| `apps/desktop/chat/src/components/ModelPopover.tsx` | 模型菜单新增「模型服务」入口 |
| `apps/desktop/chat/src/lib/desktop-bridge.ts` | `importDsh` 类型 |
| `apps/desktop/chat/src/i18n/locales/{en-US,zh-CN}.ts` | 新文案 |

## 7. 已知限制

- DSH 聊天已开的会话仍持有旧配置；`harness.save` 的 `onSaved` 会关闭 DSH 会话并刷新目录，下一次会话看到合并后的模型菜单。
- WorkBuddy 的 `models.json` 不声明 API 协议；默认 `anthropic-messages`，向导允许改选，选错时 provider 会拒绝请求。
- 合并按 provider id 去重；同名不同配置时以 acp profile 为准，这是有意的确定性规则。
- `dsh-existing` 把所选 profile 的**全部** provider 应用到 ACP overlay（与 DSH 切 profile 的语义一致），因此聊天菜单会列出该 profile 的所有模型，而不只是选中的那一个；选中的模型成为默认模型。
- 首次自动导入只在还没有 overlay 时发生；之后 DSH 侧新增的 profile/provider 不会自动进入 overlay，需要在模型管理页再点一次「导入全部 DSH 模型」。
