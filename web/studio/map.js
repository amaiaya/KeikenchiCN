import { N, eachPixel, size, pixel } from './grid.js';

// Expand the screen image, never the stored coverage. Padding lets marks at
// a tile boundary extend into the adjacent tile without clipping.
const scratch = document.createElement('canvas');
const strokes = scratch.getContext('2d');
function paintWidth(tile, scale, width) {
  const extra = Math.max(0, width - Math.max(1, scale));
  const shift = (scale + extra) / 2;
  tile.style.marginLeft = tile.style.marginTop = -shift + 'px';
  if (!tile.source) return;
  tile.width = tile.height = 256 + extra;
  tile.style.width = tile.style.height = tile.width + 'px';
  const ctx = tile.getContext('2d');
  if (!extra) return ctx.drawImage(tile.source, 0, 0);
  scratch.width = tile.width;
  scratch.height = 256;
  for (let i = 0; i <= extra; i++) strokes.drawImage(tile.source, i, 0);
  for (let i = 0; i <= extra; i++) ctx.drawImage(scratch, 0, i);
}

// Index occupied blocks by their native tile. Only the visible map tiles
// are rasterized; zoom level 14 is exactly one screen pixel per FWSS cell.
const Fog = L.GridLayer.extend({
  initialize(grid, options) {
    L.setOptions(this, options);
    this.tiles = new Map();
    this.loaded = new Map();
    this.on('tileload', ({ tile, coords }) => {
      const scale = 2 ** (coords.z - 14);
      if (tile.source) this.loaded.set(tile, scale);
      paintWidth(tile, scale, this.options.pathWidth);
    });
    this.on('tileunload', ({ tile }) => this.loaded.delete(tile));
    for (const [key, block] of grid) {
      const x = key & 65535,
        y = key >>> 16;
      const tile = (y >> 7) * 512 + (x >> 7);
      if (!this.tiles.has(tile)) this.tiles.set(tile, []);
      this.tiles.get(tile).push([key, block]);
    }
  },
  setPathWidth(width) {
    if (this.options.pathWidth === width) return;
    this.options.pathWidth = width;
    for (const [tile, scale] of this.loaded) paintWidth(tile, scale, width);
  },
  createTile({ x, y, z }) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    const scale = 2 ** (z - 14),
      span = 256 / scale;
    const left = x * span,
      top = y * span;
    const rgb = parseInt(this.options.color.slice(1), 16);
    let image,
      occupied = false;
    const dot = (px, py) => {
      const u = Math.floor((px - left) * scale),
        v = Math.floor((py - top) * scale);
      if (u < 0 || u >= 256 || v < 0 || v >= 256) return;
      occupied = true;
      if (scale >= 2) ctx.fillRect(u, v, scale, scale);
      else {
        image ||= ctx.createImageData(256, 256);
        const offset = 4 * (v * 256 + u);
        image.data[offset] = rgb >> 16;
        image.data[offset + 1] = (rgb >> 8) & 255;
        image.data[offset + 2] = rgb & 255;
        image.data[offset + 3] = 255;
      }
    };
    ctx.fillStyle = this.options.color;
    const draw = (blocks) => {
      for (const [key, b] of blocks) {
        const bx = (key & 65535) * 64,
          by = (key >>> 16) * 64;
        if (bx + 64 <= left || bx >= left + span || by + 64 <= top || by >= top + span) continue;
        if (scale * 64 <= 1) dot(bx, by);
        else eachPixel(key, b, dot);
      }
    };
    if (z < 5) for (const blocks of this.tiles.values()) draw(blocks);
    else
      for (let ty = top >> 13; ty < Math.ceil((top + span) / 8192); ty++)
        for (let tx = left >> 13; tx < Math.ceil((left + span) / 8192); tx++) {
          const blocks = this.tiles.get(ty * 512 + tx);
          if (blocks) draw(blocks);
        }
    if (image) ctx.putImageData(image, 0, 0);
    if (!occupied || scale >= 16) return canvas;
    const tile = document.createElement('canvas');
    tile.source = canvas;
    return tile;
  },
});

export const ll = ([x, y]) => [y, x];
export const coord = (p) => [p.lng, p.lat];
export function renderLayer(map, layer, pane) {
  const width = layer.pathWidth ?? 3;
  if (layer.grid) {
    const fog = new Fog(layer.grid, {
      pane,
      noWrap: true,
      maxZoom: 22,
      keepBuffer: 1,
      pathWidth: width,
      color: layer.color,
      opacity: layer.opacity,
    });
    return fog.addTo(map);
  }
  const options = {
    pane,
    interactive: false,
    color: layer.color,
    opacity: layer.opacity,
    weight: width,
    smoothFactor: 0,
  };
  const group = L.layerGroup().addTo(map);
  for (const f of layer.features) {
    if (f.coords.length === 1)
      L.circleMarker(ll(f.coords[0]), {
        ...options,
        radius: 2.5 + width / 2,
        fillOpacity: layer.opacity,
      }).addTo(group);
    else L.polyline(f.coords.map(ll), options).addTo(group);
  }
  group.setPathWidth = (value) =>
    group.eachLayer((item) => {
      item.setStyle({ weight: value });
      if (item instanceof L.CircleMarker) item.setRadius(2.5 + value / 2);
    });
  return group;
}

export function locate(map, layers) {
  const bounds = L.latLngBounds([]);
  for (const layer of layers) {
    if (layer.grid) {
      let x0 = N,
        y0 = N,
        x1 = 0,
        y1 = 0;
      for (const key of layer.grid.keys()) {
        const x = (key & 65535) * 64,
          y = (key >>> 16) * 64;
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x + 63);
        y1 = Math.max(y1, y + 63);
      }
      if (layer.grid.size) {
        bounds.extend(map.unproject([x0, y0], 14));
        bounds.extend(map.unproject([x1, y1], 14));
      }
    } else for (const f of layer.features) for (const p of f.coords) bounds.extend(ll(p));
  }
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [44, 44], maxZoom: 17, animate: false });
}

export function distance2(x, y, a, b) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const t = Math.min(1, Math.max(0, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return (x - a[0] - t * dx) ** 2 + (y - a[1] - t * dy) ** 2;
}
// Use a screen-space eraser path in the same projection as the grid.
// Reject whole blocks before inspecting bits, even at world scale.
export function eraseGrid(grid, path, radius) {
  const out = new Map(grid);
  const points = path.map(pixel);
  let removed = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i - 1] || points[i],
      b = points[i];
    const left = Math.min(a[0], b[0]) - radius,
      top = Math.min(a[1], b[1]) - radius;
    const right = Math.max(a[0], b[0]) + radius,
      bottom = Math.max(a[1], b[1]) + radius;
    const visit = (key) => {
      const old = out.get(key);
      if (!old) return;
      const x = (key & 65535) * 64,
        y = (key >>> 16) * 64;
      if (x + 64 < left || x > right || y + 64 < top || y > bottom) return;
      const d = Math.sqrt(distance2(x + 32, y + 32, a, b));
      if (d > radius + 46) return;
      if (d <= radius - 46) {
        out.delete(key);
        removed += size(old);
        return;
      }
      const next = old.slice();
      eachPixel(key, old, (px, py) => {
        if (distance2(px, py, a, b) <= radius ** 2) {
          next[(py & 63) * 8 + ((px & 63) >> 3)] &= ~(128 >> (px & 7));
          removed++;
        }
      });
      if (next.some(Boolean)) out.set(key, next);
      else out.delete(key);
    };
    if ((right - left + 128) * (bottom - top + 128) < 4096 * out.size) {
      for (let y = Math.max(0, top >> 6); y <= Math.min(65535, bottom >> 6); y++)
        for (let x = Math.max(0, left >> 6); x <= Math.min(65535, right >> 6); x++) visit(y * 65536 + x);
    } else for (const key of out.keys()) visit(key);
  }
  return { grid: out, removed };
}
