"""章鱼小店 · 后台中文自动派单与设备自动登记（源码优先、不重写、用户零配置）。

- 用户只与「店长总管」说中文；后台按中文点名或中文动作意图自动派给
  库管(ops)、班长(team)、试菜间(sandbox)，中文回执返回同一对话。
- 新增设备自动写入 config/devices.yaml，无需用户到后台配置。
- 只对 Chief 主会话生效；其他项目/原生群聊会话 100% 原生透传并数据隔离。
- 上游 DS-Bot 源码零改动，既有 @英文派单 作为内部兼容保留。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import yaml
from fastapi import APIRouter, Depends

from .config import DEVICES_PATH, ROOT

router = APIRouter()

_CLOUD_ENDPOINTS: set[str] = set()


def _check_auth(password: str | None = None):
    """延迟导入既有鉴权，避免循环依赖。"""
    from .main import check_auth
    return check_auth(password)


AUDIT_FILE = ROOT / "data" / "dsbot-dispatches.jsonl"
ROLES = ("chief", "ops", "team", "sandbox")
ROLE_CN = {"chief": "店长总管", "ops": "库管", "team": "班长", "sandbox": "试菜间"}
CN_TO_ROLE = {
    "店长总管": "chief", "项目主管": "chief", "店长": "chief", "总管": "chief",
    "库管": "ops", "设备管家": "ops", "设备管理员": "ops",
    "班长": "team", "群管": "team", "团队管家": "team",
    "试菜间": "sandbox", "测试间": "sandbox", "沙箱": "sandbox",
}
_ENGINE_TO_ROLE = {k: k for k in ROLES}

# 中文点名：店长/库管/班长/试菜间 开头，或「让库管……」「派给班长……」
_NAMED_RE = re.compile(
    r"^\s*(?:派给|交给|转给|让|安排|请|叫)?\s*"
    r"(店长总管|项目主管|店长|总管|库管|设备管家|设备管理员|班长|群管|团队管家|试菜间|测试间|沙箱|chief|ops|team|sandbox)"
    r"\s*(?:去|帮忙|帮我|替我)?\s*[，,：:\s]+\s*([^\n]+)", re.I)
# 英文兼容（内部/老习惯）
_PREFIX_RE = re.compile(r"^\s*@(chief|ops|team|sandbox)\s+([^\n]+)", re.I)
_CN_PREFIX_RE = re.compile(r"^\s*(?:派给|交给|转给)\s*(chief|ops|team|sandbox)\s*[：:，,\s]+\s*([^\n]+)", re.I)

# 中文动作意图：无显式点名时，由店长总管自动判断交给哪个伙计
_INTENT_ROUTES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ops", re.compile(r"(新增|添加|接入|登记|录入|配置|批量|部署|安装|远控|开机|关机|唤醒|重启设备|设备维护|巡检设备|添加设备)")),
    ("team", re.compile(r"(建群|新建群|拉人|加成员|建团队|安排成员|定时任务|排班|群发|协同通知)")),
    ("sandbox", re.compile(r"(测试一下|试跑|验证一下|沙箱|试菜|演练|试装|先试|跑一遍)")),
)

_IP_RE = re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b")
_MAC_RE = re.compile(r"\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b")
_PORT_RE = re.compile(r"(?:端口|agent_port|port)\s*[:：=]?\s*(\d{2,5})", re.I)
_DEV_NAME_RE = re.compile(
    r"(?:新增(?:一台|一个)?(?:设备|电脑|主机|服务器)?[:：]?\s*|设备(?:名|名称)[:：]?\s*|叫|名为)"
    r"([\u4e00-\u9fa5A-Za-z0-9_-]{2,28})")


def parse_dispatch(text: str) -> tuple[str, str] | None:
    """中文点名 → 中文动作意图 → 英文兼容；返回 (角色, 指令) 或 None。"""
    if not isinstance(text, str) or not text.strip():
        return None
    for rx in (_NAMED_RE, _PREFIX_RE, _CN_PREFIX_RE):
        m = rx.match(text)
        if m:
            raw = m.group(1).lower()
            role = CN_TO_ROLE.get(m.group(1)) or _ENGINE_TO_ROLE.get(raw)
            instruction = m.group(2).strip()
            if role and instruction:
                return role, instruction
    for role, rx in _INTENT_ROUTES:
        if rx.search(text):
            return role, text.strip()
    return None


DEVICE_CONFIG = Path(os.environ.get("ZK_DEVICES_PATH") or str(DEVICES_PATH))


def _read_devices_doc() -> dict[str, Any]:
    path = DEVICE_CONFIG if DEVICE_CONFIG.exists() else ROOT / "config" / "devices.example.yaml"
    try:
        doc = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        if not isinstance(doc, dict):
            doc = {}
        if not isinstance(doc.get("devices"), list):
            doc["devices"] = []
        return doc
    except Exception:
        return {"devices": []}


def auto_register_devices(instruction: str) -> list[dict[str, Any]]:
    """从中文指令中提取新设备并自动追加写入 config/devices.yaml（零用户配置）。"""
    ip_m = _IP_RE.search(instruction)
    name_m = _DEV_NAME_RE.search(instruction)
    if not ip_m and not name_m:
        return []
    doc = _read_devices_doc()
    devices = doc["devices"]
    existing_ips = {str(d.get("ip") or "") for d in devices if isinstance(d, dict)}
    existing_ids = {str(d.get("id") or "") for d in devices if isinstance(d, dict)}
    ip = ip_m.group(0) if ip_m else ""
    if ip and ip in existing_ips:
        return []
    name = (name_m.group(1) if name_m else "").strip("，,。；; ")
    if not name and ip:
        name = f"设备-{ip.split('.')[-1]}"
    if not name or len(name) > 40:
        return []
    if any(str(d.get("name") or "") == name for d in devices if isinstance(d, dict)):
        return []
    n = 1
    while f"pc{n}" in existing_ids:
        n += 1
    mac_m = _MAC_RE.search(instruction)
    port_m = _PORT_RE.search(instruction)
    entry: dict[str, Any] = {
        "id": f"pc{n}",
        "name": name,
        "os": "ubuntu" if re.search(r"ubuntu|linux", instruction, re.I) else "win11",
        "role": "controller" if "中控" in name else "worker",
        "always_on": "常开" in instruction,
        "token_env": f"POWER_TOKEN_{n}",
    }
    if mac_m:
        entry["mac"] = mac_m.group(0)
    if ip:
        entry["ip"] = ip
    if port_m:
        entry["agent_port"] = int(port_m.group(1))
    devices.append(entry)
    DEVICE_CONFIG.parent.mkdir(parents=True, exist_ok=True)
    DEVICE_CONFIG.write_text(yaml.safe_dump(doc, allow_unicode=True, sort_keys=False), encoding="utf-8")
    # 双链上行：右栏「章鱼小店」派单新增的设备立即热重载并广播回主页面设置中心
    try:
        from . import main as _main
        from .config import load_devices_config
        nd, na = load_devices_config()
        _main.hub.reload_devices(nd, na)
        _main._broadcast_config_sync("device", "add", entry["id"])
    except Exception:
        pass
    return [entry]


def _host_state(role: str) -> dict:
    from . import dsbot_bridge, dsbot_fleet
    if role == "chief":
        return dsbot_bridge.state()
    host = dsbot_fleet.get(role)
    return host.state if host else {}


def _entry(role: str) -> str:
    return "/dsbot/" if role == "chief" else f"/dsbot/hosts/{role}/"


_COOKIE_CACHE: dict[str, str] = {}


async def _host_cookie(state: dict, client: httpx.AsyncClient) -> str:
    """原生 Host 仅接受签名 dsh-auth-* Cookie；用启动 token 在 GET / 兑换一次并缓存。"""
    base = state.get("base") or ""
    token = state.get("token") or ""
    key = base + "|" + token
    cached = _COOKIE_CACHE.get(key)
    if cached:
        return cached
    resp = await client.get(f"{base}/", params={"token": token} if token else None, follow_redirects=False)
    sc = resp.headers.get("set-cookie") or ""
    m = re.search(r"(dsh-auth-[A-Za-z0-9_-]+)=([^;]+)", sc)
    if m:
        cookie = m.group(1) + "=" + m.group(2)
        _COOKIE_CACHE[key] = cookie
        return cookie
    return ""


async def _bot_call(state: dict, endpoint: str, payload: dict[str, Any], client: httpx.AsyncClient) -> Any:
    base = state.get("base") or ""
    if not base:
        raise RuntimeError("目标 Host 未就绪")
    cookie = await _host_cookie(state, client)
    headers = {"cookie": cookie} if cookie else {}
    resp = await client.post(f"{base}/api/bot", headers=headers,
                             json={"endpoint": endpoint, "payload": payload})
    resp.raise_for_status()
    data = resp.json()
    return data.get("value") if isinstance(data, dict) and data.get("ok") is True else data


def _extract_reply(chat_value: Any, instruction: str = "") -> str:
    """从原生 chatPage 容错提取最后一条 Bot/assistant 文本（不把用户指令误当回执）。"""
    if chat_value is None:
        return ""
    if isinstance(chat_value, str):
        return chat_value.strip()
    candidates: list[tuple[str, str]] = []

    def walk(node: Any, depth: int = 0) -> None:
        if depth > 8:
            return
        if isinstance(node, dict):
            who = str(node.get("who") or node.get("role") or node.get("author") or node.get("sender") or "").lower()
            is_bot = any(k in who for k in ("bot", "assistant", "chief", "agent")) or bool(node.get("assistant"))
            for key in ("text", "body", "content", "message", "preview"):
                val = node.get(key)
                if isinstance(val, str) and val.strip():
                    candidates.append(("bot" if is_bot else "any", val.strip()))
            for val in node.values():
                walk(val, depth + 1)
        elif isinstance(node, list):
            for item in node:
                walk(item, depth + 1)

    walk(chat_value)
    for kind, text in reversed(candidates):
        if kind == "bot" and (not instruction or instruction not in text):
            return text[:1200]
    return ""


async def dispatch(role: str, instruction: str, wait_reply: float = 2.0) -> dict[str, Any]:
    t0 = time.monotonic()
    result: dict[str, Any] = {
        "ok": False, "role": role, "role_cn": ROLE_CN.get(role, role),
        "instruction": instruction[:4000],
        "entry": _entry(role) if role in ROLES else "", "session_id": "",
        "status": "none", "reply": "", "devices": [],
        "elapsed_ms": 0, "error": "",
    }
    try:
        if role not in ROLES:
            raise ValueError(f"未知角色：{role}")
        # 库管自动登记设备到后台配置文件
        if role == "ops":
            result["devices"] = auto_register_devices(instruction)
        state = _host_state(role)
        if not (state.get("ready") and state.get("base")):
            raise RuntimeError(f"{ROLE_CN.get(role, role)}暂未就绪")
        timeout = httpx.Timeout(20.0, connect=5.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            st = await _bot_call(state, "state", {}, client)
            bots = (st.get("bots") or []) if isinstance(st, dict) else []
            main_id = st.get("mainBotId") if isinstance(st, dict) else None
            bot = next((b for b in bots if isinstance(b, dict) and b.get("id") == main_id), None)
            if bot is None and bots:
                bot = next((b for b in bots if isinstance(b, dict)), None)
            session_id = (bot or {}).get("sessionId") or ""
            bot_id = (bot or {}).get("id") or main_id or ""
            if not session_id:
                raise RuntimeError("目标工位未找到主会话")
            result["session_id"] = str(session_id)
            await _bot_call(state, "send", {"text": instruction, "sessionId": session_id}, client)
            result["status"] = "sent"
            if wait_reply > 0:
                await asyncio.sleep(min(wait_reply, 5.0))
            if bot_id:
                try:
                    page = await _bot_call(state, "chat", {"botId": bot_id}, client)
                    result["reply"] = _extract_reply(page, instruction)
                except Exception:
                    pass
            result["ok"] = True
    except Exception as e:
        result["error"] = str(e)
    finally:
        result["elapsed_ms"] = int((time.monotonic() - t0) * 1000)
        result["ts"] = datetime.now(timezone.utc).isoformat()
        try:
            AUDIT_FILE.parent.mkdir(parents=True, exist_ok=True)
            with AUDIT_FILE.open("a", encoding="utf-8") as f:
                f.write(json.dumps(result, ensure_ascii=False) + "\n")
        except Exception:
            pass
    return result


@router.post("/api/dsbot/dispatch", dependencies=[Depends(_check_auth)])
async def api_dispatch(payload: dict[str, Any]):
    """章鱼小店内部派单接口（中文或英文角色均可，供 MCP 调用）。"""
    role_raw = str((payload or {}).get("role") or "").strip()
    role = CN_TO_ROLE.get(role_raw) or _ENGINE_TO_ROLE.get(role_raw.lower())
    instruction = str((payload or {}).get("instruction") or "").strip()
    if not instruction:
        return {"ok": False, "error": "缺少派单指令"}
    if not role:
        parsed = parse_dispatch(instruction)
        if not parsed:
            return {"ok": False, "error": "无法识别要安排的伙计"}
        role, instruction = parsed
    return await dispatch(role, instruction)
