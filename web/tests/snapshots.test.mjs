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

test('上级最高等级不变时，按末级区界顺序标出新增和升级，跳过点数变化和降级', async () => {
  const levels = [{ index: 1 }, { index: 3, leaf: true }];
  const ds = { id: 'a', name: '甲', regions: 4, defaultLevel: 1, levels,
    paths: ['甲 一', '甲 二', '甲 三', '甲 四'] };
  const m = new Model({ datasets: [ds], dates: ['a', 'b'] }, {
    a: { entries: [['甲 一', 0], ['甲 二', 4], ['甲 四', 2]], counts: [[0, 5]] },
    b: { entries: [['甲 一', 0], ['甲 二', 1], ['甲 四', 3]], counts: [[0, 3], [2, 1]] },
  });
  const current = m.datasets[0];
  current.display = { index: 1, regions: 1, starts: [0, 4], leaves: [0, 1, 2, 3] };
  current.levelCache.set(1, current.display);
  current.levelCache.set(3, { regions: 4, starts: [0, 1, 2, 3, 4], leaves: [2, 3, 1, 0] });
  const changes = m.regionChanges('a', 'b');
  assert.deepEqual(changes.map(d => d.path), ['甲 二', '甲 三']);
  assert.deepEqual([...await m.regionHighlightCodes(changes)], [[0, 1], [2, 2]]);
  assert.equal(current.level, 1);
  assert.equal(current.display.index, 1);
  assert.deepEqual([...m.displayLabels(current)], [0]);
  current.visible = false;
  assert.equal((await m.regionHighlightCodes(changes)).size, 0);
  assert.deepEqual(m.regionChanges('b', 'b'), []);
});

test('区界高亮与层级切换共用加载任务，失败后可以重试', async () => {
  const m = new Model({ datasets: [{ id: 'a', regions: 1, paths: ['甲'], levels: [{ index: 0, leaf: true }] }],
    dates: ['a'] }, { a: { entries: [], counts: [] } });
  const ds = m.datasets[0];
  let calls = 0;
  m.fetchLevel = async () => {
    if (++calls === 1) throw Error('边界未加载');
    return { regions: 1, starts: [0, 1], leaves: [0] };
  };
  await assert.rejects(m.loadLevel(ds, 0), /边界未加载/);
  const [codes] = await Promise.all([
    m.regionHighlightCodes([{ ds, index: 0, from: 5 }]),
    m.loadLevel(ds, 0),
  ]);
  assert.deepEqual([...codes], [[0, 1]]);
  assert.equal(calls, 2);
});
