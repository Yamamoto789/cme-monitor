"""Build a standalone local ESZ5 replay from the beginning of Databento's public sample."""
import argparse
import csv
from decimal import Decimal
import hashlib
from pathlib import Path
import json
import subprocess

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SOURCE = "https://hist.databento.com/v0/dataset/sample/download/glbx.mdp3/mbo?sample_type=futures"
DIGEST = "b13b2b3fca7bb4f8e12fc02b5f827bcee569cafea68453b09515c65387161db9"
CACHE = ROOT / ".local-data/sample.csv"


def fetch():
    # Service returns a large streamed CSV even for Range requests. Stop after the excerpt.
    CACHE.parent.mkdir(exist_ok=True)
    with subprocess.Popen(["curl", "--fail", "--silent", "--show-error", "--max-time", "90",
                           "--proto", "=https", SOURCE], stdout=subprocess.PIPE) as proc:
        try:
            data = bytearray()
            for _ in range(100001):
                line = proc.stdout.readline(1024)
                if not line.endswith(b"\n"):
                    raise ValueError("Truncated or unexpected response")
                data.extend(line)
        finally:
            proc.terminate()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        raise ValueError("Databento sample changed. Review before using.")
    CACHE.write_bytes(data)


def read_events():
    if hashlib.sha256(CACHE.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Sample checksum mismatch")
    with CACHE.open(newline="") as f:
        for row in csv.DictReader(f):
            ts = row["ts_recv"]
            if ts[:10] != "2025-09-22" or row["symbol"] != "ESZ5" or row["instrument_id"] != "294973":
                raise ValueError("Unexpected feed")
            tick = Decimal(row["price"] or "0") * 4
            if tick != int(tick):
                raise ValueError("Off tick")
            ms = (int(ts[11:13])*3600 + int(ts[14:16])*60 + int(ts[17:19]))*1000 + int(ts[20:23])
            yield [ms, row["action"], row["side"], int(tick), int(row["size"]),
                   row["order_id"], int(row["flags"])]


def template():
    html = (HERE / "view.html").read_text().replace("/* IDENTIFY STYLES */", (HERE / "identify.css").read_text())
    html = html.replace("/* TERMINAL STYLES */", (HERE / "terminal.css").read_text())
    for name in ("flow","history","store","analytics","metrics","detectors","studies","engine","binance","contracts","charts","grid-renderer","footprint","navigation","overlays","chart-tools","layers","desk","panes","workspace","archive","agent","tick-range","online","day-tape","day-depth","l2-book","l2-analysis","l2-panel","trade-behaviors","event-study","behavior-panel","day","month","continuous","wall-flow","identify","signal-check","level-flow","sequence","dom-flow","joint","historical-depth","depth-window","depth-history","mbp-signals","live-scenarios","live-forward","live-panel","mbp-panel","inline-dom","smart-dom","terminal","futures","pro-desk","conditions","mbo-lab","focus","dxfeed","app"):
        html = html.replace(f"/* {name.upper()} */", (HERE / f"{name}.js").read_text())
    return html


def build(online=False, pages=False):
    online = online or pages
    if online:
        events = []
    else:
        events = list(read_events())
    if not online and (len(events) != 100000 or events[0][1] != "R" or not events[-1][-1] & 128
            or any(a[0]>b[0] for a,b in zip(events, events[1:]))):
        raise ValueError("Incomplete or unordered sample")
    html = template()
    payload = json.dumps(events, separators=(",", ":")).replace("<", "\\u003c")
    html = html.replace("/* EVENTS */", payload)
    sample = CACHE.parent / "um-midnight.json"
    rows = json.loads(sample.read_text()) if not online and sample.exists() else []
    html = html.replace("/* MIDNIGHT */", json.dumps(rows, separators=(",", ":")).replace("<", "\\u003c"))
    dest = ROOT / "CME Monitor.html"
    if online:
        import re
        dest = ROOT / ('dist/index.html' if pages else 'cme-online/dist/index.html')
        dest.parent.mkdir(parents=True, exist_ok=True)
        html = html.replace('<html lang="zh-Hant">','<html lang="zh-Hant" class="hosted">')
        html, removed = re.subn(r'<option value="cme">[^<]*</option>', '', html)
        if removed != 1:
            raise ValueError("Could not isolate the offline CME option")
        html = html.replace('ESZ5','BTCUSDT').replace('2025-09-22','最近 30 日')
        html = html.replace('重新開啟仍預設離線。','重新開啟會向 Binance 讀取最近 30 日行情。')
        html = re.sub(r'<p><strong>(?:119 口案例|本機行情庫|切換來源|事件回測|條件研究|偵測設定|時段與儲存|DOM|量／Δ 與雙圖|AVWAP|熱圖|成交分佈|下方訂單流事件表)</strong>.*?</p>', '', html)
        html = re.sub(r"\$\('example'\).onclick=.*?\n}", '', html, flags=re.S)
        html = html.replace('追蹤 119 口','範例')
        html = html.replace('點「逐單分析」可查 ID、配對與跨檔事件。','')
        if '64155559' in html or 'ESZ5' in html or '2025-09-22' in html:
            raise ValueError('Unexpected local example in hosted build')
    dest.write_text(html)
    print(dest, len(events), "records")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--fetch", action="store_true", help="Download public sample excerpt if absent")
    parser.add_argument('--online', action='store_true', help='Build the Binance hosted demo only')
    parser.add_argument('--pages', action='store_true', help='Build the Binance GitHub Pages demo only')
    args = parser.parse_args()
    if not (args.online or args.pages) and args.fetch and not CACHE.exists():
        fetch()
    build(args.online, args.pages)
