const database = new Promise((resolve, reject) => {
  const request = indexedDB.open('english-listening:' + new URL('.',location.href).pathname, 1);
  request.onupgradeneeded = () => request.result.createObjectStore('lessons');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export async function lessons(method, ...args) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('lessons', method === 'put' ? 'readwrite' : 'readonly');
    const request = tx.objectStore('lessons')[method](...args);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}
