"""核对标签修改是否落到所有该落的地方。

检查四件事：
  1. 每期的「经过县区 CSV」标签 vs 标签 JSON 解析出来的结果；
  2. 网页读的 web/data/dates.json 是否与标签 JSON 一致；
  3. total_level.json 是否与按当前 CSV/JSON 重算的等级一致；
  4. 相邻节点是否单调（后一期是前一期父集、标签不降级）。

用法：python3 backfill_history/verify_data.py
"""
import csv
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "web"))
import build_data as bd                                    # noqa: E402

HISTORY = ROOT / "history"
LABELS = ROOT / "add_labels"
DATA = ROOT / "web" / "data"
RE_CSV = re.compile(r"经过县区名_base-WGS_path-WGS_(\d{8})\.csv$")
CN = bd.LABEL_CN_REV


def main() -> int:
    manifest = json.loads((DATA / "manifest.json").read_text(encoding="utf-8"))
    datasets = [{"name": ds["name"], "paths": ds["paths"]} for ds in manifest["datasets"]]
    all_paths = [p for ds in datasets for p in ds["paths"]]
    index_of = {p: i for i, p in enumerate(all_paths)}
    token_paths = {}
    for p in all_paths:
        for t in set(p.split()):
            token_paths.setdefault(t, []).append(p)

    problems = 0
    dates = []
    for f in HISTORY.glob("经过县区名_base-WGS_path-WGS_*.csv"):
        m = RE_CSV.search(f.name)
        if m:
            dates.append(m.group(1))
    dates.sort()
    web = json.loads((DATA / "dates.json").read_text(encoding="utf-8"))

    for date in dates:
        # ---- 1. CSV 与标签 JSON ----
        jp = LABELS / f"add_label_list_fullname_{date}.json"
        if not jp.exists():
            print(f"{date}: ✗ 缺少标签 JSON")
            problems += 1
            continue
        data = json.loads(jp.read_text(encoding="utf-8"))
        entries = []
        for label in bd.LABEL_ORDER:
            for name in data.get(label, []):
                entries.append((tuple(name.split()), bd.LABEL_ORDER.index(label)))
        eff = bd.effective_labels(entries, all_paths, index_of)

        rows = list(csv.DictReader((HISTORY / f"经过县区名_base-WGS_path-WGS_{date}.csv").open(encoding="utf-8")))
        bad = 0
        seen = set()
        for row in rows:
            name = (row.get("name") or "").strip()
            idx = index_of.get(name)
            if idx is None:
                continue
            seen.add(idx)
            want = eff[idx]
            if want == 5:
                want = bd.LABEL_ORDER.index("passed") if int(float(row.get("count") or 0)) > 0 else 5
            want_key = bd.LABEL_ORDER[want] if want < 5 else ""
            got_key = CN.get((row.get("label") or "").strip(), "")
            if got_key != want_key:
                bad += 1
                if bad <= 3:
                    print(f"{date}: ✗ {name}  CSV={row.get('label') or '空'}  JSON→{bd.LABEL_CN[want_key] if want_key else '未踏'}")
        # JSON 里有标签、CSV 里却没有这一行
        missing = [all_paths[i] for i in range(len(all_paths))
                   if eff[i] < 5 and i not in seen]
        if missing:
            bad += len(missing)
            print(f"{date}: ✗ JSON 里的 {len(missing)} 个标签在 CSV 中没有对应行，例如 {missing[:3]}")

        # 冗余的「显式 通過」：有点数、去掉也不影响结果的条目（以前出过一次，纯属噪音）
        extra_passed = [n for n in data.get("passed", [])
                        if int(float(dict((r["name"], r["count"]) for r in rows).get(n) or 0)) > 0
                        and n not in {x for k in bd.LABEL_ORDER[:-1] for x in data.get(k, [])}]
        if len(extra_passed) > 20:
            print(f"{date}: ⚠ 标签 JSON 里有 {len(extra_passed)} 条多余的「通過」条目（不影响显示，可清理）")

        # ---- 2. web/data/dates.json ----
        web_entries = {(n, l) for n, l in web[date]["entries"]}
        want_entries = {(n, bd.LABEL_ORDER.index(l)) for l in bd.LABEL_ORDER for n in data.get(l, [])}
        if web_entries != want_entries:
            bad += 1
            print(f"{date}: ✗ web/data/dates.json 与标签 JSON 不一致（{len(web_entries)} vs {len(want_entries)} 条）")

        if bad == 0:
            print(f"{date}: ok")
        problems += bad

    # ---- 3. total_level.json ----
    computed = bd.build_dates(datasets, all_paths)
    total = {int(e["date"]): e for e in json.loads((ROOT / "total_level.json").read_text(encoding="utf-8"))}
    for date in dates:
        c = computed[date]["levels"]["world"][0]
        t = total.get(int(date), {}).get("world", [None])[0]
        if c != t:
            problems += 1
            print(f"{date}: ✗ total_level.json = {t}，按当前数据应为 {c}")

    # ---- 4. 单调性 ----
    rc = __import__("subprocess").run([sys.executable, str(ROOT / "backfill_history" / "check_monotone.py")],
                                      capture_output=True, text=True)
    print()
    print(rc.stdout.strip().splitlines()[-1] if rc.stdout.strip() else "")
    if rc.returncode != 0:
        problems += 1

    print()
    print("全部一致" if problems == 0 else f"发现 {problems} 处问题")
    return 0 if problems == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
