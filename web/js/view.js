/**
 * 视图（相机）与交互：平移、缩放、投影切换、悬停拾取、名称叠加层。
 */
import {
  PROJECTIONS, toWorld, fromWorld, mercY, mercYInv, MAX_MERC_LAT,
  screenToLonLat, lonLatToScreen, globeMatrix, boundaryGcjMode, isTwCore, wgs2gcj,
} from './projections.js?v=1.15';

export class View {
  constructor(canvas, model) {
    this.canvas = canvas;
    this.model = model;
    this._proj = { screenToLonLat };
    this.proj = 'mercator';
    this.centerLon = 104;
    this.centerLat = 34;
    this.zoom = 0;
    this.scale = 1;
    this.rot = globeMatrix(0, 0);
    this.radius = 180;
    this.width = 800;
    this.height = 600;
    this.minZoom = 1.5;   // setSize 里会按视口重算：缩到「全球大致铺满」为止
    this.maxZoom = 18;
    this._listeners = [];
    this.onChange = null;
    this.onHover = null;
    this.onSelect = null;
    this.selected = null;
    this.pendingRebuild = null;
  }

  get center() {
    if (this.proj === 'globe') return [0, 0];
    return toWorld(this.proj, this.centerLon, this.centerLat);
  }

  get view() {
    return {
      proj: this.proj,
      center: this.center,
      centerLon: this.centerLon,
      centerLat: this.centerLat,
      scale: this.scale,
      width: this.width,
      height: this.height,
      rot: this.rot,
      radius: this.radius,
    };
  }

  setSize(w, h) {
    this.width = w;
    this.height = h;
    this.applyZoom();
  }

  /** 缩小到大约「整个地球刚好铺满视口」就不再缩；放大到街道级别 */
  updateZoomLimits() {
    const w = Math.max(1, this.width);
    const h = Math.max(1, this.height);
    // 开底图时让圆柱投影的纵向范围留在瓦片内，横向最多显示一圈。
    if (this.proj === 'globe') {
      this.minZoom = Math.log2(Math.min(w, h) / 360);
    } else if (this.basemap && (this.proj === 'mercator' || this.proj === 'equirect')) {
      const span = this.proj === 'mercator' ? 360 : 2 * MAX_MERC_LAT;
      this.minZoom = Math.log2(Math.max(w / 360, h / span));
    } else {
      this.minZoom = Math.log2(Math.min(w / 360, h / 190)) - 0.1;
    }
    this.maxZoom = 18;
  }

  setProjection(proj) {
    if (proj === this.proj) return;
    const prev = this.proj;
    this.proj = proj;
    this.updateZoomLimits();
    if (proj === 'globe') {
      this.zoom = this.minZoom;
    } else if (prev === 'globe') {
      this.zoom = Math.log2(this.width / 360) + 0.4;
    }
    this.applyZoom();
    this.emit();
  }

  // 圆柱投影横向可循环，纵向限制在瓦片源实际覆盖的纬度内。
  constrainBasemap() {
    if (!this.basemap || (this.proj !== 'mercator' && this.proj !== 'equirect')) return;
    const merc = this.proj === 'mercator';
    const limit = Math.max(0, (merc ? 180 : MAX_MERC_LAT) - this.height / (2 * this.scale));
    const y = merc ? mercY(this.centerLat) : this.centerLat;
    const clamped = Math.max(-limit, Math.min(limit, y));
    this.centerLat = merc ? mercYInv(clamped) : clamped;
    this.centerLon = ((this.centerLon + 180) % 360 + 360) % 360 - 180;
  }

  applyZoom() {
    this.updateZoomLimits();
    this.zoom = Math.max(this.minZoom, Math.min(this.maxZoom, this.zoom));
    this.scale = Math.pow(2, this.zoom);
    this.constrainBasemap();
    if (this.proj === 'globe') {
      this.radius = this.scale * 180 * 0.95;
      this.rot = globeMatrix(this.centerLon, this.centerLat);
    }
  }

  zoomBy(delta, px, py) {
    if (this.proj === 'globe') {
      const before = screenToLonLat(this.view, px, py);
      this.zoom += delta;
      this.applyZoom();
      const after = screenToLonLat(this.view, px, py);
      if (before && after) {
        this.centerLon = ((this.centerLon + before[0] - after[0] + 540) % 360 + 360) % 360 - 180;
        this.centerLat = Math.max(-88, Math.min(88, this.centerLat + before[1] - after[1]));
        this.applyZoom();
      }
      this.emit();
      return;
    }
    const anchor = screenToLonLat(this.view, px, py);
    this.zoom += delta;
    this.applyZoom();
    if (anchor) {
      const next = screenToLonLat(this.view, px, py);
      if (next) {
        const [ax, ay] = toWorld(this.proj, anchor[0], anchor[1]);
        const [bx, by] = toWorld(this.proj, next[0], next[1]);
        const c = this.center;
        this.setCenterWorld(c[0] + (ax - bx), c[1] + (ay - by));
      }
    }
    this.emit();
  }

  setCenterWorld(x, y, constrain = true) {
    const [lon, lat] = fromWorld(this.proj, x, y);
    this.centerLon = lon;
    const limit = 89;
    this.centerLat = Math.max(-limit, Math.min(limit, lat));
    if (constrain) this.constrainBasemap();
  }

  panBy(dxPx, dyPx) {
    if (this.proj === 'globe') {
      const r = this.radius || 1;
      const lonPerPx = 90 / r;
      this.centerLon -= dxPx * lonPerPx;
      this.centerLat += dyPx * lonPerPx;
      this.centerLat = Math.max(-88, Math.min(88, this.centerLat));
      this.centerLon = ((this.centerLon + 180) % 360 + 360) % 360 - 180;
      this.applyZoom();
      this.emit();
      return;
    }
    const c = this.center;
    this.setCenterWorld(c[0] - dxPx / this.scale, c[1] + dyPx / this.scale);
    this.emit();
  }

  fitTo(bbox, padding = 1.25) {
    const [minx, miny, maxx, maxy] = bbox;
    const [x0, y0] = toWorld(this.proj, minx, miny);
    const [x1, y1] = toWorld(this.proj, maxx, maxy);
    const w = Math.max(Math.abs(x1 - x0), 1e-6);
    const h = Math.max(Math.abs(y1 - y0), 1e-6);
    const sx = this.width / w;
    const sy = this.height / h;
    const scale = Math.min(sx, sy) / padding;
    this.zoom = Math.log2(scale);
    this.setCenterWorld((x0 + x1) / 2, (y0 + y1) / 2, false);
    this.applyZoom();
    this.emit();
  }

  fitToData(datasets, padding = 1.08) {
    let bbox = [1e9, 1e9, -1e9, -1e9];
    for (const ds of datasets) {
      const b = ds.bbox;
      if (!b) continue;
      bbox = [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])];
    }
    if (bbox[0] > bbox[2]) return this.fitWorld();
    this.fitTo(bbox, padding);
  }

  fitWorld() {
    if (this.proj === 'globe') {
      this.centerLon = 104;
      this.centerLat = 30;
      this.zoom = Math.log2(Math.min(this.width, this.height) / 2 / 180);
      this.applyZoom();
      this.emit();
      return;
    }
    this.centerLon = 104;
    this.centerLat = 34;
    this.zoom = Math.log2(Math.min(this.width / 360, this.height / 170));
    this.applyZoom();
    this.emit();
  }

  emit() {
    this.onChange?.();
  }

  // ------------------------------------------------------------------
  attach(interactions) {
    const canvas = this.canvas;
    const pointers = new Map();      // pointerId -> 当前位置
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let moved = 0;
    let pinch = null;                // { dist, midX, midY }

    const twoFingers = () => {
      const pts = [...pointers.values()];
      if (pts.length < 2) return null;
      const [a, b] = pts;
      return {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
      };
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      try { canvas.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
      if (pointers.size === 1) {
        pinch = null;
        dragging = true;
        moved = 0;
        lastX = e.offsetX;
        lastY = e.offsetY;
        canvas.style.cursor = 'grabbing';
      } else {
        // 手指数量变化时重置捏合基准，避免跳变
        pinch = twoFingers();
        moved += 10;
      }
    });

    // 指针离开画布：清掉悬停卡片和「光标经纬度」
    canvas.addEventListener('pointerleave', () => {
      this.onHover?.(-1, -1);
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) {
        this.onHover?.(e.offsetX, e.offsetY);
        return;
      }
      pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });

      if (pointers.size >= 2) {
        const now = twoFingers();
        if (now && pinch && pinch.dist > 4 && now.dist > 4) {
          // 双指：先按距离比缩放（以中点为锚），再按中点位移平移
          this.zoomBy(Math.log2(now.dist / pinch.dist), now.midX, now.midY);
          this.panBy(now.midX - pinch.midX, now.midY - pinch.midY);
        }
        pinch = now;
        moved += 10;
        return;
      }

      if (dragging) {
        const dx = e.offsetX - lastX;
        const dy = e.offsetY - lastY;
        moved += Math.abs(dx) + Math.abs(dy);
        lastX = e.offsetX;
        lastY = e.offsetY;
        this.panBy(dx, dy);
        return;
      }
      this.onHover?.(e.offsetX, e.offsetY);
    });

    const release = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0) {
        dragging = false;
        canvas.style.cursor = '';
        if (moved < 4) this.onSelect?.(e.offsetX, e.offsetY);
      } else {
        const p = [...pointers.values()][0];
        lastX = p.x;
        lastY = p.y;
      }
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('lostpointercapture', release);

    // 页面切走、失焦时把触摸状态清干净，避免残留指针让后续手势失效
    const resetPointers = () => {
      pointers.clear();
      dragging = false;
      pinch = null;
      canvas.style.cursor = '';
    };
    window.addEventListener('blur', resetPointers);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) resetPointers();
    });
    canvas.addEventListener('touchstart', (e) => {
      // 兜底：没有收到 pointerdown（比如被原生控件打断后）时，用原始 touch 事件重建状态
      const live = e.touches.length;
      if (live === 1 && pointers.size > 1) {
        pointers.clear();
        dragging = false;
        pinch = null;
      }
    }, { passive: true });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = -e.deltaY * 0.0022;
      this.zoomBy(delta, e.offsetX, e.offsetY);
    }, { passive: false });

    canvas.addEventListener('dblclick', (e) => {
      this.zoomBy(1, e.offsetX, e.offsetY);
    });
  }
}

/** 名称叠加层：把当前层级下面积够大的节点名字画成 HTML 标签 */
export class LabelLayer {
  constructor(container) {
    this.container = container;
    this.enabled = true;
  }

  render(view, model, maxLabels = 120, gcjProfile = 'none') {
    const container = this.container;
    if (!this.enabled) {
      container.textContent = '';
      return;
    }
    const items = [];
    for (const ds of model.datasets) {
      if (!ds.visible || !ds.display) continue;
      const gcjMode = boundaryGcjMode(gcjProfile, ds.id);
      const nodes = model.nodesAtDepth(ds, ds.level);
      for (const node of nodes.values()) {
        if (node.label === 5) continue;
        const b = node.labelBox || node.bbox;
        if (!(b[2] > b[0]) || !(b[3] > b[1])) continue;
        let cx = node.anchor ? node.anchor[0] : (b[0] + b[2]) / 2;
        let cy = node.anchor ? node.anchor[1] : (b[1] + b[3]) / 2;
        let bx0 = b[0];
        let bx1 = b[2];
        const shift = gcjMode === 1 || (gcjMode === 2 && !isTwCore(cx, cy));
        if (shift) {
          const [gx, gy] = wgs2gcj(cx, cy);
          bx0 += gx - cx;
          bx1 += gx - cx;
          cx = gx;
          cy = gy;
        }
        const p = lonLatToScreen(view, cx, cy);
        if (!p) continue;
        if (p[0] < 0 || p[0] > view.width || p[1] < 0 || p[1] > view.height) continue;
        const left = lonLatToScreen(view, bx0, cy);
        const right = lonLatToScreen(view, bx1, cy);
        if (!left || !right) continue;
        const w = Math.abs(right[0] - left[0]);
        if (w < 46) continue;  // 屏幕上太窄就不挤名字了
        items.push({ x: p[0], y: p[1], w, text: node.path.split(' ').pop(), label: node.label });
      }
    }
    items.sort((a, b) => b.w - a.w);
    const count = Math.min(items.length, maxLabels);
    while (container.childElementCount > count) container.lastElementChild.remove();
    for (let i = 0; i < count; i++) {
      const it = items[i];
      let span = container.children[i];
      if (!span) span = container.appendChild(document.createElement('span'));
      const cls = it.label < 5 ? `lbl-${it.label}` : 'lbl-none';
      if (span.className !== `maplabel ${cls}`) span.className = `maplabel ${cls}`;
      if (span.textContent !== it.text) span.textContent = it.text;
      span.style.left = `${it.x.toFixed(1)}px`;
      span.style.top = `${it.y.toFixed(1)}px`;
    }
  }
}
