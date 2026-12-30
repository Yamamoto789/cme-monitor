"""Check key levels, first-touch times, in-band pressure, depth and outcomes from source files."""
import datetime as dt
import sys, json, gzip, csv
from pathlib import Path
from decimal import Decimal as D

def ms(s):
    return int(dt.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()*1000)

folder=Path(sys.argv[1])
with open(sys.argv[2],encoding='utf-8-sig') as f:
    events=list(csv.DictReader(f))
q=900000
for month in sorted({t['decision_utc'][:7] for t in events}):
    def path(name):
        return folder/(month+'-'+name)
    bars={r[0]:r for r in json.loads(path('bars.json').read_text())}
    minutes={r[0]:r for r in json.loads(path('minutes.json').read_text())}
    day=min(minutes)
    targets={}
    for t in events:
        if not t['decision_utc'].startswith(month):continue
        close=ms(t['decision_utc'])
        start=close-2*q
        d=int(t['dir'])
        b=bars[start]
        entry=D(bars[close-q][4])
        assert abs(10000*d*(D(bars[close+2*q][4])/entry-1)-D(t['move_45m_bp']))<D('.000001')
        price=None
        for a,z in [(day-86400000,day),(start-32*q,start),(start-8*q,start)]:
            ref=(min if d==1 else max)(D(bars[x][3 if d==1 else 2]) for x in range(a,z,q))
            if D(b[3])<=ref*D('1.0005') and D(b[2])>=ref*D('.9995'):
                price=ref
                break
        if price is None:
            assert t['status']=='away'
            continue
        assert price==D(t['price'])
        hit=next(x for x in range(start,start+q,60000) if D(minutes[x][2])>=price*D('.9995') and D(minutes[x][3])<=price*D('1.0005'))
        assert hit==ms(t['touch_minute_utc'])
        targets[hit]=(t,price,d,10000*d*(D(b[4])/price-1))
    books={x:{} for x in targets}
    prints={x:[] for x in targets}
    for typ in ['trades','book_snapshot_25']:
        with gzip.open(path(typ+'.gz')) as src:
            next(src)
            for line in src:
                sec=int(line[24:40])//1000000
                x=(sec//60)*60000
                if x not in targets:continue
                if typ=='trades':
                    a=line.split(b',')
                    prints[x].append((a[5],D(a[6].decode()),D(a[7].decode())))
                else:books[x][sec]=line
    for x,(t,p,d,back) in targets.items():
        def inside(px):
            return abs(px-p)*2000<=p
        tape=prints[x]
        if sum(v for _,_,v in tape)!=D(minutes[x][5]) or sum(v for side,_,v in tape if side==b'buy')!=D(minutes[x][9]):
            assert t['status']=='missing' and t['missing_reason']=='成交量未能核對'
            continue
        assert len(tape)==minutes[x][8]
        local=sum(v for _,px,v in tape if inside(px))
        attack=sum(v for side,px,v in tape if inside(px) and side==(b'sell' if d==1 else b'buy'))
        n=0
        sides=[D(0),D(0)]
        for line in books[x].values():
            vals=[D(a.decode()) for a in line.split(b',')[4:44]]
            if not inside((vals[0]+vals[2])/2):continue
            n+=1
            for i in range(0,40,2):
                if inside(vals[i]):sides[(i//2)%2]+=vals[i+1]
        if len(books[x])!=60 or n<3 or not all(sides) or not local:
            assert t['status']=='missing'
            continue
        pressure=attack/local
        defense=sides[int(d==1)]/sum(sides)
        assert int(t['seconds_in_band'])==n and D(t['volume_btc'])==local
        for k,v in [('attack_share',pressure),('defense_share',defense),('reclaim_bp',back)]:
            assert abs(D(t[k])-v)<D('0.00000001'),(x,k)
        assert t['status']==('pass' if back>=1 and max(pressure,defense)>=D('.55') else 'reject')
    print(month,len(targets),'touches verified',flush=True)
print('Verified',len(events),'decisions')
