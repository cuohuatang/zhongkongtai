"""50 台规模共享状态（零费用本地 SQLite + 进程内热数据）。

解决单机内存假设：
  - 任务轨迹与设备引擎清单持久化到 data/fleet.db（WAL 模式，多进程/多 worker 安全）
  - 观看者计数决定“按需推屏”：没有人看某台设备时，Agent 停止高频上报屏幕帧
  - 引擎版本锁统一来自 config/engine_versions.json，允许后台记录覆盖
所有依赖均为 Python 标准库，不引入任何付费服务。
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from .config import ROOT

DB_PATH = ROOT / "data" / "fleet.db"
CONFIG_PATH = ROOT / "data" / "computer_use.json"
VERSIONS_PATH = ROOT / "config" / "engine_versions.json"

DEFAULT_CONFIG: dict[str, Any] = {
    "enabled": True,
    "auto_route": True,
    "default_engine": "cua_driver",
    "max_concurrent": 8,          # 全局并发上限；50 台时可按机器性能调高
    "task_timeout": 120,          # 单任务超时熔断（秒）
    "screen_on_demand": True,     # 按需推屏：仅有人观看时才 3fps 上报
    "idle_fps": 0.2,              # 无人观看时的保底帧率
    "viewed_fps": 3.0,            # 有人观看时的帧率
    "heartbeat_interval": 8,      # 心跳降频（秒）；真画面活跃时为 1s
    "permission_mode": "bounded", # Cua 权限基线，禁止 unrestricted
    "offline_first": True,        # 版本锁 + 离线包优先
    "allow_cua_cloud": False,     # 永久禁用付费云生态
    "allow_perception": False,    # 永久禁用 AGPL 扩展
}


def load_versions() -> dict[str, Any]:
    try:
        return json.loads(VERSIONS_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {"engines": {}}


def get_config() -> dict[str, Any]:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except Exception:
            pass
    # 免费与合规硬约束：这三项不允许通过配置放开
    cfg["allow_cua_cloud"] = False
    cfg["allow_perception"] = False
    cfg["offline_first"] = True
    cfg["max_concurrent"] = max(1, min(int(cfg.get("max_concurrent") or 8), 50))
    cfg["task_timeout"] = max(10, min(int(cfg.get("task_timeout") or 120), 1800))
    return cfg


def save_config(patch: dict[str, Any]) -> dict[str, Any]:
    cfg = get_config()
    allowed = set(DEFAULT_CONFIG) - {"allow_cua_cloud", "allow_perception", "offline_first"}
    for k, v in patch.items():
        if k in allowed:
            cfg[k] = v
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    return get_config()


class FleetState:
    """线程安全的共享状态；SQLite 落盘保证 50 台规模下重启不丢轨迹。"""

    def __init__(self, db_path: Path = DB_PATH):
        self.db_path = db_path
        self._lock = threading.RLock()
        self._viewers: dict[str, int] = {}
        self._conn: sqlite3.Connection | None = None
        self._init_db()

    def _db(self) -> sqlite3.Connection:
        if self._conn is None:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), timeout=10, check_same_thread=False)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=5000")
            self._conn = conn
        return self._conn

    def _init_db(self) -> None:
        with self._lock:
            db = self._db()
            db.executescript("""
                CREATE TABLE IF NOT EXISTS engine_traces (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL,
                    task_id TEXT NOT NULL,
                    engine TEXT NOT NULL,
                    ok INTEGER NOT NULL,
                    steps_json TEXT NOT NULL,
                    result TEXT NOT NULL,
                    ts REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_trace_device ON engine_traces(device_id, ts);
                CREATE TABLE IF NOT EXISTS device_engines (
                    device_id TEXT PRIMARY KEY,
                    engines_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS engine_pins (
                    engine_key TEXT PRIMARY KEY,
                    pinned_version TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
            """)
            db.commit()
            # 版本锁以官方 config/engine_versions.json 为准
            for key, spec in load_versions().get("engines", {}).items():
                pin = str(spec.get("pinned_version") or "")
                if pin:
                    db.execute(
                        "INSERT OR IGNORE INTO engine_pins(engine_key,pinned_version,updated_at) VALUES(?,?,?)",
                        (key, pin, time.time()),
                    )
            db.commit()

    # ---------- 按需推屏 ----------
    def add_viewer(self, device_id: str) -> int:
        with self._lock:
            n = self._viewers.get(device_id, 0) + 1
            self._viewers[device_id] = n
            return n

    def remove_viewer(self, device_id: str) -> int:
        with self._lock:
            n = max(0, self._viewers.get(device_id, 0) - 1)
            if n:
                self._viewers[device_id] = n
            else:
                self._viewers.pop(device_id, None)
            return n

    def viewers(self, device_id: str) -> int:
        with self._lock:
            return self._viewers.get(device_id, 0)

    def screen_policy(self, device_id: str) -> dict[str, Any]:
        cfg = get_config()
        watched = self.viewers(device_id)
        on_demand = bool(cfg.get("screen_on_demand", True))
        push = (not on_demand) or watched > 0
        return {
            "push": push,
            "viewers": watched,
            "fps": float(cfg["viewed_fps"] if push else cfg["idle_fps"]),
            "heartbeat_interval": float(cfg["heartbeat_interval"] if not push else 1),
        }

    # ---------- 轨迹与设备引擎清单 ----------
    def add_trace(self, device_id: str, task_id: str, engine: str, ok: bool,
                  steps: list[dict[str, Any]], result: str) -> int:
        with self._lock:
            cur = self._db().execute(
                "INSERT INTO engine_traces(device_id,task_id,engine,ok,steps_json,result,ts) VALUES(?,?,?,?,?,?,?)",
                (device_id, task_id, engine, 1 if ok else 0,
                 json.dumps(steps, ensure_ascii=False)[:200000], str(result)[:8000], time.time()),
            )
            self._db().commit()
            return int(cur.lastrowid or 0)

    def traces(self, device_id: str = "", limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            db = self._db()
            if device_id:
                rows = db.execute(
                    "SELECT * FROM engine_traces WHERE device_id=? ORDER BY id DESC LIMIT ?",
                    (device_id, max(1, min(limit, 200))),
                ).fetchall()
            else:
                rows = db.execute(
                    "SELECT * FROM engine_traces ORDER BY id DESC LIMIT ?",
                    (max(1, min(limit, 200)),),
                ).fetchall()
            return [{
                "id": r[0], "device_id": r[1], "task_id": r[2], "engine": r[3],
                "ok": bool(r[4]), "steps": json.loads(r[5] or "[]"), "result": r[6], "ts": r[7],
            } for r in rows]

    def report_engines(self, device_id: str, engines: list[str], version: str = "") -> None:
        with self._lock:
            self._db().execute(
                "INSERT INTO device_engines(device_id,engines_json,updated_at) VALUES(?,?,?) "
                "ON CONFLICT(device_id) DO UPDATE SET engines_json=excluded.engines_json,updated_at=excluded.updated_at",
                (device_id, json.dumps(engines, ensure_ascii=False), time.time()),
            )
            self._db().commit()

    def device_engines(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            rows = self._db().execute("SELECT * FROM device_engines").fetchall()
            return {r[0]: {"engines": json.loads(r[1] or "[]"), "updated_at": r[2]} for r in rows}

    def pins(self) -> dict[str, str]:
        with self._lock:
            rows = self._db().execute("SELECT engine_key,pinned_version FROM engine_pins").fetchall()
            return {r[0]: r[1] for r in rows}

    def summary(self) -> dict[str, Any]:
        with self._lock:
            db = self._db()
            traces = int(db.execute("SELECT COUNT(*) FROM engine_traces").fetchone()[0])
            devices = int(db.execute("SELECT COUNT(*) FROM device_engines").fetchone()[0])
        return {
            "traces": traces,
            "devices_reported": devices,
            "viewers": dict(self._viewers),
            "db": str(self.db_path.name),
            "pins": self.pins(),
        }


fleet = FleetState()
