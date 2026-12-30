// Adds the two headers that let the page use several CPU cores (GitHub Pages can't set them), and keeps the page
// working offline. Its narrower scope takes this folder over from the game's service worker one level up.
const CACHE = 'voicekb-app-1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    let res;
    try {
      res = await fetch(r, { cache: 'no-cache' });
      if (res.ok) e.waitUntil(cache.put(r, res.clone()));
    } catch (err) {
      res = await cache.match(r, { ignoreSearch: true });
      if (!res) throw err;
    }
    const h = new Headers(res.headers);
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Embedder-Policy', 'require-corp');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  })());
});
