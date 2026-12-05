"""根据每个节点的点数统计，生成历史 CSV 与标签 JSON。

标签规则：
  1. 以 20260614 的标签为基准，只保留「该节点确实有轨迹点」的区域；
  2. resolve_full_names.py 里硬编码的补充标签（比现存快照更古老）+ 手动改过的历史标签，
     在所有节点里都保留，不减少也不降级；
  3. 有轨迹点但没显式标签的区域记为「通過」。
"""
import csv
import json
import re
import sys
from collections import Counter, OrderedDict
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "web"))
import nodes          # noqa: E402
import build_data as bd   # noqa: E402

CACHE = HERE / "cache"
LABEL_CN = ["住居", "宿泊", "訪問", "接地", "通過"]
LABEL_KEY = ["lived", "stayed", "visited", "alighted", "passed"]
# 只用「原本就存在、手工维护」的那几期做基准，避免拿脚本刚生成的日期互相链式继承，
# 否则某个日期少了点就会把标签一路删下去
ORIGINAL_DATES = ["20260614", "20260714", "20260728", "20260919", "20261009", "20261116"]
RESOLVE = ROOT / "add_labels" / "resolve_full_names.py"

# 这些是「比现存快照更古老」的手工标签，所有历史节点都必须保留
FORCED_EXTRA = []


def forced_labels():
    """从 resolve_full_names.py 里抽出手工追加的标签。"""
    src = RESOLVE.read_text(encoding="utf-8")
    out = OrderedDict((k, []) for k in LABEL_KEY)
    for key in LABEL_KEY:
        for m in re.finditer(rf"resolved\['{key}'\]\s*\+=\s*\[(.*?)\]", src, re.S):
            for item in re.findall(r"'([^']+)'", m.group(1)):
                out[key].append(item)
    return out


def base_labels_for(date: str):
    """找一个基准标签集：优先用比它早的最近一期，没有就用最早的一期。"""
    earlier = [d for d in ORIGINAL_DATES if d < date]
    pick = earlier[-1] if earlier else ORIGINAL_DATES[0]
    path = ROOT / "add_labels" / f"add_label_list_fullname_{pick}.json"
    return json.loads(path.read_text(encoding="utf-8")), pick


def main():
    region_paths = (CACHE / "leaf_paths.txt").read_text(encoding="utf-8").splitlines()
    base = None
    forced = forced_labels()
    print("强制保留：", {k: len(v) for k, v in forced.items()})

    # 每个区域 -> 标签文案（显式标签优先）；基准标签按日期在循环里取

    targets = [d for d, _ in nodes.BACKFILL]
    if len(sys.argv) > 1:
        targets = sys.argv[1:]
    for date in targets:
        counts_file = CACHE / f"counts_{date}.npy"
        if not counts_file.exists():
            print(f"  {date}: 还没有点数统计，跳过")
            continue
        counts_full = np.load(counts_file)
        base, base_date = base_labels_for(date)
        has_point = counts_full > 0

        index_of = {p: i for i, p in enumerate(region_paths)}
        labels = OrderedDict((k, []) for k in LABEL_KEY)
        # 基准标签：20260614 有、且这个节点确实有轨迹点
        for key in LABEL_KEY:
            for path in base.get(key, []):
                i = index_of.get(path)
                if i is None:
                    continue
                if has_point[i]:
                    labels[key].append(path)
        # 手工追加的历史标签：所有节点都保留。
        # 同一区域可能在 forced 里出现在多个档位（比如青岛市市南区同时列在 stayed 和 visited），
        # 只保留优先级最高的一档，避免 JSON 里重复出现。
        placed = {x for v in labels.values() for x in v}
        for key in LABEL_KEY:            # LABEL_KEY 已按优先级从高到低排列
            for path in forced.get(key, []):
                if path not in placed:
                    labels[key].append(path)
                    placed.add(path)

        # 用与网页/保存接口一致的「分词子集匹配」把标签落到区域上
        entries = []
        for key, cn in zip(LABEL_KEY, LABEL_CN):
            for name in labels[key]:
                entries.append((tuple(name.split()), bd.LABEL_ORDER.index(key)))
        all_paths = region_paths
        index_of = {p: i for i, p in enumerate(all_paths)}
        per_region = bd.effective_labels(entries, all_paths, index_of)
        label_of = {}
        for i, lab in enumerate(per_region):
            if lab < 5:
                label_of[all_paths[i]] = [bd.LABEL_CN[k] for k in bd.LABEL_ORDER][lab]

        # 与 serve.py 的写法保持一致：有标签、或有轨迹点的区域都写一行
        rows = []
        for i, path in enumerate(region_paths):
            lab = label_of.get(path)
            if lab is None and not has_point[i]:
                continue
            rows.append((path, int(counts_full[i]), lab or "通過"))
        rows.sort(key=lambda r: r[0])

        out_csv = ROOT / "history" / f"经过县区名_base-WGS_path-WGS_{date}.csv"
        with out_csv.open("w", encoding="utf-8", newline="") as fh:
            w = csv.writer(fh, lineterminator="\n")
            w.writerow(["name", "count", "label"])
            for path, cnt, lab in rows:
                # 与已有 CSV 保持一致：点数是 1/10 抽样统计
                w.writerow([path, max(1, round(cnt / 10)) if cnt > 0 else 0, lab])

        out_json = ROOT / "add_labels" / f"add_label_list_fullname_{date}.json"
        out_json.write_text(json.dumps(labels, ensure_ascii=False, indent=4), encoding="utf-8")

        dist = Counter(r[2] for r in rows)
        print(f"  {date}: {len(rows)} 个区域  {dict(dist)}")


if __name__ == "__main__":
    main()
    # 生成完立刻做单调性检查：后一期必须是前一期的父集，且不能降级
    import subprocess
    print()
    rc = subprocess.run([sys.executable, str(HERE / "check_monotone.py")]).returncode
    if rc != 0:
        print("！历史节点不单调。可以运行：python3 backfill_history/check_monotone.py --fix")
        raise SystemExit(rc)
