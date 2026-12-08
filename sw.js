/* The Second Burning: service worker. Cache-first app shell + data, versioned by build.py.
   It only answers for its own scope: the site root may hold other apps, which it leaves alone. */
const VERSION = '4bffb8d5bdf8';
const CACHE = 'tsb-' + VERSION;
const FILES = ["./", "app.js", "art/adeptus-custodes-shield-captain-art.jpg", "art/adeptus-custodes-terminator-art.jpg", "art/blood-angels-battle-art.jpg", "art/blood-angels-codex-cover-art.jpg", "art/burning-of-prospero-neil-roberts.jpg", "art/magnus-the-red-thousand-sons.jpg", "art/prospero-tizca-silver-spires.jpg", "art/rubric-marine-art.jpg", "art/thousand-sons-sorcerer-on-disc.jpg", "art/thousand-sons-vs-space-marines-battle.jpg", "art/thousand-sons-xv-legion-pyramids.jpg", "art/tizca-in-flames-jen-page.jpg", "art/tzeentch-daemons-warp-art.jpg", "art/warp-pillars-of-creation-hubble.jpg", "content.json", "css/app.css", "data/AC.json", "data/AoI.json", "data/BA.json", "data/CD.json", "data/CSM.json", "data/QI.json", "data/QT.json", "data/TS.json", "data/index.json", "data/overrides.json", "fonts/Barlow-400.woff2", "fonts/Barlow-500.woff2", "fonts/Barlow-600.woff2", "fonts/BarlowCondensed-500.woff2", "fonts/BarlowCondensed-600.woff2", "fonts/BarlowCondensed-700.woff2", "icons/icon-192.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "icons/icon.svg", "index.html", "manifest.json"];
const SCOPE = self.registration.scope;                       // e.g. https://host/ (always ends with /)
const PRECACHE = new Set(FILES.map((f) => new URL(f, SCOPE).href));
const RUNTIME = /^(?:data|art)\//;                            // later additions here are cached when fetched

self.addEventListener('install', (e) => {
  // bypass the HTTP cache so a new version never precaches stale files
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  // no skipWaiting here: the page offers "New version — reload" and sends 'skip'
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('tsb-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('message', (e) => { if (e.data === 'skip') self.skipWaiting(); });
/** Path of a URL relative to the scope, or null when it is outside it. */
function inScope(url) {
  const href = url.origin + url.pathname;
  return href.startsWith(SCOPE) ? href.slice(SCOPE.length) : null;
}
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const rel = inScope(url);
  if (rel === null) return;                                 // other origins and other apps on this origin
  if (req.mode === 'navigate') {
    // only the app's own page: a navigation to another file in scope (e.g. a PDF) goes to the network
    if (rel !== '' && rel !== 'index.html') return;
    e.respondWith(caches.match('./', { cacheName: CACHE }).then((r) => r || caches.match('index.html', { cacheName: CACHE })).then((r) => r || fetch(req)));
    return;
  }
  const known = PRECACHE.has(url.origin + url.pathname);
  if (!known && !RUNTIME.test(rel)) return;
  e.respondWith(caches.match(req, { ignoreSearch: true, cacheName: CACHE }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return res;
  })));
});
