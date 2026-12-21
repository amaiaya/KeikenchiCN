#!/usr/bin/env python3
"""把工程里的边界 CSV、FWSS 轨迹点和标签记录打包成网页可以直接使用的紧凑二进制。

生成物全部写入 ``web/data/``：

* ``manifest.json``   数据集 / 行政区树 / 各层级等信息
* ``geo/<id>.bin.gz`` 每个数据集的行政边界（经纬度量化为 1e-7 度，delta + varint）
* ``points.bin.gz``   可回放的轨迹点（按纬度排序后 delta 编码）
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
import shutil
import sys
import time
from shapely.geometry import Polygon
from shapely.ops import unary_union
from shapely.prepared import prep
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
         levels=[("国家", "all"), ("省级", 1), ("地级", 2), ("县级", "leaf")]),
    dict(id="hongkong", name="香港", group="中国",
         file="border_data/hong_kong/hk_boundaries_wgs.csv",
         levels=[("特别行政区", "all"), ("区议会分区", "leaf")]),
    dict(id="macau", name="澳门", group="中国",
         file="border_data/macau/mc_boundaries_wgs.csv",
         levels=[("特别行政区", "all"), ("堂区", "leaf")]),
    dict(id="taiwan", name="台湾", group="中国",
         file="border_data/taiwan/taiwan_township_boundaries_wgs.csv",
         # 默认停在「县市」这一级：乡镇市区有 375 个区域、约 89 万个点，拖动时太重
         levels=[("地区", "all"), ("省", 2), ("县市", 3), ("乡镇市区", "leaf")], default=2),
    # 日本的 ext_path 深度不一致（北海道多一层振兴局、政令市多一层市），
    # 所以这里只用「都道府县 = 前两段」「市区町村 = 叶子」两级。
    dict(id="japan", name="日本", group="日本",
         file="border_data/japan/japan_boundaries_wgs.csv",
         levels=[("国家", "all"), ("都道府县", 2), ("市区町村", "leaf")]),
    dict(id="northkorea", name="朝鲜", group="朝鲜半岛",
         file="border_data/north_korea/nk_boundaries_wgs.csv",
         levels=[("国家", "all"), ("道", 2), ("市郡", "leaf")]),
    dict(id="southkorea", name="韩国", group="朝鲜半岛",
         file="border_data/south_korea/sk_boundaries_wgs.csv",
         levels=[("国家", "all"), ("广域地方自治团体", 2), ("基础地方自治团体", "leaf")]),
]

EXTRA = [
    dict(id="vietnam", name="越南", group="东南亚",
         file="border_data/vietnam/vn_2_boundaries_wgs.csv", levels=[("省", 2), ("县郡", "leaf")]),
    dict(id="kazakhstan", name="哈萨克斯坦", group="中亚",
         file="border_data/kazakhstan/kz_boundaries_wgs.csv", levels=[("州", 2), ("区", "leaf")]),
    dict(id="uzbekistan", name="乌兹别克斯坦", group="中亚",
         file="border_data/OSM/Uzbekistan_boundaries_wgs.csv", levels=[("州", 2), ("区", "leaf")]),
    dict(id="tajikistan", name="塔吉克斯坦", group="中亚",
         file="border_data/OSM/Tajikistan_boundaries_wgs.csv", levels=[("州", 2), ("区", "leaf")]),
    dict(id="mongolia", name="蒙古", group="中亚",
         file="border_data/GeoBoundaries/MNG/MNG_ADM2_boundaries_wgs.csv", levels=[("省", 2), ("县", "leaf")]),
    dict(id="kyrgyzstan", name="吉尔吉斯斯坦", group="中亚",
         file="border_data/GeoBoundaries/KGZ/KGZ_ADM2_boundaries_wgs.csv", levels=[("州", 2), ("区", "leaf")]),
    dict(id="turkmenistan", name="土库曼斯坦", group="中亚",
         file="border_data/GeoBoundaries/TKM/TKM_ADM2_boundaries_wgs.csv", levels=[("州", 2), ("区", "leaf")]),
    dict(id="russia", name="俄罗斯", group="其他",
         file="border_data/GeoBoundaries/RUS/RUS_ADM1_boundaries_wgs.csv", levels=[("联邦主体", "leaf")]),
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


def normalize_rings(rings: list[list[tuple[int, int]]]) -> tuple[list[list[tuple[int, int]]], list[int]]:
    """把同一区域的多个环合并成正确的「外环 + 洞」。

    边界数据里有些区域被飞地切成两半（如鄂伦春自治旗之于加格达奇区），
    会写成两条相接的环；直接逐环填充会在接缝处留出一条线。用 shapely 合并后，
    接缝消失、飞地变成真正的洞。shapely 的输出方向是外环逆时针、洞顺时针，
    前端据此区分。
    """
    if len(rings) <= 1:
        return rings, [-1] * len(rings)
    polys = []
    for ring in rings:
        try:
            poly = Polygon([(x / SCALE, y / SCALE) for x, y in ring])
        except Exception:
            continue
        if not poly.is_valid:
            poly = poly.buffer(0)
        if poly.is_empty or poly.area <= 0:
            continue
        polys.append(poly)
    if not polys:
        return rings, [-1] * len(rings)
    try:
        polys.sort(key=lambda p: p.area, reverse=True)
        # 找出面积较大的主多边形（>= 1e-4 deg^2 ≈ 1 km^2），用 prepared geometry 快速判断小环是否落在大环内部
        big_preps = [(p, prep(p)) for p in polys if p.area >= 1e-4]
        outers_poly = []
        holes_poly = []
        for p in polys:
            pt = p.representative_point()
            inside_big = False
            for bp, bprep in big_preps:
                if bp is not p and bp.area > p.area and bprep.contains(pt):
                    inside_big = True
                    break
            if inside_big:
                # 落在大面内部的环：只有面积 >= 5e-5 deg^2 (≈ 0.5 km^2) 才是真正的飞地洞（如嘉义市、台北市、加格达奇等），
                # 小于该阈值的全是相邻乡镇边界微米级拓扑缝隙未完全抵消产生的幽灵环，直接丢弃。
                if p.area >= 5e-5:
                    holes_poly.append(p)
            else:
                outers_poly.append(p)
        merged = unary_union(outers_poly) if outers_poly else unary_union(polys)
        if holes_poly:
            merged = merged.difference(unary_union(holes_poly))
    except Exception:
        return rings, [-1] * len(rings)

    parts = []
    stack = [merged]
    while stack:
        geom = stack.pop()
        if geom.geom_type == "Polygon":
            valid_holes = [h for h in geom.interiors if Polygon(h).area >= 5e-5]
            parts.append(Polygon(geom.exterior, valid_holes))
        elif hasattr(geom, "geoms"):
            stack.extend(geom.geoms)
    if not parts:
        return rings, [-1] * len(rings)

    out: list[list[tuple[int, int]]] = []
    parents: list[int] = []

    def shoelace(pts) -> float:
        total = 0.0
        n = len(pts)
        for i in range(n):
            x0, y0 = pts[i]
            x1, y1 = pts[(i + 1) % n]
            total += x0 * y1 - x1 * y0
        return total / 2

    def add(coords, want_positive: bool) -> bool:
        pts = [(int(round(x * SCALE)), int(round(y * SCALE))) for x, y in coords]
        if len(pts) < 3:
            return False
        # 统一方向：外环正向、洞反向
        if (shoelace(pts) > 0) != want_positive:
            pts.reverse()
        out.append(pts)
        return True

    for poly in parts:
        if not add(poly.exterior.coords, True):
            continue
        outer_idx = len(out) - 1
        parents.append(-1)
        for interior in poly.interiors:
            if add(interior.coords, False):
                parents.append(outer_idx)   # 洞挂在它的外环上（区域内下标）
    if not out:
        return rings, [-1] * len(rings)
    return out, parents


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


def level_key(tokens: list[str], spec, root: str = "") -> str:
    """层级定义 -> 节点路径。

    - 整数 N：取路径前 N 段
    - "leaf"：整条路径
    - "all"：整个数据集合成一个节点（国家 / 特别行政区）
    """
    if spec == "all":
        return root
    if spec == "leaf":
        return " ".join(tokens)
    return " ".join(tokens[: int(spec)])


def build_level_nodes(leaves: list[dict], spec, root: str = ""):
    """按层级把叶子分组，返回 [(node_path, [leaf_index...])]，按路径排序。"""
    groups = defaultdict(list)
    for idx, entry in enumerate(leaves):
        groups[level_key(entry["path"].split(), spec, root)].append(idx)
    return [(key, groups[key]) for key in sorted(groups)]


def dissolve_children(children: list[list[list[tuple[int, int]]]]):
    return dissolve_rings(children)



def ring_centroid(ring):
    """多边形面积质心；拿不到面积时返回 None。"""
    area = 0.0
    cx = cy = 0.0
    n = len(ring)
    for i in range(n):
        x0, y0 = ring[i]
        x1, y1 = ring[(i + 1) % n]
        cross = x0 * y1 - x1 * y0
        area += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    area *= 0.5
    if area == 0:
        return None
    return (cx / (6 * area), cy / (6 * area), abs(area))


def label_anchor(rings, path=None):
    """标签落点与「主体范围」。

    落点取面积最大那块环的质心；同时返回这块环的包围盒，供前端判断
    「这块地方在屏幕上够不够大、放不放得下名字」。用整个行政区的 bbox 不行：
    像东京都带着冲之鸟岛，bbox 会横跨 15 个经度。
    """
    override = ANCHOR_OVERRIDES.get(path or "")
    best = None
    best_area = -1.0
    for ring in rings:
        c = ring_centroid(ring)
        if c and c[2] > best_area:
            best_area = c[2]
            best = (c, ring)
    if not best:
        return None
    (cx, cy, _area), ring = best
    xs = [q[0] for q in ring]
    ys = [q[1] for q in ring]
    lon, lat = override if override else (cx / SCALE, cy / SCALE)
    return (lon, lat, min(xs) / SCALE, min(ys) / SCALE, max(xs) / SCALE, max(ys) / SCALE)


# 形状特殊、质心明显偏离视觉中心的行政区（经纬度手工指定）
ANCHOR_OVERRIDES = {
    # 东京都是细长的马蹄形，还环抱着东京湾，面积质心会落到西部山区；
    # 这里放在 23 区一带，看起来才在正中间。
    "日本 東京都": (139.70, 35.70),
}


# ---------------------------------------------------------------------------
# 边界几何打包
# ---------------------------------------------------------------------------
def build_geometry(entries: list[dict]) -> tuple[bytes, dict]:
    """entries: 每行一个行政区（含 rings，可选 parents）。返回二进制内容与统计。"""
    region_ring_start = [0]
    ring_point_start = [0]
    ring_parent: list[int] = []
    lon_buf = bytearray()
    lat_buf = bytearray()
    n_points = 0
    n_rings = 0
    for entry in entries:
        parents = entry.get("parents") or [-1] * len(entry["rings"])
        for ring_index, ring in enumerate(entry["rings"]):
            n_rings += 1
            # 洞记录它所属外环在「本区域」内的下标，-1 表示外环
            local = parents[ring_index] if ring_index < len(parents) else -1
            ring_parent.append(region_ring_start[-1] + local if local >= 0 else -1)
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
    header += b"KZGL" + bytes([2])
    header += struct.pack("<III", n_regions, n_rings, n_points)
    header += struct.pack(f"<{n_regions + 1}I", *region_ring_start)
    header += struct.pack(f"<{n_rings + 1}I", *ring_point_start)
    # 每个洞所属外环的全局下标（-1 = 外环）。构建时算好，前端不用再判断。
    header += struct.pack(f"<{n_rings}i", *ring_parent)
    raw = bytes(header) + bytes(lon_buf) + bytes(lat_buf)
    return raw, {"regions": n_regions, "rings": n_rings, "points": n_points}


def pack_dataset(spec: dict) -> dict:
    t0 = time.time()
    path = PROJECT / spec["file"]
    if not path.exists():
        print(f"  ! 跳过 {spec['id']}：找不到 {path}")
        return None
    leaves, _max_deep = read_dataset_rows(path)
    entries = []
    bbox = [1e9, 1e9, -1e9, -1e9]
    for row in leaves:
        raw_rings = parse_rings(row["polygon"])
        if not raw_rings:
            continue
        # 归并后的环（合并接缝、飞地变洞）只用于最细一级：
        # 粗层级靠有向边抵消来拼接，要求相邻区域共享边的顶点完全一致，
        # 而归并会重排这些顶点，所以拼接必须用原始环。
        rings, ring_parents = normalize_rings(raw_rings)
        if not rings:
            continue
        for ring in rings:
            for x, y in ring:
                lon, lat = x / SCALE, y / SCALE
                if lon < bbox[0]: bbox[0] = lon
                if lat < bbox[1]: bbox[1] = lat
                if lon > bbox[2]: bbox[2] = lon
                if lat > bbox[3]: bbox[3] = lat
        entries.append({"path": row["path"], "rings": raw_rings,
                        "fill_rings": rings, "fill_parents": ring_parents})

    if not entries:
        print(f"  ! 跳过 {spec['id']}：没有解析到多边形")
        return None

    out_dir = DATA / "geo"
    out_dir.mkdir(parents=True, exist_ok=True)

    level_specs = spec["levels"]
    root_name = spec.get("root") or spec["name"]
    level_info = []
    level_paths = {}
    total_bytes = 0
    used = 0
    for name, lspec in level_specs:
        nodes = build_level_nodes(entries, lspec, root_name)
        if not nodes:
            continue
        idx = used
        used += 1
        # 同一路径下的多块（例如把若干多边形块拆成多行）合并成一块
        rings_list = []
        parents_list = []
        for key, ids in nodes:
            if len(ids) == 1:
                entry = entries[ids[0]]
                if lspec == "leaf":
                    rings_list.append((key, entry["fill_rings"]))
                    parents_list.append(entry["fill_parents"])
                else:
                    rings_list.append((key, entry["rings"]))
                    parents_list.append([-1] * len(entry["rings"]))
                continue
            merged = dissolve_children([entries[i]["rings"] for i in ids])
            if merged:
                rings_list.append((key, merged))
                parents_list.append(None)   # 归并后再算
            else:
                for i in ids:
                    rings_list.append((entries[i]["path"], entries[i]["rings"]))
                    parents_list.append([-1] * len(entries[i]["rings"]))
        geo_id = spec["id"] if lspec == "leaf" else f"{spec['id']}@L{idx}"
        # 写进 geo 的环统一做一次归并+定向：外环正、洞负。
        # 这一步只影响绘制（拼层级用的是上面的 rings_list，仍然是原始环），
        # 所以不会破坏「相邻共享边顶点一致」的前提。
        render_list = []
        for i, (key, rings) in enumerate(rings_list):
            if parents_list[i] is None:
                merged_rings, merged_parents = normalize_rings(rings)
            else:
                merged_rings, merged_parents = rings, parents_list[i]
            render_list.append({"rings": merged_rings, "parents": merged_parents})
        raw, stats = build_geometry(render_list)
        out_path = out_dir / f"{geo_id}.bin.gz"
        with gzip.open(out_path, "wb", compresslevel=6) as fh:
            fh.write(raw)
        total_bytes += out_path.stat().st_size

        paths = [key for key, _ in nodes]
        starts, leaves_idx = [0], []
        for _key, ids in nodes:
            leaves_idx.extend(ids)
            starts.append(len(leaves_idx))

        anchors = []
        for node_path, rings in rings_list:
            a = label_anchor(rings, node_path)
            if a is None:
                a = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
            anchors.append([round(v, 5) for v in a])

        level_paths[str(idx)] = {"paths": paths, "starts": starts,
                                 "leaves": leaves_idx, "anchors": anchors}
        level_info.append({
            "index": idx,
            "name": name,
            "depth": len(paths[0].split()) if paths else 1,
            "leaf": lspec == "leaf",
            "geo": f"geo/{geo_id}.bin.gz",
            "regions": stats["regions"],
            "nodes": len(set(paths)),
            "points": stats["points"],
            "bytes": out_path.stat().st_size,
        })

    if not level_info:
        print(f"  ! 跳过 {spec['id']}：没有可用的层级")
        return None

    # 每个层级的节点路径表（含节点 -> 末级索引、标签落点），单独存一份
    (DATA / f"levels_{spec['id']}.json").write_text(
        json.dumps(level_paths, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    # 默认层级：数据集显式指定优先；否则取最粗、但确实把地区区分开（>=5 个节点）的那一级
    if spec.get("default") is not None:
        default_level = spec["default"]
    else:
        default_level = next((lv["index"] for lv in level_info if lv["nodes"] >= 5),
                             level_info[-1]["index"])

    info = {
        "id": spec["id"],
        "name": spec["name"],
        "group": spec["group"],
        "regions": len(entries),
        "geoBytes": total_bytes,
        "defaultLevel": default_level,
        "levels": level_info,
        "levelPathFile": f"levels_{spec['id']}.json",
        "bbox": [round(v, 5) for v in bbox],
        "paths": [e["path"] for e in entries],
    }
    desc = " / ".join(f"{lv['name']}={lv['nodes']}" for lv in level_info)
    print(f"  {spec['id']:14s} 末级 {len(entries):5d} 区 {desc}  "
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


def pack_point_first(dates: list[str]) -> dict | None:
    """把「每个点最早出现在哪个时间节点」转换为 16 位可见区间，前端据此按节点过滤轨迹点。

    数据由 backfill_history/build_nodes.py 产出（按节点顺序，与 dates 排序一致）。
    """
    src = PROJECT / "backfill_history" / "cache" / "first_seen.npy"
    if not src.exists():
        print("  ! 没有 backfill_history/cache/first_seen.npy，跳过轨迹点分节点掩码")
        return None
    import numpy as np
    first = np.load(src)
    meta = DATA / "points_meta.json"
    if meta.exists():
        n_expected = json.loads(meta.read_text(encoding="utf-8")).get("count")
        if n_expected and int(n_expected) != len(first):
            print(f"  ! 掩码长度 {len(first)} 与轨迹点数 {n_expected} 不一致，跳过")
            return None
    top = int(first.max()) if len(first) else 0
    if top >= len(dates):
        print(f"  ! 掩码里的节点下标 {top} 超出节点数 {len(dates)}，跳过")
        return None
    if len(dates) > 65535:
        raise ValueError("时间轴最多支持 65535 期")
    spans = np.full((len(first), 2), 65535, dtype="<u2")
    spans[:, 0] = first
    raw = b"KZFI" + bytes([2]) + struct.pack("<I", len(first)) + spans.tobytes()
    out_path = DATA / "points_first.bin.gz"
    with gzip.open(out_path, "wb", compresslevel=6) as fh:
        fh.write(raw)
    print(f"  points_first {len(first):8d} 个  {out_path.stat().st_size/1e6:6.1f} MB")
    return {"bytes": out_path.stat().st_size}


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


def pack_counts(counts) -> list[int]:
    return [sum(LEVEL_WEIGHTS[i] * counts[i] for i in range(5))] + list(counts)


def compute_levels(labels, ranges) -> dict:
    """按数据集分别统计等级；世界 = 各地区之和，不再用「世界 - 日本」倒推。"""
    groups = {}
    total = [0] * 6
    for name, start, end in ranges:
        counts = [0] * 6
        for lab in labels[start:end]:
            counts[lab] += 1
        groups[name] = pack_counts(counts)
        for i in range(6):
            total[i] += counts[i]
    return {"world": pack_counts(total), "groups": groups}


HISTORY_RE = re.compile(r"经过县区名_base-WGS_path-WGS_(\d{8})\.csv$")


def build_dates(datasets, all_paths) -> dict:
    index_of = {}
    for i, path in enumerate(all_paths):
        index_of.setdefault(path, i)

    # 每个数据集在 all_paths 里的区间，用来分组统计等级
    ranges = []
    offset = 0
    for ds in datasets:
        n = len(ds["paths"])
        ranges.append((ds["name"], offset, offset + n))
        offset += n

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
            reader = csv.DictReader(fh)
            unit = 1 if "unit" in reader.fieldnames else 10
            for row in reader:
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

        levels = compute_levels(labels, ranges)
        result[date] = {
            "entries": entries,
            "orphans": orphans,
            "counts": sorted(counts),
            "countUnit": unit,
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

    def only_visited(groups):
        return {k: v for k, v in (groups or {}).items() if v and v[0] > 0}

    new = []
    diffs = []
    for date, info in sorted(dates.items()):
        entry = {"date": int(date), "world": info["levels"]["world"],
                 "groups": only_visited(info["levels"]["groups"])}
        new.append(entry)
        prev = old_by_date.get(int(date))
        if prev and (prev.get("world") != entry["world"]
                     or only_visited(prev.get("groups")) != entry["groups"]):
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
    parser.add_argument("--date", help="仅在初始化空目录时选用指定日期的 loca CSV")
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
    store = PROJECT / ".timeline"
    meta = DATA / "points_meta.json"
    managed = (store / "points_meta.json").is_file()
    existing = meta.exists() and (DATA / "points.bin.gz").exists()
    if managed or existing:
        source = (store / "points_meta.json") if managed else meta
        points_info = json.loads(source.read_text(encoding="utf-8"))
        if args.date and args.date != points_info["date"]:
            raise ValueError("已有时间轴，请用主站导入快照，不能用旧 loca 覆盖")
        print(f"  沿用已有轨迹 {points_info['date']}")
    elif not args.skip_points:
        # Only bootstrap an empty data directory from a legacy loca export.
        loca_files = sorted((PROJECT / "fwss_reader").glob("loca_*_wgs.csv"))
        if loca_files:
            latest = (PROJECT / "fwss_reader" / f"loca_{args.date}_wgs.csv") if args.date else loca_files[-1]
            print(f"  使用 {latest.name}")
            points_info = pack_points(latest)
            points_info["date"] = re.search(r"loca_(\d{8})_wgs", latest.name).group(1)
            meta.write_text(json.dumps(points_info, ensure_ascii=False, indent=2), encoding="utf-8")
        else:
            print("  ! 未找到本地轨迹数据")

    all_paths = collect_all_paths(datasets)

    print("[3/4] 汇总历史日期标签 ...")
    dates = build_dates(datasets, all_paths)

    print("[4/4] 轨迹点分节点掩码 ...")
    if managed:
        if points_info["dates"] != sorted(dates):
            raise ValueError("时间轴与历史 CSV 的日期不一致，未覆盖轨迹数据")
        for name in ("points.bin.gz", "points_first.bin.gz", "points_meta.json"):
            shutil.copyfile(store / name, DATA / name)
    elif not existing or not (DATA / "points_first.bin.gz").exists():
        pack_point_first(sorted(dates))

    print("[4/4] 核对世界等级历史 ...")
    diffs = sync_total_level(dates, write=args.sync_levels)
    for date, before, after in diffs:
        def g(entry, name):
            return (entry.get("groups") or {}).get(name, [None])[0]
        names = list(after["groups"].keys())
        detail = "  ".join(f"{n} {g(before, n)} -> {g(after, n)}"
                           for n in names if g(before, n) != g(after, n))
        print(f"  {date}: 世界 {before['world'][0]} -> {after['world'][0]}"
              + (f"  {detail}" if detail else ""))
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
    leaf_total = sum(ds["regions"] for ds in datasets)
    print(f"完成：{len(datasets)} 个数据集，末级共 {leaf_total} 个区县，"
          f"数据合计 {total/1e6:.1f} MB -> {DATA}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
