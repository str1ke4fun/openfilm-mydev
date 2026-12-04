---
id: SPEC-001
type: spec
status: 待审
implementation: 已实现（核心；SPEC-020/021 落地）
date: 2026-11-20
related: [R-501, R-403, R-506, R-507, R-508]
---

# 安装与首次运行流程（定制 OpenFilm）

> **实现进展（2026-12-04 回填）**：核心链路已实现。空安装首启扫描、多 harness 连接、DSH overlay、内置 provider、Claude Code / Codex 自有配置写入和 `ready` 状态机由 [SPEC-020](2026-12-03-harness-autolink-design.zh-CN.md)、[SPEC-021](2026-12-04-harness-model-visibility-design.zh-CN.md) 落地；`setup/preflight.ps1` 提供企业预检。未做：本文 §P1 的 Claude/Codex provider 反向读取（没有稳定 CLI 配置接口时仍只写不读）。
>
> 状态：设计草案 v0.2（待审）  
> 关联：R-501、R-403、R-506、R-507、R-508、ADR-006、ADR-008、ADR-011、ADR-012、ADR-013  
> 日期：2026-11-20  
> 适用范围：Windows 定制版 OpenFilm；交付包要能连接多个 harness；DSH 是第一个参考实现，不是唯一目标。

## 0. 结论

1. **安装包不负责安装或修改第三方 harness。** OpenFilm 的 NSIS 安装包只装 OpenFilm 自己。
2. **交付包要支持多个 harness 的连接，不是“一个主 harness 打一个补丁”。** 同一个安装包里包含多个 harness adapter；用户可以同时连接多个，选一个作为默认路由。
3. **用户不需要“选择主 harness 然后给它打补丁”。** 本项目里只有一种“补丁”：构建时打进 OpenFilm 的源码补丁（`patches/0001-dsh-next-agent.patch`），它已经包含在安装包里。
4. **首次运行必须能打通“harness + 内置 provider + 默认模型”，或者给出精确的阻断原因和下一步。** 不能要求用户像开发一样改源码、手写 YAML 才能用。
5. **推荐顺序是“先装 OpenFilm，首次运行时做前置检查”**：探测 harness → 连接/验证 → 应用内置 provider → 缺 key 才问 → 测试 → ready。
6. **“先检查 harness、再装 OpenFilm”是企业部署脚本的顺序，不是 NSIS 安装器的硬依赖。** 普通用户硬阻塞在 harness 上，会让“打不开应用看哪里错了”这件事变得不可能。
7. **只有“开始聊天 / 让 Agent 剪片”需要 ready。** 导入素材、浏览、手动剪辑、导出不应被 harness 阻塞。
8. **不做显式教程。** 引导嵌入在连接、provider、错误状态、空状态和导出检查里；每个失败状态都要有“原因 + 证据位置 + 下一步”。

## 0.1 对“安装顺序”的拆分回答

“普通用户先装 OpenFilm、企业用 `preflight` 先检查”可以接受，但它只是 Q1/Q2 的部署策略，不是产品架构。需要拆成三个独立问题：

1. **交付包连接多个 harness** → 见 §6.1 与 R-506。安装包带全部 adapter；“默认 Agent”只是路由偏好。
2. **第一次运行打通 harness + 内置 provider** → 见 §4.3、§5 与 `harness-providers.zh-CN.md` §4.7。目标是 `ready`，不是“装完能打开”。
3. **新手引导嵌入设计** → 见 §4.3 契约与 `novice-onboarding.zh-CN.md` §3。不做教程；失败必须给 `what/why/next/where`，且 `where` 可点。

## 1. 先区分三种东西

| 东西 | 例子 | 谁来做 | 什么时候 | 用户是否感知 |
| --- | --- | --- | --- | --- |
| OpenFilm 源码补丁 | `patches/0001-dsh-next-agent.patch` | 我们，构建时 | 打包前 | 不需要；安装包里已经生效 |
| Harness 配置 | DSH 的 provider/模型/密钥；Claude/Codex 等的登录与自有配置 | 用户或 IT，运行时；OpenFilm 能自动就自动 | 首次运行 / 设置 | 需要；这是本文和 `harness-providers` 的范围 |
| Harness 安装 | DSH NEXT、`dsh` CLI、Claude Code、Codex 等 | 用户或 IT | OpenFilm 之前或之后 | 需要；OpenFilm 只探测和引导 |

把这三件事混在一起，就会出现“安装器要不要内置 DSH”“用户要不要选主 harness 并打补丁”这类伪问题。**OpenFilm 的安装器不碰第三方目录，补丁只打在 OpenFilm 自己的构建产物上。**

## 2. 为什么不把 harness 塞进 OpenFilm 安装包

| 方案 | 问题 | 结论 |
| --- | --- | --- |
| NSIS 里静默安装 DSH NEXT | 第三方许可、签名、升级、卸载、安装路径都不由我们控制；DSH NEXT 升级后 shim 可能失效 | 不做默认 |
| 安装器修改 DSH 安装目录 | 破坏签名/完整性校验；DSH 升级会覆盖；企业安全软件会拦 | 不做 |
| 把 `@deepseek-ai/dsh` 作为 OpenFilm 依赖内置 | ABI、依赖树、模型/插件版本、体积、升级节奏都绑死；出问题难定位 | 单独立项，不默认 |
| OpenFilm 安装器硬依赖系统中已有 `dsh` | 用户装不上 OpenFilm，也就看不到诊断信息 | 不做硬依赖 |
| OpenFilm 首次运行做检查 + 引导 | 能诊断、能重试、能手动指定、能降级 | **推荐** |

结论：**OpenFilm 是宿主，harness 是外部依赖。** 宿主负责发现、验证、引导和配置；不负责替第三方产品做安装生命周期。

## 3. 交付物：一个可 setup 的 release bundle

每次交付不是一个裸 `.exe`，而是一个目录/压缩包：

```text
OpenFilm-0.4.0-custom.1-win-x64/
├─ OpenFilm-Setup-0.4.0-custom.1-x64.exe   # NSIS，per-user，无需管理员
├─ SHA256SUMS.txt
├─ release.json                            # 版本、commit、构建时间、补丁列表
├─ setup/
│  ├─ README.md                            # 安装顺序与故障处理
│  └─ preflight.ps1                        # 只读环境检查，可 -Json
└─ docs/
   └─ release-notes.md
```

约束：

- `OpenFilm-Setup-*.exe` 是唯一需要执行的东西；`preflight.ps1` 只读，不改系统。
- `release.json` 至少包含：`version`、`commit`、`builtAt`、`patches[]`、`sha256`。
- 企业部署可以只用 `preflight.ps1` + `OpenFilm-Setup-*.exe /S`；普通用户双击安装即可。
- 不把 `node_modules`、源码、散装脚本作为交付件。

## 4. 推荐流程

### 4.1 构建期

```text
上游 OpenFilm 基线 715c3a6
  → 应用 patches/0001-dsh-next-agent.patch
  → pnpm typecheck + desktop test
  → release.mjs --platform=win --arch=x64
  → 产物加版本号、生成 SHA256SUMS、组装 release bundle
```

补丁在构建期已经进入 `app.asar`；用户机器上不会、也不需要再执行 `git apply`。

### 4.2 安装期（NSIS）

1. 用户双击 `OpenFilm-Setup-*.exe`。
2. 选择安装目录（per-user，默认 `%LOCALAPPDATA%\Programs\OpenFilm`）。
3. 创建开始菜单/桌面快捷方式。
4. 安装完成，启动 OpenFilm。
5. 安装器**不**检查、不安装、不修改任何 harness。

#### 安装顺序不是一个问题，拆成 7 个

| # | 问题 | 建议 | 为什么不合并 |
| --- | --- | --- | --- |
| Q1 | 安装器装什么？ | **只装 OpenFilm**；不装/不改第三方 harness | 第三方许可、签名、升级、卸载不可控 |
| Q2 | 什么时候检查 harness？ | **首次启动**；企业可在安装前跑 `preflight.ps1` | 首次启动能诊断、能跳过、能手动指定；NSIS 硬阻塞会让用户看不到诊断 |
| Q3 | 支持几个 harness？ | **多个可同时连接，一个默认路由**；默认不是互斥 | 用户可能同时有 DSH、Claude、Codex；默认只是聊天/剪片先找谁 |
| Q4 | 首次运行要打通到哪一步？ | **到 ready，或给出精确阻断原因**；不能要求改源码/YAML | “能打开”不等于“能用”；失败必须有下一步 |
| Q5 | 谁装 harness、谁登录？ | **用户/IT**；OpenFilm 只探测、打开官方入口、调用 harness 自己的登录 | 账号、许可证、第三方安装生命周期不属于 OpenFilm |
| Q6 | 谁配 provider/模型？ | **OpenFilm 优先自动应用内置 provider 目录**；缺 key 才问 | 公司网关/内置服务不应让用户手改 `cordis.patch.yml` |
| Q7 | 失败时看到什么？ | **分阶段状态 + 原因 + 证据位置 + 下一步**；不允许只有成功/失败 | 二元状态会让非专业用户直接放弃 |

**推荐组合：**

| 场景 | 组合 |
| --- | --- |
| 普通用户 | Q1 只装 OpenFilm；Q2 首次启动；Q3 多 harness；Q4 打到 ready；Q5 用户；Q6 OpenFilm 自动 + 必要时问 key；Q7 就地引导 |
| 企业/受控 | Q1 只装 OpenFilm；Q2 `preflight.ps1` 先检查；Q3 多 harness；Q4 到 ready；Q5 IT 预装 + 用户登录；Q6 内置 provider 目录/预置 key；Q7 可导出诊断 |
| 完全不装 harness | Q1 只装 OpenFilm；Q2 首次启动显示“未就绪”；Q3 无；Q4 允许手动剪辑；Q5 —；Q6 —；Q7 聊天入口给安装入口 |

所以“先装 OpenFilm”和“先检查 harness”不是互斥答案：它们答的是不同问题。普通用户先装应用，首次启动做检查；企业把检查提前到部署脚本。

如果 IT 要求“harness 必须先就绪”，在调用安装器之前跑：

```powershell
.\setup\preflight.ps1 -RequireHarness -RequireOpenFilm:$false
if ($LASTEXITCODE -ne 0) { throw "harness 未就绪，停止部署" }
.\OpenFilm-Setup-0.4.0-custom.1-x64.exe /S
```

### 4.3 首次运行（OpenFilm 内）

首次运行不是多步教程，而是一个“准备状态”面板：能自动就自动，不能自动就显示精确状态和下一步。

```text
启动
  → 读 setup 状态（已完成后不再自动展开）
  → 并发探测多个 harness
       ├─ DSH NEXT / dsh
       ├─ Claude Code
       ├─ Codex
       └─ 其他已支持 Agent
  → 每个 harness 一条独立状态（不是全局一个成功/失败）
  → 已连接且 provider 可用 → ready
  → 匹配到内置 provider → 自动应用 → 测试
  → 缺 key / 缺登录 → 就地输入/登录
  → 失败 → 显示阶段、原因、证据位置、下一步
  → 允许“稍后”，进入工作台；聊天入口保留 CTA
```

首次运行面板的契约：

- 每个 harness 独立状态；一个失败不影响另一个。
- 自动应用内置 provider；不要求用户先懂 provider。
- 只在缺 key/登录时打断用户。
- 错误不是“连接失败”，而是 `stage + cause + evidence + next action`。
- “打开配置文件夹 / 复制诊断 / 重新检测 / 换一个 harness”至少有一个可用。
- 可跳过；导入/手动剪辑不阻塞。
- 不做长教程；解释放在具体控件旁边（tooltip / inline note）。

## 5. 状态机

每个 harness 的连接都不是布尔值。UI 至少要有这些状态；一个全局“连接成功/失败”会让用户不知道卡在哪一步。

| 状态 | 含义 | 典型判定 | 用户看到 / 下一步 |
| --- | --- | --- | --- |
| `absent` | 没找到程序 | 探测不到任何可执行文件 | 安装入口 / 手动选择 / 换一个 harness |
| `found` | 找到程序，未验证 | 文件存在 | 正在验证；可看路径 |
| `cli-broken` | 找到但跑不起来 | `--version` 失败、退出码非 0、stderr | 路径 + stderr 摘要 + 重装/修复/手动选择 |
| `needs-login` | CLI 可用，未登录 | harness 自己的 status/login 探测 | 登录按钮 / 切换账号 |
| `profile-missing` | 配置层缺失 | profile 文件/目录不存在 | 初始化 / 打开配置 / 换 profile |
| `provider-missing` | 没有可用 provider | provider map 为空 | 应用内置 provider / 添加 provider |
| `key-missing` | provider 在，key 缺 | `apiKeyEnv` 无 env/凭据 | 输入 key / 使用 harness 自己的登录 |
| `model-invalid` | 默认模型不存在 | provider/model 不在可用列表 | 选模型 / 修复默认模型 |
| `testing` | 正在测试 | 探测/请求进行中 | 进度、取消、超时 |
| `ready` | 能启动会话 | 握手/最小请求通过 | 开始聊天 / 设为默认 |
| `failed` | 启动或测试失败 | 非上述的明确错误 | 阶段 + 原因 + 证据位置 + 重试/换 harness |

状态转换（通用）：

```text
absent ──安装/手动指定──▶ found
found ──版本成功──▶ needs-login / profile-missing / provider-missing / ready
found ──版本失败──▶ cli-broken
needs-login ──登录完成──▶ profile-missing / provider-missing / ready
profile-missing ──初始化/选择 profile──▶ provider-missing / ready
provider-missing ──应用内置 provider / 添加──▶ key-missing / model-invalid / testing
key-missing ──输入/使用凭据──▶ model-invalid / testing
model-invalid ──选模型──▶ testing
testing ──通过──▶ ready
testing ──失败──▶ failed
任意状态 ──文件被删/升级/凭据失效──▶ 回到对应状态
```

DSH 的判定映射：

| 状态 | DSH 判定 |
| --- | --- |
| `absent` | `detectAgentInstallation('deepseek')` 返回 `installed: false` |
| `cli-broken` | `dsh --version` 失败 |
| `profile-missing` | `~/.dsh/profiles/acp` 缺失或不可读 |
| `provider-missing` | `llm-pi-ai.config.providers` 为空 |
| `key-missing` | provider 的 `apiKeyEnv` 在环境和 DSH 凭据里都没有 |
| `model-invalid` | `agent-default-model` / `acp` 指向不存在的 provider/model |
| `ready` | `dsh --profile acp --dump-config` + 一次最小 ACP 握手通过 |

注意：`key-missing` 不一定意味着“用户没登录”。DSH 可能用环境变量、`.credentials.yaml` 或 provider-native auth；先显示“来源”，再决定是否让用户输入。

实现上不要把这套状态塞进 `agent-roster` 的 `installed` 布尔值；建议新增一个只读的 `setup-status.mjs`，把各探测器的结果聚合成上面的状态，UI 只消费这个聚合结果。

现状补充：`local-agents-ipc.mjs` 的 `lastAgent` 只在内存里，重启后 Studio 会回退到“第一个 ready 的 Agent”（`main.mjs` 的 `answerStudio`）。如果要做“默认 Agent 偏好”，需要持久化（建议放 `setup.json` 或 `agents.json` 的新字段），不能依赖 `lastAgent`。

## 6. 以 DSH 为例的探测规则

按现有实现，探测顺序是：

1. 用户手动选择过的程序（`chosenProgram`）。
2. PATH 上的 `dsh` / `dsh.cmd`。
3. `%APPDATA%\npm\dsh.cmd` 等 npm 全局目录。
4. Windows 卸载注册表里的 `DeepSeek Harness` / `DSH NEXT`。
5. `%LOCALAPPDATA%\Programs\DSH NEXT`。
6. 如果只找到 DSH NEXT 的桌面程序：用 `dshNextShim()` 生成 `%TEMP%\openfilm-dsh-next\<hash>\dsh.cmd`，再验证。

验证不是“文件存在”就算通过，至少要做：

```powershell
dsh --version
dsh --profile acp --dump-config   # 只读，验证 profile 能组合
```

`--dump-config` 不启动应用、不调用模型，适合在首次运行检查里做“配置是否可用”的检查。真正的 ACP 握手可以放在用户点“开始使用”时做，避免首次启动太慢。

注意：

- PATH 上已经有 `dsh` 时，优先用它，不强行用 DSH NEXT 的 shim。
- DSH NEXT 升级后目录结构可能变化；`dshNextShimAt()` 的 `DSH_NEXT_SCRIPT` 要作为升级冒烟项。
- 用户名/路径含空格、中文、`&` 的情况要测；shim 已经用 `cmd.exe /d /s /c` 和 `windowsVerbatimArguments` 处理。

### 6.1 多 harness 连接模型

现有 `apps/desktop/src/agents.mjs` 的 `AGENTS` 表已经覆盖 Codex、Claude Code、Copilot、Cursor、OpenCode、CodeBuddy、Qwen、Kimi、MiniMax、DeepSeek、Antigravity。交付包不按 harness 分包，而是把 adapter 都带在同一个包里。

| 能力 | DSH | Claude / Codex / Cursor 等 | OpenFilm / BYOK |
| --- | --- | --- | --- |
| 探测 | 有（`detectAgentInstallation`） | 有 | 内置 |
| 登录 | DSH 自己/API key | harness 自己的 login/status | OpenFilm 账号/自有 key |
| provider 配置 | 可由 OpenFilm 读写（`--dump-config` + `--patch`） | 先只显示状态和打开入口；各 harness 配置格式不同 | OpenFilm 自己的模型配置 |
| 失败恢复 | 分阶段状态 + 诊断 | 登录/安装入口 + 诊断 | 模型/密钥探测 |
| 默认路由 | 可设为默认 | 可设为默认 | 可设为默认 |

连接规则：

- **允许同时连接多个。** “默认 Agent”只决定聊天/剪片先找谁，不是互斥开关。
- **每个 harness 独立状态。** 一个 `cli-broken` 不影响另一个 `ready`。
- **默认偏好持久化。** 不能只依赖 `local-agents-ipc.mjs` 的内存 `lastAgent`。
- **会话级可切换。** 用户可以在一次对话里换 Agent；默认值只是初始值。
- **provider 配置是 adapter 能力。** 没有该能力的 harness，UI 明确写“由它自己管理”，并给打开登录/配置的入口，不假装 OpenFilm 能改。
- **新增 harness 只加 adapter。** 不 fork 安装包、不为每个 harness 单独发版。

**建议的交付边界（待审）：**

| 层级 | harness | 能力 | 交付 |
| --- | --- | --- | --- |
| 深连 | DSH / DSH NEXT | 探测、shim、provider 读写、默认模型、密钥、probe、ready | P0 |
| 浅连 | Claude Code、Codex、Cursor、Copilot、OpenCode、Qwen、Kimi 等现有 `AGENTS` | 探测、版本、登录/状态、启动会话、默认路由 | P0 |
| provider 可编辑 | Claude Code / Codex | 仅在 CLI 有稳定配置接口时做读写 | P1，先验证 |
| 不承诺 | 任何第三方 harness | 安装、升级、卸载、改安装目录 | 永久边界；只打开官方入口 |

“浅连”不是降级：它已经能满足“多个 harness 可同时连接、一个默认路由”。provider 编辑是额外能力，不应当成为连接的前提。

## 7. 用户可见的流程（文案骨架）

### 7.1 首次运行 / 聊天空状态

```text
开始聊天前，先连接一个 Agent

[DSH NEXT]        未找到              [安装] [手动选择]
[Claude Code]     未登录              [登录]
[Codex]           已连接 · 默认        [取消默认] [诊断]
[OpenFilm 自有]   已连接              [设为默认]

连接多个也可以；默认只决定先找谁。
导入素材和手动剪辑不受影响。                    [稍后]
```

按钮行为：

- 每一行独立状态；一个失败不影响其他行。
- `安装`/`登录` 打开 harness 自己的入口；OpenFilm 不静默装第三方。
- `手动选择` 打开文件选择器；选中后仍要验证。
- `诊断` 展开该 harness 的路径、版本、错误、配置文件位置。
- `稍后` 进入工作台；聊天输入框上方保留“连接 Agent”的 CTA。

### 7.2 找到了但不可用

```text
找到了 DSH NEXT，但它的 dsh 还不能用

路径：C:\Users\...\DSH NEXT.exe
版本：未能读取
原因：<stderr 摘要>

[重新检测]  [打开诊断]  [手动选择 dsh.cmd]
```

不要只显示“安装失败”；把路径、版本、stderr 摘要和下一步都给出来。

### 7.3 可用但没有 provider / key

```text
DeepSeek Harness 已就绪，但模型服务还没打通

服务: 公司肥鱼 (fatfish-co)
状态: key-missing
地址: https://ark.cn-beijing.volces.com/api/v3
密钥来源: 未找到 FATFISH_CO_API_KEY
配置: C:\Users\...\.dsh\profiles\acp\cordis.patch.yml

[输入密钥]  [使用 DSH 登录]  [测试连接]
[打开配置文件夹]  [复制诊断]  [换一个 provider]

还不行？[使用内置 provider]  [换一个 harness]  [稍后]
```

要求：

- 不要只说“连接失败”；显示 `stage`（探测/CLI/登录/profile/provider/key/model/测试）。
- 显示“去哪里找”：配置文件路径、打开文件夹、复制诊断。
- 每个错误至少有 **一个能继续的按钮**，不能是死胡同。
- 能自动应用内置 provider 时，不要先让用户看 provider 表单。

## 8. 自动化边界

| 动作 | 能否自动 | 说明 |
| --- | --- | --- |
| 探测多个 harness | 能 | 复用 `AGENTS` / `detectAgentInstallation`，每个 harness 独立状态 |
| 生成 DSH NEXT shim | 能 | 现有 `dshNextShim`；写在 `%TEMP%` |
| 验证 `dsh --version` / `--dump-config` | 能 | 只读，不调模型 |
| 应用内置 provider | 能 | 按 adapter/catalog 匹配；DSH 写 OpenFilm overlay |
| 测试 provider/模型 | 能 | 最小请求；失败显示 HTTP/原因 |
| 安装 DSH NEXT / 其他 harness | 不能默认自动 | 第三方许可/签名；只打开官方页面或由 IT 预装 |
| 登录 harness 账号 | 不能 | 调用 harness 自己的 login，或用户在它的应用里完成 |
| 配置 provider/模型 | 能（有 adapter 的 harness） | DSH 已支持；其他先显示状态/打开入口 |
| 输入 API key | 用户输入 | 存储与注入由 OpenFilm 负责 |
| 连接多个 / 选默认 Agent | 能 + 用户选择 | 多个可同时 ready；默认偏好持久化 |
| 手动剪辑/导入 | 不需要 harness | 不应被阻塞 |
| 启动 Agent 会话 | 需要 ready | 失败时回到诊断，不静默重试 |

## 9. `setup/preflight.ps1` 契约

只读检查，不写注册表、不改 PATH、不安装任何东西。

范围：目前只对 DSH / DSH NEXT 做深检（CLI + ACP profile + provider）。其他 harness 的连接/状态由应用内 Agents 列表负责；企业脚本可以把它当作“至少有一个 DSH 可用”的门禁，但不能据此判断所有 harness 都不可用。

```powershell
.\setup\preflight.ps1                 # 人类可读
.\setup\preflight.ps1 -Json           # 机器可读
.\setup\preflight.ps1 -RequireHarness # harness 不 ready 时退出码非 0
.\setup\preflight.ps1 -RequireOpenFilm
```

退出码：

| 码 | 含义 |
| --- | --- |
| 0 | 检查通过（按传入的 Require 条件） |
| 2 | 未找到 harness |
| 3 | 找到 harness，但 CLI 不能运行 |
| 4 | profile / provider / 默认模型不完整 |
| 5 | 未安装 OpenFilm（仅 `-RequireOpenFilm`） |
| 6 | 不支持的 OS / PowerShell 版本 |

输出至少包含：

```json
{
  "ok": true,
  "os": "Windows",
  "harness": {
    "id": "deepseek",
    "found": true,
    "source": "path",
    "cli": "C:\\Users\\...\\dsh.cmd",
    "version": "0.2.1-rc.3",
    "profile": "acp",
    "profilePath": "C:\\Users\\...\\.dsh\\profiles\\acp\\cordis.patch.yml",
    "providers": 1,
    "defaultModel": { "provider": "fatfish-co", "model": "deepseek-v4-1-flash-261017" }
  },
  "openfilm": { "installed": false, "path": null },
  "warnings": []
}
```

不要在输出里包含任何密钥值；只报告 `apiKeyEnv` 名称是否存在。

## 10. 失败处理

| 失败 | 用户看到 | 下一步 |
| --- | --- | --- |
| 没装 DSH NEXT | 未检测到 | 官方下载 / 手动选择 / 稍后 |
| 装了但 PATH 没有 `dsh` | 已找到 DSH NEXT | 自动 shim；失败则手动选 `DSH NEXT.exe` |
| shim 生成失败 | 路径 + 错误 | 检查 `%TEMP%` 权限；手动指定 `dsh.cmd` |
| `dsh --version` 失败 | stderr 摘要 | 重新安装/修复 DSH NEXT；打开诊断 |
| ACP profile 缺失 | profile 路径 | 打开 DSH NEXT 完成一次初始化；重新检测 |
| provider 为空 | 配置文件路径 | 进入 provider 配置 |
| 密钥缺失 | `apiKeyEnv` 名称 | 输入密钥；或提示在 DSH 中登录 |
| 模型余额不足 | 模型名 + 错误 | 换模型/充值；不重复重试 |

## 11. 验收

- [ ] 干净 Windows 用户，未装任何 harness：OpenFilm 能安装、能启动、能导入素材；聊天入口显示“连接 Agent”，不是空白或死胡同。
- [ ] 只装 DSH NEXT、PATH 无 `dsh`：首次运行能自动生成 shim，`dsh --version` 通过。
- [ ] 装 DSH NEXT 且 PATH 有 `dsh`：优先 PATH，不生成多余 shim。
- [ ] 有 `dsh` 但 ACP profile 无 provider：provider 行显示 `provider-missing`，并给出“应用内置 provider”入口；不进入聊天。
- [ ] 内置 provider 匹配成功且 key 已存在：无需手改 YAML/源码，首次运行直接到 `ready`。
- [ ] 内置 provider 匹配成功但 key 缺失：只打断一次输入 key，保存后测试通过。
- [ ] 配置 provider + 默认模型 + 密钥后：ACP 会话能启动，第一条消息能返回。
- [ ] 同时装 DSH + Claude Code：两者都能连接，默认 Agent 可切换，重启后保持。
- [ ] 一个 harness 失败、另一个 ready：失败行显示原因/证据/下一步，ready 行仍可聊天。
- [ ] 把 `dsh.exe` 改名或删掉：状态从 `ready` 回到 `cli-broken`/`absent`，不是静默失败。
- [ ] 卸载 DSH NEXT：状态回到 `absent`，OpenFilm 不崩溃、不残留错误。
- [ ] 首次运行没有出现必须逐页阅读的长教程；所有解释都在控件旁边或可展开的诊断里。
- [ ] 企业脚本：`preflight.ps1 -RequireHarness` 在未装 harness 时退出 2；装好后退出 0。

## 12. 开放问题

1. DSH NEXT 是否提供稳定的命令行/HTTP 配置入口？如果有，优先用它而不是 `--patch`/YAML。
2. `--patch` 的 overlay 在 DSH 升级后是否保持兼容？需要锁 DSH 版本范围或做冒烟。
3. 多 harness 的“默认 Agent”存储位置：`agents.json` 还是独立 `setup.json`？
4. 是否需要在首次运行里做一次真实的 ACP 握手？会拖慢启动，建议放到“开始使用”。
5. 企业离线包是否允许携带 DSH NEXT 安装器？取决于许可，单独立项。
6. 多 harness 的“第一等”范围：DSH + Claude Code + Codex 先做，还是所有 `AGENTS` 都做？provider 配置能力不可能一次覆盖全部。
7. 内置 provider 目录放在哪里：应用资源、`product.json` 同级，还是独立签名文件？需要能更新而不发版吗？
8. harness 之间 provider/key 是否共享？例如公司肥鱼的 key 给 DSH 和 BYOK 用，如何避免重复输入和泄露？
9. 默认路由的粒度：全局、工作区、还是每个会话？现有 `lastAgent` 只有内存，持久化 schema 要一次定好。
10. 没有 provider 配置能力的 harness（Claude/Codex 等）如何呈现“由它自己管理”，才不会让用户以为 OpenFilm 坏了？