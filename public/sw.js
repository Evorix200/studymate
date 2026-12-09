// StudyMate service worker: works offline and shows reminders.
const CACHE = 'studymate-v2';
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/img/logo.webp', '/img/icon-192.png'])).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && !r.redirected) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); } return r; })
    .catch(() => caches.match(e.request).then((r) => r || caches.match('/'))));
});
self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let notes = [];
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await fetch('/api/push/pending', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: sub && sub.endpoint }) });
      notes = (await r.json()).notes || [];
    } catch (err) {}
    if (!notes.length) notes = [{ title: 'StudyMate', body: 'Open StudyMate to see what is coming up.' }];
    for (const n of notes.slice(0, 4)) await self.registration.showNotification(n.title, { body: n.body, icon: '/img/icon-192.png', badge: '/img/icon-192.png', tag: n.title });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => { for (const w of ws) if ('focus' in w) return w.focus(); return self.clients.openWindow('/'); }));
});
