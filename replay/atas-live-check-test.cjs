// Exercise the same serialized callback as the headless audit without a feed or Playwright.
'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {readAudit}=require('./atas-live-check.cjs');
const source=readFileSync(join(__dirname,'atas-audit.js'),'utf8');
const at=Date.now(),to=at-6000,from=to-10000;
const a={first:at-180000,at,readyAt:0,local:new Map(),native:new Map(),mbp:[],render(){}};
const d={symbol:'NQH7',seen:at/1000,rows:[],mbo:{audit:{at}}},r={trades:[]};
const read=runInNewContext(source+'\n('+readAudit.toString()+')',{
  rit:{feed:d},ritAudit:a,r,$:()=>({querySelectorAll:()=>[]})
});
const check=()=>JSON.parse(JSON.stringify(read(10)));
assert.equal(check().elapsed,0);
a.readyAt=from;
assert.equal(check().elapsed,9000);
a.readyAt=from-5000;
function event(end,qty=3){return {kind:'sweep',side:'B',lo:400,hi:401,start:end,end,qty}}
a.local.set(1,event(from));a.local.set(2,event(to));a.native.set(1,event(from));
a.mbp.push(event(from-1),event(from,4),event(to+1));
function trade(ms,price,side='B',qty=1){r.trades.push({ms,price,side,qty})}
trade(from-1,399);trade(from,400);trade(from,401,'B',2);
trade(to-4,400);trade(to-3,401); // different milliseconds
trade(to-2,400);trade(to-2,401,'A'); // opposite sides
trade(to-1,400);trade(to-1,400,'N');trade(to-1,401); // unknown direction breaks a run
trade(to,401);trade(to,400);trade(to+1,402); // reversal and outside the window
const result=check();
assert.equal(result.elapsed,10000);
assert.equal(result.trades,11);
assert.deepEqual(result.stats.sweep,{counts:[1,2,1],hits:[1,1,1],exact:[0,0,1]});
assert.deepEqual(result.span2.counts,[0,0,0]);
assert.deepEqual(result.twoPrice,Array(2).fill({signals:1,hits:1,exact:1}));
a.legacy={};a.legacySweeps=[event(from-1),event(to)];
const comparison=check();
assert.deepEqual(comparison.legacy,[{signals:1,hits:1,exact:1},{signals:1,hits:0,exact:0}]);
assert.deepEqual(comparison.segments.map(s=>s.fresh),[[1,1,0],[0,0,0]]);
assert.deepEqual(comparison.segments.map(s=>s.old),[[0,0,0],[1,0,0]]);
assert.deepEqual(comparison.segments.map(s=>s.isolated),[[1,1,1],[0,0,0]]);
a.fixed={};a.fixedSweeps=[event(from-1),event(to)];
Object.assign(a.mbp[1],{grade:'strong',clock:'receive',windowUs:88});
const timed=check().timing;
assert.deepEqual(timed.fixed,[1,0,0,1]);
assert.deepEqual(timed.strong,[1,1,0,0]);
assert.deepEqual(timed.mediumPlus,timed.adaptive);
assert.equal(timed.weak[0],0);
assert.deepEqual(timed.windowUs,[88,88]);
d.mbo.audit.at=at-2000;
assert.equal(check().stats,undefined);
console.log('PASS: readiness, fixed scoring window, exact matching and ID-free two-price diagnostic');
