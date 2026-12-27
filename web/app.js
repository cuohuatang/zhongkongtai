/* 中控台前端：WebSocket 实时状态 + 桌面墙/数据看板双视图 + 群控 + 任务流。*/
let password = sessionStorage.getItem('zk_password') || '';
// V0.1.0：云服务器连接目标（空 = 本机中控台）
const CLOUD_BASE_KEY = 'zk_cloud_base';
const CLOUD_PASS_KEY = 'zk_cloud_pass';
function apiBase() { return localStorage.getItem(CLOUD_BASE_KEY) || ''; }
function currentPassword() { return localStorage.getItem(CLOUD_PASS_KEY) || password; }
(function () {
  const orig = window.fetch.bind(window);
  window.fetch = function (url, opt) {
    if (typeof url === 'string' && url.startsWith('/') && apiBase()) {
      url = apiBase().replace(/\/$/, '') + url;
    }
    return orig(url, opt);
  };
})();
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
  const base = apiBase();
  const u = base ? new URL(base) : null;
  const proto = (u ? u.protocol : location.protocol) === 'https:' ? 'wss' : 'ws';
  const host = u ? u.host : location.host;
  const pw = currentPassword();
  ws = new WebSocket(`${proto}://${host}/ws${pw ? '?password=' + encodeURIComponent(pw) : ''}`);
  const conn = document.getElementById('conn');
  const connText = document.getElementById('connText');
  ws.onopen = () => { conn.classList.add('on'); connText.textContent = '实时连接'; loadExt(); xLoadPaneWidth(); };
  ws.onclose = () => { conn.classList.remove('on'); connText.textContent = '已断开·重连中'; setTimeout(connect, 3000); };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'snapshot') { state.devices = msg.devices; state.tasks = msg.tasks; if (xExt) applyLiveFlags(); }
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
    render();
  };
}

const P = () => { const pw = currentPassword(); return pw ? `?password=${encodeURIComponent(pw)}` : ''; };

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

  const d = c.dsh || {};
  document.getElementById('cfgDshOn').checked = !!d.enabled;
  document.getElementById('cfgDshKey').value = '';
  document.getElementById('cfgDshKeyHint').textContent = d.api_key_configured ? '✓ 已配置（留空不改）' : '未配置';
  document.getElementById('cfgPassword').value = '';
  loadModelHub(d.model);
  loadRemoteNative();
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
    `<a href="/api/remote/agent-setup/${encodeURIComponent(d.id)}.bat${P()}">⬇ Win 一键脚本</a>
     <a href="/api/remote/agent-setup/${encodeURIComponent(d.id)}.sh${P()}">⬇ Linux 一键脚本</a>`;
}

function xRenderRemote() {
  if (!xSelectedId && state.devices.length) { xSelectedId = state.devices[0].id; renderWall(); }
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

  // 零配置真画面：一键部署 Agent 脚本与实时状态
  const ad = document.getElementById('agentDeployList');
  if (ad) ad.innerHTML = state.devices.map(d => {
    const live = !!(ext.remote && ext.remote.live && ext.remote.live[d.id]) || !!(d.live || d.frame);
    return `<div class="deploy-card">
      <div><span class="pname">🖥 ${escapeHtml(d.name)}</span>
        <span class="${live ? 'st-live' : 'st-wait'}">${live ? '● 真画面已连接' : '○ 等待 Agent'}</span>
        <div class="pdesc">${escapeHtml(d.id)} · ${escapeHtml(d.os)} · 下载后双击运行，自动连回本中控台</div></div>
      <div class="deploy-btns">
        <a href="/api/remote/agent-setup/${encodeURIComponent(d.id)}.bat${P()}">⬇ Win 一键脚本</a>
        <a href="/api/remote/agent-setup/${encodeURIComponent(d.id)}.sh${P()}">⬇ Linux 一键脚本</a>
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
    await saveActiveModels(false);
    msg.textContent = r2.ok ? '✓ 已保存，设置立即生效' : '✓ 基础设置已保存';
    if (pwd) { password = pwd; sessionStorage.setItem('zk_password', pwd); connect(); }
    cfgCache = await (await fetch(`/api/config${P()}`)).json();
    renderSettings(); loadExt();
  } catch (e) { msg.textContent = '保存失败：' + e; }
}

/* ===================================================================
   V0.1.0：方案 C 设置中心（树形目录 + 全局搜索 + 实时预览 + 诊断）
           + 外观三主题 + 云服务器三种连接方式
   =================================================================== */
const SET_GROUPS = [
  { g: '常规与外观', items: [['appearance', '外观与主题'], ['qr', '手机遥控 · 扫码连接'], ['voice', '语音入口']] },
  { g: '设备与远控', items: [['devices', '设备与开机卡 token'], ['cross', 'CrossDesk MCP 原生远控'], ['rustdesk', 'RustDesk 原生远控'], ['remote', '实时桌面 · 真画面 Agent'], ['cloud', '云服务器连接']] },
  { g: '智能体与模型', items: [['dsh', 'DSH 智能体底座'], ['models', '模型供应商与模型管理'], ['perms', '权限与审批策略']] },
  { g: '扩展市场', items: [['market', '插件市场'], ['skills', 'Skill 市场']] },
  { g: '系统与安全', items: [['security', '访问口令与安全'], ['network', '网络与 Tailscale'], ['about', '在线更新 · 备份诊断']] },
];
const SET_LABELS = Object.fromEntries(SET_GROUPS.flatMap(g => g.items));
const setCollapsed = {};
let setPage = 'appearance';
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
  const hits = SET_GROUPS.flatMap(g => g.items).filter(([, l]) => l.toLowerCase().includes(q));
  nav.innerHTML = hits.length
    ? `<div class="cg-h"><span>搜索结果（${hits.length}）</span></div>` +
      hits.map(([pg, label]) => `<div class="cn-i ${pg === setPage ? 'on' : ''}" data-page="${pg}" onclick="switchSetPage('${pg}')">${escapeHtml(label)}</div>`).join('')
    : '<div class="cg-h"><span>无匹配设置项</span></div>';
}
function switchSetPage(pg) {
  setPage = pg || 'appearance';
  document.querySelectorAll('#setNav .cn-i').forEach(b => b.classList.toggle('on', b.dataset.page === setPage));
  document.querySelectorAll('.c-main .cfg-sec').forEach(s => s.classList.toggle('show', s.dataset.pg === setPage));
  const crumb = document.getElementById('setCrumb');
  if (crumb) {
    const grp = SET_GROUPS.find(g => g.items.some(([k]) => k === setPage));
    crumb.textContent = `${grp ? grp.g : '设置'} / ${SET_LABELS[setPage] || setPage}`;
  }
  if (setPage === 'cloud') loadCloudLinks();
  if (setPage === 'about') renderDiag();
  if (setPage === 'models' || setPage === 'dsh') loadModelHub();
  if (setPage === 'cross' || setPage === 'rustdesk') loadRemoteNative();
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
  if (hr) hr.style.display = m === 'relay' ? 'none' : '';
  if (pr) pr.style.display = m === 'relay' ? 'none' : '';
}
async function loadCloudLinks() {
  try {
    const r = await fetch(`/api/cloud/links${P()}`);
    if (!r.ok) return;
    cloudData = await r.json();
    renderCloudLinks();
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
        <span class="cl-meta">${escapeHtml(l.mode_name)} · ${escapeHtml(l.mode === 'relay' ? 'relay:' + (l.relay_id || l.id) : cloudUrl(l))}${l.latency_ms != null ? ' · ' + l.latency_ms + 'ms' : ''}${l.error ? '<br><span style="color:var(--amber)">' + escapeHtml(l.error) + '</span>' : ''}</span>
        <span class="cl-actions">
          <button class="mini" onclick="testCloudLink('${escapeAttr(l.id)}')">测试连接</button>
          <button class="mini" onclick="activateCloud('${escapeAttr(l.id)}')">${cloudData.active_id === l.id ? '✓ 当前连接' : '设为当前'}</button>
          ${l.mode === 'relay' ? `<button class="mini" onclick="showRelayCmd('${escapeAttr(l.id)}')">中继命令</button>` : ''}
          <button class="mini" onclick="deleteCloudLink('${escapeAttr(l.id)}')">删除</button>
        </span>
      </div>`;
    }).join('') || '<p class="cfg-tip">还没有配置云服务器连接。选择上方三种方式之一添加，后台自动探活与重连。</p>';
  }
  renderCloudIndicator();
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
  const body = {
    name: document.getElementById('clName')?.value,
    mode: document.getElementById('clMode')?.value || 'direct',
    host: document.getElementById('clHost')?.value,
    port: document.getElementById('clPort')?.value || '443',
    scheme: document.getElementById('clScheme')?.value || 'https',
    token: document.getElementById('clToken')?.value,
    auto_reconnect: document.getElementById('clAuto')?.checked !== false,
  };
  const r = await fetch(`/api/cloud/links${P()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json();
  if (r.ok) {
    document.getElementById('clToken').value = '';
    xToast(`✓ 云连接已保存并探测：${d.link.status === 'online' ? '在线' : '待连接（自动重连中）'}`);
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
  const l = (cloudData.links || []).find(x => x.id === id);
  if (!l) {
    localStorage.removeItem(CLOUD_BASE_KEY); localStorage.removeItem(CLOUD_PASS_KEY);
    xToast('已回到本机中控台'); connect();
  } else if (l.mode === 'relay') {
    xToast('反向中继由云端主动连入，本机保持当前入口；请点「中继命令」在云端运行代理');
  } else {
    localStorage.setItem(CLOUD_BASE_KEY, cloudUrl(l));
    localStorage.setItem(CLOUD_PASS_KEY, currentPassword() || '');
    xToast(`✓ 已切换到云服务器：${l.name}`);
    connect(); checkVersion();
  }
  loadCloudLinks();
}
async function deleteCloudLink(id) {
  if (!confirm('确认删除这条云服务器连接？')) return;
  await fetch(`/api/cloud/links/${encodeURIComponent(id)}${P()}`, { method: 'DELETE' });
  if (cloudData.active_id === id) { localStorage.removeItem(CLOUD_BASE_KEY); localStorage.removeItem(CLOUD_PASS_KEY); }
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
  switchSetPage(pg || 'appearance');
  loadExt().then(() => { loadAppearance(); renderDiag(); });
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
    await saveActiveModels(false);
    msg.textContent = r2.ok ? '✓ 已保存，设置立即生效' : '✓ 基础设置已保存';
    if (pwd) { password = pwd; sessionStorage.setItem('zk_password', pwd); connect(); }
    cfgCache = await (await fetch(`/api/config${P()}`)).json();
    renderSettings(); loadExt();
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
  const fallback = document.getElementById('cfgDshFallback')?.value ?? (modelHub.fallback_model || '');
  try {
    const r = await fetch(`/api/models/active${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active_model: active, fallback_model: fallback }) });
    if (r.ok) {
      modelHub = { ...modelHub, ...(await r.json()) };
      renderModelSelects();
      renderProviderCards();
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

/* ---------- 两套原生远控 ---------- */
async function loadRemoteNative() {
  try {
    const r = await fetch(`/api/remote/native${P()}`);
    if (!r.ok) return;
    remoteNative = await r.json();
  } catch (e) { return; }
  for (const v of ['crossdesk', 'rustdesk']) {
    const role = document.getElementById(v === 'crossdesk' ? 'cdRole' : 'rdRole');
    if (role) role.value = remoteNative.primary === v ? 'primary' : 'fallback';
    const cfg = remoteNative[v] || {};
    const put = (id, val) => { const el = document.getElementById(id); if (el && val !== undefined && val !== null) el.value = val; };
    if (v === 'crossdesk') { put('cdMcpPath', cfg.mcp_path || ''); put('cdUriTpl', cfg.uri_template || ''); }
    else { put('rdRelay', cfg.relay_server || ''); put('rdRelayPort', cfg.relay_port || 21115); put('rdPubKey', cfg.public_key || ''); put('rdUriTpl', cfg.uri_template || ''); }
    renderNativeList(v);
  }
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
           <input type="number" data-nf="port" value="${escapeAttr(dev.port || 9100)}" placeholder="端口 9100">`
        : `<input type="text" data-nf="relay_server" value="${escapeAttr(dev.relay_server || '')}" placeholder="专属中继（可选）">`}
      <button class="mini" onclick="saveNativeDevice('${vendor}','${escapeAttr(did)}',this)">保存</button>
      <button class="mini" onclick="copyText('${escapeAttr(dev.id || '')}')">复制 ID</button>
    </div>
    <div class="native-status cfg-hint"></div>
  </div>`).join('') || `<p class="cfg-tip">还没有 ${isCd ? 'CrossDesk MCP' : 'RustDesk'} 设备凭据，点右上角 ＋ 新增。</p>`;
}
async function saveNativeGlobal(vendor) {
  const payload = vendor === 'crossdesk'
    ? { mcp_path: document.getElementById('cdMcpPath')?.value || '', uri_template: document.getElementById('cdUriTpl')?.value || '' }
    : { relay_server: document.getElementById('rdRelay')?.value || '', relay_port: Number(document.getElementById('rdRelayPort')?.value || 21115),
        public_key: document.getElementById('rdPubKey')?.value || '', uri_template: document.getElementById('rdUriTpl')?.value || '' };
  try {
    const r = await fetch(`/api/remote/native/${vendor}${P()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (r.ok) { remoteNative = await r.json(); xToast('原生远控全局设置已保存'); }
  } catch (e) { xToast('保存失败：' + e); }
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
    if (!d.ok) { xToast(d.detail || '未配置原生凭据'); return; }
    copyText(d.uri);
    xToast('已复制原生连接地址，正在拉起客户端…');
    window.open(d.uri, '_blank');
  } catch (e) { xToast('拉起失败：' + e); }
}
