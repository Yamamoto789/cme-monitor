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
    ...(d?.chartMs?{chartAge:now-d.chartMs,matchedLevels:d.rows.filter(row=>row[3]!=null).length}:{}),
    ...(d?.depthMs?{orderAge:d.orderMs?now-d.orderMs:null,depthAge:now-d.depthMs}:{}),
    ...(typeof ritAuditHealth==='undefined'?{}:{audit:{...ritAuditHealth}}),
    heap:performance.memory?.usedJSHeapSize,cpu:d?.stats?.cpu,rss:d?.stats?.rss,peakRss:d?.stats?.peakRss,
    frameP99:timings[Math.ceil(timings.length*.99)-1],batch:d?.stats?.batch,
    levels:d?.rows?.length,age:d?.seen?now-Math.floor(d.seen*1000):null};
  if(!a||!m?.audit||!d.image||!d.rows.length||d.stopped||d.status!=='逐筆更新'||
     health.orderAge< -250||health.depthAge< -250||health.chartAge>=500||health.chartAge< -250||health.age==null||health.age< -250||health.age>=3000||now-a.at>1500||now-a.at< -250){
    globalThis.sessionAuditState=null;
    return {health,phase:'offline'};
  }
  const token=d.epoch+'/'+a.first+'/'+(a.scoreFrom??0);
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
  const earliest=Math.max(a.scoreFrom??a.first+120000,(a.readyAt||a.at)+1000);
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
  state.floor??=start;
  if(a.hasLinks)window.alignment=sweepAlignment(a.local,a.native,start,end,state.floor);
  function compare(kind,sets,exact){
    const pairs=[[0,1],[0,2],[1,2]];
    const matches=pairs.map(([x,y])=>auditPairing(sets[x],sets[y]));
    const row=window.stats[kind]={counts:sets.map(v=>v.length),
      hits:matches.map(m=>m.hits)};
    // Negative control. Shift the reference inside this slice, retaining its duration.
    const shifted=sets.map(events=>events.map(e=>{
      const delta=e.end+5000<end?5000:5000-width;
      return {...e,start:e.start+delta,end:e.end+delta};
    }));
    row.shifted=pairs.map(([x,y])=>auditMatches(sets[x],shifted[y]));
    if(exact)row.exact=pairs.map(([x,y])=>auditMatches(sets[x],sets[y],true));
    return matches;
  }
  // Same assignments as the headline counts. A competing candidate is not
  // necessarily a duplicate. Support from a second path is not ground truth.
  function diagnose([mbp,local],[bm,bn,mn]){
    const mbpLocal=new Set(bm.owners),mbpNative=new Set(bn.owners),localNative=new Set(mn.owners);
    const counts=window.disagreements={};
    const inc=k=>counts[k]=(counts[k]??0)+1;
    mbp.forEach((e,i)=>{
      if(mbpNative.has(i))return;
      inc(mbpLocal.has(i)?'mbpWithLocal':'mbpWithoutLocal');
      if(bn.edges[i].length)inc('mbpCompeting');
      if(e.clock==='source'&&e.spanUs>0)inc('mbpSplitTime');
      if(e.qty===2)inc('mbpTwoLots');
    });
    local.forEach((e,i)=>{
      if(localNative.has(i))return;
      inc(bm.owners[i]>=0?'localWithMbp':'localWithoutMbp');
      if(mn.edges[i].length)inc('localCompeting');
      if(e.qty===2)inc('localTwoLots');
      if(e.end-start<250||end-e.end<=250)inc('localNearBoundary');
      inc(sweepLabelGroup(e.labelBits));
    });
  }
  for(const kind of ['sweep','iceberg','stop']){
    const sets=groups.map(v=>v.filter(x=>x.kind===kind));
    const matches=compare(kind,sets,kind==='sweep');
    if(kind==='sweep')diagnose(sets,matches);
    if(a.refined&&kind!=='stop'){
      const predictions=a.refinedEvents.filter(e=>valid(e)&&e.kind===kind);
      compare(kind==='sweep'?'refinedSweep':'replenishIceberg',[predictions,sets[1],sets[2]],kind==='sweep');
      if(kind==='sweep'){
        compare('focusSweep',[predictions.filter(focusSweep),sets[1],sets[2]],true);
        compare('sizeSweep',[predictions.filter(e=>e.qty>=3),sets[1],sets[2]],true);
      }
    }
    if(kind==='sweep'&&a.fixed){
      // Only select predictions. All reference events stay in both denominators.
      compare('filteredSweep',[sets[0].filter(e=>e.confirmed),sets[1],sets[2]],true);
      compare('balancedSweep',[sets[0].filter(e=>e.balanced),sets[1],sets[2]],true);
      compare('fixedSweep',[a.fixedSweeps.filter(valid),sets[1],sets[2]],true);
    }
  }
  result.window=window;
  state.next=end;
  // This browser is exclusively for the audit. Release scored history, never detector state.
  for(const key of ['mbp','fixedSweeps','legacySweeps'])a[key]=a[key].filter(e=>e.end>=end);
  if(a.refined)a.refinedEvents=a.refinedEvents.filter(e=>e.end>=end);
  for(const map of [a.local,a.native])for(const [id,e] of map)if(e.end+(e.peer?1500:0)<end)map.delete(id);
  return result;
}

function createReport(started,seconds){
  const report={started:new Date(started).toISOString(),seconds,windows:0,eligible:0,
    sampled:0,offline:0,warmup:0,expired:0,segments:0,withoutActive:0,withoutLabels:0,
    clockModes:[],peaks:{},latest:{},stats:{},excluded:{},disagreements:{}};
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
    report.currentSegment={prints:v.prints,active:v.active,annotated:v.annotated,provider:v.provider,clocks:v.clocks};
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
    if(w.alignment){
      const row=report.alignment??={windows:0};
      row.windows++;
      for(const [k,n] of Object.entries(w.alignment))row[k]=(row[k]??0)+n;
    }
    for(const [key,n] of Object.entries(w.disagreements))
      report.disagreements[key]=(report.disagreements[key]??0)+n;
    for(const [kind,v] of Object.entries(w.stats)){
      const row=report.stats[kind]??={};
      for(const [name,values] of Object.entries(v))add(row,name,values);
    }
  }
  return {report,accept};
}

async function main(){
  const mode=process.env.CME_AUDIT_RUNTIME||'node';
  if(!['node','chrome'].includes(mode)||process.env.CME_SWEEP_STUDY==='1'&&mode!=='node')throw Error();
  const url=new URL(readFileSync(0,'utf8').trim());
  const seconds=Number(process.env.CME_SAMPLE_SECONDS),duration=Number(process.env.CME_SESSION_SECONDS);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||!url.hash||
    !Number.isInteger(seconds)||seconds<10||seconds>600||!Number.isInteger(duration)||
    duration<seconds+130||duration>100800)throw Error();
  const browser=mode==='chrome'&&await require('playwright').chromium.launch({channel:'chrome',headless:true,args:['--enable-precise-memory-info']});
  let page,runner,summary;
  try{
    if(browser){
      page=await browser.newPage({viewport:{width:1440,height:920},serviceWorkers:'block'});
      await page.route('**/*',req=>new URL(req.request().url()).origin===url.origin?req.continue():req.abort());
      await page.goto(url.href);
    }else runner=await require('./atas-node.cjs').start(url,sampleDesk);
    if(runner?.studying())summary=require('./sweep-summary.cjs').publisher(url);
    const started=Date.now(),{report,accept}=createReport(started,seconds);
    let next=0,previous='';
    const emit=phase=>console.log('SESSION '+JSON.stringify({...report,runtime:mode,phase,at:new Date().toISOString(),
      scoredSeconds:report.eligible*seconds,wallSeconds:Math.floor((Date.now()-started)/1000)}));
    while(Date.now()-started<duration*1000){
      await delay(1000);
      if(summary&&!await summary.update(runner.studying()))break;
      const v=runner?runner.sample(seconds):await page.evaluate(sampleDesk,seconds);
      accept(v);
      if(Date.now()>=next||v.window||v.phase!==previous){
        emit(v.phase);next=Date.now()+60000;
      }
      previous=v.phase;
    }
    emit('finished');
    if(!report.eligible&&!summary)process.exitCode=1;
  }finally{
    if(page)await page.evaluate(()=>ritEnd()).catch(()=>{});
    runner?.close();
    await summary?.close();
    if(browser)await browser.close();
  }
}
module.exports={sampleDesk,createReport};
if(require.main===module)main().catch(e=>{console.error('ATAS session ended:',e.name);process.exitCode=1});
