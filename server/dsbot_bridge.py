"""DS-Bot 原生前后端整体桥接（源码优先、不重写）。

直接启动 third_party/DS-Bot-feicraft 的原生 Host（Node 进程，自带 Web 静态服务与完整 API），
由本模块在 /dsbot/* 做同源反向代理，使章鱼中控台右侧栏 iframe 运行的即为 DS-Bot 0.4.15 原版。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlparse

import httpx
from fastapi import APIRouter, Request, Response
from fastapi.responses import RedirectResponse, StreamingResponse

ROOT = Path(__file__).resolve().parent.parent
LAUNCHER = ROOT / "scripts" / "dsbot_host.mjs"
UI_DIST = ROOT / "third_party" / "DS-Bot-feicraft" / "app" / "ui" / "dist"
HOST_ENTRY = ROOT / "third_party" / "DS-Bot-feicraft" / "app" / "src" / "host.mjs"

router = APIRouter()
_STATE: dict = {"base": "", "token": "", "ready": False, "pid": 0, "version": "0.4.15", "error": "", "data_dir": ""}
_PROC: subprocess.Popen | None = None
_READER: asyncio.Task | None = None
_LOCK = asyncio.Lock()
_CHIEF_MAIN_SESSION: str = ""  # 仅 Chief 主会话走后台中文自动派单；其他项目原生透传


def _remember_main_session(value: dict) -> None:
    """从原生 state view 记住 Chief 主会话 ID，用于区分「店长总管」与其他原生项目。"""
    global _CHIEF_MAIN_SESSION
    if not isinstance(value, dict):
        return
    main_ids = value.get("mainBotIds") or []
    bots = value.get("bots")
    if not main_ids:
        return
    main_id = str(main_ids[0])
    bot = None
    if isinstance(bots, list):
        bot = next((b for b in bots if isinstance(b, dict) and str(b.get("id")) == main_id), None)
    elif isinstance(bots, dict):
        bot = bots.get(main_id)
    if isinstance(bot, dict) and bot.get("sessionId"):
        _CHIEF_MAIN_SESSION = str(bot["sessionId"])
    else:
        _CHIEF_MAIN_SESSION = main_id

HOP_HEADERS = {"host", "content-length", "transfer-encoding", "connection", "keep-alive",
               "upgrade", "proxy-authenticate", "proxy-authorization", "te", "trailer",
               "content-encoding", "origin", "referer"}

# 章鱼中控台统一登录态 Cookie（由中控台登录/注册成功后下发，DS-Bot iframe 同源携带）
ZK_AUTH_COOKIE = "zk_auth_token"


def unified_cloud_auth(request: Request) -> dict:
    """把章鱼中控台登录身份映射为 DS-Bot 原生 cloudAuthView，实现一个大系统一套账号。

    不修改 DS-Bot 上游任何源码：仅在代理层替换原生 cloud-auth-* 与 state.cloudAuth 响应，
    因此 DS-Bot 原生侧栏「登录 / 退出 / 账户」按钮全部保留，背后统一走中控台身份。
    """
    token = request.cookies.get(ZK_AUTH_COOKIE) or ""
    user = None
    if token.startswith("legacy:"):
        import hmac
        from . import main as _main
        if hmac.compare_digest(token[7:], _main.PASSWORD):
            user = {"id": "admin", "username": "管理员", "role": "admin"}
    elif token:
        try:
            from .user_auth import check_token
            chk = check_token(token)
            if chk.get("reason") == "ok":
                user = chk.get("user")
        except Exception:
            user = None
    return {
        "issuer": "zhongkongtai",
        "signedIn": user is not None,
        "sessionExpired": False,
        "user": ({
            "id": user.get("id"),
            "username": user.get("username"),
            "displayName": user.get("username"),
            "name": user.get("username"),
            "role": user.get("role", "member"),
            "provider": "zhongkongtai",
            "source": "章鱼中控台统一账号",
        } if user else None),
        # 不上架 Google/GitHub 等外部 provider：登录注册统一由章鱼中控台承载
        "providers": [],
        "providersReachable": False,
        "pending": None,
        "unified": True,
    }


# DS-Bot 原生账户菜单里的云登录按钮文案 -> 章鱼中控台统一登录文案
_UNIFIED_JS = """(function(){
  if(window.__zkUnifiedAuthPatched) return; window.__zkUnifiedAuthPatched=true;
  var LABELS={'登录 DS Bot':'登录章鱼中控台','Sign in to DS Bot':'登录章鱼中控台',
    'Sign out':'退出章鱼中控台','退出登录':'退出章鱼中控台'};
  function bind(el,isLogin){
    if(!el||el.getAttribute('data-zk-auth-bound')==='1') return;
    el.setAttribute('data-zk-auth-bound','1');
    el.addEventListener('click',function(ev){
      ev.preventDefault(); ev.stopImmediatePropagation();
      try{window.parent.postMessage({type:isLogin?'zk-unified-login':'zk-unified-logout'},'*')}catch(e){}
    },true);
  }
  function patch(){
    if(!document.body) return;
    var tw=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT),n;
    while((n=tw.nextNode())){
      var t=(n.nodeValue||'').trim();
      if(!Object.prototype.hasOwnProperty.call(LABELS,t)) continue;
      var isLogin=t.indexOf('登录')>=0 || t.indexOf('Sign in')>=0;
      var el=n.parentElement;
      while(el && !/^(BUTTON|A)$/.test(el.tagName) && el.getAttribute('role')!=='menuitem' && el.parentElement) el=el.parentElement;
      bind(el,isLogin);
      // 直接替换文本节点，完整保留原生图标与用户名结构
      n.nodeValue=(n.nodeValue||'').replace(t,LABELS[t]);
      if(el) el.setAttribute('data-zk-patched','1');
    }
  }
  var busy=false;
  function schedule(){
    if(busy) return; busy=true;
    setTimeout(function(){busy=false; patch()},60);
  }
  document.addEventListener('click',patch,true);
  document.addEventListener('click',patch,false);
  if(window.MutationObserver){
    new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true,characterData:true});
  }
  setInterval(patch,1000);
  setTimeout(patch,600);
})();
"""


# Chief 统一派单结果卡片（只增不减，插在 Chief 同一对话流里；同源外部脚本绕过原生 CSP）
_DISPATCH_JS = """(function(){
  if(window.__zkDispatchPatched) return; window.__zkDispatchPatched=true;
  var orig=window.fetch;
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function card(d){
    if(!d||d.ok===false&&!d.error) return;
    document.querySelectorAll('[data-zk-dispatch-card]').forEach(function(el){if(el.dataset.zkId===String(d.ts)+d.role)el.remove()});
    var box=document.createElement('div');
    box.setAttribute('data-zk-dispatch-card','1');
    box.dataset.zkId=String(d.ts)+d.role;
    box.style.cssText='max-width:640px;margin:10px auto;padding:12px 14px;background:#ffffff;color:#111827;border:1.5px solid #2563eb;border-left:4px solid #2563eb;border-radius:10px;font:13px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.06)';
    var cn=d.role_cn||d.role||'伙计';
    var dev=(d.devices||[]).map(function(x){return x.name+(x.ip?'（'+x.ip+'）':'')}).join('、');
    box.innerHTML='<div style="font-weight:700;color:#1e3a8a">🐙 店长总管 · 已安排 '+esc(cn)+'</div>'
      +'<div style="margin-top:5px;color:#374151"><b>交代事项：</b>'+esc(d.instruction)+'</div>'
      +'<div style="margin-top:5px;color:#374151"><b>办理回执：</b>'+esc(d.reply||d.error||'已安排，正在办理')+'</div>'
      +(dev?'<div style="margin-top:5px;color:#047857"><b>后台配置：</b>已自动写入 '+esc(dev)+'</div>':'');
    var anchor=null,tw=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT),n,needle=String(d.instruction||'').slice(0,10);
    while((n=tw.nextNode())){if(needle&&(n.nodeValue||'').indexOf(needle)>=0){anchor=n.parentElement;while(anchor&&anchor.parentElement&&anchor!==document.body&&!/bubble|message|turn|row|item/i.test((anchor.className||'')+' '+(anchor.getAttribute('data-testid')||''))) anchor=anchor.parentElement;break}}
    if(anchor&&anchor.parentElement) anchor.insertAdjacentElement('afterend',box);
    else {var host=document.querySelector('main,[role=main],#root')||document.body;host.appendChild(box)}
    box.scrollIntoView({block:'nearest'});
    try{window.parent.postMessage({type:'zk-dispatch-result',data:d},'*')}catch(e){}
  }
  window.fetch=function(){
    var args=Array.prototype.slice.call(arguments),req=args[0],body=args[1]&&args[1].body;
    return orig.apply(this,args).then(function(res){
      var isBot=typeof req==='string'?req.indexOf('/api/bot')>=0:(req&&req.url&&req.url.indexOf('/api/bot')>=0);
      if(!isBot||!body||!res||!res.ok) return res;
      try{
        var p=JSON.parse(typeof body==='string'?body:'{}');
        if(p.endpoint!=='send') return res;
        var copy=res.clone();
        copy.json().then(function(j){if(j&&j.zkDispatch) card(j.zkDispatch)}).catch(function(){});
      }catch(e){}
      return res;
    });
  };
})();
"""


# 全局品牌文案覆写：Chief -> CEO，DS Bot / DS-Bot / DSH BOT / DSH-Bot -> CHT-BOT
# 仅替换大写的品牌展示串；小写 ds-bot 插件 ID / 文件名与 DSH-Go 底座名保持不变。
_BRAND_RE = re.compile(r"DS[ -]Bot|DSH[ -]BOT|DSH-Bot|DS-BOT")


def _brandify_text(text: str) -> str:
    return _BRAND_RE.sub("CHT-BOT", text)


# DOM 文案兜底覆写：覆盖后端 state 动态注入的 bot 名称（Chief）与延迟渲染的弹窗文案
_BRAND_JS = r"""(function(){
  if(window.__zkBrandPatched) return; window.__zkBrandPatched=true;
  function rep(s){
    return String(s||'').replace(/Chief/g,'CEO')
      .replace(/DS[ -]Bot|DSH[ -]BOT|DSH-Bot|DS-BOT/g,'CHT-BOT');
  }
  var ATTRS=['title','aria-label','placeholder','alt'];
  function patch(){
    try{
      var t=rep(document.title); if(t!==document.title) document.title=t;
      var tw=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT),n;
      while((n=tw.nextNode())){
        var v=n.nodeValue||''; if(v.indexOf('Chief')<0 && !/DS[ -]Bot|DSH[ -]BOT|DSH-Bot|DS-BOT/.test(v)) continue;
        var nv=rep(v); if(nv!==v) n.nodeValue=nv;
      }
      document.querySelectorAll('[title],[aria-label],[placeholder],[alt]').forEach(function(el){
        ATTRS.forEach(function(a){
          var v=el.getAttribute(a);
          if(!v) return;
          var nv=rep(v); if(nv!==v) el.setAttribute(a,nv);
        });
      });
    }catch(e){}
  }
  var busy=false;
  function schedule(){ if(busy) return; busy=true; setTimeout(function(){busy=false;patch()},50); }
  if(document.body) schedule();
  document.addEventListener('DOMContentLoaded',schedule,true);
  document.addEventListener('click',schedule,true);
  document.addEventListener('click',schedule,false);
  if(window.MutationObserver) new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:ATTRS});
  setInterval(patch,1000);
})();
"""


@router.get("/dsbot/zk-unified-auth.js")
def zk_unified_auth_js():
    """同源外部脚本：统一登录文案与退出联动（绕过原生 CSP，零改上游构建产物）。"""
    return Response(_UNIFIED_JS, media_type="application/javascript; charset=utf-8",
                    headers={"Cache-Control": "no-cache"})


@router.get("/dsbot/zk-dispatch.js")
def zk_dispatch_js():
    """同源外部脚本：CEO 派单回执卡片（零改上游构建产物）。"""
    return Response(_DISPATCH_JS, media_type="application/javascript; charset=utf-8",
                    headers={"Cache-Control": "no-cache"})


@router.get("/dsbot/zk-brand.js")
def zk_brand_js():
    """同源外部脚本：全局文本节点与属性品牌覆写（Chief->CEO，DS BOT->CHT-BOT）。"""
    return Response(_BRAND_JS, media_type="application/javascript; charset=utf-8",
                    headers={"Cache-Control": "no-cache"})


@router.get("/dsbot/zk-local-agent.js")
def zk_local_agent_js():
    """批注 5/6 增量：原生 Local agent 弹窗增加设备选择与已装 Agent 勾选。"""
    p = ROOT / "web" / "zk-local-agent.js"
    return Response(p.read_text(encoding="utf-8") if p.exists() else "",
                    media_type="application/javascript; charset=utf-8",
                    headers={"Cache-Control": "no-cache"})


@router.get("/dsbot/zk-settings-sync.js")
def zk_settings_sync_js():
    """双链同步：右栏 iframe 接收后台设置中心下发的实时配置快照。"""
    p = ROOT / "web" / "zk-settings-sync.js"
    return Response(p.read_text(encoding="utf-8") if p.exists() else "",
                    media_type="application/javascript; charset=utf-8",
                    headers={"Cache-Control": "no-cache"})


def _inject_unified_script(html: str) -> str:
    if "zk-unified-auth.js" in html or "</head>" not in html:
        return html
    tags = ('<link rel="icon" href="/static/logo.png">'
            '<link rel="stylesheet" href="/static/zk-brand-override.css?v=0.1.9-r2">'
            '<script src="/dsbot/zk-unified-auth.js" data-zk-unified-auth></script>'
            '<script src="/dsbot/zk-dispatch.js" data-zk-dispatch></script>'
            '<script src="/dsbot/zk-brand.js" data-zk-brand></script>'
            '<script src="/dsbot/zk-local-agent.js" data-zk-local-agent></script>'
            '<script src="/dsbot/zk-settings-sync.js" data-zk-settings-sync></script></head>')
    return html.replace("</head>", tags, 1)


def _host_cookie_name(base: str) -> str:
    """对齐原生 app/src/frame-navigation.mjs:hostAuthCookieName 的 Cookie 命名。

    HTTP 用 url.host（含端口），HTTPS 用 url.origin；不同 Host 端口得到不同 Cookie 名，
    因此多角色 Host 在同一浏览器 origin 下可以各自独立鉴权、互不串号。
    """
    u = urlparse(base or "")
    authority = u.netloc if u.scheme == "http" else u.origin
    digest = hashlib.sha256(authority.encode("utf-8")).digest()
    return "dsh-auth-" + base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def state() -> dict:
    return dict(_STATE)


def available() -> bool:
    return bool(_STATE.get("ready") and _STATE.get("base"))


async def _read_lines(proc: subprocess.Popen) -> None:
    loop = asyncio.get_running_loop()
    try:
        while True:
            line = await loop.run_in_executor(None, proc.stdout.readline)
            if not line:
                break
            line = line.decode("utf-8", "replace").strip()
            if line.startswith("DSBOT_MSG "):
                try:
                    msg = json.loads(line[len("DSBOT_MSG "):])
                except Exception:
                    continue
                if msg.get("type") == "ready":
                    url = urlparse(msg.get("url") or "")
                    token = dict(parse_qsl(url.query)).get("token", "")
                    _STATE.update({
                        "base": f"{url.scheme}://{url.netloc}",
                        "token": token,
                        "ready": True,
                        "pid": proc.pid,
                        "injections": msg.get("injections") or [],
                        "error": "",
                    })
                elif msg.get("type") == "fatal":
                    _STATE["error"] = str(msg.get("error") or msg)
            elif line.startswith("DSBOT_EXIT "):
                _STATE["ready"] = False
    except asyncio.CancelledError:
        return
    except Exception as e:  # pragma: no cover
        _STATE["error"] = str(e)
    finally:
        if proc.poll() is not None:
            _STATE["ready"] = False


async def start(data_dir: str | Path | None = None) -> dict:
    """随章鱼中控台 lifespan 启动 DS-Bot 原生 Host。缺源码或依赖时安全降级，不影响主服务。

    项目工作空间切换时传入 data_dir，使 chief Host 指向该项目的独立 DSH_HOME。
    """
    global _PROC, _READER
    async with _LOCK:
        if available() and (data_dir is None or _STATE.get("data_dir") == str(data_dir)):
            return state()
        if available() and data_dir is not None and _STATE.get("data_dir") != str(data_dir):
            # 目录不同则先停旧实例，避免误判复用
            await stop()
        if not (LAUNCHER.exists() and HOST_ENTRY.exists() and (UI_DIST / "index.html").exists()):
            _STATE["error"] = "DS-Bot 原生源码或构建产物缺失"
            return state()
        env = os.environ.copy()
        env.setdefault("ZK_DSBOT_PORT", "0")
        env["ZK_DSBOT_DATA"] = str(data_dir or env.get("ZK_DSBOT_DATA") or (ROOT / "data" / "dsbot-home"))
        _STATE["data_dir"] = env["ZK_DSBOT_DATA"]
        try:
            _PROC = subprocess.Popen(
                ["node", str(LAUNCHER)],
                cwd=str(ROOT), env=env,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=False, start_new_session=True,
            )
            _READER = asyncio.create_task(_read_lines(_PROC))
            for _ in range(90):  # 最多等待 45s
                if available() or _PROC.poll() is not None:
                    break
                await asyncio.sleep(0.5)
            if not available():
                _STATE["error"] = _STATE.get("error") or "DS-Bot Host 未在 45s 内就绪"
        except Exception as e:
            _STATE["error"] = str(e)
        return state()


async def stop() -> None:
    global _PROC, _READER
    if _READER:
        _READER.cancel()
        _READER = None
    if _PROC:
        import signal
        try:
            os.killpg(os.getpgid(_PROC.pid), signal.SIGTERM)
        except Exception:
            try:
                _PROC.terminate()
            except Exception:
                pass
        try:
            await asyncio.to_thread(_PROC.wait, 5)
        except Exception:
            try:
                os.killpg(os.getpgid(_PROC.pid), signal.SIGKILL)
            except Exception:
                try:
                    _PROC.kill()
                except Exception:
                    pass
        _PROC = None
    _STATE.update({"ready": False, "base": "", "token": ""})


@router.get("/api/dsbot/status")
def dsbot_status():
    s = state()
    return {"ok": s["ready"], "version": s["version"], "pid": s["pid"],
            "entry": "/dsbot/" if s["ready"] else "", "error": s["error"]}


@router.get("/dsbot")
def dsbot_root_redirect():
    return RedirectResponse("/dsbot/")


@router.api_route("/api/ui-plugins/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
async def dsbot_ui_plugins_alias(path: str, request: Request):
    """DS-Bot 原生前端使用根路径 /api/ui-plugins/*，在此同源映射到对应原生 Host。

    多 Host 角色池下按 Referer 中的 /dsbot/hosts/<role>/ 分发，保证每个角色都能
    加载自己 <DSH_HOME>/ui-plugins/ 下的原生插件；无角色来源时保持 chief 原行为。
    """
    target_state = _STATE
    ref = request.headers.get("referer", "")
    m = re.search(r"/dsbot/hosts/([a-z][a-z0-9-]{0,23})/", ref)
    if m:
        from . import dsbot_fleet
        host = dsbot_fleet.get(m.group(1))
        if host and host.state.get("ready"):
            target_state = host.state
    return await proxy_to(target_state, "api/ui-plugins/" + path, request,
                          prefix="/dsbot" if target_state is _STATE else f"/dsbot/hosts/{m.group(1)}")


@router.api_route("/dsbot/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
async def dsbot_proxy(path: str, request: Request):
    """同源代理 DS-Bot 原生静态页面、API 与事件流；自动携带 Host 访问 token。"""
    return await proxy_to(_STATE, path, request, "/dsbot")


async def proxy_to(host_state: dict, path: str, request: Request, prefix: str = "/dsbot"):
    """通用原生 Host 同源代理（方案 A 多 Host 角色池复用；chief 行为保持不变）。"""
    if not (host_state.get("ready") and host_state.get("base")):
        return Response(
            content=f"DS-Bot 原生服务尚未就绪：{host_state.get('error') or '正在启动…'}",
            status_code=503, media_type="text/plain; charset=utf-8",
        )
    base = host_state["base"]
    q = dict(parse_qsl(request.url.query, keep_blank_values=True))
    # Host 仅在「缺少该 Host 自己的鉴权 Cookie」时用一次性 token 签发 dsh-auth-* Cookie；
    # 原生 Cookie 名按 Host authority 哈希，精确匹配可避免多角色 Host 串号与重复 303。
    expected_cookie = _host_cookie_name(base)
    has_auth_cookie = expected_cookie in request.cookies
    if not q.get("token") and not has_auth_cookie and host_state.get("token"):
        q["token"] = host_state["token"]
    target = f"{base}/{path}"
    if q:
        target += "?" + urlencode(q)
    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_HEADERS}
    headers["accept-encoding"] = "identity"
    body = await request.body() if request.method not in ("GET", "HEAD") else b""

    # 统一登录：DS-Bot 原生 cloud-auth-* 与 state.cloudAuth 在代理层映射到章鱼中控台身份
    endpoint = ""
    if (path == "api/bot" or path.endswith("/api/bot")) and body:
        try:
            payload = json.loads(body)
            if isinstance(payload, dict) and isinstance(payload.get("endpoint"), str):
                endpoint = payload["endpoint"]
        except Exception:
            pass
    _CLOUD_ENDPOINTS = {"cloud-auth-status", "cloud-auth-start", "cloud-auth-cancel",
                        "cloud-auth-complete", "cloud-auth-signout"}
    if endpoint in _CLOUD_ENDPOINTS:
        view = unified_cloud_auth(request)
        resp = Response(json.dumps({"ok": True, "value": view}), media_type="application/json")
        if endpoint == "cloud-auth-signout":
            resp.headers.append("set-cookie", f"{ZK_AUTH_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax")
        return resp

    # 章鱼小店：仅 Chief 主会话的中文指令走后台自动派单；其他项目/原生群聊 100% 透传
    zk_dispatch = None
    if prefix == "/dsbot" and endpoint == "send":
        try:
            from . import dispatch as _dispatch
            inner = payload.get("payload") if isinstance(payload, dict) else {}
            sid = str((inner or {}).get("sessionId") or "")
            if not _CHIEF_MAIN_SESSION or (sid and sid != _CHIEF_MAIN_SESSION):
                pass  # 非店长总管会话：走 DSH BOT 原生功能，互不干扰
            else:
                parsed = _dispatch.parse_dispatch((inner or {}).get("text") or "") if isinstance(inner, dict) else None
                if parsed:
                    zk_dispatch = await _dispatch.dispatch(parsed[0], parsed[1])
        except Exception as e:
            zk_dispatch = {"ok": False, "error": str(e), "role": "", "role_cn": "", "instruction": "", "reply": ""}

    client = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=10.0), follow_redirects=False)
    try:
        req_up = client.build_request(request.method, target, headers=headers, content=body)
        upstream = await client.send(req_up, stream=True)
        resp_headers = {k: v for k, v in upstream.headers.items() if k.lower() not in HOP_HEADERS}

        # 批注 5/6：原生 local-agents 按当前选中设备与勾选结果返回真实探测到的 Agent
        if endpoint == "local-agents" and upstream.status_code == 200:
            from . import cli_agents
            bound = cli_agents.local_agents_for_binding()
            if bound is not None:
                raw = await upstream.aread()
                await upstream.aclose()
                await client.aclose()
                try:
                    data = json.loads(raw)
                    if isinstance(data, dict) and isinstance(data.get("value"), dict):
                        data["value"]["detected"] = bound
                    return Response(json.dumps(data, ensure_ascii=False), status_code=200,
                                    headers=resp_headers, media_type="application/json")
                except Exception:
                    pass
                return Response(raw, status_code=200, headers=resp_headers,
                                media_type="application/json")

        # state 响应补丁：把原生 cloudAuth 视图替换为章鱼中控台统一账号视图
        if endpoint == "state" and upstream.status_code == 200:
            raw = await upstream.aread()
            await upstream.aclose()
            await client.aclose()
            try:
                data = json.loads(raw)
                if isinstance(data, dict) and isinstance(data.get("value"), dict):
                    data["value"]["cloudAuth"] = unified_cloud_auth(request)
                    _remember_main_session(data["value"])
                return Response(json.dumps(data), status_code=200, media_type="application/json")
            except Exception:
                return Response(raw, status_code=200, media_type="application/json")

        if zk_dispatch is not None and upstream.status_code == 200:
            raw = await upstream.aread()
            await upstream.aclose()
            await client.aclose()
            try:
                data = json.loads(raw)
                if isinstance(data, dict):
                    data["zkDispatch"] = zk_dispatch
                    return Response(json.dumps(data, ensure_ascii=False), status_code=200,
                                    headers=resp_headers, media_type="application/json")
            except Exception:
                pass
            return Response(raw, status_code=200, headers=resp_headers, media_type="application/json")

        # 原生 index.html 追加统一登录入口与品牌覆写（只增不减，不改上游构建产物）
        ctype = upstream.headers.get("content-type", "")
        if ctype.startswith("text/html") and (path in ("", "index.html") or path.endswith("/index.html")):
            raw = await upstream.aread()
            await upstream.aclose()
            await client.aclose()
            html = _brandify_text(_inject_unified_script(raw.decode("utf-8", "replace")))
            resp_headers["Cache-Control"] = "no-cache"
            return Response(html, status_code=upstream.status_code, headers=resp_headers, media_type=ctype)
        # 原生静态 JS/CSS 的品牌串统一为 CHT-BOT（小写 ds-bot 标识与 JSON 业务数据零改动）
        if ctype.startswith(("application/javascript", "text/javascript", "text/css")):
            raw = await upstream.aread()
            await upstream.aclose()
            await client.aclose()
            resp_headers["Cache-Control"] = "no-cache"
            text = _brandify_text(raw.decode("utf-8", "replace"))
            return Response(text, status_code=upstream.status_code, headers=resp_headers, media_type=ctype)
        loc = resp_headers.get("location") or resp_headers.get("Location")
        if loc:
            if loc.startswith("./"):
                resp_headers["location"] = prefix + "/" + loc[2:]
            elif loc.startswith(base):
                resp_headers["location"] = prefix + loc[len(base):]
            elif loc.startswith("/"):
                resp_headers["location"] = prefix + loc
        # index.html 注入 owner 访问快照，避免浏览器缓存旧 token
        if path in ("", "index.html") or (path.startswith("assets/") and "index" in path):
            resp_headers["Cache-Control"] = "no-cache"
        if upstream.headers.get("content-type", "").startswith("text/event-stream"):
            resp_headers["Cache-Control"] = "no-cache"
            resp_headers["X-Accel-Buffering"] = "no"
        return StreamingResponse(
            _iter(upstream, client),
            status_code=upstream.status_code,
            headers=resp_headers,
            media_type=upstream.headers.get("content-type"),
        )
    except Exception as e:
        await client.aclose()
        return Response(f"DS-Bot 代理异常：{e}", status_code=502, media_type="text/plain; charset=utf-8")


async def _iter(upstream: httpx.Response, client: httpx.AsyncClient):
    try:
        async for chunk in upstream.aiter_raw():
            if chunk:
                yield chunk
    finally:
        await upstream.aclose()
        await client.aclose()
