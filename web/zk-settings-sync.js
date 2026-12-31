/* 双链同步（右栏 iframe 侧）：接收后台设置中心下发的实时配置快照，
 * 让「章鱼小店」Agent 与后台设置始终对齐。零改 DS-Bot 上游源码、不增可见 UI。 */
(() => {
  if (window.__ZK_SETTINGS_SYNC__) return;
  window.__ZK_SETTINGS_SYNC__ = true;

  window.__zkConsoleSettings = window.__zkConsoleSettings || { devices: [], engine_presets: {} };

  function apply(data) {
    if (!data || typeof data !== 'object') return;
    const devices = Array.isArray(data.devices) ? data.devices : [];
    window.__zkConsoleSettings = {
      ts: data.ts || Date.now(),
      devices,
      engine_presets: data.engine_presets || {},
      settings: data.settings || {},
    };
    try {
      window.dispatchEvent(new CustomEvent('zk-settings-changed', { detail: window.__zkConsoleSettings }));
    } catch (_) {}
    try {
      window.parent.postMessage({
        type: 'zk-settings-sync-ack',
        ts: window.__zkConsoleSettings.ts,
        devices: devices.length,
      }, '*');
    } catch (_) {}
  }

  window.addEventListener('message', (ev) => {
    if (!ev || !ev.data || typeof ev.data !== 'object') return;
    if (ev.data.type === 'zk-settings-sync') apply(ev.data);
  });

  // iframe 首次加载时主动向主页面请求一次当前快照，避免刷新后短暂错位
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'zk-settings-sync-request' }, '*');
    }
  } catch (_) {}
})();
