"""V0.1.1：两套原生远控（CrossDesk MCP + RustDesk）连接与设置中心。

- CrossDesk MCP：原生 9 位 ID + 6 位密码 + 原生 MCP 客户端，支持一键拉起 crossdesk://
- RustDesk：原生 ID + 密码 + 自建中继 hbbs/hbbr（server + port + public key），支持 rustdesk://
- 两套均可设置为主力 / 备选，前端设置界面与后端 API 全量保留、一个不少
"""
from __future__ import annotations

import asyncio
import json
import socket
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, HTTPException

from .config import ROOT

router = APIRouter()
STORE = ROOT / "data" / "remote_native.json"
_auth = None

VENDORS = ("crossdesk", "rustdesk")
VENDOR_NAMES = {"crossdesk": "CrossDesk MCP", "rustdesk": "RustDesk"}


def setup(check_auth) -> None:
    global _auth
    _auth = check_auth


def _defaults() -> dict[str, Any]:
    return {
        "primary": "crossdesk",
        "fallback": "rustdesk",
        "crossdesk": {
            "enabled": True,
            "mcp_path": "",
            "uri_template": "crossdesk://connect?id={id}&password={password}",
            "devices": {},
        },
        "rustdesk": {
            "enabled": True,
            "relay_server": "",
            "relay_port": 21115,
            "public_key": "",
            "uri_template": "rustdesk://connection/new/{id}",
            "devices": {},
        },
    }


def _load() -> dict[str, Any]:
    base = _defaults()
    if STORE.exists():
        try:
            saved = json.loads(STORE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for k in ("primary", "fallback"):
                    if saved.get(k) in VENDORS:
                        base[k] = saved[k]
                for v in VENDORS:
                    if isinstance(saved.get(v), dict):
                        base[v].update({kk: vv for kk, vv in saved[v].items() if kk in base[v]})
        except Exception:
            pass
    return base


def _save(d: dict[str, Any]) -> None:
    STORE.parent.mkdir(parents=True, exist_ok=True)
    STORE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def _public() -> dict[str, Any]:
    d = _load()
    out = {"primary": d["primary"], "fallback": d["fallback"], "vendor_names": VENDOR_NAMES}
    for v in VENDORS:
        cfg = dict(d[v])
        devices = {}
        for did, dev in (cfg.get("devices") or {}).items():
            x = dict(dev)
            x["password_configured"] = bool(str(x.pop("password", "")).strip())
            x["default_role"] = ("主力" if d["primary"] == v else "备选")
            devices[did] = x
        cfg["devices"] = devices
        out[v] = cfg
    return out


def _tcp_probe(host: str, port: int, timeout: float = 2.0) -> tuple[bool, str]:
    try:
        t0 = time.monotonic()
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True, f"{host}:{port} 可达 ({int((time.monotonic()-t0)*1000)}ms)"
    except Exception as e:
        return False, f"{host}:{port} 不可达（{type(e).__name__}）"


async def probe_vendor(d: dict[str, Any], vendor: str, device_id: str = "") -> dict[str, Any]:
    cfg = d.get(vendor) or {}
    devices = cfg.get("devices") or {}
    t0 = time.monotonic()
    if device_id:
        dev = devices.get(device_id)
        if not dev:
            return {"ok": False, "online": False, "message": "未找到该设备的原生远控配置"}
        pid = str(dev.get("id") or "").strip()
        pwd = str(dev.get("password") or "").strip()
        if vendor == "crossdesk":
            if not (pid.isdigit() and len(pid) == 9):
                return {"ok": False, "online": False, "message": "CrossDesk 需要 9 位数字 ID"}
            if not (pwd.isdigit() and len(pwd) == 6):
                return {"ok": False, "online": False, "message": "CrossDesk 需要 6 位数字密码"}
            checks = []
            if dev.get("ip"):
                ok, msg = _tcp_probe(str(dev["ip"]), int(dev.get("port") or 9100))
                checks.append(msg)
                if not ok:
                    return {"ok": False, "online": False, "message": "ID/密码格式正确，但 " + msg}
            return {"ok": True, "online": True, "latency_ms": int((time.monotonic()-t0)*1000),
                    "message": "CrossDesk 原生凭据格式正确" + ("；" + "；".join(checks) if checks else "")}
        else:
            if not pid:
                return {"ok": False, "online": False, "message": "RustDesk 需要设备 ID"}
            if not pwd:
                return {"ok": False, "online": False, "message": "RustDesk 需要访问密码"}
            checks = []
            host = str(cfg.get("relay_server") or dev.get("relay_server") or "").strip()
            if host:
                ok, msg = _tcp_probe(host, int(cfg.get("relay_port") or 21115))
                checks.append(msg)
                if not ok:
                    return {"ok": False, "online": False, "message": "凭据已配置，但中继 " + msg}
            return {"ok": True, "online": True, "latency_ms": int((time.monotonic()-t0)*1000),
                    "message": "RustDesk 原生凭据已配置" + ("；" + "；".join(checks) if checks else "")}

    # 全局探测
    if vendor == "crossdesk":
        p = str(cfg.get("mcp_path") or "").strip()
        files = [x for x in devices.values() if str(x.get("id") or "").strip()]
        if p and Path(p).exists():
            return {"ok": True, "online": True, "latency_ms": int((time.monotonic()-t0)*1000),
                    "message": f"CrossDesk MCP 原生客户端就绪 · {len(files)} 台设备已配置"}
        return {"ok": bool(files), "online": bool(files),
                "message": f"已配置 {len(files)} 台设备" + ("；MCP 包路径待填写" if not p else "；MCP 包路径未找到，可从插件市场一键安装")}
    else:
        host = str(cfg.get("relay_server") or "").strip()
        if host:
            ok, msg = _tcp_probe(host, int(cfg.get("relay_port") or 21115))
            return {"ok": ok, "online": ok, "latency_ms": int((time.monotonic()-t0)*1000), "message": msg}
        files = [x for x in devices.values() if str(x.get("id") or "").strip()]
        return {"ok": bool(files), "online": bool(files),
                "message": f"已配置 {len(files)} 台设备；未设置自建中继，默认走官方中继"}


@router.get("/api/remote/native")
def get_native(password: str | None = None):
    _auth(password)
    return _public()


@router.post("/api/remote/native/roles")
def set_roles(payload: dict, password: str | None = None):
    _auth(password)
    d = _load()
    primary = str(payload.get("primary") or d["primary"]).strip()
    fallback = str(payload.get("fallback") or d["fallback"]).strip()
    if primary not in VENDORS or fallback not in VENDORS or primary == fallback:
        raise HTTPException(400, "主力与备选必须分别是 CrossDesk 与 RustDesk")
    d["primary"], d["fallback"] = primary, fallback
    _save(d)
    return {"ok": True, **_public()}


@router.post("/api/remote/native/{vendor}")
def update_vendor(vendor: str, payload: dict, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    cfg = d[vendor]
    for k in ("enabled", "mcp_path", "uri_template", "relay_server", "relay_port", "public_key"):
        if k in payload:
            cfg[k] = payload[k]
    # 单设备新增/编辑
    dev = payload.get("device")
    if isinstance(dev, dict):
        did = str(dev.get("device_id") or "").strip()
        if not did:
            raise HTTPException(400, "缺少 device_id")
        old = dict(cfg["devices"].get(did) or {})
        old.update({k: v for k, v in dev.items() if k != "device_id" and v != ""})
        cfg["devices"][did] = old
    if isinstance(payload.get("devices"), dict):
        for did, item in payload["devices"].items():
            old = dict(cfg["devices"].get(str(did)) or {})
            old.update(item)
            cfg["devices"][str(did)] = old
    _save(d)
    return {"ok": True, **_public()}


@router.delete("/api/remote/native/{vendor}/{device_id}")
def delete_device(vendor: str, device_id: str, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    if device_id not in d[vendor]["devices"]:
        raise HTTPException(404, "设备配置不存在")
    del d[vendor]["devices"][device_id]
    _save(d)
    return {"ok": True, **_public()}


@router.post("/api/remote/native/{vendor}/test")
async def test_native(vendor: str, payload: dict | None = None, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    if payload:
        cfg = d[vendor]
        for k in ("mcp_path", "uri_template", "relay_server", "relay_port", "public_key"):
            if k in payload:
                cfg[k] = payload[k]
        dev = payload.get("device")
        if isinstance(dev, dict) and dev.get("device_id"):
            old = dict(cfg["devices"].get(str(dev["device_id"])) or {})
            old.update({k: v for k, v in dev.items() if k != "device_id" and v != ""})
            cfg["devices"][str(dev["device_id"])] = old
        _save(d)
    return await probe_vendor(d, vendor, str((payload or {}).get("device_id") or ""))


@router.get("/api/remote/native/{vendor}/uri/{device_id}")
def native_uri(vendor: str, device_id: str, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    dev = (d[vendor].get("devices") or {}).get(device_id)
    if not dev:
        raise HTTPException(404, "未配置该设备的原生远控信息")
    tpl = str(d[vendor].get("uri_template") or "").strip()
    if not tpl:
        tpl = "crossdesk://connect?id={id}&password={password}" if vendor == "crossdesk" else "rustdesk://connection/new/{id}"
    uri = tpl.format(id=quote(str(dev.get("id") or "")), password=quote(str(dev.get("password") or "")))
    return {"ok": True, "vendor": vendor, "device_id": device_id, "uri": uri,
            "id": dev.get("id"), "password": dev.get("password"),
            "relay_server": d[vendor].get("relay_server", ""),
            "relay_port": d[vendor].get("relay_port", 21115),
            "public_key": d[vendor].get("public_key", "")}
