/**
 * 二进制数据解码：把 build_data.py 生成的 .bin.gz 解成 Float32Array。
 *
 * 边界文件 KZGL：
 *   magic(4) version(1) nRegions(u32) nRings(u32) nPoints(u32)
 *   regionRingStart[nRegions+1] u32
 *   ringPointStart[nRings+1]   u32
 *   ringParent[nRings]          i32（版本 2 起；-1 = 外环，否则是所属外环的全局下标）
 *   lon varint 流（每环首点绝对值，其余为与前一点的差）
 *   lat varint 流（同上）
 *
 * 轨迹点文件 KZPT：
 *   magic(4) version(1) n(u32)
 *   lat varint 流（按纬度升序，差分为主，首点绝对）
 *   lon varint 流（同一纬度内差分，跨纬度时重新取绝对值）
 */

const SCALE = 1e7;

async function fetchGzip(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`加载失败 ${url}: ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  // 服务器若已经解压就按原文处理
  if (!(buf[0] === 0x1f && buf[1] === 0x8b)) return buf;
  if (typeof DecompressionStream === 'function') {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([buf]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new Error('浏览器不支持 DecompressionStream，无法解压 .gz 数据');
}

function readVarints(bytes, start, count, out) {
  let p = start;
  for (let i = 0; i < count; i++) {
    let shift = 0;
    let result = 0;
    for (;;) {
      const b = bytes[p++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    out[i] = result % 2 ? -(result + 1) / 2 : result / 2;
  }
  return p;
}

/**
 * 解码边界。返回 { nRegions, nRings, nPoints, regionRingStart, ringPointStart, lon, lat }
 */
export async function loadGeometry(url) {
  const bytes = await fetchGzip(url);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!(bytes[0] === 0x4b && bytes[1] === 0x5a && bytes[2] === 0x47 && bytes[3] === 0x4c)) {
    throw new Error(`${url} 不是合法的边界数据`);
  }
  const version = bytes[4];
  const nRegions = view.getUint32(5, true);
  const nRings = view.getUint32(9, true);
  const nPoints = view.getUint32(13, true);
  let p = 17;

  const regionRingStart = new Uint32Array(nRegions + 1);
  for (let i = 0; i <= nRegions; i++, p += 4) regionRingStart[i] = view.getUint32(p, true);
  const ringPointStart = new Uint32Array(nRings + 1);
  for (let i = 0; i <= nRings; i++, p += 4) ringPointStart[i] = view.getUint32(p, true);

  // 版本 2 起带环的从属关系：构建时算好，前端不用再判断谁是洞
  let ringParent = null;
  if (version >= 2) {
    ringParent = new Int32Array(nRings);
    for (let i = 0; i < nRings; i++, p += 4) ringParent[i] = view.getInt32(p, true);
  }

  const dlon = new Int32Array(nPoints);
  const dlat = new Int32Array(nPoints);
  p = readVarints(bytes, p, nPoints, dlon);
  readVarints(bytes, p, nPoints, dlat);

  const lon = new Float32Array(nPoints);
  const lat = new Float32Array(nPoints);
  const ringBBoxes = new Float32Array(nRings * 4);
  for (let r = 0; r < nRings; r++) {
    const s = ringPointStart[r];
    const e = ringPointStart[r + 1];
    let x = 0;
    let y = 0;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (let i = s; i < e; i++) {
      x += dlon[i];
      y += dlat[i];
      const lx = x / SCALE;
      const ly = y / SCALE;
      lon[i] = lx;
      lat[i] = ly;
      if (lx < minx) minx = lx;
      if (lx > maxx) maxx = lx;
      if (ly < miny) miny = ly;
      if (ly > maxy) maxy = ly;
    }
    ringBBoxes[r * 4] = minx;
    ringBBoxes[r * 4 + 1] = miny;
    ringBBoxes[r * 4 + 2] = maxx;
    ringBBoxes[r * 4 + 3] = maxy;
  }
  return { version, nRegions, nRings, nPoints, regionRingStart, ringPointStart, ringParent, lon, lat, ringBBoxes };
}

/** KZFI v1 为单字节起点，v2 为两个小端 u16（含起点、不含终点）。 */
export function decodeIntervals(bytes, nodes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[4];
  const n = view.getUint32(5, true);
  if (view.getUint32(0) !== 0x4b5a4649 || ![1, 2].includes(version)
      || bytes.length !== 9 + n * (version === 1 ? 1 : 4)) {
    throw Error('无效的轨迹时间索引');
  }
  const spans = new Uint16Array(2 * n);
  const totals = new Int32Array(nodes);
  for (let i = 0; i < n; i++) {
    const start = version === 1 ? bytes[9 + i] : view.getUint16(9 + i * 4, true);
    const end = version === 1 ? 65535 : view.getUint16(11 + i * 4, true);
    if (start >= nodes || end <= start || (end !== 65535 && end >= nodes)) {
      throw Error('轨迹时间索引超出日期范围');
    }
    spans[2 * i] = start;
    spans[2 * i + 1] = end;
    totals[start]++;
    if (end < nodes) totals[end]--;
  }
  for (let i = 1; i < nodes; i++) totals[i] += totals[i - 1];
  return { spans, totals };
}

export async function loadIntervals(url, nodes) {
  const raw = await fetchGzip(url);
  return decodeIntervals(raw, nodes);
}

/** 解码轨迹点，返回 { count, lon: Float32Array, lat: Float32Array } */
export async function loadPoints(url) {
  const bytes = await fetchGzip(url);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!(bytes[0] === 0x4b && bytes[1] === 0x5a && bytes[2] === 0x50 && bytes[3] === 0x54)) {
    throw new Error(`${url} 不是合法的轨迹点数据`);
  }
  const n = view.getUint32(5, true);
  const rawLat = new Int32Array(n);
  const rawLon = new Float64Array(n);
  // 文件里先写经度流、再写纬度流
  const afterLon = readVarints(bytes, 9, n, rawLon);
  readVarints(bytes, afterLon, n, rawLat);

  const lon = new Float32Array(n);
  const lat = new Float32Array(n);
  let y = 0;
  let x = 0;
  for (let i = 0; i < n; i++) {
    const ny = y + rawLat[i];
    // 纬度未变时 lon 是差分，纬度变化时是绝对值
    x = (ny !== y) ? rawLon[i] : x + rawLon[i];
    y = ny;
    lon[i] = x / SCALE;
    lat[i] = y / SCALE;
  }
  return { count: n, lon, lat };
}

/** 预算每个区域的经纬度包围盒，返回 Float32Array(n*4) */
export function computeRegionBBoxes(geo) {
  const { nRegions, regionRingStart, ringPointStart, lon, lat } = geo;
  const out = new Float32Array(nRegions * 4);
  for (let r = 0; r < nRegions; r++) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (let g = regionRingStart[r]; g < regionRingStart[r + 1]; g++) {
      for (let i = ringPointStart[g]; i < ringPointStart[g + 1]; i++) {
        const x = lon[i], y = lat[i];
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
      }
    }
    out[r * 4] = minx; out[r * 4 + 1] = miny; out[r * 4 + 2] = maxx; out[r * 4 + 3] = maxy;
  }
  return out;
}


/** 每个区域的「标注点」：取面积最大的那条环的形心（跨国岛屿的行政区不会偏到海上） */
export function computeRegionAnchors(geo) {
  const { nRegions, regionRingStart, ringPointStart, lon, lat } = geo;
  const out = new Float32Array(nRegions * 2);
  for (let r = 0; r < nRegions; r++) {
    let bestArea = -1;
    let bx = 0;
    let by = 0;
    for (let g = regionRingStart[r]; g < regionRingStart[r + 1]; g++) {
      const s = ringPointStart[g];
      const e = ringPointStart[g + 1];
      let area = 0;
      let cx = 0;
      let cy = 0;
      for (let i = s; i < e; i++) {
        const j = i + 1 === e ? s : i + 1;
        const x0 = lon[i], y0 = lat[i], x1 = lon[j], y1 = lat[j];
        const cross = x0 * y1 - x1 * y0;
        area += cross;
        cx += (x0 + x1) * cross;
        cy += (y0 + y1) * cross;
      }
      area *= 0.5;
      const abs = Math.abs(area);
      if (abs > bestArea && abs > 0) {
        bestArea = abs;
        bx = cx / (6 * area);
        by = cy / (6 * area);
      }
    }
    out[r * 2] = bx;
    out[r * 2 + 1] = by;
  }
  return out;
}
