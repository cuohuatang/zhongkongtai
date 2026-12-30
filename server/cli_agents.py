"""按设备真实探测已安装的本地 Agent CLI（批注 5/6 增量）。

只增不减：不改 DS-Bot 上游源码，不虚构安装结果；
- 「本机（中控台）」直接复用 DS-Bot 原生 local-agents 探测；
- 其他设备通过既有 Agent 任务通道下发只读探测命令，解析真实回传。
"""
from __future__ import annotations

import asyncio
import json
import re
import shutil
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "cli_agents"
CACHE_FILE = DATA_DIR / "devices.json"
BINDING_FILE = DATA_DIR / "bindings.json"
TTL = 300.0

# 命令 → 原生 detected 条目（route/name/signIn 与 DS-Bot 0.4.15 协议一致）
KNOWN: dict[str, dict[str, str]] = {
    "codebuddy": {"route": "local-codebuddy", "name": "CodeBuddy Code", "signIn": "codebuddy"},
    "claude": {"route": "local-claude", "name": "Claude Code", "signIn": "claude"},
    "codex": {"route": "local-codex", "name": "Codex CLI", "signIn": "codex"},
    "opencode": {"route": "local-opencode", "name": "OpenCode", "signIn": ""},
    "gemini": {"route": "local-gemini", "name": "Gemini CLI", "signIn": "gemini"},
    "aider": {"route": "local-aider", "name": "Aider", "signIn": ""},
    "qwen": {"route": "local-qwen", "name": "Qwen Code", "signIn": ""},
    "cursor-agent": {"route": "local-cursor", "name": "Cursor Agent", "signIn": ""},
}


def _load(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except Exception:
        return {}


def _save(path: Path, data: dict) -> None:
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def probe_command(os_name: str) -> str:
    names = " ".join(KNOWN.keys())
    if "win" in str(os_name).lower():
        return f"@for %c in ({names}) do @where %c 2>nul"
    return (
        'for c in ' + names + '; do '
        'p=$(command -v "$c" 2>/dev/null) && printf "%s=%s\\n" "$c" "$p"; done'
    )


def parse_probe(text: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in (text or "").splitlines():
        line = raw.strip().replace("\\", "/")
        m = re.search(r"(?:^|[\\/\s])([a-z][a-z0-9-]*)(?:\.exe)?\s*=\s*(.+)$", line)
        if not m:
            m = re.match(r"^([a-z][a-z0-9-]*)(?:\.exe)?\s*=\s*(.+)$", line)
        if not m:
            # Windows `where` 输出多行完整路径
            for cmd, meta in KNOWN.items():
                if re.search(r"[\\/]" + re.escape(cmd) + r"(?:\.exe)?$", line, re.I) and cmd not in seen:
                    seen.add(cmd)
                    out.append({**meta, "path": line, "version": "", "signedIn": None, "available": True})
            continue
        cmd, path = m.group(1), m.group(2).strip()
        if cmd in KNOWN and cmd not in seen and path:
            seen.add(cmd)
            out.append({**KNOWN[cmd], "path": path, "version": "", "signedIn": None, "available": True})
    return out


async def _local_host_agents() -> list[dict[str, Any]]:
    """本机真实探测：与 DS-Bot 原生 local-agents/discover.js 同源的 PATH 检测。"""
    out: list[dict[str, Any]] = []
    for cmd, meta in KNOWN.items():
        path = shutil.which(cmd)
        if path:
            out.append({**meta, "path": path, "version": "", "signedIn": None,
                        "signInCheckable": True, "available": True})
    return out


async def detect_for_device(hub, device_id: str, refresh: bool = False) -> dict[str, Any]:
    """返回某设备真实安装的 Agent 列表；不猜测、 device 离线时明确告知。"""
    cache = _load(CACHE_FILE)
    entry = cache.get(device_id) or {}
    now = time.time()
    if not refresh and entry.get("agents") and now - float(entry.get("updated_at") or 0) < TTL:
        return {**entry, "cached": True}

    if device_id == "__local__":
        agents = await _local_host_agents()
        result = {"device_id": device_id, "online": True, "agents": agents,
                  "updated_at": now, "message": "" if agents else "本机未检测到已安装的 Agent CLI"}
        cache[device_id] = result
        _save(CACHE_FILE, cache)
        return {**result, "cached": False}

    rt = hub.devices.get(device_id)
    if rt is None:
        return {"device_id": device_id, "online": False, "agents": [],
                "updated_at": now, "message": "设备不存在"}

    from .models import AgentState, TaskCreate
    online = rt.agent == AgentState.ONLINE
    if not online:
        return {"device_id": device_id, "online": False,
                "agents": entry.get("agents") or [],
                "updated_at": entry.get("updated_at") or now,
                "message": "设备离线，连接 Agent 后自动识别已安装 Agent"}

    cmd = probe_command(rt.cfg.os)
    t = hub.create_task(TaskCreate(
        device_id=device_id, title="探测本机已安装 Agent", command=cmd,
        via="agent", require_approval=False,
    ))
    hub.approve_task(t.id)
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        cur = hub.tasks.get(t.id)
        if cur and cur.state.value in ("done", "failed", "rejected"):
            agents = parse_probe(cur.result or "") if cur.state.value == "done" else []
            result = {"device_id": device_id, "online": True, "agents": agents,
                      "updated_at": time.time(),
                      "message": "" if agents else "该设备未检测到已安装的 Agent CLI"}
            cache[device_id] = result
            _save(CACHE_FILE, cache)
            return {**result, "cached": False}
        await asyncio.sleep(0.35)
    return {"device_id": device_id, "online": True,
            "agents": entry.get("agents") or [], "updated_at": entry.get("updated_at") or now,
            "message": "探测超时，请稍后重试"}


def active_binding() -> tuple[str, list[str]]:
    """当前用户在创建弹窗中选定的设备与勾选的 Agent route。"""
    data = _load(BINDING_FILE)
    dev = str(data.get("device_id") or "")
    routes = data.get("routes")
    return dev, list(routes) if isinstance(routes, list) else []


def set_binding(device_id: str, routes: list[str], agents: list[dict] | None = None) -> dict:
    data = _load(BINDING_FILE)
    data["device_id"] = device_id
    data["routes"] = [str(r) for r in routes]
    data["agents"] = agents or []
    data["updated_at"] = time.time()
    _save(BINDING_FILE, data)
    return {"ok": True, "device_id": device_id, "routes": data["routes"]}


def local_agents_for_binding() -> list[dict[str, Any]] | None:
    """代理层用：若已选设备且已勾选 Agent，返回对应的 detected 列表供原生 UI 使用。"""
    dev, routes = active_binding()
    if not dev or not routes:
        return None
    cache = _load(CACHE_FILE)
    agents = (cache.get(dev) or {}).get("agents") or []
    if not agents:
        return None
    by_route = {str(a.get("route")): a for a in agents}
    return [by_route[r] for r in routes if r in by_route] or None
