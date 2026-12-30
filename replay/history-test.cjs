const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const HistoryBook=require('./history.js');

const trade=(ms,id,side='B',qty=10,price=100)=>({ms,price,exact:price+.5,side,qty,id});
const frame=(ms,levels,low=90,high=120)=>({ms,bid:100.1,ask:101.2,low,high,levels});
const state=r=>({
  time:r.time,pos:r.pos,frames:r.frames,frameTime:r.frameTime,volume:r.volume,cvd:r.cvd,
  trades:r.trades.map(t=>t.id),hasDepth:r.hasDepth,bbo:r.bbo,low:r.low,high:r.high,
  levels:[...r.levels],depth:[...r.flow.depth].sort((a,b)=>a[0]-b[0]),moves:r.flow.moves,changes:r.flow.changes
});
const copy=r=>structuredClone(state(r));

// Empty input, and a window that starts before any data.
let r=new HistoryBook([]);
assert.deepEqual([r.start,r.end,r.time,r.tradeCount,r.hasDepth,r.live],[0,0,0,0,false,true]);
assert.equal(r.seek(5000),r);
assert.equal(r.time,0);
r=new HistoryBook([{start:1000,end:9000,trades:[trade(5000,1)],frames:[frame(6000,[['B100',5]])]}]);
assert.deepEqual([r.time,r.trades.length,r.frames,r.frameTime,r.hasDepth,r.levels.size,r.bbo.B,r.low],
  [1000,0,0,null,false,0,null,null]);
assert.equal(r.flow.depth.size,0,'no future depth');
assert.equal(r.seek(-1).time,1000);
assert.equal(r.seek(1e9).time,9000);
assert.equal(r.seek(NaN).time,1000);

// Across midnight, out-of-order chunks, duplicate ids and snapshots, same-millisecond order.
const day=Date.UTC(2026,0,2);
const shared=frame(day,[['B100',7],['A101',3]]);
const first={start:day-5000,end:day,trades:[trade(day-2000,'1'),trade(day,'2','A',4)],
  frames:[frame(day-2000,[['B100',5],['A101',3]]),shared]};
const second={start:day,end:day+10000,
  trades:[trade(day,2,'A',4),trade(day,3,'B',1),trade(day,undefined,'?',2),trade(day+8000,4)],
  frames:[structuredClone(shared),frame(day,[['B100',9]]),frame(day+1000,[['B100',2],['A102',6]]),
    frame(day+8000,[['A101',8]])]};
r=new HistoryBook([second,first]);
assert.deepEqual([r.start,r.end,r.tradeCount],[day-5000,day+10000,5]);
r.seek(day-1);
assert.deepEqual([r.volume,r.cvd,r.trades.length,r.frames],[10,10,1,1]);
assert.equal(r.flow.moves.length,0,'first snapshot is not an order movement');
r.seek(day);
assert.deepEqual(r.trades.map(t=>t.id),['1','2',3,undefined]);
assert.deepEqual([r.volume,r.cvd,r.frames,r.pos],[17,7,3,7]);
assert.deepEqual([...r.levels],[['B100',{size:9}]],'last snapshot in a millisecond wins');
assert.deepEqual(r.flow.point(100,day),{ms:day,b:9,a:0});
assert.equal(r.flow.depth.get(100).length,2);
assert.deepEqual(r.flow.recent(day-1).get('B100'),{add:4,drop:0,fill:0});

// Depth expiry: valid at 2500 ms, unknown afterwards, and no movement across the gap.
r.seek(day+3500);
assert.deepEqual([r.hasDepth,r.frameTime,r.levels.size],[true,day+1000,2]);
const movesBeforeGap=r.flow.moves.length;
r.seek(day+3501);
assert.deepEqual([r.hasDepth,r.levels.size,r.bbo.B,r.bbo.A,r.low,r.high,r.frames],[false,0,null,null,null,null,4]);
assert.deepEqual(r.flow.point(100,r.time),{ms:day+3501,b:0,a:0});
assert.equal(r.flow.moves.length,movesBeforeGap);
r.seek(day+8000);
assert.equal(r.flow.moves.length,movesBeforeGap);
assert.equal(r.hasDepth,true);
assert.equal(r.flow.coverage(102,day+3501,day+8000).peak,0);
assert.equal(r.seek(day+10000).hasDepth,true);

// Coverage shifts are not adds or drops outside the overlapping price range.
r=new HistoryBook([{start:0,end:2000,trades:[],frames:[
  frame(0,[['B90',5],['B100',5]],90,110),frame(1000,[['B100',8],['A115',4]],95,120)]}]).seek(1000);
assert.deepEqual(r.flow.moves.map(m=>[m.p,m.d]),[[100,3]]);

// Arbitrary forward/backward seeking equals a fresh book, which only ever saw the past.
let seed=7;
const rand=n=>(seed=(seed*48271)%2147483647)%n;
const chunks=[];
let ms=day-30000,id=0;
for(let c=0;c<6;c++){
  const chunk={start:ms,end:0,trades:[],frames:[]};
  for(let i=0;i<60;i++){
    ms+=[0,0,1,100,900,2500,2501,4000][rand(8)];
    if(rand(2))chunk.trades.push(trade(ms,++id,'BA?'[rand(3)],1+rand(50)));
    else{
      const levels=[];
      for(let p=95;p<106;p++)if(rand(3))levels.push([(p<101?'B':'A')+p,1+rand(3)]);
      chunk.frames.push(frame(ms,levels,90+rand(8),100+rand(8)));
    }
  }
  chunk.end=ms;chunks.push(chunk);
}
const walker=new HistoryBook(chunks);
const times=chunks.flatMap(c=>[...c.trades,...c.frames].map(x=>x.ms));
for(let i=0;i<600;i++){
  const t=Math.max(walker.start,times[rand(times.length)]+[-1,0,1,2500,2501][rand(5)]);
  const past=chunks.map(c=>({...c,trades:c.trades.filter(x=>x.ms<=t),frames:c.frames.filter(x=>x.ms<=t)}));
  const truth=new HistoryBook(past).seek(t);
  walker.seek(t);
  assert.deepEqual(copy(walker),copy(truth),'seek '+t);
  assert.ok(walker.trades.every(x=>x.ms<=walker.time));
  assert.ok([...walker.flow.depth.values()].every(rows=>rows.every(x=>x.ms<=walker.time)));
}

// Inlined in a browser there is no module, only the global Flow.
const sandbox=vm.createContext({});
vm.runInContext(fs.readFileSync(__dirname+'/flow.js','utf8')+fs.readFileSync(__dirname+'/history.js','utf8')+
  ';result=new HistoryBook([{start:0,end:10,trades:[],frames:[]}]).seek(5).time',sandbox);
assert.equal(sandbox.result,5);

// Large sample: small seeks must not revisit older trades or snapshots.
const big=[];
for(let c=0;c<60;c++){
  const chunk={start:c*60000,end:(c+1)*60000,trades:[],frames:[]};
  for(let i=0;i<10000;i++)chunk.trades.push(trade(chunk.start+i*6,c*10000+i));
  for(let i=0;i<60;i++){
    const levels=[];
    for(let p=0;p<400;p++)levels.push([(p<200?'B':'A')+(1000+p),(i+p)%20===0?2:1]);
    chunk.frames.push(frame(chunk.start+i*1000,levels,1000,1400));
  }
  big.push(chunk);
}
let began=performance.now();
const large=new HistoryBook(big);
const built=performance.now()-began;
began=performance.now();
large.seek(large.end-60000);
const jumped=performance.now()-began;
for(const t of large.trades.slice(0,-1000))Object.defineProperty(t,'ms',{get(){throw Error('rescanned trade')}});
for(const c of big.slice(0,-2))for(const f of c.frames)Object.defineProperty(f,'levels',{get(){throw Error('rescanned frame')}});
began=performance.now();
for(let i=1;i<=500;i++)large.seek(large.end-60000+i*90);
for(let i=499;i>=0;i--)large.seek(large.end-60000+i*90);
const stepped=(performance.now()-began)/1000;
assert.equal(large.tradeCount,600000);
assert.equal(large.volume,large.trades.length*10);
console.log(`history: ok (600k trades, 3600 snapshots x 400 levels: build ${built.toFixed(0)} ms, `+
  `jump ${jumped.toFixed(0)} ms, step ${stepped.toFixed(3)} ms)`);

// Sliced indexing gives the same book, stays interruptible and can be cancelled.
async function sliced(){
  const same=async(input,time)=>{
    const direct=new HistoryBook(structuredClone(input)).seek(time);
    const built=await HistoryBook.build(structuredClone(input),undefined,time);
    assert.deepEqual(copy(built),copy(direct));
    assert.deepEqual(copy(built.seek(built.start)),copy(direct.seek(direct.start)),'rewind');
    assert.deepEqual(copy(built.seek(built.end)),copy(direct.seek(direct.end)),'forward');
  };
  for(const time of [-Infinity,Infinity,day,day+3500])await same(chunks,time);
  await same([],Infinity);
  // Overlapping, unordered chunks larger than one merge step, against a plain stable sort.
  const mixed=[0,1,2].map(c=>({start:0,end:9000,frames:[],
    trades:Array.from({length:5000},(_,i)=>trade(rand(9000),c*5000+i,'BA?'[rand(3)],1+rand(9)))}));
  await same(mixed,Infinity);
  assert.deepEqual(new HistoryBook(mixed)._trades.map(t=>t.id),
    mixed.flatMap(c=>c.trades).sort((a,b)=>a.ms-b.ms).map(t=>t.id),'stable order');

  const dense=Array.from({length:4},(_,c)=>({start:c*300000,end:(c+1)*300000,
    trades:Array.from({length:7500},(_,i)=>trade(c*300000+i*40,c*7500+i)),
    frames:Array.from({length:300},(_,i)=>frame(c*300000+i*1000,
      Array.from({length:162},(_,p)=>[(p<81?'B':'A')+(1000+p),1+(i*31+p*7)%89]),1000,1162))}));
  // Node drains message ports in one turn, so count the pauses here. history-browser-test.cjs times real tasks.
  let last=performance.now(),longest=0,pauses=0;
  await HistoryBook.build(dense,()=>{const now=performance.now();longest=Math.max(longest,now-last);last=now;pauses++},Infinity);
  assert(pauses>3,'indexing pauses');
  let checks=0;
  await assert.rejects(HistoryBook.build(dense,()=>{if(++checks===4)throw Error('stopped')},Infinity),/stopped/);
  assert.equal(checks,4,'no work after cancelling');
  console.log(`sliced history: ok (30k trades, 1200 snapshots x 162 levels: ${pauses} slices, longest ${longest.toFixed(0)} ms)`);
}
sliced().catch(e=>{console.error(e);process.exitCode=1});
