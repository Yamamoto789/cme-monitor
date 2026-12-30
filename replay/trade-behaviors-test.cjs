const assert=require('node:assert/strict');
const detect=require('./trade-behaviors.js');

const Q=1e8;
const t=(ms,exact,coins,side)=>({ms,exact,price:Math.floor(exact),qty:coins*Q,side});
// Six quiet buckets: range 99..101, 1 coin per bucket, balanced sides.
const quiet=()=>Array.from({length:6},(_,i)=>[t(i*5000,99,.5,'A'),t(i*5000+1,101,.5,'B')]).flat();
const kinds=(events,kind)=>events.filter(e=>e.kind===kind);

// Sweep: both directions, side is the reclaim direction.
const up=[...quiet(),t(30000,102,2,'B'),t(31000,100.4,.1,'A')];
const [s]=kinds(detect(up,31000),'sweep');
assert.deepEqual([s.ms,s.start,s.side,s.price,s.low,s.high,s.qty],[31000,30000,'A',100.4,100.4,102,2*Q]);
assert.equal(typeof s.detail,'string');
const down=[...quiet(),t(30000,98,2,'A'),t(31000,99.5,.1,'B')];
assert.deepEqual(kinds(detect(down,31000),'sweep').map(e=>e.side),['B']);
assert.equal(detect(up,30999).length,0,'no future trades');
assert.equal(detect(up,31000,{minQty:3*Q}).length,0);
assert.equal(detect(up,31000,{step:1.5}).length,0,'excursion below step');
assert.equal(detect([...quiet(),t(30000,102,2,'B'),t(40001,100,.1,'A')],50000).filter(e=>e.kind==='sweep').length,0,'late reclaim');
assert.equal(detect([t(0,100,1,'B'),t(1,102,2,'B'),t(2,99,1,'A')],10).length,0,'warmup');
const twice=[...up,t(32000,102,2,'B'),t(33000,100,.1,'A')];
assert.equal(kinds(detect(twice,33000),'sweep').length,1,'cooldown');

// Exhaustion: three heavy buy buckets, the last one barely advances.
const push=(third)=>[...quiet(),t(30000,100,5,'B'),t(34000,103,5,'B'),
  t(35000,103,5,'B'),t(39000,106,5,'B'),t(40000,106,5,'B'),t(44000,third,5,'B')];
const [x]=kinds(detect(push(106.2),45000),'exhaustion');
assert.deepEqual([x.ms,x.start,x.side,x.price,x.low,x.high,x.qty],[45000,30000,'A',106.2,100,106.2,30*Q]);
assert.equal(kinds(detect(push(106.2),44999),'exhaustion').length,0,'bucket still open');
assert.equal(kinds(detect(push(110),45000),'exhaustion').length,0,'efficient push');
const mirrored=push(106.2).map(v=>({...v,exact:200-v.exact,side:v.side==='B'?'A':'B'}));
assert.deepEqual(kinds(detect(mirrored,45000),'exhaustion').map(e=>e.side),['B']);

// Trapped: concentrated buying, then a break below that zone.
const trap=[...quiet(),t(30000,100,4,'B'),t(30001,100.8,4,'B'),t(36000,99.6,.1,'A'),t(37000,99.4,.1,'A')];
const [p]=kinds(detect(trap,37000),'trapped');
assert.deepEqual([p.ms,p.start,p.side,p.price,p.low,p.high,p.qty],[37000,30000,'A',99.4,100,100.8,8*Q]);
assert.equal(kinds(detect(trap,36999),'trapped').length,0,'break smaller than step');
const late=[...quiet(),t(30000,100,4,'B'),t(30001,100.8,4,'B'),t(70000,98,.1,'A')];
assert.equal(kinds(detect(late,70000),'trapped').length,0,'setup expired');
const trapSell=trap.map(v=>({...v,exact:200-v.exact,side:v.side==='B'?'A':'B'}));
assert.deepEqual(kinds(detect(trapSell,37000),'trapped').map(e=>e.side),['B']);

// A generator that reuses one object gives the same result, and input is left untouched.
function* reused(rows){const o={};for(const r of rows)yield Object.assign(o,r)}
for(const rows of [up,trap,push(106.2)]) {
  const copy=structuredClone(rows);
  assert.deepEqual(detect(reused(rows),50000),detect(rows,50000));
  assert.deepEqual(rows,copy);
}
assert.deepEqual(detect([],0),[]);

// A full day of 4 million trades from one reused object.
function* day(n,mid,tick){
  const o={};let seed=1,price=mid;
  const rand=()=>(seed=(seed*48271)%2147483647)/2147483647;
  for(let i=0;i<n;i++){
    price+=(rand()-.5)*tick;
    o.ms=Math.floor(i*86400000/n);o.exact=Math.round(price*100)/100;o.price=Math.floor(price);
    o.qty=Math.ceil(rand()**4*Q);o.side=rand()<.5?'B':'A';
    yield o;
  }
}
for(const [name,mid,tick,minQty] of [['BTC',90000,4,5*Q],['ETH',3000,.3,50*Q]]) {
  const began=process.hrtime.bigint();
  const events=detect(day(4e6,mid,tick),86400000,{minQty});
  const took=Number(process.hrtime.bigint()-began)/1e6;
  assert.ok(events.every((e,i)=>!i||events[i-1].ms<=e.ms),'sorted by confirmation');
  assert.ok(events.every(e=>e.start<=e.ms && e.low<=e.high));
  const count={};for(const e of events)count[e.kind]=(count[e.kind]||0)+1;
  console.log(name,'4,000,000 trades',Math.round(took)+'ms',JSON.stringify(count));
}
console.log('trade-behaviors: all tests passed');
