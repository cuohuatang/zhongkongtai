"""统一电脑操作引擎层（方案 A：Cua Driver + Playwright MCP，50 台免费规模化基线）。

设计原则：
  1. 不替换 DSH 底座、不替换 CrossDesk MCP / RustDesk 远控层；只做每台设备内的 GUI 执行引擎。
  2. 只用 MIT / Apache-2.0 本地开源运行时；禁止 Cua Cloud、账号登录、cua.ai 云中继、AGPL perception 扩展。
  3. 版本锁定 + 离线包优先，禁止 @latest；唯一持续费用是用户自有模型 API Key。
  4. 每设备互斥 + 全局并发上限 + 超时熔断 + SQLite 轨迹审计，支撑 50 台并行。
  5. 引擎未安装时明确报「未就绪」并给出一键部署入口，绝不伪造执行成功。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from .config import ROOT
from . import fleet_state
from .fleet_state import fleet, get_config, load_versions

ENGINE_KEYS = ("cua_driver", "playwright_mcp")
BROWSER_HINTS = (
    "网页", "浏览器", "网站", "网址", "http://", "https://", "登录", "填表", "表单",
    "下单", "购物车", "搜索结果", "爬虫", "抓取", "post", "get ", "web", "browser",
)
DESKTOP_HINTS = (
    "桌面", "应用", "软件", "word", "excel", "ppt", "微信", "qq", "设置",
    "文件管理器", "文件夹", "系统", "播放器", "截图", "点击", "键盘", "窗口",
)

URL_RE = re.compile(r"https?://[^\s\"'<>]+", re.I)


# ---------- 引擎注册表 ----------
def specs() -> dict[str, dict[str, Any]]:
    return load_versions().get("engines", {})


def launch_command(engine: str) -> list[str] | None:
    """返回本机启动 stdio MCP 的命令；不依赖任何云服务。"""
    if engine == "cua_driver":
        exe = shutil.which("cua-driver")
        if exe:
            mode = str(get_config().get("permission_mode") or "bounded")
            cmd = [exe, "mcp"]
            if mode == "bounded":
                cmd.append("--text-only")  # 纯文本模式：不向模型传截图，节省模型 API Key 费用
            return cmd
        local = Path.home() / ".local" / "bin" / "cua-driver"
        if local.exists():
            return [str(local), "mcp"]
        return None
    if engine == "playwright_mcp":
        exe = shutil.which("playwright-mcp")
        if exe:
            return [exe]
        local = ROOT / "third_party" / "playwright-mcp" / "node_modules" / ".bin" / "playwright-mcp"
        if local.exists():
            return ["node", str(local)]
        return None
    return None


def probe_engine(engine: str) -> dict[str, Any]:
    spec = specs().get(engine, {})
    cmd = launch_command(engine)
    ok = cmd is not None
    detail = " ".join(cmd) if ok else "未安装或不在 PATH"
    if engine == "playwright_mcp":
        node_ok = shutil.which("node") is not None
        if not node_ok:
            detail = "缺少 Node.js 20+（本地运行时依赖）"
            ok = False
    return {
        "engine": engine,
        "name": spec.get("name", engine),
        "license": spec.get("license", ""),
        "pinned_version": fleet.pins().get(engine) or spec.get("pinned_version", ""),
        "source_commit": spec.get("source_commit", ""),
        "ready": ok,
        "detail": detail,
        "forbidden": spec.get("forbidden", []),
    }


# ---------- 能力路由 ----------
def choose_engine(command: str, explicit: str | None = None) -> str:
    if explicit and explicit in ENGINE_KEYS:
        return explicit
    cfg = get_config()
    if not cfg.get("auto_route", True):
        return cfg.get("default_engine", "cua_driver")
    text = (command or "").lower()
    browser_score = sum(2 for k in BROWSER_HINTS if k in text) + (3 if URL_RE.search(text) else 0)
    desktop_score = sum(2 for k in DESKTOP_HINTS if k in text)
    if browser_score > desktop_score:
        return "playwright_mcp"
    return "cua_driver"


# ---------- 并发与互斥（50 台基线）----------
class EngineGuard:
    def __init__(self):
        self._global: threading.BoundedSemaphore | None = None
        self._locks: dict[str, threading.Lock] = {}
        self._active = 0
        self._lock = threading.Lock()

    def _sem(self) -> threading.BoundedSemaphore:
        with self._lock:
            cap = int(get_config().get("max_concurrent") or 8)
            if self._global is None or self._global._initial_value != cap:
                self._global = threading.BoundedSemaphore(cap)
            return self._global

    def _device_lock(self, device_id: str) -> threading.Lock:
        with self._lock:
            return self._locks.setdefault(device_id, threading.Lock())

    def acquire(self, device_id: str, timeout: float) -> tuple[threading.Lock, bool]:
        sem = self._sem()
        if not sem.acquire(timeout=timeout):
            raise TimeoutError(f"全局并发已达上限（{int(get_config().get('max_concurrent'))}），任务排队超时")
        dl = self._device_lock(device_id)
        if not dl.acquire(timeout=max(1.0, timeout)):
            sem.release()
            raise TimeoutError(f"设备 {device_id} 上已有操作任务在执行，互斥等待超时")
        with self._lock:
            self._active += 1
        return dl, True

    def release(self, device_id: str, dl: threading.Lock) -> None:
        dl.release()
        self._sem().release()
        with self._lock:
            self._active = max(0, self._active - 1)

    def stats(self) -> dict[str, Any]:
        return {
            "active": self._active,
            "max_concurrent": int(get_config().get("max_concurrent") or 8),
            "devices_locked": sum(1 for lock in self._locks.values() if lock.locked()),
        }


guard = EngineGuard()


# ---------- 通用 MCP stdio 客户端（JSON-RPC 2.0）----------
class McpStdioClient:
    """按官方 stdio MCP 协议与引擎子进程通信；超时强杀，不泄漏进程。"""

    def __init__(self, cmd: list[str], timeout: float = 30.0):
        self.cmd = cmd
        self.timeout = timeout
        self.proc: subprocess.Popen | None = None
        self.tools: list[dict[str, Any]] = []
        self._id = 0

    def start(self) -> None:
        env = os.environ.copy()
        env["CUA_DRIVER_PERMISSION_MODE"] = str(get_config().get("permission_mode") or "bounded")
        self.proc = subprocess.Popen(
            self.cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8", errors="replace", bufsize=1, env=env,
        )
        self._request("initialize", {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "zhongkongtai", "version": "0.1.2"},
        })
        try:
            self._notify("notifications/initialized", {})
            resp = self._request("tools/list", {})
            self.tools = list((resp.get("result") or {}).get("tools") or [])
        except Exception:
            self.tools = []

    def _write(self, obj: dict[str, Any]) -> None:
        assert self.proc and self.proc.stdin
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def _read(self) -> dict[str, Any]:
        assert self.proc and self.proc.stdout
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("MCP 进程已退出")
        return json.loads(line)

    def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._id += 1
        rid = self._id
        self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        deadline = time.time() + self.timeout
        while time.time() < deadline:
            msg = self._read()
            if msg.get("id") == rid:
                if "error" in msg:
                    raise RuntimeError(str(msg["error"]))
                return msg
        raise TimeoutError(f"MCP {method} 超时")

    def _notify(self, method: str, params: dict[str, Any]) -> None:
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return self._request("tools/call", {"name": name, "arguments": arguments})

    def close(self) -> None:
        if self.proc:
            try:
                if self.proc.stdin:
                    self.proc.stdin.close()
            except Exception:
                pass
            try:
                self.proc.terminate()
                self.proc.wait(timeout=2)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *_exc):
        self.close()


# ---------- 意图 → 工具调用计划 ----------
def plan_from_command(engine: str, command: str) -> list[dict[str, Any]]:
    """零配置规划：支持 DSH 直接下发 tool_calls JSON，或由自然语言生成基础工具序列。"""
    raw = (command or "").strip()
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
            calls = obj.get("tool_calls") if isinstance(obj, dict) else None
            if isinstance(calls, list) and calls:
                return [c for c in calls if isinstance(c, dict) and c.get("tool")]
        except Exception:
            pass

    urls = URL_RE.findall(raw)
    if engine == "playwright_mcp":
        steps: list[dict[str, Any]] = []
        if urls:
            steps.append({"tool": "browser_navigate", "arguments": {"url": urls[0]}})
        steps.append({"tool": "browser_snapshot", "arguments": {}})
        return steps

    # Cua Driver 默认 MCP 工具为 apps / browser / computer
    steps = []
    if urls:
        steps.append({"tool": "browser", "arguments": {"action": "open", "url": urls[0]}})
    steps.append({"tool": "computer", "arguments": {"action": "observe", "instruction": raw[:500]}})
    return steps


def _resolve_tool(client: McpStdioClient, wanted: str) -> str | None:
    names = [str(t.get("name", "")) for t in client.tools]
    if wanted in names:
        return wanted
    aliases = {
        "browser_navigate": ("browser_navigate", "navigate", "browser"),
        "browser_snapshot": ("browser_snapshot", "snapshot", "browser", "computer"),
        "browser_click": ("browser_click", "click", "computer"),
        "browser_type": ("browser_type", "type", "computer"),
        "computer": ("computer", "get_desktop_state", "get_window_state"),
        "apps": ("apps", "list_apps"),
        "browser": ("browser", "browser_navigate"),
    }
    for candidate in aliases.get(wanted, ()):  # 按优先级找实际存在的工具
        if candidate in names:
            return candidate
    # 兼容前缀匹配
    for n in names:
        if wanted.replace("browser_", "") in n:
            return n
    return None


def execute(device_id: str, task_id: str, command: str,
            engine: str | None = None,
            client_factory: Callable[[list[str], float], Any] | None = None) -> dict[str, Any]:
    """执行一条 computer_use 任务，返回结构化结果并写轨迹。"""
    cfg = get_config()
    if not cfg.get("enabled", True):
        fleet.add_trace(device_id, task_id, engine or "auto", False, [], "电脑操作引擎未启用")
        return {"ok": False, "engine": engine or "auto", "error": "电脑操作引擎未启用"}
    chosen = choose_engine(command, engine)
    cmd = launch_command(chosen)
    if not cmd:
        detail = f"引擎 {chosen} 尚未安装，请在设置中心一键部署（无云依赖、免费开源）"
        fleet.add_trace(device_id, task_id, chosen, False, [], detail)
        return {
            "ok": False, "engine": chosen, "error": detail,
            "install_hint": specs().get(chosen, {}).get("name", chosen),
        }

    timeout = float(cfg.get("task_timeout") or 120)
    dl = None
    steps_out: list[dict[str, Any]] = []
    try:
        dl, _ = guard.acquire(device_id, timeout=min(timeout, 15))
        factory = client_factory or McpStdioClient
        with factory(cmd, min(timeout, 30)) as client:
            for step in plan_from_command(chosen, command):
                wanted = str(step.get("tool") or "")
                name = _resolve_tool(client, wanted) if isinstance(client, McpStdioClient) else wanted
                args = dict(step.get("arguments") or {})
                t0 = time.time()
                try:
                    resp = client.call(name, args) if name else {"error": f"工具 {wanted} 不可用"}
                    ok = not (isinstance(resp, dict) and ("error" in resp or resp.get("isError")))
                    detail = str(resp)[:1200]
                except Exception as exc:
                    ok, detail = False, f"{type(exc).__name__}: {exc}"
                steps_out.append({
                    "tool": name or wanted, "arguments": args, "ok": ok,
                    "ms": int((time.time() - t0) * 1000), "detail": detail,
                })
                if not ok:
                    break
        ok = bool(steps_out) and all(s["ok"] for s in steps_out)
        result = "；".join(f"{s['tool']}:{'OK' if s['ok'] else s['detail'][:160]}" for s in steps_out)
        fleet.add_trace(device_id, task_id, chosen, ok, steps_out, result)
        return {"ok": ok, "engine": chosen, "steps": steps_out, "result": result}
    except TimeoutError as exc:
        fleet.add_trace(device_id, task_id, chosen, False, steps_out, str(exc))
        return {"ok": False, "engine": chosen, "steps": steps_out, "error": str(exc)}
    except Exception as exc:
        detail = f"{type(exc).__name__}: {exc}"
        fleet.add_trace(device_id, task_id, chosen, False, steps_out, detail)
        return {"ok": False, "engine": chosen, "steps": steps_out, "error": detail}
    finally:
        if dl is not None:
            guard.release(device_id, dl)


def status() -> dict[str, Any]:
    return {
        "config": get_config(),
        "engines": [probe_engine(k) for k in ENGINE_KEYS],
        "guard": guard.stats(),
        "fleet": fleet.summary(),
        "device_engines": fleet.device_engines(),
    }
