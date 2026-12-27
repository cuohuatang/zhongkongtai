"""V0.1.3 BOT 中枢：调度员（dsh-bots 原生概念）+ 群聊协作（DSH-Bot 原生概念）+ 设备 Agent 绑定。

嫁接基准：
- kadaliao/dsh-bots @ e3d6661841fb —— 调度员拆解/分派/跟进/汇报，看门狗 5 分钟巡检。
- MJ-CJM/DSH-Bot @ b505fe468555 —— 总管群聊协作，Leader 分工/返工/复测/裁决。

设计原则：
1. 用户只与主BOT（调度员/总管）对话；主BOT 自动分派 BOT 干活。
2. 每个 BOT 可绑定一台设备：任务经该设备的 Agent 通道（via=agent 或 computer_use）真实执行。
3. 模型复用设置中心「模型供应商与模型管理」，支持备用模型。
4. 敏感字段 AES-256-GCM 加密落库（复用 secret_box）。
5. 数据全部本地（data/bots.json + data/bot_tasks.json），无云依赖。
"""
from __future__ import annotations

import json
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import secret_box

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
BOTS_FILE = DATA_DIR / "bots.json"
BOT_TASKS_FILE = DATA_DIR / "bot_tasks.json"
BOT_SECRETS = ("api_key",)

WATCHDOG_INTERVAL = 300          # dsh-bots 原生：看门狗每 5 分钟巡检
WATCHDOG_MAX_RETRY = 2           # 临时错误自动重试上限
STUCK_THRESHOLD = 900            # 15 分钟无动静视为卡住（催一次，再卡则标记）
GROUP_MAX_MEMBERS = 16           # DSH-Bot 原生：群最多 16 人

BOT_KINDS = ("worker", "leader", "reviewer")
ENGINES = ("agent", "computer_use")

_lock = threading.RLock()

_TEMPLATES = {
    "solo": {"name": "一人公司", "roles": ["运营", "开发", "客服"]},
    "dev": {"name": "研发小队", "roles": ["开发", "测试", "评审"]},
    "content": {"name": "内容工作室", "roles": ["策划", "写作", "校对"]},
    "research": {"name": "研究台", "roles": ["调研", "分析", "综述"]},
}


# ---------------- 存储 ----------------

def _load_bots() -> dict[str, Any]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not BOTS_FILE.exists():
        return {"bots": {}, "groups": {}, "dispatch_sessions": {}}
    d = json.loads(BOTS_FILE.read_text(encoding="utf-8"))
    return secret_box.reveal(d, BOT_SECRETS)


def _save_bots(d: dict[str, Any]) -> None:
    secret_box.seal(d, BOT_SECRETS)
    BOTS_FILE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def _load_tasks() -> dict[str, Any]:
    if not BOT_TASKS_FILE.exists():
        return {"tasks": {}}
    return json.loads(BOT_TASKS_FILE.read_text(encoding="utf-8"))


def _save_tasks(d: dict[str, Any]) -> None:
    BOT_TASKS_FILE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------- BOT 注册表 ----------------

def list_bots() -> dict[str, Any]:
    with _lock:
        d = _load_bots()
    bots = []
    for b in d["bots"].values():
        bots.append({k: v for k, v in b.items() if k != "api_key"} | {
            "api_key_configured": bool(b.get("api_key")),
        })
    groups = [{"id": g["id"], "name": g["name"], "leader": g["leader"],
               "members": g["members"], "created_at": g["created_at"],
               "mode": g.get("mode", "supervised")}
              for g in d["groups"].values()]
    return {"bots": bots, "groups": groups,
            "templates": [{"key": k, "name": v["name"], "roles": v["roles"]}
                          for k, v in _TEMPLATES.items()],
            "group_max_members": GROUP_MAX_MEMBERS}


def create_bot(name: str, persona: str = "", model: str = "", backup_model: str = "",
               device_id: str = "", engine: str = "agent", kind: str = "worker",
               api_key: str = "") -> dict[str, Any]:
    """创建 BOT。device_id 绑定后，该 BOT 的任务由该设备的 Agent 执行。"""
    if engine not in ENGINES:
        raise ValueError(f"engine 必须是 {ENGINES}")
    if kind not in BOT_KINDS:
        raise ValueError(f"kind 必须是 {BOT_KINDS}")
    with _lock:
        d = _load_bots()
        bot = {
            "id": uuid.uuid4().hex[:8],
            "name": name.strip() or f"BOT-{len(d['bots']) + 1}",
            "persona": persona.strip(),
            "model": model.strip(),          # 复用设置中心已配模型；空 = 用当前主模型
            "backup_model": backup_model.strip(),
            "device_id": device_id.strip(),
            "engine": engine,
            "kind": kind,
            "api_key": api_key.strip(),
            "avatar": _avatar(name),
            "created_at": time.time(),
        }
        d["bots"][bot["id"]] = bot
        _save_bots(d)
    return bot


def _avatar(name: str) -> str:
    pools = ["🤖", "🦊", "🐻", "🐼", "🦉", "🐺", "🦁", "🐨", "🐧", "🐸"]
    return pools[sum(ord(c) for c in name) % len(pools)]


def update_bot(bot_id: str, **fields: Any) -> dict[str, Any] | None:
    with _lock:
        d = _load_bots()
        b = d["bots"].get(bot_id)
        if not b:
            return None
        for k in ("name", "persona", "model", "backup_model", "device_id", "engine", "kind", "api_key"):
            if k in fields and fields[k] is not None:
                b[k] = str(fields[k]).strip()
        if "api_key" in fields and not str(fields["api_key"]).strip():
            b.pop("api_key", None)      # 留空 = 不改；显式空串清除在 delete_api_key 处理
        if b.get("engine") not in ENGINES:
            b["engine"] = "agent"
        _save_bots(d)
        return b


def delete_bot(bot_id: str) -> bool:
    with _lock:
        d = _load_bots()
        if bot_id not in d["bots"]:
            return False
        d["bots"].pop(bot_id)
        for gid, g in list(d["groups"].items()):
            if bot_id in g["members"]:
                g["members"].remove(bot_id)
            if g["leader"] == bot_id and g["members"]:
                g["leader"] = g["members"][0]
            if not g["members"]:
                d["groups"].pop(gid)
        _save_bots(d)
        return True


# ---------------- 群聊（DSH-Bot 原生概念） ----------------

def create_group(name: str, member_ids: list[str], leader_id: str = "",
                 mode: str = "supervised") -> dict[str, Any]:
    """supervised = 负责人统筹·持续监督交付（DSH-Bot 原生协作方式）。"""
    with _lock:
        d = _load_bots()
        members = [m for m in member_ids if m in d["bots"]][:GROUP_MAX_MEMBERS]
        if len(members) < 2:
            raise ValueError(f"群至少需要 2 名成员（上限 {GROUP_MAX_MEMBERS}）")
        leader = leader_id if leader_id in members else members[0]
        g = {
            "id": uuid.uuid4().hex[:8],
            "name": name.strip() or "、".join(d["bots"][m]["name"] for m in members[:3]) + ("等" if len(members) > 3 else ""),
            "leader": leader,
            "members": members,
            "mode": mode,
            "created_at": time.time(),
            "messages": [],
        }
        d["groups"][g["id"]] = g
        _save_bots(d)
        return {k: g[k] for k in ("id", "name", "leader", "members", "mode", "created_at")}


def delete_group(group_id: str) -> bool:
    with _lock:
        d = _load_bots()
        return d["groups"].pop(group_id, None) is not None


def group_say(group_id: str, from_user: bool, text: str, to: str = "") -> dict[str, Any]:
    """群消息。from_user=True 表示用户发言；to 指定「本条发给」的成员（空 = 自动选一人，原生规则）。"""
    with _lock:
        d = _load_bots()
        g = d["groups"].get(group_id)
        if not g:
            raise ValueError("群不存在")
        target = to if to in g["members"] else (g["leader"] if not to else "")
        msg = {
            "id": uuid.uuid4().hex[:8],
            "from": "user" if from_user else (target or "leader"),
            "to": target,
            "text": text.strip(),
            "ts": time.time(),
        }
        g["messages"].append(msg)
        g["messages"] = g["messages"][-200:]
        _save_bots(d)
        return {"message": msg, "group": {"id": g["id"], "name": g["name"], "leader": g["leader"]}}


def group_messages(group_id: str, limit: int = 100) -> list[dict[str, Any]]:
    with _lock:
        d = _load_bots()
        g = d["groups"].get(group_id)
        return list((g or {}).get("messages", []))[-limit:]


# ---------------- 任务与调度员分派 ----------------

def _next_task_no(tasks: dict[str, Any]) -> str:
    n = tasks.get("seq", 0) + 1
    tasks["seq"] = n
    return f"OPC-{n}"        # dsh-bots 原生看板编号


def dispatch_tasks(objective: str, bot_ids: list[str] | None = None,
                   hub: Any = None, require_approval: bool = True) -> dict[str, Any]:
    """主BOT（调度员）把一句话目标拆成分派任务。

    原生规则（dsh-bots）：调度员拆解需求、分派给对口 BOT、跟进、汇报；
    每 5 分钟看门狗巡检：临时错误自动重试、没动静催一次、卡住标出。
    """
    with _lock:
        d = _load_bots()
        all_bots = d["bots"]
        chosen = [all_bots[b] for b in (bot_ids or []) if b in all_bots]
        if not chosen:
            # 未指定：调度员按设备绑定自动分派——有设备绑定的 BOT 优先承接真实执行
            chosen = [b for b in all_bots.values() if b.get("device_id")]
            if not chosen:
                chosen = list(all_bots.values())[:3] or []
        if not chosen:
            raise ValueError("还没有任何 BOT，请先在设置中心或右栏创建")
        tasks_store = _load_tasks()
        made = []
        # 简单顺序拆步：每个承接 BOT 一张任务卡（拆解细节由模型在设备端完成）
        for i, b in enumerate(chosen):
            t = {
                "no": _next_task_no(tasks_store),
                "id": uuid.uuid4().hex[:8],
                "bot_id": b["id"],
                "bot_name": b["name"],
                "device_id": b.get("device_id", ""),
                "engine": b.get("engine", "agent"),
                "model": b.get("model", ""),
                "backup_model": b.get("backup_model", ""),
                "objective": objective if len(chosen) == 1 else f"{objective}（第{i + 1}步，由 {b['name']} 承接）",
                "state": "assigned",     # assigned → running → done / retrying / stuck / failed
                "retries": 0,
                "hub_task_id": "",
                "reply": "",
                "created_at": time.time(),
                "updated_at": time.time(),
            }
            tasks_store["tasks"][t["id"]] = t
            made.append(t)
            # 绑定设备 → 真实下发到该设备 Agent（与现有任务通道同源）
            if hub is not None and b.get("device_id"):
                try:
                    from .models import TaskCreate
                    task = hub.create_task(TaskCreate(
                        device_id=b["device_id"],
                        title=f"[{t['no']}] {b['name']}",
                        command=t["objective"],
                        via=b.get("engine", "agent"),
                        require_approval=require_approval,
                    ))
                    t["hub_task_id"] = task.id
                    if require_approval:
                        t["state"] = "pending_approval"
                    else:
                        hub.approve_task(task.id)     # 免批准 → 立即放行，Agent 才能领到
                        t["state"] = "running"
                except Exception as exc:
                    t["reply"] = f"设备下发失败：{exc}"
        _save_tasks(tasks_store)
        return {"tasks": made, "dispatcher_reply": _dispatcher_reply(objective, made)}


def _dispatcher_reply(objective: str, tasks: list[dict[str, Any]]) -> str:
    if not tasks:
        return f"收到「{objective}」，但暂时没有可用的 BOT 承接，请先创建 BOT。"
    lines = [f"收到「{objective}」，已拆成 {len(tasks)} 步分派："]
    for t in tasks:
        where = f"设备 {t['device_id']}" if t["device_id"] else "中控台本机"
        lines.append(f"· {t['no']} → {t['bot_name']}（{where}，引擎 {t['engine']}）")
    lines.append("我会跟进每一步，卡住会先催办和重试，处理不了再向你汇报。")
    return "\n".join(lines)


def update_task_state(task_id: str, state: str = "", reply: str = "",
                      hub_task_ok: bool | None = None) -> dict[str, Any] | None:
    with _lock:
        store = _load_tasks()
        t = store["tasks"].get(task_id)
        if not t:
            return None
        if state:
            t["state"] = state
        if reply:
            t["reply"] = reply[-2000:]
        if hub_task_ok is not None:
            t["state"] = "done" if hub_task_ok else ("retrying" if t["retries"] < WATCHDOG_MAX_RETRY else "failed")
            t["retries"] = t.get("retries", 0) + (0 if hub_task_ok else 1)
        t["updated_at"] = time.time()
        _save_tasks(store)
        return t


def list_tasks(status: str = "") -> list[dict[str, Any]]:
    with _lock:
        store = _load_tasks()
        out = sorted(store["tasks"].values(), key=lambda x: -x["created_at"])
        if status:
            out = [t for t in out if t["state"] == status]
        return out[:100]


# ---------------- 看门狗（dsh-bots 原生：每 5 分钟） ----------------

def watchdog_tick(hub: Any = None) -> dict[str, Any]:
    with _lock:
        store = _load_tasks()
        now = time.time()
        acted: list[str] = []
        for t in store["tasks"].values():
            if t["state"] in ("done", "failed"):
                continue
            idle = now - t.get("updated_at", 0)
            if t["state"] == "running" and idle > STUCK_THRESHOLD and t.get("retries", 0) < WATCHDOG_MAX_RETRY:
                t["state"] = "retrying"
                t["retries"] = t.get("retries", 0) + 1
                t["reply"] = (t.get("reply", "") + "\n[看门狗] 无动静，自动重试").strip()
                t["updated_at"] = now
                acted.append(f"{t['no']} 重试")
            elif t["state"] in ("running", "retrying") and idle > STUCK_THRESHOLD:
                t["state"] = "stuck"
                t["reply"] = (t.get("reply", "") + "\n[看门狗] 仍无动静，已标记卡住，请人工介入").strip()
                t["updated_at"] = now
                acted.append(f"{t['no']} 标记卡住")
            elif t["state"] == "retrying" and hub is not None and t.get("device_id") and t.get("hub_task_id"):
                t["state"] = "running"
                t["updated_at"] = now
                acted.append(f"{t['no']} 重新下发")
        _save_tasks(store)
        return {"checked": len(store["tasks"]), "acted": acted, "ts": now}


# ---------------- 导出/导入（dsh-bots 原生：可搬家，含记忆不含密钥） ----------------

def export_all(include_messages: bool = True) -> dict[str, Any]:
    with _lock:
        d = _load_bots()
        out = {"bots": list(d["bots"].values()), "groups": list(d["groups"].values())}
        for b in out["bots"]:
            b.pop("api_key", None)       # 导出永不含密钥（原生规则）
        if not include_messages:
            for g in out["groups"]:
                g["messages"] = []
        return out


def import_all(payload: dict[str, Any]) -> dict[str, int]:
    with _lock:
        d = _load_bots()
        n_b = n_g = 0
        for b in payload.get("bots", []):
            if isinstance(b, dict) and b.get("id"):
                d["bots"][b["id"]] = b
                n_b += 1
        for g in payload.get("groups", []):
            if isinstance(g, dict) and g.get("id"):
                d["groups"][g["id"]] = g
                n_g += 1
        _save_bots(d)
        return {"bots": n_b, "groups": n_g}


def summary() -> dict[str, Any]:
    with _lock:
        d = _load_bots()
        store = _load_tasks()
        by_state: dict[str, int] = {}
        for t in store["tasks"].values():
            by_state[t["state"]] = by_state.get(t["state"], 0) + 1
        return {
            "bots": len(d["bots"]),
            "groups": len(d["groups"]),
            "bound_devices": len({b["device_id"] for b in d["bots"].values() if b.get("device_id")}),
            "tasks": by_state,
            "watchdog_interval": WATCHDOG_INTERVAL,
        }
