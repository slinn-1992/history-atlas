// v2 (Dec 2026): Carto basemap replaced by Esri; bumping the name clears old
// caches that may hold Carto "API KEY REQUIRED" tiles.
const CACHE_NAME = 'history-atlas-v2';
// Relative paths so the cache also works when hosted in a sub-folder
// (e.g. GitHub Pages at /history-atlas/).
const STATIC_ASSETS = [
  './',
  './history-atlas.html',
  './data/external-loaders.js',
  './data/cesium-mode.js',
  './data/history-events.js',
  './data/gazetteer.js',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet-src.js',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/MarkerCluster.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/MarkerCluster.Default.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/leaflet.markercluster.js',
];

// Tile domains to cache with a network-first strategy
const TILE_ORIGINS = [
  'tile.openstreetmap.org',
  'server.arcgisonline.com',
  'firms.modaps.eosdis.nasa.gov',
  'gibs.earthdata.nasa.gov',
  'mesonet.agron.iastate.edu',
  'eonet.gsfc.nasa.gov',
  'earthquake.usgs.gov',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS)).catch(e => console.warn('[SW] install cache partial:', e))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Skip non-GET, chrome-extension, POST, etc.
  if (event.request.method !== 'GET') return;
  if (url.protocol === 'chrome-extension:') return;

  // Map tiles: cache-first (tiles rarely change)
  if (TILE_ORIGINS.some(o => url.hostname.includes(o))) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(resp => {
          if (resp && resp.status === 200) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(c => c.put(event.request, clone));
          }
          return resp;
        }).catch(() => cached || new Response('', { status: 503 }));
      })
    );
    return;
  }

  // Static assets: cache-first
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        const network = fetch(event.request).then(resp => {
          if (resp && resp.status === 200) {
            caches.open(CACHE_NAME).then(c => c.put(event.request, resp.clone()));
          }
          return resp;
        });
        return cached || network;
      })
    );
    return;
  }

  // All else: network with cache fallback
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
