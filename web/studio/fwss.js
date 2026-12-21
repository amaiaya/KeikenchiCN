import { md5, unzipSync, zipSync, zlibSync, unzlibSync } from './vendor/codec.js';
import { eachPixel, setPixel, size } from './grid.js';

const digits = 'olhwjsktri',
  suffix = 'eizxdwknmo';
const header = 32768;
function name(id, offset) {
  const code = id + offset;
  return (
    md5(String(code)).slice(0, 4) +
    [...String(id)].map((n) => digits[n]).join('') +
    suffix[Math.floor(code / 10) % 10] +
    suffix[code % 10]
  );
}
export function readSnapshot(data) {
  const entries = unzipSync(data, { filter: (f) => /^Model\/\*\/[^/]+$/i.test(f.name) });
  if (!Object.keys(entries).length) throw Error('没有 FWSS 位图。请使用快照，不支持同步 ZIP。');
  const grid = new Map();
  for (const [path, compressed] of Object.entries(entries)) {
    const code = path.split('/').pop().slice(4, -2);
    const id = Number([...code].map((c) => digits.indexOf(c)).join(''));
    if (!code || !Number.isInteger(id) || id < 0 || id >= 512 * 512) throw Error('无效瓦片 ' + path);
    const raw = unzlibSync(compressed);
    if (raw.length < header || (raw.length - header) % 515) throw Error('位图长度异常 ' + path);
    const view = new DataView(raw.buffer, raw.byteOffset);
    for (let i = 0; i < 16384; i++) {
      const row = view.getUint16(i * 2, true);
      if (!row) continue;
      const start = header + (row - 1) * 515;
      if (start + 515 > raw.length) throw Error('位图索引越界 ' + path);
      const key = ((id >> 9) * 128 + (i >> 7)) * 65536 + (id % 512) * 128 + (i % 128);
      const b = raw.slice(start, start + 512);
      if (b.some(Boolean)) grid.set(key, b);
    }
  }
  return grid;
}
function splitTiles(grid, z) {
  const tiles = new Map(),
    cols = 2 ** Math.max(0, z);
  for (const [key, b] of grid) {
    const x = key & 65535,
      y = key >>> 16;
    const id = (y >> 7) * cols + (x >> 7);
    if (!tiles.has(id)) tiles.set(id, new Map());
    tiles.get(id).set((y % 128) * 128 + (x % 128), b);
  }
  return tiles;
}

// FWSS layout and rounding follow CaviarChen/fog-machine, FwssArchive.ts (7913bbe).
// The estimate is truncated separately for each 8192 x 8192 tile.
function tileArea(id, pixels) {
  const row = id >> 9;
  const y = Math.min(row, 511 - row);
  const sinLat = (i) => Math.sin(Math.atan(Math.sinh(Math.PI * (1 - i / 256))));
  const area = 6378137 ** 2 * ((2 * Math.PI) / 512) * Math.abs(sinLat(y) - sinLat(y + 1));
  return Math.floor((area * pixels) / 8192 ** 2);
}

function metadata(squareMeters) {
  const bytes = new Uint8Array(4012);
  const view = new DataView(bytes.buffer);
  bytes[0] = 2;
  let scaled = squareMeters * 10000;
  let shift = 0;
  while (scaled < 2 ** 44 && shift < 44) {
    scaled *= 2;
    shift++;
  }
  // The exponent shares the upper bytes of the normalized area field.
  view.setBigUint64(5, BigInt(scaled), true);
  view.setUint16(10, view.getUint16(10, true) + 17056 - 16 * shift, true);
  return bytes;
}

function compress(bytes) {
  return zlibSync(bytes, { level: 6 });
}

export function writeSnapshot(grid) {
  if (!grid.size) throw Error('空图层无法生成有效 FWSS');
  const files = {};
  const tileIndex = new Uint8Array(512 * 512 / 8);
  let area = 0;
  for (let z = 9; z >= -6; z--) {
    const native = z === 9,
      stride = native ? 515 : 512;
    const tiles = splitTiles(grid, z);
    const ids = [...tiles.keys()];
    if (native) ids.sort((a, b) => a - b);
    const next = new Map();
    const cols = 2 ** Math.max(0, z);
    for (const id of ids) {
      const blocks = tiles.get(id);
      const tile = new Uint8Array(header + stride * blocks.size);
      const view = new DataView(tile.buffer);
      const hash = native ? new Uint8Array(header + 3 * blocks.size) : null;
      let pixels = 0;
      let row = 0;
      for (const index of [...blocks.keys()].sort((a, b) => a - b)) {
        const block = blocks.get(index);
        const offset = header + row * stride;
        tile.set(block, offset);
        if (native) {
          const n = size(block);
          pixels += n;
          view.setUint16(offset + 513, 2 * n + 1, false);
          hash.set([0x23, 0xc0 + (n >> 8), n & 255], header + row * 3);
        }
        view.setUint16(index * 2, ++row, true);
        if (z > -6) {
          const x = (id % cols) * 128 + (index % 128);
          const y = Math.floor(id / cols) * 128 + (index >> 7);
          eachPixel(y * 65536 + x, block, (px, py) => setPixel(next, px >> 1, py >> 1));
        }
      }
      files['Model/' + (native ? '*' : '~') + '/' + name(id, 9 - z)] = compress(tile);
      if (native) {
        hash.set(tile.subarray(0, header));
        files['Model/#/' + name(id, 74)] = compress(hash);
        tileIndex[id >> 3] |= 1 << (id & 7);
        area += tileArea(id, pixels);
      }
    }
    grid = next;
  }
  files['Model/#/01abfc750a'] = compress(metadata(area));
  files['Model/#/3389dae361'] = compress(tileIndex);
  return zipSync(files, { level: 0 });
}
