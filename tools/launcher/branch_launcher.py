#!/usr/bin/env python3
"""OpenFilm branch launcher.

A small Tkinter front end that starts OpenFilm Studio (web) or the desktop app
from a chosen git branch. Every branch gets its own git worktree under
<repo>/.worktrees/, so several branches can run at the same time without
stepping on each other. The first launch of a branch runs `pnpm install` in
that worktree (visible in the console window the launcher opens).

Web mode gives every branch its own OPENFILM_STUDIO_PORT; desktop mode gives
every branch its own `--lane`, so the branch names decide the ports and the
apps never collide.

This tool lives outside the repository: it is a developer convenience, not
part of the product.
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
import tkinter.font as tkfont
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

APP_NAME = "OpenFilm 分支启动器"
FROZEN = bool(getattr(sys, "frozen", False))
APP_DIR = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", APP_DIR))
CONFIG_PATH = APP_DIR / "launcher.json"


def default_repo() -> str:
    """The checkout this launcher sits in (tools/launcher); else the author's old default."""
    candidate = APP_DIR.parent.parent
    if (candidate / "pnpm-workspace.yaml").exists() or (candidate / ".git").exists():
        return str(candidate)
    return r"D:\openfilm"


DEFAULT_REPO = default_repo()

WEB_PORT_BASE = 5100
WEB_PORT_BASE_WSL = 5400
WEB_PORT_SLOTS = 100
WEB_PORT_STEP = 3

MODE_LABELS = {"web": "网页版", "desktop": "桌面版"}
SIDE_LABELS = {"windows": "本机（Windows）", "wsl": "WSL"}
WSL_EXE = shutil.which("wsl.exe") or shutil.which("wsl")
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class LauncherError(RuntimeError):
    """Something the person can fix; the message is shown as it is."""


# ---------------------------------------------------------------- config


def load_config() -> dict:
    config = {
        "repo": DEFAULT_REPO,
        "desktopNoBuild": False,
        "side": "windows",
        "wslDistro": "",
        "defaultProject": "",
    }
    try:
        data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return config
    if isinstance(data, dict):
        for key in list(config):
            if key in data:
                config[key] = data[key]
    return config


def save_config(config: dict) -> None:
    try:
        CONFIG_PATH.write_text(
            json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    except OSError:
        pass


# ------------------------------------------------------------------- git


def run_git(repo: Path, *args: str, timeout: float = 120) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            ["git", "-C", str(repo), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW,
        )
    except FileNotFoundError as exc:
        raise LauncherError("找不到 git.exe。请先安装 Git，并确认它在 PATH 里。") from exc
    except subprocess.TimeoutExpired as exc:
        raise LauncherError(f"git {' '.join(args)} 超时。") from exc


def git_failure(action: str, result: subprocess.CompletedProcess) -> LauncherError:
    tail = (result.stderr or result.stdout or "").strip()
    return LauncherError(f"{action}失败：\n{tail}" if tail else f"{action}失败（git 退出码 {result.returncode}）。")


def list_branches(repo: Path) -> list[str]:
    """Local branches, with main, dev and the current branch first."""
    result = run_git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
    if result.returncode != 0:
        raise git_failure("读取本地分支", result)
    names = {line.strip() for line in result.stdout.splitlines() if line.strip()}
    current = ""
    head = run_git(repo, "rev-parse", "--abbrev-ref", "HEAD")
    if head.returncode == 0:
        current = head.stdout.strip()

    def order(name: str):
        if name == "main":
            return (0, name.lower())
        if name == "dev":
            return (1, name.lower())
        if name and name == current:
            return (2, name.lower())
        return (3, name.lower())

    return sorted(names, key=order)


def parse_worktrees(text: str) -> list[dict]:
    """`git worktree list --porcelain` (from either side) as path/branch/prunable."""
    entries: list[dict] = []
    entry: dict | None = None
    for line in text.splitlines():
        if line.startswith("worktree "):
            if entry and entry["path"]:
                entries.append(entry)
            entry = {"path": line[len("worktree "):], "branch": None, "prunable": False}
        elif entry is not None:
            if line.startswith("branch refs/heads/"):
                entry["branch"] = line[len("branch refs/heads/"):]
            elif line.startswith("prunable"):
                entry["prunable"] = True
    if entry and entry["path"]:
        entries.append(entry)
    return entries


def worktree_entries(repo: Path) -> list[dict]:
    """Every worktree git knows about, including prunable registrations."""
    result = run_git(repo, "worktree", "list", "--porcelain")
    if result.returncode != 0:
        raise git_failure("读取 worktree 列表", result)
    return parse_worktrees(result.stdout)


def same_path(one, other) -> bool:
    return os.path.normcase(os.path.abspath(str(one))) == os.path.normcase(os.path.abspath(str(other)))


def branch_checked_out_elsewhere(repo: Path, branch: str) -> bool:
    path = Path(repo) / ".worktrees" / branch
    return any(
        entry["branch"] == branch and not same_path(entry["path"], path)
        for entry in worktree_entries(repo)
    )


def ensure_worktree(repo: Path, branch: str, note) -> tuple[Path, bool]:
    """The branch's own working copy under <repo>/.worktrees.

    A branch that is already checked out somewhere (the main checkout, or a
    stale worktree from WSL) gets a detached copy at its tip instead: the
    checkout in use is never touched, and every branch still gets its own
    Windows-native node_modules.
    """
    ref = run_git(repo, "rev-parse", "--verify", f"refs/heads/{branch}")
    if ref.returncode != 0:
        raise LauncherError(f"本地没有分支 {branch}。")

    path = Path(repo) / ".worktrees" / branch
    if path.exists():
        if not (path / ".git").exists():
            raise LauncherError(f"{path} 已存在，但不是一个 worktree。\n请把它移走后再试。")
        head = run_git(path, "rev-parse", "--abbrev-ref", "HEAD")
        if head.returncode != 0:
            raise git_failure(f"读取 {path}", head)
        current = head.stdout.strip()
        if current == "HEAD":
            note(f"把 {branch} 的 detached 副本更新到分支最新提交…")
            update = run_git(path, "checkout", "--detach", branch, timeout=600)
            if update.returncode != 0:
                tail = (update.stderr or update.stdout or "").strip()
                raise LauncherError(f"更新 {path} 失败（里面可能有未提交的改动）：\n{tail}")
        elif current != branch:
            raise LauncherError(
                f"{path} 现在检出的是 {current}，不是 {branch}。\n请把它移走后再试。"
            )
        return path, False

    elsewhere = branch_checked_out_elsewhere(repo, branch)
    path.parent.mkdir(parents=True, exist_ok=True)
    note(f"正在为 {branch} 创建 worktree…")
    args = ["worktree", "add"]
    if elsewhere:
        args.append("--detach")
    args += [str(path), branch]
    result = run_git(repo, *args, timeout=600)
    if result.returncode != 0:
        tail = (result.stderr or result.stdout or "").strip()
        hint = ""
        if "already checked out" in tail:
            hint = (
                "\n\n这个分支已被另一个 worktree 占用。"
                "在仓库里运行 `git worktree list` 查看，"
                "确认没用了就运行 `git worktree prune` 清理后再试。"
            )
        elif "already registered" in tail or "already exists" in tail:
            hint = "\n\n这个路径有失效的登记。在仓库里运行 `git worktree prune` 后再试。"
        raise LauncherError(f"创建 worktree 失败：\n{tail}{hint}")
    return path, True


# ------------------------------------------------------------------- WSL
#
# The WSL side has its own git and its own node_modules (the main checkout's
# are Linux installs). Worktrees it makes live under .worktrees/wsl/ so they
# never share node_modules with the Windows side; a WSL worktree is locked so
# `git worktree prune` on Windows does not remove its registration.


def run_wsl(distro: str | None, script: str, timeout: float = 120) -> subprocess.CompletedProcess:
    """One `bash -c` inside WSL; the system PATH already has node and pnpm."""
    if not WSL_EXE:
        raise LauncherError("找不到 wsl.exe。请先确认这台 Windows 上装了 WSL。")
    args = [WSL_EXE]
    if distro:
        args += ["-d", distro]
    args += ["-e", "bash", "-c", script]
    try:
        return subprocess.run(
            args,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW,
        )
    except subprocess.TimeoutExpired as exc:
        raise LauncherError(f"WSL 命令超时：{script[:80]}") from exc


def wsl_distro(configured: str = "") -> str:
    """The distro to use: launcher.json's wslDistro, else WSL's own default."""
    name = (configured or "").strip()
    if name:
        return name
    result = run_wsl(None, 'printf "@@%s@@" "$WSL_DISTRO_NAME"', timeout=90)
    match = re.search(r"@@([^@]+)@@", result.stdout or "")
    if result.returncode != 0 or not match:
        tail = (result.stderr or result.stdout or "").strip()
        raise LauncherError(
            "无法在 WSL 里运行命令。"
            + (f"\n{tail}" if tail else "\n先运行 `wsl.exe -l -v` 看看默认发行版是否正常。")
        )
    return match.group(1).strip()


def to_wsl_path(path: Path) -> str:
    """`D:\\openfilm\\x` -> `/mnt/d/openfilm/x`."""
    text = os.path.abspath(str(path))
    drive, tail = os.path.splitdrive(text)
    if len(drive) != 2 or drive[1] != ":":
        raise LauncherError(f"WSL 模式只支持盘符路径（例如 D:\\openfilm），当前是：{path}")
    return f"/mnt/{drive[0].lower()}/{tail.replace(os.sep, '/').lstrip('/')}"


def current_branch(repo: Path) -> str:
    head = run_git(repo, "rev-parse", "--abbrev-ref", "HEAD")
    return head.stdout.strip() if head.returncode == 0 else ""


def run_git_wsl(distro: str, path: Path, *args: str, timeout: float = 120) -> subprocess.CompletedProcess:
    command = " ".join(shlex.quote(part) for part in ("git", "-C", to_wsl_path(path), *args))
    return run_wsl(distro, command, timeout=timeout)


WSL_HOMES: dict[str, str] = {}


def wsl_home(distro: str) -> str:
    """The Linux home the desktop lanes keep their Studio homes in (~/.openfilm-dev-<lane>)."""
    if distro not in WSL_HOMES:
        result = run_wsl(distro, 'printf %s "$HOME"', timeout=60)
        home = (result.stdout or "").strip()
        if result.returncode != 0 or not home.startswith("/"):
            raise LauncherError("读不到 WSL 里的用户目录（$HOME）。")
        WSL_HOMES[distro] = home
    return WSL_HOMES[distro]


def wsl_worktree_path(repo: Path, branch: str) -> Path:
    return Path(repo) / ".worktrees" / "wsl" / branch


def ensure_wsl_checkout(repo: Path, branch: str, distro: str, note) -> tuple[Path, bool]:
    """Where the branch runs inside WSL: the main checkout for its current
    branch (uncommitted changes included, Linux node_modules reused), else a
    WSL-managed worktree under .worktrees/wsl/.
    """
    if current_branch(repo) == branch:
        note(f"{branch} 是主检出的当前分支：WSL 直接在主检出里运行（包含未提交的改动）。")
        return Path(repo), False

    path = wsl_worktree_path(repo, branch)
    if path.exists():
        if not (path / ".git").exists():
            raise LauncherError(f"{path} 已存在，但不是一个 worktree。\n请把它移走后再试。")
        head = run_git_wsl(distro, path, "rev-parse", "--abbrev-ref", "HEAD")
        if head.returncode != 0:
            raise git_failure(f"读取 {path}", head)
        current = head.stdout.strip()
        if current == "HEAD":
            note(f"把 {branch} 的 WSL 副本更新到分支最新提交…")
            update = run_git_wsl(distro, path, "checkout", "--detach", branch, timeout=600)
            if update.returncode != 0:
                tail = (update.stderr or update.stdout or "").strip()
                raise LauncherError(f"更新 {path} 失败（里面可能有未提交的改动）：\n{tail}")
        elif current != branch:
            raise LauncherError(
                f"{path} 现在检出的是 {current}，不是 {branch}。\n请把它移走后再试。"
            )
        return path, False

    target = to_wsl_path(path)
    elsewhere = False
    listing = run_git_wsl(distro, Path(repo), "worktree", "list", "--porcelain")
    if listing.returncode == 0:
        elsewhere = any(
            entry["branch"] == branch and entry["path"] != target
            for entry in parse_worktrees(listing.stdout)
        )

    path.parent.mkdir(parents=True, exist_ok=True)
    note(f"正在 WSL 里为 {branch} 创建 worktree…")

    def add(detach: bool) -> subprocess.CompletedProcess:
        args = ["worktree", "add"]
        if detach:
            args.append("--detach")
        args += [target, branch]
        return run_git_wsl(distro, Path(repo), *args, timeout=600)

    result = add(elsewhere)
    if result.returncode != 0 and "already checked out" in (result.stderr or ""):
        result = add(True)
    if result.returncode != 0:
        tail = (result.stderr or result.stdout or "").strip()
        hint = ""
        if "already registered" in tail or "already exists" in tail:
            hint = (
                "\n\n这个路径有失效的登记，而且 WSL 侧不要直接 prune"
                "（会误删 Windows 侧的 worktree 登记）。"
                "先运行 `git worktree unlock <path>`，再手动删掉登记目录。"
            )
        raise LauncherError(f"在 WSL 里创建 worktree 失败：\n{tail}{hint}")
    run_git_wsl(distro, path, "worktree", "lock", "--reason", "openfilm launcher (WSL side)")
    return path, True


# ----------------------------------------------------------- ports, lanes


def port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def web_port(branch: str, reserved: set[int] | None = None, base: int = WEB_PORT_BASE) -> int:
    """A stable port in base..base+297; the dev server also needs the next two."""
    reserved = reserved or set()
    start = int(hashlib.sha256(branch.encode("utf-8")).hexdigest(), 16) % WEB_PORT_SLOTS
    for offset in range(WEB_PORT_SLOTS):
        base = base + ((start + offset) % WEB_PORT_SLOTS) * WEB_PORT_STEP
        if any(base + extra in reserved for extra in (0, 1, 2)):
            continue
        if all(port_free(base + extra) for extra in (0, 1, 2)):
            return base
    raise LauncherError("在 5100–5399 之间找不到空闲端口，无法启动网页版。")


def lane_for(branch: str, side: str = "windows") -> str:
    """A desktop lane name (see apps/desktop/src/flavor.mjs) from a branch name.

    The WSL side gets its own lane (`wsl-...`): a different Studio port and a
    different userData folder, so the same branch can run on both sides.
    """
    source = f"wsl/{branch}" if side == "wsl" else branch
    slug = re.sub(r"[^a-z0-9]+", "-", source.lower()).strip("-") or "branch"
    if not slug[0].isalpha():
        slug = "b-" + slug
    digest = hashlib.sha1(source.encode("utf-8")).hexdigest()[:4]
    return f"{slug[:18].rstrip('-') or 'branch'}-{digest}"


# ---------------------------------------------------------------- launch


def find_pnpm() -> str:
    found = shutil.which("pnpm")
    if found:
        return found
    fallback = Path(os.environ.get("APPDATA", "")) / "npm" / "pnpm.cmd"
    if fallback.is_file():
        return str(fallback)
    raise LauncherError("找不到 pnpm。请先安装 pnpm（或 corepack），并确认它在 PATH 里。")


def desktop_build_missing(worktree: Path) -> list[str]:
    """The pages start.mjs builds; --no-build would launch whatever is there now.

    Studio serves the desktop shell as its editor page, so a worktree without
    apps/desktop/shell/dist shows "The editor is not built".
    """
    missing = []
    if not (worktree / "apps" / "desktop" / "shell" / "dist" / "index.html").is_file():
        missing.append("apps/desktop/shell/dist")
    if not (worktree / "packages" / "openfilm" / "studio" / "ui" / "dist" / "index.html").is_file():
        missing.append("packages/openfilm/studio/ui/dist")
    return missing


def check_desktop_build(worktree: Path, no_build: bool, note) -> tuple[bool, bool]:
    """(no_build, build_forced) after checking the worktree has a desktop build."""
    if not no_build:
        return no_build, False
    missing = desktop_build_missing(worktree)
    if not missing:
        return no_build, False
    note(
        "这个分支还没有桌面构建（" + "、".join(missing)
        + "），跳过构建会让 Studio 显示 “The editor is not built”；"
        "这次先完整构建一次，之后就能跳过。"
    )
    return False, True


# --------------------------------------------------------------- projects
#
# A default project is a folder Studio opens by itself after it comes up, so a
# demonstration does not start with hunting for the folder in the Projects
# list. The folder is the person's, outside the checkout, so both sides reach
# it: Windows by its own path, WSL through /mnt/<drive>.


def windows_home() -> Path:
    return Path(os.environ.get("USERPROFILE") or Path.home())


def library_root() -> Path:
    """Studio's projects folder on the Windows side (prefs.json, else the default)."""
    home = windows_home()
    try:
        prefs = json.loads((home / ".openfilm" / "prefs.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        prefs = {}
    folder = prefs.get("projectsFolder") if isinstance(prefs, dict) else None
    if isinstance(folder, str) and os.path.isabs(folder):
        return Path(folder)
    return home / "Videos" / "OpenFilm" / "Projects"


def is_project(path: Path) -> bool:
    return (path / "film.html").is_file() or (path / ".film" / "id").is_file()


def discover_projects() -> list[Path]:
    """The library's projects, for the picker; a folder it cannot read is no projects."""
    try:
        return sorted(
            (
                item
                for item in library_root().iterdir()
                if item.is_dir() and not item.name.startswith(".") and is_project(item)
            ),
            key=lambda item: item.name.lower(),
        )
    except OSError:
        return []


def project_for_side(text: str, side: str, distro: str, note) -> tuple[str | None, str | None]:
    """(the path this side can open, its name), or (None, why not)."""
    text = (text or "").strip()
    if not text:
        return None, None
    name = Path(text.replace("\\", "/")).name
    if side == "wsl":
        if text.startswith("/"):
            linux = text
        else:
            try:
                linux = to_wsl_path(Path(text))
            except LauncherError:
                note(f"默认项目 {text} 不在 Windows 磁盘上，WSL 这边打不开它。")
                return None, None
        checked = f"{linux}/film.html"
        ident = f"{linux}/.film/id"
        script = (
            f"if [ -d {shlex.quote(linux)} ] && "
            f"{{ [ -f {shlex.quote(checked)} ] || [ -f {shlex.quote(ident)} ]; }}; "
            "then echo yes; else echo no; fi"
        )
        result = run_wsl(distro, script, timeout=60)
        if "yes" not in (result.stdout or ""):
            note(f"默认项目 {text} 在 WSL 里找不到（或不是一个 OpenFilm 项目），这次先不自动打开。")
            return None, None
        return linux, name
    path = Path(text)
    if not (path.is_dir() and is_project(path)):
        note(f"默认项目 {text} 找不到（或不是一个 OpenFilm 项目），这次先不自动打开。")
        return None, None
    return str(path), name


def make_plan(
    repo: Path,
    branch: str,
    mode: str,
    no_build: bool,
    note,
    reserved: set[int] | None = None,
    side: str = "windows",
    distro: str = "",
    default_project: str = "",
) -> dict:
    if side == "wsl":
        distro = wsl_distro(distro)
        worktree, created = ensure_wsl_checkout(repo, branch, distro, note)
        port = web_port(branch, reserved, WEB_PORT_BASE_WSL) if mode == "web" else None
        lane = lane_for(branch, "wsl") if mode == "desktop" else None
        pnpm = ""
    else:
        worktree, created = ensure_worktree(repo, branch, note)
        port = web_port(branch, reserved) if mode == "web" else None
        lane = lane_for(branch) if mode == "desktop" else None
        pnpm = find_pnpm()
    build_forced = False
    if mode == "desktop":
        no_build, build_forced = check_desktop_build(worktree, no_build, note)
    project, project_name = project_for_side(default_project, side, distro, note)
    plan = {
        "repo": str(repo),
        "branch": branch,
        "mode": mode,
        "side": side,
        "distro": distro,
        "worktree": str(worktree),
        "worktree_created": created,
        "port": port,
        "lane": lane,
        "no_build": bool(no_build),
        "build_forced": build_forced,
        "pnpm": pnpm,
        "install_needed": not (worktree / "node_modules" / ".modules.yaml").is_file(),
        "project": project,
        "project_name": project_name,
        # the launcher opens the browser itself, at the project, once Studio is up
        "no_browser": bool(project) and mode == "web",
    }
    if side == "wsl":
        plan["script_path"] = str(write_wsl_script(plan))
    else:
        plan["cmd_path"] = str(write_cmd(plan))
    return plan


def preview_plan(
    repo: Path,
    branch: str,
    mode: str,
    side: str = "windows",
    distro: str = "",
    default_project: str = "",
) -> dict:
    """What a launch would do, without creating or starting anything."""
    if side == "wsl":
        distro = wsl_distro(distro)
        reuse_main = current_branch(repo) == branch
        worktree = Path(repo) if reuse_main else wsl_worktree_path(repo, branch)
        port = web_port(branch, base=WEB_PORT_BASE_WSL) if mode == "web" else None
        lane = lane_for(branch, "wsl") if mode == "desktop" else None
        pnpm = ""
    else:
        worktree = Path(repo) / ".worktrees" / branch
        reuse_main = False
        port = web_port(branch) if mode == "web" else None
        lane = lane_for(branch) if mode == "desktop" else None
        pnpm = find_pnpm()
    plan = {
        "repo": str(repo),
        "branch": branch,
        "mode": mode,
        "side": side,
        "distro": distro,
        "worktree": str(worktree),
        "reuse_main_checkout": reuse_main,
        "worktree_exists": worktree.is_dir(),
        "detached_copy_needed": (
            False if side == "wsl" else branch_checked_out_elsewhere(repo, branch)
        ),
        "port": port,
        "lane": lane,
        "pnpm": pnpm,
        "install_needed": not (worktree / "node_modules" / ".modules.yaml").is_file(),
    }
    project, project_name = project_for_side(default_project, side, distro, lambda _text: None)
    plan["project"] = project
    plan["project_name"] = project_name
    if mode == "desktop":
        plan["desktop_build_missing"] = desktop_build_missing(worktree)
        extra = " --no-build"
    else:
        extra = ""
    if side == "wsl":
        plan["command"] = (
            f'wsl.exe -d {distro} -e bash "<temp>/{branch_safe(branch)}-{mode}-wsl.sh"'
        )
    elif mode == "web":
        plan["command"] = f'"{pnpm}" --filter openfilm exec node scripts/dev.mjs'
    else:
        plan["command"] = (
            f'"{pnpm}" --filter @openfilm/desktop exec node scripts/start.mjs '
            f"--lane {plan['lane']}{extra}"
        )
    return plan


def branch_safe(branch: str) -> str:
    """The branch as part of a generated file's name."""
    return re.sub(r"[^A-Za-z0-9._-]+", "_", branch) or "branch"


def write_cmd(plan: dict) -> Path:
    """A small .cmd run in its own console: install once, then start, keep logs."""
    pnpm = plan["pnpm"]
    safe = branch_safe(plan["branch"])
    cmd_path = Path(tempfile.gettempdir()) / "openfilm-launcher" / f"{safe}-{plan['mode']}.cmd"
    cmd_path.parent.mkdir(parents=True, exist_ok=True)

    lines = [
        "@echo off",
        "setlocal",
        f"title OpenFilm - {safe} - {plan['mode']}",
        f'cd /d "{plan["worktree"]}"',
        "if errorlevel 1 (",
        "  echo [launcher] Cannot enter the worktree.",
        "  pause",
        "  exit /b 1",
        ")",
        f'set "PATH={Path(pnpm).parent};%PATH%"',
    ]
    if plan.get("port"):
        lines.append(f'set "OPENFILM_STUDIO_PORT={plan["port"]}"')
    if plan.get("no_browser"):
        lines.append('set "OPENFILM_NO_BROWSER=1"')
    lines += [
        'if not exist "node_modules\\.modules.yaml" (',
        "  echo [launcher] First run for this branch: pnpm install. This can take a few minutes.",
        f'  call "{pnpm}" install',
        "  if errorlevel 1 (",
        "    echo [launcher] pnpm install failed. See the messages above.",
        "    pause",
        "    exit /b 1",
        "  )",
        ")",
    ]
    if plan["mode"] == "web":
        lines.append(f'call "{pnpm}" --filter openfilm exec node scripts/dev.mjs')
    else:
        extra = " --no-build" if plan.get("no_build") else ""
        lines.append(
            f'call "{pnpm}" --filter @openfilm/desktop exec node scripts/start.mjs '
            f"--lane {plan['lane']}{extra}"
        )
    lines += [
        "",
        "echo.",
        "echo [launcher] The environment stopped. This window can be closed.",
        "pause",
    ]
    with cmd_path.open("w", encoding="utf-8", newline="\r\n") as handle:
        handle.write("\n".join(lines) + "\n")
    return cmd_path


def write_wsl_script(plan: dict) -> Path:
    """The start script for the WSL side: install once, then start, keep the console."""
    safe = branch_safe(plan["branch"])
    script_path = (
        Path(tempfile.gettempdir()) / "openfilm-launcher" / f"{safe}-{plan['mode']}-wsl.sh"
    )
    script_path.parent.mkdir(parents=True, exist_ok=True)
    worktree = to_wsl_path(Path(plan["worktree"]))
    pidfile = f".dev/launcher-{plan['mode']}.pid"
    lines = [
        "#!/usr/bin/env bash",
        "# Generated by the OpenFilm launcher: the WSL-side start. Safe to delete.",
        "set -u",
        "# No prompt when the console is gone (stdin is not a terminal).",
        "pause() { if [ -t 0 ]; then read -r -p 'Press Enter to close.' _; fi; }",
        f"cd '{worktree}' || {{ echo '[launcher] Cannot enter the worktree.'; pause; exit 1; }}",
        "if ! command -v pnpm >/dev/null 2>&1; then",
        "  echo '[launcher] pnpm is not in PATH inside WSL.'",
        "  pause",
        "  exit 1",
        "fi",
        'if [ ! -f "node_modules/.modules.yaml" ]; then',
        "  echo '[launcher] First run for this branch in WSL: pnpm install. This can take a few minutes.'",
        "  if ! pnpm install; then",
        "    echo '[launcher] pnpm install failed. See the messages above.'",
        "    pause",
        "    exit 1",
        "  fi",
        "fi",
    ]
    if plan.get("port"):
        lines.append(f"export OPENFILM_STUDIO_PORT={plan['port']}")
    if plan.get("no_browser"):
        lines.append("export OPENFILM_NO_BROWSER=1")
    command = "pnpm --filter openfilm exec node scripts/dev.mjs"
    if plan["mode"] == "desktop":
        extra = " --no-build" if plan.get("no_build") else ""
        command = (
            "pnpm --filter @openfilm/desktop exec node scripts/start.mjs "
            f"--lane {plan['lane']}{extra}"
        )
    lines += [
        'mkdir -p .dev',
        f'PIDFILE="{pidfile}"',
        'rm -f "$PIDFILE"',
        "# The app gets its own session, so its pid file names the whole tree even",
        "# if this shell or the console goes away; stop reads that file and TERMs",
        "# the session, and this shell's traps do the same on Ctrl+C or a hangup.",
        "cleanup() {",
        "  trap - INT TERM HUP",
        '  app=$(cat "$PIDFILE" 2>/dev/null)',
        '  if [ -n "$app" ]; then kill -TERM -- "-$app" 2>/dev/null; fi',
        "  kill -TERM 0 2>/dev/null",
        "}",
        "trap cleanup INT TERM HUP",
        f"setsid --fork --wait bash -c 'echo $$ > \"$1\"; shift; exec \"$@\"' _ \"$PIDFILE\" {command} &",
        'child=$!',
        'wait "$child"',
        'rm -f "$PIDFILE"',
        "trap - INT TERM HUP",
        "echo",
        "echo '[launcher] The environment stopped. This window can be closed.'",
        "pause",
    ]
    with script_path.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines) + "\n")
    return script_path


def spawn(plan: dict) -> subprocess.Popen:
    if os.name != "nt":
        raise LauncherError("这个启动器目前只支持 Windows。")
    if plan.get("side") == "wsl":
        if not WSL_EXE:
            raise LauncherError("找不到 wsl.exe。")
        command = [
            WSL_EXE,
            "-d",
            plan["distro"],
            "-e",
            "bash",
            to_wsl_path(Path(plan["script_path"])),
        ]
        what = "WSL 控制台"
    else:
        command = ["cmd.exe", "/c", plan["cmd_path"]]
        what = "控制台"
    try:
        return subprocess.Popen(
            command,
            cwd=plan["worktree"],
            creationflags=subprocess.CREATE_NEW_CONSOLE,
        )
    except OSError as exc:
        raise LauncherError(f"打开{what}失败：{exc}") from exc


# ---------------------------------------------------------- the project


def run_json_path(plan: dict) -> str:
    """Where the launched Studio advertises itself (`{pid, origin, key}`).

    `pnpm --filter openfilm` runs dev.mjs in packages/openfilm, and dev.mjs
    keeps its .dev/ beside itself, not at the worktree's root.
    """
    if plan["mode"] == "web":
        return str(Path(plan["worktree"]) / "packages" / "openfilm" / ".dev" / "home" / "run.json")
    home = wsl_home(plan["distro"]) if plan.get("side") == "wsl" else str(windows_home())
    return f"{home}/.openfilm-dev-{plan['lane']}/run.json"


def read_run_json(plan: dict) -> dict | None:
    at = run_json_path(plan)
    try:
        if plan.get("side") == "wsl":
            linux = at if at.startswith("/") else to_wsl_path(Path(at))
            script = f"cat {shlex.quote(linux)} 2>/dev/null"
            text = (run_wsl(plan["distro"], script, timeout=60).stdout or "").strip()
        else:
            text = Path(at).read_text(encoding="utf-8").strip()
        data = json.loads(text)
    except (OSError, json.JSONDecodeError, LauncherError):
        return None
    if not isinstance(data, dict) or not data.get("origin") or not data.get("key"):
        return None
    return data


def post_open(plan: dict, project: str) -> dict:
    """Studio's /api/open, the call `openfilm open` makes: {project, url, pages}."""
    run = read_run_json(plan)
    if not run:
        raise LauncherError("Studio 还没开始监听（还没写出 run.json）。")
    origin = str(run["origin"]).rstrip("/")
    request = urllib.request.Request(
        origin + "/api/open",
        data=json.dumps({"path": project, "fallback": 0, "now": False}).encode("utf-8"),
        headers={"content-type": "application/json", "x-studio-key": str(run["key"])},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        answer = json.loads(response.read().decode("utf-8"))
    return answer if isinstance(answer, dict) else {}


def open_default_project(plan: dict, done, timeout: float = 1800, alive=None) -> None:
    """Wait for the launched Studio, then open the plan's project in it.

    `done(ok, detail)` gets a sentence for the person when it is over. A page
    already open (the desktop window) switches to the project; for the web
    version the launcher opens the browser itself, at the project, so the
    browser works the same from Windows and from WSL. `alive` says whether the
    console is still there, so a stopped session is not waited on.
    """
    project = plan.get("project")
    if not project:
        return
    deadline = time.time() + timeout
    trouble = "Studio 一直没有启动。"
    while time.time() < deadline:
        if alive is not None and not alive():
            done(False, "启动它的控制台已经关闭。")
            return
        try:
            answer = post_open(plan, project)
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                said = json.loads(exc.read().decode("utf-8"))
                detail = str(said.get("error") or "") if isinstance(said, dict) else ""
            except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                pass
            done(False, detail or f"Studio 拒绝了这次打开（HTTP {exc.code}）。")
            return
        except (LauncherError, urllib.error.URLError, OSError, json.JSONDecodeError) as exc:
            trouble = str(getattr(exc, "reason", exc))
            time.sleep(2)
            continue
        if plan["mode"] == "web":
            url = str(answer.get("url") or "")
            if url:
                webbrowser.open(url)
            done(True, "")
            return
        # The desktop window's page switches as it hears the event; before it
        # connects the event goes nowhere, so ask again until it is there.
        if int(answer.get("pages") or 0) > 0:
            done(True, "")
            return
        time.sleep(2)
    done(False, trouble)


def stop_wsl_session(plan: dict) -> None:
    """TERM the app's session from its pid file, then the script that started it."""
    pidfile = to_wsl_path(Path(plan["worktree"]) / ".dev" / f"launcher-{plan['mode']}.pid")
    name = Path(plan["script_path"]).name if plan.get("script_path") else ""
    pattern = "[o]penfilm-launcher"  # never matches these words in the command itself
    if name:
        pattern = "[" + re.escape(name[0]) + "]" + re.escape(name[1:])
    script = (
        f"p=$(cat '{pidfile}' 2>/dev/null); "
        'if [ -n "$p" ]; then kill -TERM -- "-$p" 2>/dev/null; fi; '
        f"pkill -TERM -f '{pattern}' 2>/dev/null; "
        f"rm -f '{pidfile}'; "
        "true"
    )
    try:
        run_wsl(plan["distro"], script, timeout=60)
    except LauncherError:
        pass


# ------------------------------------------------------------------- GUI


class LauncherApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.config = load_config()
        self.events: queue.Queue = queue.Queue()
        self.sessions: list[dict] = []
        self.branch_names: list[str] = []
        self.busy = False
        self._build_ui()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close)
        self.root.after(100, self._pump)
        self.refresh_branches(first=True)

    # -- layout

    def _build_ui(self) -> None:
        self.root.title(APP_NAME)
        self.root.geometry("790x650")
        self.root.minsize(700, 590)

        try:
            dpi = self.root.winfo_fpixels("1i")
            self.root.tk.call("tk", "scaling", dpi / 72.0)
        except tk.TclError:
            pass
        for name in ("TkDefaultFont", "TkTextFont", "TkMenuFont"):
            try:
                tkfont.nametofont(name).configure(family="Microsoft YaHei UI", size=10)
            except tk.TclError:
                pass
        icon = BUNDLE_DIR / "icon.ico"
        if icon.is_file():
            try:
                self.root.iconbitmap(default=str(icon))
            except tk.TclError:
                pass

        style = ttk.Style(self.root)
        if "vista" in style.theme_names():
            style.theme_use("vista")

        outer = ttk.Frame(self.root, padding=14)
        outer.pack(fill="both", expand=True)

        ttk.Label(outer, text="OpenFilm 分支启动器", font=("Microsoft YaHei UI", 15, "bold")).pack(anchor="w")
        ttk.Label(
            outer,
            text="选一个分支和启动方式。每个分支在 .worktrees 下有独立的工作副本，可以同时运行。",
            foreground="#555555",
        ).pack(anchor="w", pady=(2, 12))

        repo_row = ttk.Frame(outer)
        repo_row.pack(fill="x")
        ttk.Label(repo_row, text="仓库：").pack(side="left")
        self.repo_var = tk.StringVar(value=str(self.config.get("repo", DEFAULT_REPO)))
        ttk.Entry(repo_row, textvariable=self.repo_var).pack(side="left", fill="x", expand=True, padx=(4, 6))
        ttk.Button(repo_row, text="选择…", command=self.choose_repo).pack(side="left")
        ttk.Button(repo_row, text="刷新分支", command=self.refresh_branches).pack(side="left", padx=(6, 0))

        project_row = ttk.Frame(outer)
        project_row.pack(fill="x", pady=(8, 0))
        ttk.Label(project_row, text="默认项目：").pack(side="left")
        self.project_var = tk.StringVar(value=str(self.config.get("defaultProject", "")))
        self.project_box = ttk.Combobox(
            project_row,
            textvariable=self.project_var,
            values=[str(item) for item in discover_projects()],
        )
        self.project_box.pack(side="left", fill="x", expand=True, padx=(4, 6))
        self.project_box.bind("<<ComboboxDropdown>>", lambda _event: self.refresh_projects())
        ttk.Button(project_row, text="选择…", command=self.choose_project).pack(side="left")
        ttk.Button(project_row, text="不打开", command=self.clear_project).pack(side="left", padx=(6, 0))
        ttk.Label(
            outer,
            text="启动后自动在 Studio 里打开这个项目（网页版直接用浏览器打开它）；留空则打开示例项目。",
            foreground="#777777",
        ).pack(anchor="w", pady=(2, 0))

        body = ttk.Frame(outer)
        body.pack(fill="both", expand=True, pady=(12, 0))

        left = ttk.LabelFrame(body, text="分支", padding=8)
        left.pack(side="left", fill="both", expand=True)
        self.branch_list = tk.Listbox(left, exportselection=False, activestyle="none", height=9)
        scroll = ttk.Scrollbar(left, orient="vertical", command=self.branch_list.yview)
        self.branch_list.configure(yscrollcommand=scroll.set)
        self.branch_list.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")
        self.branch_list.bind("<Double-Button-1>", lambda _event: self.start())

        right = ttk.LabelFrame(body, text="启动方式", padding=10)
        right.pack(side="left", fill="y", padx=(12, 0))
        side_row = ttk.Frame(right)
        side_row.pack(anchor="w")
        self.side_var = tk.StringVar(value=str(self.config.get("side", "windows")))
        ttk.Radiobutton(
            side_row, text="本机（Windows）", value="windows", variable=self.side_var,
            command=self._remember_settings,
        ).pack(side="left")
        ttk.Radiobutton(
            side_row, text="WSL", value="wsl", variable=self.side_var,
            command=self._remember_settings,
        ).pack(side="left", padx=(10, 0))
        ttk.Separator(right).pack(fill="x", pady=(8, 8))
        self.mode_var = tk.StringVar(value="web")
        ttk.Radiobutton(right, text="网页版（Studio，自动打开浏览器）", value="web", variable=self.mode_var).pack(anchor="w")
        ttk.Radiobutton(right, text="桌面版（Electron 窗口）", value="desktop", variable=self.mode_var).pack(anchor="w", pady=(6, 0))
        self.no_build_var = tk.BooleanVar(value=bool(self.config.get("desktopNoBuild")))
        ttk.Checkbutton(
            right,
            text="桌面版跳过重新构建（该分支已有构建时才生效）",
            variable=self.no_build_var,
            command=self._remember_settings,
        ).pack(anchor="w", pady=(10, 0))
        ttk.Label(
            right,
            text=(
                "Windows：每个分支在 .worktrees 下有自己的一份工作副本，依赖也是独立的；"
                "当前检出的分支用 detached 副本，不会动 D:\\openfilm 本身。\n\n"
                "WSL：当前检出的分支直接在主检出里跑（包含未提交的改动，用 WSL 里的依赖）；"
                "其他分支用 .worktrees\\wsl 下单独的副本。WSL 版有自己的端口和 lane，"
                "可以和 Windows 版同时开。\n\n"
                "网页版每个分支用独立端口；桌面版每个分支用独立 lane，"
                "所以不同分支可以同时开着。\n\n"
                "某个分支第一次启动时，会在控制台窗口里自动安装依赖"
                "（桌面版还会下载 Electron），需要几分钟。"
            ),
            foreground="#555555",
            wraplength=300,
            justify="left",
        ).pack(anchor="w", pady=(12, 10))
        self.launch_button = ttk.Button(right, text="启动环境", command=self.start)
        self.launch_button.pack(fill="x", pady=(2, 0))

        running = ttk.LabelFrame(outer, text="运行中（关掉控制台窗口，或在这里停止）", padding=8)
        running.pack(fill="x", pady=(12, 0))
        self.session_list = tk.Listbox(running, height=4, exportselection=False)
        self.session_list.pack(side="left", fill="both", expand=True)
        self.stop_button = ttk.Button(running, text="停止所选", command=self.stop_selected)
        self.stop_button.pack(side="right", padx=(10, 0))

        self.status_var = tk.StringVar(value="就绪。")
        ttk.Label(
            outer,
            textvariable=self.status_var,
            foreground="#333333",
            wraplength=740,
            justify="left",
        ).pack(anchor="w", pady=(12, 0))

    # -- branches

    def selected_branch(self) -> str | None:
        selection = self.branch_list.curselection()
        return self.branch_names[selection[0]] if selection else None

    def choose_repo(self) -> None:
        chosen = filedialog.askdirectory(
            title="选择 OpenFilm 仓库",
            initialdir=self.repo_var.get().strip() or DEFAULT_REPO,
        )
        if chosen:
            self.repo_var.set(chosen)
            self.refresh_branches()

    def refresh_projects(self) -> None:
        self.project_box.configure(values=[str(item) for item in discover_projects()])

    def choose_project(self) -> None:
        """A project folder, starting from the library Studio uses on this computer."""
        current = Path(self.project_var.get().strip()) if self.project_var.get().strip() else None
        start = str(current.parent if current and current.parent.is_dir() else library_root())
        chosen = filedialog.askdirectory(
            title="选择启动后打开的 OpenFilm 项目",
            initialdir=start,
            mustexist=True,
        )
        if chosen:
            self.project_var.set(chosen)
            self.refresh_projects()
            self._remember_settings()

    def clear_project(self) -> None:
        self.project_var.set("")
        self._remember_settings()

    def refresh_branches(self, first: bool = False) -> None:
        repo = Path(self.repo_var.get().strip() or DEFAULT_REPO)
        previous = None if first else self.selected_branch()
        try:
            branches = list_branches(repo)
        except LauncherError as exc:
            self.branch_names = []
            self.branch_list.delete(0, "end")
            self.status_var.set(str(exc))
            if not first:
                messagebox.showerror("读取分支失败", str(exc))
            return
        self.branch_names = branches
        self.branch_list.delete(0, "end")
        for branch in branches:
            self.branch_list.insert("end", branch)
        if branches:
            index = branches.index(previous) if previous in branches else 0
            self.branch_list.selection_set(index)
            self.branch_list.see(index)
        self.status_var.set(f"{repo}：{len(branches)} 个本地分支。")

    def _remember_settings(self) -> None:
        self.config["repo"] = self.repo_var.get().strip() or DEFAULT_REPO
        self.config["desktopNoBuild"] = bool(self.no_build_var.get())
        self.config["side"] = self.side_var.get()
        self.config["defaultProject"] = self.project_var.get().strip()
        save_config(self.config)

    # -- launch

    def start(self) -> None:
        if self.busy:
            return
        branch = self.selected_branch()
        if not branch:
            messagebox.showinfo("选择一个分支", "先在左边的列表里选一个分支。")
            return
        repo = Path(self.repo_var.get().strip() or DEFAULT_REPO)
        if not repo.is_dir():
            messagebox.showerror("仓库不存在", f"找不到目录：\n{repo}")
            return
        mode = self.mode_var.get()
        side = self.side_var.get()
        no_build = bool(self.no_build_var.get())
        self._remember_settings()
        self.busy = True
        self.launch_button.state(["disabled"])
        side_label = SIDE_LABELS.get(side, side)
        self.status_var.set(f"正在准备 {branch}（{side_label}，{MODE_LABELS.get(mode, mode)}）…")
        reserved: set[int] = set()
        for session in self.sessions:
            port = session["plan"].get("port")
            if port:
                reserved.update((port, port + 1, port + 2))
        threading.Thread(
            target=self._launch_worker,
            args=(
                repo,
                branch,
                mode,
                no_build,
                reserved,
                side,
                str(self.config.get("wslDistro", "")),
                self.project_var.get().strip(),
            ),
            daemon=True,
        ).start()

    def _launch_worker(
        self,
        repo: Path,
        branch: str,
        mode: str,
        no_build: bool,
        reserved: set[int],
        side: str,
        distro: str,
        default_project: str,
    ) -> None:
        try:
            plan = make_plan(
                repo,
                branch,
                mode,
                no_build,
                lambda text: self.events.put(("status", text)),
                reserved,
                side,
                distro,
                default_project,
            )
            self.events.put(("status", "正在打开控制台…"))
            process = spawn(plan)
            self.events.put(("launched", plan, process))
        except LauncherError as exc:
            self.events.put(("error", str(exc)))
        except Exception as exc:  # noqa: BLE001 - shown to the person
            self.events.put(("error", f"{type(exc).__name__}: {exc}"))

    def _pump(self) -> None:
        try:
            while True:
                self._handle(self.events.get_nowait())
        except queue.Empty:
            pass
        self.root.after(100, self._pump)

    def _handle(self, item: tuple) -> None:
        kind = item[0]
        if kind == "status":
            self.status_var.set(item[1])
        elif kind == "error":
            self.busy = False
            self.launch_button.state(["!disabled"])
            self.status_var.set("启动失败。")
            messagebox.showerror("启动失败", item[1])
        elif kind == "launched":
            plan, process = item[1], item[2]
            self.busy = False
            self.launch_button.state(["!disabled"])
            self._add_session(plan, process)
            detail = f"端口 {plan['port']}" if plan.get("port") else f"lane {plan['lane']}"
            forced = "（这个分支没有现成构建，已改为完整构建一次）" if plan.get("build_forced") else ""
            where = (
                f"WSL {plan.get('distro')}"
                if plan.get("side") == "wsl"
                else SIDE_LABELS["windows"]
            )
            soon = (
                f" Studio 启动后会打开项目 {plan['project_name']}。"
                if plan.get("project")
                else ""
            )
            self.status_var.set(
                f"已启动 {plan['branch']}（{where}，{MODE_LABELS[plan['mode']]}，{detail}）{forced}。{soon}"
                "控制台窗口里有日志；关掉它或点“停止所选”就能停止。"
            )
            threading.Thread(target=self._watch, args=(process,), daemon=True).start()
            if plan.get("project"):
                threading.Thread(
                    target=self._open_project_worker, args=(plan, process), daemon=True
                ).start()
        elif kind == "project":
            plan, ok, detail = item[1], item[2], item[3]
            name = plan.get("project_name") or "默认项目"
            if ok:
                self.status_var.set(f"已为 {plan['branch']} 打开项目 {name}。")
            else:
                self.status_var.set(
                    f"已启动 {plan['branch']}，但没能自动打开项目 {name}：{detail}"
                )
        elif kind == "ended":
            self._remove_session(item[1])

    def _watch(self, process: subprocess.Popen) -> None:
        process.wait()
        self.events.put(("ended", process))

    def _open_project_worker(self, plan: dict, process: subprocess.Popen) -> None:
        def done(ok: bool, detail: str) -> None:
            self.events.put(("project", plan, ok, detail))

        try:
            open_default_project(
                plan, done, alive=lambda: process.poll() is None
            )
        except Exception as exc:  # noqa: BLE001 - shown to the person
            done(False, f"{type(exc).__name__}: {exc}")

    # -- sessions

    def _session_line(self, session: dict) -> str:
        plan = session["plan"]
        detail = f"端口 {plan['port']}" if plan.get("port") else f"lane {plan['lane']}"
        side = "WSL" if plan.get("side") == "wsl" else "Windows"
        return f"{plan['branch']}  ·  {side}  ·  {MODE_LABELS[plan['mode']]}  ·  {detail}"

    def _add_session(self, plan: dict, process: subprocess.Popen) -> None:
        self.sessions.append({"plan": plan, "process": process})
        self._render_sessions()

    def _remove_session(self, process: subprocess.Popen) -> None:
        self.sessions = [s for s in self.sessions if s["process"] is not process]
        self._render_sessions()

    def _render_sessions(self) -> None:
        self.session_list.delete(0, "end")
        for session in self.sessions:
            self.session_list.insert("end", self._session_line(session))

    def stop_selected(self) -> None:
        selection = self.session_list.curselection()
        if not selection:
            return
        session = self.sessions[selection[0]]
        try:
            self._stop_session(session)
            self.status_var.set(f"已停止 {session['plan']['branch']}。")
        except (OSError, subprocess.TimeoutExpired) as exc:
            messagebox.showerror("停止失败", str(exc))

    def _stop_session(self, session: dict) -> None:
        plan = session["plan"]
        if plan.get("side") == "wsl":
            stop_wsl_session(plan)
        subprocess.run(
            ["taskkill", "/PID", str(session["process"].pid), "/T", "/F"],
            capture_output=True,
            timeout=30,
            creationflags=CREATE_NO_WINDOW,
        )

    def _stop_all(self) -> None:
        for session in list(self.sessions):
            try:
                self._stop_session(session)
            except (OSError, subprocess.TimeoutExpired):
                pass

    def _on_close(self) -> None:
        if self.sessions:
            answer = messagebox.askyesnocancel(
                "退出",
                f"还有 {len(self.sessions)} 个环境在运行。\n\n"
                "是：停止它们并退出\n"
                "否：让它们继续运行，只关闭启动器\n"
                "取消：不退出",
            )
            if answer is None:
                return
            if answer:
                self._stop_all()
        self.root.destroy()


# ------------------------------------------------------------------- CLI


def arg_value(args: list[str], name: str, default: str | None = None) -> str | None:
    if name in args:
        index = args.index(name)
        if index + 1 < len(args):
            return args[index + 1]
    return default


def emit(text: str) -> None:
    """stdout when there is one; otherwise a file beside the exe (windowed build)."""
    if sys.stdout is not None:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
        return
    try:
        (APP_DIR / "last-plan.txt").write_text(text + "\n", encoding="utf-8")
    except OSError:
        pass


def enable_windows_dpi() -> None:
    if os.name != "nt":
        return
    try:
        from ctypes import windll

        try:
            windll.shcore.SetProcessDpiAwareness(1)
        except Exception:  # noqa: BLE001 - older Windows
            windll.user32.SetProcessDPIAware()
        try:
            windll.shell32.SetCurrentProcessExplicitAppUserModelID("dev.openfilm.launcher")
        except Exception:  # noqa: BLE001
            pass
    except Exception:  # noqa: BLE001
        pass


def main(argv: list[str]) -> int:
    enable_windows_dpi()
    repo = Path(arg_value(argv, "--repo") or load_config().get("repo") or DEFAULT_REPO)

    if "--list-branches" in argv:
        try:
            payload = {"repo": str(repo), "branches": list_branches(repo)}
        except LauncherError as exc:
            emit(json.dumps({"repo": str(repo), "error": str(exc)}, ensure_ascii=False, indent=2))
            return 1
        emit(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if "--plan" in argv:
        branch = arg_value(argv, "--branch")
        mode = arg_value(argv, "--mode", "web")
        side = arg_value(argv, "--side", "windows")
        distro = arg_value(argv, "--distro", "") or ""
        if not branch:
            emit("--plan needs --branch <name> [--mode web|desktop] [--side windows|wsl]")
            return 2
        if mode not in MODE_LABELS:
            emit(f"unknown --mode {mode!r}; use web or desktop")
            return 2
        if side not in SIDE_LABELS:
            emit(f"unknown --side {side!r}; use windows or wsl")
            return 2
        project = arg_value(argv, "--project", str(load_config().get("defaultProject", ""))) or ""
        try:
            payload = preview_plan(repo, branch, mode, side, distro, project)
        except LauncherError as exc:
            emit(json.dumps({"error": str(exc)}, ensure_ascii=False, indent=2))
            return 1
        emit(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    root = tk.Tk()
    LauncherApp(root)
    root.mainloop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
