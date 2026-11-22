# DSH NEXT 支持：仓库改动说明

支持本机安装的 **DSH NEXT**（DeepSeek Harness 桌面版）：把它识别为 `deepseek` agent，并用它自带的 Electron
以 Node 模式运行 app 归档里的 `dsh`，不需要单独安装 `dsh` CLI。

## 改动文件

| 文件 | 内容 |
| --- | --- |
| `apps/desktop/src/agent-installation.mjs` | 识别 DSH NEXT、生成启动 shim、检测与手动选择时的回退 |
| `apps/desktop/src/agent-installation.test.mjs` | 新增 DSH NEXT 的检测与选择用例 |
| `.changeset/dsh-next-agent.md` | `@openfilm/desktop` 的 patch changeset |

## 1. 识别 `DSH NEXT` 的安装名

`apps/desktop/src/agent-installation.mjs:531`（`WINDOWS_APP_NAMES`）、`:536`（`WINDOWS_APP_FOLDERS`）：

```js
deepseek: /^(?:DeepSeek Harness|DSH NEXT)(?:\s|$)/i,
```

原来只匹配 `DeepSeek Harness`。现在开始菜单注册名、安装文件夹名是 `DSH NEXT` 也能命中。

## 2. 生成 `dsh.cmd` shim

`apps/desktop/src/agent-installation.mjs:60`（`DSH_NEXT_SCRIPT`）、`:63`（`dshNextShimAt`）、`:84`（`dshNextShim`）

DSH NEXT 的 `dsh` 在 `resources/app.asar` 内，只有它自己的 Electron 能加载，安装目录旁没有 shim。
`dshNextShimAt(root)` 在满足以下条件时生成 shim：

- `<root>/DSH NEXT.exe` 存在；
- `<root>/resources/app.asar` 存在。

生成位置：`%TEMP%\openfilm-dsh-next\<root 路径 sha1 前 12 位>\dsh.cmd`，内容：

```bat
@echo off
set "ELECTRON_RUN_AS_NODE=1"
"<root>\DSH NEXT.exe" "<root>\resources\app.asar\node_modules\@deepseek-ai\dsh\lib\bin.js" %*
```

内容未变则不重写。`dshNextShim()` 依次在 Windows 开始菜单注册的目录、`%LOCALAPPDATA%\Programs` 下匹配
`DSH NEXT` / `DeepSeek Harness` 的文件夹。

生成的 shim 交给现有的 `.cmd` 启动路径（`agents.mjs` 用 `cmd.exe /d /s /c` 启动，
`windowsVerbatimArguments` 保留带空格的路径）。`cmdTarget()` 对它会返回 `null`（目标是 asar 内路径），
因此不会被 `notTheAgent()` 当成「指向桌面程序的快捷方式」拒绝。

## 3. 手动选择程序时也使用 shim

`apps/desktop/src/agent-installation.mjs:583`（`chosenProgram`）

```js
...(names.includes('dsh') ? [dshNextShimAt(root, { win }), join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')] : []),
```

候选列表先试 DSH NEXT 的 shim，再试原有的 `runtime/cli/bin/dsh.cmd`；数组经过 `filter(Boolean)`，
因为 `dshNextShimAt` 可能返回 `null`。

## 4. 检测结果回退到 shim

`apps/desktop/src/agent-installation.mjs:662`（`detectAgentInstallation`）

```js
cli = copies[0] ?? null;
/* DSH NEXT has no shim beside its program: one of the app's own starts its archive's `dsh` */
if (!cli && id === 'deepseek') cli = dshNextShim(home, { win, windowsApps });
```

没有这一步时，`desktopApp()` 能识别出装了 DeepSeek Harness，但 `cli` 为 `null`，界面显示「未找到」。

## 5. Electron 的 `.asar` 路径判断

`apps/desktop/src/agent-installation.mjs:412`（`listedIn`）

Electron 会把含 `app.asar` 的路径当成 archive 内部路径：`fs.statSync('<...>\resources\app.asar')`
得到的是 archive 的根，不是文件，`presentFile()` 返回 `false`。
因此 `dshNextShimAt` 用两种方式判断归档是否存在：

```js
const archiveThere = presentFile(join(resources, 'app.asar')) || listedIn(resources, 'app.asar');
```

`listedIn(dir, name)` 用 `readdirSync(dir)` 找同名条目（不区分大小写），不受 Electron asar 处理影响。

## 6. 测试

`apps/desktop/src/agent-installation.test.mjs:632`

新增用例 `DSH NEXT keeps dsh inside its app archive`，断言：

- `detectAgentInstallation('deepseek')` 返回 `installed: true`、`source: 'app'`；
- `cli` 等于 `dshNextShim()` 生成的路径；
- shim 文本包含 `ELECTRON_RUN_AS_NODE=1` 和 `app.asar`；
- `cmdTarget(shim) === null`；
- `chosenProgram(root, ...)` 返回同一个 shim。

`node --test apps/desktop/src/agent-installation.test.mjs`：45 个测试全部通过。

## 7. Changeset

`.changeset/dsh-next-agent.md`：

```md
---
'@openfilm/desktop': patch
---

Find the `dsh` inside a local DSH NEXT (DeepSeek Harness desktop) app and start it through a shim, so the DeepSeek
Harness agent can be used from the desktop app without a separate CLI install.
```
