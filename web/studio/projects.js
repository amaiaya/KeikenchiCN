import { authorize, write, download, safe, stem } from './files.js';

// Keep browser-only mirrors separate from directory permissions and file downloads.
function localStore(mode, operation) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('keikenchi-mirrors', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('projects');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('projects', mode);
        const result = operation(tx.objectStore('projects'));
        tx.oncomplete = () => resolve(result.result);
        tx.onabort = () => reject(tx.error);
      } catch (e) {
        reject(e);
      } finally {
        db.close();
      }
    };
  });
}

export const localNames = () => localStore('readonly', (store) => store.getAllKeys());
export async function localFile(name) {
  const bytes = await localStore('readonly', (store) => store.get(name));
  if (!bytes) throw Error('此浏览器中找不到该镜像');
  return new File([bytes], name);
}

export const projectPicker = {
  id: 'keikenchi-project',
  types: [{ description: '轨迹工作区', accept: { 'application/octet-stream': ['.kwmap'] } }],
};

// A filename alone never grants write access. Only return a new destination once
// the file has been closed or the IndexedDB transaction has committed.
export async function saveProject({ current, as, name, chooseLocal, pack }) {
  let target = as ? null : current;
  if (target?.requestPermission) await authorize(target);
  if (!target && globalThis.showSaveFilePicker) {
    target = await globalThis.showSaveFilePicker({
      ...projectPicker,
      suggestedName: name,
      ...(current?.kind === 'file' ? { startIn: current } : {}),
    });
    if (!/\.kwmap$/i.test(target.name)) throw Error('工作区应保存为 .kwmap 文件');
  }
  if (!target) {
    const choice = await chooseLocal(name);
    const filename = safe(stem(choice.name.trim())) + '.kwmap';
    if (choice.download) {
      download(filename, await pack());
      return null;
    }
    if ((await localNames()).includes(filename) && !confirm('覆盖此浏览器中的「' + filename + '」？'))
      throw new DOMException('取消', 'AbortError');
    target = { name: filename, local: true };
  }
  const blob = await pack();
  try {
    if (target.local) {
      const bytes = await blob.arrayBuffer();
      await localStore('readwrite', (store) => store.put(bytes, target.name));
    } else await write(target, blob);
  } catch (e) {
    throw Error('镜像未保存，请尝试「另存为」。' + e.message);
  }
  return target;
}
