"""Offline tests. Synthetic frames only, no secrets, no external network."""
from contextlib import redirect_stdout
from io import StringIO
import json
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from websockets.sync.client import connect
from websockets.sync.server import serve
import probe
from wire import TYPES, encode, decode


def response(kind, **fields):
    msg = TYPES[kind](template_id=kind, **fields).SerializeToString()
    return len(msg).to_bytes(4, "big") + msg


class Tests(unittest.TestCase):
    @unittest.skipUnless(probe.SDK_ACTIVE, "requires the local official SDK descriptors")
    def test_sdk_quantities(self):
        trade = decode(response(150, trade_size=9, trade_size_64=0))
        self.assertEqual(probe.quantity(trade, "trade_size"), 0)
        self.assertEqual(probe.quantity(decode(response(150, trade_size=9)), "trade_size"), 9)
        book = decode(response(156, bid_size=[1], bid_size_64=[2**40]))
        self.assertEqual(list(probe.quantity(book, "bid_size")), [2**40])
        sent = []
        s = probe.Sample(lambda tid, **kwargs: sent.append(tid), "H7", True)
        s.symbols["NQ"] = "NQH7"
        info = dict(symbol="NQH7", exchange="CME")
        s.accept(decode(response(151, **info, presence_bits=3, bid_price=99, bid_size_64=7,
                                 ask_price=101, ask_size=1, ask_size_64=0)))
        s.accept(decode(response(156, **info, update_type=3, ask_price=[102], ask_size_64=[9])))
        s.accept(decode(response(150, **info, presence_bits=1, trade_size_64=2**40, trade_price=102)))
        self.assertEqual(s.levels["NQ"], {99:"bid",102:"ask"})
        self.assertEqual(sent, [117,115,117,115])
        self.assertEqual(s.counts["NQ"]["trades"], 1)

    def test_bad_payloads(self):
        for data in [b"", b"1234", b"12345", "text", bytes(5)]:
            with self.assertRaises(ValueError):
                decode(data)

    def test_readonly(self):
        for i in [0, 2, 3, 4, 5]:
            with self.assertRaises(ValueError):
                encode(10, infra_type=i)
        for i in [300, 312, 316, 320, 330, 400, 150]:
            with self.assertRaises(ValueError):
                encode(i)
        for host in ["localhost", "a.rithmic.com/inject", "x.rithmic.com.evil",
                     "x.rithmic.com@fake", "x.rithmic.com:1234"]:
            with self.assertRaises(probe.ProbeError):
                probe.endpoint(host)

    def test_missing_system_before_secret(self):
        with patch.object(probe, "discover", return_value=["Rithmic Test"]), \
             patch.object(probe, "credentials") as obtain, self.assertRaisesRegex(probe.ProbeError, "system missing"):
            probe.run(SimpleNamespace(host=probe.TEST_HOST, login="paper", app="test-app"))
        obtain.assert_not_called()

    def test_paper_requires_explicit_app_before_secret(self):
        with patch.object(probe, "discover", return_value=["Rithmic Paper Trading"]), \
             patch.object(probe, "credentials") as obtain, self.assertRaisesRegex(probe.ProbeError, "approved application"):
            probe.run(SimpleNamespace(host=probe.TEST_HOST, login="paper", app=" "))
        obtain.assert_not_called()

    def test_no_error_echo(self):
        msg = decode(response(11, rp_code=["12", "SENSITIVE"], user_msg=["secret"]))
        with self.assertRaisesRegex(probe.ProbeError, "code=12$") as caught:
            probe.require_response(msg, 11)
        self.assertNotIn("SENSITIVE", str(caught.exception))
        self.assertNotIn("secret", str(caught.exception))

    def test_snapshots_not_ticks(self):
        data = probe.Sample(lambda *a, **kw: None)
        data.symbols["NQ"] = "NQH7"
        fields = dict(symbol="NQH7", exchange="CME", presence_bits=1, is_snapshot=True)
        data.accept(decode(response(150, **fields, trade_size=10, trade_price=100)))
        data.accept(decode(response(151, **fields, bid_price=100)))
        data.accept(decode(response(150, symbol="NQH7", exchange="CME", presence_bits=8, volume=300)))
        data.accept(decode(response(150, symbol="NQM7", exchange="CME", presence_bits=1, trade_size=1, trade_price=100)))
        with redirect_stdout(StringIO()):
            self.assertFalse(data.finish())
        self.assertEqual(data.counts["NQ"], {"trade_images":1, "quote_images":1})

    def test_forced_logout_stops(self):
        with self.assertRaises(probe.ProbeError):
            probe.Sample(None).accept(decode(response(77)))

    def test_explicit_contract_uses_catalogue_and_exact_subscription(self):
        sent = []
        sample = probe.Sample(lambda n, **kw: sent.append(decode(encode(n, **kw))), "H7")
        with redirect_stdout(StringIO()):
            sample.start()
        self.assertEqual([m.template_id for m in sent], [109,100,109,100])
        self.assertEqual([m.symbol for m in sent if m.template_id == 100], ["NQH7","ESH7"])
        for sym in ("NQH7", "NQM7", "NQH7-NQM7", "MNQH7"):
            sample.accept(decode(response(110, symbol=sym, exchange="CME")))
        self.assertEqual(sample.counts["NQ"], {"contract_matches":2, "requested_symbol_listed":1})
        self.assertNotIn("trades", sample.counts["NQ"])
        sample.accept(decode(response(150, symbol="NQH7", exchange="CME", presence_bits=1,
                                      trade_price=100, trade_size=1, ssboe=1234, is_snapshot=True)))
        sample.fallback_levels()
        sample.accept(decode(response(151, symbol="NQH7", exchange="CME", presence_bits=1,
                                      bid_price=99)))
        self.assertEqual([m.template_id for m in sent[4:]], [117,115])
        self.assertEqual(sample.level_source, {"NQ":"last_trade"})
        self.assertEqual(sample.snapshot_stamp, {"NQ":1234})
        self.assertNotIn("trades", sample.counts["NQ"])

    def test_both_sides_samples_only_resting_levels_once(self):
        sent = []
        s = probe.Sample(lambda tid, **args: sent.append(decode(encode(tid, **args))), "H7", True)
        s.symbols["NQ"] = "NQH7"
        info = dict(symbol="NQH7", exchange="CME")
        s.last_price["NQ"] = 101
        s.fallback_levels()
        s.accept(decode(response(156, **info, update_type=3, bid_price=[99,100,101],
                                 bid_size=[2,1,0], ask_price=[102], ask_size=[0])))
        for tick in (102,103):
            s.accept(decode(response(151, **info, presence_bits=3, bid_price=101, bid_size=1,
                                     ask_price=tick, ask_size=2)))
        self.assertEqual([(m.template_id,m.depth_price,m.user_msg[0]) for m in sent],
                         [(117,100,"NQ-bid"), (115,100,"NQ-bid"), (117,102,"NQ-ask"), (115,102,"NQ-ask")])
        s.accept(decode(response(116, **info, user_msg=["NQ-bid"], rq_handler_rp_code=["7"])))
        s.accept(decode(response(116, **info, user_msg=["NQ-ask"], depth_price=102, exchange_order_id=["x"])))
        s.accept(decode(response(150, **info, trade_price=100, trade_size=1, presence_bits=1, exchange_order_id="x")))
        self.assertFalse(s.trade_ids["NQ"] & s.depth_ids["NQ"])
        self.assertEqual(s.responses["116-handler:NQ-bid"], "7")
        s.accept(decode(response(160, **info, depth_price=[100,104], exchange_order_id=["x","y"])))
        self.assertEqual(s.counts["NQ"]["mbo_update_ids"], 1)
        self.assertEqual(len(s.trade_ids["NQ"] & s.depth_ids["NQ"]), 1)

    def test_order_id_overlap_is_scoped_and_redacted(self):
        sample = probe.Sample(lambda *a, **kw: None)
        sample.symbols.update(NQ="NQH7", ES="ESH7")
        for root in probe.ROOTS:
            sample.request_level(root, 100, "best_quote")
        info = dict(symbol="NQH7", exchange="CME")
        for oid, price in [("linked_id",100), ("linked_id",100), ("other_id",101),
                           ("different_contract",100), ("0",100)]:
            sample.accept(decode(response(150, **info, presence_bits=1, trade_price=price,
                                          trade_size=1, exchange_order_id=oid)))
        sample.accept(decode(response(160, **info, update_type=[1,2,3],
                                      depth_price=[100,100,100],
                                      exchange_order_id=["linked_id","other_id","0"])))
        sample.accept(decode(response(116, symbol="ESH7", exchange="CME", depth_price=100,
                                      exchange_order_id=["different_contract"])))
        out = StringIO()
        with redirect_stdout(out):
            sample.finish()
        self.assertNotIn("linked_id", out.getvalue())
        results = [json.loads(line) for line in out.getvalue().splitlines()][:2]
        self.assertEqual([row["same_price_shared_ids"] for row in results], [1,0])
        self.assertEqual(results[0]["counts"]["mbo_update_ids"], 2)
        self.assertEqual(results[0]["counts"]["trades_with_order_id"], 4)
        self.assertEqual(results[0]["counts"]["mbo_delete"], 1)

    def test_loopback(self):
        sent = []
        errors = []

        def server(ws):
            try:
                for frame in ws:
                    m = decode(frame)
                    n = m.template_id
                    sent.append(n)
                    if n == 10:
                        self.assertEqual(m.infra_type, 1)
                        self.assertEqual(m.system_name, "Rithmic Test")
                        ws.send(response(11, rp_code=["0"], heartbeat_interval=10))
                    elif n == 18:
                        ws.send(response(19))
                    elif n == 113:
                        ws.send(response(114, user_msg=m.user_msg, rp_code=["0"],
                                         trading_symbol=m.symbol+"H7", trading_exchange="CME"))
                    elif n == 100:
                        ws.send(response(101, user_msg=m.user_msg, rp_code=["0"]))
                        info = dict(symbol=m.symbol, exchange=m.exchange)
                        ws.send(response(151, **info, presence_bits=3, bid_price=100, ask_price=100.25))
                        ws.send(response(150, **info, presence_bits=1, trade_price=100, trade_size=2, aggressor=2))
                        ws.send(response(156, **info, bid_price=[100], bid_size=[5]))
                    elif n == 117:
                        ws.send(response(118, user_msg=m.user_msg, rp_code=["0"]))
                    elif n == 115:
                        info = dict(symbol=m.symbol, exchange=m.exchange, exchange_order_id=["example-id"])
                        ws.send(response(116, **info, user_msg=m.user_msg, depth_price=m.depth_price, depth_size=[2]))
                        ws.send(response(160, **info, depth_price=[100], depth_size=[3],
                                         update_type=[2], depth_order_priority=[1], sequence_number=2))
                    elif n == 12:
                        return
                    else:
                        self.fail("Unexpected request")
            except Exception as e:
                errors.append(e)

        with serve(server, "127.0.0.1", 0) as srv:
            thread = Thread(target=srv.serve_forever, daemon=True)
            thread.start()
            port = srv.socket.getsockname()[1]
            args = SimpleNamespace(host=probe.TEST_HOST, login="test", seconds=1, app="CME Monitor")
            out = StringIO()
            try:
                with patch.object(probe, "discover", return_value=["Rithmic Test"]), \
                     patch.object(probe, "credentials", return_value=("fixture_user", "fixture_pass")), \
                     patch.object(probe, "open_ws", side_effect=lambda host:connect(f"ws://127.0.0.1:{port}", proxy=None)), \
                     redirect_stdout(out):
                    self.assertEqual(probe.run(args), 0)
            finally:
                srv.shutdown()
                thread.join(2)
        self.assertFalse(errors)
        self.assertEqual(sent, [10, 18, 113, 113, 100, 100, 117, 115, 117, 115, 12])
        self.assertNotIn("fixture_", out.getvalue())
        self.assertNotIn("example-id", out.getvalue())
        samples = [json.loads(line) for line in out.getvalue().splitlines() if '"sample"' in line]
        self.assertEqual(len(samples), 2)
        for sample in samples:
            self.assertTrue(sample["trade_and_quote_updates"] and sample["mbo_id_observed"])
            for key in ["trades", "classified", "quote_updates", "book_frames", "mbo_snapshot_ids",
                        "mbo_update_ids", "mbo_priorities", "mbo_sequenced_frames"]:
                self.assertEqual(sample["counts"][key], 1)


if __name__ == "__main__":
    unittest.main()
