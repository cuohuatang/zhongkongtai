"""配置加载：设备清单 YAML + .env 环境变量。支持无限扩展与热重载。"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml
from dotenv import load_dotenv

from .models import DeviceConfig

ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = ROOT / ".env"
DEVICES_PATH = ROOT / "config" / "devices.yaml"


def load_env() -> None:
    if ENV_PATH.exists():
        load_dotenv(ENV_PATH, override=False)


def load_devices_config() -> tuple[list[DeviceConfig], dict[str, Any]]:
    """读取 devices.yaml；不存在则回退到 example，保证开箱即跑。"""
    path = DEVICES_PATH if DEVICES_PATH.exists() else ROOT / "config" / "devices.example.yaml"
    with path.open("r", encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}

    devices = [DeviceConfig(**d) for d in raw.get("devices", [])]
    power_api = raw.get("power_api", {}) or {}
    return devices, power_api


def resolve_token(token_env: str) -> str | None:
    """从环境变量取开机卡 token，避免明文进配置文件。"""
    if not token_env:
        return None
    return os.environ.get(token_env)
