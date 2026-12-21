# 历史回溯

本目录用于早期数据的离线恢复。日常新增请用[主站「导入 FWSS」](../web/README.md)。旧回溯脚本只补原回溯列表中缺失的记录，不重写已有标签。

把网页时间轴上 20260614 之前的空白补上：从共享目录里的 FWSS 快照回溯出更早的时间节点，
生成每个节点的「经过区县 CSV」和「标签 JSON」，并给网页提供「某个点最早出现在哪一期」的掩码，
让切换节点时轨迹点也跟着回退。

历史回溯使用本机 OpenList 上的坚果云共享目录 `坚果云/Fog of World/Databases`，按 `nodes.py` 中的旧记录读取 **Primary.fwdb** 和 **land-sea.fwdb**。
日常[查找最新 FWSS](../web/README.md#查找最新-fwss) 只查询 **land-sea.fwdb** 最新月份中的最新快照。

## 目录

```
backfill_history/
├── cloud.py           # guest 只读访问 OpenList：列目录 / 下载
├── fwss_cells.py      # .fwss -> 网格坐标 (gx, gy) 集合
├── nodes.py           # 时间节点表（日期 + 选用的快照）
├── points_io.py       # 读取 web/data/points.bin.gz（KZPT）
├── assign_regions.py  # 每个轨迹点属于哪个最细一级行政区（一次性，约 4 分钟）
├── build_nodes.py     # 逐节点统计区域点数 + 每个点最早出现的节点
├── make_history.py    # 生成 history/*.csv 与 add_labels/*_YYYYMMDD.json
├── download_snapshots.py  # 按 nodes.py 的映射把快照重新下载回来
├── snapshots/         # 下载的 .fwss（不入库，含真实轨迹；跑完就删，按需重下）
└── cache/             # 中间结果（不入库）
```

## 节点怎么选

按快照文件的时间戳排序，间隔超过 2 天就切成新的一段，每段取**最后保存的那个文件**作为节点；
同一时刻附近同时有 `Snapshot-` 和 `VicSS-` 时取时间更晚的（VicSS 是回家修正后重新保存的版本）。
20260614 及其之后的节点已经存在，不再重复生成。

## 流程

快照文件不长期保留（161 MB，且可在需要时重下）。`nodes.py` 里记着每个节点对应的
原始路径（库名 + 年月目录 + 带时间戳的文件名），`download_snapshots.py` 据此还原：

```bash
python3 backfill_history/download_snapshots.py --check   # 看缺哪些
python3 backfill_history/download_snapshots.py           # 下载缺的（可加 --only 20261123）
```

然后照旧跑：

```bash
python3 backfill_history/assign_regions.py   # 1. 点 -> 行政区（一次性，结果缓存在 cache/）
python3 backfill_history/build_nodes.py      # 2. 下载快照、逐节点统计、算 firstSeen
python3 backfill_history/make_history.py     # 3. 生成历史 CSV 与标签 JSON
python3 web/build_data.py --skip-points      # 4. 重建网页数据（含 points_first 掩码）
```

## 手工往前挪的轨迹

有两次是手工调整的（快照里第一次出现的时间比实际行程晚）：

- 20260329 那批新增点里，落在一个矩形范围内的**东京、千叶**点，首次出现改到 20260202；
- 同一批里落在另一个矩形范围内的**岐阜、爱知**点，首次出现改到 20260323。

用矩形而不是行政区，是因为有些点在海上或边界外，按边界筛会漏。
两个矩形不重叠，改完之后 20260202–20260323 各期的点数与区域标签也一并补上。

## 硬约束：节点必须单调

后一期出现的行政区**只能是前一期的超集**，标签也**只能升不能降**（住居 > 宿泊 > 訪問 > 接地 > 通過）——
一个人去过的地方只会变多。任何新增节点都必须过这一关：

```bash
python3 backfill_history/check_monotone.py        # 只检查，有问题退出码 1
python3 backfill_history/check_monotone.py --fix  # 把缺失的区域按前一期的标签补回去
```

`make_history.py` 生成完会自动跑一次检查，不通过会报错提示。

## 标签规则

1. 以**原本就存在、手工维护**的那几期（20260614 / 20260714 / 20260728 / 20260919 / 20261009 / 20261116）
   中「比目标日期早的最近一期」为基准，早期日期都用 20260614；不能拿脚本生成的日期互相继承，
   否则某期少了点就会把标签一路删下去，只保留**该节点确实有轨迹点**的区域；
2. `backfill_history/legacy_labels.py` 里手工追加的标签比现存快照更古老，**所有节点都保留**，
   不减少也不降级；
3. 有点但没有显式标签的区域记为「通過」。

降级（宿泊→訪問 这类）没法从快照推断，需要手动改：在网页里切到对应节点、改标签并保存，
保存会同时重写该日期的历史 CSV。

## 轨迹点

原回溯脚本的首次出现时间可转换为 KZFI v2 区间。使用主站追加快照后，`.timeline/` 中的区间同时记录出现与消失，重建时优先于这里的缓存，不要用旧缓存替换主站轨迹。

## 隐私

`snapshots/`、`cache/` 里是**真实轨迹**（.fwss 原文件、格点、每点的区域归属），已在 `.gitignore` 里排除，
任何情况下都不要提交。
