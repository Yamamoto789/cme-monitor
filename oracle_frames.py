"""Emit only deterministic synthetic ES test cases, for the optional Rust parity test."""
from random import Random
import json
from wire import TYPES
from rithmic_book import Book


def main():
    sent = []
    book = Book('ESH7', lambda t, **kw: sent.append(t))
    cursor = 0
    index = 0
    def step(t=None, **fields):
        nonlocal cursor, index
        index += 1
        now = index / 16  # exact in JSON, Python and Rust
        if t is None:
            book.reconcile(now)
            raw = []
        else:
            if t in (150,151,156,160) or (t == 116 and 'depth_price' in fields):
                fields.update(symbol='ESH7', exchange='CME')
            msg = TYPES[t](template_id=t, **fields)
            payload = msg.SerializeToString()
            raw = list(len(payload).to_bytes(4,'big') + payload)
            book.accept(msg, now)
        view = book.view(cursor, now)
        view["seen"] = float(view["seen"])
        print(json.dumps([now, raw, cursor, sent, dict(symbol='ESH7', **view)],separators=(',',':')))
        cursor = view['cursor']
        sent.clear()
    step(101, user_msg=['ESH7'], rp_code=['0'])
    step(151, presence_bits=3, bid_price=100, ask_price=100.25, bid_size=9, ask_size=6)
    step(156, update_type=3, bid_price=[100], bid_size=[9])
    step()
    tag = ['ESH7-1']
    step(118, user_msg=tag, rp_code=['0'])
    def update(seq, q, oid='mock', action=2):
        step(160, update_type=[action], transaction_type=[1], depth_price=[100],
             depth_size_64=[q], sequence_number=seq, exchange_order_id=[oid])
    def trade(q):
        step(150, exchange_order_id='mock', trade_price=100, trade_size_64=q, ssboe=101,
             usecs=123456, presence_bits=1, aggressor=2)
    update(1, 3)
    update(2, 5)
    step(116, user_msg=tag, depth_price=100, depth_side=1, exchange_order_id=['mock'],
         depth_size_64=[9], depth_order_priority=[2**63+3], sequence_number=1)
    step(116, user_msg=tag, rp_code=['0'])
    step(156, update_type=7, bid_price=[100], bid_size_64=[5])
    trade(4)
    rng = Random(731)
    q = 5
    for seq in range(3,1003):
        next_qty = rng.randint(1,40)
        prior = rng.choice((False,True))
        if prior and next_qty < q: trade(q-next_qty)
        update(seq,next_qty)
        if not prior and next_qty < q: trade(q-next_qty)
        step(156, update_type=7, bid_price=[100], bid_size_64=[next_qty])
        if seq%5==0: step()
        q = next_qty
    update(1003,25,'other',1)
    update(1004,0,'other',3)
    for _ in range(26): step()
    update(1,2)
    step(156,update_type=1)
    step(151,clear_bits=3)

if __name__=='__main__': main()
