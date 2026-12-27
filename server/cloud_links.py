"""V0.1.1：云服务器连接中心 —— 四种稳定连接方式 + 探活 + 自动重连。

四种方式：
  1. direct    ：直连云服务器（HTTPS/WSS + 口令），适合有公网 IP / 域名的云服务器
  2. tailscale ：Tailscale / WireGuard 私有专线（100.x.x.x 或 MagicDNS），加密、不暴露公网
  3. relay     ：反向中继隧道（云端无公网 IP 时，云端运行 cloud_relay_agent.py 主动长连接到中控台）
  4. ssh       ：SSH 隧道连接（OpenSSH 原生字段：主机/端口/用户名/密码或私钥/ProxyJump/端口转发/超时保活）

设计：
- 连接配置只落本地 data/cloud_links.json，口令/私钥经 AES-GCM 加密，前端仅掩码回显
- 后台 asyncio 探活循环每 15 秒刷新状态，变化时通过 Hub WebSocket 广播 cloud_link
- 支持前端切换当前连接目标（中控台网页/APK/Win 均可连到指定云服务器）
"""
from __future__ import annotations

import asyncio
import io
import json
import re
import shutil
import subprocess
import time
import uuid
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect

from . import secret_box
from .config import ROOT

router = APIRouter()
LINKS_FILE = ROOT / "data" / "cloud_links.json"

_hub = None
_auth = None
_RELAY: dict[str, set[WebSocket]] = {}
_RELAY_STATUS: dict[str, dict[str, Any]] = {}
_monitor_task: asyncio.Task | None = None

MODES = ("direct", "tailscale", "relay", "ssh")
MODE_NAMES = {
    "direct": "直连 WSS",
    "tailscale": "Tailscale 私有专线",
    "relay": "反向中继隧道",
    "ssh": "SSH 隧道连接",
}
CLOUD_SECRETS = ("token", "password", "private_key", "passphrase", "api_key")
API_KEY_HEADERS = ("auto", "bearer", "x-api-key")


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
                if secret_box.has_plain(d, CLOUD_SECRETS):
                    # 历史明文自动迁移为 AES-GCM 密文，避免明文落库
                    LINKS_FILE.write_text(
                        json.dumps(secret_box.seal(d, CLOUD_SECRETS), ensure_ascii=False, indent=2),
                        encoding="utf-8")
                    return secret_box.reveal(d, CLOUD_SECRETS)
                return secret_box.reveal(d, CLOUD_SECRETS)
        except Exception:
            pass
    return {"links": [], "active_id": None}


def _save(data: dict[str, Any]) -> None:
    import copy
    LINKS_FILE.parent.mkdir(parents=True, exist_ok=True)
    safe = secret_box.seal(copy.deepcopy(data), CLOUD_SECRETS)
    LINKS_FILE.write_text(json.dumps(safe, ensure_ascii=False, indent=2), encoding="utf-8")


def _sanitize(link: dict[str, Any]) -> dict[str, Any]:
    out = secret_box.public_view(link, CLOUD_SECRETS)
    out["mode_name"] = MODE_NAMES.get(out.get("mode", ""), out.get("mode", ""))
    if out.get("mode") == "relay":
        rid = out.get("relay_id") or out["id"]
        out["status"] = "online" if _RELAY.get(rid) else out.get("status", "offline")
        out["live"] = _RELAY_STATUS.get(rid, {})
    if out.get("mode") == "ssh":
        out["ssh_command"] = ssh_command(link)
        try:
            out["port_forward_rules"] = parse_port_forwards(link.get("port_forwards", ""))
        except ValueError:
            out["port_forward_rules"] = []
    out["api_key_header"] = out.get("api_key_header") or "auto"
    return out


def api_key_variants(link: dict[str, Any]) -> list[tuple[dict[str, str], str]]:
    """按用户偏好生成 API Key 鉴权候选：默认 auto 自动协商 Bearer / X-API-Key / query。"""
    key = str(link.get("api_key") or "").strip()
    if not key:
        return []
    pref = str(link.get("api_key_header") or "auto").strip().lower()
    variants: list[tuple[dict[str, str], str]] = []
    if pref in ("auto", "bearer"):
        variants.append(({"Authorization": "Bearer " + key}, "Authorization: Bearer"))
    if pref in ("auto", "x-api-key"):
        variants.append(({"X-API-Key": key}, "X-API-Key"))
    if pref == "auto":
        variants.append(({}, "query api_key"))
    return variants


def valid_api_key(key: str) -> bool:
    """服务端校验 Bearer / X-API-Key 是否匹配任一已保存云连接的 api_key。"""
    import hmac
    candidate = str(key or "").strip()
    if not candidate:
        return False
    for link in _load()["links"]:
        saved = str(link.get("api_key") or "").strip()
        if saved and hmac.compare_digest(saved, candidate):
            return True
        # 兼容极简模式：用户只填一个凭证时 token 与 api_key 双写
        tok = str(link.get("token") or "").strip()
        if tok and hmac.compare_digest(tok, candidate):
            return True
    return False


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


def _ssh_pkey(pem: str, passphrase: str = ""):
    import paramiko
    text = str(pem or "").replace("\\n", "\n")
    classes = [paramiko.RSAKey, paramiko.Ed25519Key, paramiko.ECDSAKey]
    if hasattr(paramiko, "DSSKey"):
        classes.append(paramiko.DSSKey)
    for cls in classes:
        try:
            return cls.from_private_key(io.StringIO(text), password=passphrase or None)
        except Exception:
            continue
    raise ValueError("无法解析 SSH 私钥（支持 RSA / Ed25519 / ECDSA）")


def _parse_jump(jump: str) -> tuple[str, int, str]:
    s = str(jump or "").strip()
    user = ""
    if "@" in s:
        user, s = s.rsplit("@", 1)
    port = 22
    if ":" in s:
        host, p = s.rsplit(":", 1)
        try:
            port = int(p)
        except ValueError:
            raise ValueError("ProxyJump 端口无效")
    else:
        host = s
    if not host:
        raise ValueError("ProxyJump 主机为空")
    return host, port, user


def parse_port_forwards(text: str) -> list[dict[str, Any]]:
    """解析 OpenSSH 端口转发规则：每行/逗号分隔 `L|R 本地端口:目标主机:目标端口`。"""
    out: list[dict[str, Any]] = []
    for raw in re.split(r"[\n,]+", str(text or "")):
        s = raw.strip()
        if not s:
            continue
        direction = "L"
        if s[:2].upper() in ("L ", "R "):
            direction, s = s[0].upper(), s[2:].strip()
        parts = s.split(":")
        if len(parts) != 3:
            raise ValueError(f"端口转发格式应为 L/R 本地端口:目标主机:目标端口，收到：{raw.strip()}")
        try:
            listen = int(parts[0])
            target_port = int(parts[2])
        except ValueError:
            raise ValueError(f"端口转发端口必须为数字：{raw.strip()}")
        target_host = parts[1].strip()
        if not target_host or not (1 <= listen <= 65535 and 1 <= target_port <= 65535):
            raise ValueError(f"端口转发参数无效：{raw.strip()}")
        out.append({"direction": direction, "listen_port": listen,
                    "target_host": target_host, "target_port": target_port})
    return out


def _ssh_host_key_policy(client, link: dict[str, Any]) -> str:
    """host_key 策略：strict 使用 RejectPolicy，其余沿用 AutoAddPolicy（与 OpenSSH StrictHostKeyChecking=no 等价）。"""
    import paramiko
    mode = str(link.get("host_key") or "auto").strip().lower()
    if mode == "strict":
        client.load_system_host_keys()
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        return "严格主机密钥校验"
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    return "首次自动信任主机密钥"


def _ssh_connect_once(link: dict[str, Any]) -> str:
    """使用 OpenSSH 兼容参数建立 SSH 会话并执行一次回显测试（可经 ProxyJump）。"""
    import paramiko
    host = str(link.get("host") or "").strip()
    port = int(link.get("port") or 22)
    username = str(link.get("username") or "").strip()
    if not host or not username:
        raise ValueError("SSH 需要填写主机与用户名")
    timeout = int(link.get("timeout") or 10)
    keepalive = int(link.get("keepalive") or 30)
    password = str(link.get("password") or "").strip()
    pem = str(link.get("private_key") or "").strip()
    passphrase = str(link.get("passphrase") or "").strip()
    auth = str(link.get("auth_method") or "password").strip()
    if auth == "private_key" and not pem:
        raise ValueError("已选私钥认证，请粘贴私钥内容")
    kw: dict[str, Any] = {"hostname": host, "port": port, "username": username, "timeout": timeout}
    if auth == "private_key" and pem:
        kw["pkey"] = _ssh_pkey(pem, passphrase)
    elif password:
        kw["password"] = password
    else:
        kw.update({"allow_agent": True, "look_for_keys": True})
    client = paramiko.SSHClient()
    policy = _ssh_host_key_policy(client, link)
    jump_client = None
    jump = str(link.get("proxy_jump") or "").strip()
    try:
        if jump:
            jh, jp, ju = _parse_jump(jump)
            jump_client = paramiko.SSHClient()
            _ssh_host_key_policy(jump_client, link)
            jkw: dict[str, Any] = {"hostname": jh, "port": jp, "username": ju or username, "timeout": timeout}
            if kw.get("pkey"):
                jkw["pkey"] = kw["pkey"]
            elif password:
                jkw["password"] = password
            jump_client.connect(**jkw)
            kw["sock"] = jump_client.get_transport().open_channel("direct-tcpip", (host, port), ("127.0.0.1", 0))
        client.connect(**kw)
        transport = client.get_transport()
        if transport and keepalive > 0:
            transport.set_keepalive(keepalive)
        _, stdout, _ = client.exec_command("echo zk-ssh-ok", timeout=timeout)
        out = stdout.read().decode("utf-8", errors="ignore").strip()
        if "zk-ssh-ok" not in out:
            raise RuntimeError("SSH 已连通但未收到回显")
    finally:
        client.close()
        if jump_client:
            jump_client.close()
    return (f"SSH 已连通 · {username}@{host}:{port} · {policy}"
            + (f" · ProxyJump {jump}" if jump else ""))


def ssh_command(link: dict[str, Any], with_password: bool = False) -> str:
    """生成 OpenSSH 原生命令，字段与 _ssh_connect_once 完全同源。"""
    host = str(link.get("host") or "").strip()
    username = str(link.get("username") or "").strip()
    if not host or not username:
        return ""
    port = int(link.get("port") or 22)
    timeout = int(link.get("timeout") or 10)
    keepalive = int(link.get("keepalive") or 30)
    count = int(link.get("keepalive_count") or 3)
    auth = str(link.get("auth_method") or "password").strip()
    parts = ["ssh", "-p", str(port), "-o", f"ConnectTimeout={timeout}"]
    if keepalive > 0:
        parts += ["-o", f"ServerAliveInterval={keepalive}", "-o", f"ServerAliveCountMax={count}"]
    parts += ["-o", "StrictHostKeyChecking=" + ("yes" if link.get("host_key") == "strict" else "no")]
    if auth == "private_key" and str(link.get("private_key") or "").strip():
        parts += ["-i", "~/.ssh/id_ed25519"]
    jump = str(link.get("proxy_jump") or "").strip()
    if jump:
        parts += ["-J", jump]
    for fw in parse_port_forwards(link.get("port_forwards", "")):
        spec = f"{fw['listen_port']}:{fw['target_host']}:{fw['target_port']}"
        parts += ["-L" if fw["direction"] == "L" else "-R", spec]
    if with_password and str(link.get("password") or "").strip() and auth != "private_key":
        parts = ["sshpass", "-p", "'" + str(link["password"]).replace("'", "'\\''") + "'"] + parts
    parts.append(f"{username}@{host}")
    return " ".join(parts)


async def probe(link: dict[str, Any]) -> tuple[bool, int | None, str]:
    """真实探测一条云端连接，返回 (在线, 延迟ms, 说明)。"""
    mode = link.get("mode")
    if mode == "ssh":
        t0 = time.monotonic()
        limit = min(max(int(link.get("timeout") or 10) + 3, 6), 15)
        try:
            desc = await asyncio.wait_for(asyncio.to_thread(_ssh_connect_once, link), timeout=limit)
            return True, int((time.monotonic() - t0) * 1000), desc
        except asyncio.TimeoutError:
            return False, None, f"SSH 连接超时（>{limit}s，请检查主机 / ProxyJump 可达性）"
        except Exception as e:
            return False, None, f"SSH 连接失败：{str(e)[:160]}"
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
    variants = api_key_variants(link)
    try:
        async with httpx.AsyncClient(verify=False, timeout=4.0, follow_redirects=True) as cli:
            if variants:
                last = 0
                for headers, label in variants:
                    params = {"api_key": str(link.get("api_key") or "")} if label == "query api_key" else None
                    r = await cli.get(url + "/api/version", headers=headers, params=params)
                    last = r.status_code
                    if r.status_code == 200:
                        return True, int((time.monotonic() - t0) * 1000), f"云端响应正常 · API Key 鉴权通过（{label}）"
                return False, int((time.monotonic() - t0) * 1000), f"API Key 鉴权未通过（云端 HTTP {last}）"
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
        raise HTTPException(400, "连接方式仅支持 direct / tailscale / relay / ssh")
    name = str(payload.get("name") or "").strip() or f"云服务器-{lid}"
    item = {
        "id": lid, "name": name, "mode": mode,
        "host": str(payload.get("host") or "").strip(),
        "port": str(payload.get("port") or ("22" if mode == "ssh" else "443")).strip(),
        "scheme": str(payload.get("scheme") or "https").strip(),
        "token": str(payload.get("token") or "").strip(),
        "api_key": str(payload.get("api_key") or "").strip(),
        "api_key_header": str(payload.get("api_key_header") or "auto").strip(),
        "relay_id": str(payload.get("relay_id") or lid).strip(),
        # OpenSSH 原生字段
        "username": str(payload.get("username") or "").strip(),
        "auth_method": str(payload.get("auth_method") or "password").strip(),
        "password": str(payload.get("password") or "").strip(),
        "private_key": str(payload.get("private_key") or "").strip(),
        "passphrase": str(payload.get("passphrase") or "").strip(),
        "proxy_jump": str(payload.get("proxy_jump") or "").strip(),
        "port_forwards": str(payload.get("port_forwards") or "").strip(),
        "host_key": str(payload.get("host_key") or "auto").strip(),
        "timeout": int(payload.get("timeout") or 10),
        "keepalive": int(payload.get("keepalive") or 30),
        "keepalive_count": int(payload.get("keepalive_count") or 3),
        "auto_reconnect": bool(payload.get("auto_reconnect", True)),
        "enabled": bool(payload.get("enabled", True)),
        "status": "offline", "latency_ms": None, "error": "",
    }
    if item["api_key_header"] not in API_KEY_HEADERS:
        raise HTTPException(400, "API Key 鉴权头仅支持 auto / bearer / x-api-key")
    if mode == "ssh":
        if item["auth_method"] not in ("password", "private_key", "agent", "keyboard_interactive"):
            raise HTTPException(400, "SSH 认证方式仅支持 password / private_key / agent / keyboard_interactive")
        try:
            parse_port_forwards(item["port_forwards"])
        except ValueError as e:
            raise HTTPException(400, str(e))
    # 更新时保留已有敏感字段（留空 = 不改）
    for i, old in enumerate(d["links"]):
        if old["id"] == lid:
            for k in CLOUD_SECRETS:
                if not item.get(k):
                    item[k] = old.get(k, "")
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
    link = next((x for x in d["links"] if x["id"] == link_id), None) if link_id else None
    if link_id and not link:
        raise HTTPException(404, "连接不存在")
    d["active_id"] = link_id or None
    _save(d)
    res: dict[str, Any] = {"ok": True, "active_id": d["active_id"]}
    if link:
        # 仅本机同源激活时下发一次，供浏览器注入云端请求头；列表接口始终掩码回显
        res["api_key"] = link.get("api_key", "") or link.get("token", "")
        res["api_key_header"] = link.get("api_key_header", "auto")
    if link and link.get("mode") == "ssh":
        res["ssh_command"] = ssh_command(link)
        res["hint"] = "SSH 隧道为命令透传通道：复制下方 OpenSSH 命令在本机或云端执行，建立端口转发后再访问对应本地端口；网页入口保持不变。"
    return res


@router.get("/api/cloud/links/{link_id}/ssh-command")
def get_ssh_command(link_id: str, with_password: bool = False, password: str | None = None):
    """生成 OpenSSH 原生隧道命令（默认不含明文口令，需 sshpass 时显式指定）。"""
    _auth(password)
    d = _load()
    link = next((x for x in d["links"] if x["id"] == link_id), None)
    if not link:
        raise HTTPException(404, "连接不存在")
    if link.get("mode") != "ssh":
        raise HTTPException(400, "仅 SSH 连接方式支持生成 OpenSSH 命令")
    cmd = ssh_command(link, with_password=with_password)
    return {
        "ok": True, "command": cmd,
        "host": link.get("host"), "port": link.get("port"), "username": link.get("username"),
        "proxy_jump": link.get("proxy_jump"),
        "port_forward_rules": parse_port_forwards(link.get("port_forwards", "")),
        "hint": "命令与连通性探测使用同一套 OpenSSH 原生字段（主机/端口/用户名/认证/ProxyJump/端口转发/超时保活/主机密钥策略）；"
                "私钥认证请先在本机放置对应私钥并配置权限 600。",
    }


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
    expected = link.get("token", "") or link.get("api_key", "")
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
