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

export async function importPack(file, tracks, notify) {
  let offset = 0;
  function chunk(size) {
    if (!Number.isSafeInteger(size) || size <= 0 || offset + size > file.size) throw Error('资料包不完整');
    const start = offset;
    offset += size;
    return file.slice(start, offset);
  }
  if (await chunk(8).text() !== 'LISTEN01') throw Error('请选择 .listen 资料包');
  while (offset < file.size) {
    const length = new DataView(await chunk(4).arrayBuffer()).getUint32(0, true);
    if (length > 5000000) throw Error('字幕数据异常');
    const {id, docs, size} = JSON.parse(await chunk(length).text());
    if (!tracks.has(id) || !docs.words?.cues?.length || size > 50000000) throw Error('资料与目录不匹配');
    const audio = await chunk(size).arrayBuffer();
    await lessons('put', {audio, docs}, id);
    notify(id);
  }
}
