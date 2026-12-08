// Offline cache for the app shell. API calls (cross-origin) are never cached.
// The barcode decoder in vendor/ (~1 MB) is not pre-cached; it is cached on first use.
// Bump CACHE when any shell file changes so installed copies pick up the update.
const CACHE = 'food-log-v15';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/ai.js', 'js/db.js', 'js/nutrients.js', 'js/stats.js', 'js/pricing.js', 'js/voice.js', 'js/products.js', 'js/scan.js', 'js/cloud.js', 'js/config.js', 'js/recipes.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Network-first for same-origin GETs (so updates arrive when online), cache as fallback offline.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))),
  );
});
