"""MCP / Skills 注册表与一键分发编排（V0.04）。

设计：不重写任何安装器 —— 复用现成的两条通道：
  1. 中控机本机：直接给出 `dsh plugin add` / `pip install` 命令（Agent 执行）
  2. 所有设备：把安装命令作为 via=agent 任务下发，复用现有 Agent 任务通道

插件清单是"建议值"，用户可在 web/settings 里改成自己拿到的包地址。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .config import ROOT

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
        "key": "rustdesk",
        "name": "RustDesk 远控·兜底备选",
        "kind": "tool",
        "desc": "开源远控兜底方案：CrossDesk 异常时的人工兜底通道，生态成熟",
        "install_os": {
            "windows": "powershell -NoProfile -Command \"[Net.ServicePointManager]::SecurityProtocol='Tls12'; $r=Invoke-RestMethod 'https://api.github.com/repos/rustdesk/rustdesk/releases/latest'; $a=$r.assets|Where-Object{$_.name -like 'rustdesk*-x86_64.exe'}|Select-Object -First 1; Invoke-WebRequest $a.browser_download_url -OutFile $env:TEMP\\rustdesk-setup.exe; Start-Process $env:TEMP\\rustdesk-setup.exe --silent-install -Wait; Remove-Item $env:TEMP\\rustdesk-setup.exe\"",
            "linux": "URL=$(curl -s https://api.github.com/repos/rustdesk/rustdesk/releases/latest | python3 -c \"import sys,json; a=json.load(sys.stdin).get('assets',[]); print(next((x['browser_download_url'] for x in a if x['name'].endswith('-x86_64.deb')), ''))\"); [ -n \"$URL\" ] && curl -fL \"$URL\" -o /tmp/rustdesk.deb && (dpkg -i /tmp/rustdesk.deb || apt-get install -f -y)",
            "ubuntu": "URL=$(curl -s https://api.github.com/repos/rustdesk/rustdesk/releases/latest | python3 -c \"import sys,json; a=json.load(sys.stdin).get('assets',[]); print(next((x['browser_download_url'] for x in a if x['name'].endswith('-x86_64.deb')), ''))\"); [ -n \"$URL\" ] && curl -fL \"$URL\" -o /tmp/rustdesk.deb && (dpkg -i /tmp/rustdesk.deb || apt-get install -f -y)",
        },
        "install": "echo 'Linux 请用 install_os 中对应发行版命令（deb/AppImage）'",
        "hint": "备选兜底：主力用 CrossDesk，本插件仅在需要人工接管/应急时安装；版本号以官方 latest 实际发布为准",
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
        "key": "opensky",
        "name": "OpenSky 驾驶员·备选（语音+看屏+自动操作）",
        "kind": "agent",
        "desc": "开源桌面驾驶员（MIT）：看屏、点击、输入，支持 OpenAI/Claude/Gemini/DeepSeek/本地 Ollama，内置 MCP 服务与审批日志",
        "install_os": {
            "windows": "powershell -NoProfile -Command \"[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest 'https://github.com/Abhishek764/opensky/releases/latest/download/OpenSkySetup.exe' -OutFile $env:TEMP\\opensky-setup.exe; Start-Process $env:TEMP\\opensky-setup.exe -Wait; Remove-Item $env:TEMP\\opensky-setup.exe\"",
            "linux": "git clone --depth 1 https://github.com/Abhishek764/opensky.git ~/.opensky-src && cd ~/.opensky-src && python3 -m venv .venv && .venv/bin/pip install -e . && echo 'OpenSky 已安装：~/.opensky-src/.venv/bin/opensky'",
            "ubuntu": "git clone --depth 1 https://github.com/Abhishek764/opensky.git ~/.opensky-src && cd ~/.opensky-src && python3 -m venv .venv && .venv/bin/pip install -e . && echo 'OpenSky 已安装：~/.opensky-src/.venv/bin/opensky'",
        },
        "install": "git clone --depth 1 https://github.com/Abhishek764/opensky.git ~/.opensky-src && cd ~/.opensky-src && python3 -m venv .venv && .venv/bin/pip install -e .",
        "hint": "自动按设备系统安装（Win=官方 Setup，Linux=源码装 CLI）；装完需在各设备配置模型 Key；Linux X11 下已完整测试",
    },
    {
        "key": "freefall",
        "name": "Freefall 驾驶员·主力（语音+看屏+自动操作）",
        "kind": "agent",
        "desc": "开源桌面驾驶员（MIT）：说话/文字指令 → 看屏幕 → 自动点击输入滚动；支持 DeepSeek/OpenAI/本地 Ollama，自带 MCP 服务",
        "install_os": {
            "windows": "powershell -NoProfile -Command \"[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest 'https://github.com/walidboulanouar/freefall/releases/latest/download/Freefall-windows-x64.msi' -OutFile $env:TEMP\\freefall.msi; Start-Process msiexec -ArgumentList '/i',$env:TEMP\\freefall.msi,'/qn' -Wait; Remove-Item $env:TEMP\\freefall.msi\"",
            "linux": "curl -fL https://github.com/walidboulanouar/freefall/releases/latest/download/Freefall-linux-x86_64.AppImage -o /usr/local/bin/freefall && chmod +x /usr/local/bin/freefall && echo 'freefall 已安装到 /usr/local/bin/freefall'",
            "ubuntu": "curl -fL https://github.com/walidboulanouar/freefall/releases/latest/download/Freefall-linux-x86_64.AppImage -o /usr/local/bin/freefall && chmod +x /usr/local/bin/freefall && echo 'freefall 已安装到 /usr/local/bin/freefall'",
        },
        "install": "curl -fL https://github.com/walidboulanouar/freefall/releases/latest/download/Freefall-linux-x86_64.AppImage -o /usr/local/bin/freefall && chmod +x /usr/local/bin/freefall",
        "hint": "自动按设备系统下对应安装包（Win=MSI 静默安装，Linux=AppImage）；装完需在各设备配置模型 Key（支持 DeepSeek），敏感操作默认先确认",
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


def _engine_plugins() -> list[dict[str, Any]]:
    """V0.1.2：方案 A 两款电脑操作引擎，版本锁单一事实来源 config/engine_versions.json。"""
    try:
        vers = json.loads((ROOT / "config" / "engine_versions.json").read_text(encoding="utf-8"))
    except Exception:
        return []
    offline = str(ROOT / "data" / "engine_packages")
    out: list[dict[str, Any]] = []
    for key, spec in vers.get("engines", {}).items():
        install_os = {
            k: str(v).replace("{package_dir}", offline)
            for k, v in (spec.get("install") or {}).items()
        }
        out.append({
            "key": key,
            "name": f"{spec.get('name', key)}（免费开源·版本锁定）",
            "kind": "mcp",
            "desc": f"{spec.get('license', '')} 本地运行，无账号无云按台费；锁定 {spec.get('pinned_version', '')}；"
                    + ("禁用 Cua Cloud / 云中继 / AGPL perception 扩展" if key == "cua_driver" else "Playwright 无障碍快照驱动"),
            "install_os": install_os,
            "install": install_os.get("linux", ""),
            "hint": "离线包优先；50 台批量下发由中控台统一调度，唯一持续费用为模型 API Key",
        })
    return out


def _bot_plugins() -> list[dict[str, Any]]:
    """V0.1.3：BOT 中枢两款引擎（调度员 dsh-bots + 群聊 DSH-Bot），版本锁 + MIT。"""
    try:
        vers = json.loads((ROOT / "config" / "bot_versions.json").read_text(encoding="utf-8"))
    except Exception:
        return []
    out: list[dict[str, Any]] = []
    for key in ("dsh-bots", "dsh-bot-group"):
        spec = vers.get(key)
        if not isinstance(spec, dict):
            continue
        out.append({
            "key": key,
            "name": ("BOT 调度员 dsh-bots（主BOT自动分派团队）" if key == "dsh-bots"
                     else "BOT 群聊 DSH-Bot（总管+Leader 群协作）") + "（免费开源·版本锁定）",
            "kind": "bot",
            "desc": f"{spec.get('license', 'MIT')} 本地运行无云依赖；锁定 {spec.get('pinned_version', '')}；"
                    + spec.get("role", ""),
            "install_os": {},
            "install": "",
            "hint": "已随中控台内置（third_party/），启用即在右栏 BOT 模式生效；唯一持续费用为模型 API Key",
        })
    return out


def _custom_plugins() -> list[dict[str, Any]]:
    """读取用户自定义清单 config/plugins.custom.yaml（V0.1.5：修复导入后不显示）。"""
    try:
        import yaml
        p = ROOT / "config" / "plugins.custom.yaml"
        if not p.exists():
            return []
        items = yaml.safe_load(p.read_text(encoding="utf-8")) or []
        return [i for i in items if isinstance(i, dict) and i.get("key")]
    except Exception:
        return []


def catalog(extra: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """返回插件清单（内置 + 引擎 + BOT + 用户自定义）。"""
    out = list(BUILTIN) + _engine_plugins() + _bot_plugins() + _custom_plugins()
    if isinstance(extra, list):
        out.extend(p for p in extra if isinstance(p, dict) and p.get("key"))
    return out


def install_command(plugin: dict[str, Any], path: str = "", os_name: str = "") -> str:
    """生成安装命令：替换 {path} 占位符；有按系统区分的命令时按 os_name 选择。"""
    os_map = plugin.get("install_os")
    if isinstance(os_map, dict) and os_name:
        os_key = str(os_name).strip().lower()
        # ubuntu/windows 直接命中；其余归为 linux / windows
        if os_key in os_map:
            cmd = str(os_map[os_key])
        elif "win" in os_key:
            cmd = str(os_map.get("windows", os_map.get("linux", "")))
        else:
            cmd = str(os_map.get("linux", os_map.get("windows", "")))
    else:
        cmd = str(plugin.get("install", ""))
    if path:
        cmd = cmd.replace("{path}", path.strip())
    return cmd
