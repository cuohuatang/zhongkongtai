/* cht-Xui-mcp V0.0.12：仅挂载官方 Agentation v3.1.2 网页批注工具栏（零自造批注 UI）
 * 官方组件见 /static/zk-agentation.js；endpoint 走章鱼同源代理 /xui-api → 4747。
 * 支持主页面（左栏/主区）与同源 DS-Bot iframe（右栏）点选批注。
 */
(function () {
  'use strict';
  if (window.__ZK_XUI_MOUNTED__) return;
  window.__ZK_XUI_MOUNTED__ = true;
  var lib = window.__ZK_AGENTATION__;
  if (!lib || !lib.Agentation) {
    console.error('[zk-xui] 官方 Agentation 组件未加载');
    return;
  }
  var endpoint = window.ZK_XUI_ENDPOINT ||
    new URLSearchParams(location.search).get('xui_endpoint') ||
    location.origin + '/xui-api';
  var host = document.createElement('div');
  host.id = 'zkAgentationRoot';
  document.body.appendChild(host);
  lib.createRoot(host).render(
    lib.React.createElement(lib.Agentation, { endpoint: endpoint })
  );
})();
