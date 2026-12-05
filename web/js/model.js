/**
 * 状态模型：数据集、显式标签、层级汇总、等级计算、编辑。
 *
 * 标签模型与 gen_vis_keikenchi_map.py 一致：
 *   一个区域的最终标签 = 所有「标签条目」中分词为区域路径子集、且优先级最高的那个；
 *   没有标签但有轨迹点时记为 通過；其余为 未踏。
 * 由此父级自然等于子级中最高的那个，也允许直接给父级打标签（向下生效）。
 */
import { computeRegionBBoxes, loadGeometry } from './geo.js';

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

export class Model {
  constructor(manifest, dates) {
    this.manifest = manifest;
    this.dates = dates;
    this.datasets = manifest.datasets.map((ds) => ({
      ...ds,
      loaded: false,
      visible: true,
      counted: true,
      level: ds.depths[ds.depths.length - 1],
      geoUrl: ds.geo,
      geo: null,
    }));
    let offset = 0;
    for (const ds of this.datasets) {
      ds.offset = offset;
      offset += ds.regions;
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

  datasetOfIndex(globalIdx) {
    for (const ds of this.datasets) {
      if (globalIdx >= ds.offset && globalIdx < ds.offset + ds.regions) return ds;
    }
    return null;
  }

  // ------------------------------------------------------------------
  async loadDataset(ds) {
    if (ds.loaded) return ds;
    const geo = await loadGeometry(`data/${ds.geoUrl}`);
    ds.geo = geo;
    ds.bboxes = computeRegionBBoxes(geo);
    ds.ringCache = new Map();
    ds.regionBBox = (i) => [ds.bboxes[i * 4], ds.bboxes[i * 4 + 1], ds.bboxes[i * 4 + 2], ds.bboxes[i * 4 + 3]];
    ds.loaded = true;
    return ds;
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

  labelsOf(ds, date = this.date) {
    const disp = this.display.get(date);
    if (disp && disp.has(ds.id)) return disp.get(ds.id);
    return this.ensureEffective(date).get(ds.id);
  }

  effectiveOf(ds, idx, date = this.date) {
    return this.ensureEffective(date).get(ds.id)[idx];
  }

  countOf(ds, idx, date = this.date) {
    const c = this.countStore.get(date).get(ds.id);
    return c ? c[idx] : 0;
  }

  // ------------------------------------------------------------------
  /** 某个层级下的节点列表 */
  nodesAtDepth(ds, depth) {
    const key = `${this.date}|${ds.id}|${depth}`;
    if (!this._nodes) this._nodes = new Map();
    if (this._nodes.has(key)) return this._nodes.get(key);
    const map = new Map();
    const eff = this.ensureEffective(this.date).get(ds.id);
    const counts = this.countStore.get(this.date).get(ds.id);
    for (let i = 0; i < ds.regions; i++) {
      const toks = ds.paths[i].split(' ');
      const d = Math.min(depth, toks.length);
      const path = toks.slice(0, d).join(' ');
      let node = map.get(path);
      if (!node) {
        node = { path, ids: [], label: NONE_INDEX, count: 0, depth: d, ownLabel: NONE_INDEX, bbox: [1e9, 1e9, -1e9, -1e9] };
        map.set(path, node);
      }
      node.ids.push(i);
      if (eff[i] < node.label) node.label = eff[i];
      node.count += counts[i];
      const b = ds.bboxes;
      if (b) {
        if (b[i * 4] < node.bbox[0]) node.bbox[0] = b[i * 4];
        if (b[i * 4 + 1] < node.bbox[1]) node.bbox[1] = b[i * 4 + 1];
        if (b[i * 4 + 2] > node.bbox[2]) node.bbox[2] = b[i * 4 + 2];
        if (b[i * 4 + 3] > node.bbox[3]) node.bbox[3] = b[i * 4 + 3];
      }
    }
    for (const node of map.values()) {
      node.ownLabel = this.labelStore.get(this.date).has(node.path)
        ? this.labelStore.get(this.date).get(node.path) : NONE_INDEX;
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
      if (!ds.visible || !ds.loaded) continue;
      const b = ds.bboxes;
      for (let i = 0; i < ds.regions; i++) {
        if (lon < b[i * 4] || lon > b[i * 4 + 2] || lat < b[i * 4 + 1] || lat > b[i * 4 + 3]) continue;
        if (this.contains(ds, i, lon, lat)) return { ds, index: i };
      }
    }
    return null;
  }

  contains(ds, idx, lon, lat) {
    const { regionRingStart, ringPointStart, lon: LON, lat: LAT } = ds.geo;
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
