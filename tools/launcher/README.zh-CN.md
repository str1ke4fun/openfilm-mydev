# OpenFilm 分支启动器

双击 `OpenFilmLauncher.exe`，选择分支和启动方式，即可启动对应分支的 OpenFilm。

- **网页版**：启动 Studio 开发服务器，自动在浏览器里打开项目。
- **桌面版**：启动 Electron 桌面应用（dev 版）。
- **本机（Windows）/ WSL**：同一套启动方式，可以选在 Windows 还是 WSL 里跑。
- **默认项目**：启动后自动在 Studio 里打开指定的项目（演示用）。

> 本目录是仓库内的 `tools/launcher`。exe 不随仓库分发：首次使用可以直接运行
> `python branch_launcher.py`，或按文末说明打包一次。仓库位置默认自动识别为
> `tools/launcher` 上两级；克隆到别处也不用改配置。

## 使用

1. 双击 `OpenFilmLauncher.exe`。
2. 在左边列表里选分支（自动读取仓库的全部本地分支，新增分支后点“刷新分支”即可）。
3. 选“本机（Windows）”或“WSL”，再选“网页版”或“桌面版”，点“启动环境”。
4. 会弹出一个控制台窗口显示日志；关闭控制台窗口，或在启动器里点“停止所选”，即可停止。
5. “默认项目”里选一个项目（下拉列表来自 Studio 的项目库，也可以用“选择…”挑别的文件夹），
   启动后 Studio 会自动打开它；点“不打开”则回到示例项目。

某个分支**第一次**启动时会自动在它的 worktree 里执行 `pnpm install`，需要几分钟；
之后的启动不会再安装。网页版和桌面版可以同时开，不同分支也可以同时开，
Windows 和 WSL 两边也可以同时开。

## 工作原理

- 每个分支对应一个独立的 git worktree，位于 `<repo>\.worktrees\<分支名>`，
  启动器只在这些副本里安装依赖和运行，**不动 `<repo>` 本身**
  （主检出是 WSL 里装的 Linux 依赖，Windows 上不能直接用）。
- 如果分支已经被别处检出（例如主检出，或以前在 WSL 里建的 worktree），
  启动器会在 `.worktrees` 下建一份 **detached 副本**，指向该分支的最新提交；
  每次启动前会把它更新到分支最新提交。这意味着这类分支的**未提交改动不会带进去**，
  跑的是已提交的代码。
- 网页版：用 `pnpm dev` 的等价命令启动 Studio，并按分支名分配固定端口
  （`OPENFILM_STUDIO_PORT`，范围 5100–5397，同时占用其后的两个端口），
  所以不同分支不会抢端口。
- 桌面版：用 `pnpm dev:desktop` 的等价命令启动，并按分支名生成独立的
  `--lane`（例如 `feat-r-510-free-me-9c6d`），每个 lane 有自己的应用数据目录和端口，
  互不影响。
- 依赖、构建产物、`.dev/` 状态都在各自的 worktree 里，互不覆盖。
  第一次用桌面版时，worktree 里还会下载一份 Windows 的 Electron
  （约一百多 MB，之后有全局缓存，别的分支再下载会快很多）。
- **WSL**：
  - 当前检出的分支直接在主检出里跑（**包含未提交的改动**，用的是 WSL 里的依赖），
    所以 WSL 里本来就在跑的东西不会被复制一份。
  - 其他分支在 `.worktrees\wsl\<分支名>` 下建一份 WSL 自己的 worktree，
    用 WSL 里的 git 管理，并加锁（防止在 Windows 上执行 `git worktree prune`
    时把登记清掉）。
  - 网页版的端口是 5400–5697（同样每个分支占三个），和 Windows 侧的 5100–5397 错开。
  - 桌面版的 lane 名以 `wsl-` 开头（例如 `wsl-dev-1a2b`），自己的应用数据目录、
    Studio 端口和 lane 都和 Windows 侧不同。
- **默认项目**：拿到 Studio 写出的 `run.json` 后，启动器用 Studio 自己的
  `/api/open` 接口打开项目（和 `openfilm open` 是同一个入口）。网页版由启动器
  打开浏览器，直接落在该项目的页面；桌面版让已经开着的窗口切到该项目。
  路径会按所选的一侧换算：Windows 用 `D:\...`，WSL 用 `/mnt/d/...`。

## 配置

同目录的 `launcher.json`（首次启动或点“启动环境”时自动生成）：

```json
{
  "repo": "D:\\openfilm",
  "desktopNoBuild": false,
  "side": "windows",
  "wslDistro": "",
  "defaultProject": "C:\\Users\\<you>\\Videos\\OpenFilm\\Projects\\未命名"
}
```

- `repo`：OpenFilm 仓库路径，也可以在界面上点“选择…”。
- `desktopNoBuild`：桌面版是否跳过重新构建（勾选框的初始值）。
  只有该分支已经有桌面构建（`apps/desktop/shell/dist` 和 `studio/ui/dist`）时才真正跳过；
  没有的话启动器会自动完整构建一次，否则 Studio 会显示 “The editor is not built”。
- `side`：上次选的“本机”还是“WSL”。
- `wslDistro`：留空用 WSL 的默认发行版；要固定某一个就写发行版名（例如 `Ubuntu-26.10`）。
- `defaultProject`：启动后自动打开的项目的**文件夹**路径；留空则不打开（示例项目照旧）。

## 重新打包 exe

改完 `branch_launcher.py` 后，在 PowerShell 里运行：

```powershell
powershell -ExecutionPolicy Bypass -File <repo>\tools\launcher\build.ps1
```

它会安装（或复用）PyInstaller，用 OpenFilm 的图标打包，并把
`dist\OpenFilmLauncher.exe` 复制到本目录。

命令行调试（不启动界面）：

```powershell
python branch_launcher.py --list-branches --repo <repo>
python branch_launcher.py --plan --branch dev --mode web --repo <repo>
python branch_launcher.py --plan --branch dev --mode desktop --side wsl --repo <repo>
python branch_launcher.py --plan --branch dev --mode web --project "C:\Users\<you>\Videos\OpenFilm\Projects\未命名"
```

## 常见问题

- **桌面版窗口显示 “The editor is not built: run npm run build:ui.”**：
  这个分支的 worktree 里还没有桌面页面构建，而启动时又跳过了构建。
  新版启动器会自动检测并完整构建一次；旧版请取消勾选“桌面版跳过重新构建”后重新启动。
- **提示 worktree 路径已有失效登记**：在 `<repo>` 里运行 `git worktree prune`
  清理后再启动。
- **detached 副本更新失败**：说明那份副本里有已跟踪文件的未提交改动，
  先处理掉（或删除整个 `.worktrees\<分支名>` 重新生成）。
- **想清理某个分支的环境**：先停止它，然后在 `<repo>` 里运行
  `git worktree remove .worktrees/<分支名>`。
- **端口被别的程序占用**：启动器会自动往后找空闲端口；桌面版的 lane 端口冲突时，
  桌面程序会提示换一个分支名或关掉占用者。
- **WSL 里提示 `pnpm dev is already running for this checkout`**：WSL 用的是主检出时，
  主检出里已经有一份 `pnpm dev` 在跑（它占着 `.dev/dev.pid`）。先停掉它，或改用别的分支
  （别的分支有自己独立的 `.worktrees\wsl\<分支>` 副本，不会冲突）。
- **WSL 的 worktree 想删掉重来**：它们被 `git worktree lock` 了，先在 WSL 里
  `git -C /mnt/d/openfilm worktree unlock .worktrees/wsl/<分支>`，
  再 `git -C /mnt/d/openfilm worktree remove .worktrees/wsl/<分支>`。
  **不要**在 WSL 里直接 `git worktree prune`，会连同 Windows 侧的登记一起清掉。
- **默认项目没有自动打开**：启动器会等 Studio 起来（第一次启动要装依赖/构建，可能要几分钟）；
  失败时状态栏会写原因。项目路径不存在的会被跳过、不报错中断启动；
  WSL 侧的项目会换算成 `/mnt/c/...` 这样的路径。
