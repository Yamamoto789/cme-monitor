"""In-memory CME price-level and per-order books. No network or trading code."""
from collections import deque
from itertools import islice, zip_longest
from dataclasses import dataclass, field
from math import isfinite
from probe import quantity

def ticks(price):
    return int(price*4) if isfinite(price) and 0 < price < 10**7 and (price*4).is_integer() else 0

@dataclass
class Level:
    tag: str
    started: float
    orders: dict = field(default_factory=dict)
    pending: list = field(default_factory=list)
    state: str = "loading"
    seq: int = 0
    ack: bool = False
    last_check: float = 0


class Book:
    """Prices are integer ticks. Use exchange order IDs in memory only."""
    def __init__(self, symbol, send, limit=0):
        self.symbol, self.send, self.limit = symbol, send, limit
        self.depth, self.stage, self.levels, self.tags = {}, None, {}, {}
        self.trades, self.events = deque(maxlen=60000), deque(maxlen=80)
        self.signals = deque(maxlen=64)
        self.matches, self.hits, self.flow = deque(), {}, deque()
        self.serial = self.number = self.last_ms = self.gaps = 0
        self.cooldown = {}
        self.failures = {}
        self.status = "訂閱中"
        self.seen = 0
        self.pair_count = 0
        self.last_signal = {}
        self.bbo = {}
        self.image = False

    def start(self):
        self.send(100, symbol=self.symbol, exchange="CME", request=1, update_bits=7,
                  user_msg=[self.symbol])

    def request(self, price, now):
        self.serial += 1
        tag = f"{self.symbol}-{self.serial}"
        self.levels[price] = Level(tag, now)
        self.tags[tag] = price
        args = dict(symbol=self.symbol, exchange="CME", depth_price=price/4, user_msg=[tag])
        self.send(117, request=1, **args)
        self.send(115, **args)

    def drop(self, price, now, failed=True):
        level = self.levels.pop(price)
        self.tags.pop(level.tag, None)
        if failed:
            self.matches=deque(v for v in self.matches if v[2]!=price)
            self.hits={k:v for k,v in self.hits.items() if k[1]!=price}
        self.send(117, request=2, symbol=self.symbol, exchange="CME",
                  depth_price=price/4, user_msg=["off"])
        if failed:
            self.failures[price] = min(6, self.failures.get(price,0)+1)
            self.cooldown[price] = now+3*2**(self.failures[price]-1)
            self.gaps += 1

    def reconcile(self, now):
        self.expire(now)
        self.cooldown = {p:t for p,t in self.cooldown.items() if t>now}
        self.failures = {p:n for p,n in self.failures.items() if p in self.depth}
        # Alternate sides so deep one-sided markets don't starve the other side.
        bids = sorted((p for p,v in self.depth.items() if v[0]=="B"), reverse=True)
        asks = sorted(p for p,v in self.depth.items() if v[0]=="A")
        ordered = (p for pair in zip_longest(bids,asks) for p in pair if p is not None)
        prices = list(islice(ordered,self.limit or None))
        selected = set(prices)
        for p,l in list(self.levels.items()):
            if p not in selected:
                self.drop(p,now,False)
            elif (l.state!="ready" or not l.ack) and now-l.started>8:
                self.drop(p,now)
            elif l.state=="ready" and l.ack:
                if not self.consistent(p,l):
                    if not l.last_check: l.last_check = now
                    elif now-l.last_check>2: self.drop(p,now)
                else:
                    self.failures.pop(p,None)
                    l.last_check=0
        remaining = 3
        for p in prices:
            if p not in self.levels and p not in self.cooldown:
                self.request(p,now)
                remaining-=1
                if not remaining: break

    def consistent(self,p,l):
        side,qty = self.depth[p]
        return bool(l.orders) and all(v[0]==side for v in l.orders.values()) and sum(v[1] for v in l.orders.values())==qty

    def event(self,kind,p,size,side,now):
        self.events.appendleft([round(now*1000),kind,p,size,side])

    def signal(self,kind,p,size,side,now):
        key = (kind,p,side)
        if now-self.last_signal.get(key,-100)>5:
            self.event(kind,p,size,side,now)
            self.signals.appendleft(self.events[0])
            self.last_signal[key]=now

    def expire(self,now):
        while self.matches and now-self.matches[0][0]>1.5:
            cut_at,kind,p,oid,qty,side,born,initial = self.matches.popleft()
            if kind=="cut" and qty:
                self.event("未配對減量",p,qty,side,now)
                if born is not None and 0<=cut_at-born<=2 and initial>=20 and qty>=initial*.9:
                    self.signal("快速撤量候選",p,qty,side,now)
        self.hits={k:v for k,v in self.hits.items() if now-v[0]<=5}
        self.last_signal={k:t for k,t in self.last_signal.items() if now-t<=10}

    def pair(self,kind,p,oid,qty,side,now,born=None,initial=0):
        if not oid or oid=="0" or not qty: return
        self.expire(now)
        for other in reversed(self.matches):
            if other[1]==kind or other[2]!=p or other[3]!=oid or not other[4] or other[5]!=side: continue
            matched=min(qty,other[4])
            qty-=matched
            other[4]-=matched
            self.pair_count+=1
            self.event("成交配對",p,matched,side,now)
            prev=self.hits.get((oid,p))
            self.hits[oid,p]=(now,(prev[1] if prev else 0)+matched,prev[2] if prev else 0)
            if not qty: break
        if qty:self.matches.append([now,kind,p,oid,qty,side,born,initial])

    def trade(self,m,now):
        p=ticks(m.trade_price)
        qty=quantity(m,"trade_size")
        if m.is_snapshot or not m.presence_bits&1 or not p or not qty or qty<=0:return
        ms=m.ssboe*1000 + m.usecs//1000
        if not m.ssboe or not 0<=m.usecs<1000000:return
        side={1:"B",2:"A"}.get(m.aggressor,"N")
        self.number+=1
        self.last_ms=ms
        self.trades.append([self.number,ms,p,qty,side])
        if side=="N":return
        resting="A" if side=="B" else "B"
        if p in self.levels or any(v[2]==p for v in self.matches):
            self.pair("trade",p,m.exchange_order_id,qty,resting,now)
        self.flow.append((now,p,qty,side))
        while self.flow and now-self.flow[0][0]>5:self.flow.popleft()
        volume=sum(q for _,px,q,s in self.flow if s==side and px==p)
        if volume>=20 and len(self.flow)>=3 and max(t[1] for t in self.flow)-min(t[1] for t in self.flow)<=1 and self.depth.get(p,(None,))[0]==resting:
            self.signal("吸收候選",p,volume,resting,now)

    def mbp(self,m):
        typ=m.update_type
        if typ in (1,2):
            self.depth.clear()
            self.stage=None
            self.image=False
            return
        if typ==4:self.stage=self.depth.copy()
        if typ in (5,6) and self.stage is None:
            self.gaps+=1
            self.image=False
            self.depth.clear()
            return
        if typ not in (3,4,5,6,7):return
        if typ in (3,7):self.stage=None
        book={} if typ==3 else self.stage if self.stage is not None else self.depth
        for s,ps,qs in (("B",m.bid_price,quantity(m,"bid_size")),("A",m.ask_price,quantity(m,"ask_size"))):
            if len(ps)!=len(qs):
                self.gaps+=1
                self.stage=None
                self.depth.clear()
                self.image=False
                return
            for price,size in zip(ps,qs):
                p=ticks(price)
                if not p:continue
                if size>0:book[p]=(s,size)
                elif book.get(p,(None,))[0]==s:book.pop(p,None)
        if typ in (3,6):
            self.depth=book
            self.stage=None
            if typ==3:self.image=True

    def snapshot(self,m,now):
        if not m.user_msg or m.user_msg[0] not in self.tags:return
        p=self.tags[m.user_msg[0]]
        l=self.levels[p]
        if (m.rp_code and m.rp_code[0]!="0") or (m.template_id==116 and m.rq_handler_rp_code and m.rq_handler_rp_code[0]!="0"):
            self.drop(p,now)
            return
        if m.template_id==118:
            if m.rp_code:l.ack=True
            return
        if l.state!="loading":return
        if m.exchange_order_id:
            ids=m.exchange_order_id
            sizes=quantity(m,"depth_size")
            priorities=m.depth_order_priority
            if (ticks(m.depth_price)!=p or m.depth_side not in (1,2) or len(ids)!=len(sizes)
                or m.symbol!=self.symbol or m.exchange!="CME" or (priorities and len(priorities)!=len(ids))):
                self.drop(p,now)
                return
            for i,oid in enumerate(ids):
                if not oid or oid=="0" or oid in l.orders or sizes[i]<=0:
                    self.drop(p,now)
                    return
                l.orders[oid]=("B" if m.depth_side==1 else "A",sizes[i],priorities[i] if priorities else None,None,sizes[i])
        if m.sequence_number:l.seq=max(l.seq,m.sequence_number)
        if m.rp_code:
            l.state="ready"
            baseline=l.seq
            pending,l.pending=l.pending,[]
            for item in pending:
                if baseline and item[0] and item[0]<=baseline:continue
                if not self.apply(p,l,*item):break

    def apply(self,p,l,seq,action,oid,side,size,priority,now):
        if l.state=="loading":
            if len(l.pending)>=10000:
                self.drop(p,now)
                return False
            l.pending.append((seq,action,oid,side,size,priority,now))
            return True
        old=l.orders.get(oid)
        if (not oid or oid=="0" or (seq and l.seq and seq<l.seq)
            or action not in (1,2,3) or (action==1)==bool(old)
            or (action!=3 and (not size or size<0)) or (old and side and side!=old[0])):
            self.drop(p,now)
            return False
        if seq:l.seq=seq
        if old:side=old[0]
        if not side:
            self.drop(p,now)
            return False
        if action==3:size=0
        diff=size-(old[1] if old else 0)
        if diff<0:
            self.pair("cut",p,oid,-diff,side,now,old[3],old[4])
        elif diff>0:
            self.event("新增" if action==1 else "加量",p,diff,side,now)
            hit=self.hits.get((oid,p))
            if hit and hit[1]>0 and now-hit[0]<=2:
                count=hit[2]+1
                self.hits[oid,p]=(now,0,count)
                if count>=2:self.signal("冰山候選",p,diff,side,now)
        if size:l.orders[oid]=(side,size,priority if priority is not None else old[2] if old else None,old[3] if old else now,old[4] if old else size)
        else:del l.orders[oid]
        return True

    def update(self,m,now):
        ids=m.exchange_order_id
        sizes=quantity(m,"depth_size")
        if not ids or len(m.depth_price)!=len(ids) or len(m.update_type)!=len(ids):
            for p in list(self.levels):self.drop(p,now)
            return
        for i,oid in enumerate(ids):
            p=ticks(m.depth_price[i])
            if i<len(m.prev_depth_price_flag) and m.prev_depth_price_flag[i] and i<len(m.prev_depth_price):
                prev=ticks(m.prev_depth_price[i])
                if prev!=p and prev in self.levels:self.drop(prev,now)
            if p not in self.levels:continue
            s={1:"B",2:"A"}.get(m.transaction_type[i]) if len(m.transaction_type)==len(ids) else None
            self.apply(p,self.levels[p],m.sequence_number,m.update_type[i],oid,s,
                       sizes[i] if len(sizes)==len(ids) else None,
                       m.depth_order_priority[i] if len(m.depth_order_priority)==len(ids) else None,now)

    def accept(self,m,now):
        tid=m.template_id
        if tid in (116,118):
            self.snapshot(m,now)
            return
        if tid==101:
            if m.user_msg and m.user_msg[0]==self.symbol:
                self.status="訂閱成功" if m.rp_code and m.rp_code[0]=="0" else "訂閱未通過"
            return
        if tid not in (150,151,156,160) or m.symbol!=self.symbol or m.exchange!="CME":return
        self.seen=now
        if tid==150:self.trade(m,now)
        elif tid==156:
            before=self.gaps
            self.mbp(m)
            if m.update_type in (1,2) or self.gaps!=before:
                for p in list(self.levels):self.drop(p,now,False)
                self.matches.clear()
                self.hits.clear()
                self.flow.clear()
                self.bbo.clear()
        elif tid==160:self.update(m,now)
        elif tid==151:
            for bit,s,p,q in [(1,"B",m.bid_price,"bid_size"),(2,"A",m.ask_price,"ask_size")]:
                if m.clear_bits & bit:self.bbo.pop(s,None)
                if m.presence_bits & bit:
                    if ticks(p) and quantity(m,q)>0:self.bbo[s]=ticks(p)
                    else:self.bbo.pop(s,None)

    def view(self,cursor,now):
        rows=[]
        for p,(s,q) in sorted(self.depth.items(), reverse=True):
            l=self.levels.get(p)
            valid=l and l.ack and l.state=="ready" and self.consistent(p,l)
            queue=None
            if valid:
                orders=list(l.orders.values())
                if all(o[2] is not None for o in orders):
                    queue=[o[1] for o in sorted(orders,key=lambda o:o[2])[:8]]
            rows.append([p,s,q,len(l.orders) if valid else None,queue])
        return dict(status=self.status,seen=self.seen,rows=rows,events=list(self.events)[:30],
                    signals=list(self.signals),
                    ticks=list(islice(reversed(self.trades),max(0,self.number-cursor)))[::-1],
                    cursor=self.number,pairs=self.pair_count,gaps=self.gaps,bbo=self.bbo.copy(),image=self.image)
