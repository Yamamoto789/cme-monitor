"""Offline tests: the WebSocket and REST layers are replaced with fakes."""
import asyncio
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import feed  # noqa: E402

SNAPSHOT = {'lastUpdateId': 100,
            'bids': [['100.50', '1'], ['100.10', '2'], ['40.00', '1']],
            'asks': [['101.00', '1'], ['101.20', '0.5'], ['200.00', '1']]}


def depth(first, last, bids=(), asks=(), symbol='BTCUSDT'):
    return {'e': 'depthUpdate', 's': symbol, 'E': feed._now_ms(), 'U': first, 'u': last,
            'b': list(bids), 'a': list(asks)}


def trade(ident, maker=False, symbol='BTCUSDT'):
    now = feed._now_ms()
    return {'e': 'trade', 's': symbol, 'E': now, 'T': now - 5, 't': ident,
            'p': '100.75', 'q': '0.00000003', 'm': maker}


def rest_trade(ident):
    return {'id': ident, 'time': 1000 + ident, 'price': '100.75', 'qty': '0.5',
            'isBuyerMaker': True}


class FakeSocket:
    def __init__(self, messages):
        self.queue = asyncio.Queue()
        for message in messages:
            self.queue.put_nowait(message)
        self.closed = False

    async def recv(self):
        message = await self.queue.get()
        if isinstance(message, Exception):
            raise message
        return json.dumps({'data': message})

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.closed = True


class BookTest(unittest.TestCase):
    def test_frame_matches_archive_format(self):
        frame = feed._Book(SNAPSHOT).frame(5)
        self.assertEqual((frame['ms'], frame['bid'], frame['ask']), (5, 100.5, 101.0))
        self.assertEqual((frame['low'], frame['high']), (60, 141))
        self.assertEqual(dict(frame['levels']), {'B100': 300_000_000, 'A101': 150_000_000})

    def test_sequence_and_removal(self):
        book = feed._Book(SNAPSHOT)
        self.assertFalse(book.diff(depth(90, 100, bids=[['100.50', '9']])))
        self.assertTrue(book.diff(depth(99, 102, bids=[['100.50', '0']])))
        self.assertEqual((book.bid, book.seq), (100.1, 102))
        with self.assertRaisesRegex(feed.FeedError, '中斷'):
            book.diff(depth(104, 105))

    def test_crossed_book_and_range(self):
        book = feed._Book(SNAPSHOT)
        book.diff(depth(101, 101, bids=[['500', '1']]))
        self.assertEqual(book.bid, 100.5)
        with self.assertRaisesRegex(feed.FeedError, '交叉'):
            book.diff(depth(102, 102, bids=[['150', '1']]))

    def test_near_edge(self):
        book = feed._Book(SNAPSHOT)
        self.assertFalse(book.near_edge())
        book.diff(depth(101, 101, bids=[['100.50', '0'], ['100.10', '0']]))
        self.assertTrue(book.near_edge())

    def test_trade_row(self):
        self.assertEqual(feed._trade_row(1, 2, '100.75', '0.00000003', True),
                         {'ms': 1, 'id': 2, 'price': 100, 'exact': 100.75, 'side': 'A', 'qty': 3})
        for bad in (('nan', '1'), ('1', '0'), ('1', 'inf')):
            with self.assertRaises(feed.FeedError):
                feed._trade_row(1, 2, *bad, False)


class StreamTest(unittest.IsolatedAsyncioTestCase):
    async def test_first_socket_trade_after_stale_backfill(self):
        session = feed._Session('BTCUSDT', self.emit, {})
        with mock.patch.object(feed, '_fetch_json', return_value=self.rest('trades')):
            await session._backfill()
        with self.assertRaisesRegex(feed.FeedError, '未銜接'):
            session._socket_trade(trade(12))

    def setUp(self):
        self.events = []
        self.stop = asyncio.Event()
        self.sockets = []
        self.urls = []

    def emit(self, kind, data):
        self.events.append((kind, data))

    def kinds(self, kind):
        return [data for name, data in self.events if name == kind]

    def states(self):
        return [data['state'] for data in self.kinds('status')]

    def patch(self, sessions, rest):
        sessions = iter(sessions)

        def connect(url, **options):
            self.assertIsNotNone(options['ssl'])
            socket = FakeSocket(next(sessions, []))
            self.sockets.append(socket)
            return socket

        async def fetch(url):
            self.urls.append(url)
            return rest(url)

        for name, value in (('connect', connect), ('_fetch_json', fetch)):
            patcher = mock.patch.object(feed, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    async def until(self, condition):
        async with asyncio.timeout(5):
            while not condition():
                await asyncio.sleep(0.005)

    async def finish(self, task):
        self.stop.set()
        async with asyncio.timeout(1):
            await task

    def rest(self, url, ids=(8, 9, 10)):
        return SNAPSHOT if '/depth?' in url else [rest_trade(i) for i in ids]

    async def test_sync_emits_trades_frame_and_live(self):
        self.patch([[trade(10), depth(101, 101), trade(11, True)]], self.rest)
        task = asyncio.create_task(feed.stream('BTCUSDT', self.emit, self.stop))
        await self.until(lambda: 'live' in self.states() and len(self.kinds('trade')) == 5)
        await self.finish(task)
        self.assertEqual(sorted(t['id'] for t in self.kinds('trade')), [8, 9, 10, 10, 11])
        self.assertEqual(len(self.kinds('frame')), 1)
        self.assertEqual(self.states(), ['connecting', 'live'])
        self.assertTrue(self.sockets[0].closed)

    async def test_trade_gap_reconnects_and_backfills_again(self):
        first = [depth(101, 101), trade(10), trade(12)]
        self.patch([first, [depth(101, 101)]], self.rest)
        with mock.patch.object(feed.asyncio, 'wait', self.fast_backoff(asyncio.wait)):
            task = asyncio.create_task(feed.stream('BTCUSDT', self.emit, self.stop))
            await self.until(lambda: self.states().count('connecting') == 2
                             and self.states()[-1] == 'live')
            await self.finish(task)
        self.assertIn('retrying', self.states())
        self.assertEqual(sum('/trades?' in url for url in self.urls), 2)
        self.assertTrue(all(socket.closed for socket in self.sockets))

    @staticmethod
    def fast_backoff(real_wait):
        def wait(aws, *, timeout=None, return_when=asyncio.ALL_COMPLETED):
            if timeout is not None and return_when == asyncio.ALL_COMPLETED:
                timeout = 0.01
            return real_wait(aws, timeout=timeout, return_when=return_when)
        return wait

    async def test_long_outage_reports_gap(self):
        answers = iter(([8, 9], [50, 51]))
        self.patch([[depth(101, 101), ConnectionError('secret')], [depth(101, 101)]],
                   lambda url: SNAPSHOT if '/depth?' in url
                   else [rest_trade(i) for i in next(answers)])
        with mock.patch.object(feed.asyncio, 'wait', self.fast_backoff(asyncio.wait)):
            task = asyncio.create_task(feed.stream('BTCUSDT', self.emit, self.stop))
            await self.until(lambda: any('缺口' in s['message'] for s in self.kinds('status')))
            await self.finish(task)
        self.assertNotIn('secret', str(self.kinds('status')))

    async def test_stale_snapshot_is_refetched(self):
        answers = iter((dict(SNAPSHOT, lastUpdateId=50), SNAPSHOT))
        self.patch([[depth(101, 101)]],
                   lambda url: next(answers) if '/depth?' in url else [])
        task = asyncio.create_task(feed.stream('BTCUSDT', self.emit, self.stop))
        await self.until(lambda: self.kinds('frame') and 'live' in self.states())
        await self.finish(task)
        self.assertNotIn('retrying', self.states())

    async def test_silence_times_out(self):
        self.patch([[]], self.rest)
        with mock.patch.object(feed, 'SYNC_TIMEOUT', 0.02):
            task = asyncio.create_task(feed.stream('BTCUSDT', self.emit, self.stop))
            await self.until(lambda: 'retrying' in self.states())
            await self.finish(task)  # stop must interrupt the backoff sleep

    async def test_cancel_closes_socket(self):
        self.patch([[]], self.rest)
        task = asyncio.create_task(feed.stream('BTCUSDT', self.emit, self.stop))
        await self.until(lambda: self.sockets and self.urls)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(self.sockets[0].closed)
        self.assertEqual(len(asyncio.all_tasks()), 1)

    async def test_emit_error_propagates(self):
        self.patch([[trade(10)]], self.rest)

        def emit(kind, data):
            if kind == 'trade':
                raise OSError('disk full')

        with self.assertRaisesRegex(OSError, 'disk full'):
            async with asyncio.timeout(1):
                await feed.stream('BTCUSDT', emit, self.stop)

    async def test_preset_stop_and_unknown_symbol(self):
        self.stop.set()
        await feed.stream('ETHUSDT', self.emit, self.stop)
        self.assertEqual(self.events, [])
        with self.assertRaises(ValueError):
            await feed.stream('SOLUSDT', self.emit, self.stop)


if __name__ == '__main__':
    unittest.main()
