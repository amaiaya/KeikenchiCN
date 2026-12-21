import { stroke, combine, size } from './grid.js';
import { coord, ll, distance2, eraseGrid } from './map.js';

const $ = (id) => document.getElementById(id);
const touch = matchMedia('(pointer: coarse)').matches;
const tips = touch
  ? {
      pan: '单指平移 · 双指缩放 · 点「图层」管理与导出',
      point: '轻点添加单点 · 拖动平移',
      line: '轻点连线 · 拖动地图平移 · 点 ＋ 插入节点',
      edit: '点选点线 · 拖动调节点 · 点线插入 · 点节点删除',
      erase: '单指擦除 · 双指缩放 · 每笔可撤销',
    }
  : {
      pan: '拖动平移 · 滚轮缩放 · 双击图层名称可重命名',
      point: '点击添加单点 · 按住空格平移',
      line: '拖动地图平移 · 点 ＋ 插入 · 右键删除 · Enter 写入 · Esc 取消',
      edit: '点选 KML 点线 · 拖动节点 · 点 ＋ 或线段插入 · 右键删除',
      erase: '左键擦除当前层 · 右键拖动平移 · 每笔可撤销',
    };
function cut(features, centres, radius, map) {
  const project = (p) => map.latLngToContainerPoint(ll(p));
  const r2 = radius * radius;
  let result = features;
  for (const centre of centres) {
    const next = [];
    for (const f of result) {
      const pts = f.coords.map(project);
      if (pts.length === 1) {
        if (centre.distanceTo(pts[0]) > radius) next.push(f);
        continue;
      }
      let run = [f.coords[0]],
        hit = false;
      const flush = () => {
        if (run.length >= 2) next.push({ ...f, coords: run });
        run = [];
      };
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1],
          q = pts[i],
          a = f.coords[i - 1],
          b = f.coords[i];
        const dx = q.x - p.x,
          dy = q.y - p.y,
          x = p.x - centre.x,
          y = p.y - centre.y;
        const len = dx * dx + dy * dy;
        if (!len) {
          if (x * x + y * y <= r2) {
            hit = true;
            flush();
          } else run.push(b);
          continue;
        }
        const t = -(x * dx + y * dy) / len;
        const disc = (r2 - (x + t * dx) ** 2 - (y + t * dy) ** 2) / len;
        if (disc <= 0 || t + Math.sqrt(disc) <= 0 || t - Math.sqrt(disc) >= 1) {
          run.push(b);
          continue;
        }
        hit = true;
        const at = (u) => {
          const c = coord(map.containerPointToLatLng([p.x + dx * u, p.y + dy * u]));
          if (a.length === 3 && b.length === 3) c.push(a[2] + (b[2] - a[2]) * u);
          return c;
        };
        const left = t - Math.sqrt(disc),
          right = t + Math.sqrt(disc);
        if (left > 0) run.push(at(left));
        flush();
        if (right < 1) run = [at(right), b];
      }
      if (hit) flush();
      else next.push(f);
    }
    result = next;
  }
  return result;
}

export function editor(map, current, replace, notify, syncHistory) {
  const overlay = L.layerGroup().addTo(map);
  let mode = 'pan',
    draft = [],
    undo = [],
    redo = [],
    feature = -1,
    drag = null,
    rightPan = null,
    space = false;
  const brush = $('brush');
  const radius = () => Number($('radius').value);
  function pointer(p) {
    brush.style.width = brush.style.height = radius() * 2 + 'px';
    brush.style.left = p.x + 'px';
    brush.style.top = p.y + 'px';
    brush.hidden = space || !!rightPan || mode !== 'erase';
  }
  function controls() {
    syncHistory(undo.length, redo.length);
    $('finish').hidden = $('cancel').hidden = !draft.length;
    $('eraser').hidden = mode !== 'erase';
    $('px').textContent = radius();
    $('hint').textContent = tips[mode];
    $('toolName').textContent = {
      pan: '平移',
      point: '单点',
      line: '节点连线',
      edit: '改节点',
      erase: '橡皮擦',
    }[mode];
    $('nodeCount').hidden = !draft.length;
    $('nodeCount').textContent = draft.length + ' 个节点';
    const pan = space || mode === 'pan';
    map.getContainer().classList.toggle('draw', !pan);
    if (pan || mode === 'line' || mode === 'edit' || (touch && mode !== 'erase')) map.dragging.enable();
    else map.dragging.disable();
    if (pan) map.doubleClickZoom.enable();
    else map.doubleClickZoom.disable();
    for (const btn of document.querySelectorAll('[data-tool]')) {
      btn.classList.toggle('active', btn.dataset.tool === mode);
      btn.setAttribute('aria-pressed', String(btn.dataset.tool === mode));
    }
  }
  function allowed() {
    const l = current();
    if (!l || l.locked || !l.visible) {
      notify('请选择一个可见且未锁定的图层');
      return false;
    }
    return true;
  }
  function reset() {
    endRightPan();
    overlay.clearLayers();
    draft = [];
    undo = [];
    redo = [];
    feature = -1;
    drag = null;
    brush.hidden = true;
    controls();
  }
  function tool(next) {
    if (next !== 'pan' && !allowed()) return;
    if (next === 'edit' && !current().features) {
      notify('FWSS 只有网格点，请用单点、连线或橡皮擦');
      return;
    }
    if (next === mode) return;
    if (draft.length && next !== mode && !confirm('放弃尚未写入的连线？')) return;
    if (mode !== next) {
      mode = next;
      reset();
    }
  }
  function changeNodes(coords) {
    if (mode === 'line') {
      undo.push(draft);
      draft = coords;
      redo = [];
    } else {
      const features = current().features.slice();
      if (coords.length) features[feature] = { ...features[feature], coords };
      else {
        features.splice(feature, 1);
        feature = -1;
      }
      replace({ features });
    }
    showNodes();
  }
  function showNodes() {
    overlay.clearLayers();
    controls();
    const coords = mode === 'line' ? draft : current()?.features?.[feature]?.coords;
    if (!coords?.length) return;
    const line = L.polyline(coords.map(ll), { color: '#142947', dashArray: '6 4', interactive: false }).addTo(
      overlay
    );
    const bounds = map.getBounds().pad(0.1);
    // Use the projected midpoint so the handle sits on the visible segment,
    // including long, high-latitude lines. Only a click adds a real vertex.
    const midpoints = new Map();
    const midpoint = (a, b) => map.unproject(map.project(a).add(map.project(b)).divideBy(2));
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1],
        b = coords[i];
      const mid = midpoint(ll(a), ll(b));
      if (!bounds.contains(mid) || (a[0] === b[0] && a[1] === b[1])) continue;
      const handle = L.marker(mid, {
        icon: L.divIcon({ className: 'midpoint', iconSize: touch ? [26, 26] : [16, 16] }),
        title: '插入中点',
        zIndexOffset: -10000,
        keyboard: false,
      }).addTo(overlay);
      midpoints.set(i, handle);
      handle.on('click', (e) => {
        L.DomEvent.stop(e.originalEvent);
        if (space || !allowed()) return;
        const inserted = coord(mid);
        if (a.length === 3 && b.length === 3) inserted.push((a[2] + b[2]) / 2);
        const next = coords.slice();
        next.splice(i, 0, inserted);
        changeNodes(next);
      });
    }
    coords.forEach((p, i) => {
      if (!bounds.contains(ll(p))) return;
      const marker = L.marker(ll(p), {
        icon: L.divIcon({ className: 'vertex', iconSize: touch ? [26, 26] : [13, 13] }),
        draggable: true,
        keyboard: false,
      }).addTo(overlay);
      marker.on('drag', () => {
        const moved = marker.getLatLng();
        line.setLatLngs(coords.map((c, k) => (k === i ? moved : ll(c))));
        midpoints.get(i)?.setLatLng(midpoint(ll(coords[i - 1]), moved));
        midpoints.get(i + 1)?.setLatLng(midpoint(moved, ll(coords[i + 1])));
      });
      marker.on('dragend', () => {
        const next = coords.slice();
        next[i] = [...coord(marker.getLatLng().wrap()), ...p.slice(2)];
        changeNodes(next);
      });
      marker.on(touch ? 'click' : 'contextmenu', (e) => {
        L.DomEvent.stop(e.originalEvent);
        if (touch && !confirm('删除这个节点？')) return;
        changeNodes(coords.filter((_, k) => k !== i));
      });
    });
  }
  function select(p) {
    const features = current().features;
    if (!features) {
      tool('pan');
      return;
    }
    let best = touch ? 400 : 144,
      index = -1,
      node = 0,
      ratio = 0;
    features.forEach((f, i) => {
      let prev;
      f.coords.forEach((c, k) => {
        const { x, y } = map.latLngToContainerPoint(ll(c)),
          v = [x, y];
        const d = distance2(p.x, p.y, prev || v, v);
        if (d < best) {
          best = d;
          index = i;
          node = k;
          if (prev) {
            const dx = x - prev[0],
              dy = y - prev[1];
            ratio = Math.min(
              1,
              Math.max(0, ((p.x - prev[0]) * dx + (p.y - prev[1]) * dy) / (dx * dx + dy * dy || 1))
            );
          }
        }
        prev = v;
      });
    });
    if (index >= 0 && index === feature && node > 0 && ratio > 0 && ratio < 1) {
      const coords = features[index].coords.slice();
      const c = coord(map.containerPointToLatLng(p));
      if (coords[node - 1].length === 3 && coords[node].length === 3)
        c.push(coords[node - 1][2] * (1 - ratio) + coords[node][2] * ratio);
      coords.splice(node, 0, c);
      changeNodes(coords);
    } else {
      feature = index;
      showNodes();
    }
  }
  function draw(coords) {
    const l = current();
    if (l.grid) {
      const added = stroke(new Map(), coords);
      const grid = combine(l.grid, added);
      let n = l.count;
      for (const k of added.keys()) n += size(grid.get(k)) - (l.grid.has(k) ? size(l.grid.get(k)) : 0);
      if (n !== l.count) replace({ grid, count: n });
    } else replace({ features: [...l.features, { name: coords.length > 1 ? '连线' : '单点', coords }] });
  }
  function finish() {
    if (!draft.length || !allowed()) return;
    try {
      draw(draft);
      reset();
    } catch (e) {
      notify(e.message);
    }
  }
  map.on('click', (e) => {
    if (space || mode === 'pan' || mode === 'erase' || !allowed()) return;
    const c = coord(e.latlng.wrap());
    try {
      if (mode === 'line' && (touch || e.originalEvent.detail <= 1)) changeNodes([...draft, c]);
      if (mode === 'point') draw([c]);
      if (mode === 'edit') select(e.containerPoint);
    } catch (err) {
      notify(err.message);
    }
  });
  map.on('dblclick', () => {
    if (!touch && mode === 'line' && !space) finish();
  });
  const canvas = map.getContainer();
  const pos = (e) => map.mouseEventToContainerPoint(e);
  function endRightPan() {
    if (!rightPan) return;
    rightPan = null;
    canvas.classList.remove('right-pan');
  }
  canvas.addEventListener('contextmenu', (e) => {
    if (mode === 'erase' && !e.target.closest('.leaflet-control')) e.preventDefault();
  });
  canvas.addEventListener('pointerdown', (e) => {
    if (mode !== 'erase' || rightPan || e.target.closest('.leaflet-control')) return;
    if (e.button === 2 && !drag) {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      rightPan = { id: e.pointerId, last: pos(e).round() };
      canvas.classList.add('right-pan');
      brush.hidden = true;
      return;
    }
    if (e.pointerType === 'touch' && !e.isPrimary) {
      if (drag) reset();
      return;
    }
    if (space || e.button !== 0 || !allowed()) return;
    canvas.setPointerCapture(e.pointerId);
    drag = [pos(e)];
    pointer(drag[0]);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (rightPan) {
      if (e.pointerId !== rightPan.id) return;
      if (!(e.buttons & 2)) return endRightPan();
      const p = pos(e).round();
      const delta = rightPan.last.subtract(p);
      rightPan.last = p;
      if (delta.x || delta.y) map.panBy(delta, { animate: false });
      return;
    }
    if (mode !== 'erase' || (!drag && e.pointerType === 'touch')) return;
    const p = pos(e);
    pointer(p);
    if (!drag || drag.at(-1).distanceTo(p) < 2) return;
    drag.push(p);
    L.polyline(
      drag.slice(-2).map((pt) => map.containerPointToLatLng(pt)),
      { interactive: false, color: '#e11d48', weight: radius() * 2, opacity: 0.23 }
    ).addTo(overlay);
  });
  canvas.addEventListener('pointerup', (e) => {
    if (rightPan) {
      if (e.pointerId === rightPan.id) {
        endRightPan();
        pointer(pos(e));
      }
      return;
    }
    if (!drag) return;
    const path = drag;
    drag = null;
    overlay.clearLayers();
    path.push(pos(e));
    const l = current();
    try {
      if (l.grid) {
        const { grid, removed } = eraseGrid(
          l.grid,
          path.map((p) => coord(map.containerPointToLatLng(p).wrap())),
          Math.max(0.72, radius() * 2 ** (14 - map.getZoom()))
        );
        if (removed) replace({ grid, count: l.count - removed });
      } else {
        const samples = [path[0]];
        for (let i = 1; i < path.length; i++) {
          const n = Math.ceil(path[i - 1].distanceTo(path[i]) / radius());
          for (let j = 1; j <= n; j++)
            samples.push(path[i - 1].add(path[i].subtract(path[i - 1]).multiplyBy(j / n)));
        }
        const features = cut(l.features, samples, radius(), map);
        if (features.length !== l.features.length || features.some((f, i) => f !== l.features[i]))
          replace({ features });
      }
    } catch (err) {
      notify(err.message);
    }
  });
  canvas.addEventListener('pointercancel', () => {
    if (drag) reset();
  });
  canvas.addEventListener('lostpointercapture', (e) => {
    if (rightPan?.id === e.pointerId) endRightPan();
  });
  window.addEventListener('blur', endRightPan);
  canvas.addEventListener('pointerleave', () => (brush.hidden = true));
  map.on('moveend', () => {
    if (feature >= 0 || draft.length) showNodes();
  });
  $('radius').oninput = controls;
  $('finish').onclick = finish;
  $('cancel').onclick = reset;
  for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => tool(b.dataset.tool);
  const release = () => {
    if (space) {
      space = false;
      controls();
    }
  };
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') release();
  });
  window.addEventListener('blur', release);
  window.addEventListener('resize', controls);
  controls();
  return {
    reset,
    finish,
    tool,
    get draftRedo() {
      return !!redo.length;
    },
    get pending() {
      return !!draft.length;
    },
    step(forward) {
      const from = forward ? redo : undo,
        to = forward ? undo : redo;
      if (mode !== 'line' || !from.length) return false;
      to.push(draft);
      draft = from.pop();
      showNodes();
      return true;
    },
    key(e) {
      if (e.code === 'Space') {
        space = true;
        controls();
        e.preventDefault();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        finish();
      }
      if (e.key === 'Escape') {
        reset();
        tool('pan');
      }
      if (e.key === 'Delete' && feature >= 0 && allowed()) changeNodes([]);
      const selected = { h: 'pan', p: 'point', l: 'line', v: 'edit', e: 'erase' }[e.key.toLowerCase()];
      if (selected) tool(selected);
    },
  };
}
