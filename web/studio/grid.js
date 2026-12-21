// 22-bit Web Mercator grid. The high and low 16 bits of a key are
// block y and x. Each value holds 64 rows of 8 bytes, MSB first.
export const N = 2 ** 22;
export const limit = 85.0511287798066;
const pop = Uint8Array.from({ length: 256 }, (_, i) => i.toString(2).replaceAll('0', '').length);
export function size(block) {
  let n = 0;
  for (let i = 0; i < 512; i++) n += pop[block[i]];
  return n;
}
export function count(grid) {
  let n = 0;
  for (const b of grid.values()) n += size(b);
  return n;
}
export function pixel([lon, lat]) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > limit + 1e-7 || Math.abs(lon) > 180)
    throw Error('坐标超出 FWSS 网格范围（纬度 ±85.051129°）');
  const clamp = (v) => Math.min(N - 1, Math.max(0, Math.round(v)));
  return [
    clamp(((lon + 180) * N) / 360),
    clamp(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) * N) / 2),
  ];
}
export function lonlat(x, y) {
  return [(x * 360) / N - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / N))) * 180) / Math.PI];
}
export function eachPixel(key, block, fn) {
  const x = (key & 65535) * 64,
    y = (key >>> 16) * 64;
  for (let i = 0; i < 512; i++) {
    let bits = block[i];
    while (bits) {
      const j = Math.clz32(bits) - 24;
      fn(x + (i % 8) * 8 + j, y + (i >> 3));
      bits ^= 128 >> j;
    }
  }
}
export function setPixel(grid, x, y) {
  const key = (y >> 6) * 65536 + (x >> 6);
  let block = grid.get(key);
  if (!block) grid.set(key, (block = new Uint8Array(512)));
  block[(y & 63) * 8 + ((x & 63) >> 3)] |= 128 >> (x & 7);
}
// Rasterize the shortest segment across the date line.
export function stroke(grid, coords, radius = 0) {
  let last;
  for (const ll of coords) {
    const [x, y] = pixel(ll);
    let [ax, ay] = last || [x, y];
    if (Math.abs(x - ax) > N / 2) ax += x > ax ? N : -N;
    const steps = Math.max(1, Math.abs(x - ax), Math.abs(y - ay));
    for (let i = last ? 1 : 0; i <= steps; i++) {
      const cx = Math.round(ax + ((x - ax) * i) / steps),
        cy = Math.round(ay + ((y - ay) * i) / steps);
      for (let dy = -radius; dy <= radius; dy++) {
        if (cy + dy < 0 || cy + dy >= N) continue;
        const width = Math.floor(Math.sqrt(radius * radius - dy * dy));
        for (let dx = -width; dx <= width; dx++) setPixel(grid, (cx + dx) & (N - 1), cy + dy);
      }
      if (!last) break;
    }
    last = [x, y];
  }
  return grid;
}
export function raster(features) {
  const grid = new Map();
  for (const f of features) stroke(grid, f.coords);
  return grid;
}
// Unchanged blocks are immutable and shared with undo history.
export function combine(a, b, op = 'union') {
  const diff = op === 'difference';
  const out = new Map(a);
  for (const [key, block] of b) {
    const old = a.get(key);
    if (!old) {
      if (!diff) out.set(key, block);
      continue;
    }
    const next = new Uint8Array(512);
    let any = 0,
      changed = 0;
    for (let i = 0; i < 512; i++) {
      const v = diff ? old[i] & ~block[i] : old[i] | block[i];
      changed |= v ^ old[i];
      any |= v;
      next[i] = v;
    }
    if (!any) out.delete(key);
    else if (changed) out.set(key, next);
  }
  return out;
}
export function merge(grids) {
  return grids.reduce((a, b) => combine(a, b), new Map());
}
