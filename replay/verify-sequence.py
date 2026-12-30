"""Verify sequence classifications against the local official klines and Tardis archives."""

import argparse
import csv
import datetime as dt
import gzip
import json
from collections import defaultdict
from decimal import Decimal
from pathlib import Path


MINUTE = 60_000
QUARTER = 15 * MINUTE
DAY = 96 * QUARTER
ONE_BP = Decimal("0.0001")
BP_TOLERANCE = Decimal("0.00000001")
SHARE_THRESHOLD = Decimal("0.55")
SOURCE_PREFIX = b"binance-futures,BTCUSDT,"
REFERENCE_WINDOWS = (("昨日", 96), ("前 8 小時", 32), ("前 2 小時", 8))
FIELDS = (
    "decision_utc", "side", "level", "price", "touch_utc", "focus_utc",
    "pressure", "drain", "refill", "status", "dir", "move_45m_bp",
)
EVIDENCE_FIELDS = ("confirm_minute_utc", "seconds_in_band", "volume_btc", "reason")


def require(condition, *context):
    if not condition:
        raise ValueError(context)


def iso(timestamp):
    return dt.datetime.fromtimestamp(timestamp / 1000, tz=dt.timezone.utc).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")


def read_klines(path):
    rows = json.loads(path.read_text(), parse_float=Decimal)
    result = {row[0]: row for row in rows}
    require(len(result) == len(rows), path, "duplicate candle open")
    return result


def in_band(price, reference):
    return abs(signed_bp(price, reference, 1)) <= 5 + BP_TOLERANCE


def touches(row, reference):
    return (
        signed_bp(row[3], reference, 1) <= 5 + BP_TOLERANCE
        and signed_bp(row[2], reference, 1) >= -5 - BP_TOLERANCE
    )


def choose_reference(bars, start, direction):
    row = bars[start]
    low = direction == 1
    for name, count in REFERENCE_WINDOWS:
        end = start - start % DAY if count == 96 else start
        history = range(end - count * QUARTER, end, QUARTER)
        if any(timestamp not in bars for timestamp in history):
            continue
        prices = (Decimal(bars[timestamp][3 if low else 2]) for timestamp in history)
        reference = (min if low else max)(prices)
        if signed_bp(row[1], reference, direction) < -1 - BP_TOLERANCE:
            continue
        if touches(row, reference):
            return name + ("低點" if low else "高點"), reference
    return None


def archive_rows(path, wanted):
    """Read exchange timestamps at their original microsecond resolution."""
    with gzip.open(path, "rb") as source:
        next(source)
        for line in source:
            if line.startswith(SOURCE_PREFIX):
                timestamp = int(line[len(SOURCE_PREFIX):len(SOURCE_PREFIX) + 16])
                if (timestamp // 60_000_000) * MINUTE in wanted:
                    yield timestamp, line


def read_trades(path, wanted):
    trades = defaultdict(list)
    for timestamp, line in archive_rows(path, wanted):
        row = line.split(b",")
        side, price, quantity = row[5:8]
        require(side in (b"buy", b"sell"), path, timestamp, "invalid trade side")
        trades[timestamp // 60_000_000 * MINUTE].append(
            (side == b"buy", Decimal(price.decode()), Decimal(quantity.decode()))
        )
    return trades


def read_snapshots(path, wanted):
    latest = {}
    for timestamp, line in archive_rows(path, wanted):
        second = timestamp // 1_000_000 * 1000
        prior = latest.get(second)
        if prior is None or timestamp >= prior[0]:
            latest[second] = timestamp, line

    frames = defaultdict(dict)
    for second, (_, line) in latest.items():
        fields = line.split(b",", 44)[4:44]
        levels = tuple(Decimal(value.decode()) if value else None for value in fields)
        if len(levels) == 40 and all(value is not None for value in levels):
            frames[second - second % MINUTE][second] = levels
    return frames


def tape_matches(row, trades):
    return (
        len(trades) == int(row[8])
        and sum(quantity for _, _, quantity in trades) == Decimal(row[5])
        and sum(quantity for buy, _, quantity in trades if buy) == Decimal(row[9])
    )


def signed_bp(price, reference, direction):
    return direction * (Decimal(price) - reference) / (reference * ONE_BP)


def minute_sequence(minutes, start, reference, side):
    rows = [minutes[timestamp] for timestamp in range(start, start + QUARTER, MINUTE)]
    require(all(row[6] == row[0] + MINUTE - 1 for row in rows), start, "invalid close time")
    touch = next((index for index, row in enumerate(rows) if touches(row, reference)), None)
    require(touch is not None, start, reference, "quarter touches without a matching official minute")
    outer = 3 if side == 1 else 2
    breach = next((
        index for index, row in enumerate(rows)
        if index >= touch and signed_bp(row[outer], reference, side) <= -1 + BP_TOLERANCE
    ), None)
    return rows, touch, breach


def depth_changes(frames, reference, side):
    drain = refill = 0
    prior = {}
    decreased = set()
    offset = 2 if side == 1 else 0
    for levels in (frames[second] for second in sorted(frames)):
        whole_ladder = dict(zip(levels[offset::4], levels[offset + 1::4]))
        worst = levels[offset + 36]
        ladder = {price: size for price, size in whole_ladder.items() if in_band(price, reference)}
        smaller = {price for price in prior.keys() & ladder.keys() if ladder[price] < prior[price]}
        vanished = any(side * (price - worst) >= 0 for price in prior.keys() - ladder.keys())
        drain += bool(smaller or vanished)
        refill += any(ladder.get(price, 0) > prior[price] for price in decreased)
        decreased = {price for price in smaller if ladder[price] > 0}
        prior = ladder
    return drain, refill


def evidence(row, trades, frames, reference, side):
    if not tape_matches(row, trades):
        return "該分鐘成交量與交易所不符"
    eligible = [(buy, quantity) for buy, price, quantity in trades if in_band(price, reference)]
    amount = sum(quantity for _, quantity in eligible)
    if not amount:
        return "價位附近沒有成交"
    if len(frames) != 60:
        return "十檔快照不完整"
    mid_in_band = sum(in_band((levels[0] + levels[2]) / 2, reference) for levels in frames.values())
    if mid_in_band < 3:
        return "價位附近的深度不足 3 秒"
    aggression = sum(quantity for buy, quantity in eligible if buy == (side == -1))
    drain, refill = depth_changes(frames, reference, side)
    return aggression / amount, drain, refill, amount, mid_in_band


def classify(rows, touch, breach, reference, side, quarter_close, pressure, drain, refill):
    closes = [signed_bp(row[4], reference, side) for row in rows]
    close = signed_bp(quarter_close, reference, side)
    recovered = 1 - BP_TOLERANCE
    outside = -1 + BP_TOLERANCE
    if breach is None:
        if pressure >= SHARE_THRESHOLD and refill >= 2 and close >= recovered:
            for index in range(touch + 1, len(rows)):
                if closes[index] >= recovered:
                    return "absorption", index
        return "unclear", None

    first_outside = next((index for index in range(breach, len(rows)) if closes[index] <= outside), None)
    inner = 2 if side == 1 else 3
    if first_outside is not None and pressure >= SHARE_THRESHOLD and drain >= 2 and close <= outside:
        if all(value < recovered for value in closes[first_outside:]):
            for index in range(first_outside + 1, len(rows)):
                if closes[index] <= outside and signed_bp(rows[index][inner], reference, side) >= -1 - BP_TOLERANCE:
                    return "breakout", index

    if close >= recovered:
        for index in range(breach + 1, min(breach + 4, len(rows))):
            row = rows[index]
            volume, buy = Decimal(row[5]), Decimal(row[9])
            defense = buy if side == 1 else volume - buy
            if closes[index] >= recovered and volume > 0 and defense >= volume * SHARE_THRESHOLD:
                return "false_break", index
    return "unclear", None


def expected_events(folder, month):
    def path(suffix):
        return folder / (month + "-" + suffix)

    bars = read_klines(path("bars.json"))
    minutes = read_klines(path("minutes.json"))
    day = min(minutes)
    require(set(minutes) == set(range(day, day + DAY, MINUTE)), month, "incomplete official minutes")
    require(
        set(bars) == set(range(day - DAY, day + DAY, QUARTER)),
        month, "incomplete official quarter bars",
    )
    plans = []
    focus_minutes = set()
    for start in range(day, day + DAY, QUARTER):
        for side in (1, -1):
            target = choose_reference(bars, start, side)
            if target is None:
                continue
            level, reference = target
            rows, touch, breach = minute_sequence(minutes, start, reference, side)
            focus = rows[touch if breach is None else breach][0]
            focus_minutes.add(focus)
            plans.append((start, side, level, reference, rows, touch, breach, focus))

    trades = read_trades(path("trades.gz"), focus_minutes)
    snapshots = read_snapshots(path("book_snapshot_25.gz"), focus_minutes)
    for start, side, level, reference, rows, touch, breach, focus in plans:
        event = dict.fromkeys(FIELDS + EVIDENCE_FIELDS, "")
        event.update(
            decision_utc=iso(start + QUARTER), side=side, level=level, price=reference,
            touch_utc=iso(rows[touch][0]), focus_utc=iso(focus), status="missing",
        )
        raw = evidence(minutes[focus], trades[focus], snapshots[focus], reference, side)
        if isinstance(raw, str):
            event["reason"] = raw
        else:
            pressure, drain, refill, amount, mid_in_band = raw
            close = Decimal(bars[start][4])
            status, confirm = classify(rows, touch, breach, reference, side, close, pressure, drain, refill)
            event.update(
                pressure=pressure, drain=drain, refill=refill, status=status,
                volume_btc=amount, seconds_in_band=mid_in_band,
            )
            if status != "unclear":
                direction = -side if status == "breakout" else side
                event["dir"] = direction
                event["confirm_minute_utc"] = iso(rows[confirm][0])
                future = start + 3 * QUARTER
                if future < day + DAY:
                    event["move_45m_bp"] = signed_bp(bars[future][4], close, direction)
        yield event


def compare(expected, actual):
    key = expected["decision_utc"], expected["side"]
    for field in FIELDS + tuple(field for field in EVIDENCE_FIELDS if field in actual):
        value = expected[field]
        if isinstance(value, Decimal) and field != "price":
            tolerance = Decimal("0.00000051") if field == "move_45m_bp" else Decimal("0.00000001")
            matches = bool(actual[field]) and abs(value - Decimal(actual[field])) <= tolerance
        elif field == "price":
            matches = bool(actual[field]) and value == Decimal(actual[field])
        else:
            matches = str(value) == actual[field]
        require(matches, key, field, value, actual[field])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_dir", type=Path)
    parser.add_argument("result_csv", type=Path)
    args = parser.parse_args()
    with args.result_csv.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        require(
            tuple((reader.fieldnames or ())[:len(FIELDS)]) == FIELDS,
            "unexpected CSV columns", reader.fieldnames,
        )
        actual = {}
        for event in reader:
            key = event["decision_utc"], event["side"]
            require(key not in actual, key, "duplicate CSV event")
            actual[key] = event
    months = sorted(path.name.removesuffix("-bars.json") for path in args.data_dir.glob("*-bars.json"))
    require(months, args.data_dir, "no official quarter bars")
    total = 0
    for month in months:
        count = 0
        for expected in expected_events(args.data_dir, month):
            key = expected["decision_utc"], str(expected["side"])
            require(key in actual, key, "event omitted from CSV")
            compare(expected, actual.pop(key))
            count += 1
        total += count
        print(month, count, "events verified", flush=True)
    require(not actual, "unexpected CSV events", sorted(actual))
    print("Verified", total, "events")


if __name__ == "__main__":
    main()
