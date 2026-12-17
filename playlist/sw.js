'use strict';
importScripts('./offline-db.js');
const SHELL = 'playlist-shell-v1';
const FILES = ['./', './index.html', './app.js', './model.js', './metadata.js', './program.js', './offline.js', './offline-db.js', './playlist.css', './manifest.webmanifest', './icon.svg'];
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(SHELL);
  await cache.addAll(FILES.map(file => new Request(new URL(file, self.registration.scope), { cache: 'reload' })));
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
async function localMedia(request, id, download) {
  const DB = self.PlaylistOfflineDB, item = await DB.get(id);
  if (!item?.complete) return new Response('保存済みデータが見つかりません。', { status: 404 });
  let range; try { range = DB.range(request.headers.get('range'), item.size); }
  catch { return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */'+item.size } }); }
  const headers = { 'Content-Type': item.mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(range.end - range.start + 1), 'Cache-Control': 'no-store' };
  if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${item.size}`;
  if (download) headers['Content-Disposition'] = 'attachment; filename="playlist.'+(item.kind === 'audio' ? 'm4a' : 'mp4')+'"';
  if (request.method === 'HEAD') return new Response(null, { status: range.partial ? 206 : 200, headers });
  let position = range.start, cancelled = false;
  const body = new ReadableStream({
    async pull(controller) {
      if (cancelled) return;
      if (position > range.end) { controller.close(); return; }
      try {
        const index = Math.floor(position / DB.CHUNK_BYTES), entry = await DB.getChunk(id,index);
        if (!entry) throw new Error('保存データが不足しています。');
        const offset = position - index * DB.CHUNK_BYTES;
        const length = Math.min(entry.blob.size - offset, range.end - position + 1);
        if (length <= 0) throw new Error('Invalid chunk');
        const bytes = new Uint8Array(await entry.blob.slice(offset,offset+length).arrayBuffer());
        if (cancelled) return;
        position += bytes.length; controller.enqueue(bytes);
      } catch (error) { if (!cancelled) controller.error(error); }
    },
    cancel() { cancelled = true; }
  });
  return new Response(body, { status: range.partial ? 206 : 200, headers });
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url), base = new URL(self.registration.scope);
  if (url.origin !== base.origin || !['GET','HEAD'].includes(event.request.method)) return;
  if (!url.pathname.startsWith(base.pathname)) return;
  const relative = url.pathname.slice(base.pathname.length);
  const media = relative.match(/^offline-media\/([A-Za-z0-9_-]{1,100})\.(?:m4a|mp4)$/);
  if (media) { event.respondWith(localMedia(event.request,media[1],url.searchParams.has('download')).catch(() => new Response('端末の保存データを読み込めません。',{status:500}))); return; }
  const shell = FILES.map(file => new URL(file,base).pathname);
  if (url.pathname.startsWith(base.pathname) && shell.includes(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL), cached = await cache.match(url.pathname, { ignoreSearch: true });
      return cached || fetch(event.request);
    })());
  }
});
