"""智能体中控台 V0.01 —— 后端入口。

启动：
    python -m server.main
或：
    uvicorn server.main:app --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import power
from .config import load_devices_config, load_env
from .models import DeviceConfig, Heartbeat, TaskCreate
from .state import Hub

load_env()
_devices, _power_api = load_devices_config()
hub = Hub(_devices, _power_api)

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
PASSWORD = os.environ.get("CONSOLE_PASSWORD", "zhongkongtai")


async def sweep_loop():
    while True:
        await asyncio.sleep(10)
        hub.sweep_offline()


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(sweep_loop())
    yield
    task.cancel()


app = FastAPI(title="智能体中控台", version="0.0.1", lifespan=lifespan)


# ---------- 鉴权（轻量口令，V0.01）----------
def check_auth(password: str | None):
    if password != PASSWORD:
        raise HTTPException(status_code=401, detail="访问口令错误")


# ---------- 状态与实时推送 ----------
@app.get("/api/state")
def get_state(password: str | None = None):
    check_auth(password)
    return hub.snapshot()


@app.websocket("/ws")
async def ws_endpoint(websocket: WebSocket):
    await websocket.accept()
    q = hub.subscribe()
    try:
        await websocket.send_json(hub.snapshot())
        while True:
            payload = await q.get()
            await websocket.send_json(payload)
    except WebSocketDisconnect:
        pass
    finally:
        hub.unsubscribe(q)


# ---------- 设备 ----------
@app.post("/api/device/{device_id}/power/{action}")
async def device_power(device_id: str, action: str, password: str | None = None):
    check_auth(password)
    rt = hub.devices.get(device_id)
    if not rt:
        raise HTTPException(404, "设备不存在")
    if action == "on":
        await power.power_on(rt, hub.power_api)
    elif action == "off":
        await power.power_off(rt, hub.power_api)
    elif action == "reboot":
        await power.reboot(rt, hub.power_api)
    elif action == "status":
        await power.query_status(rt, hub.power_api)
    else:
        raise HTTPException(400, "未知动作")
    hub.broadcast_sync({"type": "device", "device": rt.to_ws()})
    return rt.to_ws()


@app.post("/api/device/add")
def add_device(cfg: DeviceConfig, password: str | None = None):
    check_auth(password)
    hub.add_device(cfg)
    return {"ok": True, "id": cfg.id}


@app.delete("/api/device/{device_id}")
def remove_device(device_id: str, password: str | None = None):
    check_auth(password)
    if not hub.remove_device(device_id):
        raise HTTPException(404, "设备不存在")
    return {"ok": True}


@app.post("/api/agent/heartbeat")
def agent_heartbeat(hb: Heartbeat):
    """设备端 Agent 上报心跳（无需口令，靠 device_id 识别）。"""
    if not hub.heartbeat(hb):
        raise HTTPException(404, "未注册的设备")
    return {"ok": True}


# ---------- 任务 ----------
@app.post("/api/task")
def create_task(data: TaskCreate, password: str | None = None):
    check_auth(password)
    if data.device_id not in hub.devices:
        raise HTTPException(404, "设备不存在")
    t = hub.create_task(data)
    return t.to_ws()


@app.post("/api/task/{task_id}/approve")
def approve_task(task_id: str, password: str | None = None):
    check_auth(password)
    if not hub.approve_task(task_id):
        raise HTTPException(400, "任务不可审批")
    return {"ok": True}


@app.get("/api/task/pending/{device_id}")
def pending_tasks(device_id: str):
    """Agent 轮询待执行任务。"""
    return {"tasks": hub.pending_commands(device_id)}


@app.post("/api/task/{task_id}/result")
def task_result(task_id: str, ok: bool, result: str = ""):
    if not hub.finish_task(task_id, ok, result):
        raise HTTPException(404, "任务不存在")
    return {"ok": True}


# ---------- DSH 底座集成占位 ----------
@app.get("/api/dsh/status")
def dsh_status(password: str | None = None):
    """DSH 底座 + CrossDesk MCP 的连接状态（V0.01 返回配置指引）。"""
    check_auth(password)
    return JSONResponse({
        "base": "DSH (DeepSeek Harness)",
        "remote_tool": "CrossDesk MCP",
        "status": "external_runtime",
        "hint": "在 1 号机安装 DSH Desktop，再装 CrossDesk MCP 插件包；"
                "Agent 通过 dsh 方式下发任务，画面在 DSH 对话侧栏监看。详见 dsh/README.md",
    })


# ---------- 静态页面 ----------
app.mount("/static", StaticFiles(directory=WEB_DIR), name="static")


@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=os.environ.get("HOST", "0.0.0.0"),
                port=int(os.environ.get("PORT", "8000")))
