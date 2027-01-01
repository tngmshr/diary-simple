const CACHE_PREFIX = 'mainichi-diary-simple-shell-';
const CACHE = `${CACHE_PREFIX}v6`;
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/backup-crypto.js',
  './js/backup-sync.js',
  './js/config.js',
  './js/core.js',
  './js/db.js',
  './js/photos.js',
  './js/speech.js',
  './js/views.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache =>
      cache.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' })))
    )
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE)
          .map(key => caches.delete(key))
      )
    )
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);

  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) {
    return;
  }

  const toolsPrefix = new URL('./tools/', scope).pathname;
  const backupApiPrefix = new URL('./backup-api', scope).pathname;
  if (
    url.pathname.startsWith(toolsPrefix) ||
    url.pathname === backupApiPrefix ||
    url.pathname.startsWith(`${backupApiPrefix}/`)
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      caches
        .match(new URL('./index.html', scope).href, { ignoreSearch: true })
        .then(cached => cached || fetch(request))
    );
    return;
  }

  if (ASSETS.some(asset => new URL(asset, scope).pathname === url.pathname)) {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then(cached => cached || fetch(request))
    );
  }
});
