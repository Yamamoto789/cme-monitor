import unittest
import os
import subprocess
import time
from types import SimpleNamespace
from unittest.mock import patch
from rithmic_live import Session, serve
from rithmic_book import Book
from wire import TYPES


def msg(kind, **kw):
    return TYPES[kind](template_id=kind,**kw)


def demo_run(s, login):
    books={}
    now=time.time()
    for name,p in [('ESH7',22000),('NQH7',80000)]:
        # Exercise the selected backend through normal feed messages, never inject book state.
        requests=[]
        b=books[name]=s.book_type(name,lambda kind,**kw:requests.append((kind,kw)),s.args.levels)
        contract=dict(symbol=name,exchange="CME")
        b.accept(msg(101,user_msg=[name],rp_code=["0"]),now)
        b.accept(msg(156,**contract,update_type=3,
                     bid_price=[(p+i)/4 for i in range(-14,1)],bid_size=list(range(6,21)),
                     ask_price=[(p+i)/4 for i in range(1,14)],ask_size=list(range(21,34))),now)
        for _ in range(10):
            b.reconcile(now)
        for kind,req in requests:
            if kind!=115:continue
            price=req["depth_price"]
            tag=req["user_msg"]
            b.accept(msg(118,user_msg=tag,rp_code=["0"]),now)
            b.accept(msg(116,**contract,user_msg=tag,depth_side=1 if price*4<=p else 2,
                         depth_price=price,depth_size=[20+int(price*4)-p],depth_order_priority=[1],
                         exchange_order_id=[str(price)],rp_code=["0"]),now)
        for i in (0,1,2):
            b.accept(msg(150,**contract,ssboe=int(now)-10+i*5,trade_price=(p+i)/4,
                         trade_size=3,aggressor=1,presence_bits=1),now)
    with s.lock:s.books=books;s.epoch=1;s.status="測試夾具"
    s.ready.set()
    s.stop.wait(25)


def browser_run(args,login,real=False):
    s=Session(args)
    if not real:s.run=lambda auth:demo_run(s,auth)
    procs=[]
    def launch(url):
        p=subprocess.Popen(['node','replay/rithmic-test.cjs']+(['--market'] if real else []), stdin=subprocess.PIPE)
        p.stdin.write(url.encode())
        p.stdin.close()
        procs.append(p)
    serve(s,login,launch,120 if real else 16)
    print('bridge closed',s.stop.is_set(),flush=True)
    if procs[0].wait(timeout=12):raise RuntimeError('UI check failed')


if __name__=='__main__' and os.getenv('RIT_SCREEN'):
    browser_run(SimpleNamespace(login='test',contract='H7',levels=40,engine=os.getenv('RIT_ENGINE','auto')),None)

if __name__=='__main__' and not os.getenv('RIT_SCREEN'):
    import sys
    if len(sys.argv)==4 and sys.argv[1]=='--market':
        import probe
        args=SimpleNamespace(login='test',contract='H7',host=probe.TEST_HOST,app='CME Monitor',
                             levels=40,user_file=sys.argv[2],password_file=sys.argv[3])
        if 'Rithmic Test' not in probe.discover(args.host):sys.exit(2)
        try:
            browser_run(args,probe.credentials(args),True)
        except Exception as exc:
            print(type(exc).__name__)
            sys.exit(1)


class BookTests(unittest.TestCase):
    def setUp(self):
        self.sent=[]
        self.b=Book('ESH7',lambda n,**kw:self.sent.append((n,kw)))
        self.b.depth[400]=('B',10)
        self.b.reconcile(1)
        self.l=self.b.levels[400]
        self.b.accept(msg(118,user_msg=[self.l.tag],rp_code=['0']),1)
        self.assertTrue(self.l.ack)

    def snapshot(self):
        self.b.accept(msg(116,user_msg=[self.l.tag],depth_price=100,depth_side=1,depth_size_64=[10],
                          depth_order_priority=[5],exchange_order_id=['test-id'],sequence_number=2,
                          symbol='ESH7',exchange='CME'),1)
        self.b.accept(msg(116,user_msg=[self.l.tag],rp_code=['0']),1)

    def act(self,n,size,at=2,op=2,oid='test-id'):
        self.b.accept(msg(160,exchange='CME',symbol='ESH7',update_type=[op],transaction_type=[1],
                          depth_price=[100],depth_size_64=[size],sequence_number=n,exchange_order_id=[oid]),at)

    def trade(self,n,at=2,oid='test-id'):
        self.b.accept(msg(150,exchange='CME',symbol='ESH7',presence_bits=1,ssboe=14000,
                         trade_size_64=n,trade_price=100,exchange_order_id=oid,aggressor=2),at)

    def test_snapshot_race(self):
        self.act(2,9)
        self.act(3,8)
        self.snapshot()
        self.assertEqual(self.l.orders['test-id'][1],8)
        self.assertIsNone(self.b.view(0,2)['rows'][0][3])
        self.b.depth[400]=('B',8)
        self.assertEqual(self.b.view(0,2)['rows'][0][-1],[8])
        self.assertNotIn('test-id',str(self.b.view(0,2)))

    def test_backwards_sequence_rebuild(self):
        self.snapshot()
        self.act(1,2)
        self.assertFalse(self.b.levels)
        self.assertEqual(self.sent[-1][1]['request'],2)
        self.b.reconcile(6)
        self.assertNotEqual(self.b.levels[400].tag,self.l.tag)

    def test_partial_fill_and_unmatched(self):
        self.snapshot()
        self.act(3,4)
        self.trade(3)
        self.trade(3,2.1,'other')
        self.b.expire(4)
        self.assertEqual(self.b.pair_count,1)
        self.assertEqual(self.b.events[0][1:4],['未配對減量',400,3])
        self.assertEqual(self.b.view(1,4)['ticks'][0][0],2)

    def test_signals(self):
        self.snapshot()
        for i in range(3):
            self.trade(7,2+i)
            self.act(3+i*2,3,2+i)
            self.act(4+i*2,10,2.1+i)
        self.act(10,24,6,1,'big')
        self.act(11,0,6.5,3,'big')
        self.b.expire(9)
        self.assertTrue({'冰山候選','吸收候選','快速撤量候選'} <= {e[1] for e in self.b.events})

    def test_atomic_depth(self):
        self.b.mbp(msg(156,update_type=4,bid_price=[100],bid_size_64=[5]))
        self.assertEqual(self.b.depth[400][1],10)
        self.b.mbp(msg(156,update_type=6,ask_price=[100.25],ask_size_64=[1]))
        self.assertEqual(self.b.depth,{400:('B',5),401:('A',1)})
        self.b.mbp(msg(156,update_type=1))
        self.assertFalse(self.b.depth)

    def test_no_reuse_after_disconnect(self):
        s=Session(SimpleNamespace(login='test',contract='H7',levels=40))
        s.books['ESH7']=self.b
        self.trade(5)
        s.reset('offline')
        self.assertNotIn('ticks',s.result('ES',0,1))
        self.assertEqual(s.epoch,1)

    def test_default_covers_more_than_forty_visible_prices(self):
        b=Book('ESH7',lambda *a,**kw:None)
        b.depth={p:('B' if p<410 else 'A',5) for p in range(390,433)}
        for n in range(15):b.reconcile(1+n*.31)
        self.assertEqual(set(b.levels),set(b.depth))
        self.assertTrue(all(row[3] is None for row in b.view(0,6)['rows']))

    def test_snapshot_rejection_and_late_ack(self):
        self.b.accept(msg(116,user_msg=[self.l.tag],rq_handler_rp_code=['7']),2)
        self.assertEqual(self.b.gaps,1)
        self.b.reconcile(6)
        self.b.accept(msg(118,user_msg=[self.l.tag],rp_code=['0']),7)
        self.assertFalse(self.b.levels[400].ack)

    def test_reset_and_pending_trade(self):
        self.snapshot()
        self.act(3,0,2,3)
        self.b.depth.clear()
        self.b.reconcile(2.05)
        self.trade(10,2.1)
        self.assertEqual(self.b.pair_count,1)
        self.b.accept(msg(156,symbol='ESH7',exchange='CME',update_type=1),2.2)
        self.assertFalse(self.b.hits)
        self.assertFalse(self.b.matches)

    def test_disconnect_retries_only_network_errors(self):
        import probe
        s=Session(SimpleNamespace(login='test',contract='H7',levels=40))
        with patch.object(s,'stream',side_effect=[TimeoutError(),probe.ProbeError("denied")]) as stream, \
             patch.object(s.stop,'wait',return_value=False),patch('builtins.print'):
            s.run(('fixture','fixture'))
            self.assertEqual(stream.call_count,2)
        self.assertTrue(s.error)
        self.assertFalse(s.books)

    def test_loopback_auth(self):
        from rithmic_live import Handler,ThreadingHTTPServer
        from http.client import HTTPConnection
        from threading import Thread
        with ThreadingHTTPServer(('127.0.0.1',0),Handler) as server:
            session=server.session=Session(SimpleNamespace(login='test',contract='H7',levels=40))
            server.html=b''
            th=Thread(target=server.serve_forever,daemon=True)
            th.start()
            try:
                url='/feed/NQ/0/0'
                auth={'Authorization':'Bearer '+session.token}
                for method,path,h,want in [('GET',url,{},403),('GET',url,dict(auth,Host='foreign.example'),403),
                                           ('GET',url,dict(auth,Origin='https://foreign.example'),403),
                                           ('POST','/stop',auth,403),('GET',url,auth,200)]:
                    c=HTTPConnection('127.0.0.1',server.server_port,timeout=2)
                    c.request(method,path,headers=h)
                    res=c.getresponse()
                    self.assertEqual(res.status,want)
                    self.assertNotIn(session.token.encode(),res.read())
                    c.close()
                self.assertFalse(session.stop.is_set())
            finally:
                server.shutdown()
                th.join(2)
