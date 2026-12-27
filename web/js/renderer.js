/**
 * WebGL2 渲染器：行政区填充、边界线、轨迹点、栅格底图、经纬网。
 *
 * 所有几何都以「经纬度」上传一次，投影在顶点着色器里完成，
 * 因此切换投影、平移、缩放都不需要重新上传几何。
 */
import { tileRange } from './tiles.js?v=1.16';
import earcut from './vendor/earcut.js?v=1.15';
import { GLSL_PROJECT, boundaryGcjMode, pointsGcjMode, fromWorld, MAX_MERC_LAT } from './projections.js?v=1.15';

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
  // 每段两头各延长半个线宽：相邻线段在拐角处互相重叠，线宽较大时不会露出一块块矩形
  vec2 sa2 = sa - dir * (uWidth * 0.5);
  vec2 sb2 = sb + dir * (uWidth * 0.5);
  vec2 pos = mix(sa2, sb2, aCorner.x) + nrm * aCorner.y * (uWidth * 0.5);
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
layout(location=0) in vec2 aLonLat;
layout(location=1) in vec2 aSpan;  // [首次可见, 首次不可见)
uniform float uSize;
uniform float uDiffSize;  // 新增点的尺寸
uniform float uNode;      // 当前选中的节点下标
uniform float uDiff;      // 1 = 把「较上一节点新增」的点标成另一种颜色
out float vFacing;
out float vNew;
${GLSL_PROJECT}
void main() {
  bool keep = aSpan.x <= uNode && (aSpan.y == 0.0 || uNode < aSpan.y);
  vNew = keep && uNode > 0.0 && aSpan.x == uNode ? 1.0 : 0.0;
  if (!keep) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vFacing = 0.0;
    return;
  }
  float facing;
  vec4 p = projectPoint(aLonLat, facing);
  gl_Position = p;
  vFacing = facing;
  // 新增点用另一套尺寸，普通点用基础尺寸
  gl_PointSize = mix(uSize, uDiffSize, vNew * uDiff);
}`;

const POINT_FS = /* glsl */ `#version 300 es
precision highp float;
in float vFacing;
in float vNew;
uniform vec4 uColor;
uniform vec4 uDiffColor;
uniform float uDiff;
out vec4 outColor;
void main() {
  if (vFacing < 0.0) discard;
  vec2 d = gl_PointCoord - vec2(0.5);
  if (dot(d, d) > 0.25) discard;
  outColor = mix(uColor, uDiffColor, vNew * uDiff);
}`;

// 与点选共用 CSS 像素坐标，避免高倍率下大经纬度转 float 后偏移。
const PILGRIMAGE_VS = /* glsl */ `#version 300 es
precision highp float;
layout(location=0) in vec2 aPosition;
layout(location=1) in vec3 aColor;
uniform vec2 uScreen;
uniform float uSize;
out vec3 vColor;
void main() {
  vec2 pos = 2.0 * aPosition / uScreen - 1.0;
  gl_Position = vec4(pos.x, -pos.y, 0.0, 1.0);
  gl_PointSize = uSize;
  vColor = aColor;
}`;

const PILGRIMAGE_FS = /* glsl */ `#version 300 es
precision highp float;
in vec3 vColor;
uniform float uSize;
out vec4 outColor;
void main() {
  float r = length(gl_PointCoord - 0.5);
  if (r > 0.5) discard;
  float rim = smoothstep(0.32, 0.46, r) * smoothstep(3.0, 8.0, uSize);
  float alpha = 1.0 - smoothstep(0.5 - min(0.15, 0.7 / uSize), 0.5, r);
  outColor = vec4(mix(vColor, vec3(1.0), rim * 0.85), alpha);
}`;

const TILE_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aLonLat;
in vec2 aUV;
uniform vec3 uTileUV;
out vec2 vUV;
out float vFacing;
${GLSL_PROJECT}
void main() {
  float facing;
  gl_Position = projectPoint(aLonLat, facing);
  vUV = uTileUV.xy + aUV * uTileUV.z;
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

/** 屏幕上大概多少度 = 1 像素；用于按缩放级别抽样顶点 */
function pixelDegrees(view) {
  return 1 / Math.max(view.scale, 1e-6);
}

/** Douglas-Peucker 直接读取原始经纬度，避免为每个缩放档复制整条环。 */
function simplify(lon, lat, start, n, tol) {
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [0, n - 1];
  const tol2 = tol * tol;
  while (stack.length) {
    const last = stack.pop();
    const first = stack.pop();
    let maxD = -1;
    let idx = -1;
    const ax = lon[start + first], ay = lat[start + first];
    const bx = lon[start + last], by = lat[start + last];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      const px = lon[start + i], py = lat[start + i];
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
      stack.push(first, idx, idx, last);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(lon[start + i], lat[start + i]);
  return out.length >= 6 ? out : null;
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

export class MapRenderer {
  /** 创建所有 GL 资源；上下文丢失恢复后也走这里重建 */
  initGL() {
    const gl = this.gl;
    this.fillProg = program(gl, FILL_VS, FILL_FS);
    this.lineProg = program(gl, LINE_VS, LINE_FS);
    this.pointProg = program(gl, POINT_VS, POINT_FS);
    this.tileProg = program(gl, TILE_VS, TILE_FS);
    this.diskProg = program(gl, DISK_VS, DISK_FS);
    this.pilgrimage = null;

    this.quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1]), gl.STATIC_DRAW);

    this.diskVao = gl.createVertexArray();
    gl.bindVertexArray(this.diskVao);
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
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

  }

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
    this.contextLost = false;
    this.initGL();

    // 移动端切层级/底图时 WebGL 上下文可能被系统回收：先阻止默认行为，等恢复后重建全部资源，
    // 否则画布会一直停在最后一帧（看着像“卡死”，其实视图还在变）
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
      this.onContextLost?.();
    }, false);
    canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this.afterRestore();
    }, false);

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
    this.gcjProfile = 'none';   // GCJ-02 转换配置：none / amap / amap_sat / google_map
    this.chinaMask = null;      // 中国大陆覆盖率蒙版（0/255，1024x512）
    this.chinaMaskTex = null;
    this.maskRect = [73.0, 3.0, 136.0, 54.0];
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

  /** 标记哪些区域的边界要高亮：codes = Map<区域全局下标, 1(新增)|2(升级)> */
  setHighlightCodes(codes) {
    this.highlightCodes = codes || null;
    this.needsRender = true;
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

  /** 选择时间节点：只画在该节点可见的点 */
  setPointNode(index) {
    this.pointNode = index;
  }

  /** 差异模式：仅高亮本期有、上一期没有的点 */
  setPointDiff(on) {
    this.pointDiff = !!on;
    this.needsRender = true;
  }

  /** 上下文恢复后重建所有 GL 资源 */
  afterRestore() {
    this.initGL();
    this.meshes = new Map();
    this.builtKey = '';
    this.builtRect = null;
    this.lodVaos = new Map();
    this.lods = null;
    this.regionTex = null;
    this.regionData = null;
    this.tiles?.clear();
    this.tileMeshCache?.clear();
    this.tileAttribs?.clear();
    if (this.points) this.setPoints(this.points, this.intervals);
    this.needsRender = true;
    this.onRestored?.();
  }

  drawPilgrimage(vertices, count, diameter, changed) {
    if (this.contextLost || !count) return;
    const gl = this.gl;
    if (!this.pilgrimage) {
      const shader = program(gl, PILGRIMAGE_VS, PILGRIMAGE_FS);
      const vao = gl.createVertexArray();
      const buffer = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, vertices.byteLength, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 20, 8);
      this.pilgrimage = { shader, vao, buffer };
      changed = true;
    }
    const { shader, vao, buffer } = this.pilgrimage;
    if (changed) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices, 0, count * 5);
    }
    gl.useProgram(shader.program);
    gl.uniform2f(shader.uniforms.uScreen, this.width, this.height);
    gl.uniform1f(shader.uniforms.uSize, Math.max(1.5, diameter * this.dpr));
    gl.bindVertexArray(vao);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.bindVertexArray(null);
  }

  setPoints(points, intervals = null) {
    this.points = points;
    this.intervals = intervals;
    const gl = this.gl;
    const data = new Float32Array(points.count * 2);
    for (let i = 0; i < points.count; i++) {
      data[i * 2] = points.lon[i];
      data[i * 2 + 1] = points.lat[i];
    }
    const upload = (buf, arr) => {
      if (buf) gl.deleteBuffer(buf);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      return b;
    };

    // 多档 LOD：拖动/缩放时按视野内点数挑一档，停下后回到全量
    this.pointsBuffer = upload(this.pointsBuffer, data);
    this.lods = [1, 32, 128].map((stride) => {
      if (stride === 1) {
        return { stride, buffer: this.pointsBuffer, first: null, count: points.count };
      }
      const n = Math.ceil(points.count / stride);
      const arr = new Float32Array(n * 2);
      let k = 0;
      for (let i = 0; i < points.count; i += stride) {
        arr[k++] = data[i * 2];
        arr[k++] = data[i * 2 + 1];
      }
      return { stride, buffer: upload(null, arr), first: null, count: k / 2 };
    });
    this.pointCount = points.count;
    this.pointsLat = points.lat;

    for (const lod of this.lods) {
      if (!intervals) break;
      if (lod.stride === 1 && intervals.length === 2 * lod.count) {
        lod.first = upload(null, intervals);
        continue;
      }
      const mask = new Uint16Array(2 * lod.count);
      for (let q = 0; q < lod.count; q++) {
        mask[2 * q] = intervals[2 * q * lod.stride];
        mask[2 * q + 1] = intervals[2 * q * lod.stride + 1];
      }
      lod.first = upload(null, mask);
    }
    this.hasFirst = !!intervals;
    this.lodVaos = new Map();
    this.needsRender = true;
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
    if (prog.uniforms.uGcjMode) gl.uniform1i(prog.uniforms.uGcjMode, 0);
    if (prog.uniforms.uMaskRect) gl.uniform4fv(prog.uniforms.uMaskRect, this.maskRect);
    if (prog.uniforms.uChinaMask) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.chinaMaskTex || this.emptyMaskTex());
      gl.uniform1i(prog.uniforms.uChinaMask, 2);
    }
  }

  /** 还没有蒙版时用一张 1x1 全黑纹理顶替，避免采样报错 */
  emptyMaskTex() {
    if (this._emptyMask) return this._emptyMask;
    const gl = this.gl;
    this._emptyMask = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._emptyMask);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]));
    return this._emptyMask;
  }

  /** 把中国大陆的轮廓画进一张 1024x512 的蒙版，供着色器和 JS 判断「是否在境内」 */
  buildChinaMask(display) {
    const { regionRingStart, ringPointStart, lon, lat, nRegions } = display.geo;
    const W = 1024;
    const H = 512;
    const [x0, y0, x1, y1] = this.maskRect;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    const kx = W / (x1 - x0);
    const ky = H / (y1 - y0);
    for (let r = 0; r < nRegions; r++) {
      for (let g = regionRingStart[r]; g < regionRingStart[r + 1]; g++) {
        const s = ringPointStart[g];
        const e = ringPointStart[g + 1];
        if (e - s < 3) continue;
        ctx.beginPath();
        for (let i = s; i < e; i++) {
          const px = (lon[i] - x0) * kx;
          const py = (y1 - lat[i]) * ky;
          if (i === s) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
      }
    }
    const px = ctx.getImageData(0, 0, W, H).data;
    const mask = new Uint8Array(W * H);
    for (let i = 0; i < mask.length; i++) mask[i] = px[i * 4] > 127 ? 255 : 0;
    this.chinaMask = mask;
    this.chinaMaskW = W;
    this.chinaMaskH = H;

    const gl = this.gl;
    if (this.chinaMaskTex) gl.deleteTexture(this.chinaMaskTex);
    this.chinaMaskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.chinaMaskTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, W, H, 0, gl.RED, gl.UNSIGNED_BYTE, mask);
  }

  /** JS 侧查询：这个经纬度是否在中国大陆境内（与着色器用的是同一张蒙版） */
  inChina(lon, lat) {
    if (!this.chinaMask) return false;
    const [x0, y0, x1, y1] = this.maskRect;
    if (lon < x0 || lon > x1 || lat < y0 || lat > y1) return false;
    const ix = Math.min(this.chinaMaskW - 1, Math.max(0, Math.floor((lon - x0) / (x1 - x0) * this.chinaMaskW)));
    const iy = Math.min(this.chinaMaskH - 1, Math.max(0, Math.floor((y1 - lat) / (y1 - y0) * this.chinaMaskH)));
    return this.chinaMask[iy * this.chinaMaskW + ix] > 127;
  }

  // ------------------------------------------------------------------
  // 几何构建：按当前视野挑选区域并按像素精度抽样
  // ------------------------------------------------------------------
  viewRect(view) {
    if (view.proj === 'globe') return null;
    const halfW = this.width / 2 / view.scale;
    const halfH = this.height / 2 / view.scale;
    return [view.center[0] - halfW, view.center[1] - halfH, view.center[0] + halfW, view.center[1] + halfH];
  }

  tolBucket(tol) {
    return tol > 1e-6 ? Math.round(Math.log2(Math.max(tol, 1e-9)) * 2) : 999;
  }

  boundaryTolerance(view) {
    const tol = pixelDegrees(view) * 0.6;
    // 连续缩放时暂用已有细节，最多跨两级。停手后按实际缩放档重建。
    if (this.options.lowDetail && view.scale >= 1024 && this.builtTol >= tol / 4
        && this.builtTol <= tol * 4 && this.builtProjection === view.proj) return this.builtTol;
    return tol;
  }

  shouldRebuild(view) {
    const tol = this.boundaryTolerance(view);
    const bucket = this.tolBucket(tol);
    // 层级和显隐可能在视图静止时改变（包括异步加载完成）。
    for (const ds of this.datasets) {
      const current = this.meshes.get(ds.id)?.display;
      if (current !== (ds.visible && ds.display ? ds.display : undefined)) return true;
    }
    if (this.builtKey !== `${view.proj}|${bucket}`) return true;
    if (view.proj === 'globe') return false;
    const rect = this.viewRect(view);
    const b = this.builtRect;
    if (!b) return true;
    // 预加载每侧 60%，用到最后 10% 前刷新。
    const dx = (b[2] - b[0]) * 0.1;
    const dy = (b[3] - b[1]) * 0.1;
    return rect[0] < b[0] + dx || rect[2] > b[2] - dx
        || rect[1] < b[1] + dy || rect[3] > b[3] - dy;
  }

  rebuild(view) {
    const gl = this.gl;
    const tol = this.boundaryTolerance(view);
    const bucket = this.tolBucket(tol);
    const rect = this.viewRect(view);
    let buildRect = null;
    let coverage = null;
    if (rect) {
      const w = rect[2] - rect[0];
      const h = rect[3] - rect[1];
      // 先在世界坐标里留出 60% 余量，再换算回经纬度供包围盒裁剪使用
      const x0 = rect[0] - w * 0.6;
      const x1 = rect[2] + w * 0.6;
      const y0 = rect[1] - h * 0.6;
      const y1 = rect[3] + h * 0.6;
      coverage = [x0, y0, x1, y1];
      const corners = [fromWorld(view.proj, x0, y0), fromWorld(view.proj, x1, y0),
                       fromWorld(view.proj, x0, y1), fromWorld(view.proj, x1, y1)];
      // 罗宾逊投影在最靠近赤道处还有一个经度极值。
      if (view.proj === 'robinson' && y0 < 0 && y1 > 0) corners.push([x0, 0], [x1, 0]);
      // 保留坐标纠偏余量，避免高倍率下边缘政区漏绘。
      const pad = 0.02;
      buildRect = [
        Math.min(...corners.map((c) => c[0])) - pad, Math.min(...corners.map((c) => c[1])) - pad,
        Math.max(...corners.map((c) => c[0])) + pad, Math.max(...corners.map((c) => c[1])) + pad,
      ];
    }

    for (const ds of this.datasets) {
      const mesh = this.meshes.get(ds.id);
      const display = ds.display;
      const need = ds.visible && display;
      if (!need) {
        if (mesh) {
          gl.deleteVertexArray(mesh.fillVao);
          gl.deleteVertexArray(mesh.lineVao);
          gl.deleteBuffer(mesh.vertexBuffer);
          gl.deleteBuffer(mesh.indexBuffer);
          gl.deleteBuffer(mesh.lineBuffer);
          if (mesh.extraLines) gl.deleteBuffer(mesh.extraLines.lineBuffer);
          this.meshes.delete(ds.id);
        }
        continue;
      }
      // 仅在经纬度与屏幕轴单调对应的投影中按线段端点裁剪。
      const clipGeometry = view.scale >= 512 && (view.proj === 'mercator' || view.proj === 'equirect');
      this.buildMesh(ds, mesh, tol, buildRect, display, bucket, clipGeometry);
      this.meshes.get(ds.id).buildRect = buildRect;
    }
    // 大陆蒙版只需要一张：用首次拿到的大陆几何画一次就够（国家级轮廓与层级无关）
    if (!this.chinaMask) {
      const mainland = this.datasets.find((d) => d.id === 'mainland' && d.display);
      if (mainland) this.buildChinaMask(mainland.display);
    }
    this.builtKey = view.proj === 'globe'
      ? `globe|${bucket}`
      : `${view.proj}|${bucket}`;
    this.builtRect = coverage;
    this.builtTol = tol;
    this.builtProjection = view.proj;
  }

  /** 计算或从缓存获取单个区域在当前 bucket 下的三角化顶点与边界线段 */
  regionMesh(ds, display, ri, tol, bucket) {
    if (!display.regionMeshCache) display.regionMeshCache = new Map();
    const cache = display.regionMeshCache;
    const key = ri * 2048 + (bucket + 64);
    let cached = cache.get(key);
    if (cached) return cached;

    const { regionRingStart, ringParent } = display.geo;
    const rs = regionRingStart[ri];
    const re = regionRingStart[ri + 1];
    const gid = ds.idOffset + ri;
    const rings = [];
    const ringIdx = [];
    for (let r = rs; r < re; r++) {
      const pts = this.ringPoints(display, r, tol);
      if (pts && pts.length >= 6) { rings.push(pts); ringIdx.push(r); }
    }
    if (!rings.length) {
      cached = { verts: new Float32Array(0), indices: new Uint32Array(0), segs: new Float32Array(0) };
      cache.set(key, cached);
      return cached;
    }

    // 外环 + 洞：从属关系在构建时就算好了（-1 = 外环）
    const groups = [];
    const groupOf = new Map();
    for (let i = 0; i < rings.length; i++) {
      const parent = ringParent ? ringParent[ringIdx[i]] : -1;
      if (parent >= 0) continue;
      const group = { outer: rings[i], holes: [] };
      groupOf.set(ringIdx[i], group);
      groups.push(group);
    }
    for (let i = 0; i < rings.length; i++) {
      const parent = ringParent ? ringParent[ringIdx[i]] : -1;
      if (parent < 0) continue;
      const group = groupOf.get(parent);
      if (group) group.holes.push(rings[i]);
      else groups.push({ outer: rings[i], holes: [] });   // 外环被抽样丢掉时退化成独立区域
    }

    // 共用三角形顶点，保留 earcut 的原始三角形顺序。
    let pointCount = 0;
    for (const pts of rings) pointCount += pts.length / 2;
    const verts = new Float32Array(pointCount * 3);
    const indices = [];
    let vertex = 0;
    for (const group of groups) {
      const data = group.holes.length ? group.outer.slice() : group.outer;
      const holeIndices = [];
      for (const hole of group.holes) {
        holeIndices.push(data.length / 2);
        for (let i = 0; i < hole.length; i++) data.push(hole[i]);
      }
      const tri = earcut(data, holeIndices.length ? holeIndices : undefined, 2);
      for (const index of tri) indices.push(vertex + index);
      for (let i = 0; i < data.length; i += 2) {
        verts[3 * vertex] = data[i];
        verts[3 * vertex + 1] = data[i + 1];
        verts[3 * vertex + 2] = gid;
        vertex++;
      }
    }

    const segs = this.ringSegments(rings, pointCount);
    cached = { verts, indices: new Uint32Array(indices), segs };
    if (cache.size > 15000) cache.clear();
    cache.set(key, cached);
    return cached;
  }

  ringSegments(rings, pointCount) {
    const segs = new Float32Array(pointCount * 4);
    let sp = 0;
    for (const pts of rings) {
      const n = pts.length / 2;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        segs[sp++] = pts[i * 2];
        segs[sp++] = pts[i * 2 + 1];
        segs[sp++] = pts[j * 2];
        segs[sp++] = pts[j * 2 + 1];
      }
    }

    return segs;
  }

  // 末级视图直接复用现有线段。上级视图只为本期变化的末级区域上传轮廓，
  // 不生成额外填色三角形，也不改变当前层级的拾取、文字或边界。
  highlightLines(ds, mesh) {
    if (mesh.display.info.leaf) return mesh;
    const leaf = ds.levels.find((lv) => lv.leaf);
    const entry = ds.levelCache.get(leaf.index);
    if (!entry) return null;
    const rect = mesh.buildRect;
    const extra = mesh.extraLines;
    if (extra && extra.codes === this.highlightCodes && extra.tol === this.builtTol
        && extra.rect === rect) return extra;
    const { regionRingStart } = entry.geo;
    const bounds = entry.bboxes;
    const regionSegs = new Map();
    const parts = [];
    let size = 0;
    for (const gid of this.highlightCodes.keys()) {
      const i = gid - ds.idOffset;
      if (i < 0 || i >= entry.regions) continue;
      const b = 4 * i;
      if (rect && (bounds[b + 2] < rect[0] || bounds[b] > rect[2] ||
                   bounds[b + 3] < rect[1] || bounds[b + 1] > rect[3])) continue;
      const rings = [];
      let points = 0;
      for (let r = regionRingStart[i]; r < regionRingStart[i + 1]; r++) {
        const pts = this.ringPoints(entry, r, this.builtTol);
        if (!pts) continue;
        rings.push(pts);
        points += pts.length / 2;
      }
      if (!points) continue;
      regionSegs.set(gid, [size / 4, points]);
      parts.push(this.ringSegments(rings, points));
      size += points * 4;
    }
    if (!size && !extra) return null;
    const gl = this.gl;
    const lineBuffer = extra?.lineBuffer || gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, size * 4, gl.DYNAMIC_DRAW);
    let offset = 0;
    for (const part of parts) {
      gl.bufferSubData(gl.ARRAY_BUFFER, offset, part);
      offset += part.byteLength;
    }
    mesh.extraLines = { lineBuffer, regionSegs, rect, tol: this.builtTol, codes: this.highlightCodes };
    return mesh.extraLines;
  }

  buildMesh(ds, existing, tol, buildRect, display, bucket, clipGeometry) {
    const gl = this.gl;
    const { lon, nRegions } = display.geo;
    const bboxes = display.bboxes;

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

    // 如果当前数据集入选的区域列表、显示层级与抽样档位和已构建的完全一致，直接复用现有 VBO
    const meshKey = `${display.index}|${bucket}|${idxs.join(',')}`;
    const sameFill = existing?.display === display && existing.meshKey === meshKey;
    if (sameFill && !clipGeometry && !existing.clipped) return;
    if (sameFill && !idxs.length) return;

    const parts = new Array(idxs.length);
    let totalIndices = 0;
    let totalVertFloats = 0;
    let totalSegFloats = 0;
    for (let k = 0; k < idxs.length; k++) {
      const rm = this.regionMesh(ds, display, idxs[k], tol, bucket);
      parts[k] = rm;
      totalIndices += rm.indices.length;
      totalVertFloats += rm.verts.length;
      totalSegFloats += rm.segs.length;
    }

    // 平移时若政区未变，只重筛线段与三角形索引，复用填充顶点。
    if (!this.lineScratch || this.lineScratch.length < totalSegFloats) {
      this.lineScratch = new Float32Array(totalSegFloats);
    }
    const segData = this.lineScratch;
    const regionSegs = new Map();
    let sp = 0;
    for (let k = 0; k < idxs.length; k++) {
      const segs = parts[k].segs;
      const start = sp;
      if (clipGeometry) {
        const [x0, y0, x1, y1] = buildRect;
        for (let i = 0; i < segs.length; i += 4) {
          const ax = segs[i], ay = segs[i + 1], bx = segs[i + 2], by = segs[i + 3];
          // 只剔除两个端点都在同一侧的线段，保留穿过视口的长线。
          if ((ax < x0 && bx < x0) || (ax > x1 && bx > x1) ||
              (ay < y0 && by < y0) || (ay > y1 && by > y1)) continue;
          segData[sp++] = ax;
          segData[sp++] = ay;
          segData[sp++] = bx;
          segData[sp++] = by;
        }
      } else {
        segData.set(segs, sp);
        sp += segs.length;
      }
      if (sp > start) regionSegs.set(ds.idOffset + idxs[k], [start / 4, (sp - start) / 4]);
    }

    let mesh = existing;
    if (!mesh) {
      mesh = {};
      this.meshes.set(ds.id, mesh);
    }
    if (!mesh.vertexBuffer) {
      mesh.vertexBuffer = gl.createBuffer();
      mesh.indexBuffer = gl.createBuffer();
      mesh.lineBuffer = gl.createBuffer();
    }
    if (!sameFill) {
      const fillData = new Float32Array(totalVertFloats);
      let vp = 0;
      for (const rm of parts) {
        fillData.set(rm.verts, vp);
        vp += rm.verts.length;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vertexBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, fillData, gl.DYNAMIC_DRAW);
    }

    // 每个顶点用四位记录它落在矩形的哪几侧。三个顶点同侧才剔除，
    // 即使整个视口都在某个大三角形内，也不会产生空洞。
    if (!this.indexScratch || this.indexScratch.length < totalIndices) {
      this.indexScratch = new Uint32Array(totalIndices);
    }
    const indexData = this.indexScratch;
    let ip = 0, base = 0;
    for (const { verts, indices } of parts) {
      if (clipGeometry) {
        const [x0, y0, x1, y1] = buildRect;
        if (!this.sideScratch || this.sideScratch.length < verts.length / 3) {
          this.sideScratch = new Uint8Array(verts.length / 3);
        }
        const sides = this.sideScratch;
        for (let i = 0, j = 0; i < verts.length; i += 3, j++) {
          const x = verts[i], y = verts[i + 1];
          sides[j] = (x < x0 ? 1 : x > x1 ? 2 : 0) | (y < y0 ? 4 : y > y1 ? 8 : 0);
        }
        for (let i = 0; i < indices.length; i += 3) {
          const a = indices[i], b = indices[i + 1], c = indices[i + 2];
          if (sides[a] & sides[b] & sides[c]) continue;
          indexData[ip++] = base + a;
          indexData[ip++] = base + b;
          indexData[ip++] = base + c;
        }
      } else {
        for (const index of indices) indexData[ip++] = base + index;
      }
      base += verts.length / 3;
    }
    if (!mesh.fillVao) mesh.fillVao = gl.createVertexArray();
    gl.bindVertexArray(mesh.fillVao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexData.subarray(0, ip), gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);
    mesh.indexCount = ip;
    mesh.clipped = clipGeometry;
    mesh.regionSegs = regionSegs;
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, segData.subarray(0, sp), gl.DYNAMIC_DRAW);
    mesh.segmentCount = sp / 4;
    mesh.display = display;
    mesh.meshKey = meshKey;

    if (!mesh.lineVao) {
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

  // 外层已按区域和缩放档缓存网格，无需重复缓存中间坐标数组。
  ringPoints(display, ringIndex, tol) {
    const { ringPointStart, lon, lat } = display.geo;
    const start = ringPointStart[ringIndex];
    const count = ringPointStart[ringIndex + 1] - start;
    if (count < 3) return null;
    if (tol > 1e-6 && count >= 8) {
      const pts = simplify(lon, lat, start, count, tol);
      if (pts) return pts;
    }
    const pts = new Array(count * 2);
    for (let i = 0; i < count; i++) {
      pts[i * 2] = lon[start + i];
      pts[i * 2 + 1] = lat[start + i];
    }
    return pts;
  }

  // ------------------------------------------------------------------
  // 栅格底图
  // ------------------------------------------------------------------
  setTileSource(template, gcjProfile = 'none') {
    this.gcjProfile = gcjProfile || 'none';
    if (this.tileSource === template) return;
    this.tileSource = template;
    for (const mesh of this.tileMeshCache.values()) {
      this.gl.deleteBuffer(mesh.vbo);
      this.gl.deleteBuffer(mesh.ibo);
    }
    this.tileMeshCache.clear();
    for (const t of this.tiles.values()) {
      if (t.tex) this.gl.deleteTexture(t.tex);
    }
    this.tiles.clear();
  }

  ensureTile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    let tile = this.tiles.get(key);
    if (tile) {
      this.tiles.delete(key);
      this.tiles.set(key, tile);
      return tile;
    }
    tile = { tex: null, ready: false, failed: false };
    this.tiles.set(key, tile);
    const gl = this.gl;
    const url = this.tileSource
      .replace('{z}', z)
      .replace('{x}', x)
      .replace('{y}', y)
      .replace('{s}', String((x + y) % 4 + 1))   // 多子域分流：webrd01 / mt0 …
      .replace('{s0}', String((x + y) % 4));      // 有些服务从 0 开始编号
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (this.tiles.get(key) !== tile) return;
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
    img.onerror = () => {
      if (this.tiles.get(key) !== tile) return;
      tile.failed = true;
      this.onTileFailed?.();
    };
    img.src = url;
    return tile;
  }

  tileMesh(z, x, y, view) {
    // 低层级瓦片跨度大，按墨卡托 UV 反算每行纬度，避免球面边缘出现大折线。
    const subdivisions = view.proj === 'mercator' ? 1
      : Math.max(1, Math.min(96, Math.ceil(360 / (2 ** z) / 1.5)));
    const key = `${z}/${x}/${y}|${view.proj}|${subdivisions}`;
    let mesh = this.tileMeshCache.get(key);
    if (mesh) {
      this.tileMeshCache.delete(key);
      this.tileMeshCache.set(key, mesh);
      return mesh;
    }
    const n = subdivisions;
    const lon0 = (x / Math.pow(2, z)) * 360 - 180;
    const lon1 = ((x + 1) / Math.pow(2, z)) * 360 - 180;
    const latOf = (ty) => {
      const v = Math.PI - (2 * Math.PI * ty) / Math.pow(2, z);
      return (Math.atan(Math.sinh(v)) * 180) / Math.PI;
    };
    const verts = [];
    const idx = [];
    for (let j = 0; j <= n; j++) {
      const v = j / n;
      const lat = latOf(y + v);
      for (let i = 0; i <= n; i++) {
        const u = i / n;
        verts.push(lon0 + (lon1 - lon0) * u, lat, u, v);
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
    const range = tileRange(view);
    if (!range) return;
    const { z, n, x0, x1, y0, y1 } = range;
    const prog = this.tileProg;
    gl.useProgram(prog.program);
    this.applyCommonUniforms(prog, view);
    gl.uniform1f(prog.uniforms.uOpacity, this.options.tileOpacity);
    gl.uniform1i(prog.uniforms.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const col = ((x % n) + n) % n;
        let tile = this.ensureTile(z, col, y);
        // 新层级加载时复用已缓存的父瓦片对应区域，不额外发请求。
        let factor = 1;
        for (let parent = z - 1; !tile?.ready && parent >= 1; parent--) {
          factor *= 2;
          tile = this.tiles.get(`${parent}/${Math.floor(col / factor)}/${Math.floor(y / factor)}`);
        }
        if (!tile?.ready) continue;
        gl.uniform3f(prog.uniforms.uTileUV, (col % factor) / factor, (y % factor) / factor, 1 / factor);
        const mesh = this.tileMesh(z, view.proj === 'globe' ? col : x, y, view);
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
    // 限制长时间平移、旋转产生的显存占用。当前视口的瓦片已移到队尾。
    while (this.tiles.size > 320) {
      const [key, tile] = this.tiles.entries().next().value;
      if (tile.tex) gl.deleteTexture(tile.tex);
      this.tiles.delete(key);
    }
    while (this.tileMeshCache.size > 320) {
      const [key, mesh] = this.tileMeshCache.entries().next().value;
      gl.deleteBuffer(mesh.vbo);
      gl.deleteBuffer(mesh.ibo);
      this.tileMeshCache.delete(key);
    }
  }

  // ------------------------------------------------------------------
  draw(view, opts = {}) {
    const gl = this.gl;
    if (this.contextLost) return;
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
      gl.bindVertexArray(this.diskVao);
      gl.drawArrays(gl.TRIANGLES, 0, 128 * 3);
      gl.bindVertexArray(null);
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
      if (!ds.visible || !mesh || !mesh.indexCount) continue;
      if (fp.uniforms.uGcjMode) gl.uniform1i(fp.uniforms.uGcjMode, boundaryGcjMode(this.gcjProfile, ds.id));
      gl.bindVertexArray(mesh.fillVao);
      gl.drawElements(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);

    // 边界
    const borders = this.options.showBorders && this.options.borderWidth > 0;
    const hl = this.options.highlightRegions && this.highlightCodes?.size;
    if (borders || hl) {
      const lp = this.lineProg;
      gl.useProgram(lp.program);
      this.applyCommonUniforms(lp, view);
      // 边界线宽随缩放自动收敛：缩小时细一些，放大时按设定值
      const adaptive = Math.min(2.2, Math.max(0.4, Math.sqrt(view.scale / 4)));
      gl.uniform1f(lp.uniforms.uWidth, this.options.borderWidth * adaptive * this.dpr);
      gl.uniform4fv(lp.uniforms.uColor, this.options.borderColor);
      const bindRange = (mesh, startSeg) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.lineBuffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, startSeg * 16);
        gl.vertexAttribDivisor(0, 1);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, startSeg * 16 + 8);
        gl.vertexAttribDivisor(1, 1);
      };

      // 第一遍：所有边界用标准颜色铺一遍
      if (borders) {
        for (const ds of this.datasets) {
          const mesh = this.meshes.get(ds.id);
          if (!ds.visible || !mesh || !mesh.segmentCount) continue;
          if (lp.uniforms.uGcjMode) gl.uniform1i(lp.uniforms.uGcjMode, boundaryGcjMode(this.gcjProfile, ds.id));
          gl.bindVertexArray(mesh.lineVao);
          bindRange(mesh, 0);
          gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, mesh.segmentCount);
        }
      }

      // 第二遍：只把新增/升级的行政区边界再画一次，盖住下面的标准边界
      if (hl) {
        gl.uniform1f(lp.uniforms.uWidth,
          Math.max(2, this.options.borderWidth * adaptive * (this.options.highlightWidth || 2.4)) * this.dpr);
        const newColor = this.options.newRegionColor || [1, 0.55, 0, 1];
        const upColor = this.options.upgradeRegionColor || [0.55, 0.15, 0.85, 1];
        for (const ds of this.datasets) {
          const mesh = this.meshes.get(ds.id);
          if (!ds.visible || !mesh) continue;
          const lines = this.highlightLines(ds, mesh);
          if (!lines?.regionSegs.size) continue;
          if (lp.uniforms.uGcjMode) gl.uniform1i(lp.uniforms.uGcjMode, boundaryGcjMode(this.gcjProfile, ds.id));
          let bound = false;
          for (const [gid, code] of this.highlightCodes) {
            const range = lines.regionSegs.get(gid);
            if (!range) continue;
            if (!bound) { gl.bindVertexArray(mesh.lineVao); bound = true; }
            bindRange(lines, range[0]);
            gl.uniform4fv(lp.uniforms.uColor, code === 1 ? newColor : upColor);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, range[1]);
          }
          if (bound) gl.bindVertexArray(null);
        }
        gl.uniform4fv(lp.uniforms.uColor, this.options.borderColor);
        gl.uniform1f(lp.uniforms.uWidth, this.options.borderWidth * adaptive * this.dpr);
      }
      gl.bindVertexArray(null);
    }

    // 轨迹点
    if (this.options.showPoints && this.pointCount && this.lods) {
      const pp = this.pointProg;
      gl.useProgram(pp.program);
      this.applyCommonUniforms(pp, view);
      if (pp.uniforms.uGcjMode) gl.uniform1i(pp.uniforms.uGcjMode, pointsGcjMode(this.gcjProfile));
      const zoomLevel = Math.log2(Math.max(view.scale, 1e-6));
      const grow = Math.min(3, 1 + Math.max(0, zoomLevel - 3) * 0.17);
      const alpha = this.options.pointAlpha ?? 1;
      gl.uniform1f(pp.uniforms.uSize, this.options.pointSize * grow * this.dpr);
      gl.uniform1f(pp.uniforms.uDiffSize,
        (this.options.diffSize ?? this.options.pointSize * 1.8) * grow * this.dpr);
      const base = this.options.pointColor;
      const diff = this.options.diffColor || [0.05, 0.85, 0.75, 1];
      gl.uniform4fv(pp.uniforms.uColor, [base[0], base[1], base[2], (base[3] ?? 1) * alpha]);
      gl.uniform4fv(pp.uniforms.uDiffColor, [diff[0], diff[1], diff[2], (diff[3] ?? 1) * alpha]);

      // pack_points 按纬度升序存储。屏幕外多留一个点径及 GCJ 偏移量。
      let start = 0, end = this.pointCount;
      if (view.proj !== 'globe') {
        const margin = Math.max(this.options.pointSize, this.options.diffSize ?? this.options.pointSize * 1.8) * grow;
        const half = (this.height / 2 + margin) / view.scale;
        const lo = fromWorld(view.proj, 0, view.center[1] - half)[1];
        const hi = fromWorld(view.proj, 0, view.center[1] + half)[1];
        const pad = pointsGcjMode(this.gcjProfile) ? 0.02 : 0.0002;
        if (lo > -MAX_MERC_LAT) start = lowerBound(this.pointsLat, lo - pad);
        if (hi < MAX_MERC_LAT) end = lowerBound(this.pointsLat, hi + pad);
      }
      const lods = this.lods;
      let lod = lods[0];
      if (this.options.lowDetail) {
        const z = Math.log2(Math.max(view.scale, 1e-6));
        if (z <= 5) lod = lods[2];
        else if (z <= 10) lod = lods[1];
      }

      const vaoKey = `lod${lod.stride}${this.hasFirst ? '_f' : ''}`;
      if (!this.lodVaos.has(vaoKey)) {
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, lod.buffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        if (this.hasFirst && lod.first) {
          gl.bindBuffer(gl.ARRAY_BUFFER, lod.first);
          gl.enableVertexAttribArray(1);
          gl.vertexAttribPointer(1, 2, gl.UNSIGNED_SHORT, false, 0, 0);
        }
        gl.bindVertexArray(null);
        this.lodVaos.set(vaoKey, vao);
      }
      gl.uniform1f(pp.uniforms.uNode, this.pointNode ?? 65534);
      gl.uniform1f(pp.uniforms.uDiff, this.pointDiff ? 1 : 0);
      gl.bindVertexArray(this.lodVaos.get(vaoKey));
      // 各档均从原数组下标 0 开始抽样，裁剪时保持采样相位和日期一致。
      const first = Math.ceil(start / lod.stride);
      const count = Math.ceil(end / lod.stride) - first;
      if (count > 0) gl.drawArrays(gl.POINTS, first, count);
      gl.bindVertexArray(null);
    }
  }
}
