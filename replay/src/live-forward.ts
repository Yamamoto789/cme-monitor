// Forward results of confirmed scenarios, in memory only. Pure, no DOM, no clock of its own.
// Prices are integer ticks and ts is UNIX ms on the same clock as LiveSignal.ts. A signal is followed to every
// horizon even if it is invalidated later, because dropping it would leave only the survivors.
// Trades are never stored. Extremes are shared between deadlines, so trade() is O(1) until one is due.

/** Totals for one kind. sum, mfe and mae are ticks added over completed samples, which are wins+losses+flat. */
interface LiveForwardRow<K extends string=LiveKind> {
  kind:K;wins:number;losses:number;flat:number;pending:number;excluded:number;sum:number;mfe:number;mae:number;
}
/** One confirmed signal. step is the next horizon to settle. hi and lo lag behind the shared extremes. */
interface LiveForwardTrack<K extends string> {rows:LiveForwardRow<K>[];dir:1|-1;ts:number;price:number;hi:number;lo:number;step:number}

/** Totals of several rows added up. */
type LiveForwardTotals=Omit<LiveForwardRow,'kind'>;
/** The same samples split by what the gate said when each one started. all is always kept plus rejected. */
interface LiveForwardPair {all:LiveForwardTotals;kept:LiveForwardTotals;rejected:LiveForwardTotals}

type ForwardEvent<K extends string>=Pick<LiveSignal,'id'|'phase'|'ts'|'price'|'dir'>&{kind:K};
const forwardKinds:LiveKind[]=['breakout','falseBreak','defense','continuation','reversal','vacuum','stopReversal'];
const forwardFields=['wins','losses','flat','pending','excluded','sum','mfe','mae'] as const;
function forwardTotals(parts:LiveForwardTotals[]):LiveForwardTotals{
  const out={wins:0,losses:0,flat:0,pending:0,excluded:0,sum:0,mfe:0,mae:0};
  for(const p of parts)for(const f of forwardFields)out[f]+=p[f];
  return out;
}

function forwardScorer<K extends string>(kinds:readonly K[]){
  const HORIZONS=[10,30,60,300],FRESH=3000,LIMIT=512;
  const BOTH=[1,-1] as const;

  // One entry per kind and direction, each with one row per horizon.
  const totals=new Map<string,LiveForwardRow<K>[]>(),seen=new Set<string>();
  let tracks:LiveForwardTrack<K>[]=[],next=Infinity,hi=-Infinity,lo=Infinity,last=0,lastTs=-Infinity;
  // A signal stamped before floor has already missed part of its path.
  let clock=-Infinity,floor=-Infinity;

  const empty=(kind:K):LiveForwardRow<K>=>({kind,wins:0,losses:0,flat:0,pending:0,excluded:0,sum:0,mfe:0,mae:0});

  // Hands the shared extremes to every open track. Runs before a track joins or leaves.
  function flush(){
    for(const t of tracks){t.hi=Math.max(t.hi,hi);t.lo=Math.min(t.lo,lo)}
    hi=-Infinity;lo=Infinity;
  }
  // A later trade proves that its deadline has passed but must not count. A trade exactly on it still does, and more
  // may follow in the same millisecond, so only a depth update closes a deadline equal to ts.
  function settle(ts:number,closed:boolean){
    const open=(end:number)=>closed?end>ts:end>=ts;
    if(open(next))return;
    flush();next=Infinity;
    tracks=tracks.filter(t=>{
      for(;t.step<HORIZONS.length;t.step++){
        const end=t.ts+HORIZONS[t.step]*1000,row=t.rows[t.step];
        if(open(end)){next=Math.min(next,end);return true}
        row.pending--;
        if(end-lastTs>=FRESH){row.excluded++;continue}
        const move=(last-t.price)*t.dir;
        if(move>0)row.wins++;else if(move<0)row.losses++;else row.flat++;
        row.sum+=move;
        row.mfe+=t.dir>0?t.hi-t.price:t.price-t.lo;
        row.mae+=t.dir>0?t.price-t.lo:t.hi-t.price;
      }
      return false;
    });
  }
  /** The stream broke. Open horizons can no longer be measured. Completed ones stay. */
  function gap():void{
    for(const t of tracks)for(const row of t.rows.slice(t.step)){row.pending--;row.excluded++}
    tracks=[];next=Infinity;hi=-Infinity;lo=Infinity;lastTs=-Infinity;floor=clock;
  }
  // Time running backwards means the path is no longer continuous.
  function tick(ts:number){
    if(ts<clock){gap();floor=ts}
    clock=ts;
  }

  return {
    /** Starts one sample per horizon on the first confirmed delivery of an id. Repeats and other phases are ignored. */
    signal(s:ForwardEvent<K>):void{
      if(s.phase!=='confirmed'||!Number.isFinite(s.ts)||!Number.isSafeInteger(s.price))return;
      // A repeat moves to the back, so an id that is still being sent is never the one forgotten.
      const known=seen.delete(s.id);
      seen.add(s.id);
      if(known)return;
      if(seen.size>LIMIT)seen.delete(seen.values().next().value!);
      const key=s.kind+s.dir,rows=totals.get(key)??HORIZONS.map(()=>empty(s.kind));
      totals.set(key,rows);
      if(s.ts<floor||tracks.length>=LIMIT){for(const row of rows)row.excluded++;return}
      flush();
      for(const row of rows)row.pending++;
      tracks.push({rows,dir:s.dir,ts:s.ts,price:s.price,hi:s.price,lo:s.price,step:0});
      next=Math.min(next,s.ts+HORIZONS[0]*1000);
      clock=Math.max(clock,s.ts);
    },
    trade(ts:number,price:number):void{
      if(!Number.isFinite(ts)||!Number.isSafeInteger(price))return gap();
      tick(ts);settle(ts,false);
      last=price;lastTs=floor=ts;
      hi=Math.max(hi,price);lo=Math.min(lo,price);
    },
    /** Call on a valid depth update only. Settles every horizon due at or before ts. */
    advance(ts:number):void{
      if(!Number.isFinite(ts))return gap();
      tick(ts);settle(ts,true);
    },
    gap,
    reset():void{
      totals.clear();seen.clear();
      clock=-Infinity;tracks=[];gap();
    },
    /** One row per kind, empty ones included. Without dir both directions are added up. */
    rows(seconds:number,kind?:K,dir?:1|-1):LiveForwardRow<K>[]{
      const step=HORIZONS.indexOf(seconds);
      if(step<0)throw RangeError('Unsupported horizon '+seconds);
      return (kind?[kind]:kinds).map(k=>{
        const out=empty(k);
        for(const d of BOTH){
          const row=dir&&d!==dir?undefined:totals.get(k+d)?.[step];
          if(row)for(const f of forwardFields)out[f]+=row[f];
        }
        return out;
      });
    }
  };
}

// All comparison groups share a clock and a 60 s eligibility window.
// The regular forward panel still counts signals from the detector's own warm-up.
type ControlKind='random'|'price';
type GateGroup='kept'|'rejected';
type RevisionGroup=GateGroup|'added'|'removed';
function liveComparison(random:()=>number=Math.random){
  const joint=forwardScorer(forwardKinds),controls=forwardScorer<ControlKind>(['random','price']);
  // Both gate groups share one scorer, so an id belongs to the group of its first delivery at every horizon.
  const groups:GateGroup[]=['kept','rejected'];
  // Partition each candidate once by the two decisions. No duplicate track
  // or extra market clock for the previous version.
  const revisions:RevisionGroup[]=['kept','rejected','added','removed'];
  const gated=forwardScorer(revisions.flatMap(g=>forwardKinds.map(k=>`${g}:${k}` as const)));
  const gatedPrice=forwardScorer(groups),scorers=[joint,controls,gated,gatedPrice];
  const warm=60000,period=10000,cooldown=15000;
  const bins:{sec:number;high:number;low:number}[]=[];
  let start:number|undefined,last=0,lastTs=-Infinity,clock=-Infinity;
  let upper=-Infinity,lower=Infinity,prevSide=0,changed=false;
  let nextBuy=-Infinity,nextSell=-Infinity,block=0,due=Infinity,side:1|-1=1,serial=0;
  let ready=false;
  function plan(at:number){
    block=at;
    due=at+Math.floor(random()*period);
    side=random()<.5?1:-1;
  }
  function gap(){
    for(const s of scorers)s.gap();
    bins.length=0;start=undefined;lastTs=clock=nextBuy=nextSell=-Infinity;
    upper=-Infinity;lower=due=Infinity;prevSide=0;changed=ready=false;
  }
  // The feed adapter also checks trade sequence, depth freshness and replay state.
  function tick(ts:number){
    if(ts<clock||start!==undefined&&ts-lastTs>=3000)gap();
    clock=ts;
  }
  function trade(ts:number,price:number){
    if(!Number.isFinite(ts)||!Number.isSafeInteger(price)||price<=0)return gap();
    tick(ts);
    if(start===undefined){start=ts;plan(start+warm)}
    for(const s of scorers)s.trade(ts,price);
    last=price;lastTs=ts;changed=true;
    const sec=Math.floor((ts-start)/1000),bin=bins.at(-1);
    if(bin?.sec===sec){
      bin.high=Math.max(bin.high,price);bin.low=Math.min(bin.low,price);
      return;
    }
    // Freeze the range before this second's first trade. Keep only per-second extremes.
    while(bins.length&&bins[0].sec<sec-60)bins.shift();
    upper=-Infinity;lower=Infinity;
    for(const b of bins){upper=Math.max(upper,b.high);lower=Math.min(lower,b.low)}
    bins.push({sec,high:price,low:price});
  }
  function add(kind:ControlKind,ts:number,dir:1|-1){
    controls.signal({kind,ts,dir,phase:'confirmed',id:String(++serial),price:last});
  }
  /** priceGate is asked once per price breakout, at the moment it triggers. Without it pricePaired stays empty. */
  function advance(ts:number,priceGate?:(dir:1|-1)=>boolean){
    if(!Number.isFinite(ts))return gap();
    tick(ts);
    for(const s of scorers)s.advance(ts);
    ready=start!==undefined&&lastTs-start>=warm;
    if(!ready)return;
    // Pre-drawn time and direction. Use the first eligible book after the
    // draw, never the earlier scheduled price or any later outcome.
    if(ts>=due){
      add('random',ts,side);
      plan(block+period);
    }
    if(!changed)return;
    changed=false;
    const cross=last>=upper+2?1:last<=lower-2?-1:0;
    if(cross===prevSide)return;
    prevSide=cross;
    if(!cross||ts<(cross>0?nextBuy:nextSell))return;
    add('price',ts,cross);
    if(cross>0)nextBuy=ts+cooldown;else nextSell=ts+cooldown;
    // Asked last, so the gate can never change the baseline.
    if(priceGate)gatedPrice.signal({kind:priceGate(cross)?'kept':'rejected',ts,dir:cross,phase:'confirmed',id:String(serial),price:last});
  }
  function signal(s:LiveSignal){
    if(ready&&s.ts===clock)joint.signal(s);
  }
  /** Call after advance(ts) for every confirmed signal. keep is the gate's answer now. Later answers are ignored. */
  function candidate(s:LiveSignal,keep:boolean){
    if(!ready||s.ts!==clock)return;
    const old=s.decision?.previousKeep??keep;
    const key=keep?(old?'kept':'added'):(old?'removed':'rejected');
    gated.signal({...s,kind:`${key}:${s.kind}`});
  }
  function pair(total:(group:GateGroup)=>LiveForwardTotals[]):LiveForwardPair{
    const kept=forwardTotals(total('kept')),rejected=forwardTotals(total('rejected'));
    return {all:forwardTotals([kept,rejected]),kept,rejected};
  }
  function revision(seconds:number,kind?:LiveKind,dir?:1|-1){
    const part=(g:RevisionGroup)=>forwardTotals((kind?[kind]:forwardKinds).flatMap(k=>gated.rows(seconds,`${g}:${k}`,dir)));
    const both=part('kept'),neither=part('rejected'),added=part('added'),removed=part('removed');
    const previous=forwardTotals([both,removed]),kept=forwardTotals([both,added]),rejected=forwardTotals([neither,removed]);
    return {previous,added,removed,kept,rejected,all:forwardTotals([kept,rejected])};
  }
  function paired(seconds:number,kind?:LiveKind,dir?:1|-1){
    const {all,kept,rejected}=revision(seconds,kind,dir);
    return {all,kept,rejected};
  }
  function pricePaired(seconds:number,dir?:1|-1){
    return pair(g=>gatedPrice.rows(seconds,g,dir));
  }
  function rows(seconds:number,kind?:LiveKind,dir?:1|-1){
    const [randomRow,price]=controls.rows(seconds,undefined,dir);
    return {ready,joint:joint.rows(seconds,kind,dir),random:randomRow,price};
  }
  return {
    trade,advance,signal,candidate,rows,paired,revision,pricePaired,gap,
    reset(){gap();for(const s of scorers)s.reset();serial=0}
  };
}
const LiveForward={create:()=>forwardScorer(forwardKinds),compare:liveComparison};
if(typeof module!=='undefined')module.exports=LiveForward;
