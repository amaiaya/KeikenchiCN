"""检查历史节点是否单调：后一期的行政区不能比前一期的少，也不能降级。

规则（用户强调过的硬约束）：
  · 一个人去过的地方只会变多，所以后一期出现的行政区集合必须是前一期的超集；
  · 标签优先级只能升不能降（住居 > 宿泊 > 訪問 > 接地 > 通過）。

以 history/ 下的「经过县区名」CSV 为准，因为它们就是网页与 total_level.json 的数据源。

用法：
    python3 backfill_history/check_monotone.py        # 有问题时退出码 1
"""
import csv
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HISTORY = ROOT / "history"
NAME_RE = re.compile(r"经过县区名_base-WGS_path-WGS_(\d{8})\.csv$")

PRIORITY = {"住居": 5, "宿泊": 4, "訪問": 3, "接地": 2, "通過": 1, "": 0}


def load(path: Path) -> dict:
    out = {}
    with path.open(encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            name = (row.get("name") or "").strip()
            if not name:
                continue
            label = (row.get("label") or "").strip()
            count = int(float(row.get("count") or 0))
            # 只有「有点或有标签」的区域才算出现过
            if count > 0 or label:
                out[name] = (label, count)
    return out


def repair(dated) -> int:
    """把后一期缺失的区域补回去（沿用前一期的标签，点数取 max(1, 前一期点数)）。"""
    fixed = 0
    prev = load(dated[0][1])
    for date, path in dated[1:]:
        cur = load(path)
        missing = {n: prev[n] for n in prev if n not in cur}
        # 降级也一起修：后一期的标签至少要和前一期一样高
        for n, (label, count) in prev.items():
            if n in cur and PRIORITY[cur[n][0]] < PRIORITY[label]:
                cur[n] = (label, count)
                missing[n] = (label, count)
        if missing:
            rows = []
            with path.open(encoding="utf-8") as fh:
                reader = csv.DictReader(fh)
                fieldnames = reader.fieldnames or ["name", "count", "label"]
                rows = list(reader)
            existing_names = {r["name"] for r in rows}
            for name, (label, count) in missing.items():
                if name in existing_names:
                    for r in rows:
                        if r["name"] == name:
                            r["label"] = label
                            if int(float(r.get("count") or 0)) <= 0:
                                r["count"] = max(1, count)
                            break
                else:
                    rows.append({"name": name, "count": max(1, count), "label": label})
            rows.sort(key=lambda r: r["name"])
            with path.open("w", encoding="utf-8", newline="") as fh:
                w = csv.DictWriter(fh, fieldnames=fieldnames, lineterminator="\n")
                w.writeheader()
                w.writerows(rows)
            fixed += len(missing)
            print(f"  补入 {date}: " + "、".join(missing))
            cur = load(path)
        prev = cur
    return fixed


def main() -> int:
    files = sorted((HISTORY.glob("经过县区名_base-WGS_path-WGS_*.csv")))
    dated = []
    for f in files:
        m = NAME_RE.search(f.name)
        if m:
            dated.append((m.group(1), f))
    dated.sort()
    if len(dated) < 2:
        print("历史节点不足两个，无需检查")
        return 0

    if "--fix" in sys.argv:
        n = repair(dated)
        print(f"补齐了 {n} 个缺失区域\n")
        dated = sorted((m.group(1), f) for f in HISTORY.glob("经过县区名_base-WGS_path-WGS_*.csv")
                       for m in [NAME_RE.search(f.name)] if m)

    problems = 0
    prev_date, prev_path = dated[0]
    prev = load(prev_path)
    print(f"{prev_date}: {len(prev)} 个区域")
    for date, path in dated[1:]:
        cur = load(path)
        lost = [n for n in prev if n not in cur]
        if lost:
            problems += len(lost)
            print(f"  ✗ {prev_date} -> {date}: 少了 {len(lost)} 个区域")
            for n in lost[:5]:
                print(f"      - {n}")
        worse = [(n, prev[n][0], cur[n][0]) for n in prev
                 if n in cur and PRIORITY[cur[n][0]] < PRIORITY[prev[n][0]]]
        if worse:
            problems += len(worse)
            print(f"  ✗ {prev_date} -> {date}: {len(worse)} 个区域降级")
            for n, a, b in worse[:5]:
                print(f"      - {n}: {a} -> {b}")
        print(f"{date}: {len(cur)} 个区域" + ("" if not lost and not worse else "  ← 有问题"))
        prev_date, prev = date, cur

    if problems:
        print(f"\n共 {problems} 处违反单调性")
        return 1
    print("\n全部节点单调：后一期都是前一期父集，且没有降级")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
