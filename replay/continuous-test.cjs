const clickDeskControl=require('./desk-controls.cjs');
// Integration test. Only live Binance data. The test closes a real socket on demand.
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch();
 try{
  const p=await browser.newPage({viewport:{width:1440,height:940}});
  const errors=[],fills=[];
  p.on('request',req=>{if(/data-api[.]binance|api[.]binance[.]com\/api|\/spot\//.test(req.url()))errors.push(req.url())});
  p.on('websocket',ws=>{if(!ws.url().startsWith('wss://fstream.binance.com/'))errors.push(ws.url())});
  let connections=0;
  p.on('websocket',ws=>{if(ws.url().endsWith('@aggTrade'))connections++});
  p.on('pageerror',e=>{console.error(e);errors.push(e.message)});
  p.on('response',res=>{if(/aggTrades.*limit=(?!1000)\d+&fromId=/.test(res.url()))fills.push(res.status())});
  await p.addInitScript(()=>{
    const Socket=window.WebSocket;
    window.WebSocket=class extends Socket{
      constructor(...args){super(...args);if(this.url.endsWith('@aggTrade'))window.streamUnderTest=this}
    };
  });
  await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
  const wait=(fn,arg,timeout=120000)=>p.waitForFunction(fn,arg,{timeout}).catch(async err=>{
    console.log(await p.evaluate(()=>[$('liveState').textContent,$('monthState').textContent,$('feed').textContent,r.failure,r.pos,r.tradeCount]));
    throw err;
  });
  await wait(()=>stocked&&r.connected&&r.follow&&r.pos===r.tradeCount);
  const stats=()=>p.evaluate(()=>[r.lastId,r.end,r.tradeCount,r.pos,r.volume,r.cvd,r.connected]);
  console.log('Joined',await stats());
  if(await p.evaluate(()=>fp.g.compact))await p.click('#chartType');
  await wait(()=>r.failure||(!r.missing.length&&!!layers.dist),null,240000);
  assert.equal(await p.evaluate(()=>r.failure),'');
  assert(await p.evaluate(()=>fp.g.visible.every(b=>!b.pending)&&layers.dist.total===fp.g.visible.reduce((n,b)=>n+b.volume,0)&&layers.series.get(fp.g.now).close===r.cvd));
  await clickDeskControl(p,'play');
  const screen=()=>p.evaluate(()=>[r.time,r.pos,r.cvd,r.volume,$('fpInfo').textContent]);
  const paused=await screen(),id=(await stats())[0];
  await wait(old=>r.lastId>old,id);
  await p.evaluate(()=>draw());
  assert.deepEqual(await screen(),paused);
  await clickDeskControl(p,'liveEdge');
  const before=await (await wait(()=>r.follow&&r.time===r.end&&r.pos===r.tradeCount&&
    [r.lastId,r.end,r.tradeCount,r.pos,r.volume,r.cvd,r.connected])).jsonValue();
  await p.evaluate(()=>window.streamUnderTest.close());
  await wait(()=>!r.connected);
  await wait(id=>r.connected&&r.lastId>id&&r.pos===r.tradeCount,before[0]);
  console.log('Reconnected',await stats(),connections,'sessions',fills);
  assert(connections>=2);
  await clickDeskControl(p,'liveToggle');
  assert(await p.evaluate(()=>!r.connected&&r.stopped));
  const stopped=await stats();
  // Wait for a known gap, not a synthetic tick or a fixed reconnect interval.
  await wait(async id=>{
    await new Promise(resolve=>setTimeout(resolve,900));
    const [a]=await recentApi('aggTrades?symbol=BTCUSDT&limit=1',new AbortController().signal);
    return a.a>id+2;
  },stopped[0],30000);
  await clickDeskControl(p,'liveToggle');
  await wait(id=>r.connected&&r.lastId>id+2&&r.pos===r.tradeCount,stopped[0]);
  const after=await p.evaluate(()=>{
    $('play').click();
    const q=r.quarters.get(quarterAt(r.time));
    return [q.tape.ticks.filter(t=>t.ms<=r.time).at(-1).id,r.time,r.tradeCount,r.pos,r.volume,r.cvd,r.connected];
  });
  assert(fills.includes(200));
  const result=await p.evaluate(async ([id,volume,cvd,finalId])=>{
    const groups=finalId-id;
    if(groups<=0||groups>5000)throw Error('Unexpected test gap '+groups);
    let net=0,sum=0,prints=0;
    for(let i=0;i<groups;){
      const page=await tickGet('aggTrades?symbol=BTCUSDT&fromId='+(id+i+1)+'&limit='+Math.min(1000,groups-i),new AbortController().signal);
      if(!page.length)throw Error('Unpublished trades');
      for(const t of page){
        if(t.a!==id+(++i))throw Error('Nonconsecutive REST sequence');
        const q=Math.round(Number(t.q)*1e8);
        prints++;sum+=q;net+=t.m?-q:q;
      }
    }
    return {groups,groupDiff:groups-prints,volumeDiff:r.volume-volume-sum,cvdDiff:r.cvd-cvd-net};
  },[before[0],before[4],before[5],after[0]]);
  console.log('After repair',after,result);
  assert.equal(result.groupDiff,0);assert.equal(result.volumeDiff,0);assert.equal(result.cvdDiff,0);
  await clickDeskControl(p,'liveEdge');
  await p.selectOption('#span','5000');
  await wait(()=>r.connected&&fp.g.visible.length&&layers.series.get(fp.g.visible.at(-1).m)?.close===r.cvd);
  await clickDeskControl(p,'back');
  assert(await p.evaluate(()=>!r.follow&&r.time<r.end));
  await p.click('#unpan');
  await wait(()=>r.follow&&r.time===r.end);
  await p.selectOption('#span','86400000');
  assert(await p.evaluate(()=>fp.g.compact&&fp.g.visible.length>=30&&fp.g.visible.at(-1).m===Math.floor(r.end/DAY)));
  // Real prints spanning UTC midnight: reject a skipped ID, then replay the gap and a duplicate.
  const boundary=await p.evaluate(async()=>{
    const midnight=utcDay(r.end)-DAY,ctrl=new AbortController();
    const [first]=await recentApi('aggTrades?symbol=BTCUSDT&limit=1&startTime='+midnight,ctrl.signal);
    const rows=await tickGet('aggTrades?symbol=BTCUSDT&limit=10&fromId='+(first.a-5),ctrl.signal);
    const ticks=rows.map(streamRow);
    const prior=r.quarters.get(midnight-2*QUARTER);
    const check={quarters:new Map([[prior.ms,prior]]),end:quarterAt(ticks[0].ms)-1,tradeCount:0};
    for(const t of ticks.slice(0,5))appendTick(check,t);
    let caught=false;
    try{appendTick(check,ticks[6])}catch{caught=true}
    for(const t of ticks.slice(4))appendTick(check,t);
    const left=check.quarters.get(midnight-QUARTER),right=check.quarters.get(midnight);
    return [caught,left.tape.count,right.tape.count,check.tradeCount===ticks.reduce((n,t)=>n+t.n,0),right.priorCvd===left.priorCvd+left.delta,right.open===ticks[5].exact];
  });
  assert.deepEqual(boundary,[true,5,5,true,true,true]);
  console.log('PASS UTC midnight rollover, ID rejection and overlap',boundary);
  await p.selectOption('#source','btc');
  await wait(()=>stocked&&r.live&&r.frames>15&&r.trades.length>0,null,35000);
  console.log('PASS USD-M depth',await p.evaluate(()=>[r.bbo,r.frames,r.trades.length]));
  await p.selectOption('#source','month');
  await wait(()=>stocked&&r.month&&!r.continuous&&!shutdown);
  assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
  assert.deepEqual(errors,[]);
  console.log('PASS live handoff, real gap recovery, pause, return to edge, daily chart, switch away and no recording');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
