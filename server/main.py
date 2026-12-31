"""章鱼中控台 V0.01 —— 后端入口。

启动：
    python -m server.main
或：
    uvicorn server.main:app --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import asyncio
import io
import os
import threading
from contextlib import asynccontextmanager
from contextvars import ContextVar
from pathlib import Path

import qrcode
import yaml
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from qrcode.image.svg import SvgPathImage

from . import bot_hub, cli_agents, cloud_links, computer_use, config_store, console_ext, console_mcp, dispatch, dsh, dsbot_bridge, dsbot_fleet, fleet_state, model_hub, plugins, power, remote_native, shop_steward, updater, user_auth, workspaces
from .config import DEVICES_PATH, load_devices_config, load_env
from .models import DeviceConfig, Heartbeat, Task, TaskCreate
from .state import Hub

load_env()
_devices, _power_api = load_devices_config()
hub = Hub(_devices, _power_api)

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
PASSWORD = os.environ.get("CONSOLE_PASSWORD", "zhongkongtai")

_loop: asyncio.AbstractEventLoop | None = None


def _on_dsh_done(task_id: str, ok: bool, result: str) -> None:
    """DSH 工作线程回写任务结果：必须调度回事件循环，避免跨线程操作 asyncio 队列。"""
    if _loop and _loop.is_running():
        asyncio.run_coroutine_threadsafe(_finish_task_async(task_id, ok, result), _loop)
    else:
        hub.finish_task(task_id, ok, result)


async def _finish_task_async(task_id: str, ok: bool, result: str) -> None:
    hub.finish_task(task_id, ok, result)


dsh_runner = dsh.DSHRunner(on_done=_on_dsh_done)


def dsh_prompt(task: Task) -> str:
    """把中控台任务翻译成给 DSH agent 的指令。"""
    dev = hub.devices.get(task.device_id)
    if dev:
        target = f"目标电脑：{dev.cfg.name}（id={task.device_id}，系统={dev.cfg.os}，内网IP={dev.cfg.ip or '未配置'}）"
    else:
        target = f"目标电脑 id={task.device_id}（已降低权限或无直连信息）"
    parts = [
        "你是「章鱼中控台」的 DSH 执行智能体。请完成以下任务并简要汇报结果：",
        f"任务名称：{task.title}",
        target,
    ]
    if task.command:
        parts.append(f"具体要求/命令：{task.command}")
    parts.append(
        "执行约定：命令行任务用本地 shell；需要操作远端电脑桌面时，"
        "使用已配置的 CrossDesk MCP 工具连接目标机。"
        "涉及关机、删除、发外部消息等敏感操作时先说明再执行。"
    )
    return "\n".join(parts)


def dispatch_if_dsh(task: Task) -> None:
    """已批准且 via=dsh 的任务，提交给 DSH 后台执行器。"""
    if task.via == "dsh":
        dsh_runner.submit(task.id, dsh_prompt(task))


async def sweep_loop():
    while True:
        await asyncio.sleep(10)
        hub.sweep_offline()


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _loop
    _loop = asyncio.get_running_loop()
    console_ext.setup(hub, check_auth, dispatch_if_dsh)
    cloud_links.start_monitor()
    task = asyncio.create_task(sweep_loop())
    watchdog = asyncio.create_task(bot_watchdog_loop())
    active_ws = workspaces.load()["active"]

    async def _boot_dsbot_hosts() -> None:
        """DS-Bot 原生 Host 在后台启动：Host 未就绪不再阻塞 Web 服务监听，
        首页秒开；右栏 Host 就绪后自动接管（此前 Host 起不来会导致整个控制台打不开）。"""
        try:
            dsbot_state = await dsbot_bridge.start(data_dir=workspaces.data_dir(active_ws, "chief"))
            if not dsbot_state.get("ok"):
                print("[dsbot] native bridge not ready:", dsbot_state.get("error"), flush=True)
        except Exception as e:
            print("[dsbot] native bridge start failed:", e, flush=True)
        try:
            fleet_rows = await dsbot_fleet.start_all(
                data_dirs={r: workspaces.data_dir(active_ws, r) for r in dsbot_fleet.pools()})
            print("[dsbot-fleet] ready:", [(r["role"], r["ready"]) for r in fleet_rows],
                  "workspace:", active_ws, flush=True)
        except Exception as e:
            print("[dsbot-fleet] start failed:", e, flush=True)

    hosts_task = asyncio.create_task(_boot_dsbot_hosts())
    # 章鱼小店：后台幂等预置四个中文伙计 + 静默巡检，用户零配置
    steward = shop_steward.start_maintenance()
    yield
    task.cancel()
    watchdog.cancel()
    steward.cancel()
    hosts_task.cancel()
    await dsbot_fleet.stop_all()
    await dsbot_bridge.stop()


async def bot_watchdog_loop() -> None:
    """dsh-bots 原生看门狗：每 5 分钟巡检 BOT 任务（重试/催办/卡住标记）。"""
    import asyncio as _a
    while True:
        await _a.sleep(bot_hub.WATCHDOG_INTERVAL)
        try:
            r = await _a.to_thread(bot_hub.watchdog_tick, hub)
            if r.get("acted"):
                hub.broadcast_sync({"type": "bot_watchdog", "result": r})
        except Exception:
            pass


app = FastAPI(title="章鱼中控台", version="0.1.12", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"],
                   allow_headers=["*"], allow_credentials=False)


@app.middleware("http")
async def no_stale_frontend(request: Request, call_next):
    """前端外壳与静态资源协商缓存，避免发版后 Service Worker/浏览器沿用旧 app.js。"""
    resp = await call_next(request)
    p = request.url.path
    if p in ("/", "/sw.js", "/manifest.webmanifest") or p.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp

_cur_request: ContextVar = ContextVar("zk_current_request", default=None)


@app.middleware("http")
async def _bind_request_ctx(request: Request, call_next):
    """把当前请求放入 ContextVar，让既有 check_auth(password) 无需改签名即可读取 Bearer / API Key 头。"""
    tok = _cur_request.set(request)
    try:
        return await call_next(request)
    finally:
        _cur_request.reset(tok)


# ---------- 鉴权（访问口令 / 云服务器 API Key / 用户令牌 三通道）----------
def _bearer_token(req: Request | None) -> str:
    if req is None:
        return ""
    auth = req.headers.get("authorization", "")
    t = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    return t or req.query_params.get("token", "").strip()


def check_auth(password: str | None):
    if password is not None and password == PASSWORD:
        return
    req = _cur_request.get()
    if req is not None:
        auth = req.headers.get("authorization", "")
        key = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        key = key or req.headers.get("x-api-key", "").strip()
        key = key or req.query_params.get("api_key", "").strip()
        if key and cloud_links.valid_api_key(key):
            return
        # 用户登录令牌（懒猪官报价器原生语义移植）
        # 注意：反向代理网关注入的 Authorization 可能不是用户令牌，
        # 因此头令牌校验失败时继续回退到 ?token= 查询参数（whoami 同理）。
        t = _bearer_token(req)
        for cand in (t, req.query_params.get("token", "").strip()):
            if not cand:
                continue
            chk = user_auth.check_token(cand)
            if chk["reason"] == "ok":
                u = user_auth._users.get(chk["user"]["id"]) or {}
                if u.get("is_active", True):
                    return
    raise HTTPException(status_code=401, detail="访问口令或 API Key 错误")


def auth_user(password: str | None) -> dict | None:
    """返回当前登录用户（口令通道=管理员视角，令牌通道=token 里的用户）。"""
    if password is not None and password == PASSWORD:
        return {"id": "admin", "username": "管理员", "role": "admin"}
    req = _cur_request.get()
    for cand in (_bearer_token(req), req.query_params.get("token", "").strip() if req is not None else ""):
        if not cand:
            continue
        chk = user_auth.check_token(cand)
        if chk["reason"] == "ok":
            return chk["user"]
    return None


# ---------- 用户登录注册接口（懒猪官报价器原生语义移植） ----------
from pydantic import BaseModel as _BM


class UserCredentials(_BM):
    username: str
    password: str


class UserRegisterBody(_BM):
    username: str
    password: str
    email: str
    email_code: str


class EmailCodeBody(_BM):
    email: str
    purpose: str = "register"


class PasswordResetBody(_BM):
    email: str
    code: str
    new_password: str


@app.post("/api/auth/send-code")
def auth_send_code(body: EmailCodeBody):
    """发送邮箱验证码（register=注册激活 / reset=找回密码），60 秒重发冷却。"""
    r = user_auth.send_email_code(body.email, body.purpose)
    if not r.get("ok"):
        raise HTTPException(status_code=400, detail=r.get("error", "发送失败"))
    out = {"ok": True, "ttl": r.get("ttl"), "resend_after": r.get("resend_after")}
    if r.get("dev_code"):
        out["dev_code"] = r["dev_code"]
    return out


@app.post("/api/auth/register")
def auth_register(body: UserRegisterBody):
    r = user_auth.register_user_v2(body.username, body.password, body.email, body.email_code)
    if not r.get("ok"):
        raise HTTPException(status_code=400, detail=r.get("error", "注册失败"))
    return {"ok": True, "user": r["user"], "token": r["token"]}


@app.post("/api/auth/forgot-password")
def auth_forgot(body: EmailCodeBody):
    body.purpose = "reset"
    return auth_send_code(body)


@app.post("/api/auth/reset-password")
def auth_reset_by_email(body: PasswordResetBody):
    r = user_auth.reset_password_by_email(body.email, body.code, body.new_password)
    if not r.get("ok"):
        raise HTTPException(status_code=400, detail=r.get("error", "重置失败"))
    return {"ok": True}


@app.post("/api/auth/login")
def auth_login(body: UserCredentials):
    r = user_auth.login_user(body.username, body.password)
    if not r.get("ok"):
        raise HTTPException(status_code=401, detail=r.get("error", "登录失败"))
    return {"ok": True, "user": r["user"], "token": r["token"]}


@app.get("/api/auth/whoami")
def auth_whoami(token: str | None = None):
    t = token or _bearer_token(_cur_request.get())
    chk = user_auth.check_token(t or "")
    out: dict = {"reason": chk["reason"], "user": chk["user"], "exp": chk.get("exp")}
    if chk["reason"] == "ok" and user_auth.user_count() == 0:
        out["reason"] = "ok"
    return out


@app.get("/api/auth/status")
def auth_status():
    """登录页探测：是否已有账号 + 邮箱服务是否启用。"""
    return {"has_users": user_auth.user_count() > 0, "count": user_auth.user_count(),
            "mail_enabled": user_auth._mail.mail_enabled()}


@app.get("/api/auth/users")
def auth_users(password: str | None = None):
    u = auth_user(password)
    if not user_auth.require_admin(u):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    return {"users": user_auth.list_users()}


@app.post("/api/auth/users/{uid}/active")
def auth_user_active(uid: str, body: dict, password: str | None = None):
    if not user_auth.require_admin(auth_user(password)):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    r = user_auth.admin_set_active(uid, bool(body.get("active", True)))
    if not r:
        raise HTTPException(status_code=404, detail="用户不存在")
    return {"ok": True, "user": r}


@app.post("/api/auth/users/{uid}/reset-password")
def auth_user_reset(uid: str, body: dict, password: str | None = None):
    if not user_auth.require_admin(auth_user(password)):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    r = user_auth.admin_reset_password(uid, body.get("password", ""))
    if not r:
        raise HTTPException(status_code=400, detail="重置失败（密码至少 6 位）")
    return {"ok": True, "user": r}


@app.delete("/api/auth/users/{uid}")
def auth_user_del(uid: str, password: str | None = None):
    if not user_auth.require_admin(auth_user(password)):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    if not user_auth.admin_delete_user(uid):
        raise HTTPException(status_code=404, detail="用户不存在")
    return {"ok": True}


console_ext.setup(hub, check_auth, dispatch_if_dsh)
cloud_links.setup(hub, check_auth)
model_hub.setup(check_auth)
remote_native.setup(check_auth)


# ---------- 状态与实时推送 ----------
@app.get("/api/state")
def get_state(password: str | None = None):
    check_auth(password)
    return hub.snapshot()


@app.websocket("/ws")
async def ws_endpoint(websocket: WebSocket):
    await websocket.accept()
    # 50 台基线：按需推屏——只对正在被观看的设备高频上报真画面
    watch = (websocket.query_params.get("watch") or "").strip()
    if watch:
        fleet_state.fleet.add_viewer(watch)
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
        if watch:
            fleet_state.fleet.remove_viewer(watch)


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
    if not data.require_approval:
        # V0.02 修复：免审批任务直接置为已批准，不再卡在 pending
        hub.approve_task(t.id)
        if data.via == "agent":
            # Agent 通道由设备端轮询 pending_commands 领取，无需额外动作
            pass
        else:
            dispatch_if_dsh(t)
    return t.to_ws()


@app.post("/api/task/{task_id}/approve")
def approve_task(task_id: str, password: str | None = None):
    check_auth(password)
    t = hub.tasks.get(task_id)
    if not hub.approve_task(task_id):
        raise HTTPException(400, "任务不可审批")
    dispatch_if_dsh(t)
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


# ---------- DSH 底座（真实探测） ----------
@app.get("/api/dsh/status")
def dsh_status(password: str | None = None):
    """DSH SDK + API key 的真实就绪状态；via=dsh 任务能否执行看这里。"""
    check_auth(password)
    return JSONResponse(dsh.probe())


# ---------- 设置界面（V0.03） ----------
@app.get("/api/config")
def get_config(password: str | None = None):
    check_auth(password)
    devs = [rt.cfg for rt in hub.devices.values()]
    return config_store.read_config(devs)


@app.post("/api/config")
def save_config(payload: dict, password: str | None = None):
    global PASSWORD
    check_auth(password)
    devs = [rt.cfg for rt in hub.devices.values()]
    result = config_store.write_config(payload, devs)

    # 重新加载设备（保留实时状态），让设置在当前进程立即生效
    new_devices, new_api = load_devices_config()
    hub.reload_devices(new_devices, new_api)
    PASSWORD = os.environ.get("CONSOLE_PASSWORD", "zhongkongtai")
    _broadcast_config_sync("config", "save")
    return result


def _broadcast_config_sync(scope: str, action: str, device_id: str | None = None) -> None:
    """配置落盘并热重载后广播：主页面与右栏「章鱼小店」双链实时对齐。"""
    import time
    hub.broadcast_sync({
        "type": "config_sync",
        "scope": scope,
        "action": action,
        "device_id": device_id,
        "ts": int(time.time() * 1000),
    })


def _read_devices_doc() -> tuple[dict, list]:
    """读取 devices.yaml；空/缺失时继承 devices.example.yaml，避免覆盖既有设备。"""
    path = DEVICES_PATH
    example = path.parent / "devices.example.yaml"
    try:
        doc = yaml.safe_load(path.read_text(encoding="utf-8")) if path.exists() else {}
        if not isinstance(doc, dict):
            doc = {}
        devs = doc.get("devices")
        if not isinstance(devs, list):
            devs = []
    except Exception:
        doc, devs = {}, []
    if not devs and example.exists():
        try:
            seed = yaml.safe_load(example.read_text(encoding="utf-8")) or {}
            if isinstance(seed, dict):
                if isinstance(seed.get("devices"), list):
                    devs = list(seed["devices"])
                if "power_api" not in doc and isinstance(seed.get("power_api"), dict):
                    doc["power_api"] = seed["power_api"]
        except Exception:
            pass
    doc["devices"] = devs
    return doc, devs


ENGINE_PRESETS = ("playwright_cua", "computer_use_chrome")


@app.post("/api/devices/add")
def add_device(payload: dict, password: str | None = None):
    """后台设置「＋ 增加设备」：追加写入 devices.yaml 并热重载，页面与桌面墙立即生效。"""
    check_auth(password)
    name = str(payload.get("name") or "").strip()
    if not name or len(name) > 40:
        raise HTTPException(400, "设备名称必填且不超过 40 字")
    doc, devs = _read_devices_doc()
    existing = {str(d.get("id") or "") for d in devs if isinstance(d, dict)}
    existing_names = {str(d.get("name") or "") for d in devs if isinstance(d, dict)}
    if name in existing_names:
        raise HTTPException(400, "设备名称已存在")
    n = 1
    while f"pc{n}" in existing:
        n += 1
    try:
        agent_port = int(payload.get("agent_port") or 9100)
    except (TypeError, ValueError):
        agent_port = 9100
    preset = str(payload.get("engine_preset") or "playwright_cua").strip()
    if preset not in ENGINE_PRESETS:
        preset = "playwright_cua"
    entry: dict = {
        "id": f"pc{n}",
        "name": name,
        "os": str(payload.get("os") or "win11").strip() or "win11",
        "role": str(payload.get("role") or "worker").strip() or "worker",
        "always_on": bool(payload.get("always_on")),
        "engine_preset": preset,
        "token_env": f"POWER_TOKEN_{n}",
    }
    ip = str(payload.get("ip") or "").strip()
    mac = str(payload.get("mac") or "").strip()
    if ip:
        entry["ip"] = ip
    if mac:
        entry["mac"] = mac
    if agent_port:
        entry["agent_port"] = agent_port
    devs.append(entry)
    path = DEVICES_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(doc, allow_unicode=True, sort_keys=False), encoding="utf-8")
    new_devices, new_api = load_devices_config()
    hub.reload_devices(new_devices, new_api)
    _broadcast_config_sync("device", "add", entry["id"])
    return {"ok": True, "device": entry}


@app.post("/api/devices/update")
def update_device(payload: dict, password: str | None = None):
    """后台设置「✎ 修改」：按设备 ID 原位更新 devices.yaml，不改 ID、不丢实时状态。"""
    check_auth(password)
    did = str(payload.get("id") or "").strip()
    if not did:
        raise HTTPException(400, "缺少设备 ID")
    doc, devs = _read_devices_doc()
    entry = next((d for d in devs if isinstance(d, dict) and str(d.get("id")) == did), None)
    if entry is None:
        raise HTTPException(404, "设备不存在")
    name = str(payload.get("name") or entry.get("name") or "").strip()
    if not name or len(name) > 40:
        raise HTTPException(400, "设备名称必填且不超过 40 字")
    if any(isinstance(d, dict) and str(d.get("id")) != did and str(d.get("name")) == name for d in devs):
        raise HTTPException(400, "设备名称已存在")
    entry["name"] = name
    for key, default in (("os", "win11"), ("role", "worker")):
        if key in payload:
            entry[key] = str(payload.get(key) or default).strip() or default
    if "always_on" in payload:
        entry["always_on"] = bool(payload.get("always_on"))
    if "engine_preset" in payload:
        preset = str(payload.get("engine_preset") or "playwright_cua").strip()
        entry["engine_preset"] = preset if preset in ENGINE_PRESETS else "playwright_cua"
    for key in ("ip", "mac"):
        if key in payload:
            val = str(payload.get(key) or "").strip()
            if val:
                entry[key] = val
            else:
                entry.pop(key, None)
    if "agent_port" in payload:
        try:
            entry["agent_port"] = int(payload.get("agent_port") or 9100)
        except (TypeError, ValueError):
            entry["agent_port"] = 9100
    path = DEVICES_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(doc, allow_unicode=True, sort_keys=False), encoding="utf-8")
    new_devices, new_api = load_devices_config()
    hub.reload_devices(new_devices, new_api)
    _broadcast_config_sync("device", "update", did)
    return {"ok": True, "device": entry}


@app.get("/api/qr")
def make_qr(text: str, password: str | None = None):
    """把任意文本（中控台地址/说明链接）生成 SVG 二维码，供手机扫码。"""
    check_auth(password)
    if not text or len(text) > 500:
        raise HTTPException(400, "二维码内容为空或过长")
    qr = qrcode.QRCode(box_size=6, border=2)
    qr.add_data(text)
    qr.make(fit=True)
    img = qr.make_image(image_factory=SvgPathImage)
    buf = io.BytesIO()
    img.save(buf)
    return Response(content=buf.getvalue(), media_type="image/svg+xml")


# ---------- 版本与在线更新（V0.0.5） ----------
@app.get("/api/version")
def version_check(password: str | None = None):
    # 版本号与更新提示属公开信息，免认证以便首屏立即显示版本徽章
    return updater.check_remote()


@app.post("/api/update")
def do_update(password: str | None = None):
    check_auth(password)
    threading.Thread(target=updater.perform_update,
                     args=(lambda p: hub.broadcast_sync(p),), daemon=True).start()
    return {"ok": True, "message": "更新已开始，进度通过 WebSocket 推送"}


# ---------- Agent 对话（V0.0.6） ----------
CHAT_IDS: list[str] = []   # 对话产生的任务 id，保持顺序


@app.post("/api/chat")
def chat(payload: dict, password: str | None = None):
    """与中控台 Agent 对话：一句话 = 一次任务，DSH 执行并回传结果。"""
    check_auth(password)
    msg = str(payload.get("message", "")).strip()
    if not msg:
        raise HTTPException(400, "消息不能为空")
    device_id = str(payload.get("device_id") or "__console__")
    # DSH-Go 原生输入栏附带信息：模型、权限模式、Skill、上传附件
    meta: list[str] = []
    if payload.get("model"):
        meta.append(f"模型：{payload['model']}")
    if payload.get("permission"):
        meta.append(f"权限模式：{payload['permission']}")
    if payload.get("skill"):
        meta.append(f"技能：{payload['skill']}")
    atts = payload.get("attachments")
    if isinstance(atts, list) and atts:
        meta.append("附件：" + "、".join(str(a.get("name", a)) if isinstance(a, dict) else str(a) for a in atts))
    command = msg + ("\n[上下文：" + " | ".join(meta) + "]" if meta else "")
    t = hub.create_task(TaskCreate(
        device_id=device_id,
        title=msg[:60],
        command=command,
        via="dsh",
        require_approval=False,
    ))
    hub.approve_task(t.id)
    dispatch_if_dsh(t)
    CHAT_IDS.append(t.id)
    if len(CHAT_IDS) > 200:
        del CHAT_IDS[:-200]
    return t.to_ws()


@app.get("/api/chat/history")
def chat_history(password: str | None = None):
    check_auth(password)
    out = []
    for tid in CHAT_IDS:
        t = hub.tasks.get(tid)
        if t:
            out.append(t.to_ws())
    return {"messages": out}


# ---------- 插件 / Skills 一键分发（V0.04） ----------
@app.get("/api/plugins")
def list_plugins(password: str | None = None):
    check_auth(password)
    return {"plugins": plugins.catalog()}


@app.post("/api/plugins/deploy")
def deploy_plugin(payload: dict, password: str | None = None):
    """把某个插件的安装命令下发到所有在线设备（复用 Agent 任务通道）。"""
    check_auth(password)
    key = str(payload.get("key", ""))
    path = str(payload.get("path", ""))
    device_ids = payload.get("devices")
    if not isinstance(device_ids, list) or not device_ids:
        device_ids = list(hub.devices.keys())

    plugin = next((p for p in plugins.catalog() if p.get("key") == key), None)
    if not plugin:
        raise HTTPException(404, "插件不存在")

    made = []
    commands: dict[str, str] = {}
    for dev_id in device_ids:
        if dev_id not in hub.devices:
            continue
        dev_os = getattr(hub.devices[dev_id].cfg, "os", "") or ""
        command = plugins.install_command(plugin, path, os_name=dev_os)
        if not command or "无需安装" in command:
            continue
        commands[dev_id] = command
        task = hub.create_task(TaskCreate(
            device_id=dev_id,
            title=f"安装插件：{plugin.get('name', key)}",
            command=command,
            via="agent",
            require_approval=False,  # 安装是用户主动点的一键操作，免二次审批
        ))
        hub.approve_task(task.id)     # 免审批直接放行，Agent 可立即领取
        made.append(task.id)

    return {"ok": True, "commands": commands, "task_ids": made, "count": len(made)}


# ---------- V0.1.2 电脑操作引擎（方案 A + 50 台免费规模化基线）----------
@app.get("/api/computer-use/status")
def computer_use_status(password: str | None = None):
    check_auth(password)
    return computer_use.status()


@app.get("/api/computer-use/config")
def computer_use_config(password: str | None = None):
    check_auth(password)
    return {"config": fleet_state.get_config(), "versions": fleet_state.load_versions()}


@app.post("/api/computer-use/config")
def computer_use_config_save(payload: dict, password: str | None = None):
    check_auth(password)
    return {"ok": True, "config": fleet_state.save_config(payload or {})}


@app.post("/api/computer-use/test")
def computer_use_test(payload: dict | None = None, password: str | None = None):
    """真实自检：启动引擎 stdio MCP 并读取工具清单，不执行任何点击操作。"""
    check_auth(password)
    engine = str((payload or {}).get("engine") or "cua_driver")
    info = computer_use.probe_engine(engine)
    cmd = computer_use.launch_command(engine)
    if cmd:
        try:
            with computer_use.McpStdioClient(cmd, timeout=8) as client:
                info["tool_count"] = len(client.tools)
                info["tools"] = [t.get("name") for t in client.tools[:20]]
                info["ready"] = True
        except Exception as exc:
            info["ready"] = False
            info["detail"] = f"启动自检失败：{type(exc).__name__}: {exc}"
    return info


@app.post("/api/agent/engines")
def agent_report_engines(payload: dict):
    """设备端 Agent 上报已安装引擎，中控台形成 50 台能力矩阵。"""
    device_id = str(payload.get("device_id") or "")
    if not device_id or device_id not in hub.devices:
        raise HTTPException(404, "未注册的设备")
    engines = payload.get("engines")
    if not isinstance(engines, list):
        engines = []
    fleet_state.fleet.report_engines(device_id, [str(e) for e in engines], str(payload.get("version") or ""))
    return {"ok": True}


@app.get("/api/devices/{device_id}/cli-agents")
async def device_cli_agents(device_id: str, refresh: bool = False):
    """批注 5/6：按设备真实探测已安装的本地 Agent CLI（不虚构）。"""
    check_auth(None)
    return await cli_agents.detect_for_device(hub, device_id, refresh=refresh)


@app.post("/api/devices/{device_id}/cli-agents/bind")
def device_cli_agents_bind(device_id: str, payload: dict | None = None):
    """把创建弹窗中勾选的设备与 Agent 绑定到原生 Local agent 列表。"""
    check_auth(None)
    body = payload or {}
    routes = body.get("routes") if isinstance(body.get("routes"), list) else []
    return cli_agents.set_binding(device_id, routes, body.get("agents") if isinstance(body.get("agents"), list) else None)


@app.get("/api/computer-use/policy/{device_id}")
def computer_use_policy(device_id: str):
    """Agent 轮询：按观看者数量动态调节真画面帧率与心跳频率。"""
    return fleet_state.fleet.screen_policy(device_id)


@app.get("/api/computer-use/traces")
def computer_use_traces(device_id: str = "", limit: int = 50, password: str | None = None):
    check_auth(password)
    return {"traces": fleet_state.fleet.traces(device_id, limit)}


@app.post("/api/computer-use/install/{engine}")
def computer_use_install(engine: str, payload: dict | None = None, password: str | None = None):
    """按设备系统下发锁定版本的引擎安装命令（离线包优先，复用 Agent 任务通道）。"""
    check_auth(password)
    if engine not in computer_use.ENGINE_KEYS:
        raise HTTPException(404, "未知引擎")
    spec = computer_use.specs().get(engine, {})
    install_map = spec.get("install") or {}
    body = payload or {}
    device_ids = body.get("devices")
    if not isinstance(device_ids, list) or not device_ids:
        device_ids = list(hub.devices.keys())
    made = []
    commands: dict[str, str] = {}
    offline_dir = str(ROOT / "data" / "engine_packages")
    for dev_id in device_ids:
        rt = hub.devices.get(dev_id)
        if not rt:
            continue
        os_name = str(rt.cfg.os or "").lower()
        key = "windows" if "win" in os_name else ("macos" if "mac" in os_name or "darwin" in os_name else "linux")
        cmd = str(install_map.get(key) or "").replace("{package_dir}", offline_dir)
        if not cmd:
            continue
        commands[dev_id] = cmd
        t = hub.create_task(TaskCreate(
            device_id=dev_id, title=f"安装引擎：{spec.get('name', engine)}",
            command=cmd, via="agent", require_approval=False, engine=engine,
        ))
        hub.approve_task(t.id)
        made.append(t.id)
    return {"ok": True, "engine": engine, "pinned_version": fleet_state.fleet.pins().get(engine),
            "commands": commands, "task_ids": made, "count": len(made)}


# ---------- V0.1.3 BOT 中枢（调度员 dsh-bots + 群聊 DSH-Bot + 设备 Agent 绑定）----------

@app.get("/api/bots")
def bots_list(password: str | None = None):
    check_auth(password)
    return bot_hub.list_bots()


@app.post("/api/bots")
def bots_create(payload: dict, password: str | None = None):
    check_auth(password)
    p = payload or {}
    try:
        return {"ok": True, "bot": bot_hub.create_bot(
            str(p.get("name") or ""), str(p.get("persona") or ""),
            str(p.get("model") or ""), str(p.get("backup_model") or ""),
            str(p.get("device_id") or ""), str(p.get("engine") or "agent"),
            str(p.get("kind") or "worker"), str(p.get("api_key") or ""),
        )}
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.patch("/api/bots/{bot_id}")
def bots_update(bot_id: str, payload: dict, password: str | None = None):
    """成员设置：绑定设备 / 模型 / 人设等（留空字段不改）。"""
    check_auth(password)
    p = payload or {}
    fields = {k: (str(p[k]) if p.get(k) is not None else None)
              for k in ("name", "persona", "model", "backup_model", "device_id", "engine", "kind")}
    b = bot_hub.update_bot(bot_id, **fields)
    if not b:
        raise HTTPException(404, "BOT 不存在")
    return {"ok": True, "bot": b}


@app.post("/api/bots/groups")
def bots_group_create(payload: dict, password: str | None = None):
    check_auth(password)
    p = payload or {}
    try:
        return {"ok": True, "group": bot_hub.create_group(
            str(p.get("name") or ""), list(p.get("members") or []),
            str(p.get("leader") or ""), str(p.get("mode") or "supervised"),
        )}
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.post("/api/bots/dispatch")
def bots_dispatch(payload: dict, password: str | None = None):
    """主BOT（调度员）分派：一句话目标 → 拆成 BOT 任务 → 绑定设备的真实下发。"""
    check_auth(password)
    p = payload or {}
    try:
        r = bot_hub.dispatch_tasks(str(p.get("objective") or ""),
                                   p.get("bot_ids"), hub,
                                   bool(p.get("require_approval", False)))
        hub.broadcast_sync({"type": "bot_dispatch", "result": r})
        return r
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.get("/api/bots/tasks")
def bots_tasks(status: str = "", password: str | None = None):
    check_auth(password)
    return {"tasks": bot_hub.list_tasks(status)}


@app.post("/api/bots/watchdog")
def bots_watchdog(password: str | None = None):
    check_auth(password)
    return bot_hub.watchdog_tick(hub)


@app.get("/api/bots/export")
def bots_export(password: str | None = None):
    check_auth(password)
    return bot_hub.export_all()


@app.post("/api/bots/import")
def bots_import(payload: dict, password: str | None = None):
    check_auth(password)
    return bot_hub.import_all(payload or {})


@app.get("/api/bots/summary")
def bots_summary(password: str | None = None):
    check_auth(password)
    return bot_hub.summary()


@app.delete("/api/bots/groups/{group_id}")
def bots_group_delete(group_id: str, password: str | None = None):
    check_auth(password)
    if not bot_hub.delete_group(group_id):
        raise HTTPException(404, "群不存在")
    return {"ok": True}


@app.post("/api/bots/{bot_id}")
def bots_update(bot_id: str, payload: dict, password: str | None = None):
    check_auth(password)
    b = bot_hub.update_bot(bot_id, **(payload or {}))
    if not b:
        raise HTTPException(404, "BOT 不存在")
    return {"ok": True, "bot": b}


@app.delete("/api/bots/{bot_id}")
def bots_delete(bot_id: str, password: str | None = None):
    check_auth(password)
    if not bot_hub.delete_bot(bot_id):
        raise HTTPException(404, "BOT 不存在")
    return {"ok": True}


@app.post("/api/bots/groups/{group_id}/say")
def bots_group_say(group_id: str, payload: dict, password: str | None = None):
    check_auth(password)
    p = payload or {}
    try:
        return bot_hub.group_say(group_id, bool(p.get("from_user", True)),
                                 str(p.get("text") or ""), str(p.get("to") or ""))
    except ValueError as exc:
        raise HTTPException(422, str(exc))


@app.get("/api/bots/groups/{group_id}/messages")
def bots_group_messages(group_id: str, limit: int = 100, password: str | None = None):
    check_auth(password)
    return {"messages": bot_hub.group_messages(group_id, limit)}


@app.post("/api/bots/tasks/{task_id}")
def bots_task_update(task_id: str, payload: dict, password: str | None = None):
    check_auth(password)
    p = payload or {}
    t = bot_hub.update_task_state(task_id, str(p.get("state") or ""),
                                  str(p.get("reply") or ""), p.get("hub_task_ok"))
    if not t:
        raise HTTPException(404, "任务不存在")
    return {"ok": True, "task": t}


# ---------- V0.0.9 / V0.1.0 扩展接口 ----------
app.include_router(console_ext.router)
app.include_router(cloud_links.router)
app.include_router(model_hub.router)
app.include_router(remote_native.router)
app.include_router(console_mcp.router)
app.include_router(workspaces.router)
app.include_router(dispatch.router)
# 角色 Host 通配路由须先于 chief 的 /dsbot/{path:path} 注册
app.include_router(dsbot_fleet.router)
app.include_router(dsbot_bridge.router)

# ---------- cht-Xui-mcp V0.0.11 网页批注同源代理 ----------
# 公网分享链接下浏览器无法直连沙箱 127.0.0.1:4747，由章鱼中控台同源转发批注请求。
@app.api_route("/xui-api/{path:path}", methods=["GET", "POST", "PATCH", "DELETE", "PUT", "OPTIONS"])
async def xui_api_proxy(path: str, request: Request):
    import httpx
    if not path or ".." in path:
        raise HTTPException(400, "invalid path")
    target = "http://127.0.0.1:4747/" + path
    if request.url.query:
        target += "?" + request.url.query
    body = await request.body() if request.method not in ("GET", "HEAD") else b""
    headers = {k: v for k, v in request.headers.items()
               if k.lower() not in ("host", "content-length", "accept-encoding", "connection")}
    try:
        client = httpx.AsyncClient(timeout=httpx.Timeout(60.0))
        up = await client.request(request.method, target, headers=headers, content=body)
    except Exception as e:
        return JSONResponse({"error": f"批注服务不可用：{e}"}, status_code=502)
    ctype = up.headers.get("content-type", "")
    common = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    if ctype.startswith("text/event-stream"):
        async def _stream():
            try:
                async for chunk in up.aiter_raw():
                    if chunk:
                        yield chunk
            finally:
                await up.aclose()
                await client.aclose()
        return StreamingResponse(_stream(), status_code=up.status_code,
                                 media_type=ctype, headers=common)
    try:
        return Response(content=up.content, status_code=up.status_code,
                        media_type=ctype or None, headers=common)
    finally:
        await up.aclose()
        await client.aclose()


# ---------- 静态页面 / PWA ----------
app.mount("/static", StaticFiles(directory=WEB_DIR), name="static")


@app.get("/manifest.webmanifest")
def manifest():
    return FileResponse(WEB_DIR / "manifest.webmanifest", media_type="application/manifest+json")


@app.get("/sw.js")
def service_worker():
    return FileResponse(WEB_DIR / "sw.js", media_type="application/javascript")


@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=os.environ.get("HOST", "0.0.0.0"),
                port=int(os.environ.get("PORT", "8000")))
