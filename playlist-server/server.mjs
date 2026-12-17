import http from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import vm from 'node:vm';
import path from 'node:path';
import { renderProgram, fingerprint, exists, writeJSON, run } from './render.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const context = vm.createContext({ window: {}, crypto: { randomUUID }, URL, URLSearchParams });
vm.runInContext(await readFile(path.join(root, 'playlist/model.js'), 'utf8'), context);
const M = context.window.PlaylistModel;
const equal = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());

export function validatePlaylist(value) {
  if (!value || !Array.isArray(value.clips) || !value.clips.length || value.clips.length > 100) throw new Error('動画を1〜100本登録してください。');
  const list = M.validateLibrary({ format: 'youtube-segment-playlists', version: 1, selectedId: value.id, playlists: [value], cursor: null }).playlists[0];
  if (list.clips.some(c => c.start > 21600 || (c.end !== null && c.end > 21600))) throw new Error('各動画の指定時刻は6時間以内にしてください。');
  return JSON.parse(JSON.stringify({ id: list.id, name: list.name, loop: list.loop, clips: list.clips }));
}
export function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) throw new Error('Invalid range');
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) throw new Error('Invalid range');
  return { start, end };
}
export function issueTicket(id, secret, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ id, expires: now + 7 * 86400000 })).toString('base64url');
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}
export function validTicket(ticket, id, secret, now = Date.now()) {
  try {
    const [payload, signature, extra] = String(ticket).split('.');
    if (extra || !equal(signature, createHmac('sha256', secret).update(payload).digest('base64url'))) return false;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.id === id && Number.isFinite(data.expires) && data.expires > now;
  } catch { return false; }
}

export async function createApplication(config) {
  await mkdir(path.join(config.dataDir, 'jobs'), { recursive: true });
  let secret = config.token;
  if (!secret) {
    try { secret = (await readFile(path.join(config.dataDir, 'access-key.txt'), 'utf8')).trim(); } catch {}
    if (!secret) { secret = randomBytes(24).toString('base64url'); await import('node:fs/promises').then(fs => fs.writeFile(path.join(config.dataDir, 'access-key.txt'), secret, { mode: 0o600 })); }
  }
  if (secret.length < 20) throw new Error('接続キーは20文字以上にしてください。');
  const jobs = new Map(), controllers = new Map();
  let working = false, stopped = false;
  const jobDir = id => path.join(config.dataDir, 'jobs', id);
  for (const id of await readdir(path.join(config.dataDir, 'jobs'))) {
    if (!/^[a-f0-9]{32}$/.test(id)) continue;
    try {
      const job = JSON.parse(await readFile(path.join(jobDir(id), 'job.json'), 'utf8'));
      if (job.status === 'ready' && (!await exists(path.join(jobDir(id), 'program.mp4')) || !await exists(path.join(jobDir(id), 'program.m4a')))) job.status = 'error';
      if (['queued', 'processing'].includes(job.status)) { job.status = 'error'; job.error = 'サーバーが再起動しました。「再生データを作成」から再実行してください。'; }
      jobs.set(id, job);
    } catch {}
  }
  async function work() {
    if (working || stopped) return;
    working = true;
    try {
      for (const job of jobs.values()) {
        if (job.status !== 'queued' || stopped) continue;
        const controller = new AbortController(); controllers.set(job.id, controller);
        job.status = 'processing'; job.phase = 'starting'; job.error = null;
        await writeJSON(path.join(jobDir(job.id), 'job.json'), job);
        try {
          job.program = await (config.render || renderProgram)(job.playlist, jobDir(job.id), config, controller.signal, update => Object.assign(job, update));
          job.status = 'ready'; job.progress = 100; job.phase = 'ready';
        } catch (error) {
          job.status = controller.signal.aborted ? 'cancelled' : 'error'; job.error = error.message;
        } finally {
          controllers.delete(job.id);
          await writeJSON(path.join(jobDir(job.id), 'job.json'), job);
        }
      }
    } finally { working = false; }
  }
  const publicJob = job => ({ id: job.id, status: job.status, phase: job.phase, progress: job.progress || 0,
    current: job.current || 0, total: job.playlist.clips.length, title: job.title || '', error: job.error || null,
    program: job.status === 'ready' ? { ...job.program,
      videoUrl: `/media/${job.id}/program.mp4?ticket=${issueTicket(job.id, secret)}`,
      audioUrl: `/media/${job.id}/program.m4a?ticket=${issueTicket(job.id, secret)}` } : null });
  const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  async function body(req) {
    let text = '';
    for await (const chunk of req) { text += chunk; if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('JSONは1MB以下にしてください。'); }
    try { return JSON.parse(text); } catch { throw new Error('有効なJSONを送信してください。'); }
  }
  const allowedOrigins = new Set((config.origins || '').split(',').filter(Boolean));
  const attempts = new Map();
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    const origin = req.headers.origin;
    if (origin) {
      let same = false; try { same = new URL(origin).host === req.headers.host; } catch {}
      if (!same && !allowedOrigins.has(origin)) return json(res, 403, { error: 'このページからの接続は許可されていません。サーバーのCORS_ORIGINSを確認してください。' });
      res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,Range');
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    let url; try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: 'Invalid URL' }); }
    try {
      if (url.pathname.startsWith('/api/')) {
        const authorization = req.headers.authorization || '';
        if (!equal(authorization, 'Bearer ' + secret)) {
          const ip = req.socket.remoteAddress, now = Date.now();
          let attempt = attempts.get(ip); if (!attempt || now - attempt.time > 60000) { attempt = { time: now, count: 0 }; attempts.set(ip, attempt); }
          if (++attempt.count > 20) return json(res, 429, { error: 'しばらく待ってから接続してください。' });
          return json(res, 401, { error: '接続キーを確認してください。' });
        }
        if (url.pathname === '/api/health' && req.method === 'GET') {
          const tools = await Promise.all([config.ytdlp, config.ffmpeg, config.ffprobe].map(async command => {
            try { await run(command, [command === config.ytdlp ? '--version' : '-version'], { timeout: 15000 }); return true; } catch { return false; }
          }));
          return json(res, 200, { service: 'playlist-render-server', version: 1, ready: tools.every(Boolean), tools: { ytdlp: tools[0], ffmpeg: tools[1], ffprobe: tools[2] } });
        }
        if (url.pathname === '/api/library') {
          if (req.method === 'GET') {
            let library; try { library = M.validateLibrary(JSON.parse(await readFile(path.join(config.dataDir, 'library.json'), 'utf8'))); } catch { library = M.newLibrary(); }
            return json(res, 200, library);
          }
          if (req.method === 'PUT') { const library = M.validateLibrary(await body(req)); await writeJSON(path.join(config.dataDir, 'library.json'), library); return json(res, 200, { saved: true }); }
        }
        if (url.pathname === '/api/jobs' && req.method === 'POST') {
          const playlist = validatePlaylist((await body(req)).playlist);
          const id = fingerprint({ version: 1, playlist });
          let job = jobs.get(id);
          if (!job || ['error', 'cancelled'].includes(job.status)) {
            if ([...jobs.values()].filter(j => ['processing', 'queued'].includes(j.status)).length >= 4) return json(res, 429, { error: '準備中のリストが多いため、完了してから再試行してください。' });
            job = { id, status: 'queued', phase: 'queued', progress: 0, playlist, createdAt: new Date().toISOString() };
            jobs.set(id, job); await writeJSON(path.join(jobDir(id), 'job.json'), job);
            setImmediate(() => work().catch(error => console.error(error.message)));
          }
          return json(res, 200, publicJob(job));
        }
        const match = url.pathname.match(/^\/api\/jobs\/([a-f0-9]{32})(\/cancel)?$/);
        if (match && jobs.has(match[1])) {
          const job = jobs.get(match[1]);
          if (match[2] && req.method === 'POST') {
            if (job.status === 'queued') { job.status = 'cancelled'; await writeJSON(path.join(jobDir(job.id), 'job.json'), job); }
            else controllers.get(job.id)?.abort();
            return json(res, 200, publicJob(job));
          }
          if (!match[2] && req.method === 'GET') return json(res, 200, publicJob(job));
        }
        return json(res, 404, { error: 'データが見つかりません。' });
      }
      const media = url.pathname.match(/^\/media\/([a-f0-9]{32})\/(program\.(?:mp4|m4a))$/);
      if (media && ['GET', 'HEAD'].includes(req.method)) {
        if (!validTicket(url.searchParams.get('ticket'), media[1], secret)) return json(res, 401, { error: '再生URLの期限が切れました。サーバーに再接続してください。' });
        if (jobs.get(media[1])?.status !== 'ready') return json(res, 404, { error: '再生データは準備中です。' });
        const file = path.join(jobDir(media[1]), media[2]), info = await stat(file);
        let range; try { range = parseRange(req.headers.range, info.size); } catch { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end(); }
        const start = range?.start ?? 0, end = range?.end ?? info.size - 1;
        const headers = { 'Content-Type': media[2].endsWith('mp4') ? 'video/mp4' : 'audio/mp4', 'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1, 'Cache-Control': 'private,max-age=3600' };
        if (url.searchParams.has('download')) headers['Content-Disposition'] = 'attachment; filename="playlist.'+(media[2].endsWith('mp4') ? 'mp4' : 'm4a')+'"';
        if (range) headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
        res.writeHead(range ? 206 : 200, headers);
        if (req.method === 'HEAD') return res.end();
        const stream = createReadStream(file, { start, end });
        res.on('close', () => stream.destroy()); stream.on('error', () => res.destroy()); stream.pipe(res); return;
      }
      if (url.pathname === '/') { res.writeHead(302, { Location: '/playlist/' }); return res.end(); }
      const file = url.pathname === '/playlist/' ? 'index.html' : url.pathname.replace('/playlist/', '');
      if (req.method !== 'GET' || !url.pathname.startsWith('/playlist/') || !['index.html', 'app.js', 'model.js', 'metadata.js', 'program.js', 'playlist.css', 'offline-db.js', 'offline.js', 'sw.js', 'manifest.webmanifest', 'icon.svg'].includes(file)) return json(res, 404, { error: 'Not found' });
      const content = await readFile(path.join(root, 'playlist', file));
      res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : file.endsWith('.webmanifest') ? 'application/manifest+json' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(content);
    } catch (error) { if (!res.headersSent) json(res, 400, { error: error.message }); else res.destroy(); }
  });
  server.requestTimeout = 30000;
  return { server, jobs, secret, async close() { stopped = true; for (const controller of controllers.values()) controller.abort(); await new Promise(resolve => server.close(resolve)); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: process.env.PORT || '8787' }, 'data-dir': { type: 'string' } } });
  const dataDir = path.resolve(values['data-dir'] || process.env.PLAYLIST_DATA_DIR || path.join(root, '.playlist-data'));
  const app = await createApplication({ dataDir, token: process.env.PLAYLIST_ACCESS_KEY, origins: process.env.CORS_ORIGINS,
    ffmpeg: process.env.FFMPEG || 'ffmpeg', ffprobe: process.env.FFPROBE || 'ffprobe',
    ytdlp: process.env.YTDLP || (process.platform === 'win32' ? path.join(dataDir, 'tools', 'yt-dlp.exe') : 'yt-dlp') });
  app.server.listen(Number(values.port), values.host, () => console.log(`Playlist server: http://${values.host}:${app.server.address().port}/playlist/\n接続キー: ${path.join(dataDir, 'access-key.txt')}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.close().then(() => process.exit()));
}
