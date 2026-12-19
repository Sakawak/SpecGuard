const CACHE_NAME = 'specguard-ai-v2.3-allinone';
const LOCAL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './manifest.json',
  './icon.svg',
  './templates/01_Cable_Schedule_Template.xlsx',
  './templates/02_Vendor_BOM_Template.xlsx',
  './templates/03_MCC_Load_List_Template.xlsx',
  './templates/04_Instrument_Index_Template.xlsx',
  './templates/05_PLC_DCS_IO_List_Template.xlsx'
];
const CDN_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(LOCAL_ASSETS);
      for (const url of CDN_ASSETS) { try { await cache.add(url); } catch (_) {} }
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const isLocal = url.origin === location.origin;
  const isPdfJs = url.href.includes('pdf.min.js') || url.href.includes('pdf.worker.min.js');
  if (!isLocal && !isPdfJs) return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
        }
        return resp;
      });
    })
  );
});
