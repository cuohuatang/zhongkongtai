"""开机卡控制封装：微联云 HTTP API + WOL 兜底。"""
from __future__ import annotations

import asyncio
import socket
import struct
from typing import Optional

import httpx

from .config import resolve_token
from .models import DeviceRuntime, PowerState


async def call_power_api(cfg, action: str, power_api: dict) -> tuple[bool, str]:
    """调用微联云开机卡 API。action 用配置里的映射值。"""
    token = resolve_token(cfg.token_env)
    if not token:
        return False, f"未找到 token 环境变量 {cfg.token_env}"

    actions = power_api.get("actions", {})
    action_value = actions.get(action, action)
    base = power_api.get("base_url", "https://open.iot.vlinkc.com/device/control")
    timeout = power_api.get("timeout_seconds", 10)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(base, params={"action": action_value, "token": token})
            ok = resp.status_code == 200
            return ok, f"HTTP {resp.status_code}: {resp.text[:200]}"
    except Exception as e:
        return False, f"请求失败: {e}"


def wake_on_lan(mac: str, ip: Optional[str] = None, port: int = 9) -> tuple[bool, str]:
    """WOL 兜底：向目标网段广播魔术包。开机卡失效时可用。"""
    try:
        mac_bytes = bytes.fromhex(mac.replace(":", "").replace("-", ""))
        if len(mac_bytes) != 6:
            return False, "MAC 地址格式不对"
        magic = b"\xff" * 6 + mac_bytes * 16
        target = (ip or "255.255.255.255", port)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            s.sendto(magic, target)
        return True, f"魔术包已发往 {target[0]}:{port}"
    except Exception as e:
        return False, f"WOL 失败: {e}"


async def power_on(rt: DeviceRuntime, power_api: dict) -> None:
    ok, msg = await call_power_api(rt.cfg, "on", power_api)
    if not ok:
        # 开机卡失败，尝试 WOL 兜底
        if rt.cfg.mac:
            ok2, msg2 = wake_on_lan(rt.cfg.mac, rt.cfg.ip)
            msg = f"{msg} | WOL兜底: {msg2}"
            ok = ok2
    rt.power = PowerState.BOOTING if ok else PowerState.ERROR
    rt.note = f"开机: {msg}"


async def power_off(rt: DeviceRuntime, power_api: dict) -> None:
    ok, msg = await call_power_api(rt.cfg, "off", power_api)
    rt.power = PowerState.SHUTTING_DOWN if ok else PowerState.ERROR
    rt.note = f"关机: {msg}"


async def reboot(rt: DeviceRuntime, power_api: dict) -> None:
    ok, msg = await call_power_api(rt.cfg, "reboot", power_api)
    rt.power = PowerState.BOOTING if ok else PowerState.ERROR
    rt.note = f"重启: {msg}"


async def query_status(rt: DeviceRuntime, power_api: dict) -> None:
    ok, msg = await call_power_api(rt.cfg, "status", power_api)
    rt.note = f"状态查询: {msg}"
