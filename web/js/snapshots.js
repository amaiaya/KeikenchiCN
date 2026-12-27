import { LABEL_CN } from './model.js?v=1.20';

const $ = (name) => document.getElementById('fwss-' + name);
const fmt = (n) => n.toLocaleString('zh-CN');
const iso = (day) => day.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');

export function snapshotDay(name) {
  return name.match(/(20\d{6})T\d{6}/)?.[1] || name.match(/20\d{6}/)?.[0] || '';
}

async function request(action, body, signal) {
  const res = await fetch('api/snapshots/' + action, {
    method: 'POST', headers: { 'X-Keikenchi': 'snapshot' }, body, signal,
  });
  const data = await res.json().catch(() => null);
  if (!data) throw Error('快照服务不可用，请用 web/serve.py 启动主站并刷新页面');
  if (!res.ok) throw Error(data.error || '导入失败');
  return data;
}

export function bindSnapshots(model, toast, onCommit) {
  const modal = $('dialog'), file = $('file'), date = $('day'), filter = $('filter');
  const latest = model.availableDates.at(-1);
  const edits = new Map();
  let preview = null, task = null, saving = false;
  let cloud = false, folder = null;
  const remote = $('remote');
  const selected = () => folder?.files[remote.selectedIndex];
  $('sources').hidden = !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);

  function status(message, error = false) {
    $('status').textContent = message;
    $('status').classList.toggle('error', error);
  }
  function controls() {
    const day = date.value.replaceAll('-', '');
    const ready = (cloud ? selected() : file.files.length) && day > latest && date.validity.valid;
    file.disabled = !!task;
    date.disabled = cloud || !!task;
    for (const id of ['year', 'month', 'remote', 'latest']) $(id).disabled = !!task;
    $('local').disabled = $('cloud').disabled = saving;
    $('close').disabled = $('cancel').disabled = saving;
    $('preview').disabled = !!task || !ready || !!preview;
    $('commit').disabled = !!task || !preview;
  }
  function reset() {
    preview = null;
    edits.clear();
    $('review').hidden = true;
    $('search').value = '';
    status(date.value && date.value.replaceAll('-', '') <= latest ? '请选晚于最新一期的日期。' : '');
    controls();
  }
  function selectRemote() {
    const item = selected();
    date.value = item ? iso(item.day) : '';
    remote.title = item?.name || '';
    reset();
    if (!item) status('该月份没有带时间戳的 FWSS，请选择其他月份。');
    else if (item.day <= latest) status('该快照日期不晚于主站最新一期，无需重复导入。');
    else if (folder.skipped) status('已跳过 ' + folder.skipped + ' 个无法识别时间戳的文件。');
  }
  async function loadFolder(year, month) {
    const current = task = new AbortController();
    folder = null;
    remote.replaceChildren();
    date.value = '';
    reset();
    status('正在通过本机 OpenList 读取坚果云…');
    try {
      const data = await request('openlist', JSON.stringify({ year, month }), current.signal);
      if (task !== current) return;
      folder = data;
      $('year').replaceChildren(...data.years.map(y => new Option(y, y, false, y === data.year)));
      $('month').replaceChildren(...data.months.map(m => new Option(m, m, false, m === data.month)));
      remote.replaceChildren(...data.files.map(f => new Option(f.name)));
      selectRemote();
    } catch (err) {
      if (task === current) status(err.message, true);
    } finally {
      if (task === current) { task = null; controls(); }
    }
  }
  function source(useCloud) {
    task?.abort();
    task = null;
    cloud = useCloud;
    $('local').setAttribute('aria-pressed', String(!cloud));
    $('cloud').setAttribute('aria-pressed', String(cloud));
    $('folder').hidden = remote.hidden = !cloud;
    file.hidden = cloud;
    date.value = cloud ? '' : iso(snapshotDay(file.files[0]?.name || ''));
    reset();
    if (cloud) loadFolder();
  }
  $('local').onclick = () => { if (cloud) source(false); };
  $('cloud').onclick = () => { if (!cloud) source(true); };
  $('year').onchange = () => loadFolder($('year').value);
  $('month').onchange = () => loadFolder($('year').value, $('month').value);
  $('latest').onclick = () => loadFolder();
  remote.onchange = selectRemote;
  document.getElementById('btn-fwss').onclick = () => {
    if (model.hasEdits()) return toast('请先保存或撤销当前标签修改，再导入快照', true);
    file.value = date.value = '';
    date.min = iso(latest);
    $('help').textContent = '最新一期为 ' + iso(latest) + '。请选择此后的完整 FWSS，预览时不会写入时间轴。';
    source(false);
    modal.showModal();
  };
  $('close').onclick = $('cancel').onclick = () => modal.close();
  modal.oncancel = (e) => { if (saving) e.preventDefault(); };
  modal.onclose = () => { task?.abort(); task = null; reset(); file.value = ''; };
  file.onchange = () => {
    const name = file.files[0]?.name || '';
    date.value = iso(snapshotDay(name));
    reset();
    if (name && !date.value) status('文件名中未找到日期，请手动选择。');
  };
  date.oninput = reset;
  function updateLevel() {
    let level = preview.level;
    for (const row of preview.regions) {
      if (edits.has(row.path)) level += row.label - edits.get(row.path);
    }
    $('level').textContent = fmt(level) + ' (+' + fmt(level - preview.previousLevel) + ')';
  }
  function list() {
    const search = $('search').value.trim().toLowerCase().split(/\s+/);
    const rows = preview.regions.filter((r) => {
      if (!search.every((word) => r.path.toLowerCase().includes(word))) return false;
      switch (filter.value) {
        case 'changes': return r.group !== 'unchanged';
        case 'edited': return edits.has(r.path);
        case 'all': return true;
        default: return r.group === filter.value;
      }
    });
    $('match').textContent = rows.length + ' 项';
    const box = $('list');
    box.replaceChildren();
    box.scrollTop = 0;
    if (!rows.length) box.textContent = '没有符合条件的行政区';
    const groups = { new: '新增行政区', changed: '已有行政区 · 点位变化', unchanged: '其余已到访行政区' };
    let group;
    for (const row of rows) {
      if (group !== row.group) {
        group = row.group;
        const title = document.createElement('div');
        title.className = 'snapshot-group';
        title.textContent = groups[group] + '（' + rows.filter(r => r.group === group).length + '）';
        box.append(title);
      }
      const label = document.createElement('label');
      label.className = 'snapshot-region';
      const text = document.createElement('span');
      text.textContent = row.path;
      const meta = document.createElement('small');
      const details = [];
      if (row.group !== 'new') details.push('上期 ' + (LABEL_CN[row.before] ?? '未踏'));
      details.push('本期 ' + fmt(row.count) + ' 点');
      if (row.added) details.push('+' + fmt(row.added));
      if (row.removed) details.push('−' + fmt(row.removed));
      meta.textContent = details.join(' · ');
      text.append(meta);
      const select = document.createElement('select');
      for (let i = row.label; i >= 0; i--) select.add(new Option(LABEL_CN[i] ?? '未踏', i));
      select.value = edits.get(row.path) ?? row.label;
      select.onchange = () => {
        const next = Number(select.value);
        if (next === row.label) edits.delete(row.path);
        else edits.set(row.path, next);
        updateLevel();
        if (filter.value === 'edited') list();
      };
      label.append(text, select);
      box.append(label);
    }
  }
  filter.onchange = $('search').oninput = list;

  $('preview').onclick = async () => {
    reset();
    const current = task = new AbortController();
    controls();
    status(cloud ? '正在读取坚果云快照并核对轨迹变化…' : '正在核对完整轨迹、行政区和上一期标签…');
    try {
      const data = cloud
        ? await request('openlist-preview', JSON.stringify({
            year: folder.year, month: folder.month, name: selected().name, size: selected().size,
          }), current.signal)
        : await request('preview?date=' + date.value.replaceAll('-', ''), file.files[0], current.signal);
      if (task !== current) return;
      if (data.previous !== latest) throw Error('时间轴已有新一期，请刷新页面后再试。');
      preview = data;
      const n = data.regions.filter((r) => r.group === 'new').length;
      const changed = data.regions.filter((r) => r.group === 'changed').length;
      status('与 ' + iso(data.previous) + ' 相比，新增 ' + n + ' 个行政区，另有 ' + changed + ' 个行政区的点位发生变化。');
      for (const key of ['total', 'added']) $(key).textContent = fmt(data[key]);
      $('regions').textContent = fmt(n + changed);
      $('explain').textContent = fmt(data.outside) + ' 个点在行政区范围外，仍会显示。已到访区域和等级继续保留。';
      $('review').hidden = false;
      filter.value = 'changes';
      updateLevel();
      list();
    } catch (err) {
      if (task === current) status(err.message, true);
    } finally {
      if (task === current) { task = null; controls(); }
    }
  };
  $('commit').onclick = async () => {
    if (!preview || task) return;
    task = new AbortController();
    saving = true;
    controls();
    status('正在保存快照并更新 README 图片…');
    try {
      const result = await request('commit', JSON.stringify({
        token: preview.token, edits: Object.fromEntries(edits),
      }), task.signal);
      onCommit(result.day);
    } catch (err) {
      saving = false;
      task = null;
      reset();
      status(err.message, true);
    }
  };
}
