"""把每个轨迹点分配到最细一级的行政区（一次性，结果缓存成 npy）。

生成 web/data/points 的那个 KZPT 是按纬度排序的；这里保持同样的顺序，
后面 firstSeen 掩码、按区域聚合点数都基于这个顺序。
"""
import sys
import time
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import Polygon
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "web"))
import build_data as bd                                    # noqa: E402

OUT = Path(__file__).resolve().parent / "cache"
OUT.mkdir(exist_ok=True)


def leaf_regions():
    """[(路径, shapely 几何)]，顺序与 build_data 的 entries 一致（每个数据集内部按文件顺序）。"""
    regions = []
    for spec in bd.CORE:
        path = ROOT / spec["file"]
        if not path.exists():
            print(f"  跳过 {spec['id']}：找不到 {path}")
            continue
        leaves, _ = bd.read_dataset_rows(path)
        for row in leaves:
            rings, _parents = bd.normalize_rings(bd.parse_rings(row["polygon"]))
            if not rings:
                continue
            polys = []
            for ring in rings:
                poly = Polygon([(x / bd.SCALE, y / bd.SCALE) for x, y in ring])
                if not poly.is_valid:
                    poly = poly.buffer(0)
                if not poly.is_empty and poly.area > 0:
                    polys.append(poly)
            if not polys:
                print(f"  ! 没有有效多边形: {row['path']}")
                continue
            regions.append((row["path"], unary_union(polys) if len(polys) > 1 else polys[0]))
    return regions


def main():
    cache = OUT / "master_region.npy"
    paths_file = OUT / "leaf_paths.txt"
    if cache.exists() and paths_file.exists():
        print("已有缓存，跳过")
        return

    import points_io
    t0 = time.time()
    lon, lat = points_io.load_points(ROOT / "web/data/points.bin.gz")
    print(f"点 {len(lon):,}  {time.time()-t0:.1f}s")

    regions = leaf_regions()
    print(f"最细一级区域 {len(regions)} 个")

    order = []
    for i, (_path, geom) in enumerate(regions):
        minx, miny, maxx, maxy = geom.bounds
        # 从小到大：飞地/小区先认领自己的点，避免被外面的大区先吞掉
        order.append(((maxx - minx) * (maxy - miny), i, minx, miny, maxx, maxy))
    order.sort()

    # 点按纬度升序排好了：先按纬度二分出切片，再在切片里筛经度，
    # 避免每个区域都对 500 万个点做一遍掩码运算
    lat_sorted = np.ascontiguousarray(lat)
    assign = np.full(len(lon), -1, dtype=np.int32)
    remaining = np.ones(len(lon), dtype=bool)
    for rank, (_area, i, minx, miny, maxx, maxy) in enumerate(order):
        lo = int(np.searchsorted(lat_sorted, miny, "left"))
        hi = int(np.searchsorted(lat_sorted, maxy, "right"))
        if lo >= hi:
            continue
        slice_idx = np.arange(lo, hi)
        cand = slice_idx[(lon[lo:hi] >= minx) & (lon[lo:hi] <= maxx) & remaining[lo:hi]]
        if cand.size == 0:
            continue
        hit = shapely.contains_xy(regions[i][1], lon[cand], lat[cand])
        idx = cand[hit]
        assign[idx] = i
        remaining[idx] = False
        if rank % 500 == 0:
            print(f"  {rank}/{len(order)}  已分配 {(assign >= 0).sum():,}")

    np.save(cache, assign)
    paths_file.write_text("\n".join(p for p, _ in regions), encoding="utf-8")
    print(f"完成：{int((assign >= 0).sum()):,} 点落在区域内，{int((assign < 0).sum()):,} 点在区域外  "
          f"{time.time()-t0:.1f}s")


if __name__ == "__main__":
    main()
