// Iceberg, sweep and stop-run candidates from trades and price-level depth (MBP).
// The feed has no order IDs, order types or hidden size, so every event is an estimate.
// Trades and snapshots are merged by exchange time. An event uses only data up to its own ts and
// never changes afterwards, so replaying history and following the live feed agree.

type MbpKind='iceberg'|'sweep'|'stop';
type MbpSide='buy'|'sell';
/** qty is in base coin, ts in exchange milliseconds. An id must be the consecutive aggregate trade ID. */
type SweepGrade='strong'|'medium'|'weak';
type SweepClock='source'|'receive'|'ms';
interface PrintTime {sourceUs?:number;receiveUs?:number}
interface MbpTrade extends PrintTime {ts:number;price:number;qty:number;side:MbpSide;id?:number;breakBefore?:boolean}
/** Full current rows of exact prices, both sides. Price buckets would fake the refill evidence. */
interface MbpDepth {ts:number;bids:readonly (readonly [number,number])[];asks:readonly (readonly [number,number])[]}
/** ts is when the candidate became knowable; start and end span its trades. side is the aggressor. */
interface MbpEvent {
  id:string;kind:MbpKind;ts:number;start:number;end:number;price:number;qty:number;side:MbpSide;evidence:string;
  /** Sweep: first price. Stop: the broken high or low. */
  from?:number;
  /** Sweep and stop: distance in ticks. */
  ticks?:number;
  /** Sweep: prices that each extended the move, a lower bound of the prices traded. */
  levels?:number;
  /** NQ only: volume at the starting price and its last visible resting size. */
  firstQty?:number;restingBefore?:number;
  clock?:SweepClock;grade?:SweepGrade;windowUs?:number;spanUs?:number;
  /** Adaptive NQ sweeps only, and always set there. True when the book and tape seen before the first print
   *  fit a sweep. Never an exchange confirmation. False also covers missing evidence, so a filter on true
   *  trades recall for fewer candidates. */
  confirmed?:boolean;
  /** Adaptive NQ sweeps only, and always set there. False when the run looks like several orders in a row.
   *  Either no price step shares one source instant although this source normally stamps them together, or
   *  the steps are slow and a visible price they passed was not traded out. Lot size never counts and the
   *  book never decides alone, so missing evidence reads true. An estimate, not an order identity. */
  balanced?:boolean;
  /** Stop: pushes, pace of the last push against the earlier ones, and volume rate against the prior minute. */
  waves?:number;accel?:number;pace?:number;
  /** Iceberg: resting side, refills seen, net refilled, largest and current displayed size. */
  resting?:'bid'|'ask';refills?:number;refilled?:number;peak?:number;shown?:number;
}
interface MbpHistogram {bins:Float64Array;total:number;origin:number}
interface MbpBaseline {sizes:MbpHistogram;spans:MbpHistogram;seen:number}
interface MbpCalibration {seed?:MbpBaseline;snapshot?:()=>MbpBaseline}
interface MbpSignalCore {trade(t:MbpTrade):void;depth(d:MbpDepth):void;reset():void;resetDepth(interrupted?:boolean):void;events():MbpEvent[]}
interface MbpPrint extends PrintTime {ts:number;key:number;qty:number;dir:Direction;gap:boolean;breakBefore?:boolean}
interface MbpBook {ts:number;B:Map<number,number>;A:Map<number,number>;bestB:number;bestA:number;endB:number;endA:number}
interface MbpRun {ts:number;from:number;ext:number;levels:number;qty:number}
interface MbpBurst {
  dir:Direction;start:number;last:number;from:number;ext:number;levels:number;qty:number;opp:number;
  ref:number;range:number;rate:number;look:number;
  run?:MbpRun;best?:MbpRun;prefix?:MbpRun;clean:boolean;
}
interface MbpChain {
  dir:Direction;start:number;end:number;ref:number;ext:number;end1:number;ext1:number;waves:number;qty:number;opp:number;
  range:number;rate:number;look:number;done:boolean;
}
interface MbpLevel {
  start:number;last:number;q:number;peak:number;traded:number;pending:number;prints:number;times:number;
  net:number;debt:number;back:number;rounds:number;zero:number;
}
interface MbpSecond {id:number;hi:number;lo:number;vol:number}

const MbpSignals={create(symbol:string,tick:number,onReady?:(ts:number)=>void,profile:'auto'|'fixed'|'legacy'|'refined'='auto',calibration?:MbpCalibration):MbpSignalCore{
  if(!(tick>0)||!Number.isFinite(tick))throw Error('最小跳動單位無效');
  const LIMIT=300,LAG=300,STALE=1500,SILENCE=30000;          // Merge wait, depth validity, gap without IDs.
  const GAP=100,BURST=400,WARM=100,LOOK=60,READY=30000;      // Bursts and the reference window.
  const WAVE_GAP=2000,CHAIN=15000;                          // Stop runs.
  const REACT=500,IDLE=10000,LIFE=60000,MUTE=10000,EMPTY=1000; // Icebergs.
  const both:readonly Direction[]=[1,-1];

  const name=symbol.toUpperCase().replace(/[^A-Z0-9]/g,''),coin=name.replace(/(USDT|USDC|FDUSD|BUSD|USD)$/,'')||name;
  const nq=profile!=='legacy'&&tick===.25&&/^NQ(?:[HMUZ]\d{1,2})?$/.test(name);
  const refined=nq&&profile==='refined';
  const adaptive=nq&&(profile==='auto'||refined);
  interface NqRun extends MbpRun {
    dir:Direction;firstQty:number;restingBefore?:number;clock:SweepClock;
    firstUs:number;lastUs:number;lastMs:number;windowUs:number;skipped:boolean;
    /** Snapshot rows that still fit the run, and the volume at its current price. */
    proof?:Map<number,number>;extQty:number;
    /** Shortest time between two prices, and whether a visible price was passed without being traded out. */
    stepUs:number;left:boolean;
  }
  let run:NqRun|undefined,serial=0,density=0,densityAt=0;
  // Same-side volume at each price since the latest snapshot. Not whole once a trade is known to be missing.
  const spent:Record<Direction,Map<number,number>>={1:new Map(),'-1':new Map()};
  let whole=false;
  // Price steps inside one source instant, and across two. An exchange stamps all fills of one order alike.
  // A source that hardly ever does so stamps each print by itself, and then a difference proves nothing.
  let joint=0,split=0;
  // Smallest notional worth marking, in quote currency. Recent trading raises it, never lowers it.
  const floor=({BTC:100000,ETH:50000} as Record<string,number>)[coin]??10000;
  let digits=0;
  while(digits<12&&Math.abs(tick*10**digits-Math.round(tick*10**digits))>1e-6)digits++;
  const priceOf=(key:number)=>+(key*tick).toFixed(digits);
  const px=(key:number)=>priceOf(key).toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits});
  const amount=(q:number)=>q.toLocaleString('en-US',q>=1?{maximumFractionDigits:2}:{maximumSignificantDigits:3})+' '+coin;
  const times=(x:number)=>x>=99?'99 倍以上':x.toFixed(1)+' 倍';
  const least=(key:number)=>floor/(key*tick);

  // Log-scale histogram, eight bins per octave, half-life five minutes. A quantile is the upper bin edge.
  function spread(seed?:MbpHistogram){
    const bins=seed?seed.bins.slice():new Float64Array(512);
    let total=seed?.total??0,origin=seed?.origin??0;
    return {
      snapshot:()=>({bins:bins.slice(),total,origin}),
      add(value:number,ts:number){
        if(!total)origin=ts;
        let weight=2**((ts-origin)/300000);
        if(weight>1e9){for(let i=0;i<512;i++)bins[i]/=weight;total/=weight;origin=ts;weight=1}
        bins[Math.max(0,Math.min(511,256+Math.floor(Math.log2(value)*8)))]+=weight;total+=weight;
      },
      at(share:number){
        let left=total*(1-share),i=511;
        for(;i>0;i--)if((left-=bins[i])<0)break;
        return 2**((i-255)/8);
      }
    };
  }

  let list:MbpEvent[],prints:MbpPrint[],books:MbpBook[],lastTrade:number,lastId:number|undefined,lastDepth:number,applied:number;
  let sizes:ReturnType<typeof spread>,spans:ReturnType<typeof spread>,seen:number,sizeHi:number,sizeMid:number,spanHi:number;
  let seconds:MbpSecond[],second:MbpSecond|null,since:number,hi:number,lo:number,volume:number;
  let book:MbpBook|null;
  const bursts:Record<Direction,MbpBurst|null>={1:null,'-1':null},chains:Record<Direction,MbpChain|null>={1:null,'-1':null};
  const swept:Record<Direction,number>={1:0,'-1':0},touched:Record<Direction,number>={1:NaN,'-1':NaN};
  const upgrade:Record<Direction,number>={1:Infinity,'-1':Infinity};
  const muted:Record<Direction,Map<number,number>>={1:new Map(),'-1':new Map()};
  // Resting levels by aggressor: buyers hit asks, sellers hit bids.
  const levels:Record<Direction,Map<number,MbpLevel>>={1:new Map(),'-1':new Map()};

  function cut(){
    run=undefined;density=0;densityAt=0;whole=false;joint=split=0;
    seconds=[];second=null;since=NaN;hi=-Infinity;lo=Infinity;volume=0;
    for(const dir of both){bursts[dir]=chains[dir]=null;touched[dir]=NaN;levels[dir].clear()}
  }
  function reset(){
    serial=0;
    list=[];prints=[];books=[];book=null;lastTrade=lastDepth=applied=-Infinity;lastId=undefined;
    sizes=spread();spans=spread();seen=0;sizeHi=sizeMid=spanHi=Infinity;swept[1]=swept[-1]=-Infinity;
    for(const d of both){muted[d].clear();upgrade[d]=Infinity}
    cut();
  }

  function emit(kind:MbpKind,ts:number,key:number,dir:Direction,detail:Omit<MbpEvent,'id'|'kind'|'ts'|'price'|'side'>){
    const side:MbpSide=dir>0?'buy':'sell',price=priceOf(key);
    let i=list.length;
    while(i&&list[i-1].ts>ts)i--;
    const id=[kind,side,ts,price].join(':')+(nq&&kind==='sweep'?':'+(++serial):'');
    list.splice(i,0,Object.freeze({id,kind,ts,price,side,...detail}));
    if(list.length>LIMIT)list.shift();
  }

  // The reference window is the last 60 whole seconds plus the current one so far.
  function roll(ts:number){
    const id=Math.floor(ts/1000);
    if(second?.id===id)return;
    if(second)seconds.push(second);
    while(seconds.length&&seconds[0].id<id-LOOK)seconds.shift();
    hi=-Infinity;lo=Infinity;volume=0;
    for(const s of seconds){hi=Math.max(hi,s.hi);lo=Math.min(lo,s.lo);volume+=s.vol}
    second={id,hi:-Infinity,lo:Infinity,vol:0};
    if(seen>=WARM){
      const firstBaseline=spanHi===Infinity;
      sizeHi=sizes.at(.99);sizeMid=sizes.at(.8);spanHi=spans.at(.97)-1;
      if(firstBaseline)onReady?.(ts);
    }
  }

  // Rows that can vouch for a run about to start at this price, if any. Size that earlier prints already
  // took cannot vouch twice, and size left at a better price means the snapshot no longer fits the tape.
  function vouch(rows:Map<number,number>|undefined,from:number,dir:Direction){
    if(!adaptive||!whole||!rows)return;
    const left=(k:number)=>(rows.get(k)??0)-(spent[dir].get(k)??0);
    if(left(from)<=0)return;
    for(const k of rows.keys())if((from-k)*dir>0&&left(k)>0)return;
    return rows;
  }
  // Group on one clock at a time. Chart time and reference alignment always
  // stay in receive milliseconds, even when the source has a different offset.
  function finishRun(ts:number){
    const x=run;run=undefined;
    if(!x||x.levels<2)return;
    const ticks=Math.abs(x.ext-x.from),spanUs=x.lastUs-x.firstUs;
    const supported=x.restingBefore!=null&&x.firstQty>=x.restingBefore;
    const short=x.restingBefore!=null&&!supported;
    const tight=x.clock!=='ms'&&spanUs<=Math.min(80,x.windowUs);
    const score=Number(x.qty>=3)+Number(x.levels>=3)+Number(supported)+Number(tight)
      -Number(x.skipped)-Number(short);
    const grade:SweepGrade=score>=2&&(supported||tight)?'strong':score>=1?'medium':'weak';
    // Consecutive orders clear the book just like one sweep does, so a cleared book cannot excuse split stamps.
    const several=x.clock==='source'&&x.stepUs>0&&joint>=5&&joint*4>=split;
    const loose=x.stepUs>Math.min(80,x.windowUs/2);
    // The fine source profile groups each instant separately. With no fine source
    // clock retain the balanced receive-time fallback, never invent precision.
    if(refined&&x.clock!=='source'&&loose&&x.left)return;
    const timing=x.clock==='ms'?'本機同毫秒':(x.clock==='source'?'來源':'接收')+'間隔 '+spanUs+' μs';
    emit('sweep',ts,x.ext,x.dir,{start:x.ts,end:x.lastMs,qty:x.qty,from:priceOf(x.from),ticks,levels:x.levels,
      firstQty:x.firstQty,restingBefore:x.restingBefore,clock:x.clock,grade,windowUs:x.windowUs,spanUs,
      ...(adaptive?{confirmed:!!x.proof,balanced:!several&&!(loose&&x.left)}:{}),
      evidence:timing+'，主動'+(x.dir>0?'買':'賣')+'盤從 '+px(x.from)+' 成交至 '+px(x.ext)+
        '，共 '+x.levels+' 個價位、'+x.qty+' 口。可能包含多張委託。'});
  }
  function groupNq(t:MbpPrint){
    const {ts,key,dir,qty}=t;
    // One-second exponential activity estimate. Freeze the timing limit at
    // the first print, bounding both adjacent gaps and the total run span.
    density=density*Math.exp(-(ts-densityAt)/1000)+1;densityAt=ts;
    const clock:SweepClock=!adaptive?'ms':t.sourceUs?'source':t.receiveUs?'receive':'ms';
    const us=clock==='source'?t.sourceUs!:clock==='receive'?t.receiveUs!:ts*1000;
    const windowUs=clock==='ms'?1000:Math.max(35,Math.round(300/(1+density/40)));
    const recent=book&&book.ts<ts&&ts-book.ts<=250?book:null;
    const resting=dir>0?recent?.A:recent?.B;
    if(run){
      const step=(key-run.ext)*dir;
      const timeBreak=clock==='ms'?ts!==run.ts:
        refined&&clock==='source'?(us!==run.firstUs||ts-run.ts>1):
        us<run.lastUs||us-run.lastUs>run.windowUs||us-run.firstUs>run.windowUs*2||ts-run.ts>1;
      // A visible skipped level during a busy burst is a separate candidate.
      const skip=adaptive&&density>=25&&step>1&&resting?.has(run.ext+dir);
      if(t.breakBefore||run.dir!==dir||run.clock!==clock||timeBreak||step<0||skip)finishRun(ts);
    }
    if(!run)run={ts,dir,from:key,ext:key,qty:0,levels:1,firstQty:0,restingBefore:resting?.get(key),
      clock,firstUs:us,lastUs:us,lastMs:ts,windowUs,skipped:false,proof:vouch(resting,key,dir),extQty:0,
      stepUs:Infinity,left:false};
    if(key===run.from)run.firstQty+=qty;
    if(run.ext!==key){
      // A sweep clears every visible price it passes. A price without a visible row is unknown and does not object.
      if(run.proof)for(const [k,q] of run.proof){
        if((k-run.ext)*dir>=0&&(key-k)*dir>0&&q>(k===run.ext?run.extQty:0)){run.proof=undefined;break}
      }
      if(adaptive){
        const stepUs=us-run.lastUs;
        run.stepUs=Math.min(run.stepUs,stepUs);
        // Whole milliseconds may come from a coarse clock, so they say nothing about the source.
        if(clock==='source'&&us%1000){if(stepUs)split++;else joint++}
        // The tally already holds the earlier prints of this run.
        if(whole&&resting)for(const [k,q] of resting){
          if((k-run.ext)*dir>=0&&(key-k)*dir>0&&q>(spent[dir].get(k)??0)){run.left=true;break}
        }
      }
      run.skipped ||= Math.abs(run.ext-key)>1;run.ext=key;run.levels++;run.extQty=0;
    }
    run.qty+=qty;run.extQty+=qty;run.lastUs=us;run.lastMs=ts;
  }
  function applyTrade(t:MbpPrint){
    const {ts,key,qty,dir,gap}=t;
    applied=ts;
    if(gap){
      // After silence the old millisecond is complete. An ID gap inside the
      // same millisecond is ambiguous, so discard it instead of joining it.
      if(run&&ts>run.ts)finishRun(ts);
      cut();
    }
    if(!(since<=ts))since=ts;
    for(const d of both){
      const b=bursts[d];
      if(b&&(ts-b.last>GAP||ts-b.start>BURST))closeBurst(b,Math.min(b.last+GAP,b.start+BURST)+1);
    }
    roll(ts);
    if(t.breakBefore){
      whole=false;
      if(refined)for(const d of both)levels[d].clear();
    }
    if(nq&&Number.isFinite(spanHi))groupNq(t);
    // Bound the tally by the visible book, even if the depth stream falls silent.
    if(adaptive&&whole&&book&&ts-book.ts<=250&&(dir>0?book.A:book.B).has(key))
      spent[dir].set(key,(spent[dir].get(key)??0)+qty);
    for(const d of both){
      const c=chains[d];
      if(!c)continue;
      if(ts-c.end>WAVE_GAP||ts-c.start>CHAIN||(c.ext-key)*d>Math.max(2,spanHi,(c.ext-c.ref)*d/2))chains[d]=null;
      else if(d===dir)c.qty+=qty;
      else c.opp+=qty;
    }
    let b=bursts[dir];
    const other=bursts[-dir as Direction];
    if(other){other.opp+=qty;other.run=undefined}
    // The stream can interleave takers, so a small step back does not end a move.
    if(b&&(b.ext-key)*dir>Math.max(1,(b.ext-b.from)*dir/4)){closeBurst(b,ts);b=null}
    if(b){
      if(b.clean&&(ts-b.last>20||ts-b.start>60||(key-b.ext)*dir<0)){
        // Preserve an already completed push when an unrelated tail arrives.
        if(b.last>b.start&&b.levels>=4)b.prefix={ts:b.last,from:b.from,ext:b.ext,levels:b.levels,qty:b.qty};
        b.clean=false;
      }
      b.last=ts;b.qty+=qty;
      if((key-b.ext)*dir>0){b.ext=key;b.levels++}
    }else{
      const look=Math.min(LOOK*1000,ts-since);
      b=bursts[dir]={dir,start:ts,last:ts,from:key,ext:key,levels:1,qty,opp:0,clean:true,
        ref:look<READY||!volume?NaN:dir>0?hi:lo,range:hi-lo,rate:volume/look,look};
    }
    // Keep only a contiguous, monotone run in one millisecond. A reversal or
    // a change of aggressor side separates runs even inside the same bucket.
    let r=b.run;
    if(!r||r.ts!==ts||(key-r.ext)*dir<0)r=b.run={ts,from:key,ext:key,levels:1,qty:0};
    if(r.ext!==key){r.ext=key;r.levels++}
    r.qty+=qty;
    if(r.levels>=3&&(r.ext-r.from)*dir>=Math.max(spanHi,r.from/20000)&&
       r.qty>=Math.max(least(r.ext),sizeMid)&&(!b.best||r.qty>b.best.qty))b.best=r;
    const s=second!;
    s.hi=Math.max(s.hi,key);s.lo=Math.min(s.lo,key);s.vol+=qty;
    hi=Math.max(hi,key);lo=Math.min(lo,key);
    touch(ts,key,qty,dir);
  }

  function closeBurst(b:MbpBurst,ts:number){
    const {dir}=b,span=(b.ext-b.from)*dir;
    bursts[dir]=null;
    const r=b.best;
    // One upgrade per cooldown. Keep the original print immutable and only
    // escalate when the new run is both exceptional and at least 3x larger.
    const cooled=ts-swept[dir]>=1000;
    function allow(qty:number){
      if(seen<WARM||(!cooled&&qty<Math.max(sizeHi,upgrade[dir])))return false;
      swept[dir]=ts;upgrade[dir]=cooled?qty*3:Infinity;
      return true;
    }
    if(!nq&&r&&allow(r.qty)){
      const ticks=(r.ext-r.from)*dir;
      emit('sweep',ts,r.ext,dir,{start:r.ts,end:r.ts,qty:r.qty,from:priceOf(r.from),ticks,levels:r.levels,
        evidence:'同一毫秒內，主動'+(dir>0?'買':'賣')+'盤從 '+px(r.from)+' 連續掃至 '+px(r.ext)+
          '，跨 '+ticks+' 跳、共 '+r.levels+' 個成交價，合計 '+amount(r.qty)+'。只計入同向連續成交，可能來自多張委託，僅屬推估。'});
    }else if(!nq&&(b.clean||b.prefix)){
      const {ext,qty,levels}=b.prefix??b,end=b.prefix?.ts??b.last,ticks=(ext-b.from)*dir;
      if(end>b.start&&levels>=4&&ticks>=Math.max(3,spanHi,b.from/20000)&&
         qty>=Math.max(least(ext),sizeHi)&&b.opp<=qty/4&&allow(qty)){
        emit('sweep',ts,ext,dir,{start:b.start,end,qty,from:priceOf(b.from),ticks,levels,
        evidence:(end-b.start)+' 毫秒內主動'+(dir>0?'買':'賣')+'盤由 '+px(b.from)+' 推至 '+px(ext)+
          '，跨 '+ticks+' 跳、至少 '+levels+' 個成交價，合計 '+amount(qty)+'，量約居近期連續成交的前 1%。'+
          '依公開成交推估，無法確認是否同一張委託。'});
      }
    }
    push(b,ts);
    sizes.add(b.qty,ts);spans.add(span+1,ts);seen++;
  }

  // One burst that breaks the recent high or low opens a run. Later bursts must each extend it.
  function push(b:MbpBurst,ts:number){
    const {dir}=b,c=chains[dir];
    if(seen<WARM||b.qty<sizeMid)return;
    if(!c){
      if((b.ext-b.ref)*dir>=1)chains[dir]={dir,start:b.start,end:b.last,ref:b.ref,ext:b.ext,end1:b.last,ext1:b.ext,
        waves:1,qty:b.qty,opp:b.opp,range:b.range,rate:b.rate,look:b.look,done:false};
      return;
    }
    const step=(b.ext-c.ext)*dir;
    if(step<1)return;
    const before=(c.ext-c.ext1)*dir/Math.max(20,c.end-c.end1),accel=before>0?step/Math.max(20,b.last-c.end)/before:0;
    c.waves++;c.end=b.last;c.ext=b.ext;
    const ticks=(c.ext-c.ref)*dir,pace=c.qty/Math.max(200,c.end-c.start)/c.rate;
    if(c.done||c.waves<3||accel<1.2||pace<3||c.opp>c.qty*.35||ticks<Math.max(3,spanHi*1.5,c.range/5)||
      c.qty<Math.max(least(c.ext)*2,sizeHi))return;
    c.done=true;
    emit('stop',ts,c.ext,dir,{start:c.start,end:c.end,qty:c.qty,from:priceOf(c.ref),ticks,waves:c.waves,accel,pace,
      evidence:(dir>0?'突破':'跌破')+'前 '+Math.floor(c.look/1000)+' 秒'+(dir>0?'高':'低')+'點 '+px(c.ref)+' 後，'+
        ((c.end-c.start)/1000).toFixed(1)+' 秒內連續 '+c.waves+' 波推進 '+ticks+' 跳，末波速度為前段 '+times(accel)+'，主動'+
        (dir>0?'買':'賣')+'量 '+amount(c.qty)+'，成交速率約為先前 '+times(pace)+
        '。可能含停損觸發，但公開資料不標示委託類型，僅屬推估。'});
  }

  // Without a recent snapshot that shows the price there is no baseline, so nothing is tracked.
  function touch(ts:number,key:number,qty:number,dir:Direction){
    const map=levels[dir];
    if(!book||ts-book.ts>(refined?REACT:STALE)){if(map.size)map.clear();return}
    if(key!==touched[dir]){
      touched[dir]=key;
      // A trade beyond a level means that level was used up.
      for(const k of map.keys())if((key-k)*dir>0)map.delete(k);
    }
    // The snapshot already reflects a trade that arrives this late. Counting it would fake a refill.
    if(ts<=book.ts){map.delete(key);return}
    if(ts<(muted[dir].get(key)??-Infinity))return;
    let v=map.get(key);
    if(!v){
      const q=(dir>0?book.A:book.B).get(key);
      if(!q)return;
      map.set(key,v={start:ts,last:ts,q,peak:q,traded:0,pending:0,prints:0,times:0,net:0,debt:0,back:0,rounds:0,zero:0});
    }
    if(!v.prints||v.last!==ts)v.times++;
    v.last=ts;v.traded+=qty;v.pending+=qty;v.prints++;
  }

  function applyDepth(next:MbpBook){
    if(run&&next.ts>run.lastMs+(run.clock==='ms'?0:1))finishRun(next.ts);
    const stale=!!book&&next.ts-book.ts>(refined?REACT:STALE);
    book=next;whole=true;
    for(const dir of both){
      spent[dir].clear();
      const map=levels[dir];
      if(stale){map.clear();continue}
      if(!map.size)continue;
      const rows=dir>0?next.A:next.B,end=dir>0?next.endA:next.endB,opposite=dir>0?next.bestB:next.bestA;
      const ready=seen>=WARM&&next.ts-since>=READY;
      for(const [key,v] of map){
        const q=rows.get(key)??0;
        // Drop levels that expired, left the visible rows or flipped to the other side.
        if(next.ts-v.last>IDLE||next.ts-v.start>LIFE||!q&&(key-end)*dir>0||(opposite-key)*dir>=0){map.delete(key);continue}
        const need=ready?Math.max(least(key),sizeHi,volume*.03):Infinity;
        // displayed change = added - cancelled - traded, so this is the net size added since the last snapshot.
        const added=q-v.q+v.pending;
        let rebound=false;
        if(refined){
          // A drop can be a cancellation. Credit only the portion backed by fills,
          // then require a separate visible rebound. One drop funds at most one round.
          if(next.ts-v.last>REACT){map.delete(key);continue}
          const drop=Math.min(v.pending,Math.max(0,v.q-q));
          if(drop>0){
            if(!v.debt)v.back=next.ts;
            v.debt+=drop;
          }else if(q>v.q&&v.debt){
            if(next.ts-v.back<=REACT){
              v.net+=Math.min(q-v.q,v.debt);v.rounds++;rebound=true;
            }
            v.debt=v.back=0;
          }
          if(v.debt&&next.ts-v.back>REACT)v.debt=v.back=0;
        }else if(next.ts-v.last<=REACT){
          v.net+=added;v.debt+=v.pending;v.back+=added;
          if(v.debt>=need/10&&v.back>=v.debt/2){v.rounds++;v.debt=v.back=0}
        }else{
          // Orders joining or leaving long after the last fill are not a reaction to it.
          v.net+=Math.min(0,added);v.debt=v.back=0;
        }
        v.pending=0;v.q=q;v.peak=Math.max(v.peak,q);
        if(!q){
          if(!v.zero)v.zero=next.ts;
          else if(next.ts-v.zero>EMPTY)map.delete(key);
          continue;
        }
        v.zero=0;
        // Two separate refills can suffice when turnover is large and most
        // of it is replaced. Split prints in the same millisecond count once.
        if(refined){
          // The visible peak is local to this level, independent of per-minute market volume.
          if(!rebound||!ready||v.times<2||v.rounds<2||v.net<2||v.traded<Math.max(v.peak+5,v.peak*2))continue;
        }else{
          if(!ready||v.times<3||v.prints<5||next.ts-v.last>REACT||v.traded<Math.max(need,v.peak*2))continue;
          if(v.rounds<2||v.net<v.traded*(v.rounds>=3?.5:.7))continue;
        }
        // Price crossings invalidate evidence, but must not cancel a mute.
        for(const [k,until] of muted[dir])if(until<=next.ts)muted[dir].delete(k);
        muted[dir].set(key,next.ts+MUTE);map.delete(key);
        emit('iceberg',next.ts,key,dir,{start:v.start,end:v.last,qty:v.traded,resting:dir>0?'ask':'bid',refills:v.rounds,
          refilled:v.net,peak:v.peak,shown:q,
          evidence:refined?px(key)+' 成交 '+v.traded+' 口，顯示量最多 '+v.peak+' 口，見 '+v.rounds+' 次減量後回補，與成交對應的回補量約 '+v.net+' 口。可能是多人補單。':
            px(key)+' 在 '+((next.ts-v.start)/1000).toFixed(1)+' 秒內被主動'+(dir>0?'買':'賣')+'盤成交 '+v.prints+' 次，共 '+amount(v.traded)+
            '，為最大顯示掛量 '+amount(v.peak)+' 的 '+times(v.traded/v.peak)+'。深度快照見 '+v.rounds+' 次補量，淨回補約 '+amount(v.net)+
            '，仍掛 '+amount(q)+'。可能是冰山，也可能是多人補單，僅屬推估。'});
      }
    }
  }

  // Trades and depth come over separate sockets. Hold an item until the other stream has passed it, 300 ms at most.
  function drain(){
    const clock=Math.max(lastTrade,lastDepth);
    for(;;){
      const t=prints[0],d=books[0];
      if(t&&(!d||t.ts<=d.ts)){
        if(!d&&lastDepth<t.ts&&clock-t.ts<=LAG&&t.ts-lastDepth<=STALE)return;
        applyTrade(prints.shift()!);
      }else if(d){
        if(!t&&lastTrade<=d.ts&&clock-d.ts<=LAG)return;
        books.shift();
        // Trades already moved past a snapshot this late, so it cannot be compared with them.
        if(d.ts>=applied)applyDepth(d);
      }else return;
    }
  }

  reset();
  // The local ATAS audit can reuse two anonymous distributions. All books,
  // tape, time grouping, pending events and the reference window start empty.
  if(calibration){
    const prior=calibration.seed;
    if(prior){sizes=spread(prior.sizes);spans=spread(prior.spans);seen=prior.seen}
    delete calibration.seed;
    calibration.snapshot=()=>({sizes:sizes.snapshot(),spans:spans.snapshot(),seen});
  }
  return {
    trade({ts,price,qty,side,id,breakBefore,sourceUs,receiveUs}){
      if(!Number.isFinite(ts)||!(price>0)||!(qty>0)||!Number.isFinite(price*qty)||side!=='buy'&&side!=='sell')return;
      let gap=false;
      if(id!=null&&lastId!=null){
        if(id<=lastId)return;
        gap=id!==lastId+1;
        ts=Math.max(ts,lastTrade);
      }else{
        if(ts<lastTrade)return;
        gap=ts-lastTrade>SILENCE;
      }
      lastId=id;lastTrade=ts;
      prints.push({ts,key:Math.round(price/tick),qty,dir:side==='buy'?1:-1,gap,breakBefore,sourceUs,receiveUs});
      drain();
    },
    depth({ts,bids,asks}){
      if(!Number.isFinite(ts)||ts<lastDepth||refined&&ts===lastDepth)return;
      const next:MbpBook={ts,B:new Map(),A:new Map(),bestB:-Infinity,bestA:Infinity,endB:Infinity,endA:-Infinity};
      for(const [p,q] of bids){
        const key=Math.round(p/tick);
        if(!Number.isFinite(key)||!(q>=0))return;
        if(!q)continue;
        next.B.set(key,q);next.bestB=Math.max(next.bestB,key);next.endB=Math.min(next.endB,key);
      }
      for(const [p,q] of asks){
        const key=Math.round(p/tick);
        if(!Number.isFinite(key)||!(q>=0))return;
        if(!q)continue;
        next.A.set(key,q);next.bestA=Math.min(next.bestA,key);next.endA=Math.max(next.endA,key);
      }
      // An empty or crossed book is not a usable observation.
      if(!next.B.size||!next.A.size||next.bestB>=next.bestA)return;
      lastDepth=ts;books.push(next);
      drain();
    },
    // A depth resync discards pending refills, but preserves the independent tape.
    resetDepth(interrupted=false){
      // The audit keeps distribution estimates only. Never bridge two observation windows.
      if(interrupted){prints=[];cut()}
      lastDepth=-Infinity;book=null;books=[];whole=false;
      for(const d of both){levels[d].clear();touched[d]=NaN;spent[d].clear()}
      drain();
    },
    reset,
    events:()=>list.slice()
  };
}};
if(typeof module!=='undefined')module.exports=MbpSignals;
