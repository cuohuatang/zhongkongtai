"""在线版本检查与更新（V0.0.5）。

原则：
- 当前版本读仓库根 VERSION 文件（四方同步的唯一事实来源）
- 远端最新版本查 GitHub Release（存在本地 token 时自动带认证，避免 403）
- 更新 = git fetch + checkout 最新 tag + pip install + 自动重启，全程通过 WebSocket 推送百分比进度
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

import httpx

ROOT = Path(__file__).resolve().parent.parent
VERSION_FILE = ROOT / "VERSION"
REPO = "cuohuatang/zhongkongtai"

_progress_lock = threading.Lock()
_updating = False


def read_version() -> str:
    try:
        return VERSION_FILE.read_text(encoding="utf-8").strip() or "V0.0.0"
    except OSError:
        return "V0.0.0"


def _ver_tuple(v: str) -> tuple[int, ...]:
    m = re.findall(r"\d+", v)
    return tuple(int(x) for x in m) if m else (0,)


def check_remote() -> dict[str, Any]:
    """返回 {latest, update_available, error}。"""
    current = read_version()
    try:
        headers = {"Accept": "application/vnd.github+json"}
        tok = os.environ.get("GITHUB_TOKEN", "").strip()
        tok_file = Path.home() / ".zk_github_token"
        if not tok and tok_file.exists():
            tok = tok_file.read_text(encoding="utf-8", errors="ignore").strip()
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        r = httpx.get(
            f"https://api.github.com/repos/{REPO}/releases/latest",
            headers=headers,
            timeout=3,
        )
        if r.status_code == 200:
            latest = str(r.json().get("tag_name", "")).strip()
            ok = bool(latest) and _ver_tuple(latest) > _ver_tuple(current)
            return {"current": current, "latest": latest, "update_available": ok, "error": None}
        return {"current": current, "latest": None, "update_available": False,
                "error": f"GitHub API {r.status_code}"}
    except Exception as e:  # 网络不通时静默降级，不打扰主界面
        return {"current": current, "latest": None, "update_available": False, "error": str(e)}


def _run(cmd: list[str], cwd: Path | None = None) -> tuple[bool, str]:
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=600)
        return r.returncode == 0, (r.stdout + r.stderr).strip()[-500:]
    except Exception as e:
        return False, str(e)


def _notify(cb: Callable, percent: int, message: str, status: str = "progress") -> None:
    payload = {"type": "update", "status": status, "percent": percent, "message": message}
    cb(payload)


def perform_update(broadcast: Callable[..., None]) -> None:
    """后台线程执行更新，百分比通过 broadcast 推给所有前端。"""
    global _updating
    with _progress_lock:
        if _updating:
            return
        _updating = True
    try:
        target = check_remote()
        if not target.get("update_available"):
            _notify(broadcast, 100, target.get("error") or "已是最新版本", "done")
            return
        tag = target["latest"]
        _notify(broadcast, 5, f"发现新版本 {tag}，开始更新…")

        if shutil.which("git") is None:
            _notify(broadcast, 100, "未检测到 git，请手动下载源码包更新", "failed")
            return

        _notify(broadcast, 15, "正在拉取远端代码…")
        ok, out = _run(["git", "fetch", "--tags", "origin"], cwd=ROOT)
        if not ok:
            _notify(broadcast, 100, f"git fetch 失败：{out}", "failed")
            return

        _notify(broadcast, 35, f"正在切换到 {tag} …")
        ok, out = _run(["git", "checkout", tag], cwd=ROOT)
        if not ok:
            _notify(broadcast, 100, f"git checkout 失败：{out}", "failed")
            return

        py = shutil.which("python3") or shutil.which("python")
        if py:
            _notify(broadcast, 55, "正在安装/更新依赖…")
            _run([py, "-m", "pip", "install", "-r", "requirements.txt",
                  "--quiet", "--break-system-packages"], cwd=ROOT)

        _notify(broadcast, 80, "写入版本号…")
        try:
            VERSION_FILE.write_text(tag + "\n", encoding="utf-8")
        except OSError:
            pass

        _notify(broadcast, 95, "更新完成，正在重启服务…")
        _notify(broadcast, 100, f"已更新到 {tag}", "done")
        _restart_server()
    finally:
        with _progress_lock:
            _updating = False


def _restart_server() -> None:
    """用 execv 原地重启，前端 WS 会自动重连。"""
    py = shutil.which("python3") or shutil.which("python")
    if not py:
        return
    import os
    import sys
    os.execv(py, [py, "-m", "server.main"] + sys.argv[1:])
