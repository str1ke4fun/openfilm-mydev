---
id: SPEC-020
type: spec
status: 已实现
date: 2026-12-03
related: [R-522, R-501, R-502, R-505, R-506, R-507, R-508, SPEC-001, SPEC-002, SPEC-006]
---

# Harness 自动连接：主机扫描、首启向导与 baseURL + Key 写入

> 状态：已实现（分支 `feat/R-522-harness-autolink`，合入 `dev` 后生效）  
> 关联：R-522、R-501、R-502、R-505、R-506、R-507、R-508、SPEC-001、SPEC-002、SPEC-006  
> 日期：2026-12-03  
> 范围：两个入口（桌面首启向导、分支启动器）共用一次只读扫描；把 baseURL + key 写进用户选中的目标；不猜配置格式、不写 DSH 自有 profile、不读写任何已存 key。

## 0. 结论

1. **两个入口，一份扫描。** `apps/desktop/src/harness-discovery.mjs` 产出 `version: 1` 的扫描报告；桌面向导经 IPC `desktop:setup:scan` 读取，分支启动器经 `apps/desktop/scripts/harness-scan.mjs --json` 读取同一份 JSON。报告只有 provider id、模型 id 和 `hasKey` 布尔值；任何 key、header、环境变量的值都不进入报告、日志或错误。
2. **扫描对象与降级。** DSH（`--deep`，经注入的 `harness.read` 读组合后的 overlay）、Claude Code、Codex、WorkBuddy、Qoder。DSH 之外不猜配置：WorkBuddy 自带 CLI 依赖 WorkBuddy 应用内存里的网关密钥（S1 未通过），只做检测 + OpenFilm BYOK；Qoder 本机未安装、ACP 未验证（S2 未通过），只做检测 + 安装链接 + BYOK，报告里 `acp.verified = false`。
3. **首启向导步骤** `scan → choose → start → destination → credentials → result`；`start` 只在“已安装但未运行、且用户确认”时出现；CLI 类 agent（claude / codex / qoder）永不显示“启动”。
4. **写入只有三条路由**：DSH 的 OpenFilm overlay（`addProvider`：读—合并—带 `sourceHash` 写，冲突零写入；原子写 + 备份；key 进 sealed 存储；随后 probe）、OpenFilm 自有 key（BYOK，`roster.saveOwnModel`）、Claude Code / Codex 的既有 `model-platform` 路径。WorkBuddy 的 `~/.workbuddy/models.json`、Qoder 的配置、DSH 自己的 `acp` profile 永不写。
5. **打开时机**：空白安装自动打开一次；关闭后 7 天内不自动弹；`OPENFILM_SETUP=<id>`、`--setup[=<id>]`、`openfilm://setup[/<harness>]` 强制打开并预选；`ReadinessPanel` 保留一个再次进入的按钮。
6. **凭据页的两个补充**：按需向 `baseURL` 请求模型列表（`desktop:setup:models`，密钥只在这次请求里，不落到结果/日志），直接点选模型；DSH overlay 目标额外记录“模型是否读图”（写进模型定义的 `input`，默认 `['text','image']`）。BYOK 目标本来就用图片探测，Claude Code / Codex 的配置文件没有这个字段。
7. **启动器只读**：后台线程、20 秒超时、失败只改标签；“在桌面版中配置…”用 `OPENFILM_SETUP` 打开桌面向导，启动器自身不接触任何 secret。

## 1. 现状与边界

### 1.1 已存在、被复用

- 安装探测：`agent-installation.mjs` 的 `detectAgentInstallation`（`deepseek`、`claude`、`codex`）。
- DSH 配置读写：`harness-ipc.mjs` 的 `createHarnessRuntime`（`read` / `save` / `probe` / `setKey` / `launch`）；纯函数在 `harness-profile.mjs`（`aggregateState`、`redact`、`validModelRef`）。
- Claude / Codex 配置写入：`model-platform.mjs` 的 `saveProfile` / `switchProfile`。
- 首启状态：`setup-status.mjs` 的 `readiness.json` 与 `setup-ipc.mjs` 的 `desktop:setup:read|check|dismiss|default-agent`（此前已注册、没有 UI 消费）。
- 现有 UI：`ReadinessPanel.tsx`、`HarnessProviders.tsx`、`ModelPlatform.tsx`。

### 1.2 本分支新增

- 扫描：`harness-discovery.mjs`（纯报告，依赖全部注入）、`bundled-agents.mjs`（WorkBuddy / Qoder 的定位与只读探测）、`apps/desktop/scripts/harness-scan.mjs`（同一扫描的 CLI）。
- 规则：`setup-flow.mjs`（步骤、默认目标、草稿校验、自动打开判定）、`base-url.mjs`（页面与主进程共用的地址规则，纯函数，不引入 Node 模块）。
- 模型列表：`model-list.mjs`（纯函数，fetch 注入；OpenAI 格式 `GET {base}/models`，Anthropic 格式 `GET {base}/v1/models`；超时、体积与条数上限、去重、错误码与脱敏），经 `desktop:setup:models` 暴露；只在用户点“获取模型列表”时发请求。
- 写入：`harness-ipc.mjs` 的 `addProvider` / `removeProvider`、`provider-apply.mjs`（唯一路由；overlay 目标把 `provider.images` 写成模型 `input`）。
- 向导：`SetupWizard` / `HarnessPicker` / `ProviderDestination` / `ProviderResult`、`lib/setup-wizard.ts`、`state/setup-wizard.ts`、`ProviderRow.tsx`（从 `HarnessProviders.tsx` 抽出复用）。
- IPC 与桥：`desktop:setup:scan|start|models|configure|complete|dismiss-wizard|open`，`desktop:harness:add-provider|remove-provider`，preload / shell bridge / app bridge / deep link。
- 启动器：`D:\openfilm-launcher\branch_launcher.py`（仓库外）的“AI 环境”面板与 `--scan`。

### 1.3 明确不做

- 不写 WorkBuddy 的 `models.json`：该文件明文保存 key，且其 schema 未定；本分支不提供 `workbuddy-config.mjs`。
- 不把 WorkBuddy / Qoder 注册成 ACP agent：两者都还缺“脱离应用独立启动并完成一次会话”的证据。
- 不猜测任何 harness 的配置格式；报告里没有的写入目标，向导不会提供。
- 启动器不解析、缓存或转发 provider key；扫描报告已经足够。

## 2. 扫描契约

### 2.1 报告

```json
{
  "version": 1,
  "askedAt": "2026-12-03T...Z",
  "platform": "win32",
  "deep": true,
  "harnesses": [ /* 见 2.2，顺序固定 */ ],
  "summary": { "found": 4, "ready": 1, "recommendedAgent": "deepseek" }
}
```

- `version`（`SCAN_VERSION`）只在消费者必须跟着改时递增。
- `harnesses` 顺序与 `HARNESS_IDS` 一致：`deepseek`、`claude`、`codex`、`workbuddy`、`qoder`。
- `summary.found` 是已安装数量；`summary.ready` 是 `state === 'ready'` 数量；`recommendedAgent` 先取第一个 ready，再取已安装的 deepseek / claude / codex。
- `--deep`（应用内默认）才读 DSH 配置；浅扫描只回答“程序在不在这台机器上”。

### 2.2 单个 harness

| 字段 | 含义 |
| --- | --- |
| `id` / `label` | 稳定 id 与显示名 |
| `installed` | 是否找到 |
| `cli` | `{ path, source }`；不猜，找不到就是 `null` |
| `app` | 仅 WorkBuddy：应用位置 |
| `state` | `aggregateState` 的语义：`absent` / `found` / `cli-broken` / `needs-login` / `profile-missing` / `provider-missing` / `key-missing` / `model-invalid` / `testing` / `ready` / `failed` |
| `config` | DSH：`path`、`overlayPath`、`providers[{id, displayName?, api?, models[], hasKey}]`、`defaultModel`；Claude/Codex：`path`、`present`；WorkBuddy：`models` 只报 `{ present, providers }`（provider 名与数量）；Qoder：`configDir`、`configured` |
| `destinations` | 允许的写入目标及顺序，见第 4 节 |
| `acp` | `{ available, verified }`；WorkBuddy / Qoder 为 `verified: false` |
| `warnings` / `problems` | 面向人的提示与错误；WorkBuddy 提示其 CLI 需要应用自身登录，Qoder 提示支持未验证 |
| `install` | 仅未安装的 Qoder：官方安装页 |

`hasKey` 只来自 DSH 的 `keyStatus`（一个状态），不是 key 本身；报告里没有任何 `last4`、header 或环境变量值。

### 2.3 CLI

```powershell
node apps/desktop/scripts/harness-scan.mjs --json [--pretty] [--deep] [--timeout <ms>]
```

- 只要产出了报告就退出码 0，空 home 时全部 `absent` 也是 0；只有扫描本身无法运行才 1。
- 唯一启动的外部命令是 DSH 的 `--dump-config`，有超时上限；`--timeout` 只作用于它。

## 3. 首启向导流程

### 3.1 步骤与判定

`STEP_ORDER = ['scan', 'choose', 'start', 'destination', 'credentials', 'verify', 'done']`（`setup-flow.mjs`），页面按 `scan / choose / start / destination / credentials / result` 渲染。

- `nextStep({ entry, startAnswered, reconfigure, destination, verifying, saved })`：
  - 没有 entry 或 `installed === false` → `choose`；
  - `needsApp && !running && !startAnswered` → `start`；
  - `ready` 且不是“再加一个” → `done`；
  - `absent` / `cli-broken` / `failed` / `unknown` → `choose`；
  - 没有目标 → `destination`；`keep` / `open-harness` / `open-settings` → `done`；
  - 已保存 → `done`；正在验证 → `verify`；否则 `credentials`。
- `defaultDestination(entry, { reconfigure })`：DSH 优先 `openfilm-overlay`，其次 `openfilm-byok`；其他 harness 优先 `openfilm-byok`；ready 且不是加一个时为 `null`。
- `validateDraft`：provider id 合法（字母数字开头，允许 `._-`）、api 属于三种格式之一、`baseURL` 通过 `validBaseURL`、model 非空、`images` 若给出必须是布尔、key 为可打印 ASCII 且无空格。页面与主进程用同一份规则（`base-url.mjs` 不引 Node 模块，chat 包可以直接构建）。
- 凭据页可向地址请求模型列表：输入地址（可选 key）后点“获取模型列表”，得到 `{ ok, models: [{ id, name? }] }`，自动填入空着的模型框，模型输入框带 `datalist`；地址或 API 格式一改，旧列表即失效。失败按 `invalid-provider` / `key-refused` / `web-page` / `unreachable` / `answered` 说明，文本经 `redact`。DSH overlay 目标显示“该模型支持读图”复选框（默认勾选）；BYOK 目标提示保存时用图片探测；model-platform 目标没有这个字段。

### 3.2 自动打开

`shouldAutoOpen(readiness, now)`：`onboardedAt` 存在 → 不再自动打开；`wizardDismissedAt` 在 `DISMISS_DAYS = 7` 天内 → 不打开；否则打开。`complete()` 写 `onboardedAt`，`dismissWizard()` 写 `wizardDismissedAt`，两者都只增字段，`readiness.json` 版本不变。

### 3.3 打开方式

| 入口 | 机制 |
| --- | --- |
| 首次启动 | `App.tsx` 挂载后调用 `desktop:setup:open`；`open` 为真时 `openSetupWizard({ id: preselect })` |
| 命令行 / 环境 | `setupRequest(argv, env)`：`OPENFILM_SETUP` 非空或 `--setup[=id]`；id 必须在 `HARNESS_IDS` 内，否则只打开不预选 |
| 深链 | `openfilm://setup`、`openfilm://setup/<id>`；运行中经 `desktop:open-link` → shell bridge `onOpenSetup` |
| 就绪面板 | 页脚“首次设置”按钮调用 `openSetupWizard()` |
| 启动器 | 以 `OPENFILM_SETUP=<id>` 启动桌面版（未选智能体时传 `1`，表示“打开向导，自己再扫一遍”） |

## 4. 写入路由（唯一的写入口）

### 4.1 目标矩阵

| Harness | 推荐 | 其他允许 | 永不 |
| --- | --- | --- | --- |
| DSH（`deepseek`） | `openfilm-overlay` | `openfilm-byok` | DSH 自有 `acp` profile、`.credentials.yaml` |
| Claude Code | `openfilm-byok` | `model-platform`（`~/.claude/settings.json`） | 无 key 的改写 |
| Codex | `openfilm-byok` | `model-platform`（`~/.codex/config.toml`） | 整份重写 TOML |
| WorkBuddy | `openfilm-byok` | — | `~/.workbuddy/models.json`、回显 key |
| Qoder | `openfilm-byok` | —（ACP 未验证） | 猜配置格式 |

### 4.2 DSH overlay：`addProvider`

1. 读当前 overlay（只读 DSH 的组合配置）；
2. 传了 `sourceHash` 且与当前 `profileHash` 不同 → `conflict`，**零写入**，页面提示重新扫描；
3. 合并：同 id 覆盖，其他 provider 全部保留；模型列表与默认模型必须匹配；
4. 先 `setKey`（sealed），再走既有 `save`（原子写 + 备份）；保存失败则把刚存的 key 清掉；
5. `probe` 只发最小请求；probe 失败**保留** provider 与 key，结果可 Retry / Remove。

`removeProvider` 删除一个 provider 及其 key；删掉最后一个时删除 overlay（带备份），让 DSH 回到自己的配置。

模型条目写 `{ id, input }`：`provider.images === true` → `['text','image']`，`false` → `['text']`；草稿没带这个字段时保持旧形状（DSH 自己的默认），非法类型在写入前以 `invalid-provider` 拒绝。

### 4.3 其他两条

- `openfilm-byok`：把 api 映射到 roster 的格式（`anthropic-messages → anthropic`，`openai-completions → chat`，`openai-responses → responses`），交给 `roster.saveOwnModel`；探测由既有 roster 完成。
- `model-platform`：只对 Claude Code / Codex；`saveProfile` 后 `switchProfile`，返回文件与备份路径。

`provider-apply.mjs` 在任何目的地调用之前先校验草稿；失败返回 `{ ok: false, code, error }`，`error` 经 `redact`，不含 key。结果对象同样从不包含 key。

### 4.4 ACP 上的透传（已核对）

- **模型列表**：DSH 的 `session/new` 返回 `configOptions`，其中 `category: 'model'` 的 select 按 provider 分组列出模型；OpenFilm 本来就读取并去重展平（`agents.mjs` 的 `distinctOptions` / `legacyOptions`），菜单里切换走 `session/set_config_option`。向导写入的新 provider / model 会在 DSH 重启后的新会话里出现，这条链路无需改动。
- **读图能力**：ACP 本身没有“每个模型的能力”字段——`promptCapabilities.image` 是智能体级的（SDK 1.5.0 的 `PromptCapabilities`）。但 DSH 的 ACP 桥在 `initialize` 时用**默认** provider / model 的 `input` 解析 `inputModalities`，据此声明 `promptCapabilities.image`；OpenFilm 只在它为真时把附件作为图片块发送（`local-agents-ipc.mjs`）。因此向导写进 overlay 的 `input` 正是这条声明的来源，ACP 侧无需额外字段。
- **限制**：会话中切换到纯文本模型后，`initialize` 时的声明不会更新；DSH 在 `session/prompt` 会按当前模型再次校验，带图时以 `model "…" does not declare image input` 拒绝。ACP 不提供逐模型的提前信号，OpenFilm 无法在客户端预先隐藏/阻止该模型的附件。

## 5. 启动器

`D:\openfilm-launcher\branch_launcher.py`（**仓库外**，随 exe 打包）：

- “AI 环境”面板：摘要（找到 N 个、就绪 M 个）、扫描按钮、只列已安装 harness 的下拉框、只读“详情…”、始终可用的“在桌面版中配置…”。
- 扫描在后台线程执行 `node apps/desktop/scripts/harness-scan.mjs --json --deep --timeout 8000`，整体 20 秒超时；只接受 JSON；失败或超时只改摘要标签，其它功能照常。
- 选择的分支没有扫描脚本时，报告“还没有 harness 扫描脚本”，仍可配置（向导会自己扫）。
- `--scan` 打印同样的 JSON（`{"ok": true, "report": …}`），UTF-8；成功退出 0，失败 1。
- “在桌面版中配置…”用所选分支以桌面版启动，环境变量 `OPENFILM_SETUP=<id>`（未选智能体时为 `1`），不读写任何 provider 文件。

## 6. 安全不变量

1. 任何 IPC 读取、扫描、日志、错误都不返回已存 key；报告只有 `hasKey`。
2. 写入只走既有原子写/备份路径，或 `addProvider` 的“同 hash 合并 + 备份 + 冲突零写入”。
3. 不写 DSH 自有 profile；不强制覆盖已变化的 overlay。
4. Python 启动器不接触任何 provider secret；`--scan` 与面板都是只读。
5. WorkBuddy 的 `models.json` 只报告存在性与 provider 名，绝不读取、打印、复制或回传值。
6. 向导里的 key 只存在于组件状态（`type="password"`），提交后立即清空，不写 localStorage；测试与夹具只用假 key。
7. 模型列表请求只发往用户填写的地址（同一份 `validBaseURL`），key 只作为该服务自己的 header（`Authorization: Bearer` / `x-api-key`）出现；响应、错误、日志都不回显 key（统一 `redact`），也不落盘。

## 7. 验证

单元（本分支实测全部通过，共 95 个用例）：

```powershell
node --test apps/desktop/src/setup-flow.test.mjs apps/desktop/src/bundled-agents.test.mjs apps/desktop/src/harness-discovery.test.mjs apps/desktop/src/provider-apply.test.mjs apps/desktop/src/harness-ipc.test.mjs apps/desktop/src/setup-ipc.test.mjs apps/desktop/src/setup-status.test.mjs apps/desktop/src/deep-links.test.mjs apps/desktop/scripts/harness-scan.test.mjs apps/desktop/src/model-list.test.mjs
```

覆盖要点：空 home 全 absent 且退出 0；DSH ready / needs-key / cli-broken / provider-missing；`--deep` 与非 deep 的差别；WorkBuddy 只有 BYOK 且 `models.json` 只回存在性；Qoder 未安装带安装页、`acp.verified === false`；`addProvider` 保留全部 provider、stale hash 零写入、非法地址在写入前拒绝；`removeProvider` 删最后一个 provider 时删 overlay；冲突、探针失败、错误脱敏；7 天抑制与正常时间戳校验；深链 `openfilm://setup/<id>` 只接受已知 id；模型列表的两种 URL 与 header、去重、401/网页/超时/空列表错误码、key 不在任何结果里；overlay 的 `input` 随读图开关变化、非法 `images` 零写入。

门禁（2026-12-03 实测）：`pnpm check:docs` 33 篇文档 / 254 条内部链接 / 0 错误；`pnpm typecheck` 通过；`pnpm check:pack` 通过；`pnpm --filter @openfilm/desktop build:shell` 通过。`pnpm --filter @openfilm/desktop test` 678 个用例，668 通过，失败的 3 个（agent-skills 的 OpenCode 过滤、agent-environment 的 ComSpec、pi-connectors 的 e2e）在本分支未改动的文件里，属既有环境相关失败。

本机实测（2026-12-03）：`node apps/desktop/scripts/harness-scan.mjs --json --deep` 在本机报告 DSH `ready`（provider `fatfish-co`，模型 `deepseek-v4-1-flash-261017`，`hasKey: true`）、Claude Code / Codex / WorkBuddy 已安装、Qoder 未安装；`summary = { found: 4, ready: 1, recommendedAgent: "deepseek" }`；输出不含 key。启动器 `python branch_launcher.py --scan` 退出 0，同一份报告；面板扫描、失败标签与详情窗口已按假报告验证。ACP 侧只读检查了本机 DSH NEXT 的桥：`initialize` 由默认模型的 `input` 解析出 `inputModalities` 再声明 `promptCapabilities.image`，`session/new` 返回按 provider 分组的 `configOptions`（见 4.4）。

## 8. 已知降级与开放问题

- **WorkBuddy（S1 未通过）**：自带 CLI 需要 WorkBuddy 应用运行期才有的网关凭据，无法独立完成 `initialize → session/new → prompt`。因此注册为“可检测、可用 OpenFilm 的 key”，不注册 ACP agent，也不写它的文件。WorkBuddy 版本更新后需复测 S1。
- **Qoder（S2 未通过）**：本机未安装，无法验证 `qodercli --acp`；只提供检测、安装页与 BYOK，`acp.verified = false`。装上后复测，再决定是否加入 `agents.mjs`。
- **`workbuddy-config.mjs` 未交付**：计划中“显式同意 + 备份后写 `models.json`”的能力随 S1 一起取消；如果将来需要，必须先定 schema、同意流程与备份路径。
- **启动器位置与计划不同**：计划写 `tools/launcher/branch_launcher.py`，实际文件在仓库外的 `D:\openfilm-launcher\branch_launcher.py`，因此启动器改动不进入本分支提交，需单独重新打包 exe。
- **DSH overlay 仍是全量快照**：`--patch` 是整份替换，`addProvider` 已按“读—合并—带 hash 写”处理；如果 DSH 改变 patch 语义，需要重新评估 `sourceHash` 策略。
- **ACP 只有智能体级读图声明**：逐模型能力不随 ACP 传递（见 4.4）；文本模型在会话中切换后仍可能收到附件，由 DSH 在 `session/prompt` 以错误拒绝。若将来 ACP 增加逐模型能力字段，可在客户端提前按模型隐藏附件。
- **无 keyring 的 Linux**：沿用既有 `safeStorage` 的 `raw:` 回退；向导不额外提示，后续如需可加。
