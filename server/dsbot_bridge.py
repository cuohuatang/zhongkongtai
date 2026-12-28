"""DS-Bot 原生前后端整体桥接（源码优先、不重写）。

直接启动 third_party/DS-Bot-feicraft 的原生 Host（Node 进程，自带 Web 静态服务与完整 API），
由本模块在 /dsbot/* 做同源反向代理，使章鱼中控台右侧栏 iframe 运行的即为 DS-Bot 0.4.15 原版。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlparse

import httpx
from fastapi import APIRouter, Request, Response
from fastapi.responses import RedirectResponse, StreamingResponse

ROOT = Path(__file__).resolve().parent.parent
LAUNCHER = ROOT / "scripts" / "dsbot_host.mjs"
UI_DIST = ROOT / "third_party" / "DS-Bot-feicraft" / "app" / "ui" / "dist"
HOST_ENTRY = ROOT / "third_party" / "DS-Bot-feicraft" / "app" / "src" / "host.mjs"

router = APIRouter()
_STATE: dict = {"base": "", "token": "", "ready": False, "pid": 0, "version": "0.4.15", "error": ""}
_PROC: subprocess.Popen | None = None
_READER: asyncio.Task | None = None
_LOCK = asyncio.Lock()

HOP_HEADERS = {"host", "content-length", "transfer-encoding", "connection", "keep-alive",
               "upgrade", "proxy-authenticate", "proxy-authorization", "te", "trailer",
               "content-encoding", "origin", "referer"}


def state() -> dict:
    return dict(_STATE)


def available() -> bool:
    return bool(_STATE.get("ready") and _STATE.get("base"))


async def _read_lines(proc: subprocess.Popen) -> None:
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
                    _STATE.update({
                        "base": f"{url.scheme}://{url.netloc}",
                        "token": token,
                        "ready": True,
                        "pid": proc.pid,
                        "injections": msg.get("injections") or [],
                        "error": "",
                    })
                elif msg.get("type") == "fatal":
                    _STATE["error"] = str(msg.get("error") or msg)
            elif line.startswith("DSBOT_EXIT "):
                _STATE["ready"] = False
    except asyncio.CancelledError:
        return
    except Exception as e:  # pragma: no cover
        _STATE["error"] = str(e)
    finally:
        if proc.poll() is not None:
            _STATE["ready"] = False


async def start() -> dict:
    """随章鱼中控台 lifespan 启动 DS-Bot 原生 Host。缺源码或依赖时安全降级，不影响主服务。"""
    global _PROC, _READER
    async with _LOCK:
        if available():
            return state()
        if not (LAUNCHER.exists() and HOST_ENTRY.exists() and (UI_DIST / "index.html").exists()):
            _STATE["error"] = "DS-Bot 原生源码或构建产物缺失"
            return state()
        env = os.environ.copy()
        env.setdefault("ZK_DSBOT_PORT", "0")
        env.setdefault("ZK_DSBOT_DATA", str(ROOT / "data" / "dsbot-home"))
        try:
            _PROC = subprocess.Popen(
                ["node", str(LAUNCHER)],
                cwd=str(ROOT), env=env,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=False, start_new_session=True,
            )
            _READER = asyncio.create_task(_read_lines(_PROC))
            for _ in range(90):  # 最多等待 45s
                if available() or _PROC.poll() is not None:
                    break
                await asyncio.sleep(0.5)
            if not available():
                _STATE["error"] = _STATE.get("error") or "DS-Bot Host 未在 45s 内就绪"
        except Exception as e:
            _STATE["error"] = str(e)
        return state()


async def stop() -> None:
    global _PROC, _READER
    if _READER:
        _READER.cancel()
        _READER = None
    if _PROC:
        import signal
        try:
            os.killpg(os.getpgid(_PROC.pid), signal.SIGTERM)
        except Exception:
            try:
                _PROC.terminate()
            except Exception:
                pass
        try:
            await asyncio.to_thread(_PROC.wait, 5)
        except Exception:
            try:
                os.killpg(os.getpgid(_PROC.pid), signal.SIGKILL)
            except Exception:
                try:
                    _PROC.kill()
                except Exception:
                    pass
        _PROC = None
    _STATE.update({"ready": False, "base": "", "token": ""})


@router.get("/api/dsbot/status")
def dsbot_status():
    s = state()
    return {"ok": s["ready"], "version": s["version"], "pid": s["pid"],
            "entry": "/dsbot/" if s["ready"] else "", "error": s["error"]}


@router.get("/dsbot")
def dsbot_root_redirect():
    return RedirectResponse("/dsbot/")


@router.api_route("/api/ui-plugins/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
async def dsbot_ui_plugins_alias(path: str, request: Request):
    """DS-Bot 原生前端使用根路径 /api/ui-plugins/*，在此同源映射到原生 Host。"""
    return await dsbot_proxy("api/ui-plugins/" + path, request)


@router.api_route("/dsbot/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
async def dsbot_proxy(path: str, request: Request):
    """同源代理 DS-Bot 原生静态页面、API 与事件流；自动携带 Host 访问 token。"""
    if not available():
        s = state()
        return Response(
            content=f"DS-Bot 原生服务尚未就绪：{s.get('error') or '正在启动…'}",
            status_code=503, media_type="text/plain; charset=utf-8",
        )
    q = dict(parse_qsl(request.url.query, keep_blank_values=True))
    # Host 仅在「无鉴权 Cookie」时用一次性 token 签发 dsh-auth-* Cookie；
    # 已有 Cookie 时再带 token 会触发重复 303，因此只在首访补 token。
    has_auth_cookie = any(k.startswith("dsh-auth-") for k in request.cookies)
    if not q.get("token") and not has_auth_cookie and _STATE.get("token"):
        q["token"] = _STATE["token"]
    target = f"{_STATE['base']}/{path}"
    if q:
        target += "?" + urlencode(q)
    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_HEADERS}
    headers["accept-encoding"] = "identity"
    body = await request.body() if request.method not in ("GET", "HEAD") else b""
    client = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=10.0), follow_redirects=False)
    try:
        req_up = client.build_request(request.method, target, headers=headers, content=body)
        upstream = await client.send(req_up, stream=True)
        resp_headers = {k: v for k, v in upstream.headers.items() if k.lower() not in HOP_HEADERS}
        loc = resp_headers.get("location") or resp_headers.get("Location")
        if loc:
            if loc.startswith("./"):
                resp_headers["location"] = "/dsbot/" + loc[2:]
            elif loc.startswith(_STATE["base"]):
                resp_headers["location"] = "/dsbot" + loc[len(_STATE["base"]):]
            elif loc.startswith("/"):
                resp_headers["location"] = "/dsbot" + loc
        # index.html 注入 owner 访问快照，避免浏览器缓存旧 token
        if path in ("", "index.html") or (path.startswith("assets/") and "index" in path):
            resp_headers["Cache-Control"] = "no-cache"
        if upstream.headers.get("content-type", "").startswith("text/event-stream"):
            resp_headers["Cache-Control"] = "no-cache"
            resp_headers["X-Accel-Buffering"] = "no"
        return StreamingResponse(
            _iter(upstream, client),
            status_code=upstream.status_code,
            headers=resp_headers,
            media_type=upstream.headers.get("content-type"),
        )
    except Exception as e:
        await client.aclose()
        return Response(f"DS-Bot 代理异常：{e}", status_code=502, media_type="text/plain; charset=utf-8")


async def _iter(upstream: httpx.Response, client: httpx.AsyncClient):
    try:
        async for chunk in upstream.aiter_raw():
            if chunk:
                yield chunk
    finally:
        await upstream.aclose()
        await client.aclose()
