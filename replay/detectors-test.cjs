const assert=require('node:assert/strict');
const {detectFlow}=require('./detectors.js');
const {groupBars}=require('./flow.js');
const {cvdSeries}=require('./analytics.js');
const Replay=require('./engine.js');

const span=1000;
const base={span,start:0,time:100000,pivot:1,minQty:10,windowMs:500,ticks:2,refillMs:100,refills:2};
const t=(ms,price,qty,side)=>({ms,price,qty,side});
const run=(trades,opts={},logs=null)=>{
  const o={...base,...opts};
  return detectFlow(groupBars(trades,o.span),cvdSeries(trades,o.span),trades,logs,o);
};

// Divergence: higher high with lower CVD, lower low with higher CVD.
const highs=[t(0,100,1,'B'),t(1000,105,20,'B'),t(2000,101,1,'B'),t(3000,106,1,'A'),t(3001,106,30,'A'),t(4000,102,1,'B')];
assert.deepEqual(run(highs,{time:5000}).divergence,
  [{m:3,p:106,side:'A',ms:5000,prevM:1,prevP:105,prevCvd:21,cvd:-9}]);
assert.equal(run(highs,{time:4999}).divergence.length,0,'right pivot bar not closed');
const lows=[t(0,100,1,'A'),t(1000,95,20,'A'),t(2000,99,1,'A'),t(3000,94,30,'B'),t(4000,98,1,'A')];
assert.deepEqual(run(lows).divergence.map(x=>[x.m,x.p,x.side]),[[3,94,'B']]);
const equal=highs.map(x=>x.price===106?{...x,price:105}:x);
assert.equal(run(equal).divergence.length,0,'equal high is not a new high');

// Absorption: both extremes, threshold and retreat boundaries, unfinished bar.
const absorb=[t(0,108,4,'B'),t(1,110,6,'B'),t(2,108,1,'A')];
assert.deepEqual(run(absorb,{time:1000}).absorption,[{m:0,p:110,side:'A',ms:1000,qty:10,retreat:2}]);
assert.equal(run(absorb,{time:999}).absorption.length,0);
assert.equal(run(absorb,{minQty:11}).absorption.length,0);
assert.equal(run([...absorb,t(3,109,1,'A')]).absorption.length,0,'retreat below ticks');
assert.deepEqual(run([t(0,90,10,'A'),t(1,92,1,'B')]).absorption.map(x=>[x.p,x.side]),[[90,'B']]);
assert.equal(run([t(0,100,50,'B')],{ticks:0}).absorption.length,0,'ticks=0 still needs a retreat');

// Bursts: two trades minimum, inclusive time/price limits, opposite side does not break.
assert.equal(run([t(0,100,50,'B')]).bursts.length,0);
assert.deepEqual(run([t(0,100,5,'B'),t(1,100,9,'A'),t(500,102,5,'B')]).bursts,
  [{m:0,p:102,side:'B',ms:500,qty:10,count:2,firstMs:0,lo:100,hi:102}]);
assert.equal(run([t(0,100,5,'B'),t(501,100,5,'B')]).bursts.length,0);
assert.equal(run([t(0,100,5,'B'),t(1,103,5,'B')]).bursts.length,0);
assert.equal(run([t(0,100,5,'unknown'),t(1,100,5,'unknown')]).bursts.length,0);
assert.equal(run([t(0,100,5,'B'),t(500,100,5,'B')],{time:499}).bursts.length,0,'no future trades');
const grown=run([t(0,100,5,'B'),t(1,100,5,'B'),t(2,101,5,'B')]).bursts;
assert.deepEqual([grown[0].ms,grown[0].p,grown[0].qty,grown[0].count,grown[0].hi],[1,100,15,3,101]);

// Icebergs.
const row=(ms,before,after,matched,reason,p=100,s='B')=>({ms,p,s,before,after,matched,reason});
const fill=ms=>row(ms,5,0,5,'C'),add=ms=>row(ms,0,5,0,'A');
const logsOf=(...rows)=>new Map(rows.map((r,i)=>[String(i),[r]]));
const ice=(rows,opts)=>run([],opts,logsOf(...rows)).icebergs;
const good=[fill(10),add(110),fill(200),add(200)];
assert.deepEqual(ice(good),[{m:0,p:100,side:'B',ms:200,qty:10,count:2,firstMs:10}]);
assert.equal(ice(good,{time:199}).length,0);
assert.equal(ice(good,{refills:3}).length,0);
assert.equal(ice(good,{minQty:11}).length,0);
assert.equal(ice([add(1),add(2),add(3),add(4)],{minQty:0}).length,0,'pure additions');
assert.equal(ice([fill(10),add(111),fill(200),add(201)]).length,0,'late refill');
assert.equal(ice([fill(10),add(20),fill(521),add(522)]).length,0,'cycles too far apart');
assert.equal(ice([fill(10),add(20),add(30),add(40)],{minQty:5}).length,0,'one refill per fill');
assert.equal(ice([fill(10),row(20,0,5,0,'M'),fill(30),row(40,0,5,0,'M')]).length,0,'price move');
assert.equal(ice([fill(10),add(20),row(25,0,5,0,'snapshot'),fill(30),add(40)]).length,0);
assert.equal(ice([fill(10),row(20,0,5,0,'A',101),fill(30),row(40,0,5,0,'A',100,'A')]).length,0);
assert.equal(ice([fill(10),row(20,2,7,0,'M'),fill(30),row(40,2,7,0,'M')]).length,1,'same ID grows');
assert.equal(run([],{},null).icebergs.length,0);
assert.equal(run([],{},new Map()).icebergs.length,0);

// Real Replay logs: F then C is the passive fill, a new ID refills it.
const events=[
  [1,'A','B',100,5,'a',128],
  [10,'F','B',100,5,'a',0],[10,'C','B',100,5,'a',128],
  [20,'A','B',100,5,'b',128],
  [30,'F','B',100,5,'b',0],[30,'C','B',100,5,'b',128],
  [40,'A','B',100,5,'c',128],
];
const replay=new Replay(events).seek(40);
assert.deepEqual(run(replay.trades,{},replay.flow.logs).icebergs,
  [{m:0,p:100,side:'B',ms:40,qty:10,count:2,firstMs:10}]);

// Output order is oldest first.
const many=run([t(0,100,5,'A'),t(1,200,5,'B'),t(2,200,5,'B'),t(3,100,5,'A')]).bursts;
assert.deepEqual(many.map(x=>x.ms),[2,3]);
assert.deepEqual(ice([fill(10),add(20),fill(30),add(90),
  row(15,5,0,5,'C',200),row(16,0,5,0,'A',200),row(17,5,0,5,'C',200),row(18,0,5,0,'A',200)]).map(x=>x.ms),[18,90]);

assert.equal(run(absorb,{start:1}).absorption.length,0,'partial first candle excluded');
assert.equal(ice([{...fill(10),seq:2},{...add(10),seq:1},{...fill(20),seq:4},{...add(20),seq:3}]).length,0,'adds before fills cannot replenish');
assert.equal(ice([fill(10),add(11),fill(12),add(13),fill(14)],{minQty:15}).length,0,'pending fill has not replenished yet');
console.log('detectors: all tests passed');
