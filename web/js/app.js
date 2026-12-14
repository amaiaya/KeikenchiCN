/**
 * 交互式「世界迷雾」行政区地图主程序。
 */
import { MapRenderer } from './renderer.js?v=1.16';
import { View, LabelLayer } from './view.js?v=1.16';
import { Model, LABELS, LABEL_CN, LABEL_FULL, DEFAULT_COLORS, NONE_INDEX } from './model.js?v=1.15';
import { PROJECTIONS, screenToLonLat, lonLatToScreen, gcj2wgs, boundaryGcjMode, pointsGcjMode, isTwCore, isTwRegion, isHkMo } from './projections.js?v=1.15';
import { loadPoints, loadPointFirst } from './geo.js?v=1.15';

const BASEMAPS = {
  '': { url: null, attrib: '' },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attrib: '© <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors',
  },
  'osm-humanitarian': {
    url: 'https://a.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    attrib: '© OpenStreetMap contributors · Humanitarian style',
  },
  'arcgis-sat': {
    // Esri World Imagery（注意它的瓦片顺序是 z/y/x）
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attrib: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  },
  // 高德：瓦片是 GCJ-02（火星坐标），本页边界是 WGS84。
  amap: {
    url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
    attrib: '地图数据 © 高德地图',
    gcjProfile: 'amap',
  },
  'amap-sat': {
    url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
    attrib: '影像 © 高德地图',
    gcjProfile: 'amap_sat',
  },
  // 谷歌：国际站瓦片是 WGS84，与边界对齐；需要网络能连上 Google。
  google: {
    url: 'https://mt{s0}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=zh-CN',
    attrib: 'Map data © Google',
    gcjProfile: 'google_map',
  },
  'google-sat': {
    url: 'https://mt{s0}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    attrib: 'Imagery © Google',
  },
  'google-hybrid': {
    url: 'https://mt{s0}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}&hl=zh-CN',
    attrib: 'Map data / Imagery © Google',
  },
};

// 站点版本号：每次改动都往上加（1.00 → 1.01 → …）
const APP_VERSION = '1.16';

const state = {
  manifest: null,
  model: null,
  renderer: null,
  view: null,
  labels: null,
  palette: DEFAULT_COLORS.map((c) => c.slice()),
  hiddenLabels: new Set(),
  frameCount: 0,
  lastError: '',
  hovered: null,
  selected: null,
  needsRender: true,
  baseline: new Map(),
  points: null,
};

const el = (id) => document.getElementById(id);
const $ = (sel, root = document) => root.querySelector(sel);

function toast(msg, isError = false) {
  const node = el('toast');
  node.textContent = msg;
  node.className = `show${isError ? ' err' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { node.className = ''; }, 3200);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
async function boot() {
  setLoading('读取清单…');
  const [manifest, dates] = await Promise.all([
    fetch('data/manifest.json').then((r) => r.json()),
    fetch('data/dates.json').then((r) => r.json()),
  ]);
  state.manifest = manifest;
  state.model = new Model(manifest, dates);
  state.modelLabelSnapshot();

  el('subtitle').textContent =
    `快照 ${manifest.points?.date || ''} · ${manifest.datasets.reduce((s, d) => s + d.regions, 0)} 个区县`;

  const canvas = el('map');
  const renderer = new MapRenderer(canvas);
  // 瓦片是异步到达的，加载完成后需要重绘一次
  renderer.onTileLoaded = () => { state.needsRender = true; };
  renderer.onTileFailed = () => {
    let fail = 0;
    let ok = 0;
    for (const t of renderer.tiles.values()) {
      if (t.ready) ok += 1;
      else if (t.failed) fail += 1;
    }
    if (fail >= 4 && ok === 0 && !state.tileWarned) {
      state.tileWarned = true;
      toast('底图瓦片加载失败，请检查网络或换一个底图源', true);
    }
  };
  state.renderer = renderer;
  const view = new View(canvas, state.model);
  state.view = view;
  state.labels = new LabelLayer(el('labels'));

  buildUI();

  const area = el('map-area');
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = area.clientWidth;
    const h = area.clientHeight;
    if (!w || !h) return;
    if (w === view.width && h === view.height && dpr === renderer.dpr) return;
    renderer.resize(w, h, dpr);
    view.setSize(w, h);
    state.needsRender = true;
  };
  state.resize = resize;
  window.addEventListener('resize', resize);
  // 侧栏折叠、窗口尺寸变化等都要跟上，否则标签层会用旧尺寸而偏移
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => resize()).observe(area);
  }
  resize();

  // 载入数据集
  const total = state.model.datasets.length;
  for (let i = 0; i < total; i++) {
    const ds = state.model.datasets[i];
    setLoading(`读取行政区边界：${ds.name}（${i + 1}/${total}）`);
    await ensureLevel(ds);
  }
  setLoading('读取轨迹点…');
  const [points, pointFirst] = await Promise.all([
    loadPoints('data/points.bin.gz'),
    loadPointFirst('data/points_first.bin.gz').catch(() => null),
  ]);
  state.points = points;
  state.pointFirst = pointFirst;
  renderer.setPoints(points, pointFirst);

  renderer.setDatasets(state.model.datasets);
  renderer.setPalette(state.palette);
  refreshLabels();
  refreshRegionHighlight();

  buildBasemapAttrib();  // 默认无底图
  await applyHash(view) || view.fitToData(state.model.datasets.filter((d) => d.visible));
  view.attach({
    onHover: handleHover,
    onSelect: handleSelect,
    onChange: () => { state.needsRender = true; },
  });
  view.onHover = handleHover;
  view.onSelect = handleSelect;
  view.onChange = markMoving;
  window.addEventListener('pagehide', syncHash);
  view._proj = { screenToLonLat };

  // WebGL 上下文丢失/恢复
  renderer.onContextLost = () => {
    toast('图形上下文丢失，正在尝试恢复…', true);
    setTimeout(() => {
      if (!state.renderer || !state.renderer.contextLost) return;
      // 没能自动恢复：有未保存修改时先提醒，避免直接刷新把它们丢掉
      if (state.model.hasEdits()) {
        const bar = document.createElement('div');
        bar.style.cssText = 'position:fixed;left:50%;top:64px;transform:translateX(-50%);z-index:99;'
          + 'background:#fff8e5;border:1px solid #f0b429;color:#92400e;padding:8px 14px;border-radius:8px;'
          + 'font-size:13px;display:flex;gap:12px;align-items:center';
        bar.innerHTML = '<span>图形上下文丢失，需要刷新页面；<b>未保存的修改会丢失</b></span>'
          + '<button class="btn" id="ctx-reload">立即刷新</button>';
        document.body.appendChild(bar);
        bar.querySelector('#ctx-reload').onclick = () => location.reload();
      } else {
        location.reload();
      }
    }, 3000);
  };
  renderer.onRestored = () => {
    renderer.setDatasets(state.model.datasets);
    renderer.setPalette(state.palette);
    refreshLabels();
    refreshRegionHighlight();
    state.needsRender = true;
  };

  el('loading').classList.add('hide');
  const hud = el('hud');
  if (hud) hud.textContent = `v${APP_VERSION} · @AmaiAya`;
  updateViewInfo();
  updateAll();
  loop();

  // 调试/自动化用：把内部状态挂到 window（仅本地排查使用）
  window.__keikenchi = () => ({
    date: state.model.date,
    highlightOn: !!state.appearance.showRegionHighlight,
    optOn: !!(state.renderer && state.renderer.options.highlightRegions),
    codes: regionHighlightCodes_cached ? regionHighlightCodes_cached.size : -1,
    ready: !!(state.model && state.renderer && state.renderer.datasets.length),
  });
  window.__keikenchiLib = { state, renderer, refreshRegionHighlight, regionHighlightCodes, boundaryGcjMode, pointsGcjMode, isTwCore, isTwRegion, isHkMo };
}

/** 拖动/缩放期间先画低精度轨迹点，停下来再补全，保证交互不卡 */
let lowDetailTimer = 0;
function markMoving() {
  const renderer = state.renderer;
  if (!renderer) { state.needsRender = true; return; }
  if (!renderer.options.lowDetail) renderer.options.lowDetail = true;
  state.needsRender = true;
  clearTimeout(lowDetailTimer);
  lowDetailTimer = setTimeout(() => {
    renderer.options.lowDetail = false;
    state.needsRender = true;
    syncHash();
  }, 180);
}

function setLoading(text) {
  const node = el('loading');
  if (node.classList.contains('hide')) node.classList.remove('hide');
  el('loading-text').textContent = text;
}

// ---------------------------------------------------------------------------
/** 确保数据集当前层级的几何已载入，并同步给渲染器 */
async function ensureLevel(ds) {
  const entry = await state.model.loadLevel(ds, ds.level);
  ds.display = entry;
  ds.displayLabels = state.model.displayLabels(ds);
  return entry;
}

async function changeLevel(ds, index) {
  ds.level = index;
  state.model.saveLevelPreferences();
  const info = ds.levels.find((lv) => lv.index === index);
  setLoading(`读取 ${ds.name} 的${info ? info.name : ''}边界…`);
  await ensureLevel(ds);

  el('loading').classList.add('hide');
  state.model.recompute();
  refreshLabels();
  renderDatasetList();
  updateAll();
}

// ---------------------------------------------------------------------------
// 渲染循环
// ---------------------------------------------------------------------------
function loop() {
  try {
    if (state.resize && (typeof ResizeObserver === 'undefined' ||
        Math.min(window.devicePixelRatio || 1, 2) !== state.renderer.dpr)) state.resize();
    if (state.needsRender) {
      state.needsRender = false;
      const view = state.view.view;
      state.frameCount = (state.frameCount || 0) + 1;
      try {
        state.renderer.draw(view);
        state.labels.render(view, state.model, 120, state.renderer.gcjProfile);
        updateViewInfo();
      } catch (err) {
        console.error(err);
        state.lastError = String(err && err.message || err);
        toast(`渲染出错：${err.message}`, true);
      }
    }
  } catch (err) {
    // 任何意外都不能让这个循环停掉，否则整个地图就“卡死”了（顶栏和点击仍然正常）
    console.error(err);
    state.lastError = String(err && err.message || err);
  } finally {
    requestAnimationFrame(loop);
  }
}

let lastViewInfo = '';
function updateViewInfo() {
  const v = state.view;
  if (!v || !state.renderer) return;
  const set = (id, text) => { const n = el(id); if (n && n.textContent !== text) n.textContent = text; };
  // 帧计数和错误提示每帧都刷新，方便判断主循环是否还在跑
  set('vinfo-frames', String(state.frameCount || 0));
  const errRow = el('vinfo-err-row');
  if (errRow) {
    errRow.style.display = state.lastError ? '' : 'none';
    if (state.lastError) set('vinfo-err', String(state.lastError).slice(0, 60));
  }

  let tris = 0;
  for (const m of state.renderer.meshes.values()) tris += (m.indexCount || 0) / 3;
  const lon = v.centerLon;
  const lat = v.centerLat;

  // 光标处的经纬度：高德底图下画面是 GCJ-02，反算回 WGS84 才和边界/轨迹点一致
  let curLon = null;
  let curLat = null;
  if (state.cursor && v) {
    const hit = screenToLonLat(state.view.view, state.cursor.x, state.cursor.y);
    if (hit) {
      const gcj = !!(state.renderer && state.renderer.gcjProfile !== 'none');
      [curLon, curLat] = gcj ? gcj2wgs(hit[0], hit[1]) : hit;
    }
  }
  const fmt = (deg, pos, neg) => (deg === null ? '–' : `${deg >= 0 ? pos : neg} ${Math.abs(deg).toFixed(5)}°`);

  const key = `${v.zoom.toFixed(2)}|${Math.round(tris)}|${lon.toFixed(3)}|${lat.toFixed(3)}`
    + `|${curLon === null ? '-' : curLon.toFixed(5)}|${curLat === null ? '-' : curLat.toFixed(5)}`;
  if (key === lastViewInfo) return;
  lastViewInfo = key;
  set('vinfo-z', v.zoom.toFixed(2));
  set('vinfo-tris', Math.round(tris).toLocaleString());
  set('vinfo-lon', fmt(lon, 'E', 'W'));
  set('vinfo-lat', fmt(lat, 'N', 'S'));
  set('vinfo-cur-lon', fmt(curLon, 'E', 'W'));
  set('vinfo-cur-lat', fmt(curLat, 'N', 'S'));
}

function refreshDisplayLabels() {
  for (const ds of state.model.datasets) {
    if (ds.display) ds.displayLabels = state.model.displayLabels(ds);
  }
  refreshLabels();
}

function refreshLabels() {
  state.renderer.setLabels((ds, i) => (ds.displayLabels ? ds.displayLabels[i] : NONE_INDEX));
  state.needsRender = true;
}

// ---------------------------------------------------------------------------
// 交互
// ---------------------------------------------------------------------------
let hoverRaf = 0;
function handleHover(px, py) {
  // 视图信息里的「光标经纬度」：鼠标/手指只要在画布上就跟着走，不触发整屏重绘
  state.cursor = px < 0 ? null : { x: px, y: py };
  if (hoverRaf) return;
  hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    updateViewInfo();
    const px = state.cursor?.x ?? -1;
    const py = state.cursor?.y ?? -1;
    const card = el('hovercard');
    if (px < 0) {
      card.classList.remove('show');
      state.hovered = null;
      return;
    }
    const hit = state.model.pick(state.view.view, px, py, screenToLonLat, state.renderer.gcjProfile || 'none');
    if (!hit) {
      card.classList.remove('show');
      state.hovered = null;
      return;
    }
    const sameRegion = state.hovered?.ds === hit.ds && state.hovered.index === hit.index
      && state.hovered.entry === hit.entry;
    state.hovered = hit;
    const { ds, index } = hit;
    const node = nodeOf(ds, index);
    const lab = node.label;
    const n = state.model.estimatePoints(node.count);
    const rect = el('map-area').getBoundingClientRect();
    if (!sameRegion || card.dataset.label !== String(lab) || card.dataset.count !== String(n)) {
      card.dataset.label = lab;
      card.dataset.count = n;
      card.innerHTML = `
      <div class="t">${escapeHtml(node.path)}</div>
      <div class="l">${lab === NONE_INDEX ? '未踏' : LABEL_FULL[lab]}</div>
      <div class="l">轨迹点 ${node.count ? `≈ ${n.toLocaleString()}` : '0'} 个</div>
      <div class="hint">点击可修改标签</div>`;
    }
    const x = Math.min(px + 14, rect.width - 200);
    const y = Math.min(py + 14, rect.height - 90);
    card.style.left = `${x}px`;
    card.style.top = `${y}px`;
    card.classList.add('show');
  });
}

function nodeOf(ds, index) {
  const nodes = state.model.nodesAtDepth(ds, ds.level);
  const path = ds.display && ds.display.paths[index];
  const node = nodes.get(path);
  if (node) return node;
  return { path: path || '', ids: [index], label: NONE_INDEX, count: 0, ownLabel: NONE_INDEX };
}

/** 当前层级是否最细一级（只有最细一级才能改标签，父级由子级决定） */
function isLeafLevel(ds) {
  const info = ds.levels.find((lv) => lv.index === ds.level);
  return !info || info.leaf;
}

function handleSelect(px, py) {
  // 叠加了圣地巡礼点位时：点中点位就弹圣地卡片，没点中就什么都不做（不改行政区标签）
  if (state.renderer && state.renderer.overlay) {
    closeEditor();
    const idx = nearestAnitabiPoint(px, py);
    if (idx === null) closeAniCard();
    else openAniCard(idx, px, py);
    return;
  }
  closeAniCard();
  const hit = state.model.pick(state.view.view, px, py, screenToLonLat, state.renderer.gcjProfile || 'none');
  if (!hit) {
    closeEditor();
    return;
  }
  state.selected = hit;
  openEditor(hit);
}

function openEditor(hit) {
  const { ds, index } = hit;
  const node = nodeOf(ds, index);
  state.selectedNode = { ds, node };
  el('editor').classList.add('show');
  el('ed-title').textContent = node.path;
  const pts = state.model.estimatePoints(node.count);
  const info = ds.levels.find((lv) => lv.index === ds.level);
  const sub = node.ids.length > 1 ? `${node.ids.length} 个子区域 · ` : '';
  let meta = `${sub}轨迹点 ${node.count ? `≈ ${pts.toLocaleString()} 个` : '0 个'}<br>`
    + `当前标签：<b>${node.label === NONE_INDEX ? '未踏' : LABEL_FULL[node.label]}</b>`;
  if (!isLeafLevel(ds)) {
    meta += `<br><span style="color:#b45309">${info ? info.name : '该层级'}的标签由下一级自动汇总，`
      + '如需修改请切换到最细一级</span>';
  }
  el('ed-meta').innerHTML = meta;
  renderEditorButtons(node);
}

function renderEditorButtons(node) {
  const wrap = el('ed-buttons');
  wrap.innerHTML = '';
  const { ds } = state.selectedNode || {};
  const editable = ds ? isLeafLevel(ds) : false;
  LABEL_FULL.forEach((name, i) => {
    const btn = document.createElement('button');
    btn.className = `label-btn${(i === NONE_INDEX ? node.ownLabel === NONE_INDEX && node.label === NONE_INDEX : node.ownLabel === i) ? ' active' : ''}`;
    btn.disabled = !editable;
    btn.innerHTML = i < 5
      ? `<span class="dot" style="background:${cssColor(state.palette[i])}"></span>${LABEL_CN[i]}`
      : '<span class="dot" style="background:#fff"></span>未踏';
    btn.onclick = () => {
      if (!editable) return;
      const { ds: cur, node: curNode } = state.selectedNode;
      state.model.setLabel(curNode.path, i === NONE_INDEX ? null : i);
      refreshDisplayLabels();
      updateAll();
      openEditor({ ds: cur, index: state.selected && state.selected.index !== undefined ? state.selected.index : 0 });
    };
    wrap.appendChild(btn);
  });
}

function closeEditor() {
  el('editor').classList.remove('show');
  state.selected = null;
}

// ---------------------------------------------------------------------------
// 侧栏
// ---------------------------------------------------------------------------
function buildUI() {
  // 投影
  const selProj = el('sel-projection');
  for (const p of PROJECTIONS) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    selProj.appendChild(o);
  }
  selProj.value = state.view.proj;
  selProj.onchange = () => {
    state.view.setProjection(selProj.value);
    state.needsRender = true;
  };

  renderDatasetList();

  // 底图
  el('sel-basemap').onchange = (e) => setBasemap(e.target.value);
  el('chk-attrib').onchange = (e) => {
    el('attrib').style.display = e.target.checked && el('attrib').innerHTML ? '' : 'none';
  };
  el('chk-labels').onchange = (e) => {
    state.labels.enabled = e.target.checked;
    state.needsRender = true;
  };

  // 外观
  bindAppearance();

  // 时间轴
  const maxIndex = String(state.model.availableDates.length - 1);
  for (const id of ['rng-date', 'rng-date-top']) {
    const slider = el(id);
    if (!slider) continue;
    slider.max = maxIndex;
    slider.value = maxIndex;
    slider.oninput = () => gotoDate(Number(slider.value));
  }
  el('btn-prev-date').onclick = () => stepDate(-1);
  el('btn-next-date').onclick = () => stepDate(1);
  const prevTop = el('btn-prev-date-top');
  const nextTop = el('btn-next-date-top');
  if (prevTop) prevTop.onclick = () => stepDate(-1);
  if (nextTop) nextTop.onclick = () => stepDate(1);

  // 顶栏
  el('btn-reset-view').onclick = () => {
    state.view.fitToData(state.model.datasets.filter((d) => d.visible));
    state.needsRender = true;
  };
  el('btn-snapshot').onclick = () => {
    const a = document.createElement('a');
    a.download = `世界迷雾_${state.model.date}.png`;
    a.href = el('map').toDataURL('image/png');
    a.click();
  };
  // 侧栏折叠：手机上默认收起，桌面记住上次的选择
  const sidebar = el('sidebar');
  const SIDEBAR_KEY = 'keikenchi.sidebar';
  const savedSidebar = (() => {
    try { return localStorage.getItem(SIDEBAR_KEY); } catch { return null; }
  })();
  const narrow = window.matchMedia('(max-width: 820px)').matches;
  const startHidden = savedSidebar === null ? narrow : savedSidebar === 'hidden';
  sidebar.classList.toggle('collapsed', startHidden);
  el('btn-sidebar').onclick = () => {
    const hidden = sidebar.classList.toggle('collapsed');
    try { localStorage.setItem(SIDEBAR_KEY, hidden ? 'hidden' : 'shown'); } catch (e) { /* 忽略 */ }
    state.resize();
    state.needsRender = true;
  };

  el('btn-reset-levels').onclick = async () => {
    state.model.resetLevelPreferences();
    for (const ds of state.model.datasets) {
      setLoading(`恢复默认层级：${ds.name}…`);
      await ensureLevel(ds);
    }
  
  el('loading').classList.add('hide');
    state.model.recompute();
    refreshDisplayLabels();
    renderDatasetList();
    updateAll();
    toast('已恢复默认层级');
  };
  el('btn-save').onclick = openSaveModal;
  el('btn-undo-all').onclick = () => {
    if (!state.model.hasEdits()) return;
    restoreBaseline();
    toast('已撤销全部修改');
  };

  // 折叠
  for (const h of document.querySelectorAll('.section > h2')) {
    h.onclick = () => h.parentElement.classList.toggle('collapsed');
  }

  // 编辑器
  el('ed-close').onclick = closeEditor;

  // 快捷键
  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'Escape') closeEditor();
    if (!state.selectedNode || !state.selected) return;
    const { ds } = state.selected;
    if (!isLeafLevel(ds)) return;
    if (e.key >= '1' && e.key <= '5') {
      state.model.setLabel(state.selectedNode.node.path, Number(e.key) - 1);
      refreshDisplayLabels(); updateAll();
      openEditor(state.selected);
    }
    if (e.key === '0') {
      state.model.setLabel(state.selectedNode.node.path, null);
      refreshDisplayLabels(); updateAll();
      openEditor(state.selected);
    }
  });

  // 保存弹窗
  el('save-cancel').onclick = () => el('save-modal').classList.remove('show');
  el('save-confirm').onclick = () => doSave('server');
  el('save-download').onclick = () => doSave('download');
  buildSaveModal();
}


function renderDatasetList() {
  const list = el('dataset-list');
  list.innerHTML = '';
  for (const ds of state.model.datasets) {
    const box = document.createElement('div');
    box.className = 'ds-item';
    const nodes = (ds.levels.find((lv) => lv.index === ds.level) || {}).nodes ?? ds.regions;
    box.innerHTML = `
      <div class="ds-head">
        <input type="checkbox" ${ds.visible ? 'checked' : ''}>
        <span class="name">${ds.name}</span>
        <span class="count">${nodes} 区</span>
      </div>
      <div class="ds-sub">
        <span>层级</span>
        <select title="默认显示最细一级以外的最高层级">${ds.levels.map((lv) =>
          `<option value="${lv.index}" ${lv.index === ds.level ? 'selected' : ''}>${lv.name} · ${lv.nodes}</option>`,
        ).join('')}</select>
      </div>`;
    const chk = box.querySelector('input');
    chk.onchange = async () => {
      ds.visible = chk.checked;
      if (ds.visible && !ds.display) {
        setLoading(`读取 ${ds.name} 的边界…`);
        await ensureLevel(ds);
      
  el('loading').classList.add('hide');
      }
      state.needsRender = true;
      refreshDisplayLabels();
      updateAll();
    };
    const sel = box.querySelector('select');
    sel.onchange = () => { changeLevel(ds, Number(sel.value)); };
    list.appendChild(box);
  }
}

const BASEMAP_KEY = 'keikenchi.basemap';

const APPEARANCE_KEY = 'keikenchi.appearance';

const DEFAULT_APPEARANCE = {
  colors: ['#e84c3d', '#d58337', '#f3c218', '#30cc70', '#3598db', '#ffffff'],
  fillOpacity: 8,      // 滑块值：0 不透明 → 100 全透明
  noneAlpha: 0,        // 未踏额外透明度：0 不透明 → 100 完全不填色
  borderColor: '#26262b',
  borderWidth: 9,      // 0.8 px
  pointColor: '#db2b1f',
  pointSize: 16,       // 1.6 px
  showPoints: true,
  pointAlpha: 15,        // 轨迹点透明度（0=不透明，100=全透明）
  diffColor: '#0dd9c0',   // 本节点新增轨迹点的颜色
  diffSize: 28,           // 2.8 px
  showDiff: false,
  showRegionHighlight: false,   // 高亮本节点新增/升级的行政区边界
  newRegionColor: '#f97316',    // 新增：橙
  upgradeRegionColor: '#9333ea',// 升级：紫

};

const APPEARANCE_VERSION = 2;   // v2：pointAlpha 改为「透明度」（越大越透明）

function loadAppearance() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}') || {};
  } catch { saved = {}; }
  const out = { ...DEFAULT_APPEARANCE };
  for (const key of Object.keys(DEFAULT_APPEARANCE)) {
    if (saved[key] !== undefined) out[key] = saved[key];
  }
  // v1 存的是 alpha（越大越不透明），换成新的透明度语义：100 - 旧值
  if (saved.v !== APPEARANCE_VERSION && saved.pointAlpha !== undefined) {
    out.pointAlpha = Math.round(100 - saved.pointAlpha);
  }
  if (!Array.isArray(out.colors) || out.colors.length !== 6) out.colors = [...DEFAULT_APPEARANCE.colors];
  return out;
}

function saveAppearance() {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify({ ...state.appearance, v: APPEARANCE_VERSION }));
  } catch { /* 忽略 */ }
}

/** 把 state.appearance 应用到渲染器与控件上 */
function applyAppearance() {
  const ap = state.appearance;
  state.palette = ap.colors.map((hex) => hexToRgb(hex));
  // 未踏的透明度：0 → 不透明白，100 → 完全不填色
  state.palette[5][3] = 1 - ap.noneAlpha / 100;
  state.colorInputs?.forEach((input, i) => { input.value = ap.colors[i]; });
  const border = hexToRgb(ap.borderColor);
  state.renderer.options.borderColor = [border[0], border[1], border[2], 0.75];
  state.renderer.options.borderWidth = ap.borderWidth / 10;
  const point = hexToRgb(ap.pointColor);
  state.renderer.options.pointColor = [point[0], point[1], point[2], 0.85];
  state.renderer.options.pointSize = ap.pointSize / 10;
  // 滑块是「透明度」：拉满 = 全透明，所以渲染用的 alpha 取反
  state.renderer.options.pointAlpha = 1 - ap.pointAlpha / 100;
  state.renderer.options.showPoints = ap.showPoints;
  if (state.model && state.renderer && !regionHighlightCodes_cached.size) refreshRegionHighlight();
  const diff = hexToRgb(ap.diffColor);
  state.renderer.options.diffColor = [diff[0], diff[1], diff[2], 0.95];
  state.renderer.options.diffSize = ap.diffSize / 10;
  state.renderer.setPointDiff(ap.showDiff);
  state.renderer.options.newRegionColor = hexToRgb4(ap.newRegionColor);
  state.renderer.options.upgradeRegionColor = hexToRgb4(ap.upgradeRegionColor);
  state.renderer.options.highlightRegions = ap.showRegionHighlight;
  state.renderer.options.fillOpacity = 1 - ap.fillOpacity / 100;

  const set = (id, v) => { const node = el(id); if (node) node.value = v; };
  set('rng-fill', ap.fillOpacity);
  set('rng-none-alpha', ap.noneAlpha);
  set('inp-border-color', ap.borderColor);
  set('rng-border-width', ap.borderWidth);
  set('inp-point-color', ap.pointColor);
  set('inp-diff-color', ap.diffColor);
  set('rng-diff-size', ap.diffSize);
  set('rng-point-size', ap.pointSize);
  set('rng-point-alpha', ap.pointAlpha);
  const chk = el('chk-points');
  if (chk) chk.checked = ap.showPoints;
  const chkDiff = el('chk-point-diff');
  if (chkDiff) chkDiff.checked = ap.showDiff;
  const chkRegion = el('chk-region-highlight');
  if (chkRegion) chkRegion.checked = ap.showRegionHighlight;
  set('inp-new-region-color', ap.newRegionColor);
  set('inp-upgrade-region-color', ap.upgradeRegionColor);

  state.renderer.setPalette(state.palette);
  state.needsRender = true;
  renderLegend();
  if (state.selected) openEditor(state.selected);
}

function bindAppearance() {
  state.appearance = loadAppearance();

  const colorWrap = el('color-inputs');
  colorWrap.innerHTML = '';
  state.colorInputs = [];
  [...LABEL_CN, '未踏'].forEach((name, i) => {
    const input = document.createElement('input');
    input.type = 'color';
    input.title = name;
    input.oninput = () => {
      state.appearance.colors[i] = input.value;
      saveAppearance();
      applyAppearance();
    };
    state.colorInputs.push(input);
    colorWrap.appendChild(input);
  });

  const bindRange = (id, key, onChange) => {
    el(id).oninput = (e) => {
      state.appearance[key] = Number(e.target.value);
      saveAppearance();
      (onChange || applyAppearance)();
    };
  };
  bindRange('rng-fill', 'fillOpacity');
  bindRange('rng-none-alpha', 'noneAlpha');
  bindRange('rng-border-width', 'borderWidth');
  bindRange('rng-point-size', 'pointSize');
  bindRange('rng-point-alpha', 'pointAlpha');
  bindRange('rng-diff-size', 'diffSize');

  el('inp-border-color').oninput = (e) => {
    state.appearance.borderColor = e.target.value;
    saveAppearance();
    applyAppearance();
  };
  el('inp-point-color').oninput = (e) => {
    state.appearance.pointColor = e.target.value;
    saveAppearance();
    applyAppearance();
  };
  const aniClose = el('anicard-close');
  if (aniClose) aniClose.onclick = () => closeAniCard();

  const chkAnitabi = el('chk-overlay-anitabi');
  if (chkAnitabi) chkAnitabi.onchange = (e) => setAnitabiOverlay(e.target.checked);

  el('chk-points').onchange = (e) => {
    state.appearance.showPoints = e.target.checked;
    saveAppearance();
    applyAppearance();
  };
  el('inp-diff-color').oninput = (e) => {
    state.appearance.diffColor = e.target.value;
    saveAppearance();
    applyAppearance();
  };
  el('chk-point-diff').onchange = (e) => {
    state.appearance.showDiff = e.target.checked;
    saveAppearance();
    applyAppearance();
  };
  el('chk-region-highlight').onchange = (e) => {
    state.appearance.showRegionHighlight = e.target.checked;
    saveAppearance();
    refreshRegionHighlight();
    applyAppearance();
  };
  el('inp-new-region-color').oninput = (e) => {
    state.appearance.newRegionColor = e.target.value;
    saveAppearance();
    applyAppearance();
    state.renderer.needsRender = true;
  };
  el('inp-upgrade-region-color').oninput = (e) => {
    state.appearance.upgradeRegionColor = e.target.value;
    saveAppearance();
    applyAppearance();
    state.renderer.needsRender = true;
  };

  el('btn-reset-style').onclick = () => {
    state.appearance = { ...DEFAULT_APPEARANCE, colors: [...DEFAULT_APPEARANCE.colors] };
    saveAppearance();
    applyAppearance();
    toast('外观已恢复默认');
  };

  applyAppearance();
}

// ---------------------------------------------------------------------------
// 叠加地图：anitabi 圣地巡礼点位
// ---------------------------------------------------------------------------
let overlayAnitabi = null;      // 解析后的缓存：{count, data}

function hexToRgb3(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

function buildAnitabiPoints(raw) {
  const works = Array.isArray(raw) ? (Array.isArray(raw[0]) ? raw[0] : raw) : [];
  // 先数一遍点位总数，避免多次扩容
  let total = 0;
  for (const w of works) {
    const pts = w[12];
    if (Array.isArray(pts)) total += Math.floor(pts.length / 4);
  }
  const data = new Float32Array(total * 5);
  // 点击拾取用的元信息：每个点的经纬度、所属作品下标、点位 id
  const metaLon = new Float32Array(total);
  const metaLat = new Float32Array(total);
  const metaWork = new Int32Array(total);
  const metaPid = new Array(total);
  let n = 0;
  for (let wi = 0; wi < works.length; wi++) {
    const w = works[wi];
    const pts = w[12];
    if (!Array.isArray(pts)) continue;
    const color = hexToRgb3(w[5]) || [0.35, 0.45, 0.6];
    for (let i = 0; i + 3 < pts.length; i += 4) {
      const lat = pts[i + 1];
      const lon = pts[i + 2];
      if (typeof lat !== 'number' || typeof lon !== 'number') continue;
      const o = n * 5;
      data[o] = lon;
      data[o + 1] = lat;
      data[o + 2] = color[0];
      data[o + 3] = color[1];
      data[o + 4] = color[2];
      metaLon[n] = lon;
      metaLat[n] = lat;
      metaWork[n] = wi;
      metaPid[n] = pts[i];
      n++;
    }
  }
  return { count: n, data, metaLon, metaLat, metaWork, metaPid, works };
}

async function setAnitabiOverlay(on) {
  if (!on) {
    state.renderer.setOverlayPoints(null);
    closeAniCard();
    state.needsRender = true;
    return;
  }
  try {
    if (!overlayAnitabi) {
      toast('正在读取 anitabi 点位…');
      const res = await fetch('/api/overlay/anitabi');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.json();
      overlayAnitabi = buildAnitabiPoints(raw);
      toast(`圣地巡礼点位已载入：${overlayAnitabi.count.toLocaleString()} 个`);
    }
    state.renderer.setOverlayPoints(overlayAnitabi);
    closeEditor();
    state.needsRender = true;
  } catch (err) {
    const chk = el('chk-overlay-anitabi');
    if (chk) chk.checked = false;
    toast(`读取 anitabi 点位失败：${err.message}`, true);
  }
}

/** 点到叠加点位：把屏幕坐标换算成经纬度，找最近的一个（容差按屏幕像素折算） */
function nearestAnitabiPoint(px, py) {
  if (!overlayAnitabi || !overlayAnitabi.count) return null;
  const hit = screenToLonLat(state.view.view, px, py);
  if (!hit) return null;
  const [lon, lat] = hit;
  // 高德底图下画面是 GCJ-02，先把点击位置反算回 WGS84
  const [wlon, wlat] = state.renderer.gcjProfile && state.renderer.gcjProfile !== 'none'
    ? gcj2wgs(lon, lat) : [lon, lat];
  const tol = 16 / state.view.scale;             // 屏幕上 16 px 对应的经纬度（手指点也算得中）
  const ml = Math.cos(wlat * Math.PI / 180);
  let best = -1;
  let bestD = tol * tol;
  const { metaLon, metaLat } = overlayAnitabi;
  for (let i = 0; i < overlayAnitabi.count; i++) {
    const dx = (metaLon[i] - wlon) * ml;
    const dy = metaLat[i] - wlat;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best < 0 ? null : best;
}

function closeAniCard() {
  el('anicard').classList.remove('show');
}

async function openAniCard(index, px, py) {
  const card = el('anicard');
  const works = overlayAnitabi.works;
  const wi = overlayAnitabi.metaWork[index];
  const pid = overlayAnitabi.metaPid[index];
  const work = works[wi] || [];
  const title = work[1] || work[3] || '未知作品';
  const orig = work[3] && work[3] !== title ? work[3] : '';
  const body = card.querySelector('.body');
  const img = card.querySelector('img');
  img.style.display = 'none';
  img.removeAttribute('src');
  body.innerHTML = `<div class="title">${escapeHtml(title)}</div>`
    + (orig ? `<div class="sub">${escapeHtml(orig)}</div>` : '')
    + '<div class="sub">正在读取点位信息…</div>'
    + `<a class="link" href="https://anitabi.cn/map?bangumiId=${work[0]}" target="_blank" rel="noreferrer">在 anitabi 打开</a>`;
  card.classList.add('show');
  const stage = el('map-area').getBoundingClientRect();
  card.style.left = `${Math.max(8, Math.min(px + 14, stage.width - 244))}px`;
  card.style.top = `${Math.max(8, Math.min(py + 14, stage.height - 220))}px`;

  try {
    const res = await fetch(`/api/overlay/anitabi/work/${work[0]}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const detail = await res.json();
    const pt = (detail.points || {})[pid] || {};
    const name = pt.cn || pt.name || '';
    const ep = pt.ep ? `第 ${pt.ep} 集` : '';
    const s = pt.s ? ` · ${Math.floor(pt.s / 60)}:${String(Math.round(pt.s % 60)).padStart(2, '0')}` : '';
    body.innerHTML = `<div class="title">${escapeHtml(name || title)}</div>`
      + (name && pt.name && pt.name !== name ? `<div class="sub">${escapeHtml(pt.name)}</div>` : '')
      + `<div class="sub">${escapeHtml(detail.cn || title)}${ep ? ' · ' + ep + s : ''}</div>`
      + (pt.note ? `<div class="note">${escapeHtml(pt.note)}</div>` : '')
      + `<a class="link" href="https://anitabi.cn/map?bangumiId=${work[0]}" target="_blank" rel="noreferrer">在 anitabi 打开</a>`;
    if (pt.img) {
      // 卡片只有 232 px 宽，用 h360 缩略图即可；原图动辄几百 KB，手机上要等半天
      img.onerror = () => { img.style.display = 'none'; };
      img.src = pt.img + (pt.img.includes('?') ? '&' : '?') + 'plan=h360';
      img.style.display = '';
    }
  } catch {
    body.querySelector('.sub:last-of-type');
  }
}

function setBasemap(key, remember = true) {
  const cfg = BASEMAPS[key] || BASEMAPS[''];
  const realKey = BASEMAPS[key] ? key : '';
  state.basemap = realKey;
  state.view.basemap = !!realKey;
  state.view.applyZoom();
  if (remember) {
    try { localStorage.setItem(BASEMAP_KEY, realKey); } catch { /* 忽略 */ }
  }
  state.renderer.setTileSource(cfg.url, cfg.gcjProfile || 'none');
  for (const id of ['sel-basemap']) {
    const node = el(id);
    if (node) node.value = realKey;
  }
  const attrib = el('attrib');
  attrib.innerHTML = cfg.attrib || '';
  attrib.style.display = cfg.attrib && el('chk-attrib').checked ? '' : 'none';
  state.needsRender = true;
}

function buildSaveModal() {
  const grid = el('save-date-grid');
  grid.innerHTML = '';
  for (const date of state.model.availableDates) {
    const b = document.createElement('button');
    b.className = 'date-chip';
    b.textContent = date;
    b.dataset.date = date;
    b.onclick = () => b.classList.toggle('on');
    grid.appendChild(b);
  }
  el('save-current-desc').textContent =
    `add_labels/add_label_list_fullname_${state.model.date}.json`;
}

function openSaveModal() {
  if (!state.model.hasEdits()) {
    toast('还没有任何修改');
    return;
  }
  const changes = pendingChanges();
  el('save-summary').innerHTML = `共 ${changes.length} 处修改：`
    + changes.slice(0, 6).map((c) =>
      `<br>· ${escapeHtml(c.path)} → ${c.to === null ? '未踏' : LABEL_CN[c.to]}`).join('')
    + (changes.length > 6 ? `<br>… 等 ${changes.length} 处` : '');
  el('save-modal').classList.add('show');
}

function pendingChanges() {
  const out = [];
  const cur = state.model.labelStore.get(state.model.date);
  const base = state.baseline.get(state.model.date) || new Map();
  for (const [path, to] of cur) {
    const from = base.has(path) ? base.get(path) : null;
    if (from !== to) out.push({ path, from, to });
  }
  for (const [path, from] of base) {
    if (!cur.has(path)) out.push({ path, from, to: null });
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

async function doSave(mode) {
  const target = document.querySelector('input[name="save-target"]:checked').value;
  const changes = pendingChanges();
  if (!changes.length) {
    toast('没有需要保存的修改');
    return;
  }
  const dates = target === 'dates'
    ? [...document.querySelectorAll('#save-date-grid .date-chip.on')].map((b) => b.dataset.date)
    : [];
  if (target === 'dates' && !dates.length) {
    toast('请至少选择一个日期', true);
    return;
  }
  const payload = {
    changes: changes.map((c) => ({ path: c.path, label: c.to })),
    target,
    dates,
    currentDate: state.model.date,
    syncLevels: true,
    levels: state.model.levelSeries().map((s) => ({ date: s.date, world: s.world, groups: s.groups })),
  };

  if (mode === 'download') {
    const date = target === 'new' ? todayString() : state.model.date;
    const blob = new Blob([JSON.stringify(state.model.serialize(state.model.date), null, 4)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `add_label_list_fullname_${date}.json`;
    a.click();
    toast('已下载 JSON（等级文件需另存）');
    return;
  }

  try {
    const res = await fetch('api/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    toast(`已保存：${data.files?.join('、') || '完成'}`);
    el('save-modal').classList.remove('show');
    state.model.dirtyDates.clear();
    state.modelLabelSnapshot();
    // 服务端已经重建 web/data，这里把最新数据取回来，页面当场就能看到改动
    try {
      const fresh = await fetch('data/dates.json', { cache: 'no-store' }).then((r) => r.json());
      state.model.reload(fresh);
      refreshDisplayLabels();
      refreshLabels();
    } catch (err) {
      console.warn('刷新标签数据失败，请手动刷新页面', err);
    }
    updateAll();
  } catch (err) {
    toast(`保存失败：${err.message}（可改用「只下载 JSON」）`, true);
  }
}

// ---------------------------------------------------------------------------
// 其它 UI 刷新
// ---------------------------------------------------------------------------
/**
 * 当前节点相对上一节点「新增 / 升级」的行政区，用于给边界上色。
 * 直接复用模型里已经算好的有效标签，不重算任何东西。
 */
/** 某个日期、某个层级下，每个显示区域的有效标签（取所属末级区域里最好的那个） */
function levelLabelsAt(ds, eff) {
  const entry = ds.levelCache && ds.levelCache.get(ds.level);
  if (!entry) return null;
  const out = new Int8Array(entry.regions);
  for (let i = 0; i < entry.regions; i++) {
    let best = NONE_INDEX;
    for (let k = entry.starts[i]; k < entry.starts[i + 1]; k++) {
      const v = eff[entry.leaves[k]];
      if (v < best) best = v;
    }
    out[i] = best;
  }
  return out;
}

/**
 * 当前节点相对上一节点「新增 / 升级」的行政区，用于给边界上色。
 * 按「当前显示的层级」统计，所以切层级后也成立；数据直接复用模型算好的有效标签。
 */
let regionHighlightCache = { key: '', map: new Map() };

function regionHighlightCodes() {
  const dates = state.model.availableDates;
  const idx = dates.indexOf(state.model.date);
  const levels = state.model.datasets.map((ds) => ds.level).join(',');
  const key = state.model.date + '|' + levels;
  if (regionHighlightCache.key === key) return regionHighlightCache.map;
  const map = new Map();
  if (idx <= 0) return map;
  const prev = state.model.ensureEffective(dates[idx - 1]);
  const cur = state.model.ensureEffective(state.model.date);
  for (const ds of state.model.datasets) {
    if (!ds.display) continue;
    const a0 = prev.get(ds.id);
    const b0 = cur.get(ds.id);
    if (!a0 || !b0) continue;
    const A = levelLabelsAt(ds, a0);
    const B = levelLabelsAt(ds, b0);
    if (!A || !B) continue;
    for (let i = 0; i < A.length; i++) {
      if (B[i] < A[i]) map.set(ds.idOffset + i, A[i] === NONE_INDEX ? 1 : 2);
    }
  }
  regionHighlightCache = { key, map };
  return map;
}

function applyRegionHighlight() {
  if (!state.renderer) return;
  const on = state.appearance.showRegionHighlight;
  state.renderer.options.highlightRegions = on;
  state.renderer.setHighlightCodes(on ? regionHighlightCodes_cached : null);
}

let regionHighlightCodes_cached = new Map();

function refreshRegionHighlight() {
  regionHighlightCodes_cached = regionHighlightCodes();
  applyRegionHighlight();
}

function gotoDate(index) {
  const dates = state.model.availableDates;
  const i = Math.max(0, Math.min(dates.length - 1, index));
  state.model.date = dates[i];
  state.renderer.setPointNode(i);
  state.model.recompute();
  for (const ds of state.model.datasets) {
    if (ds.display) ds.displayLabels = state.model.displayLabels(ds);
  }
  refreshLabels();
  updateAll();
}

function stepDate(delta) {
  const dates = state.model.availableDates;
  const cur = dates.indexOf(state.model.date);
  gotoDate((cur < 0 ? 0 : cur) + delta);
}

function updateAll() {
  const model = state.model;
  refreshRegionHighlight();
  const levels = model.computeLevels();
  el('world-level').textContent = levels.world[0].toLocaleString();
  el('date-label').textContent = model.date;
  const nodeIndex = model.availableDates.indexOf(model.date);
  for (const id of ['rng-date', 'rng-date-top']) {
    const node = el(id);
    if (node) node.value = String(nodeIndex);
  }
  const topDate = el('date-label-top');
  if (topDate) topDate.textContent = model.date;
  if (nodeIndex >= 0) state.renderer.setPointNode(nodeIndex);
  el('subtitle').textContent =
    `快照 ${state.manifest.points?.date || ''} · ${model.datasets.reduce((s, d) => s + d.regions, 0)} 个区县 · ${model.date}`;
  renderLegend();
  renderDateTicks();
  renderTimeline();
  renderPending();
  const n = model.hasEdits() ? pendingChanges().length : 0;
  el('btn-save').disabled = n === 0;
  el('pending-count').textContent = n ? `(${n})` : '';
  state.needsRender = true;
}

function renderLegend() {
  const wrap = el('legend');
  const levels = state.model.computeLevels();
  const counts = levels.world.slice(1);
  wrap.innerHTML = '';
  LABEL_FULL.forEach((name, i) => {
    const item = document.createElement('div');
    item.className = `legend-item${state.hiddenLabels.has(i) ? ' dim' : ''}`;
    const color = i < 5 ? cssColor(state.palette[i]) : '#fff';
    item.innerHTML = `
      <span class="legend-swatch" style="background:${color}"></span>
      <span class="t">${name}</span>
      <span class="n">${counts[i].toLocaleString()}</span>`;
    item.onclick = () => {
      if (i < 5) {
        if (state.hiddenLabels.has(i)) state.hiddenLabels.delete(i);
        else state.hiddenLabels.add(i);
        applyHiddenLabels();
        renderLegend();
      }
    };
    item.ondblclick = () => {
      state.hiddenLabels.clear();
      applyHiddenLabels();
      renderLegend();
    };
    wrap.appendChild(item);
  });
}

function applyHiddenLabels() {
  const palette = state.palette.map((c) => c.slice());
  for (const i of state.hiddenLabels) palette[i][3] = 0;
  state.renderer.setPalette(palette);
  state.needsRender = true;
}

function renderDateTicks() {
  // 节点太密，进度条上不再画刻度
}

function renderTimeline() {
  const series = state.model.levelSeries();
  const canvas = el('levelchart');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 290;
  const h = 116;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // 横轴按真实日期间隔排布
  const parse = (d) => Number(d.slice(0, 4)) * 372 + Number(d.slice(4, 6)) * 31 + Number(d.slice(6, 8));
  const ts = series.map((s) => parse(s.date));
  const t0 = Math.min(...ts);
  const t1 = Math.max(...ts);

  const padL = 34;
  const padR = 40;
  const padT = 10;
  const padB = 20;
  const xAt = (t) => (t1 > t0
    ? padL + ((t - t0) / (t1 - t0)) * (w - padL - padR)
    : (padL + w - padR) / 2);

  // 两条线都换算成「相对首期的变化率(%)」，共用一个纵轴：
  // 这样能看出等级和点数涨得不一样快，也能看出「只有点数涨、等级没动」的区间
  const levelAbs = series.map((s) => s.world[0]);
  const pointAbs = series.map((s) => s.points);
  const pct = (arr) => arr.map((v) => (arr[0] ? ((v - arr[0]) / arr[0]) * 100 : 0));
  const levelPct = pct(levelAbs);
  const pointPct = pct(pointAbs);

  const all = levelPct.concat(pointPct);
  const dataLo = Math.min(0, ...all);
  const dataHi = Math.max(0, ...all);
  let lo = dataLo;
  let hi = dataHi;
  if (hi - lo < 1e-6) { hi = lo + 1; }
  const pad = (hi - lo) * 0.12;
  lo -= pad;
  hi += pad;
  const yOf = (v) => padT + (1 - (v - lo) / (hi - lo)) * (h - padT - padB);

  // 坐标轴与 0% 基线
  ctx.strokeStyle = '#e5e7eb';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT);
  ctx.lineTo(padL, h - padB);
  ctx.lineTo(w - padR, h - padB);
  ctx.stroke();
  if (lo < 0 && hi > 0) {
    ctx.strokeStyle = '#f1f5f9';
    ctx.beginPath();
    ctx.moveTo(padL, yOf(0));
    ctx.lineTo(w - padR, yOf(0));
    ctx.stroke();
  }

  const drawSeries = (values, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    series.forEach((s, i) => {
      const x = xAt(ts[i]);
      const y = yOf(values[i]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
    const cur = series.findIndex((s) => s.date === state.model.date);
    series.forEach((s, i) => {
      ctx.beginPath();
      ctx.arc(xAt(ts[i]), yOf(values[i]), i === cur ? 4 : 2.4, 0, Math.PI * 2);
      ctx.fillStyle = i === cur ? color : `${color}88`;
      ctx.fill();
    });
  };

  drawSeries(pointPct, '#e8712d');
  drawSeries(levelPct, '#2563eb');

  // 左右两套刻度：位置由百分比决定，数值写各自的绝对值
  const extremeIdx = (arr) => ({
    min: arr.indexOf(Math.min(...arr)),
    max: arr.indexOf(Math.max(...arr)),
  });
  const lvIdx = extremeIdx(levelPct);
  const ptIdx = extremeIdx(pointPct);
  ctx.font = '9.5px sans-serif';
  const tickLabel = (text, x, y, align, color) => {
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(text, x, Math.max(padT + 6, Math.min(h - padB, y + 3)));
  };
  tickLabel(String(levelAbs[lvIdx.max]), padL - 3, yOf(levelPct[lvIdx.max]), 'right', '#2563eb');
  tickLabel(String(levelAbs[lvIdx.min]), padL - 3, yOf(levelPct[lvIdx.min]), 'right', '#2563eb');
  tickLabel(`${(pointAbs[ptIdx.max] * 10 / 10000).toFixed(1)}万`, w - padR + 3, yOf(pointPct[ptIdx.max]), 'left', '#e8712d');
  tickLabel(`${(pointAbs[ptIdx.min] * 10 / 10000).toFixed(1)}万`, w - padR + 3, yOf(pointPct[ptIdx.min]), 'left', '#e8712d');
  ctx.textAlign = 'left';

  // 时间刻度
  const labels = series.map((s) => `${s.date.slice(2, 4)}.${s.date.slice(4, 6)}`);
  const widths = labels.map((t) => ctx.measureText(t).width);
  ctx.fillStyle = '#6b7280';
  let lastRight = -Infinity;
  const curIdx = series.findIndex((s) => s.date === state.model.date);
  series.forEach((s, i) => {
    const must = i === 0 || i === series.length - 1 || i === curIdx;
    const left = Math.max(2, Math.min(w - widths[i] - 2, xAt(ts[i]) - widths[i] / 2));
    if (!must && left < lastRight + 5) return;
    ctx.fillText(labels[i], left, h - 5);
    lastRight = left + widths[i];
  });

  const cur = series[curIdx] || series[series.length - 1];
  // 与「上一个有数据的那一期」比较
  let prevIdx = -1;
  for (let i = curIdx - 1; i >= 0; i--) {
    if (series[i].points > 0 || series[i].world[0] > 0) { prevIdx = i; break; }
  }
  const pctVsPrev = (now, before) => {
    if (prevIdx < 0 || !before) return '';
    const p = ((now - before) / before) * 100;
    const sign = p >= 0 ? '+' : '';
    return ` (${sign}${p.toFixed(Math.abs(p) < 0.1 ? 2 : 1)}%)`;
  };
  const base = prevIdx >= 0 ? series[prevIdx] : null;

  // 世界 = 中国大陆 + 香港 + …：按左侧数据集顺序，只列出去过（非零）的地区
  const levelParts = [];
  const pointParts = [];
  for (const ds of state.model.datasets) {
    const arr = (cur.groups || {})[ds.name];
    if (arr && arr[0] > 0) levelParts.push(`${ds.name} ${arr[0]}`);
  }
  for (const ds of state.model.datasets) {
    const n = (cur.pointsByGroup || {})[ds.name] || 0;
    if (n > 0) pointParts.push(`${ds.name} ${(n * 10 / 10000).toFixed(1)}万`);
  }
  el('level-table').innerHTML =
    `<span style="color:#2563eb">■</span> 世界等级 <b>${cur.world[0]}</b>`
    + `${pctVsPrev(cur.world[0], base ? base.world[0] : 0)}`
    + `<div class="level-breakdown">= ${levelParts.join(' + ')}</div>`
    + `<span style="color:#e8712d">■</span> 轨迹点 <b>${(cur.points * 10 / 10000).toFixed(1)}万</b>`
    + `${pctVsPrev(cur.points, base ? base.points : 0)}`
    + `<div class="level-breakdown">= ${pointParts.join(' + ')}</div>`;

  // 与上一期对比
  const prev = series[curIdx - 1];
  const box = el('delta-list');
  if (!prev) {
    box.innerHTML = '<div class="empty">这是最早一期记录</div>';
    return;
  }
  const deltas = diffDates(prev.date, cur.date);
  if (!deltas.length) {
    box.innerHTML = '<div class="empty">与上一期相比没有标签变化</div>';
    return;
  }
  const byLabel = new Map();
  for (const d of deltas) {
    if (!byLabel.has(d.to)) byLabel.set(d.to, []);
    byLabel.get(d.to).push(d.path);
  }
  let html = `<div style="font-size:11px;color:#94a3b8;margin-bottom:4px">较 ${prev.date} 新增/升级（共 ${deltas.length} 处）</div>`;
  for (const [label, paths] of [...byLabel.entries()].sort((a, b) => a[0] - b[0])) {
    html += `<div style="margin-bottom:5px"><span class="legend-swatch" style="display:inline-block;vertical-align:-1px;background:${cssColor(state.palette[label])}"></span>
      <b>${LABEL_CN[label]}</b> ${paths.length} 个：<span style="color:var(--muted)">${paths.sort().map(escapeHtml).join('、')}</span></div>`;
  }
  box.innerHTML = html;
}

function diffDates(fromDate, toDate) {
  const out = [];
  const a = state.model.ensureEffective(fromDate);
  const b = state.model.ensureEffective(toDate);
  for (const ds of state.model.datasets) {
    const A = a.get(ds.id);
    const B = b.get(ds.id);
    for (let i = 0; i < ds.regions; i++) {
      if (B[i] < A[i]) out.push({ path: ds.paths[i], to: B[i], from: A[i] });
    }
  }
  return out;
}

function renderPending() {
  const box = el('pending-list');
  const changes = state.model.hasEdits() ? pendingChanges() : [];
  if (!changes.length) {
    box.innerHTML = '<div class="empty">尚未修改任何标签</div>';
    return;
  }
  box.innerHTML = '';
  for (const c of changes) {
    const row = document.createElement('div');
    row.className = 'pending-item';
    row.innerHTML = `<span class="nm">${escapeHtml(c.path)}</span>
      <span style="color:var(--muted)">${c.from === null ? '—' : LABEL_CN[c.from]} → ${c.to === null ? '未踏' : LABEL_CN[c.to]}</span>`;
    const undo = document.createElement('button');
    undo.className = 'undo';
    undo.textContent = '撤销';
    undo.onclick = () => {
      state.model.setLabel(c.path, c.from === null ? null : c.from);
      refreshDisplayLabels();
      updateAll();
    };
    row.appendChild(undo);
    box.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function restoreBaseline() {
  const model = state.model;
  for (const [date, store] of state.baseline) {
    model.labelStore.set(date, new Map(store));
  }
  model.dirtyDates.clear();
  model.recompute();
  refreshDisplayLabels();
  updateAll();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function cssColor(c) {
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${c[3] ?? 1})`;
}
function rgbToHex(c) {
  const h = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return `#${h(c[0])}${h(c[1])}${h(c[2])}`;
}
function hexToRgb4(hex) {
  const [r, g, b] = hexToRgb(hex);
  return [r, g, b, 1];
}

function hexToRgb(hex) {
  const v = hex.replace('#', '');
  return [parseInt(v.slice(0, 2), 16) / 255, parseInt(v.slice(2, 4), 16) / 255, parseInt(v.slice(4, 6), 16) / 255, 1];
}
function todayString() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}
function syncHash() {
  const v = state.view;
  const params = new URLSearchParams();
  params.set('p', v.proj);
  params.set('z', v.zoom.toFixed(3));
  params.set('c', `${v.centerLon.toFixed(3)},${v.centerLat.toFixed(3)}`);
  params.set('d', state.model.date);
  const levels = state.model.datasets.filter((ds) => ds.visible)
    .map((ds) => `${ds.id}:${ds.levels.findIndex((lv) => lv.index === ds.level) + 1}`);
  if (levels.length) params.set('lv', levels.join(','));
  history.replaceState(null, '', `#${params.toString()}`);
}
async function applyHash(view) {
  const raw = location.hash.replace(/^#/, '');
  if (!raw) return false;
  const params = new URLSearchParams(raw);
  const proj = params.get('p');
  const center = params.get('c');
  if (proj && PROJECTIONS.some((p) => p.id === proj)) {
    view.proj = proj;
    document.getElementById('sel-projection').value = proj;
  }
  if (center) {
    const [lon, lat] = center.split(',').map(Number);
    if (Number.isFinite(lon) && Number.isFinite(lat)) {
      view.centerLon = lon;
      view.centerLat = lat;
    }
  }
  const z = Number(params.get('z'));
  if (Number.isFinite(z)) view.zoom = z;
  view.applyZoom();
  const bm = params.get('basemap');
  if (bm !== null && BASEMAPS[bm] !== undefined) setBasemap(bm, false);
  const lv = params.get('lv');
  if (lv) {
    for (const part of lv.split(',')) {
      const [id, ordinal] = part.split(':');
      const ds = state.model.byId.get(id);
      const pick = ds && ds.levels[Number(ordinal) - 1];
      if (pick) ds.level = pick.index;
    }
    for (const ds of state.model.datasets) await ensureLevel(ds);
    state.model.recompute();
    refreshDisplayLabels();
    renderDatasetList();
  }
  const d = params.get('d');
  if (d && state.model.availableDates.includes(d)) {
    state.model.date = d;
    state.renderer.setPointNode(state.model.availableDates.indexOf(d));
    state.model.recompute();
    for (const ds of state.model.datasets) {
      if (ds.display) ds.displayLabels = state.model.displayLabels(ds);
    }
    refreshLabels();
  }
  view.emit();
  return true;
}

function buildBasemapAttrib() {
  // 恢复上次选的底图；没选过就是无底图
  let saved = '';
  try { saved = localStorage.getItem(BASEMAP_KEY) || ''; } catch { /* 忽略 */ }
  setBasemap(saved, false);
}

// 记录/恢复标签快照（用于「待保存修改」与撤销）
Model.prototype.snapshot = function () {
  const snap = new Map();
  for (const [date, store] of this.labelStore) snap.set(date, new Map(store));
  return snap;
};

function modelLabelSnapshot() {
  state.baseline = state.model.snapshot();
}
state.modelLabelSnapshot = modelLabelSnapshot;
boot().catch((err) => {
  console.error(err);
  el('loading').innerHTML = `<div style="max-width:520px;text-align:center;line-height:1.7">
    <b>加载失败</b><br>${escapeHtml(err.message)}<br>
    <span style="color:#64748b">请确认已通过 <code>python web/serve.py</code> 启动本地服务，并已运行 <code>python web/build_data.py</code> 生成数据。</span></div>`;
});
