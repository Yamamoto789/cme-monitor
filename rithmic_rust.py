"""Adapter for the local Rust book. Uses the same read-only wire protocol as Python."""
import importlib.machinery
import importlib.util
from functools import cache
from pathlib import Path
import sys

from probe import quantity
from rithmic_book import ticks

CORE = Path(__file__).resolve().parent / "rust-core"
LIBRARY = CORE / "target" / "release" / (
    "libcme_book.dylib" if sys.platform == "darwin" else "libcme_book.so"
)
BUILD = "rust-core/cargo.sh build --release --locked --features python"
SIDE = {1: "B", 2: "A"}


@cache
def native_book():
    # Never import an unrelated package from site-packages or the current directory.
    if not LIBRARY.is_file():
        raise ImportError(f"未建置 Rust 訂單簿，請執行 {BUILD}")
    loader = importlib.machinery.ExtensionFileLoader("cme_book", str(LIBRARY))
    spec = importlib.util.spec_from_file_location("cme_book", LIBRARY, loader=loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module.Book


class RustBook:
    def __init__(self, symbol, send, limit=0):
        self.symbol, self.send = symbol, send
        self.core = native_book()(symbol, limit)
        self.status = "訂閱中"
        self.seen = 0

    def start(self):
        self.send(100, symbol=self.symbol, exchange="CME", request=1, update_bits=7,
                  user_msg=[self.symbol])

    def dispatch(self, requests):
        for p, tag in requests:
            args = dict(symbol=self.symbol, exchange="CME", depth_price=p / 4,
                        user_msg=[tag or "off"])
            self.send(117, request=1 if tag else 2, **args)
            if tag:
                self.send(115, **args)

    def reconcile(self, now):
        self.dispatch(self.core.reconcile(now))

    def snapshot(self, m, now):
        if not m.user_msg:
            return
        tag = m.user_msg[0]
        if (m.rp_code and m.rp_code[0] != "0") or (
            m.template_id == 116 and m.rq_handler_rp_code and m.rq_handler_rp_code[0] != "0"
        ):
            return self.dispatch(self.core.ack(tag, False, now))
        if m.template_id == 118:
            if m.rp_code:
                self.dispatch(self.core.ack(tag, True, now))
            return
        rows = []
        if m.exchange_order_id:
            ids = m.exchange_order_id
            sizes = quantity(m, "depth_size")
            priorities = m.depth_order_priority
            if (m.symbol != self.symbol or m.exchange != "CME" or m.depth_side not in SIDE
                    or len(ids) != len(sizes) or (priorities and len(priorities) != len(ids))):
                return self.dispatch(self.core.ack(tag, False, now))
            p = ticks(m.depth_price)
            rows = [(p, SIDE[m.depth_side], oid, sizes[i], priorities[i] if priorities else None)
                    for i, oid in enumerate(ids)]
        self.dispatch(self.core.snapshot(tag, m.sequence_number, bool(m.rp_code), rows, now))

    def update(self, m, now):
        n = len(m.exchange_order_id)
        if not n or len(m.depth_price) != n or len(m.update_type) != n:
            return self.dispatch(self.core.update(m.sequence_number, now, None))
        sizes = quantity(m, "depth_size")
        changes = []
        for i, oid in enumerate(m.exchange_order_id):
            prev = None
            if (i < len(m.prev_depth_price_flag) and m.prev_depth_price_flag[i]
                    and i < len(m.prev_depth_price)):
                prev = ticks(m.prev_depth_price[i])
            changes.append((ticks(m.depth_price[i]), prev, m.update_type[i], oid,
                            SIDE.get(m.transaction_type[i]) if len(m.transaction_type) == n else None,
                            sizes[i] if len(sizes) == n else None,
                            m.depth_order_priority[i] if len(m.depth_order_priority) == n else None))
        self.dispatch(self.core.update(m.sequence_number, now, changes))

    def accept(self, m, now):
        tid = m.template_id
        if tid in (116, 118):
            return self.snapshot(m, now)
        if tid == 101:
            if m.user_msg and m.user_msg[0] == self.symbol:
                self.status = "訂閱成功" if m.rp_code and m.rp_code[0] == "0" else "訂閱未通過"
            return
        if tid not in (150, 151, 156, 160) or m.symbol != self.symbol or m.exchange != "CME":
            return
        self.seen = now
        if tid == 160:
            self.update(m, now)
        elif tid == 156:
            changes = []
            for side, prices, sizes in (("B", m.bid_price, quantity(m, "bid_size")),
                                        ("A", m.ask_price, quantity(m, "ask_size"))):
                if len(prices) != len(sizes):
                    changes = None
                    break
                changes.extend((ticks(p), side, q) for p, q in zip(prices, sizes))
            self.dispatch(self.core.mbp(m.update_type, now, changes))
        elif tid == 151:
            for bit, side, p, key in ((1, "B", m.bid_price, "bid_size"),
                                      (2, "A", m.ask_price, "ask_size")):
                if m.presence_bits & bit:
                    self.core.quote(side, ticks(p) if quantity(m, key) > 0 else 0)
                elif m.clear_bits & bit:
                    self.core.quote(side, 0)
        elif (not m.is_snapshot and m.presence_bits & 1 and m.ssboe
              and 0 <= m.usecs < 1_000_000):
            self.core.trade(m.ssboe * 1000 + m.usecs // 1000, ticks(m.trade_price),
                            quantity(m, "trade_size"), SIDE.get(m.aggressor, "N"),
                            m.exchange_order_id, now)

    def view(self, cursor, now):
        data = self.core.view(cursor)
        data.update(status=self.status, seen=self.seen)
        return data
