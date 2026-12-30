// Inlined in the browser and required by Node. Times are ms, quantities stay in feed units.
// trades must be sorted by ms; bars/series come from groupBars/cvdSeries with the same span.

interface DetectorOptions {
  span:number;start:number;time:number;pivot:number;minQty:number;windowMs:number;ticks:number;refillMs:number;refills:number;
}
// A hit is reported the moment it is confirmed. Its totals follow the cluster as it grows.
interface BurstCluster {qty:number;count:number;firstMs:number;lo:number;hi:number;hit:FlowEvent|null}
interface RefillChain {qty:number;count:number;firstMs:number;pending:number|null;refilled:number|null;hit:FlowEvent|null}
interface PassiveEvent {ms:number;type:0|1|2;matched:number;seq:number}
function detectFlow(bars:Map<number,FootprintBar>,series:Map<number,CvdBar>,trades:(Trade|Tick)[],logs:Map<string,OrderLog[]>|null,opts:DetectorOptions):FlowEvents {
  const {span,start,time,pivot,minQty,windowMs,ticks,refillMs,refills}=opts;
  const byMs=(a:FlowEvent,b:FlowEvent)=>a.ms-b.ms;
  // Only closed bars: an unfinished candle can still change its high, low, close and CVD.
  const closed=[...bars.values()]
    .filter(b=>b.m*span>=start && (b.m+1)*span<=time)
    .sort((a,b)=>a.m-b.m);

  function divergences() {
    const out:DivergenceEvent[]=[];
    for(const [field,sign,side] of [['high',1,'A'],['low',-1,'B']] as const) {
      let prev:{m:number;p:number;cvd:number}|null=null;
      for(let i=pivot;i+pivot<closed.length;i++) {
        const bar=closed[i],v=bar[field]*sign;
        let isPivot=true;
        // Strict on the left, ties allowed on the right: a flat top yields one pivot.
        for(let j=1;j<=pivot && isPivot;j++)
          isPivot=v>closed[i-j][field]*sign && v>=closed[i+j][field]*sign;
        const cvd=series.get(bar.m)?.close;
        if(!isPivot || cvd===undefined)continue;
        if(prev && v>prev.p*sign && (cvd-prev.cvd)*sign<0)
          out.push({m:bar.m,p:bar[field],side,ms:(closed[i+pivot].m+1)*span,
            prevM:prev.m,prevP:prev.p,prevCvd:prev.cvd,cvd});
        prev={m:bar.m,p:bar[field],cvd};
      }
    }
    return out.sort(byMs);
  }

  function absorptions() {
    const out:AbsorptionEvent[]=[],need=Math.max(1,ticks);
    for(const bar of closed) {
      for(const [p,dir,key,side] of [[bar.high,-1,'buy','A'],[bar.low,1,'sell','B']] as const) {
        let qty=0;
        for(let i=0;i<=ticks;i++)qty+=bar.rows.get(p+dir*i*(bar.grid||1))?.[key]||0;
        const retreat=(bar.close-p)*dir/(bar.grid||1);
        if(bar.rows.get(p)?.[key]!>0 && qty>=Math.max(minQty,bar.volume*.2) && retreat>=need)
          out.push({m:bar.m,p,side,ms:(bar.m+1)*span,qty,retreat});
      }
    }
    return out;
  }

  function burstList() {
    const out:FlowEvent[]=[],open:Record<Side,BurstCluster|null>={B:null,A:null};
    for(const {ms,price,qty,side} of trades) {
      if(ms>time)break;
      if(ms<start || (side!=='B' && side!=='A'))continue;
      let c=open[side];
      if(!c || ms-c.firstMs>windowMs || Math.max(c.hi,price)-Math.min(c.lo,price)>ticks)
        open[side]=c={qty:0,count:0,firstMs:ms,lo:price,hi:price,hit:null};
      c.qty+=qty;c.count++;
      c.lo=Math.min(c.lo,price);c.hi=Math.max(c.hi,price);
      if(!c.hit && c.count>=2 && c.qty>=minQty) {
        c.hit={m:Math.floor(ms/span),p:price,side,ms};
        out.push(c.hit);
      }
      // p and ms stay at confirmation; totals follow the cluster as it grows.
      if(c.hit)Object.assign(c.hit,{qty:c.qty,count:c.count,firstMs:c.firstMs,lo:c.lo,hi:c.hi});
    }
    return out as BurstEvent[];
  }

  // A candidate only: MBO cannot prove that a replenishing order belongs to the filled one.
  // Only size reductions matched inside the same event are treated as observed fills.
  function icebergList() {
    if(!logs)return [];
    const levels=new Map<string,{p:number;side:Side;events:PassiveEvent[]}>();
    for(const [id,rows] of logs) for(const {ms,p,s,before,after,matched,reason,seq} of rows) {
      if(ms<start || ms>time)continue;
      let type:PassiveEvent['type'];
      if(reason==='snapshot')type=0;
      else if(matched>0)type=1;
      // New order, or same ID growing. A price move arrives as M with before=0 and is ignored.
      else if(after>before && (reason==='A' || (reason==='M' && before>0)))type=2;
      else continue;
      const key=s+p;
      let level=levels.get(key);
      if(!level)levels.set(key,level={p,side:s,events:[]});
      level.events.push({ms,type,matched,seq});
    }
    const out:FlowEvent[]=[];
    for(const {p,side,events} of levels.values()) {
      // Replay records cross-ID order even for events sharing a millisecond.
      events.sort((a,b)=>a.ms-b.ms || (a.seq??0)-(b.seq??0));
      let c:RefillChain|null=null;
      for(const {ms,type,matched} of events) {
        if(c && c.pending!==null && ms-c.pending>refillMs)c=null;
        if(type===0){c=null;continue}
        if(type===1) {
          if(c && c.pending===null && ms-c.refilled!>windowMs)c=null;
          c=c||{qty:0,count:0,firstMs:ms,pending:null,refilled:null,hit:null};
          c.qty+=matched;c.pending=ms;
        } else {
          if(!c || c.pending===null)continue;
          c.count++;c.pending=null;c.refilled=ms;
        }
        if(type!==2)continue;
        if(!c.hit && c.count>=refills && c.qty>=minQty) {
          c.hit={m:Math.floor(ms/span),p,side,ms};
          out.push(c.hit);
        }
        if(c.hit)Object.assign(c.hit,{qty:c.qty,count:c.count,firstMs:c.firstMs});
      }
    }
    return out.sort(byMs) as IcebergEvent[];
  }

  return {divergence:divergences(),absorption:absorptions(),bursts:burstList(),icebergs:icebergList()};
}
if(typeof module!=='undefined') module.exports={detectFlow};
