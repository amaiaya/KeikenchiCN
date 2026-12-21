export const native = !!globalThis.showDirectoryPicker;
export const uid = () => crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2);
export function mergedFilename(type, date = new Date()) {
  const local = new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 19);
  return '合并-' + local.replace(/[-:]/g, '') + '+0800.' + type;
}
export function stamp(d = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    two(d.getMonth() + 1) +
    two(d.getDate()) +
    '-' +
    two(d.getHours()) +
    two(d.getMinutes()) +
    two(d.getSeconds())
  );
}
export const safe = (name) => name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || '轨迹';
export const stem = (name) => name.replace(/\.(fwss|kml|kwmap)$/i, '');
const dirs = new Map();
function dbHandle(id, dir) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('keikenchi-studio', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('folders');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('folders', dir ? 'readwrite' : 'readonly');
      const store = tx.objectStore('folders');
      const op = dir ? store.put(dir, id) : store.get(id);
      tx.oncomplete = () => {
        db.close();
        resolve(op.result);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
export async function register(dir) {
  for (const [id, other] of dirs) if (await dir.isSameEntry(other)) return id;
  const id = uid();
  dirs.set(id, dir);
  try {
    await dbHandle(id, dir);
  } catch {
    /* Private browsing: ask again when reopened. */
  }
  return id;
}
export async function directory(id) {
  if (!id || !native) return null;
  const dir = dirs.get(id) || (await dbHandle(id).catch(() => null));
  if (dir) dirs.set(id, dir);
  return dir;
}
export async function authorize(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return;
  if ((await handle.requestPermission(opts)) !== 'granted')
    throw Error(
      handle.kind === 'file' ? '镜像未获写入授权，请用「另存为」选择其他位置' : '目录未获得写入授权'
    );
}
export async function newFile(dir, name) {
  const ext = name.slice(name.lastIndexOf('.'));
  for (let n = 0; n < 10000; n++) {
    const candidate = n ? stem(name) + ' (' + n + ')' + ext : name;
    try {
      await dir.getFileHandle(candidate);
    } catch (e) {
      if (e.name === 'NotFoundError') return dir.getFileHandle(candidate, { create: true });
      if (e.name !== 'TypeMismatchError') throw e;
    }
  }
  throw Error('文件重名过多');
}
export async function write(handle, blob) {
  const stream = await handle.createWritable();
  try {
    await stream.write(blob);
    await stream.close();
  } catch (e) {
    await stream.abort().catch(() => {});
    throw e;
  }
}
export function download(name, blob) {
  const a = document.createElement('a');
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export function job(task, payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onerror = (e) => {
      worker.terminate();
      reject(Error(e.message || '文件处理失败'));
    };
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) reject(Error(data.error));
      else resolve(data.result);
    };
    worker.postMessage({ task, payload });
  });
}
