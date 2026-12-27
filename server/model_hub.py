"""V0.1.1：模型供应商与主/备模型管理。

- 供应商、模型列表、主模型与备用模型可增删改，持久化到 data/model_providers.json
- API Key 仍只写 .env，前端只看到 api_key_configured
- 每个供应商支持「测试连接」真实 HTTP 探测（OpenAI 兼容 / Anthropic / Ollama）
- 主模型失败时 DSH 自动回退到备用模型
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException

from .config import ROOT
from . import config_store

router = APIRouter()
STORE = ROOT / "data" / "model_providers.json"

_auth = None

DEFAULT_PROVIDERS: list[dict[str, Any]] = [
    {"key": "deepseek", "name": "DeepSeek", "env": "DEEPSEEK_API_KEY",
     "api_kind": "openai", "base_url": "https://api.deepseek.com",
     "models": ["deepseek-v4-flash", "deepseek-chat", "deepseek-reasoner"]},
    {"key": "anthropic", "name": "Anthropic", "env": "ANTHROPIC_API_KEY",
     "api_kind": "anthropic", "base_url": "https://api.anthropic.com",
     "models": ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"]},
    {"key": "openai", "name": "OpenAI", "env": "OPENAI_API_KEY",
     "api_kind": "openai", "base_url": "https://api.openai.com/v1",
     "models": ["gpt-5", "gpt-4.1", "gpt-4o-mini"]},
    {"key": "openrouter", "name": "OpenRouter", "env": "OPENROUTER_API_KEY",
     "api_kind": "openai", "base_url": "https://openrouter.ai/api/v1",
     "models": ["anthropic/claude-sonnet-4.5", "deepseek/deepseek-chat", "openai/gpt-4.1"]},
    {"key": "ollama", "name": "Ollama 本地", "env": "",
     "api_kind": "ollama", "base_url": "http://127.0.0.1:11434",
     "models": ["qwen2.5:14b", "llama3.3:70b", "deepseek-r1:14b"]},
    {"key": "custom", "name": "自定义 OpenAI 兼容", "env": "CUSTOM_LLM_API_KEY",
     "api_kind": "openai", "base_url": "", "models": ["custom-model"]},
]


def setup(check_auth) -> None:
    global _auth
    _auth = check_auth


def _load() -> dict[str, Any]:
    if STORE.exists():
        try:
            d = json.loads(STORE.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                d.setdefault("providers", json.loads(json.dumps(DEFAULT_PROVIDERS)))
                d.setdefault("active_model", "deepseek-v4-flash")
                d.setdefault("fallback_model", "deepseek-chat")
                return d
        except Exception:
            pass
    return {
        "providers": json.loads(json.dumps(DEFAULT_PROVIDERS)),
        "active_model": "deepseek-v4-flash",
        "fallback_model": "deepseek-chat",
    }


def _save(d: dict[str, Any]) -> None:
    STORE.parent.mkdir(parents=True, exist_ok=True)
    STORE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def _env() -> dict[str, str]:
    return config_store._read_env_file()


def _configured(val: str | None) -> bool:
    return config_store._configured(val)


def _sanitize(p: dict[str, Any], env: dict[str, str]) -> dict[str, Any]:
    out = dict(p)
    key_env = out.get("env") or ""
    out["api_key_configured"] = _configured(env.get(key_env)) if key_env else True
    out["api_kind"] = out.get("api_kind", "openai")
    out["builtin"] = any(x["key"] == out.get("key") for x in DEFAULT_PROVIDERS)
    return out


def _public() -> dict[str, Any]:
    d = _load()
    env = _env()
    providers = [_sanitize(p, env) for p in d["providers"]]
    all_models = []
    for p in d["providers"]:
        for m in p.get("models", []):
            if m not in all_models:
                all_models.append(m)
    return {
        "providers": providers,
        "all_models": all_models,
        "active_model": d["active_model"],
        "fallback_model": d.get("fallback_model", ""),
    }


async def test_provider(p: dict[str, Any]) -> tuple[bool, int | None, str, list[str]]:
    """真实探测供应商连通性，返回 (成功, 延迟ms, 说明, 可用模型)。"""
    env = _env()
    key_env = p.get("env") or ""
    api_key = env.get(key_env, "") if key_env else ""
    base = str(p.get("base_url") or "").strip().rstrip("/")
    kind = p.get("api_kind") or "openai"
    if not base:
        return False, None, "未填写 Base URL", []
    headers: dict[str, str] = {}
    if kind == "anthropic":
        if api_key:
            headers["x-api-key"] = api_key
            headers["anthropic-version"] = "2023-06-01"
        url = base + ("/v1/models" if not base.endswith("/v1") else "/models")
    elif kind == "ollama":
        url = base + "/api/tags"
    else:
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        # 兼容 https://api.openai.com/v1 与 https://api.deepseek.com 两种写法
        url = base + ("/models" if base.endswith("/v1") else "/v1/models")
    t0 = time.monotonic()
    try:
        async with httpx.AsyncClient(timeout=6.0, verify=False, follow_redirects=True) as cli:
            r = await cli.get(url, headers=headers)
        ms = int((time.monotonic() - t0) * 1000)
        if r.status_code == 200:
            models: list[str] = []
            try:
                data = r.json()
                items = data.get("data") or data.get("models") or []
                models = [str(x.get("id") or x.get("name") or "") for x in items if isinstance(x, dict)]
                models = [m for m in models if m][:40]
            except Exception:
                pass
            note = f"连接成功（HTTP 200）"
            if not api_key and kind != "ollama":
                note += " · 未配置 API Key，仅验证端点可达"
            if models:
                note += f" · 发现 {len(models)} 个模型"
            return True, ms, note, models
        if r.status_code in (401, 403):
            return False, ms, f"鉴权失败（HTTP {r.status_code}），请检查 API Key", []
        return False, ms, f"供应商返回 HTTP {r.status_code}：{r.text[:120]}", []
    except Exception as e:
        return False, None, str(e)[:180], []


@router.get("/api/models/providers")
def list_providers(password: str | None = None):
    _auth(password)
    return _public()


@router.post("/api/models/providers")
async def upsert_provider(payload: dict, password: str | None = None):
    _auth(password)
    d = _load()
    key = re.sub(r"[^a-z0-9_-]", "", str(payload.get("key") or "").lower())
    if not key:
        key = "p" + str(int(time.time()))[-6:]
    name = str(payload.get("name") or "").strip() or key
    env_key = str(payload.get("env") or "").strip() or f"{key.upper()}_API_KEY"
    kind = str(payload.get("api_kind") or "openai").strip()
    if kind not in ("openai", "anthropic", "ollama"):
        kind = "openai"
    models = payload.get("models")
    if isinstance(models, str):
        models = [x.strip() for x in re.split(r"[,，\n]", models) if x.strip()]
    if not isinstance(models, list):
        models = []
    models = [str(m).strip() for m in models if str(m).strip()]

    item = {
        "key": key, "name": name, "env": env_key, "api_kind": kind,
        "base_url": str(payload.get("base_url") or "").strip(), "models": models,
    }
    for i, old in enumerate(d["providers"]):
        if old.get("key") == key:
            # 编辑已有供应商时保留未传的模型列表与 base_url
            if not models:
                models = list(old.get("models") or [])
            if not item["base_url"]:
                item["base_url"] = str(old.get("base_url") or "")
            if not payload.get("api_kind"):
                item["api_kind"] = old.get("api_kind", "openai")
            item["models"] = models
            d["providers"][i] = item
            break
    else:
        d["providers"].append(item)

    api_key = str(payload.get("api_key") or "").strip()
    if api_key:
        config_store._write_env_file({env_key: api_key})
    _save(d)
    return {"ok": True, **_public()}


@router.delete("/api/models/providers/{key}")
def delete_provider(key: str, password: str | None = None):
    _auth(password)
    d = _load()
    before = len(d["providers"])
    d["providers"] = [p for p in d["providers"] if p.get("key") != key]
    if len(d["providers"]) == before:
        raise HTTPException(404, "供应商不存在")
    all_models = [m for p in d["providers"] for m in p.get("models", [])]
    if d.get("active_model") not in all_models:
        d["active_model"] = all_models[0] if all_models else ""
    if d.get("fallback_model") not in all_models:
        d["fallback_model"] = all_models[1] if len(all_models) > 1 else ""
    _save(d)
    return {"ok": True, **_public()}


@router.post("/api/models/providers/{key}/test")
async def test_provider_route(key: str, payload: dict | None = None, password: str | None = None):
    _auth(password)
    d = _load()
    p = next((x for x in d["providers"] if x.get("key") == key), None)
    if not p:
        raise HTTPException(404, "供应商不存在")
    if payload and payload.get("base_url"):
        p = {**p, "base_url": str(payload["base_url"]).strip()}
    if payload and payload.get("api_key"):
        env_key = p.get("env") or f"{key.upper()}_API_KEY"
        config_store._write_env_file({env_key: str(payload["api_key"]).strip()})
    ok, ms, msg, models = await test_provider(p)
    if ok and models and payload and payload.get("adopt_models"):
        p["models"] = models
        for i, old in enumerate(d["providers"]):
            if old.get("key") == key:
                d["providers"][i] = p
                break
        _save(d)
    return {"ok": ok, "online": ok, "latency_ms": ms, "message": msg, "models": models, **_public()}


@router.post("/api/models/active")
def set_active_models(payload: dict, password: str | None = None):
    _auth(password)
    d = _load()
    active = str(payload.get("active_model") or "").strip()
    fallback = str(payload.get("fallback_model") or "").strip()
    all_models = [m for p in d["providers"] for m in p.get("models", [])]
    if active and active not in all_models:
        all_models.append(active)
    if fallback and fallback not in all_models:
        all_models.append(fallback)
    d["active_model"] = active or d.get("active_model") or ""
    d["fallback_model"] = fallback
    _save(d)
    env_updates: dict[str, str] = {}
    if active:
        env_updates["DSH_MODEL"] = active
    env_updates["DSH_FALLBACK_MODEL"] = fallback
    config_store._write_env_file(env_updates)
    # 同步内存环境，使 DSH 立即生效
    for k, v in env_updates.items():
        os.environ[k] = v
    return {"ok": True, **_public()}
