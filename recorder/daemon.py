"""Single-user local market data recorder. No listening sockets."""
import asyncio
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import sys
import time
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
from feed import SYMBOLS, stream

GIB = 1024 ** 3
MIN_FREE = 5 * GIB
MAX_BYTES = GIB
DB = "recordings.sqlite3"


def capacity(root):
    used = sum(p.stat().st_size for p in root.glob(DB + "*") if p.is_file())
    free = shutil.disk_usage(root).free
    reason = ("可用空間低於 5 GiB" if free < MIN_FREE else
              "錄製庫達 1 GiB 上限" if used >= MAX_BYTES else "")
    return dict(used=used, free=free, reason=reason)


class Recorder:
    def __init__(self, root):
        self.root = root
        self.feed = {s: dict(message="待連線", trades=0, frames=0) for s in SYMBOLS}
        self.trades, self.frames = [], []
        self.db = None

    def open(self):
        if self.db is not None:
            return
        self.db = sqlite3.connect(self.root / DB)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            PRAGMA wal_autocheckpoint=256;
            CREATE TABLE IF NOT EXISTS trades(
                symbol TEXT, id INTEGER, ms INTEGER, exact REAL, signed INTEGER,
                PRIMARY KEY (symbol,id)) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS by_time ON trades(symbol,ms);
            CREATE TABLE IF NOT EXISTS frames(
                symbol TEXT, ms INTEGER, body BLOB,
                PRIMARY KEY (symbol,ms)) WITHOUT ROWID;
        """)

    def emit(self, symbol, kind, row):
        info = self.feed[symbol]
        if kind == "status":
            info.update(row)
        elif kind == "trade":
            signed = row["qty"] if row["side"] == "B" else -row["qty"]
            self.trades.append((symbol, row["id"], row["ms"], row["exact"], signed))
        elif kind == "frame":
            self.frames.append((symbol, row["ms"], zlib.compress(
                json.dumps(row, separators=(",", ":")).encode(), 1)))

    def flush(self):
        if not self.trades and not self.frames:
            return
        added = {s: [0, 0] for s in SYMBOLS}
        with self.db:
            for i, (sql, batch) in enumerate((
                ("INSERT OR IGNORE INTO trades VALUES(?,?,?,?,?)", self.trades),
                ("INSERT OR IGNORE INTO frames VALUES(?,?,?)", self.frames)
            )):
                for row in batch:
                    added[row[0]][i] += self.db.execute(sql, row).rowcount
        for symbol, (t, f) in added.items():
            self.feed[symbol]["trades"] += t
            self.feed[symbol]["frames"] += f
        for s, _, ms, *_ in self.trades:
            self.feed[s]["tradeMs"] = max(self.feed[s].get("tradeMs", 0), ms)
        for s, ms, _ in self.frames:
            self.feed[s]["frameMs"] = ms
        self.trades.clear()
        self.frames.clear()

    def report(self, state, **extra):
        tmp = self.root / ".status.tmp"
        tmp.write_text(json.dumps(dict(pid=os.getpid(), at=time.time(), state=state,
                                       feeds=self.feed, **capacity(self.root), **extra),
                                  ensure_ascii=False))
        tmp.replace(self.root / "status.json")

    async def run(self, stop):
        workers = []
        async def disconnect():
            for task in workers:
                task.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
            workers.clear()
            for info in self.feed.values():
                info.update(state="idle", message="未連線")

        final = "已停止"
        try:
            while not stop.is_set():
                self.flush()
                if capacity(self.root)["reason"]:
                    await disconnect()
                    self.report("已暫停")
                    delay = 30
                else:
                    self.open()
                    if not workers:
                        workers = [asyncio.create_task(stream(s,
                            lambda kind, row, s=s: self.emit(s, kind, row), stop))
                            for s in SYMBOLS]
                    for task in workers:
                        if task.done() and not stop.is_set():
                            task.result()
                            raise RuntimeError("接收程序意外結束")
                    self.report("運行中")
                    delay = 1
                try:
                    await asyncio.wait_for(stop.wait(), delay)
                except TimeoutError:
                    pass
        except Exception as error:
            final = "錄製異常 · " + type(error).__name__
            raise
        finally:
            await disconnect()
            try:
                self.flush()
            finally:
                if self.db:
                    self.db.close()
                self.report(final)


def main(root):
    os.umask(0o077)
    async def run():
        stop = asyncio.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            asyncio.get_running_loop().add_signal_handler(sig, stop.set)
        await Recorder(root).run(stop)

    with (root / "recorder.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        asyncio.run(run())


if __name__ == "__main__":
    main(Path.cwd())
