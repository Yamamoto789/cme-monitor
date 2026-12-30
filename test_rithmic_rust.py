"""Offline parity checks at the subscription and browser JSON boundaries."""
import json
import random
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from rithmic_book import Book
from rithmic_live import Session, select_book
from rithmic_rust import RustBook, LIBRARY
from test_rithmic_live import msg
from wire import decode

ES = dict(symbol="ESH7", exchange="CME")


def frame(m):
    payload = m.SerializeToString()
    return len(payload).to_bytes(4, "big") + payload


@unittest.skipUnless(LIBRARY.exists(), "build rust-core with --features python")
class Parity(unittest.TestCase):
    def setUp(self):
        self.sent = [[], []]
        self.books = [cls("ESH7", lambda t, out=out, **kw: out.append((t, kw)))
                      for cls, out in zip((Book, RustBook), self.sent)]
        self.now = 1
        self.cursor = 0
        for b in self.books:
            b.start()
        self.feed(msg(101, user_msg=["ESH7"], rp_code=["0"]))

    def check(self):
        self.assertEqual(*self.sent)
        views = [json.loads(json.dumps(b.view(self.cursor, self.now))) for b in self.books]
        self.assertEqual(*views)
        self.assertNotIn("hidden-id", str(views[1]))
        self.cursor = views[0]["cursor"]
        return views[1]

    def feed(self, m, dt=.01):
        self.now += dt
        decoded = decode(frame(m))
        for b in self.books:
            b.accept(decoded, self.now)
        return self.check()

    def sync(self, dt=.3):
        self.now += dt
        for b in self.books:
            b.reconcile(self.now)
        return self.check()

    def depth(self, qty, kind=3):
        return self.feed(msg(156, **ES, update_type=kind, bid_price=[100], bid_size_64=[qty]))

    def subscribe(self):
        self.depth(10)
        self.sync()
        self.tag = self.sent[0][-1][1]["user_msg"]
        self.feed(msg(118, user_msg=self.tag, rp_code=["0"]))

    def snapshot(self, qty=10, seq=2):
        self.feed(msg(116, **ES, user_msg=self.tag, depth_side=1, depth_price=100,
                      depth_size_64=[qty], depth_order_priority=[2**63 + 9],
                      sequence_number=seq, exchange_order_id=["hidden-id"]))
        return self.feed(msg(116, user_msg=self.tag, rp_code=["0"]))

    def change(self, seq, qty, action=2, oid="hidden-id"):
        return self.feed(msg(160, **ES, depth_price=[100], depth_size_64=[qty],
                             sequence_number=seq, exchange_order_id=[oid],
                             update_type=[action], transaction_type=[1]))

    def trade(self, qty, oid="hidden-id", dt=.01):
        return self.feed(msg(150, **ES, ssboe=123, usecs=999999, trade_price=100, presence_bits=1,
                             trade_size=99, trade_size_64=qty, aggressor=2, exchange_order_id=oid), dt)

    def test_pending_snapshot_and_late_packets(self):
        self.subscribe()
        self.change(2, 9)
        self.change(3, 7)
        self.assertIsNone(self.snapshot()["rows"][0][-1])
        self.assertEqual(self.depth(7, 7)["rows"][0][-1], [7])
        self.assertEqual(self.change(1, 6)["gaps"], 1)
        self.sync(4)
        self.feed(msg(118, user_msg=self.tag, rp_code=["0"]))
        self.assertIsNone(self.snapshot(7)["rows"][0][-1])
        self.sync(9)
        self.assertEqual(self.sent[0][-1][1]["request"], 2)

    def test_atomic_depth_bbo_reset_and_invalid_batches(self):
        self.subscribe()
        self.snapshot()
        self.feed(msg(151, **ES, presence_bits=3, bid_price=100, bid_size=1,
                      ask_price=100.25, ask_size_64=2))
        self.assertEqual(self.depth(9, 4)["rows"][0][2], 10)
        self.depth(8, 5)
        self.assertEqual(self.depth(7, 6)["rows"][0][2], 7)
        self.feed(msg(151, **ES, clear_bits=2))
        self.sync()
        self.assertEqual(self.sync(2.1)["gaps"], 1)
        self.assertEqual(self.depth(1, 6)["bbo"], {})
        self.subscribe()
        self.snapshot()
        self.feed(msg(160, **ES, update_type=[1], depth_price=[100]))
        self.feed(msg(156, **ES, update_type=7, bid_price=[100]))
        self.feed(msg(156, **ES, update_type=1))

    def test_pairs_signals_64_bit_fallback_and_reset(self):
        self.subscribe()
        self.snapshot()
        self.assertFalse(self.trade(0)["ticks"])
        for i in range(3):
            self.trade(7)
            self.change(3 + i*2, 3)
            self.change(4 + i*2, 10)
        self.change(10, 24, 1, "large")
        self.change(11, 0, 3, "large")
        d = self.sync(2)
        self.assertEqual(d["pairs"], 3)
        self.assertEqual({s[1] for s in d["signals"]}, {"冰山候選", "快速撤量候選", "吸收候選"})
        self.change(12, 0, 3)
        self.depth(0, 7)
        self.sync()
        self.assertEqual(self.trade(10)["pairs"], 4)
        self.feed(msg(156, **ES, update_type=1))
        self.assertEqual(self.trade(10)["pairs"], 4)

    def test_two_contracts_and_reconnect(self):
        s = Session(SimpleNamespace(login="test", engine="rust", levels=0, contract="H7"))
        self.assertIs(s.book_type, RustBook)
        self.assertIs(select_book("auto", "test"), RustBook)
        self.assertIs(select_book("auto", "paper"), Book)
        self.assertIs(select_book("python", "test"), Book)
        s.books = {k: s.book_type(k, lambda *a, **kw: None) for k in ("ESH7", "NQH7")}
        for b in s.books.values():
            b.accept(msg(150, **ES, ssboe=123, trade_price=100, presence_bits=1,
                         trade_size=3, aggressor=1), self.now)
        self.assertEqual(s.result("ES", 0, 0)["cursor"], 1)
        self.assertEqual(s.result("NQ", 0, 0)["cursor"], 0)
        s.reset("offline")
        self.assertNotIn("ticks", s.result("ES", 0, 0))

    def test_bridge_receives_frames_and_sends_only_expected_requests(self):
        s = Session(SimpleNamespace(login="test", engine="rust", levels=0, contract="H7",
                                    host="offline.invalid", app="synthetic"))
        packets = iter([
            msg(11, rp_code=["0"], heartbeat_interval=20),
            msg(156, **ES, update_type=3, bid_price=[100], bid_size=[10]),
            msg(118, user_msg=["ESH7-1"], rp_code=["0"]),
            msg(116, **ES, user_msg=["ESH7-1"], depth_side=1, depth_price=100,
                depth_size=[10], depth_order_priority=[5], exchange_order_id=["hidden-id"],
                rp_code=["0"]),
            msg(160, **ES, depth_price=[100], depth_size=[7], update_type=[2],
                exchange_order_id=["hidden-id"], sequence_number=2),
            msg(156, **ES, update_type=7, bid_price=[100], bid_size=[7]),
            msg(150, **ES, ssboe=123, trade_price=100, presence_bits=1,
                trade_size=3, aggressor=2, exchange_order_id="hidden-id"),
        ])

        def receive(timeout):
            packet = next(packets)
            if packet.template_id == 150:
                s.stop.set()
            return frame(packet)

        with patch("rithmic_live.open_ws") as opened, patch("rithmic_live.discover",
                return_value=[s.system]), patch("rithmic_live.time.monotonic",
                side_effect=range(100, 125)), patch("builtins.print"):
            ws = opened.return_value.__enter__.return_value
            ws.recv.side_effect = receive
            s.stream(("fixture", "fixture"))
        kinds = [decode(call.args[0]).template_id for call in ws.send.call_args_list]
        self.assertEqual([t for t in kinds if t != 18], [10, 100, 100, 117, 115, 12])
        data = s.result("ES", 0, 0)
        self.assertEqual(data["engine"], "Rust")
        self.assertEqual(data["rows"][0][-1], [7])
        self.assertEqual(data["pairs"], 1)
        self.assertNotIn("hidden-id", json.dumps(data))

    def test_duplicate_and_rejected_snapshots(self):
        self.subscribe()
        self.feed(msg(116, **ES, user_msg=self.tag, depth_side=1, depth_price=100,
                      depth_size=[5, 5], exchange_order_id=["same", "same"]))
        self.sync(4)
        tag = self.sent[0][-1][1]["user_msg"]
        self.feed(msg(116, user_msg=tag, rq_handler_rp_code=["7"]))
        self.assertEqual(self.check()["gaps"], 2)

    def test_multiple_orders_and_moved_price(self):
        self.subscribe()
        self.feed(msg(116, **ES, user_msg=self.tag, depth_side=1, depth_price=100,
                      depth_size=[2, 3, 5], depth_order_priority=[9, 5, 5],
                      exchange_order_id=["x", "y", "z"], rp_code=["0"]))
        self.assertEqual(self.check()["rows"][0][-1], [3, 5, 2])
        self.feed(msg(160, **ES, depth_price=[101], prev_depth_price_flag=[True],
                      prev_depth_price=[100], exchange_order_id=["x"], update_type=[2]))
        self.assertEqual(self.check()["gaps"], 1)

    def test_random_stream(self):
        self.subscribe()
        self.snapshot()
        rng = random.Random(49)
        qty = 10
        for seq in range(3, 1003):
            new = rng.randrange(1, 50)
            if new < qty and rng.randrange(2):
                self.trade(qty-new)
            self.change(seq, new)
            self.depth(new, 7)
            qty = new
            if seq % 20 == 0:
                self.sync()

    def test_all_visible_prices(self):
        self.feed(msg(156, **ES, update_type=3, bid_price=[100-i/4 for i in range(22)],
                      ask_price=[100+i/4 for i in range(1,22)], bid_size=[1]*22, ask_size=[2]*21))
        for _ in range(15):
            self.sync()
        self.assertEqual(sum(t==115 for t, _ in self.sent[0]), 43)


class Selection(unittest.TestCase):
    def test_no_silent_fallback_when_rust_requested(self):
        from probe import ProbeError
        with patch("rithmic_live.native_book", side_effect=ImportError("missing")):
            with self.assertRaises(ProbeError):
                select_book("rust", "test")
