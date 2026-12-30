const clickDeskControl=require('./desk-controls.cjs');
// Run with a real BTCUSDT USD-M feed and Binance daily files, never fixtures.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
(async()=>{
 const b=await chromium.launch();
 try{
  const p=await b.newPage({viewport:{width:1280,height:720}}),errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
  await p.waitForFunction(()=>r.connected&&recognition.result?.rows.length>2000&&futuresDesk.data.frames.length>9,null,{timeout:80000});
  await p.click('#pastTab');
  await clickDeskControl(p,'signalAudit');
  const raw=await p.evaluate(async()=>{
    const s=signalCheck.report,all=[];
    for(let t=s.start;t<s.stop;t+=960*QUARTER){
      all.push(...await recentApi('klines?symbol=BTCUSDT&interval=15m&limit=960&startTime='+t+'&endTime='+(t+960*QUARTER-1),new AbortController().signal));
    }
    return all;
  });
  const proc=spawnSync('python3',[resolve(__dirname,'verify-signals.py')],{input:JSON.stringify(raw),encoding:'utf8'});
  assert.equal(proc.status,0,proc.stderr);
  const expected=JSON.parse(proc.stdout);
  const actual=await p.evaluate(prices=>{
    const s=signalCheck.report;
    const bars=[...r.quarters.values()].filter(t=>t.ms>=s.start&&t.ms<s.stop).map((t,i)=>({...t,m:i,cvd:t.priorCvd+t.delta}));
    const a=identifyBars(bars,12);
    return {found:a.events.map(e=>[e.m,e.name,e.dir]),turns:a.turns.map(t=>[t.m,t.dir,t.known]),
      reactions:prices.map(price=>[price,levelReactions(bars,price,price*.0003).map(t=>[(t.ms-s.start)/QUARTER,t.side,t.result])]),
      evaluated:s.samples.map(t=>[(t.ms-s.start)/QUARTER,t.name,t.dir,t.close,t.after]),rows:s.rows};
  },expected.reactions.map(r=>r[0]));
  for(const key of ['found','turns','reactions'])assert.deepEqual(actual[key],expected[key]);
  const evaluated=expected.found.filter(([i])=>i+3<raw.length).map(([i,n,d])=>[i,n,d,+raw[i][4],+raw[i+3][4]]).sort((a,b)=>b[0]-a[0]);
  assert.deepEqual(actual.evaluated.sort(),evaluated.sort());
  for(const row of actual.rows){
    const group=evaluated.filter(t=>t[1]===row.name&&t[2]===row.dir);
    assert.equal(row.n,group.length);assert.equal(row.wins,group.filter(t=>row.dir*(t[4]-t[3])>0).length);
    assert.equal(row.base,raw.slice(8,-3).filter((t,i)=>row.dir*(+raw[i+11][4]-t[4])>0).length);
    assert.equal(row.all,raw.length-11);
  }
  console.log('Matched',raw.length,'bars',actual.found.length,'events',evaluated.length,'outcomes',actual.turns.length,'turns',actual.reactions.map(t=>t[1].length),'tests, removed',expected.old);
  const dl=p.waitForEvent('download');await p.click('#signalCSV');
  const file=await (await dl).path();assert.equal(require('node:fs').readFileSync(file,'utf8').trim().split('\n').length-1,evaluated.length);
  await p.keyboard.press('Escape');
  await p.waitForFunction(()=>!pastDepth.data.busy,null,{timeout:180000});
  console.log(await p.textContent('#pastStatus'));
  await p.click('#lastDepth');
  const result=await p.evaluate(()=>{
    const s=pastDepth.data,days=[...s.days],day=Math.max(...s.days.keys()),latest=s.days.get(day),g=fp.g;
    const row=s.cache.rows.get(g.to),first=g.to*g.span;
    const visible=latest.filter(t=>t.ms>=first&&t.ms<first+g.span);
    if(!row||row.count!==visible.length||row.last!==visible.at(-1).ms)throw Error('time alignment');
    for(let i=0;i<12;i++)if(row.q[i]!==visible.reduce((a,t)=>a+t.q[i],0)/visible.length)throw Error('depth mean');
    const d=futuresDesk.data,active=recognition.result;
    if(active.walls.length||active.events.some(t=>t.ms>active.end))throw Error('future leakage');
    return [days.length,days.reduce((n,[,fs])=>n+fs.length,0),fullUtc(row.last),row.count,row.q[0],row.q[1]];
  });
  assert(result[0]>0);console.log('Days, frames, last UTC, n, 0.2% bid and ask BTC',result);
  await p.selectOption('#pastBand','5%');await p.click('#oiTab');await p.click('#unpan');
  await p.waitForFunction(()=>fp.g.to===fp.g.now&&recognition.result.walls.length>0,null,{timeout:30000});
  const checked=await p.evaluate(()=>{
    const frames=futuresDesk.data.frames,ws=recognition.result.walls;
    for(const t of ws){
      const matched=frames.filter(f=>f.ms>=t.start&&f.ms<=t.ms);
      if(t.ms-t.start<3000||matched.length<4||matched.some(f=>f.session!==matched[0].session||!(f[t.dir===1?'bid':'ask'][t.price-f.lo]>=10)))throw Error('wall duration or side');
    }
    return ws.length;
  });
  await clickDeskControl(p,'liveToggle');
  assert.deepEqual(errors,[]);assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
  console.log('PASS',checked,'sampled directional walls, CSV, archive and audit');
 }finally{await b.close()}
})().catch(e=>{console.error(String(e).slice(0,800),e.stack?.slice(-340));process.exitCode=1});
