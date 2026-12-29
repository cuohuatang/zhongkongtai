"""项目工作空间（A 方案增量模块 · 源码优先、不重写）。

把「一个项目」映射为一组独立 DSH_HOME：
- 默认工作区复用既有 data/dsbot-home 与 data/dsbot-hosts/*，升级不丢老会话、审批与插件批准；
- 新建项目对应 data/projects/<id>/{chief,ops,team,sandbox}，项目间会话、配置、记忆彻底隔离；
- 切换项目时优雅重启各角色 Host，指向对应目录；上游 DS-Bot 源码零改动。
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends

from .config import ROOT

DEFAULT_ID = "default"
DEFAULT_NAME = "默认工作区"
PROJECTS_FILE = ROOT / "data" / "workspaces.json"
PROJECTS_ROOT = ROOT / "data" / "projects"
DEFAULT_CHIEF_HOME = Path(os.environ.get("ZK_DSBOT_DATA") or (ROOT / "data" / "dsbot-home"))
DEFAULT_HOSTS_ROOT = Path(os.environ.get("ZK_DSBOT_HOSTS_DIR") or (ROOT / "data" / "dsbot-hosts"))
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
NAME_RE = re.compile(r"^[^\s/\\]{1,40}$")

router = APIRouter()
_LOCK = asyncio.Lock()


def _check_auth(password: str | None = None):
    """延迟导入既有鉴权，避免循环依赖。"""
    from .main import check_auth
    return check_auth(password)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _base() -> dict[str, Any]:
    return {"active": DEFAULT_ID, "projects": [{"id": DEFAULT_ID, "name": DEFAULT_NAME, "created": _now()}]}


def load() -> dict[str, Any]:
    try:
        if PROJECTS_FILE.exists():
            import json
            raw = json.loads(PROJECTS_FILE.read_text(encoding="utf-8"))
            projects = [p for p in (raw.get("projects") or [])
                        if isinstance(p, dict) and ID_RE.match(str(p.get("id") or "")) and p.get("name")]
            if not any(p["id"] == DEFAULT_ID for p in projects):
                projects.insert(0, {"id": DEFAULT_ID, "name": DEFAULT_NAME, "created": _now()})
            active = str(raw.get("active") or DEFAULT_ID)
            if active not in {p["id"] for p in projects}:
                active = DEFAULT_ID
            return {"active": active, "projects": projects}
    except Exception:
        pass
    return _base()


def save(data: dict[str, Any]) -> None:
    import json
    PROJECTS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = PROJECTS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(PROJECTS_FILE)


def get(project_id: str) -> dict[str, Any] | None:
    return next((p for p in load()["projects"] if p["id"] == project_id), None)


def data_dir(project_id: str, role: str) -> Path:
    """角色 Host 的 DSH_HOME 目录；默认项目保持原路径不变。"""
    if project_id == DEFAULT_ID:
        return DEFAULT_CHIEF_HOME if role == "chief" else DEFAULT_HOSTS_ROOT / role
    return PROJECTS_ROOT / project_id / ("chief" if role == "chief" else role)


def dirs_of(project_id: str, roles: list[str]) -> dict[str, str]:
    return {r: str(data_dir(project_id, r)) for r in ["chief"] + list(roles)}


def summary() -> dict[str, Any]:
    from . import dsbot_bridge, dsbot_fleet
    data = load()
    roles = list(dsbot_fleet.pools().keys())
    chief_state = dsbot_bridge.state()
    hosts = [{"role": "chief", "entry": "/dsbot/", "ready": bool(chief_state.get("ready")),
              "data_dir": str(chief_state.get("data_dir") or data_dir(data["active"], "chief"))}]
    for role in roles:
        h = dsbot_fleet.get(role)
        st = h.state if h else {}
        hosts.append({"role": role, "entry": f"/dsbot/hosts/{role}/", "ready": bool(st.get("ready")),
                      "data_dir": str(st.get("data_dir") or data_dir(data["active"], role))})
    return {
        "ok": True,
        "active": data["active"],
        "active_name": (get(data["active"]) or {}).get("name", DEFAULT_NAME),
        "projects": [{**p, "dirs": dirs_of(p["id"], roles)} for p in data["projects"]],
        "hosts": hosts,
    }


async def activate(project_id: str) -> dict[str, Any]:
    """切换到指定项目：停旧 Host -> 改 active -> 以新 DSH_HOME 起 4 个 Host。"""
    from . import dsbot_bridge, dsbot_fleet
    async with _LOCK:
        data = load()
        if not any(p["id"] == project_id for p in data["projects"]):
            return {"ok": False, "error": "项目不存在"}
        roles = list(dsbot_fleet.pools().keys())
        if data["active"] == project_id and dsbot_bridge.available():
            return {"ok": True, "switched": False, **summary()}
        await dsbot_fleet.stop_all()
        await dsbot_bridge.stop()
        data["active"] = project_id
        save(data)
        await dsbot_bridge.start(data_dir=data_dir(project_id, "chief"))
        await dsbot_fleet.start_all(data_dirs={r: data_dir(project_id, r) for r in roles})
        return {"ok": True, "switched": True, **summary()}


@router.get("/api/workspaces")
def list_workspaces():
    return summary()


@router.post("/api/workspaces", dependencies=[Depends(_check_auth)])
async def create_workspace(payload: dict[str, Any]):
    name = str((payload or {}).get("name") or "").strip()
    if not NAME_RE.match(name) or name in (DEFAULT_NAME, ".", ".."):
        return {"ok": False, "error": "项目名需为 1-40 字且不含空格与 / \\"}
    data = load()
    if any(p["name"] == name for p in data["projects"]):
        return {"ok": False, "error": "同名项目已存在"}
    wid = "ws-" + uuid.uuid4().hex[:8]
    while get(wid):
        wid = "ws-" + uuid.uuid4().hex[:8]
    data["projects"].append({"id": wid, "name": name, "created": _now()})
    save(data)
    return {"ok": True, "project": {"id": wid, "name": name, "created": _now()}}


@router.post("/api/workspaces/{project_id}/activate", dependencies=[Depends(_check_auth)])
async def activate_workspace(project_id: str):
    return await activate(project_id)


@router.post("/api/workspaces/{project_id}/rename", dependencies=[Depends(_check_auth)])
async def rename_workspace(project_id: str, payload: dict[str, Any]):
    if project_id == DEFAULT_ID:
        return {"ok": False, "error": "默认工作区不可改名"}
    name = str((payload or {}).get("name") or "").strip()
    if not NAME_RE.match(name) or name == DEFAULT_NAME:
        return {"ok": False, "error": "项目名需为 1-40 字且不含空格与 / \\"}
    data = load()
    if any(p["id"] != project_id and p["name"] == name for p in data["projects"]):
        return {"ok": False, "error": "同名项目已存在"}
    proj = get(project_id)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    proj["name"] = name
    save(data)
    return {"ok": True, "project": proj}


@router.delete("/api/workspaces/{project_id}", dependencies=[Depends(_check_auth)])
async def delete_workspace(project_id: str):
    data = load()
    if project_id == DEFAULT_ID:
        return {"ok": False, "error": "默认工作区不可删除"}
    if data["active"] == project_id:
        return {"ok": False, "error": "请先切换到其他项目再删除"}
    proj = get(project_id)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    data["projects"] = [p for p in data["projects"] if p["id"] != project_id]
    save(data)
    # 可恢复归档，不做不可逆删除
    src = PROJECTS_ROOT / project_id
    if src.exists():
        trash = PROJECTS_ROOT / (".trash-" + project_id + "-" + datetime.now().strftime("%Y%m%d%H%M%S"))
        try:
            src.rename(trash)
        except Exception:
            pass
    return {"ok": True, "deleted": project_id}
