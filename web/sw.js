/* 极简 Service Worker：缓存外壳，弱网/离线也能打开界面（数据仍走实时接口）。
 * V0.1.7：静态资源改为 network-first，发版后刷新即拿到最新前端；断网时回退缓存。*/
const CACHE = 'zk-console-v019r4';
const SHELL = ['/', '/static/style.css?v=0.1.9-r4', '/static/app.js?v=0.1.9-r4', '/static/icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
  ).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // 接口/二维码不走缓存，保证实时状态准确
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  // 静态外壳：优先网络，拿到新版本立即更新缓存；离线才回退
  e.respondWith(
    fetch(e.request).then(resp => {
      if (resp && resp.ok) {
        const copy = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
      }
      return resp;
    }).catch(() => caches.match(e.request))
  );
});
