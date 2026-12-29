"""章鱼小店 · 后台自动预置与巡检维护（用户零配置，上游 DS-Bot 源码零改动）。

- 首次启动若原生 DS-Bot 尚无「章鱼小店」分组，则通过原生 create-bot 接口
  幂等预置四个中文伙计（店长 / 库管 / 班长 / 试菜间），对齐原生左栏 UI 结构；
  已有同名分组/Bot 时完全不动，绝不覆盖用户数据。
- 后台定时巡检四套 Host 健康并自动拉起异常工位，仅写内部日志，不打扰用户。
"""
from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from .config import ROOT

SHOP_SECTION = "章鱼小店"
LOG_FILE = ROOT / "data" / "dsbot-maintenance.jsonl"

SHOP_BOTS = [
    {
        "name": "章鱼店长",
        "role": "店长·项目主管",
        "color": "blue",
        "instructions": "你是章鱼小店店长总管，负责与用户沟通、统筹库管/班长/试菜间并汇总汇报；后台接口已由章鱼中控台配置好，无需用户配置。",
        "brief": "老板好，我是章鱼店长，交给我来安排就好。",
    },
    {
        "name": "章鱼库管",
        "role": "库管·ops",
        "color": "orange",
        "instructions": "你是章鱼库管，负责设备登记、后台配置文件自动写入、设备状态与电源维护；新增设备自动写入 config/devices.yaml。",
        "brief": "你好，我是章鱼库管，负责设备与后台配置。",
    },
    {
        "name": "章鱼班长",
        "role": "班长·team",
        "color": "green",
        "instructions": "你是章鱼班长，负责团队协同、群聊与定时任务，在后台维护章鱼系统正常运转。",
        "brief": "你好，我是章鱼班长，负责团队协同。",
    },
    {
        "name": "章鱼试菜间",
        "role": "试菜间·sandbox",
        "color": "purple",
        "instructions": "你是章鱼试菜间，负责插件与配置的测试、试运行和沙箱验证；只在后台验证，不影响店面运行。",
        "brief": "你好，我是章鱼试菜间，负责验证与试运行。",
    },
]


def _log(event: str, detail: dict[str, Any]) -> None:
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"event": event, "ts": datetime.now(timezone.utc).isoformat(),
                                "detail": detail}, ensure_ascii=False) + "\n")
    except Exception:
        pass


async def _chief_client() -> tuple[dict[str, Any], httpx.AsyncClient] | None:
    from . import dsbot_bridge
    from .dispatch import _host_cookie
    state = dsbot_bridge.state()
    base = state.get("base") or ""
    if not (state.get("ready") and base):
        return None
    client = httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=5.0), follow_redirects=False)
    cookie = await _host_cookie(state, client)
    return {"base": base, "cookie": cookie}, client


async def _bot_call(client: httpx.AsyncClient, base: str, headers: dict[str, str],
                    endpoint: str, payload: dict[str, Any]) -> Any:
    r = await client.post(f"{base}/api/bot", headers=headers,
                          json={"endpoint": endpoint, "payload": payload})
    r.raise_for_status()
    data = r.json()
    return data.get("value") if isinstance(data, dict) and data.get("ok") is True else data


async def ensure_shop() -> dict[str, Any]:
    """幂等预置「章鱼小店」分组与四个中文伙计；只增不覆盖。"""
    out = {"ok": False, "created": [], "skipped": [], "reason": ""}
    try:
        pair = await _chief_client()
        if pair is None:
            out["reason"] = "Chief 原生 Host 未就绪"
            return out
        hdr, client = pair
        base = hdr.get("base") or ""
        headers = {k: v for k, v in hdr.items() if v and k != "base"}
        headers["Content-Type"] = "application/json"
        try:
            st = await _bot_call(client, base, headers, "state", {})
            sections = (st.get("sections") or []) if isinstance(st, dict) else []
            names = {str(b.get("name") or "") for b in (st.get("bots") or {}).values()
                     if isinstance(b, dict)} if isinstance(st.get("bots"), dict) else set()
            has_section = any((s.get("name") if isinstance(s, dict) else s) == SHOP_SECTION
                              for s in sections)
            for spec in SHOP_BOTS:
                if spec["name"] in names:
                    out["skipped"].append(spec["name"])
                    continue
                try:
                    patch = dict(spec)
                    patch["section"] = SHOP_SECTION
                    await _bot_call(client, base, headers, "create-bot", patch)
                    out["created"].append(spec["name"])
                except Exception as e:
                    out["skipped"].append(spec["name"] + "（" + str(e)[:80] + "）")
            out["ok"] = True
            out["has_section"] = has_section or bool(out["created"])
        finally:
            await client.aclose()
    except Exception as e:
        out["reason"] = str(e)
    _log("ensure_shop", out)
    return out


async def maintenance_loop(interval: float = 120.0) -> None:
    """后台静默巡检：异常工位自动拉起，用户无需配置与干预。"""
    while True:
        try:
            await asyncio.sleep(interval)
            from . import dsbot_fleet
            for role, host in dsbot_fleet.pools().items():
                if not host.state.get("ready"):
                    try:
                        await host.start()
                        _log("auto_recover", {"role": role, "ok": bool(host.state.get("ready"))})
                    except Exception as e:
                        _log("auto_recover_error", {"role": role, "error": str(e)[:200]})
        except asyncio.CancelledError:
            break
        except Exception as e:
            _log("maintenance_error", {"error": str(e)[:200]})


def start_maintenance() -> asyncio.Task:
    """随 lifespan 启动后台巡检与章鱼小店预置，不阻塞主服务。"""
    async def _boot():
        await ensure_shop()
        await maintenance_loop()
    return asyncio.create_task(_boot(), name="zhangyu-shop-steward")
