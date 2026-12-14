import { toWorld, lonLatToVec3, pointsGcjMode, isHkMo, isTwCore, isTwRegion, wgs2gcj } from './projections.js?v=1.15';

export function catalog(raw) {
  const rows = Array.isArray(raw?.[0]?.[0]) ? raw[0] : raw;
  const works = [], points = [];
  for (const row of rows) {
    if (!Array.isArray(row?.[12]) || !Number.isSafeInteger(row[0])) continue;
    const title = String(row[1] || row[3] || row[2] || row[0]);
    const work = {
      id: row[0], title, original: row[3] || '', city: row[4] || '',
      color: /^#[0-9a-f]{6}$/i.test(row[5]) ? row[5] : '#597399',
      keywords: [row[0], ...row.slice(1, 5), row[17]].filter(Boolean).join(' ').normalize('NFKC').toLowerCase(),
      points: [],
    };
    const color = parseInt(work.color.slice(1), 16);
    work.rgb = [(color >> 16) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255];
    const data = row[12];
    for (let i = 0; i + 3 < data.length; i += 4) {
      const lat = data[i + 1], lon = data[i + 2];
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      const point = { id: data[i], lat, lon, work, index: points.length };
      work.points.push(point);
      points.push(point);
    }
    if (work.points.length) works.push(work);
  }
  if (!points.length) throw new Error('没有可用的点位数据');
  return { works, points };
}

// 与轨迹点着色器使用相同的区域判定，境外点不会因高德底图整体偏移。
export function coordinates(point, renderer) {
  const { lon, lat } = point;
  const mode = pointsGcjMode(renderer.gcjProfile);
  if (!mode) return [lon, lat];
  const cn = renderer.inChina(lon, lat);
  const special = isHkMo(lon, lat) || isTwRegion(lon, lat);
  const shift = mode === 5 ? cn && !special : (cn || special) && (mode === 3 || !isTwCore(lon, lat));
  return shift ? wgs2gcj(lon, lat) : [lon, lat];
}

export function projectPoints(points, proj, renderer) {
  const xyz = new Float64Array(points.length * 3);
  for (const p of points) {
    const [lon, lat] = coordinates(p, renderer);
    xyz.set(proj === 'globe' ? lonLatToVec3(lon, lat) : toWorld(proj, lon, lat), p.index * 3);
  }
  return xyz;
}

// 在双精度下投影后才转为屏幕坐标。每个可见点独占一个顶点，包括完全重合的点。
export function visiblePoints(points, xyz, view, vertices, visible, wrap = false) {
  const { width, height, scale, center, radius, rot, proj } = view;
  const repeat = wrap && (proj === 'mercator' || proj === 'equirect');
  let count = 0;
  for (const point of points) {
    const i = point.index * 3;
    const a = xyz[i], b = xyz[i + 1], c = xyz[i + 2];
    let x, y;
    if (proj === 'globe') {
      if (rot[2][0] * a + rot[2][1] * b + rot[2][2] * c <= 0) continue;
      x = width / 2 + radius * (rot[0][0] * a + rot[0][1] * b + rot[0][2] * c);
      y = height / 2 - radius * (rot[1][0] * a + rot[1][1] * b + rot[1][2] * c);
    } else {
      let dx = a - center[0];
      if (repeat) dx -= 360 * Math.floor((dx + 180) / 360);
      x = width / 2 + dx * scale;
      y = height / 2 - (b - center[1]) * scale;
    }
    if (x < 0 || x >= width || y < 0 || y >= height) continue;
    const offset = count * 5;
    vertices[offset] = x;
    vertices[offset + 1] = y;
    vertices[offset + 2] = point.work.rgb[0];
    vertices[offset + 3] = point.work.rgb[1];
    vertices[offset + 4] = point.work.rgb[2];
    visible[count++] = point;
  }
  visible.length = count;
}

// 只有实际点选时才收集周围候选。等距时优先取最后画在上面的点。
export function nearbyPoints(vertices, visible, x, y, tolerance, nearestOnly = false) {
  const candidates = [];
  let best = tolerance * tolerance, nearest = -1;
  for (let i = 0; i < visible.length; i++) {
    const dx = vertices[i * 5] - x;
    if (Math.abs(dx) > tolerance) continue;
    const dy = vertices[i * 5 + 1] - y;
    const distance = dx * dx + dy * dy;
    if (distance > best) continue;
    if (nearestOnly) { best = distance; nearest = i; }
    else candidates.push({ index: i, distance });
  }
  if (nearestOnly) return visible[nearest];
  candidates.sort((a, b) => a.distance - b.distance || b.index - a.index);
  return candidates.map(c => c.index);
}

export function episodeText(pt) {
  const parts = [];
  if (pt.ep) parts.push(/^\d+(\.\d+)?$/.test(pt.ep) ? `第 ${pt.ep} 集` : String(pt.ep));
  if (pt.s !== '' && pt.s != null && Number.isFinite(+pt.s) && +pt.s >= 0) {
    const seconds = Math.round(+pt.s);
    parts.push(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
  }
  return parts.join(' · ');
}

const el = id => document.getElementById(id);
const number = n => n.toLocaleString('zh-CN');
function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function button(text, action) {
  const node = element('button', 'btn', text);
  node.onclick = action;
  return node;
}

export class PilgrimageLayer {
  constructor(state, closeEditor) {
    this.state = state;
    this.closeEditor = closeEditor;
    this.focus = el('ani-focus');
    this.card = el('anicard');
    this.visible = [];
    this.details = new Map();
    this.version = 0;
    el('chk-overlay-anitabi').onchange = e => this.toggle(e.target.checked);
    el('anicard-close').onclick = () => this.close();
    const input = el('ani-search');
    input.oninput = () => this.search();
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing) el('ani-results').firstElementChild?.click();
      if (e.key === 'Escape') { input.value = ''; this.search(); }
    };
    el('ani-all').onclick = () => this.filter(null);
    el('ani-locate').onclick = () => this.locate();
    el('ani-size').oninput = e => {
      el('ani-size-label').textContent = e.target.value + '%';
      state.needsRender = true;
    };
  }

  async toggle(on) {
    this.active = on;
    this.close();
    this.closeEditor();
    this.state.hovered = null;
    this.visible = [];
    this.frame = null;
    this.state.needsRender = true;
    el('ani-panel').hidden = !on;
    el('ani-controls').hidden = true;
    el('ani-retry').hidden = true;
    if (!on) return;
    el('ani-status').textContent = '正在读取巡礼点位…';
    try {
      if (!this.data) {
        this.loading ||= this.request('/api/overlay/anitabi').then(catalog).finally(() => { this.loading = null; });
        this.data = await this.loading;
      }
      if (!this.active) return;
      this.vertices ||= new Float32Array(this.data.points.length * 5);
      el('ani-controls').hidden = false;
      this.state.needsRender = true;
    } catch (error) {
      if (!this.active) return;
      el('ani-status').textContent = '点位读取失败，请检查本地服务或网络。';
      el('ani-retry').hidden = false;
      el('ani-retry').onclick = () => this.toggle(true);
    }
  }

  async request(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(String(res.status));
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  search() {
    const query = el('ani-search').value.trim().normalize('NFKC').toLowerCase();
    const results = el('ani-results');
    results.replaceChildren();
    if (!query) return;
    const matches = this.data.works.filter(w => w.keywords.includes(query));
    matches.sort((a, b) => a.keywords.indexOf(query) - b.keywords.indexOf(query));
    for (const work of matches) {
      const item = button('', () => this.filter(work));
      item.append(element('span', '', work.title), element('small', '', [work.city, number(work.points.length) + ' 点'].filter(Boolean).join(' · ')));
      results.append(item);
    }
    if (!matches.length) results.textContent = '未找到作品，可试试原名或作品 ID。';
  }

  filter(work) {
    this.close();
    this.work = work;
    el('ani-search').value = '';
    el('ani-results').replaceChildren();
    el('ani-chosen').hidden = !work;
    el('ani-title').textContent = work?.title || '';
    this.frame = null;
    this.state.needsRender = true;
    if (work) this.locate();
  }

  locate() {
    if (!this.work) return;
    const v = this.state.view;
    if (matchMedia('(max-width: 820px)').matches && !el('sidebar').classList.contains('collapsed')) {
      el('btn-sidebar').click();
    }
    let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
    for (const point of this.work.points) {
      const [x, y] = coordinates(point, this.state.renderer);
      west = Math.min(west, x); east = Math.max(east, x);
      south = Math.min(south, y); north = Math.max(north, y);
    }
    // 单点也保留街区上下文。
    const dx = Math.max(0, 0.012 - (east - west)) / 2;
    const dy = Math.max(0, 0.012 - (north - south)) / 2;
    const pad = v.proj === 'globe' ? 4 : 1.35;
    v.fitTo([west - dx, south - dy, east + dx, north + dy], pad);
  }

  render(view) {
    if (!this.active || !this.data) return;
    const r = this.state.renderer;
    const key = [view.proj, r.gcjProfile, !!r.chinaMask].join('/');
    const frame = [key, !!r.tileSource, view.centerLon, view.centerLat, view.scale, view.width, view.height].join('/');
    const changed = this.frame !== frame;
    if (changed) {
      this.frame = frame;
      this.close();
      if (key !== this.projection) {
        this.xyz = projectPoints(this.data.points, view.proj, r);
        this.projection = key;
      }
      const points = this.work?.points || this.data.points;
      visiblePoints(points, this.xyz, view, this.vertices, this.visible, !!r.tileSource);
      const status = this.work ? `共 ${number(points.length)} 点` : `${number(this.data.works.length)} 部 · ${number(points.length)} 点`;
      const message = `${status} · 视野内 ${number(this.visible.length)} 点`;
      if (el('ani-status').textContent !== message) el('ani-status').textContent = message;
    }
    // 远景只缩小点径，不合并、不抽样。
    const z = Math.log2(view.scale);
    this.diameter = Math.min(12, Math.max(2.4, 2.4 + (z - 4) * 0.8)) * Number(el('ani-size').value) / 100;
    r.drawPilgrimage(this.vertices, this.visible.length, this.diameter, changed);
  }

  hover(x, y) {
    const card = el('hovercard');
    const p = x < 0 || this.selected ? null :
      nearbyPoints(this.vertices, this.visible, x, y, Math.max(7, this.diameter / 2), true);
    card.classList.toggle('show', !!p);
    if (!p) return;
    if (p !== this.hovered) {
      this.hovered = p;
      card.replaceChildren(element('div', 't', p.work.title),
        element('div', 'l', '点击查看地点与截图'));
    }
    this.place(card, x, y);
  }

  place(card, x, y) {
    const { width, height } = this.state.view;
    const left = x + 20 + card.offsetWidth < width ? x + 20 : x - card.offsetWidth - 20;
    card.style.left = Math.max(6, Math.min(left, width - card.offsetWidth - 6)) + 'px';
    card.style.top = Math.max(6, Math.min(y + 10, height - card.offsetHeight - 6)) + 'px';
  }

  close() {
    this.version++;
    this.card.classList.remove('show');
    el('hovercard').classList.remove('show');
    this.focus.hidden = true;
    this.hovered = null;
    this.selected = null;
  }

  select(x, y) {
    const tolerance = matchMedia('(pointer: coarse)').matches ? 16 : Math.max(8, this.diameter / 2 + 2);
    const indices = nearbyPoints(this.vertices, this.visible, x, y, tolerance);
    if (!indices.length) return this.close();
    const works = new Map();
    indices.forEach((i, position) => {
      const w = this.visible[i].work;
      if (!works.has(w)) works.set(w, { first: position, count: 0 });
      works.get(w).count++;
    });
    this.selected = { indices, works };
    el('hovercard').classList.remove('show');
    this.card.classList.add('show');
    this.showPoint(0);
  }

  async showPoint(index) {
    const version = ++this.version;
    const { indices, works } = this.selected;
    const i = indices[index];
    const p = this.visible[i], w = p.work, n = indices.length;
    const x = this.vertices[5 * i], y = this.vertices[5 * i + 1];
    this.focus.hidden = false;
    this.focus.style.left = x + 'px';
    this.focus.style.top = y + 'px';
    const body = this.card.querySelector('.body');
    // 翻页时替换图片元素，旧图片的网络事件不能改变当前卡片。
    const img = element('img', 'img', '');
    img.hidden = true;
    this.card.querySelector('img').replaceWith(img);
    this.card.scrollTop = 0;
    body.replaceChildren();
    if (works.size > 1) {
      const select = element('select', '', '');
      select.setAttribute('aria-label', '切换附近作品');
      for (const [work, { first, count }] of works) {
        select.add(new Option(work.title + ' · ' + count + ' 点', first, false, work === w));
      }
      select.onchange = () => this.showPoint(Number(select.value));
      body.append(element('div', 'sub', '附近 ' + works.size + ' 部作品'), select);
    }
    if (n > 1) {
      const nav = element('div', 'ani-nav', '');
      nav.append(button('上一点', () => this.showPoint((index + n - 1) % n)),
        element('span', '', `${index + 1} / ${n}`),
        button('下一点', () => this.showPoint((index + 1) % n)));
      body.append(nav);
    }
    const info = element('div', 'ani-info', '');
    info.append(element('div', 'title', w.title), element('div', 'sub', '正在读取点位信息…'));
    body.append(info);
    const coords = `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`;
    const map = element('a', 'link', coords + ' ↗');
    map.href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(coords);
    map.target = '_blank'; map.rel = 'noreferrer';
    map.title = '在 Google 地图打开 WGS84 坐标';
    body.append(map);
    const actions = element('div', 'ani-nav', '');
    if (this.state.view.zoom < this.state.view.maxZoom) {
      actions.append(button(n > 1 ? '放大此处' : '定位此点', () => {
        const v = this.state.view;
        [v.centerLon, v.centerLat] = coordinates(p, this.state.renderer);
        v.zoom = n > 1 ? v.zoom + 2 : Math.max(v.zoom + 1, 15);
        v.applyZoom(); v.emit();
      }));
    }
    if (this.work !== w) actions.append(button('只看本作', () => this.filter(w)));
    const link = element('a', 'link', 'Anitabi ↗');
    link.href = 'https://anitabi.cn/map?bangumiId=' + w.id;
    link.target = '_blank'; link.rel = 'noreferrer';
    actions.append(link);
    body.append(actions);
    const place = () => {
      if (version !== this.version) return;
      this.place(this.card, x, y);
    };
    place();
    try {
      if (!this.details.has(w.id)) {
        const promise = this.request('/api/overlay/anitabi/work/' + w.id);
        this.details.set(w.id, promise);
        promise.catch(() => {
          if (this.details.get(w.id) === promise) this.details.delete(w.id);
        });
        if (this.details.size > 64) this.details.delete(this.details.keys().next().value);
      }
      const detail = await this.details.get(w.id);
      if (version !== this.version) return;
      const pt = detail.points?.[p.id];
      if (!pt) {
        this.details.delete(w.id);
        throw new Error('missing');
      }
      const name = pt.cn || pt.name;
      info.replaceChildren(element('div', 'title', name || w.title));
      if (pt.cn && pt.name && pt.cn !== pt.name) info.append(element('div', 'sub', pt.name));
      const meta = [name ? w.title : w.original, episodeText(pt)].filter(Boolean).join(' · ');
      if (meta) info.append(element('div', 'sub', meta));
      if (pt.note) info.append(element('div', 'note', pt.note));
      if (pt.img && /^https:\/\//.test(pt.img)) {
        const url = new URL(pt.img);
        url.searchParams.set('plan', 'h360');
        img.alt = String(name || w.title);
        img.hidden = false;
        img.style.aspectRatio = '16/9';
        img.onload = () => { if (version === this.version) { img.style.aspectRatio = ''; place(); } };
        img.onerror = () => { if (version === this.version) { img.hidden = true; place(); } };
        img.src = url.href;
      }
    } catch {
      if (version !== this.version) return;
      info.lastElementChild.replaceWith(element('div', 'sub', '详情暂不可用'), button('重新加载', () => this.showPoint(index)));
    }
    place();
  }
}
