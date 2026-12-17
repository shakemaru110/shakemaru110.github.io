'use strict';
window.PlaylistOffline = (() => {
  const DB = window.PlaylistOfflineDB;
  async function deadline(promise) {
    let timer;
    try { return await Promise.race([promise,new Promise((_,reject) => { timer = setTimeout(() => reject(new Error('端末の保存機能を準備できません。ページを再読み込みしてください。')),12000); })]); }
    finally { clearTimeout(timer); }
  }
  async function ready() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) throw new Error('端末への保存にはHTTPSのページが必要です。');
    if (navigator.serviceWorker.controller) {
      navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache:'none' }).catch(() => {});
      await deadline(DB.open()); return;
    }
    try { await deadline(navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })); }
    catch (error) { if (!navigator.serviceWorker.controller) throw error; }
    await deadline(navigator.serviceWorker.ready);
    if (!navigator.serviceWorker.controller) await new Promise((resolve,reject) => {
      const timer = setTimeout(() => { navigator.serviceWorker.removeEventListener('controllerchange', done); reject(new Error('ページを再読み込みしてから保存してください。')); },10000);
      function done() { clearTimeout(timer); navigator.serviceWorker.removeEventListener('controllerchange',done); resolve(); }
      navigator.serviceWorker.addEventListener('controllerchange',done);
      if (navigator.serviceWorker.controller) done();
    });
    await deadline(DB.open());
  }
  function url(item) { return new URL('./offline-media/'+item.id+'.'+(item.kind === 'audio' ? 'm4a' : 'mp4'),location.href).href; }
  async function store(source, metadata, signal, onProgress) {
    await ready();
    try { await navigator.storage?.persist?.(); } catch {}
    const response = await fetch(source, { credentials:'omit', cache:'no-store', signal });
    if (!response.ok || !response.body || !/^(audio|video)\/mp4/.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      throw new Error('再生データを取得できません。サーバーに再接続してから保存してください。');
    }
    const expected = Number(response.headers.get('content-length')) || 0;
    const estimate = await navigator.storage?.estimate?.();
    if (expected && estimate?.quota && estimate.quota - (estimate.usage || 0) < expected * 1.1) {
      await response.body.cancel();
      throw new Error('保存容量が足りません。不要な端末保存を削除するか、ファイルとして保存してください。');
    }
    const item = { ...metadata, id:crypto.randomUUID(), size:0, complete:false, savedAt:Date.now(), mime:metadata.kind === 'audio' ? 'audio/mp4' : 'video/mp4' };
    let reader;
    try {
      await DB.putItem(item);
      reader = response.body.getReader();
      let buffer = new Uint8Array(DB.CHUNK_BYTES), filled = 0, index = 0, received = 0;
      while (true) {
        if (signal?.aborted) throw new DOMException('Cancelled','AbortError');
        const { value, done } = await reader.read(); if (done) break;
        let offset = 0;
        while (offset < value.length) {
          const take = Math.min(buffer.length - filled,value.length - offset);
          buffer.set(value.subarray(offset,offset+take),filled); filled += take; offset += take; received += take;
          if (filled === buffer.length) {
            await DB.putChunk(item.id,index++,new Blob([buffer]));
            buffer = new Uint8Array(DB.CHUNK_BYTES); filled = 0;
          }
        }
        onProgress?.(received,expected);
      }
      if (signal?.aborted) throw new DOMException('Cancelled','AbortError');
      if (!received || (expected && received !== expected)) throw new Error('保存が完了していません。もう一度保存してください。');
      if (filled) await DB.putChunk(item.id,index++,new Blob([buffer.slice(0,filled)]));
      item.size = received; item.chunks = index; item.complete = true;
      await DB.putItem(item); return item;
    } catch (error) {
      await reader?.cancel().catch(() => {});
      await DB.remove(item.id).catch(() => {});
      if (error.name === 'QuotaExceededError') throw new Error('保存容量が足りません。ファイルとして保存してください。');
      throw error;
    }
  }
  return { ready, store, url, list:DB.list, remove:DB.remove };
})();
