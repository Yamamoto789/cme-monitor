import asyncio
import gzip
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import daemon
import manage

BTC, ETH = daemon.SYMBOLS
MS = 1798462861000


def trade(n, side="B"):
    return dict(id=n, ms=MS+n, side=side, exact=1300.52, qty=120)


class RecorderTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.rec = daemon.Recorder(self.root)
        patch = mock.patch.object(daemon.shutil, 'disk_usage', return_value=mock.Mock(free=8*daemon.GIB))
        patch.start()
        self.addCleanup(patch.stop)

    def test_restart_dedup_export_range(self):
        r = self.rec
        r.open()
        r.emit(BTC, "trade", trade(2, 'A'))
        r.emit(BTC, "trade", trade(1))
        r.emit(ETH, "trade", trade(1))
        r.emit(BTC, "frame", dict(ms=MS+2, levels=[["B1300",12]]))
        r.flush()
        r.db.close()
        r = daemon.Recorder(self.root)
        r.open()
        self.addCleanup(r.db.close)
        r.emit(BTC, "trade", trade(2, 'A'))
        r.emit(BTC, "trade", trade(3))
        r.emit(BTC, "frame", dict(ms=MS+2, levels=[]))
        r.flush()
        self.assertEqual(r.feed[BTC]['trades'], 1)
        self.assertEqual(r.feed[BTC]['frames'], 0)
        path = manage.export(self.root, self.root, MS+1, MS+3)
        with gzip.open(path, 'rt') as f:
            self.assertEqual(f.readline().strip(), "CME-Monitor/1")
            btc, frame, eth, footer = [json.loads(line) for line in f]
        self.assertEqual(btc["trades"], [[MS+1,1,1300.52,120], [MS+2,2,1300.52,-120]])
        self.assertEqual(frame["frames"][0]["levels"], [["B1300",12]])
        self.assertEqual(eth["symbol"], ETH)
        self.assertEqual(footer, dict(records=4))
        with self.assertRaises(ValueError):
            manage.export(self.root, self.root, MS-3, MS)
        self.assertEqual(list(self.root.glob('*.cmerec')), [path])

    async def test_low_space_does_not_connect(self):
        daemon.shutil.disk_usage.return_value.free = daemon.MIN_FREE-1
        stop = asyncio.Event()
        with mock.patch.object(daemon, "stream") as connect:
            task = asyncio.create_task(self.rec.run(stop))
            await asyncio.sleep(0)
            info = json.loads((self.root/'status.json').read_text())
            stop.set()
            await task
            self.assertEqual(info['state'], '已暫停')
            self.assertFalse((self.root / daemon.DB).exists())
            connect.assert_not_called()

    def test_quota_includes_wal(self):
        (self.root/daemon.DB).write_bytes(b"db")
        (self.root/(daemon.DB+"-wal")).write_bytes(b"wal")
        with mock.patch.object(daemon, "MAX_BYTES", 5):
            self.assertTrue(daemon.capacity(self.root)["reason"])

    async def test_stop_drains_writes(self):
        stop = asyncio.Event()
        async def fake_stream(symbol, emit, event):
            emit("trade", trade(5))
            if symbol == ETH:
                event.set()
            await asyncio.Future()
        with mock.patch.object(daemon, "stream", fake_stream):
            await asyncio.wait_for(self.rec.run(stop), 2)
        with sqlite3.connect(self.root/daemon.DB) as db:
            self.assertEqual(db.execute('select count(*) from trades').fetchone()[0], 2)
        db.close()
        self.assertEqual(json.loads((self.root/'status.json').read_text())['state'], '已停止')

    def test_stop_preserves_foreign_agent(self):
        plist = self.root / "other.plist"
        plist.write_bytes(manage.plistlib.dumps({"Label":"other"}))
        with mock.patch.object(manage, "PLIST", plist), mock.patch.object(manage, "service") as check:
            with self.assertRaises(RuntimeError):
                manage.stop()
            check.assert_not_called()
        self.assertTrue(plist.exists())
