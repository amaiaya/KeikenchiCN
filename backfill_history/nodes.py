"""回溯节点：日期 + 选用的快照（同一天多个文件时取最后保存的那个，VicSS 与 Snapshot 临近时取时间更晚的）。"""

NODES = [
    # 2025-12 ~ 2026-06：Primary 库
    ("20251225", "/Primary.fwdb/Snapshots/2025/12 DEC/Snapshot-20251225T220225+0800.fwss"),
    ("20251229", "/Primary.fwdb/Snapshots/2025/12 DEC/VicSS-20251229T001519+0800.fwss"),
    ("20260104", "/Primary.fwdb/Snapshots/2026/01 JAN/Snapshot-20260104T211457+0800.fwss"),
    ("20260108", "/Primary.fwdb/Snapshots/2026/01 JAN/VicSS-20260108T005257+0800.fwss"),
    ("20260110", "/Primary.fwdb/Snapshots/2026/01 JAN/VicSS-20260110T214905+0800.fwss"),
    ("20260114", "/Primary.fwdb/Snapshots/2026/01 JAN/VicSS-20260114T222513+0800.fwss"),
    ("20260118", "/Primary.fwdb/Snapshots/2026/01 JAN/VicSS-20260118T231220+0800.fwss"),
    ("20260125", "/Primary.fwdb/Snapshots/2026/01 JAN/VicSS-20260125T085825+0800.fwss"),
    ("20260130", "/Primary.fwdb/Snapshots/2026/01 JAN/Snapshot-20260130T201728+0800.fwss"),
    ("20260202", "/Primary.fwdb/Snapshots/2026/02 FEB/国内补全VicSS-20260202T124406+0800.fwss"),
    ("20260205", "/Primary.fwdb/Snapshots/2026/02 FEB/VicSS-20260205T214037+0800.fwss"),
    ("20260209", "/Primary.fwdb/Snapshots/2026/02 FEB/VicSS-20260209T201645+0800.fwss"),
    ("20260213", "/Primary.fwdb/Snapshots/2026/02 FEB/Snapshot-20260213T101236+0800.fwss"),
    ("20260216", "/Primary.fwdb/Snapshots/2026/02 FEB/Snapshot-20260216T135302+0800.fwss"),
    ("20260222", "/Primary.fwdb/Snapshots/2026/02 FEB/Snapshot-20260222T145435+0800.fwss"),
    ("20260227", "/Primary.fwdb/Snapshots/2026/02 FEB/VicSS-20260227T081424+0800.fwss"),
    ("20260309", "/Primary.fwdb/Snapshots/2026/03 MAR/VicSS-20260309T091352+0800.fwss"),
    ("20260323", "/Primary.fwdb/Snapshots/2026/03 MAR/国内-VicSS-20260323T091116+0800.fwss"),
    ("20260329", "/land-sea.fwdb/Snapshots/2026/03 MAR/Snapshot-20260329T181321+0800.fwss"),
    # 2026-04 ~ 2026-06：land-sea 库
    ("20260407", "/land-sea.fwdb/Snapshots/2026/04 APR/Snapshot-20260407T193947+0800.fwss"),
    ("20260413", "/land-sea.fwdb/Snapshots/2026/04 APR/Snapshot-20260413T005444+0800.fwss"),
    ("20260419", "/land-sea.fwdb/Snapshots/2026/04 APR/VicSS-20260419T221438+0800.fwss"),
    ("20260428", "/land-sea.fwdb/Snapshots/2026/04 APR/VicSS-20260428T222120+0800.fwss"),
    ("20260502", "/land-sea.fwdb/Snapshots/2026/05 MAY/VicSS-20260502T075918+0800.fwss"),
    ("20260510", "/land-sea.fwdb/Snapshots/2026/05 MAY/VicSS-20260510T215011+0800.fwss"),
    ("20260519", "/land-sea.fwdb/Snapshots/2026/05 MAY/Snapshot-20260519T085633+0800.fwss"),
    ("20260601", "/land-sea.fwdb/Snapshots/2026/06 JUN/VicSS-20260601T003721+0800.fwss"),
    ("20260608", "/land-sea.fwdb/Snapshots/2026/06 JUN/VicSS-20260608T010308+0800.fwss"),
    # 已有节点（不重写 CSV，只用来算 firstSeen）
    ("20260614", "/land-sea.fwdb/Snapshots/2026/06 JUN/Snapshot-20260613T202007+0800.fwss"),
    ("20260620", "/land-sea.fwdb/Snapshots/2026/06 JUN/VicSS-20260620T214811+0800.fwss"),
    ("20260714", "/land-sea.fwdb/Snapshots/2026/07 JUL/Snapshot-20260714T093337+0800.fwss"),
    ("20260728", "/land-sea.fwdb/Snapshots/2026/07 JUL/Snapshot-20260728T165553+0800.fwss"),
    ("20260919", "/land-sea.fwdb/Snapshots/2026/09 SEP/VicSS-20260919T224821+0800.fwss"),
    ("20260927", "/land-sea.fwdb/Snapshots/2026/09 SEP/VicSS-20260927T185136+0800.fwss"),
    ("20261009", "/land-sea.fwdb/Snapshots/2026/10 OCT/Snapshot-20261009T211416+0800.fwss"),
    ("20261116", "/land-sea.fwdb/Snapshots/2026/11 NOV/Snapshot-20261116T130034+0800.fwss"),
    ("20261123", "/land-sea.fwdb/Snapshots/2026/11 NOV/VicSS-20261123T215932+0800.fwss"),
]

# 这些日期的历史 CSV/标签本来就存在，回溯脚本不再重写
EXISTING = {"20260614", "20260714", "20260728", "20260919", "20261009", "20261116",
            "20260620", "20260927", "20261123"}
BACKFILL = [n for n in NODES if n[0] not in EXISTING]
