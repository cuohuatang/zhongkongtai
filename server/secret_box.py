"""敏感字段加密存储（AES-256-GCM）。

- 加密密钥从 .env 的 ZK_SECRET_KEY 派生；首次运行自动生成并持久化到 .env
- 落库格式：enc:v1:<base64(nonce + ciphertext)>，绝不写明文密码 / 私钥
- 兼容历史明文配置：decrypt() 对非 enc:v1 值原样返回，读取后自动重加密
"""
from __future__ import annotations

import base64
import hashlib
import os
import secrets
from pathlib import Path
from typing import Any, Iterable

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import ROOT

PREFIX = "enc:v1:"
_ENV_FILE = ROOT / ".env"
_KEY_CACHE: bytes | None = None


def _key() -> bytes:
    """读取或生成 32 字节 AES 密钥（缓存于进程内）。"""
    global _KEY_CACHE
    if _KEY_CACHE is not None:
        return _KEY_CACHE
    raw = os.environ.get("ZK_SECRET_KEY", "").strip()
    if not raw and _ENV_FILE.exists():
        for line in _ENV_FILE.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.strip().startswith("ZK_SECRET_KEY="):
                raw = line.strip().split("=", 1)[1].strip().strip('"').strip("'")
                break
    if not raw:
        raw = secrets.token_hex(32)
        try:
            with _ENV_FILE.open("a", encoding="utf-8") as f:
                if _ENV_FILE.stat().st_size and not _ENV_FILE.read_text(encoding="utf-8", errors="ignore").endswith("\n"):
                    f.write("\n")
                f.write(f"ZK_SECRET_KEY={raw}\n")
        except Exception:
            pass
        os.environ["ZK_SECRET_KEY"] = raw
    _KEY_CACHE = hashlib.sha256(raw.encode("utf-8")).digest()
    return _KEY_CACHE


def encrypt(plain: str) -> str:
    """加密字符串；空值返回空串，已加密值不重复加密。"""
    s = "" if plain is None else str(plain)
    if not s or is_encrypted(s):
        return s
    nonce = secrets.token_bytes(12)
    ct = AESGCM(_key()).encrypt(nonce, s.encode("utf-8"), None)
    return PREFIX + base64.b64encode(nonce + ct).decode("ascii")


def is_encrypted(value: Any) -> bool:
    return isinstance(value, str) and value.startswith(PREFIX)


def decrypt(value: Any) -> str:
    """解密字符串；历史明文直接返回。"""
    if not value:
        return ""
    s = str(value)
    if not is_encrypted(s):
        return s
    try:
        blob = base64.b64decode(s[len(PREFIX):])
        return AESGCM(_key()).decrypt(blob[:12], blob[12:], None).decode("utf-8")
    except Exception:
        return ""


def has_plain(obj: Any, fields: Iterable[str]) -> bool:
    """检查对象（含嵌套 dict/list）中是否仍存在未加密的敏感字段。"""
    field_set = set(fields)
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in field_set and isinstance(v, str) and v and not is_encrypted(v):
                return True
            if isinstance(v, (dict, list)) and has_plain(v, field_set):
                return True
    elif isinstance(obj, list):
        return any(has_plain(v, field_set) for v in obj)
    return False


def mask(value: Any) -> str:
    """界面掩码回显：已配置返回 ••••••，未配置返回空串。"""
    plain = decrypt(value)
    return "••••••" if plain else ""


def seal(obj: dict[str, Any], fields: Iterable[str]) -> dict[str, Any]:
    """就地加密指定字段，递归遍历嵌套 dict 与 list（如 links[] / devices{}）。"""
    field_set = set(fields)

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for k, v in list(node.items()):
                if isinstance(v, (dict, list)):
                    walk(v)
                elif k in field_set and isinstance(v, str) and v and not is_encrypted(v):
                    node[k] = encrypt(v)
        elif isinstance(node, list):
            for v in node:
                if isinstance(v, (dict, list)):
                    walk(v)

    walk(obj)
    return obj


def reveal(obj: dict[str, Any], fields: Iterable[str]) -> dict[str, Any]:
    """解密指定字段（含嵌套 dict 与 list），返回新对象。"""
    import copy
    out = copy.deepcopy(obj)
    field_set = set(fields)

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for k, v in list(node.items()):
                if isinstance(v, (dict, list)):
                    walk(v)
                elif k in field_set and is_encrypted(v):
                    node[k] = decrypt(v)
        elif isinstance(node, list):
            for v in node:
                if isinstance(v, (dict, list)):
                    walk(v)

    walk(out)
    return out


def public_view(obj: dict[str, Any], fields: Iterable[str]) -> dict[str, Any]:
    """生成前端安全视图：敏感字段清空，附加 <field>_configured / <field>_masked（递归 list/dict）。"""
    import copy
    out = copy.deepcopy(obj)
    field_set = set(fields)

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for k, v in list(node.items()):
                if isinstance(v, (dict, list)):
                    walk(v)
                elif k in field_set:
                    m = mask(v)
                    node[k] = ""
                    node[k + "_configured"] = bool(m)
                    node[k + "_masked"] = m
        elif isinstance(node, list):
            for v in node:
                if isinstance(v, (dict, list)):
                    walk(v)

    walk(out)
    return out
