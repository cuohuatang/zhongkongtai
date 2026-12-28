"""用户认证：注册 / 登录 / 令牌校验（零新依赖，Python 标准库 crypto）。

源自懒猪官报价器（baojiaqi）ai-server/src/services/auth.ts 原生语义移植：
- 密码：pbkdf2_hmac sha512 + 随机盐（600000 次迭代，与源码同参数同 salt:hash 格式）
- 令牌：HMAC-SHA256 签名 payload.sig（base64url），30 天有效期
- whoami 自检带原因：ok / no-token / malformed / bad-signature / expired
- 首个注册用户自动为 admin，其余为 member（对应源码 sales）
- 存储内只落「盐:哈希」，绝不存明文密码
"""
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import threading
from typing import Any

TOKEN_TTL_MS = 30 * 24 * 3600 * 1000  # 30 天（一次登录，长期免登录）
DATA_DIR = os.environ.get("ZK_DATA_DIR") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
USERS_FILE = os.path.join(DATA_DIR, "users.json")

_lock = threading.Lock()
_secret: str | None = None
_users: dict[str, dict[str, Any]] = {}


# ---------- 密码（与 baojiaqi auth.ts 同格式：salt:hash，互认） ----------
def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha512", password.encode(), salt.encode(), 600000, dklen=64).hex()
    return f"{salt}:{h}"


def verify_password(password: str, stored: str) -> bool:
    salt, _, h = (stored or "").partition(":")
    if not salt or not h:
        return False
    calc = hashlib.pbkdf2_hmac("sha512", password.encode(), salt.encode(), 600000, dklen=64).hex()
    return hmac.compare_digest(h, calc)


# ---------- 存储 ----------
def _load() -> None:
    global _users, _secret
    os.makedirs(DATA_DIR, exist_ok=True)
    if os.path.exists(USERS_FILE):
        try:
            d = json.load(open(USERS_FILE, encoding="utf-8"))
            _users = d.get("users", {})
            _secret = d.get("secret")
        except Exception:
            _users = {}
    if not _secret:
        _secret = secrets.token_hex(32)
        _save()


def _save() -> None:
    json.dump({"secret": _secret, "users": _users}, open(USERS_FILE, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)


def _secret_key() -> str:
    if _users == {} and _secret is None:
        _load()
    return _secret or ""


def _secret_or_load() -> str:
    if _secret is None:
        _load()
    return _secret or ""


# ---------- 令牌（baojiaqi signToken / checkToken 原生语义） ----------
def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sign_token(user: dict[str, Any]) -> str:
    payload = {"id": user["id"], "username": user["username"], "role": user.get("role", "member"),
               "exp": int(time.time() * 1000) + TOKEN_TTL_MS}
    body = _b64(json.dumps(payload).encode())
    sig = _b64(hmac.new(_secret_or_load().encode(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


def check_token(token: str) -> dict[str, Any]:
    """返回 {user, reason, exp}。reason: ok/no-token/malformed/bad-signature/expired。"""
    if not token:
        return {"user": None, "reason": "no-token"}
    try:
        body, _, sig = token.partition(".")
        if not body or not sig:
            return {"user": None, "reason": "malformed"}
        data = json.loads(_b64d(body))
        expect = _b64(hmac.new(_secret_or_load().encode(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, expect):
            return {"user": None, "reason": "bad-signature", "exp": data.get("exp")}
        if not data.get("exp") or time.time() * 1000 > data["exp"]:
            return {"user": None, "reason": "expired", "exp": data.get("exp")}
        return {"user": {"id": data["id"], "username": data.get("username"), "role": data.get("role", "member")},
                "reason": "ok", "exp": data.get("exp")}
    except Exception:
        return {"user": None, "reason": "malformed"}


# ---------- 注册 / 登录（baojiaqi registerUser / loginUser 原生语义） ----------
def register_user(username: str, password: str, email: str | None = None) -> dict[str, Any]:
    username = (username or "").strip()
    if len(username) < 2:
        return {"ok": False, "error": "用户名至少 2 个字符"}
    if len(password or "") < 6:
        return {"ok": False, "error": "密码至少 6 位"}
    with _lock:
        if _secret is None:
            _load()
        first = not _users
        if any(u.get("username") == username for u in _users.values()):
            return {"ok": False, "error": "用户名已存在"}
        uid = secrets.token_hex(8)
        role = "admin" if first else "member"   # 首用户即管理员
        _users[uid] = {"id": uid, "username": username, "email": email or None,
                       "password_hash": hash_password(password), "role": role,
                       "is_active": True, "created_at": int(time.time() * 1000),
                       "last_login_at": None}
        _save()
    return {"ok": True, "user": _public(_users[uid]), "token": sign_token(_users[uid])}


def login_user(username: str, password: str) -> dict[str, Any]:
    username = (username or "").strip()
    with _lock:
        if _secret is None:
            _load()
        row = next((u for u in _users.values() if u.get("username") == username
                    or (u.get("email") and u["email"] == username)), None)
        if not row:
            return {"ok": False, "error": "用户名或密码错误"}
        if not row.get("is_active", True):
            return {"ok": False, "error": "账号已被停用"}
        if not verify_password(password or "", row.get("password_hash", "")):
            return {"ok": False, "error": "用户名或密码错误"}
        row["last_login_at"] = int(time.time() * 1000)
        _save()
        return {"ok": True, "user": _public(row), "token": sign_token(row)}


def _public(u: dict[str, Any]) -> dict[str, Any]:
    return {"id": u["id"], "username": u["username"], "email": u.get("email"),
            "role": u.get("role", "member"), "is_active": u.get("is_active", True),
            "last_login_at": u.get("last_login_at")}


# ---------- 管理员：用户管理 ----------
def list_users() -> list[dict[str, Any]]:
    if _secret is None:
        _load()
    return [_public(u) for u in _users.values()]


def user_count() -> int:
    if _secret is None:
        _load()
    return len(_users)


def require_admin(token_user: dict[str, Any] | None) -> bool:
    return bool(token_user and token_user.get("role") == "admin")


def admin_set_active(uid: str, active: bool) -> dict[str, Any] | None:
    with _lock:
        u = _users.get(uid)
        if not u:
            return None
        u["is_active"] = active
        _save()
        return _public(u)


def admin_reset_password(uid: str, new_password: str) -> dict[str, Any] | None:
    if len(new_password or "") < 6:
        return None
    with _lock:
        u = _users.get(uid)
        if not u:
            return None
        u["password_hash"] = hash_password(new_password)
        _save()
        return _public(u)


def admin_delete_user(uid: str) -> bool:
    with _lock:
        if uid not in _users:
            return False
        del _users[uid]
        _save()
        return True


# 兼容旧调用
_secret_key()


# ---------- 邮箱验证码（注册激活 / 找回密码） ----------
import re as _re
from . import email_service as _mail

CODE_TTL_SEC = 600          # 10 分钟
CODE_RESEND_SEC = 60        # 重发冷却
CODE_MAX_TRIES = 5          # 校验错误上限
MAIL_CODES_FILE = os.path.join(DATA_DIR, "mail_codes.json")
_codes: dict[str, dict[str, Any]] = {}   # key: f"{email}|{purpose}"
_codes_dirty = False

_EMAIL_RE = _re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")


def valid_email(email: str) -> bool:
    return bool(_EMAIL_RE.match((email or "").strip()))


def _codes_load() -> None:
    global _codes
    if os.path.exists(MAIL_CODES_FILE):
        try:
            _codes = json.load(open(MAIL_CODES_FILE, encoding="utf-8"))
        except Exception:
            _codes = {}


def _codes_save() -> None:
    global _codes_dirty
    try:
        json.dump(_codes, open(MAIL_CODES_FILE, "w", encoding="utf-8"), ensure_ascii=False)
    except Exception:
        pass
    _codes_dirty = False


def _gc_codes() -> None:
    now = time.time()
    for k in [k for k, v in _codes.items() if now > v.get("exp", 0)]:
        _codes.pop(k, None)


def send_email_code(email: str, purpose: str) -> dict[str, Any]:
    """生成并发送验证码。purpose: register / reset。返回 {ok, error?, dev_code?}。"""
    email = (email or "").strip().lower()
    if not valid_email(email):
        return {"ok": False, "error": "邮箱格式不正确"}
    if purpose not in ("register", "reset"):
        return {"ok": False, "error": "未知验证类型"}
    if purpose == "reset":
        with _lock:
            if _secret is None:
                _load()
            if not any((u.get("email") or "").lower() == email for u in _users.values()):
                return {"ok": False, "error": "该邮箱未绑定任何账号"}
    with _lock:
        if _secret is None:
            _load()
        if purpose == "register" and any((u.get("email") or "").lower() == email for u in _users.values()):
            return {"ok": False, "error": "该邮箱已被其他账号绑定"}
    if not _codes and os.path.exists(MAIL_CODES_FILE):
        _codes_load()
    _gc_codes()
    key = f"{email}|{purpose}"
    now = time.time()
    prev = _codes.get(key)
    if prev and now < prev.get("sent_at", 0) + CODE_RESEND_SEC:
        wait = int(prev["sent_at"] + CODE_RESEND_SEC - now) + 1
        return {"ok": False, "error": f"发送过于频繁，请 {wait} 秒后再试"}
    code = f"{secrets.randbelow(1000000):06d}"
    r = _mail.send_code_mail(email, code, purpose)
    if not r.get("ok"):
        return r
    _codes[key] = {"code": code, "purpose": purpose, "tries": 0,
                   "sent_at": now, "exp": now + CODE_TTL_SEC}
    _codes_save()
    out: dict[str, Any] = {"ok": True, "ttl": CODE_TTL_SEC, "resend_after": CODE_RESEND_SEC}
    if os.environ.get("ZK_MAIL_DEBUG") == "1":   # 仅调试环境回显验证码，生产不开
        out["dev_code"] = code
    return out


def verify_email_code(email: str, code: str, purpose: str, consume: bool = True) -> dict[str, Any]:
    email = (email or "").strip().lower()
    key = f"{email}|{purpose}"
    if not _codes and os.path.exists(MAIL_CODES_FILE):
        _codes_load()
    _gc_codes()
    row = _codes.get(key)
    if not row or row.get("purpose") != purpose:
        return {"ok": False, "error": "请先获取验证码"}
    if time.time() > row.get("exp", 0):
        _codes.pop(key, None)
        _codes_save()
        return {"ok": False, "error": "验证码已过期，请重新获取"}
    if row.get("tries", 0) >= CODE_MAX_TRIES:
        _codes.pop(key, None)
        _codes_save()
        return {"ok": False, "error": "错误次数过多，请重新获取验证码"}
    if not hmac.compare_digest((code or "").strip(), row["code"]):
        row["tries"] = row.get("tries", 0) + 1
        _codes_save()
        return {"ok": False, "error": "验证码错误"}
    if consume:
        _codes.pop(key, None)
        _codes_save()
    return {"ok": True}


def register_user_v2(username: str, password: str, email: str, email_code: str) -> dict[str, Any]:
    """带邮箱激活的注册：先验码后落库（注册成功即视为邮箱已激活）。"""
    email = (email or "").strip().lower()
    if not valid_email(email):
        return {"ok": False, "error": "请输入正确的邮箱地址"}
    chk = verify_email_code(email, email_code, "register")
    if not chk.get("ok"):
        return chk
    return register_user(username, password, email=email)


def forgot_password(email: str) -> dict[str, Any]:
    """向已绑定邮箱发送找回密码验证码。"""
    return send_email_code(email, "reset")


def reset_password_by_email(email: str, code: str, new_password: str) -> dict[str, Any]:
    email = (email or "").strip().lower()
    if len(new_password or "") < 6:
        return {"ok": False, "error": "新密码至少 6 位"}
    chk = verify_email_code(email, code, "reset")
    if not chk.get("ok"):
        return chk
    with _lock:
        if _secret is None:
            _load()
        row = next((u for u in _users.values() if (u.get("email") or "").lower() == email), None)
        if not row:
            return {"ok": False, "error": "该邮箱未绑定任何账号"}
        row["password_hash"] = hash_password(new_password)
        _save()
    return {"ok": True, "user": _public(row)}
