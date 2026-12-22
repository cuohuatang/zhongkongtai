"""设备端 Agent 守护进程 V0.01 —— 每台电脑上运行。

职责：
  1. 定时向中控台报心跳（CPU/内存/在线状态）
  2. 轮询待执行任务 → 执行命令 → 回传结果

启动：
    python agent/agent.py --server http://中控机IP:8000 --id pc2
"""
from __future__ import annotations

import argparse
import json
import platform
import subprocess
import time
import urllib.request
import uuid
from datetime import datetime

try:
    import psutil
except ImportError:
    psutil = None


class Agent:
    def __init__(self, server: str, device_id: str, interval: int = 8):
        self.server = server.rstrip("/")
        self.device_id = device_id
        self.interval = interval

    def _post(self, path: str, data: dict) -> dict:
        body = json.dumps(data).encode()
        req = urllib.request.Request(
            self.server + path, data=body,
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read())

    def _get(self, path: str) -> dict:
        with urllib.request.urlopen(self.server + path, timeout=10) as r:
            return json.loads(r.read())

    def stats(self) -> tuple[float | None, float | None]:
        if psutil is None:
            return None, None
        return psutil.cpu_percent(interval=0.5), psutil.virtual_memory().percent

    def heartbeat(self, task_id: str | None = None) -> None:
        cpu, mem = self.stats()
        self._post("/api/agent/heartbeat", {
            "device_id": self.device_id,
            "cpu_percent": cpu, "mem_percent": mem,
            "task_id": task_id,
            "ts": datetime.now().isoformat(),
        })

    def run_command(self, command: str) -> tuple[bool, str]:
        if not command:
            return True, "空命令（预期由 DSH/CrossDesk MCP 处理）"
        try:
            out = subprocess.run(
                command, shell=True, capture_output=True, text=True,
                timeout=600,
            )
            text = (out.stdout or "") + ("\n" + out.stderr if out.stderr else "")
            return out.returncode == 0, text[-2000:]
        except Exception as e:
            return False, str(e)

    def loop(self) -> None:
        print(f"[Agent {self.device_id}] 连接 {self.server}，系统 {platform.system()}")
        while True:
            try:
                self.heartbeat()
                pending = self._get(f"/api/task/pending/{self.device_id}").get("tasks", [])
                for t in pending:
                    print(f"  执行任务 {t['id']}: {t['title']}")
                    self.heartbeat(task_id=t["id"])
                    ok, result = self.run_command(t.get("command", ""))
                    self._post(f"/api/task/{t['id']}/result?ok={'true' if ok else 'false'}",
                               {"result": result})
            except Exception as e:
                print(f"  [warn] {e}")
            time.sleep(self.interval)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", required=True, help="中控台地址，如 http://192.168.1.11:8000")
    ap.add_argument("--id", required=True, help="设备 id，对应 devices.yaml")
    ap.add_argument("--interval", type=int, default=8)
    args = ap.parse_args()
    Agent(args.server, args.id, args.interval).loop()
