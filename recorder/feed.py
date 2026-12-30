"""Binance public spot feed for BTCUSDT/ETHUSDT. No keys, no persistence."""
import asyncio
import json
import math
import ssl
import time
import urllib.error
import urllib.request

import certifi
from websockets.asyncio.client import connect

SYMBOLS = ('BTCUSDT', 'ETHUSDT')
REST = 'https://data-api.binance.vision/api/v3/'
WS = 'wss://data-stream.binance.vision/stream?streams='
SYNC_TIMEOUT = 12.0
DEPTH_TIMEOUT = 5.0
FRAME_SECONDS = 1.0
REFRESH_MIN_SECONDS = 30.0
EDGE_FRACTION = 0.1
MAX_PENDING = 2000
MAX_LEVELS = 100_000


class FeedError(Exception):
    """A recoverable session failure with a short, user-safe message."""

    def __init__(self, message, retry_after=0):
        super().__init__(message)
        self.retry_after = retry_after


class _EmitError(Exception):
    pass


def _now_ms():
    return int(time.time() * 1000)


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _trade_row(ms, ident, price, size, maker):
    exact, amount = float(price), float(size)
    if not (_is_int(ms) and _is_int(ident) and isinstance(maker, bool)
            and math.isfinite(exact) and exact > 0 and math.isfinite(amount)):
        raise FeedError('逐筆欄位無效')
    qty = round(amount * 1e8)
    if qty <= 0:
        raise FeedError('逐筆欄位無效')
    return {'ms': ms, 'id': ident, 'price': math.floor(exact), 'exact': exact,
            'side': 'A' if maker else 'B', 'qty': qty}


class _Book:
    def __init__(self, snapshot):
        self.seq = snapshot.get('lastUpdateId')
        bids, asks = snapshot.get('bids'), snapshot.get('asks')
        if not _is_int(self.seq) or not bids or not asks:
            raise FeedError('快照無效')
        self.low, self.high = float(bids[-1][0]), float(asks[-1][0])
        self.raw = {'B': {}, 'A': {}}
        self._update(bids, asks)
        self.bid_room, self.ask_room = self.bid - self.low, self.high - self.ask

    def diff(self, msg):
        """Apply one depth event; return False if the snapshot already covers it."""
        first, last = msg.get('U'), msg.get('u')
        if not _is_int(first) or not _is_int(last) or first > last:
            raise FeedError('深度序號無效')
        if last <= self.seq:
            return False
        if first > self.seq + 1:
            raise FeedError('深度序號中斷')
        self._update(msg['b'], msg['a'])
        self.seq = last
        return True

    def _update(self, bids, asks):
        for side, rows in (('B', bids), ('A', asks)):
            book = self.raw[side]
            for px, q in rows:
                price, amount = float(px), float(q)
                if not math.isfinite(price) or not math.isfinite(amount) or amount < 0:
                    raise FeedError('無效的掛量')
                if not self.low <= price <= self.high:
                    continue
                qty = round(amount * 1e8)
                if qty:
                    book[price] = qty
                else:
                    book.pop(price, None)
        if not self.raw['B'] or not self.raw['A']:
            raise FeedError('超出快照範圍')
        self.bid, self.ask = max(self.raw['B']), min(self.raw['A'])
        if self.bid >= self.ask:
            raise FeedError('報價交叉')
        if len(self.raw['B']) + len(self.raw['A']) > MAX_LEVELS:
            raise FeedError('深度檔位過多')

    def near_edge(self):
        return (self.bid - self.low < self.bid_room * EDGE_FRACTION
                or self.high - self.ask < self.ask_room * EDGE_FRACTION)

    def frame(self, ms):
        mid = math.floor(self.bid)
        low, high = max(self.low, mid - 40), min(self.high, mid + 41)
        levels = {}
        for side, book in self.raw.items():
            for price, qty in book.items():
                p = math.floor(price)
                if low <= p and p + 1 <= high:
                    key = f'{side}{p}'
                    levels[key] = levels.get(key, 0) + qty
        return {'ms': ms, 'bid': self.bid, 'ask': self.ask, 'low': low, 'high': high,
                'levels': [[k, v] for k, v in levels.items()]}


def _ssl_context():
    return ssl.create_default_context(cafile=certifi.where())


def _get(url):
    request = urllib.request.Request(url, headers={'Cache-Control': 'no-store'})
    try:
        with urllib.request.urlopen(request, timeout=10, context=_ssl_context()) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        try:
            retry_after = min(3600, int(error.headers.get('Retry-After', 0)))
        except (TypeError, ValueError):
            retry_after = 0
        if error.code in (418, 429):
            retry_after = max(retry_after, 60)
        raise FeedError(f'REST HTTP {error.code}', retry_after) from None
    except (OSError, ValueError):
        raise FeedError('REST 連線失敗') from None


async def _fetch_json(url):
    return await asyncio.to_thread(_get, url)


class _Session:
    def __init__(self, symbol, send, memory):
        self.symbol = symbol
        self.send = send
        self.memory = memory
        self.previous_id = memory.get('last_id')
        self.trade_id = None
        self.first_ws_id = None
        self.rest_last_id = None
        self.book = None
        self.pending = []
        self.gap = False
        self.backfilled = False
        self.announced = False

    async def run(self):
        name = self.symbol.lower()
        url = f'{WS}{name}@trade/{name}@depth@100ms'
        async with connect(url, ssl=_ssl_context(), open_timeout=10, close_timeout=2,
                           max_size=4 * 2**20, max_queue=256) as socket:
            tasks = [asyncio.create_task(self._receive(socket))]
            try:
                # The socket is subscribed before either REST request, so the two overlap.
                tasks.append(asyncio.create_task(self._backfill()))
                pending = set(tasks)
                while tasks[0] in pending:
                    done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    async def _backfill(self):
        for attempt in range(3):
            rows = await _fetch_json(f'{REST}trades?symbol={self.symbol}&limit=1000')
            trades = [_trade_row(t['time'], t['id'], t['price'], t['qty'], t['isBuyerMaker'])
                      for t in rows]
            for trade in trades:
                self._emit_trade(trade)
            # A stale REST answer could leave a hole just before the first socket trade.
            if self.first_ws_id is None or (trades and trades[-1]['id'] >= self.first_ws_id - 1):
                break
            await asyncio.sleep(0.5 * (attempt + 1))
        else:
            raise FeedError('近期回補未銜接')
        self.rest_last_id = trades[-1]['id'] if trades else None
        self.gap = bool(self.previous_id is not None and trades
                        and trades[0]['id'] > self.previous_id + 1)
        self.backfilled = True
        self._announce()

    def _announce(self):
        if self.book is None or not self.backfilled or self.announced:
            return
        self.announced = True
        message = '接收中 · 中斷期間成交有缺口' if self.gap else '接收中'
        self.send('status', {'state': 'live', 'message': message})

    def _emit_trade(self, trade):
        self.memory['last_id'] = max(trade['id'], self.memory.get('last_id') or 0)
        self.send('trade', trade)

    async def _receive(self, socket):
        loop = asyncio.get_running_loop()
        snapshot_task = None
        started = depth_seen = loop.time()
        synced_at = last_frame = 0.0
        applied = 0
        recv_task = asyncio.create_task(socket.recv())
        try:
            while True:
                now = loop.time()
                deadline = depth_seen + DEPTH_TIMEOUT if self.book else started + SYNC_TIMEOUT
                if now >= deadline:
                    raise FeedError('行情過期')
                waiting = {recv_task} | ({snapshot_task} if snapshot_task else set())
                done, _ = await asyncio.wait(waiting, timeout=deadline - now,
                                             return_when=asyncio.FIRST_COMPLETED)
                if recv_task in done:
                    data = json.loads(recv_task.result())['data']
                    recv_task = asyncio.create_task(socket.recv())
                    ms = _now_ms()
                    if data['s'] != self.symbol or abs(ms - data['E']) > 15000:
                        raise FeedError('商品或事件時間異常')
                    if data['e'] == 'trade':
                        self._socket_trade(data)
                    elif data['e'] == 'depthUpdate':
                        depth_seen = loop.time()
                        if self.book is None:
                            self.pending.append(data)
                            if len(self.pending) > MAX_PENDING:
                                raise FeedError('深度緩衝過多')
                            if snapshot_task is None:
                                snapshot_task = asyncio.create_task(self._snapshot())
                        else:
                            applied += self.book.diff(data)
                            if applied >= 100:
                                self.memory['attempts'] = 0
                            if depth_seen - last_frame >= FRAME_SECONDS:
                                last_frame = depth_seen
                                self.send('frame', self.book.frame(ms))
                            if depth_seen - synced_at >= REFRESH_MIN_SECONDS and self.book.near_edge():
                                raise FeedError('更新快照範圍')
                if snapshot_task and snapshot_task.done():
                    book = _Book(snapshot_task.result())
                    snapshot_task = None
                    for diff in self.pending:
                        book.diff(diff)
                    self.pending.clear()
                    self.book = book
                    depth_seen = synced_at = last_frame = loop.time()
                    self.send('frame', book.frame(_now_ms()))
                    self._announce()
        finally:
            tasks = [t for t in (recv_task, snapshot_task) if t]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _snapshot(self):
        for attempt in range(3):
            data = await _fetch_json(f'{REST}depth?symbol={self.symbol}&limit=1000')
            seq = data.get('lastUpdateId')
            if _is_int(seq) and seq >= self.pending[0]['U'] - 1:
                return data
            await asyncio.sleep(0.5 * (attempt + 1))
        raise FeedError('快照過舊')

    def _socket_trade(self, data):
        trade = _trade_row(data['T'], data['t'], data['p'], data['q'], data['m'])
        if self.trade_id is not None:
            if trade['id'] <= self.trade_id:
                return
            if trade['id'] != self.trade_id + 1:
                raise FeedError('成交序號中斷')
        else:
            self.first_ws_id = trade['id']
            if self.rest_last_id is not None and self.first_ws_id > self.rest_last_id + 1:
                raise FeedError('近期回補未銜接')
        self.trade_id = trade['id']
        self._emit_trade(trade)


async def stream(symbol, emit, stop):
    """Stream one symbol into emit(kind, data) until stop is set.

    Exceptions raised by emit are propagated; feed failures are retried.
    """
    if symbol not in SYMBOLS:
        raise ValueError('未知商品')

    def send(kind, data):
        if stop.is_set():
            return
        try:
            emit(kind, data)
        except Exception as error:
            raise _EmitError from error

    memory = {'attempts': 0, 'last_id': None}
    stopped = asyncio.create_task(stop.wait())
    session = None
    try:
        while not stop.is_set():
            send('status', {'state': 'connecting', 'message': '同步中'})
            session = asyncio.create_task(_Session(symbol, send, memory).run())
            await asyncio.wait({session, stopped}, return_when=asyncio.FIRST_COMPLETED)
            if stop.is_set():
                break
            retry_after = 0
            try:
                session.result()
                reason = '連線中斷'
            except _EmitError:
                raise
            except FeedError as error:
                reason, retry_after = str(error), error.retry_after
            except Exception:
                # Third-party error text may include proxy URLs, so it is not forwarded.
                reason = '連線中斷'
            memory['attempts'] += 1
            delay = max(retry_after, min(30.0, 1.5 * memory['attempts']))
            send('status', {'state': 'retrying', 'message': f'{reason} · 將重新同步'})
            await asyncio.wait({stopped}, timeout=delay)
    except _EmitError as error:
        raise error.__cause__
    finally:
        tasks = [t for t in (session, stopped) if t]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
