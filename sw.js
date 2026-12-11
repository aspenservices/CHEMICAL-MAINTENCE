/* ═══════════════════════════════════════════════════════════════════
   Aspen Spas — Chemical Maintenance Dashboard · Service Worker
   ═══════════════════════════════════════════════════════════════════
   Deploy alongside index.html (same folder, same commit — like
   TECH-TICKETS). Bump CACHE_VERSION on every release to trigger the
   in-app "Nueva versión / New version" banner on all devices.

   Strategy:
   - App shell (index.html): network-first with cache fallback — updates
     arrive normally, and the PWA still opens with no signal.
   - Static CDN assets (Firebase SDK, Leaflet, fonts), map tiles and
     Storage photos: network-first, cached on success in a SEPARATE,
     size-capped cache.
   - Firebase data traffic (RTDB websockets, Firestore, Auth) is never
     intercepted.

   v1.9.0 — three fixes:
   1. Every Aspen app is served from aspenservices.github.io, so they all
      share ONE Cache Storage. `activate` used to delete every cache that
      was not this app's — including TECH-TICKETS' offline shell, on each
      Chemical release. It now only removes caches it created ("cm-…").
   2. The host filter was a suffix match on googleapis.com / gstatic.com,
      which also matched firestore.googleapis.com: every Firestore
      long-poll response was being copied into the cache. Hosts are now an
      explicit list.
   3. The runtime cache had no limit (every tile and photo ever seen). It
      is capped, oldest entries first out.

   v1.9.2 — the saved app also opens when the server ANSWERS with an error
   page (HTTP 404 while the repository is being replaced, 5xx during a
   GitHub Pages outage). Until now only a dead connection fell back to the
   saved copy; an error page from the server was shown as-is.

   v1.9.8 — nothing changed in this file but the version. The fix for the
   "New version" banner that never showed is in index.html (the page looked
   for the new worker only after it had already finished installing).

   v1.9.9 — version only. The change is in index.html (Schedule A/B tab).
   v1.10.0 — version only (index.html: this week / today, day limit,
   collapsible sidebar, two-line rows).
   v1.11.0 — version only (index.html: thinner top band, Schedule filters
   by zone and technician).
   v1.12.0 — version only (index.html: Schedule clean rows and full screen).
   v1.13.0 — version only (index.html: shared storage keeps 60 days of visits; full history stays in IndexedDB).
   v1.14.0 — version only (index.html: the visit text carries a link to that visit's report; the portal shows one visit and a PDF).
   ═══════════════════════════════════════════════════════════════════ */
const CACHE_VERSION = 'cm-v1.14.0';
const RUNTIME_CACHE = 'cm-runtime-v1';
const RUNTIME_MAX = 400;                 // entries (tiles + photos + CDN files)
const OWN_PREFIX = 'cm-';
const APP_SHELL = ['./', './index.html'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_VERSION)
      .then(c => c.addAll(APP_SHELL))
      .catch(() => {/* offline install — shell gets cached on first fetch */})
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(k => k.indexOf(OWN_PREFIX) === 0 && k !== CACHE_VERSION && k !== RUNTIME_CACHE)
          .map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// The in-app update banner posts this when the user taps "Actualizar"
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

// Hosts whose GET responses are safe (and useful) to keep for offline use.
// Exact names only — never a whole provider domain.
const RUNTIME_HOSTS = [
  'www.gstatic.com',                 // Firebase SDK
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'unpkg.com',                       // Leaflet
  'cdnjs.cloudflare.com',            // xlsx (loaded on demand)
  'tile.openstreetmap.org',          // map tiles (default)
  'firebasestorage.googleapis.com'   // visit photos
];
function isRuntimeHost(hostname) {
  if (RUNTIME_HOSTS.indexOf(hostname) !== -1) return true;
  return /(^|\.)basemaps\.cartocdn\.com$/.test(hostname);   // map tiles (only with a CARTO key)
}

let _puts = 0;
function trimRuntime() {
  return caches.open(RUNTIME_CACHE).then(c => c.keys().then(keys => {
    if (keys.length <= RUNTIME_MAX) return;
    return Promise.all(keys.slice(0, keys.length - RUNTIME_MAX).map(k => c.delete(k)));
  })).catch(() => {});
}

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return; // never touch auth/DB writes

  const url = new URL(e.request.url);

  // Same-origin → app shell: network-first, cache fallback
  if (url.origin === location.origin) {
    e.respondWith(
      fetch(e.request)
        .then(r => {
          // Only a good answer is worth keeping: a 404/500 stored here would
          // later be served as "the app" when the phone is offline.
          if (r && r.ok) {
            const cp = r.clone();
            caches.open(CACHE_VERSION).then(c => c.put(e.request, cp)).catch(() => {});
            return r;
          }
          // v1.9.2 — the server answered the PAGE with an error (404, 5xx):
          // open the saved app instead. A redirect (status 0) and any file
          // that is not the page go through as they came.
          if (r && r.status >= 400 && e.request.mode === 'navigate') {
            return caches.match(e.request)
              .then(m => m || caches.match('./index.html'))
              .then(m => m || r);
          }
          return r;
        })
        .catch(() =>
          caches.match(e.request).then(m => {
            if (m) return m;
            // The shell stands in for a PAGE that could not load — not for
            // any other file.
            if (e.request.mode === 'navigate') return caches.match('./index.html');
            return Response.error();
          })
        )
    );
    return;
  }

  // Cross-origin CDN / fonts / map tiles / Storage photos: network-first,
  // cache on success, serve the stored copy offline.
  if (isRuntimeHost(url.hostname)) {
    e.respondWith(
      fetch(e.request)
        .then(r => {
          if (r && (r.ok || r.type === 'opaque')) {
            const cp = r.clone();
            caches.open(RUNTIME_CACHE)
              .then(c => c.put(e.request, cp))
              .then(() => { if (++_puts % 25 === 0) return trimRuntime(); })
              .catch(() => {});
          }
          return r;
        })
        .catch(() => caches.match(e.request).then(m => m || Response.error()))
    );
  }
  // Anything else (firestore.googleapis.com, firebaseio websockets,
  // identitytoolkit, securetoken…) passes through untouched.
});
