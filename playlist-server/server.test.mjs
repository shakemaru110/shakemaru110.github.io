import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createApplication, validatePlaylist, parseRange, issueTicket, validTicket } from './server.mjs';
import { renderProgram, run, probe } from './render.mjs';
import { balanceVolumes, measureLoudness } from './loudness.mjs';
const exec = promisify(execFile);
const secret = 'test-only-private-key-with-more-than-20-characters';
const clip = (id, volume = 100) => ({ id, videoId: 'M7lc1UVf-VE', title: 'Clip '+id, start: 0, end: 1, volume });
const playlist = () => ({ id: 'list', name: 'Test playlist', loop: false, clips: [clip('a'), clip('b', 50)] });
const tools = { ffmpeg: process.env.FFMPEG || 'ffmpeg', ffprobe: process.env.FFPROBE || 'ffprobe', ytdlp: process.execPath };

test('playlist validation rejects URLs/commands, invalid volumes, excessive jobs and bounds', () => {
  assert.equal(validatePlaylist(playlist()).clips[1].volume, 50);
  for (const mutate of [p => p.clips[0].videoId = 'https://localhost/', p => p.clips[0].volume = 101,
    p => p.clips[0].start = -1, p => p.clips[0].end = 21601, p => p.clips = [], p => p.clips = Array(101).fill(clip('a'))]) {
    const value = playlist(); mutate(value); assert.throws(() => validatePlaylist(value));
  }
});
test('media tickets are scoped, signed and expire', () => {
  const ticket = issueTicket('job-a', secret, 1000);
  assert.equal(validTicket(ticket, 'job-a', secret, 1001), true);
  assert.equal(validTicket(ticket, 'job-b', secret, 1001), false);
  assert.equal(validTicket(ticket+'x', 'job-a', secret, 1001), false);
  assert.equal(validTicket(ticket, 'job-a', secret, 1000+8*86400000), false);
});
test('LUFS balancing uses the quietest original segment as 100 percent and only attenuates', () => {
  const result = balanceVolumes([{inputLufs:-20},{inputLufs:-26},{inputLufs:-23}]);
  assert.equal(result.targetLufs,-26);
  assert.deepEqual(result.clips.map(c=>c.volume),[50.12,100,70.79]);
  assert.ok(result.clips.every(c=>c.gainDb<=0&&Math.abs(c.predictedLufs+26)<.005));
  for(const input of [[],[{inputLufs:-Infinity}],[{inputLufs:NaN}]])assert.throws(()=>balanceVolumes(input));
});
test('iOS media byte ranges support open and suffix ranges and reject invalid/multiple ranges', () => {
  assert.deepEqual(parseRange('bytes=0-1',100),{start:0,end:1});
  assert.deepEqual(parseRange('bytes=20-',100),{start:20,end:99});
  assert.deepEqual(parseRange('bytes=-10',100),{start:90,end:99});
  for (const range of ['bytes=100-','bytes=5-3','bytes=0-1,5-6','bytes=-0','bytes=-','bytes=999999999999999999999-']) assert.throws(() => parseRange(range,100));
});
test('authenticated API creates reusable jobs, protects private data, supports range and persists library', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(),'playlist-api-'));
  let renders = 0;
  const app = await createApplication({ dataDir, token:secret, origins:'https://shakemaru110.github.io', ...tools, render:async (list, directory, config, signal, progress) => {
    renders++; progress({phase:'joining',progress:96});
    await writeFile(path.join(directory,'program.mp4'),'0123456789');await writeFile(path.join(directory,'program.m4a'),'abcdefghij');
    return {duration:2,chapters:list.clips.map((c,i)=>({...c,clipId:c.id,offset:i,duration:1,sourceStart:0,sourceEnd:1}))};
  }});
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  const base = 'http://127.0.0.1:'+app.server.address().port;
  const headers = {Authorization:'Bearer '+secret,'Content-Type':'application/json'};
  try {
    assert.equal((await fetch(base+'/api/library')).status,401);
    assert.equal((await fetch(base+'/.playlist-data/access-key.txt')).status,404);
    assert.equal((await fetch(base+'/api/library',{headers:{...headers,Origin:'https://foreign.example'}})).status,403);
    const allowed = await fetch(base+'/api/library',{headers:{...headers,Origin:'https://shakemaru110.github.io'}});
    assert.equal(allowed.status,200);
    assert.equal(allowed.headers.get('access-control-allow-origin'),'https://shakemaru110.github.io');
    const noKey = await fetch(base+'/api/library',{headers:{Origin:'https://shakemaru110.github.io'}});
    assert.equal(noKey.status,401);
    assert.equal(noKey.headers.get('access-control-allow-origin'),'https://shakemaru110.github.io');
    const list=playlist(), library={format:'youtube-segment-playlists',version:1,selectedId:list.id,playlists:[list],cursor:null};
    assert.equal((await fetch(base+'/api/library',{method:'PUT',headers,body:JSON.stringify(library)})).status,200);
    assert.equal((await (await fetch(base+'/api/library',{headers})).json()).playlists[0].clips[1].volume,50);
    let job=await (await fetch(base+'/api/jobs',{method:'POST',headers,body:JSON.stringify({playlist:list})})).json();
    const deadline=Date.now()+5000;
    while(job.status!=='ready'&&Date.now()<deadline){await new Promise(r=>setTimeout(r,30));job=await (await fetch(base+'/api/jobs/'+job.id,{headers})).json();}
    assert.equal(job.status,'ready');assert.equal(job.program.chapters.length,2);
    const media=await fetch(base+job.program.videoUrl,{headers:{Range:'bytes=2-5'}});
    assert.equal(media.status,206);assert.equal(media.headers.get('content-range'),'bytes 2-5/10');assert.equal(await media.text(),'2345');
    assert.equal((await fetch(base+job.program.audioUrl,{method:'HEAD'})).headers.get('content-length'),'10');
    const download=await fetch(base+job.program.audioUrl+'&download=1',{method:'HEAD'});
    assert.equal(download.headers.get('content-disposition'),'attachment; filename="playlist.m4a"');
    for(const asset of ['sw.js','offline.js','offline-db.js','manifest.webmanifest','icon.svg'])assert.equal((await fetch(base+'/playlist/'+asset)).status,200);
    assert.equal((await fetch(base+job.program.videoUrl,{headers:{Range:'bytes=100-'}})).status,416);
    assert.equal((await fetch(base+'/media/'+job.id+'/program.mp4')).status,401);
    await fetch(base+'/api/jobs',{method:'POST',headers,body:JSON.stringify({playlist:list})});assert.equal(renders,1);
  } finally {await app.close();await rm(dataDir,{recursive:true,force:true});}
});
test('real FFmpeg joins exact segments, applies 50 percent volume and keeps stereo', async () => {
  const dataDir=await mkdtemp(path.join(tmpdir(),'playlist-render-'));
  const folder=path.join(dataDir,'sources','M7lc1UVf-VE');await mkdir(folder,{recursive:true});
  const source=path.join(folder,'source.mp4');
  try {
    await run(tools.ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
      '-f','lavfi','-i','aevalsrc=0.2*sin(2*PI*440*t)|0.2*sin(2*PI*880*t):s=48000','-t','4','-c:v','libx264','-preset','ultrafast','-c:a','aac',source]);
    await writeFile(path.join(folder,'source.json'),JSON.stringify({file:'source.mp4'}));
    const list=playlist();list.clips[0].start=.5;list.clips[0].end=1.5;list.clips[1].start=2;list.clips[1].end=3;
    const destination=path.join(dataDir,'jobs','test');
    const result=await renderProgram(list,destination,{...tools,dataDir},new AbortController().signal,()=>{});
    assert.equal(result.chapters.length,2);assert.ok(Math.abs(result.duration-2)<.2);
    const {stdout}=await exec(tools.ffprobe,['-v','error','-show_streams','-of','json',path.join(destination,'program.m4a')]);
    assert.equal(JSON.parse(stdout).streams[0].channels,2);
    const loudness=async start=>{
      const {stderr}=await exec(tools.ffmpeg,['-hide_banner','-ss',String(start),'-i',path.join(destination,'program.m4a'),'-t','0.5','-af','volumedetect','-f','null','-']);
      return Number(stderr.match(/mean_volume:\s*(-?[\d.]+)/)[1]);
    };
    const change=await loudness(result.chapters[1].offset+.15)-await loudness(.15);
    assert.ok(change < -5 && change > -7,'50 percent should be approximately -6 dB: '+change);
    const first=await measureLoudness(path.join(destination,'program.m4a'),.15,.8,tools);
    const second=await measureLoudness(path.join(destination,'program.m4a'),result.chapters[1].offset+.15,result.chapters[1].offset+.8,tools);
    assert.ok(Math.abs(second.inputLufs-first.inputLufs+6.02)<.3,`LUFS follows constant gain: ${first.inputLufs} -> ${second.inputLufs}`);
    list.clips[0].volume=73.42;list.clips[1].volume=19.85;
    const reused=await renderProgram(list,path.join(dataDir,'jobs','reused'),{...tools,dataDir},new AbortController().signal,()=>{});
    assert.equal(reused.chapters[0].volume,73.42);
    assert.ok(Math.abs(reused.duration-result.duration)<.1,'Gain-only changes reuse video without changing duration');
  } finally {await rm(dataDir,{recursive:true,force:true});}
});
