'use strict';
(() => {
  const M = window.PlaylistModel, T = window.ProgramTimeline, $ = id => document.getElementById(id);
  const SERVER_KEY = 'shakemaru.playlist.server.v1', PROGRAM_KEY = 'shakemaru.playlist.programs.v1';
  let library = M.newLibrary(), hadSaved = false, recovery = null, records = {}, connection = null, connected = false;
  let mode = 'audio', activeProgram = null, activeListId = null, activeJobId = null, lastChapter = -1, saveTimer, pollTimer, generation = 0, lastSave = 0;
  let titleTimer, titleVersion = 0, manualVersion = 0;
  const selected = () => library.playlists.find(p => p.id === library.selectedId);
  const media = () => mode === 'audio' ? $('audio-player') : $('video-player');
  const message = text => { $('storage-error').textContent = text; $('storage-error').hidden = !text; };
  try {
    const raw = localStorage.getItem(M.KEY);
    if (raw) { library = M.validateLibrary(JSON.parse(raw)); hadSaved = true; }
    records = JSON.parse(localStorage.getItem(PROGRAM_KEY) || '{}');
  } catch {
    recovery = localStorage.getItem(M.KEY);
    message('保存内容を読み込めませんでした。JSONを書き出して元データを保管してください。');
  }
  try {
    connection = JSON.parse(localStorage.getItem(SERVER_KEY) || 'null');
  } catch {}
  $('server-url').value = connection?.url || (location.hostname.endsWith('.github.io') ? '' : location.origin);
  $('server-key').value = connection?.key || '';

  async function api(route, options = {}) {
    if (!connection) throw new Error('再生サーバーに接続してください。');
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(connection.url + route, { ...options, headers: { Authorization: 'Bearer ' + connection.key, ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, signal: controller.signal, credentials: 'omit' });
      let data; try { data = await response.json(); } catch { throw new Error('再生サーバーのURLを確認してください。'); }
      if (!response.ok) throw new Error(data.error || 'サーバーに接続できません。');
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('接続がタイムアウトしました。サーバーの起動とURLを確認してください。');
      if (error instanceof TypeError) throw new Error('サーバーに接続できません。HTTPSのURLと接続許可を確認してください。');
      throw error;
    } finally { clearTimeout(timer); }
  }
  function save(sync = true) {
    if (recovery !== null) { message('元データ保護のため自動保存を止めています。先にJSONを書き出してください。'); return; }
    try {
      localStorage.setItem(M.KEY, JSON.stringify(library)); hadSaved = true;
      localStorage.setItem(PROGRAM_KEY, JSON.stringify(records));
      $('save-state').textContent = 'このブラウザに保存済み';
    } catch { message('自動保存できません。ページを閉じる前にJSONを書き出してください。'); }
    clearTimeout(saveTimer);
    if (sync && connected) saveTimer = setTimeout(async () => {
      try { await api('/api/library', { method: 'PUT', body: JSON.stringify(library) }); $('save-state').textContent = 'ブラウザ・サーバーに保存済み'; }
      catch (error) { message('サーバーに保存できませんでした。ブラウザには保持しています。' + error.message); }
    }, 650);
  }
  function playable() {
    const record = records[selected().id];
    return Boolean(activeProgram && activeListId === selected().id && record?.id === activeJobId && record?.snapshot === T.signature(selected()));
  }
  function updateJob(job) {
    const names = { queued: '順番を待っています', starting: '準備しています', downloading: '動画を取得しています', rendering: '区間・音量を反映しています', joining: '連続メディアを作成しています' };
    $('job-progress').hidden = !['queued', 'processing'].includes(job.status);
    $('job-progress').value = job.progress;
    $('cancel-job').hidden = !['queued', 'processing'].includes(job.status);
    $('job-status').textContent = job.status === 'ready' ? '再生データの準備ができました。再生を押してください。' :
      job.status === 'error' ? '作成できませんでした。' + (job.error || '') :
      job.status === 'cancelled' ? '作成を中止しました。' :
      (names[job.phase] || '準備しています') + (job.current ? '（' + job.current + '/' + job.total + '）' : '') + ' ' + Math.floor(job.progress || 0) + '% ' + (job.title || '');
    $('prepare').disabled = !connected || !selected().clips.length || ['queued', 'processing'].includes(job.status);
  }
  function renderPlayback() {
    const ready = playable(), item = media(), chapters = ready ? activeProgram.chapters : [];
    const index = T.chapterAt(chapters, item.currentTime || 0), chapter = chapters[index];
    $('play').disabled = $('previous').disabled = $('next').disabled = !ready;
    $('mini-controls').hidden = !ready;
    document.body.classList.toggle('has-program', ready);
    const text = item.paused ? '再生' : '一時停止';
    $('play').textContent = $('mini-play').textContent = text;
    $('mini-title').textContent = chapter?.title || selected().name;
    if (chapter) {
      $('player-heading').textContent = chapter.title || 'タイトル未設定';
      $('playing-range').textContent = M.formatTime(chapter.sourceStart) + ' 〜 ' + M.formatTime(chapter.sourceEnd) + '・音量 ' + chapter.volume + '%';
      $('playing-order').textContent = (index + 1) + ' / ' + chapters.length;
      if (lastChapter !== index && 'mediaSession' in navigator) {
        lastChapter = index;
        try { navigator.mediaSession.metadata = new MediaMetadata({ title: chapter.title || selected().name, album: selected().name, artist: 'Playlist' }); } catch {}
      }
    } else {
      $('player-heading').textContent = '再生データを準備しましょう';
      $('playing-range').textContent = '指定区間と音量をまとめて、1本の連続メディアを作成します。';
      $('playing-order').textContent = '';
    }
    for (const row of $('clip-list').children) {
      row.classList.toggle('current', ready && row.dataset.id === chapter?.clipId);
      row.querySelector('.clip-play').disabled = !ready;
    }
    if ('mediaSession' in navigator && ready) {
      try {
        navigator.mediaSession.playbackState = item.paused ? 'paused' : 'playing';
        if (Number.isFinite(item.duration) && item.duration > 0) navigator.mediaSession.setPositionState({ duration: item.duration, playbackRate: 1, position: Math.min(item.currentTime, item.duration) });
      } catch {}
    }
  }
  function remember() {
    if (!playable()) return;
    if (media().ended) { library.cursor = null; save(false); return; }
    const index = T.chapterAt(activeProgram.chapters, media().currentTime);
    const chapter = activeProgram.chapters[index]; if (!chapter) return;
    library.cursor = { playlistId: selected().id, clipId: chapter.clipId, time: chapter.sourceStart + Math.max(0, media().currentTime - chapter.offset) };
    save(false);
  }
  function deactivate() {
    for (const item of [$('audio-player'), $('video-player')]) { item.pause(); item.removeAttribute('src'); item.load(); }
    activeProgram = null; activeListId = null; activeJobId = null; lastChapter = -1;
  }
  function edited() {
    $('audio-player').loop = $('video-player').loop = selected().loop;
    if (activeProgram && !playable()) {
      $('job-status').textContent = '設定を変更しました。「再生データを作成」で新しい区間・音量を反映してください。';
      for (const item of [$('audio-player'), $('video-player')]) item.pause();
    }
    $('prepare').disabled = !connected || !selected().clips.length;
    renderPlayback(); save();
  }
  function renderRows() {
    const list = selected(); $('clip-count').textContent = list.clips.length + '本'; $('empty-state').hidden = !!list.clips.length;
    $('clip-list').replaceChildren(...list.clips.map((clip, index) => {
      const row = $('clip-template').content.firstElementChild.cloneNode(true); row.dataset.id = clip.id;
      row.querySelector('h3').textContent = clip.title || '動画 ' + (index + 1);
      row.querySelector('.clip-range').textContent = M.rangeLabel(clip); row.querySelector('.video-id').textContent = clip.videoId;
      row.querySelector('.clip-play').addEventListener('click', () => seekClip(clip.id));
      const range = row.querySelector('.clip-volume-input'), output = row.querySelector('output');
      range.value = clip.volume; range.setAttribute('aria-label', (clip.title || '動画 ' + (index + 1)) + 'の音量'); output.value = clip.volume + '%';
      range.addEventListener('input', () => {
        clip.volume = Number(range.value); output.value = clip.volume + '%';
        if (list.draft.editingId === clip.id) { list.draft.volume = clip.volume; $('video-volume').value = clip.volume; $('video-volume-value').value = clip.volume + '%'; }
        edited();
      });
      row.querySelector('[data-action=up]').disabled = index === 0; row.querySelector('[data-action=down]').disabled = index === list.clips.length - 1;
      for (const button of row.querySelectorAll('[data-action]')) button.addEventListener('click', () => rowAction(button.dataset.action, clip.id));
      return row;
    })); renderPlayback();
  }
  function captureDraft() {
    Object.assign(selected().draft, { url: $('video-url').value.slice(0, 3000), title: $('video-title').value.slice(0, 200), start: $('start-time').value.slice(0, 40), end: $('end-time').value.slice(0, 40), volume: Number($('video-volume').value) }); save();
  }
  function lookupTitle(force = false, refresh = false) {
    clearTimeout(titleTimer); const version = ++titleVersion, list = selected(), draft = list.draft, manual = manualVersion, previous = draft.title;
    $('title-status').hidden = true;
    if (!draft.url.trim() || (!force && draft.title)) return;
    let id; try { id = M.parseVideo(draft.url).videoId; } catch { return; }
    $('title-status').hidden = false; $('title-status').textContent = '元動画のタイトルを取得しています…';
    titleTimer = setTimeout(async () => {
      try {
        const title = await window.YouTubeTitles[refresh ? 'refresh' : 'load'](id);
        if (version !== titleVersion || selected() !== list || list.draft !== draft || manual !== manualVersion || draft.title !== previous) return;
        draft.title = title; $('video-title').value = title; $('title-status').textContent = '元動画のタイトルを取得しました。'; save();
      } catch {
        if (version === titleVersion) $('title-status').textContent = 'タイトルを取得できませんでした。再取得するか手入力してください。';
      }
    }, refresh ? 0 : 350);
  }
  function renderForm() {
    const draft = selected().draft;
    for (const [id, field] of [['video-url', 'url'], ['video-title', 'title'], ['start-time', 'start'], ['end-time', 'end'], ['video-volume', 'volume']]) $(id).value = draft[field];
    $('video-volume-value').value = draft.volume + '%';
    $('form-heading').textContent = draft.editingId ? '動画の区間を編集' : '動画を追加'; $('save-clip').textContent = draft.editingId ? '変更を保存' : 'リストに追加';
    $('cancel-edit').hidden = !draft.editingId; $('form-error').hidden = true; lookupTitle();
  }
  function renderLibrary() {
    $('playlist-select').replaceChildren(...library.playlists.map(list => { const option = document.createElement('option'); option.value = list.id; option.textContent = list.name || '名前のないリスト'; return option; }));
    $('playlist-select').value = selected().id; $('playlist-name').value = selected().name; $('loop').checked = selected().loop;
    renderRows(); renderForm(); $('prepare').disabled = !connected || !selected().clips.length;
  }
  function rowAction(action, id) {
    const list = selected(), index = list.clips.findIndex(c => c.id === id), clip = list.clips[index]; if (!clip) return;
    if (action === 'edit') {
      list.draft = { editingId: id, url: 'https://www.youtube.com/watch?v=' + clip.videoId, title: clip.title, start: M.formatTime(clip.start), end: clip.end === null ? '' : M.formatTime(clip.end), volume: clip.volume };
      renderForm(); save(); $('video-url').focus(); return;
    }
    if (action === 'remove') {
      if (!confirm('この動画を削除しますか？')) return;
      list.clips.splice(index, 1); if (list.draft.editingId === id) { list.draft = M.blankDraft(); renderForm(); }
    } else {
      const target = index + (action === 'up' ? -1 : 1); if (target < 0 || target >= list.clips.length) return;
      [list.clips[index], list.clips[target]] = [list.clips[target], list.clips[index]];
    }
    renderRows(); edited();
  }
  function applyProgram(job, snapshot) {
    if (snapshot !== T.signature(selected())) return;
    const resume = T.resumeTime(job.program.chapters, library.cursor, selected().id);
    const wasSame = activeProgram && activeJobId === job.id && activeListId === selected().id;
    activeProgram = job.program; activeListId = selected().id; activeJobId = job.id; lastChapter = -1;
    for (const [item, route] of [[$('video-player'), job.program.videoUrl], [$('audio-player'), job.program.audioUrl]]) {
      const source = connection.url + route;
      // Avoid replacing an actively playing source when only refreshing its signed URL.
      if (!wasSame || !item.getAttribute('src') || item.error || item.paused) {
        item.src = source; item.loop = selected().loop;
        item.addEventListener('loadedmetadata', () => { if (resume > 0) item.currentTime = Math.min(resume, Math.max(0, item.duration - .01)); renderPlayback(); }, { once: true });
        item.load();
      }
    }
    $('play-status').textContent = '準備ができました。「再生」を押してください。';
    renderRows(); renderPlayback();
  }
  async function pollJob(id, snapshot, stamp) {
    clearTimeout(pollTimer);
    if (stamp !== generation || !connected) return;
    try {
      const job = await api('/api/jobs/' + id);
      if (stamp !== generation) return;
      updateJob(job);
      if (job.status === 'ready') { applyProgram(job, snapshot); return; }
      if (!['queued', 'processing'].includes(job.status)) return;
      pollTimer = setTimeout(() => pollJob(id, snapshot, stamp), 1500);
    } catch (error) {
      if (stamp !== generation) return;
      $('job-status').textContent = '進捗を確認できません。サーバー側の処理は継続します。' + error.message;
      pollTimer = setTimeout(() => pollJob(id, snapshot, stamp), 5000);
    }
  }
  async function restoreJob() {
    const stamp = ++generation; clearTimeout(pollTimer);
    $('job-progress').hidden = true; $('cancel-job').hidden = true;
    const record = records[selected().id];
    if (connected && record?.server === connection.url && record.snapshot === T.signature(selected())) await pollJob(record.id, record.snapshot, stamp);
    else $('job-status').textContent = connected ? '「再生データを作成」で、このリストを準備できます。' : '再生サーバーに接続してください。';
  }
  $('connection-form').addEventListener('submit', async event => {
    event.preventDefault(); $('connect').disabled = true; $('connection-state').textContent = '接続中…'; message('');
    try {
      const url = new URL($('server-url').value.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new Error('サーバーのURLは https://ホスト名 の形式で入力してください。');
      if (location.protocol === 'https:' && url.protocol !== 'https:') throw new Error('このページからはHTTPSのサーバーに接続してください。');
      const next = { url: url.origin, key: $('server-key').value.trim() };
      if (next.url !== connection?.url || next.key !== connection?.key) { remember(); deactivate(); connected = false; generation++; }
      connection = next;
      const health = await api('/api/health');
      if (health.service !== 'playlist-render-server') throw new Error('再生サーバーのURLを確認してください。');
      if (!health.ready) throw new Error('サーバーに動画取得ツール・FFmpeg・FFprobeを用意してください。');
      connected = true; localStorage.setItem(SERVER_KEY, JSON.stringify(connection));
      $('connection-state').textContent = '接続済み'; $('connection-panel').open = false;
      $('load-server-library').disabled = false;
      if (!hadSaved) { library = M.validateLibrary(await api('/api/library')); save(false); }
      renderLibrary(); await restoreJob();
    } catch (error) { connected = false; $('connection-state').textContent = '接続できません'; message(error.message); }
    finally { $('connect').disabled = false; $('prepare').disabled = !connected || !selected().clips.length; }
  });
  $('load-server-library').addEventListener('click', async () => {
    if (!confirm('現在のリストをサーバーに保存した内容で置き換えますか？')) return;
    try { const next = M.validateLibrary(await api('/api/library')); remember(); deactivate(); library = next; renderLibrary(); save(false); await restoreJob(); message('サーバーに保存したリストを読み込みました。'); }
    catch (error) { message(error.message); }
  });
  $('prepare').addEventListener('click', async () => {
    $('prepare').disabled = true; message('');
    try {
      clearTimeout(saveTimer); await api('/api/library', { method: 'PUT', body: JSON.stringify(library) });
      const list = selected(), snapshot = T.signature(list);
      const job = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ playlist: list }) });
      records[list.id] = { id: job.id, snapshot, server: connection.url }; save(false);
      if (list !== selected()) return;
      updateJob(job); const stamp = ++generation; clearTimeout(pollTimer);
      if (job.status === 'ready') applyProgram(job, snapshot); else pollJob(job.id, snapshot, stamp);
    } catch (error) { $('job-status').textContent = error.message; $('prepare').disabled = false; }
  });
  $('cancel-job').addEventListener('click', async () => {
    const record = records[selected().id]; if (!record) return;
    try { updateJob(await api('/api/jobs/' + record.id + '/cancel', { method: 'POST' })); } catch (error) { message(error.message); }
  });
  function seekClip(id) {
    if (!playable()) return;
    const chapter = activeProgram.chapters.find(c => c.clipId === id); if (!chapter) return;
    media().currentTime = chapter.offset; play(true);
  }
  function play(force = false) {
    if (!playable()) return;
    const item = media();
    if (!item.paused && !force) item.pause();
    else {
      if (item.ended) item.currentTime = 0;
      item.play().catch(() => { $('play-status').textContent = '再生できません。プレーヤー内の再生を押すか、サーバーに再接続してください。'; });
    }
  }
  function move(direction) {
    if (!playable()) return;
    const chapters = activeProgram.chapters, index = T.chapterAt(chapters, media().currentTime);
    let next = index + direction; if (selected().loop) next = (next + chapters.length) % chapters.length;
    next = Math.max(0, Math.min(chapters.length - 1, next));
    seekClip(chapters[next].clipId);
  }
  function setMode(next) {
    if (mode === next) return;
    const previous = media(), time = previous.currentTime || 0, playing = !previous.paused;
    previous.pause(); mode = next;
    $('video-player').hidden = mode !== 'video'; $('audio-panel').hidden = mode !== 'audio';
    $('mode-video').setAttribute('aria-pressed', String(mode === 'video')); $('mode-audio').setAttribute('aria-pressed', String(mode === 'audio'));
    const target = media();
    if (target.readyState >= 1) target.currentTime = Math.min(time, Math.max(0, target.duration - .01));
    else target.addEventListener('loadedmetadata', () => { target.currentTime = Math.min(time, Math.max(0, target.duration - .01)); }, { once: true });
    if (playing && playable()) target.play().catch(() => { $('play-status').textContent = 'モードを切り替えました。再生を押してください。'; });
    renderPlayback();
  }
  $('mode-video').addEventListener('click', () => setMode('video')); $('mode-audio').addEventListener('click', () => setMode('audio'));
  $('play').addEventListener('click', () => play()); $('mini-play').addEventListener('click', () => play());
  $('previous').addEventListener('click', () => move(-1)); $('next').addEventListener('click', () => move(1));
  for (const item of [$('audio-player'), $('video-player')]) {
    for (const name of ['play', 'pause', 'loadedmetadata', 'seeked']) item.addEventListener(name, () => { if (media() === item) renderPlayback(); });
    item.addEventListener('play', () => { (item === $('audio-player') ? $('video-player') : $('audio-player')).pause(); $('play-status').textContent = '連続再生中です。'; });
    item.addEventListener('timeupdate', () => {
      if (media() !== item) return;
      renderPlayback(); if (Date.now() - lastSave > 3000) { lastSave = Date.now(); remember(); }
    });
    item.addEventListener('ended', () => { if (media() !== item) return; $('play-status').textContent = 'リストの再生が終了しました。'; library.cursor = null; save(false); renderPlayback(); });
    item.addEventListener('error', () => { if (item.getAttribute('src')) $('play-status').textContent = 'メディアに接続できません。サーバーに再接続して再生URLを更新してください。'; });
  }
  if ('mediaSession' in navigator) {
    const handlers = { play: () => play(true), pause: () => media().pause(), previoustrack: () => move(-1), nexttrack: () => move(1), seekto: event => { if (playable()) media().currentTime = Math.max(0, Math.min(media().duration, event.seekTime)); }, seekbackward: event => { if (playable()) media().currentTime = Math.max(0, media().currentTime - (event.seekOffset || 10)); }, seekforward: event => { if (playable()) media().currentTime = Math.min(media().duration, media().currentTime + (event.seekOffset || 10)); } };
    for (const [name, handler] of Object.entries(handlers)) try { navigator.mediaSession.setActionHandler(name, handler); } catch {}
  }
  $('playlist-select').addEventListener('change', () => { remember(); deactivate(); library.selectedId = $('playlist-select').value; renderLibrary(); save(); restoreJob(); });
  $('playlist-name').addEventListener('input', () => { selected().name = $('playlist-name').value.slice(0, 100); $('playlist-select').selectedOptions[0].textContent = selected().name || '名前のないリスト'; edited(); });
  $('loop').addEventListener('change', () => { selected().loop = $('loop').checked; edited(); });
  $('new-playlist').addEventListener('click', () => { remember(); deactivate(); const list = M.newList('新しいプレイリスト ' + (library.playlists.length + 1)); library.playlists.push(list); library.selectedId = list.id; renderLibrary(); edited(); restoreJob(); });
  $('delete-playlist').addEventListener('click', () => {
    if (!confirm('このプレイリストと登録動画を削除しますか？')) return;
    deactivate(); library.playlists = library.playlists.filter(p => p.id !== library.selectedId);
    if (!library.playlists.length) library.playlists.push(M.newList());
    library.selectedId = library.playlists[0].id; library.cursor = null; renderLibrary(); edited(); restoreJob();
  });
  for (const id of ['video-url', 'video-title', 'start-time', 'end-time', 'video-volume']) $(id).addEventListener('input', () => {
    if (id === 'video-title') manualVersion++;
    if (id === 'video-volume') $('video-volume-value').value = $('video-volume').value + '%';
    captureDraft(); if (id === 'video-url') lookupTitle(true);
  });
  $('video-url').addEventListener('change', () => {
    try { const video = M.parseVideo($('video-url').value); if (!$('start-time').value && video.start !== null) $('start-time').value = M.formatTime(video.start); if (!$('end-time').value && video.end !== null) $('end-time').value = M.formatTime(video.end); captureDraft(); } catch {}
  });
  $('refresh-title').addEventListener('click', () => { captureDraft(); lookupTitle(true, true); });
  $('clip-form').addEventListener('submit', event => {
    event.preventDefault(); captureDraft();
    try {
      const list = selected(), clip = M.clipFromDraft(list.draft, list.draft.editingId), index = list.clips.findIndex(c => c.id === clip.id);
      if (index >= 0) list.clips[index] = clip; else list.clips.push(clip);
      if (!clip.title) window.YouTubeTitles.load(clip.videoId).then(title => { if (!list.clips.includes(clip) || clip.title) return; clip.title = title; if (selected() === list) { renderRows(); edited(); } else save(); }).catch(() => {});
      list.draft = M.blankDraft(); renderForm(); renderRows(); edited();
    } catch (error) { $('form-error').textContent = error.message; $('form-error').hidden = false; }
  });
  $('cancel-edit').addEventListener('click', () => { selected().draft = M.blankDraft(); renderForm(); save(); });
  function download(content, filename) {
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' })), link = document.createElement('a');
    link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  $('export').addEventListener('click', () => {
    if (recovery !== null) { download(recovery, 'Playlist-recovery.json'); recovery = null; message('元データを書き出しました。次回の編集から保存を再開します。'); return; }
    remember(); download(JSON.stringify(library, null, 2), 'Playlist.json');
  });
  $('import').addEventListener('change', async event => {
    const file = event.target.files[0]; if (!file) return;
    try {
      const next = M.validateLibrary(JSON.parse(await file.text())); if (!confirm('現在のリストをJSONの内容に置き換えますか？')) return;
      remember(); deactivate(); library = next; recovery = null; renderLibrary(); save(); await restoreJob(); message('JSONを読み込みました。再生データを作成してください。');
    } catch (error) { message('読み込めませんでした。' + error.message); }
    finally { event.target.value = ''; }
  });
  // Saving on visibility changes never pauses native media.
  document.addEventListener('visibilitychange', () => { if (document.hidden) remember(); });
  window.addEventListener('pagehide', () => remember());
  renderLibrary();
  if (connection?.key) $('connection-form').requestSubmit();
})();
