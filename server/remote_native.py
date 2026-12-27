"""严格按官方源码实现的 CrossDesk / RustDesk 原生远控配置中心。

源码基准：
- kunkundi/crossdesk @ fe32771:
    docs/CONNECTIONS.md, docs/connection-architecture.md, docs/COMMAND_LINE.md,
    docs/USER_GUIDE.md, docs/RELAY_POLICY.md, apps/mcp/README.md
- rustdesk/rustdesk @ 8cf2266:
    flutter/lib/common.dart, flutter/lib/mobile/pages/scan_page.dart,
    flutter/lib/consts.dart, flutter/lib/desktop/pages/connection_page.dart,
    src/server/connection.rs, src/ui.rs

原则：仅做「配置透传 + 状态回显」，不自创协议、不改写握手、不替换加密算法。
两款原生客户端均无「扫码连接设备」与「SSH 隧道穿透」，见 NATIVE_FACTS 的源码依据。
"""
from __future__ import annotations

import asyncio
import base64
import configparser
import io
import ipaddress
import json
import re
import socket
import time
import uuid
from typing import Any
from urllib.parse import quote, urlparse

from fastapi import APIRouter, HTTPException

from . import secret_box
from .config import ROOT

router = APIRouter()
STORE = ROOT / "data" / "remote_native.json"
_auth = None

VENDORS = ("crossdesk", "rustdesk")
VENDOR_NAMES = {"crossdesk": "CrossDesk MCP", "rustdesk": "RustDesk"}
SECRET_FIELDS = ("password", "passphrase", "private_key", "proxy_password", "token")

# 严格来自官方源码的「原生不存在」事实与依据
NATIVE_FACTS = {
    "crossdesk": {
        "qr_connect": {
            "supported": False,
            "label": "扫码连接设备",
            "reason": "官方源码无二维码生成/扫描与出码接入流程；可信设备配对使用复制粘贴配对信息。",
            "source": "docs/CONNECTIONS.md:51-63；docs/connection-architecture.md:244-258；全仓 QR/扫码检索 0 命中",
        },
        "ssh_tunnel": {
            "supported": False,
            "label": "SSH 隧道穿透",
            "reason": "源码中 ssh 仅指运行 CLI 的终端环境（SSH_TTY / ssh -t），并非远控连接方式。",
            "source": "apps/mcp/src/environment.ts:19；apps/cli/docs/terminal-client.md:50",
        },
    },
    "rustdesk": {
        "qr_connect": {
            "supported": False,
            "label": "扫码连接设备",
            "reason": "原生二维码仅用于导入服务器配置（config=<反转 base64 JSON>）与绑定 2FA 验证器，无出码连接/有效期/握手/绑定/错误码。",
            "source": "flutter/lib/mobile/pages/scan_page.dart:57-140；flutter/lib/common.dart:2995-3043；src/ui.rs:690-708",
        },
        "ssh_tunnel": {
            "supported": False,
            "label": "SSH 隧道穿透",
            "reason": "原生仅实现自有协议的 TCP tunneling / Port Forward，不是 SSH 隧道。",
            "source": "src/server/connection.rs:317-332,3162-3169；flutter/lib/consts.dart:137",
        },
    },
}

# 前端面板清单（顺序、命名、默认值、校验均对齐源码）
METHOD_SPECS = {
    "crossdesk": [
        {"key": "device_id", "name": "设备 ID 连接", "default": True,
         "source": "docs/CONNECTIONS.md:18-30；docs/COMMAND_LINE.md:25-29",
         "fields": "device_id(9位)、password(6位字母/数字)、server(host:port[/path])、turn_mode(0-4)"},
        {"key": "ip_direct", "name": "IP 直连", "default": False,
         "source": "docs/CONNECTIONS.md:32-40；docs/connection-architecture.md:296-298",
         "fields": "host(IP/IPv6/域名/mDNS)、port(默认52888)、password(6位数字)、enable_ip_direct、ip_direct_only"},
        {"key": "web_client", "name": "Web 客户端", "default": False,
         "source": "docs/USER_GUIDE.md:115；kunkundi/crossdesk-web-client",
         "fields": "url(https://web.crossdesk.cn/)、device_id、password"},
        {"key": "cli_mcp", "name": "终端 CLI / MCP", "default": False,
         "source": "apps/cli/README.md；apps/mcp/README.md",
         "fields": "mcp_path、cli_path、mode(view/bridge/agent)、connection(device_id/ip)、force_relay"},
        {"key": "proxy", "name": "网络代理", "default": False,
         "source": "docs/USER_GUIDE.md:441-463；docs/RELAY_POLICY.md:17",
         "fields": "type(HTTP/SOCKS5)、host、port、username、password、mode(仅信令/全会话需TURN/TCP)"},
        {"key": "trusted_devices", "name": "可信设备配对", "default": False,
         "source": "docs/CONNECTIONS.md:51-63；docs/connection-architecture.md:244-258",
         "fields": "pairing_info(复制粘贴，非扫码)、指纹、only_trusted、devices_json"},
    ],
    "rustdesk": [
        {"key": "id_relay", "name": "ID + 密码（P2P / 中继）", "default": True,
         "source": "flutter/lib/common.dart:2995-3047,3655-3709；src/server/connection.rs:317-332",
         "fields": "id、password、custom-rendezvous-server、relay-server、api-server、key(公钥)、direct-server、2FA"},
        {"key": "tcp_tunnel", "name": "TCP tunneling / Port Forward", "default": False,
         "source": "flutter/lib/consts.dart:137；src/server/connection.rs:3162-3169",
         "fields": "enable-tunnel(Y/N)、target、port(默认3389)、rdp、username"},
        {"key": "proxy", "name": "Socks5/Http(s) Proxy", "default": False,
         "source": "flutter/lib/desktop/pages/desktop_setting_page.dart:3319-3378",
         "fields": "proxy、username、password（mainSetSocks 三元组）"},
        {"key": "web_console", "name": "API Server / Web Console", "default": False,
         "source": "src/server/connection.rs:1678；flutter/lib/common/widgets/peer_tab_page.dart:553",
         "fields": "api-server"},
        {"key": "qr_config", "name": "服务器配置二维码（仅导入/分享配置）", "default": False,
         "source": "flutter/lib/mobile/pages/scan_page.dart:57-140；flutter/lib/common.dart:2995-3043",
         "fields": "config=<反转 base64 JSON>{host,relay,api,key}、rustdesk://config/<code>"},
        {"key": "uri_links", "name": "URI 深链 / 连接类型", "default": False,
         "source": "flutter/lib/common.dart:2274-2505；connection_page.dart:333-373",
         "fields": "rustdesk://connection/new/{id}、--connect/--port-forward/--rdp/--terminal"},
    ],
}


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
            "uri_template": "",  # 官方无 crossdesk:// URI scheme，不自创
            "devices": {},
            "config_ini": "",
            "methods": {
                "device_id": {
                    "enabled": True, "device_id": "", "password": "", "server": "",
                    "turn_mode": 1, "remember_password": False, "trusted_pairing": "",
                },
                "ip_direct": {
                    "enabled": False, "enable_ip_direct": True, "ip_direct_only": False,
                    "host": "", "port": 52888, "password": "", "udp_port_range": "",
                },
                "web_client": {
                    "enabled": False, "url": "https://web.crossdesk.cn/",
                    "device_id": "", "password": "",
                },
                "cli_mcp": {
                    "enabled": True, "mcp_path": "", "cli_path": "", "mode": "agent",
                    "connection": "device_id", "device_id": "", "host": "", "port": 52888,
                    "force_relay": False,
                },
                "proxy": {
                    "enabled": False, "type": "http", "host": "", "port": 0,
                    "username": "", "password": "", "mode": "full",
                },
                "trusted_devices": {
                    "enabled": False, "pairing_info": "", "only_trusted": False,
                    "devices_json": "",
                },
            },
            "logs": [],
        },
        "rustdesk": {
            "enabled": True,
            "relay_server": "",
            "relay_port": 21115,
            "public_key": "",
            "uri_template": "rustdesk://connection/new/{id}",
            "devices": {},
            "config_toml": "",
            "methods": {
                "id_relay": {
                    "enabled": True, "id": "", "password": "",
                    "custom_rendezvous_server": "", "relay_server": "", "api_server": "",
                    "key": "", "direct_server": False, "relay": False, "two_factor_code": "",
                },
                "tcp_tunnel": {
                    "enabled": False, "enable_tunnel": "N", "target": "",
                    "port": 3389, "rdp": False, "username": "",
                },
                "proxy": {"enabled": False, "proxy": "", "username": "", "password": ""},
                "web_console": {"enabled": False, "api_server": ""},
                "qr_config": {
                    "enabled": False, "share_code": "", "host": "", "relay": "",
                    "api": "", "key": "",
                },
                "uri_links": {
                    "enabled": False, "template": "rustdesk://connection/new/{id}",
                    "connection_type": "remote",
                },
            },
            "logs": [],
        },
    }


def _log(cfg: dict[str, Any], action: str, ok: bool, message: str) -> None:
    logs = cfg.setdefault("logs", [])
    logs.insert(0, {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "action": action,
                    "ok": bool(ok), "message": str(message)[:240]})
    del logs[50:]


def _merge(base: dict[str, Any], saved: dict[str, Any]) -> dict[str, Any]:
    """递归合并旧配置，保留未知字段并补齐新增原生字段。"""
    for k, v in saved.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            _merge(base[k], v)
        else:
            base[k] = v
    return base


def _load(reveal: bool = True) -> dict[str, Any]:
    """返回明文配置供业务/探测/导出使用；落库加密统一由 _save() 完成。"""
    d = _defaults()
    if STORE.exists():
        try:
            saved = json.loads(STORE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                _merge(d, saved)
        except Exception:
            pass
    # 兼容旧版顶层字段同步到原生主方式
    cd_id = d["crossdesk"]["methods"]["device_id"]
    rd_id = d["rustdesk"]["methods"]["id_relay"]
    for dev in (d["crossdesk"].get("devices") or {}).values():
        if not cd_id["device_id"] and dev.get("id"):
            cd_id["device_id"] = dev["id"]
            cd_id["password"] = dev.get("password", "")
    if d["rustdesk"].get("relay_server") and not rd_id["relay_server"]:
        rd_id["relay_server"] = d["rustdesk"]["relay_server"]
    if d["rustdesk"].get("public_key") and not rd_id["key"]:
        rd_id["key"] = d["rustdesk"]["public_key"]
    return secret_box.reveal(d, SECRET_FIELDS) if reveal else d


def _save(d: dict[str, Any]) -> None:
    secret_box.seal(d, SECRET_FIELDS)
    STORE.parent.mkdir(parents=True, exist_ok=True)
    STORE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def _public(d: dict[str, Any]) -> dict[str, Any]:
    safe = secret_box.public_view(d, SECRET_FIELDS)
    for v in VENDORS:
        for did, dev in (safe[v].get("devices") or {}).items():
            dev["default_role"] = "主力" if d["primary"] == v else "备选"
    safe["native_facts"] = NATIVE_FACTS
    safe["method_specs"] = METHOD_SPECS
    return safe


def _tcp_probe(host: str, port: int, timeout: float = 2.0) -> tuple[bool, str]:
    try:
        t0 = time.monotonic()
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True, f"{host}:{port} 可达 ({int((time.monotonic()-t0)*1000)}ms)"
    except Exception as e:
        return False, f"{host}:{port} 不可达（{type(e).__name__}）"


# ---------- 原生字段校验（严格照抄官方规则） ----------
def _validate_cd_id(pid: str) -> str | None:
    if not re.fullmatch(r"\d{9}", pid):
        return "CrossDesk 需要 9 位数字设备 ID（docs/CONNECTIONS.md:22）"
    return None


def _validate_cd_id_password(pwd: str) -> str | None:
    if not re.fullmatch(r"[A-Za-z0-9]{6}", pwd):
        return "CrossDesk ID 模式需要 6 位数字或英文字母密码，区分大小写（docs/CONNECTIONS.md:26）"
    return None


def _validate_cd_ip_password(pwd: str) -> str | None:
    if not re.fullmatch(r"\d{6}", pwd):
        return "CrossDesk IP 直连需要 6 位数字密码（docs/CONNECTIONS.md:39）"
    return None


def _validate_ip_host(host: str) -> str | None:
    h = host.strip()
    if not h:
        return "缺少 IP / 域名"
    bare = h[1:-1].split("]:")[0] if h.startswith("[") else h
    try:
        ipaddress.ip_address(bare)
        return None
    except ValueError:
        pass
    if re.fullmatch(r"[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+", bare):
        return None
    return "地址须为 IPv4、IPv6、域名或 .local 名称（docs/CONNECTIONS.md:38）"


def _validate_cd_server(server: str) -> str | None:
    s = server.strip()
    if not s or s == "public":
        return None
    if not re.fullmatch(r"[A-Za-z0-9._-]+(:\d{1,5})?(/[^\s]+)?", s):
        return "自建信令服务器格式须为 host:port[/path] 或 public（docs/COMMAND_LINE.md:27）"
    return None


# ---------- RustDesk 原生 ServerConfig 编解码（照抄 common.dart:2995-3043） ----------
def rd_server_config_decode(msg: str) -> dict[str, str]:
    """对应 ServerConfig.decode：兼容明文 JSON 与字符反转的 base64。"""
    s = str(msg or "").strip()
    if s.startswith("config="):
        s = s[len("config="):]
    try:
        obj = json.loads(s)
    except Exception:
        rev = s[::-1]
        rev += "=" * (-len(rev) % 4)
        raw = base64.b64decode(rev, validate=False)
        obj = json.loads(raw.decode("utf-8", errors="replace"))
    if not isinstance(obj, dict):
        raise ValueError("Invalid QR code")
    return {
        "host": str(obj.get("host") or "").strip(),
        "relay": str(obj.get("relay") or "").strip(),
        "api": str(obj.get("api") or "").strip(),
        "key": str(obj.get("key") or "").strip(),
    }


def rd_server_config_encode(host: str, relay: str, api: str, key: str) -> str:
    """对应 ServerConfig.encode：base64UrlEncode(jsonEncode(config)) 后字符反转。"""
    cfg = {"host": host.strip(), "relay": relay.strip(), "api": api.strip(), "key": key.strip()}
    blob = base64.urlsafe_b64encode(json.dumps(cfg, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).decode("ascii")
    return blob[::-1]


def _rd_qr_png_data_url(share_code: str) -> str:
    import qrcode
    import qrcode.image.svg  # noqa: F401
    from PIL import Image  # noqa: F401
    import io as _io
    img = qrcode.make(share_code, box_size=6, border=2)
    buf = _io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


# ---------- 原生连通性探测 ----------
async def probe_vendor(d: dict[str, Any], vendor: str, device_id: str = "", method: str = "") -> dict[str, Any]:
    cfg = d.get(vendor) or {}
    methods = cfg.get("methods") or {}
    t0 = time.monotonic()
    checks: list[str] = []
    failures: list[str] = []

    async def add_ok(msg: str) -> None:
        checks.append(msg)

    async def add_fail(msg: str) -> None:
        failures.append(msg)

    def finish() -> dict[str, Any]:
        ok = not failures and bool(checks)
        msg = "；".join(checks + failures) or "未启用任何原生连接方式"
        return {"ok": ok, "online": ok, "latency_ms": int((time.monotonic() - t0) * 1000) if ok else None,
                "message": msg, "method": method or "all"}

    if device_id:
        dev = (cfg.get("devices") or {}).get(device_id)
        if not dev:
            return {"ok": False, "online": False, "message": "未找到该设备的原生远控配置"}
        pid = str(dev.get("id") or "").strip()
        pwd = str(dev.get("password") or "").strip()
        if vendor == "crossdesk":
            err = _validate_cd_id(pid) or (_validate_cd_id_password(pwd) if dev.get("mode", "device_id") == "device_id" else _validate_cd_ip_password(pwd))
            if err:
                return {"ok": False, "online": False, "message": err}
            await add_ok("CrossDesk 原生凭据格式正确")
            if dev.get("ip"):
                ok, msg = _tcp_probe(str(dev["ip"]), int(dev.get("port") or 52888))
                (add_ok if ok else add_fail)(msg)
            return finish()
        else:
            if not pid or not pwd:
                return {"ok": False, "online": False, "message": "RustDesk 需要设备 ID 与访问密码"}
            await add_ok("RustDesk 原生凭据已配置")
            host = str(dev.get("relay_server") or methods.get("id_relay", {}).get("relay_server") or "").strip()
            if host:
                ok, msg = _tcp_probe(host, int(methods.get("id_relay", {}).get("relay_port", 21115)))
                (add_ok if ok else add_fail)(msg)
            return finish()

    # 按原生方式逐项探测
    if vendor == "crossdesk":
        m = methods.get("device_id", {})
        if m.get("enabled"):
            pid, pwd = str(m.get("device_id") or "").strip(), str(m.get("password") or "").strip()
            if not pid and not pwd:
                await add_fail("设备 ID 连接：未填写 9 位 ID 与 6 位密码")
            elif (err := _validate_cd_id(pid)) or (err2 := _validate_cd_id_password(pwd)):
                await add_fail("设备 ID 连接：" + (err or err2))
            else:
                await add_ok("设备 ID 连接：9 位 ID + 6 位字母数字密码格式正确")
                server = str(m.get("server") or "").strip()
                if (serr := _validate_cd_server(server)):
                    await add_fail("自建信令：" + serr)
                elif server and server != "public":
                    sp = urlparse("//" + server)
                    ok, msg = _tcp_probe(sp.hostname or server, sp.port or 443)
                    (add_ok if ok else add_fail)("自建信令 " + msg)
                tm = int(m.get("turn_mode", 1))
                if tm not in (0, 1, 2, 3, 4):
                    await add_fail("turn_mode 仅支持 0/1/2/3/4")
                else:
                    await add_ok(f"turn_mode={tm}（{('关闭','自动','UDP中继','TCP中继','仅服务端中继')[tm]}）")
        m = methods.get("ip_direct", {})
        if m.get("enabled"):
            host, port = str(m.get("host") or "").strip(), int(m.get("port") or 52888)
            if (herr := _validate_ip_host(host)):
                await add_fail("IP 直连：" + herr)
            elif (perr := _validate_cd_ip_password(str(m.get("password") or "").strip())):
                await add_fail("IP 直连：" + perr)
            else:
                ok, msg = _tcp_probe(host.strip("[]"), port)
                (add_ok if ok else add_fail)("IP 直连 " + msg)
        m = methods.get("web_client", {})
        if m.get("enabled"):
            await add_ok("Web 客户端入口：https://web.crossdesk.cn/（使用设备 ID + 密码）")
        m = methods.get("cli_mcp", {})
        if m.get("enabled"):
            p = str(m.get("mcp_path") or "").strip()
            await add_ok("MCP 包路径" + ("已就绪" if p and __import__("pathlib").Path(p).exists() else "待填写/未找到")) if p else None
        m = methods.get("proxy", {})
        if m.get("enabled"):
            host = str(m.get("host") or "").strip()
            if not host:
                await add_fail("网络代理：未填写代理地址")
            elif m.get("mode") == "full" and int(m.get("turn_mode", 1)) not in (2, 3):
                await add_fail("全会话代理要求 turn_mode=2(UDP) 或 3(TCP)（docs/RELAY_POLICY.md:17）")
            else:
                ok, msg = _tcp_probe(host, int(m.get("port") or (1080 if m.get("type") == "socks5" else 8080)))
                (add_ok if ok else add_fail)("网络代理 " + msg)
        m = methods.get("trusted_devices", {})
        if m.get("enabled"):
            await add_ok("可信设备配对：" + ("已导入配对信息" if str(m.get("pairing_info") or "").strip() else "待复制粘贴配对信息（非扫码）"))
        if method == "native_facts":
            await add_ok("官方源码无扫码连接设备与 SSH 隧道穿透，详见 native_facts")
        return finish()

    # RustDesk
    m = methods.get("id_relay", {})
    if m.get("enabled"):
        pid, pwd = str(m.get("id") or "").strip(), str(m.get("password") or "").strip()
        if not pid or not pwd:
            await add_fail("ID + 密码：未填写设备 ID / 密码")
        else:
            await add_ok("ID + 密码（P2P / 中继）已配置")
            host = str(m.get("relay_server") or cfg.get("relay_server") or "").strip()
            if host:
                ok, msg = _tcp_probe(host, int(cfg.get("relay_port") or 21115))
                (add_ok if ok else add_fail)("自建中继 " + msg)
    m = methods.get("tcp_tunnel", {})
    if m.get("enabled"):
        if str(m.get("enable_tunnel") or "").upper() != "Y":
            await add_fail("TCP tunneling：enable-tunnel 须为 Y")
        elif not str(m.get("target") or "").strip():
            await add_fail("TCP tunneling：未填写目标地址")
        else:
            await add_ok(f"TCP tunneling 已启用 → {m['target']}:{m.get('port', 3389)}")
    m = methods.get("proxy", {})
    if m.get("enabled"):
        host = str(m.get("proxy") or "").strip()
        if not host:
            await add_fail("Socks5/Http(s) Proxy：未填写代理地址")
        else:
            hp = urlparse("//" + host)
            ok, msg = _tcp_probe(hp.hostname or host, hp.port or 1080)
            (add_ok if ok else add_fail)("Socks5/Http(s) Proxy " + msg)
    m = methods.get("web_console", {})
    if m.get("enabled"):
        api = str(m.get("api_server") or "").strip()
        if not api:
            await add_fail("API Server / Web Console：未填写 api-server")
        else:
            ap = urlparse(api if "://" in api else "//" + api)
            ok, msg = _tcp_probe(ap.hostname or api, ap.port or (443 if api.startswith("https") else 80))
            (add_ok if ok else add_fail)("API Server " + msg)
    m = methods.get("qr_config", {})
    if m.get("enabled"):
        if str(m.get("share_code") or "").strip():
            await add_ok("服务器配置二维码分享码已生成/导入（非扫码连接设备）")
        else:
            await add_fail("服务器配置二维码：先填写 host/relay/api/key 或扫码导入")
    if method == "native_facts":
        await add_ok("官方源码无扫码连接设备与 SSH 隧道穿透，详见 native_facts")
    return finish()


# ---------- 原生配置导入 / 导出 ----------
def import_native(vendor: str, text: str, d: dict[str, Any]) -> dict[str, Any]:
    txt = (text or "").strip()
    if not txt:
        raise HTTPException(400, "配置内容为空")
    cfg = d[vendor]
    methods = cfg["methods"]
    imported: list[str] = []

    if vendor == "rustdesk" and (txt.startswith("config=") or txt.startswith("rustdesk://config/")):
        code = txt[len("rustdesk://config/"):] if txt.startswith("rustdesk://config/") else txt
        sc = rd_server_config_decode(code)
        methods["id_relay"].update({
            "custom_rendezvous_server": sc["host"], "relay_server": sc["relay"],
            "api_server": sc["api"], "key": sc["key"],
        })
        cfg["relay_server"] = sc["relay"]
        cfg["public_key"] = sc["key"]
        methods["qr_config"].update({**sc, "share_code": rd_server_config_encode(**sc)})
        imported = ["host", "relay", "api", "key"]
    else:
        # 兼容 config.ini / rustdesk.toml / Windows .reg 注册表导出
        flat: dict[str, str] = {}
        if txt.startswith("Windows Registry Editor") or txt.startswith("["):
            for line in txt.splitlines():
                mm = re.match(r'\s*"([^"]+)"\s*=\s*"([^"]*)"', line)
                if mm:
                    flat[mm.group(1).lower()] = mm.group(2)
                else:
                    mm = re.match(r"\s*([A-Za-z0-9_.-]+)\s*=\s*\"?([^\";]*)\"?", line)
                    if mm:
                        flat[mm.group(1).strip().lower()] = mm.group(2).strip()
        else:
            cp = configparser.ConfigParser(interpolation=None, strict=False)
            cp.optionxform = str
            try:
                cp.read_string(txt)
                for sec in cp.sections():
                    for k, v in cp.items(sec):
                        flat[k.strip().lower()] = v.strip().strip('"').strip("'")
            except configparser.Error:
                for line in txt.splitlines():
                    mm = re.match(r"\s*([A-Za-z0-9_.-]+)\s*=\s*\"?([^\";]*)\"?", line)
                    if mm:
                        flat[mm.group(1).strip().lower()] = mm.group(2).strip()
        mapping = {
            "crossdesk": {
                "server": ("device_id", "server"), "custom_server": ("device_id", "server"),
                "turn_mode": ("device_id", "turn_mode"),
                "enable_ip_direct": ("ip_direct", "enable_ip_direct"),
                "ip_direct_only": ("ip_direct", "ip_direct_only"),
                "ip_direct_port": ("ip_direct", "port"),
                "proxy_type": ("proxy", "type"), "proxy_host": ("proxy", "host"),
                "proxy_port": ("proxy", "port"), "proxy_username": ("proxy", "username"),
            },
            "rustdesk": {
                "custom-rendezvous-server": ("id_relay", "custom_rendezvous_server"),
                "relay-server": ("id_relay", "relay_server"),
                "api-server": ("id_relay", "api_server"),
                "key": ("id_relay", "key"),
                "enable-tunnel": ("tcp_tunnel", "enable_tunnel"),
                "direct-server": ("id_relay", "direct_server"),
            },
        }.get(vendor, {})
        for k, v in flat.items():
            if k in mapping:
                sec, fld = mapping[k]
                target = methods[sec]
                if fld in ("turn_mode", "port", "proxy_port"):
                    try:
                        target[fld] = int(v)
                    except ValueError:
                        continue
                elif fld in ("enable_ip_direct", "ip_direct_only", "direct_server"):
                    target[fld] = str(v).upper() in ("1", "TRUE", "Y", "YES", "ON")
                else:
                    target[fld] = v
                imported.append(k)
            elif vendor == "crossdesk" and k == "connection_mode":
                methods["device_id"]["enabled"] = v != "ip"
                methods["ip_direct"]["enabled"] = v == "ip"
                imported.append(k)
        if vendor == "rustdesk":
            cfg["relay_server"] = methods["id_relay"]["relay_server"]
            cfg["public_key"] = methods["id_relay"]["key"]

    if not imported:
        raise HTTPException(400, "未识别到原生配置字段（支持 config.ini / rustdesk.toml / 注册表 / config= 配置二维码）")
    cfg["config_ini" if vendor == "crossdesk" else "config_toml"] = txt[:20000]
    _log(cfg, f"导入原生配置({vendor})", True, f"识别 {len(imported)} 项：{', '.join(imported[:8])}")
    return {"ok": True, "imported": imported}


def export_native(vendor: str, d: dict[str, Any]) -> dict[str, Any]:
    cfg = d[vendor]
    m = cfg["methods"]
    if vendor == "crossdesk":
        lines = ["[Settings]",
                 f"connection_mode = {'ip' if m['ip_direct']['enabled'] and not m['device_id']['enabled'] else 'id'}",
                 f"enable_ip_direct = {'true' if m['ip_direct']['enable_ip_direct'] else 'false'}",
                 f"ip_direct_only = {'true' if m['ip_direct']['ip_direct_only'] else 'false'}",
                 f"ip_direct_port = {m['ip_direct']['port']}",
                 f"turn_mode = {m['device_id']['turn_mode']}",
                 f"server = {m['device_id']['server']}",
                 f"proxy_type = {m['proxy']['type']}",
                 f"proxy_host = {m['proxy']['host']}",
                 f"proxy_port = {m['proxy']['port']}"]
        return {"ok": True, "vendor": vendor, "filename": "config.ini",
                "content": "\n".join(lines) + "\n",
                "hint": "对应 CrossDesk 缓存目录 config.ini 的 [Settings] 节（docs/COMMAND_LINE.md:172-181）"}
    idm = m["id_relay"]
    sc = {"host": idm["custom_rendezvous_server"], "relay": idm["relay_server"],
          "api": idm["api_server"], "key": idm["key"]}
    share = rd_server_config_encode(**sc)
    lines = [f'custom-rendezvous-server = "{sc["host"]}"',
             f'relay-server = "{sc["relay"]}"',
             f'api-server = "{sc["api"]}"',
             f'key = "{sc["key"]}"',
             f'enable-tunnel = "{m["tcp_tunnel"]["enable_tunnel"]}"',
             f'direct-server = "{"Y" if idm["direct_server"] else "N"}"']
    return {"ok": True, "vendor": vendor, "filename": "rustdesk.toml",
            "content": "\n".join(lines) + "\n", "share_code": share,
            "qr_data_url": _rd_qr_png_data_url(share),
            "prefixed_qr": "config=" + share,
            "hint": "与 rustdesk.toml / Windows 注册表项互换；config= 分享码供原生移动端扫码导入服务器配置（flutter/lib/common.dart:3012-3043）"}


# ---------- API ----------
@router.get("/api/remote/native")
def get_native(password: str | None = None):
    _auth(password)
    return _public(_load())


@router.get("/api/remote/native/methods")
def get_methods(password: str | None = None):
    """原生连接方式清单与「不存在」事实的源码依据，供前端自检展示。"""
    _auth(password)
    return {"vendors": VENDOR_NAMES, "methods": METHOD_SPECS, "native_facts": NATIVE_FACTS}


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
    return {"ok": True, **_public(d)}


@router.post("/api/remote/native/{vendor}")
def update_vendor(vendor: str, payload: dict, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    cfg = d[vendor]
    changed = []
    for k in ("enabled", "mcp_path", "uri_template", "relay_server", "relay_port", "public_key",
              "config_ini", "config_toml"):
        if k in payload:
            cfg[k] = payload[k]
            changed.append(k)
    if isinstance(payload.get("methods"), dict):
        _merge(cfg["methods"], payload["methods"])
        changed.append("methods")
        # 同步顶层兼容字段
        if vendor == "rustdesk":
            idm = cfg["methods"]["id_relay"]
            cfg["relay_server"] = idm.get("relay_server") or cfg.get("relay_server", "")
            cfg["public_key"] = idm.get("key") or cfg.get("public_key", "")
            cfg["uri_template"] = cfg["methods"]["uri_links"].get("template") or "rustdesk://connection/new/{id}"
        else:
            cfg["mcp_path"] = cfg["methods"]["cli_mcp"].get("mcp_path") or cfg.get("mcp_path", "")
    dev = payload.get("device")
    if isinstance(dev, dict):
        did = str(dev.get("device_id") or "").strip()
        if not did:
            raise HTTPException(400, "缺少 device_id")
        old = dict(cfg["devices"].get(did) or {})
        old.update({k: v for k, v in dev.items() if k != "device_id" and v != ""})
        cfg["devices"][did] = old
        changed.append("device:" + did)
    if isinstance(payload.get("devices"), dict):
        for did, item in payload["devices"].items():
            old = dict(cfg["devices"].get(str(did)) or {})
            old.update(item)
            cfg["devices"][str(did)] = old
    if changed:
        _log(cfg, f"保存配置({vendor})", True, ", ".join(changed[:8]))
    _save(d)
    return {"ok": True, **_public(d)}


@router.delete("/api/remote/native/{vendor}/{device_id}")
def delete_device(vendor: str, device_id: str, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    if device_id not in d[vendor]["devices"]:
        raise HTTPException(404, "设备配置不存在")
    del d[vendor]["devices"][device_id]
    _log(d[vendor], f"删除设备({device_id})", True, "")
    _save(d)
    return {"ok": True, **_public(d)}


@router.post("/api/remote/native/{vendor}/test")
async def test_native(vendor: str, payload: dict | None = None, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    p = payload or {}
    if p:
        cfg = d[vendor]
        for k in ("mcp_path", "uri_template", "relay_server", "relay_port", "public_key"):
            if k in p:
                cfg[k] = p[k]
        if isinstance(p.get("methods"), dict):
            _merge(cfg["methods"], p["methods"])
        dev = p.get("device")
        if isinstance(dev, dict) and dev.get("device_id"):
            old = dict(cfg["devices"].get(str(dev["device_id"])) or {})
            old.update({k: v for k, v in dev.items() if k != "device_id" and v != ""})
            cfg["devices"][str(dev["device_id"])] = old
    result = await probe_vendor(d, vendor, str(p.get("device_id") or ""), str(p.get("method") or ""))
    _log(d[vendor], f"连通性测试({p.get('method') or p.get('device_id') or '全局'})",
         result["ok"], result["message"])
    _save(d)
    return result


@router.post("/api/remote/native/{vendor}/import")
def import_native_config(vendor: str, payload: dict, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    res = import_native(vendor, str(payload.get("content") or ""), d)
    _save(d)
    return {**res, **_public(d)}


@router.get("/api/remote/native/{vendor}/export")
def export_native_config(vendor: str, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    return export_native(vendor, _load())


@router.post("/api/remote/native/rustdesk/qr-config")
def rustdesk_qr_config(payload: dict, password: str | None = None):
    """生成 RustDesk 原生「服务器配置」分享码与二维码（非扫码连接设备）。"""
    _auth(password)
    sc = {"host": str(payload.get("host") or ""), "relay": str(payload.get("relay") or ""),
          "api": str(payload.get("api") or ""), "key": str(payload.get("key") or "")}
    if not any(sc.values()):
        raise HTTPException(400, "请至少填写 host / relay / api / key 中的一项")
    share = rd_server_config_encode(**sc)
    return {"ok": True, "share_code": share, "prefixed": "config=" + share,
            "qr_data_url": _rd_qr_png_data_url(share),
            "source": "flutter/lib/common.dart:3012-3043；flutter/lib/mobile/pages/scan_page.dart:131-140"}


@router.get("/api/remote/native/{vendor}/uri/{device_id}")
def native_uri(vendor: str, device_id: str, password: str | None = None):
    _auth(password)
    if vendor not in VENDORS:
        raise HTTPException(404, "未知远控类型")
    d = _load()
    dev = (d[vendor].get("devices") or {}).get(device_id)
    if not dev:
        raise HTTPException(404, "未配置该设备的原生远控信息")
    if vendor == "crossdesk":
        # 官方源码无 crossdesk:// scheme，禁止自创协议；仅给出原生入口指引
        return {"ok": False, "vendor": vendor, "device_id": device_id,
                "message": "CrossDesk 官方无 crossdesk:// URI scheme；请通过桌面客户端 / Web 客户端输入 9 位 ID 与 6 位密码，或使用原生 CLI/MCP 连接（docs/CONNECTIONS.md:18-30）",
                "id": dev.get("id"), "uri": ""}
    tpl = str(d["rustdesk"].get("uri_template") or "rustdesk://connection/new/{id}").strip()
    uri = tpl.format(id=quote(str(dev.get("id") or "")), password=quote(str(dev.get("password") or "")))
    return {"ok": True, "vendor": vendor, "device_id": device_id, "uri": uri,
            "id": dev.get("id"), "password_configured": bool(str(dev.get("password") or "").strip()),
            "relay_server": d["rustdesk"].get("relay_server", ""),
            "public_key": d["rustdesk"].get("public_key", "")}
