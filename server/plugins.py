"""MCP / Skills 注册表与一键分发编排（V0.04）。

设计：不重写任何安装器 —— 复用现成的两条通道：
  1. 中控机本机：直接给出 `dsh plugin add` / `pip install` 命令（Agent 执行）
  2. 所有设备：把安装命令作为 via=agent 任务下发，复用现有 Agent 任务通道

插件清单是"建议值"，用户可在 web/settings 里改成自己拿到的包地址。
"""
from __future__ import annotations

from typing import Any

# 内置推荐清单：安装命令用占位符，用户按实际包路径替换
BUILTIN: list[dict[str, Any]] = [
    {
        "key": "crossdesk",
        "name": "CrossDesk MCP（操作远端电脑）",
        "kind": "mcp",
        "desc": "让 AI 看屏、点击、打字、传文件；操作远端电脑桌面",
        "install": "dsh plugin --profile sdk add file:{path}",
        "hint": "下载 crossdesk-mcp-<平台>.tgz 后把 {path} 换成绝对路径",
    },
    {
        "key": "dsh-cua",
        "name": "DSH Computer Use（本机桌面）",
        "kind": "mcp",
        "desc": "让 AI 操作运行 DSH 的那台电脑，需系统权限",
        "install": "dsh plugin --profile sdk add file:{path}",
        "hint": "内置插件，通常在 DSH 面板开启；MCP 方式用 --profile cua-mcp",
    },
    {
        "key": "voice-webspeech",
        "name": "语音入口（浏览器语音识别）",
        "kind": "skill",
        "desc": "按住说话转文字；零服务端、零 Key，Chrome/Edge 中文可用",
        "install": "中控台已内置，无需安装 —— 任务栏点 🎤 即可用",
        "hint": "无需安装；Web Speech API 由浏览器提供",
    },
    {
        "key": "voice-funasr",
        "name": "本地语音识别 FunASR（可选）",
        "kind": "skill",
        "desc": "离线中文语音识别，需下载约 520MB 模型",
        "install": "pip install funasr",
        "hint": "对隐私要求高、需要离线时再装；普通用户用浏览器语音即可",
    },
]


def catalog(extra: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """返回插件清单（内置 + 用户自定义）。"""
    out = list(BUILTIN)
    if isinstance(extra, list):
        out.extend(p for p in extra if isinstance(p, dict) and p.get("key"))
    return out


def install_command(plugin: dict[str, Any], path: str = "") -> str:
    """生成安装命令：把 {path} 占位符替换成用户提供的路径。"""
    cmd = str(plugin.get("install", ""))
    if path:
        cmd = cmd.replace("{path}", path.strip())
    return cmd
