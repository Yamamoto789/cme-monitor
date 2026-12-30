"""Deterministic invented order flow for the hosted demo. No exchange files are opened."""
from random import Random
from math import sin


def synthetic():
    rng = Random(34102)
    rows = [[0, 'R', 'N', 0, 0, '0', 128]]
    # Thirty UTC days. A light one-trade-per-minute history precedes the
    # dense 72-minute MBO example. Keep its random stream independent.
    history = Random(1301)
    minutes = 30 * 1440 - 72
    for minute in range(minutes):
        price = 24000 + round(5*sin(minute/2900) + 4*sin(minute/340) + 2*sin(minute/53))
        price += history.choice([-1, 0, 0, 1])
        rows.append([minute*60000 + 15000, 'T', history.choice('AB'), price,
                     history.randint(1, 24), str(100000 + minute), 128])
    for i in range(1, 4321):
        ms = minutes * 60000 + i * 1000 - 1
        sign = rng.choice([-1, 1])
        side, passive = ('B', 'A') if sign > 0 else ('A', 'B')
        if i == 1:
            mid = 24000
        mid += rng.choice([-1, 0, 0, 0, 0, 1])
        qty = rng.randint(1, 9)
        kind = {39: 'ice', 82: 'sweep', 132: 'stop'}.get(i % 180)
        if not kind:
            rows.append([ms, 'T', side, mid, qty, str(i), 128])
            continue
        # Construct a small visible book then execute one complete event.
        levels = 1 if kind == 'ice' else 3
        price = mid
        for j in range(levels):
            rows.append([ms-50, 'A', passive, price+j*sign, qty, str(i*10+j+50000), 128])
        for j in range(levels):
            p = price+j*sign
            size = qty+16 if kind == 'ice' else qty
            rows += [[ms, 'T', side, p, size, str(i*10+(j if kind == 'stop' else 0)), 0],
                     [ms, 'F', passive, p, size, str(i*10+j+50000), 0],
                     [ms, 'C', passive, p, qty, str(i*10+j+50000), 128 if j+1 == levels else 0]]
            mid = p
    return rows
