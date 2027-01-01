// Forward results of confirmed scenarios, in memory only. Pure, no DOM, no clock of its own.
// Prices are integer ticks and ts is UNIX ms on the same clock as LiveSignal.ts. A signal is followed to every
// horizon even if it is invalidated later, because dropping it would leave only the survivors.
// Trades are never stored. Extremes are shared between deadlines, so trade() is O(1) until one is due.

/** Totals for one kind. sum, mfe and mae are ticks added over completed samples, which are wins+losses+flat. */
interface LiveForwardRow {
  kind:LiveKind;wins:number;losses:number;flat:number;pending:number;excluded:number;sum:number;mfe:number;mae:number;
}
/** One confirmed signal. step is the next horizon to settle. hi and lo lag behind the shared extremes. */
interface LiveForwardTrack {rows:LiveForwardRow[];dir:1|-1;ts:number;price:number;hi:number;lo:number;step:number}

const LiveForward={
  create(){
    const HORIZONS=[10,30,60,300],FRESH=3000,LIMIT=512;
    const KINDS:LiveKind[]=['breakout','falseBreak','defense','continuation','reversal','vacuum','stopReversal'];
    const FIELDS=['wins','losses','flat','pending','excluded','sum','mfe','mae'] as const;
    const BOTH=[1,-1] as const;

    // One entry per kind and direction, each with one row per horizon.
    const totals=new Map<string,LiveForwardRow[]>(),seen=new Set<string>();
    let tracks:LiveForwardTrack[]=[],next=Infinity,hi=-Infinity,lo=Infinity,last=0,lastTs=-Infinity;
    // A signal stamped before floor has already missed part of its path.
    let clock=-Infinity,floor=-Infinity;

    const empty=(kind:LiveKind):LiveForwardRow=>({kind,wins:0,losses:0,flat:0,pending:0,excluded:0,sum:0,mfe:0,mae:0});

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
      signal(s:LiveSignal):void{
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
      rows(seconds:number,kind?:LiveKind,dir?:1|-1):LiveForwardRow[]{
        const step=HORIZONS.indexOf(seconds);
        if(step<0)throw RangeError('Unsupported horizon '+seconds);
        return (kind?[kind]:KINDS).map(k=>{
          const out=empty(k);
          for(const d of BOTH){
            const row=dir&&d!==dir?undefined:totals.get(k+d)?.[step];
            if(row)for(const f of FIELDS)out[f]+=row[f];
          }
          return out;
        });
      }
    };
  }
};
if(typeof module!=='undefined')module.exports=LiveForward;
