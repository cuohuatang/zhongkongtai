"""全局状态 + 实时事件广播（供 UI 通过 WebSocket/SSE 订阅）。"""
from __future__ import annotations

import asyncio
import json
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from .models import (
    DeviceConfig, DeviceRuntime, Heartbeat, PowerState, AgentState,
    Task, TaskCreate, TaskState,
)


class Hub:
    """中控台的内存状态中心。单进程 V0.01 足够；后续可换 Redis。"""

    HW_CACHE = Path(__file__).resolve().parent.parent / "data" / "device_hardware.json"

    def __init__(self, devices: list[DeviceConfig], power_api: dict):
        self.power_api = power_api
        self._hw_cache: dict[str, dict[str, Any]] = self._load_hw_cache()
        self._hw_saved = 0.0
        self.devices: dict[str, DeviceRuntime] = {
            d.id: self._restore_hw(DeviceRuntime(cfg=d)) for d in devices
        }
        self.tasks: dict[str, Task] = {}
        self.subscribers: set[asyncio.Queue] = set()
        self.heartbeat_timeout = 45  # 秒，超过则判定 Agent 离线

    @classmethod
    def _load_hw_cache(cls) -> dict[str, dict[str, Any]]:
        try:
            if cls.HW_CACHE.exists():
                d = json.loads(cls.HW_CACHE.read_text(encoding="utf-8"))
                if isinstance(d, dict):
                    return d
        except Exception:
            pass
        return {}

    def _restore_hw(self, rt: DeviceRuntime) -> DeviceRuntime:
        cached = self._hw_cache.get(rt.cfg.id)
        if isinstance(cached, dict):
            if isinstance(cached.get("hardware"), dict):
                rt.hardware = cached["hardware"]
            for k in ("cpu_percent", "mem_percent", "mem_used_mb", "mem_total_mb", "disk_percent"):
                setattr(rt, k, cached.get(k))
        return rt

    def _save_hw_cache(self, force: bool = False) -> None:
        now = time.time()
        if not force and now - self._hw_saved < 3:
            return
        self._hw_saved = now
        try:
            self.HW_CACHE.parent.mkdir(parents=True, exist_ok=True)
            self.HW_CACHE.write_text(json.dumps(self._hw_cache, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    # ---------- 设备 ----------
    def add_device(self, cfg: DeviceConfig) -> None:
        self.devices[cfg.id] = DeviceRuntime(cfg=cfg)
        self.broadcast_sync({"type": "device_added", "device": cfg.id})

    def remove_device(self, device_id: str) -> bool:
        if device_id in self.devices:
            del self.devices[device_id]
            self.broadcast_sync({"type": "device_removed", "device": device_id})
            return True
        return False

    def reload_devices(self, devices: list[DeviceConfig], power_api: dict) -> None:
        """设置界面保存后热重载：同 id 保留实时状态，新增/移除广播给前端。"""
        old = self.devices
        self.power_api = power_api
        self.devices = {}
        for cfg in devices:
            rt = self._restore_hw(DeviceRuntime(cfg=cfg))
            if cfg.id in old:
                prev = old[cfg.id]
                rt.power, rt.agent = prev.power, prev.agent
                rt.last_heartbeat = prev.last_heartbeat
                rt.cpu_percent, rt.mem_percent = prev.cpu_percent, prev.mem_percent
                rt.mem_used_mb, rt.mem_total_mb = prev.mem_used_mb, prev.mem_total_mb
                rt.disk_percent = prev.disk_percent
                rt.hardware = dict(prev.hardware)
                rt.current_task, rt.note = prev.current_task, prev.note
            self.devices[cfg.id] = rt
        for gone in set(old) - set(self.devices):
            self.broadcast_sync({"type": "device_removed", "device": gone})
        for rt in self.devices.values():
            self.broadcast_sync({"type": "device", "device": rt.to_ws()})

    def snapshot(self) -> dict[str, Any]:
        return {
            "type": "snapshot",
            "devices": [rt.to_ws() for rt in self.devices.values()],
            "tasks": [t.to_ws() for t in list(self.tasks.values())[-50:]],
        }

    def heartbeat(self, hb: Heartbeat) -> bool:
        rt = self.devices.get(hb.device_id)
        if not rt:
            return False
        rt.last_heartbeat = hb.ts or datetime.now()
        rt.cpu_percent = hb.cpu_percent
        rt.mem_percent = hb.mem_percent
        if hb.mem_used_mb is not None:
            rt.mem_used_mb = hb.mem_used_mb
        if hb.mem_total_mb is not None:
            rt.mem_total_mb = hb.mem_total_mb
        if hb.disk_percent is not None:
            rt.disk_percent = hb.disk_percent
        if isinstance(hb.hardware, dict) and hb.hardware:
            rt.hardware = hb.hardware
        if rt.power in (PowerState.OFF, PowerState.UNKNOWN, PowerState.BOOTING):
            rt.power = PowerState.ON  # 心跳即证明已开机上线
        rt.agent = AgentState.BUSY if hb.task_id else AgentState.ONLINE
        rt.note = ""
        self._hw_cache[hb.device_id] = {
            "hardware": rt.hardware,
            "cpu_percent": rt.cpu_percent,
            "mem_percent": rt.mem_percent,
            "mem_used_mb": rt.mem_used_mb,
            "mem_total_mb": rt.mem_total_mb,
            "disk_percent": rt.disk_percent,
        }
        self._save_hw_cache()
        self.broadcast_sync({"type": "device", "device": rt.to_ws()})
        return True

    def sweep_offline(self) -> None:
        """定时扫描：心跳超时 → Agent 离线。"""
        now = datetime.now()
        for rt in self.devices.values():
            if rt.last_heartbeat is None:
                continue
            if now - rt.last_heartbeat > timedelta(seconds=self.heartbeat_timeout):
                if rt.agent != AgentState.OFFLINE:
                    rt.agent = AgentState.OFFLINE
                    if rt.power == PowerState.ON:
                        rt.power = PowerState.OFF
                    self.broadcast_sync({"type": "device", "device": rt.to_ws()})

    # ---------- 任务 ----------
    def create_task(self, data: TaskCreate) -> Task:
        task = Task(
            id=uuid.uuid4().hex[:8],
            device_id=data.device_id,
            title=data.title,
            command=data.command,
            via=data.via,
            require_approval=data.require_approval,
            engine=data.engine,
        )
        self.tasks[task.id] = task
        self.broadcast_sync({"type": "task", "task": task.to_ws()})
        return task

    def approve_task(self, task_id: str) -> bool:
        t = self.tasks.get(task_id)
        if not t or t.state != TaskState.PENDING:
            return False
        t.state = TaskState.APPROVED
        self.broadcast_sync({"type": "task", "task": t.to_ws()})
        return True

    def pending_commands(self, device_id: str) -> list[dict[str, Any]]:
        """Agent 轮询：取该设备已批准、待执行的任务。"""
        out = []
        for t in self.tasks.values():
            if t.device_id == device_id and t.state == TaskState.APPROVED:
                out.append({
                    "id": t.id, "title": t.title, "command": t.command, "via": t.via, "engine": t.engine,
                })
                t.state = TaskState.RUNNING
                if device_id in self.devices:
                    self.devices[device_id].current_task = t.id
                    self.broadcast_sync({"type": "device", "device": self.devices[device_id].to_ws()})
                self.broadcast_sync({"type": "task", "task": t.to_ws()})
        return out

    def finish_task(self, task_id: str, ok: bool, result: str) -> bool:
        t = self.tasks.get(task_id)
        if not t:
            return False
        t.state = TaskState.DONE if ok else TaskState.FAILED
        t.result = result[:2000]
        t.finished_at = datetime.now()
        if t.device_id in self.devices:
            self.devices[t.device_id].current_task = None
            self.broadcast_sync({"type": "device", "device": self.devices[t.device_id].to_ws()})
        self.broadcast_sync({"type": "task", "task": t.to_ws()})
        return True

    # ---------- 广播 ----------
    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=200)
        self.subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.subscribers.discard(q)

    def broadcast_sync(self, payload: dict[str, Any]) -> None:
        for q in list(self.subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                pass
