"""Short, read-only Rithmic ticker plant diagnostic. Defaults to public discovery."""
import argparse
from collections import Counter
from contextlib import suppress
from datetime import datetime, timezone
import getpass
import json
import math
from pathlib import Path
import re
import ssl
import sys
import time
import warnings

import certifi
from websockets.sync.client import connect
from wire import encode, decode, SDK_ACTIVE, TEMPLATE_VERSION

TEST_HOST = "rituz00100.rithmic.com"
SYSTEMS = {"test": "Rithmic Test", "paper": "Rithmic Paper Trading"}
ROOTS = ("NQ", "ES")


class ProbeError(Exception):
    """Messages here must never contain server text or secrets."""


def report(step, **details):
    print(json.dumps(dict(utc=datetime.now(timezone.utc).isoformat(timespec="seconds"),
                          step=step, **details), ensure_ascii=False), flush=True)


def endpoint(host):
    # No userinfo, path, IP literals, non-Rithmic domains or redirects.
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}\.rithmic\.com", host):
        raise ProbeError("Expected a Rithmic gateway hostname")
    return f"wss://{host}:443"


def open_ws(host):
    ctx = ssl.create_default_context(cafile=certifi.where())
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.keylog_filename = None
    ws = connect(endpoint(host), ssl=ctx, proxy=None, compression=None,
                 open_timeout=10, close_timeout=2, max_size=4*1024*1024)
    # Login uses a fresh connection. Never send credentials on a redirect.
    if ws.response.status_code != 101 or ws.request.path != "/" or ws.socket.server_hostname != host:
        ws.close()
        raise ProbeError("Unexpected gateway")
    return ws


def code(msg):
    codes = list(msg.rp_code)
    if not codes:
        return "missing"
    return codes[0] if re.fullmatch(r"-?\d{1,8}", codes[0]) else "unspecified"


def require_response(msg, kind):
    if msg.template_id != kind:
        raise ProbeError(f"Expected {kind}, received {msg.template_id}")
    if code(msg) != "0":
        raise ProbeError(f"Template {kind} not successful, code={code(msg)}")


def discover(host):
    with open_ws(host) as ws:
        report("gateway", host=host, tls=ws.socket.version(), websocket=ws.response.status_code)
        ws.send(encode(16, user_msg=["CME Monitor"]))
        info = decode(ws.recv(timeout=10))
        require_response(info, 17)
        available = [name for name in SYSTEMS.values() if name in info.system_name]
        report("systems", template=17, rp_code=code(info), total=len(info.system_name),
               matching=available)
        return available


def credentials(args):
    if args.user_file and args.password_file:
        user, password = (Path(f).read_text().rstrip("\r\n")
                          for f in (args.user_file, args.password_file))
    elif not args.user_file and not args.password_file and sys.stdin.isatty():
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            user = getpass.getpass("Rithmic user (hidden): ")
            password = getpass.getpass("Rithmic password (hidden): ")
    else:
        raise ProbeError("Provide both secure input files or use an interactive terminal")
    if not user or not password or any(ch in user+password for ch in "\r\n\0"):
        raise ProbeError("Invalid input")
    return user, password


def quantity(msg, key):
    """Prefer explicit 64-bit sizes, including zero, with older gateway fallback."""
    wide = key + "_64"
    field = msg.DESCRIPTOR.fields_by_name.get(wide)
    if field is not None:
        if field.is_repeated:
            return getattr(msg, wide) or getattr(msg, key)
        if msg.HasField(wide):
            return getattr(msg, wide)
    return getattr(msg, key)


def instrument(m):
    sym = m.trading_symbol
    if (m.trading_exchange or m.exchange) != "CME":
        return None
    match = re.fullmatch(r"(NQ|ES)[HMUZ]\d{1,4}", sym)
    return match.group(1) if match else None


class Sample:
    def __init__(self, send, contract=None, both_sides=False):
        self.send = send
        self.contract = contract
        self.both_sides = both_sides
        self.symbols = {}
        self.counts = {root: Counter() for root in ROOTS}
        self.levels = {root: {} for root in ROOTS}
        self.tags = set(ROOTS)
        # Compare (price, ID) only for explicitly sampled price levels.
        # An ID on both streams is evidence of overlap, not execution attribution.
        self.trade_ids = {root: set() for root in ROOTS}
        self.depth_ids = {root: set() for root in ROOTS}
        self.last_stamp = {}
        self.snapshot_stamp = {}
        self.last_price = {}
        self.level_source = {}
        self.responses = {}

    def start(self):
        for root in ROOTS:
            if self.contract:
                self.send(109, search_text=root, exchange="CME", instrument_type=1,
                          pattern=2, user_msg=[root])
                self.subscribe(root, root+self.contract, "explicit_month")
                continue
            self.send(113, user_msg=[root], symbol=root, exchange="CME", need_updates=False)

    def subscribe(self, root, symbol, source):
        self.symbols[root] = symbol
        report(source, exchange="CME", root=root, symbol=symbol)
        self.send(100, symbol=symbol, exchange="CME", request=1,
                  update_bits=1|2|4, user_msg=[root])

    def request_level(self, root, price, source, side="single"):
        levels = self.levels[root]
        if price in levels or side in levels.values() or not math.isfinite(price) or price <= 0:
            return
        levels[price] = side
        tag = f"{root}-{side}" if self.both_sides else root
        self.tags.add(tag)
        self.level_source[tag] = source
        params = dict(symbol=self.symbols[root], exchange="CME", depth_price=price, user_msg=[tag])
        self.send(117, request=1, **params)
        self.send(115, **params)

    def fallback_levels(self):
        if self.contract and not self.both_sides:
            for root, price in self.last_price.items():
                self.request_level(root, price, "last_trade")

    def accept(self, m):
        tid = m.template_id
        if tid in (75, 77, 13):
            raise ProbeError(f"Rejected/ended by server, template={tid}")
        key = m.user_msg[0] if tid in (110,116,114,101,118) and m.user_msg and m.user_msg[0] in self.tags else "unknown"
        if tid == 110:
            if m.rp_code:
                self.responses[f"110:{key}"] = code(m)
            match = re.fullmatch(r"(NQ|ES)[HMUZ]\d{1,4}", m.symbol)
            if match and m.exchange == "CME":
                root = match.group(1)
                c = self.counts[root]
                c["contract_matches"] += 1
                if self.symbols.get(root) == m.symbol:
                    c["requested_symbol_listed"] += 1
            return
        if tid == 116 and (m.rp_code or m.rq_handler_rp_code):
            if m.rp_code:
                self.responses[f"116:{key}"] = code(m)
            if m.rq_handler_rp_code and m.rq_handler_rp_code[0] != "0":
                status = m.rq_handler_rp_code[0]
                self.responses[f"116-handler:{key}"] = status if re.fullmatch(r"-?\d{1,8}", status) else "rejected"
                return
            if m.rp_code and code(m) != "0":
                return
        if tid in (114, 101, 118):
            self.responses[f"{tid}:{key}"] = code(m)
            if tid == 114 and code(m) in ("0", "missing"):
                root = instrument(m)
                if not root or root in self.symbols or key not in (root, "unknown"):
                    return
                self.subscribe(root, m.trading_symbol, "front_month")
            return
        if tid not in (116, 150, 151, 156, 160) or m.exchange != "CME":
            return
        root = next((k for k, v in self.symbols.items() if m.symbol == v), None)
        if not root:
            return
        c = self.counts[root]
        levels = self.levels[root]
        if tid == 150 and m.presence_bits & 1 and quantity(m, "trade_size") > 0 and m.trade_price > 0:
            self.last_price[root] = m.trade_price
            if m.is_snapshot:
                c["trade_images"] += 1
                if m.ssboe and 0 <= m.usecs < 1_000_000:
                    self.snapshot_stamp[root] = m.ssboe + m.usecs/1e6
                return
            c["trades"] += 1
            if m.exchange_order_id and m.exchange_order_id != "0":
                c["trades_with_order_id"] += 1
                if m.trade_price in levels:
                    self.trade_ids[root].add((m.trade_price, m.exchange_order_id))
            if m.aggressor_exchange_order_id and m.aggressor_exchange_order_id != "0":
                c["trades_with_aggressor_id"] += 1
            if m.aggressor in (1, 2):
                c["classified"] += 1
            if m.ssboe and 0 <= m.usecs < 1_000_000:
                self.last_stamp[root] = m.ssboe + m.usecs/1e6
        elif tid == 151:
            bid = m.presence_bits & 1 and math.isfinite(m.bid_price) and m.bid_price > 0
            ask = m.presence_bits & 2 and math.isfinite(m.ask_price) and m.ask_price > 0
            if not (bid or ask):
                return
            c["quote_images" if m.is_snapshot else "quote_updates"] += 1
            if self.both_sides:
                if bid and quantity(m, "bid_size") > 0:
                    self.request_level(root, m.bid_price, "best_quote", "bid")
                if ask and quantity(m, "ask_size") > 0:
                    self.request_level(root, m.ask_price, "best_quote", "ask")
            else:
                self.request_level(root, m.bid_price if bid else m.ask_price, "best_quote")
        elif tid == 156 and (len(m.bid_price) or len(m.ask_price)):
            c["book_frames"] += 1
            if self.both_sides and m.update_type not in (1, 2):
                for side, prices, sizes, best in (("bid", m.bid_price, quantity(m,"bid_size"), max),
                                                  ("ask", m.ask_price, quantity(m,"ask_size"), min)):
                    if len(prices) == len(sizes) and side not in levels.values():
                        price = best((p for p, s in zip(prices,sizes)
                                      if s > 0 and math.isfinite(p) and p > 0), default=None)
                        if price:
                            self.request_level(root, price, "book_frame", side)
        elif tid == 116 and m.depth_price in levels:
            ids = [x for x in m.exchange_order_id if x and x != "0"]
            c["mbo_snapshot_ids"] += len(ids)
            self.depth_ids[root].update((m.depth_price, oid) for oid in ids)
        elif tid == 160 and levels:
            if len(m.exchange_order_id) == len(m.depth_price):
                ids = [(price, oid) for oid, price in zip(m.exchange_order_id, m.depth_price)
                       if oid and oid != "0" and price in levels]
                self.depth_ids[root].update(ids)
                c["mbo_update_ids"] += len(ids)
            else:
                c["mbo_unaligned_frames"] += 1
            for action in m.update_type:
                if action in (1, 2, 3):
                    c[{1:"mbo_new", 2:"mbo_change", 3:"mbo_delete"}[action]] += 1
            c["mbo_priorities"] += len(m.depth_order_priority)
            if m.sequence_number:
                c["mbo_sequenced_frames"] += 1

    def finish(self):
        ok = True
        for root in ROOTS:
            c = self.counts[root]
            age = round(time.time()-self.last_stamp[root], 3) if root in self.last_stamp else None
            received = bool(c["trades"] and c["quote_updates"])
            ok &= received
            report("sample", root=root, symbol=self.symbols.get(root), counts=dict(c),
                   trade_timestamp_age_s=age, trade_and_quote_updates=received,
                   snapshot_timestamp_age_s=round(time.time()-self.snapshot_stamp[root], 3)
                   if root in self.snapshot_stamp else None,
                   mbo_level_source=({side:self.level_source[f"{root}-{side}"]
                                     for side in self.levels[root].values()}
                                     if self.both_sides else self.level_source.get(root)),
                   mbo_requested=bool(self.levels[root]),
                   same_price_shared_ids=len(self.trade_ids[root] & self.depth_ids[root]),
                   mbo_id_observed=bool(c["mbo_snapshot_ids"] or c["mbo_update_ids"]))
        report("response_codes", responses=self.responses)
        return ok


def sample(ws, seconds, heartbeat, contract=None, both_sides=False):
    def send(tid, **fields):
        ws.send(encode(tid, **fields))

    send(18)
    data = Sample(send, contract, both_sides)
    data.start()
    interval = min(5, max(0.5, heartbeat/2 if heartbeat else 5))
    end = time.monotonic()+seconds
    fallback_at = end-seconds+min(3, seconds/2) if contract else end
    beat = time.monotonic()+interval
    try:
        while (now := time.monotonic()) < end:
            if now >= fallback_at:
                data.fallback_levels()
                fallback_at = end
            if now >= beat:
                send(18)
                beat = now+interval
            try:
                msg = ws.recv(timeout=min(beat, end, fallback_at)-now)
            except TimeoutError:
                continue
            data.accept(decode(msg))
    finally:
        ok = data.finish()
    return ok


def run(args):
    available = discover(args.host)
    if not args.login:
        return 0
    system = SYSTEMS[args.login]
    if system not in available:
        raise ProbeError("Requested system missing. No login attempted.")
    app = (getattr(args, "app", None) or "").strip()
    if args.login == "paper" and not app:
        raise ProbeError("Paper Trading requires the approved application name via --app. No login attempted.")
    user, password = credentials(args)
    with open_ws(args.host) as ws:
        ws.send(encode(10, template_version=TEMPLATE_VERSION, user=user, password=password,
                       app_name=app or "CME Monitor", app_version="0.1.0", system_name=system,
                       infra_type=1, aggregated_quotes=False, user_msg=["probe"]))
        del user, password
        login = decode(ws.recv(timeout=10))
        require_response(login, 11)
        report("ticker_login", system=system, result="accepted",
               schema="RProtocolAPI 0.91.0.0" if SDK_ACTIVE else "async_rithmic",
               template_requested=TEMPLATE_VERSION,
               template_response=login.template_version if re.fullmatch(r"\d{1,3}\.\d{1,3}",login.template_version) else None)
        try:
            success = sample(ws, args.seconds, login.heartbeat_interval, getattr(args, "contract", None),
                             getattr(args, "both_sides", False))
        finally:
            with suppress(Exception):
                ws.send(encode(12))
    report("closed", received_both=success)
    return 0 if success else 3


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--host", default=TEST_HOST, help="Gateway from Rithmic (hostname only)")
    p.add_argument("--login", choices=SYSTEMS, help="Only for authorized API environments")
    p.add_argument("--app", help="Approved Rithmic application name (required for Paper Trading)")
    p.add_argument("--contract", help="Explicit quarterly contract suffix, e.g. H7. Also query the CME catalogue.")
    p.add_argument("--both-sides", action="store_true", help="Sample one visible bid and ask per contract, no last-trade fallback")
    p.add_argument("--seconds", type=int, choices=range(5,61), metavar="5..60", default=20)
    p.add_argument("--user-file", help="Private temporary file path, never a login value")
    p.add_argument("--password-file", help="Private temporary file path, never a password")
    args = p.parse_args()
    if args.contract is not None and not re.fullmatch(r"[HMUZ]\d{1,2}", args.contract):
        p.error("Expected an equity index quarterly contract month such as H7")
    try:
        return run(args)
    except ProbeError as e:
        report("stopped", reason=str(e))
    except Exception as e:
        # Suppress raw server responses, protobuf data, usernames and OS paths.
        report("stopped", error=type(e).__name__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
