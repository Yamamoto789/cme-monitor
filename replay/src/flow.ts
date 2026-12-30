// Both sources publish price-level snapshots. IDs and fill attribution are CME-only.
class Flow {
  declare depth:Map<number,DepthPoint[]>;
  declare logs:Map<string,OrderLog[]>;
  declare logSeq:number;
  declare pending:Map<string,number>;
  declare moves:FlowMove[];
  declare changes:number;
  constructor() {
    this.depth = new Map();
    this.logs = new Map();this.logSeq=0;
    this.pending = new Map();
    this.moves = [];
    this.changes = 0;
  }
  record(ms:number,p:number,b:number,a:number) {
    const rows=this.depth.get(p)||[];
    const last=rows.at(-1);
    if(last && last.b===b && last.a===a)return;
    if(last?.ms===ms) rows.pop();
    rows.push({ms,b,a});
    this.depth.set(p,rows);
    this.changes++;
  }
  point(p:number,t:number) {
    const rows=this.depth.get(p)||[];
    let l=0,h=rows.length;
    while(l<h){
      const m=(l+h)>>1;
      if(rows[m].ms<=t) l=m+1; else h=m;
    }
    return rows[l-1];
  }
  coverage(p:number,start:number,end:number) {
    const rows=this.depth.get(p)||[];
    let previous=start,current=this.point(p,start),active=0,peak=0,weighted=0;
    function add(until:number) {
      const q=current?current.b+current.a:0;
      if(q)active+=until-previous;
      peak=Math.max(peak,q);
      weighted+=(until-previous)*q;
      previous=until;
    }
    for(const rec of rows) {
      if(rec.ms<=start)continue;
      if(rec.ms>end)break;
      add(rec.ms);current=rec;
    }
    add(end);
    return {peak,ratio:end>start?active/(end-start):null,mean:end>start?weighted/(end-start):null};
  }
  move(ms:number,p:number,s:Side,d:number,matched=0) {
    if(d)this.moves.push({ms,p,s,d,matched});
  }
  recent(start:number) {
    const map=new Map<string,FlowChange>();
    for(let i=this.moves.length-1;i>=0;i--){
      const {ms,p,s,d,matched}=this.moves[i];
      if(ms<=start)break;
      const key=s+p;
      const rec=map.get(key)||{add:0,drop:0,fill:0};
      if(d>0)rec.add+=d;else rec.drop-=d;
      rec.fill+=matched;
      map.set(key,rec);
    }
    return map;
  }
  log(id:string,ms:number,p:number,s:Side,before:number,after:number,matched:number,reason:string) {
    const rows=this.logs.get(id)||[];
    rows.push({ms,p,s,before,after,matched,reason,seq:this.logSeq++});
    this.logs.set(id,rows);
  }
}

function clusters(bar:FootprintBar|undefined,ratio:number,minQty:number,stack:number):BarClusters {
  const grid=bar?.grid||1;
  const buy=new Set<number>(),sell=new Set<number>(),bidRun=new Set<number>(),askRun=new Set<number>();
  let poc=null,max=-1;
  if(bar)for(let p=bar.low;p<=bar.high;p+=grid){
    const row=bar.rows.get(p);
    if(!row)continue;
    const v=row.buy+row.sell+row.unknown;
    if(v>max){poc=p;max=v}
    const lower=bar.rows.get(p-grid)?.sell;
    if(!lower || !row.buy)continue;
    if(row.buy>=minQty && row.buy>=lower*ratio)buy.add(p);
    if(lower>=minQty && lower>=row.buy*ratio)sell.add(p-grid);
  }
  for(const [set,target] of [[buy,askRun],[sell,bidRun]] as const){
    for(const p of set){
      if(set.has(p-grid))continue;
      let n=p;
      while(set.has(n))n+=grid;
      if(n-p>=stack*grid)for(let i=p;i<n;i+=grid)target.add(i);
    }
  }
  return {buy,sell,bidRun,askRun,poc};
}

function profile(trades:Iterable<Trade|Tick>,start:number,interval=60000,grid=1,area=.7):VolumeProfile {
  const levels=new Map<number,ProfileLevel>();
  let total=0,pv=0,delta=0;
  for(const {ms,price:raw,qty,side,exact} of trades){
    if(ms<start)continue;
    const price=grid===1?raw:Math.floor(raw/grid)*grid;
    const d=side==='B'?qty:side==='A'?-qty:0;
    const rec=levels.get(price)||{volume:0,delta:0,buy:0,sell:0,unknown:0,periods:new Set()};
    rec.periods.add(Math.floor(ms/interval));
    rec[side==='B'?'buy':side==='A'?'sell':'unknown']+=qty;
    rec.volume+=qty;rec.delta+=d;delta+=d;
    levels.set(price,rec);
    pv+=(exact??raw)*qty;total+=qty;
  }
  const ordered=[...levels.keys()].sort((a,b)=>a-b);
  let poc=null,max=0;
  for(const p of ordered)if(levels.get(p)!.volume>max){max=levels.get(p)!.volume;poc=p}
  let lo=ordered.indexOf(poc!),hi=lo,inArea=max;
  while(inArea<total*area && (lo>0||hi<ordered.length-1)){
    const up=levels.get(ordered[hi+1])?.volume??-1;
    const down=levels.get(ordered[lo-1])?.volume??-1;
    inArea+=up>down?levels.get(ordered[++hi])!.volume:levels.get(ordered[--lo])!.volume;
  }
  return {levels,total,delta,vwap:total?pv/total:null,poc,max,val:ordered[lo],vah:ordered[hi],inArea};
}
function groupBars(trades:Iterable<Trade|Tick>,span:number,grid=1,bars=new Map<number,FootprintBar>()) {
  for(const {ms,price:raw,qty,side,exact} of trades){
    const price=grid===1?raw:Math.floor(raw/grid)*grid;
    const m=Math.floor(ms/span);
    const b:FootprintBar=bars.get(m)||{m,open:price,close:price,low:price,high:price,volume:0,delta:0,rows:new Map()};
    if(grid!==1)b.grid=grid;
    if(grid!==1||exact!=null){
      const p=exact??raw;
      const k=b.raw??={open:p,high:p,low:p,close:p};
      k.high=Math.max(k.high,p);k.low=Math.min(k.low,p);k.close=p;
    }
    const row=b.rows.get(price)||{buy:0,sell:0,unknown:0};
    const k=side==='B'?'buy':side==='A'?'sell':'unknown';
    row[k]+=qty;b.volume+=qty;b.delta+=k==='buy'?qty:k==='sell'?-qty:0;
    b.close=price;b.low=Math.min(b.low,price);b.high=Math.max(b.high,price);
    b.rows.set(price,row);bars.set(m,b);
  }
  return bars;
}
if(typeof module!=='undefined') module.exports={Flow,clusters,profile,groupBars};
