/* 中控台前端：WebSocket 实时状态 + 桌面墙/数据看板双视图 + 群控 + 任务流。*/
let password = sessionStorage.getItem('zk_password') || '';
let ws = null;
let state = { devices: [], tasks: [] };
let currentView = 'wall';           // wall=桌面墙（默认主界面） | deck=数据看板
let snapshotTick = 0;               // 预览图刷新计数，用于绕过缓存
var xSelectedId = null;             // 当前选中并直控的设备
var xExt = null;                    // 设置中心扩展数据（插件/Skill/模型供应商）
var xAttachments = [];              // DSH-Go 输入栏待发送附件
var xPermission = 'confirm';
var xPermissionLabel = {confirm: '🛡 先确认 ▾', auto: '🛡 自动执行 ▾', plan: '🛡 仅规划 ▾'};

function setPassword() {
  const v = prompt('输入中控台访问口令：', password);
  if (v !== null) { password = v; sessionStorage.setItem('zk_password', v); connect(); }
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

function connect() {
  if (ws) ws.close();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  const conn = document.getElementById('conn');
  const connText = document.getElementById('connText');
  ws.onopen = () => { conn.classList.add('on'); connText.textContent = '实时连接'; loadExt(); xLoadPaneWidth(); };
  ws.onclose = () => { conn.classList.remove('on'); connText.textContent = '已断开·重连中'; setTimeout(connect, 3000); };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'snapshot') { state.devices = msg.devices; state.tasks = msg.tasks; }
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
    else if (msg.type === 'update') { onUpdateEvent(msg); }
    render();
  };
}

const P = () => password ? `?password=${encodeURIComponent(password)}` : '';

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
      ${d.cpu != null ? `<div class="meta">CPU ${d.cpu.toFixed(0)}%</div><div class="bar"><i style="width:${d.cpu}%"></i></div>` : ''}
      ${d.mem != null ? `<div class="meta">内存 ${d.mem.toFixed(0)}%</div><div class="bar"><i style="width:${d.mem}%"></i></div>` : ''}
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
  document.getElementById('settingsMask').classList.remove('open');
}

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

  // CrossDesk：9 位 ID + 6 位密码，一键复制（官方不支持扫码配对）
  document.getElementById('crossList').innerHTML = c.devices.map(d => {
    const info = `ID ${d.id} · ${d.os} · IP ${d.ip || '未配置'}${d.agent_port ? ':' + d.agent_port : ''}`;
    return `<div class="cfg-item">
      <span class="nm">${escapeHtml(d.name)}</span>
      <span style="color:var(--fg3);flex:1;min-width:120px">${escapeHtml(info)}</span>
      <button class="mini" data-copy="${escapeAttr(d.id)}" onclick="copyText(this.dataset.copy)">复制 ID</button>
    </div>`;
  }).join('') || '<p class="cfg-tip">还没有设备。</p>';

  const d = c.dsh || {};
  document.getElementById('cfgDshOn').checked = !!d.enabled;
  document.getElementById('cfgDshKey').value = '';
  document.getElementById('cfgDshKeyHint').textContent = d.api_key_configured ? '✓ 已配置（留空不改）' : '未配置';
  document.getElementById('cfgDshModel').value = d.model || '';
  document.getElementById('cfgPassword').value = '';
  loadPlugins();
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
          <span class="kind ${pl.kind === 'skill' ? 'skill' : ''}">${pl.kind === 'skill' ? 'Skill' : 'MCP'}</span>
        </div>
        <div class="pdesc">${escapeHtml(pl.desc)}</div>
        <div class="prow">
          <input type="text" data-path="${escapeAttr(pl.key)}" placeholder="${escapeAttr(pl.hint || '包路径（可选）')}">
          <button class="deploy" data-deploy="${escapeAttr(pl.key)}" onclick="deployPlugin(this)">装到所有设备</button>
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
loadChat();                                                 // 右栏常驻，启动即加载对话历史
if (initialHash === '#settings') openSettings();             // 支持 #settings 直达设置
connect();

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

async function startUpdate() {
  const banner = document.getElementById('updBanner');
  const box = document.getElementById('updProgress');
  banner.hidden = true; box.hidden = false;
  try { await fetch(`/api/update${P()}`, { method: 'POST' }); } catch (e) {
    document.getElementById('updText').textContent = '更新请求失败';
  }
}

function onUpdateEvent(d) {
  const fill = document.getElementById('updFill');
  const text = document.getElementById('updText');
  if (fill) fill.style.width = d.percent + '%';
  if (text) text.textContent = d.message + ' ' + d.percent + '%';
  if (d.status === 'done') {
    setTimeout(() => { location.reload(); }, 1500);
  } else if (d.status === 'failed') {
    setTimeout(() => { document.getElementById('updProgress').hidden = true; }, 3000);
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
  const tag = `<span class="screen-tag">${d && (d.agent === 'online' || d.power === 'on') ? 'LIVE · 点击画面直接操作' : 'OFFLINE · 可下发开机/操作任务'}</span>`;
  if (d && d.control_url) {
    return `<iframe src="${escapeAttr(d.control_url)}" allow="clipboard-read; clipboard-write; fullscreen"></iframe>${tag}`;
  }
  if (d && d.snapshot_url) {
    return `<img src="${escapeAttr(d.snapshot_url + sep(d.snapshot_url) + '_=' + snapshotTick)}" alt="桌面画面">${tag}`;
  }
  const name = d ? escapeHtml(d.name) : '未选择设备';
  return `<div class="screen-ph"><b>${name} · 实时桌面</b>
    尚未配置 control_url / snapshot_url。<br>
    点击画面可直接下发远程操作任务；到「⚙ 设置 → 远程桌面画面」填 CrossDesk Web / noVNC 地址即可启用实时流与原生键鼠穿透。</div>${tag}`;
}

function xRenderRemote() {
  if (!xSelectedId && state.devices.length) { xSelectedId = state.devices[0].id; renderWall(); }
  const d = state.devices.find(x => x.id === xSelectedId);
  const title = document.getElementById('xRmtTitle');
  const screen = document.getElementById('xRmtScreen');
  const fsTitle = document.getElementById('xFsTitle');
  const fsScreen = document.getElementById('xFsScreen');
  if (title) title.textContent = d ? `🖥 ${d.name} · ${d.os} · 实时桌面（点击直接操作）` : '🖥 选中一台设备，显示实时桌面';
  if (screen) screen.innerHTML = xScreenHtml(d, false);
  if (fsTitle) fsTitle.textContent = d ? d.name : '—';
  if (fsScreen && !document.getElementById('xRmtFs').hidden) fsScreen.innerHTML = xScreenHtml(d, true);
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
  fetch(`/api/remote/input${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: d.id, type: 'click', x, y, button: 'left' }),
  }).then(r => r.json()).then(() => xToast(`已向 ${d.name} 下发远程点击 (${x},${y})`)).catch(() => {});
}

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
  const w = Number(localStorage.getItem('zk_right_w') || 0);
  const rp = document.getElementById('rightPane');
  if (w >= 300 && rp) rp.style.width = Math.min(w, window.innerWidth * .78) + 'px';
}
(function () {
  const sp = document.getElementById('xSplit');
  const rp = document.getElementById('rightPane');
  if (!sp || !rp) return;
  sp.addEventListener('mousedown', e => {
    sp.classList.add('drag'); e.preventDefault();
    const mv = ev => {
      const w = Math.max(300, Math.min(window.innerWidth * .78, window.innerWidth - ev.clientX));
      rp.style.width = w + 'px';
    };
    const up = () => { sp.classList.remove('drag'); localStorage.setItem('zk_right_w', rp.style.width); window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
  });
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
    ext.providers.forEach(p => p.models.forEach(m => items.push(
      {label: `⚡ ${m}`, sub: p.name, on: ext.config.current_model === m,
       act: () => { ext.config.current_model = m; document.getElementById('xModelName').textContent = m;
                    fetch(`/api/console/ext${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({current_model:m})}); xToast('已切换模型：' + m); }})));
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
    renderExtSections();
  } catch (e) { /* 离线静默 */ }
}

function switchSetPage(pg) {
  document.querySelectorAll('#setNav .snav-i').forEach(b => b.classList.toggle('active', b.dataset.page === pg));
  document.querySelectorAll('.set-main .cfg-sec').forEach(s => s.classList.toggle('show', s.dataset.pg === pg));
}

function renderExtSections() {
  const ext = xExt;
  if (!ext) return;
  // 模型供应商
  const pm = document.getElementById('providerList');
  if (pm) pm.innerHTML = ext.providers.map(p => `<div class="plug-card">
    <div class="plug-top"><span class="pname">⚡ ${escapeHtml(p.name)}</span>
      <span class="st ${p.api_key_configured ? 'st-yes' : 'st-no'}">${p.api_key_configured ? '✓ 密钥已配置' : '未配置'}</span>
      <button class="mini" onclick="xUseModel('${escapeAttr(p.models[0])}')">设为默认</button></div>
    <div class="plug-actions">
      <input type="password" data-pkey="${escapeAttr(p.key)}" placeholder="${p.api_key_configured ? 'API Key 留空不改' : '粘贴 API Key'}" autocomplete="off">
      <input type="text" data-purl="${escapeAttr(p.key)}" value="${escapeAttr(p.base_url || '')}" placeholder="Base URL">
    </div>
    <div class="pdesc">可用模型：${p.models.map(m => `<a href="#" onclick="xUseModel('${escapeAttr(m)}');return false">${escapeHtml(m)}</a>`).join(' · ')}</div>
  </div>`).join('');

  // 插件市场（含原一键分发）
  const pl = document.getElementById('pluginList');
  if (pl) pl.innerHTML = ext.plugins.map(p => `<div class="plug-card">
    <div class="plug-top"><span class="pname">${escapeHtml(p.name)}</span>
      <span class="kind ${p.kind === 'skill' ? 'skill' : ''}">${p.kind === 'skill' ? 'Skill' : (p.kind || 'MCP').toUpperCase()}</span>
      <button class="mini ${p.enabled ? 'btn-ok' : 'btn-off'}" data-ptog="${escapeAttr(p.key)}" onclick="xTogglePlugin('${escapeAttr(p.key)}',this)">${p.enabled ? '✓ 已启用' : '启用'}</button></div>
    <div class="pdesc">${escapeHtml(p.desc || '')}${p.hint ? '<br><span style="opacity:.75">' + escapeHtml(p.hint) + '</span>' : ''}</div>
    <div class="plug-actions">
      <input type="text" data-path="${escapeAttr(p.key)}" placeholder="${escapeAttr(p.hint || '包路径（可选）')}">
      <button class="deploy" data-deploy="${escapeAttr(p.key)}" onclick="deployPlugin(this)">装到所有设备</button>
    </div>
  </div>`).join('');

  // Skill 市场
  const sk = document.getElementById('skillList');
  if (sk) sk.innerHTML = ext.skills.map(s => `<div class="cfg-item">
    <div class="row1"><span class="pname">✦ ${escapeHtml(s.name)}</span>
      <button class="mini ${s.enabled ? 'btn-ok' : 'btn-off'}" data-stog="${escapeAttr(s.key)}" onclick="xToggleSkill('${escapeAttr(s.key)}',this)">${s.enabled ? '✓ 已启用' : '启用'}</button></div>
    <div class="pdesc">${escapeHtml(s.desc)} <span class="mono">(${escapeHtml(s.key)})</span></div>
  </div>`).join('');

  // 远程画面配置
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

function xUseModel(m) {
  document.getElementById('xModelName').textContent = m;
  if (xExt && xExt.config) xExt.config.current_model = m;
  const cm = document.getElementById('cfgDshModel'); if (cm) cm.value = m;
  fetch(`/api/console/ext${P()}`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({current_model:m})});
  xToast('默认模型已设为：' + m);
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
    switchSetPage('qr');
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
    msg.textContent = r2.ok ? '✓ 已保存，设置立即生效' : '✓ 基础设置已保存';
    if (pwd) { password = pwd; sessionStorage.setItem('zk_password', pwd); connect(); }
    cfgCache = await (await fetch(`/api/config${P()}`)).json();
    renderSettings(); loadExt();
  } catch (e) { msg.textContent = '保存失败：' + e; }
}

document.querySelectorAll('#setNav .snav-i').forEach(b => b.addEventListener('click', () => switchSetPage(b.dataset.page)));
