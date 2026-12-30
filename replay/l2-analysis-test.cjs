// Offline: node replay/l2-analysis-test.cjs
const assert=require('node:assert/strict');
const analyzeL2=require('./l2-analysis.js');

const opts={wallQty:100,bigQty:50,holdMs:1000,windowMs:5000,reactionMs:1000,near:1};
const ev=(ms,changes,reset=false)=>({ms,changes,reset});
let id=0;
const tr=(ms,side,exact,qty)=>({ms,side,exact,qty,id:id++});
const snap=ev(1000,[['B',99.5,200],['A',101,30]],true);

// Levels: snapshot is not a change, window filters old deltas, future data is ignored.
{
  const events=[snap,ev(2000,[['B',99.5,250]]),ev(8000,[['B',99.5,220],['A',101,40]]),ev(9500,[['B',99.5,0]])];
  const r=analyzeL2(events,[],9000,opts);
  assert.deepEqual(r.levels.get('B99.5'),{side:'B',price:99.5,since:1000,qty:220,added:0,removed:30});
  assert.equal(r.levels.get('A101').added,10);
  const gone=analyzeL2(events,[],10000,opts);
  assert(!gone.levels.has('B99.5'));
  assert.deepEqual(gone.changes.find(x=>x.side==='B'),{side:'B',price:99.5,since:1000,last:9500,qty:0,added:0,removed:250});
  assert.equal(analyzeL2(events,[],14500,opts).changes.length,0);
  assert.equal(r.walls.length,1);
  assert.deepEqual([r.walls[0].active,r.walls[0].duration,r.walls[0].peak],[true,8000,250]);
  assert.equal(analyzeL2([snap],[],1500,opts).walls.length,0,'below holdMs');
}

// Wall approach: refill, weaken, gone, unobserved.
{
  const trades=[tr(3000,'A',99.5,60)];
  let w=analyzeL2([snap,ev(3100,[['B',99.5,200]])],trades,3200,opts).walls[0];
  assert.deepEqual([w.lastApproach.outcome,w.lastApproach.refill,w.lastApproach.pending],['refilled',60,true]);
  w=analyzeL2([snap,ev(3100,[['B',99.5,120]])],trades,5000,opts).walls[0];
  assert.deepEqual([w.lastApproach.outcome,w.lastApproach.pending],['weakened',false]);
  w=analyzeL2([snap,ev(3100,[['B',99.5,0]])],trades,5000,opts).walls[0];
  assert.deepEqual([w.active,w.endReason,w.end,w.lastApproach.outcome],[false,'removed',3100,'gone']);
  w=analyzeL2([snap],trades,3050,opts).walls[0];
  assert.equal(w.lastApproach.outcome,'unobserved');
  const jump=[tr(3000,'A',96,1),tr(3010,'B',103,1)];
  assert.equal(analyzeL2([snap],jump,3050,opts).walls[0].lastApproach,null);
}

// Absorption: pending then held; voided when price trades through; needs a refill.
{
  const events=[snap,ev(3100,[['B',99.5,190]])],fills=[tr(3000,'A',99.5,60)];
  let a=analyzeL2(events,fills,3500,opts).absorptions;
  assert.deepEqual([a[0].side,a[0].traded,a[0].refill,a[0].status],['B',60,50,'pending']);
  assert.equal(analyzeL2(events,fills,9000,opts).absorptions[0].status,'held');
  assert.equal(analyzeL2(events,[...fills,tr(3600,'A',99,1)],9000,opts).absorptions.length,0);
  assert.equal(analyzeL2(events,[...fills,tr(4600,'A',99,1)],9000,opts).absorptions.length,1);
  assert.equal(analyzeL2([snap,ev(3100,[['B',99.5,140]])],fills,9000,opts).absorptions.length,0);
}

// Reactions use only data up to now and the deadline.
{
  const trades=[tr(2000,'B',101,80),tr(2900,'B',102,1),tr(3500,'B',110,1)];
  assert.equal(analyzeL2([],trades,4000,opts).reactions[0].change,1);
  let x=analyzeL2([snap],trades,2950,opts).reactions[0];
  assert.deepEqual([x.status,x.change],['pending',null]);
  x=analyzeL2([snap],trades,4000,opts).reactions[0];
  assert.deepEqual([x.status,x.endPrice,x.change,x.follow],['done',102,1,1]);
}

// Reset ends walls, restarts since, counts no delta and interrupts open observations.
{
  const events=[snap,ev(3100,[['B',99.5,200]]),ev(3500,[['B',99.5,300]],true)];
  const r=analyzeL2(events,[tr(3000,'A',99.5,60)],5000,opts);
  assert.deepEqual(r.walls.map(w=>[w.start,w.end,w.endReason]),[[1000,3100,'reset'],[3500,null,null]]);
  assert.deepEqual(r.levels.get('B99.5'),{side:'B',price:99.5,since:3500,qty:300,added:0,removed:0});
  assert.equal(r.levels.has('A101'),false);
  assert.equal(r.absorptions[0].status,'interrupted');
  assert.equal(r.reactions[0].status,'interrupted');
}

// Output limits and a throughput smoke check.
{
  const events=[ev(0,Array.from({length:2000},(_,i)=>['B',1000-i/100,150]),true)],trades=[];
  for(let i=1;i<=36000;i++){
    events.push(ev(i*100,[['B',1000-(i%2000)/100,i%3?150:0],['A',1001+(i%500)/100,120]]));
    trades.push(tr(i*100,i%2?'A':'B',i%2?1000:1001,60));
  }
  const t=performance.now();
  const r=analyzeL2(events,trades,3600000,{...opts,near:.05,limit:50});
  console.log('1h synthetic: '+Math.round(performance.now()-t)+' ms');
  assert.ok(r.walls.length<=100&&r.absorptions.length<=50&&r.reactions.length===50);
}

console.log('l2-analysis tests passed');
