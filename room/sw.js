/** Lets the room page open without internet. Papers and decisions are not kept here, but in the page's own store. */
const CACHE = 'sieve-room-page-1';
// Everything the page needs. The build adds the shared files in js/.
const FILES = ['./', 'index.html', 'page.css', 'page.js', 'session.js', 'post-box.js', 'crypto.js', 'store.js', 'js/highlighter.js', 'js/query-fields.js', 'icon.svg', 'icon.png', 'manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim()));
});
// The newest version when there is internet, and the last one when there is not. Calls to the room are left alone.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetch(event.request).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then((cache) => cache.put(event.request, copy)));
    }
    return response;
  }, () => caches.match(event.request, { ignoreSearch: true }).then((found) => found ?? Response.error())));
});
