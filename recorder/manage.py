"""Install, stop and inspect the current user's LaunchAgent, or export local data."""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import gzip
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import zlib

HERE = Path(__file__).resolve().parent
HOME = Path.home()
ROOT = HOME / "Library/Application Support/CME Monitor"
LABEL = "local.cme-monitor.recorder"
PLIST = HOME / "Library/LaunchAgents" / (LABEL + ".plist")
DOMAIN = f"gui/{os.getuid()}"
TARGET = DOMAIN + "/" + LABEL
SCRIPT = ROOT / "runtime/daemon.py"
CTL = "/bin/launchctl"
GIB = 1024 ** 3


def service():
    res = subprocess.run([CTL, "print", TARGET], capture_output=True, text=True)
    if res.returncode:
        if "Could not find service" in res.stderr:
            return None
        raise RuntimeError("無法查詢目前使用者的 launchd 服務")
    if str(PLIST) not in res.stdout or str(SCRIPT) not in res.stdout:
        raise RuntimeError("同名服務不屬於本錄製器，已取消操作")
    return dict(re.findall(r"^\t(state|pid|last exit code) = (.+)$", res.stdout, re.M))


def check_owner():
    if PLIST.is_symlink() or ROOT.is_symlink() or SCRIPT.parent.is_symlink():
        raise RuntimeError("安裝路徑異常")
    if PLIST.exists():
        cfg = plistlib.loads(PLIST.read_bytes())
        if cfg.get("Label") != LABEL or str(SCRIPT) not in cfg.get("ProgramArguments", []):
            raise RuntimeError("保留既有同名設定，未變更")


def status():
    job = service()
    print("登入自啟", "已設定" if PLIST.exists() else "未設定")
    if job is None:
        print("服務未載入")
    else:
        print("服務", job.get("state", "未知"), "· PID", job.get("pid", "—"))
    path = ROOT / "status.json"
    if not path.exists():
        print("尚未收到錄製狀態")
        return
    row = json.loads(path.read_text())
    age = max(0, int(time.time() - row["at"]))
    stale = not job or job.get("pid") != str(row["pid"]) or age > 45
    print("上次紀錄" if stale else "目前狀態", row["state"], row["reason"], f"· {age} 秒前")
    for symbol, info in row["feeds"].items():
        ms = info.get("frameMs")
        frame = datetime.fromtimestamp(ms/1000).strftime("%m-%d %H:%M:%S") if ms else "—"
        print(symbol, info["message"], "· 本次新增", info["trades"], "筆 /",
              info["frames"], "幀 · 最後深度（本機）", frame)
    print(f'錄製庫 {row["used"]/2**20:.1f} / 1024 MiB · 可用 {row["free"]/GIB:.2f} GiB')
    print(ROOT)


def start():
    check_owner()
    if service() is not None:
        status()
        return
    import certifi
    import websockets
    link = Path(sys.executable).with_name("python3.13")
    python = link.readlink() if link.is_symlink() else Path(sys._base_executable)
    if not python.is_absolute():
        python = (link.parent / python).resolve()
    if not python.is_file() or not python.samefile(sys.executable) or python.is_relative_to(HERE.parent):
        raise RuntimeError("請用專案 .venv 的 Python 3.13 執行")
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        stage = Path(d)
        for name in ("daemon.py", "feed.py"):
            shutil.copyfile(HERE / name, stage / name)
        for mod in (certifi, websockets):
            shutil.copytree(Path(mod.__file__).parent, stage / mod.__name__,
                            ignore=shutil.ignore_patterns("__pycache__"))
        subprocess.run([str(python), "-IB", "-c",
                        "import sys;sys.path.insert(0,sys.argv[1]);import daemon;daemon.SYMBOLS",
                        str(stage)], check=True)
        runtime = SCRIPT.parent
        if runtime.exists():
            if not (runtime / ".cme-recorder").is_file():
                raise RuntimeError("保留既有 runtime 目錄，未變更")
            runtime.rename(stage / "old")
        try:
            runtime.mkdir()
            for name in ("daemon.py", "feed.py", "certifi", "websockets"):
                (stage / name).rename(runtime / name)
            (runtime / ".cme-recorder").touch()
        except Exception:
            if runtime.exists():
                runtime.rename(stage / "incomplete")
            if (stage / "old").exists():
                (stage / "old").rename(runtime)
            raise
    cfg = dict(Label=LABEL, ProgramArguments=[str(python), "-IB", str(SCRIPT)],
               WorkingDirectory=str(ROOT), ProcessType="Background", RunAtLoad=True,
               KeepAlive=True, ThrottleInterval=20, ExitTimeOut=20, Umask=0o077)
    with tempfile.NamedTemporaryFile(dir=PLIST.parent, delete=False) as tmp:
        plistlib.dump(cfg, tmp)
    Path(tmp.name).replace(PLIST)
    try:
        subprocess.run([CTL, "bootstrap", DOMAIN, str(PLIST)], check=True)
    except subprocess.CalledProcessError:
        if service() is None:
            PLIST.unlink(missing_ok=True)
        raise
    for _ in range(20):
        time.sleep(.5)
        job = service()
        path = ROOT / "status.json"
        if job and path.exists():
            row = json.loads(path.read_text())
            if str(row["pid"]) == job.get("pid") and (
                    row["reason"] or all(x.get("frames") for x in row["feeds"].values())):
                break
    status()


def stop():
    check_owner()
    if service() is not None:
        subprocess.run([CTL, "bootout", TARGET], check=True)
    PLIST.unlink(missing_ok=True)
    for _ in range(45):
        if service() is None:
            print("背景錄製已停止，已取消登入自啟。保留本機錄製。")
            return
        time.sleep(.5)
    raise RuntimeError("服務仍在退出，請稍後查看狀態")


def export(root, dest, start_ms=None, end_ms=None):
    source = root / "recordings.sqlite3"
    if not source.is_file():
        raise ValueError("找不到錄製庫，請先開始背景錄製")
    with closing(sqlite3.connect(source.as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        latest = max(db.execute(f"SELECT max(ms) FROM {table} WHERE symbol=?", (s,)).fetchone()[0] or 0
                     for s in ("BTCUSDT", "ETHUSDT") for table in ("trades", "frames"))
        end = end_ms if end_ms is not None else latest + 1
        start = start_ms if start_ms is not None else end - 3600000
        if end <= start:
            raise ValueError("結束時間必須晚於開始時間")
        dest.mkdir(parents=True, exist_ok=True)
        total = 0
        with tempfile.NamedTemporaryFile(dir=dest, delete=False) as f:
            tmp = Path(f.name)
        try:
            with gzip.open(tmp, "wt", encoding="utf8", compresslevel=3) as out:
                out.write('CME-Monitor/1\n')
                for symbol in ("BTCUSDT", "ETHUSDT"):
                    for table, columns, count in (("trades","ms,id,exact,signed",1000),
                                                  ("frames","body",60)):
                        cursor = db.execute(f"SELECT {columns} FROM {table} WHERE symbol=? "
                                            "AND ms>=? AND ms<? ORDER BY ms", (symbol,start,end))
                        while batch := cursor.fetchmany(count):
                            if shutil.disk_usage(dest).free < 5 * GIB:
                                raise ValueError("可用空間低於 5 GiB，已中止匯出")
                            total += len(batch)
                            if table == "frames":
                                batch = [json.loads(zlib.decompress(b)) for b, in batch]
                            out.write(json.dumps({"symbol":symbol, table:batch},
                                                 separators=(",", ":"), allow_nan=False)+"\n")
                if not total:
                    raise ValueError("這段時間沒有錄製資料")
                out.write(json.dumps({"records":total})+"\n")
            path = dest / (datetime.now().strftime("Binance-%Y%m%d-%H%M%S-%f.cmerec"))
            tmp.rename(path)
            return path
        finally:
            tmp.unlink(missing_ok=True)


def utc(value):
    return int(datetime.strptime(value, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp()*1000)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["start","status","stop","export"])
    parser.add_argument("--from-utc", type=utc)
    parser.add_argument("--to-utc", type=utc)
    args = parser.parse_args()
    try:
        if args.action == "export":
            print(export(ROOT, HERE.parent / "背景錄製匯出", args.from_utc, args.to_utc))
        else:
            {"start":start, "status":status, "stop":stop}[args.action]()
    except (ValueError, OSError, RuntimeError, sqlite3.Error, subprocess.CalledProcessError) as exc:
        sys.exit(f"操作失敗 · {exc}")
