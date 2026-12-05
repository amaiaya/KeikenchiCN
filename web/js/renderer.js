/**
 * WebGL2 渲染器：行政区填充、边界线、轨迹点、栅格底图、经纬网。
 *
 * 所有几何都以「经纬度」上传一次，投影在顶点着色器里完成，
 * 因此切换投影、平移、缩放都不需要重新上传几何。
 */
import earcut from './vendor/earcut.js';
import { GLSL_PROJECT, mercY, fromWorld, MAX_MERC_LAT } from './projections.js';

const FILL_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aLonLat;
in float aId;
uniform sampler2D uRegionTex;
uniform int uTexW;
out vec4 vColor;
out float vFacing;
${GLSL_PROJECT}
uniform vec4 uPalette[8];
uniform float uAlpha;
void main() {
  float facing;
  gl_Position = projectPoint(aLonLat, facing);
  vFacing = facing;
  int id = int(aId + 0.5);
  int x = id % uTexW;
  int y = id / uTexW;
  float idx = texelFetch(uRegionTex, ivec2(x, y), 0).r * 255.0;
  vColor = uPalette[int(idx)];
  vColor.a *= uAlpha;
}`;

const FILL_FS = /* glsl */ `#version 300 es
precision highp float;
in vec4 vColor;
in float vFacing;
out vec4 outColor;
void main() {
  if (vFacing < 0.0) discard;
  outColor = vColor;
}`;

// 粗线：每个线段一个实例，用 4 个顶点的模板在屏幕空间里膨胀成四边形
const LINE_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aA;
in vec2 aB;
in vec2 aCorner;
uniform float uWidth;
out float vFacing;
${GLSL_PROJECT}
void main() {
  float fa, fb;
  vec4 pa = projectPoint(aA, fa);
  vec4 pb = projectPoint(aB, fb);
  // 还原成「y 向下」的屏幕像素，做屏幕空间膨胀，再转回裁剪空间
  vec2 sa = vec2(pa.x, -pa.y) / pa.w * uViewport * 0.5;
  vec2 sb = vec2(pb.x, -pb.y) / pb.w * uViewport * 0.5;
  vec2 d = sb - sa;
  float len = length(d);
  vec2 dir = len > 0.0001 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  vec2 pos = mix(sa, sb, aCorner.x) + nrm * aCorner.y * (uWidth * 0.5);
  vFacing = min(fa, fb);
  if (len < 0.0001) { pos = vec2(-1e6); }
  gl_Position = pixelToClip(pos);
}`;

const LINE_FS = /* glsl */ `#version 300 es
precision highp float;
in float vFacing;
uniform vec4 uColor;
out vec4 outColor;
void main() {
  if (vFacing < 0.0) discard;
  outColor = uColor;
}`;

const POINT_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aLonLat;
uniform float uSize;
out float vFacing;
${GLSL_PROJECT}
void main() {
  float facing;
  vec4 p = projectPoint(aLonLat, facing);
  gl_Position = p;
  vFacing = facing;
  gl_PointSize = uSize;
}`;

const POINT_FS = /* glsl */ `#version 300 es
precision highp float;
in float vFacing;
uniform vec4 uColor;
out vec4 outColor;
void main() {
  if (vFacing < 0.0) discard;
  vec2 d = gl_PointCoord - vec2(0.5);
  if (dot(d, d) > 0.25) discard;
  outColor = uColor;
}`;

const TILE_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aLonLat;
in vec2 aUV;
out vec2 vUV;
out float vFacing;
${GLSL_PROJECT}
void main() {
  float facing;
  gl_Position = projectPoint(aLonLat, facing);
  vUV = aUV;
  vFacing = facing;
}`;

const TILE_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUV;
in float vFacing;
uniform sampler2D uTex;
uniform float uOpacity;
out vec4 outColor;
void main() {
  if (vFacing < 0.0) discard;
  vec4 c = texture(uTex, vUV);
  outColor = vec4(c.rgb, c.a * uOpacity);
}`;

const DISK_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aPos;
uniform vec2 uViewport;
uniform float uRadius;
out vec2 vPos;
void main() {
  vPos = aPos;
  gl_Position = vec4(aPos * uRadius / (uViewport * 0.5), 0.0, 1.0);
}`;

const DISK_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vPos;
uniform vec4 uColor;
out vec4 outColor;
void main() {
  float r = length(vPos);
  if (r > 1.0) discard;
  float shade = 0.82 + 0.18 * sqrt(max(0.0, 1.0 - r * r));
  outColor = vec4(uColor.rgb * shade, uColor.a);
}`;

const EMPTY_PALETTE = new Float32Array(8 * 4);

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`着色器编译失败: ${log}`);
  }
  return sh;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  const v = compile(gl, gl.VERTEX_SHADER, vs);
  const f = compile(gl, gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`着色器链接失败: ${gl.getProgramInfoLog(p)}`);
  }
  gl.deleteShader(v);
  gl.deleteShader(f);
  const uniforms = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    const name = info.name.replace(/\[0\]$/, '');
    uniforms[name] = gl.getUniformLocation(p, info.name);
  }
  return { program: p, uniforms };
}

/** 屏幕上大概多少度 = 1 像素；用于按缩放级别抽稀顶点 */
function pixelDegrees(view) {
  return 1 / Math.max(view.scale, 1e-6);
}

/** Douglas-Peucker，输入为 [x0,y0,x1,y1,...] */
function simplify(points, tol) {
  const n = points.length / 2;
  if (n <= 4 || tol <= 0) return points;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [first, last] = stack.pop();
    let maxD = -1;
    let idx = -1;
    const ax = points[first * 2], ay = points[first * 2 + 1];
    const bx = points[last * 2], by = points[last * 2 + 1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      const px = points[i * 2], py = points[i * 2 + 1];
      let d;
      if (len2 === 0) {
        d = (px - ax) * (px - ax) + (py - ay) * (py - ay);
      } else {
        let t = ((px - ax) * dx + (py - ay) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = ax + t * dx, qy = ay + t * dy;
        d = (px - qx) * (px - qx) + (py - qy) * (py - qy);
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol2 && idx > 0) {
      keep[idx] = 1;
      stack.push([first, idx], [idx, last]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i * 2], points[i * 2 + 1]);
  return out.length >= 6 ? out : points;
}

function lowerBound(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** 环的有向面积（只用来比较大小和判方向） */
function ringArea(points) {
  let a = 0;
  const n = points.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += points[i * 2] * points[j * 2 + 1] - points[j * 2] * points[i * 2 + 1];
  }
  return a / 2;
}

/** 点是否在环内（射线法） */
function pointInRing(x, y, points) {
  let inside = false;
  const n = points.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = points[i * 2];
    const yi = points[i * 2 + 1];
    const xj = points[j * 2];
    const yj = points[j * 2 + 1];
    if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 环是否整体落在另一个环里：抽样若干点，多数在内才算 */
function ringInsideRing(inner, outer) {
  const n = inner.length / 2;
  const samples = Math.min(8, n);
  if (!samples) return false;
  let hits = 0;
  for (let k = 0; k < samples; k++) {
    const i = Math.floor((k * n) / samples);
    if (pointInRing(inner[i * 2], inner[i * 2 + 1], outer)) hits++;
  }
  return hits >= samples * 0.8;
}

/**
 * 把同一区域的若干环分成「外环 + 各自的洞」。
 * 边界数据里，飞地（如加格达奇区之于鄂伦春自治旗）会写成一条被外环包住的内环，
 * 必须当洞处理，否则整块飞地会被这个区域填满。
 * 注意：数据里有大量近乎退化的细小环，判定洞时要排除它们（面积要明显更小 + 整环在内）。
 */
function splitOuterAndHoles(rings) {
  // 丢掉面积几乎为 0 的退化环，它们既画不出来，也会干扰内外判定
  const valid = rings.filter((ring) => Math.abs(ringArea(ring)) > 1e-10);
  const n = valid.length;
  if (!n) return [];
  if (n === 1) return [{ outer: valid[0], holes: [] }];

  const signed = valid.map((ring) => ringArea(ring));
  const areas = signed.map((a) => Math.abs(a));
  // 打包时用 shapely 合并过，方向可信：外环正、洞负。没有负环时再退回包含关系判断。
  const hasExplicitHoles = signed.some((a) => a < 0);

  const parent = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const isHole = hasExplicitHoles
      ? signed[i] < 0
      : false;
    let best = -1;
    let bestArea = Infinity;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      if (!hasExplicitHoles && areas[j] <= areas[i] * 1.05) continue;  // 兜底：外环要明显更大
      if (hasExplicitHoles) {
        if (signed[j] < 0) continue;                 // 洞不能当外环
        if (!isHole) continue;                       // 外环不用找父级
      }
      if (!ringInsideRing(valid[i], valid[j])) continue;
      if (areas[j] < bestArea) { bestArea = areas[j]; best = j; }
    }
    parent[i] = best;
  }

  const groups = [];
  for (let i = 0; i < n; i++) {
    if (parent[i] !== -1) continue;
    const holes = [];
    for (let j = 0; j < n; j++) if (parent[j] === i) holes.push(valid[j]);
    groups.push({ outer: valid[i], holes });
  }
  return groups;
}

export class MapRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    this.gl = gl;

    this.fillProg = program(gl, FILL_VS, FILL_FS);
    this.lineProg = program(gl, LINE_VS, LINE_FS);
    this.pointProg = program(gl, POINT_VS, POINT_FS);
    this.tileProg = program(gl, TILE_VS, TILE_FS);
    this.diskProg = program(gl, DISK_VS, DISK_FS);

    this.quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1]), gl.STATIC_DRAW);

    this.diskBuf = gl.createBuffer();
    const circle = [];
    const seg = 128;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      circle.push(0, 0, Math.cos(a0), Math.sin(a0), Math.cos(a1), Math.sin(a1));
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.diskBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(circle), gl.STATIC_DRAW);

    this.datasets = [];
    this.points = null;
    this.pointsBuffer = null;
    this.pointCount = 0;

    this.regionTex = null;
    this.regionTexW = 1024;
    this.regionTexH = 1;
    this.regionData = null;

    this.meshes = new Map();
    this.builtKey = '';
    this.builtRect = null;

    this.tiles = new Map();
    this.tileMeshCache = new Map();
    this.tileSource = null;
    this.tileQueue = 0;
    this.tileAttribs = new Map();

    this.palette = new Float32Array(EMPTY_PALETTE);
    this.options = {
      fillOpacity: 0.9,
      borderColor: [0.15, 0.15, 0.18, 0.75],
      borderWidth: 0.8,
      showBorders: true,
      pointColor: [0.86, 0.16, 0.12, 0.85],
      pointSize: 1.6,
      showPoints: true,
      showGraticule: true,
      tileOpacity: 0.95,
    };
    this.dpr = 1;
  }

  // ------------------------------------------------------------------
  setDatasets(datasets) {
    this.datasets = datasets;
    // 全局 id 偏移
    let offset = 0;
    for (const ds of datasets) {
      ds.idOffset = offset;
      offset += ds.regions;  // 每个数据集槽位按末级区域数分配，各层级都能落进去
    }
    this.totalRegions = offset;
    this.regionTexW = Math.min(1024, Math.max(1, offset));
    this.regionTexH = Math.max(1, Math.ceil(offset / this.regionTexW));
    this.regionData = new Uint8Array(this.regionTexW * this.regionTexH * 4);
    const gl = this.gl;
    if (this.regionTex) gl.deleteTexture(this.regionTex);
    this.regionTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.regionTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.regionTexW, this.regionTexH, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.regionData);
    this.meshes.clear();
    this.builtKey = '';
  }

  /** labels: Map<globalId, labelIndex(0..7)> */
  setLabels(labelOf) {
    const data = this.regionData;
    if (!data) return;
    data.fill(0);
    for (const ds of this.datasets) {
      if (!ds.visible || !ds.display) continue;
      const n = ds.display.geo.nRegions;
      for (let i = 0; i < n; i++) {
        const gid = ds.idOffset + i;
        const v = labelOf(ds, i) ?? 5;
        const pos = gid * 4;
        data[pos] = v;
        data[pos + 3] = 255;
      }
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.regionTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.regionTexW, this.regionTexH, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }

  setPalette(colors) {
    for (let i = 0; i < 8; i++) {
      const c = colors[i] || [0, 0, 0, 0];
      this.palette[i * 4] = c[0];
      this.palette[i * 4 + 1] = c[1];
      this.palette[i * 4 + 2] = c[2];
      this.palette[i * 4 + 3] = c[3];
    }
  }

  setPoints(points) {
    this.points = points;
    const gl = this.gl;
    if (this.pointsBuffer) gl.deleteBuffer(this.pointsBuffer);
    // 全部轨迹点一次性上传，不做任何抽稀
    const data = new Float32Array(points.count * 2);
    for (let i = 0; i < points.count; i++) {
      data[i * 2] = points.lon[i];
      data[i * 2 + 1] = points.lat[i];
    }
    this.pointsBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointsBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    this.pointCount = points.count;

    // 交互过程中的低精度副本（1/12）：只用于拖动/缩放时保持流畅，
    // 停下来就换回全量，最终画面仍然是完整的 500 万点。
    const stride = 12;
    const coarse = new Float32Array(Math.ceil(points.count / stride) * 2);
    let k = 0;
    for (let i = 0; i < points.count; i += stride) {
      coarse[k++] = data[i * 2];
      coarse[k++] = data[i * 2 + 1];
    }
    if (this.coarseBuffer) gl.deleteBuffer(this.coarseBuffer);
    this.coarseBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.coarseBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, coarse, gl.STATIC_DRAW);
    this.coarseCount = k / 2;
    for (const key of ['pointVao', 'pointVaoCoarse']) {
      if (this[key]) { gl.deleteVertexArray(this[key]); this[key] = null; }
    }
    this.pointsLat = points.lat;
  }

  resize(width, height, dpr) {
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.width = width;
    this.height = height;
  }

  uniformContext(view) {
    const gl = this.gl;
    return {
      uProj: view.proj === 'mercator' ? 0 : view.proj === 'robinson' ? 1 : view.proj === 'equirect' ? 2 : 3,
      uCenter: view.center,
      uScale: view.scale,
      uViewport: [this.width, this.height],
      uRot: view.rot,
      uRadius: view.radius,
    };
  }

  applyCommonUniforms(prog, view) {
    const gl = this.gl;
    const ctx = this.uniformContext(view);
    gl.uniform1i(prog.uniforms.uProj, ctx.uProj);
    if (prog.uniforms.uCenter) gl.uniform2fv(prog.uniforms.uCenter, ctx.uCenter);
    if (prog.uniforms.uScale) gl.uniform1f(prog.uniforms.uScale, ctx.uScale * this.dpr);
    if (prog.uniforms.uViewport) gl.uniform2fv(prog.uniforms.uViewport, [this.canvas.width, this.canvas.height]);
    if (prog.uniforms.uRot) {
      const r = ctx.uRot || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
      gl.uniformMatrix3fv(prog.uniforms.uRot, false, [
        r[0][0], r[1][0], r[2][0],
        r[0][1], r[1][1], r[2][1],
        r[0][2], r[1][2], r[2][2],
      ]);
    }
    if (prog.uniforms.uRadius) gl.uniform1f(prog.uniforms.uRadius, ctx.uRadius * this.dpr);
  }

  // ------------------------------------------------------------------
  // 几何构建：按当前视野挑选区域并按像素精度抽稀
  // ------------------------------------------------------------------
  viewRect(view) {
    if (view.proj === 'globe') return null;
    const halfW = this.width / 2 / view.scale;
    const halfH = this.height / 2 / view.scale;
    return [view.center[0] - halfW, view.center[1] - halfH, view.center[0] + halfW, view.center[1] + halfH];
  }

  shouldRebuild(view) {
    if (view.proj === 'globe') {
      return this.builtKey !== `globe|${Math.round(Math.log2(view.scale) * 6)}`;
    }
    const rect = this.viewRect(view);
    const key = `${view.proj}|${Math.round(Math.log2(view.scale) * 6)}`;
    if (key !== this.builtKey) return true;
    if (!this.builtRect) return true;
    const b = this.builtRect;
    // 视野接近已构建范围边界时重建
    const w = b[2] - b[0];
    const h = b[3] - b[1];
    return rect[0] < b[0] + w * 0.12 || rect[2] > b[2] - w * 0.12
        || rect[1] < b[1] + h * 0.12 || rect[3] > b[3] - h * 0.12;
  }

  rebuild(view) {
    const gl = this.gl;
    const tol = pixelDegrees(view) * 0.6;
    const rect = this.viewRect(view);
    let buildRect = null;
    if (rect) {
      const w = rect[2] - rect[0];
      const h = rect[3] - rect[1];
      // 先在世界坐标里留出 50% 余量，再换算回经纬度供包围盒裁剪使用
      const x0 = rect[0] - w * 0.5;
      const x1 = rect[2] + w * 0.5;
      const y0 = rect[1] - h * 0.5;
      const y1 = rect[3] + h * 0.5;
      const corners = [fromWorld(view.proj, x0, y0), fromWorld(view.proj, x1, y0),
                       fromWorld(view.proj, x0, y1), fromWorld(view.proj, x1, y1)];
      buildRect = [
        Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])),
        Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1])),
      ];
    }

    for (const ds of this.datasets) {
      const mesh = this.meshes.get(ds.id);
      const display = ds.display;
      const need = ds.visible && display;
      if (!need) {
        if (mesh) { gl.deleteBuffer(mesh.vertexBuffer); gl.deleteBuffer(mesh.lineBuffer); this.meshes.delete(ds.id); }
        continue;
      }
      this.buildMesh(ds, mesh, tol, buildRect, display);
    }
    this.builtKey = view.proj === 'globe'
      ? `globe|${Math.round(Math.log2(view.scale) * 6)}`
      : `${view.proj}|${Math.round(Math.log2(view.scale) * 6)}`;
    this.builtRect = rect;
  }

  buildMesh(ds, existing, tol, buildRect, display) {
    const gl = this.gl;
    const { regionRingStart, ringPointStart, lon, lat, nRegions } = display.geo;
    const bboxes = display.bboxes;
    if (!ds.ringCache) ds.ringCache = new Map();

    const idxs = [];
    if (buildRect && lon.length) {
      const [x0, y0, x1, y1] = buildRect;
      for (let i = 0; i < nRegions; i++) {
        const b0 = bboxes[i * 4], b1 = bboxes[i * 4 + 1];
        if (bboxes[i * 4 + 2] < x0 || b0 > x1 || bboxes[i * 4 + 3] < y0 || b1 > y1) continue;
        idxs.push(i);
      }
    } else {
      for (let i = 0; i < nRegions; i++) idxs.push(i);
    }

    const verts = [];
    const segs = [];
    const cache = ds.ringCache;
    for (const ri of idxs) {
      const rs = regionRingStart[ri];
      const re = regionRingStart[ri + 1];
      const gid = ds.idOffset + ri;
      const rings = [];
      for (let r = rs; r < re; r++) {
        const pts = this.ringPoints(display, r, tol);
        if (pts && pts.length >= 6) rings.push(pts);
      }
      if (!rings.length) continue;

      // 外环 + 洞：earcut 需要把洞的起点下标单独传给 holeIndices
      for (const group of splitOuterAndHoles(rings)) {
        const data = group.outer.slice();
        const holeIndices = [];
        for (const hole of group.holes) {
          holeIndices.push(data.length / 2);
          for (let i = 0; i < hole.length; i++) data.push(hole[i]);
        }
        const tri = earcut(data, holeIndices.length ? holeIndices : undefined, 2);
        for (let t = 0; t < tri.length; t++) {
          const pi = tri[t] * 2;
          verts.push(data[pi], data[pi + 1], gid);
        }
      }

      // 边界线段：外环和洞都要画
      for (const pts of rings) {
        const n = pts.length / 2;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          segs.push(pts[i * 2], pts[i * 2 + 1], pts[j * 2], pts[j * 2 + 1]);
        }
      }
    }

    let mesh = existing;
    if (!mesh) {
      mesh = {};
      this.meshes.set(ds.id, mesh);
    }
    if (!mesh.vertexBuffer) {
      mesh.vertexBuffer = gl.createBuffer();
      mesh.lineBuffer = gl.createBuffer();
    }
    const fillData = new Float32Array(verts);
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, fillData, gl.DYNAMIC_DRAW);
    mesh.vertexCount = fillData.length / 3;

    const segData = new Float32Array(segs);
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, segData, gl.DYNAMIC_DRAW);
    mesh.segmentCount = segData.length / 4;

    if (!mesh.fillVao) {
      mesh.fillVao = gl.createVertexArray();
      gl.bindVertexArray(mesh.fillVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vertexBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 12, 8);
      gl.bindVertexArray(null);

      mesh.lineVao = gl.createVertexArray();
      gl.bindVertexArray(mesh.lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.lineBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
      gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
      gl.vertexAttribDivisor(1, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(2, 0);
      gl.bindVertexArray(null);
    }
  }

  /** 取一条环（按容差抽稀后）的坐标数组，结果缓存 */
  ringPoints(display, ringIndex, tol) {
    const bucket = tol > 1e-6 ? Math.round(Math.log2(Math.max(tol, 1e-9)) * 2) : 999;
    const key = ringIndex * 2048 + (bucket + 64);
    if (!display.ringCache) display.ringCache = new Map();
    const cache = display.ringCache;
    let pts = cache.get(key);
    if (pts) return pts;
    const { ringPointStart, lon, lat } = display.geo;
    const ps = ringPointStart[ringIndex];
    const pe = ringPointStart[ringIndex + 1];
    const count = pe - ps;
    if (count < 3) return null;
    if (bucket === 999 || count < 8) {
      pts = new Array(count * 2);
      for (let i = 0; i < count; i++) {
        pts[i * 2] = lon[ps + i];
        pts[i * 2 + 1] = lat[ps + i];
      }
    } else {
      const arr = new Array(count * 2);
      for (let i = 0; i < count; i++) {
        arr[i * 2] = lon[ps + i];
        arr[i * 2 + 1] = lat[ps + i];
      }
      pts = simplify(arr, tol);
    }
    if (cache.size > 60000) cache.clear();
    cache.set(key, pts);
    return pts;
  }

  // ------------------------------------------------------------------
  // 栅格底图
  // ------------------------------------------------------------------
  setTileSource(template) {
    if (this.tileSource === template) return;
    this.tileSource = template;
    this.tileMeshCache.clear();
    for (const t of this.tiles.values()) {
      if (t.tex) this.gl.deleteTexture(t.tex);
    }
    this.tiles.clear();
  }

  tileZoom(view) {
    const z = Math.floor(Math.log2(Math.max(view.scale, 1e-6) * 360 / 256));
    return Math.max(1, Math.min(17, z + 1));
  }

  ensureTile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    let tile = this.tiles.get(key);
    if (tile) return tile;
    tile = { tex: null, ready: false, failed: false };
    this.tiles.set(key, tile);
    const gl = this.gl;
    const url = this.tileSource.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      tile.tex = tex;
      tile.ready = true;
      this.onTileLoaded?.();
    };
    img.onerror = () => { tile.failed = true; this.onTileFailed?.(); };
    img.src = url;
    return tile;
  }

  tileMesh(z, x, y, view) {
    const subdivisions = view.proj === 'mercator' || view.proj === 'equirect'
      ? 1
      : Math.max(1, Math.min(10, Math.round(360 / Math.pow(2, z) / 1.5)));
    const key = `${z}/${x}/${y}|${view.proj}|${subdivisions}`;
    let mesh = this.tileMeshCache.get(key);
    if (mesh) return mesh;
    const n = subdivisions;
    const lon0 = (x / Math.pow(2, z)) * 360 - 180;
    const lon1 = ((x + 1) / Math.pow(2, z)) * 360 - 180;
    const latOf = (ty) => {
      const v = Math.PI - (2 * Math.PI * ty) / Math.pow(2, z);
      return (Math.atan(Math.sinh(v)) * 180) / Math.PI;
    };
    const lat0 = latOf(y);
    const lat1 = latOf(y + 1);
    const verts = [];
    const idx = [];
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const u = i / n;
        const v = j / n;
        verts.push(lon0 + (lon1 - lon0) * u, lat0 + (lat1 - lat0) * v, u, v);
      }
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * (n + 1) + i;
        const b = a + 1;
        const c = a + (n + 1);
        const d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    const gl = this.gl;
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    mesh = { vbo, ibo, count: idx.length };
    this.tileMeshCache.set(key, mesh);
    return mesh;
  }

  drawTiles(view) {
    if (!this.tileSource) return;
    const gl = this.gl;
    const z = this.tileZoom(view);
    const nTiles = Math.pow(2, z);
    const prog = this.tileProg;
    gl.useProgram(prog.program);
    this.applyCommonUniforms(prog, view);
    gl.uniform1f(prog.uniforms.uOpacity, this.options.tileOpacity);
    gl.uniform1i(prog.uniforms.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);

    // 统一换算成「经纬度可见范围」，再据此挑瓦片
    let lon0, lon1, lat0, lat1;
    if (view.proj === 'globe') {
      const spanLat = Math.max(25, Math.min(80, 90 - Math.abs(view.centerLat) * 0.5));
      const spanLon = Math.max(25, Math.min(180, 100 / Math.max(0.2, Math.cos((view.centerLat * Math.PI) / 180))));
      lon0 = view.centerLon - spanLon;
      lon1 = view.centerLon + spanLon;
      lat0 = Math.max(-85, view.centerLat - spanLat);
      lat1 = Math.min(85, view.centerLat + spanLat);
    } else {
      const rect = this.viewRect(view);
      const a = fromWorld(view.proj, rect[0], rect[1]);
      const b = fromWorld(view.proj, rect[2], rect[3]);
      lon0 = Math.min(a[0], b[0]);
      lon1 = Math.max(a[0], b[0]);
      lat0 = Math.min(a[1], b[1]);
      lat1 = Math.max(a[1], b[1]);
    }
    lat0 = Math.max(-MAX_MERC_LAT, lat0);
    lat1 = Math.min(MAX_MERC_LAT, lat1);
    lon0 = Math.max(-180, lon0);
    lon1 = Math.min(180, lon1);
    if (!(lon1 > lon0) || !(lat1 > lat0)) return;

    const tx0 = Math.floor(((lon0 + 180) / 360) * nTiles);
    const tx1 = Math.floor(((lon1 + 180) / 360) * nTiles);
    const tLat = (lat) => ((180 - mercY(lat)) / 360) * nTiles;
    const ty0 = Math.floor(tLat(lat1));
    const ty1 = Math.floor(tLat(lat0));
    const list = [];
    for (let ty = Math.max(0, ty0); ty <= Math.min(nTiles - 1, ty1); ty++) {
      for (let tx = Math.max(0, tx0); tx <= Math.min(nTiles - 1, tx1); tx++) list.push([tx, ty]);
    }
    if (list.length > 320) list = list.slice(0, 320);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    for (const [tx, ty] of list) {
      const tile = this.ensureTile(z, tx, ty);
      if (!tile.ready || !tile.tex) continue;
      const wrap = tx < 0 ? 0 : tx;
      const mesh = this.tileMesh(z, Math.max(0, Math.min(nTiles - 1, wrap)), ty, view);
      gl.bindTexture(gl.TEXTURE_2D, tile.tex);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vbo);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ibo);
      gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
    }
  }

  // ------------------------------------------------------------------
  draw(view, opts = {}) {
    const gl = this.gl;
    if (this.shouldRebuild(view)) this.rebuild(view);

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.clearColor(0.98, 0.98, 0.98, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    if (view.proj === 'globe') {
      const prog = this.diskProg;
      gl.useProgram(prog.program);
      gl.uniform2fv(prog.uniforms.uViewport, [this.canvas.width, this.canvas.height]);
      gl.uniform1f(prog.uniforms.uRadius, view.radius * this.dpr);
      gl.uniform4fv(prog.uniforms.uColor, opts.ocean || [0.87, 0.92, 0.97, 1]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.diskBuf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 128 * 3);
    }

    this.drawTiles(view);

    // 填充
    const fp = this.fillProg;
    gl.useProgram(fp.program);
    this.applyCommonUniforms(fp, view);
    gl.uniform4fv(fp.uniforms.uPalette, this.palette);
    gl.uniform1f(fp.uniforms.uAlpha, this.options.fillOpacity);
    gl.uniform1i(fp.uniforms.uTexW, this.regionTexW);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.regionTex);
    gl.uniform1i(fp.uniforms.uRegionTex, 1);

    for (const ds of this.datasets) {
      const mesh = this.meshes.get(ds.id);
      if (!ds.visible || !mesh || !mesh.vertexCount) continue;
      gl.bindVertexArray(mesh.fillVao);
      gl.drawArrays(gl.TRIANGLES, 0, mesh.vertexCount);
    }
    gl.bindVertexArray(null);

    // 边界
    if (this.options.showBorders && this.options.borderWidth > 0) {
      const lp = this.lineProg;
      gl.useProgram(lp.program);
      this.applyCommonUniforms(lp, view);
      // 边界线宽随缩放自动收敛：缩小时细一些，放大时按设定值
      const adaptive = Math.min(2.2, Math.max(0.4, Math.sqrt(view.scale / 4)));
      gl.uniform1f(lp.uniforms.uWidth, this.options.borderWidth * adaptive * this.dpr);
      gl.uniform4fv(lp.uniforms.uColor, this.options.borderColor);
      for (const ds of this.datasets) {
        const mesh = this.meshes.get(ds.id);
        if (!ds.visible || !mesh || !mesh.segmentCount) continue;
        gl.bindVertexArray(mesh.lineVao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, mesh.segmentCount);
      }
      gl.bindVertexArray(null);
    }

    // 轨迹点
    if (this.options.showPoints && this.pointCount) {
      const pp = this.pointProg;
      gl.useProgram(pp.program);
      this.applyCommonUniforms(pp, view);
      // 放大时点稍微变大（缩小时保持不变），免得放大后点看起来太小
      const zoomLevel = Math.log2(Math.max(view.scale, 1e-6));
      const grow = Math.min(3, 1 + Math.max(0, zoomLevel - 3) * 0.17);
      gl.uniform1f(pp.uniforms.uSize, this.options.pointSize * grow * this.dpr);
      gl.uniform4fv(pp.uniforms.uColor, this.options.pointColor);
      const coarse = !!this.options.lowDetail && this.coarseCount;
      const vaoKey = coarse ? 'pointVaoCoarse' : 'pointVao';
      const buf = coarse ? this.coarseBuffer : this.pointsBuffer;
      if (!this[vaoKey]) {
        this[vaoKey] = gl.createVertexArray();
        gl.bindVertexArray(this[vaoKey]);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
      }
      let start = 0;
      let count = coarse ? this.coarseCount : this.pointCount;
      // 全量缓冲按纬度排过序：只画视野纬度区间内的那一段
      if (!coarse && this.pointsLat && view.proj !== 'globe' && view.pickLat) {
        const range = view.pickLat();
        if (range) {
          start = lowerBound(this.pointsLat, range[0]);
          count = lowerBound(this.pointsLat, range[1]) - start;
        }
      }
      gl.bindVertexArray(this[vaoKey]);
      if (count > 0) gl.drawArrays(gl.POINTS, start, count);
      gl.bindVertexArray(null);
    }
  }
}
