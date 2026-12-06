// Pocket GB service worker.
// 1) Offline cache for the app.  2) Adds cross-origin isolation headers, which the
//    GBA engine (mGBA, multithreaded WebAssembly) needs and GitHub Pages can't send.
// Bump VERSION to push an update.
const VERSION = 'pocketgb-v2';
const SHELL = ['./', './index.html', './gb.js', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png',
  './mgba/mgba.wrapper.js', './mgba/mgba.js', './mgba/mgba.wasm', './mgba/mgba.data'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque' || res.type === 'opaqueredirect') return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // network first (so updates arrive), cache when offline
  e.respondWith(fetch(req).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
    return isolate(res);
  }).catch(() => caches.match(req, { ignoreSearch: true })
    .then(r => r || (req.mode === 'navigate' ? caches.match('./index.html') : undefined))
    .then(r => r ? isolate(r) : Response.error())));
});
