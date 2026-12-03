# OpenFilm branch launcher

A small Windows desktop helper (Tkinter, packaged with PyInstaller) that starts OpenFilm Studio or the desktop app from any local git branch. Each branch runs in its own git worktree under `<repo>/.worktrees/`, so branches can run side by side without sharing ports or app data.

Chinese usage notes and troubleshooting: [README.zh-CN.md](README.zh-CN.md).

## Run

From this folder, with Python 3:

```powershell
python branch_launcher.py --repo C:\path\to\openfilm
```

Or double-click `OpenFilmLauncher.exe` after building it.

## Rebuild the exe

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

`build.ps1` installs or reuses PyInstaller, uses `apps/desktop/build/icon.ico` from the checkout for the icon, and writes `OpenFilmLauncher.exe` beside this README. Build outputs (`build/`, `dist/`, the exe, `launcher.json`, `last-plan.txt`) are ignored by git.

## Configuration

The launcher writes `launcher.json` beside itself on first run. Delete it to start over, or copy [launcher.example.json](launcher.example.json) and edit `repo`. When the file is absent, the launcher looks for the repository two levels above `tools/launcher`.
