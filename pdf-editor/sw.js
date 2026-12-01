/* 오프라인 캐시: precache.json 목록을 설치 시 모두 저장하고, 이후엔 캐시 우선으로 응답 */
const CACHE_PREFIX = 'pdf-editor-';
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const meta = await (await fetch('precache.json', { cache: 'no-store' })).json();
    self.__ver = meta.version;
    const cache = await caches.open(CACHE_PREFIX + meta.version);
    await cache.addAll(meta.files.map((f) => new Request(f, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const meta = await (await fetch('precache.json', { cache: 'no-store' }).catch(() => null))?.json?.().catch(() => null);
    const keep = meta ? CACHE_PREFIX + meta.version : null;
    for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX) && k !== keep) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const hit = await caches.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try { return await fetch(e.request); }
    catch (_) { return (await caches.match('./index.html')) || Response.error(); }
  })());
});
