/* AnatoScan — service worker. Troque a versão a cada publicação. */
const VERSAO = 'anatoscan-v1.1.0';
const CASCA = ['./', 'index.html', 'app.js', 'medidas.js', 'manifest.webmanifest', 'icones/icone.svg', 'icones/icone-192.png', 'icones/icone-512.png'];

self.addEventListener('install', e => {
  // cache: 'reload' ignora as cópias guardadas pelo navegador (o GitHub Pages manda guardar por 10 min)
  e.waitUntil(caches.open(VERSAO)
    .then(c => c.addAll(CASCA.map(u => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSAO).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Detector (arquivos grandes que não mudam): cache primeiro; troca de versão limpa o cache.
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.open(VERSAO).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  // App: sempre confere com o servidor (no-cache); sem internet, usa o cache.
  e.respondWith(fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' }).then(r => {
    if (r.ok) { const cp = r.clone(); caches.open(VERSAO).then(c => c.put(e.request, cp)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(h => h || caches.match('index.html'))));
});
