import { fromWorld, mercY, MAX_MERC_LAT } from './projections.js?v=1.15';

const DEG = Math.PI / 180;
const MAX_TILES = 160;

function visibleBounds(view) {
  const { proj, width, height, center, scale } = view;
  if (proj === 'globe') {
    // 正射投影中，距球心 r 像素对应的球心角为 asin(r / R)。
    // 用视口外接圆包住所有可见点。包含极点时需要覆盖全部经度。
    const ratio = Math.min(1, Math.hypot(width, height) / (2 * view.radius));
    const angle = Math.asin(ratio) / DEG;
    const lat = view.centerLat;
    const span = Math.abs(lat) + angle >= 90 ? 180
      : Math.asin(Math.min(1, ratio / Math.cos(lat * DEG))) / DEG;
    return [view.centerLon - span, lat - angle, view.centerLon + span, lat + angle];
  }
  const dx = width / (2 * scale), dy = height / (2 * scale);
  const left = center[0] - dx, right = center[0] + dx;
  const bottom = center[1] - dy, top = center[1] + dy;
  const [west, south] = fromWorld(proj, left, bottom);
  const [east, north] = fromWorld(proj, right, top);
  if (proj !== 'robinson') return [west, south, east, north];

  // 罗宾逊投影的经度极值也可能出现在另两个角或赤道。
  const near = Math.max(bottom, Math.min(0, top));
  const xs = [bottom, near, top].flatMap(y =>
    [fromWorld(proj, left, y)[0], fromWorld(proj, right, y)[0]]);
  return [Math.max(-180, Math.min(...xs)), south, Math.min(180, Math.max(...xs)), north];
}

// x 保留连续世界坐标供平面铺图；请求瓦片时才对列号取模。
export function tileRange(view) {
  const [west, south, east, north] = visibleBounds(view);
  if (east <= west || south >= MAX_MERC_LAT || north <= -MAX_MERC_LAT) return null;
  const globe = view.proj === 'globe';
  const pxPerDegree = globe ? view.radius * DEG : view.scale;
  let z = Math.min(17, Math.max(1, Math.floor(Math.log2(pxPerDegree * 360 / 256)) + 1));
  // 先计算数量再枚举。超预算时降低整层分辨率，保证边缘和中心都能绘制。
  for (;; z--) {
    const n = 2 ** z;
    const x0 = Math.floor((west + 180) * n / 360);
    let x1 = Math.ceil((east + 180) * n / 360) - 1;
    if (globe) x1 = Math.min(x1, x0 + n - 1);
    const y0 = Math.max(0, Math.floor((180 - mercY(north)) * n / 360));
    const y1 = Math.min(n - 1, Math.ceil((180 - mercY(south)) * n / 360) - 1);
    if (z === 1 || (x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_TILES) {
      return { z, n, x0, x1, y0, y1 };
    }
  }
}
