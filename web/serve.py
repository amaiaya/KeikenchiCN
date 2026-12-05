#!/usr/bin/env python3
"""本地服务：静态文件 + 标签保存接口。

用法::

    python web/serve.py                # 默认 http://127.0.0.1:8765
    python web/serve.py --port 9000
    python web/serve.py --open         # 顺便用默认浏览器打开

保存接口 ``POST /api/save`` 会把页面上的标签修改写回 ``add_labels/*.json``，
并在需要时重算 ``total_level.json``（原文件备份为 ``total_level.json.bak``）。
"""
from __future__ import annotations

import argparse
import json
import shutil
import threading
import time
import webbrowser
from datetime import date as date_cls
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

WEB = Path(__file__).resolve().parent
PROJECT = WEB.parent
LABEL_DIR = PROJECT / "add_labels"
HISTORY_DIR = PROJECT / "history"
TOTAL_LEVEL = PROJECT / "total_level.json"
DATA_DIR = WEB / "data"

LABEL_ORDER = ["lived", "stayed", "visited", "alighted", "passed"]
WEIGHTS = [5, 4, 3, 2, 1]
SAVE_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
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


def recompute_levels(day: str, manifest, dates):
    """按某个日期的标签文件 + 轨迹点记录重算等级。"""
    paths = all_paths(manifest)
    data = read_label_json(day)
    if data is None:
        return None
    entries = []
    for key in LABEL_ORDER:
        for name in data.get(key, []):
            tokens = tuple(name.split())
            if tokens:
                entries.append((tokens, LABEL_ORDER.index(key)))
    labels = effective_labels(entries, paths)

    has_point = set()
    for idx, _n in (dates.get(day, {}).get("counts") or []):
        has_point.add(idx)
    for i in range(len(paths)):
        if labels[i] == 5 and i in has_point:
            labels[i] = 4

    counts = [0] * 6
    jcounts = [0] * 6
    for i, path in enumerate(paths):
        lab = labels[i]
        counts[lab] += 1
        if path.startswith("日本 "):
            jcounts[lab] += 1
    world = [sum(WEIGHTS[i] * counts[i] for i in range(5))] + counts
    japan = [sum(WEIGHTS[i] * jcounts[i] for i in range(5))] + jcounts
    china = [a - b for a, b in zip(world, japan)]
    return {"world": world, "china": china, "japan": japan}


def update_total_level(days):
    if not TOTAL_LEVEL.exists():
        return None
    data = json.loads(TOTAL_LEVEL.read_text(encoding="utf-8"))
    by_date = {int(item["date"]): item for item in data}
    changed = False
    for day, levels in days.items():
        if levels is None:
            continue
        by_date[int(day)] = {"date": int(day), **levels}
        changed = True
    if not changed:
        return None
    out = sorted(by_date.values(), key=lambda item: item["date"])
    shutil.copy2(TOTAL_LEVEL, TOTAL_LEVEL.with_suffix(".json.bak"))
    TOTAL_LEVEL.write_text(json.dumps(out, ensure_ascii=False, indent=4), encoding="utf-8")
    return TOTAL_LEVEL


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

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/save":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            result = self.handle_save(payload)
            body = json.dumps(result, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as exc:  # noqa: BLE001
            body = json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def handle_save(self, payload):
        with SAVE_LOCK:
            changes = payload.get("changes") or []
            target = payload.get("target") or "current"
            current = str(payload.get("currentDate") or "")
            sync = bool(payload.get("syncLevels", True))
            manifest = load_manifest()
            dates = load_dates()

            if target == "current":
                days = [current]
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

            written = []
            for day in days:
                data = read_label_json(day)
                if data is None:
                    # 新文件：以当前日期的内容为底
                    data = read_label_json(base) or {key: [] for key in LABEL_ORDER}
                updated = apply_changes(data, changes)
                written.append(write_label_json(day, updated).name)

            written_levels = {}
            if sync and TOTAL_LEVEL.exists():
                for day in days:
                    levels = recompute_levels(day, manifest, dates)
                    if levels:
                        written_levels[day] = levels
                update_total_level(written_levels)

            return {
                "ok": True,
                "files": written,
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
