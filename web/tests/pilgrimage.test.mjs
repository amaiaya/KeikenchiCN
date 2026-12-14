import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog, coordinates, episodeText, projectPoints, visiblePoints, nearbyPoints } from '../js/pilgrimage.js';
import { View } from '../js/view.js';
import { lonLatToScreen } from '../js/projections.js';

const r = { gcjProfile: 'none', inChina: () => false };
function work(id, points) {
  const row = [id, '作品' + id, '', '', '', '#ff8800'];
  row[12] = points;
  return row;
}

test('重复坐标仍各绘制一个顶点，点选可翻看全部候选', () => {
  const { points } = catalog([[
    work(1, ['a', 35, 139, 0, 'b', 35, 139, 0]),
    work(2, ['c', 35, 139, 0, 'd', 100, 160, 0]),
  ], 0, 0]);
  const v = new View(null, null);
  v.centerLat = 35; v.centerLon = 139;
  const vertices = new Float32Array(15), visible = [];
  for (const proj of ['mercator', 'equirect', 'robinson', 'globe']) {
    v.setProjection(proj);
    for (const zoom of [1, 8, 18]) {
      v.zoom = zoom;
      v.applyZoom();
      visiblePoints(points, projectPoints(points, proj, r), v.view, vertices, visible);
      assert.equal(visible.length, 3);
      assert.deepEqual(nearbyPoints(vertices, visible, 400, 300, 8), [2, 1, 0]);
      assert.equal(nearbyPoints(vertices, visible, 400, 300, 8, true).id, 'c');
    }
  }
});

test('可见性与地图投影一致，球面背侧不参与拾取', () => {
  const { points } = catalog([work(1, ['a', 35, 139, 0, 'b', -35, -41, 0, 'c', 35.00013, 139.00021, 0])]);
  const v = new View(null, null);
  v.centerLat = 35; v.centerLon = 139;
  v.setProjection('globe');
  v.zoom = 18; v.applyZoom();
  const vertices = new Float32Array(15), visible = [];
  visiblePoints(points, projectPoints(points, v.proj, r), v.view, vertices, visible);
  assert.deepEqual(visible.map(p => p.id), ['a', 'c']);
  const [x, y] = lonLatToScreen(v.view, points[2].lon, points[2].lat);
  assert.deepEqual(nearbyPoints(vertices, visible, x, y, 1), [1]);
});

test('高德底图保留境外坐标，按大陆蒙版纠偏', () => {
  const renderer = { gcjProfile: 'amap', inChina: lon => lon < 120 };
  assert.deepEqual(coordinates({ lon: 139, lat: 35 }, renderer), [139, 35]);
  assert.notDeepEqual(coordinates({ lon: 116, lat: 40 }, renderer), [116, 40]);
});

test('特别篇与秒数进位', () => {
  assert.equal(episodeText({ ep: 'OVA3', s: 59.9 }), 'OVA3 · 1:00');
  assert.equal(episodeText({ ep: 2, s: 0 }), '第 2 集 · 0:00');
  assert.equal(episodeText({ ep: null, s: '' }), '');
});

test('跨日期变更线的底图仍能显示相邻点，原经度不变', () => {
  const { points } = catalog([work(1, ['a', 0, -179, 0])]);
  const v = new View(null, null);
  v.centerLon = 179;
  v.centerLat = 0;
  v.zoom = 6;
  v.applyZoom();
  const vertices = new Float32Array(5), visible = [];
  visiblePoints(points, projectPoints(points, v.proj, r), v.view, vertices, visible, true);
  assert.equal(visible[0].lon, -179);
  assert.equal(vertices[0], 528);
});
