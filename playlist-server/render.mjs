import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, stat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
export async function exists(file) { try { return (await stat(file)).size > 0; } catch { return false; } }
export async function writeJSON(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + '.tmp', JSON.stringify(value, null, 2));
  await rename(file + '.tmp', file);
}

// Arguments go straight to the executable. Playlist text is never shell code.
export function run(command, args, { signal, onLine, timeout = 3 * 60 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('キャンセルしました。'));
    const child = spawn(command, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '', pending = '', timedOut = false;
    const stop = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
      } else child.kill('SIGTERM');
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
    child.stdout.on('data', chunk => {
      const text = chunk.toString(); output = (output + text).slice(-1024 * 1024);
      pending += text;
      const lines = pending.split(/[\r\n]+/); pending = lines.pop();
      for (const line of lines) onLine?.(line);
    });
    child.stderr.on('data', chunk => { errors = (errors + chunk.toString()).slice(-6000); });
    child.on('error', error => { cleanup(); reject(new Error(`${path.basename(command)}を起動できません。${error.code || ''}`)); });
    child.on('close', code => {
      cleanup();
      if (signal?.aborted) reject(new Error('キャンセルしました。'));
      else if (timedOut) reject(new Error('処理が制限時間を超えました。'));
      else if (code !== 0) reject(new Error(errors.replace(/https?:\/\/\S+/g, '[URL]').slice(-1600) || `${path.basename(command)}が終了コード${code}で停止しました。`));
      else resolve(output.trim());
    });
  });
}

export async function probe(file, config, signal) {
  const output = await run(config.ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { signal, timeout: 30000 });
  const info = JSON.parse(output), duration = Number(info.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('動画の長さを取得できませんでした。');
  return { duration, video: info.streams.some(s => s.codec_type === 'video'), audio: info.streams.some(s => s.codec_type === 'audio') };
}

export async function sourceVideo(videoId, config, signal, progress) {
  const folder = path.join(config.dataDir, 'sources', videoId);
  await mkdir(folder, { recursive: true });
  const cache = path.join(folder, 'source.json');
  try {
    const stored = JSON.parse(await readFile(cache, 'utf8'));
    const file = path.join(folder, path.basename(stored.file));
    if (await exists(file)) return file;
  } catch {}
  progress('downloading', 0);
  const output = await run(config.ytdlp, [
    '--ignore-config', '--no-plugin-dirs', '--no-cookies', '--no-playlist', '--no-warnings', '--no-color',
    '--socket-timeout', '30', '--retries', '3', '--fragment-retries', '3', '--max-filesize', '2G',
    '--match-filters', '!is_live & duration <= 21600', '--js-runtimes', `node:${process.execPath}`,
    ...(path.isAbsolute(config.ffmpeg) ? ['--ffmpeg-location', path.dirname(config.ffmpeg)] : []),
    '-f', 'b[height<=480]/bv*[height<=480]+ba/b', '--merge-output-format', 'mp4',
    '--newline', '--progress', '--progress-template', 'download:download=%(progress._percent_str)s',
    '--print', 'after_move:filepath', '-o', path.join(folder, 'source.%(ext)s'),
    `https://www.youtube.com/watch?v=${videoId}`
  ], { signal, timeout: 60 * 60 * 1000, onLine: line => {
    const match = line.match(/download=\s*([\d.]+)%/); if (match) progress('downloading', Number(match[1]) / 100);
  } });
  const candidate = output.split(/\r?\n/).findLast(line => path.isAbsolute(line.trim()));
  if (!candidate || path.dirname(path.resolve(candidate.trim())) !== path.resolve(folder)) throw new Error('取得した動画ファイルを確認できませんでした。');
  const file = candidate.trim();
  if (!await exists(file)) throw new Error('動画を取得できませんでした。公開状態や接続を確認してください。');
  await writeJSON(cache, { file: path.basename(file) });
  return file;
}

export function segmentArgs(source, output, clip, duration) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(clip.start), '-i', source,
    '-t', String(duration), '-map', '0:v:0', '-map', '0:a:0',
    '-vf', 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24',
    '-af', `volume=${clip.volume / 100},aresample=48000`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-progress', 'pipe:1', output];
}

export function audioAdjustmentArgs(video, source, output, clip, duration) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', video, '-ss', String(clip.start), '-i', source,
    '-t', String(duration), '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
    '-af', `volume=${clip.volume / 100},aresample=48000`, '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-progress', 'pipe:1', output];
}

const metadataText = value => String(value).replace(/[\r\n]/g, ' ').replace(/[\\=;#]/g, '\\$&');
export async function assemble(segmentFiles, chapters, directory, config, signal) {
  // Relative, generated filenames keep the concat file independent of user paths/text.
  const list = [];
  for (let i = 0; i < segmentFiles.length; i++) {
    const target = path.join(directory, `part-${i}.mp4`);
    await import('node:fs/promises').then(fs => fs.copyFile(segmentFiles[i], target));
    list.push(`file 'part-${i}.mp4'`);
  }
  await writeFile(path.join(directory, 'concat.txt'), list.join('\n'));
  const tags = [';FFMETADATA1', ...chapters.flatMap(c => ['[CHAPTER]', 'TIMEBASE=1/1000', `START=${Math.round(c.offset * 1000)}`, `END=${Math.round((c.offset + c.duration) * 1000)}`, `title=${metadataText(c.title)}`])];
  await writeFile(path.join(directory, 'chapters.txt'), tags.join('\n'));
  const temporary = path.join(directory, 'program.partial.mp4');
  await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '1',
    '-i', path.join(directory, 'concat.txt'), '-i', path.join(directory, 'chapters.txt'), '-map', '0:v:0', '-map', '0:a:0',
    '-map_metadata', '1', '-map_chapters', '1', '-c', 'copy', '-movflags', '+faststart', temporary], { signal });
  await rename(temporary, path.join(directory, 'program.mp4'));
  await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', path.join(directory, 'program.mp4'),
    '-vn', '-c:a', 'copy', '-movflags', '+faststart', path.join(directory, 'program.partial.m4a')], { signal });
  await rename(path.join(directory, 'program.partial.m4a'), path.join(directory, 'program.m4a'));
  for (let i = 0; i < segmentFiles.length; i++) await rm(path.join(directory, `part-${i}.mp4`));
}

export async function renderProgram(playlist, directory, config, signal, progress) {
  await mkdir(directory, { recursive: true });
  const segments = [], chapters = [];
  let offset = 0;
  for (const [index, clip] of playlist.clips.entries()) {
    const update = (phase, fraction = 0) => progress({ phase, current: index + 1, total: playlist.clips.length,
      title: clip.title || `動画 ${index + 1}`, progress: Math.min(94, (index + fraction * .95) / playlist.clips.length * 94) });
    update('downloading');
    const source = await sourceVideo(clip.videoId, config, signal, update);
    const info = await probe(source, config, signal);
    if (!info.video || !info.audio) throw new Error(`動画 ${index + 1}に映像または音声がありません。`);
    const end = Math.min(clip.end ?? info.duration, info.duration), duration = end - clip.start;
    if (duration <= 0) throw new Error(`動画 ${index + 1}の開始時刻が動画の長さ以上です。`);
    if (offset + duration > 12 * 60 * 60) throw new Error('1リストの合計は12時間までです。');
    const key = fingerprint({ version: 1, videoId: clip.videoId, start: clip.start, duration, volume: clip.volume });
    const segment = path.join(config.dataDir, 'segments', key + '.mp4');
    await mkdir(path.dirname(segment), { recursive: true });
    if (!await exists(segment)) {
      update('rendering');
      const temporary = segment.replace('.mp4', '.partial.mp4');
      const videoCache = path.join(config.dataDir, 'segments', fingerprint({ videoId: clip.videoId, start: clip.start, duration }) + '.video.json');
      let reusableVideo = null;
      try {
        const entry = JSON.parse(await readFile(videoCache, 'utf8'));
        const candidate = path.join(config.dataDir, 'segments', path.basename(entry.file));
        if (await exists(candidate)) reusableVideo = candidate;
      } catch {}
      // Reuse normalized video from existing renders when only the gain changes.
      if (!reusableVideo) for (const volume of [100, 50]) {
        const candidate = path.join(config.dataDir, 'segments', fingerprint({ version: 1, videoId: clip.videoId, start: clip.start, duration, volume }) + '.mp4');
        if (await exists(candidate)) { reusableVideo = candidate; break; }
      }
      const args = reusableVideo ? audioAdjustmentArgs(reusableVideo, source, temporary, clip, duration) : segmentArgs(source, temporary, clip, duration);
      await run(config.ffmpeg, args, { signal, onLine: line => {
        const match = line.match(/^out_time_us=(\d+)/); if (match) update('rendering', Math.min(1, Number(match[1]) / 1000000 / duration));
      } });
      await rename(temporary, segment);
      await writeJSON(videoCache, { file: path.basename(segment) });
    }
    const actual = await probe(segment, config, signal);
    chapters.push({ clipId: clip.id, videoId: clip.videoId, title: clip.title, sourceStart: clip.start, sourceEnd: end, volume: clip.volume, offset, duration: actual.duration });
    offset += actual.duration;
    segments.push(segment);
  }
  progress({ phase: 'joining', current: playlist.clips.length, total: playlist.clips.length, progress: 96 });
  await assemble(segments, chapters, directory, config, signal);
  const final = await probe(path.join(directory, 'program.mp4'), config, signal);
  return { chapters, duration: final.duration };
}
