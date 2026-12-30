// Offline or stdin only. Never write raw data, order keys or individual trades.
'use strict';
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const {createHash}=require('node:crypto');
const Replay=require('./engine.js'),{Analyzer}=require('./mbo-lab.js'),Mbp=require('./mbp-signals.js');
const known='b13b2b3fca7bb4f8e12fc02b5f827bcee569cafea68453b09515c65387161db9';
const kinds=['sweep','iceberg','stop'];
const pc=(x,n)=>n?+(100*x/n).toFixed(2):null;
function scores(hits,predicted,reference){
  return {reference,predicted,hits,unmatched:predicted-hits,missed:reference-hits,
    precision:pc(hits,predicted),recall:pc(hits,reference),f1:pc(2*hits,predicted+reference)};
}
// Maximum-cardinality 1:1 matching. Do not give a single burst credit for
// multiple orders. Use receive time for both branches.
function compare(pred,ref,slack=0,exact=false){
  const used=new Map();
  const refs=ref.slice().sort((a,b)=>a.ts-b.ts);
  const edges=pred.map(p=>{
    let lo=0,hi=refs.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(refs[mid].ts<p.start-slack)lo=mid+1;else hi=mid}
    const out=[];
    for(let j=lo;j<refs.length&&refs[j].ts<=p.end+slack;j++){
      const t=refs[j];
      if(p.kind!==t.kind||p.side!==t.side)continue;
      if(exact?(p.hi!==t.hi||p.lo!==t.lo||p.qty!==t.qty):(p.hi<t.lo||p.lo>t.hi))continue;
      out.push(j);
    }
    return out;
  });
  function claim(i,seen){
    for(const j of edges[i]){
      if(seen.has(j))continue;
      seen.add(j);
      if(!used.has(j)||claim(used.get(j),seen)){used.set(j,i);return true}
    }
    return false;
  }
  for(let i=0;i<pred.length;i++)claim(i,new Set());
  return scores(used.size,pred.length,refs.length);
}
function point(e){
  const p=Math.round(e.price*4),q=Math.round((e.from??e.price)*4);
  return {kind:e.kind,ts:e.ts,start:e.start,end:e.kind==='iceberg'?e.ts:e.end,
    lo:Math.min(p,q),hi:Math.max(p,q),side:e.side==='buy'?'B':'A',qty:e.qty};
}
function snapshot(book){
  const side=(s,dir)=>{
    const levels=[];
    for(let i=0;i<200&&levels.length<10;i++){
      const p=book.bbo[s]+dir*i,v=book.levels.get(s+p);
      if(v?.size)levels.push([p/4,v.size]);
    }
    return levels;
  };
  if(book.bbo.B==null||book.bbo.A==null||book.bbo.B>=book.bbo.A)return null;
  return {bids:side('B',-1),asks:side('A',1)};
}
class Paired {
  constructor(symbol='ESZ5'){
    this.symbol=symbol;
    this.refs=[];this.groups=[];this.clock=-1;this.first=null;
    this.streams=[0,25,50,75].map(offset=>({offset,next:0,decoder:Mbp.create(symbol,.25),events:[],samples:0}));
    this.trades=0;this.unknown=0;this.depthBreaks=0;
    this.sameMs=new Map();this.previous=null;
  }
  flush(){
    for(const g of this.sameMs.values())if(g.prices.size>=3)this.groups.push({
      kind:'sweep',side:g.side,lo:Math.min(...g.prices),hi:Math.max(...g.prices),
      start:g.ts,end:g.ts,ts:g.ts,qty:g.qty
    });
    this.sameMs.clear();
  }
  trade(ts,side,p,qty){
    if(side!=='B'&&side!=='A'){this.unknown++;return}
    this.trades++;this.first??=ts;
    // Both the benchmark implementation and the time-bucket control are
    // blind to aggressor IDs, passive IDs, event boundaries and annotations.
    if(this.clock!==ts){this.flush();this.clock=ts}
    const g=this.sameMs.get(side)??{ts,side,prices:new Set(),qty:0};
    g.prices.add(p);g.qty+=qty;this.sameMs.set(side,g);
    for(const s of this.streams)s.decoder.trade({ts,price:p/4,qty,side:side==='B'?'buy':'sell'});
  }
  observe(ms,book){
    // Call BEFORE applying all events timestamped ms. Any observation at the
    // same millisecond is taken only once all those trades and updates settle.
    const prior=this.previous;this.previous=ms;
    if(this.first==null)return;
    let snap;
    for(const s of this.streams){
      if(!s.next)s.next=Math.ceil((this.first-s.offset)/100)*100+s.offset;
      if(s.next>=ms)continue;
      if(snap===undefined)snap=snapshot(book);
      if(snap)for(;s.next<ms&&s.next<=prior+1500;s.next+=100){
        s.decoder.depth({ts:s.next,...snap});s.samples++;
      }
      if(s.next<ms){
        s.decoder.resetDepth();s.next=Math.ceil((ms-s.offset)/100)*100+s.offset;
        if(!s.offset)this.depthBreaks++;
        continue;
      }
    }
  }
  drain(){
    // The product UI keeps only 300 entries. Drain regularly by object
    // identity, including events emitted after a depth/trade reorder.
    for(const s of this.streams){
      s.known??=new WeakSet();
      const list=s.decoder.events();
      if(list.length===300&&!s.known.has(list[0]))throw Error('signal history overflow');
      for(const e of list)if(!s.known.has(e)){s.known.add(e);s.events.push(point(e))}
    }
  }
  finish(last,extra={}){
    this.flush();this.drain();
    if(this.first==null||last-this.first<=62000)throw Error('insufficient data');
    const start=this.first+60000,end=last-2000;
    const stats=this.interval(start,end);
    // Prespecified validation period after inspecting the first 3M rows.
    const cut=Date.parse('2025-09-22T15:08:01Z');
    const split=Date.parse('2025-09-22T13:30:00Z');
    return {symbol:this.symbol,...extra,firstTrade:new Date(this.first).toISOString(),last:new Date(last).toISOString(),
      seconds:(end-start)/1000,trades:this.trades,unknown:this.unknown,depthBreaks:this.depthBreaks,
      ...stats,...(end>cut+60000?{holdout:this.interval(cut,end),later:this.interval(split,end)}:{})};
  }
  interval(start,end){
    const valid=x=>x.ts>=start&&x.ts<=end;
    const truth=this.refs.filter(valid),controls=this.groups.filter(valid),sweeps=truth.filter(x=>x.kind==='sweep');
    const byKind=(p,slack)=>Object.fromEntries(kinds.map(k=>[k,compare(p.filter(x=>x.kind===k),truth.filter(x=>x.kind===k),slack)]));
    const primary=this.streams[0].events.filter(valid);
    return {from:new Date(start).toISOString(),to:new Date(end).toISOString(),main:byKind(primary,0),relaxed250ms:byKind(primary,250),
      sweepExact:compare(primary.filter(x=>x.kind==='sweep'),sweeps,0,true),
      sweepControl:compare(controls,sweeps),controlExact:compare(controls,sweeps,0,true),
      phases:this.streams.map(s=>({offset:s.offset,samples:s.samples,iceberg:compare(s.events.filter(e=>valid(e)&&e.kind==='iceberg'),truth.filter(x=>x.kind==='iceberg'))}))};
  }
}
async function run(input,limit){
  const paired=new Paired(),book=new Replay([]),a=new Analyzer([]),ice=new Set();
  // Retain only the active queue, not a duplicate tape or book-history database.
  book.flow.log=book.flow.move=book.flow.record=()=>{};
  book.trade=()=>{};
  const prefix=createHash('sha256'),whole=createHash('sha256');
  let n=-1,accepted=0,last=0,prev=0,splitTime=0,noId=0,groups=0,fills=0,complete=0;
  const rows=readline.createInterface({input,crlfDelay:Infinity});
  for await(const line of rows){
    n++;
    if(n<=100000)prefix.update(line+'\n');
    whole.update(line+'\n');
    if(n===0){if(!line.startsWith('ts_recv,ts_event,rtype,'))throw Error('header');continue}
    if(n===100000&&prefix.digest('hex')!==known)throw Error('sample checksum mismatch');
    const c=line.split(','),ts=c[0],p=Number(c[7]||0)*4,q=+c[8],flags=+c[11];
    if(c.length!==15||c[14]!=='ESZ5'||c[4]!=='294973'||c[2]!=='160'||!Number.isSafeInteger(p)||!Number.isSafeInteger(q)||!Number.isSafeInteger(flags))throw Error('invalid instrument or row at '+n);
    const ms=Date.parse(ts);
    if(!Number.isSafeInteger(ms)||ms<prev||(c[5]==='R')!==(n===1))throw Error('time or reset at '+n);
    prev=ms;
    const row=[ms,c[5],c[6],p,q,c[10],flags];
    a.events.push(row);
    if(!(flags&128))continue;
    const from=complete,to=a.events.length;
    let times;
    for(let i=from;i<to;i++){
      const [time,action,side,price,qty,id]=a.events[i];
      if(action!=='T')continue;
      if(time!==ms)splitTime++;
      paired.observe(time,book);
      paired.trade(time,side,price,qty);
      (times??=new Map()).set(id,time);
    }
    paired.observe(ms,book);
    a.event(from,to-1);
    let tradeQty=0,fillQty=0;
    for(let i=from;i<to;i++){
      const e=a.events[i];
      if(e[1]==='T'){
        if(!e[5]||e[5]==='0')noId++;
        tradeQty+=e[4];
      }
      book.apply(e,ms);
    }
    book.flow.pending.clear();book.aggressor=null;
    for(const x of a.fills){
      if(!x.trade||x.trade.filled!==x.trade.qty)throw Error('unmatched passive fill at '+n);
      fillQty+=x.qty;
    }
    if(fillQty!==tradeQty)throw Error('trade and passive totals disagree at '+n);
    fills+=a.fills.length;
    for(const e of a.sweeps)if(e.id&&e.levels>=3&&e.paired===e.qty)
      paired.refs.push({kind:'sweep',ts:times.get(e.id),side:e.side,lo:e.lo,hi:e.hi,qty:e.qty});
    for(const e of a.stops)if(e.aggressors>=2&&e.levels>=3)
      paired.refs.push({kind:'stop',ts:Math.max(...e.ids.map(id=>times.get(id))),side:e.side,lo:e.lo,hi:e.hi,qty:e.qty});
    for(const e of a.icebergs){
      if(e.type!=='same'||e.filled<10||(!e.hidden&&e.refills<2))continue;
      const created=Number(e.key.split(':').at(-1));
      const key=[e.id,created>0?n-to+created:-created,e.price].join(':');
      if(ice.has(key))continue;
      ice.add(key);
      paired.refs.push({kind:'iceberg',ts:ms,side:e.side==='B'?'A':'B',lo:e.price,hi:e.price,qty:e.filled});
    }
    a.fills.length=a.sweeps.length=a.stops.length=a.icebergs.length=0;
    complete=to;accepted=n;last=ms;
    if(++groups%500===0)paired.drain();
    if(complete>=25000){
      // Maintain unique segment keys for analyzer order lifetimes across chunks.
      for(const o of a.orders.values())if(o.start>0)o.start=-(accepted-complete+o.start);
      a.events.length=a.ends.length=a.ms.length=0;a.byId.clear();complete=0;
    }
    if(n>=limit)break;
  }
  if(accepted<(limit===Infinity?3000000:Math.max(100000,limit))||a.events.length!==complete||noId)
    throw Error('incomplete sample or missing IDs '+JSON.stringify({n,accepted,noId,last,splitTime}));
  const sha256=whole.digest('hex');
  if(limit===Infinity&&sha256!=='78583fb4f708f763b95f77cae4f84fdb9a9f823e6c46334b5332fb6828f450b4')
    throw Error('full ESZ5 sample changed or truncated');
  const modules=Object.fromEntries(['mbp-signals.js','mbo-lab.js','engine.js','mbp-mbo-compare.cjs'].map(file=>
    [file,createHash('sha256').update(fs.readFileSync(path.join(__dirname,file))).digest('hex')]));
  return paired.finish(last,{records:accepted,groups,fills,noId,splitTime,sha256,modules});
}
module.exports={scores,compare,point,Paired,run};
if(require.main===module){
  const full=process.argv[2]==='--whole',streamed=full||process.argv[2]==='--stdin';
  const limit=full?Infinity:streamed?Number(process.argv[3]??3000000):100000;
  if(!full&&(!Number.isSafeInteger(limit)||limit<100000||limit>10000000))throw Error('invalid row limit');
  run(streamed?process.stdin:fs.createReadStream(path.join(__dirname,'../.local-data/sample.csv')),limit)
    .then(data=>console.log(JSON.stringify(data,null,2))).catch(e=>{console.error(e.message);process.exitCode=1});
}
