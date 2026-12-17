import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { run, probe, fingerprint, writeJSON } from './render.mjs';

export function balanceVolumes(measurements) {
  if (!measurements.length || measurements.some(m => typeof m.inputLufs !== 'number' || !Number.isFinite(m.inputLufs))) {
    throw new Error('無音などでLUFSを測定できない区間があります。');
  }
  const targetLufs = Math.min(...measurements.map(m => m.inputLufs));
  return { targetLufs, clips: measurements.map(m => {
    const gainDb = targetLufs - m.inputLufs;
    const volume = Math.min(100, Math.round(100 * 10 ** (gainDb / 20) * 100) / 100);
    if (volume <= 0) throw new Error('音量差が大きすぎるため0.01%単位では調整できません。');
    return { ...m, gainDb, volume, predictedLufs: m.inputLufs + 20 * Math.log10(volume / 100) };
  }) };
}

export async function measureLoudness(file, start, end, config, signal) {
  const info = await probe(file, config, signal);
  const sourceEnd = Math.min(end ?? info.duration, info.duration), duration = sourceEnd - start;
  if (!info.audio || duration <= 0) throw new Error('測定する再生区間に音声がありません。');
  const sourceStat = await stat(file);
  const key = fingerprint({ version: 3, engine: 'ebur128', file, size: sourceStat.size, modified: sourceStat.mtimeMs, start, sourceEnd });
  const cache = config.dataDir ? path.join(config.dataDir, 'loudness', key + '.json') : null;
  if (cache) try {
    const value = JSON.parse(await readFile(cache, 'utf8'));
    if (Number.isFinite(value.inputLufs)) return value;
  } catch {}
  // EBU R128 metadata provides integrated loudness without the true-peak
  // upsampling of a normalization filter. This is an analysis-only pass.
  const result = await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostats', '-nostdin', '-ss', String(start), '-i', file,
    '-t', String(duration), '-vn', '-sn', '-dn', '-af',
    `atrim=duration=${duration},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.I:file=-`,
    '-f', 'null', '-'], { signal, timeout: 30 * 60 * 1000 });
  const blocks = [...result.matchAll(/lavfi\.r128\.I=(-?[\d.]+)/g)];
  if (!blocks.length) throw new Error('LUFS測定結果を読み取れませんでした。');
  const inputLufs = Number(blocks.at(-1)[1]);
  if (!Number.isFinite(inputLufs) || inputLufs <= -69.99) throw new Error('無音などによりLUFSを測定できませんでした。');
  const measurement = { inputLufs, method: 'EBU R128 integrated LUFS', start, end: sourceEnd, duration };
  if (cache) await writeJSON(cache, measurement);
  return measurement;
}
