/* 中控台前端：WebSocket 实时状态 + 桌面墙/数据看板双视图 + 群控 + 任务流。*/
let password = sessionStorage.getItem('zk_password') || '';
let authToken = sessionStorage.getItem('zk_token') || '';   // 用户登录令牌（懒猪官报价器原生语义）
let setPage = 'overview'; // 后台设置当前页（提前声明，避免早期渲染 TDZ）
let zkFleetAdv = false, zkFleetSel = '', zkFleetSubTab = 'device'; // 方案 B：设备与远控简洁视图状态
window.zkAuthToken = authToken; // 同源 iframe 增量脚本读取（只增镜像）
let me = null;                                              // 当前登录用户
// V0.1.0：云服务器连接目标（空 = 本机中控台）
const CLOUD_BASE_KEY = 'zk_cloud_base';
const CLOUD_PASS_KEY = 'zk_cloud_pass';
const CLOUD_KEY_KEY = 'zk_cloud_api_key';       // 仅 sessionStorage，关标签页即清
const CLOUD_KEY_HEADER_KEY = 'zk_cloud_key_header';
function apiBase() { return localStorage.getItem(CLOUD_BASE_KEY) || ''; }
function currentPassword() { return localStorage.getItem(CLOUD_PASS_KEY) || password; }
function setCloudApiKey(key, header) {
  if (key) { sessionStorage.setItem(CLOUD_KEY_KEY, key); sessionStorage.setItem(CLOUD_KEY_HEADER_KEY, header || 'auto'); }
  else { sessionStorage.removeItem(CLOUD_KEY_KEY); sessionStorage.removeItem(CLOUD_KEY_HEADER_KEY); }
}
(function () {
  const orig = window.fetch.bind(window);
  window.fetch = function (url, opt) {
    let target = url;
    if (typeof url === 'string' && url.startsWith('/') && apiBase()) {
      target = apiBase().replace(/\/$/, '') + url;
    }
    // 已切换云服务器时自动注入 API Key（auto 同时带 Bearer 与 X-API-Key，兼容两种网关）
    const key = apiBase() ? sessionStorage.getItem(CLOUD_KEY_KEY) : '';
    if (key && typeof target === 'string' && target.includes('/api/')) {
      opt = Object.assign({}, opt || {});
      const h = Object.assign({}, opt.headers || {});
      const pref = sessionStorage.getItem(CLOUD_KEY_HEADER_KEY) || 'auto';
      if (pref !== 'x-api-key') h['Authorization'] = 'Bearer ' + key;
      if (pref !== 'bearer') h['X-API-Key'] = key;
      opt.headers = h;
    }
    return orig(target, opt);
  };
})();
let ws = null;
let state = { devices: [], tasks: [] };
window.zkState = state; // 同源 iframe 增量脚本读取设备清单（只增镜像）
let currentView = 'wall';           // wall=桌面墙（默认主界面） | deck=数据看板
let snapshotTick = 0;               // 预览图刷新计数，用于绕过缓存
var xSelectedId = null;             // 当前选中并直控的设备
var xExt = null;                    // 设置中心扩展数据（插件/Skill/模型供应商）
var xAttachments = [];              // DSH-Go 输入栏待发送附件
var xPermission = 'confirm';
var xPermissionLabel = {confirm: '🛡 先确认 ▾', auto: '🛡 自动执行 ▾', plan: '🛡 仅规划 ▾'};

function setPassword() { authOpen(); }

/* ---------- 用户登录/注册（懒猪官报价器登录系统原生语义移植） ---------- */
let authMode = 'login';
function authOpen(mode) {
  const g = document.getElementById('authGate');
  g.hidden = false;
  authTab(mode || 'login');   // 先同步落地默认页，避免用户点击被异步回填覆盖
  fetch('/api/auth/status').then(r => r.json()).then(d => {
    if (mode || authMode !== 'login') return;   // 用户已手动切换视图，不覆盖
    if (['agUser','agPass','agEmail','agCode','agNewPass']
        .some(id => (document.getElementById(id)?.value || '').trim())) return; // 已输入内容也不覆盖
    if (!d.has_users) authTab('reg');           // 仅首次无账号时默认落注册页
  }).catch(() => {});
}
function authTab(m) {
  authMode = m;
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
  show('agTabs', m !== 'forgot');
  show('agRowUser', m !== 'forgot');
  show('agRowPass', m !== 'forgot');
  show('agRowEmail', m !== 'login');
  show('agRowCode', m !== 'login');
  show('agRowNew', m === 'forgot');
  show('agLinkForgot', m === 'login');
  show('agLinkPwd', m !== 'forgot');
  show('agLinkBack', m === 'forgot');
  const tl = document.getElementById('agTabLogin'), tr = document.getElementById('agTabReg');
  if (tl) tl.classList.toggle('on', m === 'login');
  if (tr) tr.classList.toggle('on', m === 'reg');
  const sub = document.querySelector('#authGate [data-sub]');
  if (sub) sub.textContent = m === 'reg' ? '邮箱验证码激活后即可管理你的设备舰队'
                          : m === 'forgot' ? '输入绑定邮箱与验证码即可重置密码'
                          : '登录后管理你的设备舰队与 BOT 团队';
  document.getElementById('agGo').textContent = m === 'login' ? '登 录' : m === 'forgot' ? '重置密码' : '注 册';
  const purpose = m === 'forgot' ? 'reset' : 'register';
  if (agTimer && agTimerPurpose !== purpose) authStopTimer();
  const sendBtn = document.getElementById('agSend'), left = agCooldown[purpose] || 0;
  if (sendBtn) { sendBtn.disabled = left > 0; sendBtn.textContent = left > 0 ? `${left}s 后重发` : '发送验证码'; }
  const err = document.getElementById('agErr');
  err.textContent = ''; err.className = 'ag-err';
}
const EYE_ON = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 5.7A10.7 10.7 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a16 16 0 0 1-3.2 4"/><path d="M6.2 6.9A16.4 16.4 0 0 0 2 12s3.6 6.5 10 6.5c1.3 0 2.5-.3 3.6-.7"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
document.querySelectorAll('#authGate .ag-eye').forEach(b => { b.innerHTML = EYE_ON; b.title = '显示密码'; });
function authEye(id, btn) {
  const inp = document.getElementById(id);
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  btn.innerHTML = show ? EYE_OFF : EYE_ON;
  btn.title = show ? '隐藏密码' : '显示密码';
}
function authGo() { authMode === 'forgot' ? authForgotSubmit() : authSubmit(); }
var agTimer = null, agTimerPurpose = '', agCooldown = {};
function authStopTimer() { if (agTimer) clearInterval(agTimer); agTimer = null; agTimerPurpose = ''; }
function authStartTimer(purpose, left) {
  authStopTimer();
  const btn = document.getElementById('agSend');
  agTimerPurpose = purpose;
  const tick = () => {
    left--;
    if (left <= 0) { delete agCooldown[purpose]; authStopTimer(); btn.disabled = false; btn.textContent = '发送验证码'; return; }
    agCooldown[purpose] = left;
    btn.textContent = `${left}s 后重发`;
  };
  if (left > 0) { btn.disabled = true; btn.textContent = `${left}s 后重发`; agTimer = setInterval(tick, 1000); }
}
async function authSendCode() {
  const email = (document.getElementById('agEmail').value || '').trim();
  const btn = document.getElementById('agSend'), err = document.getElementById('agErr');
  err.textContent = '';
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) { err.textContent = '请输入正确的邮箱地址'; return; }
  btn.disabled = true; btn.textContent = '发送中…';
  const purpose = authMode === 'forgot' ? 'reset' : 'register';
  try {
    const r = await fetch('/api/auth/send-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, purpose }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { err.className = 'ag-err'; err.textContent = d.detail || '发送失败'; btn.disabled = false; btn.textContent = '发送验证码'; return; }
    err.className = 'ag-err ok';
    err.textContent = `验证码已发送至 ${email}（10 分钟内有效，注意查收垃圾邮件）`;
    setTimeout(() => { err.textContent = ''; err.className = 'ag-err'; }, 6000);
  } catch (e) { err.textContent = '网络错误：' + e; btn.disabled = false; btn.textContent = '发送验证码'; return; }
  authStartTimer(purpose, 60);
}
async function authSubmit() {
  const u = document.getElementById('agUser').value.trim();
  const p = document.getElementById('agPass').value;
  const err = document.getElementById('agErr');
  const body = { username: u, password: p };
  if (authMode === 'reg') {
    body.email = (document.getElementById('agEmail').value || '').trim();
    body.email_code = (document.getElementById('agCode').value || '').trim();
    if (!u || !p) { err.textContent = '请输入用户名和密码'; return; }
    if (!body.email) { err.textContent = '请输入邮箱（用于激活账号）'; return; }
    if (!body.email_code) { err.textContent = '请先获取并输入邮箱验证码'; return; }
  } else if (!u || !p) { err.textContent = '请输入用户名和密码'; return; }
  const url = authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      err.className = 'ag-err';
      err.textContent = (d.detail || '失败，请重试') + (authMode === 'login' ? '（注意浏览器是否自动填了旧账号，可用绑定邮箱找回密码）' : '');
      return;
    }
    authToken = d.token; window.zkAuthToken = authToken; me = d.user;
    sessionStorage.setItem('zk_token', authToken);
    sessionStorage.removeItem('zk_password');
    zkSyncAuthCookie();
    document.getElementById('authGate').hidden = true;
    xToast(`欢迎${authMode === 'reg' ? '，账号已激活创建' : ''}，${d.user.username}（${d.user.role === 'admin' ? '管理员' : '成员'}）`);
    password = ''; connect(); zkReloadBotFrame();
  } catch (e) { err.textContent = '网络错误：' + e; }
}
async function authForgotSubmit() {
  const email = (document.getElementById('agEmail').value || '').trim();
  const code = (document.getElementById('agCode').value || '').trim();
  const np = document.getElementById('agNewPass').value;
  const err = document.getElementById('agErr');
  if (!email) { err.textContent = '请输入绑定邮箱'; return; }
  if (!code) { err.textContent = '请先获取并输入验证码'; return; }
  if ((np || '').length < 6) { err.textContent = '新密码至少 6 位'; return; }
  try {
    const r = await fetch('/api/auth/reset-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code, new_password: np }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { err.className = 'ag-err'; err.textContent = d.detail || '重置失败'; return; }
    err.className = 'ag-err ok';
    err.textContent = '密码已重置，请用新密码登录';
    setTimeout(() => authTab('login'), 1200);
  } catch (e) { err.textContent = '网络错误：' + e; }
}
function authUsePwd() {
  const v = prompt('输入中控台访问口令（管理员通道）：', '');
  if (v === null) return;
  authToken = ''; window.zkAuthToken = ''; sessionStorage.removeItem('zk_token');
  password = v; sessionStorage.setItem('zk_password', v);
  zkSyncAuthCookie();
  document.getElementById('authGate').hidden = true;
  connect();
}
function authLogout() {
  authToken = ''; window.zkAuthToken = ''; password = ''; me = null;
  sessionStorage.removeItem('zk_token'); sessionStorage.removeItem('zk_password');
  zkSyncAuthCookie();
  authOpen('login');
  zkReloadBotFrame();
}
async function authBoot() {
  if (authToken) {
    try {
      const d = await (await fetch(`/api/auth/whoami?token=${encodeURIComponent(authToken)}`)).json();
      if (d.reason === 'ok') { me = d.user; zkSyncAuthCookie(); connect(); return; }
    } catch (e) { /* fallthrough */ }
    authToken = ''; window.zkAuthToken = ''; sessionStorage.removeItem('zk_token');
  }
  if (password) { zkSyncAuthCookie(); connect(); return; }   // 旧管理口令通道：会话里已有口令则直接进
  zkSyncAuthCookie();
  authOpen();
}

function switchView(view) {
  if (view === 'chat') { toggleRightPane(true); return; }
  currentView = view;
  const shell = document.getElementById('shell');
  if (shell) shell.classList.remove('expanded');
  const btn = document.getElementById('toggleRight');
  if (btn) btn.textContent = '⤢';
  document.querySelectorAll('.vt,.hdv').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.getElementById('view-wall').classList.toggle('active', view === 'wall');
  document.getElementById('view-deck').classList.toggle('active', view === 'deck');
  if (location.hash !== '#' + view) history.replaceState(null, '', '#' + view);
  render();
}

/** 顶栏图标：展开右栏（全宽专注） / 收起右栏（恢复双栏） */
function toggleRightPane(forceExpand) {
  const shell = document.getElementById('shell');
  const btn = document.getElementById('toggleRight');
  if (!shell) return;
  const expand = forceExpand === true ? true : !shell.classList.contains('expanded');
  shell.classList.toggle('expanded', expand);
  if (btn) btn.textContent = expand ? '⤡' : '⤢';
  if (expand) loadChat(); else render();
}

/** 章鱼中控台统一登录态 Cookie：CHT-BOT iframe 同源读取，使登录注册合成一个大系统 */
function zkSyncAuthCookie() {
  const v = authToken ? authToken : (password ? 'legacy:' + password : '');
  if (v) document.cookie = `zk_auth_token=${encodeURIComponent(v)}; path=/; SameSite=Lax`;
  else document.cookie = 'zk_auth_token=; path=/; Max-Age=0; SameSite=Lax';
}
function zkReloadBotFrame() {
  const f = document.getElementById('dsbotFrame');
  if (f) f.src = f.getAttribute('data-host-src') || f.src.split('?')[0];
}
window.addEventListener('message', e => {
  if (!e || !e.data || typeof e.data !== 'object') return;
  if (e.data.type === 'zk-unified-login') { authOpen('login'); return; }
  if (e.data.type === 'zk-unified-logout') { authLogout(); }
});

/** 顶栏图标：展开左栏 / 收起左栏（与右栏 ⤢ 对称，状态持久化） */
function toggleLeftPane(forceExpand) {
  const shell = document.getElementById('shell');
  const btn = document.getElementById('toggleLeft');
  if (!shell) return;
  const collapsed = forceExpand === true ? false : !shell.classList.contains('left-collapsed');
  shell.classList.toggle('left-collapsed', collapsed);
  if (btn) { btn.classList.toggle('on', collapsed); btn.textContent = collapsed ? '⇥' : '⇤'; }
  try { localStorage.setItem('zk_left_collapsed', collapsed ? '1' : '0'); } catch (e) {}
  if (!collapsed) render();
}

/** 恢复上次左栏折叠状态 */
function restoreLeftPane() {
  let v = '0';
  try { v = localStorage.getItem('zk_left_collapsed') || '0'; } catch (e) {}
  if (v === '1') toggleLeftPane(false);
}

function connect() {
  if (ws) ws.close();
  const base = apiBase();
  const u = base ? new URL(base) : null;
  const proto = (u ? u.protocol : location.protocol) === 'https:' ? 'wss' : 'ws';
  const host = u ? u.host : location.host;
  const pw = currentPassword();
  const q = authToken ? '?token=' + encodeURIComponent(authToken) : (pw ? '?password=' + encodeURIComponent(pw) : '');
  ws = new WebSocket(`${proto}://${host}/ws${q}`);
  const conn = document.getElementById('conn');
  const connText = document.getElementById('connText');
  ws.onopen = () => { conn.classList.add('on'); connText.textContent = '实时连接'; loadExt(); xLoadPaneWidth(); syncWatch(); loadHostBadge(); zkSyncSettingsToAgent(); };
  ws.onclose = () => { conn.classList.remove('on'); connText.textContent = '已断开·重连中'; setTimeout(connect, 3000); };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'config_sync') { zkRefreshFromServer(); }
    else if (msg.type === 'snapshot') { state.devices = msg.devices; state.tasks = msg.tasks; if (xExt) applyLiveFlags(); }
    else if (msg.type === 'device') {
      const i = state.devices.findIndex(d => d.id === msg.device.id);
      if (i >= 0) state.devices[i] = msg.device; else state.devices.push(msg.device);
    } else if (msg.type === 'device_added') { /* 等后续 device 消息带详情 */ }
    else if (msg.type === 'device_removed') { state.devices = state.devices.filter(d => d.id !== msg.device); }
    else if (msg.type === 'task') {
      const i = state.tasks.findIndex(t => t.id === msg.task.id);
      if (i >= 0) state.tasks[i] = msg.task; else state.tasks.push(msg.task);
      if (chatTaskIds.has(msg.task.id)) appendChatMsg(msg.task);
    }
    else if (msg.type === 'screen_frame') {
      const d = state.devices.find(x => x.id === msg.device_id);
      if (d) { d.live = true; d.frame = msg.frame; d.frame_w = msg.w; d.frame_h = msg.h; d.frame_ts = msg.ts; }
      if (xSelectedId === msg.device_id) {
        if (!document.getElementById('xLiveImg')) xRenderRemote();
        const img = document.getElementById('xLiveImg');
        if (img) img.src = msg.frame;
        const lag = Math.max(0, Math.round((Date.now() / 1000 - msg.ts) * 1000));
        const tag = document.querySelector('#xRmtScreen .live-badge');
        if (tag) tag.textContent = 'LIVE 真画面 · ' + lag + 'ms · 点击直控';
      }
      return; // 高频画面帧不触发整页重渲染，避免闪烁
    }
    else if (msg.type === 'cloud_link') { loadCloudLinks(); }
    else if (msg.type === 'cloud_relay') { /* 云端中继心跳，状态由 cloud_link 驱动 */ }
    else if (msg.type === 'update') { onUpdateEvent(msg); }
    else if (msg.type === 'bot_watchdog') { botOnWatchdog(msg); }
    else if (msg.type === 'bot_dispatch') { botTasksLoaded = false; if (botMode !== 'chat') botLoadTasks(true); }
    render();
  };
}

/* 50 台基线：单独维持一条轻量 watch 连接，让服务端知道正在观看哪台设备，
   从而实现按需推屏（无人观看时 Agent 自动降到保底帧率）。 */
let watchWs = null, watchedDevice = '';
function syncWatch() {
  const d = xSelectedId || '';
  if (!d || d === watchedDevice) return;
  watchedDevice = d;
  if (watchWs) { try { watchWs.close(); } catch (_) {} watchWs = null; }
  const base = apiBase();
  const u = base ? new URL(base) : null;
  const proto = (u ? u.protocol : location.protocol) === 'https:' ? 'wss' : 'ws';
  const host = u ? u.host : location.host;
  const pw = currentPassword();
  watchWs = new WebSocket(`${proto}://${host}/ws?watch=${encodeURIComponent(d)}${pw ? '&password=' + encodeURIComponent(pw) : ''}`);
  watchWs.onclose = () => { if (watchWs) { const same = watchedDevice; watchWs = null; watchedDevice = ''; setTimeout(() => { if (xSelectedId === same) syncWatch(); }, 3000); } };
  watchWs.onerror = () => {};
}

const P = () => { if (authToken) return `?token=${encodeURIComponent(authToken)}`; const pw = currentPassword(); return pw ? `?password=${encodeURIComponent(pw)}` : ''; };

async function power(id, action) {
  if (!confirm(`确认对 ${id} 执行「${action}」？`)) return;
  const r = await fetch(`/api/device/${id}/power/${action}${P()}`, { method: 'POST' });
  if (r.status === 401) { alert('口令错误'); return; }
}

async function powerAll(action) {
  if (!confirm(`确认对【全部设备】执行「${action}」？`)) return;
  for (const d of state.devices) {
    await fetch(`/api/device/${d.id}/power/${action}${P()}`, { method: 'POST' });
  }
}

function refreshSnapshots() {
  snapshotTick++;
  renderWall();
}

async function submitTask() {
  const body = {
    device_id: document.getElementById('taskDevice').value,
    title: document.getElementById('taskTitle').value || '未命名任务',
    command: document.getElementById('taskCmd').value,
    via: document.getElementById('taskVia').value,
    engine: document.getElementById('taskEngine') ? document.getElementById('taskEngine').value : 'auto',
    require_approval: document.getElementById('taskApproval').checked,
  };
  if (!body.device_id) { alert('请先选择设备'); return; }
  const r = await fetch(`/api/task${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (r.ok) { document.getElementById('taskTitle').value = ''; document.getElementById('taskCmd').value = ''; }
}

async function approve(id) {
  await fetch(`/api/task/${id}/approve${P()}`, { method: 'POST' });
}

function deviceClass(d) {
  return d.agent === 'busy' ? 'busy' : d.agent === 'online' ? 'online' : d.power === 'error' ? 'error' : 'offline';
}
function badgeOf(d) {
  return d.agent === 'busy' ? ['b-busy', '忙碌']
       : d.agent === 'online' ? ['b-on', '在线']
       : ['b-off', '离线'];
}

/* ---------- 硬件配置与内存实时占用（V0.1.0） ---------- */
function hwInfo(d) {
  const h = d.hardware || {};
  return {
    cpu: h.cpu || '—',
    cores: h.cores ? `${h.cores}核${h.threads ? '/' + h.threads + '线程' : ''}` : '',
    memGb: h.mem_total_gb ? `${h.mem_total_gb} GB` : (d.mem_total_mb ? (d.mem_total_mb / 1024).toFixed(1) + ' GB' : ''),
    diskGb: h.disk_total_gb ? `${h.disk_total_gb} GB` : '',
    gpu: h.gpu || '',
    osFull: h.os || d.os || '',
    ip: h.ip || d.ip || '',
  };
}
function meterColor(p) {
  return p == null ? '#6f7fa9' : p >= 85 ? '#ff8a94' : p >= 60 ? '#f6c76b' : '#6ee7a8';
}
function memText(d) {
  if (d.mem == null) return '等待 Agent 上报';
  const used = d.mem_used_mb ? `${(d.mem_used_mb / 1024).toFixed(1)}G` : '';
  const total = d.mem_total_mb ? `${(d.mem_total_mb / 1024).toFixed(1)}G` : (hwInfo(d).memGb || '');
  return `${Number(d.mem).toFixed(0)}%${used || total ? ' · ' + used + (used && total ? '/' : '') + total : ''}`;
}
function hwMeterHtml(d) {
  const hw = hwInfo(d);
  const cpu = d.cpu == null ? null : Number(d.cpu);
  const mem = d.mem == null ? null : Number(d.mem);
  const disk = d.disk_percent == null ? null : Number(d.disk_percent);
  return `<div class="hw-strip" title="点击查看完整硬件配置">
      <div class="hw-spec">${escapeHtml(hw.cpu === '—' ? '硬件待上报' : hw.cpu)}${hw.cores ? ' · ' + escapeHtml(hw.cores) : ''}${hw.memGb ? ' · 内存 ' + escapeHtml(hw.memGb) : ''}${hw.gpu ? ' · ' + escapeHtml(hw.gpu) : ''}</div>
      <div class="hw-meters">
        <span class="hm" title="CPU 实时占用"><i>CPU</i><u><b style="width:${cpu ?? 0}%;background:${meterColor(cpu)}"></b></u><em>${cpu == null ? '—' : cpu.toFixed(0) + '%'}</em></span>
        <span class="hm" title="内存实时占用 ${escapeHtml(memText(d))}"><i>内存</i><u><b style="width:${mem ?? 0}%;background:${meterColor(mem)}"></b></u><em>${escapeHtml(memText(d))}</em></span>
        ${disk != null ? `<span class="hm" title="磁盘占用"><i>磁盘</i><u><b style="width:${disk}%;background:${meterColor(disk)}"></b></u><em>${disk.toFixed(0)}%</em></span>` : ''}
      </div>
    </div>`;
}

function xHwBarHtml(d) {
  const hw = hwInfo(d);
  return `<span class="hwb-item"><b>CPU</b> ${escapeHtml(hw.cpu)}${hw.cores ? ' (' + escapeHtml(hw.cores) + ')' : ''} <em>${d.cpu == null ? '—' : Number(d.cpu).toFixed(0) + '%'}</em></span>
    <span class="hwb-item"><b>内存</b> ${escapeHtml(hw.memGb || '—')} <em>${escapeHtml(memText(d))}</em></span>
    ${hw.diskGb ? `<span class="hwb-item"><b>磁盘</b> ${escapeHtml(hw.diskGb)} <em>${d.disk_percent == null ? '—' : Number(d.disk_percent).toFixed(0) + '%'}</em></span>` : ''}
    ${hw.gpu ? `<span class="hwb-item"><b>GPU</b> ${escapeHtml(hw.gpu)}</span>` : ''}
    <span class="hwb-detail">查看硬件详情 ›</span>`;
}

function xShowHwDetail() {
  const d = state.devices.find(x => x.id === xSelectedId);
  if (!d) return;
  const hw = hwInfo(d);
  const rows = [
    ['设备名称', d.name], ['设备 ID / 角色', `${d.id} · ${d.role}`],
    ['操作系统', hw.osFull], ['CPU 型号', hw.cpu],
    ['CPU 核心 / 线程', hw.cores || '—'], ['内存容量', hw.memGb || '—'],
    ['磁盘容量', hw.diskGb || '—'], ['显卡 GPU', hw.gpu || '—'],
    ['内网 IP', hw.ip || '—'], ['Agent 版本', (d.hardware && d.hardware.agent_version) || '—'],
    ['CPU 实时占用', d.cpu == null ? '—' : Number(d.cpu).toFixed(1) + '%'],
    ['内存实时占用', escapeHtml(memText(d))],
    ['磁盘实时占用', d.disk_percent == null ? '—' : Number(d.disk_percent).toFixed(1) + '%'],
    ['最近心跳', d.last_heartbeat ? new Date(d.last_heartbeat).toLocaleString() : '从未上报'],
  ];
  document.getElementById('xHwTitle').textContent = `${d.name} · 硬件配置与实时状态`;
  document.getElementById('xHwBody').innerHTML =
    `<div class="hw-grid">${rows.map(([k, v]) => `<div><label>${escapeHtml(k)}</label><span>${v}</span></div>`).join('')}</div>
     <div class="hw-live">${hwMeterHtml(d)}</div>`;
  document.getElementById('xHwModal').hidden = false;
}

/* ---------- 视图 C：桌面预览墙 ---------- */
function renderWall() {
  const grid = document.getElementById('wallGrid');
  grid.innerHTML = state.devices.map(d => {
    const cls = deviceClass(d);
    const [bcls, btxt] = badgeOf(d);
    const liveOn = d.agent === 'online' || d.power === 'on';
    const aiOperating = d.agent === 'busy';
    let preview;
    if (d.snapshot_url) {
      const sep = d.snapshot_url.includes('?') ? '&' : '?';
      const src = `${d.snapshot_url}${sep}_=${snapshotTick}`;
      preview = `<img src="${escapeAttr(src)}" alt="桌面画面" onerror="this.style.display='none'">`;
    } else {
      preview = '';
    }
    return `<div class="wcard ${cls} ${xSelectedId === d.id ? 'selected' : ''}" onclick="xSelectDev('${escapeAttr(d.id)}')">
      <div class="preview">
        <div class="ph"><span class="mon">🖥️</span><span>点击卡片 → 下方直控桌面</span></div>
        ${preview}
        <span class="live ${liveOn ? 'on' : ''}">${liveOn ? 'LIVE' : 'OFFLINE'}</span>
        ${aiOperating ? '<span class="ai-tag">✦ AI 操作中</span>' : ''}
      </div>
      <div class="wcard-body">
        <div class="wcard-head"><h3>${escapeHtml(d.name)}</h3><span class="badge ${bcls}">${btxt}</span></div>
        <div class="wmeta"><b>${d.id}</b> · ${d.os} · ${d.role}${d.task ? ' · 任务 '+escapeHtml(d.task) : ''}</div>
        ${engineTags(d.id)}
        ${hwMeterHtml(d)}
        <div class="wactions">
          <button class="on" onclick="event.stopPropagation();power('${d.id}','on')">开机</button>
          <button class="off" onclick="event.stopPropagation();power('${d.id}','off')">关机</button>
          <button onclick="event.stopPropagation();power('${d.id}','reboot')">重启</button>
          <button onclick="event.stopPropagation();power('${d.id}','status')">查状态</button>
        </div>
      </div>
    </div>`;
  }).join('') || emptyHint();
}

/* ---------- 视图 A：深色驾驶舱数据看板 ---------- */
function renderDeck() {
  const grid = document.getElementById('deckGrid');
  grid.innerHTML = state.devices.map(d => {
    const cls = deviceClass(d);
    const [bcls, btxt] = badgeOf(d);
    const hb = d.last_heartbeat ? new Date(d.last_heartbeat).toLocaleTimeString() : '从未上报';
    return `<div class="dev ${cls}">
      <h3>${escapeHtml(d.name)} <span class="badge ${bcls}">${btxt}</span></h3>
      <div class="meta">
        <b>电源</b> ${d.power}　<b>角色</b> ${d.role}　<b>系统</b> ${d.os}<br>
        <b>心跳</b> ${hb}${d.task ? '　<b>任务</b> '+escapeHtml(d.task) : ''}
      </div>
      <div class="meta" style="font-size:11px;opacity:.85">${escapeHtml(hwInfo(d).cpu)} ${hwInfo(d).cores ? '· ' + escapeHtml(hwInfo(d).cores) : ''}${hwInfo(d).memGb ? ' · ' + escapeHtml(hwInfo(d).memGb) : ''}${hwInfo(d).gpu ? ' · ' + escapeHtml(hwInfo(d).gpu) : ''}</div>
      ${engineTags(d.id)}
      <div class="meta">CPU ${d.cpu == null ? '—' : Number(d.cpu).toFixed(0) + '%'}</div><div class="bar"><i style="width:${d.cpu ?? 0}%;background:${meterColor(d.cpu)}"></i></div>
      <div class="meta">内存 ${escapeHtml(memText(d))}</div><div class="bar"><i style="width:${d.mem ?? 0}%;background:${meterColor(d.mem)}"></i></div>
      ${d.disk_percent != null ? `<div class="meta">磁盘 ${Number(d.disk_percent).toFixed(0)}%</div><div class="bar"><i style="width:${d.disk_percent}%;background:${meterColor(d.disk_percent)}"></i></div>` : ''}
      ${d.note ? `<div class="note">${escapeHtml(d.note)}</div>` : ''}
      <div class="actions">
        <button class="on" onclick="power('${d.id}','on')">开机</button>
        <button class="off" onclick="power('${d.id}','off')">关机</button>
        <button onclick="power('${d.id}','reboot')">重启</button>
        <button onclick="power('${d.id}','status')">查状态</button>
      </div>
    </div>`;
  }).join('') || emptyHint();
}

function emptyHint() {
  return '<p style="color:var(--fg3)">还没有设备，先把 config/devices.example.yaml 复制为 devices.yaml 并填写。</p>';
}

/* ---------- 共用：统计 + 任务流 + 设备下拉 ---------- */
function render() {
  const devs = state.devices;
  document.getElementById('sTotal').textContent = devs.length;
  document.getElementById('sOnline').textContent = devs.filter(d => d.agent === 'online').length;
  document.getElementById('sOff').textContent = devs.filter(d => d.agent === 'offline').length;
  document.getElementById('sBusy').textContent = devs.filter(d => d.agent === 'busy').length;
  document.getElementById('sTask').textContent = state.tasks.length;

  renderWall();
  renderDeck();
  xRenderRemote();
  refreshChatDevs();

  const sel = document.getElementById('taskDevice');
  const cur = sel.value;
  sel.innerHTML = '<option value="">选择设备…</option>' + devs.map(d =>
    `<option value="${d.id}" ${d.id === cur ? 'selected' : ''}>${escapeHtml(d.name)}</option>`).join('');

  const label = { pending:'待审批', approved:'已批准', running:'执行中', done:'完成', failed:'失败', rejected:'已拒绝' };
  document.getElementById('taskList').innerHTML = state.tasks.slice().reverse().map(t =>
    `<div class="task">
      <span class="st st-${t.state}">${label[t.state] || t.state}</span>
      <b>${escapeHtml(t.title)}</b>
      <span style="color:var(--fg3)">${t.device_id} · ${t.via}</span>
      ${t.result ? `<span style="color:var(--fg2)">${escapeHtml(t.result.slice(0,80))}</span>` : ''}
      ${t.state === 'pending' ? `<button onclick="approve('${t.id}')">✓ 审批通过</button>` : ''}
    </div>`).join('') || '<p style="color:var(--fg3)">暂无任务。</p>';
  if (typeof setPage !== 'undefined' && setPage === 'fleet' && !zkFleetAdv) zkRenderFleetB();
}

/* ---------- 语音入口（V0.04，浏览器原生 Web Speech API） ---------- */
let recognition = null;
let voiceOn = false;

function toggleVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { alert('当前浏览器不支持语音识别，请用 Chrome 或 Edge'); return; }
  if (voiceOn) { stopVoice(); return; }
  recognition = new SR();
  recognition.lang = 'zh-CN';
  recognition.interimResults = true;
  recognition.continuous = false;
  const btn = document.getElementById('micBtn');
  recognition.onstart = () => { voiceOn = true; btn.classList.add('listening'); btn.textContent = '🎤 聆听中…'; };
  recognition.onresult = (e) => {
    let txt = '';
    for (let i = 0; i < e.results.length; i++) txt += e.results[i][0].transcript;
    document.getElementById('taskTitle').value = txt;
    const chat = document.getElementById('chatText');
    if (chat) { chat.value = (chat.value ? chat.value + ' ' : '') + txt; chat.focus(); }
    else document.getElementById('taskTitle').focus();
  };
  recognition.onerror = (e) => { alert('语音识别失败：' + e.error); stopVoice(); };
  recognition.onend = () => { stopVoice(); };
  try { recognition.start(); } catch (err) { alert('启动语音失败：' + err); }
}

function stopVoice() {
  voiceOn = false;
  if (recognition) { try { recognition.stop(); } catch (e) {} recognition = null; }
  const btn = document.getElementById('micBtn');
  if (btn) { btn.classList.remove('listening'); btn.textContent = '🎤 语音'; }
}

/* ---------- 设置抽屉（V0.03） ---------- */
let cfgCache = null;

async function openSettings() {
  document.getElementById('settingsMask').classList.add('open');
  document.getElementById('saveMsg').textContent = '';
  try {
    const r = await fetch(`/api/config${P()}`);
    if (r.status === 401) { document.getElementById('saveMsg').textContent = '口令错误，请重新输入'; if (!password) setPassword(); return; }
    cfgCache = await r.json();
    renderSettings();
    loadQr();
  } catch (e) {
    document.getElementById('saveMsg').textContent = '配置加载失败：' + e;
  }
}

function closeSettings() {
  const doClose = () => { document.getElementById('settingsMask').classList.remove('open'); setDirty = false; };
  if (setDirty) {
    let m = document.getElementById('nativeModal');
    if (!m) {
      m = document.createElement('div'); m.id = 'nativeModal'; m.className = 'hw-modal';
      m.innerHTML = '<div class="hw-dialog"><div class="hw-dialog-head"><h3></h3><button onclick="document.getElementById(\'nativeModal\').hidden=true">✕</button></div><div class="hw-dialog-body"></div></div>';
      document.body.appendChild(m);
    }
    m.querySelector('.hw-dialog-body').innerHTML = '<p>设置有未保存的修改，离开将丢失。</p>';
    m.querySelector('.hw-dialog-head h3').textContent = '未保存的修改';
    const acts = document.createElement('div');
    acts.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
    acts.innerHTML = '<button class="mini" id="svKeep">继续编辑</button><button class="mini btn-ok" id="svLeave">放弃离开</button>';
    m.querySelector('.hw-dialog-body').appendChild(acts);
    m.hidden = false;
    document.getElementById('svKeep').onclick = () => { m.hidden = true; };
    document.getElementById('svLeave').onclick = () => { m.hidden = true; doClose(); };
    return;
  }
  document.getElementById('settingsMask').classList.remove('open');
}

/* ---------- 未保存修改跟踪（DSH Bot SettingsNavigation 原生逻辑）---------- */
let setDirty = false;
function markSetDirty() { setDirty = true; }
document.getElementById('settingsMask')?.addEventListener('input', e => {
  if (e.target.closest('.c-main')) markSetDirty();
});
document.getElementById('settingsMask')?.addEventListener('change', e => {
  if (e.target.closest('.c-main')) markSetDirty();
});

function renderSettings() {
  const c = cfgCache;
  // token：只显示是否已配置，输入框留空表示不改
  document.getElementById('tokenList').innerHTML = c.devices.map(d => {
    const t = c.power_tokens[d.id] || { configured: false, env_key: '' };
    return `<div class="cfg-item">
      <span class="nm">${escapeHtml(d.name)}</span>
      <span class="st ${t.configured ? 'st-yes' : 'st-no'}">${t.configured ? '已配置' : '未配置'}</span>
      <input type="password" data-token="${d.id}" placeholder="${t.configured ? '留空不改' : '粘贴开机卡 token'}" autocomplete="off">
    </div>`;
  }).join('') || '<p class="cfg-tip">还没有设备。</p>';

  const d = c.dsh || {};
  document.getElementById('cfgDshOn').checked = !!d.enabled;
  document.getElementById('cfgDshKey').value = '';
  document.getElementById('cfgDshKeyHint').textContent = d.api_key_configured ? '✓ 已配置（留空不改）' : '未配置';
  document.getElementById('cfgPassword').value = '';
  loadModelHub(d.model);
  loadRemoteNative();
  loadPlugins();
  if (typeof setPage !== 'undefined' && setPage === 'fleet' && !zkFleetAdv) zkRenderFleetB();
}

async function loadPlugins() {
  const box = document.getElementById('pluginList');
  try {
    const r = await fetch(`/api/plugins${P()}`);
    if (!r.ok) { box.innerHTML = '<p class="cfg-tip">插件清单加载失败</p>'; return; }
    const data = await r.json();
    box.innerHTML = data.plugins.map(pl => `
      <div class="cfg-item plugin-item">
        <div class="row1">
          <span class="pname">${escapeHtml(pl.name)}</span>
          <span class="kind ${pl.kind === 'skill' ? 'skill' : ''}">${({mcp:'MCP',agent:'驾驶员',tool:'工具',skill:'Skill',bot:'BOT'})[pl.kind] || '插件'}</span>
        </div>
        <div class="pdesc">${escapeHtml(pl.desc)}</div>
        <div class="prow">
          <input type="text" data-path="${escapeAttr(pl.key)}" placeholder="${escapeAttr(pl.hint || '包路径（可选）')}">
          <button class="deploy" data-deploy="${escapeAttr(pl.key)}" onclick="configurePluginAll('${escapeAttr(pl.key)}')">⚡ 一键配置到所有 Agent</button>
        </div>
      </div>`).join('');
  } catch (e) {
    box.innerHTML = '<p class="cfg-tip">插件清单加载失败：' + escapeHtml(e) + '</p>';
  }
}

async function deployPlugin(btn) {
  const key = btn.dataset.deploy;
  const input = document.querySelector(`[data-path="${CSS.escape ? CSS.escape(key) : key}"]`);
  const path = input ? input.value.trim() : '';
  btn.disabled = true; btn.textContent = '下发中…';
  const msg = document.getElementById('saveMsg');
  try {
    const r = await fetch(`/api/plugins/deploy${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, path }),
    });
    const d = await r.json();
    if (!r.ok) { msg.textContent = d.detail || '下发失败'; }
    else { msg.textContent = `✓ 已下发到 ${d.count} 台设备，Agent 领取后自动安装`; }
  } catch (e) {
    msg.textContent = '下发失败：' + e;
  } finally {
    btn.disabled = false; btn.textContent = '装到所有设备';
  }
}

function loadQr() {
  // 手机扫码打开控制台：优先用当前访问地址，保证扫出来就能连
  const url = location.origin + location.pathname;
  document.getElementById('qrUrl').textContent = url;
  const box = document.getElementById('qrBox');
  // /api/qr 已有 ?text= 参数，口令必须用 & 拼接，不能直接用 P()（它带 ? 前缀）
  const passParam = password ? `&password=${encodeURIComponent(password)}` : '';
  const src = `/api/qr?text=${encodeURIComponent(url)}${passParam}`;
  const img = new Image();
  img.onload = () => { box.innerHTML = ''; box.appendChild(img); };
  img.onerror = () => { box.textContent = '口令错误，请重新输入'; };
  img.src = src;
}

function copyText(text) {
  if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
  else { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); }
  const msg = document.getElementById('saveMsg');
  msg.textContent = '已复制：' + text;
}

async function saveSettings() {
  const pwd = document.getElementById('cfgPassword').value;
  const key = document.getElementById('cfgDshKey').value;
  const model = document.getElementById('cfgDshModel').value;
  const tokens = {};
  document.querySelectorAll('[data-token]').forEach(el => {
    if (el.value.trim()) tokens[el.dataset.token] = el.value.trim();
  });
  const payload = {
    password: pwd,
    power_tokens: tokens,
    dsh: {
      enabled: document.getElementById('cfgDshOn').checked,
      api_key: key,
      model: model,
    },
    // 设备清单不改：保持简洁；增删设备后续版本再做
  };
  const msg = document.getElementById('saveMsg');
  msg.textContent = '保存中…';
  try {
    const r = await fetch(`/api/config${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (r.status === 401) { msg.textContent = '口令错误'; return; }
    if (!r.ok) { msg.textContent = '保存失败：HTTP ' + r.status; return; }
    msg.textContent = '✓ 已保存，设置立即生效';
    // 若改了口令，前端内存里的旧口令失效，提示刷新
    if (pwd) { password = pwd; sessionStorage.setItem('zk_password', pwd); connect(); }
    cfgCache = await (await fetch(`/api/config${P()}`)).json();
    renderSettings();
  } catch (e) {
    msg.textContent = '保存失败：' + e;
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

const initialHash = location.hash;                          // 先记住，switchView 会改写 hash
switchView(initialHash === '#deck' ? 'deck' : 'wall');       // 支持 #deck / #wall 直达视图
if (initialHash === '#chat') toggleRightPane(true);          // #chat 直达即展开右栏
restoreLeftPane();                                          // 恢复上次左栏折叠状态
loadChat();                                                 // 右栏常驻，启动即加载对话历史
if (initialHash === '#settings') openSettings();             // 支持 #settings 直达设置
authBoot();                                                  // 登录/注册门：有令牌自动续登，无则弹门

// 手机 PWA：注册 Service Worker（离线也能打开外壳）
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

// ---------- 版本号与在线更新（V0.0.5） ----------
function showVer(v) {
  const el = document.getElementById('verBadge');
  if (el && v) el.textContent = v;
}

async function checkVersion() {
  try {
    const r = await fetch(`/api/version${P()}`);
    if (!r.ok) return;
    const d = await r.json();
    showVer(d.current);
    const sv = document.getElementById('setVer');
    if (sv) sv.textContent = d.current || '—';
    if (d.update_available && d.latest) {
      document.getElementById('updVer').textContent = d.latest;
      document.getElementById('updBanner').hidden = false;
    }
  } catch (e) { /* 离线时静默 */ }
}

function closeUpdateOverlay() {
  const ov = document.getElementById('updOverlay');
  if (ov) ov.hidden = true;
  const box = document.getElementById('updProgress');
  if (box) box.hidden = true;
}

async function startUpdate() {
  const banner = document.getElementById('updBanner');
  const box = document.getElementById('updProgress');
  const ov = document.getElementById('updOverlay');
  banner.hidden = true; box.hidden = false;
  if (ov) { ov.hidden = false; updateProgressUi(0, '正在连接更新服务…'); }
  const ver = document.getElementById('updVer');
  const cver = document.getElementById('updCardVer');
  if (cver && ver) cver.textContent = (document.getElementById('verBadge')?.textContent || '') + ' → ' + ver.textContent;
  const btn = document.getElementById('updCardBtn');
  if (btn) btn.hidden = true;
  try {
    const r = await fetch(`/api/update${P()}`, { method: 'POST' });
    if (!r.ok) {
      updateProgressUi(0, '更新请求被拒绝（HTTP ' + r.status + '），请检查访问口令');
      showUpdateClose();
    }
  } catch (e) {
    updateProgressUi(0, '更新请求失败：' + e);
    showUpdateClose();
  }
}

function showUpdateClose() {
  const btn = document.getElementById('updCardBtn');
  if (btn) btn.hidden = false;
}

function updateProgressUi(percent, message) {
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  const fill = document.getElementById('updFill');
  const text = document.getElementById('updText');
  const big = document.getElementById('updPct');
  const track = document.getElementById('updTrackFill');
  const msg = document.getElementById('updCardMsg');
  if (fill) fill.style.width = pct + '%';
  if (track) track.style.width = pct + '%';
  if (big) big.textContent = pct + '%';
  if (text) text.textContent = pct + '%';
  if (msg) msg.textContent = message || '';
}

function onUpdateEvent(d) {
  const ov = document.getElementById('updOverlay');
  if (ov) ov.hidden = false;
  const box = document.getElementById('updProgress');
  if (box) box.hidden = false;
  updateProgressUi(d.percent, d.message);
  if (d.status === 'done') {
    const title = document.getElementById('updCardTitle');
    if (title) title.textContent = '更新完成';
    const spin = document.querySelector('.upd-spin');
    if (spin) spin.textContent = '✓';
    updateProgressUi(100, '已应用新版本，正在刷新应用…');
    // 服务端 execv 原地重启后端；网页/APK/Electron 前端统一刷新生效
    sessionStorage.removeItem('zk_updating');
    setTimeout(() => { location.reload(); }, 1500);
  } else if (d.status === 'failed') {
    const title = document.getElementById('updCardTitle');
    if (title) title.textContent = '更新未完成';
    const spin = document.querySelector('.upd-spin');
    if (spin) spin.textContent = '⚠';
    showUpdateClose();
  }
}

checkVersion();

// ---------- Agent 对话（V0.0.6） ----------
const chatTaskIds = new Set();

async function loadChat() {
  try {
    const r = await fetch(`/api/chat/history${P()}`);
    if (!r.ok) return;
    const d = await r.json();
    chatTaskIds.clear();
    d.messages.forEach(t => { chatTaskIds.add(t.id); appendChatMsg(t); });
  } catch (e) { /* 静默 */ }
  refreshChatDevs();
}

function refreshChatDevs() {
  const sel = document.getElementById('chatDev');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = '<option value="__console__">中控机本身</option>' +
    state.devices.map(d => `<option value="${d.id}">${d.name}</option>`).join('');
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
}

function appendChatMsg(t) {
  const list = document.getElementById('chatList');
  if (!list) return;
  const mine = document.querySelector(`.chat-msg[data-tid="${t.id}"]`);
  if (mine) { mine.querySelector('.bubble').innerHTML = escapeHtml(chatBubble(t)) + xToolCard(t); return; }
  const div = document.createElement('div');
  div.className = 'chat-msg bot';
  div.dataset.tid = t.id;
  div.innerHTML = `<div class="bubble">${escapeHtml(chatBubble(t))}${xToolCard(t)}</div>`;
  list.appendChild(div);
  list.scrollTop = list.scrollHeight;
}

function chatBubble(t) {
  const st = t.state || 'pending';
  const icon = st === 'done' ? '✅' : st === 'failed' ? '❌' : st === 'running' ? '⏳' : '📨';
  let s = `${icon} ${t.title || ''}`;
  if (t.result) s += `\n${t.result}`;
  if (st === 'running' && !t.result) s += '\n正在执行…';
  return s;
}

async function sendChat() {
  const input = document.getElementById('chatText');
  const text = input.value.trim();
  if (!text && !xAttachments.length) return;
  input.value = '';
  const dev = document.getElementById('chatDev').value;
  const model = (xExt && xExt.config && xExt.config.current_model) || '';
  const atts = xAttachments.slice();
  const payload = { message: text || '请处理附件', device_id: dev, model, permission: xPermission, attachments: atts };
  xAttachments = []; xRenderAttach();
  const list = document.getElementById('chatList');
  const me = document.createElement('div');
  me.className = 'chat-msg me';
  me.innerHTML = `<div class="bubble">${escapeHtml(text)}${atts.length ? '\n📎 ' + atts.map(a => escapeHtml(a.name)).join('、') : ''}</div>`;
  list.appendChild(me);
  list.scrollTop = list.scrollHeight;
  try {
    const r = await fetch(`/api/chat${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const t = await r.json();
    if (!r.ok) throw new Error(t.detail || '发送失败');
    chatTaskIds.add(t.id);
    appendChatMsg(t);
  } catch (e) {
    const err = document.createElement('div');
    err.className = 'chat-msg bot';
    err.innerHTML = `<div class="bubble">⚠️ ${escapeHtml(e.message || e)}</div>`;
    list.appendChild(err);
    list.scrollTop = list.scrollHeight;
  }
}

/* =====================================================================
   V0.0.9：方案 A 完整落地
   - 左栏选中设备即时显示桌面 + 点击直控 + 全屏远程
   - 右栏 DSH-Go 原生输入栏（模型 / 上传 / Skill / @ / 语音 / 权限）
   - 可拖拽分隔条 + 顶栏纯图标展开/收起
   - 后台设置中心（插件市场 / Skill 市场 / 模型供应商 / 远程配置）
   ===================================================================== */

function xToolCard(t) {
  const model = (xExt && xExt.config && xExt.config.current_model) || 'DSH';
  const st = t.state === 'done' ? '✅ 完成' : t.state === 'failed' ? '❌ 失败' : t.state === 'running' ? '⏳ 执行中' : '📨 已下发';
  return `<div class="tool-card">🛠 <b>DSH-Go · ${escapeHtml(model)}</b> · ${st} · 任务 #${escapeHtml(t.id || '')}</div>`;
}

/* ---------- 选中设备与实时桌面直控 ---------- */
function xSelectDev(id) {
  xSelectedId = id;
  renderWall();
  xRenderRemote();
}

function xScreenHtml(d, big) {
  const sep = u => (u && u.includes('?') ? '&' : '?');
  const tag = `<span class="screen-tag">${d && (d.agent === 'online' || d.power === 'on') ? 'ONLINE · 点击画面直接操作' : 'OFFLINE · 可下发开机/操作任务'}</span>`;
  // 优先级 1：设备端 Agent 上报的真实桌面画面（零配置）
  if (d && (d.live || d.frame)) {
    const q = password ? `?password=${encodeURIComponent(password)}` : '';
    const src = d.frame || `/api/remote/frame/${encodeURIComponent(d.id)}${q}${sep(q)}_=${snapshotTick}`;
    return `<img class="live-frame" id="xLiveImg" src="${escapeAttr(src)}" alt="实时桌面">
      <span class="live-badge">LIVE 真画面 · 点击直接操作</span>`;
  }
  // 优先级 2：用户手动接入的 CrossDesk Web / noVNC 流
  if (d && d.control_url) {
    return `<iframe src="${escapeAttr(d.control_url)}" allow="clipboard-read; clipboard-write; fullscreen"></iframe>${tag}`;
  }
  if (d && d.snapshot_url) {
    return `<img src="${escapeAttr(d.snapshot_url + sep(d.snapshot_url) + '_=' + snapshotTick)}" alt="桌面画面">${tag}`;
  }
  const name = d ? escapeHtml(d.name) : '未选择设备';
  return `<div class="screen-ph"><b>${name} · 实时桌面</b>
    在目标电脑运行下方一键脚本，即可自动上报真画面并支持键鼠直控，无需填写任何地址。</div>${tag}`;
}

function xScreenMode(d) {
  if (d && (d.live || d.frame)) return 'live';
  if (d && d.control_url) return 'iframe';
  if (d && d.snapshot_url) return 'img';
  return 'ph';
}

function xRenderDeployStrip(d) {
  const strip = document.getElementById('xDeployStrip');
  if (!strip) return;
  if (!d || xScreenMode(d) === 'live' || xScreenMode(d) === 'iframe') { strip.hidden = true; return; }
  strip.hidden = false;
  document.getElementById('xDeployMsg').textContent =
    `${d.name} 尚未接入真画面 Agent：在目标电脑运行一键脚本即可（自动配好中控地址与设备 ID）`;
  document.getElementById('xDeployBtns').innerHTML =
    `<a href="/api/remote/agent-setup/${encodeURIComponent(d.id)}${P()}">⬇ 一键安装脚本（自动识别系统）</a>`;
}

function xRenderRemote() {
  if (!xSelectedId && state.devices.length) { xSelectedId = state.devices[0].id; renderWall(); }
  syncWatch();
  const d = state.devices.find(x => x.id === xSelectedId);
  const mode = xScreenMode(d);
  const key = (d ? d.id : '') + '|' + mode;
  const title = document.getElementById('xRmtTitle');
  const screen = document.getElementById('xRmtScreen');
  const fsTitle = document.getElementById('xFsTitle');
  const fsScreen = document.getElementById('xRmtFs');
  if (title) title.textContent = d ? `🖥 ${d.name} · ${d.os} · 实时桌面（点击直接操作）` : '🖥 选中一台设备，显示实时桌面';
  if (screen && screen.dataset.key !== key) {
    screen.dataset.key = key;
    screen.innerHTML = xScreenHtml(d, false);
  } else if (screen && mode === 'live') {
    const img = document.getElementById('xLiveImg');
    if (img && d.frame && img.src !== d.frame) img.src = d.frame;
  }
  xRenderDeployStrip(d);
  const hwbar = document.getElementById('xHwBar');
  if (hwbar) hwbar.innerHTML = d ? xHwBarHtml(d) : '';
  if (fsTitle) fsTitle.textContent = d ? d.name : '—';
  if (fsScreen && !fsScreen.hidden) {
    const inner = document.getElementById('xFsScreen');
    if (inner && inner.dataset.key !== key) {
      inner.dataset.key = key;
      inner.innerHTML = xScreenHtml(d, true);
    } else if (inner && mode === 'live') {
      const img = inner.querySelector('#xLiveImg');
      if (img && d.frame && img.src !== d.frame) img.src = d.frame;
    }
  }
}

function xSendInput(d, type, extra) {
  return fetch(`/api/remote/input${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: d.id, type, ...extra }),
  });
}

function xScreenClick(ev, fromFs) {
  const el = fromFs ? document.getElementById('xFsScreen') : document.getElementById('xRmtScreen');
  const d = state.devices.find(x => x.id === xSelectedId);
  if (!d) { xToast('请先选中一台设备'); return; }
  const r = el.getBoundingClientRect();
  const x = Math.round(ev.clientX - r.left), y = Math.round(ev.clientY - r.top);
  const cur = document.createElement('span');
  cur.className = 'screen-cursor'; cur.textContent = '➤';
  cur.style.left = x + 'px'; cur.style.top = y + 'px';
  el.appendChild(cur);
  setTimeout(() => cur.remove(), 1200);
  if (d.control_url) return;   // 流模式：点击已由 iframe 直接穿透
  const payload = {
    x, y, vw: Math.max(1, r.width), vh: Math.max(1, r.height),
    rx: x / Math.max(1, r.width), ry: y / Math.max(1, r.height),
    button: 'left',
  };
  xSendInput(d, 'click', payload)
    .then(() => xToast(`已直控 ${d.name} · 点击 (${x},${y})`)).catch(() => {});
}

// 真画面：鼠标移动与滚轮实时穿透（仅 Agent 真画面模式）
document.addEventListener('mousemove', ev => {
  const d = state.devices.find(x => x.id === xSelectedId);
  if (!d || xScreenMode(d) !== 'live') return;
  const fs = document.getElementById('xRmtFs');
  const el = !fs.hidden ? document.getElementById('xFsScreen') : document.getElementById('xRmtScreen');
  if (!el || !el.contains(ev.target)) return;
  const r = el.getBoundingClientRect();
  xSendInput(d, 'move', { x: Math.round(ev.clientX - r.left), y: Math.round(ev.clientY - r.top),
    vw: r.width, vh: r.height, rx: (ev.clientX - r.left) / r.width, ry: (ev.clientY - r.top) / r.height });
});
document.addEventListener('wheel', ev => {
  const d = state.devices.find(x => x.id === xSelectedId);
  if (!d || xScreenMode(d) !== 'live') return;
  const el = document.getElementById('xRmtScreen');
  if (!el || !el.contains(ev.target)) return;
  const r = el.getBoundingClientRect();
  xSendInput(d, 'scroll', { delta: ev.deltaY > 0 ? -1 : 1,
    rx: (ev.clientX - r.left) / r.width, ry: (ev.clientY - r.top) / r.height });
}, { passive: true });
document.addEventListener('keydown', ev => {
  const fs = document.getElementById('xRmtFs');
  if (fs.hidden) return;
  const d = state.devices.find(x => x.id === xSelectedId);
  if (!d || xScreenMode(d) !== 'live') return;
  if (ev.key.length === 1 || ['Enter', 'Backspace', 'Tab', 'Escape'].includes(ev.key)) {
    xSendInput(d, 'key', { key: ev.key });
  }
});

function xRemoteFull(on) {
  const box = document.getElementById('xRmtFs');
  box.hidden = !on;
  if (on) xRenderRemote();
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.getElementById('xRmtFs').hidden) xRemoteFull(0); });

function xRemoteTool(kind) {
  const d = state.devices.find(x => x.id === xSelectedId);
  if (!d) { xToast('请先选中一台设备'); return; }
  if (kind === 'clipboard' && navigator.clipboard) {
    navigator.clipboard.readText().then(txt => {
      fetch(`/api/remote/input${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: d.id, type: 'clipboard', text: txt.slice(0, 4000) }) });
      xToast('剪贴板已同步到 ' + d.name);
    }).catch(() => xToast('浏览器未授权剪贴板读取'));
    return;
  }
  const map = {mouse:'鼠标模式', keyboard:'键盘输入模式', audio:'音频通道'};
  xToast(`${d.name}：${map[kind] || kind}${d.control_url ? '（实时通道）' : '（任务通道）'}`);
}

/* ---------- 可拖拽右栏宽度 ---------- */
function xLoadPaneWidth() {
  const w = parseFloat(localStorage.getItem('zk_right_w') || '0');
  const rp = document.getElementById('rightPane');
  if (w >= 300 && rp && document.documentElement.clientWidth > 900) {
    rp.style.width = Math.min(w, window.innerWidth * .78) + 'px';
  }
}
(function () {
  const sp = document.getElementById('xSplit');
  const rp = document.getElementById('rightPane');
  if (!sp || !rp) return;
  // 全屏透明遮罩接管拖动事件：鼠标划过右侧 iframe 时不会中断拖动
  const startDrag = (clientX) => {
    sp.classList.add('drag');
    const mask = document.createElement('div');
    mask.className = 'x-split-mask';
    document.body.appendChild(mask);
    const prevSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    const mv = ev => {
      const x = ev.touches ? ev.touches[0].clientX : ev.clientX;
      const w = Math.max(300, Math.min(window.innerWidth * .78, window.innerWidth - x));
      rp.style.width = Math.round(w) + 'px';
    };
    const up = () => {
      sp.classList.remove('drag');
      mask.remove();
      document.body.style.userSelect = prevSelect;
      localStorage.setItem('zk_right_w', rp.style.width);
      window.removeEventListener('mousemove', mv);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('touchmove', mv);
      window.removeEventListener('touchend', up);
    };
    window.addEventListener('mousemove', mv);
    window.addEventListener('mouseup', up);
    window.addEventListener('touchmove', mv, { passive: true });
    window.addEventListener('touchend', up);
    mv({ clientX });
  };
  sp.addEventListener('mousedown', e => { e.preventDefault(); startDrag(e.clientX); });
  sp.addEventListener('touchstart', e => { e.preventDefault(); startDrag(e.touches[0].clientX); }, { passive: false });
  sp.addEventListener('dblclick', () => { rp.style.width = ''; localStorage.removeItem('zk_right_w'); });
})();

/* ---------- DSH-Go 原生输入栏 ---------- */
function xToast(msg) {
  let t = document.getElementById('xToast');
  if (!t) { t = document.createElement('div'); t.id = 'xToast';
    t.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:99;background:#1c2942;border:1px solid #4d6bfe;color:#e8edfb;padding:9px 16px;border-radius:9px;font-size:12px;box-shadow:0 8px 26px rgba(0,0,0,.4)';
    document.body.appendChild(t); }
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(t._tid); t._tid = setTimeout(() => { t.style.display = 'none'; }, 2600);
}

function xPop(kind) {
  const box = document.getElementById('xPopMenu');
  if (!box || !box.hidden) { box.hidden = true; return; }
  const ext = xExt || { providers: [], skills: [], config: {} };
  let items = [];
  if (kind === 'models') {
    (modelHub.all_models || []).forEach(m => {
      const owner = (modelHub.providers || []).find(p => (p.models || []).includes(m));
      const tag = m === modelHub.active_model ? '★ 主 ' : (m === modelHub.fallback_model ? '☆ 备 ' : '');
      items.push({label: `⚡ ${tag}${m}`, sub: owner ? owner.name : '自定义',
        on: m === (modelHub.active_model || ext.config.current_model),
        act: () => xUseModel(m, 'active_model')});
    });
  } else if (kind === 'skills') {
    (ext.skills || []).filter(s => s.enabled).forEach(s => items.push(
      {label: `✦ ${s.name}`, sub: s.key, act: () => xInsert(`技能：${s.name}（${s.key}）`)}));
    if (!items.length) items.push({label: '暂无启用 Skill，到设置中心开启', sub: '', act: () => {}});
  } else if (kind === 'devices') {
    items.push({label: '@ 中控机本身', sub: '__console__', act: () => { document.getElementById('chatDev').value = '__console__'; xInsert('@中控机 '); }});
    state.devices.forEach(d => items.push({label: `@ ${d.name}`, sub: d.id,
      act: () => { document.getElementById('chatDev').value = d.id; xSelectDev(d.id); xInsert('@' + d.name + ' '); }}));
  } else if (kind === 'perms') {
    [['confirm','敏感操作先确认'],['auto','自动执行'],['plan','仅规划不执行']].forEach(([k, lbl]) => items.push(
      {label: '🛡 ' + lbl, sub: k, on: xPermission === k,
       act: () => { xPermission = k; document.getElementById('xPermBtn').textContent = xPermissionLabel[k];
                    fetch(`/api/console/ext${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({permission_mode:k})}); xToast('权限模式：' + lbl); }}));
  }
  box.innerHTML = items.map((it, i) => `<div class="pi ${it.on ? 'on' : ''}" data-i="${i}">${escapeHtml(it.label)}<small>${escapeHtml(it.sub)}</small></div>`).join('');
  box.hidden = false;
  box.querySelectorAll('.pi').forEach(el => el.onclick = () => { items[Number(el.dataset.i)].act(); box.hidden = true; });
}

function xInsert(txt) {
  const inp = document.getElementById('chatText');
  inp.value = (inp.value ? inp.value + ' ' : '') + txt;
  inp.focus();
}

async function xUploadFiles(input) {
  const files = Array.from(input.files || []);
  for (const f of files) {
    const fd = new FormData(); fd.append('file', f); if (password) fd.append('password', password);
    try {
      const r = await fetch('/api/chat/attach', { method: 'POST', body: fd });
      const d = await r.json();
      if (r.ok) { xAttachments.push({name: d.name, url: d.url, size: d.size}); xToast('已附加：' + d.name); }
      else xToast('上传失败：' + (d.detail || r.status));
    } catch (e) { xToast('上传失败：' + e); }
  }
  input.value = ''; xRenderAttach();
}

function xRenderAttach() {
  const row = document.getElementById('xAttachRow');
  if (!row) return;
  row.hidden = !xAttachments.length;
  row.innerHTML = xAttachments.map((a, i) => `<span>📎 ${escapeHtml(a.name)}<b onclick="xAttachments.splice(${i},1);xRenderAttach()">×</b></span>`).join('');
}

function xNewChat() {
  document.getElementById('chatList').innerHTML = '<div class="chat-msg bot"><div class="bubble">新会话已开始。我是 DSH-Go 底座 Agent，直接说要做的事即可。</div></div>';
  chatTaskIds.clear(); xToast('已开启新会话');
}

/* ---------- 扩展数据加载与设置中心分页 ---------- */
function applyLiveFlags() {
  const live = (xExt && xExt.remote && xExt.remote.live) || {};
  const now = Date.now() / 1000;
  state.devices.forEach(d => {
    if (live[d.id] && now - live[d.id].ts < 12) d.live = true;
    else if (d.live && (!d.frame_ts || now - d.frame_ts > 15)) d.live = false;
  });
}

async function loadExt() {
  try {
    const r = await fetch(`/api/console/ext${P()}`);
    if (r.status === 401 && !password) { setPassword(); return; }
    if (!r.ok) return;
    xExt = await r.json();
    if (xExt.config) {
      const mn = document.getElementById('xModelName');
      if (mn) mn.textContent = xExt.config.current_model || 'deepseek-v4-flash';
      xPermission = xExt.config.permission_mode || 'confirm';
      const pb = document.getElementById('xPermBtn');
      if (pb) pb.textContent = xPermissionLabel[xPermission] || '🛡 先确认 ▾';
    }
    if (!xSelectedId && state.devices.length) xSelectedId = state.devices[0].id;
    applyLiveFlags();
    renderExtSections();
    loadAppearance();
    renderDiag();
  } catch (e) { /* 离线静默 */ }
}

function switchSetPage(pg) {
  document.querySelectorAll('#setNav .snav-i').forEach(b => b.classList.toggle('active', b.dataset.page === pg));
  document.querySelectorAll('.set-main .cfg-sec').forEach(s => s.classList.toggle('show', s.dataset.pg === pg));
}

function renderExtSections() {
  const ext = xExt;
  if (!ext) return;
  // 模型供应商（由 model_hub 动态驱动：测试连接 / + 新增 / - 删除）
  renderProviderCards();

  // 插件市场（含原一键分发）
  const pl = document.getElementById('pluginList');
  if (pl) pl.innerHTML = ext.plugins.map(p => `<div class="plug-card">
    <div class="plug-top"><span class="pname">${escapeHtml(p.name)}</span>
      <span class="kind ${p.kind === 'skill' ? 'skill' : ''}">${p.kind === 'skill' ? 'Skill' : (p.kind || 'MCP').toUpperCase()}</span>
      <button class="mini ${p.enabled ? 'btn-ok' : 'btn-off'}" data-ptog="${escapeAttr(p.key)}" onclick="xTogglePlugin('${escapeAttr(p.key)}',this)">${p.enabled ? '✓ 已启用' : '启用'}</button></div>
    <div class="pdesc">${escapeHtml(p.desc || '')}${p.hint ? '<br><span style="opacity:.75">' + escapeHtml(p.hint) + '</span>' : ''}</div>
    <div class="plug-actions">
      <input type="text" data-path="${escapeAttr(p.key)}" placeholder="${escapeAttr(p.hint || '包路径（可选）')}" autocomplete="off">
      <button class="deploy" data-deploy="${escapeAttr(p.key)}" onclick="configurePluginAll('${escapeAttr(p.key)}')">⚡ 一键配置到所有 Agent</button>
      <button class="mini" onclick="openConfigurePlugin('${escapeAttr(p.key)}')">☑ 选择设备 / Agent</button>
    </div>
  </div>`).join('');

  // Skill 市场
  const sk = document.getElementById('skillList');
  if (sk) sk.innerHTML = ext.skills.map(s => `<div class="cfg-item">
    <div class="row1"><span class="pname">✦ ${escapeHtml(s.name)}</span>
      <button class="mini ${s.enabled ? 'btn-ok' : 'btn-off'}" data-stog="${escapeAttr(s.key)}" onclick="xToggleSkill('${escapeAttr(s.key)}',this)">${s.enabled ? '✓ 已启用' : '启用'}</button></div>
    <div class="pdesc">${escapeHtml(s.desc)} <span class="mono">(${escapeHtml(s.key)})</span></div>
  </div>`).join('');

  // 零配置真画面：一键部署 Agent 脚本与实时状态
  const ad = document.getElementById('agentDeployList');
  if (ad) ad.innerHTML = state.devices.map(d => {
    const live = !!(ext.remote && ext.remote.live && ext.remote.live[d.id]) || !!(d.live || d.frame);
    return `<div class="deploy-card">
      <div><span class="pname">🖥 ${escapeHtml(d.name)}</span>
        <span class="${live ? 'st-live' : 'st-wait'}">${live ? '● 真画面已连接' : '○ 等待 Agent'}</span>
        <div class="pdesc">${escapeHtml(d.id)} · ${escapeHtml(d.os)} · 自动识别 Win / Mac / Linux，自检补装后连回本中控台</div></div>
      <div class="deploy-btns">
        <a href="/api/remote/agent-setup/${encodeURIComponent(d.id)}${P()}">⬇ 一键安装脚本（自动识别系统）</a>
        <button onclick="xSelectDev('${escapeAttr(d.id)}');closeSettings()">查看实时桌面</button>
      </div>
    </div>`;
  }).join('') || '<p class="cfg-tip">还没有设备。</p>';

  // 高级：手动接入已有远控流
  const rc = document.getElementById('remoteCfgList');
  if (rc) rc.innerHTML = state.devices.map(d => {
    const cur = (ext.remote && ext.remote.devices && ext.remote.devices[d.id]) || {};
    return `<div class="cfg-item" style="flex-direction:column;align-items:stretch;gap:6px">
      <div class="row1"><span class="pname">🖥 ${escapeHtml(d.name)}</span><span class="mono">${escapeHtml(d.id)} · ${escapeHtml(d.os)}</span></div>
      <input type="text" data-rmt-ctrl="${escapeAttr(d.id)}" value="${escapeAttr(cur.control_url || '')}" placeholder="实时直控流 control_url（CrossDesk Web / noVNC）">
      <input type="text" data-rmt-snap="${escapeAttr(d.id)}" value="${escapeAttr(cur.snapshot_url || '')}" placeholder="画面快照 snapshot_url">
      <button class="mini" onclick="xSaveRemoteCfg('${escapeAttr(d.id)}',this)">保存这台设备的远程地址</button>
    </div>`;
  }).join('') || '<p class="cfg-tip">还没有设备。</p>';
  xRenderRemote();
}

function xUseModel(m, role) {
  if (!m) return;
  const useRole = role || 'active_model';
  document.getElementById('xModelName').textContent = useRole === 'active_model' ? m : (modelHub.active_model || m);
  if (xExt && xExt.config && useRole === 'active_model') xExt.config.current_model = m;
  const cm = document.getElementById('cfgDshModel'); if (cm && useRole === 'active_model') cm.value = m;
  const fm = document.getElementById('cfgDshFallback'); if (fm && useRole === 'fallback_model') fm.value = m;
  fetch(`/api/models/active${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(useRole === 'fallback_model'
      ? {active_model: modelHub.active_model || m, fallback_model: m}
      : {active_model: m, fallback_model: modelHub.fallback_model || ''})})
    .then(r => r.ok && r.json()).then(d => { if (d) { modelHub = {...modelHub, ...d}; renderModelSelects(); } });
  fetch(`/api/console/ext${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({current_model: m})});
  xToast((useRole === 'fallback_model' ? '备用模型' : '主模型') + '已设为：' + m);
}

function xTogglePlugin(key, btn) {
  const on = btn.textContent.includes('已启用') ? false : true;
  fetch(`/api/plugins/${encodeURIComponent(key)}/toggle${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:on})})
    .then(r => r.json()).then(() => { btn.textContent = on ? '✓ 已启用' : '启用'; btn.className = 'mini ' + (on ? 'btn-ok' : 'btn-off'); xToast((on ? '已启用：' : '已停用：') + key); });
}

function xToggleSkill(key, btn) {
  const on = btn.textContent.includes('已启用') ? false : true;
  fetch(`/api/skills/${encodeURIComponent(key)}/toggle${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:on})})
    .then(r => r.json()).then(() => { btn.textContent = on ? '✓ 已启用' : '启用'; btn.className = 'mini ' + (on ? 'btn-ok' : 'btn-off'); xToast((on ? '已启用 Skill：' : '已停用 Skill：') + key); loadExt(); });
}

async function xSaveRemoteCfg(id, btn) {
  const ctrl = document.querySelector(`[data-rmt-ctrl="${CSS.escape ? CSS.escape(id) : id}"]`);
  const snap = document.querySelector(`[data-rmt-snap="${CSS.escape ? CSS.escape(id) : id}"]`);
  const r = await fetch(`/api/remote/config/${encodeURIComponent(id)}${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},
    body: JSON.stringify({control_url: ctrl ? ctrl.value : '', snapshot_url: snap ? snap.value : ''})});
  xToast(r.ok ? '远程地址已保存' : '保存失败');
  if (r.ok) loadExt();
}

function showAddPlugin() { const b = document.getElementById('addPluginBox'); b.hidden = !b.hidden; }
async function addPlugin() {
  const body = { name: document.getElementById('apName').value, key: document.getElementById('apKey').value,
    kind: document.getElementById('apKind').value, install: document.getElementById('apCmd').value };
  const r = await fetch(`/api/plugins/market/add${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if (r.ok) { xToast('已加入插件市场'); document.getElementById('addPluginBox').hidden = true; loadExt(); }
  else xToast('导入失败：' + r.status);
}

/* ---------- 设置中心：覆盖打开/保存，原字段一项不减 ---------- */
async function openSettings() {
  document.getElementById('settingsMask').classList.add('open');
  document.getElementById('saveMsg').textContent = '';
  try {
    const r = await fetch(`/api/config${P()}`);
    if (r.status === 401) { document.getElementById('saveMsg').textContent = '口令错误，请重新输入'; if (!password) setPassword(); return; }
    cfgCache = await r.json();
    renderSettings();
    loadQr();
    switchSetPage('overview');
    loadExt();
  } catch (e) { document.getElementById('saveMsg').textContent = '配置加载失败：' + e; }
}

async function saveSettings() {
  const pwd = document.getElementById('cfgPassword').value;
  const key = document.getElementById('cfgDshKey').value;
  const model = document.getElementById('cfgDshModel').value;
  const tokens = {};
  document.querySelectorAll('[data-token]').forEach(el => { if (el.value.trim()) tokens[el.dataset.token] = el.value.trim(); });
  const extPayload = {
    current_model: (xExt && xExt.config && xExt.config.current_model) || model || '',
    permission_mode: document.getElementById('cfgPerm') ? document.getElementById('cfgPerm').value : 'confirm',
    bot_mode: document.getElementById('botCfgMode') ? document.getElementById('botCfgMode').value : undefined,
    bot_require_approval: document.getElementById('botCfgApproval') ? document.getElementById('botCfgApproval').value === 'confirm' : undefined,
    bot_watchdog_enabled: document.getElementById('botCfgWatchdog') ? document.getElementById('botCfgWatchdog').checked : undefined,
  };
  const pkeyEl = document.querySelector('[data-pkey]');
  if (pkeyEl && pkeyEl.value.trim()) {
    extPayload.provider = { key: pkeyEl.dataset.pkey, api_key: pkeyEl.value.trim(),
      base_url: (document.querySelector(`[data-purl="${CSS.escape ? CSS.escape(pkeyEl.dataset.pkey) : pkeyEl.dataset.pkey}"]`) || {}).value || '' };
  }
  const payload = {
    password: pwd, power_tokens: tokens,
    dsh: { enabled: document.getElementById('cfgDshOn').checked, api_key: key, model: model },
    ...extPayload,
  };
  const msg = document.getElementById('saveMsg');
  msg.textContent = '保存中…';
  try {
    const r = await fetch(`/api/config${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (r.status === 401) { msg.textContent = '口令错误'; return; }
    if (!r.ok) { msg.textContent = '保存失败：HTTP ' + r.status; return; }
    const r2 = await fetch(`/api/console/ext${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(extPayload) });
    await saveComputerUseConfig();
    await saveActiveModels(false);
    msg.textContent = r2.ok ? '✓ 已保存，设置立即生效' : '✓ 基础设置已保存';
    if (pwd) { password = pwd; sessionStorage.setItem('zk_password', pwd); connect(); }
    cfgCache = await (await fetch(`/api/config${P()}`)).json();
    renderSettings(); loadExt();
    zkSyncSettingsToAgent();
  } catch (e) { msg.textContent = '保存失败：' + e; }
}

/* ===================================================================
   V0.1.0：方案 C 设置中心（树形目录 + 全局搜索 + 实时预览 + 诊断）
           + 外观三主题 + 云服务器三种连接方式
   =================================================================== */
/* ===================================================================
   V0.1.5：方案 A 融合设置总控台（DSH Bot 弹窗壳 + 原 18 项全部收编）
   原则：原有 cfg-sec 表单与逻辑（经过回归验证）一律不动，只重组导航。
   =================================================================== */
const SET_GROUPS = [
  { g: '控制中心', items: [['overview', '▦ 概览 · 驾驶舱'], ['fleet', '🖥 设备与远控', ['fleet_b']], ['connect', '📱 手机连接', ['cloud', 'network', 'qr']]] },
  { g: 'BOT 中枢', items: [['team', '👥 团队', ['bots']], ['agent', '🧠 Agent 预设', ['dsh']]] },
  { g: '能力', items: [['models', '⚡ 模型'], ['engines', '🛠 工具 · 操作引擎'], ['market_ext', '🧩 插件', ['market', 'skills']], ['dsbot_hosts', '🐙 DSH Host 编排']] },
  { g: '系统', items: [['security_perms', '🔑 账户与安全', ['security', 'perms']], ['general', '⚙ 通用', ['voice']], ['appearance', '🎨 外观'], ['usage', '📈 用量'], ['about', '⬡ 关于 · 更新']] },
];
const SET_LABELS = Object.fromEntries(SET_GROUPS.flatMap(g => g.items.map(it => [it[0], it[1]])));
const SET_PAGES = Object.fromEntries(SET_GROUPS.flatMap(g => g.items.map(it => [it[0], it[2] || [it[0]]])));
const setCollapsed = {};
let cloudData = { links: [], active_id: null, tailscale: {} };

function buildSetNav() {
  const nav = document.getElementById('setNav');
  if (!nav) return;
  nav.innerHTML = SET_GROUPS.map((g, gi) => {
    const closed = setCollapsed[g.g];
    return `<div class="cg-h" onclick="toggleSetGroup('${escapeAttr(g.g)}')"><span>${escapeHtml(g.g)}</span><span>${closed ? '▸' : '▾'}</span></div>
      ${closed ? '' : g.items.map(([pg, label]) => `<div class="cn-i ${pg === setPage ? 'on' : ''}" data-page="${pg}" onclick="switchSetPage('${pg}')">${escapeHtml(label)}</div>`).join('')}`;
  }).join('');
}
function toggleSetGroup(g) { setCollapsed[g] = !setCollapsed[g]; buildSetNav(); }
function filterSetNav() {
  const q = (document.getElementById('setSearch')?.value || '').trim().toLowerCase();
  const nav = document.getElementById('setNav');
  if (!nav || !q) { buildSetNav(); return; }
  const hits = SET_GROUPS.flatMap(g => g.items).filter(([pg, l]) => l.toLowerCase().includes(q) || (SET_PAGES[pg] || []).some(p => (SET_LABELS[pg] || '').length && p && document.querySelector(`.cfg-sec[data-pg='${p}'] h3`)?.textContent.toLowerCase().includes(q)));
  nav.innerHTML = hits.length
    ? `<div class="cg-h"><span>搜索结果（${hits.length}）</span></div>` +
      hits.map(([pg, label]) => `<div class="cn-i ${pg === setPage ? 'on' : ''}" data-page="${pg}" onclick="switchSetPage('${pg}')">${escapeHtml(label)}</div>`).join('')
    : '<div class="cg-h"><span>无匹配设置项</span></div>';
}
function switchSetPage(pg) {
  setPage = pg || 'overview';
  document.querySelectorAll('#setNav .cn-i').forEach(b => b.classList.toggle('on', b.dataset.page === setPage));
  // 方案 B：设备与远控默认逐台管理简洁视图；原生四段表单完整保留在「展开高级配置」
  const adv = setPage === 'fleet' && zkFleetAdv;
  if (setPage !== 'fleet') zkFleetAdv = false;
  const pages = setPage === 'fleet' ? (adv ? ['devices', 'cross', 'rustdesk', 'remote'] : ['fleet_b']) : (SET_PAGES[setPage] || [setPage]);
  document.getElementById('fbAdvBar')?.classList.toggle('on', adv);
  document.querySelector('#settingsMask .c-body')?.classList.toggle('zk-fleet-clean', setPage === 'fleet' && !adv);
  document.querySelectorAll('.c-main .cfg-sec').forEach(s => s.classList.toggle('show', pages.includes(s.dataset.pg)));
  const crumb = document.getElementById('setCrumb');
  if (crumb) {
    const grp = SET_GROUPS.find(g => g.items.some(([k]) => k === setPage));
    crumb.textContent = `${grp ? grp.g : '设置'} / ${SET_LABELS[setPage] || setPage}${adv ? ' / 高级配置' : ''}`;
  }
  if (setPage === 'fleet' && !adv) {
    zkRenderFleetB();
    document.querySelectorAll('.fb-tab').forEach(b => b.classList.toggle('on', b.dataset.fbtab === zkFleetSubTab));
    document.getElementById('fbDeviceView')?.classList.toggle('on', zkFleetSubTab === 'device');
    document.getElementById('fbServiceView')?.classList.toggle('on', zkFleetSubTab === 'service');
  }
  if (setPage === 'overview') renderSetOverview();
  if (setPage === 'usage') renderSetUsage();
  if (pages.includes('cloud')) loadCloudLinks();
  if (pages.includes('about')) renderDiag();
  if (pages.includes('models') || pages.includes('dsh')) loadModelHub();
  if (pages.includes('cross') || pages.includes('rustdesk')) loadRemoteNative();
  if (pages.includes('engines')) loadComputerUse();
  if (pages.includes('bots')) loadBotSettings();
  if (pages.includes('dsbot_hosts')) loadHostPanel();
}

/* ---------- V0.1.9 方案 B：设备与远控逐台管理（只增视图，原四段表单 100% 保留） ---------- */
function zkFleetTab(tab) {
  zkFleetSubTab = tab === 'service' ? 'service' : 'device';
  zkFleetAdv = false;
  switchSetPage('fleet');
}
function zkFleetAdvanced(on, anchorPg) {
  zkFleetAdv = !!on;
  switchSetPage('fleet');
  if (anchorPg) {
    const sec = document.querySelector(`.c-main .cfg-sec[data-pg="${anchorPg}"]`);
    if (sec) {
      sec.scrollIntoView({ block: 'start', behavior: 'smooth' });
      sec.style.outline = '2px solid var(--blue)';
      setTimeout(() => { sec.style.outline = ''; }, 2200);
    }
  }
}
function zkFleetSelect(id) { zkFleetSel = id; zkRenderFleetB(); }
async function zkFleetEngines() {
  const el = document.getElementById('fbEngTags');
  if (!el) return;
  el.textContent = '检测中…';
  try {
    const r = await fetch('/api/computer-use/status' + P());
    const d = await r.json();
    const mine = (d.device_engines || {})[zkFleetSel];
    const local = (d.engines || []).map(e => `${e.ready ? '✅' : '⚠️'} ${e.engine === 'playwright_mcp' ? '🌐 Playwright' : '🖱️ cua-driver'}`);
    const devTxt = mine && mine.engines && mine.engines.length
      ? `设备端已装：${mine.engines.join('、')}`
      : '设备端未上报（Agent 上线并部署后显示）';
    el.textContent = `${local.join('　') || '中控端未装'} · ${devTxt}`;
  } catch (e) { el.textContent = '检测失败：' + e; }
}
function zkFleetDiag() { document.getElementById('fbDiag')?.classList.toggle('on'); }

function zkGoAddDevice() {
  openSettings('fleet');
  let n = 0;
  const t = setInterval(() => {
    if (document.querySelector('.zk-ad-add') || ++n > 30) {
      clearInterval(t);
      if (document.querySelector('.zk-ad-add')) zkFleetAddDevice();
    }
  }, 100);
}
/* 默认控制引擎两组预设：与连接方式同款清爽折叠 + 优缺点 + 适用场景 + ? 悬停步骤 */
const ZK_ENGINE_PRESETS = [
  { key: 'playwright_cua', rank: '推荐一', rcls: 'r1', tag: '默认',
    title: '① Playwright 浏览器自动化 + cua-driver 桌面驱动',
    compo: '🌐 Playwright（网页、表单、登录、抓取）＋ 🖱️ cua-driver（本机软件、窗口、文件）',
    pro: '网页与桌面双引擎全覆盖，派任务按指令自动选；一键脚本上线后可一键部署，AI 自动干活闭环最完整、稳定性最好。',
    con: '设备端需运行一键脚本 Agent，装 Python 等轻量依赖；无显示器的 Linux 机桌面驱动不可用。',
    fit: '绝大多数 Windows / macOS / 有桌面的 Linux 工作机，想让 AI 在 2 号机自动操作浏览器与本机软件完成任务。',
    help: '怎么操作：选此组保存设备 → 点「⬇ 一键安装脚本」在目标机双击，Agent 自动上线 → 到「设置中心 → 工具 · 操作引擎」一键部署 Playwright MCP 与 cua-driver → 派任务时按指令内容自动选引擎，无需手动切换。' },
  { key: 'computer_use_chrome', rank: '备选', rcls: 'alt', tag: '可选',
    title: '② Computer Use + Google Chrome',
    compo: '👁️ Computer Use（截图视觉识别与点击）＋ 🌐 Google Chrome（浏览器载体）',
    pro: '以截图视觉识别为主、接近真人操作，动态页面或复杂界面不依赖写选择器；Chrome 生态成熟，跨网页场景通用。',
    con: '需装 Chrome 与 Computer Use 组件、配置支持视觉的模型；Token 消耗更大、速度偏慢，界面变化会影响稳定性；纯本地桌面软件覆盖不如 cua-driver。',
    fit: '已安装 Google Chrome、需要视觉操作复杂动态网页，且接受更高模型调用成本的场景。',
    help: '怎么操作：选此组保存设备 → 目标机安装 Google Chrome 并登录同一账号 → 「设置中心 → 工具 · 操作引擎」启用 Computer Use 并配置支持视觉的模型 → 派任务时以截图识别界面并点击执行。' },
];
let zkAdMode = 'add', zkAdId = '', zkAdEngine = 'playwright_cua';
function zkEngineLabel(key) {
  const p = ZK_ENGINE_PRESETS.find(x => x.key === key) || ZK_ENGINE_PRESETS[0];
  return `${p.rank} · ${p.title.replace(/^[①②]\s*/, '')}`;
}
function zkToggleEngine(key) {
  zkAdEngine = key;
  document.querySelectorAll('#zkAdEnginePick .fb-conn-i').forEach(el => {
    const on = el.getAttribute('data-eng') === key;
    el.classList.toggle('open', on);
    el.classList.toggle('on', on);
    const ar = el.querySelector('.fb-conn-ar');
    if (ar) ar.textContent = on ? '▾' : '▸';
    const rd = el.querySelector('.zk-eng-radio');
    if (rd) rd.classList.toggle('on', on);
    const st = el.querySelector('.zk-eng-state');
    if (st) st.textContent = on ? '已选' : '可选';
  });
}
function zkEnginePickHtml(sel) {
  return `<div class="fb-conn zk-eng-pick" id="zkAdEnginePick">
    <div class="fb-conn-t">🧩 默认控制引擎 <span>单选 · 点开看优缺点与适用场景</span></div>
    ${ZK_ENGINE_PRESETS.map(p => `<div class="fb-conn-i ${p.key === sel ? 'open on' : ''}" data-eng="${p.key}">
      <div class="fb-conn-h" onclick="zkToggleEngine('${p.key}')">
        <span class="zk-eng-radio ${p.key === sel ? 'on' : ''}"></span>
        <span class="fb-rank ${p.rcls}">${p.rank}</span><b>${p.title}</b>
        <span class="fb-help" tabindex="0" onclick="event.stopPropagation()">?<span class="fb-help-tip">${p.help}</span></span>
        <span class="sp"></span><span class="fb-tag zk-eng-state">${p.key === sel ? '已选' : '可选'}</span><span class="fb-conn-ar">${p.key === sel ? '▾' : '▸'}</span>
      </div>
      <div class="fb-conn-body">
        <p><b>组合：</b>${p.compo}</p>
        <p><b>✅ 优点：</b>${p.pro}</p>
        <p><b>⚠️ 缺点：</b>${p.con}</p>
        <p><b>适用于：</b>${p.fit}</p>
      </div>
    </div>`).join('')}
  </div>`;
}
function zkFleetAddDevice(mode, id) {
  document.getElementById('zkAdMask')?.remove();
  zkAdMode = mode === 'edit' ? 'edit' : 'add';
  zkAdId = zkAdMode === 'edit' ? String(id || zkFleetSel || '') : '';
  const devs = (typeof state !== 'undefined' && state && state.devices) || [];
  const d = zkAdMode === 'edit' ? devs.find(x => String(x.id) === zkAdId) : null;
  if (zkAdMode === 'edit' && !d) return;
  zkAdEngine = (d && d.engine_preset) || 'playwright_cua';
  const opt = (v, label, cur) => `<option value="${v}"${cur === v ? ' selected' : ''}>${label}</option>`;
  const div = document.createElement('div');
  div.id = 'zkAdMask';
  div.className = 'zk-ad-mask';
  div.innerHTML = `<div class="zk-ad-dialog">
    <div class="zk-ad-head"><b>${zkAdMode === 'edit' ? '✎ 修改设备' : '＋ 增加设备'}</b><button onclick="zkFleetCloseAdd()">✕</button></div>
    <div class="zk-ad-body">
      ${zkAdMode === 'edit' ? `<div class="zk-ad-line"><label>设备 ID</label><span class="zk-ad-id">${escapeHtml(d.id)}</span><span class="zk-ad-hint">唯一标识，不可修改</span></div>` : ''}
      <div class="zk-ad-line"><label>设备名称 *</label><input id="zkAdName" placeholder="例如：3号机-新电脑" value="${escapeAttr(d ? (d.name || '') : '')}"></div>
      <div class="zk-ad-line"><label>操作系统</label><select id="zkAdOs">
        ${opt('win11','Windows 11', d ? d.os : 'win11')}${opt('win10','Windows 10', d ? d.os : '')}${opt('ubuntu','Ubuntu / Linux', d ? d.os : '')}${opt('macos','macOS', d ? d.os : '')}${opt('android','Android 手机', d ? d.os : '')}${opt('iphone','iPhone', d ? d.os : '')}
      </select></div>
      <div class="zk-ad-line"><label>角色</label><select id="zkAdRole">
        ${opt('worker','工作机', d ? d.role : 'worker')}${opt('controller','中控常开', d ? d.role : '')}${opt('model','模型机', d ? d.role : '')}
      </select></div>
      <div class="zk-ad-line"><label>内网 IP</label><input id="zkAdIp" placeholder="可选，例如 192.168.1.33" value="${escapeAttr(d ? (d.ip || '') : '')}"></div>
      <div class="zk-ad-line"><label>MAC 地址</label><input id="zkAdMac" placeholder="可选，用于开机卡唤醒" value="${escapeAttr(d ? (d.mac || '') : '')}"></div>
      <div class="zk-ad-line"><label>Agent 端口</label><input id="zkAdPort" type="number" value="${escapeAttr(d ? (d.agent_port || 9100) : 9100)}"></div>
      <div class="zk-ad-line"><label>常开</label><label class="chk"><input type="checkbox" id="zkAdAlways"${(d && d.always_on) ? ' checked' : ''}> 24 小时常开</label></div>
      ${zkEnginePickHtml(zkAdEngine)}
      <div class="zk-ad-msg" id="zkAdMsg"></div>
    </div>
    <div class="zk-ad-foot"><button onclick="zkFleetCloseAdd()">取消</button><button class="primary" onclick="zkFleetSaveDevice()">${zkAdMode === 'edit' ? '保存修改' : '保存设备'}</button></div>
  </div>`;
  document.body.appendChild(div);
  div.addEventListener('click', e => { if (e.target === div) zkFleetCloseAdd(); });
  document.getElementById('zkAdName')?.focus();
}
function zkFleetCloseAdd() { document.getElementById('zkAdMask')?.remove(); }
async function zkFleetSaveDevice() {
  const body = {
    name: document.getElementById('zkAdName')?.value.trim() || '',
    os: document.getElementById('zkAdOs')?.value || 'win11',
    role: document.getElementById('zkAdRole')?.value || 'worker',
    ip: document.getElementById('zkAdIp')?.value.trim() || '',
    mac: document.getElementById('zkAdMac')?.value.trim() || '',
    agent_port: Number(document.getElementById('zkAdPort')?.value || 9100),
    always_on: !!document.getElementById('zkAdAlways')?.checked,
    engine_preset: zkAdEngine || 'playwright_cua',
  };
  const msg = document.getElementById('zkAdMsg');
  if (!body.name) { if (msg) msg.textContent = '请填写设备名称'; return; }
  if (zkAdMode === 'edit') body.id = zkAdId;
  if (msg) msg.textContent = '保存中…';
  try {
    const url = (zkAdMode === 'edit' ? '/api/devices/update' : '/api/devices/add') + P();
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) { if (msg) msg.textContent = d.detail || '保存失败'; return; }
    const st = await (await fetch('/api/state' + P())).json();
    state.devices = st.devices || state.devices;
    zkFleetSel = d.device.id;
    zkFleetCloseAdd();
    zkRenderFleetB();
    zkSyncSettingsToAgent();
    try { markSetDirty(); } catch (_) {}
  } catch (e) { if (msg) msg.textContent = '保存失败：' + e; }
}

/* 双链下行：后台设置任一配置落盘后，把最新快照推送给右栏「章鱼小店」Agent */
function zkSyncSettingsToAgent() {
  const f = document.getElementById('dsbotFrame');
  if (!f || !f.contentWindow) return;
  const devs = (typeof state !== 'undefined' && state && state.devices) || [];
  const engine_presets = {};
  devs.forEach(d => { engine_presets[d.id] = d.engine_preset || 'playwright_cua'; });
  try {
    f.contentWindow.postMessage({
      type: 'zk-settings-sync',
      ts: Date.now(),
      devices: devs.map(d => ({
        id: d.id, name: d.name, os: d.os, role: d.role, ip: d.ip,
        agent: d.agent, power: d.power, engine_preset: d.engine_preset || 'playwright_cua',
      })),
      engine_presets,
      settings: {
        theme: document.documentElement.getAttribute('data-theme') || '',
        right_width: localStorage.getItem('zk_right_w') || '',
      },
    }, location.origin);
  } catch (_) {}
}
async function zkRefreshFromServer() {
  try {
    const st = await (await fetch('/api/state' + P())).json();
    if (typeof state !== 'undefined' && state) state.devices = st.devices || state.devices;
    if (typeof setPage !== 'undefined' && setPage === 'fleet') zkRenderFleetB();
    zkSyncSettingsToAgent();
  } catch (_) {}
}

function zkConnBadge(kind, d) {
  const links = (typeof cloudData !== 'undefined' && cloudData && cloudData.links) || [];
  const rn = (typeof remoteNative !== 'undefined' && remoteNative) || {};
  const has = mode => links.some(l => l.mode === mode);
  let ok = false, txt = '未配置';
  if (kind === 'agent') { ok = !!(d && (d.agent === 'online' || d.agent === 'busy')); txt = ok ? '已连接' : '未连接'; }
  else if (kind === 'cross') { ok = !!((rn.crossdesk || {}).device_id); txt = ok ? '已填配对码' : '未配置'; }
  else if (kind === 'rustdesk') { ok = !!((rn.rustdesk || {}).id); txt = ok ? '已配置' : '未配置'; }
  else if (kind === 'ssh') ok = has('ssh');
  else if (kind === 'direct') ok = has('direct');
  else if (kind === 'tailscale') ok = has('tailscale');
  else if (kind === 'relay') ok = has('relay');
  else if (kind === 'mobile') { ok = true; txt = '扫码即用'; }
  else if (kind === 'mobile_ctrl') { ok = !!((rn.crossdesk || {}).device_id || (rn.rustdesk || {}).id); txt = ok ? '已配置' : '未配置'; }
  return `<span class="fb-tag ${ok ? 'ok' : 'off'}" data-zkconn="${kind}">${txt}</span>`;
}
function zkFleetConnRefresh() {
  const devs = (typeof state !== 'undefined' && state && state.devices) || [];
  const d = devs.find(x => x.id === zkFleetSel);
  document.querySelectorAll('[data-zkconn]').forEach(el => {
    const tmp = document.createElement('span');
    tmp.innerHTML = zkConnBadge(el.getAttribute('data-zkconn'), d);
    if (tmp.firstElementChild) el.replaceWith(tmp.firstElementChild);
  });
}
function zkToggleConn(k) {
  const box = document.getElementById('fbDetail')?.querySelector('.fb-conn');
  if (!box) return;
  box.querySelectorAll('.fb-conn-i').forEach(el => {
    const open = el.getAttribute('data-conn') === k && !el.classList.contains('open');
    el.classList.toggle('open', open);
    const ar = el.querySelector('.fb-conn-ar');
    if (ar) ar.textContent = open ? '▾' : '▸';
  });
}
function zkFleetConnHtml(d, isWin, isOn) {
  const id = encodeURIComponent(d.id);
  const dl = `<a class="mini primary" href="/api/remote/agent-setup/${id}${P()}">⬇ 一键安装脚本（自动识别 Win / Mac / Linux）</a>`;
  const row = (key, rank, rcls, no, title, desc, badge, btns, help) =>
    `<div class="fb-conn-i" data-conn="${key}">
      <div class="fb-conn-h" onclick="zkToggleConn('${key}')" title="点开看详情">
        <span class="fb-rank ${rcls}">${rank}</span><b>${no} ${title}</b>
        <span class="fb-help" tabindex="0" onclick="event.stopPropagation()">?<span class="fb-help-tip">${help}</span></span>
        <span class="sp"></span>${badge}<span class="fb-conn-ar">▸</span>
      </div>
      <div class="fb-conn-body"><p>${desc}</p><div class="fb-conn-b">${btns}</div></div>
    </div>`;
  return `<div class="fb-conn">
    <div class="fb-conn-t">🔌 连接方式 <span>电脑 / 云端 / 手机 · 按推荐顺序排列 · 点开看详情</span></div>
    <div class="fb-conn-g">A · 连这台电脑（设备端）</div>
    ${row('agent','推荐一','r1','①','一键脚本 · Agent',
      '适用：想让 AI 替你干活。双击后先自检已装/未装、缺啥自动补装，上线即有实时桌面、任务派发和控制引擎；只需目标机联网，代价是要装 Python 等轻量依赖。',
      zkConnBadge('agent', d), dl,
      '怎么操作：只点一个「⬇ 一键安装脚本」→ 拷到目标电脑双击 → 就完了。<br>下载时自动识别 Win / Mac / Linux 给对应脚本，运行后脚本再逐项自检已装/未装，缺 Python、依赖自动下载装好，写好开机自启并连回中控台，全程零选择、零填写。<br><b>推荐理由：</b>最傻瓜、功能最全（看桌面＋派任务＋AI 自动操作软件）；缺点是要装几个轻量依赖。')}
    ${row('cross','推荐二','r2','②','CrossDesk 配对码',
      '适用：只想人手动远程桌面、不想装 Python。在 2 号机装 CrossDesk，填 9 位设备 ID + 临时密码即可直控，最省事；代价是没有 AI 派任务和浏览器自动化引擎。',
      zkConnBadge('cross', d), `<button class="mini" onclick="zkFleetAdvanced(true,'cross')">填配对码 ›</button>`,
      '怎么操作：2 号机装好 CrossDesk，把它显示的 9 位设备 ID 和 6 位临时密码填进「填配对码」。<br>优点：不用装 Python，填两个数字就能远控，最省事。<br>缺点：只能人手动操作，没有 AI 派任务和浏览器自动化。')}
    ${row('rustdesk','备选','alt','③','RustDesk 兜底',
      '适用：CrossDesk 异常时人工接管。成熟稳定、保留原生凭据与导入导出；代价是同样只有远控，不带 Agent 自动干活能力。',
      zkConnBadge('rustdesk', d), `<button class="mini" onclick="zkFleetAdvanced(true,'rustdesk')">原生配置 ›</button>`,
      '怎么操作：2 号机装 RustDesk，把它的 ID / 临时密码填进「原生配置」。<br>优点：成熟稳定，支持自建中继和凭据导入导出，适合当备用。<br>缺点：同样只有远控，不带 Agent 自动干活能力。')}
    <div class="fb-conn-g">B · 连云端 / 服务器（云端连接页）</div>
    ${row('ssh','推荐三','r3','④','SSH 隧道',
      '适用：运维、命令行操作和端口转发。支持密码 / 私钥 / ProxyJump / 端口转发，加密可靠；代价是需懂命令行，不提供图形化桌面直控。',
      zkConnBadge('ssh', d), `<button class="mini" onclick="openSettings('cloud')">SSH 配置 ›</button>`,
      '怎么操作：进「手机连接 → 云服务器连接」选 ④ SSH，填主机、端口 22、用户名，选密码或传私钥，点「测试连接」。<br>优点：运维命令行、传文件、端口转发最稳，加密可靠。<br>缺点：需要懂点命令，看不到图形化桌面；适合管服务器，不适合连 2 号机干活。')}
    ${row('direct','备选','alt','⑤','直连 WSS',
      '适用：服务器有公网 IP 或域名。填地址 + 口令 / Bearer Token / API Key 直接连，延迟最低；代价是需放行端口、会暴露公网。',
      zkConnBadge('direct', d), `<button class="mini" onclick="openSettings('cloud')">去配置 ›</button>`,
      '怎么操作：在云服务器连接里选 ① 直连，填域名或公网 IP，再填口令 / Bearer Token / API Key，测试通过即可设为当前。<br>优点：延迟最低、配置最快。<br>缺点：要放行端口并暴露公网，建议配合强口令或 API Key。')}
    ${row('tailscale','备选','alt','⑥','Tailscale 私有专线',
      '适用：异地设备组网且注重安全。100.x 加密内网、不暴露公网端口；代价是两端都要装 Tailscale 并登录同一账号。',
      zkConnBadge('tailscale', d), `<button class="mini" onclick="openSettings('cloud')">去配置 ›</button>`,
      '怎么操作：两端都装 Tailscale 登录同一账号，在云服务器连接里选 ② 并填 100.x 地址或 MagicDNS。<br>优点：加密私网，不暴露任何公网端口，异地最安全。<br>缺点：两端都要多装一个软件并登录。')}
    ${row('relay','备选','alt','⑦','反向中继隧道',
      '适用：云端或设备没有公网 IP。目标机主动长连接回来，不用开任何端口；代价是需先在云端跑一次中继脚本。',
      zkConnBadge('relay', d), `<button class="mini" onclick="openSettings('cloud')">去配置 ›</button>`,
      '怎么操作：云端无公网 IP 时，在云服务器连接里选 ③，复制生成的「中继命令」到云端跑一次，再填接入口令。<br>优点：不用公网 IP、不用开端口，主动连回来。<br>缺点：云端要多跑一个常驻脚本，依赖中控台在线。')}
    <div class="fb-conn-g">C · 连手机（把手机当一台设备）</div>
    ${row('mobile','备选','alt','⑧','章鱼应用 · 扫码连接',
      '适用：把手机当作遥控端接入中控台。手机装「章鱼应用 APK」或扫「手机连接 → 扫码连接」的二维码，即可看设备、下指令；优点同 Wi-Fi 零配置；代价是手机本身不跑 PC 端 Agent。',
      zkConnBadge('mobile', d), `<button class="mini" onclick="openSettings('qr')">扫码连接 ›</button>`,
      '怎么操作：进「手机连接 → 扫码连接」，手机连同一 Wi-Fi 扫二维码直接打开控制台；或在下载中心装「章鱼应用 APK」登录同一账号。<br>优点：不用记 IP、不用装 Python，手机随时遥控家里电脑。<br>缺点：手机是控制端，不提供把手机屏幕当作 AI 自动操作的被控桌面。')}
    ${row('mobile_ctrl','备选','alt','⑨','手机远控（CrossDesk / RustDesk 手机端）',
      '适用：把手机本身当作一台被控设备纳入清单。手机装 CrossDesk 或 RustDesk App，将设备 ID + 临时密码填入远控并命名为「手机」；优点是手机也能进设备清单统一远控；代价是纯远控、无 AI 任务派发。',
      zkConnBadge('mobile_ctrl', d), `<button class="mini" onclick="zkFleetAdvanced(true,'cross')">填手机配对码 ›</button>`,
      '怎么操作：手机装 CrossDesk（或 RustDesk）App，记下它显示的设备 ID 与临时密码；在中控台点「＋ 增加设备」新建一台、系统选 Android / iPhone，再进「填配对码」填入。<br>优点：手机也成了一台可远程查看屏幕、操作触控的设备。<br>缺点：由远控软件提供手机被控能力，中控台不自带手机 Agent，因此不支持 AI 自动派任务。')}
    <div class="fb-conn-cred">🔑 凭据状态：访问口令 <b>已配置</b> · API Key 鉴权头 <b>${(cloudData.links || []).some(l => l.api_key_configured) ? '已配置' : '未配置'}</b> · 开机卡 Token <b>${(typeof cfgCache !== 'undefined' && cfgCache && cfgCache.power_tokens && cfgCache.power_tokens[d.id]?.configured) ? '已配置' : '未配置'}</b> · 设备 Agent ID <b>已内嵌脚本</b>（仅显示状态，不显示明文）</div>
  </div>`;
}
function zkRenderFleetB() {
  const devs = (typeof state !== 'undefined' && state && state.devices) ? state.devices : [];
  const list = document.getElementById('fbDevList'), det = document.getElementById('fbDetail');
  if (!list || !det) return;
  const prevInp = det.querySelector('input[data-token]');
  const keep = prevInp && prevInp.value ? { id: prevInp.dataset.token, v: prevInp.value } : null;
  if (!devs.length) {
    list.innerHTML = '<p class="cfg-tip">还没有设备。</p>';
    det.innerHTML = '<p class="cfg-tip">请先在 config/devices.yaml 中添加设备。</p>';
    return;
  }
  if (!zkFleetSel || !devs.some(d => d.id === zkFleetSel)) zkFleetSel = devs[0].id;
  const tokens = (typeof cfgCache !== 'undefined' && cfgCache && cfgCache.power_tokens) || {};
  const live = (typeof xExt !== 'undefined' && xExt && xExt.remote && xExt.remote.live) || {};
  const isOn = d => d.agent === 'online' || d.agent === 'busy' || d.power === 'on';
  const isLive = d => !!(live[d.id] || d.live || d.frame);
  list.innerHTML = devs.map(d => `<div class="fb-di ${d.id === zkFleetSel ? 'on' : ''}" onclick="zkFleetSelect('${escapeAttr(d.id)}')">
    <span class="fb-dot ${isOn(d) ? '' : 'off'}"></span>
    <div class="fb-di-txt"><span class="nm">${escapeHtml(d.name)}</span>
    <div class="sm">${escapeHtml(d.id)} · ${escapeHtml(d.os || '')}</div></div>
    <button class="mini fb-edit" onclick="event.stopPropagation();zkFleetAddDevice('edit','${escapeAttr(d.id)}')">✎ 修改</button></div>`).join('') +
    '<button class="mini zk-ad-add" onclick="zkFleetAddDevice()">＋ 增加设备</button>';
  const d = devs.find(x => x.id === zkFleetSel) || devs[0];
  const tk = tokens[d.id] || { configured: false };
  const dlOne = `<a class="mini primary" href="/api/remote/agent-setup/${encodeURIComponent(d.id)}${P()}">⬇ 一键安装脚本（自动识别系统）</a>`;
  det.innerHTML = `
    <div class="fb-hero">
      <div><b>${escapeHtml(d.name)}</b><div class="sm">${isOn(d) ? '设备已连接 · 可直控桌面' : '未连接 · 运行一键脚本即可自动上线'}</div></div>
      <div class="btns">
        ${dlOne}
        <button class="mini" onclick="zkFleetAddDevice('edit','${escapeAttr(d.id)}')">✎ 修改</button>
        <button class="mini" onclick="xSelectDev('${escapeAttr(d.id)}');closeSettings()">查看实时桌面</button>
      </div>
    </div>
    <div class="fb-line"><label>开机卡</label>
      <input type="password" data-token="${escapeAttr(d.id)}" placeholder="${tk.configured ? '留空不改' : '粘贴开机卡 token'}" autocomplete="off">
      <span class="fb-tag ${tk.configured ? 'ok' : 'off'}">${tk.configured ? '已配置' : '未配置'}</span>
      <button class="mini" onclick="saveSettings()">保存</button>
    </div>
    ${zkFleetConnHtml(d, false, isOn)}
    <div class="fb-line"><label>连接测试</label>
      <span style="color:var(--fg3)">${isOn(d) ? '在线，可查状态与直控' : '等待设备 Agent 上报'}</span>
      <span class="sp"></span><button class="mini" onclick="power('${escapeAttr(d.id)}','status')">🔌 查连接状态</button>
    </div>
    <div class="fb-line"><label>控制引擎</label>
      <span class="fb-tag ${(d.engine_preset || 'playwright_cua') === 'playwright_cua' ? 'ok' : ''}" id="fbEngPreset">${escapeHtml(zkEngineLabel(d.engine_preset || 'playwright_cua'))}</span>
      <span class="fb-tag" id="fbEngTags">检测中…</span>
      <span class="sp"></span><button class="mini" onclick="zkFleetEngines()">查部署状态</button>
      <button class="mini" onclick="zkFleetAddDevice('edit','${escapeAttr(d.id)}');setTimeout(()=>document.getElementById('zkAdEnginePick')?.scrollIntoView({block:'center'}),80)">✎ 调整引擎</button>
    </div>
    <div class="fb-line"><label>更多</label>
      <span style="color:var(--fg3)">CrossDesk / RustDesk 原生凭据、导入导出、诊断</span>
      <button class="mini" onclick="zkFleetAdvanced(true)">展开 ›</button>
    </div>`;
  if (keep) {
    const el = det.querySelector(`input[data-token="${CSS.escape ? CSS.escape(keep.id) : keep.id}"]`);
    if (el) el.value = keep.v;
  }
  const svc = document.getElementById('fbService');
  if (svc) svc.innerHTML = `<div class="fb-opts">
      <div class="fb-opt sel"><b><span class="fb-dot"></span>实时桌面 · 零配置（推荐）</b>
        <p>在目标电脑运行一键脚本，自动上报真画面，网页 / 手机 / 桌面通用。</p>
        <div style="margin-top:10px"><button class="mini" onclick="zkFleetAdvanced(true,'remote')">配置与部署 ›</button></div></div>
      <div class="fb-opt"><b><span class="fb-dot off"></span>CrossDesk</b>
        <p>设备 ID + 密码原生远控，支持导入导出原生配置。</p>
        <div style="margin-top:10px"><button class="mini" onclick="zkFleetAdvanced(true,'cross')">原生配置 ›</button></div></div>
      <div class="fb-opt"><b><span class="fb-dot off"></span>RustDesk 兜底</b>
        <p>CrossDesk 异常时人工接管，保留原生字段与凭据。</p>
        <div style="margin-top:10px"><button class="mini" onclick="zkFleetAdvanced(true,'rustdesk')">原生配置 ›</button></div></div>
    </div>`;
  const onN = devs.filter(isOn).length, liveN = devs.filter(isLive).length;
  const st = document.getElementById('fbStatus');
  if (st) st.innerHTML = `<span><span class="fb-dot ${onN ? '' : 'off'}"></span>${devs.length} 台设备 · ${onN} 台在线 · ${liveN} 路实时画面</span>
    <button class="mini" onclick="zkFleetDiag()">诊断详情 ›</button>`;
  const dg = document.getElementById('fbDiag');
  if (dg) dg.textContent = (document.getElementById('diagBox')?.innerText) || '诊断加载中…';
  zkFleetEngines();
}
async function renderSetOverview() {
  const box = document.getElementById('ovBody');
  if (!box) return;
  let ver = '', bots = [], groups = [];
  try { ver = (await (await fetch(`/api/version${P()}`)).json()).version || ''; } catch (e) {}
  try { const d = await (await fetch(`/api/bots${P()}`)).json(); bots = d.bots || []; groups = d.groups || []; } catch (e) {}
  const devs = (typeof state !== 'undefined' && state.devices) ? state.devices : [];
  const on = devs.filter(d => d.online !== false).length;
  const bound = bots.filter(b => b.device_id).length;
  const plugins = (typeof xExt !== 'undefined' && xExt.plugins) ? xExt.plugins.length : '';
  box.innerHTML = `
  <div class="ov-cap">设备舰队</div><div class="ov-cards">
    <div class="ov-card" onclick="switchSetPage('fleet')"><div class="ov-em">🖥</div><b>${on || devs.length || 0} 台在线</b><span>共 ${devs.length} 台 · 桌面墙可控</span></div>
    <div class="ov-card" onclick="switchSetPage('engines')"><div class="ov-em">🛠</div><b>操作引擎</b><span>Cua 原生 · Playwright 网页</span></div>
    <div class="ov-card" onclick="switchSetPage('connect')"><div class="ov-em">📱</div><b>手机连接</b><span>扫码连接 · 云服务器 · 网络</span></div>
  </div>
  <div class="ov-cap">BOT 团队</div><div class="ov-cards">
    ${bots.slice(0, 4).map(b => `<div class="ov-card ov-bot" onclick="switchSetPage('team')"><div class="ov-em">${b.avatar || '🤖'}</div><b>${escapeHtml(b.name)}</b><span>${escapeHtml((b.model || '默认模型') + (b.device_id ? ' · → ' + b.device_id : ''))}</span></div>`).join('')}
    <div class="ov-card ov-add" onclick="switchSetPage('team')"><div class="ov-em">＋</div><b>新 Bot</b><span>&nbsp;</span></div>
  </div>
  <div class="ov-cap">运行状态</div><div class="ov-cards">
    <div class="ov-card" onclick="switchSetPage('models')"><small>⚡ 模型 ›</small><div class="ov-big">${(typeof xExt !== 'undefined' && xExt.providers) ? xExt.providers.length : ''} <small>供应商</small></div></div>
    <div class="ov-card" onclick="switchSetPage('market_ext')"><small>🧩 插件 ›</small><div class="ov-big">${plugins} <small>项能力</small></div></div>
    <div class="ov-card" onclick="switchSetPage('team')"><small>👥 团队 ›</small><div class="ov-big">${bots.length} <small>BOT · ${groups.length} 群 · 绑定 ${bound}</small></div></div>
    <div class="ov-card" onclick="switchSetPage('usage')"><small>📈 用量 ›</small><div class="ov-big" id="ovUsageN">— <small>任务</small></div><span style="font-size:9.5px;color:var(--mut)">看门狗 5 分钟巡检</span></div>
    <div class="ov-card" onclick="switchSetPage('security_perms')"><small>🔑 安全 ›</small><div class="ov-big" style="font-size:13px">审计开启</div><span style="font-size:9.5px;color:var(--mut)">口令 · sharecode · AES-256</span></div>
    <div class="ov-card" onclick="switchSetPage('appearance')"><small>🎨 外观 ›</small><div class="ov-big" style="font-size:13px">${document.documentElement.dataset.theme === 'light' ? '浅色' : '深色'} <small>主题</small></div></div>
  </div>
  <div class="ov-ver">⚡ ${escapeHtml(ver || '中控台')} · 每项卡片可点击直达对应设置</div>`;
}
async function renderSetUsage() {
  const box = document.getElementById('usageBody');
  if (!box) return;
  let tasks = [];
  try { tasks = (await (await fetch(`/api/bots/tasks${P()}`)).json()).tasks || []; } catch (e) {}
  const done = tasks.filter(t => t.state === 'done').length, run = tasks.filter(t => ['running', 'dispatched'].includes(t.state)).length,
    pend = tasks.filter(t => ['pending_approval', 'pending'].includes(t.state)).length, fail = tasks.filter(t => t.state === 'failed').length;
  box.innerHTML = `
  <div class="ov-cap">BOT 任务用量（累计）</div><div class="ov-cards">
    <div class="ov-card"><div class="ov-big">${tasks.length} <small>总任务</small></div><span style="font-size:9.5px;color:var(--mut)">分派到设备与 BOT 的全部任务</span></div>
    <div class="ov-card"><div class="ov-big" style="color:var(--ok,#3ecf8e)">${done} <small>完成</small></div><span style="font-size:9.5px;color:var(--mut)">已执行成功</span></div>
    <div class="ov-card"><div class="ov-big">${run} <small>运行中</small></div><span style="font-size:9.5px;color:var(--mut)">设备 Agent / 引擎执行</span></div>
    <div class="ov-card"><div class="ov-big" style="color:var(--warn,#e8b34b)">${pend} <small>待审批</small></div><span style="font-size:9.5px;color:var(--mut)">敏感操作等待确认</span></div>
    <div class="ov-card"><div class="ov-big" style="color:var(--err,#ff6b6b)">${fail} <small>失败</small></div><span style="font-size:9.5px;color:var(--mut)">看门狗会自动重试</span></div>
  </div>
  <div class="ov-cap">说明</div>
  <div class="ov-note">模型 Token 用量由各供应商控制台统计（DeepSeek / GLM / Qwen 等免费与付费渠道分开计费），中控台不存储密钥明文；任务流水与审计见「账户与安全」。定时任务由 BOT 看门狗每 5 分钟巡检一次。</div>`;
  const ov = document.getElementById('ovUsageN');
  if (ov) ov.innerHTML = `${tasks.length} <small>任务</small>`;
}

/* ---------- V0.1.2 方案 A 电脑操作引擎（Cua Driver + Playwright MCP）---------- */
let cuStatus = null;
function engineTags(id) {
  const info = cuStatus && cuStatus.device_engines && cuStatus.device_engines[id];
  const list = (info && info.engines) || [];
  if (!list.length) return '';
  return `<div class="eng-tags">${list.map(e =>
    `<span class="etag">${e === 'cua_driver' ? '⚙ Cua' : '🌐 Playwright'}</span>`).join('')}</div>`;
}

async function loadComputerUse() {
  const box = document.getElementById('cuEngines');
  try {
    const r = await fetch(`/api/computer-use/status${P()}`);
    if (!r.ok) { if (box) box.textContent = '引擎状态加载失败'; return; }
    cuStatus = await r.json();
    const cfg = cuStatus.config || {};
    if (box) {
      box.innerHTML = (cuStatus.engines || []).map(e => `
        <div class="fact-row">
          <b>${escapeHtml(e.name)}</b>
          <span>${escapeHtml(e.license)} · 锁定 ${escapeHtml(e.pinned_version)}</span>
          <em class="${e.ready ? 'ok' : 'no'}">${e.ready ? '本机已就绪' : '未安装'}</em>
        </div>`).join('') +
        `<div class="fact-row"><b>50 台基线</b><span>并发上限 ${cfg.max_concurrent} · 按需推屏${cfg.screen_on_demand ? '开' : '关'} · 轨迹 ${(cuStatus.fleet || {}).traces || 0} 条</span><em class="ok">免费开源</em></div>`;
    }
    const auto = document.getElementById('cuAuto');
    const def = document.getElementById('cuDefault');
    const max = document.getElementById('cuMax');
    const od = document.getElementById('cuOnDemand');
    if (auto) auto.checked = !!cfg.auto_route;
    if (def) def.value = cfg.default_engine || 'cua_driver';
    if (max) max.value = cfg.max_concurrent || 8;
    if (od) od.checked = !!cfg.screen_on_demand;
    const tr = await fetch(`/api/computer-use/traces${P() ? P() + '&' : '?'}limit=12`);
    if (tr.ok) {
      const data = await tr.json();
      const el = document.getElementById('cuTraces');
      if (el) el.innerHTML = (data.traces || []).length ? data.traces.map(t =>
        `<div class="cfg-item"><span class="nm">${escapeHtml(t.device_id)} · ${escapeHtml(t.engine)}</span>
         <span class="st ${t.ok ? 'st-yes' : 'st-no'}">${t.ok ? '成功' : '失败'}</span>
         <div class="pdesc">${escapeHtml(String(t.result || '').slice(0, 160))}</div></div>`).join('')
        : '<p class="cfg-tip">暂无执行轨迹；下发「AI 操控应用」任务后将在此留痕。</p>';
    }
    renderWall(); renderDeck();
  } catch (e) { if (box) box.textContent = '引擎状态加载失败：' + escapeHtml(e); }
}

async function saveComputerUseConfig() {
  const body = {
    auto_route: !!(document.getElementById('cuAuto')?.checked),
    default_engine: document.getElementById('cuDefault')?.value || 'cua_driver',
    max_concurrent: Number(document.getElementById('cuMax')?.value || 8),
    screen_on_demand: !!(document.getElementById('cuOnDemand')?.checked),
  };
  await fetch(`/api/computer-use/config${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function testComputerUse() {
  const out = document.getElementById('cuTestOut');
  const sel = document.getElementById('cuDefault');
  if (out) out.textContent = '正在启动引擎 MCP 自检（不执行任何点击）…';
  try {
    const r = await fetch(`/api/computer-use/test${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: sel ? sel.value : 'cua_driver' }),
    });
    const d = await r.json();
    if (out) out.textContent = d.ready
      ? `✓ ${d.name} 自检通过：${d.tool_count || 0} 个原生工具（${d.detail}）`
      : `⚠ ${d.name}：${d.detail}`;
  } catch (e) { if (out) out.textContent = '自检失败：' + escapeHtml(e); }
}

async function installComputerUse(engine) {
  const out = document.getElementById('cuTestOut');
  if (out) out.textContent = '正在按系统向所有在线设备下发锁定版本安装命令…';
  try {
    const r = await fetch(`/api/computer-use/install/${encodeURIComponent(engine)}${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const d = await r.json();
    if (out) out.textContent = `✓ 已向 ${d.count || 0} 台设备下发安装任务（版本锁 ${d.pinned_version || ''}，离线包优先）`;
  } catch (e) { if (out) out.textContent = '下发失败：' + escapeHtml(e); }
}

/* ---------- 外观主题（浅色 / 深色 / 原生雾蓝） ---------- */
function applyTheme(theme, persist = true) {
  const t = ['light', 'dark', 'mist'].includes(theme) ? theme : 'mist';
  document.documentElement.setAttribute('data-theme', t);
  document.querySelectorAll('.theme-card').forEach(c => c.classList.toggle('on', c.dataset.theme === t));
  if (persist) {
    fetch(`/api/console/ext${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: t }),
    });
  }
}
function applyUiPrefs(cfg) {
  const fs = Math.max(12, Math.min(18, Number(cfg.font_size) || 14));
  document.documentElement.style.setProperty('--base-fs', fs + 'px');
  document.documentElement.setAttribute('data-density', cfg.density || 'normal');
  const badge = document.getElementById('verBadge');
  if (badge) badge.style.display = cfg.show_update_badge === false ? 'none' : '';
}
function loadAppearance() {
  const cfg = (xExt && xExt.config) || {};
  applyTheme(cfg.theme || 'mist', false);
  applyUiPrefs(cfg);
  const set = (id, v) => { const e = document.getElementById(id); if (e && v !== undefined && v !== null) e.value = v; };
  const chk = (id, v) => { const e = document.getElementById(id); if (e && v !== undefined) e.checked = !!v; };
  set('cfgDensity', cfg.density || 'normal'); set('cfgFontSize', String(cfg.font_size || 14));
  set('cfgRightW', cfg.right_pane_width || 460);
  chk('cfgVerBadge', cfg.show_update_badge !== false); chk('cfgAnim', cfg.animations !== false);
  if (cfg.permission_mode) {
    const p2 = document.getElementById('cfgPerm2'); if (p2) p2.value = cfg.permission_mode;
    const p1 = document.getElementById('cfgPerm'); if (p1) p1.value = cfg.permission_mode;
    const pb = document.getElementById('xPermBtn'); if (pb) pb.textContent = xPermissionLabel[cfg.permission_mode] || '🛡 先确认 ▾';
  }
  xLoadPaneWidth();
}
function saveAppearance() {
  const cfg = {
    theme: document.documentElement.getAttribute('data-theme') || 'mist',
    density: document.getElementById('cfgDensity')?.value || 'normal',
    font_size: Number(document.getElementById('cfgFontSize')?.value || 14),
    right_pane_width: Number(document.getElementById('cfgRightW')?.value || 460),
    show_update_badge: document.getElementById('cfgVerBadge')?.checked !== false,
    animations: document.getElementById('cfgAnim')?.checked !== false,
    permission_mode: document.getElementById('cfgPerm2')?.value || 'confirm',
  };
  applyUiPrefs(cfg);
  return cfg;
}

/* ---------- 诊断与备份 ---------- */
function renderDiag() {
  const d = xExt && xExt.diag;
  if (!d) return;
  const lines = d.checks.map(c => `<div class="${c.ok ? '' : 'warn'}">${c.ok ? '✓' : '⚠'} ${escapeHtml(c.name)}：${escapeHtml(c.msg)}</div>`).join('');
  const box = document.getElementById('diagBox'); if (box) box.innerHTML = lines;
  const panel = document.getElementById('diagPanel'); if (panel) panel.innerHTML = lines;
  const net = document.getElementById('netInfo');
  if (net) net.textContent = `${d.devices} 台设备 · ${d.agents_online} 台 Agent 在线 · ${d.live_frames} 路真画面 · ${d.cloud_online}/${d.cloud_links} 条云连接在线`;
}
async function exportConfig() {
  const r = await fetch(`/api/console/backup${P()}`);
  if (!r.ok) { xToast('导出失败：' + r.status); return; }
  const d = await r.json();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' }));
  a.download = `zhongkongtai-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click(); URL.revokeObjectURL(a.href);
  xToast('配置备份已导出（不含密钥）');
}
async function importConfig(input) {
  const f = input.files?.[0]; if (!f) return;
  try {
    const cfg = JSON.parse(await f.text());
    const r = await fetch(`/api/console/backup${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg),
    });
    xToast(r.ok ? '✓ 配置已恢复（密钥需单独填写）' : '导入失败：' + r.status);
    loadExt();
  } catch (e) { xToast('导入失败：文件格式错误'); }
  input.value = '';
}

/* ---------- 云服务器连接：直连 / Tailscale / 反向中继 ---------- */
function cloudUrl(l) {
  const scheme = l.scheme || 'https';
  let host = (l.host || '').trim();
  const port = (l.port || '').trim();
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  if (port && !host.split(']').pop().includes(':')) host += ':' + port;
  return `${scheme}://${host}`;
}
function onCloudMode() {
  const m = document.getElementById('clMode')?.value;
  const hr = document.getElementById('clHostRow'); const pr = document.getElementById('clPortRow');
  const tr = document.getElementById('clTokenRow'); const sb = document.getElementById('clSshBox');
  const ur = document.getElementById('clSshUserRow');
  if (hr) hr.style.display = m === 'relay' ? 'none' : '';
  if (pr) pr.style.display = m === 'relay' ? 'none' : '';
  if (tr) tr.style.display = m === 'ssh' ? 'none' : '';
  if (sb) sb.hidden = m !== 'ssh';
  if (ur) ur.hidden = m !== 'ssh';
  const port = document.getElementById('clPort');
  if (port && m === 'ssh') port.value = '22';
  else if (port && (port.value === '22' || !port.value) && m !== 'ssh') port.value = '443';
  const scheme = document.getElementById('clScheme');
  if (scheme) scheme.disabled = m === 'ssh';
  const label = document.getElementById('clKeyLabel');
  const key = document.getElementById('clKey');
  const hint = document.getElementById('clKeyHint');
  if (label) label.textContent = m === 'ssh' ? '密码 / API Key' : (m === 'relay' ? '中继接入口令' : '口令 / API Key');
  if (key) key.placeholder = m === 'ssh'
    ? '填 SSH 密码或云端 API Key 其一即可（留空 = 不改）'
    : (m === 'relay' ? '云端中继代理接入凭证（留空 = 不改）' : '填云端口令或 API Key 其一即可（留空 = 不改）');
  if (hint) hint.textContent = m === 'relay'
    ? '自动写入中继握手口令，加密保存'
    : '自动识别 Bearer Token / X-API-Key / 访问口令，加密保存';
  if (m === 'ssh') onSshAuth();
}
function onSshAuth() {
  const a = document.getElementById('clSshAuth')?.value;
  const pr = document.getElementById('clSshPassRow');
  const kr = document.getElementById('clSshKeyRow');
  const fr = document.getElementById('clSshPhraseRow');
  if (pr) pr.hidden = a !== 'password';
  if (kr) kr.hidden = a !== 'private_key';
  if (fr) fr.hidden = a !== 'private_key';
}
async function readSshKeyFile(input) {
  const f = input.files?.[0]; if (!f) return;
  const el = document.getElementById('clSshKey');
  if (el) el.value = await f.text();
  input.value = '';
  xToast('已读取私钥：' + f.name);
}
async function restoreCloudAuth() {
  // 已切换云端但本标签页 sessionStorage 无 Key 时，从本机配置恢复一次（绕过云端重定向）
  if (!apiBase() || sessionStorage.getItem(CLOUD_KEY_KEY)) return;
  try {
    const origin = location.origin;
    const d = await fetch(`${origin}/api/cloud/links${P()}`).then(r => r.json());
    if (d.active_id) {
      const a = await fetch(`${origin}/api/cloud/links/${encodeURIComponent(d.active_id)}/activate${P()}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json());
      if (a.api_key) setCloudApiKey(a.api_key, a.api_key_header || 'auto');
    }
  } catch (e) { /* 本机不可达时沿用 ?password= 兜底 */ }
}
async function loadCloudLinks() {
  try {
    const r = await fetch(`${location.origin}/api/cloud/links${P()}`);
    if (!r.ok) return;
    cloudData = await r.json();
    renderCloudLinks();
    restoreCloudAuth();
  } catch (e) { /* 静默 */ }
}
function renderCloudLinks() {
  const box = document.getElementById('cloudLinkList');
  const ts = cloudData.tailscale || {};
  const tsBox = document.getElementById('tailscaleBox');
  if (tsBox) tsBox.textContent = ts.available
    ? `Tailscale CLI 可用${ts.self ? ' · 本机 ' + ts.self : ''} · 发现 ${(ts.peers || []).length} 个节点${(ts.peers || []).length ? '：' + ts.peers.map(p => p.name + (p.online ? '(在线)' : '(离线)')).join('、') : ''}`
    : '未检测到本机 Tailscale CLI；仍可直接填云端 100.x.x.x / MagicDNS 使用加密专线。';
  if (box) {
    box.innerHTML = (cloudData.links || []).map(l => {
      const on = l.status === 'online';
      return `<div class="cloud-link-row">
        <span class="cl-nm">${escapeHtml(l.name)}</span>
        <span class="st ${on ? 'st-yes' : 'st-no'}">${on ? '● 在线' : '○ 离线'}</span>
        <span class="cl-meta">${escapeHtml(l.mode_name)} · ${escapeHtml(l.mode === 'relay' ? 'relay:' + (l.relay_id || l.id) : (l.mode === 'ssh' ? `${l.username || ''}@${l.host}:${l.port || 22}` : cloudUrl(l)))}${l.latency_ms != null ? ' · ' + l.latency_ms + 'ms' : ''}${l.api_key_configured ? ' · <b>API Key ' + escapeHtml(l.api_key_masked || '••••••') + '</b>' : ''}${l.mode === 'ssh' && l.port_forward_rules?.length ? '<br><span class="cfg-hint">端口转发：' + escapeHtml(l.port_forward_rules.map(r => `${r.direction} ${r.listen_port}:${r.target_host}:${r.target_port}`).join('，')) + '</span>' : ''}${l.error ? '<br><span style="color:var(--amber)">' + escapeHtml(l.error) + '</span>' : ''}</span>
        <span class="cl-actions">
          <button class="mini" onclick="testCloudLink('${escapeAttr(l.id)}')">测试连接</button>
          <button class="mini" onclick="activateCloud('${escapeAttr(l.id)}')">${cloudData.active_id === l.id ? '✓ 当前连接' : '设为当前'}</button>
          ${l.mode === 'relay' ? `<button class="mini" onclick="showRelayCmd('${escapeAttr(l.id)}')">中继命令</button>` : ''}
          ${l.mode === 'ssh' ? `<button class="mini" onclick="showSshCmd('${escapeAttr(l.id)}')">SSH 命令</button>` : ''}
          <button class="mini" onclick="deleteCloudLink('${escapeAttr(l.id)}')">删除</button>
        </span>
      </div>`;
    }).join('') || '<p class="cfg-tip">还没有配置云服务器连接。选择上方四种方式之一添加，后台自动探活与重连。</p>';
  }
  renderCloudIndicator();
  try { zkFleetConnRefresh(); } catch (_) {}
}
function renderCloudIndicator() {
  const el = document.getElementById('cloudInd');
  if (!el) return;
  const l = (cloudData.links || []).find(x => x.id === cloudData.active_id);
  const base = apiBase();
  if (!l && !base) { el.hidden = true; return; }
  el.hidden = false;
  el.className = 'cloud-ind ' + (l && l.status !== 'online' ? 'off' : '');
  el.innerHTML = `<span class="dot"></span>${escapeHtml(l ? l.name : '已连接云端')} · ${base ? '已切换' : '本机'}`;
}
async function saveCloudLink() {
  const get = id => document.getElementById(id)?.value?.trim() || '';
  const mode = get('clMode') || 'direct';
  const secret = get('clKey');                       // 普通用户只需填这一个凭证
  const apiKey = get('clApiKey') || secret;          // 单独 API Key 优先，否则复用主凭证
  const body = {
    name: get('clName') || `我的云服务器-${mode}`,
    mode,
    host: get('clHost'),
    port: get('clPort') || (mode === 'ssh' ? '22' : '443'),
    scheme: get('clScheme') || 'https',
    token: get('clToken') || (mode === 'relay' ? secret : ''),
    api_key: apiKey,
    api_key_header: get('clApiKeyHeader') || 'auto',
    auto_reconnect: document.getElementById('clAuto')?.checked !== false,
  };
  if (mode === 'ssh') {
    Object.assign(body, {
      username: get('clSshUser') || 'root',
      auth_method: get('clSshAuth') || 'password',
      password: get('clSshPass') || secret,
      private_key: get('clSshKey'),
      passphrase: get('clSshPhrase'),
      proxy_jump: get('clSshJump'),
      port_forwards: get('clSshForwards'),
      host_key: get('clSshHostKey') || 'auto',
      timeout: Number(get('clSshTimeout') || 10),
      keepalive: Number(get('clSshKeepalive') || 30),
      keepalive_count: Number(get('clSshKeepaliveCount') || 3),
    });
  }
  const r = await fetch(`/api/cloud/links${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json();
  if (r.ok) {
    for (const id of ['clKey', 'clToken', 'clApiKey', 'clSshPass', 'clSshKey', 'clSshPhrase']) {
      const el = document.getElementById(id); if (el) el.value = '';
    }
    if (apiKey) setCloudApiKey(apiKey, body.api_key_header);
    xToast(`✓ 云连接已保存并探测：${d.link.status === 'online' ? '在线' : '待连接（自动重连中）'}` + (d.link.error ? ' · ' + d.link.error : ''));
    loadCloudLinks(); renderDiag();
  } else xToast('保存失败：' + (d.detail || r.status));
}
async function testCloudLink(id) {
  xToast('正在探测云端连通性…');
  const r = await fetch(`/api/cloud/links/${encodeURIComponent(id)}/test${P()}`, { method: 'POST' });
  const d = await r.json();
  xToast(d.online ? `✓ 连接正常 · ${d.latency_ms ?? 0}ms` : `连接失败：${d.message || '请检查地址/口令'}`);
  loadCloudLinks();
}
async function activateCloud(id) {
  const r = await fetch(`/api/cloud/links/${encodeURIComponent(id)}/activate${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  if (!r.ok) { xToast('切换失败'); return; }
  const act = await r.json();
  const l = (cloudData.links || []).find(x => x.id === id);
  if (!l) {
    localStorage.removeItem(CLOUD_BASE_KEY); localStorage.removeItem(CLOUD_PASS_KEY);
    setCloudApiKey('');
    xToast('已回到本机中控台'); connect();
  } else if (l.mode === 'relay') {
    setCloudApiKey('');
    xToast('反向中继由云端主动连入，本机保持当前入口；请点「中继命令」在云端运行代理');
  } else if (l.mode === 'ssh') {
    setCloudApiKey('');
    showSshCmd(id);
  } else {
    localStorage.setItem(CLOUD_BASE_KEY, cloudUrl(l));
    localStorage.setItem(CLOUD_PASS_KEY, currentPassword() || '');
    setCloudApiKey(act.api_key || '', act.api_key_header || 'auto');
    xToast(`✓ 已切换到云服务器：${l.name}`);
    connect(); checkVersion();
  }
  loadCloudLinks();
}
async function deleteCloudLink(id) {
  if (!confirm('确认删除这条云服务器连接？')) return;
  await fetch(`/api/cloud/links/${encodeURIComponent(id)}${P()}`, { method: 'DELETE' });
  if (cloudData.active_id === id) { localStorage.removeItem(CLOUD_BASE_KEY); localStorage.removeItem(CLOUD_PASS_KEY); setCloudApiKey(''); }
  xToast('已删除'); loadCloudLinks();
}
async function showRelayCmd(id) {
  const r = await fetch(`/api/cloud/relay-script/${encodeURIComponent(id)}${P()}`);
  const d = await r.json();
  if (d.ok) {
    copyText(d.command);
    alert('云端反向中继启动命令（已复制）：\n\n' + d.command + '\n\n' + d.hint);
  }
}
async function showSshCmd(id) {
  const r = await fetch(`/api/cloud/links/${encodeURIComponent(id)}/ssh-command${P()}`);
  const d = await r.json();
  if (d.ok) {
    copyText(d.command);
    alert('OpenSSH 原生隧道命令（已复制）：\n\n' + d.command + '\n\n' + d.hint);
  } else xToast('获取 SSH 命令失败：' + (d.detail || r.status));
}

/* ---------- 覆盖设置中心打开/保存，原字段一项不减 ---------- */
async function openSettings(pg) {
  document.getElementById('settingsMask').classList.add('open');
  document.getElementById('saveMsg').textContent = '';
  try {
    const r = await fetch(`/api/config${P()}`);
    if (r.status === 401) { document.getElementById('saveMsg').textContent = '口令错误，请重新输入'; if (!password) setPassword(); return; }
    cfgCache = await r.json();
    renderSettings();
    loadQr();
  } catch (e) { document.getElementById('saveMsg').textContent = '配置加载失败：' + e; }
  buildSetNav();
  switchSetPage(pg || 'overview');
  loadExt().then(() => { loadAppearance(); renderDiag(); if (setPage === 'overview') renderSetOverview(); });
  loadCloudLinks();
}

async function saveSettings() {
  const ui = saveAppearance();
  const pwd = document.getElementById('cfgPassword')?.value || '';
  const key = document.getElementById('cfgDshKey')?.value || '';
  const model = document.getElementById('cfgDshModel')?.value || '';
  const tokens = {};
  document.querySelectorAll('[data-token]').forEach(el => { if (el.value.trim()) tokens[el.dataset.token] = el.value.trim(); });
  const extPayload = {
    ...ui,
    current_model: (xExt && xExt.config && xExt.config.current_model) || model || '',
    permission_mode: ui.permission_mode,
  };
  const pkeyEl = document.querySelector('[data-pkey]');
  if (pkeyEl && pkeyEl.value.trim()) {
    extPayload.provider = { key: pkeyEl.dataset.pkey, api_key: pkeyEl.value.trim(),
      base_url: (document.querySelector(`[data-purl="${CSS.escape ? CSS.escape(pkeyEl.dataset.pkey) : pkeyEl.dataset.pkey}"]`) || {}).value || '' };
  }
  const payload = {
    password: pwd, power_tokens: tokens,
    dsh: { enabled: document.getElementById('cfgDshOn')?.checked || false, api_key: key, model: model },
    ...extPayload,
  };
  const msg = document.getElementById('saveMsg');
  msg.textContent = '保存中…';
  try {
    const r = await fetch(`/api/config${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (r.status === 401) { msg.textContent = '口令错误'; return; }
    if (!r.ok) { msg.textContent = '保存失败：HTTP ' + r.status; return; }
    const r2 = await fetch(`/api/console/ext${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(extPayload) });
    await saveComputerUseConfig();
    await saveActiveModels(false);
    msg.textContent = r2.ok ? '✓ 已保存，设置立即生效' : '✓ 基础设置已保存';
    if (pwd) { password = pwd; sessionStorage.setItem('zk_password', pwd); connect(); }
    cfgCache = await (await fetch(`/api/config${P()}`)).json();
    renderSettings(); loadExt();
    zkSyncSettingsToAgent();
  } catch (e) { msg.textContent = '保存失败：' + e; }
}

/* ===================================================================
   V0.1.1：模型供应商 / 主备模型 + 两套原生远控（CrossDesk MCP / RustDesk）
   =================================================================== */
let modelHub = { providers: [], all_models: [], active_model: '', fallback_model: '' };
let remoteNative = { primary: 'crossdesk', fallback: 'rustdesk', crossdesk: {}, rustdesk: {} };

async function loadModelHub(fallbackModel) {
  try {
    const r = await fetch(`/api/models/providers${P()}`);
    if (!r.ok) return;
    modelHub = await r.json();
    if (fallbackModel && !modelHub.active_model) modelHub.active_model = fallbackModel;
  } catch (e) { /* 离线静默 */ }
  renderModelSelects();
  renderProviderCards();
}
function renderModelSelects() {
  const opts = (modelHub.all_models || []).map(m => `<option value="${escapeAttr(m)}">${escapeHtml(m)}</option>`).join('');
  const am = document.getElementById('cfgDshModel');
  const fm = document.getElementById('cfgDshFallback');
  if (am) { am.innerHTML = '<option value="">— 选择主模型 —</option>' + opts; am.value = modelHub.active_model || ''; }
  if (fm) { fm.innerHTML = '<option value="">— 不设备用 —</option>' + opts; fm.value = modelHub.fallback_model || ''; }
  const nm = document.getElementById('xModelName');
  if (nm && modelHub.active_model) nm.textContent = modelHub.active_model;
}
async function saveActiveModels(toast = true) {
  const active = document.getElementById('cfgDshModel')?.value || modelHub.active_model || '';
  const fmEl = document.getElementById('cfgDshFallback');
  // 下拉尚未加载模型选项时不得把空值写回后端，避免清空已保存的备用模型
  const fallback = (fmEl && fmEl.options.length > 1)
    ? fmEl.value
    : (document.getElementById('cfgDshFallback')?.value || modelHub.fallback_model || '');
  try {
    const r = await fetch(`/api/models/active${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active_model: active, fallback_model: fallback }) });
    if (r.ok) {
      modelHub = { ...modelHub, ...(await r.json()) };
      renderModelSelects();
      renderProviderCards();
      zkSyncSettingsToAgent();
      if (toast) xToast(`主模型 ${active || '—'} · 备用 ${fallback || '无'}`);
    }
  } catch (e) { if (toast) xToast('保存主备模型失败：' + e); }
}
function renderProviderCards() {
  const box = document.getElementById('providerList');
  if (!box) return;
  box.innerHTML = (modelHub.providers || []).map(p => {
    const key = escapeAttr(p.key);
    const isActive = p.models.includes(modelHub.active_model);
    const isFallback = p.models.includes(modelHub.fallback_model);
    return `<div class="plug-card prov-card">
      <div class="plug-top"><span class="pname">⚡ ${escapeHtml(p.name)}</span>
        <span class="st ${p.api_key_configured ? 'st-yes' : 'st-no'}">${p.api_key_configured ? '✓ 密钥已配置' : '未配置'}</span>
        <span class="row-icos">
          <button class="ico-test" title="测试连接" onclick="testModelProvider('${key}',this)">🔌</button>
          <button class="ico-add" title="新增模型" onclick="addModel('${key}')">＋</button>
          <button class="ico-del" title="删除供应商" onclick="delProvider('${key}')">－</button>
        </span></div>
      <div class="plug-actions">
        <input type="password" data-pkey="${key}" placeholder="${p.api_key_configured ? 'API Key 留空不改' : '粘贴 API Key'}" autocomplete="off">
        <input type="text" data-purl="${key}" value="${escapeAttr(p.base_url || '')}" placeholder="Base URL">
        <button class="mini" onclick="saveProvider('${key}',this)">保存</button>
      </div>
      <div class="pdesc provider-models">
        ${p.models.map(m => `<span class="model-chip ${m === modelHub.active_model ? 'main' : (m === modelHub.fallback_model ? 'bak' : '')}"
          onclick="xUseModel('${escapeAttr(m)}','active_model')" title="点击设为主模型">${escapeHtml(m)}${m === modelHub.active_model ? ' ★主' : (m === modelHub.fallback_model ? ' ☆备' : '')}</span>`).join('')}
        ${p.models.map(m => `<button class="ico-del sm" title="删除模型 ${escapeAttr(m)}" onclick="delModel('${key}','${escapeAttr(m)}')">×</button>`).join('')}
      </div>
      <div class="plug-actions" style="margin-top:6px">
        <button class="mini" onclick="xUseModel('${escapeAttr(p.models[0] || '')}','active_model')">设为主模型</button>
        ${p.models[1] ? `<button class="mini" onclick="xUseModel('${escapeAttr(p.models[1])}','fallback_model')">设为备用</button>` : ''}
        <span class="cfg-hint">${isActive ? '当前主供应商' : (isFallback ? '当前备用供应商' : '')}</span>
      </div>
    </div>`;
  }).join('') || '<p class="cfg-tip">暂无供应商，点右上角 ＋ 新增。</p>';
}
async function saveProvider(key, btn) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const payload = {
    key, name: p.name, env: p.env, api_kind: p.api_kind, models: p.models,
    api_key: document.querySelector(`[data-pkey="${CSS.escape ? CSS.escape(key) : key}"]`)?.value || '',
    base_url: document.querySelector(`[data-purl="${CSS.escape ? CSS.escape(key) : key}"]`)?.value || '',
  };
  try {
    const r = await fetch(`/api/models/providers${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (r.ok) { modelHub = { ...modelHub, ...(await r.json()) }; renderProviderCards(); xToast(`${p.name} 已保存`); }
  } catch (e) { xToast('保存失败：' + e); }
}
async function testModelProvider(key, btn) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const payload = {
    base_url: document.querySelector(`[data-purl="${CSS.escape ? CSS.escape(key) : key}"]`)?.value || '',
    api_key: document.querySelector(`[data-pkey="${CSS.escape ? CSS.escape(key) : key}"]`)?.value || '',
  };
  if (btn) { btn.dataset.busy = '1'; btn.textContent = '⏳'; }
  try {
    const r = await fetch(`/api/models/providers/${encodeURIComponent(key)}/test${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await r.json();
    xToast(`${p.name || key}：${d.ok ? '✓' : '✗'} ${d.message}` + (d.latency_ms != null ? ` (${d.latency_ms}ms)` : ''));
    if (d.ok) { modelHub = { ...modelHub, ...d }; renderProviderCards(); renderModelSelects(); }
  } catch (e) { xToast('测试失败：' + e); }
  finally { if (btn) { delete btn.dataset.busy; btn.textContent = '🔌'; } }
}
function testActiveModel() {
  const active = document.getElementById('cfgDshModel')?.value || modelHub.active_model;
  const owner = (modelHub.providers || []).find(p => (p.models || []).includes(active)) || modelHub.providers?.[0];
  if (owner) testModelProvider(owner.key);
  else xToast('暂无可测试的供应商');
}
async function addProvider() {
  const name = prompt('新供应商名称（如：硅基流动 / 本地 vLLM）');
  if (!name || !name.trim()) return;
  const base_url = prompt('Base URL（OpenAI 兼容接口地址）', 'https://api.siliconflow.cn/v1') || '';
  const models = prompt('模型列表（逗号分隔）', 'deepseek-ai/DeepSeek-V3') || '';
  const key = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24) || ('p' + Date.now().toString().slice(-6));
  try {
    const r = await fetch(`/api/models/providers${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, name: name.trim(), base_url, models, api_kind: 'openai' }) });
    if (r.ok) { modelHub = { ...modelHub, ...(await r.json()) }; renderProviderCards(); renderModelSelects(); xToast('已新增供应商：' + name.trim()); }
  } catch (e) { xToast('新增失败：' + e); }
}
async function delProvider(key) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  if (!confirm('确定删除供应商「' + (p.name || key) + '」及其模型吗？')) return;
  try {
    const r = await fetch(`/api/models/providers/${encodeURIComponent(key)}${P()}`, { method: 'DELETE' });
    if (r.ok) { modelHub = { ...modelHub, ...(await r.json()) }; renderProviderCards(); renderModelSelects(); xToast('已删除供应商'); }
  } catch (e) { xToast('删除失败：' + e); }
}
async function addModel(key) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const m = prompt('为「' + (p.name || key) + '」新增模型 ID');
  if (!m || !m.trim()) return;
  await fetch(`/api/models/providers${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, models: [...(p.models || []), m.trim()] }) })
    .then(r => r.json()).then(d => { modelHub = { ...modelHub, ...d }; renderProviderCards(); renderModelSelects(); xToast('已新增模型：' + m.trim()); });
}
async function delModel(key, m) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const models = (p.models || []).filter(x => x !== m);
  await fetch(`/api/models/providers${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, models }) })
    .then(r => r.json()).then(d => { modelHub = { ...modelHub, ...d }; renderProviderCards(); renderModelSelects(); xToast('已移除模型：' + m); });
}

/* ---------- 两套原生远控：严格对齐官方源码的方式子面板 ---------- */
let nativeSpecs = { crossdesk: [], rustdesk: [] };
let nativeFacts = {};
const nativeTab = { crossdesk: 'device_id', rustdesk: 'id_relay' };

// 字段定义顺序与默认值严格对应 server/remote_native.py::_defaults()
const NATIVE_FIELDS = {
  crossdesk: {
    device_id: [
      ['device_id', '9 位设备 ID', 'text', '如：123456789'],
      ['password', '6 位访问密码', 'text', '6 位数字或英文字母，区分大小写'],
      ['server', '自建信令服务器', 'text', 'host:port[/path] 或 public（留空走官方）'],
      ['turn_mode', 'TURN 模式', 'select', '0=关闭/1=自动/2=UDP中继/3=TCP中继/4=仅服务端中继', ['0', '1', '2', '3', '4']],
      ['remember_password', '记住密码', 'check', ''],
    ],
    ip_direct: [
      ['enable_ip_direct', '允许 IP 直连', 'check', ''],
      ['ip_direct_only', '仅 IP 直连', 'check', ''],
      ['host', '目标 IP / 域名 / mDNS', 'text', 'IPv4、IPv6、域名或 .local'],
      ['port', '直连端口', 'number', '52888'],
      ['password', '6 位数字密码', 'text', '仅 6 位数字'],
      ['udp_port_range', 'UDP 端口范围', 'text', '可选'],
    ],
    web_client: [
      ['url', 'Web 客户端入口', 'text', 'https://web.crossdesk.cn/'],
      ['device_id', '9 位设备 ID', 'text', ''],
      ['password', '6 位访问密码', 'text', ''],
    ],
    cli_mcp: [
      ['mcp_path', 'MCP 包路径', 'text', '可选：crossdesk-mcp 本地路径'],
      ['cli_path', 'CLI 可执行路径', 'text', '可选'],
      ['mode', '运行模式', 'select', '', ['view', 'bridge', 'agent']],
      ['connection', '连接类型', 'select', '', ['device_id', 'ip']],
      ['device_id', '9 位设备 ID', 'text', 'connection=device_id 时使用'],
      ['host', '目标主机', 'text', 'connection=ip 时使用'],
      ['port', '端口', 'number', '52888'],
      ['force_relay', '强制中继', 'check', ''],
    ],
    proxy: [
      ['type', '代理类型', 'select', '', ['http', 'socks5']],
      ['host', '代理主机', 'text', ''],
      ['port', '代理端口', 'number', '1080 / 8080'],
      ['username', '代理用户名', 'text', ''],
      ['password', '代理密码', 'text', ''],
      ['mode', '代理范围', 'select', 'full 需 TURN/TCP=2 或 3', ['signaling', 'full']],
    ],
    trusted_devices: [
      ['pairing_info', '配对信息（复制粘贴）', 'text', '官方为复制粘贴配对，非扫码'],
      ['only_trusted', '仅允许可信设备', 'check', ''],
      ['devices_json', '可信设备清单 JSON', 'text', '可选'],
    ],
  },
  rustdesk: {
    id_relay: [
      ['id', '设备 ID', 'text', 'RustDesk 原生 ID'],
      ['password', '访问密码', 'password', '留空 = 不改已保存密码'],
      ['custom_rendezvous_server', 'custom-rendezvous-server', 'text', '自建 hbbs 地址'],
      ['relay_server', 'relay-server', 'text', '自建 hbbr 地址'],
      ['api_server', 'api-server', 'text', '可选'],
      ['key', 'key（公钥）', 'text', '自建中继公钥'],
      ['direct_server', 'direct-server', 'check', 'Y/N'],
      ['relay', '强制中继', 'check', ''],
      ['two_factor_code', '2FA 验证码', 'text', '可选'],
    ],
    tcp_tunnel: [
      ['enable_tunnel', 'enable-tunnel', 'select', 'Y/N', ['N', 'Y']],
      ['target', '目标地址', 'text', '如 127.0.0.1 或 192.168.1.10'],
      ['port', '目标端口', 'number', '3389'],
      ['rdp', 'RDP 模式', 'check', ''],
      ['username', '用户名', 'text', '可选'],
    ],
    proxy: [
      ['proxy', 'Socks5/Http(s) Proxy', 'text', 'host:port'],
      ['username', '用户名', 'text', ''],
      ['password', '密码', 'password', ''],
    ],
    web_console: [
      ['api_server', 'api-server', 'text', 'RustDesk API Server / Web Console 地址'],
    ],
    qr_config: [
      ['host', 'host', 'text', ' rendezvous 服务器'],
      ['relay', 'relay', 'text', '中继服务器'],
      ['api', 'api', 'text', 'API 服务器'],
      ['key', 'key', 'text', '公钥'],
      ['share_code', 'config= 分享码', 'text', '反转 base64 JSON（由下方按钮生成）'],
    ],
    uri_links: [
      ['template', 'URI 模板', 'text', 'rustdesk://connection/new/{id}'],
      ['connection_type', '连接类型', 'select', '', ['remote', 'file_transfer', 'port_forward', 'rdp', 'terminal']],
    ],
  },
};

function nativeFieldHtml(v, method, def, m) {
  const [k, label, type, ph, opts] = def;
  const val = m[k];
  const id = `nf_${v}_${method}_${k}`;
  const secret = ['password', 'proxy_password'].includes(k);
  if (type === 'check') {
    return `<label class="chk nf-chk"><input type="checkbox" id="${id}" ${val ? 'checked' : ''}> ${escapeHtml(label)}</label>`;
  }
  if (type === 'select') {
    return `<div class="nf-field"><label for="${id}">${escapeHtml(label)}</label>
      <select id="${id}">${(opts || []).map(o => `<option value="${escapeAttr(o)}" ${String(val) === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select></div>`;
  }
  const shown = secret ? '' : (val ?? '');
  return `<div class="nf-field"><label for="${id}">${escapeHtml(label)}</label>
    <input id="${id}" type="${type === 'password' ? 'password' : (type === 'number' ? 'number' : 'text')}"
      data-secret="${secret ? '1' : ''}" value="${escapeAttr(shown)}"
      placeholder="${escapeAttr(secret && val ? '已配置（留空不改）' : (ph || ''))}"></div>`;
}

function renderNativeFacts(vendor) {
  const box = document.getElementById(vendor === 'crossdesk' ? 'cdFacts' : 'rdFacts');
  const facts = nativeFacts?.[vendor] || {};
  if (!box) return;
  box.innerHTML = Object.entries(facts).map(([k, f]) =>
    `<div class="fact-row"><span class="fact-tag no">✗ 原生无「${escapeHtml(f.label)}」</span>
      <span>${escapeHtml(f.reason)} <em>${escapeHtml(f.source)}</em></span></div>`).join('')
    + `<div class="fact-row hint">SSH 隧道连接已在「☁ 云服务器连接 · ④ SSH 隧道连接」中按 OpenSSH 原生字段独立提供。</div>`;
}
function renderNativeMethodTabs(vendor) {
  const box = document.getElementById(vendor === 'crossdesk' ? 'cdMethodTabs' : 'rdMethodTabs');
  const specs = nativeSpecs[vendor] || [];
  if (!box || !specs.length) return;
  if (!specs.some(s => s.key === nativeTab[vendor])) nativeTab[vendor] = specs[0].key;
  box.innerHTML = specs.map((s, i) =>
    `<button class="nm-tab ${s.key === nativeTab[vendor] ? 'on' : ''}" onclick="selectNativeTab('${vendor}','${escapeAttr(s.key)}')">${i + 1}. ${escapeHtml(s.name)}${s.default ? ' ★默认' : ''}</button>`).join('');
  renderNativeMethodPanel(vendor);
}
function selectNativeTab(vendor, key) {
  nativeTab[vendor] = key;
  renderNativeMethodTabs(vendor);
}
function renderNativeMethodPanel(vendor) {
  const box = document.getElementById(vendor === 'crossdesk' ? 'cdMethodPanel' : 'rdMethodPanel');
  if (!box) return;
  const key = nativeTab[vendor];
  const spec = (nativeSpecs[vendor] || []).find(s => s.key === key);
  if (!spec) return;
  const m = remoteNative?.[vendor]?.methods?.[key] || {};
  const fields = NATIVE_FIELDS[vendor]?.[key] || [];
  box.innerHTML = `<div class="nm-head"><b>${escapeHtml(spec.name)}</b>
      <span class="cfg-hint">源码：${escapeHtml(spec.source)}</span></div>
    <div class="nm-desc">原生字段：${escapeHtml(spec.fields)}</div>
    <div class="nf-grid">${fields.map(f => nativeFieldHtml(vendor, key, f, m)).join('')}</div>
    <div class="nm-actions">
      <label class="chk nf-chk"><input type="checkbox" id="nf_${vendor}_${key}_enabled" ${m.enabled ? 'checked' : ''}> 启用此原生方式</label>
      <button class="primary" onclick="saveNativeMethod('${vendor}','${escapeAttr(key)}')">保存本方式</button>
      <button class="mini" onclick="testNativeMethod('${vendor}','${escapeAttr(key)}')">🔌 测试本方式</button>
      ${key === 'qr_config' && vendor === 'rustdesk' ? '<button class="mini" onclick="showRustQr()">生成服务器配置二维码</button>' : ''}
      <span class="nm-status" id="nmStatus_${vendor}_${key}"></span>
    </div>`;
}
function collectNativeMethod(vendor, key) {
  const m = {};
  for (const def of (NATIVE_FIELDS[vendor]?.[key] || [])) {
    const [k, , type] = def;
    const el = document.getElementById(`nf_${vendor}_${key}_${k}`);
    if (!el) continue;
    if (type === 'check') m[k] = el.checked;
    else if (type === 'number') m[k] = Number(el.value || 0);
    else if (el.dataset.secret === '1' && !el.value.trim()) continue;
    else m[k] = el.value.trim();
  }
  const en = document.getElementById(`nf_${vendor}_${key}_enabled`);
  if (en) m.enabled = en.checked;
  return m;
}
async function saveNativeMethod(vendor, key) {
  const payload = { methods: { [key]: collectNativeMethod(vendor, key) } };
  const r = await fetch(`/api/remote/native/${vendor}${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (r.ok) {
    remoteNative = await r.json();
    const st = document.getElementById(`nmStatus_${vendor}_${key}`);
    if (st) st.textContent = '✓ 已保存（敏感字段加密落库）';
    renderNativeList(vendor); renderNativeLogs(vendor);
    xToast('原生方式配置已保存');
  } else xToast('保存失败：' + r.status);
}
async function testNativeMethod(vendor, key) {
  const payload = key ? { method: key, methods: { [key]: collectNativeMethod(vendor, key) } } : {};
  const r = await fetch(`/api/remote/native/${vendor}/test${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const d = await r.json();
  const st = key ? document.getElementById(`nmStatus_${vendor}_${key}`) : null;
  const txt = `${d.ok ? '✓ 测试通过' : '✗ 测试异常'}：${d.message}`;
  if (st) st.textContent = txt;
  xToast((vendor === 'crossdesk' ? 'CrossDesk' : 'RustDesk') + ' ' + txt);
  if (r.ok) { loadRemoteNative(); }
}
function renderNativeLogs(vendor) {
  const box = document.getElementById(vendor === 'crossdesk' ? 'cdLogs' : 'rdLogs');
  if (!box) return;
  box.innerHTML = (remoteNative?.[vendor]?.logs || []).map(l =>
    `<div class="${l.ok ? '' : 'log-err'}">[${escapeHtml(l.at)}] ${l.ok ? '✓' : '✗'} ${escapeHtml(l.action)} · ${escapeHtml(l.message)}</div>`).join('')
    || '<div class="cfg-hint">暂无配置日志</div>';
}
async function exportNative(vendor) {
  const r = await fetch(`/api/remote/native/${vendor}/export${P()}`);
  const d = await r.json();
  if (!d.ok) { xToast('导出失败：' + r.status); return; }
  copyText(d.content);
  const qr = d.qr_data_url ? `<img class="qr-preview" src="${d.qr_data_url}" alt="RustDesk 服务器配置二维码"><div class="cfg-hint">config=${escapeHtml(d.share_code || '')}</div>` : '';
  alert(`${d.filename}（内容已复制）：\n\n${d.content}\n\n${d.hint}` + (d.prefixed ? `\n\n服务器配置分享码：config=${d.share_code}` : ''));
  if (qr) showNativeModal(`${d.filename} · 原生配置二维码`, qr);
}
async function importNative(vendor, input) {
  const f = input.files?.[0]; if (!f) return;
  try {
    const content = await f.text();
    const r = await fetch(`/api/remote/native/${vendor}/import${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
    const d = await r.json();
    xToast(r.ok ? `✓ 已导入 ${d.imported.length} 项原生配置：${d.imported.join(', ')}` : '导入失败：' + (d.detail || r.status));
    if (r.ok) { remoteNative = d; loadRemoteNative(); }
  } catch (e) { xToast('导入失败：' + e); }
  input.value = '';
}
async function showRustQr() {
  const g = k => document.getElementById(`nf_rustdesk_qr_config_${k}`)?.value || '';
  const r = await fetch(`/api/remote/native/rustdesk/qr-config${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: g('host'), relay: g('relay'), api: g('api'), key: g('key') }) });
  const d = await r.json();
  if (!d.ok) { xToast('生成失败：' + (d.detail || r.status)); return; }
  const el = document.getElementById('nf_rustdesk_qr_config_share_code');
  if (el) el.value = d.share_code;
  await fetch(`/api/remote/native/rustdesk${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ methods: { qr_config: collectNativeMethod('rustdesk', 'qr_config') } }) });
  showNativeModal('RustDesk 服务器配置二维码（非扫码连接设备）',
    `<img class="qr-preview" src="${d.qr_data_url}" alt="服务器配置二维码">
     <p class="cfg-tip">原生用途：被控端扫码导入服务器配置。源码：${escapeHtml(d.source)}</p>
     <div class="mono" style="word-break:break-all;font-size:11px">config=${escapeHtml(d.share_code)}</div>`);
}
function showNativeModal(title, html) {
  let m = document.getElementById('nativeModal');
  if (!m) {
    m = document.createElement('div'); m.id = 'nativeModal'; m.className = 'hw-modal';
    m.onclick = e => { if (e.target === m) m.hidden = true; };
    m.innerHTML = `<div class="hw-dialog"><div class="hw-dialog-head"><h3></h3><button onclick="document.getElementById('nativeModal').hidden=true">✕</button></div><div class="hw-dialog-body"></div></div>`;
    document.body.appendChild(m);
  }
  m.querySelector('h3').textContent = title;
  m.querySelector('.hw-dialog-body').innerHTML = html;
  m.hidden = false;
}

async function loadRemoteNative() {
  try {
    const [r, s] = await Promise.all([
      fetch(`/api/remote/native${P()}`),
      fetch(`/api/remote/native/methods${P()}`),
    ]);
    if (!r.ok) return;
    remoteNative = await r.json();
    if (s.ok) {
      const specs = await s.json();
      nativeSpecs = specs.methods || {};
      nativeFacts = specs.native_facts || {};
    }
  } catch (e) { return; }
  for (const v of ['crossdesk', 'rustdesk']) {
    const role = document.getElementById(v === 'crossdesk' ? 'cdRole' : 'rdRole');
    if (role) role.value = remoteNative.primary === v ? 'primary' : 'fallback';
    renderNativeFacts(v);
    renderNativeMethodTabs(v);
    renderNativeList(v);
    renderNativeLogs(v);
  }
  try { zkFleetConnRefresh(); } catch (_) {}
}
function renderNativeList(vendor) {
  const box = document.getElementById(vendor === 'crossdesk' ? 'crossNativeList' : 'rustNativeList');
  if (!box) return;
  const cfg = remoteNative[vendor] || {};
  const devices = cfg.devices || {};
  const isCd = vendor === 'crossdesk';
  box.innerHTML = Object.entries(devices).map(([did, dev]) => `<div class="native-card" data-v="${vendor}" data-did="${escapeAttr(did)}">
    <div class="plug-top"><span class="pname">🖥 ${escapeHtml(state.devices.find(d => d.id === did)?.name || did)}</span>
      <span class="mono">${escapeHtml(did)} · ${dev.default_role || ''}</span>
      <span class="row-icos">
        <button class="ico-test" title="测试原生连接" onclick="testNative('${vendor}','${escapeAttr(did)}')">🔌</button>
        <button class="ico-add" title="拉起原生客户端" onclick="openNativeUri('${vendor}','${escapeAttr(did)}')">🚀</button>
        <button class="ico-del" title="删除该设备原生配置" onclick="delNativeDevice('${vendor}','${escapeAttr(did)}')">－</button>
      </span></div>
    <div class="native-fields">
      <input type="text" data-nf="id" value="${escapeAttr(dev.id || '')}" placeholder="${isCd ? '9 位 CrossDesk ID' : 'RustDesk ID'}">
      <input type="${isCd ? 'text' : 'password'}" data-nf="password" value="" placeholder="${dev.password_configured ? '密码已配置（留空不改）' : '访问密码'}">
      ${isCd
        ? `<input type="text" data-nf="ip" value="${escapeAttr(dev.ip || '')}" placeholder="设备 IP（可选）">
           <input type="number" data-nf="port" value="${escapeAttr(dev.port || 52888)}" placeholder="端口 52888">`
        : `<input type="text" data-nf="relay_server" value="${escapeAttr(dev.relay_server || '')}" placeholder="专属中继（可选）">`}
      <button class="mini" onclick="saveNativeDevice('${vendor}','${escapeAttr(did)}',this)">保存</button>
      <button class="mini" onclick="copyText('${escapeAttr(dev.id || '')}')">复制 ID</button>
    </div>
    <div class="native-status cfg-hint"></div>
  </div>`).join('') || `<p class="cfg-tip">还没有 ${isCd ? 'CrossDesk MCP' : 'RustDesk'} 设备凭据，点右上角 ＋ 新增。</p>`;
}
async function saveNativeGlobal(vendor) {
  // 兼容旧入口：实际配置已拆解到各原生方式子面板
  await loadRemoteNative();
  xToast('请使用各原生连接方式子面板保存配置');
}
async function setNativeRole(vendor, role) {
  const other = vendor === 'crossdesk' ? 'rustdesk' : 'crossdesk';
  const payload = role === 'primary' ? { primary: vendor, fallback: other } : { primary: other, fallback: vendor };
  try {
    const r = await fetch(`/api/remote/native/roles${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (r.ok) { remoteNative = await r.json(); loadRemoteNative(); xToast((vendor === 'crossdesk' ? 'CrossDesk MCP' : 'RustDesk') + (role === 'primary' ? ' 已设为主力远控' : ' 已设为备选远控')); }
  } catch (e) { xToast('角色切换失败：' + e); }
}
async function saveNativeDevice(vendor, did, btn) {
  const card = btn?.closest('.native-card') || document.querySelector(`.native-card[data-v="${vendor}"][data-did="${CSS.escape ? CSS.escape(did) : did}"]`);
  if (!card) return;
  const dev = { device_id: did };
  card.querySelectorAll('[data-nf]').forEach(el => { if (el.value.trim()) dev[el.dataset.nf] = el.value.trim(); });
  try {
    const r = await fetch(`/api/remote/native/${vendor}${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: dev }) });
    if (r.ok) { remoteNative = await r.json(); loadRemoteNative(); xToast('已保存设备原生凭据'); }
  } catch (e) { xToast('保存失败：' + e); }
}
async function addNativeDevice(vendor) {
  const idle = state.devices.find(d => !(remoteNative[vendor]?.devices || {})[d.id]);
  const did = prompt('输入设备 ID（对应中控台设备清单）', idle ? idle.id : 'pc1');
  if (!did || !did.trim()) return;
  try {
    const r = await fetch(`/api/remote/native/${vendor}${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: { device_id: did.trim(), id: '', password: '' } }) });
    if (r.ok) { remoteNative = await r.json(); loadRemoteNative(); xToast('已新增设备条目'); }
  } catch (e) { xToast('新增失败：' + e); }
}
async function delNativeDevice(vendor, did) {
  if (!confirm('删除该设备的原生远控凭据？')) return;
  try {
    const r = await fetch(`/api/remote/native/${vendor}/${encodeURIComponent(did)}${P()}`, { method: 'DELETE' });
    if (r.ok) { remoteNative = await r.json(); loadRemoteNative(); xToast('已删除设备凭据'); }
  } catch (e) { xToast('删除失败：' + e); }
}
async function testNative(vendor, did) {
  const card = did ? document.querySelector(`.native-card[data-v="${vendor}"][data-did="${CSS.escape ? CSS.escape(did) : did}"]`) : null;
  const payload = {};
  if (card) {
    payload.device_id = did;
    card.querySelectorAll('[data-nf]').forEach(el => { if (el.value.trim()) payload.device = { ...(payload.device || {}), [el.dataset.nf]: el.value.trim() }; });
    if (payload.device) payload.device.device_id = did;
  } else if (vendor === 'rustdesk') {
    payload.relay_server = document.getElementById('rdRelay')?.value || '';
    payload.relay_port = Number(document.getElementById('rdRelayPort')?.value || 21115);
    payload.public_key = document.getElementById('rdPubKey')?.value || '';
  } else {
    payload.mcp_path = document.getElementById('cdMcpPath')?.value || '';
  }
  try {
    const r = await fetch(`/api/remote/native/${vendor}/test${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await r.json();
    const txt = `${d.ok ? '✓ 连接正常' : '✗ 连接异常'}：${d.message}`;
    if (card) { const st = card.querySelector('.native-status'); if (st) st.textContent = txt; }
    xToast((vendor === 'crossdesk' ? 'CrossDesk MCP' : 'RustDesk') + ' ' + txt);
  } catch (e) { xToast('测试失败：' + e); }
}
async function openNativeUri(vendor, did) {
  const card = document.querySelector(`.native-card[data-v="${vendor}"][data-did="${CSS.escape ? CSS.escape(did) : did}"]`);
  if (card) {
    const dev = { device_id: did };
    card.querySelectorAll('[data-nf]').forEach(el => { if (el.value.trim()) dev[el.dataset.nf] = el.value.trim(); });
    await fetch(`/api/remote/native/${vendor}${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: dev }) });
  }
  try {
    const r = await fetch(`/api/remote/native/${vendor}/uri/${encodeURIComponent(did)}${P()}`);
    const d = await r.json();
    if (!d.ok) {
      xToast('原生无此 URI scheme，见说明');
      showNativeModal('原生连接入口说明', `<p>${escapeHtml(d.message || d.detail || '未配置原生凭据')}</p>
        <p class="cfg-tip">CrossDesk 原生通过桌面客户端 / Web 客户端输入 9 位 ID + 6 位密码，或使用 CLI / MCP 连接，不自创 crossdesk:// 协议。</p>`);
      return;
    }
    copyText(d.uri);
    xToast('已复制原生连接地址，正在拉起客户端…');
    window.open(d.uri, '_blank');
  } catch (e) { xToast('拉起失败：' + e); }
}

/* ===================================================================
   V0.1.4：右栏 BOT 工作界面（C 方案名册版）（原生嫁接 dsh-bots 调度员 + CHT-BOT 群聊）
   规则：你只与主BOT（调度员/总管）对话；每个 BOT 可绑定设备，
   任务经该设备的 Agent 或电脑操作引擎真实执行；看门狗自动巡检。
   =================================================================== */
let botMode = 'chat';            // chat | dispatcher | group
let botRequireApproval = false;  // dsh-bots：默认直接执行
let botCache = { bots: [], groups: [] };
let botGroupId = '';
let botTasksLoaded = false;
let botAttachFiles = [];         // ＋文件 附件托盘

function botToggleRoster() {
  const shell = document.getElementById('botShell');
  const on = shell.classList.toggle('collapsed');
  document.getElementById('botRosterToggle').textContent = on ? '☰' : '⇤';
}

/* C 方案名册：CEO 主卡 + DSH Agent 入口 + BOT 成员（分组） + 群聊 */
function botRenderRoster() {
  const body = document.getElementById('botRosterBody');
  if (!body) return;
  const bots = botCache.bots || [], groups = botCache.groups || [];
  const color = s => ['#e8663c','#e0426e','#3b6ee0','#a05a2c','#d04a18','#e0429e','#2c9e6e','#7a5ae0'][ (s||'').length % 8 ];
  const kindTag = { leader: '主管', reviewer: '评审', worker: '成员' };
  const members = bots.map(b => `
    <div class="bot-item" title="${escapeHtml(b.persona || '')}" onclick="botMention('${b.id}')">
      <span class="bd" style="background:${color(b.name)}">${b.kind === 'leader' ? '⭐' : '●'}</span>
      <div><div class="bn">${b.avatar} ${escapeHtml(b.name)} ${b.kind && kindTag[b.kind] ? `<i class="bk">${kindTag[b.kind]}</i>` : ''}</div>
      <div class="bs">${b.device_id ? `→ ${escapeHtml(b.device_id)} · ${b.engine === 'computer_use' ? '电脑操作' : 'Agent'}` : '中控台本机'}</div></div>
    </div>`).join('');
  const gitems = groups.map(g => `
    <div class="bot-item" onclick="botOpenGroup('${g.id}')">
      <span class="bd" style="background:#3a3f52">👥</span>
      <div><div class="bn">${escapeHtml(g.name || '未命名群')}</div>
      <div class="bs">${(g.members || []).length} 人 · Leader 统筹</div></div>
    </div>`).join('');
  body.innerHTML = `
    <div class="br-chief" onclick="botSwitchMode('dispatcher')">
      <div class="av"><img src="/static/logo.png" style="width:100%;height:100%;border-radius:8px;object-fit:contain"></div><b>CEO</b><br><span>调度员 · CEO of Staff ⭐</span>
    </div>
    <div class="bot-item" onclick="botSwitchMode('chat')">
      <span class="bd" style="background:#3a3f52">🛠</span>
      <div><div class="bn">DSH Agent</div><div class="bs">原生对话 · MCP</div></div>
    </div>
    <div class="grp">BOT 成员 · ${bots.length}</div>
    ${members || '<div class="bs" style="padding:4px 6px">还没有 BOT，点右上 ＋ 添加</div>'}
    <div class="grp">群聊 · ${groups.length}</div>
    ${gitems || '<div class="bs" style="padding:4px 6px">还没有群</div>'}`;
}

function botMention(id) {
  const b = (botCache.bots || []).find(x => x.id === id);
  if (!b) return;
  const ta = document.getElementById('botText');
  if (botMode !== 'group') botSwitchMode('dispatcher');
  ta.value = (ta.value || '') + `@${b.name} `;
  ta.focus();
}

function botOpenGroup(gid) {
  botSwitchMode('group');
  const sel = document.getElementById('botGroupSel');
  if (sel) { sel.value = gid; botGroupId = gid; botLoadGroup(); }
}

/* @ 对象：群聊 = 本条发给；调度员 = @ 成员插入输入框 */
function botAtMenu() {
  const bots = botCache.bots || [];
  const rows = bots.map(b => `<button class="mini" style="display:block;width:100%;text-align:left;margin-bottom:6px"
    onclick="botPickAt('${b.id}')">${b.avatar} ${escapeHtml(b.name)}${b.device_id ? `（→ ${escapeHtml(b.device_id)}）` : ''}</button>`).join('')
    || '<p class="cfg-tip">还没有 BOT。</p>';
  showNativeModal('@ 对象', rows + `<p class="cfg-tip">群聊模式：选中的作为「本条发给」；调度员模式：自动插入 @ 到输入框（最终仍由调度员分派）。</p>`);
}
function botPickAt(id) {
  const b = (botCache.bots || []).find(x => x.id === id);
  document.getElementById('nativeModal').hidden = true;
  if (!b) return;
  if (botMode === 'group') {
    const sel = document.getElementById('botSendTo');
    if (sel) sel.value = id;
    xToast('本条发给：' + b.name);
  } else botMention(id);
}

/* ＋文件：附件托盘（发送时随目标文字下发） */
function botPickFiles() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = true;
  inp.onchange = () => { botAttachFiles = botAttachFiles.concat([...inp.files]); botRenderAttach(); };
  inp.click();
}
function botRenderAttach() {
  const tray = document.getElementById('botAttachTray');
  if (!tray) return;
  tray.hidden = !botAttachFiles.length;
  tray.innerHTML = botAttachFiles.map((f, i) =>
    `<span class="chip">📎 ${escapeHtml(f.name)} <b onclick="botRemoveFile(${i})" style="cursor:pointer">×</b></span>`).join('');
}
function botRemoveFile(i) { botAttachFiles.splice(i, 1); botRenderAttach(); }

/* 🧩 技能/MCP：读取插件目录 */
async function botSkillsPop() {
  let rows = '';
  try {
    const d = await (await fetch(`/api/plugins${P()}`)).json();
    rows = (d.plugins || d.catalog || []).map(p => `
      <div class="cfg-line"><label>${escapeHtml(p.name || p.id || '')}</label>
      <span class="cfg-hint">${escapeHtml((p.desc || p.description || '')).slice(0, 80)} · ${escapeHtml(p.kind || '')}</span></div>`).join('')
      || '<p class="cfg-tip">插件目录为空。</p>';
  } catch (e) { rows = '<p class="cfg-tip">插件目录加载失败。</p>'; }
  showNativeModal('🧩 技能 / MCP', rows + '<p class="cfg-tip">在设置中心可部署新插件；BOT 执行时会自动调用已部署技能。</p>');
}

/* ⏰ 定时任务：看门狗自动巡检 + 当前任务状态 */
async function botSchedulePop() {
  let tasks = [];
  try { tasks = (await (await fetch(`/api/bots/tasks${P()}`)).json()).tasks || []; } catch (e) {}
  const rows = tasks.slice(0, 10).map(t => `<div class="cfg-line"><label>${t.no}</label>
    <span class="cfg-hint">${escapeHtml(t.objective).slice(0, 60)} · ${t.state}${t.device_id ? ' → ' + escapeHtml(t.device_id) : ''}</span></div>`).join('')
    || '<p class="cfg-tip">暂无任务。</p>';
  showNativeModal('⏰ 定时任务（看门狗自动巡检）', `
    <p class="cfg-tip">dsh-bots 原生看门狗每 5 分钟自动巡检：催办卡住任务、重试失败任务、跟进汇报——这就是 BOT 团队的定时任务引擎。</p>
    ${rows}
    <div class="cfg-line"><label>看门狗</label>
      <span class="cfg-hint">设置中心 → BOT 团队 → 看门狗开关与间隔</span></div>`);
}

/* 🔗 绑定设备 / ✦ 模型：成员设置（PATCH /api/bots/{id}） */
function botBindPop() { botMemberPop(true, false); }
function botModelPop() { botMemberPop(false, true); }
function botMemberPop(showDev, showModel) {
  const bots = botCache.bots || [];
  if (!bots.length) { xToast('还没有 BOT'); return; }
  const devOpts = b => ['<option value="">不绑定设备（中控台本机）</option>']
    .concat(state.devices.map(d => `<option value="${escapeHtml(d.id)}"${b.device_id === d.id ? ' selected' : ''}>${escapeHtml(d.id)} · ${escapeHtml(d.name || '')}</option>`)).join('');
  const modelOpts = b => ['<option value="">跟随当前主模型</option>']
    .concat((modelHub.all_models || []).map(m => `<option value="${escapeHtml(m)}"${b.model === m ? ' selected' : ''}>${m === modelHub.active_model ? '★ 主 ' : ''}${m === modelHub.fallback_model ? '☆ 备 ' : ''}${escapeHtml(m)}</option>`)).join('');
  const rows = bots.map(b => `
    <div class="cfg-line"><label>${b.avatar} ${escapeHtml(b.name)}</label>
      ${showDev ? `<select id="bmDev_${b.id}">${devOpts(b)}</select>` : ''}
      ${showModel ? `<select id="bmModel_${b.id}">${modelOpts(b)}</select>` : ''}
    </div>`).join('');
  showNativeModal(showDev ? '🔗 绑定设备' : '✦ 成员模型',
    rows + `<p class="cfg-tip">绑定设备的 BOT，任务由该设备 Agent / 电脑操作引擎真实执行；模型改动即时生效。</p>
    <button class="primary" onclick="botMemberSave(${showDev},${showModel})">保存</button>`);
}
async function botMemberSave(showDev, showModel) {
  for (const b of botCache.bots || []) {
    const body = {};
    if (showDev) body.device_id = (document.getElementById(`bmDev_${b.id}`) || {}).value;
    if (showModel) body.model = (document.getElementById(`bmModel_${b.id}`) || {}).value;
    if (!Object.keys(body).length) continue;
    try { await fetch(`/api/bots/${b.id}${P()}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch (e) {}
  }
  document.getElementById('nativeModal').hidden = true;
  xToast('成员设置已保存');
  botLoadOverview(); if (botMode === 'dispatcher') botRenderWelcome(); else botRenderRoster();
}

/* 🎤 语音输入（浏览器原生语音识别） */
let botVoiceRec = null;
function botVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { xToast('当前浏览器不支持语音输入'); return; }
  if (botVoiceRec) { botVoiceRec.stop(); botVoiceRec = null; document.getElementById('botVoiceChip').textContent = '🎤'; return; }
  const rec = new SR();
  rec.lang = 'zh-CN'; rec.interimResults = false;
  rec.onresult = e => { const t = document.getElementById('botText'); t.value = (t.value || '') + e.results[0][0].transcript; };
  rec.onend = () => { botVoiceRec = null; const c = document.getElementById('botVoiceChip'); if (c) c.textContent = '🎤'; };
  rec.onerror = () => { xToast('语音识别失败'); };
  botVoiceRec = rec;
  document.getElementById('botVoiceChip').textContent = '⏺';
  rec.start();
}

function botSwitchMode(m) {
  botMode = m;
  for (const [id, on] of [['dmChat', m === 'chat'], ['dmDispatch', m === 'dispatcher'], ['dmGroup', m === 'group']]) {
    const el = document.getElementById(id); if (el) el.classList.toggle('on', !!on);
  }
  const modeSel = document.getElementById('botModeSel'); if (modeSel) modeSel.value = m;  const isBot = m !== 'chat';
  document.getElementById('view-bot').hidden = !isBot;
  document.getElementById('view-chat').hidden = isBot;
  document.getElementById('botGroupSel').hidden = m !== 'group';
  document.getElementById('botSendTo').hidden = m !== 'group';
  document.getElementById('botGroupNew').hidden = m !== 'group';
  document.getElementById('botViewTitle').textContent = m === 'group' ? '👥 BOT 群聊 · 总管在群里安排分工' : '🤖 BOT 团队 · 只跟主BOT（调度员）聊';
  document.getElementById('botViewSub').textContent = m === 'group'
    ? '群成员按顺序发言 ·「本条发给」临时选人 · Leader 统筹交付（CHT-BOT 原生）'
    : '调度员拆解需求 → 分派对口 BOT → 跟进汇报 · 看门狗 5 分钟巡检（dsh-bots 原生）';
  if (m === 'chat') return;
  botLoadOverview();
  if (m === 'dispatcher') botRenderWelcome();
  else botLoadGroup();
}

async function botLoadOverview() {
  try {
    const d = await (await fetch(`/api/bots${P()}`)).json();
    botCache = d;
    botFillDeviceSelectors();
    botFillGroupSelector();
    botRenderRoster();
    const s = d.bots.length, g = d.groups.length;
    const bound = d.bots.filter(b => b.device_id).length;
    document.getElementById('botSummaryTag').textContent = `${s} BOT · ${g} 群 · 绑定设备 ${bound} 台`;
  } catch (e) { document.getElementById('botSummaryTag').textContent = '加载失败'; }
}

function botFillDeviceSelectors() {
  const sel = document.getElementById('botSendTo');
  if (sel) sel.innerHTML = '<option value="">本条发给：自动选人</option>'
    .concat(botCache.bots.map(b => `<option value="${b.id}">${b.avatar} ${escapeHtml(b.name)}</option>`));
}

function botFillGroupSelector() {
  const sel = document.getElementById('botGroupSel');
  if (!sel) return;
  sel.innerHTML = (botCache.groups.length ? botCache.groups : [{ id: '', name: '（还没有群，点「✚ 建群」）' }])
    .map(g => `<option value="${g.id}">${escapeHtml(g.name || '未命名群')}</option>`).join('');
  if (botCache.groups.length) { botGroupId = botCache.groups[0].id; sel.value = botGroupId; }
}

function botRenderWelcome() {
  const list = document.getElementById('botChatList');
  const b = botCache.bots || [];
  list.innerHTML = `<div class="chat-msg bot"><div class="bubble">
    我是主BOT（调度员，dsh-bots 原生嫁接）。只管把要做的事告诉我，我会拆解、分派给对口的 BOT、跟进并汇报；
    卡住了我先催办和重试，处理不了再找你。当前 <b>${b.length}</b> 个 BOT
    ${b.length ? '：' + b.map(x => `${x.avatar} ${escapeHtml(x.name)}${x.device_id ? `（→ ${escapeHtml(x.device_id)}）` : ''}`).join('、') : '，先点「✚ BOT」雇几个帮手'}
    ${b.some(x => x.device_id) ? '。绑定设备的 BOT 会把任务真实下发到该设备 Agent 执行。' : ''}</div></div>`;
}

async function botSend() {
  const ta = document.getElementById('botText');
  let text = (ta.value || '').trim();
  if (!text && !botAttachFiles.length) return;
  if (botAttachFiles.length) text = `${text}\n[附件: ${botAttachFiles.map(f => f.name).join('、')}]`.trim();
  ta.value = ''; botAttachFiles = []; botRenderAttach();
  const list = document.getElementById('botChatList');
  if (botMode === 'dispatcher') {
    botMsg(list, 'user', text, '🧑 你');
    botMsg(list, 'bot', '调度员正在拆解并分派…', '🤖 主BOT');
    try {
      const r = await fetch(`/api/bots/dispatch${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ objective: text, require_approval: botRequireApproval }) });
      const d = await r.json();
      if (!r.ok) { botMsg(list, 'bot', `⚠ ${d.detail || d.error || '分派失败'}`, '🤖 主BOT'); return; }
      botMsg(list, 'bot', (d.dispatcher_reply || '').replace(/\n/g, '<br>'), '🤖 主BOT');
      for (const t of d.tasks || []) botMsg(list, 'task', botTaskCard(t), '⊟ 看板');
      botLoadOverview(); botTasksLoaded = false;
    } catch (e) { botMsg(list, 'bot', '⚠ 网络错误：' + escapeHtml(e), '🤖 主BOT'); }
  } else if (botMode === 'group') {
    if (!botGroupId) { xToast('先建一个群'); return; }
    botMsg(list, 'user', text, '🧑 你');
    try {
      const to = document.getElementById('botSendTo').value;
      const r = await fetch(`/api/bots/groups/${botGroupId}/say${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_user: true, text, to }) });
      const d = await r.json();
      if (r.ok && d.message) botLoadGroup();
    } catch (e) { botMsg(list, 'bot', '⚠ 网络错误：' + escapeHtml(e), '👥 群聊'); }
  }
}

function botMsg(list, cls, html, who) {
  const div = document.createElement('div');
  div.className = 'chat-msg ' + (cls === 'user' ? 'user' : 'bot');
  div.innerHTML = `<div class="bubble">${cls === 'task' ? html : `<b>${who}</b><br>` + html}</div>`;
  list.appendChild(div);
  list.scrollTop = list.scrollHeight;
}

function botTaskCard(t) {
  const stMap = { assigned: '🟡 已分派', pending_approval: '🛡 待批准', running: '🔵 执行中', retrying: '🔁 重试中', stuck: '🔴 卡住', done: '✅ 完成', failed: '⛔ 失败' };
  return `<div class="bot-task"><b>${t.no}</b> · ${stMap[t.state] || t.state} · ${escapeHtml(t.bot_name)}
    ${t.device_id ? ` → 设备 <b>${escapeHtml(t.device_id)}</b>（${t.engine === 'computer_use' ? '电脑操作引擎' : 'Agent'}）` : ' → 中控台本机'}
    <div class="bt-obj">${escapeHtml(t.objective)}</div>
    ${t.reply ? `<div class="bt-reply">${escapeHtml(t.reply)}</div>` : ''}</div>`;
}

async function botLoadTasks(force) {
  if (botTasksLoaded && !force) return;
  try {
    const d = await (await fetch(`/api/bots/tasks${P()}`)).json();
    const list = document.getElementById('botChatList');
    if (!d.tasks.length) { botMsg(list, 'bot', '看板干净：还没有 BOT 任务。', '⊟ 看板'); return; }
    botMsg(list, 'bot', `当前 ${d.tasks.length} 张任务卡：`, '⊟ 看板');
    for (const t of d.tasks.slice(0, 12)) botMsg(list, 'task', botTaskCard(t), '⊟ 看板');
    botTasksLoaded = true;
  } catch (e) { xToast('加载任务失败'); }
}

async function botLoadGroup() {
  await botLoadOverview();
  const sel = document.getElementById('botGroupSel');
  botGroupId = sel.value || (botCache.groups[0] || {}).id || '';
  const list = document.getElementById('botChatList');
  list.innerHTML = '';
  if (!botGroupId) { botMsg(list, 'bot', '还没有群。点「✚ 建群」，选 2~16 名成员（CHT-BOT 原生规则），由 Leader 统筹交付。', '👥 群聊'); return; }
  try {
    const d = await (await fetch(`/api/bots/groups/${botGroupId}/messages${P()}`)).json();
    const g = (botCache.groups || []).find(x => x.id === botGroupId);
    botMsg(list, 'bot', `群「${escapeHtml((g || {}).name || '')}」· Leader：${escapeHtml((botCache.bots.find(b => b.id === (g || {}).leader) || {}).name || '—')}。空 = 自动选人，或用「本条发给」指定。`, '👥 群聊');
    for (const m of d.messages || []) botMsg(list, m.from === 'user' ? 'user' : 'bot',
      escapeHtml(m.text), m.from === 'user' ? '🧑 你' : `${(botCache.bots.find(b => b.id === m.from) || {}).avatar || '🤖'} ${(botCache.bots.find(b => b.id === m.from) || {}).name || m.from}`);
  } catch (e) { xToast('加载群消息失败'); }
}

async function botNewGroup() {
  await botLoadOverview();
  if (botCache.bots.length < 2) { xToast('至少需要 2 个 BOT 才能建群'); return; }
  const members = botCache.bots.slice(0, Math.min(16, botCache.bots.length)).map(b => b.id);
  try {
    const r = await fetch(`/api/bots/groups${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', members }) });
    const d = await r.json();
    if (r.ok) { xToast('已建群，Leader：' + (botCache.bots.find(b => b.id === d.group.leader) || {}).name); botSwitchMode('group'); }
    else xToast(d.detail || '建群失败');
  } catch (e) { xToast('建群失败'); }
}

function botPop(kind) {
  if (kind === 'create') {
    const devOpts = ['<option value="">不绑定设备</option>'].concat(state.devices.map(d => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.id)} · ${escapeHtml(d.name || '')}</option>`)).join('');
    const modelOpts = ['<option value="">跟随当前主模型</option>'].concat((modelHub.providers || []).flatMap(pv => (pv.models || []).map(m => `<option value="${escapeHtml(m.id || m)}">${escapeHtml(m.id || m)}（${escapeHtml(pv.name || pv.key || '')}）</option>`))).join('');
    showNativeModal('✚ 新建 BOT', `
      <div class="cfg-line"><label>名称</label><input id="nbName" placeholder="如：开发小哥"></div>
      <div class="cfg-line"><label>人设</label><input id="nbPersona" placeholder="如：负责写代码和修 bug"></div>
      <div class="cfg-line"><label>绑定设备</label><select id="nbDevice">${devOpts}</select><span class="cfg-hint">绑定后任务由该设备 Agent 真实执行</span></div>
      <div class="cfg-line"><label>执行引擎</label><select id="nbEngine"><option value="agent">设备 Agent（shell）</option><option value="computer_use">电脑操作引擎（Cua/Playwright）</option></select></div>
      <div class="cfg-line"><label>模型</label><select id="nbModel">${modelOpts}</select><span class="cfg-hint">备用模型留空则沿用全局备用</span></div>
      <div class="cfg-line"><label>备用模型</label><input id="nbBackup" placeholder="留空 = 全局备用模型"></div>
      <button class="primary" onclick="botCreate()">创建 BOT</button>`);
  } else {
    const rows = (botCache.bots || []).map(b => `
      <div class="cfg-line"><label>${b.avatar} ${escapeHtml(b.name)}</label>
        <span class="cfg-hint">${b.device_id ? `→ 设备 ${escapeHtml(b.device_id)}（${b.engine}）` : '未绑定设备'} · ${b.model || '跟随主模型'}
        <button class="mini" onclick="botDelete('${b.id}')">删除</button></span></div>`).join('') || '<p class="cfg-tip">还没有 BOT。</p>';
    showNativeModal('⚙ BOT 管理', rows + `
      <div class="cfg-line"><label>新成员角色</label>
        <select id="nbKind"><option value="worker">成员</option><option value="leader">Leader</option><option value="reviewer">评审</option></select></div>
      <p class="cfg-tip">导出团队永不含密钥（dsh-bots 原生规则），可跨电脑搬家。</p>
      <button class="mini" onclick="botExport()">导出团队</button>`);
  }
}

async function botCreate() {
  const body = {
    name: document.getElementById('nbName').value,
    persona: document.getElementById('nbPersona').value,
    device_id: document.getElementById('nbDevice').value,
    engine: document.getElementById('nbEngine').value,
    model: document.getElementById('nbModel').value,
    backup_model: document.getElementById('nbBackup').value,
    kind: (document.getElementById('nbKind') || {}).value || 'worker',
  };
  const r = await fetch(`/api/bots${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (r.ok) { document.getElementById('nativeModal').hidden = true; xToast('BOT 已创建'); botLoadOverview(); if (botMode === 'dispatcher') botRenderWelcome(); }
  else { const d = await r.json().catch(() => ({})); xToast(d.detail || '创建失败'); }
}

async function botDelete(id) {
  if (!confirm('删除该 BOT？（自动从群中移除）')) return;
  await fetch(`/api/bots/${id}${P()}`, { method: 'DELETE' });
  document.getElementById('nativeModal').hidden = true;
  botLoadOverview();
}

function botToggleApproval() {
  botRequireApproval = !botRequireApproval;
  const c = document.getElementById('botApproveChip');
  if (c) { c.classList.toggle('warn', botRequireApproval); c.title = botRequireApproval
    ? '🛡 执行权限：需批准（分派到设备前需人工确认，点击切回直接执行）'
    : '🛡 执行权限：直接执行（点击切换为需批准）'; }
  xToast(botRequireApproval ? '执行权限：需批准' : '执行权限：直接执行');
}

async function botExport() {
  try {
    const d = await (await fetch(`/api/bots/export${P()}`)).json();
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'bot-team-export.json'; a.click();
    xToast('已导出（不含密钥）');
  } catch (e) { xToast('导出失败'); }
}

async function botImport() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json';
  inp.onchange = async () => {
    try {
      const payload = JSON.parse(await inp.files[0].text());
      const r = await fetch(`/api/bots/import${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const d = await r.json();
      xToast(`已导入 ${d.bots} 个 BOT · ${d.groups} 个群`);
      botLoadOverview();
    } catch (e) { xToast('导入失败：' + e); }
  };
  inp.click();
}

/* 设置中心第 18 项：BOT 团队 */
async function loadBotSettings() {
  try {
    const s = await (await fetch(`/api/bots/summary${P()}`)).json();
    const tasks = Object.entries(s.tasks || {}).map(([k, v]) => `${k} ${v}`).join('、') || '暂无任务';
    document.getElementById('botFacts').innerHTML = `
      <div class="fact-row"><span>BOT 数量</span><em>${s.bots}</em></div>
      <div class="fact-row"><span>群聊数量</span><em>${s.groups}</em></div>
      <div class="fact-row"><span>绑定设备</span><em>${s.bound_devices} 台</em></div>
      <div class="fact-row"><span>看门狗间隔</span><em>${s.watchdog_interval / 60} 分钟（dsh-bots 原生）</em></div>
      <div class="fact-row"><span>任务状态</span><em>${escapeHtml(tasks)}</em></div>
      <div class="fact-row"><span>源码基准</span><em>dsh-bots @ e3d66618 · CHT-BOT @ b505fe46 · 均 MIT</em></div>`;
  } catch (e) {
    document.getElementById('botFacts').innerHTML = '<div class="fact-row"><span>加载失败</span><em class="no">接口不可达</em></div>';
  }
  const cfg = cfgCache || {};
  const mode = document.getElementById('botCfgMode'); if (mode) mode.value = cfg.bot_mode || 'dispatcher';
  const ap = document.getElementById('botCfgApproval'); if (ap) ap.value = cfg.bot_require_approval ? 'confirm' : 'auto';
  const wd = document.getElementById('botCfgWatchdog'); if (wd) wd.checked = cfg.bot_watchdog_enabled !== false;
}

/* WS 事件联动：BOT 看门狗动作时刷新看板 */
function botOnWatchdog(payload) {
  botTasksLoaded = false;
  if (botMode !== 'chat') botLoadTasks(true);
}

/* ===================================================================
   V0.1.7：后台设置逐项增强（源码优先 · 增量覆盖，不重写既有模块）
   参照 DSH-Go: llm/discoverModels（草稿不落库）、MCP 表单字段级校验、
   添加插件安全提示与安装源、资源库筛选排序。
   =================================================================== */
function zkDialog(title, html) {
  const m = document.getElementById('zkDialog');
  if (!m) return;
  document.getElementById('zkDialogTitle').textContent = title;
  document.getElementById('zkDialogBody').innerHTML = html;
  m.hidden = false;
}
function closeZkDialog() {
  const m = document.getElementById('zkDialog');
  if (m) m.hidden = true;
}
function zkMsg(id, text, kind) {
  const el = document.getElementById(id);
  if (!el) return;
  el.className = 'zk-msg ' + (kind || '');
  el.textContent = text || '';
}
function toggleSecret(id, btn) {
  const el = document.getElementById(id);
  if (!el) return;
  const on = el.type === 'password';
  el.type = on ? 'text' : 'password';
  if (btn) btn.textContent = on ? '🙈' : '👁';
}

/* ---------- 模型：拉取列表 / 筛选 / 交互测试 / 自定义改名 ---------- */
function modelLabel(m) {
  const labels = (modelHub && modelHub.model_labels) || {};
  return labels[m] || m;
}
function toggleProviderSecret(key, btn) {
  const el = document.querySelector(`[data-pkey="${CSS.escape ? CSS.escape(key) : key}"]`);
  if (el) toggleSecret(el.id || ('pkey_' + key), btn);
}
/* 覆盖旧版 renderProviderCards：保留主备/启停/增删语义，补齐防 autofill、筛选、拉取、测试、改名 */
function renderProviderCards() {
  const box = document.getElementById('providerList');
  if (!box) return;
  const q = (document.getElementById('modelFilter')?.value || '').trim().toLowerCase();
  const cards = (modelHub.providers || []).map(p => {
    const key = escapeAttr(p.key);
    const pkeyId = 'pkey_' + p.key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const models = (p.models || []).filter(m => !q
      || m.toLowerCase().includes(q)
      || String((p.model_labels || {})[m] || '').toLowerCase().includes(q)
      || String(p.name || '').toLowerCase().includes(q));
    if (q && !models.length && !String(p.name || '').toLowerCase().includes(q)) return '';
    const isActive = (p.models || []).includes(modelHub.active_model);
    const isFallback = (p.models || []).includes(modelHub.fallback_model);
    return `<div class="plug-card prov-card">
      <div class="plug-top"><span class="pname" title="点击编辑供应商名称" onclick="renameProvider('${key}')">⚡ ${escapeHtml(p.name || p.key)} ✎</span>
        <span class="st ${p.api_key_configured ? 'st-yes' : 'st-no'}">${p.api_key_configured ? '✓ 密钥已配置' : '未配置'}</span>
        <span class="row-icos">
          <button class="ico-test" title="测试连接" onclick="testModelProvider('${key}',this)">🔌</button>
          <button class="mini" title="🔄 拉取模型列表（DSH-Go discoverModels）" onclick="discoverProviderModels('${key}')">🔄 拉取</button>
          <button class="mini" title="🧪 测试模型对话" onclick="openModelTester('${escapeAttr(modelHub.active_model || p.models?.[0] || '')}','${key}')">🧪 测试</button>
          <button class="ico-add" title="新增模型" onclick="addModel('${key}')">＋</button>
          <button class="ico-del" title="删除供应商" onclick="delProvider('${key}')">－</button>
        </span></div>
      <div class="plug-actions">
        <input id="${pkeyId}" type="password" data-pkey="${key}" placeholder="${p.api_key_configured ? 'API Key 留空不改' : '粘贴 API Key'}"
          autocomplete="new-password" autocapitalize="off" spellcheck="false">
        <button type="button" class="mini zk-fix" title="显示 / 隐藏密钥" onclick="toggleProviderSecret('${key}',this)">👁</button>
        <input type="text" data-purl="${key}" value="${escapeAttr(p.base_url || '')}" placeholder="Base URL" autocomplete="off">
        <button class="mini" onclick="saveProvider('${key}',this)">保存</button>
      </div>
      <div class="pdesc provider-models">
        ${models.map(m => `<span class="model-chip ${m === modelHub.active_model ? 'main' : (m === modelHub.fallback_model ? 'bak' : '')}"
          onclick="xUseModel('${escapeAttr(m)}','active_model')" title="模型 ID：${escapeAttr(m)}｜点击设为主模型">${escapeHtml(modelLabel(m))}${m === modelHub.active_model ? ' ★主' : (m === modelHub.fallback_model ? ' ☆备' : '')}</span>
          <button class="mdl-edit" title="编辑显示名称（${escapeAttr(m)}）" onclick="renameModel('${key}','${escapeAttr(m)}')">✎</button>
          <button class="ico-del sm" title="删除模型 ${escapeAttr(m)}" onclick="delModel('${key}','${escapeAttr(m)}')">×</button>`).join('')
          || '<span class="cfg-hint">' + (q ? '无匹配模型' : '暂无模型，点 🔄 拉取或 ＋ 新增') + '</span>'}
      </div>
      <div class="prov-tools">
        <button class="mini" onclick="xUseModel('${escapeAttr(p.models?.[0] || '')}','active_model')">设为主模型</button>
        ${p.models?.[1] ? `<button class="mini" onclick="xUseModel('${escapeAttr(p.models[1])}','fallback_model')">设为备用</button>` : ''}
        <button class="mini" onclick="openModelTester('${escapeAttr(p.models?.[0] || '')}','${key}')">🧪 模型测试</button>
        <span class="mdl-count">${(p.models || []).length} 个模型${isActive ? ' · 当前主供应商' : (isFallback ? ' · 当前备用供应商' : '')}</span>
      </div>
    </div>`;
  }).filter(Boolean).join('');
  box.innerHTML = cards || '<p class="cfg-tip">无匹配供应商或模型</p>';
}
async function renameProvider(key) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const name = prompt('编辑供应商显示名称', p.name || key);
  if (!name || !name.trim() || name.trim() === p.name) return;
  const r = await fetch(`/api/models/providers/${encodeURIComponent(key)}/rename${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() }) });
  const d = await r.json();
  if (r.ok) { modelHub = { ...modelHub, ...d }; renderProviderCards(); xToast('✓ 供应商名称已更新'); }
  else xToast('改名失败：' + (d.detail || r.status));
}
async function renameModel(key, m) {
  const cur = modelLabel(m);
  const name = prompt(`编辑模型「${m}」的显示名称`, cur);
  if (name === null) return;
  const r = await fetch(`/api/models/providers/${encodeURIComponent(key)}/rename-model${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: m, name: name.trim() }) });
  const d = await r.json();
  if (r.ok) { modelHub = { ...modelHub, ...d }; renderProviderCards(); renderModelSelects(); xToast(name.trim() ? '✓ 模型显示名已更新' : '已恢复模型 ID 显示'); }
  else xToast('改名失败：' + (d.detail || r.status));
}
async function discoverProviderModels(key, adopt = false) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const base = document.querySelector(`[data-purl="${CSS.escape ? CSS.escape(key) : key}"]`)?.value || p.base_url || '';
  const apiKey = document.querySelector(`[data-pkey="${CSS.escape ? CSS.escape(key) : key}"]`)?.value || '';
  zkDialog('🔄 拉取模型列表 · ' + (p.name || key), `
    <p class="zk-sub">对齐 DSH-Go 原生 <span class="mono">llm/discoverModels</span>：探测结果仅用于本次预览，<b>不自动落库</b>；点「采纳选中模型」后才保存。</p>
    <div id="disMsg" class="zk-msg"></div>
    <div id="disBody" class="zk-preview">正在连接 ${escapeHtml(base || '未填写 Base URL')} …</div>
    <div class="zk-actions">
      <button type="button" onclick="closeZkDialog()">关闭</button>
      <button type="button" class="primary" id="disAdopt" disabled onclick="adoptDiscoveredModels('${escapeAttr(key)}')">采纳选中模型</button>
    </div>`);
  try {
    const r = await fetch(`/api/models/providers/${encodeURIComponent(key)}/discover${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_url: base, api_key: apiKey, adopt: false }) });
    const d = await r.json();
    if (!d.ok) {
      zkMsg('disMsg', '✗ ' + (d.message || '拉取失败'), 'err');
      document.getElementById('disBody').textContent = '请检查 Base URL、API Key 与网络连通性。';
      return;
    }
    zkMsg('disMsg', `✓ ${d.message}` + (d.latency_ms != null ? `（${d.latency_ms}ms）` : ''), 'ok');
    const list = d.discovered || [];
    document.getElementById('disBody').innerHTML = list.length
      ? `<input id="disFilter" class="zk-disc-search" type="text" placeholder="🔍 搜索模型名称 / ID / 上下文…" autocomplete="off" spellcheck="false" oninput="filterDiscoveredModels()">
         <div class="zk-cap"><span id="disCapText">共 ${list.length} 个模型</span>
           <span class="zk-cap-btns">
             <button type="button" onclick="zkDiscSelect('all')">全选</button>
             <button type="button" onclick="zkDiscSelect('invert')">全部反选</button>
           </span></div>
         <div id="disList">${list.map((x, i) => `<label class="zk-pick" style="margin-bottom:5px"
           data-disc-text="${escapeAttr(((x.name || '') + ' ' + (x.id || '') + ' ' + (x.context_window || '')).toLowerCase())}">
           <input type="checkbox" data-disc="${escapeAttr(x.id)}" ${x.id !== 'custom-model' ? 'checked' : ''} onchange="zkDiscCount()">
           <span><b>${escapeHtml(x.name || x.id)}</b><br><small class="mono">${escapeHtml(x.id)}${x.context_window ? ' · ' + x.context_window + ' ctx' : ''}</small></span></label>`).join('')}</div>`
      : '端点可达但未返回模型列表，可点 ＋ 手动添加模型 ID。';
    zkDiscCount();
    document.getElementById('disAdopt').disabled = !list.length;
    window._zkDiscovered = { key, list };
    if (adopt) adoptDiscoveredModels(key);
  } catch (e) {
    zkMsg('disMsg', '拉取异常：' + e, 'err');
  }
}
function zkDiscRows() {
  return Array.from(document.querySelectorAll('#disList .zk-pick'));
}
function zkDiscCount() {
  const rows = zkDiscRows();
  const shown = rows.filter(r => !r.hidden).length;
  const sel = rows.filter(r => r.querySelector('input[data-disc]')?.checked).length;
  const cap = document.getElementById('disCapText');
  if (cap) cap.textContent = (shown !== rows.length)
    ? `显示 ${shown} / 共 ${rows.length} 个模型 · 已选 ${sel}`
    : `共 ${rows.length} 个模型 · 已选 ${sel}`;
}
function filterDiscoveredModels() {
  const q = (document.getElementById('disFilter')?.value || '').trim().toLowerCase();
  zkDiscRows().forEach(r => { r.hidden = !!(q && !(r.dataset.discText || '').includes(q)); });
  zkDiscCount();
}
function zkDiscSelect(mode) {
  zkDiscRows().filter(r => !r.hidden).forEach(r => {
    const box = r.querySelector('input[data-disc]');
    if (box) box.checked = mode === 'all' ? true : !box.checked;
  });
  zkDiscCount();
}
async function adoptDiscoveredModels(key) {
  const ctx = window._zkDiscovered || {};
  const ids = Array.from(document.querySelectorAll('[data-disc]:checked')).map(x => x.dataset.disc);
  if (!ids.length) { xToast('请先勾选要采纳的模型'); return; }
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const labels = {};
  (ctx.list || []).forEach(x => { if (ids.includes(x.id) && x.name && x.name !== x.id) labels[x.id] = x.name; });
  const r = await fetch(`/api/models/providers${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, name: p.name, env: p.env, api_kind: p.api_kind,
      base_url: p.base_url, models: ids, model_labels: labels }) });
  const d = await r.json();
  if (r.ok) {
    modelHub = { ...modelHub, ...d };
    renderProviderCards(); renderModelSelects();
    zkMsg('disMsg', `✓ 已采纳 ${ids.length} 个模型到「${p.name || key}」`, 'ok');
    xToast(`✓ 已采纳 ${ids.length} 个模型`);
  } else zkMsg('disMsg', '保存失败：' + (d.detail || r.status), 'err');
}
async function addModel(key) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  zkDialog('＋ 新增模型 · ' + (p.name || key), `
    <p class="zk-sub">新增模型 ID 到该供应商；显示名可留空（默认显示 ID），之后可随时点 ✎ 编辑。</p>
    <label>模型 ID（接口实际使用的名称）</label><input id="nmId" type="text" placeholder="如 deepseek-chat / qwen2.5:14b" autocomplete="off">
    <label>显示名称（可选）</label><input id="nmName" type="text" placeholder="如 DeepSeek V3 对话" autocomplete="off">
    <div id="nmMsg" class="zk-msg"></div>
    <div class="zk-actions"><button type="button" onclick="closeZkDialog()">取消</button>
      <button type="button" class="primary" onclick="submitAddModel('${escapeAttr(key)}')">加入模型列表</button></div>`);
  document.getElementById('nmId').focus();
}
async function submitAddModel(key) {
  const p = (modelHub.providers || []).find(x => x.key === key) || {};
  const id = document.getElementById('nmId')?.value.trim() || '';
  const name = document.getElementById('nmName')?.value.trim() || '';
  if (!id) { zkMsg('nmMsg', '请填写模型 ID', 'err'); return; }
  if ((p.models || []).includes(id)) { zkMsg('nmMsg', '该模型已存在于此供应商', 'warn'); return; }
  const labels = { ...(p.model_labels || {}) };
  if (name) labels[id] = name;
  const r = await fetch(`/api/models/providers${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, models: [...(p.models || []), id], model_labels: labels }) });
  const d = await r.json();
  if (r.ok) {
    modelHub = { ...modelHub, ...d }; renderProviderCards(); renderModelSelects();
    xToast('✓ 已新增模型：' + (name || id)); closeZkDialog();
  } else zkMsg('nmMsg', '新增失败：' + (d.detail || r.status), 'err');
}
function openModelTester(model, providerKey) {
  const opts = (modelHub.all_models || []).map(m =>
    `<option value="${escapeAttr(m)}" ${m === model ? 'selected' : ''}>${escapeHtml(modelLabel(m))} · ${escapeHtml(m)}</option>`).join('');
  zkDialog('🧪 模型交互测试', `
    <p class="zk-sub">对指定模型发一条真实最小对话；临时 Base URL / API Key <b>只用于本次请求，不落库</b>。</p>
    <label>选择模型</label><select id="mtModel" onchange="mtSyncProvider()">${opts || '<option value="">暂无模型</option>'}</select>
    <label>测试提示词</label><textarea id="mtPrompt" rows="2" autocomplete="off">请只回复：OK</textarea>
    <div class="zk-row" style="margin-top:8px">
      <div><label>临时 Base URL（可选）</label><input id="mtBase" type="text" placeholder="留空 = 用已保存的供应商地址" autocomplete="off"></div>
      <div><label>临时 API Key（可选）</label><input id="mtKey" type="password" placeholder="留空 = 用已保存密钥" autocomplete="new-password"></div>
    </div>
    <div id="mtMsg" class="zk-msg"></div>
    <pre id="mtOut" class="zk-preview" style="white-space:pre-wrap;max-height:220px;overflow:auto">点击「开始测试」发起真实模型调用…</pre>
    <div class="zk-actions"><button type="button" onclick="closeZkDialog()">关闭</button>
      <button type="button" class="primary" onclick="runModelTest('${escapeAttr(providerKey || '')}')">开始测试</button></div>`);
}
function mtSyncProvider() {
  const m = document.getElementById('mtModel')?.value || '';
  const p = (modelHub.providers || []).find(x => (x.models || []).includes(m));
  document.getElementById('mtBase').placeholder = p?.base_url ? '默认：' + p.base_url : '留空 = 用已保存的供应商地址';
}
async function runModelTest(providerKey) {
  const model = document.getElementById('mtModel')?.value || '';
  const prompt = document.getElementById('mtPrompt')?.value || '请只回复：OK';
  const base_url = document.getElementById('mtBase')?.value.trim() || '';
  const api_key = document.getElementById('mtKey')?.value.trim() || '';
  const out = document.getElementById('mtOut');
  if (!model) { zkMsg('mtMsg', '请先选择模型', 'err'); return; }
  const btn = document.querySelector('#zkDialog .zk-actions .primary');
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  if (out) out.textContent = `正在调用 ${model} …`;
  try {
    const r = await fetch(`/api/models/test${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, provider_key: providerKey, prompt, base_url, api_key }) });
    const d = await r.json();
    zkMsg('mtMsg', `${d.ok ? '✓' : '✗'} ${d.message || d.detail || r.status}` + (d.latency_ms != null ? `（${d.latency_ms}ms）` : ''), d.ok ? 'ok' : 'err');
    if (out) out.textContent = d.ok
      ? `供应商：${d.provider || '—'}\n模型：${d.model}\n提示词：${d.prompt}\n回复：${d.reply || '（空回复）'}\n延迟：${d.latency_ms ?? '—'}ms`
      : (d.detail || d.message || '调用失败');
  } catch (e) {
    zkMsg('mtMsg', '测试异常：' + e, 'err');
    if (out) out.textContent = '测试异常：' + e;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '开始测试'; }
  }
}

/* ---------- 插件：原生添加弹窗（校验 · 安装源 · 安全提示 · 结果反馈） ---------- */
function showAddPlugin() { openAddPlugin(); }
function openAddPlugin() {
  zkDialog('＋ 添加插件', `
    <p class="zk-sub">添加插件的包名、GitHub 仓库地址或本地目录路径。</p>
    <label>来源类型</label>
    <select id="apSource" onchange="apOnSource()">
      <option value="package">包名（npm / PyPI / DSH 插件包）</option>
      <option value="github">GitHub 仓库地址</option>
      <option value="local">本地目录 / 包路径</option>
    </select>
    <label id="apValueLabel">包名 / GitHub 仓库 / 本地路径</label>
    <input id="apValue" type="text" placeholder="例如 dsh-plugin-whale-pet" autocomplete="off" oninput="apClearPreview()">
    <div class="zk-row">
      <div><label>插件名称（可留空自动识别）</label><input id="apName" type="text" placeholder="如：Whale Pet" autocomplete="off"></div>
      <div class="zk-fix" style="width:130px"><label>类型</label>
        <select id="apKind"><option value="mcp">MCP 服务器</option><option value="agent">驾驶员</option><option value="skill">Skill</option><option value="tool">工具</option><option value="bot">BOT</option></select></div>
    </div>
    <div class="zk-row" style="margin-top:8px">
      <div><label>安装源</label><select id="apInstallSource"><option value="cn">安装源 · 中国大陆镜像源</option><option value="official">安装源 · 官方源</option></select></div>
      <div class="zk-fix" style="width:auto"><label>&nbsp;</label><button type="button" class="mini" onclick="toggleApGuide()">▾ 插件安装引导和示例</button></div>
    </div>
    <div id="apGuide" hidden class="zk-preview">
      <b>示例：</b><br>
      · 包名：<span class="mono">@scope/plugin-name</span> 或 <span class="mono">dsh-plugin-whale-pet</span><br>
      · GitHub：<span class="mono">https://github.com/owner/repo</span> 或 <span class="mono">owner/repo</span><br>
      · 本地：<span class="mono">C:/Users/me/plugins/my-mcp</span> 或 <span class="mono">/opt/dsh-plugins/demo</span><br>
      · 导入后可在插件卡片点「一键配置到所有 Agent」或「选择设备 / Agent」分发。
    </div>
    <div class="zk-note">⚠ 请确认插件来源可信。插件在本机以你的权限运行，来源不明的插件可能损坏 DSH 底座，或读取和泄露你的数据。安装前请先在测试设备验证。</div>
    <div id="apMsg" class="zk-msg"></div>
    <div id="apPreview" class="zk-preview" hidden></div>
    <div class="zk-actions">
      <button type="button" onclick="closeZkDialog()">取消</button>
      <button type="button" onclick="validatePluginForm()">校验并预览</button>
      <button type="button" class="primary" onclick="submitAddPlugin()">安装并加入插件市场</button>
    </div>`);
  document.getElementById('apValue').focus();
}
function apOnSource() {
  const s = document.getElementById('apSource')?.value;
  const ph = { package: '例如 dsh-plugin-whale-pet', github: '例如 https://github.com/owner/repo', local: '例如 C:/Users/me/plugins/my-mcp' }[s] || '';
  const el = document.getElementById('apValue'); if (el) el.placeholder = ph;
  apClearPreview();
}
function toggleApGuide() {
  const g = document.getElementById('apGuide'); if (g) g.hidden = !g.hidden;
}
function apClearPreview() {
  const p = document.getElementById('apPreview'); if (p) p.hidden = true;
  zkMsg('apMsg', '', '');
}
function apForm() {
  return {
    source: document.getElementById('apSource')?.value || 'package',
    value: document.getElementById('apValue')?.value.trim() || '',
    name: document.getElementById('apName')?.value.trim() || '',
    kind: document.getElementById('apKind')?.value || 'mcp',
    install_source: document.getElementById('apInstallSource')?.value || 'cn',
  };
}
async function validatePluginForm() {
  const body = apForm();
  try {
    const r = await fetch(`/api/plugins/validate${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    const pv = d.preview || {};
    if (!d.ok) {
      zkMsg('apMsg', '✗ ' + (d.errors || []).join('；'), 'err');
      const box = document.getElementById('apPreview'); if (box) box.hidden = true;
      return false;
    }
    zkMsg('apMsg', '✓ 校验通过' + ((d.warnings || []).length ? ' · ' + d.warnings.join('；') : ''),
      (d.warnings || []).length ? 'warn' : 'ok');
    const box = document.getElementById('apPreview');
    if (box) {
      box.hidden = false;
      box.innerHTML = `<b>安装预览：${escapeHtml(pv.name)}</b>（${escapeHtml(pv.kind)} · ${escapeHtml(pv.key)}）<br>
        <span class="mono">${escapeHtml(pv.install || '（无需安装命令）')}</span>`;
    }
    return true;
  } catch (e) { zkMsg('apMsg', '校验异常：' + e, 'err'); return false; }
}
async function submitAddPlugin() {
  const body = apForm();
  const ok = await validatePluginForm();
  if (!ok) return;
  const btn = document.querySelector('#zkDialog .zk-actions .primary');
  if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
  try {
    const r = await fetch(`/api/plugins/market/add${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok || !d.ok) {
      zkMsg('apMsg', '✗ 加入市场失败：' + (d.detail || r.status), 'err');
      return;
    }
    zkMsg('apMsg', '✓ ' + (d.message || '已加入插件市场'), 'ok');
    const box = document.getElementById('apPreview');
    if (box) {
      box.hidden = false;
      box.innerHTML = `<b>${escapeHtml(d.message)}</b><br>标识：<span class="mono">${escapeHtml(d.key)}</span><br>
        <button type="button" class="mini" style="margin-top:8px" onclick="closeZkDialog();openConfigurePlugin('${escapeAttr(d.key)}')">立即配置到设备 / Agent →</button>`;
    }
    await loadExt();
    xToast('✓ ' + (d.message || '插件已加入'));
  } catch (e) { zkMsg('apMsg', '提交异常：' + e, 'err'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '安装并加入插件市场'; } }
}

/* ---------- 插件：一键配置到所有 Agent / 选择题式选择设备与 Agent ---------- */
async function openConfigurePlugin(key, all = false) {
  try {
    const [t, pl] = await Promise.all([
      fetch(`/api/plugins/targets${P()}`).then(r => r.json()),
      fetch(`/api/plugins${P()}`).then(r => r.json()),
    ]);
    const plugin = (pl.plugins || []).find(x => x.key === key) || { name: key };
    const devList = t.devices || [];
    const agentList = t.agents || [];
    const ap = t.agent_plugins || {};
    zkDialog(all ? '⚡ 一键配置到所有 Agent' : '🧩 选择要配置到的设备与 Agent', `
      <p class="zk-sub">目标插件：<b>${escapeHtml(plugin.name)}</b> · 选择题方式勾选，提交后展示逐项确认结果与执行反馈。</p>
      <div class="zk-cap"><span>① 选择设备（${devList.length} 台）</span><button type="button" onclick="zkPickAll('dev',true)">全选设备</button></div>
      ${devList.length ? `<div class="zk-pick-grid">${devList.map(d => `<label class="zk-pick">
        <input type="checkbox" class="zk-dev" value="${escapeAttr(d.id)}" ${all ? 'checked' : ''}>
        <span>🖥 ${escapeHtml(d.name)}<br><small>${escapeHtml(d.id)} · ${escapeHtml(d.os || 'unknown')} · ${d.online ? '● Agent 在线' : '○ 待连接'}</small></span></label>`).join('')}</div>`
        : '<div class="zk-empty">暂无已登记设备</div>'}
      <div class="zk-cap"><span>② 选择 Agent / BOT（${agentList.length} 个）</span><button type="button" onclick="zkPickAll('bot',true)">全选 Agent</button></div>
      ${agentList.length ? `<div class="zk-pick-grid">${agentList.map(a => {
        const has = (ap[a.id] || []).includes(key);
        return `<label class="zk-pick">
          <input type="checkbox" class="zk-bot" value="${escapeAttr(a.id)}" ${all ? 'checked' : ''}>
          <span>${escapeHtml(a.avatar || '🤖')} ${escapeHtml(a.name)}<br><small>${escapeHtml(a.id)} · ${a.device_id ? '→ ' + escapeHtml(a.device_id) : '未绑定设备'}${has ? ' · 已配置' : ''}</small></span></label>`;
      }).join('')}</div>` : '<div class="zk-empty">暂无 BOT/Agent；可仅配置到设备，或先到「BOT 中枢」创建 Agent</div>'}
      <label>包路径 / 安装参数（可选，留空用插件默认命令）</label>
      <input id="cfgPlPath" type="text" placeholder="${escapeAttr(plugin.hint || '可选：本地包绝对路径')}" autocomplete="off">
      <div id="cfgPlConfirm" class="zk-preview">确认清单：—</div>
      <div id="cfgPlMsg" class="zk-msg"></div>
      <div id="cfgPlResults" class="zk-results" hidden></div>
      <div class="zk-actions">
        <button type="button" onclick="closeZkDialog()">取消</button>
        <button type="button" onclick="zkPickAll('all',false)">清空选择</button>
        <button type="button" class="primary" onclick="submitConfigurePlugin('${escapeAttr(key)}',false)">确认配置</button>
      </div>`);
    document.querySelectorAll('.zk-dev,.zk-bot').forEach(el => el.addEventListener('change', zkUpdateConfirm));
    zkUpdateConfirm();
    if (all && devList.length + agentList.length > 0) submitConfigurePlugin(key, true);
  } catch (e) { xToast('加载配置目标失败：' + e); }
}
function zkPickAll(kind, on) {
  const cls = kind === 'dev' ? '.zk-dev' : (kind === 'bot' ? '.zk-bot' : '.zk-dev,.zk-bot');
  document.querySelectorAll(cls).forEach(el => { el.checked = !!on; });
  zkUpdateConfirm();
}
function zkUpdateConfirm() {
  const devs = Array.from(document.querySelectorAll('.zk-dev:checked')).map(x => x.value);
  const bots = Array.from(document.querySelectorAll('.zk-bot:checked')).map(x => x.value);
  const el = document.getElementById('cfgPlConfirm');
  if (el) el.innerHTML = `<b>确认清单：</b>${devs.length} 台设备${devs.length ? '（' + escapeHtml(devs.join('、')) + '）' : ''} · ${bots.length} 个 Agent${bots.length ? '（' + escapeHtml(bots.join('、')) + '）' : ''}`;
}
async function submitConfigurePlugin(key, all) {
  const device_ids = all ? undefined : Array.from(document.querySelectorAll('.zk-dev:checked')).map(x => x.value);
  const bot_ids = all ? undefined : Array.from(document.querySelectorAll('.zk-bot:checked')).map(x => x.value);
  const path = document.getElementById('cfgPlPath')?.value.trim() || '';
  if (!all && !device_ids.length && !bot_ids.length) {
    zkMsg('cfgPlMsg', '请至少勾选一台设备或一个 Agent', 'err'); return;
  }
  const btn = document.querySelector('#zkDialog .zk-actions .primary');
  if (btn) { btn.disabled = true; btn.textContent = '配置中…'; }
  try {
    const body = all ? { key, path, all_devices: true, all_agents: true } : { key, path, device_ids, bot_ids };
    const r = await fetch(`/api/plugins/configure${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok || !d.ok) { zkMsg('cfgPlMsg', '✗ 配置失败：' + (d.detail || r.status), 'err'); return; }
    const s = d.summary || {};
    zkMsg('cfgPlMsg', `✓ ${d.message}`, 'ok');
    const box = document.getElementById('cfgPlResults');
    if (box) {
      box.hidden = false;
      box.innerHTML = (d.results || []).map(x => {
        const badge = x.status === 'ok' ? '<b class="ok">✓ 已下发</b>' : (x.status === 'skip' ? '<b class="skip">○ 跳过</b>' : '<b class="fail">✗ 失败</b>');
        const icon = x.type === 'device' ? '🖥 设备' : '🤖 Agent';
        const extra = x.task_id ? `任务 ${escapeHtml(x.task_id)}` : (x.reason ? escapeHtml(x.reason) : `插件清单 ${escapeHtml((x.plugins || []).join(', '))}`);
        return `<div class="zk-res">${badge} · ${icon} ${escapeHtml(x.id)} · ${extra}</div>`;
      }).join('') + `<div class="zk-res">汇总：设备成功 ${s.device_ok || 0} / 跳过 ${s.device_skip || 0} / 失败 ${s.device_fail || 0} · Agent 成功 ${s.agent_ok || 0}</div>`;
    }
    await loadExt();
    xToast('✓ ' + d.message);
  } catch (e) { zkMsg('cfgPlMsg', '配置异常：' + e, 'err'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '确认配置'; } }
}
async function configurePluginAll(key) {
  await openConfigurePlugin(key, true);
}

/* ---------- 章鱼小店：后台自动维护状态（只读，用户零配置） ---------- */
let zkHostData = null;
let zkHostRole = 'chief';
const ZK_SHOP_ROLES = {
  chief: '🐙 店长总管 · 统筹与汇报',
  ops: '📦 库管 · 设备与后台配置',
  team: '👥 班长 · 团队与协同',
  sandbox: '🧪 试菜间 · 验证与试运行'
};

async function loadHostBadge() {
  const badge = document.getElementById('zkHostBadge');
  if (!badge) return;
  try {
    const r = await fetch('/api/dsbot/hosts', { cache: 'no-store' });
    if (!r.ok) return;
    const d = await r.json();
    zkHostData = d;
    badge.textContent = `🐙 章鱼小店 ${d.ready_count || 0}/${d.count || 0}`;
  } catch (e) { /* 状态徽标静默降级，不影响原生对话 */ }
}

async function loadHostPanel() {
  const box = document.getElementById('zkHostRows');
  if (!box) return;
  box.innerHTML = '检测中…';
  try {
    const r = await fetch('/api/dsbot/hosts', { cache: 'no-store' });
    const d = await r.json();
    zkHostData = d;
    loadHostBadge();
    box.innerHTML = (d.hosts || []).map(h => `
      <div class="zk-host-row">
        <div class="zk-host-meta">
          <b><span class="zk-dot ${h.ready ? 'on' : ''}"></span>${escapeHtml(ZK_SHOP_ROLES[h.role] || h.role)}</b>
        </div>
        <div class="zk-host-ops">
          <span class="zk-host-state ${h.ready ? 'on' : ''}">${h.ready ? '在岗 · 自动维护' : '待启动'}</span>
        </div>
      </div>`).join('');
    let toolCount = '—';
    try {
      const mr = await fetch(`/api/console-mcp${P()}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      if (mr.ok) { const md = await mr.json(); toolCount = (md.result?.tools || []).length; }
    } catch (e) {}
    const mi = document.getElementById('zkMcpInfo');
    if (mi) mi.textContent = `/api/console-mcp · ${toolCount} 个后台接口已就绪（无需配置）`;
  } catch (e) {
    box.innerHTML = '状态读取失败：' + escapeHtml(String(e));
  }
}

function zkSwitchHost(role) {
  // 仅保留给原生插件内部跳转；主界面固定 CEO 单入口，不展示英文角色切换按钮
  const frame = document.getElementById('dsbotFrame');
  if (!frame) return;
  zkHostRole = role || 'chief';
  frame.src = zkHostRole === 'chief' ? '/dsbot/' : `/dsbot/hosts/${encodeURIComponent(zkHostRole)}/`;
  frame.setAttribute('data-host-src', frame.src);
}

window.addEventListener('message', (ev) => {
  if (ev.origin !== location.origin || !ev.data || typeof ev.data !== 'object') return;
  if (ev.data.type === 'zk-open-settings') {
    closeSettings();
    openSettings(ev.data.page || 'dsbot_hosts');
  } else if (ev.data.type === 'zk-switch-host') {
    zkSwitchHost(ev.data.role || 'chief');
  } else if (ev.data.type === 'zk-settings-sync-request') {
    // 右栏 iframe 刷新/加载后主动拉一次最新快照，保持双链对齐
    zkSyncSettingsToAgent();
  } else if (ev.data.type === 'zk-dispatch-result') {
    // 上行链：右栏「章鱼小店」派单改配置后，主页面设置中心实时对齐
    zkRefreshFromServer();
  }
  // zk-settings-sync-ack 为同步回执，静默记录即可
});

loadHostBadge();
