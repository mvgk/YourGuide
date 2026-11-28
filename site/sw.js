// Service worker: viser push-notifikationer. Pushet er tomt; beskeden hentes fra appen.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let msg = { title: 'YourGuide', body: 'Der er nyt i appen.', url: '/' };
    try {
      const r = await fetch('/api/push/next', { credentials: 'same-origin' });
      if (r.ok) msg = await r.json();
    } catch { /* vis standardbesked */ }
    await self.registration.showNotification(msg.title, { body: msg.body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: msg.url || '/' } });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if ('focus' in w) { await w.navigate(url); return w.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
