import { amapLayer } from './amap.js';
import { saveProject, projectPicker, localNames, localFile } from './projects.js';
import { icon, preview } from './ui.js';
import { bindOpenList } from './openlist.js';
import {
  job,
  native,
  register,
  directory,
  authorize,
  newFile,
  write,
  download,
  safe,
  stem,
  uid,
  stamp,
  mergedFilename,
} from './files.js';
import { parseKml, isGridKml } from './formats.js';
import { renderLayer, locate } from './map.js';
import { editor } from './edit.js';

const $ = (id) => document.getElementById(id);
const number = (n) => n.toLocaleString('zh-CN');
const colors = ['#2563eb', '#ea7215', '#009b81', '#8b51d1', '#b33b53', '#147995'];
const map = L.map('map', {
  zoomControl: false,
  maxZoom: 22,
  minZoom: 2,
  zoomAnimation: false,
  maxBounds: [
    [-85.05113, -180],
    [85.05113, 180],
  ],
  maxBoundsViscosity: 1,
}).setView([34, 113], 5);
$('zoomIn').onclick = () => map.zoomIn();
$('zoomOut').onclick = () => map.zoomOut();
$('startBlank').onclick = () => $('blank').click();
const bases = {
  amap: [null, '地图数据 © 高德地图'],
  'amap-sat': [null, '影像 © 高德地图'],
  osm: [
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  ],
  sat: [
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    'Tiles © Esri, Maxar, Earthstar Geographics',
  ],
};
let base;
const railPane = map.createPane('railway');
railPane.style.zIndex = 250;
railPane.style.pointerEvents = 'none';
// Keep the full transparent Standard tiles, including ORM's own labels.
const railway = L.tileLayer('https://tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', {
  pane: 'railway',
  noWrap: true,
  minZoom: 2,
  maxNativeZoom: 19,
  maxZoom: 22,
  updateWhenIdle: true,
  attribution:
    '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a> · ' +
    '<a href="https://www.openrailwaymap.org/">OpenRailwayMap</a> ' +
    '<a href="https://creativecommons.org/licenses/by-sa/2.0/">CC BY-SA 2.0</a>',
});
function toggleRail() {
  if ($('railway').checked) railway.addTo(map);
  else railway.remove();
}
function basemap() {
  base?.remove();
  const id = $('source').value;
  const source = bases[id];
  if (!source) return;
  const options = { maxNativeZoom: 19, maxZoom: 22, noWrap: true, attribution: source[1] };
  base = source[0] ? L.tileLayer(source[0], options) : amapLayer(id === 'amap-sat', source[1]);
  base.addTo(map);
}
basemap();
map.on(
  'mousemove',
  (e) => ($('position').textContent = 'WGS84  ' + e.latlng.lat.toFixed(6) + ', ' + e.latlng.lng.toFixed(6))
);
map
  .on('zoomend', () => {
    $('zoom').textContent = 'Z ' + map.getZoom();
    $('zoomIn').disabled = map.getZoom() >= map.getMaxZoom();
    $('zoomOut').disabled = map.getZoom() <= map.getMinZoom();
  })
  .fire('zoomend');
function drawer(open) {
  $('drawer').classList.toggle('open', open);
  $('shade').hidden = !open;
  $('toggle').setAttribute('aria-expanded', String(open));
  $('toggle').querySelector('span').textContent = open ? '收起' : '图层';
}
$('toggle').onclick = () => drawer($('shade').hidden);
$('shade').onclick = () => drawer(false);
let timer;
function notify(text, error = false) {
  $('status').textContent = text;
  $('status').title = text;
  $('notice').hidden = false;
  $('notice').textContent = text;
  clearTimeout(timer);
  timer = setTimeout(() => ($('notice').hidden = true), error ? 10000 : 4300);
}
$('notice').onclick = () => ($('notice').hidden = true);
let running = false;
function progress(text) {
  $('busy').querySelector('b').textContent = text;
}
async function perform(text, fn) {
  if (running) return;
  running = true;
  progress(text);
  $('busy').hidden = false;
  try {
    await fn();
  } catch (e) {
    if (e.name !== 'AbortError') notify(e.message || String(e), true);
  } finally {
    running = false;
    $('busy').hidden = true;
  }
}
const action = (id, text, fn) => ($(id).onclick = () => perform(text, fn));
function choose(title, options, multiple = false, text = '') {
  return new Promise((resolve, reject) => {
    const dialog = $('picker');
    $('pickTitle').textContent = title;
    $('pickText').textContent = text;
    $('options').replaceChildren();
    $('pickAll').hidden = !multiple;
    const inputs = options.map((option, i) => {
      const label = document.createElement('label'),
        input = document.createElement('input');
      input.type = multiple ? 'checkbox' : 'radio';
      input.name = 'choice';
      input.checked = i === 0 && (!multiple || options.length === 1);
      label.append(input, document.createTextNode(option));
      $('options').append(label);
      return input;
    });
    const update = () => ($('accept').disabled = !inputs.some((el) => el.checked));
    $('options').onchange = update;
    update();
    $('pickAll').onclick = () => {
      const on = !inputs.every((el) => el.checked);
      for (const input of inputs) input.checked = on;
      update();
    };
    dialog.returnValue = '';
    dialog.onclose = () => {
      if (dialog.returnValue !== 'ok') return reject(new DOMException('取消', 'AbortError'));
      const indices = inputs.flatMap((el, i) => (el.checked ? [i] : []));
      resolve(multiple ? indices : indices[0]);
    };
    dialog.showModal();
  });
}

let layers = [],
  active = null,
  mirror = null,
  mirrorName = '',
  dirty = false;
const undo = [],
  redo = [],
  checked = new Set(),
  drawn = new Map();
const current = () => layers.find((l) => l.id === active);
const visible = () => layers.filter((l) => l.visible);
function syncHistory(draft, draftRedo) {
  $('undo').disabled = !undo.length && !draft;
  $('redo').disabled = !redo.length && !draftRedo;
}
const edit = editor(map, current, (patch) => update(active, patch), notify, syncHistory);
const snapshot = () => ({ layers, active, a: $('a').value, b: $('b').value, compare: $('compare').checked });
function title() {
  $('project').textContent = (dirty ? '● ' : '') + (mirrorName || '未命名');
  $('project').title = mirrorName;
  $('save').title = mirror
    ? '保存到' + (mirror.local ? '此浏览器 · ' : '文件 · ') + mirror.name + ' (Ctrl + S)'
    : '选择镜像保存位置 (Ctrl + S)';
}
function change(next, id = active) {
  undo.push(snapshot());
  if (undo.length > 36) undo.shift();
  redo.length = 0;
  layers = next;
  active = id;
  dirty = true;
  refresh();
}
function update(id, patch) {
  change(layers.map((l) => (l.id === id ? { ...l, ...patch } : l)));
}
function historyStep(forward) {
  if (edit.step(forward)) return;
  if (edit.pending) return;
  const from = forward ? redo : undo,
    to = forward ? undo : redo;
  if (!from.length) return;
  edit.reset();
  to.push(snapshot());
  const entry = from.pop();
  layers = entry.layers;
  active = entry.active;
  dirty = true;
  refresh(entry);
}
function layer(type, name, index = layers.length) {
  return {
    id: uid(),
    type,
    name,
    color: colors[index % colors.length],
    visible: true,
    locked: false,
    opacity: 0.92,
    pathWidth: 3,
    ...(type === 'fwss' ? { grid: new Map(), count: 0 } : { features: [] }),
  };
}
function add(items) {
  settle();
  edit.reset();
  change([...items, ...layers], items[0].id);
}
function stats(l) {
  if (l.grid) return number(l.count) + ' 点';
  let lines = 0,
    points = 0;
  for (const f of l.features)
    if (f.coords.length === 1) points++;
    else lines++;
  return number(points) + ' 点 · ' + number(lines) + ' 线';
}
function button(glyph, tip, fn) {
  const b = document.createElement('button');
  b.append(icon(glyph));
  b.title = tip;
  b.setAttribute('aria-label', tip);
  b.onclick = (e) => {
    e.stopPropagation();
    fn();
  };
  return b;
}
function select(id) {
  if (active === id) return;
  if (edit.pending && !confirm('切换图层会放弃未写入的节点，继续？')) return;
  edit.reset();
  active = id;
  refresh();
}
function listRow(l) {
  const row = document.createElement('div');
  row.className = 'layer' + (l.id === active ? ' selected' : '');
  row.draggable = true;
  row.ondragstart = (e) => {
    e.dataTransfer.setData('application/x-trajectory-layer', l.id);
    e.dataTransfer.effectAllowed = 'move';
  };
  row.ondragover = (e) => {
    if (!e.dataTransfer.types.includes('application/x-trajectory-layer')) return;
    e.preventDefault();
    row.classList.add('target');
  };
  row.ondragleave = () => row.classList.remove('target');
  row.ondrop = (e) => {
    const id = e.dataTransfer.getData('application/x-trajectory-layer');
    row.classList.remove('target');
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    const origin = layers.find((item) => item.id === id);
    if (!origin || origin === l) return;
    const next = layers.filter((item) => item !== origin);
    next.splice(layers.indexOf(l), 0, origin);
    change(next);
  };
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = checked.has(l.id);
  check.title = '加入批量另存';
  check.onclick = (e) => {
    e.stopPropagation();
    if (check.checked) checked.add(l.id);
    else checked.delete(l.id);
    batchState();
  };
  check.setAttribute('aria-label', '批量另存 ' + l.name);
  const text = document.createElement('div');
  text.className = 'title';
  const label = document.createElement('strong');
  label.textContent = l.name;
  label.title = l.name + ' · 双击重命名';
  const info = document.createElement('small');
  info.textContent = l.type.toUpperCase() + ' · ' + stats(l) + (l.visible ? '' : ' · 已隐藏');
  text.append(label, info);
  const toggle = (patch) => {
    if (l.id === active) {
      if (edit.pending && !confirm('放弃尚未写入的连线？')) return;
      edit.reset();
    }
    update(l.id, patch);
  };
  const lock = button(l.locked ? 'lock' : 'unlock', l.locked ? '解锁编辑' : '锁定编辑', () =>
    toggle({ locked: !l.locked })
  );
  lock.className = l.locked ? 'lock locked' : 'lock';
  row.append(
    check,
    button(l.visible ? 'eye' : 'hide', l.visible ? '隐藏' : '显示', () => toggle({ visible: !l.visible })),
    preview(l),
    text,
    lock
  );
  row.children[1].className = 'eye';
  row.onclick = () => select(l.id);
  text.ondblclick = () => rename(l);
  return row;
}
function rename(l) {
  const name = prompt('图层名称', l.name)?.trim();
  if (name) update(l.id, { name });
}
function batchState() {
  const n = layers.filter((l) => checked.has(l.id)).length;
  $('batch').disabled = !n;
  $('batch').textContent = (native ? '分别另存已选' : '打包下载已选') + ' (' + n + ')';
  $('checkAll').textContent = n && n === layers.length ? '取消全选' : '全选';
}
function paint() {
  for (const [id, item] of drawn) {
    if (!layers.some((l) => l.id === id && l.visible)) {
      item.obj.remove();
      drawn.delete(id);
    }
  }
  layers.forEach((l, i) => {
    if (!l.visible) return;
    const pane = 'data-' + l.id;
    const node = map.getPane(pane) || map.createPane(pane);
    node.style.zIndex = String(390 - i);
    node.style.pointerEvents = 'none';
    const old = drawn.get(l.id);
    if (old?.layer === l) return;
    if (
      old &&
      (l.grid || l.features) === (old.layer.grid || old.layer.features) &&
      l.color === old.layer.color &&
      l.opacity === old.layer.opacity
    ) {
      if (l.pathWidth !== old.layer.pathWidth) old.obj.setPathWidth(l.pathWidth ?? 3);
      old.layer = l;
      return;
    }
    old?.obj.remove();
    drawn.set(l.id, { layer: l, obj: renderLayer(map, l, pane) });
  });
}
map.createPane('difference').style.zIndex = 410;
map.getPane('difference').style.pointerEvents = 'none';
let diffObject,
  diffKey = [],
  generation = 0;
async function compare() {
  const a = layers.find((l) => l.id === $('a').value),
    b = layers.find((l) => l.id === $('b').value);
  const enabled = $('compare').checked;
  const first = a?.grid || a?.features,
    second = b?.grid || b?.features;
  if (enabled && diffKey[0] === first && diffKey[1] === second) {
    diffObject?.setPathWidth(Math.max(3, a?.pathWidth ?? 3));
    return;
  }
  const token = ++generation;
  diffObject?.remove();
  diffObject = null;
  diffKey = [];
  $('diffCount').textContent = '';
  if (!enabled) return;
  if (!a || !b || a === b) {
    $('diffCount').textContent = '请选择两个不同图层';
    return;
  }
  diffKey = [first, second];
  $('diffCount').textContent = '正在比对网格…';
  try {
    // Coalesce repeated brush edits before copying large snapshots into a worker.
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (token !== generation) return;
    const data = await job('compare', [a, b]);
    if (token !== generation) return;
    $('diffCount').textContent = '仅 A 独有 · ' + number(data.count) + ' 个网格点';
    const pathWidth = Math.max(3, layers.find((l) => l.id === $('a').value)?.pathWidth ?? 3);
    diffObject = renderLayer(map, { ...data, color: '#ff1964', opacity: 1, pathWidth }, 'difference');
  } catch (e) {
    if (token === generation) {
      diffKey = [];
      $('diffCount').textContent = e.message;
    }
  }
}
function refresh(prefs = snapshot()) {
  title();
  paint();
  $('welcome').hidden = !!layers.length;
  $('hint').hidden = !layers.length;
  $('total').textContent = layers.length;
  $('layers').replaceChildren(...layers.map(listRow));
  $('checkAll').disabled = !layers.length;
  $('props').hidden = !current();
  const l = current();
  if (l) {
    $('alpha').value = l.opacity * 100;
    $('opacity').textContent = $('alpha').value + '%';
    $('color').value = l.color;
    $('pathWidth').value = l.pathWidth ?? 3;
    widthSample(l.color);
    $('binding').textContent = l.folder || '未绑定';
    $('up').disabled = layers[0] === l;
    $('down').disabled = layers.at(-1) === l;
    $('delete').disabled = l.locked;
    if ($('format').dataset.active !== active) {
      $('format').value = l.type;
      $('format').dataset.active = active;
    }
  }
  syncHistory(edit.pending, edit.draftRedo);
  $('single').disabled = !l;
  $('merged').disabled = $('merge').disabled = $('fit').disabled = !visible().length;
  for (const id of ['a', 'b']) {
    $(id).replaceChildren(...layers.map((l) => new Option(l.name, l.id)));
    if (layers.some((l) => l.id === prefs[id])) $(id).value = prefs[id];
    else if (id === 'b' && layers.length > 1) $(id).value = layers.find((l) => l.id !== $('a').value).id;
    $(id).disabled = layers.length < 2;
  }
  if (layers.length > 1 && $('a').value === $('b').value) {
    $('a').value = layers[0].id;
    $('b').value = layers[1].id;
  }
  $('swap').disabled = $('compare').disabled = layers.length < 2;
  $('compare').checked = !!prefs.compare && layers.length >= 2;
  batchState();
  compare();
}
$('swap').onclick = () => {
  const a = $('a').value;
  $('a').value = $('b').value;
  $('b').value = a;
  compare();
};
for (const id of ['a', 'b', 'compare'])
  $(id).onchange = () => {
    if (id !== 'compare' && $('a').value === $('b').value) {
      const opposite = id === 'a' ? 'b' : 'a';
      $(opposite).value = layers.find((l) => l.id !== $(id).value).id;
    }
    compare();
  };
$('source').onchange = () => {
  basemap();
  dirty = true;
  title();
};
$('railway').onchange = () => {
  toggleRail();
  dirty = true;
  title();
};
railway.on('tileerror', () => {
  if (map.hasLayer(railway) && $('notice').hidden)
    notify('部分 OpenRailwayMap 瓦片未能加载，请检查网络或稍后重试');
});
$('undo').onclick = () => historyStep(false);
$('redo').onclick = () => historyStep(true);
$('fit').onclick = () => locate(map, visible());
$('locate').onclick = () => {
  drawer(false);
  locate(map, [current()]);
};
$('rename').onclick = () => rename(current());
$('color').onchange = (e) => update(active, { color: e.target.value });
$('alpha').oninput = (e) => ($('opacity').textContent = e.target.value + '%');
$('alpha').onchange = (e) => update(active, { opacity: e.target.value / 100 });
function widthSample(color) {
  const value = $('pathWidth').value;
  $('widthValue').value = value + ' px';
  $('widthPreview').style.color = color;
  $('widthPreview').style.height = value + 'px';
}
let widthFrame;
$('pathWidth').oninput = () => {
  widthSample(current().color);
  cancelAnimationFrame(widthFrame);
  widthFrame = requestAnimationFrame(() => {
    const width = Number($('pathWidth').value);
    drawn.get(active)?.obj.setPathWidth(width);
    if (active === $('a').value) diffObject?.setPathWidth(Math.max(3, width));
  });
};
$('pathWidth').onchange = () => {
  cancelAnimationFrame(widthFrame);
  const pathWidth = Number($('pathWidth').value);
  if (pathWidth !== (current().pathWidth ?? 3)) update(active, { pathWidth });
};
$('delete').onclick = () => {
  if (!current() || current().locked || !confirm('从工作区移除「' + current().name + '」？源文件不变。'))
    return;
  edit.reset();
  const next = layers.filter((l) => l.id !== active);
  change(next, next[0]?.id || null);
};
$('copy').onclick = () => {
  settle();
  const l = current();
  add([{ ...l, id: uid(), name: l.name + ' 副本', source: null, locked: false }]);
};
for (const [id, delta] of [
  ['up', -1],
  ['down', 1],
])
  $(id).onclick = () => {
    const next = layers.slice(),
      index = next.indexOf(current());
    next.splice(index, 1);
    next.splice(index + delta, 0, current());
    change(next);
  };
$('checkAll').onclick = () => {
  const all = layers.every((l) => checked.has(l.id));
  checked.clear();
  if (!all) for (const l of layers) checked.add(l.id);
  refresh();
};
action('blank', '新建图层', async () => {
  const type = (await choose('新建空白图层', ['FWSS · 网格轨迹', 'KML · 独立点与折线'])) ? 'kml' : 'fwss';
  add([layer(type, '新图层 ' + (layers.length + 1))]);
  drawer(false);
});
action('merge', '正在合并可见图层', async () => {
  settle();
  const input = visible();
  const type = input.every((l) => l.features) ? 'kml' : 'fwss';
  const data = type === 'kml' ? { features: input.flatMap((l) => l.features) } : await job('merge', input);
  const merged = { ...layer(type, '合并图层'), ...data };
  edit.reset();
  change([merged, ...layers.map((l) => (l.visible ? { ...l, visible: false } : l))], merged.id);
  notify('已创建 ' + type.toUpperCase() + ' 图层，原图层已隐藏，可撤销');
});

const allowed = (name) => /\.(kml|fwss)$/i.test(name);
const pickDirectory = () => showDirectoryPicker({ mode: 'read', id: 'trajectory' });
function projectData() {
  return {
    ...snapshot(),
    base: $('source').value,
    railway: $('railway').checked,
    center: map.getCenter(),
    zoom: map.getZoom(),
  };
}
function settle() {
  if (edit.pending) edit.finish();
  if (edit.pending) throw Error('请先完成或取消当前连线');
}
function chooseLocal(name) {
  return new Promise((resolve, reject) => {
    const dialog = $('saveLocation');
    $('mirrorName').value = name;
    dialog.returnValue = '';
    dialog.onclose = () => {
      if (!['local', 'download'].includes(dialog.returnValue))
        return reject(new DOMException('取消', 'AbortError'));
      resolve({ name: $('mirrorName').value, download: dialog.returnValue === 'download' });
    };
    dialog.showModal();
  });
}
async function save(as = false) {
  const name = mirrorName || safe(stem(layers.find((l) => l.source)?.source || '轨迹工作区')) + '.kwmap';
  const target = await saveProject({
    current: mirror,
    as,
    name,
    chooseLocal,
    pack() {
      settle();
      progress('正在打包工作区镜像…');
      return job('save', projectData());
    },
  });
  if (!target) {
    notify('已请求下载副本，请确认下载完成。当前保存位置未改变。');
    return;
  }
  mirror = target;
  mirrorName = target.name;
  dirty = false;
  title();
  notify((target.local ? '已保存到此浏览器 · ' : '已保存镜像 · ') + mirrorName);
}
async function openProject(file, handle) {
  if ((dirty || edit.pending) && !confirm('打开镜像会替换当前未保存的工作区，继续？')) return;
  const p = await job('open', new Uint8Array(await file.arrayBuffer()));
  if (
    !p.center ||
    !Number.isFinite(p.center.lat) ||
    !Number.isFinite(p.center.lng) ||
    !Number.isFinite(p.zoom)
  )
    throw Error('镜像中的地图视野无效');
  edit.reset();
  edit.tool('pan');
  undo.length = redo.length = 0;
  checked.clear();
  layers = p.layers;
  active = layers.some((l) => l.id === p.active) ? p.active : layers[0]?.id || null;
  mirror = handle;
  mirrorName = file.name;
  dirty = false;
  $('source').value = Object.hasOwn(bases, p.base) ? p.base : 'none';
  railway.remove();
  base?.remove();
  map.setView(p.center, p.zoom, { animate: false });
  basemap();
  $('railway').checked = p.railway === true;
  toggleRail();
  refresh(p);
  drawer(false);
  notify('已恢复 ' + layers.length + ' 个图层');
}
async function open() {
  if (!window.showOpenFilePicker || !window.showSaveFilePicker) {
    const names = await localNames().catch(() => []);
    if (names.length) {
      const i = await choose(
        '打开镜像',
        ['选择设备上的文件', ...names],
        false,
        '也可以打开此浏览器中保存的镜像'
      );
      if (i) {
        const name = names[i - 1];
        return openProject(await localFile(name), { name, local: true });
      }
    }
    if (!window.showOpenFilePicker) {
      $('projectInput').click();
      return;
    }
  }
  const [handle] = await showOpenFilePicker(projectPicker);
  if (!/\.kwmap$/i.test(handle.name)) throw Error('请打开 .kwmap 镜像');
  await openProject(await handle.getFile(), handle);
}
async function importFiles(files, dir, databases = []) {
  if (!files.length) return;
  if (files.length === 1 && /\.kwmap$/i.test(files[0].name)) return openProject(files[0], null);
  if (!files.every((f) => allowed(f.name)))
    throw Error('只接受 FWSS、KML 或单个 .kwmap 镜像，不能导入同步 ZIP');
  const folderId = dir ? await register(dir) : null;
  const items = [];
  for (const file of files) {
    progress('读取 ' + file.name);
    const isKml = /\.kml$/i.test(file.name);
    const pointFile = isKml && (await isGridKml(file));
    const large = pointFile && file.size > 10 * 1024 * 1024;
    const choices = [
      '保留 KML · 可逐个调整节点，保留单点和折线',
      '转换为 FWSS · 将线段填到网格，失去节点与路径顺序',
    ];
    if (large) choices.reverse();
    const vector =
      isKml &&
      (await choose(
        file.name,
        choices,
        false,
        large ? '大型网格点文件，建议分块转为 FWSS。保留 KML 可能耗尽内存。' : '选择导入方式'
      )) === (large ? 1 : 0);
    const type = vector ? 'kml' : 'fwss';
    let data;
    try {
      if (pointFile && !vector) data = await job('points', file);
      else if (isKml) {
        const features = parseKml(await file.text());
        data = vector ? { features } : await job('read', features);
      } else data = await job('read', new Uint8Array(await file.arrayBuffer()));
    } catch (e) {
      throw Error(file.name + ' · ' + e.message);
    }
    const database = databases[items.length];
    const name = database ? database + ' · ' + stem(file.name) : stem(file.name);
    items.push({
      ...layer(type, name, layers.length + items.length),
      ...data,
      source: file.name,
      folder: dir?.name,
      folderId,
    });
  }
  add(items);
  drawer(false);
  locate(map, items);
  notify('已导入 ' + items.length + ' 层，点「保存」' + (mirror ? '更新镜像' : '选择镜像保存位置'));
}
async function folderImport(dir) {
  const handles = [];
  for await (const h of dir.values()) if (h.kind === 'file' && allowed(h.name)) handles.push(h);
  handles.sort((a, b) => a.name.localeCompare(b.name));
  if (!handles.length) throw Error('此目录没有 .fwss 或 .kml 文件');
  const indexes = await choose(
    '从 ' + dir.name + ' 导入',
    handles.map((h) => h.name),
    true,
    '每个文件独立成层。导入时不会写入文件。'
  );
  await importFiles(await Promise.all(indexes.map((i) => handles[i].getFile())), dir);
}
action('folder', '等待选择目录', async () => folderImport(await pickDirectory()));
bindOpenList((files, databases) => perform('导入坚果云文件', () => importFiles(files, null, databases)));
$('start').onclick = () => $('folder').click();
$('files').onclick = $('startFile').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => {
  const files = Array.from(e.target.files);
  e.target.value = '';
  perform('导入图层', () => importFiles(files, null));
};
$('projectInput').onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) perform('打开镜像', () => openProject(file, null));
};
action('relink', '绑定目录', async () => {
  const dir = await pickDirectory();
  const id = await register(dir);
  const old = current().folderId;
  change(
    layers.map((l) =>
      l === current() || (old && l.folderId === old) ? { ...l, folder: dir.name, folderId: id } : l
    )
  );
  notify('已绑定批量另存目录 · ' + dir.name);
});
action('save', '保存镜像', () => save());
action('saveAs', '另存镜像', () => save(true));
action('open', '打开镜像', open);
function exportName(l) {
  return safe(stem(l.source || l.name)) + '.' + l.type;
}
async function exportLayers(items, merged) {
  const type = $('format').value;
  if (!items.length) throw Error('没有可导出的图层');
  if (
    type === 'kml' &&
    items.some((l) => l.count > 100000) &&
    !confirm('FWSS 将导出大量独立 Point，文件可能达到数百 MB。确认继续？')
  )
    return;
  const name = merged ? mergedFilename(type) : stamp() + '修改' + safe(items[0].name) + '.' + type;
  const handle = window.showSaveFilePicker ? await showSaveFilePicker({ suggestedName: name }) : null;
  if (handle && !handle.name.toLowerCase().endsWith('.' + type)) throw Error('请使用 .' + type + ' 扩展名');
  settle();
  const blob = await job(type, merged ? visible() : [current()]);
  if (handle) await write(handle, blob);
  else download(name, blob);
  notify((handle ? '已导出 ' : '已请求下载 ') + (handle?.name || name));
}
action('single', '导出当前图层', () => exportLayers([current()], false));
action('merged', '合并可见图层并导出', () => exportLayers(visible(), true));
action('batch', '准备批量另存', async () => {
  settle();
  const items = layers.filter((l) => checked.has(l.id));
  const prefix = stamp() + '修改';
  if (!native) {
    const blob = await job('bundle', { items, prefix, names: items.map(exportName) });
    download(prefix + '.zip', blob);
    notify('已请求下载 ' + items.length + ' 个图层，请解压后使用');
    return;
  }
  const dest = new Map();
  for (const l of items) {
    const dir = await directory(l.folderId);
    if (!dir) throw Error('「' + l.name + '」需要先绑定源目录。尚未写入文件。');
    if (!dest.has(l.folderId)) {
      await authorize(dir);
      dest.set(l.folderId, dir);
    }
  }
  const results = [];
  for (const l of items) {
    progress('另存 ' + l.name);
    try {
      const blob = await job(l.type, [l]);
      const dir = dest.get(l.folderId),
        handle = await newFile(dir, prefix + exportName(l));
      await write(handle, blob);
      results.push('✓ ' + dir.name + '/' + handle.name);
    } catch (e) {
      results.push('失败 · ' + l.name + ' · ' + e.message);
    }
  }
  notify(results.join('\n'), true);
});
$('prefix').textContent = '同批前缀示例 ' + stamp() + '修改 · 同名自动编号';
if (!native) {
  for (const id of ['folder', 'start', 'folderRow']) $(id).hidden = true;
  $('prefix').textContent = '每层独立保存，解压后使用。此浏览器不能写回源目录。';
  $('startFile').classList.add('primary');
}
if (navigator.maxTouchPoints) {
  // Some mobile file pickers hide unknown extensions such as .fwss and .kwmap.
  for (const id of ['fileInput', 'projectInput']) $(id).removeAttribute('accept');
  $('welcome').querySelector('p').textContent = '选择 FWSS、KML，或从顶部打开镜像';
}
for (const event of ['dragenter', 'dragover'])
  window.addEventListener(event, (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    if (!running) $('drop').hidden = false;
  });
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) $('drop').hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').hidden = true;
  if (!e.dataTransfer.types.includes('Files')) return;
  const files = [...e.dataTransfer.files];
  const handle = e.dataTransfer.items[0]?.getAsFileSystemHandle?.();
  perform('导入拖放文件', async () => {
    const first = await handle;
    if (first?.kind === 'directory') {
      if (files.length > 1) throw Error('请一次拖入一个目录');
      return folderImport(first);
    }
    if (first && files.length === 1 && /\.kwmap$/i.test(first.name)) return openProject(files[0], first);
    return importFiles(files, null);
  });
});
$('help').onclick = async () => {
  const res = await fetch('guide.html');
  $('guide').innerHTML = await res.text();
  $('manual').showModal();
};
window.addEventListener('beforeunload', (e) => {
  if (dirty || edit.pending) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener('keydown', (e) => {
  if (running || document.querySelector('dialog[open]') || e.target.matches('input[type=text],textarea'))
    return;
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    const id = { s: e.shiftKey ? 'saveAs' : 'save', o: 'open', i: native ? 'folder' : 'files', d: 'copy' }[
      key
    ];
    if (key === 'z' || key === 'y') {
      e.preventDefault();
      historyStep(e.shiftKey || key === 'y');
    } else if (id) {
      e.preventDefault();
      if (id !== 'copy' || current()) $(id).click();
    }
  } else if (e.key === 'F1') {
    e.preventDefault();
    $('help').click();
  } else if (!e.target.matches('input,select') || e.key === 'Escape') edit.key(e);
});
refresh();
