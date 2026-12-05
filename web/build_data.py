#!/usr/bin/env python3
"""把工程里的边界 CSV、FWSS 轨迹点和标签记录打包成网页可以直接使用的紧凑二进制。

生成物全部写入 ``web/data/``：

* ``manifest.json``   数据集 / 行政区树 / 各层级等信息
* ``geo/<id>.bin.gz`` 每个数据集的行政边界（经纬度量化为 1e-7 度，delta + varint）
* ``points.bin.gz``   最新快照的轨迹点（按纬度排序后 delta 编码）
* ``dates.json``      每个历史日期的区域标签与轨迹点数量
* ``levels.json``     世界等级历史（会同步回写 total_level.json）

用法::

    conda activate geo
    python web/build_data.py                # 只构建核心 5 个数据集
    python web/build_data.py --all          # 连同朝鲜半岛 / 越南 / 中亚一起构建
    python web/build_data.py --date 20261116
"""
from __future__ import annotations

import argparse
import csv
import glob
import gzip
import json
import os
import re
import struct
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

csv.field_size_limit(sys.maxsize)

PROJECT = Path(__file__).resolve().parent.parent
WEB = Path(__file__).resolve().parent
DATA = WEB / "data"

SCALE = 1e7  # 1e-7 度 ≈ 1.1 cm，远细于任何可显示的精度
LABEL_ORDER = ["lived", "stayed", "visited", "alighted", "passed"]
LABEL_CN = {"lived": "住居", "stayed": "宿泊", "visited": "訪問", "alighted": "接地", "passed": "通過"}
LABEL_CN_REV = {v: k for k, v in LABEL_CN.items()}
LEVEL_WEIGHTS = [5, 4, 3, 2, 1]

# ---------------------------------------------------------------------------
# 数据集登记表
# ---------------------------------------------------------------------------
CORE = [
    dict(id="mainland", name="中国大陆", group="中国",
         file="border_data/mainland/china_mainland_boundaries_wgs.csv",
         level_names={1: "省级", 2: "地级市", 3: "区/县（各自）"}),
    dict(id="hongkong", name="香港", group="中国",
         file="border_data/hong_kong/hk_boundaries_wgs.csv",
         level_names={1: "特别行政区", 2: "区议会分区"}),
    dict(id="macau", name="澳门", group="中国",
         file="border_data/macau/mc_boundaries_wgs.csv",
         level_names={1: "特别行政区", 2: "堂区"}),
    dict(id="taiwan", name="台湾", group="中国",
         file="border_data/taiwan/taiwan_town_boundaries_wgs.csv",
         level_names={1: "地区", 2: "省", 3: "县市"}),
    dict(id="japan", name="日本", group="日本",
         file="border_data/japan/japan_boundaries_wgs.csv",
         level_names={1: "全国", 2: "都道府县", 3: "市区町村", 4: "市辖区", 5: "末级（各自）"}),
]

EXTRA = [
    dict(id="southkorea", name="韩国", group="朝鲜半岛",
         file="border_data/south_korea/sk_boundaries_wgs.csv",
         level_names={1: "国家", 2: "市郡区"}),
    dict(id="northkorea", name="朝鲜", group="朝鲜半岛",
         file="border_data/north_korea/nk_boundaries_wgs.csv",
         level_names={1: "国家", 2: "道", 3: "市郡", 4: "市郡"}),
    dict(id="vietnam", name="越南", group="东南亚",
         file="border_data/vietnam/vn_2_boundaries_wgs.csv",
         level_names={1: "国家", 2: "省", 3: "县郡"}),
    dict(id="kazakhstan", name="哈萨克斯坦", group="中亚",
         file="border_data/kazakhstan/kz_boundaries_wgs.csv",
         level_names={1: "全国", 2: "州", 3: "区", 4: "区", 5: "区"}),
    dict(id="uzbekistan", name="乌兹别克斯坦", group="中亚",
         file="border_data/OSM/Uzbekistan_boundaries_wgs.csv",
         level_names={1: "国家", 2: "州", 3: "区"}),
    dict(id="tajikistan", name="塔吉克斯坦", group="中亚",
         file="border_data/OSM/Tajikistan_boundaries_wgs.csv",
         level_names={1: "国家", 2: "州", 3: "区"}),
    dict(id="mongolia", name="蒙古", group="中亚",
         file="border_data/GeoBoundaries/MNG/MNG_ADM2_boundaries_wgs.csv",
         level_names={1: "国家", 2: "省"}),
    dict(id="kyrgyzstan", name="吉尔吉斯斯坦", group="中亚",
         file="border_data/GeoBoundaries/KGZ/KGZ_ADM2_boundaries_wgs.csv",
         level_names={1: "国家", 2: "州"}),
    dict(id="turkmenistan", name="土库曼斯坦", group="中亚",
         file="border_data/GeoBoundaries/TKM/TKM_ADM2_boundaries_wgs.csv",
         level_names={1: "国家", 2: "州"}),
    dict(id="russia", name="俄罗斯", group="其他",
         file="border_data/GeoBoundaries/RUS/RUS_ADM1_boundaries_wgs.csv",
         level_names={1: "国家", 2: "联邦主体"}),
]


# ---------------------------------------------------------------------------
# 基础编码工具
# ---------------------------------------------------------------------------
def write_varint(buf: bytearray, value: int) -> None:
    while value >= 0x80:
        buf.append((value & 0x7F) | 0x80)
        value >>= 7
    buf.append(value)


def zigzag(value: int) -> int:
    return (value << 1) if value >= 0 else ((-value << 1) - 1)


def parse_rings(polygon: str) -> list[list[tuple[int, int]]]:
    """把 '' 分隔的 polygon 字段解析成若干条闭合环（整数坐标）。"""
    rings: list[list[tuple[int, int]]] = []
    if not polygon:
        return rings
    for block in polygon.split(";"):
        block = block.strip()
        if not block:
            continue
        pts: list[tuple[int, int]] = []
        for chunk in block.split(","):
            chunk = chunk.strip()
            if not chunk:
                continue
            try:
                lon_s, lat_s = chunk.split()
                pts.append((int(round(float(lon_s) * SCALE)), int(round(float(lat_s) * SCALE))))
            except ValueError:
                continue
        if len(pts) >= 3:
            rings.append(pts)
    return rings


def read_dataset_rows(path: Path) -> tuple[list[dict], int]:
    """读取一个边界 CSV，返回 deep 最大的那些行（也就是叶子行政区）。"""
    rows: list[dict] = []
    max_deep = -1
    with path.open(encoding="utf-8-sig") as fh:
        for row in csv.DictReader(fh):
            deep_raw = (row.get("deep") or "").strip()
            try:
                deep = int(deep_raw)
            except ValueError:
                deep = -1
            rows.append({"deep": deep, "name": row.get("name") or "", "path": (row.get("ext_path") or "").strip(),
                         "polygon": row.get("polygon") or ""})
            max_deep = max(max_deep, deep)
    leaves = [r for r in rows if r["deep"] == max_deep and r["path"]]
    return leaves, max_deep



def dissolve_rings(children: list[list[list[tuple[int, int]]]]) -> list[list[tuple[int, int]]]:
    """把若干子区域合并成一个轮廓：只出现一次的有向边构成外边界，成对出现的是内部边。

    为了在 500 万点规模下控制内存，顶点先映射成连续整数 id，边用单个整数编码。
    """
    ids: dict[tuple[int, int], int] = {}
    points: list[tuple[int, int]] = []

    def point_id(pt):
        got = ids.get(pt)
        if got is None:
            got = len(points)
            ids[pt] = got
            points.append(pt)
        return got

    edges: dict[int, int] = {}
    for rings in children:
        for ring in rings:
            n = len(ring)
            if n < 3:
                continue
            prev = point_id(ring[-1])
            for pt in ring:
                cur = point_id(pt)
                if cur != prev:
                    key = prev * (1 << 62) + cur
                    edges[key] = edges.get(key, 0) + 1
                prev = cur

    if not edges:
        return []

    # 内部边会成对出现（a→b 与 b→a），把两者都抵消掉
    boundary = []
    for key in edges:
        a, b = divmod(key, 1 << 62)
        if a <= b:
            continue  # 只处理 a > b 一侧，避免重复统计
        rev = b * (1 << 62) + a
        if edges.get(rev, 0) != edges[key]:
            boundary.append(a * (1 << 62) + b)
    for key in edges:
        a, b = divmod(key, 1 << 62)
        if a <= b and edges.get(b * (1 << 62) + a, 0) != edges[key]:
            boundary.append(key)

    if not boundary:
        return []

    succ: dict[int, list[int]] = {}
    for key in boundary:
        a, b = divmod(key, 1 << 62)
        succ.setdefault(a, []).append(b)

    used = set()
    loops = []
    for key in boundary:
        start, first = divmod(key, 1 << 62)
        if key in used:
            continue
        used.add(key)
        loop = [start]
        cur = first
        closed = False
        while True:
            if cur == loop[0]:
                closed = True
                break
            loop.append(cur)
            nxt = None
            for cand in succ.get(cur, ()):
                ck = cur * (1 << 62) + cand
                if ck not in used:
                    nxt = cand
                    break
            if nxt is None:
                break
            used.add(cur * (1 << 62) + nxt)
            cur = nxt
        if closed and len(loop) >= 3:
            loops.append([points[i] for i in loop])
    return loops


def build_level_geometry(leaves: list[dict], depth: int):
    """按层级合并出父级轮廓，返回 [(path, rings)]。"""
    groups = defaultdict(list)
    for entry in leaves:
        tokens = tuple(entry["path"].split())
        groups[tokens[:depth]].append(entry["rings"])
    out = []
    for key in sorted(groups):
        rings = dissolve_rings(groups[key])
        if rings:
            out.append((" ".join(key), rings))
    return out


# ---------------------------------------------------------------------------
# 边界几何打包
# ---------------------------------------------------------------------------
def build_geometry(entries: list[dict]) -> tuple[bytes, dict]:
    """entries: 每行一个行政区（含 rings）。返回二进制内容与统计。"""
    region_ring_start = [0]
    ring_point_start = [0]
    lon_buf = bytearray()
    lat_buf = bytearray()
    n_points = 0
    n_rings = 0
    for entry in entries:
        for ring in entry["rings"]:
            n_rings += 1
            ring_point_start.append(ring_point_start[-1] + len(ring))
            prev_x = prev_y = 0
            for i, (x, y) in enumerate(ring):
                if i == 0:
                    write_varint(lon_buf, zigzag(x))
                    write_varint(lat_buf, zigzag(y))
                else:
                    write_varint(lon_buf, zigzag(x - prev_x))
                    write_varint(lat_buf, zigzag(y - prev_y))
                prev_x, prev_y = x, y
            n_points += len(ring)
        region_ring_start.append(n_rings)

    n_regions = len(entries)
    header = bytearray()
    header += b"KZGL" + bytes([1])
    header += struct.pack("<III", n_regions, n_rings, n_points)
    header += struct.pack(f"<{n_regions + 1}I", *region_ring_start)
    header += struct.pack(f"<{n_rings + 1}I", *ring_point_start)
    raw = bytes(header) + bytes(lon_buf) + bytes(lat_buf)
    return raw, {"regions": n_regions, "rings": n_rings, "points": n_points}


def pack_dataset(spec: dict) -> dict:
    t0 = time.time()
    path = PROJECT / spec["file"]
    if not path.exists():
        print(f"  ! 跳过 {spec['id']}：找不到 {path}")
        return None
    leaves, max_deep = read_dataset_rows(path)
    entries = []
    bbox = [1e9, 1e9, -1e9, -1e9]
    for row in leaves:
        rings = parse_rings(row["polygon"])
        if not rings:
            continue
        for ring in rings:
            for x, y in ring:
                lon, lat = x / SCALE, y / SCALE
                if lon < bbox[0]: bbox[0] = lon
                if lat < bbox[1]: bbox[1] = lat
                if lon > bbox[2]: bbox[2] = lon
                if lat > bbox[3]: bbox[3] = lat
        entries.append({"path": row["path"], "name": row["name"], "rings": rings})

    if not entries:
        print(f"  ! 跳过 {spec['id']}：没有解析到多边形")
        return None

    leaf_depth = max(len(e["path"].split()) for e in entries)
    depths = list(range(1, leaf_depth + 1))

    out_dir = DATA / "geo"
    out_dir.mkdir(parents=True, exist_ok=True)

    def emit(geo_id, nodes):
        raw, stats = build_geometry([{"rings": rings} for _, rings in nodes])
        out_path = out_dir / f"{geo_id}.bin.gz"
        with gzip.open(out_path, "wb", compresslevel=6) as fh:
            fh.write(raw)
        return out_path, stats

    levels = {}
    total_bytes = 0
    for depth in depths:
        if depth < leaf_depth:
            nodes = build_level_geometry(entries, depth)
            if not nodes:
                continue
        else:
            nodes = [(e["path"], e["rings"]) for e in entries]
        geo_id = spec["id"] if depth == leaf_depth else f"{spec['id']}@L{depth}"
        out_path, stats = emit(geo_id, nodes)
        total_bytes += out_path.stat().st_size
        levels[str(depth)] = {
            "geo": f"geo/{geo_id}.bin.gz",
            "glyph": geo_id,
            "regions": stats["regions"],
            "points": stats["points"],
            "bytes": out_path.stat().st_size,
            "paths": [p for p, _ in nodes],
        }

    # 用「去重后的节点路径数」作为层级规模（台湾等数据有重复块）
    depth_counts = {d: len(set(levels[str(d)]["paths"])) for d in depths if str(d) in levels}
    # 默认取「最高一级、且确实把地区分开」的层级（节点数 >= 5），否则用最细一级
    default_level = next((d for d in depths if depth_counts.get(d, 0) >= 5), leaf_depth)

    level_names = {}
    for depth in depths:
        level_names[depth] = spec.get("level_names", {}).get(depth, f"第 {depth} 级")

    info = {
        "id": spec["id"],
        "name": spec["name"],
        "group": spec["group"],
        "regions": levels[str(leaf_depth)]["regions"],
        "geo": levels[str(leaf_depth)]["geo"],
        "geoBytes": total_bytes,
        "depths": depths,
        "depthCounts": {str(k): v for k, v in depth_counts.items()},
        "defaultLevel": default_level,
        "levelNames": level_names,
        "bbox": [round(v, 5) for v in bbox],
        "levels": {str(k): {kk: vv for kk, vv in v.items() if kk != "paths"} for k, v in levels.items()},
        "paths": levels[str(leaf_depth)]["paths"],
    }
    # 各层级的节点路径表写入单独文件，避免 manifest 过大
    (DATA / f"levels_{spec['id']}.json").write_text(
        json.dumps({k: v["paths"] for k, v in levels.items()}, ensure_ascii=False),
        encoding="utf-8",
    )
    info["levelPathFile"] = f"levels_{spec['id']}.json"
    leaf_points = levels[str(leaf_depth)]["points"]
    print(f"  {spec['id']:14s} {len(depths)} 级 / 末级 {len(entries):5d} 区 {leaf_points:8d} 点 "
          f"{total_bytes/1e6:6.1f} MB  默认 L{default_level}  {time.time()-t0:5.1f}s")
    return info


# ---------------------------------------------------------------------------
# 轨迹点打包
# ---------------------------------------------------------------------------
def pack_points(csv_path: Path) -> dict:
    t0 = time.time()
    xs: list[int] = []
    ys: list[int] = []
    with csv_path.open(encoding="utf-8") as fh:
        header = fh.readline()
        for line in fh:
            line = line.strip()
            if not line:
                continue
            lon_s, lat_s = line.split(",")[:2]
            xs.append(int(round(float(lon_s) * SCALE)))
            ys.append(int(round(float(lat_s) * SCALE)))

    order = sorted(range(len(xs)), key=lambda i: (ys[i], xs[i]))
    lon_buf = bytearray()
    lat_buf = bytearray()
    prev_x = prev_y = 0
    first = True
    for i in order:
        x, y = xs[i], ys[i]
        write_varint(lat_buf, zigzag(y - prev_y) if not first else zigzag(y))
        if first or y != prev_y:
            write_varint(lon_buf, zigzag(x))
        else:
            write_varint(lon_buf, zigzag(x - prev_x))
        prev_x, prev_y = x, y
        first = False

    header_bytes = b"KZPT" + bytes([1]) + struct.pack("<I", len(xs))
    raw = header_bytes + bytes(lon_buf) + bytes(lat_buf)
    DATA.mkdir(parents=True, exist_ok=True)
    out_path = DATA / "points.bin.gz"
    with gzip.open(out_path, "wb", compresslevel=6) as fh:
        fh.write(raw)
    print(f"  points {len(xs):8d} 个  {out_path.stat().st_size/1e6:6.1f} MB  {time.time()-t0:5.1f}s")
    return {"count": len(xs), "bytes": out_path.stat().st_size}


# ---------------------------------------------------------------------------
# 历史日期标签与等级
# ---------------------------------------------------------------------------
def collect_all_paths(datasets: list[dict]) -> list[str]:
    paths = []
    for ds in datasets:
        paths.extend(ds["paths"])
    return paths


def effective_labels(entries, paths, index_of):
    """复刻 gen_vis_keikenchi_map.py 的匹配规则：条目分词是区域路径的子集即命中，
    命中多个时取优先级最高的（lived > stayed > visited > alighted > passed）。"""
    buckets = defaultdict(list)
    for tokens, idx in entries:
        buckets[tokens[-1]].append((tokens, idx))
    out = [5] * len(paths)
    for i, path in enumerate(paths):
        toks = tuple(path.split())
        tokset = set(toks)
        best = 5
        seen = set()
        for t in toks:
            for etokens, idx in buckets.get(t, ()):
                if etokens in seen:
                    continue
                seen.add(etokens)
                if idx < best and all(x in tokset for x in etokens):
                    best = idx
                    if best == 0:
                        break
            if best == 0:
                break
        out[i] = best
    return out


def compute_levels(labels, paths) -> dict:
    counts = [0] * 6
    jcounts = [0] * 6
    for path, lab in zip(paths, labels):
        counts[lab] += 1
        if path.startswith("日本 "):
            jcounts[lab] += 1
    world = [sum(LEVEL_WEIGHTS[i] * counts[i] for i in range(5))] + counts
    japan = [sum(LEVEL_WEIGHTS[i] * jcounts[i] for i in range(5))] + jcounts
    china = [a - b for a, b in zip(world, japan)]
    return {"world": world, "china": china, "japan": japan}


HISTORY_RE = re.compile(r"经过县区名_base-WGS_path-WGS_(\d{8})\.csv$")


def build_dates(datasets, all_paths) -> dict:
    index_of = {}
    for i, path in enumerate(all_paths):
        index_of.setdefault(path, i)

    # token -> 候选路径列表，用来快速判断标签条目是否能匹配到区域
    token_paths = defaultdict(list)
    for path in all_paths:
        for t in set(path.split()):
            token_paths[t].append(path)

    result = {}
    csv_files = sorted((PROJECT / "history").glob("经过县区名_base-WGS_path-WGS_*.csv"))
    if not csv_files:
        raise SystemExit("history/ 中没有找到任何 经过县区名 CSV")
    for csv_path in csv_files:
        match = HISTORY_RE.search(csv_path.name)
        if not match:
            continue
        date = match.group(1)

        counts = []
        csv_labels = {}
        unknown = 0
        with csv_path.open(encoding="utf-8") as fh:
            for row in csv.DictReader(fh):
                name = (row.get("name") or "").strip()
                idx = index_of.get(name)
                if idx is None:
                    unknown += 1
                    continue
                try:
                    n = int(float(row.get("count") or 0))
                except ValueError:
                    n = 0
                if n > 0:
                    counts.append([idx, n])
                csv_labels[name] = (row.get("label") or "").strip()

        json_path = PROJECT / "add_labels" / f"add_label_list_fullname_{date}.json"
        entries = []
        orphans = []
        if json_path.exists():
            data = json.loads(json_path.read_text(encoding="utf-8"))
            for label in LABEL_ORDER:
                for name in data.get(label, []):
                    tokens = tuple(name.split())
                    if not tokens:
                        continue
                    cands = token_paths.get(tokens[-1], [])
                    hits = sum(1 for p in cands if all(t in tuple(p.split()) for t in tokens))
                    if hits == 0:
                        orphans.append(name)
                    elif hits > 1:
                        print(f"  ! 标签 '{name}' 命中 {hits} 个区域（会同时作用于它们）")
                    entries.append([name, LABEL_ORDER.index(label)])
        else:
            print(f"  ! 缺少 {json_path.name}，{date} 只按轨迹点判定")

        labels = effective_labels([(tuple(n.split()), i) for n, i in entries], all_paths, index_of)
        has_point = [False] * len(all_paths)
        for idx, _ in counts:
            has_point[idx] = True
        for i in range(len(all_paths)):
            if labels[i] == 5 and has_point[i]:
                labels[i] = 4

        mismatch = 0
        for name, label_cn in csv_labels.items():
            want = LABEL_CN_REV.get(label_cn)
            if want is None:
                continue
            if LABEL_ORDER[labels[index_of[name]]] != want:
                mismatch += 1

        levels = compute_levels(labels, all_paths)
        result[date] = {
            "entries": entries,
            "orphans": orphans,
            "counts": sorted(counts),
            "levels": levels,
        }
        flag = "" if mismatch == 0 else f"  ⚠ {mismatch} 处与历史 CSV 不一致"
        print(f"  {date}: 显式标签 {len(entries):4d} 条 / 有轨迹点区域 {len(counts):4d} 个"
              f"  世界等级 {levels['world'][0]}{flag}" + (f"  (未匹配行 {unknown})" if unknown else ""))
    return result


def sync_total_level(dates: dict, write: bool = False) -> list[dict]:
    path = PROJECT / "total_level.json"
    old = []
    if path.exists():
        old = json.loads(path.read_text(encoding="utf-8"))
    old_by_date = {int(item["date"]): item for item in old}

    new = []
    diffs = []
    for date, info in sorted(dates.items()):
        entry = {"date": int(date), **info["levels"]}
        new.append(entry)
        prev = old_by_date.get(int(date))
        if prev and (prev.get("world") != entry["world"] or prev.get("japan") != entry["japan"]):
            diffs.append((date, prev, entry))

    if old and len(old) != len(new):
        print("  ! total_level.json 中的日期与 history CSV 不一致，将以 history 为准")

    if new and write:
        backup = path.with_suffix(".json.bak")
        if old:
            backup.write_text(json.dumps(old, ensure_ascii=False, indent=4), encoding="utf-8")
        path.write_text(json.dumps(new, ensure_ascii=False, indent=4), encoding="utf-8")
    return diffs


# ---------------------------------------------------------------------------
def main() -> int:
    parser = argparse.ArgumentParser(description="构建交互地图所需的二进制数据")
    parser.add_argument("--all", action="store_true", help="同时构建朝鲜半岛 / 越南 / 中亚等扩展数据集")
    parser.add_argument("--date", help="指定轨迹点对应的日期（默认取最新 loca CSV）")
    parser.add_argument("--skip-points", action="store_true", help="不重新打包轨迹点")
    parser.add_argument("--sync-levels", action="store_true", help="用重新计算的等级覆盖 total_level.json")
    args = parser.parse_args()

    DATA.mkdir(parents=True, exist_ok=True)
    specs = CORE + (EXTRA if args.all else [])

    print("[1/4] 打包行政边界 ...")
    datasets = []
    for spec in specs:
        info = pack_dataset(spec)
        if info:
            datasets.append(info)
    if not datasets:
        print("没有可用的数据集", file=sys.stderr)
        return 1

    print("[2/4] 打包轨迹点 ...")
    points_info = {"count": 0, "bytes": 0}
    if not args.skip_points:
        loca_files = sorted((PROJECT / "fwss_reader").glob("loca_*_wgs.csv"))
        if not loca_files:
            print("  ! 找不到 loca CSV，跳过（可先运行 update_fwss_and_gen.sh）")
        else:
            latest = loca_files[-1]
            if args.date:
                latest = PROJECT / "fwss_reader" / f"loca_{args.date}_wgs.csv"
            print(f"  使用 {latest.name}")
            points_info = pack_points(latest)
            points_info["date"] = args.date or re.search(r"loca_(\d{8})_wgs", latest.name).group(1)
    else:
        meta = DATA / "points_meta.json"
        if meta.exists():
            points_info = json.loads(meta.read_text(encoding="utf-8"))
    if points_info.get("count"):
        (DATA / "points_meta.json").write_text(json.dumps(points_info, ensure_ascii=False, indent=2), encoding="utf-8")

    all_paths = collect_all_paths(datasets)

    print("[3/4] 汇总历史日期标签 ...")
    dates = build_dates(datasets, all_paths)

    print("[4/4] 核对世界等级历史 ...")
    diffs = sync_total_level(dates, write=args.sync_levels)
    for date, before, after in diffs:
        print(f"  {date}: 世界 {before['world'][0]} -> {after['world'][0]}"
              f"  日本 {before['japan'][0]} -> {after['japan'][0]}"
              f"  中国 {before['china'][0]} -> {after['china'][0]}")
    if not diffs:
        print("  等级历史与 total_level.json 完全一致")
    elif not args.sync_levels:
        print("  （以上仅为差异提示；加 --sync-levels 才会写回 total_level.json）")

    manifest = {
        "version": 1,
        "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "scale": SCALE,
        "labelOrder": LABEL_ORDER,
        "dates": sorted(dates),
        "points": points_info,
        "datasets": [{k: v for k, v in ds.items() if k != "file"} for ds in datasets],
        "levels": {date: info["levels"] for date, info in dates.items()},
    }
    (DATA / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    (DATA / "dates.json").write_text(json.dumps(dates, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    total = sum(ds["geoBytes"] for ds in datasets) + points_info.get("bytes", 0)
    leaf_total = sum(ds["depthCounts"][str(ds["depths"][-1])] for ds in datasets)
    print(f"完成：{len(datasets)} 个数据集，末级共 {leaf_total} 个区县，"
          f"数据合计 {total/1e6:.1f} MB -> {DATA}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
