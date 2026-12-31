// Disposable local desk. Only aggregate counters leave this process.
'use strict';
const {readFileSync}=require('node:fs');
const {setTimeout:delay}=require('node:timers/promises');

// Serialized by Playwright. Do not return event, price, order, or trade rows.
function sampleDesk(seconds){
  const d=rit.feed,m=d?.mbo,a=ritAudit,now=Date.now(),width=seconds*1000;
  const prior=globalThis.sessionAuditState;
  const timings=ritTimings.total.slice().sort((a,b)=>a-b);
  const health={reconnects:ritReconnects,missed:ritMissed,over:ritOverWindow,heatCuts:ritHeatLoss,
    heap:performance.memory?.usedJSHeapSize,cpu:d?.stats?.cpu,rss:d?.stats?.rss,peakRss:d?.stats?.peakRss,
    frameP99:timings[Math.ceil(timings.length*.99)-1],batch:d?.stats?.batch,
    levels:d?.rows?.length,age:d?.seen?now-Math.floor(d.seen*1000):null};
  if(!a||!m?.audit||!d.image||!d.rows.length||d.stopped||d.status!=='逐筆更新'||
     health.age==null||health.age< -250||health.age>=3000||now-a.at>1500||now-a.at< -250){
    globalThis.sessionAuditState=null;
    return {health,phase:'offline'};
  }
  const token=d.epoch+'/'+a.first;
  const fresh=!prior||prior.token!==token;
  const state=globalThis.sessionAuditState=fresh?
    {token,next:0,observed:a.at,active:m.active,annotated:m.annotated??0,intervals:[]}:prior;
  const result={health,phase:'warmup',symbol:d.symbol,token,provider:m.provider,clocks:a.clockCounts,
    prints:m.prints,active:m.active,annotated:m.annotated};
  // Keep deltas separate from the six seconds reserved for late annotations.
  if(a.at>state.observed){
    state.intervals.push({begin:state.observed,end:a.at,raw:m.active>state.active,
      native:m.provider===1&&(m.annotated??0)>state.annotated});
    state.observed=a.at;state.active=m.active;state.annotated=m.annotated??0;
  }
  const earliest=Math.max(a.first+120000,(a.readyAt||a.at)+1000);
  const to=a.at-6000;
  if(!state.next)state.next=a.at;
  state.next=Math.max(state.next,earliest);
  state.intervals=state.intervals.filter(x=>x.end>state.next);
  if(to<state.next)return result;
  result.phase='scoring';
  const start=state.next,end=start+width;
  if(to<end)return result;
  // A suspended poll must never turn an expired slice into a zero-event window.
  if(start<to-900000){
    globalThis.sessionAuditState=null;
    return {...result,phase:'expired'};
  }
  const valid=e=>e.end>=start&&e.end<end;
  const groups=[a.mbp,[...a.local.values()],[...a.native.values()]].map(v=>v.filter(valid));
  const intervals=state.intervals.filter(x=>x.begin>=start&&x.end<=end);
  const window={start,end,raw:intervals.some(x=>x.raw),native:intervals.some(x=>x.native),stats:{}};
  for(const kind of ['sweep','iceberg','stop']){
    const sets=groups.map(v=>v.filter(x=>x.kind===kind));
    const pairs=[[0,1],[0,2],[1,2]];
    const row=window.stats[kind]={counts:sets.map(v=>v.length),
      hits:pairs.map(([x,y])=>auditMatches(sets[x],sets[y]))};
    // Negative control. Shift the reference inside this slice, retaining its duration.
    const shifted=sets.map(events=>events.map(e=>{
      const delta=e.end+5000<end?5000:5000-width;
      return {...e,start:e.start+delta,end:e.end+delta};
    }));
    row.shifted=pairs.map(([x,y])=>auditMatches(sets[x],shifted[y]));
    if(kind==='sweep')row.exact=pairs.map(([x,y])=>auditMatches(sets[x],sets[y],true));
  }
  result.window=window;
  state.next=end;
  // This browser is exclusively for the audit. Release scored history, never detector state.
  for(const key of ['mbp','fixedSweeps','legacySweeps'])a[key]=a[key].filter(e=>e.end>=end);
  for(const map of [a.local,a.native])for(const [id,e] of map)if(e.end<end)map.delete(id);
  return result;
}

function createReport(started,seconds){
  const report={started:new Date(started).toISOString(),seconds,windows:0,eligible:0,
    sampled:0,offline:0,warmup:0,expired:0,segments:0,withoutActive:0,withoutLabels:0,
    clockModes:[],peaks:{},latest:{},stats:{},excluded:{}};
  let lastToken,lastEnd=0;
  const add=(row,field,values)=>{row[field]??=[0,0,0];values.forEach((n,i)=>row[field][i]+=n)};
  function accept(v){
    report.sampled++;
    report.latest=v.health;
    for(const [k,n] of Object.entries(v.health))if(Number.isFinite(n))
      report.peaks[k]=Math.max(report.peaks[k]??n,n);
    if(v.phase!=='scoring')report[v.phase]++;
    if(!v.token){delete report.currentSegment;return}
    if(lastToken!==v.token){lastToken=v.token;report.segments++}
    report.symbol=v.symbol;
    report.currentSegment={prints:v.prints,active:v.active,annotated:v.annotated,provider:v.provider};
    for(const [k,n] of Object.entries(v.clocks))if(n>0&&!report.clockModes.includes(k))report.clockModes.push(k);
    const w=v.window;
    if(!w)return;
    if(w.start<lastEnd||w.end-w.start!==seconds*1000)throw Error('overlapping or invalid audit interval');
    lastEnd=w.end;
    report.windows++;
    report.first??=new Date(w.start).toISOString();
    report.last=new Date(w.end).toISOString();
    if(!w.raw)report.withoutActive++;
    if(!w.native)report.withoutLabels++;
    if(!w.raw||!w.native){
      for(const [kind,v] of Object.entries(w.stats))add(report.excluded,kind,v.counts);
      return;
    }
    report.eligible++;
    for(const [kind,v] of Object.entries(w.stats)){
      const row=report.stats[kind]??={};
      for(const [name,values] of Object.entries(v))add(row,name,values);
    }
  }
  return {report,accept};
}

async function main(){
  const {chromium}=require('playwright');
  const url=new URL(readFileSync(0,'utf8').trim());
  const seconds=Number(process.env.CME_SAMPLE_SECONDS),duration=Number(process.env.CME_SESSION_SECONDS);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||!url.hash||
    !Number.isInteger(seconds)||seconds<10||seconds>600||!Number.isInteger(duration)||
    duration<seconds+130||duration>100800)throw Error();
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-precise-memory-info']});
  let page;
  try{
    page=await browser.newPage({viewport:{width:1440,height:920},serviceWorkers:'block'});
    await page.route('**/*',req=>new URL(req.request().url()).origin===url.origin?req.continue():req.abort());
    await page.goto(url.href);
    const started=Date.now(),{report,accept}=createReport(started,seconds);
    let next=0;
    const emit=phase=>console.log('SESSION '+JSON.stringify({...report,phase,at:new Date().toISOString(),
      scoredSeconds:report.eligible*seconds,wallSeconds:Math.floor((Date.now()-started)/1000)}));
    while(Date.now()-started<duration*1000){
      await delay(1000);
      const v=await page.evaluate(sampleDesk,seconds);
      accept(v);
      if(Date.now()>=next||v.window){
        emit(v.phase);next=Date.now()+60000;
      }
    }
    emit('finished');
    if(!report.eligible)process.exitCode=1;
  }finally{
    if(page)await page.evaluate(()=>ritEnd()).catch(()=>{});
    await browser.close();
  }
}
module.exports={sampleDesk,createReport};
if(require.main===module)main().catch(e=>{console.error('ATAS session ended:',e.name);process.exitCode=1});
