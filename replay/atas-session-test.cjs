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
  refined:{},refinedEvents:[],fixed:{},fixedSweeps:[],legacySweeps:[],clockCounts:{ms:1}};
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
audit.refinedEvents.push(event('sweep',120,3),event('iceberg',130));
audit.mbp[1].confirmed=true;
audit.mbp[0].balanced=true;
audit.fixedSweeps.push(event('sweep',120,3));
for(let t=120;t<136;t++)assert.equal(step(t).window,undefined);
const scored=step(136);
assert.deepEqual(scored.window.stats.sweep,{counts:[1,1,1],hits:[1,1,1],exact:[1,0,0],shifted:[0,0,0]});
assert.deepEqual(scored.window.stats.filteredSweep,{counts:[0,1,1],hits:[0,0,1],exact:[0,0,0],shifted:[0,0,0]});
assert.deepEqual(scored.window.stats.balancedSweep,scored.window.stats.sweep);
assert.deepEqual(scored.window.stats.fixedSweep.exact,[0,1,0]);
assert.deepEqual(scored.window.stats.refinedSweep.exact,[0,1,0]);
assert.deepEqual(scored.window.stats.replenishIceberg.counts,[0,1,1]);
assert.equal(audit.refinedEvents.length,1);
assert.deepEqual(report.currentSegment.clocks,{ms:1});
assert.equal(report.eligible,1);
assert.equal(audit.mbp.length,3);
assert.equal(audit.native.size,0);
for(let t=137;t<=146;t++)step(t);
assert.deepEqual(report.stats.stop.counts,[2,1,1]);
assert.deepEqual(report.stats.filteredSweep.counts,[1,1,1]);
assert.deepEqual(report.stats.balancedSweep.counts,[1,1,1]);
assert.deepEqual(report.stats.replenishIceberg.counts,[1,1,1]);
assert.equal(audit.refinedEvents.length,0);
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
// No poll observed the pause. The new floor still discards the incomplete
// slice; restored calibration does not authorize scoring the preceding minute.
audit.first=start+1500000;audit.readyAt=audit.first+1000;audit.scoreFrom=audit.first+60000;
assert.equal(step(1500).phase,'warmup');
for(let t=1501;t<1570;t++)assert(!step(t).window);
audit.scoreFrom=start+1571000;
for(let t=1570;t<1587;t++)assert(!step(t).window);
assert.equal(step(1587).window.start,audit.scoreFrom);
assert.equal(report.eligible,5);
// A fresh MBO batch alone cannot vouch for a frozen or future chart snapshot.
feed.rows=[[402,'A',2,null,null],[400,'B',2,1,[2]]];
feed.chartMs=start+1588000-499;
feed.orderMs=start+1588000-42;feed.depthMs=start+1588000-650;
const checked=step(1588);
assert.equal(checked.health.chartAge,499);
assert.equal(checked.health.matchedLevels,1);
assert.notEqual(checked.phase,'offline');
assert.equal(report.latest.orderAge,42);assert.equal(report.latest.depthAge,650);
feed.chartMs=start+1589000-500;
assert.equal(step(1589).phase,'offline');
feed.chartMs=start+1590000+251;
assert.equal(step(1590).phase,'offline');
assert.equal(report.eligible,5);
// A two-lot candidate competes for one label. Keep the reference denominator
// fixed even when a filter removes both predictions at that price.
feed.epoch++;delete feed.chartMs;delete feed.depthMs;delete feed.orderMs;
audit.first=start+1600000;audit.readyAt=audit.first;audit.scoreFrom=start+1601000;
audit.mbp.length=0;
const small={...event('sweep',1602),clock:'source',spanUs:0};
audit.mbp.push(small,{...small,spanUs:11});
audit.local.set(1,small);
audit.native.set(1,small);
for(const [i,bits] of [1,2,4,5,0,undefined].entries())
  audit.local.set(i+2,{...event('sweep',1603+i),labelBits:bits});
audit.refinedEvents.push(small,{...small,confirmed:true}, {...small,qty:3,end:small.end+1},
  {...small,clock:'ms',balanced:true},{...small,clock:'receive',balanced:false});
for(let t=1600;t<=1616;t++)step(t);
const diag=step(1617).window;
assert.deepEqual(diag.stats.focusSweep.counts,[3,7,1]);
assert.deepEqual(diag.stats.sizeSweep.counts,[1,7,1]);
assert.deepEqual(diag.disagreements,{mbpWithoutLocal:1,mbpCompeting:1,mbpSplitTime:1,mbpTwoLots:1,
  localWithoutMbp:6,localTwoLots:6,otherOnly:1,stopOnly:1,sweepOnly:1,mixedLabels:1,noLabelSeen:1,unknownGateway:1});
assert.equal(report.disagreements.mbpWithoutLocal,2); // second eligible slice plus this one
assert.equal(report.disagreements.otherOnly,1);
// Native clocks can place an otherwise identical sweep in the adjacent
// slice in either direction. Score it once on each clock, never across a reset.
audit.hasLinks=true;
function pair(id,left,right,patch={}){
  audit.local.set(id,{...event('sweep',left),fills:2,peer:id+10});
  audit.native.set(id+10,{...event('sweep',right),fills:2,peer:id,...patch});
}
pair(10,1620.7,1621.4);
pair(11,1621.8,1620.9);
pair(12,1613,1613,{qty:3});
pair(13,1614,1614,{hi:403});
pair(14,1615,1615,{fills:3});
pair(15,1617,1617,{side:'A'});
for(let t=1618;t<=1626;t++)step(t);
const before=step(1627).window;
assert.deepEqual(before.alignment,{local:5,references:5,verified:1,over250:1,over500:1,
  acrossBoundary:1,priceMismatch:1,volumeMismatch:1,fillsMismatch:1,unlinked:1});
assert.equal(before.stats.sweep.hits[2],4); // baseline has a different time-neighbour at 1620.9
for(let t=1628;t<=1636;t++)step(t);
const after=step(1637).window;
assert.equal(after.alignment.verified,1);
assert.equal(after.stats.sweep.hits[2],0);
assert.equal(report.alignment.verified,2);
assert.equal(report.alignment.references,6);
assert.equal(report.alignment.local,6);
assert.equal(report.alignment.acrossBoundary,2);
assert.equal(audit.local.size+audit.native.size,0);
pair(16,1641,1641.7);
audit.scoreFrom=start+1641500;
for(let t=1638;t<=1658;t++)step(t);
assert.equal(report.alignment.verified,2);
assert.equal(report.alignment.unlinked,2);
assert(!/"(peer|sweepLinks|serial)":/.test(JSON.stringify(report)));
assert(!/"(labelBits|lo|hi|qty|side|id|start|end)":/.test(JSON.stringify(report)));
console.log('PASS continuous local audit: disjoint windows, annotation delay, inactive providers, resets and expiry');
