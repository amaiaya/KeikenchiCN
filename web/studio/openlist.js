import { icon } from './ui.js';

const $ = (name) => document.getElementById('cloud' + name);
const mirror = (name) => /\.kwmap$/i.test(name);
const pathOf = (item) => item.parts.join('/');
const sort = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

async function request(action, data, signal) {
  const response = await fetch('../api/studio/openlist/' + action, {
    method: 'POST', headers: { 'X-Keikenchi': 'openlist', 'Content-Type': 'application/json' },
    body: JSON.stringify(data), signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw Error(error?.error || '无法访问 OpenList，请用本机 web/serve.py 打开工作区。');
  }
  return response;
}

export function bindOpenList(importFiles) {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) return;
  const dialog = $('Dialog'), list = $('List'), search = $('Search');
  const selected = new Map();
  let folder = [], rows = [], task = null, downloading = false;

  function controls() {
    const project = [...selected.values()].some(item => mirror(item.name));
    $('Accept').textContent = project ? '打开镜像' : '导入图层';
    $('Accept').disabled = !selected.size || !!task;
    $('Clear').disabled = !selected.size || !!task;
    search.disabled = !!task;
    $('Count').textContent = '已选 ' + selected.size;
    $('Selected').hidden = !selected.size;
    $('Chips').replaceChildren(...[...selected.values()].map(item => {
      const remove = document.createElement('button');
      remove.textContent = '×  ' + pathOf(item);
      remove.title = '移除 ' + pathOf(item);
      remove.disabled = downloading;
      remove.onclick = () => { selected.delete(pathOf(item)); render(); };
      return remove;
    }));
    for (const box of list.querySelectorAll('input')) {
      box.checked = selected.has(box.value);
      box.disabled = downloading || (!box.checked && selected.size > 0 && (project || mirror(box.value)));
    }
    for (const el of dialog.querySelectorAll('nav button, #cloudList button, #cloudRefresh')) {
      el.disabled = downloading;
    }
  }

  function render() {
    list.replaceChildren();
    const query = search.value.trim().toLowerCase();
    for (const item of rows) {
      if (!item.name.toLowerCase().includes(query)) continue;
      const el = document.createElement(item.folder ? 'button' : 'label');
      if (item.folder) {
        el.append(icon('open'));
        el.onclick = () => browse(item.parts);
      } else {
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = pathOf(item);
        box.onchange = () => {
          if (box.checked) selected.set(box.value, item);
          else selected.delete(box.value);
          controls();
        };
        el.append(box);
      }
      const name = document.createElement('span');
      name.textContent = item.name;
      const detail = document.createElement('small');
      detail.textContent = item.folder ? '›' : item.size < 1048576
        ? Math.ceil(item.size / 1024) + ' KB' : (item.size / 1048576).toFixed(1) + ' MB';
      el.append(name, detail);
      list.append(el);
    }
    $('Status').textContent = list.childElementCount
      ? '可跨目录勾选多个 FWSS、KML，或单独打开一个镜像。云端文件只读。'
      : query ? '没有匹配项。' : '此目录没有子目录或可导入的文件。';
    controls();
  }

  async function browse(parts) {
    task?.abort();
    const current = task = new AbortController();
    folder = parts;
    rows = [];
    search.value = '';
    list.replaceChildren();
    $('Path').replaceChildren(...['坚果云', ...folder].map((name, i) => {
      const btn = document.createElement('button');
      btn.textContent = name;
      btn.onclick = () => browse(parts.slice(0, i));
      return btn;
    }));
    $('Status').textContent = '正在读取目录…';
    controls();
    try {
      const data = await (await request('list', { parts }, current.signal)).json();
      if (task !== current) return;
      rows = data.map(item => ({ ...item, parts: [...parts, item.name] }));
      const newestFirst = parts.includes('Snapshots');
      rows.sort((a, b) => Number(b.folder) - Number(a.folder) || b.time - a.time ||
        (newestFirst ? sort.compare(b.name, a.name) : sort.compare(a.name, b.name)));
      render();
      list.scrollTop = 0;
    } catch (err) {
      if (task === current) $('Status').textContent = err.message;
    } finally {
      if (task === current) { task = null; controls(); }
    }
  }

  $('Accept').onclick = async () => {
    if (task || !selected.size) return;
    const current = task = new AbortController();
    downloading = true;
    controls();
    const files = [];
    try {
      const folders = [];
      for (const { parts, name, size } of selected.values()) {
        $('Status').textContent = '正在读取 ' + (files.length + 1) + '/' + selected.size + ' · ' + name;
        const response = await request('file', { parts, size }, current.signal);
        const blob = await response.blob();
        if (task !== current) return;
        if (blob.size !== size) throw Error('文件下载不完整，请重试。');
        files.push(new File([blob], name));
        folders.push(parts.find(part => /\.fwdb$/i.test(part))?.slice(0, -5));
      }
      dialog.close();
      importFiles(files, folders);
    } catch (err) {
      if (task === current) $('Status').textContent = err.message;
    } finally {
      if (task === current) { task = null; downloading = false; controls(); }
    }
  };
  $('Refresh').onclick = () => browse(folder);
  $('Clear').onclick = () => { selected.clear(); render(); };
  search.oninput = render;
  $('Cancel').onclick = () => dialog.close();
  dialog.onclose = () => {
    task?.abort();
    task = null;
    downloading = false;
    selected.clear();
    $('Selected').open = false;
  };
  for (const button of [$('Start'), $('Files')]) {
    button.hidden = false;
    button.onclick = () => {
      dialog.showModal();
      browse(folder);
    };
  }
}
