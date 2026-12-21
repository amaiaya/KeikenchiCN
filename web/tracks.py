"""FWSS grid operations and the web map's point visibility intervals."""
from __future__ import annotations

import gzip
import io
import json
import re
import struct
import zipfile
import zlib

import numpy as np
import shapely
from shapely.geometry import Polygon

GRID = 1 << 22
OPEN = 65535
SCALE = 10_000_000
MAX_UPLOAD = 128 * 1024**2


def read_fwss(blob):
    """Sorted integer keys, south to north, then west to east. Never skip bad tiles."""
    if len(blob) > MAX_UPLOAD:
        raise ValueError("快照超过 128 MiB")
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            return _read_tiles(archive)
    except (zipfile.BadZipFile, zlib.error, RuntimeError, EOFError, NotImplementedError) as exc:
        raise ValueError("无法解压 FWSS，文件损坏或格式不支持") from exc


def _read_tiles(archive):
    chunks, seen = [], set()
    total = unpacked = 0
    for entry in archive.infolist():
        if not re.fullmatch(r"model/\*/[^/]+", entry.filename, re.I):
            continue
        code = entry.filename.split("/")[-1][4:-2]
        if not re.fullmatch("[olhwjsktri]{1,6}", code):
            raise ValueError("FWSS 瓦片名无效")
        tile = int("".join(str("olhwjsktri".index(c)) for c in code))
        if tile >= 512**2 or tile in seen or entry.file_size > 9_000_000:
            raise ValueError("FWSS 瓦片重复或越界")
        seen.add(tile)
        inflater = zlib.decompressobj()
        raw = inflater.decompress(archive.read(entry), 32768 + 16384 * 515 + 1)
        unpacked += len(raw)
        if (not inflater.eof or len(raw) < 32768 or (len(raw) - 32768) % 515
                or unpacked > 1024**3):
            raise ValueError("FWSS 位图损坏或解压后过大")
        header = np.frombuffer(raw, "<u2", 16384)
        blocks = np.flatnonzero(header)
        rows = header[blocks] - 1
        payload = np.frombuffer(raw, "u1", offset=32768).reshape(-1, 515)
        if np.any(rows >= len(payload)) or len(np.unique(rows)) != len(rows):
            raise ValueError("FWSS 位图索引异常")
        for start in range(0, len(rows), 512):
            part = slice(start, start + 512)
            bits = np.unpackbits(payload[rows[part], :512])
            pixels = np.flatnonzero(bits)
            if not pixels.size:
                continue
            total += pixels.size
            if total > 30_000_000:
                raise ValueError("单次导入最多支持 3000 万个轨迹点")
            block = blocks[part][pixels >> 12]
            x = (tile % 512) * 8192 + (block % 128) * 64 + pixels % 64
            y = (tile // 512) * 8192 + (block // 128) * 64 + (pixels // 64) % 64
            chunks.append((GRID - 1 - y) * GRID + x)
    if not chunks:
        raise ValueError("未找到轨迹点，请选择非空的 .fwss 快照，不支持同步 ZIP")
    keys = np.concatenate(chunks)
    keys.sort()
    return keys


def coordinates(keys):
    lon = (keys % GRID) * (360 / GRID) - 180
    lat = np.degrees(np.arctan(np.sinh(np.pi * (2 * ((keys // GRID) + 1) / GRID - 1))))
    return lon, lat


def _varints(raw, offset, count):
    """Vectorized zigzag + varint decoding, including signed deltas wider than 32 bits."""
    buf = np.frombuffer(raw, 'u1', offset=offset)
    end = np.flatnonzero(buf < 128)[:count]
    if len(end) != count or end[-1] != len(buf) - 1:
        raise ValueError("地图数据长度错误")
    lengths = np.diff(end, prepend=-1)
    if lengths.max() > 5:
        raise ValueError("无效的地图坐标")
    value = buf[end].astype(np.int64)
    for n in range(1, int(lengths.max())):
        i = np.flatnonzero(lengths > n)
        value[i] = (value[i] << 7) | (buf[end[i] - n] & 127)
    return (value >> 1) ^ -(value & 1)


def _encode(values):
    v = (values << 1) ^ (values >> 63)
    size = np.ones(len(v), dtype=np.int8)
    for shift in (7, 14, 21, 28):
        size += v >= 1 << shift
    end = size.cumsum() - 1
    out = np.empty(end[-1] + 1, dtype='u1')
    for n in range(int(size.max())):
        i = np.flatnonzero(size > n)
        out[end[i] - n] = ((v[i] >> ((size[i] - n - 1) * 7)) & 127) | (128 if n else 0)
    return out.tobytes()


def _restore_rows(delta, starts):
    # Each row/ring starts with an absolute value.
    absolute = delta.cumsum()
    before = absolute[starts] - delta[starts]
    delta[starts] -= np.diff(before, prepend=0)
    return delta.cumsum()


def unpack_intervals(mask, nodes, count):
    """Decode the timeline without requiring coordinates for aggregate charts."""
    raw = gzip.decompress(mask)
    if raw[:4] != b'KZFI' or struct.unpack_from('<I', raw, 5)[0] != count:
        raise ValueError("轨迹点与时间索引不匹配")
    if raw[4] == 1 and len(raw) == 9 + count:
        spans = np.full((count, 2), OPEN, dtype='<u2')
        spans[:, 0] = np.frombuffer(raw, 'u1', offset=9)
    elif raw[4] == 2 and len(raw) == 9 + count * 4:
        spans = np.frombuffer(raw, '<u2', offset=9).reshape(-1, 2).copy()
    else:
        raise ValueError("轨迹时间索引版本或长度错误")
    if (np.any(spans[:, 0] >= nodes) or np.any(spans[:, 0] >= spans[:, 1])
            or np.any((spans[:, 1] != OPEN) & (spans[:, 1] >= nodes))):
        raise ValueError("轨迹时间索引与现有节点不一致")
    return spans


def visible_counts(spans, nodes):
    starts = np.bincount(spans[:, 0], minlength=nodes)
    ends = np.bincount(spans[:, 1], minlength=nodes)[:nodes]
    return np.cumsum(starts - ends)


def unpack_tracks(points, mask, nodes):
    raw = gzip.decompress(points)
    if raw[:5] != b'KZPT\x01':
        raise ValueError("轨迹格式不支持")
    count, = struct.unpack_from('<I', raw, 5)
    dx, dy = _varints(raw, 9, count * 2).reshape(2, count)
    lon = _restore_rows(dx, np.r_[0, np.flatnonzero(dy[1:]) + 1]) / SCALE
    lat = dy.cumsum() / SCALE
    x = np.rint((lon + 180) * (GRID / 360)).astype(np.int64)
    y = np.rint((1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) * (GRID / 2)).astype(np.int64)
    keys = (GRID - 1 - y) * GRID + x
    spans = unpack_intervals(mask, nodes, count)
    if (np.any(keys[1:] < keys[:-1])
            or np.any((keys[1:] == keys[:-1]) & (spans[:-1, 1] > spans[1:, 0]))):
        raise ValueError("轨迹时间索引与现有节点不一致")
    return keys, spans


def append_tracks(keys, spans, incoming, node):
    """Close removed intervals. A returning cell gets a new, disjoint interval."""
    if node >= OPEN:
        raise ValueError("时间轴最多支持 65535 期")
    active = np.flatnonzero(spans[:, 1] == OPEN)
    previous = keys[active]
    # Active intervals are unique even when a cell has disappeared and returned.
    # Merge sorted coordinates without materializing a grid or Python sets.
    pos = np.searchsorted(incoming, previous)
    matched = incoming[pos.clip(max=len(incoming) - 1)] == previous
    removed = ~matched
    fresh = np.ones(len(incoming), dtype=bool)
    fresh[pos[matched]] = False
    added = incoming[fresh]
    spans[active[removed], 1] = node
    if added.size:
        pos = np.searchsorted(keys, added, side='right') + np.arange(len(added))
        merged = np.empty(len(keys) + len(added), dtype=np.int64)
        existing = np.ones(len(merged), dtype=bool)
        existing[pos] = False
        merged[existing], merged[pos] = keys, added
        intervals = np.empty((len(merged), 2), dtype='<u2')
        intervals[existing], intervals[pos] = spans, (node, OPEN)
        keys, spans = merged, intervals
    return keys, spans, len(added), int(removed.sum())


def pack_tracks(keys, spans):
    lon, lat = coordinates(keys)
    x, y = np.rint(lon * SCALE).astype(np.int64), np.rint(lat * SCALE).astype(np.int64)
    dy = np.diff(y, prepend=0)
    dx = np.diff(x, prepend=0)
    dx[dy != 0] = x[dy != 0]
    count = struct.pack('<I', len(keys))
    points = b'KZPT\x01' + count + _encode(dx) + _encode(dy)
    mask = b'KZFI\x02' + count + spans.astype('<u2', copy=False).tobytes()
    return gzip.compress(points, 3), gzip.compress(mask, 3)


def _polygons(path, paths):
    """Read the exact leaf geometry shipped to the browser, including holes."""
    raw = gzip.decompress(path.read_bytes())
    nr, rings, points = struct.unpack_from('<III', raw, 5)
    if raw[:5] != b'KZGL\x02' or nr != len(paths):
        raise ValueError("请先重建行政区边界数据")
    starts = np.frombuffer(raw, '<u4', nr + 1, 17)
    offset = 17 + starts.nbytes
    offsets = np.frombuffer(raw, '<u4', rings + 1, offset)
    offset += offsets.nbytes
    parents = np.frombuffer(raw, '<i4', rings, offset)
    dx, dy = _varints(raw, offset + parents.nbytes, points * 2).reshape(2, points)
    xy = np.column_stack([_restore_rows(d, offsets[:-1]) for d in (dx, dy)]) / SCALE
    for idx, name in enumerate(paths):
        shells, holes = {}, {}
        for r in range(starts[idx], starts[idx + 1]):
            pts = xy[offsets[r]:offsets[r + 1]]
            if parents[r] < 0:
                shells[r] = pts
            else:
                holes.setdefault(parents[r], []).append(pts)
        for r, shell in shells.items():
            yield name, Polygon(shell, holes.get(r))


def leaf_polygons(data, ds):
    leaf = next(lv for lv in ds['levels'] if lv['leaf'])
    levels = json.loads((data / ds['levelPathFile']).read_text(encoding='utf-8'))
    paths = levels[str(leaf['index'])]['paths']
    return _polygons(data / leaf['geo'], paths)


def region_changes(data, datasets, keys, spans, node):
    """All points, smallest envelope first for enclaves. Each point counts once."""
    lon, lat = coordinates(keys)
    pieces = []
    for ds in datasets:
        for name, poly in leaf_polygons(data, ds):
            x0, y0, x1, y1 = poly.bounds
            pieces.append(((x1 - x0) * (y1 - y0), name, poly.bounds, poly))
    counts, added, removed = {}, {}, {}
    # Compare membership in the last two snapshots, never the old sampled CSV.
    # Every interval ending here was visible in the previous snapshot.
    available = spans[:, 1] >= node
    for _, name, (x0, y0, x1, y1), poly in sorted(pieces, key=lambda p: p[0]):
        a, b = lat.searchsorted(y0), lat.searchsorted(y1, side='right')
        if a == b:
            continue
        xs = lon[a:b]
        idx = np.flatnonzero(available[a:b] & (xs >= x0) & (xs <= x1)) + a
        if not len(idx):
            continue
        shapely.prepare(poly)
        hit = idx[shapely.contains_xy(poly, lon[idx], lat[idx])]
        if len(hit):
            lost = int(np.count_nonzero(spans[hit, 1] == node))
            gained = int(np.count_nonzero(spans[hit, 0] == node))
            if len(hit) > lost:
                counts[name] = counts.get(name, 0) + len(hit) - lost
            if gained:
                added[name] = added.get(name, 0) + gained
            if lost:
                removed[name] = removed.get(name, 0) + lost
            available[hit] = False
    return counts, added, removed
