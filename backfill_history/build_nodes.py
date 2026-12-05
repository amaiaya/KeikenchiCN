"""按节点统计每个最细一级行政区的轨迹点数，并生成 firstSeen（每个点最早出现于哪个节点）。"""
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

import cloud          # noqa: E402
import fwss_cells     # noqa: E402
import nodes          # noqa: E402
import points_io      # noqa: E402

GRID = 128 * 64 * 512
CACHE = HERE / "cache"
SNAP = HERE / "snapshots"
CACHE.mkdir(exist_ok=True)
SNAP.mkdir(exist_ok=True)


def master_cell_keys():
    """把主点集（web/data/points.bin.gz）换算回网格坐标，返回 (排序后的 key, 对应点下标)。"""
    cache = CACHE / "master_keys.npy"
    if cache.exists():
        return np.load(cache), np.load(CACHE / "master_order.npy")
    lon, lat = points_io.load_points(ROOT / "web/data/points.bin.gz")
    gx = np.round((lon + 180) / 360 * GRID).astype(np.int64)
    gy = np.round((np.pi - np.log(np.tan(np.pi / 4 + np.radians(lat) / 2))) / (2 * np.pi) * GRID).astype(np.int64)
    key = gx * (GRID + 10) + gy
    order = np.argsort(key)
    np.save(cache, key[order])
    np.save(CACHE / "master_order.npy", order)
    return key[order], order


def node_cells(date, path):
    f = SNAP / f"{date}.fwss"
    if not f.exists():
        print(f"  下载 {date} {Path(path).name}")
        cloud.download(path, f)
    # 不落盘缓存：单个快照的格点数组要几十 MB，36 个就是好几个 GB
    cells = sorted(fwss_cells.cells(f))
    return np.array(cells, dtype=np.int64)


def main():
    region = np.load(CACHE / "master_region.npy")
    paths = (CACHE / "leaf_paths.txt").read_text(encoding="utf-8").splitlines()
    nreg = len(paths)
    keys, order = master_cell_keys()
    print(f"主点 {len(order):,}，区域 {nreg}")

    first = np.full(len(order), 65535, dtype=np.uint16)
    last = np.full(len(order), 0, dtype=np.uint16)
    summary = []
    for node_idx, (date, path) in enumerate(nodes.NODES):
        cells = node_cells(date, path)
        k = cells[:, 0] * (GRID + 10) + cells[:, 1]
        pos = np.searchsorted(keys, k)
        pos = np.clip(pos, 0, len(keys) - 1)
        ok = keys[pos] == k
        idx = order[pos[ok]]
        first[idx] = np.minimum(first[idx], np.uint16(node_idx))
        last[idx] = np.maximum(last[idx], np.uint16(node_idx))
        reg = region[idx]
        reg = reg[reg >= 0]
        counts = np.bincount(reg, minlength=nreg)
        np.save(CACHE / f"counts_{date}.npy", counts)
        summary.append((date, int(ok.sum()), int(counts.sum()), int((counts > 0).sum())))
        print(f"  {date}  快照点 {int(ok.sum()):>9,}  落在区域内 {int(counts.sum()):>9,}  "
              f"涉及区域 {int((counts > 0).sum()):>5}")

    np.save(CACHE / "first_seen.npy", first)
    np.save(CACHE / "last_seen.npy", last)
    print(f"未匹配到任何节点的点：{int((first == 65535).sum()):,}")
    (CACHE / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
