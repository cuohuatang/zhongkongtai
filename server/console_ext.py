"""V0.0.9 扩展：DSH-Go 原生输入栏 / 远程桌面操作 / 设置中心（插件市场·Skill·模型供应商）。

原则：
- 不动 V0.01~V0.0.8 的任何既有接口与数据文件；全部新增在该模块内
- 密钥只写 .env，回显只报"已配置"，沿用 config_store 的脱敏规则
- 远程键鼠事件复用既有 Agent 任务通道 + WebSocket 广播，设备端 Agent 无需改协议即可扩展
"""
from __future__ import annotations

import json
import os
import uuid
from pathlib import Path
from typing import Any

import yaml
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

from . import config_store
from .config import ENV_PATH, ROOT
from .models import TaskCreate

router = APIRouter()

DATA_DIR = ROOT / "data"
UPLOAD_DIR = DATA_DIR / "uploads"
CONSOLE_JSON = DATA_DIR / "console.json"

_hub = None
_auth = None
_dispatch = None


def setup(hub, check_auth, dispatch_if_dsh) -> None:
    global _hub, _auth, _dispatch
    _hub, _auth, _dispatch = hub, check_auth, dispatch_if_dsh
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)


# ---------- 本地状态（可持久化，不含任何密钥） ----------
DEFAULTS: dict[str, Any] = {
    "enabled_plugins": {"freefall": True, "crossdesk": True, "dsh-cua": True, "voice-webspeech": True},
    "enabled_skills": {
        "system-remote-control": True, "shell-executor": True,
        "dsh-agent-dialog": True, "file-transfer": True, "voice-input": True,
    },
    "current_model": "deepseek-v4-flash",
    "permission_mode": "confirm",       # confirm | auto | plan
    "right_pane_width": 460,
    "remote_mode": "auto",              # auto | stream | task
}


def load_console() -> dict[str, Any]:
    out = json.loads(json.dumps(DEFAULTS))
    if CONSOLE_JSON.exists():
        try:
            saved = json.loads(CONSOLE_JSON.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                out.update({k: v for k, v in saved.items() if k in DEFAULTS})
        except Exception:
            pass
    return out


def save_console(data: dict[str, Any]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    cur = load_console()
    for k in DEFAULTS:
        if k in data:
            cur[k] = data[k]
    CONSOLE_JSON.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------- 供应商 / 模型 / Skill 清单 ----------
PROVIDERS: list[dict[str, Any]] = [
    {"key": "deepseek", "name": "DeepSeek", "env": "DEEPSEEK_API_KEY", "base_url": "https://api.deepseek.com",
     "models": ["deepseek-v4-flash", "deepseek-chat", "deepseek-reasoner"]},
    {"key": "anthropic", "name": "Anthropic", "env": "ANTHROPIC_API_KEY", "base_url": "https://api.anthropic.com",
     "models": ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"]},
    {"key": "openai", "name": "OpenAI", "env": "OPENAI_API_KEY", "base_url": "https://api.openai.com/v1",
     "models": ["gpt-5", "gpt-4.1", "gpt-4o-mini"]},
    {"key": "openrouter", "name": "OpenRouter", "env": "OPENROUTER_API_KEY", "base_url": "https://openrouter.ai/api/v1",
     "models": ["anthropic/claude-sonnet-4.5", "deepseek/deepseek-chat", "openai/gpt-4.1"]},
    {"key": "ollama", "name": "Ollama 本地", "env": "", "base_url": "http://127.0.0.1:11434",
     "models": ["qwen2.5:14b", "llama3.3:70b", "deepseek-r1:14b"]},
    {"key": "custom", "name": "自定义 OpenAI 兼容", "env": "CUSTOM_LLM_API_KEY", "base_url": "",
     "models": ["custom-model"]},
]

SKILLS: list[dict[str, Any]] = [
    {"key": "system-remote-control", "name": "远程开关机与设备巡检", "kind": "skill",
     "desc": "按设备 ID 开关机、重启、查心跳与负载"},
    {"key": "shell-executor", "name": "远程 Shell / PowerShell", "kind": "skill",
     "desc": "在指定设备执行命令行任务（需审批）"},
    {"key": "dsh-agent-dialog", "name": "DSH 对话下发任务", "kind": "skill",
     "desc": "自然语言一句话转任务，DSH 底座执行"},
    {"key": "file-transfer", "name": "文件与截图传输", "kind": "skill",
     "desc": "设备间批量分发文件、回传屏幕快照"},
    {"key": "voice-input", "name": "语音输入（浏览器原生）", "kind": "skill",
     "desc": "零服务端、零 Key，Chrome/Edge 中文可用"},
    {"key": "batch-snapshot", "name": "批量快照与备份", "kind": "skill",
     "desc": "定时对 5 台机做桌面快照与配置备份"},
]


def _env() -> dict[str, str]:
    return config_store._read_env_file()


def _configured(val: str | None) -> bool:
    return config_store._configured(val)


# ---------- 设置中心总览 ----------
@router.get("/api/console/ext")
def get_ext(password: str | None = None):
    _auth(password)
    env = _env()
    cfg = load_console()
    providers = []
    for p in PROVIDERS:
        providers.append({
            "key": p["key"], "name": p["name"], "models": p["models"],
            "base_url": env.get(f"{p['key'].upper()}_BASE_URL", p["base_url"]),
            "api_key_configured": _configured(env.get(p["env"])) if p["env"] else True,
            "env": p["env"],
        })
    from . import plugins
    market = plugins.catalog()
    en = cfg["enabled_plugins"]
    for item in market:
        item["enabled"] = bool(en.get(item["key"], item["key"] in ("freefall", "crossdesk")))
    skills = []
    for s in SKILLS:
        skills.append({**s, "enabled": bool(cfg["enabled_skills"].get(s["key"], False))})
    return {
        "config": cfg, "providers": providers, "plugins": market, "skills": skills,
        "dsh": {
            "status": "ready" if env.get("DSH_ENABLED", "false").lower() in {"1", "true", "yes", "on"}
            and _configured(env.get("DEEPSEEK_API_KEY")) else "unconfigured",
            "model": os.environ.get("DSH_MODEL", "deepseek-v4-flash"),
            "api_key_configured": _configured(env.get("DEEPSEEK_API_KEY")),
        },
        "remote": {
            "devices": {did: {"snapshot_url": d.cfg.snapshot_url, "control_url": d.cfg.control_url}
                        for did, d in _hub.devices.items()},
        },
    }


@router.post("/api/console/ext")
def set_ext(payload: dict, password: str | None = None):
    _auth(password)
    cfg = load_console()
    for k in DEFAULTS:
        if k in payload:
            cfg[k] = payload[k]
    save_console(cfg)

    # 模型供应商密钥 / 默认模型写入 .env（留空表示不改）
    env_updates: dict[str, str] = {}
    prov = payload.get("provider")
    if isinstance(prov, dict):
        pkey = str(prov.get("key", ""))
        found = next((p for p in PROVIDERS if p["key"] == pkey), None)
        if found:
            if found["env"] and str(prov.get("api_key", "")).strip():
                env_updates[found["env"]] = str(prov["api_key"]).strip()
            if str(prov.get("base_url", "")).strip():
                env_updates[f"{found['key'].upper()}_BASE_URL"] = str(prov["base_url"]).strip()
    model = str(payload.get("current_model", "")).strip()
    if model:
        env_updates["DSH_MODEL"] = model
    if str(payload.get("dsh_enabled", "")).strip() in {"true", "false"}:
        env_updates["DSH_ENABLED"] = payload["dsh_enabled"]
    if env_updates:
        config_store._write_env_file(env_updates)
    return {"ok": True, "updated_keys": list(env_updates)}


# ---------- 插件 / Skill 启停与市场安装 ----------
@router.post("/api/plugins/{key}/toggle")
def toggle_plugin(key: str, payload: dict, password: str | None = None):
    _auth(password)
    from . import plugins
    if not any(p["key"] == key for p in plugins.catalog()):
        raise HTTPException(404, "插件不存在")
    cfg = load_console()
    cfg["enabled_plugins"][key] = bool(payload.get("enabled", True))
    save_console(cfg)
    return {"ok": True, "key": key, "enabled": cfg["enabled_plugins"][key]}


@router.post("/api/plugins/market/add")
def add_market_plugin(payload: dict, password: str | None = None):
    """本地导入插件 / Skill 到自定义清单（写 config/plugins.custom.yaml）。"""
    _auth(password)
    name = str(payload.get("name", "")).strip()
    key = str(payload.get("key", "")).strip() or uuid.uuid4().hex[:8]
    kind = str(payload.get("kind", "mcp"))
    if not name:
        raise HTTPException(400, "插件名称不能为空")
    path = ROOT / "config" / "plugins.custom.yaml"
    items = []
    if path.exists():
        try:
            items = yaml.safe_load(path.read_text(encoding="utf-8")) or []
        except Exception:
            items = []
    if not isinstance(items, list):
        items = []
    items = [p for p in items if isinstance(p, dict) and p.get("key") != key]
    items.append({
        "key": key, "name": name, "kind": kind,
        "desc": str(payload.get("desc", "用户自定义插件")),
        "install": str(payload.get("install", "")),
        "hint": str(payload.get("hint", "自定义安装命令")),
    })
    path.write_text(yaml.safe_dump(items, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return {"ok": True, "key": key, "count": len(items)}


@router.post("/api/skills/{key}/toggle")
def toggle_skill(key: str, payload: dict, password: str | None = None):
    _auth(password)
    if not any(s["key"] == key for s in SKILLS):
        raise HTTPException(404, "Skill 不存在")
    cfg = load_console()
    cfg["enabled_skills"][key] = bool(payload.get("enabled", True))
    save_console(cfg)
    return {"ok": True, "key": key, "enabled": cfg["enabled_skills"][key]}


# ---------- 远程桌面：画面地址 + 键鼠直接操作 ----------
@router.get("/api/remote/screen/{device_id}")
def remote_screen(device_id: str, password: str | None = None):
    _auth(password)
    rt = _hub.devices.get(device_id)
    if not rt:
        raise HTTPException(404, "设备不存在")
    return {
        "device_id": device_id, "name": rt.cfg.name, "os": rt.cfg.os,
        "agent": rt.agent.value, "power": rt.power.value,
        "snapshot_url": rt.cfg.snapshot_url, "control_url": rt.cfg.control_url,
        "cpu": rt.cpu_percent, "mem": rt.mem_percent,
    }


@router.post("/api/remote/input")
def remote_input(payload: dict, password: str | None = None):
    """点击/键鼠事件：实时广播 + 下发 Agent 任务（或直接由 control_url 通道执行）。"""
    _auth(password)
    did = str(payload.get("device_id", ""))
    if did not in _hub.devices:
        raise HTTPException(404, "设备不存在")
    ev = {
        "device_id": did, "type": str(payload.get("type", "click")),
        "x": payload.get("x", 0), "y": payload.get("y", 0),
        "key": payload.get("key", ""), "text": payload.get("text", ""),
        "button": payload.get("button", "left"),
    }
    _hub.broadcast_sync({"type": "remote_input", "event": ev})
    task = _hub.create_task(TaskCreate(
        device_id=did,
        title=f"远程操作 · {ev['type']} ({ev['x']},{ev['y']})",
        command="REMOTE_INPUT " + json.dumps(ev, ensure_ascii=False),
        via="agent", require_approval=False,
    ))
    _hub.approve_task(task.id)
    return {"ok": True, "task_id": task.id, "event": ev}


@router.post("/api/remote/config/{device_id}")
def remote_config(device_id: str, payload: dict, password: str | None = None):
    """设置某台设备的远程流地址 / 快照地址（写入 devices.yaml）。"""
    _auth(password)
    rt = _hub.devices.get(device_id)
    if not rt:
        raise HTTPException(404, "设备不存在")
    if "control_url" in payload:
        rt.cfg.control_url = str(payload["control_url"]).strip() or None
    if "snapshot_url" in payload:
        rt.cfg.snapshot_url = str(payload["snapshot_url"]).strip() or None

    path = ROOT / "config" / "devices.yaml"
    if not path.exists():
        path = ROOT / "config" / "devices.example.yaml"
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    for d in raw.get("devices", []):
        if d.get("id") == device_id:
            if "control_url" in payload:
                d["control_url"] = rt.cfg.control_url
            if "snapshot_url" in payload:
                d["snapshot_url"] = rt.cfg.snapshot_url
    path.write_text(yaml.safe_dump(raw, allow_unicode=True, sort_keys=False), encoding="utf-8")
    _hub.broadcast_sync({"type": "device", "device": rt.to_ws()})
    return {"ok": True, "control_url": rt.cfg.control_url, "snapshot_url": rt.cfg.snapshot_url}


# ---------- 对话附件上传（DSH-Go 原生输入栏） ----------
@router.post("/api/chat/attach")
async def chat_attach(file: UploadFile = File(...), password: str | None = Form(None)):
    _auth(password)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    raw = await file.read()
    if len(raw) > 20 * 1024 * 1024:
        raise HTTPException(413, "附件不能超过 20MB")
    safe = "".join(c for c in (file.filename or "file") if c.isalnum() or c in "._-")[:80] or "file"
    name = f"{uuid.uuid4().hex[:8]}_{safe}"
    (UPLOAD_DIR / name).write_bytes(raw)
    return {"ok": True, "name": file.filename or name, "size": len(raw), "url": f"/uploads/{name}"}


@router.get("/uploads/{name}")
def get_upload(name: str, password: str | None = None):
    _auth(password)
    p = (UPLOAD_DIR / name).resolve()
    if not str(p).startswith(str(UPLOAD_DIR.resolve())) or not p.is_file():
        raise HTTPException(404, "附件不存在")
    return FileResponse(p)
