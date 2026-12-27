/**
 * 状态模型：数据集、显式标签、层级汇总、等级计算、编辑。
 *
 * 标签模型与主站保存接口一致：
 *   一个区域的最终标签 = 所有「标签条目」中分词为区域路径子集、且优先级最高的那个；
 *   没有标签但有轨迹点时记为 通過；其余为 未踏。
 * 由此父级自然等于子级中最高的那个，也允许直接给父级打标签（向下生效）。
 */
import { computeRegionBBoxes, loadGeometry } from './geo.js?v=1.19';
import { boundaryGcjMode, gcj2wgs } from './projections.js?v=1.15';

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
  [1, 1, 1, 1],          // 未踏：默认不透明白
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
      const fallback = ds.defaultLevel ?? ds.levels.length - 1;
      const saved = Number(prefs[ds.id]);
      return {
        ...ds,
        loaded: false,
        visible: true,
        counted: true,
        pendingLevels: new Map(),
        levelCache: new Map(),   // 层级索引 -> { geo, bboxes, anchors, paths, starts, leaves }
        // 默认显示最粗一级行政区；用户改过的层级记录在 localStorage 里
        level: ds.levels.some((lv) => lv.index === saved) ? saved : fallback,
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

  /** 重新载入某一期的标签/点数（保存后刷新用，避免整页重载） */
  reload(dates) {
    this.dates = dates;
    this.labelStore = new Map();
    this.countStore = new Map();
    for (const date of this.availableDates) {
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
    this.effective.clear();
    this.display.clear();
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
      ds.level = ds.defaultLevel ?? ds.levels[ds.levels.length - 1].index;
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
  /** 载入某个层级的几何与「节点 → 末级区域」映射 */
  async loadLevel(ds, index) {
    if (ds.levelCache.has(index)) return ds.levelCache.get(index);
    // 切换显示层级和高亮可能同时请求同一份县级几何。
    if (!ds.pendingLevels.has(index)) {
      ds.pendingLevels.set(index, this.fetchLevel(ds, index).finally(() => ds.pendingLevels.delete(index)));
    }
    return ds.pendingLevels.get(index);
  }

  async fetchLevel(ds, index) {
    const info = ds.levels.find((lv) => lv.index === index);
    if (!info) throw new Error(`${ds.id} 没有第 ${index} 级数据`);
    if (!ds.levelData) {
      const res = await fetch(`data/${ds.levelPathFile}`);
      ds.levelData = await res.json();
    }
    const geo = await loadGeometry(`data/${info.geo}`);
    const data = ds.levelData[String(index)] || { paths: [], starts: [0], leaves: [] };
    const entry = {
      index,
      info,
      geo,
      regions: info.regions,
      bboxes: computeRegionBBoxes(geo),
      // 标签落点由 build_data.py 算好（面积质心 + 个别手工修正）
      anchors: Float32Array.from((data.anchors || []).flat()),
      paths: data.paths,
      starts: Int32Array.from(data.starts),
      leaves: Int32Array.from(data.leaves),
    };
    ds.levelCache.set(index, entry);
    ds.loaded = true;
    return entry;
  }

  /** 时间轴列表和区界高亮共用末级标签差异，不受省市汇总等级影响。 */
  regionChanges(fromDate, toDate) {
    const before = this.ensureEffective(fromDate);
    const after = this.ensureEffective(toDate);
    const changes = [];
    for (const ds of this.datasets) {
      const a = before.get(ds.id), b = after.get(ds.id);
      for (let i = 0; i < ds.regions; i++) {
        if (b[i] < a[i]) changes.push({ ds, index: i, path: ds.paths[i], from: a[i], to: b[i] });
      }
    }
    return changes;
  }

  /** 原始区域顺序与边界顺序可能不同，多个末级条目也可能共用一条区界。 */
  async regionHighlightCodes(changes) {
    const byDataset = new Map();
    for (const { ds, index, from } of changes) {
      if (!ds.visible) continue;
      if (!byDataset.has(ds)) byDataset.set(ds, new Map());
      byDataset.get(ds).set(index, from === NONE_INDEX ? 1 : 2);
    }
    const codes = new Map();
    for (const [ds, rows] of byDataset) {
      const leaf = ds.levels.find((lv) => lv.leaf);
      const entry = await this.loadLevel(ds, leaf.index);
      for (let i = 0; i < entry.regions; i++) {
        for (let k = entry.starts[i]; k < entry.starts[i + 1]; k++) {
          const code = rows.get(entry.leaves[k]);
          if (code) {
            codes.set(ds.offset + i, code);
            break;
          }
        }
      }
    }
    return codes;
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

  /** 当前层级下每个显示区域的轨迹点计数 */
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

  // 旧 CSV 的单位为 10，新快照直接保存全量点数。
  estimatePoints(n, date = this.date) { return n * (this.dates[date].countUnit ?? 10); }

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
          anchor: [entry.anchors[i * 6], entry.anchors[i * 6 + 1]],
          // 主体那块环的范围，用来判断名字放不放得下（整区 bbox 可能跨到属岛）
          labelBox: [entry.anchors[i * 6 + 2], entry.anchors[i * 6 + 3],
                     entry.anchors[i * 6 + 4], entry.anchors[i * 6 + 5]],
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
  /** 只修改这一条区域自己的标签；父级标签永远由子级汇总得到 */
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

  hasEdits() { return this.dirtyDates.size > 0; }

  /** 某区域在指定层级下的节点路径 */
  nodePathOf(ds, idx, depth = ds.level) {
    const toks = ds.paths[idx].split(' ');
    return toks.slice(0, Math.min(depth, toks.length)).join(' ');
  }

  // ------------------------------------------------------------------
  /** 世界等级 = 各地区之和；各地区分别统计，不再用「世界 - 日本」倒推 */
  computeLevels(date = this.date) {
    const eff = this.ensureEffective(date);
    const pack = (a) => [WEIGHTS.reduce((s, w, i) => s + w * a[i], 0), ...a];
    const groups = {};
    const total = [0, 0, 0, 0, 0, 0];
    for (const ds of this.datasets) {
      if (!ds.counted) continue;
      const arr = eff.get(ds.id);
      if (!arr) continue;
      const counts = [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < ds.regions; i++) counts[arr[i]] += 1;
      groups[ds.name] = pack(counts);
      for (let i = 0; i < 6; i++) total[i] += counts[i];
    }
    return { world: pack(total), groups };
  }

  /** 某天某个数据集的轨迹点 */
  datasetPoints(ds, date) {
    const arr = this.countStore.get(date)?.get(ds.id);
    if (!arr) return 0;
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i];
    return this.estimatePoints(sum, date);
  }

  /** 某天所有数据集的轨迹点 */
  totalPoints(date) {
    let sum = 0;
    for (const ds of this.datasets) sum += this.datasetPoints(ds, date);
    return sum;
  }

  levelSeries() {
    return this.availableDates.map((date, i) => ({
      date,
      ...this.computeLevels(date),
      points: this.trackTotals?.[i] ?? this.totalPoints(date),
      pointsByGroup: Object.fromEntries(
        this.datasets.map((ds) => [ds.name, this.datasetPoints(ds, date)]),
      ),
      stored: this.manifest.levels?.[date] || null,
    }));
  }

  // ------------------------------------------------------------------
  /**
   * 拾取：底图开了 GCJ-02 时，屏幕坐标对应的是偏移后的位置，
   * 要按各数据集自己的转换方式反算回 WGS84 再命中测试；
   * 台湾那种「本岛不转、离岛转」的混合情况两头都试一次。
   */
  pick(view, px, py, screenToLonLat, gcjProfile = 'none') {
    const hit = screenToLonLat(view, px, py);
    if (!hit) return null;
    const [rawLon, rawLat] = hit;
    const wgsHit = gcjProfile === 'none' ? null : gcj2wgs(rawLon, rawLat);
    for (const ds of this.datasets) {
      const entry = ds.levelCache.get(ds.level);
      if (!ds.visible || !entry) continue;
      const mode = boundaryGcjMode(gcjProfile, ds.id);
      const candidates = mode === 1 ? [wgsHit]
        : mode === 2 ? [wgsHit, [rawLon, rawLat]]
        : [[rawLon, rawLat]];
      for (const [lon, lat] of candidates) {
        const b = entry.bboxes;
        for (let i = 0; i < entry.regions; i++) {
          if (lon < b[i * 4] || lon > b[i * 4 + 2] || lat < b[i * 4 + 1] || lat > b[i * 4 + 3]) continue;
          if (this.contains(entry, i, lon, lat)) return { ds, index: i, entry };
        }
      }
    }
    return null;
  }

  contains(entry, idx, lon, lat) {
    const { regionRingStart, ringPointStart, lon: LON, lat: LAT, ringBBoxes } = entry.geo;
    let inside = false;
    for (let r = regionRingStart[idx]; r < regionRingStart[idx + 1]; r++) {
      if (ringBBoxes) {
        const b = r * 4;
        if (lon < ringBBoxes[b] || lon > ringBBoxes[b + 2] || lat < ringBBoxes[b + 1] || lat > ringBBoxes[b + 3]) continue;
      }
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
