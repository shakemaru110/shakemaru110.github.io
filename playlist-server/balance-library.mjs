import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sourceVideo, writeJSON } from './render.mjs';
import { measureLoudness, balanceVolumes } from './loudness.mjs';
import { validatePlaylist } from './server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, append: { type: 'string' }, server: { type: 'string', default: 'http://127.0.0.1:8787' }, 'no-render': { type: 'boolean', default: false } } });
const dataDir = path.resolve(values['data-dir'] || path.join(root, '.playlist-data'));
const config = { dataDir, ffmpeg: process.env.FFMPEG || 'ffmpeg', ffprobe: process.env.FFPROBE || 'ffprobe',
  ytdlp: process.env.YTDLP || (process.platform === 'win32' ? path.join(dataDir, 'tools', 'yt-dlp.exe') : 'yt-dlp') };
const key = (process.env.PLAYLIST_ACCESS_KEY || await readFile(path.join(dataDir, 'access-key.txt'), 'utf8')).trim();
const api = async (route, body, method = 'POST') => {
  const response = await fetch(values.server + route, { method: body === undefined ? 'GET' : method,
    headers: { Authorization: 'Bearer '+key, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || 'API error'); return result;
};
const progressFile = path.join(dataDir, 'balance-progress.json');
let phase = 'starting';
try {
  const original = await api('/api/library');
  const list = original.playlists.find(p => p.id === original.selectedId);
  const before = JSON.stringify(list.clips);
  const additions = values.append ? JSON.parse(await readFile(path.resolve(values.append), 'utf8')) : [];
  if (!Array.isArray(additions)) throw new Error('追加情報は配列で指定してください。');
  for (const item of additions) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(item.videoId)) throw new Error('動画IDが不正です。');
    const start = item.start ?? 0, end = item.end ?? null;
    if (list.clips.some(c => c.videoId === item.videoId && c.start === start && c.end === end)) continue;
    const url = new URL('https://www.youtube.com/oembed'); url.searchParams.set('url', 'https://www.youtube.com/watch?v='+item.videoId); url.searchParams.set('format', 'json');
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(item.videoId+'の動画タイトルを取得できませんでした。');
    const metadata = await response.json();
    if (typeof metadata.title !== 'string' || !metadata.title.trim()) throw new Error('動画タイトルがありません。');
    list.clips.push({ id: randomUUID(), videoId: item.videoId, title: metadata.title.trim().slice(0, 200), start, end, volume: 100 });
  }
  validatePlaylist(list);
  const measurements = [];
  for (const [index, clip] of list.clips.entries()) {
    const state = { status: 'processing', phase: 'downloading', current: index + 1, total: list.clips.length, videoId: clip.videoId, title: clip.title };
    phase = state.phase; await writeJSON(progressFile, state);
    console.log(`${index + 1}/${list.clips.length} ${clip.videoId}: fetching source`);
    const source = await sourceVideo(clip.videoId, config, new AbortController().signal, () => {});
    state.phase = phase = 'measuring'; await writeJSON(progressFile, state);
    const measurement = await measureLoudness(source, clip.start, clip.end, config);
    measurements.push({ clipId: clip.id, videoId: clip.videoId, title: clip.title, previousVolume: clip.volume, ...measurement });
    console.log(`${index + 1}/${list.clips.length} ${clip.videoId}: ${measurement.inputLufs.toFixed(2)} LUFS`);
  }
  const balanced = balanceVolumes(measurements);
  const latest = await api('/api/library'), latestList = latest.playlists.find(p => p.id === list.id);
  if (!latestList || JSON.stringify(latestList.clips) !== before) throw new Error('測定中にリストが編集されました。現在の編集を保護するため保存を中止しました。再実行してください。');
  latestList.clips = list.clips.map(clip => ({ ...clip, volume: balanced.clips.find(m => m.clipId === clip.id).volume }));
  const report = { measuredAt: new Date().toISOString(), method: 'EBU R128 integrated LUFS on original unattenuated playback segments', targetLufs: balanced.targetLufs,
    referenceVideoId: balanced.clips.find(m => m.inputLufs === balanced.targetLufs).videoId, clips: balanced.clips };
  await writeJSON(path.join(dataDir, 'loudness-report.json'), report);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeJSON(path.join(dataDir, 'library-before-balance-'+stamp+'.json'), await api('/api/library'));
  await api('/api/library', latest, 'PUT');
  await writeJSON(path.join(dataDir, 'Playlist-balanced.json'), latest);
  console.log(`Target: ${balanced.targetLufs.toFixed(2)} LUFS; ${latestList.clips.length} videos saved`);
  let job = null;
  if (!values['no-render']) {
    phase = 'rendering'; job = await api('/api/jobs', { playlist: latestList });
    await writeJSON(path.join(dataDir, 'balanced-job.json'), { id: job.id, playlistId: latestList.id, createdAt: new Date().toISOString() });
    console.log('Render job: '+job.id);
  }
  await writeJSON(progressFile, { status: 'ready', phase: 'balanced', targetLufs: balanced.targetLufs, total: latestList.clips.length, jobId: job?.id });
} catch (error) {
  await writeJSON(progressFile, { status: 'error', phase, error: error.message });
  console.error(error.message); process.exitCode = 1;
}
