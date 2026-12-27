#!/usr/bin/env python3
"""本地服务：静态文件、标签保存与 FWSS 导入接口。

用法::

    python web/serve.py                # 默认 http://127.0.0.1:8765
    python web/serve.py --port 9000
    python web/serve.py --open         # 顺便用默认浏览器打开

保存接口 ``POST /api/save`` 会把页面上的标签修改写回 ``add_labels/*.json``，
并在需要时重算 ``total_level.json``（原文件备份为 ``total_level.json.bak``）。
"""
from __future__ import annotations

import argparse
import csv
from functools import lru_cache
from http.client import HTTPException
import json
import shutil
import secrets
import threading
import time
import webbrowser
from datetime import date as date_cls
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.request
from urllib.parse import parse_qs, urlparse

WEB = Path(__file__).resolve().parent
PROJECT = WEB.parent
LABEL_DIR = PROJECT / "add_labels"
HISTORY_DIR = PROJECT / "history"
TOTAL_LEVEL = PROJECT / "total_level.json"
DATA_DIR = WEB / "data"
OVERLAY_DIR = DATA_DIR / "overlay"
# anitabi 圣地巡礼点位：主域的全量文件（官方 API 目前被 Cloudflare 拦，主域这份可用）
ANITABI_URL = "https://www.anitabi.cn/d/g.json?d=0"
OVERLAY_TTL = 6 * 3600      # 缓存六小时，过期后自动重抓

LABEL_ORDER = ["lived", "stayed", "visited", "alighted", "passed"]
LABEL_CN = ["住居", "宿泊", "訪問", "接地", "通過"]
CSV_NAME = "经过县区名_base-WGS_path-WGS.csv"
HISTORY_CSV = "history/经过县区名_base-WGS_path-WGS_{day}.csv"
WEIGHTS = [5, 4, 3, 2, 1]
SAVE_LOCK = threading.Lock()
PREVIEW_LOCK = threading.Lock()
PREVIEW = None
PREVIEW_UNTIL = 0
OPENLIST_LIST = '/api/snapshots/openlist'
OPENLIST_PREVIEW = '/api/snapshots/openlist-preview'


def local_openlist_request(handler):
    # Only expose the guest library to a browser on the machine running this service.
    host = handler.headers.get('Host', '').lower()
    port = handler.server.server_port
    allowed = {name + (f':{port}' if port != 80 else '') for name in ('localhost', '127.0.0.1', '[::1]')}
    if (handler.client_address[0] not in ('127.0.0.1', '::1') or host not in allowed
            or handler.headers.get('Origin', '').lower() != 'http://' + host
            or any(key in handler.headers for key in ('Forwarded', 'X-Forwarded-For', 'X-Forwarded-Host'))):
        raise ValueError('坚果云读取仅限本机，请通过 127.0.0.1 或 localhost 打开主站。')


def snapshot_request(handler, parsed):
    global PREVIEW, PREVIEW_UNTIL
    from snapshots import Preview
    from tracks import MAX_UPLOAD
    origin = handler.headers.get('Origin')
    if (handler.headers.get('X-Keikenchi') != 'snapshot' or
            (origin and urlparse(origin).netloc != handler.headers.get('Host'))):
        raise ValueError('请从主站打开快照导入')
    preview = parsed.path == '/api/snapshots/preview'
    size = int(handler.headers.get('Content-Length', 0))
    if not 0 < size <= (MAX_UPLOAD if preview else 2**20):
        raise ValueError('文件为空或超过大小限制（FWSS 最大 128 MiB）')
    cloud = parsed.path in (OPENLIST_LIST, OPENLIST_PREVIEW)
    if cloud:
        local_openlist_request(handler)
        import openlist_cloud
        selection = json.loads(handler.rfile.read(size))
        if not isinstance(selection, dict):
            raise ValueError('请选择坚果云快照')
        if parsed.path == OPENLIST_LIST:
            return openlist_cloud.listing(selection.get('year'), selection.get('month'))
    if not PREVIEW_LOCK.acquire(blocking=False):
        raise ValueError('已有快照正在处理，请稍后重试')
    try:
        if cloud:
            body, day = openlist_cloud.download(selection)
        else:
            body = handler.rfile.read(size)
            if len(body) != size:
                raise ValueError('上传未完成')
            day = parse_qs(parsed.query).get('date', [''])[0]
        if preview or cloud:
            candidate = Preview(body, day)
            PREVIEW = candidate
            PREVIEW_UNTIL = time.monotonic() + 1800
            return candidate.summary
        payload = json.loads(body)
        if (PREVIEW is None or time.monotonic() > PREVIEW_UNTIL or
                not secrets.compare_digest(PREVIEW.token, str(payload.get('token', '')))):
            raise ValueError('快照预览已过期或已被替换，请重新预览')
        with SAVE_LOCK:
            response = PREVIEW.commit(payload.get('edits', {}))
            PREVIEW = None
            return response
    finally:
        PREVIEW_LOCK.release()


# ---------------------------------------------------------------------------
def refresh_web_dates():
    """保存之后重建网页读的数据：dates.json 与 manifest.levels。

    页面读的是 web/data/dates.json（离线构建出来的），不重建的话刷新也看不到改动。
    这里直接复用 build_data 的解析逻辑，几秒钟就能跑完。
    """
    import sys
    if str(WEB) not in sys.path:
        sys.path.insert(0, str(WEB))
    import build_data as bd

    manifest = load_manifest()
    datasets = [{"name": ds["name"], "paths": ds["paths"]} for ds in manifest.get("datasets") or []]
    all_paths = [p for ds in datasets for p in ds["paths"]]
    dates = bd.build_dates(datasets, all_paths)
    (DATA_DIR / "dates.json").write_text(
        json.dumps(dates, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    manifest["dates"] = sorted(dates)
    manifest["levels"] = {d: info["levels"] for d, info in dates.items()}
    (DATA_DIR / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    return dates


def load_manifest():
    return json.loads((DATA_DIR / "manifest.json").read_text(encoding="utf-8"))


def load_dates():
    return json.loads((DATA_DIR / "dates.json").read_text(encoding="utf-8"))


def all_paths(manifest):
    out = []
    for ds in manifest["datasets"]:
        out.extend(ds["paths"])
    return out


def label_file(day: str) -> Path:
    return LABEL_DIR / f"add_label_list_fullname_{day}.json"


def read_label_json(day: str):
    path = label_file(day)
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def write_label_json(day: str, data: dict) -> Path:
    path = label_file(day)
    if path.exists():
        shutil.copy2(path, path.with_suffix(".json.bak"))
    ordered = {key: sorted(data.get(key, [])) for key in LABEL_ORDER}
    path.write_text(json.dumps(ordered, ensure_ascii=False, indent=4), encoding="utf-8")
    return path


def normalize(path: str) -> str:
    return " ".join(sorted(path.split()))


def apply_changes(data: dict, changes: list[dict]) -> dict:
    """把修改应用到一份 fullname 标签 JSON 上。"""
    result = {key: list(data.get(key, [])) for key in LABEL_ORDER}
    for change in changes:
        target = change.get("path")
        label = change.get("label")
        if not target:
            continue
        key_target = normalize(target)
        for key in LABEL_ORDER:
            result[key] = [x for x in result[key] if normalize(x) != key_target]
        if label is not None and 0 <= int(label) < len(LABEL_ORDER):
            result[LABEL_ORDER[int(label)]].append(target)
    return result


def effective_labels(entries, paths):
    buckets = {}
    for tokens, idx in entries:
        buckets.setdefault(tokens[-1], []).append((tokens, idx))
    for lst in buckets.values():
        lst.sort(key=lambda item: item[1])
    out = [5] * len(paths)
    for i, path in enumerate(paths):
        toks = tuple(path.split())
        tokset = set(toks)
        best = 5
        for t in toks:
            for etokens, idx in buckets.get(t, ()):
                if idx >= best:
                    continue
                if all(x in tokset for x in etokens):
                    best = idx
                    if best == 0:
                        break
            if best == 0:
                break
        out[i] = best
    return out


def csv_counts(day):
    """读取该期 CSV 的区域点数（用于判定「有轨迹点却没有显式标签 → 通過」）。"""
    path = PROJECT / HISTORY_CSV.format(day=day)
    if not path.exists():
        return {}
    with path.open(encoding="utf-8", newline="") as fh:
        return {row["name"]: int(float(row.get("count") or 0)) for row in csv.DictReader(fh)}


def labels_for_day(day, manifest):
    """按标签文件 + 点数算出全量有效标签，返回 (paths, labels, counts)。"""
    paths = all_paths(manifest)
    data = read_label_json(day) or {}
    entries = []
    for key in LABEL_ORDER:
        for name in data.get(key, []):
            tokens = tuple(name.split())
            if tokens:
                entries.append((tokens, LABEL_ORDER.index(key)))
    labels = effective_labels(entries, paths)
    counts = csv_counts(day)
    for i, path in enumerate(paths):
        if labels[i] == 5 and counts.get(path, 0) > 0:
            labels[i] = 4
    return paths, labels, counts


def write_csv(day, paths, labels, counts, root=False):
    """把某期的标签写回 经过县区名 CSV；标签为未踏且没点数的区域不写。"""
    target = PROJECT / (CSV_NAME if root else HISTORY_CSV.format(day=day))
    if not target.exists():
        return None
    from snapshots import csv_bytes
    history = PROJECT / HISTORY_CSV.format(day=day)
    with history.open(encoding='utf-8') as fh:
        exact = 'unit' in next(csv.reader(fh))
    shutil.copy2(target, target.with_suffix(target.suffix + ".bak"))
    target.write_bytes(csv_bytes(paths, labels, counts, exact))
    return target


def recompute_levels(day: str, manifest, dates):
    """按某个日期的标签文件 + 轨迹点记录重算等级（按地区分别统计）。"""
    paths, labels, _counts = labels_for_day(day, manifest)

    def pack(counts):
        return [sum(WEIGHTS[i] * counts[i] for i in range(5))] + counts

    groups = {}
    total = [0] * 6
    offset = 0
    for ds in manifest["datasets"]:
        n = len(ds["paths"])
        counts = [0] * 6
        for lab in labels[offset:offset + n]:
            counts[lab] += 1
        groups[ds["name"]] = pack(counts)
        for i in range(6):
            total[i] += counts[i]
        offset += n
    return {"world": pack(total), "groups": groups}


def update_total_level(days):
    if not TOTAL_LEVEL.exists():
        return None
    data = json.loads(TOTAL_LEVEL.read_text(encoding="utf-8"))
    by_date = {int(item["date"]): item for item in data}
    changed = False
    for day, levels in days.items():
        if levels is None:
            continue
        groups = {k: v for k, v in levels.get("groups", {}).items() if v and v[0] > 0}
        by_date[int(day)] = {"date": int(day), "world": levels["world"], "groups": groups}
        changed = True
    if not changed:
        return None
    out = sorted(by_date.values(), key=lambda item: item["date"])
    shutil.copy2(TOTAL_LEVEL, TOTAL_LEVEL.with_suffix(".json.bak"))
    TOTAL_LEVEL.write_text(json.dumps(out, ensure_ascii=False, indent=4), encoding="utf-8")
    return TOTAL_LEVEL


# ---------------------------------------------------------------------------
# 同一份文件只允许一个下载者；不同分组可以并行。
_OVERLAY_LOCKS = [threading.Lock() for _ in range(16)]
_CATALOG_LOCK = threading.Lock()


def fetch_anitabi(force: bool = False) -> bytes:
    with _CATALOG_LOCK:
        return _fetch_anitabi(force)


def _fetch_anitabi(force: bool) -> bytes:
    """抓 anitabi 的全量点位文件，落盘缓存；主域不稳定时先用缓存顶着。"""
    OVERLAY_DIR.mkdir(parents=True, exist_ok=True)
    cache = OVERLAY_DIR / "anitabi.json"
    if not force and cache.exists() and (time.time() - cache.stat().st_mtime) < OVERLAY_TTL:
        return cache.read_bytes()
    req = urllib.request.Request(ANITABI_URL, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": "https://www.anitabi.cn/",
    })
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            raw = r.read()
        if not isinstance(json.loads(raw), list):
            raise ValueError("返回内容不是 JSON 数组")
        tmp = cache.with_suffix(".tmp")
        tmp.write_bytes(raw)
        tmp.replace(cache)
        return raw
    except Exception:
        if cache.exists():          # 抓不到就用旧的
            return cache.read_bytes()
        raise


ANITABI_GROUP_URL = "https://www.anitabi.cn/d/g{g}.json?d=0"
ANITABI_GROUP_SIZE = 250      # 主域按 250 部作品一组切分


@lru_cache(maxsize=1)
def _work_groups(raw: bytes) -> dict:
    bulk = json.loads(raw)
    works = bulk[0] if bulk and bulk[0] and isinstance(bulk[0][0], list) else bulk
    return {w[0]: i // ANITABI_GROUP_SIZE for i, w in enumerate(works) if w}


@lru_cache(maxsize=3)
def _group_index(path: Path, modified: int) -> dict:
    # 文件被原子替换后 mtime 改变，旧索引自动失效。
    return {w[0]: w for w in json.loads(path.read_bytes()) if w}


def fetch_anitabi_group(group: int) -> dict:
    with _OVERLAY_LOCKS[group % len(_OVERLAY_LOCKS)]:
        return _fetch_anitabi_group(group)


def _fetch_anitabi_group(group: int) -> dict:
    """抓某一份分组文件（含点位名称、集数、截图路径），带磁盘缓存。"""
    OVERLAY_DIR.mkdir(parents=True, exist_ok=True)
    cache = OVERLAY_DIR / f"anitabi_g{int(group)}.json"
    if cache.exists() and (time.time() - cache.stat().st_mtime) < OVERLAY_TTL:
        return _group_index(cache, cache.stat().st_mtime_ns)
    url = ANITABI_GROUP_URL.format(g=int(group))
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": "https://www.anitabi.cn/",
    })
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            raw = r.read()
        data = json.loads(raw)
        if not isinstance(data, list) or not data:
            raise ValueError("分组文件为空或格式异常")
        tmp = cache.with_suffix(".tmp")
        tmp.write_bytes(raw)
        tmp.replace(cache)
        return _group_index(cache, cache.stat().st_mtime_ns)
    except Exception:
        if cache.exists():
            return _group_index(cache, cache.stat().st_mtime_ns)
        raise


def anitabi_work_detail(work_id: int) -> dict:
    """按作品 id 取点位详情；分组是按 250 部一段切的，所以先定位组号。"""
    groups = _work_groups(fetch_anitabi())
    if work_id not in groups:
        raise KeyError(f"找不到作品 {work_id}")
    group = groups[work_id]
    work = fetch_anitabi_group(group).get(work_id)
    # 总表和分组可能在不同时间更新。只查相邻组，避免一次点击下载全部作品。
    if work is None:
        for nearby in (group - 1, group + 1):
            if not 0 <= nearby <= max(groups.values()):
                continue
            try:
                work = fetch_anitabi_group(nearby).get(work_id)
            except (OSError, ValueError):
                continue
            if work is not None:
                break
    if work is None:
        raise KeyError(f"分组 {group} 里没有作品 {work_id}")
    points = {}
    for pt in work[2] or []:
        if not isinstance(pt, list) or not pt:
            continue
        pid = pt[0]
        img = pt[6] if len(pt) > 6 and isinstance(pt[6], str) else ""
        if img.startswith("/images/"):
            img = "https://image-anitabi.magiconch.com/" + img[len("/images/"):]
        points[pid] = {
            "name": pt[1] if len(pt) > 1 else "",
            "cn": pt[2] if len(pt) > 2 else "",
            "ep": pt[8] if len(pt) > 8 else 0,
            "s": pt[9] if len(pt) > 9 else 0,
            "note": pt[10] if len(pt) > 10 and isinstance(pt[10], str) else "",
            "img": img,
        }
    # 分组文件里只有点位信息，作品名/主色/封面在总表里，前端已经有了
    return {"id": work_id, "points": points}


# ---------------------------------------------------------------------------
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB), **kwargs)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/overlay/anitabi/work/"):
            try:
                wid = int(parsed.path.rsplit("/", 1)[-1])
                body = json.dumps(anitabi_work_detail(wid), ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:      # noqa: BLE001
                body = json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8")
                self.send_response(404)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            return
        if parsed.path == "/api/overlay/anitabi":
            try:
                body = fetch_anitabi(force="force=1" in (parsed.query or ""))
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:      # noqa: BLE001
                body = json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            return
        super().do_GET()

    def studio_openlist(self, route):
        local_openlist_request(self)
        if self.headers.get('X-Keikenchi') != 'openlist':
            raise ValueError('请从本机轨迹工作区读取坚果云。')
        size = int(self.headers.get('Content-Length', 0))
        if not 0 < size <= 65536:
            raise ValueError('目录参数无效。')
        import openlist_cloud
        payload = json.loads(self.rfile.read(size))
        if not isinstance(payload, dict):
            raise ValueError('目录参数无效。')
        parts = payload.get('parts')
        if route == '/api/studio/openlist/list':
            return openlist_cloud.browse(parts)
        length = payload.get('size')
        with openlist_cloud.studio_file(parts, length) as source:
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(length))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()
            # After response headers, a failed transfer must end as a short file,
            # never with a JSON error appended to the binary content.
            try:
                shutil.copyfileobj(source, self.wfile, 256 * 1024)
            except (OSError, HTTPException):
                self.close_connection = True

    def do_POST(self):
        parsed = urlparse(self.path)
        studio_cloud = parsed.path in ('/api/studio/openlist/list', '/api/studio/openlist/file')
        if not studio_cloud and parsed.path not in ("/api/save", "/api/snapshots/preview", "/api/snapshots/commit",
                               OPENLIST_LIST, OPENLIST_PREVIEW):
            self.send_error(404)
            return
        try:
            if studio_cloud:
                result = self.studio_openlist(parsed.path)
                if result is None:
                    return
            elif parsed.path == "/api/save":
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
                result = self.handle_save(payload)
            else:
                result = snapshot_request(self, parsed)
            body = json.dumps(result, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as exc:  # noqa: BLE001
            body = json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8")
            self.send_response(400 if isinstance(exc, ValueError) else 500)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def handle_save(self, payload):
        from snapshots import write_lock
        with SAVE_LOCK, write_lock(PROJECT):
            changes = payload.get("changes") or []
            target = payload.get("target") or "current"
            current = str(payload.get("currentDate") or "")
            # 等级必须跟标签保持一致，不再提供「不重算」的选项
            sync = True
            manifest = load_manifest()
            dates = load_dates()

            if target == "current":
                days = [current]
                base = current
            elif target == "current_and_earlier":
                all_dates = sorted(str(d) for d in manifest.get("dates") or [])
                days = [d for d in all_dates if d <= current] or [current]
                base = current
            elif target == "current_and_later":
                all_dates = sorted(str(d) for d in manifest.get("dates") or [])
                days = [d for d in all_dates if d >= current] or [current]
                base = current
            elif target == "dates":
                days = [str(d) for d in payload.get("dates") or []]
                base = current
            elif target == "all":
                days = sorted(
                    p.stem.split("_")[-1]
                    for p in LABEL_DIR.glob("add_label_list_fullname_*.json")
                )
                base = current
            elif target == "new":
                days = [date_cls.today().strftime("%Y%m%d")]
                base = current
            else:
                raise ValueError(f"未知的保存目标: {target}")
            if not days:
                raise ValueError("没有指定要保存的日期")

            if current not in manifest["dates"] or (target == "dates" and not set(days) <= set(manifest["dates"])):
                raise ValueError('请选择已有的时间节点')
            if target == "new" and label_file(days[0]).exists():
                raise ValueError("今天已有标签文件，请选择已有日期保存")
            written = []
            for day in days:
                data = read_label_json(day)
                if data is None:
                    # 新文件：以当前日期的内容为底
                    data = read_label_json(base) or {key: [] for key in LABEL_ORDER}
                updated = apply_changes(data, changes)
                written.append(write_label_json(day, updated).name)

            if target == "new":
                return {"ok": True, "files": written, "csv": [], "levels": {}}
            # 根目录那份 CSV 永远代表最新一期，只有写到最新一期时才刷新它
            all_dates = sorted(str(d) for d in manifest.get("dates") or [])
            latest = all_dates[-1] if all_dates else current

            written_csv = []
            for day in days:
                paths, labels, counts = labels_for_day(day, manifest)
                target = write_csv(day, paths, labels, counts)
                if target:
                    written_csv.append(target.name)
                # 最新一期同时刷新根目录那份
                if day == latest:
                    root_target = write_csv(day, paths, labels, counts, root=True)
                    if root_target:
                        written_csv.append(root_target.name)

            # 保存完立刻刷新网页数据，否则刷新页面还是旧的
            refresh_web_dates()

            written_levels = {}
            if sync and TOTAL_LEVEL.exists():
                for day in days:
                    levels = recompute_levels(day, manifest, dates)
                    if levels:
                        written_levels[day] = levels
                update_total_level(written_levels)

            warning = None
            try:
                from readme_images import refresh
                refresh(PROJECT, include_map=latest in days)
            except Exception as exc:
                # The label files have already been saved. Do not suggest resubmitting.
                warning = f"标签已保存，README 图片刷新失败（{exc}）"

            return {
                "ok": True,
                "warning": warning,
                "files": written,
                "csv": written_csv,
                "levels": {d: v["world"][0] for d, v in written_levels.items()},
                "time": time.strftime("%H:%M:%S"),
            }


def main():
    parser = argparse.ArgumentParser(description="启动交互地图本地服务")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--open", action="store_true", help="启动后打开浏览器")
    args = parser.parse_args()

    if not (DATA_DIR / "manifest.json").exists():
        print("还没有生成数据，请先运行：python web/build_data.py")

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    url = f"http://{args.host}:{args.port}/"
    print(f"交互地图已启动：{url}  (Ctrl+C 退出)")
    if args.open:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
