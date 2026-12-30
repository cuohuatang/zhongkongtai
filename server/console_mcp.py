"""章鱼中控台 MCP Server（方案 A 增量模块 · 源码优先、不重写）。

把中控台既有 FastAPI 路由以标准 MCP（Streamable HTTP / JSON-RPC 2.0）暴露给
DS-Bot 原生 Host 的 MCP 能力系统：
- 不复制、不重写任何业务逻辑：每个工具通过 ASGI 内部转发调用既有路由，鉴权沿用 check_auth。
- 遵循 DS-Bot 原生 ds-bot/src/host/tool-schema.js 的 plainToolSchema 规范（flat inputSchema，无 $ref/oneOf/const）。
- 严格白名单：仅预定义工具名与路径模板，禁止任意 URL / 路径穿越。
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response

from .config import ROOT


def _check_auth(password: str | None = None):
    """延迟导入避免与 server.main 循环依赖；鉴权语义完全复用既有 check_auth。"""
    from .main import check_auth
    return check_auth(password)

router = APIRouter()
PROTOCOL_VERSION = "2025-03-26"
SERVER_NAME = "zhongkongtai-console"
SERVER_VERSION = "0.1.10"
MAX_RESULT_CHARS = 16000
AUDIT_FILE = ROOT / "data" / "console_mcp_calls.jsonl"
SAFE_SEGMENT = re.compile(r"^[A-Za-z0-9_.:@-]+$")


def _s(desc: str, typ: str = "string", **extra) -> dict:
    return {"type": typ, "description": desc, **extra}


# 工具名 -> (HTTP 方法, 路径模板, 参数位置映射, 描述)
# 参数位置：path=路径占位符；query=查询参数；其余整包作为 JSON body。
TOOLS: dict[str, dict[str, Any]] = {
    "zk_version": {"m": "GET", "p": "/api/version", "desc": "读取章鱼中控台版本与在线更新状态"},
    "zk_get_state": {"m": "GET", "p": "/api/state", "desc": "读取中控台全局实时状态（设备、BOT、任务摘要）"},
    "zk_get_config": {"m": "GET", "p": "/api/config", "desc": "读取中控台基础配置与设备清单"},
    "zk_set_config": {"m": "POST", "p": "/api/config", "desc": "保存中控台基础配置（传 body 对象）", "body": True},
    "zk_get_ext": {"m": "GET", "p": "/api/console/ext", "desc": "读取设置总控台扩展配置（插件/技能/主题/权限/右栏等）"},
    "zk_set_ext": {"m": "POST", "p": "/api/console/ext", "desc": "保存设置总控台扩展配置（传 body 对象）", "body": True},
    "zk_backup_export": {"m": "GET", "p": "/api/console/backup", "desc": "导出中控台配置备份（不含密钥）"},
    "zk_qr": {"m": "GET", "p": "/api/qr", "desc": "获取手机遥控扫码连接信息"},

    "zk_add_device": {"m": "POST", "p": "/api/device/add", "desc": "登记新设备到中控台舰队（传 body 设备配置）", "body": True},
    "zk_device_power": {"m": "POST", "p": "/api/device/{device_id}/power/{action}", "desc": "对指定设备执行电源动作（重启/关机/唤醒）",
                        "props": {"device_id": _s("设备 ID"), "action": _s("电源动作：restart / shutdown / wake")},
                        "required": ["device_id", "action"]},
    "zk_computer_use_status": {"m": "GET", "p": "/api/computer-use/status", "desc": "读取电脑操作引擎状态"},
    "zk_computer_use_traces": {"m": "GET", "p": "/api/computer-use/traces", "desc": "读取电脑操作轨迹记录"},

    "zk_remote_methods": {"m": "GET", "p": "/api/remote/native/methods", "desc": "列出原生远控方式（CrossDesk / RustDesk / 实时桌面等）"},
    "zk_remote_native_list": {"m": "GET", "p": "/api/remote/native", "desc": "列出已配置的原生远控设备"},
    "zk_remote_screen": {"m": "GET", "p": "/api/remote/screen/{device_id}", "desc": "获取设备实时桌面画面信息",
                         "props": {"device_id": _s("设备 ID")}, "required": ["device_id"]},
    "zk_remote_frame": {"m": "GET", "p": "/api/remote/frame/{device_id}", "desc": "读取设备上报的最新真画面帧",
                        "props": {"device_id": _s("设备 ID")}, "required": ["device_id"]},
    "zk_remote_input": {"m": "POST", "p": "/api/remote/input", "desc": "向设备注入远控键鼠事件（传 body）", "body": True},
    "zk_remote_config": {"m": "POST", "p": "/api/remote/config/{device_id}", "desc": "配置设备远控参数（传 body）",
                         "props": {"device_id": _s("设备 ID")}, "required": ["device_id"], "body": True},

    "zk_list_plugins": {"m": "GET", "p": "/api/plugins", "desc": "列出插件市场与已安装插件"},
    "zk_plugin_targets": {"m": "GET", "p": "/api/plugins/targets", "desc": "列出可配置插件的设备与 BOT/Agent 目标"},
    "zk_plugin_validate": {"m": "POST", "p": "/api/plugins/validate", "desc": "校验插件来源、名称与安装命令（传 body）", "body": True},
    "zk_plugin_add": {"m": "POST", "p": "/api/plugins/market/add", "desc": "从包名 / GitHub / 本地路径添加插件（传 body）", "body": True},
    "zk_plugin_configure": {"m": "POST", "p": "/api/plugins/configure", "desc": "一键或选择设备与 Agent 配置插件（传 body）", "body": True},
    "zk_plugin_toggle": {"m": "POST", "p": "/api/plugins/{key}/toggle", "desc": "启用或停用指定插件",
                         "props": {"key": _s("插件 key")}, "required": ["key"], "body": True},
    "zk_skill_toggle": {"m": "POST", "p": "/api/skills/{key}/toggle", "desc": "启用或停用指定 Skill",
                        "props": {"key": _s("Skill key")}, "required": ["key"], "body": True},

    "zk_list_providers": {"m": "GET", "p": "/api/models/providers", "desc": "列出模型供应商与模型清单"},
    "zk_provider_discover": {"m": "POST", "p": "/api/models/providers/{key}/discover", "desc": "拉取指定供应商的在线模型列表（草稿探测，不落库）",
                             "props": {"key": _s("供应商 key")}, "required": ["key"], "body": True},
    "zk_provider_test": {"m": "POST", "p": "/api/models/providers/{key}/test", "desc": "测试指定供应商连通性与密钥（传 body）",
                         "props": {"key": _s("供应商 key")}, "required": ["key"], "body": True},
    "zk_model_test": {"m": "POST", "p": "/api/models/test", "desc": "用提示词实测模型回复与延迟（传 body）", "body": True},
    "zk_set_active_models": {"m": "POST", "p": "/api/models/active", "desc": "设置默认 / 备用 / 视觉模型（传 body）", "body": True},
    "zk_provider_rename": {"m": "POST", "p": "/api/models/providers/{key}/rename", "desc": "重命名模型供应商显示名",
                           "props": {"key": _s("供应商 key")}, "required": ["key"], "body": True},
    "zk_model_rename": {"m": "POST", "p": "/api/models/providers/{key}/rename-model", "desc": "重命名自定义模型显示名",
                        "props": {"key": _s("供应商 key")}, "required": ["key"], "body": True},

    "zk_list_bots": {"m": "GET", "p": "/api/bots", "desc": "列出 BOT 团队与群聊"},
    "zk_bot_summary": {"m": "GET", "p": "/api/bots/summary", "desc": "读取 BOT 团队运行摘要"},
    "zk_create_bot": {"m": "POST", "p": "/api/bots", "desc": "创建 BOT 或群聊（传 body）", "body": True},
    "zk_dispatch_bot": {"m": "POST", "p": "/api/bots/dispatch", "desc": "向指定 BOT / 群聊派发任务指令（传 body）", "body": True},
    "zk_list_bot_tasks": {"m": "GET", "p": "/api/bots/tasks", "desc": "列出 BOT 任务，可按 status 过滤",
                          "query": {"status": _s("任务状态过滤（空表示全部）")}},
    "zk_create_task": {"m": "POST", "p": "/api/task", "desc": "创建中控台设备任务（传 body）", "body": True},
    "zk_approve_task": {"m": "POST", "p": "/api/task/{task_id}/approve", "desc": "审批通过待确认任务",
                        "props": {"task_id": _s("任务 ID")}, "required": ["task_id"]},
    "zk_task_result": {"m": "POST", "p": "/api/task/{task_id}/result", "desc": "上报任务执行结果",
                       "props": {"task_id": _s("任务 ID")}, "required": ["task_id"], "body": True},

    "zk_list_cloud_links": {"m": "GET", "p": "/api/cloud/links", "desc": "列出云服务器 / 中继 / SSH 连接"},
    "zk_dsbot_status": {"m": "GET", "p": "/api/dsbot/status", "desc": "读取 DS-Bot 原生 Host 状态"},
    "zk_dsbot_hosts": {"m": "GET", "p": "/api/dsbot/hosts", "desc": "列出全部 DSH Host 角色池实例与健康状态"},

    # V0.1.9：章鱼小店后台内部能力（用户零配置，界面不露出）
    "zk_workspaces": {"m": "GET", "p": "/api/workspaces", "desc": "读取后台项目数据隔离状态（内部接口）"},
    "zk_workspace_activate": {"m": "POST", "p": "/api/workspaces/{project_id}/activate", "desc": "后台切换项目数据目录（内部接口）",
                              "props": {"project_id": _s("项目 ID（见 zk_workspaces）")}, "required": ["project_id"]},
    "zk_dispatch_host": {"m": "POST", "p": "/api/dsbot/dispatch", "desc": "把中文指令派发给章鱼小店伙计（店长总管 / 库管 / 班长 / 试菜间）并带回执",
                         "props": {"role": _s("目标伙计：店长总管 / 库管 / 班长 / 试菜间"), "instruction": _s("要交代的中文事项；新增设备会自动写入后台配置")},
                         "required": ["role", "instruction"], "body": True},
}


def tool_specs() -> list[dict[str, Any]]:
    out = []
    for name, cfg in TOOLS.items():
        props: dict[str, Any] = dict(cfg.get("props") or {})
        required = list(cfg.get("required") or [])
        if cfg.get("body"):
            props["body"] = _s("JSON 请求体（与中控台该接口字段一致）", "object")
        for k, spec in (cfg.get("query") or {}).items():
            props[k] = spec
        out.append({
            "name": name,
            "description": cfg["desc"],
            "inputSchema": {"type": "object", "properties": props, "required": required, "additionalProperties": False},
        })
    return out


def _rpc_ok(id_: Any, result: Any) -> dict:
    return {"jsonrpc": "2.0", "id": id_, "result": result}


def _rpc_err(id_: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": id_, "error": {"code": code, "message": message}}


def _tool_result(text: str, is_error: bool = False) -> dict:
    return {"content": [{"type": "text", "text": text[:MAX_RESULT_CHARS]}], "isError": is_error}


def _audit(tool: str, ok: bool, detail: str) -> None:
    try:
        AUDIT_FILE.parent.mkdir(parents=True, exist_ok=True)
        rec = {"ts": datetime.now(timezone.utc).isoformat(), "tool": tool, "ok": ok, "detail": detail[:400]}
        with AUDIT_FILE.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _auth_headers(request: Request) -> dict[str, str]:
    """只透传鉴权头给内部 ASGI 调用，沿用中控台既有三通道鉴权。"""
    out: dict[str, str] = {}
    for key in ("authorization", "x-api-key"):
        val = request.headers.get(key)
        if val:
            out[key] = val
    if request.headers.get("x-zk-token"):
        out["authorization"] = "Bearer " + request.headers["x-zk-token"].strip()
    return out


async def _call_console(request: Request, method: str, path: str, query: dict, body: Any) -> tuple[int, str]:
    headers = _auth_headers(request)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=request.app),
        base_url="http://zk-console.local", timeout=60.0,
    ) as client:
        resp = await client.request(method, path, params=query or None, json=body if body is not None else None, headers=headers)
    text = resp.text
    try:
        text = json.dumps(resp.json(), ensure_ascii=False, indent=2)
    except Exception:
        pass
    return resp.status_code, text


async def _call_tool(request: Request, name: str, args: dict[str, Any]) -> dict:
    cfg = TOOLS.get(name)
    if cfg is None:
        return _tool_result(f"未知中控台工具：{name}", True)
    args = args if isinstance(args, dict) else {}

    placeholders = set(re.findall(r"\{([a-zA-Z0-9_]+)\}", cfg["p"]))
    path_vals: dict[str, str] = {}
    for key in placeholders:
        val = args.get(key)
        if val is None or not SAFE_SEGMENT.match(str(val)):
            return _tool_result(f"参数 {key} 缺失或含非法字符", True)
        path_vals[key] = str(val)
    path = cfg["p"].format(**path_vals)

    query = {k: args[k] for k in (cfg.get("query") or {}) if k in args and args[k] is not None}
    reserved = set(placeholders) | set(query)
    body = args.get("body") if cfg.get("body") else None
    if cfg.get("body") and body is None:
        rest = {k: v for k, v in args.items() if k not in reserved}
        body = rest or {}

    try:
        status, text = await _call_console(request, cfg["m"], path, query, body)
    except Exception as e:
        _audit(name, False, str(e))
        return _tool_result(f"中控台调用异常：{e}", True)
    ok = 200 <= status < 300
    _audit(name, ok, f"HTTP {status}")
    return _tool_result(text if ok else f"中控台返回 HTTP {status}: {text[:4000]}", not ok)


@router.post("/api/console-mcp", dependencies=[Depends(_check_auth)])
async def console_mcp(request: Request):
    """标准 MCP Streamable HTTP 端点；供 DS-Bot 原生 streamable-http 能力直接挂载。"""
    try:
        msg = await request.json()
    except Exception:
        return _rpc_err(None, -32700, "Parse error")
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return _rpc_err(msg.get("id") if isinstance(msg, dict) else None, -32600, "Invalid Request")
    id_ = msg.get("id")
    method = msg["method"]
    params = msg.get("params") or {}

    if method.startswith("notifications/"):
        return Response(status_code=202)
    if method == "initialize":
        return _rpc_ok(id_, {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        })
    if method == "ping":
        return _rpc_ok(id_, {})
    if method == "tools/list":
        return _rpc_ok(id_, {"tools": tool_specs()})
    if method == "tools/call":
        return _rpc_ok(id_, await _call_tool(request, str(params.get("name") or ""), params.get("arguments") or {}))
    return _rpc_err(id_, -32601, f"Method not found: {method}")
