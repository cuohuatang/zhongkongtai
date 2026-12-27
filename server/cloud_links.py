"""V0.1.0：云服务器连接中心 —— 三种稳定连接方式 + 探活 + 自动重连。

三种方式：
  1. direct    ：直连云服务器（HTTPS/WSS + 口令），适合有公网 IP / 域名的云服务器
  2. tailscale ：Tailscale / WireGuard 私有专线（100.x.x.x 或 MagicDNS），加密、不暴露公网
  3. relay     ：反向中继隧道（云端无公网 IP 时，云端运行 cloud_relay_agent.py 主动长连接到中控台）

设计：
- 连接配置只落本地 data/cloud_links.json，密钥不回显前端（仅报 configured）
- 后台 asyncio 探活循环每 15 秒刷新状态，变化时通过 Hub WebSocket 广播 cloud_link
- 支持前端切换当前连接目标（中控台网页/APK/Win 均可连到指定云服务器）
"""
from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect

from .config import ROOT

router = APIRouter()
LINKS_FILE = ROOT / "data" / "cloud_links.json"

_hub = None
_auth = None
_RELAY: dict[str, set[WebSocket]] = {}
_RELAY_STATUS: dict[str, dict[str, Any]] = {}
_monitor_task: asyncio.Task | None = None

MODES = ("direct", "tailscale", "relay")
MODE_NAMES = {"direct": "直连 WSS", "tailscale": "Tailscale 私有专线", "relay": "反向中继隧道"}


def setup(hub, check_auth) -> None:
    global _hub, _auth
    _hub, _auth = hub, check_auth


def _load() -> dict[str, Any]:
    if LINKS_FILE.exists():
        try:
            d = json.loads(LINKS_FILE.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                d.setdefault("links", [])
                d.setdefault("active_id", None)
                return d
        except Exception:
            pass
    return {"links": [], "active_id": None}


def _save(data: dict[str, Any]) -> None:
    LINKS_FILE.parent.mkdir(parents=True, exist_ok=True)
    LINKS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _sanitize(link: dict[str, Any]) -> dict[str, Any]:
    out = dict(link)
    out["token_configured"] = bool(out.pop("token", ""))
    out["mode_name"] = MODE_NAMES.get(out.get("mode", ""), out.get("mode", ""))
    if out.get("mode") == "relay":
        rid = out.get("relay_id") or out["id"]
        out["status"] = "online" if _RELAY.get(rid) else out.get("status", "offline")
        out["live"] = _RELAY_STATUS.get(rid, {})
    return out


def _public() -> dict[str, Any]:
    d = _load()
    return {
        "links": [_sanitize(x) for x in d["links"]],
        "active_id": d.get("active_id"),
        "tailscale": tailscale_status(),
    }


def tailscale_status() -> dict[str, Any]:
    """探测本机 Tailscale 状态（CLI 不存在时返回 unavailable，不影响其他方式）。"""
    if shutil.which("tailscale") is None:
        return {"available": False, "peers": []}
    try:
        r = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True, timeout=4)
        if r.returncode != 0:
            return {"available": True, "peers": [], "error": r.stderr.strip()[:200]}
        j = json.loads(r.stdout or "{}")
        peers = []
        for k, v in (j.get("Peer") or {}).items():
            peers.append({
                "id": k, "name": v.get("HostName") or v.get("DNSName") or k,
                "ip": (v.get("Addresses") or [None])[0],
                "online": bool(v.get("Online")),
            })
        return {"available": True, "self": j.get("Self", {}).get("HostName", ""), "peers": peers}
    except Exception as e:
        return {"available": True, "peers": [], "error": str(e)[:200]}


def _target_url(link: dict[str, Any]) -> str:
    host = str(link.get("host") or "").strip().rstrip("/")
    port = str(link.get("port") or "").strip()
    scheme = str(link.get("scheme") or "https").strip()
    if not host:
        return ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    if port and not host.endswith("]" + port) and ":" not in host.split("]")[-1]:
        host = f"{host}:{port}"
    return f"{scheme}://{host}"


async def probe(link: dict[str, Any]) -> tuple[bool, int | None, str]:
    """真实探测一条云端连接，返回 (在线, 延迟ms, 说明)。"""
    mode = link.get("mode")
    if mode == "relay":
        rid = link.get("relay_id") or link["id"]
        ws = _RELAY.get(rid)
        if ws:
            st = _RELAY_STATUS.get(rid, {})
            live = st.get("last_msg") or {}
            mem = live.get("mem_percent")
            desc = f"反向隧道已连接 · {len(ws)} 条长连接"
            if mem is not None:
                desc += f" · 云端内存 {mem}%"
            return True, int(st.get("latency_ms") or 0), desc
        return False, None, "等待云端运行反向中继代理"
    url = _target_url(link)
    if not url:
        return False, None, "未填写云服务器地址"
    if mode == "tailscale":
        # Tailscale CLI 在线状态优先；无 CLI 时按私有地址直连探测
        ts = tailscale_status()
        if ts.get("available") and ts.get("peers"):
            host = str(link.get("host", "")).lower()
            match = next((p for p in ts["peers"] if host in (p["name"].lower(), str(p.get("ip", "")).lower())), None)
            if match and not match["online"]:
                return False, None, "Tailscale 节点离线"
    t0 = time.monotonic()
    try:
        async with httpx.AsyncClient(verify=False, timeout=4.0, follow_redirects=True) as cli:
            r = await cli.get(url + "/api/version")
        ms = int((time.monotonic() - t0) * 1000)
        if r.status_code in (200, 401):
            return True, ms, f"云端响应正常 ({r.status_code})"
        return False, ms, f"云端返回 HTTP {r.status_code}"
    except Exception as e:
        return False, None, str(e)[:160]


async def _monitor_loop() -> None:
    """自动重连与状态探活：每 15 秒扫描所有启用的云端连接。"""
    while True:
        try:
            d = _load()
            for link in d["links"]:
                if not link.get("enabled", True):
                    continue
                online, ms, err = await probe(link)
                new_status = "online" if online else "offline"
                changed = link.get("status") != new_status
                link["status"] = new_status
                link["latency_ms"] = ms
                link["error"] = "" if online else err
                link["last_check"] = time.time()
                if changed and _hub:
                    _hub.broadcast_sync({"type": "cloud_link", "link": _sanitize(link)})
            _save(d)
        except Exception:
            pass
        await asyncio.sleep(15)


def start_monitor() -> None:
    global _monitor_task
    if _monitor_task is None or _monitor_task.done():
        _monitor_task = asyncio.create_task(_monitor_loop())


# ---------- 管理接口 ----------
@router.get("/api/cloud/links")
def list_links(password: str | None = None):
    _auth(password)
    return _public()


@router.post("/api/cloud/links")
async def upsert_link(payload: dict, password: str | None = None):
    _auth(password)
    d = _load()
    lid = str(payload.get("id") or "").strip() or uuid.uuid4().hex[:8]
    mode = str(payload.get("mode") or "direct").strip()
    if mode not in MODES:
        raise HTTPException(400, "连接方式仅支持 direct / tailscale / relay")
    name = str(payload.get("name") or "").strip() or f"云服务器-{lid}"
    item = {
        "id": lid, "name": name, "mode": mode,
        "host": str(payload.get("host") or "").strip(),
        "port": str(payload.get("port") or "443").strip(),
        "scheme": str(payload.get("scheme") or "https").strip(),
        "token": str(payload.get("token") or "").strip(),
        "relay_id": str(payload.get("relay_id") or lid).strip(),
        "auto_reconnect": bool(payload.get("auto_reconnect", True)),
        "enabled": bool(payload.get("enabled", True)),
        "status": "offline", "latency_ms": None, "error": "",
    }
    # 更新时保留已有 token（留空 = 不改）
    for i, old in enumerate(d["links"]):
        if old["id"] == lid:
            if not item["token"]:
                item["token"] = old.get("token", "")
            item["status"] = old.get("status", "offline")
            d["links"][i] = item
            break
    else:
        d["links"].append(item)
    online, ms, err = await probe(item)
    item["status"] = "online" if online else "offline"
    item["latency_ms"] = ms
    item["error"] = "" if online else err
    if payload.get("activate"):
        d["active_id"] = lid
    _save(d)
    if _hub:
        _hub.broadcast_sync({"type": "cloud_link", "link": _sanitize(item)})
    return {"ok": True, "link": _sanitize(item), "active_id": d.get("active_id")}


@router.delete("/api/cloud/links/{link_id}")
def delete_link(link_id: str, password: str | None = None):
    _auth(password)
    d = _load()
    d["links"] = [x for x in d["links"] if x["id"] != link_id]
    if d.get("active_id") == link_id:
        d["active_id"] = None
    _save(d)
    return {"ok": True}


@router.post("/api/cloud/links/{link_id}/test")
async def test_link(link_id: str, password: str | None = None):
    _auth(password)
    d = _load()
    link = next((x for x in d["links"] if x["id"] == link_id), None)
    if not link:
        raise HTTPException(404, "连接不存在")
    online, ms, err = await probe(link)
    link["status"] = "online" if online else "offline"
    link["latency_ms"] = ms
    link["error"] = "" if online else err
    link["last_check"] = time.time()
    _save(d)
    return {"ok": online, "online": online, "latency_ms": ms, "message": err, "link": _sanitize(link)}


@router.post("/api/cloud/links/{link_id}/activate")
def activate_link(link_id: str, payload: dict | None = None, password: str | None = None):
    _auth(password)
    d = _load()
    if link_id and not any(x["id"] == link_id for x in d["links"]):
        raise HTTPException(404, "连接不存在")
    d["active_id"] = link_id or None
    _save(d)
    return {"ok": True, "active_id": d["active_id"]}


@router.get("/api/cloud/relay-script/{link_id}")
def relay_script(link_id: str, request: Request, password: str | None = None):
    """生成云端反向中继代理的一键启动命令（云端无需公网 IP）。"""
    _auth(password)
    d = _load()
    link = next((x for x in d["links"] if x["id"] == link_id), None)
    if not link:
        raise HTTPException(404, "连接不存在")
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    server = f"{proto}://{host}".rstrip("/")
    rid = link.get("relay_id") or link_id
    token = link.get("token") or ""
    ws_proto = "wss" if proto == "https" else "ws"
    cmd = (f'python3 cloud_relay_agent.py --server {server} --id {rid}'
           + (f' --token {token}' if token else ''))
    return {
        "ok": True, "command": cmd,
        "ws_url": f"{ws_proto}://{host}/ws/cloud/relay/{rid}",
        "hint": "把 cloud_relay_agent.py 与 server/cloud_relay_agent.py 放到云服务器运行上述命令；"
                "云端主动长连接到本中控台，断线自动重连，无需云服务器有公网 IP。",
    }


# ---------- 反向中继长连接 ----------
@router.websocket("/ws/cloud/relay/{relay_id}")
async def relay_ws(websocket: WebSocket, relay_id: str, token: str = ""):
    await websocket.accept()
    d = _load()
    rid_matches = [x for x in d["links"] if (x.get("relay_id") or x["id"]) == relay_id]
    link = next((x for x in rid_matches if x.get("mode") == "relay"), rid_matches[0] if rid_matches else None)
    if not link:
        await websocket.close(code=4404)
        return
    expected = link.get("token", "")
    if expected and token != expected:
        await websocket.close(code=4401)
        return
    _RELAY.setdefault(relay_id, set()).add(websocket)
    _RELAY_STATUS[relay_id] = {"connected_at": time.time(), "token": token}
    if _hub:
        _hub.broadcast_sync({"type": "cloud_link", "link": _sanitize(link) | {"status": "online"}})
    try:
        while True:
            msg = await websocket.receive_json()
            now = time.time()
            _RELAY_STATUS[relay_id]["last_seen"] = now
            if msg.get("type") == "ping":
                await websocket.send_json({"type": "pong", "ts": now})
            else:
                _RELAY_STATUS[relay_id]["last_msg"] = msg
                _RELAY_STATUS[relay_id]["latency_ms"] = int((now - _RELAY_STATUS[relay_id]["connected_at"]) * 1000)
                # 云端状态/硬件/心跳转发给所有中控台前端
                if _hub:
                    _hub.broadcast_sync({"type": "cloud_relay", "relay_id": relay_id, "data": msg})
    except WebSocketDisconnect:
        pass
    finally:
        s = _RELAY.get(relay_id)
        if s:
            s.discard(websocket)
            if not s:
                _RELAY.pop(relay_id, None)
                _RELAY_STATUS.pop(relay_id, None)
