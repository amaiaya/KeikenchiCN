import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeIntervals } from '../js/geo.js';
import { snapshotDay } from '../js/snapshots.js';
import { Model } from '../js/model.js';

test('日期优先使用 FWSS 文件名中的快照时间', () => {
  assert.equal(snapshotDay('合并-20261221T123130+0800.fwss'), '20261221');
  assert.equal(snapshotDay('20261225-123000修改Snapshot-20261221T123130+0800.fwss'), '20261221');
  assert.equal(snapshotDay('20261221.fwss'), '20261221');
  assert.equal(snapshotDay('untitled.fwss'), '');
});

test('读取旧时间轴和超过 255 个节点的可见区间', () => {
  const legacy = Uint8Array.of(75, 90, 70, 73, 1, 2, 0, 0, 0, 0, 2);
  const old = decodeIntervals(legacy, 3);
  assert.deepEqual([...old.spans], [0, 65535, 2, 65535]);
  assert.deepEqual([...old.totals], [1, 1, 2]);
  const next = Uint8Array.of(75, 90, 70, 73, 2, 2, 0, 0, 0, 0, 0, 255, 0, 0, 1, 255, 255);
  assert.deepEqual([...decodeIntervals(next, 257).totals.slice(254)], [1, 0, 1]);
  assert.throws(() => decodeIntervals(next, 255));
  assert.throws(() => decodeIntervals(next.slice(1), 257));
});

test('新节点区域点数不乘十，轨迹总数包含行政区外点', () => {
  const ds = { id: 'a', name: '测试', regions: 1, levels: [{index: 0}], paths: ['甲'] };
  const info = { entries: [], counts: [[0, 2]] };
  const m = new Model({ datasets: [ds], dates: ['a', 'b'] }, { a: info, b: { ...info, countUnit: 1 } });
  m.trackTotals = [23, 3];
  const rows = m.levelSeries();
  assert.deepEqual(rows.map(r => r.points), [23, 3]);
  assert.deepEqual(rows.map(r => r.pointsByGroup['测试']), [20, 2]);
});
