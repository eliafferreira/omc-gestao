// Guarda a app no telemóvel para abrir mesmo sem rede (ex.: numa feira).
// Os dados em si ficam na cache offline do Firestore.
// Ao publicar uma versão nova da app, aumenta o número abaixo.
const CACHE = 'omc-v7';
const SHELL = ['./', './index.html', './app.js', './firebase-config.js', './logo.png', './icon-192.png', './icon-512.png', './manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const put = (req, res) => { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return res; };
self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) {
    // Ficheiros da app: tenta a rede primeiro (para apanhar atualizações), cache se falhar.
    e.respondWith(fetch(req, { cache: 'no-cache' }).then(r => put(req, r)).catch(() => caches.match(req).then(r => r || caches.match('./index.html'))));
  } else if ((u.hostname === 'www.gstatic.com' && u.pathname.startsWith('/firebasejs/')) || (u.hostname === 'cdnjs.cloudflare.com' && u.pathname.includes('/jspdf/')) || u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') {
    // SDK do Firebase, biblioteca de PDF (versões fixas) e tipos de letra: cache primeiro.
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => put(req, res))));
  }
});
