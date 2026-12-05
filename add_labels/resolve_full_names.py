import json
import csv
import argparse
import re
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent.parent


def parse_args():
    parser = argparse.ArgumentParser(description="将手动短名称标签解析为行政区全称")
    parser.add_argument('--date', required=True, help='日期 YYYYMMDD')
    parser.add_argument('--csv', default=str(PROJECT_DIR / '经过县区名_base-WGS_path-WGS.csv'), help='gen 脚本生成的初步县区 CSV')
    parser.add_argument('--input', default=str(PROJECT_DIR / 'add_labels' / 'add_label_list.json'), help='手动维护的短名称标签 JSON')
    parser.add_argument('--output', default=None, help='输出 fullname JSON；默认按日期写入 add_labels')
    args = parser.parse_args()
    if not re.fullmatch(r'20\d{6}', args.date):
        raise ValueError(f"日期必须是 YYYYMMDD: {args.date}")
    return args


args = parse_args()
CSV_FILE = Path(args.csv)
JSON_FILE = Path(args.input)
OUTPUT_FILE = Path(args.output or PROJECT_DIR / 'add_labels' / f"add_label_list_fullname_{args.date}.json")

# Load all full names from CSV
full_names = []
with CSV_FILE.open(encoding="utf-8") as f:
    reader = csv.DictReader(f)
    for row in reader:
        full_names.append(row["name"])

def find_matches(short_name):
    """Find all full names whose token suffix matches the short_name tokens."""
    short_tokens = short_name.split()
    n = len(short_tokens)
    return [fn for fn in full_names if fn.split()[-n:] == short_tokens]

with JSON_FILE.open(encoding="utf-8") as f:
    data = json.load(f)

all_unique = True
resolved = {}

for list_name, items in data.items():
    print(f"\n=== {list_name} ===")
    resolved[list_name] = []
    for item in items:
        matches = find_matches(item)
        if len(matches) == 0:
            print(f"  [未找到] {item}")
            all_unique = False
            resolved[list_name].append(item)
        elif len(matches) == 1:
            print(f"  {item} -> {matches[0]}")
            resolved[list_name].append(matches[0])
        else:
            print(f"  [多重匹配] {item}:")
            for m in matches:
                print(f"    - {m}")
            all_unique = False
            resolved[list_name].append(item)

resolved['stayed'] += [
    '西安市 长安区',
    '山东省 青岛市 市南区',
    '河南省 焦作市 修武县',
]

resolved['visited'] += [
    # 2016?西工大活动后
    '陕西省 西安市 莲湖区',
    '陕西省 西安市 新城区',
    '陕西省 西安市 碑林区',
    '陕西省 西安市 雁塔区',
    # 清明上河园，和云台山一起去
    '河南省 开封市 龙亭区',
    '辽宁省 大连市 旅顺口区',
    '辽宁省 大连市 沙河口区',
    '山东省 威海市 荣成市',
    '山东省 威海市 环翠区',
    '山东省 日照市 东港区',
    # 青岛市市南区已在 stayed 里（住宿过），这里不再重复列，
    # 否则会在 fullname JSON 里同时出现在两档
    '山东省 青岛市 黄岛区',
    '山东省 济南市 莱芜区',
    '山东省 济南市 历下区',
    '山东省 泰安市 东平县',
    '江苏省 连云港市 海州区',
    '河北省 沧州市 吴桥县',
# 2018
    '甘肃省 张掖市 肃南裕固族自治县',
    '甘肃省 张掖市 临泽县',
    '青海省 西宁市 湟中区',
    '青海省 海南藏族自治州 共和县',
    '山东省 泰安市 岱岳区',
    '山东省 菏泽市 牡丹区',
    '山东省 枣庄市 台儿庄区',
    '山东省 潍坊市 奎文区',
    '山东省 菏泽市 牡丹区',
# 2020海南
    '海南省 保亭黎族苗族自治县 保亭黎族苗族自治县',
]
resolved['alighted'] += [
    '辽宁省 大连市 甘井子区'
]
resolved['passed'] += [
    '山东省 青岛市 市北区',
    '山东省 青岛市 李沧区',
    '山东省 青岛市 胶州市',
    '山东省 青岛市 城阳区',
    '山东省 潍坊市 诸城市',
    '山东省 临沂市 沂水县',
    '山东省 淄博市 沂源县',
    '山东省 济南市 钢城区',
    '山东省 泰安市 肥城市',
# 去潍坊
    '山东省 淄博市 博山区',
    '山东省 淄博市 淄川区',
    '山东省 淄博市 周村区',
    '山东省 淄博市 张店区',
    '山东省 淄博市 临淄区',
    '山东省 潍坊市 青州市',
    '山东省 潍坊市 寿光市',
    '山东省 潍坊市 昌乐县',
    '山东省 潍坊市 潍城区',
# 去菏泽
    '山东省 济宁市 梁山县',
    '山东省 菏泽市 郓城县',
# 去日照
    '山东省 泰安市 新泰市',
    '山东省 临沂市 沂南县',
    '山东省 日照市 莒县',
    '山东省 日照市 岚山区',
    '山东省 日照市 五莲县',
# 去连云港
    '山东省 临沂市 河东区',
    '山东省 临沂市 莒南县',
    '山东省 临沂市 临沭县',
    '江苏省 连云港市 赣榆区',
    '江苏省 连云港市 连云区',
# 去威海刘公岛
    '山东省 青岛市 即墨区',
    '山东省 烟台市 莱阳市',
    '山东省 烟台市 海阳市',
    '山东省 威海市 乳山市',
    '山东省 威海市 文登区',
# 去河北吴桥
    '山东省 济南市 市中区',
    '山东省 德州市 齐河县',
    '山东省 德州市 禹城市',
    '山东省 德州市 平原县',
    '山东省 德州市 陵城区',
    '山东省 德州市 德城区',
# 2018西北
    '青海省 西宁市 城中区',
    '青海省 西宁市 湟源县',
]

seen = set()
for list_name in list(data.keys()):
    new_list = []
    for v in resolved[list_name]:
        if v in seen:
            # skip duplicate in later list
            continue
        new_list.append(v)
        seen.add(v)
    resolved[list_name] = new_list

print()
if all_unique:
    print("所有元素均唯一匹配，正在保存全称 JSON...")
    for list_name in resolved:
        resolved[list_name] = sorted(resolved[list_name])
    with OUTPUT_FILE.open("w", encoding="utf-8") as f:
        json.dump(resolved, f, ensure_ascii=False, indent=4)
    print(f"已保存至 {OUTPUT_FILE}")
else:
    print("存在未匹配或多重匹配项，未保存新 JSON。请先解决上述问题。")
