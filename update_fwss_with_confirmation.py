#!/usr/bin/env python3
"""当浏览器不可用时，调用和网页完全相同的预览与保存流程。"""
import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / 'web'))
from snapshots import Preview
from build_data import LABEL_CN, LABEL_ORDER


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('file', type=Path, help='完整 .fwss 快照')
    parser.add_argument('--date', help='节点日期 YYYYMMDD，默认从文件名读取')
    parser.add_argument('--label', action='append', default=[], metavar='完整行政区名=标签')
    parser.add_argument('--preview', action='store_true', help='只预览，不写入')
    args = parser.parse_args()
    match = re.search(r'(20\d{6})T\d{6}', args.file.name) or re.search(r'(20\d{6})', args.file.name)
    day = args.date or (match and match.group(1))
    candidate = Preview(args.file.read_bytes(), day)
    info = candidate.summary
    print(f"{info['previous']} → {day}，本期 {info['total']:,} 点，新增 {info['added']:,}")
    rows = {r['path']: r for r in info['regions']}
    for row in rows.values():
        if row['group'] == 'new':
            print(f"新增 {row['path']}，{row['count']} 点")
        elif row['group'] == 'changed':
            print(f"变化 {row['path']}，本期 {row['count']} 点（+{row['added']} / -{row['removed']}）")
    edits = {}
    labels = [LABEL_CN[k] for k in LABEL_ORDER]
    for item in args.label:
        path, _, name = item.rpartition('=')
        if path not in rows or name not in labels or labels.index(name) > rows[path]['label']:
            parser.error(f'请使用已到访的完整行政区名和不低于上期的标签：{item}')
        edits[path] = labels.index(name)
    level = info['level'] + sum(rows[p]['label'] - lab for p, lab in edits.items())
    print(f"世界等级 {info['previousLevel']} → {level}")
    if args.preview:
        return
    if input('输入节点日期确认追加，其他输入取消：').strip() == day:
        result = candidate.commit(edits)
        print(f"已加入时间轴，世界等级 {result['level']}")
    else:
        print('已取消')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, EOFError) as error:
        raise SystemExit(str(error))
