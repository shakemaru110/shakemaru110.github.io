'use strict';
globalThis.PlaylistOfflineDB = (() => {
  const NAME = 'playlist-offline-v1', CHUNK_BYTES = 2 * 1024 * 1024;
  let opened;
  function open() {
    if (opened) return opened;
    opened = new Promise((resolve, reject) => {
      const request = indexedDB.open(NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('items', { keyPath: 'id' });
        request.result.createObjectStore('chunks', { keyPath: ['id', 'index'] });
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('別のタブを閉じてから再試行してください。'));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); opened = null; };
        resolve(db);
      };
    }).catch(error => { opened = null; throw error; });
    return opened;
  }
  async function read(store, key) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).get(key);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
  }
  async function put(store, value) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('保存を中止しました。'));
    });
  }
  async function list() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const request = db.transaction('items').objectStore('items').getAll();
      request.onsuccess = () => resolve(request.result.filter(x => x.complete).sort((a,b) => b.savedAt - a.savedAt));
      request.onerror = () => reject(request.error);
    });
  }
  async function remove(id) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['items', 'chunks'], 'readwrite');
      tx.objectStore('items').delete(id);
      tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  }
  function range(header, size) {
    if (!header) return { start: 0, end: size - 1, partial: false };
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (!match[1] && !match[2])) throw new Error('Invalid range');
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) throw new Error('Invalid range');
    return { start, end, partial: true };
  }
  return { CHUNK_BYTES, open, list, remove, range, get: id => read('items', id), getChunk: (id,index) => read('chunks',[id,index]),
    putItem: item => put('items',item), putChunk: (id,index,blob) => put('chunks',{id,index,blob}) };
})();
