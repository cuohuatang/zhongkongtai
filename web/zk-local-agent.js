/* 批注 5/6 增量：原生「Local agent」创建弹窗增加「选择设备 + 自动识别并勾选已安装 Agent」。
 * 只增不减：不改 DS-Bot 0.4.15 上游源码，不覆盖原生按钮，探测结果全部来自设备真实回传。 */
(() => {
  if (window.__ZK_LOCAL_AGENT__) return;
  window.__ZK_LOCAL_AGENT__ = true;

  const style = document.createElement('style');
  style.textContent = `
  .zk-la-box{margin:0 0 12px;padding:11px 12px;border-radius:10px;background:#fff;
    border:1px solid rgba(59,98,232,.28);color:#1e2c52;font-size:12px}
  .zk-la-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
  .zk-la-head>b{font-size:12.5px;color:#1e2c52}
  .zk-la-dev{flex:1;min-width:150px;padding:6px 8px;border:1px solid rgba(59,98,232,.28);
    border-radius:7px;background:#f7f9ff;color:#1e2c52;font:600 12px inherit;cursor:pointer}
  .zk-la-refresh{border:1px solid rgba(59,98,232,.28);background:#eef3ff;color:#3052c8;
    border-radius:7px;padding:5px 9px;font:600 11px inherit;cursor:pointer}
  .zk-la-refresh:hover{background:#3b62e8;color:#fff}
  .zk-la-agents{display:flex;flex-wrap:wrap;gap:6px}
  .zk-la-agent{display:inline-flex;align-items:center;gap:6px;padding:5px 9px;border-radius:7px;
    border:1px solid rgba(59,98,232,.2);background:#f7f9ff;color:#1e2c52;cursor:pointer;user-select:none}
  .zk-la-agent:has(input:checked){border-color:#3b62e8;background:#e8efff;font-weight:700}
  .zk-la-agent input{accent-color:#3b62e8;margin:0}
  .zk-la-msg{margin-top:7px;font-size:11px;color:#64759e;line-height:1.5}
  .zk-la-msg.warn{color:#c47b07}`;
  document.head.appendChild(style);

  const Q = () => {
    try {
      const p = window.parent;
      if (p && p.zkAuthToken) return '?token=' + encodeURIComponent(p.zkAuthToken);
      if (p && typeof p.P === 'function') return p.P();
    } catch (_) {}
    return '';
  };
  const api = (path, opt) => fetch(path + Q(), opt).then(r => r.json());
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const devices = () => {
    try {
      const list = (window.parent && window.parent.zkState && window.parent.zkState.devices) || [];
      return list.map(d => ({ id: d.id, name: d.name || d.id }));
    } catch (_) { return []; }
  };

  let deviceId = '__local__';
  let agents = [];
  let refreshing = false;

  function boxHTML() {
    const opts = [{ id: '__local__', name: '本机（中控台）' }, ...devices()]
      .map(d => `<option value="${esc(d.id)}"${d.id === deviceId ? ' selected' : ''}>${esc(d.name)}</option>`).join('');
    return `<div class="zk-la-box" data-zk-la>
      <div class="zk-la-head"><b>选择设备</b>
        <select class="zk-la-dev" aria-label="选择设备">${opts}</select>
        <button type="button" class="zk-la-refresh">重新探测</button></div>
      <div class="zk-la-agents"></div>
      <div class="zk-la-msg">正在识别该设备已安装的 Agent…</div>
    </div>`;
  }

  function renderAgents() {
    const box = document.querySelector('.zk-la-box');
    if (!box) return;
    const list = box.querySelector('.zk-la-agents');
    const msg = box.querySelector('.zk-la-msg');
    if (!agents.length) {
      list.innerHTML = '';
      msg.className = 'zk-la-msg warn';
      msg.textContent = box.dataset.reason || '该设备未检测到已安装的 Agent CLI';
      return;
    }
    list.innerHTML = agents.map((a, i) =>
      `<label class="zk-la-agent"><input type="checkbox" data-idx="${i}">${esc(a.name || a.route)}</label>`).join('');
    msg.className = 'zk-la-msg';
    msg.textContent = `已在「${box.querySelector('.zk-la-dev').selectedOptions[0]?.textContent || deviceId}」识别到 ${agents.length} 个 Agent，勾选后即可创建`;
  }

  async function probe(dev, refresh = false) {
    const box = document.querySelector('.zk-la-box');
    if (!box) return;
    box.querySelector('.zk-la-msg').className = 'zk-la-msg';
    box.querySelector('.zk-la-msg').textContent = '正在识别该设备已安装的 Agent…';
    box.querySelector('.zk-la-agents').innerHTML = '';
    try {
      const res = await api(`/api/devices/${encodeURIComponent(dev)}/cli-agents${refresh ? '&refresh=1' : ''}`);
      agents = Array.isArray(res.agents) ? res.agents : [];
      box.dataset.reason = res.message || '';
      renderAgents();
    } catch (e) {
      agents = [];
      box.dataset.reason = '探测失败：' + (e && e.message ? e.message : String(e));
      renderAgents();
    }
  }

  function syncNative(selected) {
    // 代理层按本次绑定返回 detected，切回 Local agent 让原生列表重新加载并选中
    const seg = document.querySelector('.bt-create-card .bt-seg');
    if (!seg) return;
    const modelBtn = seg.querySelector('button');
    const localBtn = seg.querySelectorAll('button')[1];
    if (!modelBtn || !localBtn) return;
    refreshing = true;
    modelBtn.click();
    setTimeout(() => {
      localBtn.click();
      setTimeout(() => {
        const picks = [...document.querySelectorAll('.bt-cli-pick')];
        const hit = picks.find(b => {
          const n = b.querySelector('.bt-cli-name')?.textContent?.trim() || '';
          return selected.some(a => a.name && n === a.name) || selected.length === 1;
        });
        if (hit) hit.click();
        refreshing = false;
      }, 260);
    }, 120);
  }

  async function onCheck() {
    const box = document.querySelector('.zk-la-box');
    if (!box || refreshing) return;
    const picked = [...box.querySelectorAll('.zk-la-agent input:checked')].map(i => agents[Number(i.dataset.idx)]).filter(Boolean);
    await api(`/api/devices/${encodeURIComponent(deviceId)}/cli-agents/bind`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routes: picked.map(a => a.route), agents: picked }),
    }).catch(() => {});
    if (picked.length) syncNative(picked);
  }

  function mount() {
    if (document.querySelector('.zk-la-box')) return;
    const card = document.querySelector('.bt-create-card');
    if (!card) return;
    const seg = card.querySelector('.bt-seg');
    const localBtn = seg && seg.querySelectorAll('button')[1];
    if (!localBtn || localBtn.getAttribute('aria-pressed') !== 'true') return;
    const section = localBtn.closest('.bt-create-section');
    if (!section || section.querySelector('.zk-la-box')) return;
    const cliField = section.querySelector('.bt-cli-list')?.closest('.bt-field');
    if (cliField) cliField.insertAdjacentHTML('beforebegin', boxHTML());
    else section.insertAdjacentHTML('beforeend', boxHTML());
    const box = section.querySelector('.zk-la-box');
    box.querySelector('.zk-la-dev').addEventListener('change', e => {
      deviceId = e.target.value;
      agents = [];
      probe(deviceId);
    });
    box.querySelector('.zk-la-refresh').addEventListener('click', () => probe(deviceId, true));
    box.querySelector('.zk-la-agents').addEventListener('change', onCheck);
    probe(deviceId);
  }

  const start = () => {
    const mo = new MutationObserver(() => { if (!refreshing) mount(); });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
    mount();
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
