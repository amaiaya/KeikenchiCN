import { wgs2gcj, isHkMo, isTwRegion, isTwCore } from '../js/projections.js';
import { unzlibSync } from './vendor/codec.js';
import encoded, { width, height } from './coverage.js';

let mask;
function mainland(lon, lat) {
  if (lon < 73 || lon >= 136 || lat <= 3 || lat > 54) return false;
  mask ??= unzlibSync(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  const x = Math.floor(((lon - 73) * width) / 63);
  const y = Math.floor(((54 - lat) * height) / 51);
  return (mask[(y * width + x) >> 3] & (1 << (x & 7))) !== 0;
}

// Sample the GCJ raster at the geographic position of the WGS canvas.
// Never change the editor's CRS, even when switching maps mid-stroke.
export function amapOffset(lon, lat, z, satellite) {
  if (!(mainland(lon, lat) || isHkMo(lon, lat) || isTwRegion(lon, lat)) || (!satellite && isTwCore(lon, lat)))
    return [0, 0];
  const [x, y] = wgs2gcj(lon, lat);
  const world = 256 * 2 ** z;
  const mercator = (deg) => Math.asinh(Math.tan((deg * Math.PI) / 180));
  return [((x - lon) * world) / 360, ((mercator(lat) - mercator(y)) * world) / (2 * Math.PI)];
}

async function paintAmap(canvas, coords, satellite, load) {
  const { x, y, z } = coords;
  const patches = [];
  const images = new Map();
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  // Small patches account for the changing offset across a tile. The source
  // mosaic joins adjacent tiles before interpolation, including at high zoom.
  const step = z < 6 ? 256 : 32;
  for (let j = 0; j < 256; j += step) {
    for (let i = 0; i < 256; i += step) {
      const ll = L.CRS.EPSG3857.pointToLatLng(L.point(x * 256 + i + step / 2, y * 256 + j + step / 2), z);
      const [dx, dy] = z < 6 ? [0, 0] : amapOffset(ll.lng, ll.lat, z, satellite);
      const sx = x * 256 + i + dx,
        sy = y * 256 + j + dy;
      patches.push({ i, j, sx, sy });
      for (let tx = Math.floor(sx / 256); tx < Math.ceil((sx + step) / 256); tx++)
        for (let ty = Math.floor(sy / 256); ty < Math.ceil((sy + step) / 256); ty++) {
          const key = tx + ',' + ty;
          if (images.has(key)) continue;
          minX = Math.min(minX, tx);
          minY = Math.min(minY, ty);
          maxX = Math.max(maxX, tx);
          maxY = Math.max(maxY, ty);
          const server = 1 + ((tx + ty) % 4);
          const host = satellite ? 'webst' : 'webrd';
          const style = satellite ? 'style=6' : 'lang=zh_cn&size=1&scale=1&style=8';
          const url = `https://${host}0${server}.is.autonavi.com/appmaptile?${style}&x=${tx}&y=${ty}&z=${z}`;
          images.set(key, { tx, ty, resource: load(url) });
        }
    }
  }
  const ctx = canvas.getContext('2d');
  if (images.size === 1) {
    ctx.drawImage(await images.values().next().value.resource, 0, 0, 256, 256);
    return;
  }
  const mosaic = document.createElement('canvas');
  mosaic.width = (maxX - minX + 1) * 256;
  mosaic.height = (maxY - minY + 1) * 256;
  const source = mosaic.getContext('2d');
  await Promise.all(
    [...images.values()].map(async ({ tx, ty, resource }) => {
      source.drawImage(await resource, (tx - minX) * 256, (ty - minY) * 256, 256, 256);
    })
  );
  for (const { i, j, sx, sy } of patches)
    ctx.drawImage(mosaic, sx - minX * 256, sy - minY * 256, step, step, i, j, step, step);
}

// A projected tile may span multiple source tiles, and overzoomed tiles may
// share a parent. Keep the source alive only while visible tiles need it.
export function amapLayer(satellite, attribution) {
  const sources = new Map();
  const tiles = L.gridLayer({
    noWrap: true,
    keepBuffer: 1,
    maxZoom: 22,
    maxNativeZoom: 18,
    updateWhenIdle: true,
    attribution,
  });
  tiles.createTile = function (coords, done) {
    const tile = document.createElement('canvas');
    tile.width = tile.height = 256;
    const used = new Set();
    tile.release = () => {
      for (const url of used) {
        const entry = sources.get(url);
        if (--entry.refs === 0) {
          sources.delete(url);
          entry.controller.abort();
        }
      }
      tile.release = null;
    };
    function load(url) {
      if (!tile.release) throw new DOMException('取消', 'AbortError');
      if (!sources.has(url)) {
        const controller = new AbortController();
        sources.set(url, { refs: 0, controller, promise: loadImage(url, controller.signal) });
      }
      const entry = sources.get(url);
      if (!used.has(url)) {
        entry.refs++;
        used.add(url);
      }
      return entry.promise;
    }
    paintAmap(tile, coords, satellite, load).then(
      () => {
        if (tile.release) done(null, tile);
      },
      (error) => {
        if (tile.release) done(error, tile);
      }
    );
    return tile;
  };
  tiles.on('tileunload', ({ tile }) => tile.release?.());
  return tiles;
}
function loadImage(url, signal) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(Error('底图瓦片加载失败'));
    signal.addEventListener(
      'abort',
      () => {
        image.src = '';
      },
      { once: true }
    );
    image.src = url;
  });
}
