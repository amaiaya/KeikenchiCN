"""访问本机 AList/OpenList 上的共享目录（guest 只读）。

目录里是迷雾世界的各个 .fwdb，结构：
    <db>.fwdb/Snapshots/<年>/<月 英文缩写>/<快照>.fwss
"""
import json
import subprocess
from pathlib import Path

BASE = "http://127.0.0.1:5244"
ROOT = "/"          # guest 的基础路径就是 Databases，所以这里是它的根


def _call(endpoint: str, body: dict) -> dict:
    out = subprocess.run(
        ["curl", "-sS", "-m", "60", "--noproxy", "*", "-X", "POST",
         "-H", "Content-Type: application/json", "-d", json.dumps(body),
         BASE + endpoint],
        capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def ls(path: str, per_page: int = 200) -> list:
    data = (_call("/api/fs/list", {"path": path, "password": "", "page": 1,
                                   "per_page": per_page, "refresh": False}).get("data") or {})
    return data.get("content") or []


def files(db: str) -> list:
    """列出某个 fwdb 里的所有快照：[(日期, 文件名, 路径, 大小)]"""
    out = []
    base = f"/{db}/Snapshots"
    for year in ls(base):
        if not year.get("is_dir"):
            continue
        for month in ls(f"{base}/{year['name']}"):
            if not month.get("is_dir"):
                continue
            for f in ls(f"{base}/{year['name']}/{month['name']}"):
                if f.get("is_dir"):
                    continue
                name = f["name"]
                date = ""
                for i in range(len(name) - 8):
                    chunk = name[i:i + 8]
                    if chunk.isdigit() and chunk.startswith("20"):
                        date = chunk
                        break
                out.append((date, name, f"{base}/{year['name']}/{month['name']}/{name}",
                            f.get("size", 0)))
    out.sort()
    return out


def download(path: str, dest: Path) -> Path:
    url = _call("/api/fs/get", {"path": path, "password": ""})["data"]["raw_url"]
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["curl", "-sSL", "-m", "600", "--noproxy", "*", "-o", str(dest), url],
                   check=True)
    return dest
