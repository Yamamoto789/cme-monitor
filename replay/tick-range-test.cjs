// Offline: fetch is mocked, timers fire immediately, no network or storage.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');

const source=fs.readFileSync(path.join(__dirname,'tick-range.js'),'utf8');
const store=fs.readFileSync(path.join(__dirname,'store.js'),'utf8');
const prelude=store.match(/^const BLOCK=.*markets=.*;$/m)[0]+'\n'+store.match(/^function tradeRow[\s\S]*?^}$/m)[0];
const T=1700000000000;

function load(handler){
  const calls=[];
  const context=vm.createContext({AbortSignal,URL,Date,Error,clearTimeout,
    setTimeout:fn=>setImmediate(fn),
    fetch:async(url,options)=>{
      const u=new URL(url);calls.push(u);
      assert.equal(u.origin,'https://fapi.binance.com');
      assert.equal(options.credentials,'omit');
      assert.equal(options.headers,undefined);
      return handler(u,calls.length,options);
    }});
  vm.runInContext(prelude+'\n'+source,context);
  return {run:context.fetchTickRange,calls};
}
const reply=(body,status=200,headers={})=>({ok:status<300,status,headers:{get:k=>headers[k]??null},json:async()=>body});
const raw=(a,T)=>({a,T,p:'100.75',q:'0.5',m:a%2===0,f:a*4,l:a*4+1});
function exchange(tape){
  return u=>{
    assert.equal(u.pathname,'/fapi/v1/aggTrades');
    const q=u.searchParams;
    return reply(tape.filter(t=>q.has('fromId')?t.a>=+q.get('fromId'):
      t.T>=+q.get('startTime')&&t.T<=+q.get('endTime')).slice(0,1000));
  };
}
const tape=(n,start=10,time=i=>T+i)=>Array.from({length:n},(_,i)=>raw(start+i,time(i)));
const plain=value=>JSON.parse(JSON.stringify(value));

const tests={
  async 'half-open boundaries and row shape'(){
    const {run}=load(exchange([raw(1,T-1),raw(2,T),raw(3,T+5),raw(4,T+9),raw(5,T+10)]));
    const rows=plain(await run('BTCUSDT',T,T+10));
    assert.deepEqual(rows.map(t=>t.id),[2,3,4]);
    assert.deepEqual(rows[0],{ms:T,id:2,exact:100.75,qty:50000000,side:'A',price:100,n:1});
    assert.equal(rows[1].side,'B');
  },
  async 'pagination, short pages and progress'(){
    const progress=[],{run,calls}=load(exchange(tape(2500)));
    const rows=await run('ETHUSDT',T+1,T+2500,undefined,n=>progress.push(n));
    assert.equal(rows.length,2499);
    assert.equal(progress.at(-1),2499);
    assert.equal(calls.length,3);
  },
  async 'reject invalid constituent IDs'(){
    await assert.rejects(load(exchange([{...raw(2,T),l:1}])).run('BTCUSDT',T,T+1),/範圍/);
  },
  async 'empty interval'(){
    const progress=[],{run,calls}=load(exchange([raw(1,T-1),raw(2,T+100)]));
    assert.equal((await run('BTCUSDT',T,T+100,undefined,n=>progress.push(n))).length,0);
    assert.deepEqual(progress,[0]);assert.equal(calls.length,1);
  },
  async 'aggregate ID gap and time disorder throw'(){
    for(const [data,message] of [
      [[raw(1,T-1),raw(2,T),raw(4,T+1),raw(5,T+20)],/中斷/],
      [[raw(1,T-1),raw(2,T+3),raw(3,T+2)],/時間中斷/],
    ])await assert.rejects(load(exchange(data)).run('BTCUSDT',T,T+10),message);
  },
  async 'exactly 100000 passes, one more throws'(){
    const make=n=>load(exchange(tape(n+2,0,i=>i===0?T-1:i>n?T+1000:T))).run('BTCUSDT',T,T+1000);
    assert.equal((await make(100000)).length,100000);
    await assert.rejects(make(100001),/超過 10 萬/);
  },
  async 'input validation makes no requests'(){
    const {run,calls}=load(()=>assert.fail('unexpected fetch'));
    for(const args of [['XRPUSDT',T,T+1],['BTCUSDT',T,T],['BTCUSDT',T+.5,T+9],['BTCUSDT',T,T+3600001],
      ['BTCUSDT',Date.now(),Date.now()+1000]])await assert.rejects(run(...args));
    assert.equal(calls.length,0);
  },
  async 'short 429 retries, long 429 cools down'(){
    const ok=exchange([raw(1,T-1),raw(2,T),raw(3,T+10)]);
    const short=load((u,n)=>n===1?reply(null,429,{'retry-after':'1'}):ok(u));
    assert.equal((await short.run('BTCUSDT',T,T+10)).length,1);
    const long=load(()=>reply(null,429,{'retry-after':'60'}));
    await assert.rejects(long.run('BTCUSDT',T,T+10),/限流/);
    await assert.rejects(long.run('BTCUSDT',T,T+10),/限流中/);
    assert.equal(long.calls.length,1);
    const ban=load(()=>reply(null,418));
    await assert.rejects(ban.run('BTCUSDT',T,T+10),/418/);
    assert.equal(ban.calls.length,1);
  },
  async 'network, server and client errors are bounded'(){
    for(const [handler,message,count] of [
      [()=>{throw TypeError('offline')},/網路/,3],
      [()=>reply(null,503),/503/,3],
      [()=>reply(null,400),/400/,1],
      [()=>reply({code:-1}),/格式/,1],
    ]){
      const {run,calls}=load(handler);
      await assert.rejects(run('BTCUSDT',T,T+10),message);
      assert.equal(calls.length,count);
    }
  },
  async 'abort before and during paging'(){
    const before=new AbortController();before.abort();
    const idle=load(()=>assert.fail('unexpected fetch'));
    await assert.rejects(idle.run('BTCUSDT',T,T+10,before.signal),{name:'AbortError'});
    const during=new AbortController();
    const {run,calls}=load(exchange(tape(3000)));
    await assert.rejects(run('BTCUSDT',T+1,T+2500,during.signal,()=>during.abort()),{name:'AbortError'});
    assert.equal(calls.length,1);
  },
};

(async()=>{
  for(const [name,test] of Object.entries(tests)){await test();console.log('ok - '+name)}
  console.log(Object.keys(tests).length+' tick-range tests passed');
})().catch(error=>{console.error(error);process.exit(1)});
