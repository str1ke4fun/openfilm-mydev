# OpenFilm branch launcher

A small Tkinter helper that starts OpenFilm Studio (web) or the Electron desktop app from any local git
branch. Every branch runs in its own git worktree under `<repo>/.worktrees/`, with its own port or lane, so
several branches can run side by side.

This file is the full runbook. A person can follow section 3; an agent can follow section 4 with no GUI.

Chinese runbook, with the exact Chinese labels of the interface: [README.zh-CN.md](README.zh-CN.md).

## 1. Which branch to use

- `main` is the integration snapshot: the latest work, all feature branches merged. `dev` points at the same
  commit in this fork.
- `feat/...` and `fix/...` branches are single pieces of work cut from that line, usually behind it.

Clone the repository and stay on `main` to see the current state:

```powershell
git clone https://github.com/str1ke4fun/openfilm-mydev.git
cd openfilm-mydev
```

A fresh clone has only `main` as a local branch. To start one of the other remote branches, make a local
branch for it first; only local branches are listed by the launcher:

```powershell
git branch <name> origin/<name>
```

## 2. Prerequisites

Windows side (the launcher, and web or desktop mode on Windows):

- Git.
- Node.js 22.18 or newer: `node -v`.
- pnpm 9.15.9, the version `package.json` pins: `corepack enable`, then check `pnpm -v`. Corepack may need
  `corepack prepare pnpm@9.15.9 --activate`, or install it with `npm install -g pnpm@9.15.9`.
- Python 3.10 or newer with Tkinter (the python.org installer includes it): `py -3 --version` or
  `python --version`.
- Desktop mode only: a first run downloads Electron (about 100 MB) and builds the UI, so allow a few minutes
  and roughly 1 GB of disk.

WSL side (only to run a branch inside WSL):

- WSL 2 with a distro: `wsl.exe -l -v`.
- Inside that distro: Git, Node.js 22.18 or newer and pnpm 9.15.9 on the login PATH. The launcher does not
  install them there.

Check the Windows side in one PowerShell session:

```powershell
git --version
node -v
corepack enable
pnpm -v
py -3 --version
```

## 3. Start from the GUI (a person)

From the repository root:

```powershell
py -3 tools\launcher\branch_launcher.py
```

`python tools/launcher/branch_launcher.py` works the same. There is no exe in the repository: build one with
section 7 if you want to double-click it.

1. On first start the launcher writes `launcher.json` beside `branch_launcher.py` and uses the repository it
   sits in (two levels above `tools/launcher`), so there is no path to type.
2. Pick a branch in the list on the left. Refresh the list after adding a branch.
3. Pick the side: this Windows machine, or WSL.
4. Pick the mode: web (Studio in the browser) or desktop (the Electron app).
5. Press the start button. A console window shows the log.

The first launch of a branch runs `pnpm install` in that branch's worktree; it takes a few minutes. Later
launches reuse the install. Web mode opens the browser at the branch's port. Desktop mode opens the app with
its own lane.

Stop it with the stop button in the launcher, or by closing the console window.

The interface is in Chinese. The four choices, top to bottom, are the branch, the side (Windows or WSL), the
mode (web or desktop), and then the start button.

## 4. Start from the command line (an agent)

The GUI only chooses options; the commands are the same every time.

Inspect the repository, then the plan. Both commands print JSON and exit; `--list-branches` touches nothing,
and `--plan` creates and starts nothing:

```powershell
py -3 tools\launcher\branch_launcher.py --list-branches --repo .
py -3 tools\launcher\branch_launcher.py --plan --branch main --mode web --repo .
py -3 tools\launcher\branch_launcher.py --plan --branch main --mode desktop --repo .
```

The plan names the `worktree`, `port` (web), `lane` (desktop), whether `install_needed` is true,
`desktop_build_missing` (desktop), and the command that would be run.

### Web mode

Run these in the branch's worktree: the clone itself, or `%REPO%\.worktrees\<branch>`.

```powershell
cd <worktree>
pnpm install
$env:OPENFILM_STUDIO_PORT = "5100"   # any free port; the dev server also needs the next two
$env:OPENFILM_NO_BROWSER = "1"
pnpm --filter openfilm exec node scripts/dev.mjs
```

The server is ready when `packages\openfilm\.dev\home\run.json` exists and holds `{pid, origin, key}`, and
`origin` answers HTTP:

```powershell
Get-Content packages\openfilm\.dev\home\run.json
curl.exe -sS (Get-Content packages\openfilm\.dev\home\run.json | ConvertFrom-Json).origin
```

Only one `pnpm dev` may run per checkout: a second one exits with "pnpm dev is already running for this
checkout (pid N)". If you only run one branch, `pnpm dev` at the repository root is equivalent, on port 4848.

### Desktop mode

```powershell
cd <worktree>
pnpm install
pnpm --filter @openfilm/desktop exec node scripts/start.mjs --lane <lane>
```

Leave out `--no-build` on the first run: `start.mjs` builds Studio and the desktop shell first, which takes
several minutes. `--no-build` is only correct when `apps\desktop\shell\dist` and
`packages\openfilm\studio\ui\dist` already exist in that worktree.

Stop either mode with Ctrl+C. The dev server and the app remove their own pid files.

## 5. Ports, lanes and worktrees

| Side | Web port | Desktop lane |
| --- | --- | --- |
| Windows | 5100-5397, three ports per branch | a branch slug plus a short hash |
| WSL | 5400-5697, three ports per branch | the same, prefixed with `wsl-` |

The port comes from the branch name and is checked to be free; the next two are reserved. The desktop lane
gives the app its own user-data folder, Studio port and window, so two branches, or Windows and WSL, never
collide.

Worktrees live in `<repo>\.worktrees\<branch>`; the WSL side uses `<repo>\.worktrees\wsl\<branch>` with a
worktree lock. If the branch is already checked out somewhere else (the clone itself, or an old WSL
worktree), the launcher makes a detached copy at the branch tip and updates it before every start:
uncommitted changes in that copy are not carried in.

## 6. launcher.json

Written beside `branch_launcher.py` on first start (or copy [launcher.example.json](launcher.example.json)):

```json
{
  "repo": "D:\\path\\to\\openfilm",
  "desktopNoBuild": false,
  "side": "windows",
  "wslDistro": "",
  "defaultProject": ""
}
```

- `repo`: the checkout to use; also selectable in the window.
- `desktopNoBuild`: the initial value of the desktop "skip the rebuild" choice. A worktree without a build
  is built once regardless.
- `side`: the last side chosen.
- `wslDistro`: empty uses the default distro.
- `defaultProject`: a project folder Studio opens after start; empty opens the sample project.

Delete the file to start over. `launcher.json` is local state and is ignored by git.

## 7. Build the exe

```powershell
powershell -ExecutionPolicy Bypass -File tools\launcher\build.ps1
```

It installs or reuses PyInstaller, uses `apps\desktop\build\icon.ico` from the checkout, writes
`dist\OpenFilmLauncher.exe`, and copies it beside `branch_launcher.py`. The exe, `build/`, `dist/` and
`launcher.json` are ignored by git; commit only the source.

## 8. Troubleshooting

- **`The editor is not built: run npm run build:ui.`** The worktree has no desktop build and the start
  skipped the build. Start again without the skip; the launcher forces a build when the output is missing.
- **A stale worktree registration** (`git worktree` complains about the path): run `git worktree prune` in
  the repository root, then start again.
- **The detached copy does not update**: it has uncommitted changes to tracked files. Revert them, or remove
  the whole `.worktrees\<branch>` folder and let the launcher recreate it.
- **Clean a branch's environment**: stop it first, then `git worktree remove .worktrees/<branch>` in the
  repository root.
- **A port is taken**: the launcher tries the next free one. A desktop lane whose port is taken reports it;
  close the other app or use a different branch.
- **`pnpm` or `node` is not found**: run `corepack enable` in a new terminal, then `pnpm -v`. The launcher
  looks for `pnpm` on PATH and in `%APPDATA%\npm`.
- **WSL says `pnpm dev is already running for this checkout`**: the WSL side reuses the main checkout for
  the branch it has there, and that checkout already runs a dev server. Stop it, or start another branch
  (other branches get their own copy under `.worktrees\wsl\`).
- **A WSL worktree will not go away**: it is locked. Unlock and remove it inside WSL with
  `git -C /mnt/<drive>/openfilm worktree unlock .worktrees/wsl/<branch>`, then `git -C /mnt/<drive>/openfilm worktree
  remove .worktrees/wsl/<branch>`. Never run `git worktree prune` inside WSL: it also clears the Windows
  side's registrations.
- **The default project did not open**: the launcher waits for Studio to finish starting (first start
  installs and builds, which can take minutes); a failure is written to the status line. A project path that
  does not exist is skipped without stopping the launch, and WSL paths are converted to `/mnt/c/...`.
