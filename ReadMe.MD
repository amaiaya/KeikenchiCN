# 展示

![行政区等级填色全图](./docs/images/overview.png)

![世界等级与轨迹点数随时间变化](./docs/images/timeline.png)

# 更新主站

每次查找最新 FWSS，先从 OpenList 进入坚果云的 `Fog of World/Databases/land-sea.fwdb/Snapshots/`，按年月找到最新月份，再按文件名时间戳选择最新快照。详见[快照选取规则](web/README.md#查找最新-fwss)。

在已有主站数据的项目根目录启动服务。快照导入需要 NumPy、Shapely 2 和 Matplotlib。

```bash
conda activate geo
python web/serve.py --open
```

在主站顶部点「导入 FWSS」，从本地选择**完整快照**，或通过[本机 OpenList 读取坚果云](web/README.md#在本机读取坚果云)的 `land-sea` 最新快照。核对日期，点「预览变化」。在新增行政区和点位有变化的行政区列表里选择标签，然后点「加入时间轴」。轨迹工作区还可以从坚果云的不同数据库跨目录选取文件，分别导入图层。

如果浏览器不可用，以下命令调用相同的预览和写入逻辑。去掉 `--preview` 后输入节点日期确认写入。

```bash
python update_fwss_with_confirmation.py '合并-20261221T123130+0800.fwss' --preview
```

日常更新只需上述入口。首次构建边界、恢复本地历史和时间轴的说明见[主站使用指南](web/README.md)。原始轨迹和本机标签数据不随 Git 仓库分发。

# 参考
* Fog Machine：https://github.com/CaviarChen/fog-machine
* 中国大陆县区级行政区划：https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov
* 台湾行政区划：https://github.com/ronnywang/twgeojson
* 香港区议会分区：https://opendata.esrichina.hk/datasets/hong-kong-18-districts/
* 澳门堂区分区：https://github.com/ngsiolei/macau-map-data/tree/master/parishes
* 日本市区町村行政区划：https://gist.github.com/four4to6/769a1e2d77ef3f0aed019ef2434d101b
* 朝鲜行政区划：https://github.com/stiles/data/tree/master/north-korea-geography
* 韩国行政区划：https://github.com/southkorea/southkorea-maps/blob/master/kostat/2018/json/skorea-submunicipalities-2018-geo.json
* 越南行政区划：https://gisvn.com/ban-do-hanh-chinh-viet-nam

## 画图流程

导入 FWSS 后，主站和备用命令都会自动刷新上方两张图。也可以运行 `python web/readme_images.py`，从本机主站数据重新生成图片。

用主站已生成的历史 CSV 导出静态图片，省略日期时取最新一期。此脚本不改动历史和等级。

```bash
python gen_vis_keikenchi_map.py --date 20261123
```
