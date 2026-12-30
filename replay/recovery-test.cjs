// Offline, synthetic data only: node replay/recovery-test.cjs
// Reads the TypeScript source directly, so it needs no build. Sockets, REST, clock and IndexedDB are fakes.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const blank=require('ts-blank-space').default;
const source=name=>blank(readFileSync(join(__dirname,'src',name+'.ts'),'utf8'),node=>{throw Error(node.getText())});
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(setImmediate)};
const plain=x=>JSON.parse(JSON.stringify(x));

// Only what store.ts uses. Keys are [symbol, block start] and values are copied like a real database.
function fakeDatabase(){
  const stores={data:new Map(),info:new Map()},cmp=(a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:a[1]-b[1];
  const done=(req,result)=>{setImmediate(()=>{req.result=result;req.onsuccess?.()});return req};
  const db={close(){},createObjectStore(){},transaction(){
    const tx={error:null,objectStore:name=>({
      get:key=>done({},structuredClone(stores[name].get(JSON.stringify(key)))),
      put(value,key){stores[name].set(JSON.stringify(key),structuredClone(value))},
      getAll:({lo,hi})=>done({},[...stores[name]].map(([k,v])=>[JSON.parse(k),v])
        .filter(([k])=>cmp(k,lo)>=0&&cmp(k,hi)<=0).sort((a,b)=>cmp(a[0],b[0])).map(([,v])=>structuredClone(v)))
    })};
    setTimeout(()=>tx.oncomplete?.(),2);
    return tx;
  }};
  return {indexedDB:{open:()=>done({},db)},IDBKeyRange:{bound:(lo,hi)=>({lo,hi})}};
}
let clock=0,rest=[];
const sockets=[];let timer,retry;
class Socket{
  constructor(url){this.trades=url.endsWith('@aggTrade');sockets.push(this)}
  close(){this.closed=true}
  send(data){this.onmessage?.({data:JSON.stringify({s:'BTCUSDT',E:clock,...data})})}
}
let seq=10;
const {Flow}=(()=>{const m={exports:{}};new Function('module',source('flow'))(m);return m.exports})();
const context=vm.createContext({Flow,Float64Array,structuredClone,AbortController,AbortSignal,WebSocket:Socket,...fakeDatabase(),
  Date:class extends Date{static now(){return clock}},
  setInterval:fn=>timer=fn,clearInterval(){},clearTimeout(){},setTimeout:(fn,ms)=>retry={fn,ms},
  fetch:async url=>({ok:true,json:async()=>url.includes('/trades?')?rest:
    {lastUpdateId:seq,bids:[['99','1'],['98','2']],asks:[['100','3'],['101','1']]}})});
vm.runInContext(source('store')+source('binance')+source('history')+
  ';this.api={storeRows,listBlocks,loadBlocks,blockGaps,describeGaps,recentTrades,summarizeBlocks,streamPerpetual,HistoryBook,DAY}',context);
const api=context.api,{DAY}=api;
const MIDNIGHT=Date.UTC(2026,0,2);

// Same frame a recorder writes: one per second from the live book.
const frameOf=(ms,size=5)=>({ms,bid:99,ask:100,low:60,high:140,levels:[['B99',size],['A100',7]]});
const tradeAt=(ms,id)=>({ms,id,exact:99.5,qty:1e8,side:id%2?'B':'A'});
const restRow=(ms,id)=>({time:ms,id,price:'99.5',qty:'1',isBuyerMaker:!(id%2)});

async function stream(){
  const notes=[],gaps=[],frames=[];
  let last=0;
  const stop=api.streamPerpetual((book,message)=>notes.push(message),'BTCUSDT',{
    ready(book,gap){gaps.push(gap&&{...gap});last=0},
    tick(book,ms){if(ms-last>=1000){last=ms;frames.push(frameOf(ms))}},flush(){}
  });
  const live=()=>sockets.filter(s=>!s.trades).at(-1);
  const depth=()=>live().send({e:'depthUpdate',U:seq,pu:seq,u:++seq,b:[],a:[]});
  const run=async ms=>{for(const end=clock+ms;clock<end;){clock+=100;depth();timer()}};
  const sync=async()=>{depth();await settle()};
  await sync();
  return {notes,gaps,frames,stop,live,depth,run,sync};
}
async function reconnect(s,wait=retry.ms){clock+=wait;retry.fn();await s.sync()}

async function main(){
  // 1. Short break. The recorder reports the gap and waits long enough for playback to drop the old book.
  clock=MIDNIGHT-3600000;
  let s=await stream();
  assert.deepEqual(s.gaps,[undefined]);assert.equal(s.notes.length,0);
  await s.run(5000);
  const before=clock;
  s.live().onclose();
  assert.match(s.notes.at(-1),/中斷 · 將重新同步 · 深度自 2026-01-01 23:00:05 UTC 中斷/);
  assert(retry.ms>=2600);
  await reconnect(s);await s.run(3000);
  assert.deepEqual(s.gaps[1],{from:before,to:before+retry.ms});
  assert.match(s.notes.at(-1),/深度缺口 2026-01-01 23:00:05 – 2026-01-01 23:00:07 UTC 不可恢復/);
  {
    const list=s.frames,at=list.findIndex((f,i)=>i&&f.ms-list[i-1].ms>2500);
    assert(at>0,'The session break must exceed the playback limit');
    const changed=list.map((f,i)=>i<at?f:frameOf(f.ms,9));
    const book=new api.HistoryBook([{start:list[0].ms,end:list.at(-1).ms,trades:[],frames:changed}]);
    book.seek(list[at].ms-50);assert.equal(book.hasDepth,false);
    book.seek(book.end);
    assert.equal(book.flow.moves.length,0,'A different size after the gap is not an added order');
    const held=book.flow.coverage(99,list[at-1].ms,list[at].ms);
    assert(held.ratio<1,'Holding time must stop inside the gap');
  }

  // 2. Repeated failures keep the first moment depth was lost.
  const lost=clock;
  s.live().onclose();clock+=retry.ms;retry.fn();s.live().onclose();
  await reconnect(s,60000);
  assert.equal(s.gaps.at(-1).from,lost);assert.equal(s.gaps.at(-1).to,clock);
  s.stop();

  // 3. Sleep across midnight. Queued updates run before the timer and must not hide the stall.
  clock=MIDNIGHT-10000;s=await stream();await s.run(4000);
  const asleep=clock;
  clock+=9000;s.depth();
  assert.match(s.notes.at(-1),/^行情過期/);
  await reconnect(s,600000);
  assert.deepEqual(s.gaps.at(-1),{from:asleep,to:asleep+609000});
  assert.match(s.notes.at(-1),/2026-01-01 23:59:54 – 2026-01-02 00:10:03 UTC/);
  s.stop();

  // 4. Recent trades: overlap is stored once, and an outage beyond 1,000 trades is reported.
  const t0=MIDNIGHT-40000;
  rest=Array.from({length:1000},(_,i)=>restRow(t0+i*10,i+1));
  assert.deepEqual(plain(await api.recentTrades('BTCUSDT')),{added:1000,first:t0,last:t0+9990,gap:null});
  rest=Array.from({length:1000},(_,i)=>restRow(t0+(i+400)*10,i+401));
  let r=await api.recentTrades('BTCUSDT');
  assert.equal(r.added,400);assert.equal(r.gap,null);
  assert.equal((await api.recentTrades('BTCUSDT')).added,0);
  const resumed=MIDNIGHT+30000;
  rest=Array.from({length:1000},(_,i)=>restRow(resumed+i*10,i+5001));
  r=await api.recentTrades('BTCUSDT');
  assert.equal(r.added,1000);
  assert.deepEqual(plain(r.gap),{from:t0+13990,to:resumed,count:3600});

  // 5. The gap crosses midnight. Per-day totals miss it, the whole symbol does not.
  const all=await api.listBlocks('BTCUSDT'),days=[all.filter(b=>b.base<MIDNIGHT),all.filter(b=>b.base>=MIDNIGHT)];
  assert(days.every(d=>d.length&&api.summarizeBlocks(d).missing===0));
  let report=api.blockGaps(all);
  assert.deepEqual(plain(report),{trades:[{from:t0+13990,to:resumed,count:3600}],depth:[],missing:3600,exact:true,continuous:false});
  assert.match(api.describeGaps(report),/成交缺號 1 段共 3600 筆，最長 2026-01-01 23:59:33 – 2026-01-02 00:00:30 UTC/);

  // 6. Depth bounds, inside one block and across blocks. A daily file fills trades but never depth.
  const seconds=(from,to)=>Array.from({length:(to-from)/1000},(_,i)=>frameOf(from+i*1000));
  await api.storeRows('BTCUSDT',[],[...seconds(t0,t0+3000),...seconds(t0+8000,t0+12000),...seconds(resumed,resumed+10000)]);
  await api.storeRows('BTCUSDT',Array.from({length:3600},(_,i)=>tradeAt(t0+14000+i*10,i+1401)));
  report=api.blockGaps(await api.listBlocks('BTCUSDT'));
  assert.equal(report.missing,0);
  assert.deepEqual(plain(report.depth),[{from:t0+2000,to:t0+8000},{from:t0+11000,to:resumed}]);
  assert.equal(report.continuous,false,'Filled trades must not make unknown depth complete');
  assert.match(api.describeGaps(report),/深度中斷 2 段，.*不可恢復/);
  const chunks=await api.loadBlocks(await api.listBlocks('BTCUSDT'),0,MIDNIGHT+DAY);
  const ids=chunks.flatMap(c=>c.trades.map(t=>t.id));
  assert.equal(ids.length,6000);assert.equal(new Set(ids).size,6000);

  // 7. Symbols stay apart, trade-only data is never called complete and old blocks say so.
  assert.equal((await api.listBlocks('ETHUSDT')).length,0);
  await api.storeRows('ETHUSDT',[1,2,3].map(i=>tradeAt(t0+i,i)));
  const eth=await api.listBlocks('ETHUSDT');
  assert.throws(()=>api.blockGaps([...eth,...all]),/按商品/);
  assert.equal(api.blockGaps(eth).continuous,false);
  assert.match(api.describeGaps(api.blockGaps(eth)),/無法判定完整 · 首末資料以外未驗證$/);
  await api.storeRows('ETHUSDT',[],seconds(t0,t0+3000));
  assert.equal(api.blockGaps(await api.listBlocks('ETHUSDT')).continuous,true);
  const old=eth.map(({span,...b})=>({...b,gaps:4}));
  report=api.blockGaps(old);
  assert.equal(report.exact,false);assert.equal(report.continuous,false);assert.equal(report.missing,4);
  assert.match(api.describeGaps(report),/僅準至 15 秒/);
  console.log('PASS short break, repeated failure, sleep, 1,000-trade limit, midnight, deduplication and unknown depth');
}
main().catch(e=>{console.error(e);process.exitCode=1});
