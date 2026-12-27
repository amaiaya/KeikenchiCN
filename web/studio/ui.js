import { eachPixel } from './grid.js';

// All toolbar icons share a 24-unit grid and inherit the control's foreground.
const glyphs = {
  cloud: 'M7 19h11a4.5 4.5 0 0 0 .6-9A7 7 0 0 0 5 9a5 5 0 0 0 2 10z',
  open: 'M3 19V5h7l2 3h8v3M3 19l3-8h16l-3 8Z',
  save: 'M4 3h13l4 4v14H4zM8 3v6h8V3M8 21v-8h9v8',
  saveAs: 'M10 21H4V3h13l3 3v3M8 3v6h7V3M13 18l7-7 2 2-7 7-3 1z',
  undo: 'M9 5l-6 6 6 6M4 11h10q7 0 7 8',
  redo: 'M15 5l6 6-6 6m5-6H10q-7 0-7 8',
  help: 'M12 2a10 10 0 1 0 .01 0M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2M12 17v.3',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  pan: 'M7 13V5a1.7 1.7 0 0 1 3.4 0v6-8a1.7 1.7 0 0 1 3.4 0v8-6.5a1.7 1.7 0 1 1 3.4 0v7-4a1.7 1.7 0 0 1 3.4 0V14c0 5-3 8-8 8-3 0-4.5-1.4-6-3.5L2.8 13c-1.3-2 1-3.6 2.4-2Z',
  point: 'M12 2v5m0 10v5M2 12h5m10 0h5M12 5a7 7 0 1 1-.01 0M12 11a1 1 0 1 1-.01 0',
  line: 'M2 16h4v4H2zM10 4h4v4h-4zM18 13h4v4h-4zM5.5 16l5-8M14 8l5 5',
  edit: 'M4 3l6 17 2-7 7-2zM16 4h5v4M3 16v5h4M16 16h5v5h-5z',
  erase: 'M3 14L14 3l8 8-10 10H9l-6-6zM8 9l8 8M12 21h10',
  fit: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M12 8a4 4 0 1 1-.01 0',
  add: 'M12 4v16M4 12h16',
  minus: 'M4 12h16',
  eye: 'M2 12q10-16 20 0-10 16-20 0zM12 8.5a3.5 3.5 0 1 1-.01 0',
  hide: 'M3 3l18 18M9 6q7-2 13 6l-3 4m-4 2q-7 2-13-6l3-4',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  unlock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0',
  up: 'M12 20V4M5 11l7-7 7 7',
  down: 'M12 4v16M5 13l7 7 7-7',
  copy: 'M8 8h13v13H8zM16 5V3H3v13h2',
  delete: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  rename: 'M4 15L16 3l5 5L9 20l-6 1zM13 6l5 5',
  swap: 'M3 8h18l-5-5m5 13H3l5 5',
  diff: 'M9 5a7 7 0 1 1-.01 0M15 5a7 7 0 1 1-.01 0M5 9v6m3-8v10',
  export: 'M12 15V2m-5 5 5-5 5 5M4 13v8h16v-8',
  file: 'M5 2h9l5 5v15H5zM14 2v6h5M9 14h6m-3-3v6',
  map: 'M2 6l7-3 6 3 7-3v15l-7 3-6-3-7 3zM9 3v15m6-12v15',
};
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', glyphs[name]);
  svg.append(path);
  return svg;
}
for (const el of document.querySelectorAll('[data-icon]')) el.prepend(icon(el.dataset.icon));

// Cache by immutable geometry so changing the selection doesn't redraw large tracks.
const previews = new WeakMap();
export function preview(layer) {
  const data = layer.grid || layer.features;
  const canvas = document.createElement('canvas');
  canvas.className = 'thumbnail';
  canvas.width = 88;
  canvas.height = 64;
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  const cached = previews.get(data);
  if (cached?.color === layer.color) {
    ctx.drawImage(cached.canvas, 0, 0);
    return canvas;
  }
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  function extend(x, y) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  const detail = layer.grid && layer.count <= 20000;
  if (detail) {
    for (const [key, block] of data) eachPixel(key, block, extend);
  } else if (layer.grid) {
    for (const key of data.keys()) extend(key & 65535, key >>> 16);
  } else {
    for (const f of data) for (const [x, y] of f.coords) extend(x, -y);
  }
  const scale = Math.min(74 / (right - left), 50 / (bottom - top));
  const px = (x) => (Number.isFinite(scale) ? 44 + (x - (left + right) / 2) * scale : 44);
  const py = (y) => (Number.isFinite(scale) ? 32 + (y - (top + bottom) / 2) * scale : 32);
  ctx.strokeStyle = ctx.fillStyle = layer.color;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  if (detail) {
    const dot = (x, y) => ctx.fillRect(px(x) - 1.5, py(y) - 1.5, 3, 3);
    for (const [key, block] of data) eachPixel(key, block, dot);
  } else if (layer.grid) {
    const step = Math.max(1, Math.ceil(data.size / 4000));
    let i = 0;
    for (const key of data.keys()) {
      if (i++ % step === 0) ctx.fillRect(px(key & 65535) - 2, py(key >>> 16) - 2, 4, 4);
    }
  } else {
    for (const { coords } of data) {
      const [x, y] = coords[0];
      if (coords.length === 1) ctx.fillRect(px(x) - 4, py(-y) - 4, 8, 8);
      else {
        ctx.beginPath();
        ctx.moveTo(px(x), py(-y));
        for (const [lon, lat] of coords) ctx.lineTo(px(lon), py(-lat));
        ctx.stroke();
      }
    }
  }
  previews.set(data, { color: layer.color, canvas });
  return canvas;
}
