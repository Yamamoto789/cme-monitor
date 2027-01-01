// Local ATAS audit. No trade data, order identifiers, page URLs or tokens in output.
'use strict';
const {readFileSync}=require('node:fs');
const {setTimeout:delay}=require('node:timers/promises');
// Sent to the isolated local page by Playwright. No Node state is captured.
function readAudit(goal){
  const d=rit.feed,m=d?.mbo,a=ritAudit;
  const status=$('ritAuditStatus').textContent;
  const now=Date.now();
  if(!a||!m?.audit||now-m.audit.at>1500||m.audit.at>now+250||d.orderMs>now+250||d.depthMs>now+250||
    now-d.seen*1000>=3000||now-d.seen*1000< -250||(d.chartMs&&(now-d.chartMs>=500||now-d.chartMs< -250)))return {status,mode:$('mode').textContent};
  // Count a complete window only once the detector has actual size/span baselines.
  // Keep it within the dashboard's rolling 15 minutes even on the last poll.
  const to=a.at-6000,from=Math.max(a.scoreFrom??a.first+120000,(a.readyAt||a.at)+1000,to-goal*1000);
  const result={symbol:d.symbol,epoch:d.epoch,mode:$('mode').textContent,ageMs:Date.now()-Math.floor(d.seen*1000),
    levels:d.rows.length,provider:m.provider,active:m.active,prints:m.prints,annotated:m.annotated,
    baselineMs:a.readyAt?a.readyAt-a.first:null,hasLabels:a.hasLabels,hasRaw:a.hasRaw,clocks:a.clockCounts,
    warm:a.readyAt?Math.max(0,Math.ceil((from-to)/1000)):null,frames:a.frames,unknown:a.unknown,
    start:to>=from?new Date(from).toISOString():null,stop:to>=from?new Date(to).toISOString():null,elapsed:Math.max(0,to-from)};
  if(to<=from)return result;
  const valid=e=>e.end>=from&&e.end<=to;
  const groups=[a.mbp.filter(valid),[...a.local.values()].filter(valid),[...a.native.values()].filter(valid)];
  if(a.hasLinks)result.alignment=sweepAlignment(a.local,a.native,from,to+1,from);
  result.stats={};
  for(const k of ['sweep','iceberg','stop']){
    const [p,r,t]=groups.map(list=>list.filter(e=>e.kind===k));
    const pairs=[[p,r],[p,t],[r,t]];
    result.stats[k]={counts:[p.length,r.length,t.length],hits:pairs.map(([a,b])=>auditMatches(a,b))};
    if(k==='iceberg'&&a.refined){
      const list=a.refinedEvents.filter(e=>valid(e)&&e.kind===k);
      result.stats.replenishIceberg={counts:[list.length,r.length,t.length],
        hits:[auditMatches(list,r),auditMatches(list,t),auditMatches(r,t)]};
    }
    if(k==='sweep'){
      if(a.fixed){
        const fixed=a.fixedSweeps.filter(valid);
        const score=list=>[list.length,auditMatches(list,t),auditMatches(list,t,true),auditMatches(list,r,true)];
        result.timing={fixed:score(fixed),adaptive:score(p),filtered:score(p.filter(e=>e.confirmed)),
          balanced:score(p.filter(e=>e.balanced)),
          mediumPlus:score(p.filter(e=>e.grade!=='weak')),strong:score(p.filter(e=>e.grade==='strong')),
          medium:score(p.filter(e=>e.grade==='medium')),weak:score(p.filter(e=>e.grade==='weak')),
          source:p.filter(e=>e.clock==='source').length,receive:p.filter(e=>e.clock==='receive').length,
          ms:p.filter(e=>e.clock==='ms').length};
        if(a.refined){
          const split=a.refinedEvents.filter(e=>valid(e)&&e.kind===k);
          result.timing.refined=score(split);
          result.timing.focus=score(split.filter(focusSweep));
          result.timing.size=score(split.filter(e=>e.qty>=3));
        }
        const widths=p.filter(e=>e.clock!=='ms').map(e=>e.windowUs);
        if(widths.length)result.timing.windowUs=[Math.min(...widths),Math.max(...widths)];
      }
      if(a.legacy){
        const old=a.legacySweeps.filter(valid);
        result.legacy=[r,t].map(ref=>({signals:old.length,hits:auditMatches(old,ref),exact:auditMatches(old,ref,true)}));
      }
      result.stats[k].exact=pairs.map(([a,b])=>auditMatches(a,b,true));
      result.sweepLabels=sweepLabelSummary(r,t);
      const wide=e=>e.hi-e.lo>=2;
      result.span2={counts:[p,r,t].map(list=>list.filter(wide).length),
        hits:pairs.map(([a,b])=>auditMatches(a.filter(wide),b.filter(wide)))};
      // Necessary, not sufficient: also need distinct prints, speed and size.
      const clearsFloor=e=>e.hi-e.lo>=(e.side==='B'?e.lo:e.hi)/20000;
      result.clearsFloor=[p,r,t].map(list=>list.filter(clearsFloor).length);
    }
  }
  if(to-from>=goal*1000){
    result.panel={};
    for(const pair of a.fixed?['raw','native','local','grades']:['raw','native','local']){
      $('ritAuditPair').value=pair;a.render(true);
      result.panel[pair]=Array.from($('ritAuditRows').querySelectorAll('tbody tr'),row=>Array.from(row.cells,c=>c.textContent));
    }
    const tape=r.trades.filter(t=>t.ms>=from&&t.ms<=to);
    result.trades=tape.length;
    // A rolling eviction can cut through the first millisecond of the window.
    result.completeTape=r.trades.length<60000||r.trades[0].seq===1||r.trades[0].ms<from;
    if(result.completeTape){
      // Diagnostic only. Group adjacent same-side prints within one receive
      // millisecond, without access to either reference, IDs or future prints.
      const control=[];
      let run;
      for(const {ms,price,qty,side} of tape){
        if(side==='N'){run=undefined;continue}
        if(!run||run.end!==ms||run.side!==side||(side==='B'?price<run.hi:price>run.lo)){
          run={kind:'sweep',side,start:ms,end:ms,lo:price,hi:price,qty};
        }else{
          if(run.hi===run.lo&&price!==run.lo)control.push(run);
          run.hi=Math.max(run.hi,price);run.lo=Math.min(run.lo,price);run.qty+=qty;
        }
      }
      result.twoPrice=[groups[1],groups[2]].map(ref=>{
        const sweeps=ref.filter(e=>e.kind==='sweep');
        return {signals:control.length,hits:auditMatches(control,sweeps),exact:auditMatches(control,sweeps,true)};
      });
      if(a.legacy){
        const old=a.legacySweeps.filter(valid),fresh=groups[0].filter(e=>e.kind==='sweep');
        const truth=groups[2].filter(e=>e.kind==='sweep');
        const byTime=new Map();
        for(const x of control)byTime.set(x.end,(byTime.get(x.end)||0)+1);
        const variants={old,fresh,isolated:control.filter(x=>byTime.get(x.end)===1),
          prior:fresh.filter(x=>x.restingBefore>0),
          consumed:fresh.filter(x=>x.firstQty>=x.restingBefore),
          equal:fresh.filter(x=>x.firstQty===x.restingBefore&&x.restingBefore>0),
          supported:fresh.filter(x=>x.qty>=3||x.firstQty>=x.restingBefore),
          excludeShort:fresh.filter(x=>!(x.firstQty<x.restingBefore)),
          threeLots:control.filter(x=>x.qty>=3),smallGap:control.filter(x=>x.hi-x.lo<=1||x.qty>=3)};
        result.multims=[groups[1],groups[2]].map(list=>list.filter(e=>e.kind==='sweep'&&e.end>e.start).length);
        const score=inside=>{
          const ref=truth.filter(inside);
          return {reference:ref.length,...Object.fromEntries(Object.entries(variants).map(([key,list])=>{
            const selected=list.filter(inside);
            return [key,[selected.length,auditMatches(selected,ref),auditMatches(selected,ref,true)]];
          }))};
        };
        const split=(from+to)/2;
        result.segments=[score(e=>e.end<split),score(e=>e.end>=split)];
      }
    }
  }
  return result;
}

async function main(){
  const {chromium}=require('playwright');
  const url=new URL(readFileSync(0,'utf8').trim());
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||!url.hash)throw Error();
  const seconds=Number(process.env.CME_SAMPLE_SECONDS);
  if(!Number.isInteger(seconds)||seconds<1||seconds>900)throw Error();
  const browser=await chromium.launch({channel:'chrome',headless:true});
  let page;
  try{
    page=await browser.newPage({viewport:{width:1440,height:920},serviceWorkers:'block'});
    await page.route('**/*',req=>new URL(req.request().url()).origin===url.origin?req.continue():req.abort());
    await page.goto(url.href);
    const started=Date.now();
    let next=0,ever=false,last=0;
    while(Date.now()-started<(seconds+260)*1000){
      await delay(2000);
      const out=await page.evaluate(readAudit,seconds);
      if(out.symbol)ever=true;
      const elapsed=out.elapsed||0;
      if(Date.now()>=next||elapsed<last||elapsed>=seconds*1000){
        console.log('AUDIT '+JSON.stringify(out));next=Date.now()+30000;
      }
      last=elapsed;
      if(elapsed>=seconds*1000)return;
      if(!ever&&Date.now()-started>30000)break;
    }
    process.exitCode=1;
  }finally{
    if(page)await page.evaluate(()=>ritEnd()).catch(()=>{});
    await delay(250);
    await browser.close();
  }
}
module.exports={readAudit};
if(require.main===module)main().catch(e=>{console.error('ATAS audit ended:',e.name);process.exitCode=1});
