"""从 .fwss 里直接抽出网格坐标 (gx, gy)。

坐标与 fwss_reader.read_fwss 一致：
    gx = tile_x * 128 * 64 + block_x * 64 + pixel_x   （y 同理）
同一个网格点在所有快照里坐标完全相同，所以可以直接做集合运算。
"""
import zipfile
import zlib
import struct
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fwss_reader"))
from fwss_reader import (  # noqa: E402
    MAP_WIDTH, TILE_WIDTH, TILE_HEADER_SIZE, BLOCK_BITMAP_SIZE, BLOCK_SIZE,
    FILENAME_ENCODING, _parse_tile, _bitmap_to_pixels, _decode_filename,
)

GRID = TILE_WIDTH * 64          # 8192，每个 tile 覆盖的网格数


def cells(path) -> set:
    out = set()
    with zipfile.ZipFile(path) as zf:
        for entry in zf.namelist():
            if not (entry.lower().startswith("model/*/") and not entry.endswith("/")):
                continue
            name = Path(entry).name
            if not name:
                continue
            try:
                tile_id = _decode_filename(name)
                tile_x = tile_id % MAP_WIDTH
                tile_y = tile_id // MAP_WIDTH
                for block_x, block_y, bitmap in _parse_tile(zf.read(entry)):
                    base_x = tile_x * GRID + block_x * 64
                    base_y = tile_y * GRID + block_y * 64
                    for px, py in _bitmap_to_pixels(bitmap):
                        out.add((base_x + px, base_y + py))
            except Exception as err:                       # noqa: BLE001
                print(f"  警告: 跳过 {name}: {err}")
    return out
