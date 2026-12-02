// Ciphertext only. The tab owns the checkpoint name and room key.
let database;
export function openStage() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('termrent-resume', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('expiry');
      request.result.createObjectStore('data');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}
async function transaction(action) {
  const db = await openStage();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['data', 'expiry'], 'readwrite');
    action(tx.objectStore('data'), tx.objectStore('expiry'));
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Storage interrupted'));
  });
}
const range = id => IDBKeyRange.bound([id, 0], [id, Infinity]);
export function checkpoint(id, index, stream, packets, expires) {
  return transaction((data, expiry) => {
    data.put({ stream, packets }, [id, index]);
    expiry.put(expires, id);
  });
}
export function discardStage(id) {
  return transaction((data, expiry) => { data.delete(range(id)); expiry.delete(id); });
}
export function sweepStages() {
  return transaction((data, expiry) => {
    const request = expiry.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.value <= Date.now()) { data.delete(range(cursor.key)); cursor.delete(); }
      cursor.continue();
    };
  });
}
export async function readBatch(id, index) {
  const db = await openStage();
  return new Promise((resolve, reject) => {
    const req = db.transaction('data').objectStore('data').get([id, index]);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
