"""Shared, local preview and commit for the web UI and the fallback CLI."""
from __future__ import annotations

import csv
import datetime
import io
import json
import os
import re
import secrets
import tempfile
from contextlib import contextmanager
from pathlib import Path

import build_data as bd
from tracks import OPEN, append_tracks, region_changes, pack_tracks, read_fwss, unpack_tracks

ROOT = Path(__file__).resolve().parents[1]
CSV = '经过县区名_base-WGS_path-WGS'
TRACK_FILES = ('points.bin.gz', 'points_first.bin.gz', 'points_meta.json')


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def encode(obj, indent=None):
    return json.dumps(obj, ensure_ascii=False, indent=indent,
                      separators=None if indent else (',', ':')).encode()


def csv_bytes(paths, labels, counts, exact):
    out = io.StringIO()
    writer = csv.writer(out, lineterminator='\n')
    writer.writerow(['name', 'count', 'label'] + (['unit'] if exact else []))
    # The leaf table may contain multiple polygons for one administrative path.
    by_path = {}
    for name, lab in zip(paths, labels):
        by_path[name] = min(lab, by_path.get(name, 5))
    for name, lab in sorted(by_path.items()):
        n = counts.get(name, 0)
        if lab < 5 or n:
            label = bd.LABEL_CN[bd.LABEL_ORDER[lab]] if lab < 5 else ''
            writer.writerow([name, n, label] + ([1] if exact else []))
    return out.getvalue().encode()


def revision(root):
    data = root / 'web/data'
    files = [data / name for name in ('manifest.json', 'dates.json', *TRACK_FILES)]
    files += [root / 'total_level.json', root / (CSV + '.csv')]
    files += sorted((root / 'history').glob(CSV + '_*.csv'))
    files += sorted((root / 'add_labels').glob('add_label_list_fullname_*.json'))
    return [(p, p.stat().st_mtime_ns, p.stat().st_size) for p in files if p.exists()]


@contextmanager
def write_lock(root):
    # Also serialize independent CLI and server processes on Unix.
    with (root / '.timeline.lock').open('a') as lock:
        if os.name == 'posix':
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def publish(root, changes):
    """Stage every file first, switch the manifest last, roll back failed writes."""
    with tempfile.TemporaryDirectory(dir=root, prefix='.timeline-') as temp:
        staged = []
        for i, (target, contents) in enumerate(changes.items()):
            target.parent.mkdir(parents=True, exist_ok=True)
            new = Path(temp) / str(i)
            new.write_bytes(contents)
            old = None
            if target.exists():
                old = new.with_suffix('.old')
                old.write_bytes(target.read_bytes())
            staged.append((target, new, old))
        done = []
        try:
            for target, new, old in staged:
                os.replace(new, target)
                done.append((target, old))
        except BaseException:
            for target, old in reversed(done):
                if old is None:
                    target.unlink()
                else:
                    os.replace(old, target)
            raise


def validate_day(day, latest):
    if not isinstance(day, str) or not re.fullmatch(r'[0-9]{8}', day):
        raise ValueError('请选择有效的快照日期')
    try:
        datetime.datetime.strptime(day, '%Y%m%d')
    except ValueError:
        raise ValueError('快照日期无效') from None
    if day <= latest:
        raise ValueError(f'只能追加晚于 {latest} 的快照，同日或历史节点不会被覆盖')


class Preview:
    def __init__(self, blob, day, root=ROOT):
        self.root = root
        self.before = revision(root)
        self.token = secrets.token_urlsafe(24)
        data = root / 'web/data'
        manifest = self.manifest = read(data / 'manifest.json')
        days = manifest['dates']
        latest = days[-1]
        validate_day(day, latest)
        self.day = day
        self.history = root / 'history' / f'{CSV}_{day}.csv'
        self.labels = root / 'add_labels' / f'add_label_list_fullname_{day}.json'
        if self.history.exists() or self.labels.exists():
            raise ValueError('这一天已有历史文件或另存的标签文件，不能覆盖，请先核对日期')
        if len(days) >= OPEN:
            raise ValueError('时间轴最多支持 65535 期')
        if (manifest['points'].get('date') != latest or
                not all((data / p).is_file() for p in TRACK_FILES)):
            raise ValueError('最新日期与轨迹数据不匹配，请先恢复完整的主站轨迹数据')
        self.dates = read(data / 'dates.json')
        if sorted(self.dates) != days:
            raise ValueError('时间轴与日期清单不一致，请先重新加载数据')
        incoming = read_fwss(blob)
        keys, spans = unpack_tracks(*[(data / p).read_bytes() for p in TRACK_FILES[:2]], len(days))
        if len(keys) != manifest['points']['count']:
            raise ValueError('清单中的轨迹数量不匹配')
        keys, spans, added, removed = append_tracks(keys, spans, incoming, len(days))
        self.points, self.mask = pack_tracks(keys, spans)
        self.meta = dict(count=len(keys), bytes=len(self.points), date=day,
                         visible=len(incoming), intervals=2, dates=days + [day])
        self.counts, gains, losses = region_changes(data, manifest['datasets'], keys, spans, len(days))
        del keys, spans, incoming
        self.paths = bd.collect_all_paths(manifest['datasets'])
        self.index = {}
        for i, path in enumerate(self.paths):
            self.index.setdefault(path, i)
        prev = self.dates[latest]
        # Inherit the site's actual labels, including parent labels and manually
        # visited places. Preserve a previously automatic pass if its last point is gone.
        self.base = {p: lab for p, lab in prev['entries']}
        self.previous = self.effective(self.base, {self.paths[i]: n for i, n in prev['counts']})
        current = self.effective(self.base, self.counts)
        for i, lab in enumerate(self.previous):
            if lab < current[i]:
                self.base[self.paths[i]] = lab
        self.initial = self.effective(self.base, self.counts)
        self.ranges = []
        offset = 0
        for ds in manifest['datasets']:
            end = offset + len(ds['paths'])
            self.ranges.append((ds['name'], offset, end))
            offset = end
        self.summary = dict(token=self.token, day=day, previous=latest, added=added,
                            removed=removed, total=self.meta['visible'],
                            outside=self.meta['visible'] - sum(self.counts.values()),
                            previousLevel=bd.compute_levels(self.previous, self.ranges)['world'][0],
                            level=bd.compute_levels(self.initial, self.ranges)['world'][0],
                            regions=[])
        for path, i in self.index.items():
            if self.previous[i] == 5 and self.initial[i] < 5:
                group = 'new'
            elif path in gains or path in losses:
                group = 'changed'
            elif self.initial[i] < 5:
                group = 'unchanged'
            else:
                continue
            self.summary['regions'].append(dict(
                path=path, group=group, before=self.previous[i], label=self.initial[i],
                count=self.counts.get(path, 0), added=gains.get(path, 0), removed=losses.get(path, 0)))
        order = {'new': 0, 'changed': 1, 'unchanged': 2}
        self.summary['regions'].sort(key=lambda r: (order[r['group']], r['path']))

    def effective(self, entries, counts):
        labels = bd.effective_labels([(tuple(p.split()), n) for p, n in entries.items()],
                                     self.paths, self.index)
        for p in counts:
            idx = self.index[p]
            labels[idx] = min(4, labels[idx])
        return labels

    def commit(self, edits):
        with write_lock(self.root):
            if self.before != revision(self.root):
                raise ValueError('预览后数据已更新，请重新预览')
            return self._commit(edits)

    def _commit(self, edits):
        if not isinstance(edits, dict):
            raise ValueError('无效的标签修改')
        entries = self.base.copy()
        for path, lab in edits.items():
            if path not in self.index or type(lab) is not int or not 0 <= lab < 5:
                raise ValueError('无效的行政区或标签')
            if lab > self.initial[self.index[path]]:
                raise ValueError('新一期不能降低已有的标签')
            entries[path] = lab
        labels = self.effective(entries, self.counts)
        if any(new > old for new, old in zip(labels, self.previous)):
            raise ValueError('新一期不能丢失已到访的行政区或降低标签')
        levels = bd.compute_levels(labels, self.ranges)
        names = {key: sorted(p for p, idx in entries.items() if idx == i)
                 for i, key in enumerate(bd.LABEL_ORDER)}
        day, root = self.day, self.root
        data = root / 'web/data'
        csv_data = csv_bytes(self.paths, labels, self.counts, True)
        dates = self.dates.copy()
        dates[day] = dict(entries=[[p, i] for i, key in enumerate(bd.LABEL_ORDER) for p in names[key]],
                          orphans=self.dates[self.summary['previous']]['orphans'],
                          counts=sorted([self.index[p], n] for p, n in self.counts.items()),
                          countUnit=1, levels=levels)
        total_path = root / 'total_level.json'
        totals = read(total_path) if total_path.exists() else []
        totals = [row for row in totals if int(row['date']) != int(day)]
        totals.append(dict(date=int(day), world=levels['world'],
                           groups={k: v for k, v in levels['groups'].items() if v[0]}))
        manifest = self.manifest.copy()
        manifest.update(dates=self.meta['dates'], levels={d: v['levels'] for d, v in dates.items()},
                        generated=datetime.datetime.now().isoformat(timespec='seconds'), points=self.meta)
        files = {self.labels: encode(names, 4), self.history: csv_data, root / (CSV + '.csv'): csv_data,
                 total_path: encode(totals, 4), data / 'dates.json': encode(dates)}
        # Keep an authoritative copy outside web/data so rebuilding boundaries
        # never replaces a live timeline with the obsolete backfill cache.
        for name, content in zip(TRACK_FILES, (self.points, self.mask, encode(self.meta))):
            files[root / '.timeline' / name] = content
            files[data / name] = content
        # Render from the pending snapshot, so images and data roll back together.
        from readme_images import render
        files.update(render(root, manifest, dates, self.mask))
        files[data / 'manifest.json'] = encode(manifest)
        publish(root, files)
        return dict(day=day, level=levels['world'][0], total=self.summary['total'])
