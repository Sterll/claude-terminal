/**
 * Keeps a copy of the page for when the network is slow or away, and shows
 * the notifications the computer sends (js/push.js).
 */
const CACHE = 'ct-phone-1';
const SLOW_MS = 3000;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['/', '/app.css', '/js/main.js', '/vendor/markdown.js', '/icon-192.png'])));
  self.skipWaiting();
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names.filter(name => name !== CACHE).map(name => caches.delete(name)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event, url = new URL(request.url);
  // Files of the page only: what the server answers is never kept.
  if (request.method !== 'GET' || url.origin !== location.origin || !(url.pathname === '/' || /\.(js|css|png|json|html)$/.test(url.pathname))) return;
  const fresh = fetch(request).then(async response => { if (response.ok) await (await caches.open(CACHE)).put(request, response.clone()); return response; });
  const kept = () => caches.match(request, { ignoreSearch: true });
  event.respondWith(Promise.race([fresh, new Promise(resolve => setTimeout(resolve, SLOW_MS))])
    .then(async response => response || await kept() || fresh)
    .catch(async err => { const copy = await kept(); if (copy) return copy; throw err; }));
  event.waitUntil(fresh.catch(() => {}));
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data.json(); } catch { /* shown all the same: a browser that sees nothing shown stops delivering */ }
  event.waitUntil(self.registration.showNotification(data.title || 'Claude Terminal', {
    body: data.body || '', tag: data.tabId || 'claude-terminal', renotify: true, icon: '/icon-192.png', badge: '/icon-192.png', data: { tabId: data.tabId || null },
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const { tabId } = event.notification.data || {};
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async pages => {
    const page = pages[0];
    if (!page) return self.clients.openWindow(tabId ? `/#/chat/${encodeURIComponent(tabId)}` : '/');
    await page.focus();
    if (tabId) page.postMessage({ open: tabId });
    return undefined;
  }));
});
