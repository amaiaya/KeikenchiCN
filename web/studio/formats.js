import { zipSync, unzipSync, strToU8, strFromU8 } from './vendor/codec.js';
import { readSnapshot, writeSnapshot } from './fwss.js';
import { eachPixel, lonlat, raster, merge, count, combine, pixel, setPixel } from './grid.js';

const escapeText = (s) =>
  String(s || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
export function checkFeature(f) {
  if (!Array.isArray(f.coords) || !f.coords.length) throw Error('缺少坐标');
  for (const a of f.coords) {
    if (
      !Array.isArray(a) ||
      a.length < 2 ||
      a.length > 3 ||
      !a.every(Number.isFinite) ||
      Math.abs(a[0]) > 180 ||
      Math.abs(a[1]) > 90
    )
      throw Error('无效经纬度 ' + String(a).slice(0, 60));
  }
  return f;
}
export function parseKml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'kml')
    throw Error('无法解析 KML 文档');
  const features = [];
  for (const el of doc.getElementsByTagNameNS('*', '*')) {
    const type = el.localName;
    if (['Polygon', 'Model', 'GroundOverlay', 'NetworkLink'].includes(type))
      throw Error('含暂不支持的 ' + type + '，请先将点线轨迹单独导出');
    if (!['Point', 'LineString', 'Track'].includes(type)) continue;
    let parent = el.parentElement;
    while (parent && parent.localName !== 'Placemark') parent = parent.parentElement;
    const field = (key) =>
      Array.from(parent?.children || []).find((n) => n.localName === key)?.textContent || '';
    let coords;
    if (type === 'Track') {
      coords = Array.from(el.getElementsByTagNameNS('*', 'coord'), (n) =>
        n.textContent.trim().split(/\s+/).map(Number)
      );
    } else {
      const raw = el.getElementsByTagNameNS('*', 'coordinates')[0]?.textContent.trim();
      if (!raw) throw Error('点或线缺少 coordinates');
      coords = raw
        .replace(/\s*,\s*/g, ',')
        .split(/\s+/)
        .map((pair) => pair.split(',').map(Number));
    }
    if (type === 'Point' && coords.length !== 1) throw Error('Point 必须只有一个坐标');
    features.push(checkFeature({ name: field('name'), description: field('description'), coords }));
  }
  if (!features.length) throw Error('没有可编辑的 KML 点或线');
  return features;
}

export function asGrid(layer) {
  return layer.grid ?? raster(layer.features);
}
// Pure FWSS-to-KML exports have a predictable point-only body. Parse
// that subset in bounded chunks rather than constructing millions of DOM nodes.
const pointStart = '<kml xmlns="http://www.opengis.net/kml/2.2"><Document id="KeikenchiGrid1">';
export async function isGridKml(file) {
  return (await file.slice(0, 512).text()).includes(pointStart);
}
export async function readGridKml(file) {
  const grid = new Map(),
    stream = file.stream().pipeThrough(new TextDecoderStream()).getReader();
  const point = /<Point><coordinates>([-.0-9]+),([-.0-9]+)<\/coordinates><\/Point>/gy;
  const tags = ['<Placemark><MultiGeometry>', '</MultiGeometry></Placemark>', '</Document></kml>'];
  let buffer = '',
    started = false,
    ended = false;
  for (;;) {
    const { value, done } = await stream.read();
    if (value) buffer += value;
    if (!started) {
      const index = buffer.indexOf(pointStart);
      if (index === -1) {
        if (done || buffer.length > 512) throw Error('找不到网格点文件头');
        continue;
      }
      buffer = buffer.slice(index + pointStart.length);
      started = true;
    }
    let pos = 0;
    while (pos < buffer.length && (done || buffer.length - pos >= 128)) {
      if (ended) {
        if (buffer.slice(pos).trim()) throw Error('KML 结束后存在额外内容');
        pos = buffer.length;
        break;
      }
      point.lastIndex = pos;
      const match = point.exec(buffer);
      if (match) {
        const [x, y] = pixel([Number(match[1]), Number(match[2])]);
        setPixel(grid, x, y);
        pos = point.lastIndex;
      } else {
        const tag = tags.find((t) => buffer.startsWith(t, pos));
        if (!tag) throw Error('网格 KML 已更改，无法按原格式分块读取');
        ended = tag === tags[2];
        pos += tag.length;
      }
    }
    buffer = buffer.slice(pos);
    if (done) break;
  }
  if (!ended || !grid.size) throw Error('网格 KML 为空或不完整');
  return { grid, count: count(grid) };
}
function writeKml(layers) {
  const root = layers.every((l) => l.grid)
    ? pointStart
    : '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>';
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>', root];
  let buf = [];
  const flush = () => {
    parts.push(new Blob([buf.join('')]));
    buf = [];
  };
  const add = (xml) => {
    buf.push(xml);
    if (buf.length >= 8192) flush();
  };
  const fog = layers.filter((l) => l.grid);
  // FWSS stores no path order. Export grid points without inventing connections.
  if (fog.length) {
    const grid = merge(fog.map((l) => l.grid));
    let n = 0;
    for (const [key, b] of grid)
      eachPixel(key, b, (x, y) => {
        if (n % 4096 === 0) add('<Placemark><MultiGeometry>');
        const [lng, lat] = lonlat(x, y);
        add('<Point><coordinates>' + lng.toFixed(8) + ',' + lat.toFixed(8) + '</coordinates></Point>');
        if (++n % 4096 === 0) add('</MultiGeometry></Placemark>');
      });
    if (n % 4096) add('</MultiGeometry></Placemark>');
  }
  for (const l of layers.filter((l) => l.features)) {
    add('<Folder><name>' + escapeText(l.name) + '</name>');
    for (const f of l.features) {
      const t = f.coords.length === 1 ? 'Point' : 'LineString';
      add(
        '<Placemark><name>' +
          escapeText(f.name) +
          '</name><description>' +
          escapeText(f.description) +
          '</description><' +
          t +
          '><coordinates>' +
          f.coords.map((c) => c.join(',')).join(' ') +
          '</coordinates></' +
          t +
          '></Placemark>'
      );
    }
    add('</Folder>');
  }
  add('</Document></kml>');
  flush();
  return new Blob(parts, { type: 'application/vnd.google-earth.kml+xml' });
}

// A project embeds every layer. Directory grants live only in the browser.
export function pack(project) {
  const files = {};
  const layers = project.layers.map(({ grid, features, ...info }, i) => {
    if (grid) {
      const bytes = new Uint8Array(grid.size * 516),
        view = new DataView(bytes.buffer);
      let offset = 0;
      for (const [k, b] of grid) {
        view.setUint32(offset, k, true);
        bytes.set(b, offset + 4);
        offset += 516;
      }
      files[i + '.bits'] = bytes;
    } else files[i + '.json'] = strToU8(JSON.stringify(features));
    return info;
  });
  files['workspace.json'] = strToU8(JSON.stringify({ ...project, layers, version: 1 }));
  return zipSync(files, { level: 4 });
}
export function unpack(data) {
  const files = unzipSync(data, { filter: (f) => /^(workspace\.json|\d+\.(bits|json))$/.test(f.name) });
  if (!files['workspace.json']) throw Error('不是轨迹工作区文件');
  const p = JSON.parse(strFromU8(files['workspace.json']));
  if (p.version !== 1 || !Array.isArray(p.layers)) throw Error('工作区版本不支持');
  const ids = new Set();
  for (const [i, l] of p.layers.entries()) {
    if (ids.has(l.id) || !Number.isFinite(l.opacity) || l.opacity < 0 || l.opacity > 1)
      throw Error('镜像图层重复或不透明度无效');
    ids.add(l.id);
    if (
      !['fwss', 'kml'].includes(l.type) ||
      (l.pathWidth !== undefined &&
        (!Number.isInteger(l.pathWidth) || l.pathWidth < 1 || l.pathWidth > 16)) ||
      typeof l.name !== 'string' ||
      typeof l.id !== 'string' ||
      !/^#[\da-f]{6}$/i.test(l.color)
    )
      throw Error('图层信息不完整');
    if (l.type === 'fwss') {
      const bytes = files[i + '.bits'];
      if (!bytes || bytes.length % 516) throw Error('工作区位图不完整');
      const v = new DataView(bytes.buffer, bytes.byteOffset);
      l.grid = new Map();
      for (let j = 0; j < bytes.length; j += 516)
        l.grid.set(v.getUint32(j, true), bytes.slice(j + 4, j + 516));
      l.count = count(l.grid);
    } else l.features = JSON.parse(strFromU8(files[i + '.json'])).map(checkFeature);
  }
  return p;
}
async function bundle({ items, prefix, names }) {
  const files = {};
  const used = new Set();
  for (const [i, layer] of items.entries()) {
    const original = prefix + names[i];
    let name = original;
    for (let n = 1; used.has(name.toLowerCase()); n++)
      name = original.replace(/\.(kml|fwss)$/i, ' (' + n + ').$1');
    used.add(name.toLowerCase());
    files[name] = layer.grid
      ? writeSnapshot(layer.grid)
      : new Uint8Array(await writeKml([layer]).arrayBuffer());
  }
  return new Blob([zipSync(files, { level: 0 })], { type: 'application/zip' });
}

export function run(task, payload) {
  switch (task) {
    case 'bundle':
      return bundle(payload);
    case 'points':
      return readGridKml(payload);
    case 'open':
      return unpack(payload);
    case 'save':
      return new Blob([pack(payload)]);
    case 'read': {
      const grid = payload instanceof Uint8Array ? readSnapshot(payload) : raster(payload);
      return { grid, count: count(grid) };
    }
    case 'compare': {
      const grid = combine(asGrid(payload[0]), asGrid(payload[1]), 'difference');
      return { grid, count: count(grid) };
    }
    case 'merge': {
      const grid = merge(payload.map(asGrid));
      return { grid, count: count(grid) };
    }
    case 'fwss':
      return new Blob([writeSnapshot(merge(payload.map(asGrid)))]);
    case 'kml':
      return writeKml(payload);
    default:
      throw Error('未知操作');
  }
}
