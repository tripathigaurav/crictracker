// CricTracker service worker — cache same-origin static assets only (never API calls).
// Bump CACHE_NAME when APP_VERSION changes in app.js.
const CACHE_NAME = 'cric-v2.2.0';
const PRECACHE = ['./', './index.html', './style.css', './manifest.json', './logo.png', './logo-192.png'];
const NETWORK_FIRST = ['app.js', 'config.deploy.js', 'style.css', 'index.html'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('cric-v') && k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  // Never intercept cross-origin API calls (Apps Script, Cloudflare Workers, etc.)
  if (reqUrl.origin !== self.location.origin) return;

  const networkFirst = NETWORK_FIRST.some(f => reqUrl.pathname.endsWith(f) || reqUrl.pathname.endsWith('/'));
  if (networkFirst) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response && response.status === 200 && response.type !== 'opaque') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => caches.match(event.request))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (!response || response.status !== 200 || response.type === 'opaque') return response;
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        return response;
      });
    })
  );
});
