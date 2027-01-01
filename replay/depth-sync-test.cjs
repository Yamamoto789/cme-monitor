// Exercise USD-M snapshot recovery without touching a network, clock or credentials.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const read=name=>fs.readFileSync(__dirname+'/'+name+'.js','utf8');
const src=read('futures');
const start=src.indexOf('function futuresDepthSync('),end=src.indexOf('const futuresDesk=');
assert(start>=0&&end>start);
const PerpetualBook=require('./binance.js');
const T=1800000000000,wait=()=>new Promise(resolve=>setImmediate(resolve));
const snap=lastUpdateId=>({lastUpdateId,
  bids:Array.from({length:600},(_,i)=>[String(1000-i),'1']),
  asks:Array.from({length:600},(_,i)=>[String(1001+i),'1'])});
const msg=(pu,u,ts=T,U=pu+1)=>({s:'BTCUSDT',e:'depthUpdate',U,u,pu,T:ts,E:ts,b:[['1000','2']],a:[]});
function fixture(){
  let now=T,timer,clears=0;
  const requests=[],frames=[],status=[],books=[];
  const create=vm.runInNewContext(src.slice(start,end)+';futuresDepthSync',{
    PerpetualBook,AbortController,Date:{now:()=>now},
    setTimeout(fn,ms){assert(!timer);return timer={fn,ms}},
    clearTimeout(id){if(timer===id)timer=undefined}
  });
  const sync=create(signal=>new Promise((resolve,reject)=>requests.push({resolve,reject,signal})),
    (book,t,first,fresh,changes)=>{books.push(book);frames.push([book.seq,first,changes.length,book.raw.B.get(1000)])},
    ()=>clears++,s=>status.push(s));
  sync.transport(true);
  return {...sync,requests,frames,status,books,delay:()=>timer?.ms,clears:()=>clears,
    setClock(ts){now=ts},retry(){assert(timer);const old=timer;timer=undefined;old.fn()}};
}
(async()=>{
  {
    const f=fixture();f.receive(msg(10,14));f.receive(msg(14,16));
    f.requests[0].reject(new Error('offline'));await wait();
    assert.equal(f.delay(),500);f.receive(msg(16,20));assert.equal(f.requests.length,1);
    f.retry();f.requests[1].resolve(snap(5));await wait();
    assert.equal(f.delay(),1000);assert.deepEqual(f.frames,[]);
    f.retry();f.requests[2].resolve(snap(12));await wait();
    assert.deepEqual(f.frames,[[20,true,0,2e8]],'only last validated quote published');
    f.receive(msg(16,20));f.receive(msg(20,21));assert.equal(f.frames.length,2);
    assert.equal(f.clears(),0);assert.match(f.status.at(-1),/補快照 2.*斷線 0/);
    f.receive(msg(24,27));assert.equal(f.clears(),1);assert.equal(f.frames.length,2);
    f.retry();f.requests[3].resolve(snap(24));await wait();
    assert.deepEqual(f.frames.at(-1),[27,true,0,2e8]);assert.match(f.status.at(-1),/缺序 1/);
  }
  {
    const f=fixture();f.receive(msg(30,32));f.receive(msg(35,37));
    f.requests[0].resolve(snap(31));await wait();
    assert.equal(f.frames.length,0,'broken suffix does not leak partial replay');
    f.retry();f.requests[1].resolve(snap(45));await wait();
    assert.equal(f.frames.length,0);f.receive(msg(42,44));assert.equal(f.frames.length,0);
    f.receive(msg(44,46));assert.equal(f.frames[0][0],46);
    f.setClock(T+2000);f.receive(msg(46,47,T+200));assert.equal(f.clears(),1);
    assert.equal(f.frames.length,1,'late book is not scored');
    f.receive(msg(47,48,T+2000));assert.equal(f.frames[1][1],true);
    assert.equal(f.requests.length,2,'continued sequence only restarts observations');
    f.receive({...msg(48,49,T+2001),b:[['1002','3']]});
    assert.equal(f.clears(),2);assert.equal(f.frames.length,2);
  }
  {
    const f=fixture();f.receive(msg(1,2));f.transport(false);assert(f.requests[0].signal.aborted);
    f.transport(true);f.receive(msg(5,6));f.requests[0].resolve(snap(5));await wait();
    assert.equal(f.frames.length,0,'late REST response after reconnect is ignored');
    f.requests[1].reject(Error('Binance API HTTP 429'));await wait();
    assert(f.delay()>=60000);f.transport(false);assert.equal(f.delay(),undefined);
    f.receive(msg(6,7));assert.equal(f.requests.length,2);
    f.setClock(T+10000);f.transport(true);f.receive(msg(8,9,T+10000));
    assert.equal(f.delay(),50000);assert.equal(f.requests.length,2);
    f.retry();f.requests[2].resolve(snap(8));await wait();
    assert.equal(f.frames.length,1);
  }
  {
    const f=fixture();f.receive(msg(1,3));f.receive({...msg(3,5),b:null});
    assert(f.requests[0].signal.aborted);
    f.receive(msg(5,6));f.requests[0].resolve(snap(5));await wait();
    assert.equal(f.frames.length,0);
    f.retry();f.requests[1].resolve(snap(5));await wait();
    assert.equal(f.frames.length,1);
  }
  {
    const f=fixture();for(let i=0;i<300;i++)f.receive(msg(i,i+1));
    f.requests[0].resolve(snap(1));await wait();
    assert.equal(f.frames.length,0,'queue is bounded and never bridges a missing prefix');
    f.retry();f.requests[1].resolve(snap(298));await wait();
    assert.deepEqual(f.frames,[[300,true,0,2e8]]);
  }
  for(const mode of ['aligned','ahead','conflict','failed','gap','exhausted']){
    const f=fixture();f.receive(msg(1,2));f.requests[0].resolve(snap(1));await wait();
    const remove=(start,n)=>Array.from({length:n},(_,i)=>[String(start+i),'0']);
    f.receive({...msg(2,3),a:remove(1001,150)});
    assert.equal(f.requests.length,2);
    f.receive(msg(3,4));
    const next=snap(mode==='ahead'?6:3);
    next.bids[0][1]='2';
    next.asks=next.asks.map(([p,q])=>[String(+p+150),q]);
    if(mode==='conflict')next.asks[2][1]='9';
    if(mode==='failed')f.requests[1].reject(Error('timeout'));
    else if(mode==='gap')f.receive(msg(5,6));
    else if(mode==='exhausted')f.receive({...msg(4,5),a:remove(1151,370)});
    f.requests[1].resolve(next);await wait();
    if(['gap','exhausted','conflict'].includes(mode)){
      assert.equal(f.clears(),1);assert.equal(f.frames.length,3);assert(f.delay());
      if(mode!=='conflict')assert(f.requests[1].signal.aborted);
      continue;
    }
    if(mode==='ahead')assert.equal(f.books.at(-1).high,1600);
    f.receive(msg(4,6));assert.equal(f.clears(),0);
    assert.equal(f.books[0],f.books.at(-1));
    assert.equal(f.books[0].high,mode==='failed'?1600:1750);
    assert.deepEqual(f.frames.map(a=>a[1]),[true,false,false,false]);
  }
  console.log('PASS depth recovery, bounded suffix, retries, rate limits, overlap validation and continuous ladder expansion');
})().catch(e=>{console.error(e);process.exitCode=1});
