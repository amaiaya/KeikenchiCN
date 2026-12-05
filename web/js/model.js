/**
 * 状态模型：数据集、显式标签、层级汇总、等级计算、编辑。
 *
 * 标签模型与 gen_vis_keikenchi_map.py 一致：
 *   一个区域的最终标签 = 所有「标签条目」中分词为区域路径子集、且优先级最高的那个；
 *   没有标签但有轨迹点时记为 通過；其余为 未踏。
 * 由此父级自然等于子级中最高的那个，也允许直接给父级打标签（向下生效）。
 */
import { computeRegionAnchors, computeRegionBBoxes, loadGeometry } from './geo.js';

export const LABELS = ['lived', 'stayed', 'visited', 'alighted', 'passed'];
export const LABEL_CN = ['住居', '宿泊', '訪問', '接地', '通過'];
export const LABEL_FULL = ['住居（居住过）', '宿泊（住宿过）', '訪問（游玩过）', '接地（休息、换车等）', '通過（路过）', '未踏（没去过）'];
export const LABEL_COLORS = ['#e84c3d', '#d58337', '#f3c218', '#30cc70', '#3598db'];
export const NONE_INDEX = 5;
export const PASSED_INDEX = 4;
export const WEIGHTS = [5, 4, 3, 2, 1];

export const DEFAULT_COLORS = [
  [0xe8 / 255, 0x4c / 255, 0x3d / 255, 1],
  [0xd5 / 255, 0x83 / 255, 0x37 / 255, 1],
  [0xf3 / 255, 0xc2 / 255, 0x18 / 255, 1],
  [0x30 / 255, 0xcc / 255, 0x70 / 255, 1],
  [0x35 / 255, 0x98 / 255, 0xdb / 255, 1],
  [1, 1, 1, 0],
  [1, 1, 1, 0.85],
  [0.12, 0.12, 0.15, 0.9],
];

export const LEVEL_PREF_KEY = 'keikenchi.levels';

function loadLevelPrefs() {
  try {
    if (typeof localStorage === 'undefined') return {};
    return JSON.parse(localStorage.getItem(LEVEL_PREF_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export class Model {
  constructor(manifest, dates) {
    this.manifest = manifest;
    this.dates = dates;
    const prefs = loadLevelPrefs();
    this.datasets = manifest.datasets.map((ds) => {
      const fallback = ds.defaultLevel || ds.depths[ds.depths.length - 1];
      const saved = Number(prefs[ds.id]);
      return {
        ...ds,
        loaded: false,
        visible: true,
        counted: true,
        levelCache: new Map(),   // depth -> { geo, bboxes, paths, starts, leaves, pidx }
        // 默认显示最高一级行政区；用户改过的层级记录在 localStorage 里
        level: ds.depths.includes(saved) ? saved : fallback,
        geo: null,
      };
    });
    let offset = 0;
    for (const ds of this.datasets) {
      ds.offset = offset;
      offset += ds.regions;  // 末级区域数作为纹理槽位的上界
    }
    this.totalRegions = offset;
    this.byId = new Map(this.datasets.map((ds) => [ds.id, ds]));
    this.availableDates = manifest.dates;
    this.date = manifest.dates[manifest.dates.length - 1];

    // 每个日期一份「显式标签」 Map<path, labelIndex>
    this.labelStore = new Map();
    this.countStore = new Map();
    for (const date of manifest.dates) {
      const info = dates[date] || { entries: [], counts: [] };
      this.labelStore.set(date, new Map(info.entries.map(([p, l]) => [p, l])));
      const perDs = new Map();
      for (const ds of this.datasets) perDs.set(ds.id, new Int32Array(ds.regions));
      for (const [idx, n] of info.counts) {
        const ds = this.datasetOfIndex(idx);
        if (ds) perDs.get(ds.id)[idx - ds.offset] = n;
      }
      this.countStore.set(date, perDs);
    }
    this.effective = new Map();
    this.display = new Map();
    this.dirtyDates = new Set();
    this.recompute();
  }

  /** 保存各数据集当前层级，作为下次打开的默认值 */
  saveLevelPreferences() {
    try {
      if (typeof localStorage === 'undefined') return;
      const out = {};
      for (const ds of this.datasets) out[ds.id] = ds.level;
      localStorage.setItem(LEVEL_PREF_KEY, JSON.stringify(out));
    } catch { /* 隐私模式下忽略 */ }
  }

  /** 恢复成 build_data.py 给出的默认层级 */
  resetLevelPreferences() {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(LEVEL_PREF_KEY);
    } catch { /* 忽略 */ }
    for (const ds of this.datasets) {
      ds.level = ds.defaultLevel || ds.depths[ds.depths.length - 1];
    }
    this.recompute();
  }

  datasetOfIndex(globalIdx) {
    for (const ds of this.datasets) {
      if (globalIdx >= ds.offset && globalIdx < ds.offset + ds.regions) return ds;
    }
    return null;
  }

  // ------------------------------------------------------------------
  /** 载入某个层级的几何；节点到末级区域的映射也在这一步算好（与几何无关，只做一次） */
  async loadLevel(ds, depth) {
    if (ds.levelCache.has(depth)) return ds.levelCache.get(depth);
    const info = ds.levels[String(depth)];
    if (!info) throw new Error(`${ds.id} 没有第 ${depth} 级数据`);
    const geo = await loadGeometry(`data/${info.geo}`);
    const entry = {
      depth,
      geo,
      regions: info.regions,
      bboxes: computeRegionBBoxes(geo),
      anchors: computeRegionAnchors(geo),
      paths: null,
      starts: null,
      leaves: null,
      pidx: null,
    };
    ds.levelCache.set(depth, entry);
    ds.loaded = true;
    // 节点路径表（单独文件，避免 manifest 过大）
    if (!ds.levelPaths) {
      const res = await fetch(`data/${ds.levelPathFile}`);
      ds.levelPaths = await res.json();
    }
    entry.paths = ds.levelPaths[String(depth)] || [];
    this.buildNodeIndex(ds, entry);
    return entry;
  }

  /** 层级里第 i 个节点对应哪些末级区域 */
  buildNodeIndex(ds, entry) {
    if (!ds.leafByPrefix) {
      ds.leafByPrefix = new Map();
      ds.paths.forEach((path, i) => {
        const tokens = path.split(' ');
        for (let d = 1; d <= tokens.length; d++) {
          const key = `${d}|${tokens.slice(0, d).join(' ')}`;
          let arr = ds.leafByPrefix.get(key);
          if (!arr) ds.leafByPrefix.set(key, arr = []);
          arr.push(i);
        }
      });
    }
    const n = entry.regions;
    const starts = new Int32Array(n + 1);
    const leaves = [];
    const pidx = new Int32Array(n);
    const indexOfLeafPath = ds._leafIndex || (ds._leafIndex = new Map(ds.paths.map((p, i) => [p, i])));
    for (let i = 0; i < n; i++) {
      starts[i] = leaves.length;
      const path = entry.paths[i];
      const arr = ds.leafByPrefix.get(`${entry.depth}|${path}`) || [];
      for (const leaf of arr) leaves.push(leaf);
      pidx[i] = indexOfLeafPath.has(path) ? indexOfLeafPath.get(path) : -1;
    }
    starts[n] = leaves.length;
    entry.starts = starts;
    entry.leaves = Int32Array.from(leaves);
    entry.pidx = pidx;
  }

  /** 当前层级下每个显示区域的标签 */
  displayLabels(ds) {
    const entry = ds.levelCache.get(ds.level);
    if (!entry) return null;
    const eff = this.ensureEffective(this.date).get(ds.id);
    const out = new Int8Array(entry.regions);
    for (let i = 0; i < entry.regions; i++) {
      const s = entry.starts[i];
      const e = entry.starts[i + 1];
      let best = NONE_INDEX;
      for (let k = s; k < e; k++) {
        const v = eff[entry.leaves[k]];
        if (v < best) best = v;
      }
      out[i] = best;
    }
    return out;
  }

  /** 当前层级下每个显示区域的轨迹点（抽样）计数 */
  displayCounts(ds) {
    const entry = ds.levelCache.get(ds.level);
    if (!entry) return null;
    const src = this.countStore.get(this.date).get(ds.id);
    const out = new Int32Array(entry.regions);
    for (let i = 0; i < entry.regions; i++) {
      let sum = 0;
      for (let k = entry.starts[i]; k < entry.starts[i + 1]; k++) sum += src[entry.leaves[k]];
      out[i] = sum;
    }
    return out;
  }

  /** 每 10 个采样点约有 1 个被记录，count 是抽样数 */
  estimatePoints(n) { return n * 10; }

  // ------------------------------------------------------------------
  /** 计算某日期的有效标签（带缓存） */
  ensureEffective(date) {
    if (!this.effective.has(date)) this.computeEffective(date);
    return this.effective.get(date);
  }

  computeEffective(date) {
    const entries = this.labelStore.get(date);
    const buckets = new Map();
    for (const [path, idx] of entries) {
      const tokens = path.split(' ');
      const key = tokens[tokens.length - 1];
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push([tokens, idx]);
    }
    // 按优先级排序，命中即可提前结束
    for (const list of buckets.values()) list.sort((a, b) => a[1] - b[1]);

    const eff = new Map();
    for (const ds of this.datasets) {
      const out = new Int8Array(ds.regions);
      const counts = this.countStore.get(date).get(ds.id);
      for (let i = 0; i < ds.regions; i++) {
        const toks = ds.paths[i].split(' ');
        const tokset = new Set(toks);
        let best = NONE_INDEX;
        let seen = null;
        for (const t of toks) {
          const list = buckets.get(t);
          if (!list) continue;
          for (const [etokens, idx] of list) {
            if (idx >= best) continue;
            if (seen && seen.has(etokens)) continue;
            if (etokens.every((x) => tokset.has(x))) {
              best = idx;
              if (best === 0) break;
            }
          }
          if (best === 0) break;
        }
        if (best === NONE_INDEX && counts[i] > 0) best = PASSED_INDEX;
        out[i] = best;
      }
      eff.set(ds.id, out);
    }
    this.effective.set(date, eff);
    return eff;
  }

  /** 重算当前日期：有效标签 + 按层级聚合的显示标签 */
  recompute(date = this.date) {
    const eff = this.computeEffective(date);

    // 按当前层级聚合显示色
    const disp = new Map();
    for (const ds of this.datasets) {
      const out = new Int8Array(ds.regions);
      const depth = ds.level;
      const nodeLabel = new Map();
      for (let i = 0; i < ds.regions; i++) {
        const toks = ds.paths[i].split(' ');
        const key = toks.slice(0, Math.min(depth, toks.length)).join(' ');
        const cur = nodeLabel.get(key);
        const lab = eff.get(ds.id)[i];
        if (cur === undefined || lab < cur) nodeLabel.set(key, lab);
      }
      for (let i = 0; i < ds.regions; i++) {
        const toks = ds.paths[i].split(' ');
        const key = toks.slice(0, Math.min(depth, toks.length)).join(' ');
        out[i] = nodeLabel.get(key);
      }
      disp.set(ds.id, out);
    }
    this.display.set(date, disp);
    this._nodes = new Map();
  }

  /** 当前层级下每个显示区域的标签（供渲染器取色） */
  labelsOf(ds) {
    return this.displayLabels(ds);
  }

  effectiveOf(ds, idx, date = this.date) {
    return this.ensureEffective(date).get(ds.id)[idx];
  }

  countOf(ds, idx, date = this.date) {
    const c = this.countStore.get(date).get(ds.id);
    return c ? c[idx] : 0;
  }

  // ------------------------------------------------------------------
  /** 当前层级下的节点列表（Map<path, node>） */
  nodesAtDepth(ds, depth = ds.level) {
    const key = `${this.date}|${ds.id}|${depth}`;
    if (!this._nodes) this._nodes = new Map();
    if (this._nodes.has(key)) return this._nodes.get(key);
    const entry = ds.levelCache.get(depth);
    const map = new Map();
    if (entry) {
      const labels = this.displayLabels(ds);
      const counts = this.displayCounts(ds);
      const store = this.labelStore.get(this.date);
      for (let i = 0; i < entry.regions; i++) {
        const path = entry.paths[i];
        map.set(path, {
          path,
          index: i,
          ids: entry.leaves.subarray(entry.starts[i], entry.starts[i + 1]),
          label: labels[i],
          count: counts[i],
          depth,
          ownLabel: store.has(path) ? store.get(path) : NONE_INDEX,
          bbox: [entry.bboxes[i * 4], entry.bboxes[i * 4 + 1], entry.bboxes[i * 4 + 2], entry.bboxes[i * 4 + 3]],
          anchor: [entry.anchors[i * 2], entry.anchors[i * 2 + 1]],
        });
      }
    }
    this._nodes.set(key, map);
    return map;
  }

  /** 判断某路径下的显式标签数量（用于提示"父级由子级决定"） */
  descendantEntries(path) {
    const tokens = path.split(' ');
    const out = [];
    for (const [p, l] of this.labelStore.get(this.date)) {
      if (p === path) continue;
      const t = p.split(' ');
      if (tokens.every((x) => t.includes(x))) out.push([p, l]);
    }
    return out;
  }

  // ------------------------------------------------------------------
  setLabel(path, labelIndex) {
    const store = this.labelStore.get(this.date);
    const tokens = path.split(' ').sort().join(' ');
    for (const key of [...store.keys()]) {
      if (key.split(' ').sort().join(' ') === tokens) store.delete(key);
    }
    if (labelIndex === null || labelIndex === NONE_INDEX) store.delete(path);
    else store.set(path, labelIndex);
    this.dirtyDates.add(this.date);
    this.recompute();
  }

  setLabelForNode(node, labelIndex, overrideChildren) {
    if (overrideChildren) {
      for (const [p] of this.descendantEntries(node.path)) this.labelStore.get(this.date).delete(p);
    }
    this.setLabel(node.path, labelIndex);
  }

  hasEdits() { return this.dirtyDates.size > 0; }

  /** 某区域在指定层级下的节点路径 */
  nodePathOf(ds, idx, depth = ds.level) {
    const toks = ds.paths[idx].split(' ');
    return toks.slice(0, Math.min(depth, toks.length)).join(' ');
  }

  // ------------------------------------------------------------------
  computeLevels(date = this.date) {
    const counts = [0, 0, 0, 0, 0, 0];
    const jcounts = [0, 0, 0, 0, 0, 0];
    const eff = this.ensureEffective(date);
    for (const ds of this.datasets) {
      if (!ds.counted) continue;
      const arr = eff.get(ds.id);
      if (!arr) continue;
      for (let i = 0; i < ds.regions; i++) {
        counts[arr[i]] += 1;
        if (ds.id === 'japan') jcounts[arr[i]] += 1;
      }
    }
    const pack = (a) => [WEIGHTS.reduce((s, w, i) => s + w * a[i], 0), ...a];
    const world = pack(counts);
    const japan = pack(jcounts);
    const china = world.map((v, i) => v - japan[i]);
    return { world, japan, china };
  }

  levelSeries() {
    return this.availableDates.map((date) => ({
      date,
      ...this.computeLevels(date),
      stored: this.manifest.levels?.[date] || null,
    }));
  }

  // ------------------------------------------------------------------
  pick(view, px, py, screenToLonLat) {
    const hit = screenToLonLat(view, px, py);
    if (!hit) return null;
    const [lon, lat] = hit;
    for (const ds of this.datasets) {
      const entry = ds.levelCache.get(ds.level);
      if (!ds.visible || !entry) continue;
      const b = entry.bboxes;
      for (let i = 0; i < entry.regions; i++) {
        if (lon < b[i * 4] || lon > b[i * 4 + 2] || lat < b[i * 4 + 1] || lat > b[i * 4 + 3]) continue;
        if (this.contains(entry, i, lon, lat)) return { ds, index: i, entry };
      }
    }
    return null;
  }

  contains(entry, idx, lon, lat) {
    const { regionRingStart, ringPointStart, lon: LON, lat: LAT } = entry.geo;
    let inside = false;
    for (let r = regionRingStart[idx]; r < regionRingStart[idx + 1]; r++) {
      for (let i = ringPointStart[r], j = ringPointStart[r + 1] - 1; i < ringPointStart[r + 1]; j = i++) {
        const xi = LON[i], yi = LAT[i], xj = LON[j], yj = LAT[j];
        if (((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi)) {
          inside = !inside;
        }
      }
    }
    return inside;
  }

  /** 序列化某日期的标签（与 add_label_list_fullname_*.json 同结构） */
  serialize(date = this.date) {
    const byLabel = LABELS.map(() => []);
    const store = this.labelStore.get(date);
    for (const [path, idx] of store) {
      if (idx >= 0 && idx < LABELS.length) byLabel[idx].push(path);
    }
    const out = {};
    LABELS.forEach((key, i) => { out[key] = byLabel[i].sort(); });
    return out;
  }
}
