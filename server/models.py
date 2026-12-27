"""数据模型：设备、任务、心跳。"""
from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any, Optional

from pydantic import BaseModel, Field


class PowerState(str, Enum):
    UNKNOWN = "unknown"
    ON = "on"
    OFF = "off"
    BOOTING = "booting"     # 已下发开机，等待上线
    SHUTTING_DOWN = "shutting_down"
    ERROR = "error"


class AgentState(str, Enum):
    ONLINE = "online"       # 心跳正常
    OFFLINE = "offline"     # 心跳超时
    BUSY = "busy"           # 正在执行任务


class DeviceConfig(BaseModel):
    id: str
    name: str
    os: str = "win10"
    role: str = "worker"
    always_on: bool = False
    token_env: str = ""
    mac: Optional[str] = None
    ip: Optional[str] = None
    agent_port: int = 9100
    snapshot_url: Optional[str] = None   # 桌面预览图 URL（CrossDesk DeskHub / 自建截图服务）；为空则显示占位
    control_url: Optional[str] = None    # 可直接点击操作的远程桌面流地址（CrossDesk Web / noVNC / WebRTC）


class DeviceRuntime(BaseModel):
    """某台设备的实时状态，UI 直接消费这个。"""
    cfg: DeviceConfig
    power: PowerState = PowerState.UNKNOWN
    agent: AgentState = AgentState.OFFLINE
    last_heartbeat: Optional[datetime] = None
    cpu_percent: Optional[float] = None
    mem_percent: Optional[float] = None
    mem_used_mb: Optional[float] = None
    mem_total_mb: Optional[float] = None
    disk_percent: Optional[float] = None
    hardware: dict[str, Any] = {}
    current_task: Optional[str] = None
    note: str = ""

    def to_ws(self) -> dict[str, Any]:
        return {
            "id": self.cfg.id,
            "name": self.cfg.name,
            "os": self.cfg.os,
            "role": self.cfg.role,
            "power": self.power.value,
            "agent": self.agent.value,
            "snapshot_url": self.cfg.snapshot_url,
            "control_url": self.cfg.control_url,
            "last_heartbeat": self.last_heartbeat.isoformat() if self.last_heartbeat else None,
            "cpu": self.cpu_percent,
            "mem": self.mem_percent,
            "mem_used_mb": self.mem_used_mb,
            "mem_total_mb": self.mem_total_mb,
            "disk_percent": self.disk_percent,
            "hardware": self.hardware,
            "task": self.current_task,
            "note": self.note,
        }


class Heartbeat(BaseModel):
    device_id: str
    cpu_percent: Optional[float] = None
    mem_percent: Optional[float] = None
    mem_used_mb: Optional[float] = None
    mem_total_mb: Optional[float] = None
    disk_percent: Optional[float] = None
    hardware: Optional[dict[str, Any]] = None
    task_id: Optional[str] = None
    ts: Optional[datetime] = None


class TaskCreate(BaseModel):
    device_id: str
    title: str
    command: str = ""          # 交给 Agent 执行的命令/脚本；为空则由 DSH/CrossDesk MCP 接管
    via: str = "agent"         # agent | dsh | computer_use —— computer_use 由设备端本地 GUI 引擎执行
    require_approval: bool = True
    engine: str = "auto"       # auto | cua_driver | playwright_mcp（via=computer_use 时生效）


class TaskState(str, Enum):
    PENDING = "pending"
    APPROVED = "approved"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"
    REJECTED = "rejected"


class Task(BaseModel):
    id: str
    device_id: str
    title: str
    command: str = ""
    via: str = "agent"
    require_approval: bool = True
    engine: str = "auto"
    state: TaskState = TaskState.PENDING
    created_at: datetime = Field(default_factory=datetime.now)
    finished_at: Optional[datetime] = None
    result: str = ""

    def to_ws(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "device_id": self.device_id,
            "title": self.title,
            "via": self.via,
            "engine": self.engine,
            "state": self.state.value,
            "require_approval": self.require_approval,
            "created_at": self.created_at.isoformat(),
            "result": self.result,
        }
