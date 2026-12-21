import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pixel, lonlat, N, size, combine, count, setPixel, stroke, raster } from '../studio/grid.js';
import { readSnapshot, writeSnapshot } from '../studio/fwss.js';
import { pack, unpack, run } from '../studio/formats.js';
import { unzipSync, unzlibSync } from '../studio/vendor/codec.js';
import { mergedFilename, stamp } from '../studio/files.js';
import { amapOffset } from '../studio/amap.js';
import { saveProject } from '../studio/projects.js';

function sample(points) {
  const grid = new Map();
  for (const [x, y] of points) setPixel(grid, x, y);
  return grid;
}
// Generated with CaviarChen/fog-machine 7913bbe exportFwss. Compare every
// filename and inflated payload in order, excluding ZIP timestamps and compression.
function snapshotDigest(files) {
  const hash = createHash('sha256');
  for (const [name, bytes] of Object.entries(files)) hash.update(name).update(unzlibSync(bytes));
  return hash.digest('hex');
}
test('跨字节、块、瓦片边界的 FWSS 与 Fog Machine 导出一致', () => {
  const g = sample([
    [0, 0],
    [1, 0],
    [7, 0],
    [8, 0],
    [63, 63],
    [64, 64],
    [8191, 0],
    [8192, 0],
    [N - 1, N - 1],
  ]);
  const zip = writeSnapshot(g),
    files = unzipSync(zip);
  assert.deepEqual(readSnapshot(zip), g);
  const index = unzlibSync(files['Model/#/3389dae361']);
  assert.equal(index.length, 32768);
  assert.equal(index[0], 3);
  assert.equal(index.at(-1), 128);
  const meta = unzlibSync(files['Model/#/01abfc750a']);
  assert.equal(meta.length, 4012);
  assert.equal(meta[0], 2);
  assert.deepEqual(
    [...unzlibSync(files['Model/#/ad61ond']).slice(32768)],
    [0x23, 0xc0, 5, 0x23, 0xc0, 1, 0x23, 0xc0, 1]
  );
  assert.equal(snapshotDigest(files), '3eea832e7b1aaf56ea0345b32b01a2a92bb9d014a2e940c6381510c3c5c2430b');
});
test('满块与不同纬度瓦片的点数编码、面积取整和缩略层符合 Fog Machine', () => {
  const g = sample([
    [N / 2, N / 2],
    [0, 8192],
    [N - 1000, N - 100],
    [N - 1, 8191],
  ]);
  g.set(0, new Uint8Array(512).fill(255));
  const files = unzipSync(writeSnapshot(g));
  assert.deepEqual([...unzlibSync(files['Model/*/cfcdoee']).slice(-3)], [0, 0x20, 1]);
  assert.deepEqual([...unzlibSync(files['Model/#/ad61ond']).slice(-3)], [0x23, 0xd0, 0]);
  assert.equal(snapshotDigest(files), 'def84afee071eef5c26282081e9493a1c47a5701ae61f928ff76650b9caa8b0e');
});
test('按坐标填入单点、线段和跨日期变更线的短线', () => {
  for (const p of [
    [1, 1],
    [N - 1, N - 1],
    [3165924, 1122356],
  ])
    assert.deepEqual(pixel(lonlat(...p)), p);
  const g = stroke(new Map(), [lonlat(56, 61), lonlat(67, 61)]);
  assert.equal(count(g), 12);
  assert.equal(size(g.get(0)), 8);
  assert.equal(count(stroke(new Map(), [lonlat(1, 42), lonlat(N - 2, 42)])), 4);
});
test('单向差异、反向、并集与独立编辑不修改输入', () => {
  const a = sample([
    [3, 1],
    [1, 1],
    [64, 1],
  ]);
  const b = sample([
    [1, 1],
    [5, 2],
  ]);
  const before = structuredClone(a);
  assert.equal(count(combine(a, b)), 4);
  assert.deepEqual(
    combine(a, b, 'difference'),
    sample([
      [3, 1],
      [64, 1],
    ])
  );
  assert.deepEqual(combine(b, a, 'difference'), sample([[5, 2]]));
  const features = [{ coords: [lonlat(3, 1)] }];
  assert.equal(run('compare', [{ grid: a }, { features }]).count, 2);
  assert.deepEqual(a, before);
});
test('镜像内嵌两种数据、图层属性、视野与比较方向', () => {
  const features = [{ name: '原点', coords: [[0, 0, 11]] }];
  const p = {
    version: 1,
    active: 'A',
    zoom: 12,
    base: 'amap-sat',
    railway: true,
    center: { lat: 2, lng: 1 },
    compare: true,
    a: 'B',
    b: 'A',
    layers: [
      {
        id: 'A',
        name: '副本',
        type: 'fwss',
        color: '#aa7733',
        opacity: 1,
        pathWidth: 11,
        visible: false,
        count: 1,
        grid: raster(features),
        folderId: 'xyz',
      },
      { id: 'B', name: '路线', type: 'kml', color: '#454545', opacity: 0.7, features, locked: true },
    ],
  };
  assert.deepEqual(unpack(pack(p)), p);
  p.layers[0].pathWidth = 10000;
  assert.throws(() => unpack(pack(p)), /图层信息不完整/);
});
test('KML 中保留原有节点与独立点，FWSS 不能凭空生成连线', async () => {
  const features = [
    {
      name: 'A & B',
      coords: [
        [123.123456789, 34, 27],
        [123.5, 34],
      ],
    },
  ];
  const kml = await run('kml', [
    { name: '轨迹', features },
    {
      grid: sample([
        [10, 50],
        [10, 51],
      ]),
    },
  ]).text();
  assert.equal(kml.match(/<Point>/g).length, 2);
  assert.equal(kml.match(/<LineString>/g).length, 1);
  assert.match(kml, /123\.123456789,34,27/);
  assert.match(kml, /A &amp; B/);
});
test('生成本地时间批次前缀', () => {
  assert.equal(stamp(new Date(2026, 11, 21, 8, 13, 15)) + '修改', '20261221-081315修改');
});
test('合并可见图层按固定 UTC+8 命名，跨年时同步更新日期', () => {
  assert.equal(mergedFilename('fwss', new Date('2026-12-21T04:31:30Z')), '合并-20261221T123130+0800.fwss');
  assert.equal(mergedFilename('kml', new Date('2026-12-31T16:00:01Z')), '合并-20270101T000001+0800.kml');
});
test('手机批量下载按各层格式打包，同名文件分别保留', async () => {
  const grid = sample([[128, 2048]]);
  const blob = await run('bundle', {
    items: [{ grid }, { grid }, { name: '轨迹', features: [{ coords: [[10, 11]] }] }],
    prefix: '20261221-081315修改',
    names: ['a.fwss', 'a.fwss', 'a.kml'],
  });
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(readSnapshot(files['20261221-081315修改a.fwss']), grid);
  assert.deepEqual(readSnapshot(files['20261221-081315修改a (1).fwss']), grid);
  assert.match(new TextDecoder().decode(files['20261221-081315修改a.kml']), /<coordinates>10,11</);
});
test('大型点集按块读回，不跨点连线', async () => {
  const grid = new Map();
  for (let i = 0; i < 11212; i++) setPixel(grid, 2000000 + i * 2, 1100000 + (i % 57));
  const file = run('kml', [{ grid }]);
  const restored = await run('points', file);
  assert.deepEqual(restored.grid, grid);
  assert.equal(restored.count, 11212);
});

test('首次保存选择文件，重复保存复用文件，另存为切换目标', async (t) => {
  const original = globalThis.showSaveFilePicker;
  t.after(() => {
    if (original) globalThis.showSaveFilePicker = original;
    else delete globalThis.showSaveFilePicker;
  });
  const writes = [];
  const handle = (name) => ({
    name,
    kind: 'file',
    async createWritable() {
      return {
        async write(blob) {
          writes.push([name, await blob.text()]);
        },
        async close() {},
      };
    },
  });
  const a = handle('a.kwmap');
  const b = handle('b.kwmap');
  const targets = [a, b];
  globalThis.showSaveFilePicker = async (opts) => {
    assert.equal(opts.suggestedName, 'a.kwmap');
    return targets.shift();
  };
  let current;
  const save = async (text, as = false) => {
    current = await saveProject({ current, as, name: 'a.kwmap', pack: () => new Blob([text]) });
  };
  await save('1');
  await save('2');
  await save('3', true);
  await save('4');
  globalThis.showSaveFilePicker = async () => {
    throw new DOMException('取消', 'AbortError');
  };
  await assert.rejects(save('cancel', true), { name: 'AbortError' });
  globalThis.showSaveFilePicker = async () => ({
    name: 'failed.kwmap',
    async createWritable() {
      throw Error('disk full');
    },
  });
  await assert.rejects(save('fail', true), /未保存/);
  await save('5');
  assert.equal(current, b);
  assert.deepEqual(writes, [
    ['a.kwmap', '1'],
    ['a.kwmap', '2'],
    ['b.kwmap', '3'],
    ['b.kwmap', '4'],
    ['b.kwmap', '5'],
  ]);
});

test('路径粗细只改变显示，不改变差异、FWSS 网格和 KML 导出', async () => {
  const thin = {
    grid: sample([
      [123, 456],
      [124, 456],
    ]),
    pathWidth: 1,
  };
  const thick = { ...thin, pathWidth: 16 };
  assert.equal(run('compare', [thin, thick]).count, 0);
  for (const l of [thin, thick]) {
    assert.deepEqual(readSnapshot(new Uint8Array(await run('fwss', [l]).arrayBuffer())), thin.grid);
  }
  assert.equal(await run('kml', [thin]).text(), await run('kml', [thick]).text());
});

test('高德仅对适用区域校正底图，卫星与普通地图分别处理台湾本岛', () => {
  const [dx, dy] = amapOffset(116.4, 39.9, 17, false);
  assert.ok(Math.abs(dx - 581.87) < 0.01 && Math.abs(dy + 170.52) < 0.01);
  assert.deepEqual(amapOffset(116.4, 39.9, 18, false), [2 * dx, 2 * dy]);
  for (const sat of [true, false]) {
    assert.deepEqual(amapOffset(126.98, 37.56, 17, sat), [0, 0]);
    assert.deepEqual(amapOffset(139.76, 35.68, 17, sat), [0, 0]);
    assert.notDeepEqual(amapOffset(114.17, 22.32, 17, sat), [0, 0]);
  }
  assert.deepEqual(amapOffset(121.56, 25.05, 17, false), [0, 0]);
  assert.notDeepEqual(amapOffset(121.56, 25.05, 17, true), [0, 0]);
});
