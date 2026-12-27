"""DSH（DeepSeek Harness）SDK 适配层 —— V0.02 真正对接。

官方编程式接口（deepseek-harness-sdk）：
    from deepseek_harness import DeepSeekHarness
    with DeepSeekHarness(dsh_home=..., cwd=..., provider=..., model=...) as h:
        result = h.run(prompt, session_id="...")
    print(result.final_response, result.finish_reason)

设计取舍：
1. SDK 的 run() 是同步阻塞的（等待 agent 整轮活动结束），必须在后台线程调用，
   否则会堵死 FastAPI 的事件循环，导致所有设备的 WebSocket 实时状态停摆。
2. SDK 未安装 / 未配 API key / 未启用时优雅降级：只让 via=dsh 任务失败，
   中控台的开关机、Agent 通道、监控全部照常工作。
3. DSH 的 Computer Use 默认操作"本机桌面"；操作远端电脑需 CrossDesk MCP 桥接，
   该能力由部署脚本配置，本模块通过 prompt 告知 agent 可用工具。

安全：API key 只从 .env 读取，不写进代码、不回显到前端。
"""
from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Any, Callable

log = logging.getLogger("dsh")

ENABLED_VALUES = {"1", "true", "yes", "on"}


def _enabled() -> bool:
    return os.environ.get("DSH_ENABLED", "false").strip().lower() in ENABLED_VALUES


def probe() -> dict[str, Any]:
    """真实探测 DSH 可用性，不抛异常。前端 /api/dsh/status 直接消费。"""
    sdk_installed = False
    sdk_error: str | None = None
    try:
        import deepseek_harness  # noqa: F401
        sdk_installed = True
    except Exception as exc:  # ImportError 或 wheel 原生运行时加载失败
        sdk_error = f"{type(exc).__name__}: {exc}"

    api_key_ok = bool(os.environ.get("DEEPSEEK_API_KEY", "").strip())
    enabled = _enabled()

    if not enabled:
        status, hint = "disabled", "在 .env 设置 DSH_ENABLED=true 启用"
    elif not sdk_installed:
        status, hint = "sdk_missing", "在中控机执行 scripts/setup_dsh.sh 安装 SDK"
    elif not api_key_ok:
        status, hint = "api_key_missing", "在 .env 设置 DEEPSEEK_API_KEY"
    else:
        status, hint = "ready", ""

    return {
        "base": "DSH (DeepSeek Harness)",
        "status": status,
        "hint": hint,
        "enabled": enabled,
        "sdk_installed": sdk_installed,
        "api_key_configured": api_key_ok,
        "model": os.environ.get("DSH_MODEL", "deepseek-v4-flash"),
        "remote_tool": "CrossDesk MCP",
        "sdk_error": sdk_error if not sdk_installed else None,
    }


class DSHRunner:
    """后台线程执行 DSH 任务；完成后通过回调把结果交回状态中心。"""

    def __init__(self, on_done: Callable[[str, bool, str], None]):
        self.on_done = on_done
        self._threads: dict[str, threading.Thread] = {}
        self._lock = threading.Lock()

    def is_running(self, task_id: str) -> bool:
        with self._lock:
            return task_id in self._threads

    def submit(self, task_id: str, prompt: str) -> bool:
        """提交任务。返回 True=已启动；False=DSH 未就绪或任务已在跑。"""
        info = probe()
        if info["status"] != "ready":
            self.on_done(task_id, False, f"DSH 未就绪（{info['status']}）：{info['hint']}")
            return False

        with self._lock:
            if task_id in self._threads:
                return False

        thread = threading.Thread(
            target=self._execute,
            args=(task_id, prompt),
            name=f"dsh-{task_id}",
            daemon=True,
        )
        with self._lock:
            self._threads[task_id] = thread
        thread.start()
        log.info("DSH 任务 %s 已提交后台线程", task_id)
        return True

    def _execute(self, task_id: str, prompt: str) -> None:
        try:
            from deepseek_harness import DeepSeekHarness

            dsh_home = os.environ.get("DSH_HOME") or str(Path.home() / ".dsh-zhongkongtai")
            workspace = os.environ.get("DSH_WORKSPACE") or str(Path.cwd())
            Path(dsh_home).mkdir(parents=True, exist_ok=True)
            Path(workspace).mkdir(parents=True, exist_ok=True)

            kwargs: dict[str, Any] = {
                "dsh_home": dsh_home,
                "cwd": workspace,
                "provider": os.environ.get("DSH_PROVIDER", "deepseek-official"),
                "model": os.environ.get("DSH_MODEL", "deepseek-v4-flash"),
            }
            base_url = os.environ.get("DEEPSEEK_BASE_URL", "").strip()
            if base_url:
                kwargs["base_url"] = base_url  # 兼容 OpenAI 兼容端点

            primary = str(kwargs["model"] or "").strip()
            fallback = os.environ.get("DSH_FALLBACK_MODEL", "").strip()
            candidates = [primary] + ([fallback] if fallback and fallback != primary else [])
            last_exc: Exception | None = None
            result = None
            for idx, model in enumerate(candidates):
                kwargs["model"] = model
                try:
                    with DeepSeekHarness(**kwargs) as harness:
                        result = harness.run(prompt, session_id=f"zk-{task_id}")
                    if idx:
                        log.info("DSH 任务 %s 已自动切换到备用模型：%s", task_id, model)
                    break
                except Exception as exc:
                    last_exc = exc
                    if idx + 1 < len(candidates):
                        log.warning("DSH 主模型 %s 失败，切换备用模型 %s：%s", model, candidates[idx + 1], exc)
                    else:
                        raise
            if result is None and last_exc is not None:
                raise last_exc

            final = (getattr(result, "final_response", "") or "").strip()
            reason = (getattr(result, "finish_reason", "") or "").strip()
            ok = reason in ("", "completed")
            output = final or f"finish_reason={reason or 'unknown'}"
            if reason and reason != "completed":
                output = f"[{reason}] {output}"
            self.on_done(task_id, ok, output[:2000])
            log.info("DSH 任务 %s 完成：%s", task_id, reason or "completed")
        except Exception as exc:
            log.exception("DSH 任务 %s 执行异常", task_id)
            self.on_done(task_id, False, f"DSH 执行异常：{type(exc).__name__}: {exc}"[:2000])
        finally:
            with self._lock:
                self._threads.pop(task_id, None)
