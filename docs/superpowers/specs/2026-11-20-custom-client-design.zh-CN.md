---
id: SPEC-000
type: spec
status: 草案
date: 2026-11-20
related: [R-001, R-002, R-003, R-004, R-005, R-006, R-007, R-008, R-009, R-010, R-011, R-012, R-013, R-014, R-015, R-016, R-017, R-018, R-101, R-401, R-402, R-403, R-501, R-502, R-503, R-504, R-505, R-506, R-507, R-508, R-509, R-510, R-511, R-512, R-513, R-514, R-515, R-516, R-517, R-518, R-519, R-520, R-521, R-522, R-523, R-525, R-531, R-532, R-533, R-534, R-535, R-536]
---

# 定制客户端设计文档（OpenFilm 二开）

> 状态：草案 v0.1  
> 基线：OpenFilm 0.4.0，commit `715c3a6`  
> 最后更新：2026-11-20  
> 适用范围：从上游 OpenFilm 派生、针对特定场景定制并重新打包的客户端

## 0. 怎么用这份文档

- 第 2、4 节是当前事实：基线、运行身份、DSH NEXT 补丁。
- 第 3 节是仓库与交付规则：分支怎么开、什么算交付件。
- 第 5、6、7 节是改动地图：要改某类东西，先查表找到入口。
- 第 8 节是需求登记区：后续需求按模板追加 `R-xxx`，不要改历史条目。
- 第 10 节是决策记录：已经定下的取舍写在这里，避免反复讨论。
- 后续设计（安装流程、LLM/harness provider、媒体 provider/模型路由、素材感知、新手引导）在 `docs/superpowers/specs/`，先看 `docs/superpowers/README.zh-CN.md`。
- 约定：文档只增不减；被推翻的条目保留，并在 ADR 里写明原因。

## 1. 背景与目标

### 1.1 起点

上游 OpenFilm 0.4.0：Electron 桌面端 + Studio + 多 Agent 聊天。  
第一个定制点是让桌面端识别本机安装的 DSH NEXT，并使用它自带的 `dsh`，不需要用户另装 CLI。

### 1.2 目标

1. 在保持上游可合并的前提下，做品牌、Agent、UI、工作流和分发上的定制。
2. 每次交付都是可安装的 release 包，而不是源码或散装文件。
3. 每个定制点都能定位到文件、测试和打包影响。
4. 上游升级时，能以可预期的方式合并和重新验证。

### 1.3 非目标

- 不重写 Studio、渲染管线或 OpenFilm 文件格式。
- 不改变 `openfilm` CLI 的对外契约（除非单独立项）。
- 本阶段不建设自动更新服务端（需求登记里明确后再做）。

## 2. 基线与运行身份

### 2.1 仓库组成

| 路径 | 作用 |
| --- | --- |
| `apps/desktop/` | Electron 主进程、聊天、Agent 探测与启动、打包脚本 |
| `packages/openfilm/` | `openfilm` 包：Studio、CLI、技能、产品文件 |
| `packages/shared/` | 桌面端与页面共享的代码 |
| `skills/` | 内置技能 |
| `scripts/` | 仓库级脚本（审计、打包检查等） |
| `.changeset/` | 版本与变更说明 |

- Node `>=22.18`，pnpm `9.15.9`（`packageManager`）。
- 开发运行：`pnpm dev:desktop`（`apps/desktop/scripts/start.mjs`）。
- 构建：`pnpm build`；桌面发布：`node apps/desktop/scripts/release.mjs`。

### 2.2 运行身份（flavor）

| flavor | 触发 | 产品名 | 数据目录 | Studio 端口 |
| --- | --- | --- | --- | --- |
| release | 打包后的应用 | `OpenFilm` | `%APPDATA%\OpenFilm` | 4747 |
| preview | `release --preview` | `OpenFilm Preview` | `%APPDATA%\OpenFilm Preview` | 4777 |
| dev | `pnpm dev:desktop` | `OpenFilm Dev` | `%APPDATA%\OpenFilm Dev` | 4757 |
| dev lane | `start --lane <name>` | `OpenFilm Dev <name>` | `%APPDATA%\OpenFilm Dev <name>` | 4800–4995 |
| bench | `node bench/run.mjs` | `OpenFilm Bench` | `OPENFILM_BENCH_DIR\data` | 4767 |

实现：`apps/desktop/src/flavor.mjs`；`main.mjs` 用 `PRODUCT_NAME` 设置 `app.setName` 和 `userData`。

## 3. 仓库结构、分支与交付

### 3.1 目录结构

```text
openfilm/
├─ apps/
│  └─ desktop/
│     ├─ src/                   主进程、Agent、聊天、更新
│     ├─ shell/                 窗口页面
│     ├─ scripts/
│     │  ├─ start.mjs           开发运行
│     │  └─ release.mjs         打包
│     ├─ build/                 图标等打包资源
│     └─ resources/             随包分发的 provider catalog（不含密钥）
├─ packages/
│  ├─ openfilm/                 Studio、CLI、技能、product.json
│  └─ shared/                   共享代码
├─ skills/                      内置技能
├─ patches/                     定制补丁队列
│  ├─ README.md
│  └─ 0001-dsh-next-agent.patch
├─ setup/                       安装前后检查（preflight）
│  ├─ README.md
│  └─ preflight.ps1
├─ docs/
│  ├─ openfilm-custom-client.zh-CN.md   本文档
│  ├─ dsh-next.md                       本次补丁说明
│  ├─ design/                           后续设计文档
│  │  ├─ README.md
│  │  ├─ REQUIREMENT-TEMPLATE.md
│  │  ├─ install-flow.zh-CN.md
│  │  ├─ harness-providers.zh-CN.md
│  │  ├─ media-providers.zh-CN.md
│  │  ├─ media-provider-contract.zh-CN.md
│  │  ├─ media.catalog.example.json
│  │  ├─ clip-perception.zh-CN.md
│  │  └─ novice-onboarding.zh-CN.md
│  └─ releases/
│     ├─ TEMPLATE.md
│     └─ <version>.md                   每次交付的清单
├─ .github/workflows/
│  ├─ custom-release.yml        定制交付流水线
│  └─ ...                       上游工作流
├─ .changeset/                  版本变更说明
└─ package.json / pnpm-lock.yaml
```

约定：

- `patches/` 只放已固化的补丁，不放临时文件。
- `setup/` 只放只读检查/安装辅助脚本，不放业务代码。
- `docs/superpowers/specs/` 放前置设计；总设计仍是入口，新设计从 `docs/superpowers/README.zh-CN.md` 索引。
- 交付产物不提交：`apps/desktop/.release/` 已在 `.gitignore` 中。
- 每次交付的说明和校验值提交在 `docs/ops/releases/<version>.md`。

### 3.2 分支模型

| 分支 | 从哪来 | 合并到哪 | 规则 |
| --- | --- | --- | --- |
| `upstream/main` | 上游仓库 | — | 只 fetch，不 push |
| `custom/main` | `upstream/main` | — | 保护分支，只接受 PR |
| `feat/R-xxx-<name>` | `custom/main` | `custom/main` | 一个需求一个分支 |
| `fix/R-xxx-<name>` | `custom/main` | `custom/main` | 一个缺陷一个分支 |
| `release/<version>` | `custom/main` | tag | 交付冻结，只接受 hotfix cherry-pick |
| tag `v<version>` | `release/<version>` | — | CI 由此构建交付件 |

流程：

```text
feat/R-101-private-gateway
        │ PR
        ▼
custom/main ──► release/0.4.0-custom.1 ──► tag v0.4.0-custom.1
   ▲                                              │
   └──────────── 合并回 custom/main ◄─────────────┘
```

### 3.3 提交与合并规则

每个 PR 必须：

- 关联一个 `R-xxx` 需求或缺陷编号。
- 带 changeset（`pnpm changeset`）。
- 有对应测试；没有测试的改动在 PR 里说明原因。
- 更新本文档第 8 节的需求状态。
- 如果影响打包，更新 `docs/ops/releases/<version>.md` 草稿。

不直接 push `custom/main`。发布分支只接受 hotfix，其他改动回 `custom/main` 再进下一个版本。

### 3.4 版本与 tag

- 版本格式：`<upstream-base>-custom.<n>`，例如 `0.4.0-custom.1`。
- 定制功能积累较多、或跨上游版本时，可以升到 `0.5.0-custom.1`。
- tag 为 `v<version>`，例如 `v0.4.0-custom.1`。
- 不复用版本号；每次交付 `n + 1`。
- `apps/desktop/package.json`、tag、`docs/ops/releases/<version>.md` 三者必须一致。

### 3.5 交付件定义

> 规则：可交付的东西只有一种——从 tag 构建出来、带版本号、可安装的 release 包。  
> Windows 为 NSIS Setup `.exe`；macOS（如果做）为 `.dmg` + `.zip`。  
> 源码目录、`dist/`、`app.asar`、单个 JS 文件都不算交付件。

每份交付是一个 **release bundle**（目录或 zip），至少包含：

- 安装包：`<Product>-Setup-<version>-<arch>.exe`（NSIS，per-user，无需管理员）
- `SHA256SUMS.txt`
- `release.json`：版本、commit、构建时间、补丁列表、安装包 SHA-256、内置 provider catalog 版本
- `setup/README.md` + `setup/preflight.ps1`：只读环境检查
- `docs/ops/releases/<version>.md`（清单、验证记录、已知问题）
- 可选：`latest*.yml`（启用更新时）

源码目录、`dist/`、`app.asar`、单个 JS 文件、散装脚本都不算交付件。

### 3.6 发布流程

1. 需求合并进 `custom/main`。
2. 从 `custom/main` 切 `release/<version>`。
3. 改版本号、写 changeset、填 `docs/ops/releases/<version>.md`。
4. 跑 `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm test`。
5. 打 tag `v<version>`，触发 `custom-release.yml`。
6. 下载 draft release 的安装包，在干净的 Windows 用户上验收。
7. 通过后发布；失败则修 hotfix，升 `n`，重新打 tag。
8. 把版本号变更合并回 `custom/main`。

### 3.7 发布清单

- [ ] 版本号、tag、manifest 一致
- [ ] 锁文件未变，或变更已说明
- [ ] `pnpm typecheck` 通过
- [ ] `pnpm test` 通过
- [ ] `custom-release.yml` 成功
- [ ] 安装包在干净 Windows 用户上安装成功
- [ ] 首次启动、Agent 列表、DSH NEXT 场景通过
- [ ] 卸载行为符合预期
- [ ] 数据目录、协议、端口与旧版本不冲突
- [ ] SHA-256 已记录
- [ ] `setup/preflight.ps1` 在干净Windows用户上通过（或明确记录 harness 缺失）
- [ ] release bundle 含安装包、SHA256SUMS、`release.json`、setup、release notes
- [ ] 发布说明已填写

## 4. 本次补丁：DSH NEXT 支持

### 4.1 改动清单

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `apps/desktop/src/agent-installation.mjs` | 修改 | 识别 `DSH NEXT`；生成 `dsh.cmd` shim；检测与手动选择时回退 |
| `apps/desktop/src/agent-installation.test.mjs` | 修改 | 新增 DSH NEXT 用例 |
| `.changeset/dsh-next-agent.md` | 新增 | `@openfilm/desktop` patch |
| `docs/superpowers/research/2026-11-20-dsh-next-agent-change.zh-CN.md` | 新增 | 本次改动的说明 |

代码改动：2 个文件，+74 / -9（不含文档）。  
已固化补丁：`patches/0001-dsh-next-agent.patch`，基线 `715c3a6`，SHA-256 见 `patches/README.md`。  
当前工作区已包含同一改动；提交前不要重复应用补丁。

### 4.2 运行时链路

```text
detectAgentInstallation('deepseek')
  ├─ PATH / 安装目录 / 注册表 找到 dsh      → source: 'path' / 'app'
  └─ 都没有
       └─ dshNextShim(home)
            ├─ windowsAppDirs('deepseek')   （开始菜单 / 卸载注册表）
            ├─ %LOCALAPPDATA%\Programs\DSH NEXT
            ├─ dshNextShimAt(root)
            │    ├─ 要求 <root>\DSH NEXT.exe
            │    ├─ 要求 <root>\resources\app.asar
            │    ├─ 写 %TEMP%\openfilm-dsh-next\<sha1(root)>\dsh.cmd
            │    └─ 返回 shim 路径
            └─ cli = shim
agents.mjs starting(cli)
  └─ .cmd → cmd.exe /d /s /c "shim"（windowsVerbatimArguments）
       └─ ELECTRON_RUN_AS_NODE=1 "DSH NEXT.exe" "...\app.asar\node_modules\@deepseek-ai\dsh\lib\bin.js"
```

### 4.3 逐项说明

1. **名称匹配**
   - `WINDOWS_APP_NAMES.deepseek` 与 `WINDOWS_APP_FOLDERS.deepseek` 从只匹配 `DeepSeek Harness` 扩展到 `DSH NEXT`。
   - 覆盖开始菜单名和安装文件夹名。

2. **shim 生成**
   - `DSH_NEXT_SCRIPT` 指向 asar 内的 `@deepseek-ai/dsh/lib/bin.js`。
   - 目录名用 `root` 小写后的 SHA-1 前 12 位，避免路径字符问题，也让同一安装复用同一个 shim。
   - 内容带 CRLF；文件内容未变时不重写。

3. **asar 存在性判断**
   - Electron 会把 `resources\app.asar` 当成归档根，`stat` 看不到“文件”。
   - `presentFile()` 之外增加 `listedIn()`：用 `readdirSync` 找同名条目，不区分大小写。

4. **手动选择**
   - 选择 `DSH NEXT.exe` 时，`chosenProgram()` 先试 shim，再试旧的 `resources\runtime\cli\bin\dsh.cmd`。
   - 候选数组先 `filter(Boolean)`，因为 `dshNextShimAt` 可能返回 `null`。

5. **检测回退**
   - 没有 PATH / 安装目录里的 `dsh` 时，`detectAgentInstallation('deepseek')` 回退到 `dshNextShim()`。
   - 否则界面只能看到“装了 DSH NEXT 但未找到 dsh”。

6. **为什么不会被 `notTheAgent()` 拒绝**
   - `notTheAgent()` 会拒绝 Windows 的窗口程序（`DSH NEXT.exe` 的 PE subsystem 是 2）。
   - shim 是 `.cmd`，不是 `.exe`；`cmdTarget(shim)` 因为目标里有 `.asar` 而返回 `null`（`cmdTarget` 的既有规则），所以启动的是 shim 本身。

### 4.4 关键约束

- shim 必须放在磁盘上：`cmd.exe` 不能从 asar 内部执行脚本。
- asar 内的 `bin.js` 只能由 DSH NEXT 自己的 Electron 以 Node 模式加载；不能用应用自己的 Node 直接跑（ABI / 依赖不保证）。
- `%TEMP%` 被清理后，下次检测会自动重建 shim。
- 该方案依赖 DSH NEXT 的目录结构：`DSH NEXT.exe` + `resources/app.asar` + 固定脚本路径。升级后结构变化要重新验证。

### 4.5 验证

- `node --test apps/desktop/src/agent-installation.test.mjs` → 45 pass。
- 干净 worktree 上 `git apply --check` 通过，应用后同样 45 pass。
- 本机真实安装 `%LOCALAPPDATA%\Programs\DSH NEXT`：
  - `dshNextShim()` 返回 `%TEMP%\openfilm-dsh-next\...\dsh.cmd`
  - `cmdTarget(shim) === null`
  - shim 执行 `dsh --version` → `0.2.1-rc.3`

### 4.6 已知限制

- 仅 Windows（`win` 判定）。
- 只识别 `DSH NEXT` / `DeepSeek Harness` 两个名字。
- 如果机器上已有 PATH 里的 `dsh`，优先用 PATH，不会强制用 DSH NEXT 的副本。
- DSH NEXT 自带副本的版本随 DSH NEXT 升级，用户不能在 OpenFilm 内单独升级。

## 5. 架构与扩展点

### 5.1 分层

```text
UI / 状态
  agent-roster.mjs  agent-catalogs.mjs  local-agents-ipc.mjs
        │
启动
  agents.mjs  starting()  resolveAgentCli()  checkAgentProgram()
        │
探测
  agent-installation.mjs  detectAgentInstallation()  chosenProgram()  notTheAgent()
  windows-apps.mjs        installedWindowsApps()
        │
定义
  agent-definitions.mjs   AGENT_DEFINITIONS / OWN_AGENT_IDS
        │
身份 / 打包 / 更新
  flavor.mjs  main.mjs  scripts/release.mjs  update-*.mjs  product.json
```

### 5.2 修改入口

| 要改什么 | 文件 | 说明 |
| --- | --- | --- |
| 增加 / 改名 Agent | `agent-definitions.mjs` | id、显示名、安装页 |
| 增加 Agent 的探测规则 | `agent-installation.mjs` 的 `AGENT_PROGRAMS`、`WINDOWS_APP_NAMES`、`WINDOWS_APP_FOLDERS` | 名称、安装目录、Windows 注册表名 |
| 增加 Agent 的启动参数 / 环境 | `agents.mjs` 的 `AGENTS` | adapter、args、env、登录 / 登出 |
| 改界面里的 Agent 列表 | `agent-roster.mjs`、`agent-catalogs.mjs` | 状态、模型、账号 |
| 改品牌 / 数据目录 / 端口 | `flavor.mjs`、`main.mjs` | 产品名、bundle id、Studio 端口、userData |
| 改安装包 | `scripts/release.mjs` | appId、NSIS、图标、产物名、asar、fuses |
| 改更新 | `product.json` / `product.official.json`、`update-*.mjs` | feed、渠道 |
| 内置新 CLI / 二进制 | `scripts/release.mjs` 的 `asarUnpack` / `extraResources` | 打进 asar 外，或随 resources 分发 |

### 5.3 新增一个 Agent 的最小步骤

1. `agent-definitions.mjs` 加 id、name、install。
2. `agent-installation.mjs` 的 `AGENT_PROGRAMS` 加 `names`、`dirs`；Windows 加 `WINDOWS_APP_NAMES` / `WINDOWS_APP_FOLDERS`。
3. 如需要版本比较，加 `xxxVersion()` 并在 `detectAgentInstallation` 里接上。
4. `agents.mjs` 的 `AGENTS` 加 adapter、args、env、login / logout。
5. 补测试：探测、拒绝 GUI 程序、版本、手动选择。
6. 如果内置二进制，改 `release.mjs` 的 `asarUnpack` / `extraResources`，并重新打包验证。
7. provider 配置不是自动能力：如果这个 harness 有可读写的 provider，再实现 adapter 的 `providers`；否则只做状态/登录/打开配置入口，不要显示假表单。

### 5.4 “应用内嵌 CLI”的通用模式

本次 `dshNextShimAt` 是第一个实例。出现第二个同类需求时，建议抽成注册表：

```js
const EMBEDDED_CLIS = {
  deepseek: {
    pattern: /^(?:DSH NEXT|DeepSeek Harness)(?:\s|$)/i,
    exe: 'DSH NEXT.exe',
    script: ['resources', 'app.asar', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  },
};
```

`embeddedShimAt(root, spec)` 负责：

- 检查 exe 与归档；
- 生成 `%TEMP%\openfilm-<id>-shims\<hash>\<command>.cmd`；
- 内容不变不重写；
- 返回路径或 `null`。

收益：新接入只加数据，不改探测 / 启动逻辑；测试可以参数化。  
约束：不要为一个实例提前抽象；第二个实例出现时再抽。

### 5.5 打包层

`apps/desktop/scripts/release.mjs`：

1. 构建 `shell/` 页面和 Studio 编辑器。
2. 组装 stage：`src/`、`shell/dist/`、`package.json`、生产依赖；`npm pack` 打 `openfilm` 包。
3. 下载 ffmpeg 和 Playwright Chromium 到 `runtime/`。
4. electron-builder：
   - `asar: true`
   - `asarUnpack`: `node_modules/openfilm/**`、`node_modules/@agentclientprotocol/**`、`node_modules/playwright-core/**`
   - `extraResources`: `runtime`
   - fuses：`runAsNode: true`、`enableEmbeddedAsarIntegrityValidation: true`、`onlyLoadAppFromAsar: true` 等
   - Windows：`nsis`，`perMachine: false`，可改安装目录

输出：`.release/<arch>/out`（Windows 为 `.release/win-<arch>/out`）。

### 5.6 身份与数据层

- `flavor.mjs` 定义产品名、bundle id、Studio 端口、Studio home、共享 library。
- `main.mjs` 在启动时 `app.setName(PRODUCT_NAME)`、设置 `userData`。
- 定制客户端改品牌时，这几处必须一起改，否则新旧应用会共享数据目录或端口。
- `openfilm://` 协议在 `deep-links.mjs` / `release.mjs` 注册；换协议名要同步。

### 5.7 更新层

- `product.json` 的 `desktop.updates` 为空 → 构建出的应用不检查更新。
- `product.official.json` 指向官方 feed。
- `update-channel.mjs` 支持 `stable` / `beta`，feed 文件为 `latest*.yml` / `beta*.yml`。
- 定制客户端必须决定：自带更新源、内网更新源，或完全关闭更新。

## 6. 定制维度总览

| 维度 | 典型内容 | 入口 | 需要重新打包 |
| --- | --- | --- | --- |
| 品牌 | 名称、图标、版权、安装包名 | `flavor.mjs`、`release.mjs`、`build/icon.*` | 是 |
| 身份 | bundle id、appId、userData、Studio 端口、协议 | `flavor.mjs`、`release.mjs`、`deep-links.mjs` | 是 |
| Agent | 新 agent、内置 CLI、私有网关 | `agent-definitions.mjs`、`agent-installation.mjs`、`agents.mjs` | 是 |
| 模型 | 默认模型、模型白名单、BYOK | `agent-catalogs.mjs`、`agent-roster.mjs`、`agents.mjs` | 是 |
| UI | 菜单、欢迎页、i18n、窗口 | `menu.mjs`、`shell/`、`i18n/` | 是 |
| 工作流 | 默认项目、权限、系统提示词、技能 | `packages/openfilm/`、`skills/` | 是 |
| 分发 | NSIS、便携版、签名、更新 | `release.mjs`、`product.json` | 是 |
| 安全 | 密钥、遥测、审计 | `environment.mjs`、`agent-*.mjs` | 视情况 |

## 7. 重新打包方案

### 7.1 推荐链路

```text
上游 fork
  └─ custom 分支
       ├─ patches/            本次及后续的独立补丁
       ├─ apps/desktop/...    定制代码
       └─ release.mjs         品牌与打包配置
pnpm install
pnpm test
node apps/desktop/scripts/release.mjs --platform=win
  └─ .release/win-x64/out/<Product>-Setup-x64.exe（交付归档时加版本号）
```

### 7.2 品牌替换清单

- [ ] `flavor.mjs` 的 `FLAVORS.release`（产品名、bundle id、Studio 端口）
- [ ] `release.mjs` 的 `NAME`、`appId`、`productName`、`copyright`、`protocols`
- [ ] `artifactName` 是否带版本号（或交付时重命名）
- [ ] `apps/desktop/build/icon.ico`、`icon.icns`、安装器图标
- [ ] `packages/openfilm/product.json`（更新源）
- [ ] README / 关于页 / 菜单里的产品名
- [ ] 确认不违反 `TRADEMARK.md`：修改版不能叫 OpenFilm，不能用官方 logo

### 7.3 asar / unpack / fuses 约束

- `enableEmbeddedAsarIntegrityValidation: true` + `onlyLoadAppFromAsar: true`：发布版不能手工改 `app.asar`，必须重新打包。
- 需要以文件形式运行的 CLI / 二进制放 `asarUnpack` 或 `extraResources`。
- `runAsNode: true` 是 `ELECTRON_RUN_AS_NODE` 启动内嵌脚本的前提，不要关。
- 新增 unpack 路径后，要同时验证打包产物的路径和 `presentFile()` 的判断。

### 7.4 Windows 构建环境（重要）

上游的 Windows NSIS 包是在 macOS 上构建的（`.github/workflows/desktop.yml` 的 `win-x64` 任务）。  
原因：`scripts/release.mjs` 用 `execFileSync` 调用 `npm` / `pnpm`；Windows 上它们是 `.cmd`，`execFileSync` 不能直接启动（`EINVAL`）。

三种做法：

1. **继续用 macOS runner**：`custom-release.yml` 默认如此，已验证的上游路径。
2. **在 Windows 本机 / runner 构建**：先给 `release.mjs` 加 `runTool()`，通过 `cmd.exe /d /s /c` 启动 `npm` / `pnpm`，再切换 runner。对应需求 `R-401`。
3. **WSL / Linux 构建**：同样需要 `runTool()` 或 `shell: true`。

结论：第一版交付用 macOS runner；如果必须 Windows 本机构建，先做 `R-401`，并用一个最小 release 验证。

### 7.5 Windows 分发与签名

- 当前 NSIS：按用户安装、无需管理员、可改安装目录。
- 未签名 → SmartScreen 首次提示；正式分发建议买代码签名证书。
- 如需便携版，在 `release.mjs` 的 `win` target 里加 `portable`。
- 内网分发可关闭更新（`product.json` 的 `desktop.updates` 留空）。

### 7.6 离线 / 内网

- `release.mjs` 会下载 ffmpeg 和 Chromium，离线环境需要预置 `runtime/` 或改脚本跳过下载。
- `pnpm install` 需要能访问依赖源；内网建议搭镜像或提交离线缓存。
- DSH NEXT 本身不随包分发；要么要求用户预装，要么单独立项内置 `@deepseek-ai/dsh` 并验证 ABI。

## 8. 需求登记

### 8.1 模板

```md
### R-001 标题
- 优先级：P0 / P1 / P2
- 场景：
- 期望行为：
- 验收标准：
- 影响模块：
- 是否重新打包：是 / 否
- 依赖 / 风险：
- 状态：待评估 / 设计中 / 开发中 / 已完成
```

### 8.2 索引

| 编号 | 标题 | 优先级 | 状态 | 是否打包 |
| --- | --- | --- | --- | --- |
| R-001 | 产品名、图标、安装包名 | P0 | 待评估 | 是 |
| R-002 | 数据目录、协议、端口与官方版隔离 | P0 | 待评估 | 是 |
| R-101 | 接入私有模型网关 | P1 | 待评估 | 是 |
| R-401 | Windows 本机构建 NSIS | P1 | 待评估 | 是 |
| R-402 | 安装包文件名带版本号 | P1 | 待评估 | 是 |
| R-403 | 可 setup 的 release bundle（preflight、release.json） | P0 | 待评估 | 是 |
| R-501 | 首次运行环境检查与 Agent 引导 | P0 | 已实现 | 是 |
| R-502 | Harness Provider 在 OpenFilm 内配置 | P0 | 部分实现（P0） | 是 |
| R-503 | 素材全片盘点与二次观察 | P0 | 调研中 | 是 |
| R-504 | 非专业用户就地引导与错误恢复 | P1 | 部分实现 | 是 |
| R-505 | Harness 密钥安全存储与日志脱敏 | P0 | 已实现 | 是 |
| R-506 | 多 harness 连接与默认路由 | P0 | 已实现 | 是 |
| R-507 | 内置 provider 目录与一键打通 | P0 | 已实现 | 是 |
| R-508 | 连接状态机与错误恢复 | P0 | 已实现 | 是 |
| R-509 | 图片/视频/音频多 provider、模型能力与候选路由 | P0 | 已实现 | 是 |
| R-510 | 用户自建媒体服务的模型与声音管理（TTS 优先） | P0 | 已定 | 是 |
| R-511 | 参考片拆解与同款复刻 | P1 | 部分实现 | 是 |
| R-512 | 音频拆解与 Audio Map | P0 | 部分实现 | 是 |
| R-513 | 可移植证据能力包（Node） | P1 | 已实现（M0–M2） | 是 |
| R-514 | 素材卡证据的用户层透传与素材库 UI | P1 | 部分实现（Agent CLI） | 是 |
| R-515 | 素材卡工具接入 LLM 剪片闭环 | P1 | 部分实现（Agent CLI） | 是 |
| R-516 | 参考片色彩模板化与一键复刻 | P1 | 未实现 | 是 |
| R-517 | 拆解证据的有效性、弃权与消费门控 | P0 | 部分实现（M1） | 是 |
| R-518 | 完整素材卡与分层增强协议 | P0 | 部分实现（M1–M2） | 是 |
| R-519 | 素材区间证据与查询 | P0 | 部分实现（M1–M2） | 是 |
| R-520 | 派生资产血统与回收 | P1 | 部分实现（M1–M2） | 是 |
| R-521 | 区间提案门与 Studio 物化 | P2 | 部分实现（提案 CLI） | 是 |
| R-522 | Harness 自动连接与首启配置 | P0 | 已实现 | 是 |
| R-523 | 首启模型可见性：WorkBuddy 内置模型与 DSH 全量模型 | P0 | 已实现 | 是 |
| R-525 | 宿主侧计划卡与确认门 | P0 | 已实现（M1–M2） | 是 |
| R-531 | 面向 Agent 的机械层观察与结果回读 | P0 | 设计中 | 是 |
| R-532 | 项目上下文与素材上下文 | P0 | 设计中 | 是 |
| R-533 | 可比较、可撤回的局部试剪 | P1 | 设计中 | 是 |
| R-534 | 场景化剪辑指导与主动审片 | P1 | 设计中 | 是 |
| R-535 | 授权案例库与跨项目经验验证 | P2 | 设计中 | 是 |

### 8.3 品牌与身份

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-001 | 产品名、图标、安装包名 | P0 | 待评估 | 对外发布前必须做；见 `TRADEMARK.md` |
| R-002 | 数据目录、协议、端口与官方版隔离 | P0 | 待评估 | 改 `flavor.mjs` + `release.mjs` |
|  |  |  |  |  |

### 8.4 Agent 接入

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-101 | 接入私有模型网关 | P1 | 待评估 | `agent-catalogs.mjs` / `agents.mjs` |
| R-502 | Harness Provider 在 OpenFilm 内配置 | P0 | 部分实现（P0） | DSH/ACP 的 `llm-pi-ai` provider、默认模型、密钥；见 `docs/superpowers/specs/2026-11-20-harness-providers-design.zh-CN.md` |
| R-506 | 多 harness 连接与默认路由 | P0 | 已实现 | 交付包含多个 adapter；默认 Agent 持久化；可同时 ready |
| R-507 | 内置 provider 目录与一键打通 | P0 | 已实现 | catalog 匹配 + overlay + 缺 key 才问；不改源码 |
| R-522 | Harness 自动连接与首启配置 | P0 | 已实现 | 扫描 DSH、Claude Code、Codex、WorkBuddy、Qoder；DSH 走 OpenFilm overlay 的 `addProvider`，其余走 OpenFilm BYOK（Claude Code / Codex 另可写各自配置）；WorkBuddy / Qoder 只检测，不写它们的文件；见 `docs/superpowers/specs/2026-12-03-harness-autolink-design.zh-CN.md` |
| R-523 | 首启模型可见性：WorkBuddy 内置模型与 DSH 全量模型 | P0 | 已实现 | 扫描报告 WorkBuddy 的 `models.json` 两种形状并列出条目，新增 `workbuddy-builtin` 目的地（key 只在主进程读取后写入 BYOK）；DSH 扫描列出全部 profile/providers，模型管理页可一键合并全部 provider 进 ACP overlay；见 `docs/superpowers/specs/2026-12-04-harness-model-visibility-design.zh-CN.md` |
|  |  |  |  |  |

### 8.5 UI / 交互

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-501 | 首次运行环境检查与 Agent 引导 | P0 | 已实现 | 见 `docs/superpowers/specs/2026-11-20-install-flow-design.zh-CN.md` |
| R-504 | 非专业用户就地引导与错误恢复 | P1 | 部分实现 | 不做教程；见 `docs/superpowers/specs/2026-11-20-novice-onboarding-design.zh-CN.md` |
| R-508 | 连接状态机与错误恢复 | P0 | 已实现 | `absent/found/cli-broken/needs-login/provider-missing/key-missing/model-invalid/testing/ready/failed` |
| R-522 | 首启向导与启动器 AI 环境面板 | P0 | 已实现 | 空白安装自动打开一次、关闭后 7 天抑制；`OPENFILM_SETUP` / `--setup` / `openfilm://setup[/<id>]` 强制打开并预选；启动器只读扫描、失败不阻塞，并以 `OPENFILM_SETUP` 打开桌面向导；见 SPEC-020 |
| R-523 | 首启向导显示 WorkBuddy 内置模型与 DSH 全量模型 | P0 | 已实现 | 目的地新增 `workbuddy-builtin`（条目单选 + API 选择）；DSH 行显示 profile/provider/聊天可用计数；模型管理页可一键把全部 DSH provider 合并进 overlay；见 SPEC-021 |
| R-525 | 宿主侧计划卡与确认门 | P0 | 已实现（M1–M2） | 计划卡读 `.film/plan.json`，排在提问/权限卡之后；批准 / 要求修改 / 拒绝后由宿主发一条短消息恢复 Agent；过期或无效计划禁用批准；见 SPEC-023 |
|  |  |  |  |  |

### 8.6 工作流 / 默认值

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-503 | 素材全片盘点与二次观察 | P0 | 调研中 | 见 `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md` |
|  |  |  |  |  |

### 8.7 打包 / 分发

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-401 | Windows 本机构建 NSIS | P1 | 待评估 | `release.mjs` 的 `npm` / `pnpm` 调用 |
| R-402 | 安装包文件名带版本号 | P1 | 待评估 | 改 `artifactName`，或交付时重命名 |
| R-403 | 可 setup 的 release bundle | P0 | 待评估 | 安装包 + SHA256SUMS + `release.json` + `setup/` |
|  |  |  |  |  |

### 8.8 安全 / 合规

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-505 | Harness 密钥安全存储与日志脱敏 | P0 | 已实现 | key 由 OpenFilm 封装，只注入子进程；诊断/日志不含值 |
|  |  |  |  |  |

### 8.9 媒体服务与模型路由

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-509 | 图片/视频/音频多 provider、模型能力与候选路由 | P0 | 已实现 | 保留 provider adapter；增加与 LLM 同构的扁平 provider（api + baseURL + models[] + key）、能力匹配、有序候选、可见回退；总览见 `docs/superpowers/specs/2026-11-20-media-providers-design.zh-CN.md`，实现契约见 `docs/superpowers/specs/2026-11-20-media-provider-contract-design.zh-CN.md` |
| R-510 | 用户自建媒体服务的模型与声音管理（TTS 优先） | P0 | 已定 | 在 Settings → Services 中新增/编辑/删除扁平 provider（api + baseURL + models[]），TTS 模型可声明声音并进入声音选择器；见 `docs/superpowers/specs/2026-11-22-free-media-models-design.zh-CN.md` |
|  |  |  |  |  |

### 8.10 参考片理解与音频拆解

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-511 | 参考片拆解与同款复刻 | P1 | 部分实现 | 视频内容轴/机械化结构轴粒度探针；色彩模板拆解与复刻两条评测线；见 `docs/superpowers/specs/2026-11-23-reference-breakdown-design.zh-CN.md` |
| R-512 | 音频拆解与 Audio Map | P0 | 部分实现 | 语音/音乐/环境声/静音分段、词级转写、拍点、事件、音画关系；没有 `.vtt` 时 Agent 仍能读时间线事实；见 `docs/superpowers/specs/2026-11-23-reference-breakdown-design.zh-CN.md` 与 `docs/superpowers/research/2026-11-23-audio-breakdown-research.zh-CN.md` |
| R-513 | 可移植证据能力包（Node） | P1 | 已实现（M0–M2） | 把 R-511/R-512 的能力收敛为独立包 `packages/breakdown`：六个证据契约、四个可替换接口、纯 Node 音频重写、卡/探针两级与宿主无关缓存；openfilm 只作第一个 adapter；M0–M2 已在 `packages/breakdown` 落地，M3（模型）与 M4（adapter）待做；见 `docs/superpowers/specs/2026-11-24-portable-evidence-package-design.zh-CN.md` |
| R-514 | 素材卡证据的用户层透传与素材库 UI | P1 | 部分实现（Agent CLI） | 只把能回答“什么样/合不合用/为什么”的字段透传到素材库：色板、亮度/冷暖/饱和、人声/音乐/静音、镜头数、覆盖与告警；四层渐进披露；`.film/cards.json` 派生读模型；缺测不补零、不确定要标不确定；见 `docs/superpowers/specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md` |
| R-515 | 素材卡工具接入 LLM 剪片闭环 | P1 | 部分实现（Agent CLI） | 以 `openfilm breakdown status/find/card/probe/index` + `--json` 统一门面接入 OBSERVE→VALIDATE；新增核心技能 `breakdown`；预算 S/M 自动、XL 需人同意；Agent 结论引用路径 + sha 前缀 + 置信度，并说明未测项；见 `docs/superpowers/specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md` |
| R-517 | 拆解证据的有效性、弃权与消费门控 | P0 | 部分实现（M1） | 把区域/转场/结构/运动判定从阈值启发式升级为竞争解释 + 标定 + 弃权；定义证据状态与破坏性动作门控；用跨语料留出评测防过拟合；见 `docs/superpowers/specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md` |
| R-518 | 完整素材卡与分层增强协议 | P0 | 部分实现（M1–M2） | 完整卡 = 廉价投影卡 + 独立探针证据；卡给出缺口，模型选缺口，`enrich plan` 返回耗时/费用/授权，宿主强制执行后入库并重投影；成本含时间、金钱、联网/上传；生成类素材是另一条未来契约；见 `docs/superpowers/specs/2026-11-27-complete-card-enrichment-design.zh-CN.md` |

### 8.11 调色与色彩复刻

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-516 | 参考片色彩模板化与一键复刻 | P1 | 未实现 | 参考镜头/图片/视频拆成可复用的 look 模板（JSON 清单 + 确定性 CTF），支持 layer/screen 两种形态、0–100% 强度、跨项目携带与保真度报告；见 `docs/superpowers/specs/2026-11-23-color-replication-design.zh-CN.md`，调研见 `docs/superpowers/research/2026-11-23-color-replication.zh-CN.md` |
|  |  |  |  |  |

### 8.12 素材区间与派生资产

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-519 | 素材区间证据与查询 | P0 | 部分实现（M1–M2） | 区间是 `RangeRef`（源 sha + `[t0,t1)`），不产生新文件；新增 `range.boundary` 等区间 cap、`probe --range`、`ranges`、`byRange` 使用统计与 `look` 边界警告；见 `docs/superpowers/specs/2026-11-27-range-and-derived-assets-design.zh-CN.md` |
| R-520 | 派生资产血统与回收 | P1 | 部分实现（M1–M2） | `derive` 按配方物化区间，写 `derived.json` 的 `derivedFrom/recipe/generation`；同 key 幂等；源文件不变；GC 只回收未被引用的派生件；见 SPEC-019 |
| R-521 | 区间提案门与 Studio 物化 | P2 | 部分实现（提案 CLI） | LLM 只提案，`exact` 边界且无阻断才可自动物化；付费/稀有/生成来源与 B 类变换需确认；Studio 提供区间条、证据抽屉与物化按钮；见 SPEC-019 |

### 8.13 机械层观察与结果回读

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-531 | 面向 Agent 的机械层观察与结果回读 | P0 | 设计中 | 统一素材身份与版本、源区间和成片区间映射、既有证据定位、候选与交付物回读。上下文编排、试剪策略和经验检索归上层。见 [SPEC-029](2026-12-16-mechanical-observation-design.zh-CN.md) |

### 8.14 全自动剪片的执行与指导

分层原则、用户流程和验证顺序见 [SPEC-030 全自动剪片指导性设计](2026-12-16-autonomous-editing-design.zh-CN.md)。机械观察沿用 R-531。下列需求描述各层如何协作，复用已有的编辑、素材分析、计划和审片能力。

R-531～535 的接口、存储、失败恢复和验收用例见 [SPEC-031 全自动剪片详细设计](2026-12-16-autonomous-editing-detailed-design.zh-CN.md)。实现后的契约闭环与安全修正见 [SPEC-032](2026-12-18-agent-autoedit-contract-hardening-design.zh-CN.md)。

| 编号 | 需求 | 优先级 | 状态 | 备注 |
| --- | --- | --- | --- | --- |
| R-532 | 项目上下文与素材上下文 | P0 | 设计中 | 桌面与 CLI 共享项目摘要、人工变化与候选区间证据，支持会话重建与按需补查 |
| R-533 | 可比较、可撤回的局部试剪 | P1 | 设计中 | 同一基线生成独立候选，按事件对照画面和声音，保护后续人工修改并支持恢复 |
| R-534 | 场景化剪辑指导与主动审片 | P1 | 设计中 | Skill 与人工经验卡提供选择、反例和复核方法，宿主核验明确交付条件 |
| R-535 | 授权案例库与跨项目经验验证 | P2 | 设计中 | 用授权成片与试剪对照归纳经验，分版本检索、验证、更新和撤回 |
| R-536 | 全自动剪片 CLI/Studio 契约闭环与安全修正 | P0 | 设计中 | 针对 R-531～535 的实测缺口，统一宿主接入、CLI/JSON 契约、旧工程观测、保护门、事务保真与预览能力声明；见 SPEC-032 |

## 9. 测试与验收

### 9.1 每次改动

```sh
node --test apps/desktop/src/<changed>.test.mjs
pnpm --filter @openfilm/desktop test
pnpm typecheck
```

### 9.2 发布前

- [ ] `pnpm install --frozen-lockfile`
- [ ] `pnpm test` 全绿
- [ ] `pnpm typecheck` 通过
- [ ] `custom-release.yml` 成功
- [ ] 安装包在干净 Windows 用户上安装、启动
- [ ] DSH NEXT 场景冒烟
- [ ] 版本号、changeset、更新源正确
- [ ] 图标、名称、协议、数据目录与旧版本不冲突

### 9.3 DSH NEXT 冒烟用例

1. 未安装 DSH NEXT：DeepSeek Harness 显示不可用，安装引导正常。
2. 安装 DSH NEXT、PATH 无 `dsh`：显示可用，`cli` 指向 `%TEMP%\openfilm-dsh-next\...\dsh.cmd`。
3. 手动选择 `DSH NEXT.exe`：仍使用 shim，不被拒绝。
4. PATH 有 `dsh`：优先 PATH。
5. 删除 `%TEMP%` shim 后重启：自动重建。
6. 卸载 DSH NEXT：状态回到不可用，不残留错误。

## 10. 决策记录（ADR）

| 编号 | 决策 | 原因 | 日期 |
| --- | --- | --- | --- |
| ADR-001 | 通过 `%TEMP%` 下的 `.cmd` shim 启动 DSH NEXT 的 `dsh` | 归档内脚本只能由 DSH NEXT 的 Electron 以 Node 模式运行；shim 复用现有 `.cmd` 启动链路，且不被 `notTheAgent()` 误判 | 2026-11-20 |
| ADR-002 | 不手工修改发布版 `app.asar` | 启用了 asar 完整性校验；改动会导致应用无法启动 | 2026-11-20 |
| ADR-003 | 交付件统一为可安装的 release 包 | 可复现、可签名、可回滚；避免“源码 + 手改文件”的交付方式 | 2026-11-20 |
| ADR-004 | 采用 `upstream/main` + `custom/main` + `release/<version>` 分支模型 | 便于跟进上游；交付冻结与日常开发分离 | 2026-11-20 |
| ADR-005 | Windows 安装包暂用 macOS runner 构建 | `release.mjs` 的 `execFileSync('npm' / 'pnpm')` 在 Windows 上无法直接启动 `.cmd`；macOS 是上游已验证路径 | 2026-11-20 |
| ADR-006 | 安装包不安装/修改第三方 harness；补丁只打在 OpenFilm 构建产物上 | 第三方许可、签名、升级、卸载不可控；硬依赖会让用户连诊断界面都打不开 | 2026-11-20 |
| ADR-007 | 用户不需要选择主 harness 并打补丁；多 Agent 时只选“默认 Agent 偏好” | harness 是外部依赖，不是 OpenFilm 的构建目标；偏好可随时改 | 2026-11-20 |
| ADR-008 | 首次运行状态面板负责 harness 前置检查；安装器只装 OpenFilm | 可诊断、可重试、可跳过；企业用 `setup/preflight.ps1` 做硬门禁 | 2026-11-20 |
| ADR-009 | DSH provider 默认走 OpenFilm 托管的 `--patch` overlay，不回写 DSH 用户配置 | `--patch` 非侵入、可回滚；DSH 的 `cordis.patch.yml` 可能与 GUI/onboarding 冲突 | 2026-11-20 |
| ADR-010 | 素材感知先做只读 manifest/role/policy，再做自动剪辑 | 先把“参考片/AI 声明/未观察”变成可见证据，避免模型用先验填空 | 2026-11-20 |
| ADR-011 | 交付包支持多个 harness 同时连接；默认 Agent 只是路由偏好 | harness 是外部依赖；用户可能同时有 DSH/Claude/Codex；默认不应互斥 | 2026-11-20 |
| ADR-012 | 内置 provider 用配置化 catalog + adapter 应用，不改源码 | 公司网关/模型会变；首次运行必须一次打通；catalog 可审计/可替换 | 2026-11-20 |
| ADR-013 | 不做显式教程/多步向导；引导嵌入状态、空状态和错误恢复 | 非专业用户会跳过教程；真正的问题是失败后不知道去哪 | 2026-11-20 |
| ADR-014 | provider 配置是 adapter 能力，不假装所有 harness 都能编辑 | Claude/Codex 等配置格式各异；显示“由它自己管理”比假表单诚实 | 2026-11-20 |
| ADR-015 | 媒体侧保留 provider 模块，在外部加“扁平 provider 条目 + 能力 + 有序候选路由” | 现有 adapter 已覆盖多厂商协议；重写成本高且会破坏画布能力描述 | 2026-11-20 |
| ADR-016 | 付费媒体生成默认不静默回退；只有可重试/幂等能力允许自动回退 | 回退可能改变价格、质量和隐私边界；视频提交后重提会重复扣费 | 2026-11-20 |
| ADR-017 | ~~ProviderDefinition 与 ProviderInstance 分离；key 按实例存~~（已被 ADR-018 取代） | 该分层增加了不必要的 key/状态/路由层级；媒体 provider 直接按 LLM 同构的扁平配置即可 | 2026-11-20 |
| ADR-018 | 媒体 provider 采用与 LLM 同构的扁平配置：`api + baseURL + apiKeyEnv + models[]`；key 按 provider id 存 | 与 harness provider 一致；不引入实例/身份分层；需要两个地址就写两个 provider 条目 | 2026-11-20 |
| ADR-019 | 全自动剪片按机械、执行、指导三层分工，由 Agent 作剪辑取舍。见 [SPEC-030](2026-12-16-autonomous-editing-design.zh-CN.md) | RES-024 首评将多组成片质量问题放在同一优先级。RES-025 复审发现，已有证据未送达、缺少试剪和模型判断失误需要分别处理。先补事实与操作，再用真实任务决定专用分析器的投入 | 2026-12-16 |

## 11. 风险与未决问题

| 编号 | 问题 | 影响 | 处理 |
| --- | --- | --- | --- |
| O-001 | DSH NEXT 升级后目录结构变化 | shim 失效 | 每次升级验证 `dshNextShim()`；必要时更新 `DSH_NEXT_SCRIPT` |
| O-002 | 定制版与官方版共用数据目录 / 协议 | 互相覆盖、串数据 | 品牌清单里必须同时改 `flavor.mjs` 与 `release.mjs` |
| O-003 | Windows 安装包未签名 | SmartScreen 拦截 | 正式分发前购买证书 |
| O-004 | 离线环境依赖下载失败 | 打包失败 | 预置 `runtime/` 或改 release 脚本 |
| O-005 | 内置 `@deepseek-ai/dsh` 的 ABI 兼容性 | 启动失败 | 单独立项验证，不默认内置 |
| O-006 | 上游合并冲突 | 升级成本 | 改动集中在扩展点；用小补丁，不重写大文件 |

## 12. 附录

### A. 本次补丁

- 文件：`patches/0001-dsh-next-agent.patch`
- 基线：`715c3a6`
- SHA-256：`0c7ee18b11b95889d82984c79eb4b44889dd97a66736ea3b56d7bf15af9ee0c6`
- 验证：干净 worktree `git apply` 通过，45 个测试通过

### B. 常用命令

```sh
pnpm install
pnpm dev:desktop
pnpm --filter @openfilm/desktop test
node --test apps/desktop/src/agent-installation.test.mjs
pnpm typecheck
node apps/desktop/scripts/release.mjs --platform=win --arch=x64
```

安装前后检查（Windows）：

```powershell
.\setup\preflight.ps1 -Json
.\setup\preflight.ps1 -RequireHarness -RequireOpenFilm:$false
```

### C. 关键文件索引

| 文件 | 作用 |
| --- | --- |
| `apps/desktop/src/agent-definitions.mjs` | Agent 元数据 |
| `apps/desktop/src/agent-installation.mjs` | 探测、shim、版本、手动选择 |
| `apps/desktop/src/windows-apps.mjs` | Windows 已安装应用读取 |
| `apps/desktop/src/agents.mjs` | 启动、登录、ACP |
| `apps/desktop/src/agent-roster.mjs` | Agent 状态与模型 |
| `apps/desktop/src/agent-catalogs.mjs` | 模型目录与缓存 |
| `apps/desktop/src/flavor.mjs` | 产品身份 |
| `apps/desktop/src/main.mjs` | 主进程、窗口、IPC |
| `apps/desktop/src/deep-links.mjs` | `openfilm://` 协议 |
| `apps/desktop/scripts/release.mjs` | 打包 |
| `apps/desktop/scripts/start.mjs` | 开发运行 |
| `packages/openfilm/product.json` | 更新源 |
| `.github/workflows/custom-release.yml` | 定制交付流水线 |
| `setup/preflight.ps1` | 安装前后只读环境检查 |
| `setup/README.md` | 安装顺序、退出码、多版本问题 |
| `docs/superpowers/specs/2026-11-20-install-flow-design.zh-CN.md` | 安装/首次运行状态机与 harness 决策 |
| `docs/superpowers/specs/2026-11-20-harness-providers-design.zh-CN.md` | DSH/ACP provider、模型、密钥配置 |
| `docs/superpowers/specs/2026-11-20-media-providers-design.zh-CN.md` | 图片/视频/音频多 provider、模型能力与候选路由 |
| `docs/superpowers/specs/2026-11-20-media-provider-contract-design.zh-CN.md` | 媒体 Provider 实现契约：扁平 provider、能力归一化、路由、accepted 守卫、代码骨架 |
| `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md` | 素材全片盘点、二次观察、参考片/AI 声明 |
| `docs/superpowers/specs/2026-11-20-novice-onboarding-design.zh-CN.md` | 嵌入式引导、状态恢复、模型与风险 |
| `apps/desktop/resources/providers.catalog.json` | 随包分发的内置 provider catalog（不含密钥） |
| `docs/superpowers/specs/examples/providers.catalog.example.json` | 内置 provider catalog 示例与字段说明 |
| `docs/superpowers/specs/examples/media.catalog.example.json` | 媒体 provider、模型、路线与回退示例 |

### D. 术语

| 术语 | 含义 |
| --- | --- |
| ACP | Agent Client Protocol，桌面端与 Agent 适配器的通信协议 |
| asar | Electron 的应用归档格式 |
| shim | 放在磁盘上的小启动脚本，用来间接启动另一个程序 |
| flavor | 同一份代码的不同运行身份（release / preview / dev / bench） |
| 交付件 | 从 tag 构建、带版本号、可安装的 release 包 |
