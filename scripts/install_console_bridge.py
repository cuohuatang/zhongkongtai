#!/usr/bin/env python3
"""安装原生 DS-Bot UI 插件 console-bridge 到各 DSH Host 的 <DSH_HOME>/ui-plugins/。

源码优先、不重写：仅把仓库内 plugins/console-bridge/ 原生插件文件复制到各角色
Host 的原生发现目录，不改动 DS-Bot 前端/后端任何源码，也不直接编辑
ui-plugin-consent.json（批准必须由用户在原生 Settings → Plugins 或中控台设置页
通过 /api/ui-plugins/consent 显式完成）。
"""
from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "plugins" / "console-bridge"
DEFAULT_HOMES = [
    ROOT / "data" / "dsbot-home",
    ROOT / "data" / "dsbot-hosts" / "ops",
    ROOT / "data" / "dsbot-hosts" / "team",
    ROOT / "data" / "dsbot-hosts" / "sandbox",
]


def main() -> int:
    if not (SRC / "manifest.json").is_file() or not (SRC / "index.js").is_file():
        print("插件源码缺失：", SRC, file=sys.stderr)
        return 1
    homes = [Path(p) for p in os.environ.get("ZK_DSBOT_HOMES", "").split(":") if p.strip()] or DEFAULT_HOMES
    for home in homes:
        dst = home / "ui-plugins" / "console-bridge"
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(SRC, dst)
        print("✓", dst)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
