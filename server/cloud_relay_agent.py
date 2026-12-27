"""云端反向中继代理（V0.1.0 第三种稳定连接方式）。

用于云服务器没有公网 IP 或被防火墙隔离的场景：
  在云服务器上运行本脚本，它主动长连接到中控台 /ws/cloud/relay/{id}，
  定时上报云端硬件与实时资源，并接受中控台下发的探测/命令；断线自动重连。

运行：
  python3 cloud_relay_agent.py --server http://中控台地址:8000 --id cloud1 [--token xxx]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import socket
import subprocess
import time

try:
    import websockets
except ImportError:
    websockets = None

try:
    import psutil
except ImportError:
    psutil = None


def hardware() -> dict:
    out = {"os": platform.platform(), "arch": platform.machine(),
           "machine": platform.node(), "agent_version": "V0.1.0", "mode": "relay"}
    if psutil is not None:
        try:
            out["cpu"] = platform.processor() or platform.machine()
            out["cores"] = psutil.cpu_count(logical=False)
            out["threads"] = psutil.cpu_count(logical=True)
            out["mem_total_gb"] = round(psutil.virtual_memory().total / (1024 ** 3), 1)
            out["disk_total_gb"] = round(psutil.disk_usage("/").total / (1024 ** 3), 1)
        except Exception:
            pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        out["ip"] = s.getsockname()[0]
        s.close()
    except Exception:
        pass
    return out


def metrics() -> dict:
    if psutil is None:
        return {}
    try:
        vm = psutil.virtual_memory()
        return {
            "cpu_percent": round(psutil.cpu_percent(interval=None), 1),
            "mem_percent": round(vm.percent, 1),
            "mem_used_mb": round(vm.used / (1024 ** 2), 1),
            "mem_total_mb": round(vm.total / (1024 ** 2), 1),
            "disk_percent": round(psutil.disk_usage("/").percent, 1),
        }
    except Exception:
        return {}


async def run(server: str, relay_id: str, token: str) -> None:
    if websockets is None:
        raise RuntimeError("缺少依赖：请先 pip install websockets")
    base = server.rstrip("/").replace("https://", "wss://").replace("http://", "ws://")
    uri = f"{base}/ws/cloud/relay/{relay_id}" + (f"?token={token}" if token else "")
    hw = hardware()
    backoff = 2
    print(f"[CloudRelay {relay_id}] 连接 {uri}")
    while True:
        try:
            async with websockets.connect(uri, ping_interval=20, ping_timeout=20, open_timeout=10) as ws:
                backoff = 2
                print(f"[CloudRelay {relay_id}] 中继隧道已建立")
                while True:
                    await ws.send(json.dumps({
                        "type": "status", "relay_id": relay_id,
                        "hardware": hw, **metrics(), "ts": time.time(),
                    }, ensure_ascii=False))
                    try:
                        raw = await asyncio.wait_for(ws.recv(), timeout=5)
                    except asyncio.TimeoutError:
                        continue
                    msg = json.loads(raw)
                    if msg.get("type") == "ping":
                        await ws.send(json.dumps({"type": "pong", "ts": time.time()}))
                    elif msg.get("type") == "command":
                        cmd = str(msg.get("command", ""))
                        try:
                            r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=300)
                            result = (r.stdout or "") + (r.stderr or "")
                            ok = r.returncode == 0
                        except Exception as e:
                            result, ok = str(e), False
                        await ws.send(json.dumps({
                            "type": "command_result", "id": msg.get("id"),
                            "ok": ok, "result": result[-2000:],
                        }, ensure_ascii=False))
        except Exception as e:
            print(f"[CloudRelay {relay_id}] 连接中断：{e}；{backoff}s 后自动重连")
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 60)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", required=True, help="中控台地址，如 https://你的中控台域名")
    ap.add_argument("--id", required=True, help="中继标识，对应设置中心里的 relay_id")
    ap.add_argument("--token", default=os.environ.get("ZK_RELAY_TOKEN", ""))
    a = ap.parse_args()
    try:
        asyncio.run(run(a.server, a.id, a.token))
    except KeyboardInterrupt:
        pass
