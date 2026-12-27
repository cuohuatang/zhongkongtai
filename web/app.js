/* 中控台前端：WebSocket 实时状态 + 桌面墙/数据看板双视图 + 群控 + 任务流。*/
let password = sessionStorage.getItem('zk_password') || '';
let ws = null;
let state = { devices: [], tasks: [] };
let currentView = 'wall';           // wall=桌面墙（默认主界面） | deck=数据看板
let snapshotTick = 0;               // 预览图刷新计数，用于绕过缓存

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
  if (btn) btn.textContent = '⇥ 展开右栏';
  document.querySelectorAll('.vt').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.getElementById('view-wall').classList.toggle('active', view === 'wall');
  document.getElementById('view-deck').classList.toggle('active', view === 'deck');
  if (location.hash !== '#' + view) history.replaceState(null, '', '#' + view);
  render();
}

/** 顶部展开/收起：展开时右侧 DSH-Go 对话栏占满全宽，收起后恢复左右两栏 */
function toggleRightPane(forceExpand) {
  const shell = document.getElementById('shell');
  const btn = document.getElementById('toggleRight');
  if (!shell) return;
  const expand = forceExpand === true ? true : !shell.classList.contains('expanded');
  shell.classList.toggle('expanded', expand);
  if (btn) btn.textContent = expand ? '⌅ 收起右栏' : '⇥ 展开右栏';
  if (expand) loadChat(); else render();
}

function connect() {
  if (ws) ws.close();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  const conn = document.getElementById('conn');
  const connText = document.getElementById('connText');
  ws.onopen = () => { conn.classList.add('on'); connText.textContent = '实时连接'; };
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
    return `<div class="wcard ${cls}">
      <div class="preview">
        <div class="ph"><span class="mon">🖥️</span><span>暂无画面 · 配置 snapshot_url 后显示</span></div>
        ${preview}
        <span class="live ${liveOn ? 'on' : ''}">${liveOn ? 'LIVE' : 'OFFLINE'}</span>
        ${aiOperating ? '<span class="ai-tag">✦ AI 操作中</span>' : ''}
      </div>
      <div class="wcard-body">
        <div class="wcard-head"><h3>${escapeHtml(d.name)}</h3><span class="badge ${bcls}">${btxt}</span></div>
        <div class="wmeta"><b>${d.id}</b> · ${d.os} · ${d.role}${d.task ? ' · 任务 '+escapeHtml(d.task) : ''}</div>
        <div class="wactions">
          <button class="on" onclick="power('${d.id}','on')">开机</button>
          <button class="off" onclick="power('${d.id}','off')">关机</button>
          <button onclick="power('${d.id}','reboot')">重启</button>
          <button onclick="power('${d.id}','status')">查状态</button>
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
    document.getElementById('taskTitle').focus();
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
    if (r.status === 401) { document.getElementById('saveMsg').textContent = '口令错误，请重新输入'; return; }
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
  if (mine) { mine.querySelector('.bubble').textContent = chatBubble(t); return; }
  const div = document.createElement('div');
  div.className = 'chat-msg bot';
  div.dataset.tid = t.id;
  div.innerHTML = `<div class="bubble">${chatBubble(t)}</div>`;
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
  if (!text) return;
  input.value = '';
  const dev = document.getElementById('chatDev').value;
  const list = document.getElementById('chatList');
  const me = document.createElement('div');
  me.className = 'chat-msg me';
  me.innerHTML = `<div class="bubble">${text}</div>`;
  list.appendChild(me);
  list.scrollTop = list.scrollHeight;
  try {
    const r = await fetch(`/api/chat${P()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, device_id: dev }),
    });
    const t = await r.json();
    if (!r.ok) throw new Error(t.detail || '发送失败');
    chatTaskIds.add(t.id);
    appendChatMsg(t);
  } catch (e) {
    const err = document.createElement('div');
    err.className = 'chat-msg bot';
    err.innerHTML = `<div class="bubble">⚠️ ${e.message || e}</div>`;
    list.appendChild(err);
    list.scrollTop = list.scrollHeight;
  }
}
