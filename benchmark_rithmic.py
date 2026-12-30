"""Offline replay of synthetic 160 + 156 pairs through decode and both contract routers."""
import argparse
from time import perf_counter

from rithmic_live import select_book
from wire import TYPES, decode


def packet(kind, **fields):
    m = TYPES[kind](template_id=kind, symbol="ESH7", exchange="CME", **fields)
    data = m.SerializeToString()
    return len(data).to_bytes(4, "big") + data


def replay(engine, count):
    factory = select_book(engine, "test")
    sent = []
    books = [factory(name, lambda kind, **kw: sent.append((kind, kw))) for name in ("ESH7", "NQH7")]
    es, nq = books
    es.accept(decode(packet(156, update_type=3, bid_price=[100], bid_size=[1])), 1.)
    es.reconcile(1.)
    tag = sent[-1][1]["user_msg"]
    es.accept(TYPES[118](template_id=118, user_msg=tag, rp_code=["0"]), 1.)
    es.accept(decode(packet(116, user_msg=tag, depth_side=1, depth_price=100,
                            depth_size=[1], depth_order_priority=[1],
                            exchange_order_id=["fixture"], rp_code=["0"])), 1.)
    # Reuse a fixed input set, without sequence numbers, to exclude packet generation.
    packets = [(packet(160, update_type=[2], transaction_type=[1], depth_price=[100],
                       depth_size_64=[q], exchange_order_id=["fixture"]),
                packet(156, update_type=7, bid_price=[100], bid_size_64=[q])) for q in (2, 1)]
    start = perf_counter()
    for i in range(count):
        now = 2 + i / 10_000
        for raw in packets[i % 2]:
            m = decode(raw)
            es.accept(m, now)
            nq.accept(m, now)
        if i % 3000 == 0:
            es.reconcile(now)
            nq.reconcile(now)
    elapsed = perf_counter() - start
    result = es.view(0, now)
    expected = 1 if count % 2 == 0 else 2
    assert result["gaps"] == 0 and list(result["rows"][0]) == [400, "B", expected, 1, [expected]]
    assert not nq.view(0, now)["rows"]
    print(f"{engine}: {count:,} synthetic MBO + MBP pairs in {elapsed:.3f}s, "
          f"{count/elapsed:,.0f} pairs/s including Python decoding, final queue OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=("rust", "python"), default="rust")
    parser.add_argument("--count", type=int, default=1_000_000)
    args = parser.parse_args()
    if args.count < 1:
        parser.error("--count must be positive")
    replay(args.engine, args.count)
