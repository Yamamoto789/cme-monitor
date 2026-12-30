"""Independent decimal calculation, invoked with raw 15m klines by depth-signal-test.cjs."""
import json,sys
from decimal import Decimal as D
raw=json.load(sys.stdin)
assert len(raw)==2880 and all(r[0]==raw[0][0]+i*900000 for i,r in enumerate(raw))
cvd=0;bars=[];found=[];old=[];turns=[];reactions=[]
for i,r in enumerate(raw):
 ms,o,h,l,c,v,until,_,_,buy=r[:10]
 h,l,c,v,buy=map(D,[h,l,c,v,buy]);delta=buy*2-v;cvd+=delta
 prev=bars[-8:];bars.append((h,l,c,v,cvd))
 if i>=4:
  w=bars[-5:]
  for side in (1,-1):
   vals=[z[side==1]*side for z in w]
   if min(vals)==vals[2] and vals.count(vals[2])==1:turns.append([i-2,side,i])
 if i<8:continue
 top=max(t[0] for t in prev);bot=min(t[1] for t in prev)
 for side in (1,-1):
  def emit(name):found.append([i,name,side])
  if (l<bot if side==1 else h>top):
   if bot<c<top:emit('假突破')
   elif (c>bot if side==1 else c<top):old.append((ms,side))
   ref=next(t for t in reversed(prev) if (t[1]==bot if side==1 else t[0]==top))
   if (cvd>ref[-1] if side==1 else cvd<ref[-1]):emit('背離')
  if v>0 and h>l and v>=sum(t[3] for t in prev)/8 and delta*side<=-v*D('.12') and (c-l if side==1 else h-c)>=(h-l)*D('.65'):emit('吸收候選')
for price in [max(z[0] for z in bars[-96:]),min(z[1] for z in bars[-96:])]:
 i=1;tests=[];tol=price*D('0.0003')
 while i+3<len(bars):
  before=bars[i-1][2]-price
  if abs(before)>tol and bars[i][1]<=price+tol and bars[i][0]>=price-tol:
   after=bars[i+3][2]-price
   tests.append([i,1 if before>0 else -1,0 if abs(after)<=tol else 1 if before*after>0 else -1]);i+=4
  else:i+=1
 reactions.append([float(price),tests])
json.dump(dict(found=found,turns=turns,reactions=reactions,old=len(old)),sys.stdout)
