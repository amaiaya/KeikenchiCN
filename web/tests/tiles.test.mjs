import test from 'node:test';
import assert from 'node:assert/strict';
import { View } from '../js/view.js';
import { tileRange } from '../js/tiles.js';
import { MAX_MERC_LAT, mercY, screenToLonLat } from '../js/projections.js';

function camera(width, height, proj) {
  const camera = new View(null, null);
  camera.basemap = true;
  camera.setSize(width, height);
  camera.setProjection(proj);
  camera.zoom = camera.minZoom;
  camera.applyZoom();
  return camera;
}

function verifyCoverage(view) {
  const range = tileRange(view);
  assert.ok(range);
  const { x0, x1, y0, y1, n } = range;
  assert.ok((x1 - x0 + 1) * (y1 - y0 + 1) <= 160);
  assert.ok(y0 >= 0 && y1 < n);
  for (let j = 0; j <= 20; j++) {
    for (let i = 0; i <= 30; i++) {
      const hit = screenToLonLat(view, 0.5 + (view.width - 1) * i / 30,
        0.5 + (view.height - 1) * j / 20);
      if (!hit || Math.abs(hit[1]) > MAX_MERC_LAT) continue;
      if (view.proj === 'robinson' && Math.abs(hit[0]) > 180) continue;
      let x = Math.floor((hit[0] + 180) * n / 360);
      if (view.proj === 'globe') x = x0 + ((x - x0) % n + n) % n;
      const y = Math.floor((180 - mercY(hit[1])) * n / 360);
      assert.ok(x0 <= x && x <= x1 && y0 <= y && y <= y1, JSON.stringify({ hit, range }));
    }
  }
}

test('圆柱投影在横屏、竖屏及跨日期变更线时铺满视口', () => {
  for (const proj of ['mercator', 'equirect']) {
    for (const [w, h] of [[1440, 720], [390, 844], [2560, 600]]) {
      const v = camera(w, h, proj);
      for (const dx of [-w, w / 2, w]) {
        v.panBy(dx, h);
        assert.ok(Math.abs(v.center[1]) + h / (2 * v.scale) <=
          (proj === 'mercator' ? 180 : MAX_MERC_LAT) + 1e-8);
        verifyCoverage(v.view);
      }
    }
  }
});

test('地球完整显示，旋转、跨经线和放大至 18 级时覆盖全部可见瓦片', () => {
  const v = camera(1366, 768, 'globe');
  assert.ok(v.radius <= Math.min(v.width, v.height) / 2);
  for (const [lon, lat] of [[179, 0], [-179, 34], [104, -40], [85, 80]]) {
    v.centerLon = lon;
    v.centerLat = lat;
    for (const z of [v.minZoom, 2.5, 3, 4, 6, 9, 12, 16, 18]) {
      v.zoom = z;
      v.applyZoom();
      verifyCoverage(v.view);
    }
  }
});

test('罗宾逊投影包含高纬两角和赤道处的经度极值', () => {
  const v = camera(1024, 640, 'robinson');
  for (const lat of [-50, 0, 50]) {
    v.centerLat = lat;
    v.zoom = 3;
    v.applyZoom();
    verifyCoverage(v.view);
  }
});
