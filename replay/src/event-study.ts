// The reference price is the last print at the confirmation millisecond.
// No post-event ticks enter a detector. Outcome windows are (confirmation, deadline].
const studyHorizons=[5000,30000,60000,300000];
/** Prints may carry an exact price, a bucket, or both. */
interface GroupablePrint {ms:number;qty:number;side:TradeSide;exact?:number;price?:number}
interface PrintGroup {side:TradeSide;start:number;lo:number;hi:number;count:number;qty:number;ms:number;bucket:number}
// Aggregate from the first print forward. A later print never changes group boundaries.
function groupPrints(trades:Iterable<GroupablePrint>,windowMs:number,minQty:number):PrintGroup[]{
  const recent:PrintGroup[]=[];
  let group:PrintGroup|null=null as PrintGroup|null;
  function flush(){if(group&&group.qty>=minQty){recent.push(group);if(recent.length>60)recent.shift()}}
  for(const t of trades){
    const price=(t.exact??t.price)!;
    if(!group||t.side!==group.side||t.ms-group.start>windowMs){
      flush();group={side:t.side,start:t.ms,lo:price,hi:price,count:0,qty:0} as PrintGroup; // ms and bucket follow the last print.
    }
    group.count++;group.qty+=t.qty;group.ms=t.ms;group.bucket=t.price??Math.floor(price);
    group.lo=Math.min(price,group.lo);group.hi=Math.max(price,group.hi);
  }
  flush();return recent.reverse();
}
function tickSeries(rows:readonly Print[]):PriceSeries{
  return {count:rows.length,msAt:(i:number)=>rows[i].ms,priceAt:(i:number)=>rows[i].exact,
    *rows(until:number){for(const t of rows){if(t.ms>until)break;yield t}}};
}
function studyEnd(series:PriceSeries,ms:number){
  let lo=0,hi=series.count;
  while(lo<hi){const m=(lo+hi)>>>1;if(series.msAt(m)<=ms)lo=m+1;else hi=m}
  return lo;
}
interface DirectionalRun {ms:number;side:TradeSide;first:number;price:number;qty:number;levels:number}
// Same-ms, uninterrupted directional prints. Exchange order identity is unavailable.
function* collectRuns(rows:Iterable<Print>,out:BehaviorEvent[],minQty:number):Generator<Print,void,unknown>{
  let run:DirectionalRun|null=null as DirectionalRun|null;
  function flush(){
    if(!run||run.levels<3||run.qty<minQty)return;
    const {ms,side,price,first,qty,levels}=run;
    if(out.length>=150000)throw Error('跨檔事件超過 15 萬筆，請調高累積量或縮短時間');
    out.push({kind:'ladder',ms,start:ms,side:side as Side,price,low:Math.min(first,price),high:Math.max(first,price),qty,
      detail:'同毫秒主動'+(side==='B'?'買':'賣')+'連續跨 '+levels+' 個價位，無法確認同一委託'});
  }
  for(const t of rows){
    const {ms,exact:p,side,qty}=t;
    if(!run||run.ms!==ms||run.side!==side||(p-run.price)*(side==='B'?1:-1)<0){
      flush();run={ms,side,first:p,price:p,qty:0,levels:1};
    }
    if(p!==run.price)run.levels++;
    run.qty+=qty;run.price=p;
    yield t;
  }
  flush();
}
function scoreEvents(series:PriceSeries,events:(BehaviorEvent|WallCase)[],now:number){
  // Cache extrema per block, then scan partial blocks exactly, including intrasecond wicks.
  const n=studyEnd(series,now),size=128,high=new Float64Array(Math.ceil(n/size)),low=high.slice();
  low.fill(Infinity);
  for(let i=0;i<n;i++){
    const k=i>>>7,p=series.priceAt(i);
    if(p>high[k])high[k]=p;if(p<low[k])low[k]=p;
  }
  for(const e of events){
    let i=studyEnd(series,e.ms);
    e.outcomes=[];
    if(!i||e.ms>now)continue;
    const ref=e.reference=series.priceAt(i-1),dir=e.side==='B'?1:-1;
    let hi=ref,lo=ref;
    const first=i;
    for(const h of studyHorizons){
      if(e.ms+h>now)break;
      const end=studyEnd(series,e.ms+h);
      while(i<end){
        if(!(i%size)&&i+size<=end){
          const k=i>>>7;hi=Math.max(hi,high[k]);lo=Math.min(lo,low[k]);i+=size;
        }else{
          const p=series.priceAt(i++);hi=Math.max(hi,p);lo=Math.min(lo,p);
        }
      }
      e.outcomes.push(end===first?null:{d:Math.round((series.priceAt(end-1)-ref)*dir*100)/100,
        mfe:dir>0?hi-ref:ref-lo,mae:dir>0?ref-lo:hi-ref});
    }
  }
}
/** The part of an event an outcome table needs, also kept for saved days. */
type MeasuredCase=Pick<Scored,'ms'|'side'|'price'|'reference'|'outcomes'>;
function studyDistribution(events:MeasuredCase[],index:number,now:number):StudyDistribution{
  const h=studyHorizons[index],values:number[]=[];
  let up=0,sum=0,mfe=0,mae=0,missing=0,pending=0;
  for(const e of events){
    if(e.ms>now)continue;
    if(e.ms+h>now){pending++;continue}
    const o=e.outcomes[index];
    if(!o){missing++;continue}
    values.push(o.d);sum+=o.d;mfe+=o.mfe;mae+=o.mae;if(o.d>0)up++;
  }
  const n=values.length;
  if(!n)return {n:n as 0,missing,pending};
  values.sort((a,b)=>a-b);
  const percentile=(f:number)=>{const pos=(n-1)*f,k=Math.floor(pos);return values[k]+(values[Math.ceil(pos)]-values[k])*(pos-k)};
  return {n,missing,pending,up:up/n,avg:sum/n,p10:percentile(.1),p50:percentile(.5),p90:percentile(.9),mfe:mfe/n,mae:mae/n};
}

interface DepthBehaviorOptions {wallQty:number;minQty:number;near:number;step:number;wallCases?:WallCase[]}
interface WallFlash {start:number;peak:number;filled:number;distance:number}
interface LastFlash {start:number;ms:number;p:number}
/** Trades against one displayed level. before is its size at the first one. */
interface TradeCluster {start:number;before:number;qty:number;last:number;refill:number}
interface HeldLevel extends TradeCluster {ms:number;dir:Direction;price:number}
type HeldZone=BehaviorEvent&{until:number};
// L2 has no order identifiers. Track visible price levels only. Signed cents are
// positive for bids, negative for asks. Confirm decisions after each whole batch.
async function depthBehaviors(batches:Iterable<DepthBatch>,trades:Iterable<Print>,{wallQty,minQty,near,step,wallCases}:DepthBehaviorOptions,checkpoint:(ms:number)=>Promise<void>):Promise<BehaviorEvent[]>{
  const out:BehaviorEvent[]=[],flashes=new Map<number,WallFlash>(),lastFlash=new Map<Direction,LastFlash>(),cooldown=new Map<Direction,number>(),clusters=new Map<number,TradeCluster>(),held:HeldLevel[]=[],zones:HeldZone[]=[];
  const it=trades[Symbol.iterator]();
  let next=it.next(),lastTrade:Print|null=null as Print|null,book:Record<Direction,L2Side>|undefined,prev=-Infinity,broken=true,yielded=performance.now(),batchCount=0;
  const price=(k:number)=>Math.abs(k)/100,sign=(k:number):Direction=>k>0?1:-1;
  function reset(ms:number){
    for(const z of zones)z.until=Math.min(ms,z.until);
    zones.length=held.length=0;flashes.clear();lastFlash.clear();clusters.clear();lastTrade=null;
  }
  function observeTrade(t:Print){
    const key=Math.round(t.exact*100)*(t.side==='B'?-1:1),p=t.exact;
    lastTrade=t;
    const f=flashes.get(key);
    if(f)f.filled+=t.qty;
    for(const [k,c] of clusters)if((p-price(k))*sign(k)<-1e-8)clusters.delete(k);
    for(let i=held.length-1;i>=0;i--){
      const h=held[i];
      if(t.ms-h.ms>120000||(p-h.price)*h.dir < -step+1e-8)held.splice(i,1);
    }
    for(let i=zones.length-1;i>=0;i--){
      const z=zones[i];
      if(t.ms>=z.until||(z.side==='B'?p<z.low-1e-8:p>z.high+1e-8)){
        z.until=Math.min(t.ms,z.until);zones.splice(i,1);
      }
    }
    const q=book![sign(key)].sizes.get(p);
    if(!q)return;
    let c=clusters.get(key);
    if(!c||t.ms-c.start>5000||t.ms-c.last>3000){
      c={start:t.ms,before:q,qty:0} as TradeCluster;clusters.set(key,c); // last and refill follow.
    }
    c.last=t.ms;c.qty+=t.qty;
  }
  function confirmHold(ms:number,k:number,c:TradeCluster){
    const dir=sign(k),p=price(k),side=dir>0?'B':'A';
    wallCases?.push({kind:'absorb',ms,side,price:p});
    if(c.before>=wallQty)wallCases?.push({kind:'refill',ms,side:dir>0?'A':'B',price:p});
    const previous=held.find(h=>h.dir===dir&&ms-h.ms<=120000&&h.ms<c.start&&Math.abs(h.price-p)<=step+1e-8);
    if(previous){
      held.splice(held.indexOf(previous),1);
      const low=Math.min(previous.price,p)-step/2,high=Math.max(previous.price,p)+step/2;
      if(zones.some(z=>z.side===side&&z.low<=high&&z.high>=low))return;
      const z:HeldZone={kind:'zone',start:previous.start,ms,price:p,side,low,high,until:ms+300000,qty:c.qty+previous.qty,
        detail:'兩次同側吸收候選，間隔 '+((ms-previous.ms)/1000).toFixed(1)+' 秒，推算補量 '+((c.refill+previous.refill)/1e8).toFixed(3)+' 幣'};
      zones.push(z);out.push(z);
    }else held.push({...c,ms,dir,price:p});
  }
  function removed(ms:number,k:number,f:WallFlash){
    const p=price(k),dir=sign(k),d=(lastTrade!.exact-p)*dir;
    if(ms-f.start>3000||ms-lastTrade!.ms>1000||lastTrade!.ms<=f.start||d< -1e-8||d>near+1e-8||f.filled>f.peak*.1)return;
    // A wall must be approached after placement, not just flicker beside a stationary quote.
    if(f.distance-d+1e-8<Math.max(.01,near*.2)||ms-f.start<100)return;
    wallCases?.push({kind:'pull',ms,side:k>0?'A':'B',price:p});
    if(ms<(cooldown.get(dir)??0))return;
    const prior=lastFlash.get(dir);
    if(prior&&ms-prior.ms<=30000&&prior.ms<f.start&&Math.abs(p-prior.p)<=near*2+1e-8){
      out.push({kind:'spoof',ms,start:prior.start,side:k>0?'A':'B',price:lastTrade!.exact,
        low:Math.min(prior.p,p),high:Math.max(prior.p,p),qty:f.peak,
        detail:(k>0?'買':'賣')+'牆兩次快速減量，'+(p===prior.p?'同價再現':'價位相距 '+Math.abs(p-prior.p).toFixed(2))+'，末次同價成交占峰值 '+(f.filled/f.peak*100).toFixed(1)+'%'});
      lastFlash.delete(dir);cooldown.set(dir,ms+30000);
    }else if(!prior||prior.ms!==ms)lastFlash.set(dir,{start:f.start,ms,p});
  }
  for(const {ms,reset:snapshot,pairs} of batches){
    if(++batchCount%256===0&&performance.now()-yielded>35){
      await checkpoint(ms);yielded=performance.now();
    }
    const gap=snapshot||ms-prev>2500||broken;
    if(gap)reset(Math.min(ms,prev+2501));
    if(snapshot||!book)book={1:l2Side(1),'-1':l2Side(-1)};
    while(!next.done&&next.value.ms<=ms){
      if(!gap)observeTrade(next.value);
      next=it.next();
    }
    const cut=out.length,wallCut=wallCases?.length;
    for(let i=0;i<pairs.length;i+=2){
      const k=pairs[i],q=pairs[i+1],p=price(k),side:L2Side=book[sign(k)],before=side.sizes.get(p)||0;
      side.update(p,q);
      if(gap)continue;
      const f=flashes.get(k);
      if(f){
        f.peak=Math.max(f.peak,q);
        if(ms-f.start>3000||q<=f.peak*.2){
          if(lastTrade&&q<=f.peak*.2)removed(ms,k,f);
          flashes.delete(k);
        }
      }else if(before<wallQty&&q>=wallQty&&q-before>=q*.8&&lastTrade&&ms-lastTrade.ms<=1000){
        const distance=(lastTrade.exact-p)*sign(k);
        if(distance>0&&distance<=3*near)flashes.set(k,{start:ms,peak:q,filled:0,distance});
      }
    }
    const b=book[1].best()[0],a=book[-1].best()[0];
    broken=!b||!a||b>=a;prev=ms;
    if(broken){if(wallCases)wallCases.length=wallCut!;out.length=cut;reset(ms);continue}
    for(const [k,c] of clusters){
      const q=book[sign(k)].sizes.get(price(k))||0;
      if(!q){clusters.delete(k);continue}
      c.refill=q+c.qty-c.before;
      if(ms-c.last>=3000){
        if(c.qty>=minQty&&c.refill>0)confirmHold(ms,k,c);
        clusters.delete(k);
      }
    }
    while(zones.length&&zones[0].until<=ms)zones.shift();
    if(batchCount%100===0)for(const [k,f] of flashes)if(ms-f.start>3000)flashes.delete(k);
  }
  for(const z of zones)z.until=Math.min(prev+2501,z.until);
  return out;
}
// Reuse the ES replay engine to aggregate a complete exchange event before observing sizes.
function* esDepthBatches(source:MboEvent[],until:number):Generator<DepthBatch,void,unknown>{
  const engine=new Replay(source),dirty=new Set<number>(),apply=engine.change.bind(engine);
  engine.change=(id,s,p,q,ms,reason,fill)=>{
    dirty.add((s==='B'?1:-1)*p);
    apply(id,s,p,q,ms,reason,fill);
  };
  let reset=true;
  while(engine.pos<source.length){
    let i=engine.pos;
    while(i<source.length&&!(source[i][6]&128))i++;
    if(i===source.length||source[i][0]>until)break;
    const ms=source[i][0];
    for(;engine.pos<=i;engine.pos++){
      const record=source[engine.pos];
      if(record[1]==='R'){reset=true;dirty.clear()}
      engine.apply(record,ms);
    }
    engine.flow.pending.clear();engine.aggressor=null;
    if(!dirty.size&&!reset)continue;
    const pairs:number[]=[];
    for(const k of dirty){
      const level=engine.levels.get((k>0?'B':'A')+Math.abs(k));
      pairs.push(k*Math.round(contract.tick*100),(level?.size||0)*1e8);
    }
    yield {ms,reset,pairs};dirty.clear();reset=false;
  }
}
if(typeof module!=='undefined')module.exports={groupPrints,tickSeries,studyEnd,collectRuns,scoreEvents,studyDistribution,depthBehaviors};
