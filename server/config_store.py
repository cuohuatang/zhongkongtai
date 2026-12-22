"""配置存储：设置界面 → .env / devices.yaml，脱敏回显。

原则：
- token / API key / 口令只在 .env，绝不写进 devices.yaml 或代码库
- 回显只说"已配置/未配置"，永不把明文送回前端
- 保存后立即 load_dotenv(override=True)，进程内无需重启即可生效
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml
from dotenv import load_dotenv

from .config import DEVICES_PATH, ENV_PATH, ROOT
from .models import DeviceConfig

EXAMPLE_PATH = ROOT / "config" / "devices.example.yaml"


def _read_env_file() -> dict[str, str]:
    out: dict[str, str] = {}
    if not ENV_PATH.exists():
        return out
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        out[k.strip()] = v.strip()
    return out


def _write_env_file(values: dict[str, str]) -> None:
    """只更新已知键，保留注释与其他内容；缺失的键追加。"""
    lines = ENV_PATH.read_text(encoding="utf-8").splitlines() if ENV_PATH.exists() else []
    seen: set[str] = set()
    out: list[str] = []
    for line in lines:
        s = line.strip()
        if s and not s.startswith("#") and "=" in s:
            key = s.split("=", 1)[0].strip()
            if key in values:
                out.append(f"{key}={values[key]}")
                seen.add(key)
                continue
        out.append(line)
    for key, value in values.items():
        if key not in seen:
            out.append(f"{key}={value}")
    ENV_PATH.write_text("\n".join(out).rstrip() + "\n", encoding="utf-8")
    load_dotenv(ENV_PATH, override=True)  # 让改动在进程内立即生效


def _configured(value: str | None) -> bool:
    if not value or not value.strip():
        return False
    return not value.startswith("在这里填") and value.strip() != "设一个强口令"


def read_config(devices: list[DeviceConfig]) -> dict[str, Any]:
    """给设置界面：只回显是否已配置，不回明文。"""
    env = _read_env_file()
    tokens = {}
    for d in devices:
        key = d.token_env or f"POWER_TOKEN_{d.id}"
        tokens[d.id] = {"env_key": key, "configured": _configured(env.get(key))}

    path = DEVICES_PATH if DEVICES_PATH.exists() else EXAMPLE_PATH
    with path.open("r", encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}

    return {
        "password_configured": _configured(env.get("CONSOLE_PASSWORD")),
        "power_tokens": tokens,
        "dsh": {
            "enabled": str(env.get("DSH_ENABLED", "false")).lower() in {"1", "true", "yes", "on"},
            "api_key_configured": _configured(env.get("DEEPSEEK_API_KEY")),
            "model": env.get("DSH_MODEL", "deepseek-v4-flash"),
            "base_url": env.get("DEEPSEEK_BASE_URL", ""),
        },
        "devices": [d.model_dump() for d in devices],
        "power_api": raw.get("power_api", {}) or {},
    }


def write_config(payload: dict[str, Any], devices: list[DeviceConfig]) -> dict[str, Any]:
    """保存设置。空字符串 = 不修改该密钥（避免误清空）。"""
    updates: dict[str, str] = {}

    if str(payload.get("password", "")).strip():
        updates["CONSOLE_PASSWORD"] = str(payload["password"]).strip()

    tokens = payload.get("power_tokens") or {}
    if isinstance(tokens, dict):
        for d in devices:
            key = d.token_env or f"POWER_TOKEN_{d.id}"
            val = str(tokens.get(d.id, "")).strip()
            if val:
                updates[key] = val

    dsh = payload.get("dsh") or {}
    if isinstance(dsh, dict):
        if "enabled" in dsh:
            updates["DSH_ENABLED"] = "true" if dsh["enabled"] else "false"
        if str(dsh.get("api_key", "")).strip():
            updates["DEEPSEEK_API_KEY"] = str(dsh["api_key"]).strip()
        if str(dsh.get("model", "")).strip():
            updates["DSH_MODEL"] = str(dsh["model"]).strip()
        if "base_url" in dsh:
            updates["DEEPSEEK_BASE_URL"] = str(dsh["base_url"]).strip()

    if updates:
        _write_env_file(updates)

    # 设备清单全量替换（设置界面提供完整列表时）
    new_devices_raw = payload.get("devices")
    if isinstance(new_devices_raw, list):
        path = DEVICES_PATH if DEVICES_PATH.exists() else EXAMPLE_PATH
        with path.open("r", encoding="utf-8") as f:
            raw = yaml.safe_load(f) or {}
        raw["devices"] = new_devices_raw
        path.write_text(
            "# 由中控台设置界面生成；token 仍放 .env，不在本文件写明文。\n"
            + yaml.safe_dump(raw, allow_unicode=True, sort_keys=False),
            encoding="utf-8",
        )

    return {"ok": True, "updated_keys": list(updates), "devices_saved": isinstance(new_devices_raw, list)}
