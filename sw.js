const prefix = 'listening:' + self.registration.scope;
const version = prefix + ':7';
const files = ['./','./index.html','./app.js','./ielts-zh.js','./storage.js','./styles.css','./manifest.webmanifest','./library.json','./icons/180.png','./icons/192.png','./icons/512.png'];
self.addEventListener('install', event => event.waitUntil(
  caches.open(version).then(cache => cache.addAll(files))
));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith(prefix + ':') && key !== version) await caches.delete(key);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.registration.scope)) return;
  event.respondWith((async () => {
    const cache = await caches.open(version);
    return await cache.match(event.request, {ignoreSearch:true}) || fetch(event.request);
  })());
});
