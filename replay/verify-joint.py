"""Compare decision timestamps, filters, outcomes and tables against raw 15m klines.
Run with the directory written by joint-test.cjs. Uses no trading or account APIs.
"""
import json
import subprocess
import sys
from decimal import Decimal as D
from pathlib import Path
from collections import defaultdict
from datetime import datetime, timezone

base = Path(sys.argv[1])
def read(name):
    return json.loads((base / (name + '.json')).read_text())

raw, actual = read('raw'), read('actual')
assert len(raw) == 8640
assert all(r[0] == raw[0][0] + i * 900000 for i, r in enumerate(raw))
oi = dict(actual['oi'])
depth = dict(actual['depth'])

def signals(data):
    output = subprocess.check_output([sys.executable, Path(__file__).with_name('verify-signals.py')],
                                     input=json.dumps(data).encode())
    seeds = defaultdict(list)
    for i, name, direction in json.loads(output)['found']:
        seeds[i].append((name,direction))
    results = []
    for i in range(32, len(data)-4):
        if not seeds[i] or len({side for _,side in seeds[i]}) != 1 or i < 1920 <= i+4:
            continue
        side = seeds[i][0][1]
        names = [name for name,_ in seeds[i]]
        seed, confirm = data[i:i+2]
        when = confirm[6]
        close, later = D(confirm[4]), D(data[i+4][4])
        accepted = (close - D(seed[4])) * side > 0
        def hit(window):
            if side == 1:
                p = min(D(z[3]) for z in window)
                return D(seed[3]) <= p * D('1.0005') and D(seed[4]) > p
            p = max(D(z[2]) for z in window)
            return D(seed[2]) >= p * D('.9995') and D(seed[4]) < p
        start = i - i % 96
        key = hit(data[i-32:i]) or (start >= 96 and hit(data[start-96:start]))
        share = D(confirm[9]) / D(confirm[5])
        delta = share >= D('.55') if side==1 else share <= D('.45')
        count = int(len(names)>1) + int(key) + int(delta)
        interest = None
        if when+1-300000 in oi and when+1-1200000 in oi:
            interest = oi[when+1-300000]-oi[when+1-1200000]
        b = depth.get(seed[0])
        imbalance = None if not b or b['n']<24 else (b['bid']-b['ask'])/(b['bid']+b['ask'])
        results.append(dict(ms=when,seed=seed[0],names=names,dir=side,confirmed=accepted,level=key,
                            core=accepted and count>0,price=float(close),after=float(later),count=count,
                            bp=float((later-close)*10000*side/close),oi=interest,depth=imbalance,early=i<1920))
    return results

def subsets(rows):
    confirmed = [t for t in rows if t['confirmed']]
    core = [t for t in rows if t['core']]
    by_oi = [t for t in core if t['oi'] is not None]
    by_depth = [t for t in core if t['depth'] is not None]
    both = [t for t in by_depth if t['oi'] is not None]
    return [rows,confirmed,core,[t for t in core if t['count']>=2],
            by_oi,[t for t in by_oi if t['oi']>0],by_depth,[t for t in by_depth if t['depth']*t['dir']>=.10],
            both,[t for t in both if t['oi']>0 and t['depth']*t['dir']>=.10]]

def metrics(group, separate=False):
    chosen=[]
    for row in group:
        if not separate or not chosen or row['ms']-chosen[-1]['ms']>=2700000:
            chosen.append(row)
    n=len(chosen)
    return dict(n=n,hits=sum(t['bp']>0 for t in chosen),mean=sum(t['bp'] for t in chosen)/n if n else None)

def compare(a,b):
    for key,value in a.items():
        if isinstance(value,float):
            assert abs(value-b[key])<1e-7,(key,value,b[key])
        else:
            assert value==b[key],(key,value,b[key])

blocks = [signals(raw[i:i+2880]) for i in range(0,len(raw),2880)]
rows = blocks[-1]
assert len(rows)==len(actual['rows'])
for expect,t in zip(rows,actual['rows']):
    compare({k:v for k,v in expect.items() if k!='early'},dict(t,count=len(t['factors'])))
for mode in ['all','separate','dir1','dir-1']:
    direction = int(mode[3:]) if mode.startswith('dir') else 0
    tables=read(mode)
    assert len(tables)==10
    for row,group in zip(tables,subsets([r for r in rows if direction in (0,r['dir'])])):
        for early,part in zip([True,False],row['parts']):
            compare(metrics([r for r in group if r['early']==early],mode=='separate'),part)
print('PASS',len(rows),'decisions and 80 grouped statistics')
for i,block in enumerate(blocks):
    stamp=datetime.fromtimestamp(raw[i*2880][0]/1000,timezone.utc).date()
    print(stamp,[metrics(g) for g in subsets(block)[:4]])
