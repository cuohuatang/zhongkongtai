"""邮箱服务：网易 126 专用邮箱发送验证码（SMTP SSL 465，零新依赖）。

配置存于 data/mail_config.json（首次运行自动落盘默认值，可手工改）。
用于：注册激活验证码 / 找回密码验证码。
"""
import json
import os
import smtplib
import ssl
from email.header import Header
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr

DATA_DIR = os.environ.get("ZK_DATA_DIR") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
CONF_FILE = os.path.join(DATA_DIR, "mail_config.json")

DEFAULT_CONF = {
    "host": "smtp.126.com",
    "port": 465,
    "user": "cuohuatang@126.com",
    "password": "KWfCkmmS7L5idDzH",
    "sender_name": "章鱼中控台",
    "enabled": True,
}

PURPOSE_TEXT = {"register": "注册激活", "reset": "找回密码"}


def load_conf() -> dict:
    os.makedirs(DATA_DIR, exist_ok=True)
    if os.path.exists(CONF_FILE):
        try:
            d = json.load(open(CONF_FILE, encoding="utf-8"))
            if isinstance(d, dict) and d.get("user"):
                return {**DEFAULT_CONF, **d}
        except Exception:
            pass
    json.dump(DEFAULT_CONF, open(CONF_FILE, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return dict(DEFAULT_CONF)


def mail_enabled() -> bool:
    return bool(load_conf().get("enabled"))


def sender_address() -> str:
    return (load_conf().get("user") or "").strip()


def _code_mail(to: str, code: str, purpose: str) -> MIMEMultipart:
    conf = load_conf()
    scene = PURPOSE_TEXT.get(purpose, "验证")
    msg = MIMEMultipart("alternative")
    msg["From"] = formataddr((str(Header(conf.get("sender_name", "章鱼中控台"), "utf-8")), conf["user"]))
    msg["To"] = to
    msg["Subject"] = Header(f"[章鱼中控台] {scene}验证码：{code}", "utf-8")
    text = (f"你正在进行「章鱼中控台」{scene}操作。\n\n验证码：{code}\n\n"
            f"10 分钟内有效。若非本人操作，请忽略本邮件。")
    html = f"""<div style="max-width:520px;margin:0 auto;font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;background:#f5f7fb;padding:32px 24px;border-radius:14px">
  <div style="text-align:center;margin-bottom:18px"><div style="font-size:20px;font-weight:700;color:#12203c">🐙 章鱼中控台</div><div style="font-size:12px;color:#8a93a8;margin-top:4px">{scene}验证码</div></div>
  <div style="background:#fff;border:1px solid #e3e8f2;border-radius:12px;padding:26px;text-align:center">
    <div style="font-size:13px;color:#5a657a">你的{scene}验证码为：</div>
    <div style="font-size:34px;font-weight:800;letter-spacing:8px;color:#1f6feb;margin:14px 0">{code}</div>
    <div style="font-size:12px;color:#8a93a8">10 分钟内有效 · 若非本人操作请忽略本邮件</div>
  </div>
  <div style="font-size:11px;color:#b0b8c8;text-align:center;margin-top:14px">章鱼中控台 · 机器人舰队管理中枢</div>
</div>"""
    msg.attach(MIMEText(text, "plain", "utf-8"))
    msg.attach(MIMEText(html, "html", "utf-8"))
    return msg


def send_code_mail(to: str, code: str, purpose: str) -> dict:
    """发送验证码邮件。返回 {ok, error?}。"""
    conf = load_conf()
    if not conf.get("enabled"):
        return {"ok": False, "error": "邮箱服务未启用（data/mail_config.json enabled=false）"}
    try:
        with smtplib.SMTP_SSL(conf["host"], int(conf.get("port", 465)),
                              context=ssl.create_default_context(), timeout=20) as s:
            s.login(conf["user"], conf["password"])
            s.sendmail(conf["user"], [to], _code_mail(to, code, purpose).as_string())
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": f"邮件发送失败：{e}"}
