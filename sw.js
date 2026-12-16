// Service Worker der Baustellen-App: alle App-Dateien liegen im Zwischenspeicher, die App startet ohne Netz.
// Bei jeder Aenderung an einer App-Datei VERSION anheben - sonst bleibt die alte Fassung im Zwischenspeicher.
const VERSION = 'baustelle-1.1.0';
const DATEIEN = [
  './',
  'index.html',
  'app.js',
  'app.css',
  'manifest.webmanifest',
  'icon.svg',
  'icon-180.png',
  'icon-512.png'
];

self.addEventListener('install', (ereignis) => {
  ereignis.waitUntil(
    caches.open(VERSION)
      .then((speicher) => speicher.addAll(DATEIEN.map((d) => new Request(d, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (ereignis) => {
  ereignis.waitUntil(
    caches.keys()
      .then((namen) => Promise.all(namen
        .filter((n) => n.startsWith('baustelle-') && n !== VERSION)
        .map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (ereignis) => {
  const anfrage = ereignis.request;
  if (anfrage.method !== 'GET') return;
  const url = new URL(anfrage.url);
  if (url.origin !== self.location.origin) return;
  ereignis.respondWith(
    caches.match(anfrage, { ignoreSearch: true }).then((treffer) => {
      if (treffer) return treffer;
      return fetch(anfrage).catch(() => {
        if (anfrage.mode === 'navigate') return caches.match('index.html');
        return Response.error();
      });
    })
  );
});
