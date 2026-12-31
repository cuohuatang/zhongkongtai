"""DSH Host 常驻角色池（方案 A 增量模块 · 源码优先、不重写）。

在既有 chief Host（/dsbot/，由 server/dsbot_bridge.py 管理）之外，额外 fork
同一份原生 scripts/dsbot_host.mjs -> third_party/DS-Bot-feicraft/app/src/host.mjs，
每个角色拥有独立 DSH_HOME / 端口 / token / 运行时目录，互不干扰、并行运行。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import subprocess
from pathlib import Path
from urllib.parse import parse_qsl, urlparse

from fastapi import APIRouter, Depends, Request
from fastapi.responses import RedirectResponse

from . import dsbot_bridge
from .config import ROOT

router = APIRouter()
LAUNCHER = ROOT / "scripts" / "dsbot_host.mjs"
HOST_ENTRY = ROOT / "third_party" / "DS-Bot-feicraft" / "app" / "src" / "host.mjs"
UI_DIST = ROOT / "third_party" / "DS-Bot-feicraft" / "app" / "ui" / "dist"
RUNTIME = ROOT / "third_party" / "DS-Bot-feicraft" / ".ds-bot-runtime"
HOSTS_DIR = Path(os.environ.get("ZK_DSBOT_HOSTS_DIR") or (ROOT / "data" / "dsbot-hosts"))

ROLE_DESC = {
    "ops": "设备舰队 · 远控 · 电源（并行运维）",
    "team": "BOT 团队 · 群聊 · 定时任务（独立会话空间）",
    "sandbox": "插件安装 · 模型测试（故障隔离）",
}
ROLE_RE = re.compile(r"^[a-z][a-z0-9-]{0,23}$")


class RoleHost:
    def __init__(self, role: str):
        self.role = role
        self.data_dir = HOSTS_DIR / role
        self.runtime_dir = RUNTIME / role
        self._proc: subprocess.Popen | None = None
        self._reader: asyncio.Task | None = None
        self._lock = asyncio.Lock()
        self.state: dict = {
            "role": role, "desc": ROLE_DESC.get(role, ""), "ready": False,
            "base": "", "token": "", "pid": 0, "error": "",
            "entry": f"/dsbot/hosts/{role}/", "mcp": f"/dsbot/hosts/{role}/mcp",
            "data_dir": str(self.data_dir), "version": "0.4.15",
        }

    def summary(self) -> dict:
        return {k: v for k, v in self.state.items() if k != "token"}

    async def _read_lines(self, proc: subprocess.Popen) -> None:
        loop = asyncio.get_running_loop()
        try:
            while True:
                line = await loop.run_in_executor(None, proc.stdout.readline)
                if not line:
                    break
                line = line.decode("utf-8", "replace").strip()
                if line.startswith("DSBOT_MSG "):
                    try:
                        msg = json.loads(line[len("DSBOT_MSG "):])
                    except Exception:
                        continue
                    if msg.get("type") == "ready":
                        url = urlparse(msg.get("url") or "")
                        token = dict(parse_qsl(url.query)).get("token", "")
                        self.state.update({"base": f"{url.scheme}://{url.netloc}", "token": token,
                                           "ready": True, "pid": proc.pid, "error": ""})
                    elif msg.get("type") == "fatal":
                        self.state["error"] = str(msg.get("error") or msg)
                elif line.startswith("DSBOT_EXIT "):
                    self.state["ready"] = False
        except asyncio.CancelledError:
            return
        except Exception as e:
            self.state["error"] = str(e)
        finally:
            if proc.poll() is not None:
                self.state["ready"] = False

    async def start(self, timeout: float = 45.0, data_dir=None) -> dict:
        async with self._lock:
            target_dir = Path(data_dir) if data_dir is not None else self.data_dir
            if self.state["ready"] and self.state["base"] and self.state.get("data_dir") == str(target_dir):
                return self.summary()
            if self.state["ready"]:
                await self.stop()
            self.data_dir = target_dir
            self.state["data_dir"] = str(self.data_dir)
            if not (LAUNCHER.exists() and HOST_ENTRY.exists() and (UI_DIST / "index.html").exists()):
                self.state["error"] = "DS-Bot 原生源码或构建产物缺失"
                return self.summary()
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self.runtime_dir.mkdir(parents=True, exist_ok=True)
            env = os.environ.copy()
            env.update({
                "ZK_DSBOT_DATA": str(self.data_dir),
                "ZK_DSBOT_PORT": "0",
                "DS_BOT_RUNTIME_DIR": str(self.runtime_dir),
                "DS_BOT_APP": "1",
                "DS_BOT_APP_VERSION": "0.4.15",
                "DS_BOT_UI_DIR": str(UI_DIST),
            })
            try:
                self._proc = subprocess.Popen(
                    ["node", str(LAUNCHER)], cwd=str(ROOT), env=env,
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    text=False, start_new_session=True,
                )
                self._reader = asyncio.create_task(self._read_lines(self._proc))
                steps = int(timeout / 0.5)
                for _ in range(steps):
                    if (self.state["ready"] and self.state["base"]) or self._proc.poll() is not None:
                        break
                    await asyncio.sleep(0.5)
                if not (self.state["ready"] and self.state["base"]):
                    self.state["error"] = self.state.get("error") or f"Host {self.role} 未在 {timeout:.0f}s 内就绪"
            except Exception as e:
                self.state["error"] = str(e)
            return self.summary()

    async def stop(self) -> dict:
        if self._reader:
            self._reader.cancel()
            self._reader = None
        proc = self._proc
        self._proc = None
        if proc:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except Exception:
                try:
                    proc.terminate()
                except Exception:
                    pass
            try:
                await asyncio.to_thread(proc.wait, 5)
            except Exception:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                except Exception:
                    pass
        self.state.update({"ready": False, "base": "", "token": "", "pid": 0})
        return self.summary()


def _check_auth(password: str | None = None):
    """延迟导入既有鉴权，避免循环依赖；状态查询公开，启停操作需鉴权。"""
    from .main import check_auth
    return check_auth(password)


_POOLS: dict[str, RoleHost] = {}


def _default_roles() -> list[str]:
    raw = os.environ.get("ZK_DSBOT_ROLES", "ops,team,sandbox")
    return [r.strip() for r in raw.split(",") if ROLE_RE.match(r.strip())]


def pools() -> dict[str, RoleHost]:
    for role in _default_roles():
        _POOLS.setdefault(role, RoleHost(role))
    return _POOLS


def get(role: str) -> RoleHost | None:
    return pools().get(role)


async def start_all(data_dirs: dict[str, str] | None = None) -> list[dict]:
    # 三个角色 Host 并行启动：串行会让整体就绪耗时叠加到 135s 以上
    roles = list(pools().items())
    results = await asyncio.gather(
        *[host.start(data_dir=(data_dirs or {}).get(role)) for role, host in roles],
        return_exceptions=True,
    )
    out: list[dict] = []
    for (role, _host), res in zip(roles, results):
        if isinstance(res, BaseException):
            out.append({"role": role, "ready": False, "error": str(res)})
        else:
            out.append(res)
    return out


async def stop_all() -> None:
    for host in list(_POOLS.values()):
        await host.stop()


@router.get("/api/dsbot/hosts")
def list_hosts():
    chief = dsbot_bridge.state()
    rows = [{
        "role": "chief", "desc": "主控 · 审批 · 编排（原 /dsbot/ 入口不变）",
        "ready": chief.get("ready", False), "pid": chief.get("pid", 0),
        "entry": "/dsbot/", "mcp": "/dsbot/mcp",
        "data_dir": chief.get("data_dir") or os.environ.get("ZK_DSBOT_DATA") or str(ROOT / "data" / "dsbot-home"),
        "version": chief.get("version", "0.4.15"), "error": chief.get("error", ""),
    }]
    rows.extend(h.summary() for h in pools().values())
    return {"ok": True, "hosts": rows, "count": len(rows), "ready_count": sum(1 for r in rows if r["ready"])}


@router.post("/api/dsbot/hosts/{role}/start", dependencies=[Depends(_check_auth)])
async def start_host(role: str):
    host = get(role)
    if not host:
        return {"ok": False, "error": f"未知角色 Host：{role}"}
    return {"ok": True, "host": await host.start()}


@router.post("/api/dsbot/hosts/{role}/stop", dependencies=[Depends(_check_auth)])
async def stop_host(role: str):
    host = get(role)
    if not host:
        return {"ok": False, "error": f"未知角色 Host：{role}"}
    return {"ok": True, "host": await host.stop()}


@router.get("/dsbot/hosts/{role}")
def host_root_redirect(role: str):
    if not get(role):
        return {"ok": False, "error": "未知角色 Host"}
    return RedirectResponse(f"/dsbot/hosts/{role}/")


@router.api_route("/dsbot/hosts/{role}/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
async def host_proxy(role: str, path: str, request: Request):
    """同源代理指定角色 Host（复用 dsbot_bridge.proxy_to，行为与 chief 一致）。"""
    host = get(role)
    if not host:
        return {"ok": False, "error": f"未知角色 Host：{role}"}
    return await dsbot_bridge.proxy_to(host.state, path, request, prefix=f"/dsbot/hosts/{role}")
