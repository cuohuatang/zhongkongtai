/* 中控台前端：WebSocket 实时状态 + 设备操控 + 任务流。*/
let password = sessionStorage.getItem('zk_password') || '';
let ws = null;
let state = { devices: [], tasks: [] };

function setPassword() {
  const v = prompt('输入中控台访问口令：', password);
  if (v !== null) { password = v; sessionStorage.setItem('zk_password', v); connect(); }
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
    }
    render();
  };
}

const P = () => password ? `?password=${encodeURIComponent(password)}` : '';

async function power(id, action) {
  if (!confirm(`确认对 ${id} 执行「${action}」？`)) return;
  const r = await fetch(`/api/device/${id}/power/${action}${P()}`, { method: 'POST' });
  if (r.status === 401) { alert('口令错误'); return; }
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

function render() {
  const devs = state.devices;
  document.getElementById('sTotal').textContent = devs.length;
  document.getElementById('sOnline').textContent = devs.filter(d => d.agent === 'online').length;
  document.getElementById('sOff').textContent = devs.filter(d => d.agent === 'offline').length;
  document.getElementById('sBusy').textContent = devs.filter(d => d.agent === 'busy').length;
  document.getElementById('sTask').textContent = state.tasks.length;

  const grid = document.getElementById('deviceGrid');
  grid.innerHTML = devs.map(d => {
    const online = d.agent === 'online', busy = d.agent === 'busy';
    const cls = busy ? 'busy' : online ? 'online' : d.power === 'error' ? 'error' : 'offline';
    const bcls = busy ? 'b-busy' : online ? 'b-on' : 'b-off';
    const btxt = busy ? '忙碌' : online ? '在线' : '离线';
    const hb = d.last_heartbeat ? new Date(d.last_heartbeat).toLocaleTimeString() : '从未上报';
    return `<div class="dev ${cls}">
      <h3>${escapeHtml(d.name)} <span class="badge ${bcls}">${btxt}</span></h3>
      <div class="meta">
        <b>电源</b> ${d.power}　<b>角色</b> ${d.role}　<b>系统</b> ${d.os}<br>
        <b>心跳</b> ${hb}${d.task ? '　<b>任务</b> '+d.task : ''}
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
  }).join('') || '<p style="color:var(--fg3)">还没有设备，先把 config/devices.example.yaml 复制为 devices.yaml 并填写。</p>';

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

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

connect();
