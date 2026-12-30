// Offline, synthetic data only: node replay/mbp-signals-test.cjs
// Reads the TypeScript source directly, so it needs no build.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const blank=require('ts-blank-space').default;

const holder={exports:{}};
new Function('module',blank(readFileSync(join(__dirname,'src/mbp-signals.ts'),'utf8'),node=>{throw Error(node.getText())}))(holder);
const MbpSignals=holder.exports;

const T0=1_800_000_000_000,WARM=40000;
const other=side=>side==='buy'?'sell':'buy';
function random(seed){return ()=>{seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296}}

// A script of trades and snapshots at millisecond offsets. IDs are assigned in order.
function script(tick,mid){
  const rows=[];
  let id=1000;
  const price=k=>+(mid+k*tick).toFixed(8);
  return {rows,price,
    trade(at,k,qty,side){rows.push({trade:{ts:T0+at,price:price(k),qty,side,id:id++}})},
    skip(n){id+=n},
    // Ten prices per side around the touch; own holds sizes that differ from the default.
    depth(at,bid,ask,own={},size=1,far=10){
      const side=dir=>Array.from({length:far},(_,i)=>(dir>0?ask:bid)+dir*i).map(k=>[price(k),own[k]??size]).filter(r=>r[1]>0);
      rows.push({depth:{ts:T0+at,bids:side(-1),asks:side(1)}});
    },
    // Isolated small prints within five ticks: every one is its own burst.
    calm(from=0,to=WARM,qty=.05){
      for(let at=from,i=0;at<to-300;at+=150,i++)this.trade(at,[0,2,4,5,3,1,-1,-3,-5,-4,-2][i%11],qty*(1+i%5/5),i%2?'buy':'sell');
      return this;
    }};
}
function run(rows,tick=.1,symbol='BTCUSDT'){
  const core=MbpSignals.create(symbol,tick);
  for(const r of rows)r.trade?core.trade(r.trade):core.depth(r.depth);
  return core;
}
const of=(core,kind)=>core.events().filter(e=>e.kind===kind);
const near=(a,b)=>assert(Math.abs(a-b)<1e-9*Math.max(1,Math.abs(b)),a+' ≠ '+b);

assert.deepEqual(Object.keys(MbpSignals.create('BTCUSDT',.1)).sort(),['depth','events','reset','resetDepth','trade']);
assert.throws(()=>MbpSignals.create('BTCUSDT',0));
{
  const ready=[],core=MbpSignals.create('NQH7',.25,ts=>ready.push(ts));
  const push=i=>core.trade({ts:T0+i*1000,price:20000,qty:1,side:'buy'});
  for(let i=0;i<100;i++)push(i);
  assert.deepEqual(ready,[]);
  push(100);push(101);
  assert.deepEqual(ready,[T0+100000]);
  core.reset();
  for(let i=0;i<=100;i++)push(i);
  assert.deepEqual(ready,[T0+100000,T0+100000]);
}

// ---- Sweep ----
function sweep({side='buy',mix=0,step=12,qty=1,before=s=>s.calm(),n=6}={}){
  const s=script(.1,100000),d=side==='buy'?1:-1;
  before(s);
  for(let i=0;i<n;i++){
    s.trade(WARM+i*10,d*i*step,qty,side);
    if(mix)s.trade(WARM+i*10,d*i*step-d,mix,other(side));
  }
  s.trade(WARM+1000,0,.01,'sell');
  return s;
}
for(const side of ['buy','sell']){
  const d=side==='buy'?1:-1,[e,...more]=of(run(sweep({side}).rows),'sweep');
  assert.equal(more.length,0);
  assert.deepEqual([e.side,e.price,e.from,e.ticks,e.levels,e.qty],[side,+(100000+d*6).toFixed(1),100000,60,6,6]);
  assert.deepEqual([e.start,e.end,e.ts],[T0+WARM,T0+WARM+50,T0+WARM+151],'known once the gap has passed, not at the first print');
}
assert.equal(of(run(sweep().rows.slice(0,-1)),'sweep').length,0,'still open');
assert.equal(of(run(sweep({mix:.5}).rows),'sweep').length,0,'two-sided flow');
assert.equal(of(run(sweep({step:0}).rows),'sweep').length,0,'one price');
assert.equal(of(run(sweep({n:2,step:15,qty:3}).rows),'sweep').length,0,'one jump between two prices');
assert.equal(of(run(sweep({qty:.1}).rows),'sweep').length,0,'below the notional floor');
{
  const s=sweep();
  for(const start of [1200,1700])for(let i=0;i<6;i++)s.trade(WARM+start+i*10,i*12,2,'buy');
  s.trade(WARM+3000,0,.01,'sell');
  assert.deepEqual(of(run(s.rows),'sweep').map(e=>e.start-T0-WARM),[0,1200],'one mark per second and side');
}
assert.equal(of(run(sweep({before(){}}).rows),'sweep').length,0,'no baseline');
// Same print sizes in a market where they are ordinary.
assert.equal(of(run(sweep({before:s=>s.calm(0,WARM,8)}).rows),'sweep').length,0,'adapts to recent size');
function edgeCases(){
  const mark=(ticks,at,qty,s)=>ticks.forEach(k=>s.trade(WARM+at,k,qty,'buy'));
  const end=s=>{s.trade(WARM+1500,0,.01,'sell');return of(run(s.rows),'sweep')};
  const large=script(.1,100000).calm(),range=script(.1,100000).calm();
  mark([0,30,60],0,.4,large);mark([0,30,60],600,10,large);mark([0,30,60],800,50,large);
  mark([0,1,2],0,2,range);mark([2,32,62],30,1.2,range);
  const tail=script(.1,100000).calm();
  for(let i=0;i<5;i++)tail.trade(WARM+i*10,i*15,1,'buy');
  tail.trade(WARM+110,60,.001,'buy');
  const crossed=script(.1,100000).calm();
  for(const offset of [0,650,11500]){
    const t=WARM+offset;
    crossed.depth(t-10,9,10,{10:2});
    for(let i=0;i<5;i++){
      crossed.trade(t+i*100,10,1.5,'buy');
      crossed.depth(t+i*100+20,9,10,{10:2});
    }
    crossed.trade(t+450,11,.001,'buy');
  }
  crossed.trade(WARM+13000,9,.1,'sell');
  return {large:end(large).map(e=>+e.qty.toFixed(2)),range:end(range).map(e=>e.ticks),
    tail:end(tail).map(e=>e.qty),narrow:of(run(sweep({step:3}).rows),'sweep').length,
    crossed:of(run(crossed.rows),'iceberg').length};
}
assert.deepEqual(edgeCases(),{large:[1.2,30],range:[60],tail:[5],narrow:0,crossed:2});
// Only credit the clean same-millisecond run, not the rest of its burst.
for(const dir of [1,-1]){
  const side=dir===1?'buy':'sell',s=script(.1,100000).calm();
  s.trade(WARM,-dir,.4,side);
  for(const k of [0,30,30,60])s.trade(WARM+10,dir*k,.35,side);
  s.trade(WARM+20,dir*61,.25,side);
  s.trade(WARM+900,0,.1,other(side));
  const all=of(run(s.rows),'sweep');
  assert.equal(all.length,1);
  const [e]=all;
  assert.deepEqual([e.start,e.end,e.from,e.price,e.levels,e.ticks],[T0+WARM+10,T0+WARM+10,100000,100000+dir*6,3,60]);
  near(e.qty,1.4);assert.match(e.evidence,/同一毫秒/);
}
for(const scenario of ['reverse','opposite','missing','tiny','cooldown','quiet']){
  const s=script(.1,100000).calm();
  for(const at of scenario==='cooldown'?[0,500,1200]:[0]){
    s.trade(WARM+at,0,.5,'buy');s.trade(WARM+at,scenario==='tiny'?1:30,.5,'buy');
    if(scenario==='opposite')s.trade(WARM+at,29,.1,'sell');
    if(scenario==='missing')s.skip(1);
    if(scenario==='reverse')s.trade(WARM+at,29,.1,'buy');
    s.trade(WARM+at,scenario==='tiny'?2:60,.5,'buy');
  }
  if(scenario!=='quiet')s.trade(WARM+2000,0,.1,'sell');
  assert.equal(of(run(s.rows),'sweep').length,scenario==='cooldown'?2:0,scenario);
}
// The floor is a notional, so the same coin size counts differently per symbol.
{
  const s=script(.01,3000);
  s.calm();
  for(let i=0;i<6;i++)s.trade(WARM+i*10,i*3,4,'buy');
  s.trade(WARM+1000,0,.01,'sell');
  assert.equal(of(run(s.rows,.01,'ETHUSDT'),'sweep').length,1);
  assert.equal(of(run(s.rows,.01,'BTCUSDT'),'sweep').length,0);
  assert.match(of(run(s.rows,.01,'ETHUSDT'),'sweep')[0].evidence,/3,000\.00 .*24 ETH/);
}

// Duplicates, late rows and bad rows change nothing.
{
  const rows=sweep().rows,want=run(rows).events();
  assert.deepEqual(run(rows.flatMap(r=>[r,r])).events(),want,'repeated IDs');
  assert.deepEqual(run([...rows,...rows]).events(),want,'overlapping history');
  const bad=[{trade:{ts:NaN,price:1,qty:1,side:'buy'}},{trade:{ts:T0,price:-1,qty:1,side:'buy'}},
    {trade:{ts:T0,price:1,qty:0,side:'buy'}},{trade:{ts:T0,price:1,qty:1,side:'B'}},{depth:{ts:NaN,bids:[],asks:[]}}];
  assert.deepEqual(run(rows.flatMap(r=>[...bad,r])).events(),want);
  const plain=rows.map(({trade:{id,...t}})=>({trade:t}));
  assert.deepEqual(run(plain).events(),want,'IDs are optional');
  assert.deepEqual(run([...plain,...plain.slice(0,-1)]).events(),want,'older rows without IDs');
}
// A missing ID inside the move: the halves are not joined.
for(const missing of [0,1]){
  const s=script(.1,100000).calm();
  for(let i=0;i<6;i++){if(i===3)s.skip(missing);s.trade(WARM+i*10,i*12,.3,'buy')}
  s.trade(WARM+1000,0,.01,'sell');
  assert.equal(of(run(s.rows),'sweep').length,1-missing);
}

// ---- Stop run ----
function cascade({dir=1,ends=[0,900,1200],moves=[10,20,40],qty=2,gap=0,base=5,back=null,quiet=.05,against=0,low=0}={}){
  const s=script(.1,100000),side=dir>0?'buy':'sell';
  if(low)s.trade(0,low,.01,'sell');
  s.calm(0,WARM,quiet);
  let k=base*dir;
  if(gap)s.skip(gap);
  ends.forEach((at,i)=>{
    for(let j=1;j<=4;j++)s.trade(WARM+at+j*5,k+dir*Math.round(moves[i]*j/4),qty/4,side);
    k+=dir*moves[i];
    if(against)s.trade(WARM+at+150,k-dir,against,other(side));
    if(back!=null&&i===1)s.trade(WARM+at+200,back*dir,.01,other(side));
  });
  s.trade(WARM+ends.at(-1)+1000,k,.01,side);
  return s;
}
for(const dir of [1,-1]){
  const [e,...more]=of(run(cascade({dir}).rows),'stop');
  assert.equal(more.length,0);
  assert.deepEqual([e.side,e.waves,e.ticks,e.from,e.price],[dir>0?'buy':'sell',3,70,+(100000+dir*.5).toFixed(1),+(100000+dir*7.5).toFixed(1)]);
  near(e.qty,6);near(e.accel,(40/300)/(20/900));
  assert(e.pace>3);
  assert.equal(e.ts,T0+WARM+1200+20+101);
  assert.match(e.evidence,/前 40 秒.*推估/);
}
assert.equal(of(run(cascade({ends:[0,300,1200],moves:[10,40,20]}).rows),'stop').length,0,'slowing down');
assert.equal(of(run(cascade({ends:[0,300],moves:[10,40]}).rows),'stop').length,0,'two pushes');
assert.equal(of(run(cascade({base:-90}).rows),'stop').length,0,'no break of the recent high');
assert.equal(of(run(cascade({ends:[0,2900,5400],qty:5}).rows),'stop').length,0,'pushes too far apart');
assert.equal(of(run(cascade({quiet:.25}).rows),'stop').length,0,'ordinary volume rate');
assert.equal(of(run(cascade({against:.3}).rows),'stop').length,1);
assert.equal(of(run(cascade({against:1.5}).rows),'stop').length,0,'two-sided flow');
assert.equal(of(run(cascade({low:-400}).rows),'stop').length,0,'small next to the recent range');
assert.equal(of(run(cascade({ends:[0,900,1200,1350,1450],moves:[10,20,40,60,90]}).rows),'stop').length,1,'one mark per run');
assert.equal(of(run(cascade({back:3}).rows),'stop').length,0,'gave back the break in between');
assert.equal(of(run(cascade({gap:7}).rows),'stop').length,0,'unknown high after missing trades');
// After a silent minute there is no reference to break.
{
  const s=script(.1,100000).calm();
  [0,900,1200].forEach((at,i)=>{for(let j=1;j<=4;j++)s.trade(WARM+90000+at+j*5,5+i*20+j*5,1,'buy')});
  s.trade(WARM+95000,65,.01,'buy');
  for(const e of run(s.rows).events())assert(Object.values(e).every(v=>typeof v!=='number'||Number.isFinite(v)));
  assert.equal(of(run(s.rows),'stop').length,0);
}

// ---- Iceberg ----
// Buyers keep hitting one ask. shown(i) is its displayed size in the snapshot after fill i.
function ice({side='buy',shown=()=>2,fill=1.5,n=8,depth=true,every=200,own=10,far=10,shift=0,
  first=2,parts=1,lead=50,between}={}){
  const s=script(.1,100000).calm(),d=side==='buy'?1:-1,level=d*own;
  const book=(at,q)=>depth&&s.depth(at+shift,d>0?level-1:level,d>0?level:level+1,{[level]:q},1,far);
  book(WARM-900,first);book(WARM-20,first);
  for(let i=0;i<n;i++){
    for(let j=0;j<parts;j++)s.trade(WARM+i*every+60-lead,level,fill/parts,side);
    book(WARM+i*every+60,shown(i));
    if(i===3)between?.(s,WARM+i*every+100,level);
  }
  s.trade(WARM+n*every+500,level-d,.01,other(side));
  return s;
}
for(const side of ['buy','sell']){
  const d=side==='buy'?1:-1,[e,...more]=of(run(ice({side}).rows),'iceberg');
  assert.equal(more.length,0,'one report per level while it lasts');
  // Fifth fill: 7.5 BTC against 2 displayed, and the displayed size never fell.
  assert.deepEqual([e.side,e.resting,e.price,e.qty,e.refills,e.refilled,e.peak,e.shown],
    [side,d>0?'ask':'bid',+(100000+d).toFixed(1),7.5,5,7.5,2,2]);
  assert.deepEqual([e.start,e.ts],[T0+WARM+10,T0+WARM+860]);
  assert.match(e.evidence,/3\.8 倍.*5 次補量.*僅屬推估/);
}
assert.equal(of(run(ice({depth:false}).rows),'iceberg').length,0,'no depth, no claim');
assert.equal(of(run(ice({fill:.25,n:7,shown:i=>2-.25*(i+1)}).rows),'iceberg').length,0,'a queue being used up');
assert.equal(of(run(ice({shown:()=>30}).rows),'iceberg').length,0,'large visible order');
assert.equal(of(run(ice({fill:.05}).rows),'iceberg').length,0,'too small');
assert.equal(of(run(ice({fill:.05,first:.02,shown:()=>.02}).rows),'iceberg').length,0,'refilled, but too small');
assert.equal(of(run(ice({n:2,parts:3,fill:3}).rows),'iceberg').length,0,'only two independent trade timestamps');
// Two replacement snapshots are meaningful only when turnover is large,
// the level stays visible and the majority of traded size is replenished.
for(const [qty,left,want] of [[1,2,1],[.75,2,0],[1,.2,0]]){
  const s=script(.1,100000).calm();
  s.depth(WARM-10,9,10,{10:2});
  for(let i=0;i<5;i++){
    s.trade(WARM+i*50,10,qty,'buy');
    if(i===1||i===4)s.depth(WARM+i*50+20,9,10,{10:i===1?2:left});
  }
  s.trade(WARM+1000,9,.1,'sell');
  const marks=of(run(s.rows),'iceberg');
  assert.equal(marks.length,want);
  if(want)assert.equal(marks[0].refills,2);
}
assert.equal(of(run(ice({n:5,first:4,fill:1.2,shown:i=>[3.5,3,2.5,2,.1][i]}).rows),'iceberg').length,0,'mostly not refilled');
assert.equal(of(run(ice({n:5}).rows),'iceberg').length,1);
assert.equal(of(run(ice({n:5,between:(s,at,k)=>s.depth(at,k-4,k-3,{},1,2)}).rows),'iceberg').length,0,'left the visible rows');
assert.equal(of(run(ice({n:5,between:(s,at,k)=>s.depth(at,k,k+1)}).rows),'iceberg').length,0,'flipped to the other side');
assert.equal(of(run(ice({every:1600,lead:250}).rows),'iceberg').length,0,'depth paused during each fill');
assert.equal(of(run(ice({every:3000}).rows),'iceberg').length,0,'snapshots too far apart to compare');
assert.equal(of(run(ice({shift:3600000}).rows),'iceberg').length,0,'depth from another time');
// The level is outside the supplied rows, which is not the same as empty.
{
  const rows=ice().rows.map(r=>r.depth?{depth:{...r.depth,asks:[[100000.95,1]],bids:[[100000.8,1]]}}:r);
  assert.equal(of(run(rows),'iceberg').length,0);
}
// Trading beyond the price ends the level, so evidence cannot accumulate across breaks.
{
  const rows=ice().rows.flatMap(r=>r.trade?.qty===1.5?[r,{trade:{...r.trade,price:100001.1,qty:.01}}]:[r]);
  let id=0;
  assert.equal(of(run(rows.map(r=>r.trade?{trade:{...r.trade,id:id++}}:r)),'iceberg').length,0);
}
// Size that joins long after the last fill is not a refill.
{
  const s=script(.1,100000).calm();
  let at=WARM;
  s.depth(at-20,9,10,{10:2});
  for(let i=0;i<8;i++,at+=1400){
    s.trade(at+10,10,1.5,'buy');
    s.depth(at+60,9,10,{10:.5});s.depth(at+700,9,10,{10:.5});s.depth(at+1300,9,10,{10:2});
  }
  s.trade(at+500,9,.01,'sell');
  assert.equal(of(run(s.rows),'iceberg').length,0);
}
// Sockets deliver out of step. Merging by exchange time gives the same answer either way.
{
  const rows=ice().rows,want=run(rows).events();
  const arrive=(tradeLag,depthLag)=>rows.map((r,i)=>[r.trade?r.trade.ts+tradeLag:r.depth.ts+depthLag,i,r])
    .sort((a,b)=>a[0]-b[0]||a[1]-b[1]).map(x=>x[2]);
  for(const [tradeLag,depthLag] of [[90,0],[0,90],[140,20],[20,250]]){
    const mixed=arrive(tradeLag,depthLag);
    assert.notDeepEqual(mixed,rows);
    assert.deepEqual(run(mixed).events(),want,'lag '+tradeLag+'/'+depthLag);
  }
  // Further apart than the merge window the two cannot be matched, so nothing is claimed.
  for(const lags of [[600,0],[0,600]])assert.equal(of(run(arrive(...lags)),'iceberg').length,0,'lag '+lags);
  // The caller may reuse its arrays.
  const core=MbpSignals.create('BTCUSDT',.1);
  for(const r of rows){
    if(r.trade){core.trade(r.trade);continue}
    const d=structuredClone(r.depth);core.depth(d);d.bids.length=0;d.asks.forEach(x=>{x[1]=0});
  }
  assert.deepEqual(core.events(),want);
}

// ---- Whole stream ----
// A random market with planted bursts and runs. No event may depend on anything after its own ts.
function market(seed,seconds){
  const rnd=random(seed),s=script(.1,100000);
  let k=0,at=0,nextDepth=0;
  while(at<seconds*1000){
    const roll=rnd();
    if(roll<.004){
      const d=rnd()<.5?1:-1;
      for(let w=0;w<4;w++){
        for(let j=0;j<8;j++){k+=d*(2+w*2);s.trade(at+=8,k,.6+rnd(),d>0?'buy':'sell')}
        at+=Math.round(420/(w+1));
      }
    }else if(roll<.008){
      for(let j=0;j<14;j++){s.trade(at+=60,k+1,1+rnd(),'buy');s.depth(++at,k,k+1,{[k+1]:1.5+rnd()})}
      nextDepth=at+100;
    }else{
      at+=Math.floor(-Math.log(1-rnd())*70);
      const side=rnd()<.5?'buy':'sell';
      if(rnd()<.25)k+=side==='buy'?1:-1;
      s.trade(at,k+(side==='buy'?1:0),.002+rnd()**6*2,side);
    }
    if(at>=nextDepth){s.depth(at,k,k+1,{},1+rnd()*4,50);nextDepth=at+100}
  }
  return s.rows;
}
{
  const rows=market(7,600),core=run(rows),all=core.events();
  for(const kind of ['iceberg','sweep','stop'])assert(all.some(e=>e.kind===kind),kind);
  assert(all.every((e,i)=>!i||all[i-1].ts<=e.ts),'sorted');
  assert.equal(new Set(all.map(e=>e.id)).size,all.length);
  for(const e of all){
    assert(e.start<=e.end&&e.end<=e.ts&&e.qty>0&&Object.isFrozen(e));
    assert.match(e.evidence,/推估/);assert.doesNotMatch(e.evidence,/已確認|NaN|Infinity|undefined/);
  }
  // Read the live answer at many points and compare it with the finished one.
  const live=MbpSignals.create('BTCUSDT',.1),last=(rows.at(-1).trade??rows.at(-1).depth).ts;
  let known=[];
  rows.forEach((r,i)=>{
    r.trade?live.trade(r.trade):live.depth(r.depth);
    if(i%97)return;
    const now=(r.trade??r.depth).ts,seen=live.events();
    assert(seen.every(e=>e.ts<=now),'nothing from the future');
    known.forEach((e,j)=>assert.equal(seen.find(x=>x.id===e.id),e,'never revised'));
    const settled=all.filter(e=>e.ts<=now-1000);
    assert.deepEqual(seen.filter(e=>e.ts<=now-1000),settled,'live and replay agree');
    known=seen;
  });
  assert(last>all.at(-1).ts);
  core.events().length=0;
  assert.equal(core.events().length,all.length,'callers get a copy');
  core.reset();
  assert.equal(core.events().length,0);
  for(const r of rows)r.trade?core.trade(r.trade):core.depth(r.depth);
  assert.deepEqual(core.events(),all,'reset starts clean');
}
// Trades and sweeps do not depend on whether depth is available.
{
  const rows=market(11,400),flow=x=>x.events().filter(e=>e.kind!=='iceberg');
  const bare=run(rows.filter(r=>r.trade));
  assert.equal(of(bare,'iceberg').length,0);
  const held=flow(run(rows));
  assert(held.length);
  assert.deepEqual(flow(bare).slice(0,held.length),held);
}
// Plain noise without planted moves stays quiet.
{
  const rnd=random(3),s=script(.1,100000);
  for(let at=0,k=0;at<900000;at+=Math.floor(-Math.log(1-rnd())*40)){
    const side=rnd()<.5?'buy':'sell';
    if(rnd()<.3)k+=side==='buy'?1:-1;
    s.trade(at,k,.002+rnd()**8*3,side);
  }
  const n=run(s.rows).events().length;
  assert(n<=15,'noise produced '+n+' events in 15 minutes');
}
// The cap and the speed on a long, busy history.
{
  const rows=market(5,12000),t=performance.now(),core=run(rows),ms=performance.now()-t,rate=rows.length/ms*1000,kept=core.events();
  assert.equal(kept.length,300);
  assert(kept[0].ts>rows[0].trade.ts+600000,'the latest are kept');
  assert(rate>50000,'too slow: '+Math.round(rate)+' rows/s');
  console.log('MBP signals passed · '+rows.length.toLocaleString('en-US')+' synthetic rows in '+Math.round(ms)+' ms');
}

// A depth-only reconnect invalidates refill chains without resetting trade statistics.
for(const [rows,kind,n] of [[ice().rows,'iceberg',0],[sweep().rows,'sweep',1],[cascade().rows,'stop',1]]){
  const core=MbpSignals.create('BTCUSDT',.1);
  let cut=false;
  for(const r of rows){
    if(!cut&&(r.trade??r.depth).ts>=T0+WARM+(kind==='iceberg'?720:0)){core.resetDepth();cut=true}
    if(r.trade)core.trade(r.trade);else core.depth(r.depth);
  }
  assert(cut);assert.equal(of(core,kind).length,n,kind+' after depth-only reconnect');
}
