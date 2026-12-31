// Exercise the serialized callback on a controllable clock. No live connection required.
'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {sampleDesk,createReport}=require('./atas-session.cjs');
const start=1700000000000;
let now=start;
const audit={first:start,at:start,readyAt:start+15000,local:new Map(),native:new Map(),mbp:[],
  fixedSweeps:[],legacySweeps:[],clockCounts:{ms:1}};
const mbo={audit:{},provider:1,active:0,annotated:0,prints:0};
const feed={mbo,epoch:1,symbol:'NQH7',status:'逐筆更新',image:true,rows:[[400,'B',1]],stats:{rss:42}};
const ctx={rit:{feed},ritAudit:audit,Date:{now:()=>now},performance:{},ritMissed:0,ritReconnects:0,
  ritHeatLoss:0,ritOverWindow:0,ritTimings:{total:[1,4,2]}};
const sample=runInNewContext(readFileSync(join(__dirname,'atas-audit.js'),'utf8')+
  '\n('+sampleDesk.toString()+')',ctx);
const {accept,report}=createReport(start,10);
function step(sec,labels=true){
  now=audit.at=start+sec*1000;feed.seen=now/1000;
  mbo.active++;mbo.prints++;if(labels)mbo.annotated++;
  const v=JSON.parse(JSON.stringify(sample(10)));
  accept(v);return v;
}
const event=(kind,sec,qty=2)=>({kind,start:start+sec*1000,end:start+sec*1000,qty,lo:400,hi:401,side:'B'});
assert.equal(step(0).phase,'warmup');
for(let t=1;t<=119;t++)assert.equal(step(t).phase,'warmup');
for(const [i,kind] of ['sweep','iceberg','stop'].entries()){
  audit.mbp.push(event(kind,120),event(kind,130));
  audit.local.set(i,event(kind,120));audit.native.set(i,event(kind,120,3));
}
for(let t=120;t<136;t++)assert.equal(step(t).window,undefined);
const scored=step(136);
assert.deepEqual(scored.window.stats.sweep,{counts:[1,1,1],hits:[1,1,1],exact:[1,0,0],shifted:[0,0,0]});
assert.equal(report.eligible,1);
assert.equal(audit.mbp.length,3);
assert.equal(audit.native.size,0);
for(let t=137;t<=146;t++)step(t);
assert.deepEqual(report.stats.stop.counts,[2,1,1]);
assert.equal(report.peaks.frameP99,4);
assert.equal(report.eligible,2);
audit.mbp.push(...Array.from({length:9},()=>event('sweep',152)));
for(let t=147;t<=166;t++)step(t,false);
assert.equal(report.windows,4);
assert.equal(report.eligible,3);
assert.equal(report.withoutLabels,1);
assert.deepEqual(report.excluded.sweep,[9,0,0]);
assert.deepEqual(report.stats.sweep.counts,[2,1,1]);
assert.equal(JSON.stringify(report).includes('"qty"'),false);
feed.image=false;
assert.equal(step(167).phase,'offline');
feed.image=true;
audit.first=start+168000;audit.readyAt=0;feed.epoch++;
assert.equal(step(168).phase,'warmup');
assert.equal(step(400).phase,'warmup');
audit.readyAt=start+401000;
for(let t=401;t<=418;t++)step(t);
assert.equal(report.eligible,4);
assert.equal(report.segments,2);
assert.equal(step(1400).phase,'expired');
assert.equal(report.expired,1);
assert.equal(report.windows,5);
assert.throws(()=>accept(scored),/overlapping/);
console.log('PASS continuous local audit: disjoint windows, annotation delay, inactive providers, resets and expiry');
