// StudyMate service worker: works offline and shows reminders.
const CACHE = 'studymate-v5';
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/img/logo.webp', '/img/icon-192.png'])).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== 'studymate-files').map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method === 'GET' && /^(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net)$/.test(u.hostname)) {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { if (r.ok || r.type === 'opaque') { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); } return r; })));
    return;
  }
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/offline-file/') || u.pathname.startsWith('/api/') || u.pathname.startsWith('/mcp/')) return;
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && !r.redirected) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); } return r; })
    .catch(() => caches.match(e.request).then((r) => r || caches.match('/'))));
});
const NOTE_OPTS = (n) => ({
  body: n.body, icon: '/img/icon-192.png', badge: '/img/icon-192.png',
  tag: 'sm-' + n.title, renotify: true, requireInteraction: true, silent: false,
  vibrate: [600, 250, 600, 250, 600, 250, 1200],
  data: { title: n.title, body: n.body },
  actions: [{ action: 'snooze', title: '⏰ Snooze 10 min' }, { action: 'done', title: '✓ Done' }],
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
    for (const n of notes.slice(0, 4)) await self.registration.showNotification(n.title, NOTE_OPTS(n));
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) w.postMessage({ type: 'alarm', notes });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const stop = (async () => { try { const sub = await self.registration.pushManager.getSubscription(); if (e.action !== 'snooze') await fetch('/api/push/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: sub && sub.endpoint }) }); } catch (err) {} })();
  if (e.action === 'done') { e.waitUntil(stop); return; }
  if (e.action === 'snooze') {
    e.waitUntil((async () => {
      const sub = await self.registration.pushManager.getSubscription();
      const d = e.notification.data || {};
      await fetch('/api/push/snooze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: sub && sub.endpoint, title: '⏰ ' + String(d.title || 'Reminder').replace(/^⏰\s*/, ''), body: d.body || '', minutes: 10 }) }).catch(() => {});
    })());
    return;
  }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => { for (const w of ws) if ('focus' in w) return w.focus(); return self.clients.openWindow('/'); }));
});
