// Segmented history playback. Needs flow.js first when inlined. Times are integer epoch milliseconds.
class HistoryBook {
  declare start:number;
  declare end:number;
  declare time:number;
  declare live:boolean;
  declare trades:(Trade|Tick)[];
  declare flow:Flow;
  declare levels:Map<string,BookLevel>;
  declare bbo:Quote;
  declare low:number|null;
  declare high:number|null;
  declare volume:number;
  declare cvd:number;
  declare pos:number;
  declare frames:number;
  declare tradeCount:number;
  declare frameTime:number|null;
  declare hasDepth:boolean;
  declare previousVolume?:number;
  declare previousCvd?:number;
  declare fullDay?:boolean;
  declare interval?:OnlineInterval;
  declare l2?:L2Segment|null;
  declare reactionTrades?:(Trade|Tick)[];
  declare _trades:(Trade|Tick)[];
  declare _tradeMs:Float64Array;
  declare _volume:Float64Array;
  declare _cvd:Float64Array;
  declare _frames:DepthFrame[];
  declare _frameMs:Float64Array;
  declare _events:JournalEvent[];
  declare _moves:FlowMove[];
  declare _event:number;
  declare _shown:number;
  constructor(chunks:HistoryChunk[]=[]) {
    const FlowType=typeof module==='undefined'?Flow:require('./flow.js').Flow;
    const ordered=[...chunks].sort((a,b)=>a.start-b.start||a.end-b.end);
    const ids=new Set<string>(),trades:(Trade|Tick)[]=[],frames:{f:DepthFrame;index:number}[]=[];
    let start=Infinity,end=-Infinity;
    ordered.forEach((chunk,index)=>{
      start=Math.min(start,chunk.start);end=Math.max(end,chunk.end);
      for(const t of chunk.trades||[]){
        if(t.id!==undefined&&t.id!==null&&(t.id as number|string)!==''){
          const id=String(t.id);
          if(ids.has(id))continue;
          ids.add(id);
        }
        trades.push(t);
      }
      for(const f of chunk.frames||[])frames.push({f,index});
    });
    // Array sort is stable, so input order decides ties within a millisecond.
    trades.sort((a,b)=>a.ms-b.ms);
    frames.sort((a,b)=>a.f.ms-b.f.ms);
    this.start=Number.isFinite(start)?start:0;
    this.end=Number.isFinite(end)?end:this.start;

    const n=trades.length;
    this._trades=trades;
    this._tradeMs=new Float64Array(n);
    this._volume=new Float64Array(n+1);
    this._cvd=new Float64Array(n+1);
    for(let i=0;i<n;i++){
      const {ms,qty,side}=trades[i];
      this._tradeMs[i]=ms;
      this._volume[i+1]=this._volume[i]+qty;
      this._cvd[i+1]=this._cvd[i]+(side==='B'?qty:side==='A'?-qty:0);
    }
    this.tradeCount=n;

    this._frames=HistoryBook._unique(frames);
    this._frameMs=Float64Array.from(this._frames,f=>f.ms);
    this._journal(new FlowType());

    this.live=true;
    this.flow=new FlowType();
    this.trades=[];
    this.levels=new Map();
    this._event=0;
    this._shown=-1;
    this.time=this.start;
    this.seek(this.start);
  }

  // Drops identical snapshots repeated by overlapping chunks.
  static _unique(entries:{f:DepthFrame;index:number}[]) {
    const result:DepthFrame[]=[],seen=new Map() as Map<string,number>&{first:number};
    let ms:number|undefined;
    for(const {f,index} of entries){
      if(f.ms!==ms){ms=f.ms;seen.clear()}
      // Only pay for a signature when several snapshots share a millisecond.
      const previous=result.at(-1);
      if(previous?.ms===ms){
        if(!seen.size)seen.set(JSON.stringify(previous),seen.first);
        const key=JSON.stringify(f);
        if(seen.has(key)&&seen.get(key)!==index)continue;
        seen.set(key,index);
      }else seen.first=index;
      result.push(f);
    }
    return result;
  }

  // Runs every snapshot through Flow once, keeping enough to apply or undo each step.
  _journal(builder:Flow) {
    const events:JournalEvent[]=[];
    let prices=new Map<number,Record<Side,number>>(),previous:DepthFrame|null=null;
    const record=(ops:BookChange[],ms:number,p:number,b:number,a:number)=>{
      const rows=builder.depth.get(p);
      const length=rows?.length||0,last=rows?.at(-1),changes=builder.changes;
      builder.record(ms,p,b,a);
      if(builder.changes===changes)return;
      const now=builder.depth.get(p);
      ops.push({p,row:now!.at(-1)!,replaced:now!.length===length?last:null});
    };
    const push=(ms:number,ops:BookChange[])=>events.push({ms,ops,moves:builder.moves.length,changes:builder.changes});
    // A stale book is unknown, not unchanged: blank it so Flow does not stretch it across the gap.
    const expire=()=>{
      const ms=previous!.ms+2501,ops:BookChange[]=[];
      for(const p of prices.keys())record(ops,ms,p,0,0);
      push(ms,ops);
      prices=new Map();previous=null;
    };
    for(const frame of this._frames){
      if(previous&&frame.ms-previous.ms>2500)expire();
      const next=new Map<number,Record<Side,number>>(),ops:BookChange[]=[];
      for(const [key,size] of frame.levels){
        const p=Number(key.slice(1));
        let row=next.get(p);
        if(!row)next.set(p,row={B:0,A:0});
        row[key[0] as Side]=size;
      }
      const same=previous&&previous.low===frame.low&&previous.high===frame.high;
      const apply=(p:number,b:number,a:number)=>{
        // Levels entering or leaving snapshot coverage are not orders being added or pulled.
        if(previous&&!frame.reset&&!previous.invalid&&!frame.invalid&&(same||(p>=Math.max(previous.low!,frame.low)&&p+1<=Math.min(previous.high!,frame.high)))){
          const old=prices.get(p);
          builder.move(frame.ms,p,'B',b-(old?.B||0));
          builder.move(frame.ms,p,'A',a-(old?.A||0));
        }
        record(ops,frame.ms,p,b,a);
      };
      for(const [p,{B,A}] of next)apply(p,B,A);
      for(const p of prices.keys())if(!next.has(p))apply(p,0,0);
      push(frame.ms,ops);
      prices=next;previous=frame;
    }
    if(previous)expire();
    this._events=events;
    this._moves=builder.moves;
  }

  // Number of sorted values <= target.
  static _count(values:Float64Array,target:number) {
    let l=0,h=values.length;
    while(l<h){
      const m=(l+h)>>>1;
      if(values[m]<=target)l=m+1;else h=m;
    }
    return l;
  }

  seek(epochMs:number) {
    const wanted=Math.floor(epochMs);
    const time=Number.isNaN(wanted)?this.start:Math.max(this.start,Math.min(this.end,wanted));
    this.time=time;

    const count=HistoryBook._count(this._tradeMs,time);
    if(count<this.trades.length)this.trades.length=count;
    else for(let i=this.trades.length;i<count;i++)this.trades.push(this._trades[i]);
    this.volume=(this.previousVolume||0)+this._volume[count];
    this.cvd=(this.previousCvd||0)+this._cvd[count];

    this._flowTo(time);
    this.frames=HistoryBook._count(this._frameMs,time);
    this.pos=count+this.frames;
    this._book();
    return this;
  }

  _flowTo(time:number) {
    const events=this._events,flow=this.flow,depth=flow.depth;
    let i=this._event;
    while(i<events.length&&events[i].ms<=time){
      for(const {p,row,replaced} of events[i++].ops){
        let rows=depth.get(p);
        if(!rows)depth.set(p,rows=[]);
        if(replaced)rows.pop();
        rows.push(row);
      }
    }
    while(i>0&&events[i-1].ms>time){
      const {ops}=events[--i];
      for(let j=ops.length-1;j>=0;j--){
        const {p,replaced}=ops[j],rows=depth.get(p);
        rows!.pop();
        if(replaced)rows!.push(replaced);
        if(!rows!.length)depth.delete(p);
      }
    }
    this._event=i;
    const moves=i?events[i-1].moves:0;
    if(moves<flow.moves.length)flow.moves.length=moves;
    else for(let j=flow.moves.length;j<moves;j++)flow.moves.push(this._moves[j]);
    flow.changes=i?events[i-1].changes:0;
  }

  _book() {
    const frame=this._frames[this.frames-1];
    this.frameTime=frame?frame.ms:null;
    this.hasDepth=!!frame&&!frame.invalid&&this.time-frame.ms<=2500;
    const shown=this.hasDepth?this.frames-1:-1;
    if(shown===this._shown&&this.bbo)return;
    this._shown=shown;
    this.levels.clear();
    if(this.hasDepth){
      for(const [key,size] of frame!.levels)if(size)this.levels.set(key,{size});
      this.bbo={B:frame!.bid,A:frame!.ask};
      this.low=frame!.low!;this.high=frame!.high!;
    }else{
      this.bbo={B:null,A:null};
      this.low=this.high=null;
    }
  }
}
if(typeof module!=='undefined')module.exports=HistoryBook;
