"""按 nodes.py 的映射，把回溯用的 .fwss 快照从共享目录重新下载回来。

本地保存时会统一改名成 `<日期>.fwss`，原始文件名（含时间戳、Primary/land-sea 库名、
以及「国内补全」「国内」这些前缀）只记录在 nodes.py 里。这个脚本就是靠那份映射还原：

    python3 backfill_history/download_snapshots.py --list      # 只看映射，不下载
    python3 backfill_history/download_snapshots.py --check     # 看本地缺哪些
    python3 backfill_history/download_snapshots.py             # 下载缺的
    python3 backfill_history/download_snapshots.py --only 20261123

下载后的文件放在 backfill_history/snapshots/<日期>.fwss（该目录不入库，含真实轨迹）。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import cloud   # noqa: E402
import nodes   # noqa: E402

SNAP = HERE / "snapshots"


def local_path(date: str) -> Path:
    return SNAP / f"{date}.fwss"


def cmd_list() -> int:
    print(f"{'日期':10s} {'本地':4s} {'大小':>9s}  原始路径")
    for date, remotes in nodes.NODES:
        p = local_path(date)
        size = f"{p.stat().st_size / 1e6:8.1f}M" if p.exists() else "       -"
        state = "有" if p.exists() else "缺"
        print(f"{date:10s} {state:4s} {size}  {remotes}")
    return 0


def cmd_check() -> int:
    missing = [d for d, _ in nodes.NODES if not local_path(d).exists()]
    if not missing:
        print(f"全部 {len(nodes.NODES)} 个节点快照都在本地。")
        return 0
    print(f"本地缺少 {len(missing)} / {len(nodes.NODES)} 个：")
    for d in missing:
        print("  ", d)
    print("\n运行 python3 backfill_history/download_snapshots.py 可补全。")
    return 1


def verify_remote(date: str, remote: str) -> bool:
    """确认远端确实有这份文件，避免名字写错时静默下载到 404 页面。"""
    parent, name = remote.rsplit("/", 1)
    try:
        items = cloud.ls(parent)
    except Exception as err:            # 共享目录没开时直接报错退出，别写坏文件
        print(f"  ! 列目录失败（{parent}）：{err}")
        raise
    return any(i.get("name") == name for i in items)


def cmd_download(only: str | None) -> int:
    SNAP.mkdir(parents=True, exist_ok=True)
    targets = [(d, r) for d, r in nodes.NODES if only is None or d == only]
    if not targets:
        print(f"nodes.py 里没有日期 {only}")
        return 1
    done = skipped = 0
    for date, remote in targets:
        dest = local_path(date)
        if dest.exists():
            skipped += 1
            print(f"  跳过 {date}（已存在 {dest.stat().st_size / 1e6:.1f} MB）")
            continue
        if not verify_remote(date, remote):
            print(f"  ! 远端不存在：{remote}")
            continue
        print(f"  下载 {date} <- {remote}")
        cloud.download(remote, dest)
        print(f"     -> {dest.name} {dest.stat().st_size / 1e6:.1f} MB")
        done += 1
    print(f"完成：下载 {done} 个，跳过 {skipped} 个。")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--list", action="store_true", help="只打印映射表")
    parser.add_argument("--check", action="store_true", help="检查本地缺哪些")
    parser.add_argument("--only", help="只处理某个日期（YYYYMMDD）")
    args = parser.parse_args()
    if args.list:
        return cmd_list()
    if args.check:
        return cmd_check()
    return cmd_download(args.only)


if __name__ == "__main__":
    raise SystemExit(main())
