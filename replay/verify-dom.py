"""Independent price-by-price check of dom-audit.cjs against the local BTCUSDT archives."""
import csv
import datetime as dt
import gzip
import math
from collections import Counter
from pathlib import Path
import sys

def check(group, folder, month):
    # Input files are named e.g. 07-trades.gz or 2026-07-trades.gz.
    prefix=month if (folder / (month+'-trades.gz')).exists() else month[-2:]
    def read(kind):
        with gzip.open(folder / (prefix+'-'+kind+'.gz')) as src:
            next(src)
            for row in src:
                ts=int(row[24:40])//1000
                end=ts//900000*900000+900000
                if end in group and ts>=end-64500:
                    yield end,ts,row.split(b',',44)
    def units(q):
        return round(float(q)*100000000)
    prints,loss,adds,holds=Counter(),Counter(),Counter(),Counter()
    for end,ts,row in read('trades'):
        prints[end,ts//1000,float(row[6]),int(row[5]==b'buy')]+=units(row[7])
    previous={}
    for end,ts,row in read('book_snapshot_25'):
        for side,start in enumerate((6,4)):
            ladder={float(row[j]):units(row[j+1]) for j in range(start,44,4)}
            key=end,side
            old=previous.get(key,{})
            state={}
            for price in set(old)|set(ladder):
                q,t0,t1=old.get(price,(0,ts,ts))
                amount=ladder.get(price,0)
                holds[key]+=q*max(0,ts-max(end-60000,t0+3000,t1))
                if amount:
                    state[price]=(amount,t0,ts)
                if ts<end-60000:
                    continue
                if not q and old and (price>max(old) if side else price<min(old)):
                    continue
                if not amount and (price>max(ladder) if side else price<min(ladder)):
                    continue
                adds[key]+=max(0,amount-q)
                loss[end,ts//1000,price,side]+=max(0,q-amount)
            previous[key]=state
    for key,state in previous.items():
        for q,t0,t1 in state.values():
            holds[key]+=q*max(0,key[0]-max(key[0]-60000,t0+3000,t1))
    take,pull=Counter(),Counter()
    for key,count in loss.items():
        k=key[0],key[3]
        take[k]+=min(count,prints[key])
        pull[k]+=max(0,count-prints[key])
    for end,row in group.items():
        votes=[]
        for side,col,totals in [(0,'bid_add_share',adds),(1,'ask_pull_share',pull),(0,'bid_hold_share',holds),(1,'ask_take_share',take)]:
            den=totals[end,0]+totals[end,1]
            if not den:
                assert row[col]==''
                votes.append(False)
                continue
            ratio=totals[end,side]/den
            assert math.isclose(ratio,float(row[col]),abs_tol=5.1e-9),(end,col,ratio,row[col])
            votes.append(ratio>=.55 if row['dir']=='1' else ratio<=.45)
        assert (sum(votes)>=2 and any(votes[2:]))==(row['status']=='pass')
    print(month,len(group),'matched',flush=True)

if __name__=='__main__':
    groups={}
    with open(sys.argv[2],encoding='utf-8-sig') as src:
        for row in csv.DictReader(src):
            if row['status'] in ('pass','reject'):
                stamp=row['decision_utc']
                end=int(dt.datetime.fromisoformat(stamp.replace('Z','+00:00')).timestamp()*1000)
                groups.setdefault(stamp[:7],{})[end]=row
    for month,group in groups.items():
        check(group,Path(sys.argv[1]),month)
