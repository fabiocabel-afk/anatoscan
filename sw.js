/* AnatoScan — service worker. Troque a versão a cada publicação.
   A versão nova fica ESPERANDO até o usuário tocar em "Atualizar agora" (nunca interrompe o app). */
const VERSAO = 'anatoscan-v1.1.1';
const DETECTOR = 'anatoscan-detector-v1'; // arquivos do detector: não são apagados nas atualizações do app
const CASCA = ['./', 'index.html', 'app.js', 'medidas.js', 'manifest.webmanifest', 'icones/icone.svg', 'icones/icone-192.png', 'icones/icone-512.png'];

self.addEventListener('install', e => {
  // cache: 'reload' ignora as cópias guardadas pelo navegador (o GitHub Pages manda guardar por 10 min)
  e.waitUntil(caches.open(VERSAO).then(c => c.addAll(CASCA.map(u => new Request(u, { cache: 'reload' })))));
});
self.addEventListener('message', e => {
  if (e.data && e.data.tipo === 'atualizar') self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('anatoscan-v') && k !== VERSAO).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.open(DETECTOR).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  // App: sempre a versão instalada (cache); a nova só entra quando o usuário mandar atualizar.
  e.respondWith(caches.open(VERSAO).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const r = await fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' });
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch (err) {
      return (await c.match('index.html')) || Response.error();
    }
  }));
});
