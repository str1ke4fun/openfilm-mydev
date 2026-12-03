# OpenFilm 分支启动器

一个小的 Tkinter 工具：从任意本地 git 分支启动 OpenFilm Studio（网页版）或 Electron 桌面应用。
每个分支都在自己的 git worktree（`<repo>/.worktrees/`）里运行，有自己的端口或 lane，
所以多个分支可以同时开、互不干扰。

这份文档是完整的操作手册：人按第 3 节点界面，AI 按第 4 节敲命令（不需要界面）。

英文版：[README.md](README.md)。

## 1. 拉哪个分支

- `main` 是集成快照：最新的进度都在这里（功能分支都已合入）。本仓库的 `dev` 指向同一个提交。
- `feat/...`、`fix/...` 是单个功能的开发分支，从集成线切出，通常落后于 `main`。

看最新进度就克隆默认分支：

```powershell
git clone https://github.com/str1ke4fun/openfilm-mydev.git
cd openfilm-mydev
```

新克隆只有 `main` 一个本地分支。要用远端其他分支，先在本地建同名分支；
启动器只列出本地分支：

```powershell
git branch <name> origin/<name>
```

## 2. 前置条件

Windows 侧（启动器本身，以及在 Windows 上跑网页版/桌面版）：

- Git。
- Node.js 22.18 或更新：`node -v`。
- pnpm 9.15.9（`package.json` 里 `packageManager` 钉的版本）：先 `corepack enable`，
  再 `pnpm -v` 确认；必要时 `corepack prepare pnpm@9.15.9 --activate`，
  或 `npm install -g pnpm@9.15.9`。
- Python 3.10 或更新，带 Tkinter（python.org 的安装包默认带）：`py -3 --version`
  或 `python --version`。
- 只有桌面版需要：第一次会下载 Electron（约 100 MB）并构建界面，留几分钟和约 1 GB 磁盘。

WSL 侧（只有要把分支跑在 WSL 里时需要）：

- WSL 2 和一个发行版：`wsl.exe -l -v`。
- 在该发行版里：Git、Node.js 22.18 或更新、pnpm 9.15.9，并且都在登录 shell 的 PATH 里
  （启动器不会替你在 WSL 里安装它们）。

在 PowerShell 里一次检查完 Windows 侧：

```powershell
git --version
node -v
corepack enable
pnpm -v
py -3 --version
```

## 3. 用界面启动（人）

在仓库根目录运行：

```powershell
py -3 tools\launcher\branch_launcher.py
```

`python tools/launcher/branch_launcher.py` 等价。仓库里**没有** exe；想双击启动，
先按第 7 节打包一次。

1. 第一次启动会在 `branch_launcher.py` 旁边生成 `launcher.json`，并把仓库自动识别为
   `tools/launcher` 的上两级，不需要手填路径。
2. 在左边列表里选分支（新增分支后点“刷新分支”）。
3. 选“本机（Windows）”或“WSL”。
4. 选“网页版”或“桌面版”。
5. 点“启动环境”。会弹出一个控制台窗口显示日志。

某个分支**第一次**启动时，启动器会在它的 worktree 里执行 `pnpm install`，需要几分钟；
之后的启动直接复用。网页版会打开浏览器并落在该分支的端口上；桌面版用该分支自己的 lane 打开应用。

停止：在启动器里点“停止所选”，或直接关闭控制台窗口。

## 4. 用命令行启动（AI / 无界面）

界面上只是选选项，真正执行的命令是固定的。先查看仓库和计划；
两个命令都只打印 JSON 然后退出，`--list-branches` 不改任何东西，
`--plan` 也不创建、不启动任何东西：

```powershell
py -3 tools\launcher\branch_launcher.py --list-branches --repo .
py -3 tools\launcher\branch_launcher.py --plan --branch main --mode web --repo .
py -3 tools\launcher\branch_launcher.py --plan --branch main --mode desktop --repo .
```

计划 JSON 里会给出 `worktree`、`port`（网页版）、`lane`（桌面版）、
`install_needed`（是否要装依赖）、`desktop_build_missing`（桌面版缺哪些构建），
以及将要执行的 `command`。

### 网页版

在该分支的 worktree 里执行（worktree 就是克隆本身，或 `%REPO%\.worktrees\<branch>`）：

```powershell
cd <worktree>
pnpm install
$env:OPENFILM_STUDIO_PORT = "5100"   # 任选一个空闲端口；开发服务器还要占用后面两个
$env:OPENFILM_NO_BROWSER = "1"
pnpm --filter openfilm exec node scripts/dev.mjs
```

就绪的标志：`packages\openfilm\.dev\home\run.json` 出现，内容是 `{pid, origin, key}`，
并且 `origin` 能响应 HTTP：

```powershell
Get-Content packages\openfilm\.dev\home\run.json
curl.exe -sS (Get-Content packages\openfilm\.dev\home\run.json | ConvertFrom-Json).origin
```

同一个 checkout 只能跑一个 `pnpm dev`：第二个会以
“pnpm dev is already running for this checkout (pid N)” 退出。
只跑一个分支时，仓库根目录的 `pnpm dev` 等价，端口是 4848。

### 桌面版

```powershell
cd <worktree>
pnpm install
pnpm --filter @openfilm/desktop exec node scripts/start.mjs --lane <lane>
```

**第一次不要加 `--no-build`**：`start.mjs` 会先构建 Studio 和桌面外壳，需要几分钟。
只有该 worktree 里已经有 `apps\desktop\shell\dist` 和 `packages\openfilm\studio\ui\dist` 时，
`--no-build` 才是对的。

两种模式都用 Ctrl+C 停止；开发服务器和应用会自己清掉 pid 文件。

## 5. 端口、lane 与 worktree

| 侧 | 网页版端口 | 桌面版 lane |
| --- | --- | --- |
| Windows | 5100–5397，每个分支占三个 | 分支名 slug 加短哈希 |
| WSL | 5400–5697，每个分支占三个 | 同上，前面加 `wsl-` |

端口由分支名算出，并检查是否空闲；后两个端口一起预留。桌面版 lane 让应用拥有独立的
用户数据目录、Studio 端口和窗口，所以两个分支、或 Windows 与 WSL 两边都不会撞车。

worktree 位于 `<repo>\.worktrees\<branch>`；WSL 侧位于 `<repo>\.worktrees\wsl\<branch>`，
并加了 worktree 锁。如果分支已经被别处检出（克隆本身，或以前的 WSL worktree），
启动器会在 `.worktrees` 下建一份指向分支最新提交的 **detached 副本**，
每次启动前更新它；这意味着这类副本里**未提交的改动不会带进去**，跑的是已提交的代码。
WSL 侧对当前检出的分支直接复用主检出，所以**包含未提交改动**。

## 6. launcher.json

第一次启动时生成在 `branch_launcher.py` 旁边（也可以复制
[launcher.example.json](launcher.example.json) 再改）：

```json
{
  "repo": "D:\\path\\to\\openfilm",
  "desktopNoBuild": false,
  "side": "windows",
  "wslDistro": "",
  "defaultProject": ""
}
```

- `repo`：要使用的仓库路径；界面上也可以点“选择…”。
- `desktopNoBuild`：桌面版“跳过重新构建”的初始值。worktree 里没有构建时，
  启动器无论如何都会完整构建一次。
- `side`：上次选的“本机”还是“WSL”。
- `wslDistro`：留空用 WSL 的默认发行版；要固定就写发行版名。
- `defaultProject`：启动后自动打开的项目的文件夹路径；留空则不打开（示例项目照旧）。

删掉这个文件即可恢复默认。`launcher.json` 是本地状态，已被 git 忽略。

## 7. 重新打包 exe

```powershell
powershell -ExecutionPolicy Bypass -File tools\launcher\build.ps1
```

它会安装或复用 PyInstaller，用仓库里的 `apps\desktop\build\icon.ico` 作图标，
生成 `dist\OpenFilmLauncher.exe` 并复制到 `branch_launcher.py` 旁边。
exe、`build/`、`dist/`、`launcher.json` 都被 git 忽略；只提交源码。

## 8. 常见问题

- **桌面版显示 “The editor is not built: run npm run build:ui.”**：
  该 worktree 还没有桌面页面构建，而启动时跳过了构建。取消“桌面版跳过重新构建”后重新启动；
  构建缺失时启动器会强制构建一次。
- **提示 worktree 路径已有失效登记**：在仓库根目录运行 `git worktree prune`，
  再启动。
- **detached 副本更新失败**：副本里有已跟踪文件的未提交改动。先处理掉，
  或删除整个 `.worktrees\<branch>` 文件夹，让启动器重新生成。
- **想清理某个分支的环境**：先停止它，然后在仓库根目录运行
  `git worktree remove .worktrees/<branch>`。
- **端口被别的程序占用**：启动器会自动往后找空闲端口；桌面版 lane 的端口冲突时，
  应用会提示换一个分支名或关掉占用者。
- **提示找不到 `pnpm` 或 `node`**：在新终端里执行 `corepack enable` 后
  `pnpm -v` 确认。启动器会在 PATH 和 `%APPDATA%\npm` 里找 `pnpm`。
- **WSL 里提示 `pnpm dev is already running for this checkout`**：
  WSL 侧会复用主检出（当该分支就在主检出上），而它已经有一份 `pnpm dev` 在跑。
  先停掉它，或改用别的分支（别的分支有 `.worktrees\wsl\` 下的独立副本）。
- **WSL 的 worktree 删不掉**：它被锁了。在 WSL 里先
  `git -C /mnt/<drive>/openfilm worktree unlock .worktrees/wsl/<branch>`，
  再 `git -C /mnt/<drive>/openfilm worktree remove .worktrees/wsl/<branch>`。
  **不要**在 WSL 里直接 `git worktree prune`：会连同 Windows 侧的登记一起清掉。
- **默认项目没有自动打开**：启动器会等 Studio 起来（第一次要装依赖/构建，可能要几分钟），
  失败原因写在状态栏。路径不存在的项目会被跳过、不中断启动；
  WSL 侧的项目会换算成 `/mnt/c/...` 这样的路径。
