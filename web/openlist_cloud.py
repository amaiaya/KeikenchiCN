"""Read-only OpenList access for the studio and the land-sea timeline."""
from __future__ import annotations

from contextlib import contextmanager
import datetime as dt
import json
import re
import urllib.request
from http.client import HTTPException
from urllib.parse import unquote, urlsplit

from tracks import MAX_UPLOAD

BASE = 'http://127.0.0.1:5244'
ROOT = '/land-sea.fwdb/Snapshots'
STAMP = re.compile(r'(20[0-9]{6}T[0-9]{6}(?:[+-][0-9]{4}|Z))\.fwss$', re.I)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# Local requests must not pass through a system proxy or follow external links.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


@contextmanager
def stream(req):
    try:
        with OPENER.open(req, timeout=45) as response:
            yield response
    except (OSError, HTTPException) as exc:
        raise ValueError('无法读取本机 OpenList，请检查 127.0.0.1:5244 和坚果云连接。') from exc


def fetch(req, limit):
    with stream(req) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('OpenList 返回的数据过大。')
    return data


def api(method, path):
    params = {'path': path, 'password': ''}
    if method == 'list':
        # OpenList guest accounts cannot force a storage cache refresh.
        params.update(page=1, per_page=0, refresh=False)
    request = urllib.request.Request(BASE + '/api/fs/' + method,
                                     data=json.dumps(params).encode(),
                                     headers={'Content-Type': 'application/json'})
    try:
        result = json.loads(fetch(request, 8 * 1024 * 1024))
    except (json.JSONDecodeError, UnicodeError) as exc:
        raise ValueError('OpenList 返回的目录信息无效。') from exc
    if not isinstance(result, dict) or result.get('code') != 200 or not isinstance(result.get('data'), dict):
        raise ValueError('OpenList 无法访问所选内容，请检查访客目录和读取权限。')
    return result['data']


def valid_name(name):
    return (isinstance(name, str) and name not in ('', '.', '..')
            and not re.search(r'[/\\\x00-\x1f]|%[0-9a-fA-F]{2}', name))


def entries(path, directories=None):
    result = api('list', path)
    rows = result.get('content') or []
    if (result.get('total') or 0) > len(rows):
        raise ValueError('OpenList 目录返回不完整，请检查分页设置。')
    for row in rows:
        name = row.get('name', '')
        if valid_name(name) and (directories is None or row.get('is_dir') is directories):
            yield row


def timestamp(name):
    match = STAMP.search(name)
    if match:
        try:
            return dt.datetime.strptime(match[1].upper(), '%Y%m%dT%H%M%S%z')
        except ValueError:
            pass
    return None


def listing(year=None, month=None):
    years = sorted((item['name'] for item in entries(ROOT, True)
                    if re.fullmatch(r'20[0-9]{2}', item['name'])), reverse=True)
    if not years:
        raise ValueError('land-sea 中没有快照年份目录。')
    year = years[0] if year is None else year
    if year not in years:
        raise ValueError('年份目录已变化，请重新读取。')
    months = sorted((item['name'] for item in entries(f'{ROOT}/{year}', True)
                     if re.fullmatch(r'(?:0?[1-9]|1[0-2])(?: [A-Za-z]{3})?', item['name'])),
                    key=lambda s: int(s.split()[0]), reverse=True)
    if month is None and months:
        month = months[0]
    if month is not None and month not in months:
        raise ValueError('月份目录已变化，请重新读取。')
    files = []
    skipped = 0
    if month:
        for row in entries(f'{ROOT}/{year}/{month}', False):
            name = row['name']
            if not name.lower().endswith('.fwss'):
                continue
            stamp = timestamp(name)
            if not stamp:
                skipped += 1
                continue
            files.append(dict(name=name, day=stamp.strftime('%Y%m%d'),
                              time=int(stamp.timestamp()), size=row.get('size', 0)))
    files.sort(key=lambda f: (f['time'], f['name']), reverse=True)
    return dict(years=years, months=months, year=year, month=month, files=files, skipped=skipped)


def download(selection):
    # Resolve the selected item again. Never accept a browser-supplied URL or path.
    year, month, name = (selection.get(key) for key in ('year', 'month', 'name'))
    if not all(isinstance(v, str) and v for v in (year, month, name)):
        raise ValueError('请选择坚果云中的快照。')
    files = listing(year, month)['files']
    item = next((f for f in files if f['name'] == name), None)
    if not item or selection.get('size') != item['size']:
        raise ValueError('所选快照已变化，请重新读取。')
    if not 0 < item['size'] <= MAX_UPLOAD:
        raise ValueError('文件为空或超过 128 MiB。')
    path = f'{ROOT}/{year}/{month}/{name}'
    blob = fetch(file_url(path, item['size']), MAX_UPLOAD)
    if len(blob) != item['size']:
        raise ValueError('坚果云快照下载不完整，请重新读取。')
    return blob, item['day']


def file_url(path, size):
    info = api('get', path)
    url = info.get('raw_url') or ''
    parsed = urlsplit(url)
    if (not url.startswith(BASE + '/p/') or not unquote(parsed.path).endswith(path)
            or info.get('is_dir') or info.get('size') != size):
        raise ValueError('请确认 OpenList 通过本机代理提供所选文件。')
    return url


def studio_path(parts):
    if not isinstance(parts, list) or not all(valid_name(name) for name in parts):
        raise ValueError('坚果云目录无效。')
    return '/' + '/'.join(parts)


STUDIO_TYPES = ('.fwss', '.kml', '.kwmap')


def browse(parts):
    rows = []
    for row in entries(studio_path(parts)):
        name = row['name']
        if row['is_dir'] or name.lower().endswith(STUDIO_TYPES):
            stamp = timestamp(name)
            rows.append(dict(name=name, folder=row['is_dir'], size=row.get('size', 0),
                             time=int(stamp.timestamp()) if stamp else 0))
    return rows


def studio_file(parts, size):
    path = studio_path(parts)
    if not path.lower().endswith(STUDIO_TYPES) or type(size) is not int or size <= 0:
        raise ValueError('请选择非空的 FWSS、KML 或工作区镜像。')
    return stream(file_url(path, size))
