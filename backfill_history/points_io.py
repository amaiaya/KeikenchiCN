"""读写 web/data 的轨迹点二进制（KZPT）。"""
import gzip
import struct
from pathlib import Path

import numpy as np

SCALE = 1e7


def load_points(path: Path):
    """返回 (lon, lat) 两个 float64 数组，顺序与网页里的缓冲一致。"""
    raw = gzip.decompress(Path(path).read_bytes())
    assert raw[:4] == b"KZPT", "不是轨迹点文件"
    n = struct.unpack_from("<I", raw, 5)[0]
    p = 9
    lon = np.empty(n, dtype=np.int64)
    lat = np.empty(n, dtype=np.int64)

    shift = 0
    result = 0
    start = 0
    for i in range(n):
        while True:
            b = raw[p]
            p += 1
            result |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        lon[i] = (result >> 1) ^ -(result & 1)
        shift = 0
        result = 0
    for i in range(n):
        while True:
            b = raw[p]
            p += 1
            result |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        lat[i] = (result >> 1) ^ -(result & 1)
        shift = 0
        result = 0

    # 反差分：经度在同一纬度行内差分，纬度是逐点差分
    lon_px = 0
    lat_py = 0
    for i in range(n):
        lat_py += int(lat[i])
        if i == 0 or lat_py != int(lat[i - 1]) or True:
            pass
        lat[i] = lat_py
    # 经度：文件里同一纬度行的第一个点是绝对值，其余是差分
    lon_out = np.empty(n, dtype=np.int64)
    px = 0
    prev_y = None
    for i in range(n):
        y = int(lat[i])
        if y != prev_y:
            px = int(lon[i])
        else:
            px += int(lon[i])
        lon_out[i] = px
        prev_y = y

    return lon_out / SCALE, lat / SCALE
