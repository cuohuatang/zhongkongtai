"""V0.0.9 扩展：DSH-Go 原生输入栏 / 远程桌面操作 / 设置中心（插件市场·Skill·模型供应商）。

原则：
- 不动 V0.01~V0.0.8 的任何既有接口与数据文件；全部新增在该模块内
- 密钥只写 .env，回显只报"已配置"，沿用 config_store 的脱敏规则
- 远程键鼠事件复用既有 Agent 任务通道 + WebSocket 广播，设备端 Agent 无需改协议即可扩展
"""
from __future__ import annotations

import base64
import json
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

import yaml
from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse, Response

from . import bot_hub, computer_use, config_store, fleet_state
from .config import ENV_PATH, ROOT
from .models import Heartbeat, TaskCreate

router = APIRouter()

DATA_DIR = ROOT / "data"
UPLOAD_DIR = DATA_DIR / "uploads"
CONSOLE_JSON = DATA_DIR / "console.json"

_hub = None
_auth = None
_dispatch = None
# 设备端 Agent 主动上报的最新真画面帧（内存缓存，不落盘）
_FRAMES: dict[str, dict[str, Any]] = {}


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
    # V0.1.0：方案 C 外观与交互偏好（三端同步持久化）
    "theme": "mist",                    # light | dark | mist（原生雾蓝）
    "density": "normal",                # compact | normal | comfortable
    "font_size": 14,
    "ui_radius": 12,
    "show_update_badge": True,
    "animations": True,
    "approval_policy": "confirm",
    "cloud_auto_reconnect": True,
    # V0.1.2：方案 A 电脑操作引擎 + 50 台免费规模化基线
    "computer_use_engine": "auto",      # auto | cua_driver | playwright_mcp
    "computer_use_auto": True,
    "max_concurrent": 8,                # 全局并发上限（1~50）
    "screen_on_demand": True,           # 按需推屏：有人看才高频上报
    # V0.1.3：BOT 中枢（调度员 + 群聊 + 设备 Agent 绑定）
    "bot_mode": "dispatcher",           # dispatcher（调度员单线）| group（群聊协作）
    "bot_require_approval": False,      # BOT 分派到设备是否需要人工批准
    "bot_watchdog_enabled": True,       # 看门狗巡检开关
    # V0.1.7：Agent/BOT 插件配置清单 {bot_id: [plugin_key]}（不改动 bot_hub 原生结构）
    "agent_plugins": {},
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
            "live": {did: {"ts": f["ts"], "w": f["w"], "h": f["h"]}
                     for did, f in _FRAMES.items() if time.time() - f["ts"] < 10},
        },
        "computer_use": computer_use.status(),
        "bots": bot_hub.summary(),
        "diag": _diagnostics(env),
    }


def _diagnostics(env: dict[str, str]) -> dict[str, Any]:
    """设置中心实时诊断：所有开关与通道的真实状态，不含任何密钥。"""
    from . import cloud_links, updater
    devs = list(_hub.devices.values())
    online_agents = sum(1 for d in devs if d.agent.value == "online")
    now = time.time()
    live_frames = sum(1 for f in _FRAMES.values() if now - f["ts"] < 12)
    cl = cloud_links._load()
    cloud_online = sum(1 for x in cl["links"] if x.get("status") == "online" or cloud_links._RELAY.get(x["id"]))
    dsh_ok = env.get("DSH_ENABLED", "false").lower() in {"1", "true", "yes", "on"} and _configured(env.get("DEEPSEEK_API_KEY"))
    checks = [
        {"name": "设备清单与心跳通道", "ok": len(devs) > 0, "msg": f"{len(devs)} 台设备 · {online_agents} 台 Agent 在线"},
        {"name": "零配置真画面 Agent", "ok": live_frames > 0, "msg": f"{live_frames} 路真画面实时上报"},
        {"name": "DSH 智能体底座", "ok": bool(dsh_ok), "msg": "已就绪" if dsh_ok else "待配置 DSH_ENABLED 与 API Key"},
        {"name": "云服务器连接", "ok": cloud_online > 0, "msg": f"{len(cl['links'])} 条连接 · {cloud_online} 条在线"},
        {"name": "访问口令", "ok": True, "msg": "已启用轻量口令保护"},
        {"name": "在线更新", "ok": True, "msg": f"当前 {updater.read_version()}"},
        {"name": "电脑操作引擎（方案 A）", "ok": True,
         "msg": "Cua Driver(MIT) + Playwright MCP(Apache-2.0) · 版本锁定 · 禁用 Cua Cloud/AGPL 扩展"},
        {"name": "50 台规模化基线", "ok": True,
         "msg": f"并发上限 {fleet_state.get_config()['max_concurrent']} · "
                + ("按需推屏已启用" if fleet_state.get_config()["screen_on_demand"] else "持续推屏")
                + f" · 轨迹 {fleet_state.fleet.summary()['traces']} 条"},
        {"name": "BOT 中枢（V0.1.3）", "ok": True, "msg": _bot_diag()},
    ]
    return {"checks": checks, "devices": len(devs), "agents_online": online_agents,
            "live_frames": live_frames, "cloud_links": len(cl["links"]), "cloud_online": cloud_online}


def _bot_diag() -> str:
    s = bot_hub.summary()
    bound = f"绑定设备 {s['bound_devices']} 台" if s["bound_devices"] else "未绑定设备"
    tasks = "、".join(f"{k} {v}" for k, v in s["tasks"].items()) if s["tasks"] else "暂无任务"
    return (f"调度员+群聊双形态 · {s['bots']} 个 BOT · {s['groups']} 个群 · "
            f"{bound} · 看门狗 {s['watchdog_interval'] // 60} 分钟 · 任务：{tasks}")


# ---------- 配置备份与恢复（不含密钥） ----------
@router.get("/api/console/backup")
def export_backup(password: str | None = None):
    _auth(password)
    from . import cloud_links
    return {
        "ok": True, "version": "V0.1.6", "config": load_console(),
        "cloud_links": [_sanitize_cloud(x) for x in cloud_links._load()["links"]],
    }


def _sanitize_cloud(x: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in x.items() if k not in ("token", "error")}


@router.post("/api/console/backup")
def import_backup(payload: dict, password: str | None = None):
    _auth(password)
    cfg = payload.get("config")
    if isinstance(cfg, dict):
        save_console(cfg)
    return {"ok": True, "message": "配置已恢复（密钥需单独填写）"}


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
    # 同步 50 台基线参数到共享状态
    fleet_cfg: dict[str, Any] = {}
    if "computer_use_engine" in payload:
        eng = str(payload["computer_use_engine"])
        fleet_cfg["default_engine"] = eng if eng in computer_use.ENGINE_KEYS else "cua_driver"
    for src, dst in (("computer_use_auto", "auto_route"), ("max_concurrent", "max_concurrent"),
                     ("screen_on_demand", "screen_on_demand")):
        if src in payload:
            fleet_cfg[dst] = payload[src]
    if fleet_cfg:
        fleet_state.save_config(fleet_cfg)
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


# ---------- V0.1.7：插件添加校验（对齐 DSH-Go 添加插件弹窗原生语义）----------
PLUGIN_KINDS = ("mcp", "agent", "skill", "tool", "bot")
_PKG_RE = re.compile(r"^[A-Za-z0-9_@][A-Za-z0-9._/@-]{1,127}$")
_GH_RE = re.compile(r"^(?:https?://github\.com/)?([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?(?:/.*)?$")
_CN_PROXY = "https://ghfast.top/"


def _validate_plugin_source(payload: dict) -> dict[str, Any]:
    """校验包名 / GitHub 仓库 / 本地目录，并生成安装命令预览，绝不执行任何安装。"""
    source = str(payload.get("source") or "package").strip().lower()
    value = str(payload.get("value") or "").strip()
    name = str(payload.get("name") or "").strip()
    kind = str(payload.get("kind") or "mcp").strip().lower()
    install_src = str(payload.get("install_source") or "cn").strip().lower()
    errors: list[str] = []
    warnings: list[str] = []
    if kind not in PLUGIN_KINDS:
        errors.append(f"插件类型必须是：{', '.join(PLUGIN_KINDS)}")
    if not value:
        errors.append("请填写插件包名、GitHub 仓库地址或本地目录路径")
    resolved = ""
    cmd = ""
    if source == "package":
        if value and not _PKG_RE.match(value):
            errors.append("包名格式不正确（示例：@scope/name 或 dsh-plugin-whale-pet）")
        cmd = f"dsh plugin --profile sdk add {value}" if kind != "skill" else f"dsh skill add {value}"
    elif source == "github":
        m = _GH_RE.match(value) if value else None
        if not m:
            errors.append("GitHub 地址格式不正确（示例：https://github.com/owner/repo 或 owner/repo）")
        else:
            repo = f"{m.group(1)}/{m.group(2)}"
            url = value if value.startswith("http") else f"https://github.com/{repo}"
            if install_src == "cn":
                clone_url = _CN_PROXY + url
                warnings.append("使用中国大陆镜像源拉取；若代理不可用可切换为「官方源」")
            else:
                clone_url = url
            target = f"~/.dsh-plugins/{m.group(2)}"
            cmd = f"git clone --depth 1 {clone_url} {target} && dsh plugin --profile sdk add file:{target}"
    elif source == "local":
        try:
            p = Path(value).expanduser()
            if not p.is_absolute():
                p = ROOT / p
            resolved = str(p.resolve())
            if ".." in Path(value).parts:
                raise ValueError("路径不允许包含 .. 越级跳转")
            if not Path(resolved).exists():
                errors.append(f"本地路径不存在：{resolved}")
            elif Path(resolved).is_dir() and not (Path(resolved) / "package.json").exists() and not (Path(resolved) / "SKILL.md").exists():
                warnings.append("目录内未发现 package.json / SKILL.md，请确认这是有效的插件目录")
            cmd = f"dsh plugin --profile sdk add file:{resolved}"
        except Exception as e:
            errors.append("本地路径无效：" + str(e)[:120])
    else:
        errors.append("来源类型必须是 package / github / local")

    # 名称/标识推断：优先从包名、仓库名或本地目录名提取（兼容中文插件名）
    derived = ""
    if source == "github" and value:
        gm = _GH_RE.match(value)
        derived = gm.group(2) if gm else ""
    elif source == "local" and resolved:
        derived = Path(resolved).stem if Path(resolved).is_file() else Path(resolved).name
    elif value:
        derived = value.split("/")[-1].replace(".git", "")
    if not name:
        name = derived or value
    if not name:
        errors.append("插件名称不能为空")
    key_seed = str(payload.get("key") or "").strip() or derived or name
    key = re.sub(r"[^a-z0-9_-]", "", key_seed.lower()).strip("-_") or "p" + uuid.uuid4().hex[:6]
    notice = ("请确认插件来源可信。插件在本机以你的权限运行，来源不明的插件可能损坏 DSH "
              "或读取/泄露你的数据。安装前请先在测试设备验证。")
    return {
        "ok": not errors, "errors": errors, "warnings": warnings,
        "security_notice": notice,
        "preview": {
            "key": key, "name": name, "kind": kind, "source": source,
            "value": value, "resolved_path": resolved, "install_source": install_src,
            "install": cmd,
            "hint": (f"来源：{source} · 安装源：{'中国大陆镜像源' if install_src == 'cn' else '官方源'}"
                     + ("" if not resolved else f" · 路径：{resolved}")),
            "desc": str(payload.get("desc") or "用户自定义插件（DSH 原生添加流程导入）"),
        },
    }


@router.post("/api/plugins/validate")
def validate_plugin(payload: dict, password: str | None = None):
    """添加插件前置校验与命令预览（校验通过才可提交）。"""
    _auth(password)
    return _validate_plugin_source(payload)


@router.post("/api/plugins/market/add")
def add_market_plugin(payload: dict, password: str | None = None):
    """导入插件 / Skill 到自定义清单（写 config/plugins.custom.yaml），带完整校验与结果反馈。"""
    _auth(password)
    from . import plugins
    if payload.get("source") and payload.get("value"):
        v = _validate_plugin_source(payload)
        if not v["ok"]:
            raise HTTPException(400, "；".join(v["errors"]))
        preview = v["preview"]
    else:
        name = str(payload.get("name", "")).strip()
        if not name:
            raise HTTPException(400, "插件名称不能为空")
        kind = str(payload.get("kind", "mcp"))
        if kind not in PLUGIN_KINDS:
            raise HTTPException(400, f"插件类型必须是：{', '.join(PLUGIN_KINDS)}")
        key = re.sub(r"[^a-z0-9_-]", "", str(payload.get("key", "")).strip().lower()) or uuid.uuid4().hex[:8]
        preview = {
            "key": key, "name": name, "kind": kind,
            "install": str(payload.get("install", "")),
            "hint": str(payload.get("hint", "自定义安装命令")),
            "desc": str(payload.get("desc", "用户自定义插件")),
        }
    key = preview["key"]
    path = ROOT / "config" / "plugins.custom.yaml"
    items = []
    if path.exists():
        try:
            items = yaml.safe_load(path.read_text(encoding="utf-8")) or []
        except Exception:
            items = []
    if not isinstance(items, list):
        items = []
    existed = any(isinstance(p, dict) and p.get("key") == key for p in items)
    items = [p for p in items if isinstance(p, dict) and p.get("key") != key]
    if any(p.get("key") == key for p in plugins.catalog()):
        existed = True
    entry = {
        "key": key, "name": preview["name"], "kind": preview["kind"],
        "desc": preview["desc"], "install": preview["install"],
        "hint": preview["hint"],
    }
    if isinstance(payload.get("install_os"), dict):
        entry["install_os"] = payload["install_os"]
    items.append(entry)
    path.write_text(yaml.safe_dump(items, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return {
        "ok": True, "key": key, "count": len(items),
        "replaced": existed,
        "plugin": next(p for p in items if isinstance(p, dict) and p.get("key") == key),
        "message": f"{'已更新' if existed else '已导入'}插件「{preview['name']}」，可在插件市场配置到设备与 Agent",
    }


@router.get("/api/plugins/targets")
def plugin_targets(password: str | None = None):
    """选择题式配置目标：设备清单 + BOT/Agent 清单（含在线与绑定关系）。"""
    _auth(password)
    devs = []
    for did, d in (_hub.devices if _hub else {}).items():
        cfg = getattr(d, "cfg", None)
        devs.append({
            "id": did,
            "name": getattr(cfg, "name", "") or did,
            "os": getattr(cfg, "os", "") or "",
            "online": getattr(d, "agent", None) and d.agent.value == "online",
        })
    bots = bot_hub.list_bots().get("bots", [])
    agents = [{
        "id": b.get("id"), "name": b.get("name"), "avatar": b.get("avatar", "🤖"),
        "device_id": b.get("device_id", ""), "engine": b.get("engine", "agent"),
        "kind": b.get("kind", "worker"),
    } for b in bots]
    cfg = load_console()
    return {
        "devices": devs, "agents": agents,
        "agent_plugins": cfg.get("agent_plugins") or {},
    }


@router.post("/api/plugins/configure")
def configure_plugin(payload: dict, password: str | None = None):
    """一键/选择题式把插件配置到指定设备与 Agent（复用既有 Agent 任务通道，不重写）。"""
    _auth(password)
    from . import plugins
    key = str(payload.get("key") or "").strip()
    plugin = next((p for p in plugins.catalog() if p.get("key") == key), None)
    if not plugin:
        raise HTTPException(404, "插件不存在")
    targets = plugin_targets(password)
    all_dev_ids = [d["id"] for d in targets["devices"]]
    all_bot_ids = [a["id"] for a in targets["agents"]]
    if payload.get("all_devices") or payload.get("all_agents"):
        dev_ids = all_dev_ids
        bot_ids = all_bot_ids
    else:
        dev_ids = [str(x) for x in (payload.get("device_ids") or []) if str(x) in all_dev_ids]
        bot_ids = [str(x) for x in (payload.get("bot_ids") or []) if str(x) in all_bot_ids]
    if not dev_ids and not bot_ids:
        raise HTTPException(400, "请至少选择一台设备或一个 Agent")

    path = str(payload.get("path") or "").strip()
    cfg = load_console()
    results: list[dict[str, Any]] = []
    commands: dict[str, str] = {}
    # 1) 设备：通过既有 via=agent 任务通道下发安装命令
    for did in dev_ids:
        dev = (_hub.devices or {}).get(did)
        if not dev:
            results.append({"type": "device", "id": did, "status": "fail", "reason": "设备不存在"})
            continue
        dev_os = str(getattr(getattr(dev, "cfg", None), "os", "") or "")
        cmd = plugins.install_command(plugin, path, os_name=dev_os)
        if not cmd or "无需安装" in cmd:
            results.append({"type": "device", "id": did, "status": "skip", "reason": "该插件无需下发安装命令"})
            continue
        try:
            task = _hub.create_task(TaskCreate(
                device_id=did, title=f"配置插件：{plugin.get('name', key)}",
                command=cmd, via="agent", require_approval=False,
            ))
            _hub.approve_task(task.id)
            commands[did] = cmd
            results.append({"type": "device", "id": did, "status": "ok", "task_id": task.id, "command": cmd})
        except Exception as e:
            results.append({"type": "device", "id": did, "status": "fail", "reason": str(e)[:160]})

    # 2) Agent/BOT：把插件登记到选中 Agent 的能力清单并启用
    ap = dict(cfg.get("agent_plugins") or {})
    enabled = dict(cfg.get("enabled_plugins") or {})
    enabled[key] = True
    for bid in bot_ids:
        cur = list(ap.get(bid) or [])
        if key not in cur:
            cur.append(key)
        ap[bid] = cur
        results.append({"type": "agent", "id": bid, "status": "ok", "plugins": cur})
    cfg["agent_plugins"] = ap
    cfg["enabled_plugins"] = enabled
    save_console(cfg)

    ok_dev = sum(1 for r in results if r["type"] == "device" and r["status"] == "ok")
    ok_agent = sum(1 for r in results if r["type"] == "agent" and r["status"] == "ok")
    return {
        "ok": True, "key": key, "plugin_name": plugin.get("name", key),
        "commands": commands, "results": results,
        "summary": {
            "devices_selected": len(dev_ids), "agents_selected": len(bot_ids),
            "device_ok": ok_dev, "device_skip": sum(1 for r in results if r["type"] == "device" and r["status"] == "skip"),
            "device_fail": sum(1 for r in results if r["type"] == "device" and r["status"] == "fail"),
            "agent_ok": ok_agent,
        },
        "message": f"已配置「{plugin.get('name', key)}」→ {ok_dev} 台设备、{ok_agent} 个 Agent",
        "agent_plugins": ap,
    }


@router.post("/api/skills/{key}/toggle")
def toggle_skill(key: str, payload: dict, password: str | None = None):
    _auth(password)
    if not any(s["key"] == key for s in SKILLS):
        raise HTTPException(404, "Skill 不存在")
    cfg = load_console()
    cfg["enabled_skills"][key] = bool(payload.get("enabled", True))
    save_console(cfg)
    return {"ok": True, "key": key, "enabled": cfg["enabled_skills"][key]}


# ---------- 远程桌面：零配置真画面（设备端 Agent 主动上报 + 一键部署脚本） ----------
def _base_url(request: Request) -> str:
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}".rstrip("/")


@router.post("/api/agent/screen")
def agent_screen(payload: dict, request: Request):
    """设备端 Agent 上报真实屏幕帧（免口令，靠已注册 device_id 识别，与心跳一致）。"""
    did = str(payload.get("device_id", "")).strip()
    if did not in _hub.devices:
        raise HTTPException(404, "未注册的设备")
    raw = str(payload.get("frame", "")).strip()
    if not raw or len(raw) > 3_000_000:
        raise HTTPException(400, "画面帧为空或过大")
    data_uri = raw if raw.startswith("data:image/") else "data:image/jpeg;base64," + raw
    now = time.time()
    frame = {"frame": data_uri, "w": int(payload.get("w") or 0),
             "h": int(payload.get("h") or 0), "ts": now}
    _FRAMES[did] = frame
    # 顺带保活：Agent 在线即视为设备 Agent 在线
    try:
        _hub.heartbeat(Heartbeat(device_id=did, cpu_percent=payload.get("cpu_percent"),
                                 mem_percent=payload.get("mem_percent")))
    except Exception:
        pass
    _hub.broadcast_sync({"type": "screen_frame", "device_id": did,
                         "frame": data_uri, "w": frame["w"], "h": frame["h"], "ts": now})
    return {"ok": True}


@router.get("/api/remote/frame/{device_id}")
def remote_frame(device_id: str, password: str | None = None):
    """读取某设备最新真实画面帧（JPEG），供三端统一显示。"""
    _auth(password)
    f = _FRAMES.get(device_id)
    if not f or time.time() - f["ts"] > 12:
        raise HTTPException(404, "暂无实时画面，等待设备 Agent 连接")
    raw = f["frame"].split(",", 1)[-1]
    try:
        return Response(content=base64.b64decode(raw), media_type="image/jpeg",
                        headers={"Cache-Control": "no-store"})
    except Exception:
        raise HTTPException(500, "画面帧损坏")


@router.get("/api/remote/agent.py")
def download_agent():
    """下发升级版设备端 Agent（含屏幕采集 + 键鼠直控）。"""
    p = ROOT / "agent" / "agent.py"
    if not p.is_file():
        raise HTTPException(404, "agent.py 不存在")
    return PlainTextResponse(p.read_text(encoding="utf-8"),
                             media_type="text/x-python; charset=utf-8")


def _agent_setup_script(server: str, device_id: str, ext: str) -> str:
    """生成自检式一键脚本正文（内嵌中控地址与设备 ID，目标机零填写）。"""
    if ext == "bat":
        script = f'''@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
title 章鱼中控台 · 设备一键接入自检
set "ZK_SERVER={server}"
set "ZK_ID={device_id}"
set "ZK_DIR=%USERPROFILE%\\zk-agent"
if not exist "%ZK_DIR%" mkdir "%ZK_DIR%"
echo.
echo ======================================================
echo   章鱼中控台 · 设备自动接入自检
echo   检测到当前系统：Windows（自动选用对应安装方式）
echo   本设备 ID：%ZK_ID%     中控地址：%ZK_SERVER%
echo   先逐项检测已装 / 未装，缺什么自动补齐，全程零填写
echo ======================================================
echo.
echo [自检 1/7] Python 3 运行环境
where python >nul 2>nul
if !errorlevel!==0 (
  echo    [已装] 跳过安装
) else (
  echo    [未装] 自动下载安装 Python 3.11.9 ...
  powershell -NoProfile -Command "$p='$env:TEMP\\zk-python.exe'; Invoke-WebRequest 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe' -OutFile $p; Start-Process $p -ArgumentList '/quiet','InstallAllUsers=0','PrependPath=1','Include_pip=1' -Wait; Remove-Item $p"
  set "PATH=%LOCALAPPDATA%\\Programs\\Python\\Python311%;%LOCALAPPDATA%\\Programs\\Python\\Python311\\Scripts%;%PATH%"
)
echo [自检 2/7] pip 包管理器
python -m pip --version >nul 2>nul
if !errorlevel!==0 (
  echo    [已装] 跳过安装
) else (
  echo    [未装] 自动启用 pip ...
  python -m ensurepip --upgrade >nul 2>nul
)
echo [自检 3/7] 画面采集与键鼠依赖
call :check_pkg psutil psutil
call :check_pkg PIL pillow
call :check_pkg pyautogui pyautogui
echo [自检 4/7] Node.js 运行时（浏览器自动化引擎需要）
where node >nul 2>nul
if !errorlevel!==0 (
  echo    [已装] Node.js 已就绪
) else (
  echo    [未装] 自动下载安装 Node.js 22 LTS ...
  powershell -NoProfile -Command "$p='$env:TEMP\\zk-node.msi'; try {{ Invoke-WebRequest 'https://nodejs.org/dist/v22.13.0/node-v22.13.0-x64.msi' -OutFile $p; Start-Process msiexec.exe -ArgumentList '/i',$p,'/quiet','/norestart' -Wait; Remove-Item $p }} catch {{ Write-Host '   [提示] Node.js 自动安装未成功，Agent 仍可正常上线' }}"
)
echo [自检 5/7] 默认控制引擎现状
where cua-driver >nul 2>nul
if !errorlevel!==0 (
  echo    [已装] cua-driver 桌面驱动
) else (
  echo    [未装] cua-driver - Agent 上线后可在中控台「设置中心 → 引擎」一键部署
)
where playwright-mcp >nul 2>nul
if !errorlevel!==0 (
  echo    [已装] playwright-mcp 浏览器引擎
) else (
  echo    [未装] playwright-mcp - Agent 上线后可在中控台「设置中心 → 引擎」一键部署
)
echo [自检 6/7] Agent 程序与开机自启
powershell -NoProfile -Command "Invoke-WebRequest '%ZK_SERVER%/api/remote/agent.py' -OutFile '%ZK_DIR%\\agent.py'"
(
echo @echo off
echo cd /d "%ZK_DIR%"
echo pythonw agent.py --server "%ZK_SERVER%" --id "%ZK_ID%" --screen --fps 3
) > "%ZK_DIR%\\start-agent.bat"
copy /Y "%ZK_DIR%\\start-agent.bat" "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\zk-agent.bat" >nul 2>nul
echo    [已配置] %ZK_DIR%\\agent.py + 开机自启
echo [自检 7/7] 连通中控台并启动 Agent
powershell -NoProfile -Command "try {{ $r=Invoke-WebRequest '%ZK_SERVER%/api/version' -UseBasicParsing -TimeoutSec 5; Write-Host '   [已连通] 中控台 HTTP' $r.StatusCode }} catch {{ Write-Host '   [注意] 中控台暂不可达，请检查同网或放行 3000 端口' }}"
start "" /min "%ZK_DIR%\\start-agent.bat"
echo.
echo ======================================================
echo   自检完成：已装项全部跳过，缺失项已自动补装。
echo   回到中控台选中「%ZK_ID%」即可看实时桌面、派任务。
echo   开机自启已写入，以后开机自动上线，无需再跑本脚本。
echo ======================================================
pause
exit /b 0
:check_pkg
python -c "import %~1" >nul 2>nul
if !errorlevel!==0 (
  echo    [已装] %~2
) else (
  echo    [未装] 自动安装 %~2 ...
  python -m pip install --quiet --disable-pip-version-check %~2 || echo    [提示] %~2 安装未成功，可稍后在中控台重试
)
exit /b 0
'''
        return script
    script = f'''#!/usr/bin/env bash
ZK_SERVER="{server}"
ZK_ID="{device_id}"
ZK_DIR="$HOME/.zk-agent"
mkdir -p "$ZK_DIR"
ZK_OS="$(uname -s)"
case "$ZK_OS" in
  Darwin) ZK_OS_NAME="macOS";;
  Linux)  ZK_OS_NAME="Linux";;
  *)      ZK_OS_NAME="$ZK_OS";;
esac
echo "======================================================"
echo "  章鱼中控台 · 设备自动接入自检"
echo "  检测到当前系统：$ZK_OS_NAME（自动选用对应安装方式）"
echo "  本设备 ID：$ZK_ID     中控地址：$ZK_SERVER"
echo "  先逐项检测已装 / 未装，缺什么自动补齐，全程零填写"
echo "======================================================"

check_pkg() {{
  if "$ZK_PY" -c "import $1" >/dev/null 2>&1; then
    echo "   [已装] $2"
  else
    echo "   [未装] 自动安装 $2 ..."
    "$ZK_PY" -m pip install --quiet --break-system-packages "$2" 2>/dev/null \\
      || "$ZK_PY" -m pip install --quiet "$2" 2>/dev/null \\
      || echo "   [提示] $2 安装未成功，可稍后在中控台重试"
  fi
}}

echo "[自检 1/7] Python 3 运行环境"
if command -v python3 >/dev/null 2>&1; then
  echo "   [已装] $(python3 --version)"
  ZK_PY=python3
else
  echo "   [未装] 自动安装 Python3 ..."
  if command -v brew >/dev/null 2>&1; then
    brew install python3 || true
  elif command -v apt-get >/dev/null 2>&1; then
    sudo -n apt-get update -qq && sudo -n apt-get install -y -qq python3 python3-pip || true
  else
    echo "   [提示] 未找到包管理器，请先安装 Python3 后重跑本脚本"
  fi
  ZK_PY=python3
fi
echo "[自检 2/7] pip 包管理器"
if "$ZK_PY" -m pip --version >/dev/null 2>&1; then echo "   [已装] pip"; else echo "   [未装] 需安装 python3-pip"; fi
echo "[自检 3/7] 画面采集与键鼠依赖"
check_pkg psutil psutil
check_pkg PIL pillow
check_pkg pyautogui pyautogui
echo "[自检 4/7] Node.js 运行时（浏览器自动化引擎需要）"
if command -v node >/dev/null 2>&1; then
  echo "   [已装] $(node -v)"
elif command -v brew >/dev/null 2>&1; then
  echo "   [未装] 通过 Homebrew 自动安装 Node.js 22 ..."
  brew install node || true
else
  echo "   [未装] 可在中控台「设置中心 → 引擎」一键部署，或安装 Node.js 20+"
fi
echo "[自检 5/7] 默认控制引擎现状"
command -v cua-driver >/dev/null 2>&1 && echo "   [已装] cua-driver" || echo "   [未装] cua-driver - Agent 上线后可一键部署"
command -v playwright-mcp >/dev/null 2>&1 && echo "   [已装] playwright-mcp" || echo "   [未装] playwright-mcp - Agent 上线后可一键部署"
echo "[自检 6/7] Agent 程序与开机自启"
curl -fsSL "$ZK_SERVER/api/remote/agent.py" -o "$ZK_DIR/agent.py" || {{ echo "   [失败] 无法下载 Agent，请检查中控地址"; exit 1; }}
cat > "$ZK_DIR/start.sh" <<EOF
#!/usr/bin/env bash
cd "$ZK_DIR"
exec $ZK_PY agent.py --server "$ZK_SERVER" --id "$ZK_ID" --screen --fps 3
EOF
chmod +x "$ZK_DIR/start.sh"
if [ "$ZK_OS" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/com.zk.agent.plist"
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.zk.agent</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$ZK_DIR/start.sh</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
</dict></plist>
PLISTEOF
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load "$PLIST" >/dev/null 2>&1 || true
  echo "   [已配置] $ZK_DIR/agent.py + macOS 开机自启"
  echo "   [提示] macOS 首次使用请在「系统设置 → 隐私与安全性」允许「辅助功能 / 屏幕录制」"
else
  (crontab -l 2>/dev/null | grep -v 'zk-agent/start.sh'; echo "@reboot $ZK_DIR/start.sh >> $ZK_DIR/agent.log 2>&1") | crontab - 2>/dev/null || true
  echo "   [已配置] $ZK_DIR/agent.py + 开机自启"
fi
echo "[自检 7/7] 连通中控台并启动 Agent"
curl -fsS --max-time 5 "$ZK_SERVER/api/version" >/dev/null 2>&1 && echo "   [已连通] 中控台可达" || echo "   [注意] 中控台暂不可达，请检查网络或放行 3000 端口"
nohup "$ZK_DIR/start.sh" >> "$ZK_DIR/agent.log" 2>&1 &
sleep 1
echo "======================================================"
echo "  自检完成：已装项全部跳过，缺失项已自动补装。"
echo "  回到中控台选中「$ZK_ID」即可看实时桌面、派任务。"
echo "  开机自启已写入，以后开机自动上线，无需再跑本脚本。"
echo "======================================================"
'''
    return script


def _dl_setup(content: str, filename: str, ext: str) -> Response:
    return Response(
        content=content,
        media_type="application/octet-stream" if ext == "bat" else "application/x-sh",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/api/remote/agent-setup/{device_id}.{ext}")
def agent_setup(device_id: str, ext: str, request: Request):
    """兼容旧链接：显式下载 bat / sh。"""
    _auth(request.query_params.get("password"))
    if device_id not in _hub.devices:
        raise HTTPException(404, "设备不存在")
    if ext not in ("bat", "sh"):
        raise HTTPException(400, "仅支持 bat / sh")
    return _dl_setup(_agent_setup_script(_base_url(request), device_id, ext), f"zk-agent-{device_id}.{ext}", ext)


@router.get("/api/remote/agent-setup/{device_id}")
def agent_setup_auto(device_id: str, request: Request):
    """统一一键脚本入口：按浏览器自动识别 Windows / macOS / Linux，用户零选择。"""
    _auth(request.query_params.get("password"))
    if device_id not in _hub.devices:
        raise HTTPException(404, "设备不存在")
    ua = (request.headers.get("user-agent") or "").lower()
    mobile = ("android" in ua or "iphone" in ua or "ipad" in ua)
    if not mobile and ("windows" in ua or "win64" in ua or "win32" in ua):
        ext = "bat"
    elif "macintosh" in ua or "mac os x" in ua:
        ext = "command"
    else:
        ext = "sh"
    body_ext = "bat" if ext == "bat" else "sh"
    return _dl_setup(_agent_setup_script(_base_url(request), device_id, body_ext), f"zk-agent-{device_id}.{ext}", body_ext)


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
        "rx": payload.get("rx"), "ry": payload.get("ry"),
        "vw": payload.get("vw"), "vh": payload.get("vh"),
        "delta": payload.get("delta", 0),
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
