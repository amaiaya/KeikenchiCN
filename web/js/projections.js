/**
 * 投影相关：把经纬度映射到屏幕，JS 与 GLSL 两侧保持完全一致的公式。
 *
 * 世界坐标（world）统一用「度」为单位：
 *   - equirect : x = lon,               y = lat
 *   - mercator : x = lon,               y = 墨卡托 y（度）
 *   - robinson : x = lon * X(lat),      y = 90 * Y(lat)
 * 这样同一套缩放/平移参数在各投影之间可以直接复用。
 * globe 走球面 3D，半径由 zoom 换算。
 */

// Robinson 投影查表（每 5°，0°→90°），取自 PROJ 的 robinson 系数
export const ROB_X = [
  1.0, 0.9986, 0.9954, 0.99, 0.9822, 0.973, 0.96, 0.9427, 0.9216, 0.8962,
  0.8679, 0.835, 0.7986, 0.7597, 0.7186, 0.6732, 0.6213, 0.5722, 0.5322,
];
export const ROB_Y = [
  0.0, 0.062, 0.124, 0.186, 0.248, 0.31, 0.372, 0.434, 0.4958, 0.5571,
  0.6176, 0.6769, 0.7346, 0.7903, 0.8435, 0.8936, 0.9394, 0.9761, 1.0,
];

export const PROJECTIONS = [
  { id: 'mercator', name: '墨卡托', note: '等角圆柱投影，适合日常浏览' },
  { id: 'robinson', name: '罗宾逊', note: '整体形变较小的折中投影' },
  { id: 'equirect', name: '等距圆柱', note: '经纬度直接铺开' },
  { id: 'globe', name: '地球', note: '正交球面，可拖动旋转' },
];

export const MAX_MERC_LAT = 85.05112878;

export function robinsonX(lat) {
  const t = Math.min(Math.abs(lat), 90) / 5;
  const i = Math.min(Math.floor(t), 17);
  const f = t - i;
  return ROB_X[i] + (ROB_X[i + 1] - ROB_X[i]) * f;
}

export function robinsonY(lat) {
  const t = Math.min(Math.abs(lat), 90) / 5;
  const i = Math.min(Math.floor(t), 17);
  const f = t - i;
  const v = ROB_Y[i] + (ROB_Y[i + 1] - ROB_Y[i]) * f;
  return Math.sign(lat) * 90 * v;
}

/** world 坐标下的 y → 纬度 */
export function robinsonYInv(y) {
  const sign = Math.sign(y) || 1;
  const target = Math.min(Math.abs(y) / 90, 1);
  let lo = 0, hi = 18;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (ROB_Y[mid] < target) lo = mid; else hi = mid;
  }
  const span = ROB_Y[hi] - ROB_Y[lo] || 1e-9;
  const f = (target - ROB_Y[lo]) / span;
  return sign * (lo + Math.min(Math.max(f, 0), 1)) * 5;
}

export function mercY(lat) {
  const clamped = Math.max(-MAX_MERC_LAT, Math.min(MAX_MERC_LAT, lat));
  const p = (clamped * Math.PI) / 180;
  return (Math.log(Math.tan(Math.PI / 4 + p / 2)) * 180) / Math.PI;
}

export function mercYInv(y) {
  const v = (y * Math.PI) / 180;
  return ((2 * Math.atan(Math.exp(v)) - Math.PI / 2) * 180) / Math.PI;
}

/** 经纬度 → world */
export function toWorld(proj, lon, lat) {
  if (proj === 'mercator') return [lon, mercY(lat)];
  if (proj === 'robinson') return [lon * robinsonX(lat), robinsonY(lat)];
  return [lon, lat];
}

/** world → 经纬度 */
export function fromWorld(proj, x, y) {
  if (proj === 'mercator') return [x, mercYInv(y)];
  if (proj === 'robinson') {
    const lat = robinsonYInv(y);
    const k = robinsonX(lat) || 1e-9;
    return [x / k, lat];
  }
  return [x, y];
}

/** world 空间的纵向范围，用于限制缩放/取景 */
export function worldHeight(proj) {
  if (proj === 'mercator') return 2 * mercY(MAX_MERC_LAT);
  if (proj === 'robinson') return 180;
  return 180;
}

// ---------------------------------------------------------------------------
// 球面（globe）工具
// ---------------------------------------------------------------------------
export function lonLatToVec3(lon, lat) {
  const l = (lon * Math.PI) / 180;
  const p = (lat * Math.PI) / 180;
  const cp = Math.cos(p);
  return [cp * Math.sin(l), Math.sin(p), cp * Math.cos(l)];
}

export function vec3ToLonLat(x, y, z) {
  const r = Math.hypot(x, y, z) || 1;
  const lat = (Math.asin(Math.max(-1, Math.min(1, y / r))) * 180) / Math.PI;
  const lon = (Math.atan2(x, z) * 180) / Math.PI;
  return [lon, lat];
}

/** 由球心经纬度构造旋转矩阵（行主序 3x3），把世界点旋转到视线坐标系 */
export function globeMatrix(lonDeg, latDeg) {
  const l = (lonDeg * Math.PI) / 180;
  const p = (latDeg * Math.PI) / 180;
  const cl = Math.cos(l), sl = Math.sin(l);
  const cp = Math.cos(p), sp = Math.sin(p);
  // 先绕 y 轴转 -lon，再绕 x 轴转 +lat
  const ry = [
    [cl, 0, -sl],
    [0, 1, 0],
    [sl, 0, cl],
  ];
  const rx = [
    [1, 0, 0],
    [0, cp, -sp],
    [0, sp, cp],
  ];
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      m[i][j] = rx[i][0] * ry[0][j] + rx[i][1] * ry[1][j] + rx[i][2] * ry[2][j];
    }
  }
  return m;
}

export function applyMat3(m, v) {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

// ---------------------------------------------------------------------------
// GLSL：与上面完全一致的投影实现
// ---------------------------------------------------------------------------
export const GLSL_PROJECT = /* glsl */ `
uniform int uProj;          // 0=mercator 1=robinson 2=equirect 3=globe
uniform vec2 uCenter;       // 视图中心（globe 时忽略，用 uRot）
uniform float uScale;       // 每「world 度」的像素数
uniform vec2 uViewport;     // 画布像素尺寸
uniform mat3 uRot;          // globe 旋转
uniform float uRadius;      // globe 球半径（像素）

const float MAXMERC = 85.05112878;
const float ROB_X[19] = float[19](1.0,0.9986,0.9954,0.99,0.9822,0.973,0.96,0.9427,0.9216,0.8962,
                                  0.8679,0.835,0.7986,0.7597,0.7186,0.6732,0.6213,0.5722,0.5322);
const float ROB_Y[19] = float[19](0.0,0.062,0.124,0.186,0.248,0.31,0.372,0.434,0.4958,0.5571,
                                  0.6176,0.6769,0.7346,0.7903,0.8435,0.8936,0.9394,0.9761,1.0);

float mercY(float lat) {
  float p = radians(clamp(lat, -MAXMERC, MAXMERC));
  return degrees(log(tan(3.141592653589793 * 0.25 + p * 0.5)));
}

vec2 robinson(float lon, float lat) {
  float t = min(abs(lat), 90.0) / 5.0;
  int i = int(min(floor(t), 17.0));
  float f = t - float(i);
  float x = mix(ROB_X[i], ROB_X[i + 1], f);
  float y = mix(ROB_Y[i], ROB_Y[i + 1], f);
  return vec2(lon * x, sign(lat) * 90.0 * y);
}

vec2 worldOf(vec2 lonlat) {
  if (uProj == 0) return vec2(lonlat.x, mercY(lonlat.y));
  if (uProj == 1) return robinson(lonlat.x, lonlat.y);
  if (uProj == 3) { // globe 不进入平面路径
    return vec2(lonlat.x, lonlat.y);
  }
  return lonlat;
}

// 返回 clip 坐标；z>0 表示位于球面正面
// 屏幕像素坐标系统一为「x 向右、y 向下」，最后再翻转成裁剪空间（y 向上）。
// 这样平面投影与球面投影的朝向不会互相打架。
vec4 pixelToClip(vec2 px) {
  return vec4(px.x / (uViewport.x * 0.5), -px.y / (uViewport.y * 0.5), 0.0, 1.0);
}

vec4 projectPoint(vec2 lonlat, out float facing) {
  if (uProj == 3) {
    float l = radians(lonlat.x);
    float p = radians(clamp(lonlat.y, -89.999, 89.999));
    float cp = cos(p);
    vec3 v = vec3(cp * sin(l), sin(p), cp * cos(l));
    vec3 r = uRot * v;
    facing = r.z;
    return pixelToClip(vec2(r.x, -r.y) * uRadius);
  }
  vec2 w = worldOf(lonlat);
  vec2 sp = (w - uCenter) * vec2(uScale, -uScale);
  facing = 1.0;
  return pixelToClip(sp);
}
`;

/** 供 CPU 侧复用：屏幕坐标 → 经纬度 */
export function screenToLonLat(view, px, py) {
  const { proj, center, scale, width, height, rot, radius } = view;
  const dx = (px - width / 2) / scale;
  const dy = -(py - height / 2) / scale;
  if (proj === 'globe') {
    const nx = (px - width / 2) / radius;
    const ny = -(py - height / 2) / radius;
    const r2 = nx * nx + ny * ny;
    if (r2 > 1) return null;
    const nz = Math.sqrt(1 - r2);
    // 反向旋转
    const v = [
      rot[0][0] * nx + rot[1][0] * ny + rot[2][0] * nz,
      rot[0][1] * nx + rot[1][1] * ny + rot[2][1] * nz,
      rot[0][2] * nx + rot[1][2] * ny + rot[2][2] * nz,
    ];
    return vec3ToLonLat(v[0], v[1], v[2]);
  }
  return fromWorld(proj, center[0] + dx, center[1] + dy);
}

/** 经纬度 → 屏幕像素 */
export function lonLatToScreen(view, lon, lat) {
  const { proj, center, scale, width, height, rot, radius } = view;
  if (proj === 'globe') {
    const v = lonLatToVec3(lon, lat);
    const r = applyMat3(rot, v);
    if (r[2] <= 0) return null;
    return [width / 2 + r[0] * radius, height / 2 - r[1] * radius, r[2]];
  }
  const [wx, wy] = toWorld(proj, lon, lat);
  return [width / 2 + (wx - center[0]) * scale, height / 2 - (wy - center[1]) * scale, 1];
}
