// Offline, synthetic data only: node replay/mbp-nq-test.cjs
// Small NQ sweeps: one tick across two prices, same aggressor side, same millisecond.
// Reads the TypeScript source directly, so it needs no build. Lists every failed case, not just the first.
'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const blank=require('ts-blank-space').default;

const holder={exports:{}};
new Function('module',blank(readFileSync(join(__dirname,'src/mbp-signals.ts'),'utf8'),node=>{throw Error(node.getText())}))(holder);
const MbpSignals=holder.exports;

const T0=1_800_000_000_000,WARM=40000;
const MARKET={NQH7:{tick:.25,mid:20000,lot:1},ESH7:{tick:.25,mid:5500,lot:1},BTCUSDT:{tick:.1,mid:100000,lot:.05}};
let cases=0;
const failures=[];
function check(name,fn){
  cases++;
  try{fn()}catch(e){
    if(!(e instanceof assert.AssertionError))throw e;
    failures.push('FAIL '+name+'\n     '+e.message.trim().replace(/\n/g,'\n     '));
  }
}

// Isolated single prints, each its own burst. busy: about half of them are ordinary two-price sweeps.
function warmup(busy){
  const rows=[];
  for(let at=0,i=0;at<WARM-300;at+=150,i++){
    const s=i%2?1:-1,k=[0,2,4,5,3,1,-1,-3,-5,-4,-2][i%11],qty=1+i%5/5;
    rows.push([at-WARM,k,qty,s]);
    // The last two seconds stay plain, so no cooldown is left over.
    if(busy&&i%4<2&&at<WARM-2300)rows.push([at-WARM,k+s,qty,s]);
  }
  return rows;
}
// A step is [ms after the warm-up, ticks from mid, qty, 1 with or -1 against the move, trade IDs missing before it].
// dir=-1 mirrors prices and sides. Quantities are powers of two, so any wrong merge shows in the total.
function play(steps,{dir=1,symbol='NQH7',ids=true,warm=warmup(false),close=true}={}){
  const {tick,mid,lot}=MARKET[symbol],core=MbpSignals.create(symbol,tick);
  const rows=[...warm.map(([at,k,qty,s])=>[at,k,qty*lot,s]),...steps];
  // Late enough to settle every rule, early enough for a cooldown to show.
  if(close)rows.push([steps.at(-1)[0]+200,0,lot,-1]);
  let id=1000;
  for(const [at,k,qty,s=1,missing=0] of rows){
    id+=1+missing;
    core.trade({ts:T0+WARM+at,price:+(mid+dir*k*tick).toFixed(8),qty,side:s*dir>0?'buy':'sell',...(ids?{id}:{})});
  }
  const all=core.events().filter(e=>e.kind==='sweep'&&e.start>=T0+WARM);
  // Contracts that hold for every reported sweep.
  assert.equal(new Set(all.map(e=>e.id)).size,all.length,'event IDs are unique');
  for(const e of all){
    assert(Object.isFrozen(e)&&e.start<=e.end&&e.end<=e.ts);
    assert.match(e.evidence,/推估|可能/);assert.doesNotMatch(e.evidence,/已確認|NaN|Infinity|undefined/);
  }
  return all.map(e=>({at:e.start-T0-WARM,ms:e.end-e.start,from:Math.round((e.from-mid)/tick)*dir+0,to:Math.round((e.price-mid)/tick)*dir+0,
    ticks:e.ticks,levels:e.levels,qty:e.qty,s:(e.side==='buy'?1:-1)*dir})).sort((a,b)=>a.at-b.at||b.s-a.s);
}
const seg=(at,from,to,qty,s=1)=>({at,ms:0,from,to,ticks:(to-from)*s,levels:Math.abs(to-from)+1,qty,s});
const label=(name,dir,ids=true)=>name+' · '+(dir>0?'buy':'sell')+(ids?'':' · no IDs');
// Both directions, with and without trade IDs. The ATAS audit supplies none.
function expect(name,steps,want,options={}){
  for(const dir of [1,-1])for(const ids of options.ids===undefined?[true,false]:[options.ids])
    check(label(name,dir,ids),()=>assert.deepEqual(play(steps,{...options,dir,ids}),want));
}

// ---- Recognized ----
const SMALL=[[0,0,8],[0,1,16]];
const small={
  'two prints':[SMALL,[seg(0,0,1,24)]],
  'repeated first and last price':[[[0,0,8],[0,0,16],[0,1,32],[0,1,64]],[seg(0,0,1,120)]],
  'neighbouring milliseconds are not counted':[[[0,0,64],[5,0,8],[5,1,16],[6,1,32]],[seg(5,0,1,24)]],
  'step back in the same millisecond':[[[0,0,8],[0,1,16],[0,0,32]],[seg(0,0,1,24)]],
  'opposite print after the run':[[[0,0,8],[0,1,16],[0,1,32,-1]],[seg(0,0,1,24)]],
  'one run per side in one millisecond':[[[0,0,8],[0,1,16],[0,1,32,-1],[0,0,64,-1]],[seg(0,0,1,24),seg(0,1,0,96,-1)]]
};
for(const [name,[steps,want]] of Object.entries(small))expect(name,steps,want);

// ---- Every complete run is its own event, never joined and never dropped ----
// Both runs end in the same millisecond at the same price, so their IDs must still differ.
expect('pushed again after a step back',[[0,0,8],[0,1,16],[0,0,32],[0,1,64],[0,0,128]],[seg(0,0,1,24),seg(0,0,1,96)]);
expect('pushed again after an opposite print',[[0,0,8],[0,1,16],[0,1,1,-1],[0,1,32],[0,2,64]],[seg(0,0,1,24),seg(0,1,2,96)]);
expect('two runs in consecutive milliseconds',[[0,0,8],[0,1,16],[1,1,32],[1,2,64]],[seg(0,0,1,24),seg(1,1,2,96)]);

// ---- Not a small sweep ----
expect('one price, many prints',[[0,0,8],[0,0,16],[0,0,32],[0,0,64]],[]);
expect('one print',[[0,0,64]],[]);
expect('two prices in consecutive milliseconds',[[0,0,32],[1,1,64]],[]);
expect('repeated prices in consecutive milliseconds',[[0,0,8],[0,0,16],[1,1,32],[1,1,64]],[]);
expect('three prices in three milliseconds',[[0,0,16],[1,1,32],[2,2,64]],[]);
expect('split by an opposite print',[[0,0,8],[0,0,16,-1],[0,1,32]],[]);
expect('against the aggressor side',[[0,1,32],[0,0,64]],[]);
expect('missing trades between the two prices',[[0,0,32],[0,1,64,1,1]],[],{ids:true});
expect('no baseline yet',SMALL,[],{warm:[]});

// The millisecond may still have prints to come, so nothing is reported until the tape moves on.
expect('still open',SMALL,[],{close:false});
expect('complete before silence',[...SMALL,[31001,2,1]],[seg(0,0,1,24)],{ids:false});

// Check quote timing and the true fill at the starting price, including
// repeated prints. The book can be older than the last trade, never newer.
for(const dir of [1,-1])for(const age of [10,250,251,0,-5]){
  check(label('prior book age '+age,dir,false),()=>{
    const core=MbpSignals.create('NQH7',.25),start=T0+WARM;
    for(const [at,k,qty,s] of warmup(false))core.trade({ts:start+at,price:20000+k*.25,qty,side:s>0?'buy':'sell'});
    const depth=ts=>core.depth({ts,bids:[[dir<0?20000:19999.75,7]],asks:[[dir>0?20000:20000.25,8]]});
    if(age>0)depth(start-age);
    for(const [i,qty] of [[0,1],[0,2],[1,4]])core.trade({ts:start,price:20000+i*dir*.25,qty,side:dir>0?'buy':'sell'});
    if(age<=0)depth(start-age);
    depth(start+100);depth(start+500);
    const events=core.events().filter(e=>e.kind==='sweep');
    assert.equal(events.length,1);
    assert.equal(events[0].firstQty,3);
    assert.equal(events[0].qty,7);
    assert.equal(events[0].restingBefore,age>0&&age<=250?(dir>0?8:7):undefined);
  });
}

// ---- Limits beyond the basic rule ----
// Where one-tick sweeps are common, the adaptive span must not raise its own bar above them.
expect('ordinary in a busy market',SMALL,[seg(0,0,1,24)],{warm:warmup(true)});
// A small sweep must not cost a wide one that the general rule reports by itself.
const wide=(at,from)=>[0,1,2,3,4,5].map(i=>[at,from+i,8]);
for(const [name,before,after,want] of [
  ['larger small sweep in the same burst',[],[[10,5,64],[10,6,64]],seg(0,0,5,48)],
  ['small sweep half a second earlier',[[-500,0,8],[-500,1,16]],[],seg(0,0,5,48)]
])for(const dir of [1,-1]){
  check(label('wide sweep alone',dir),()=>assert.deepEqual(play(wide(0,0),{dir}),[want]));
  check(label('wide sweep kept · '+name,dir),()=>{
    const got=play([...before,...wide(0,0),...after],{dir});
    assert(got.some(e=>JSON.stringify(e)===JSON.stringify(want)),'lost, only got '+JSON.stringify(got));
  });
}

// A reset must leave nothing behind, neither an open run nor numbering.
check('reset starts clean',()=>{
  const core=MbpSignals.create('NQH7',.25),steps=[...warmup(false),...SMALL,[1000,0,1,-1],...SMALL.map(([at,...r])=>[at+2000,...r])];
  const feed=rows=>{for(const [at,k,qty,s=1] of rows)core.trade({ts:T0+WARM+at,price:20000+k*.25,qty,side:s>0?'buy':'sell'});return core.events()};
  const first=feed(steps);
  assert.equal(first.length,1);
  core.reset();
  assert.equal(core.events().length,0);
  assert.deepEqual(feed(steps),first);
});

// ---- Other markets keep their three-price minimum ----
for(const symbol of ['BTCUSDT','ESH7']){
  for(const [name,[steps]] of Object.entries(small))expect(symbol+' · '+name,steps,[],{symbol});
  expect(symbol+' · three prices still count',[[0,0,8],[0,30,16],[0,60,32]],[{...seg(0,0,60,56),levels:3}],{symbol});
}
expect('BTCUSDT · two distant prices',[[0,0,8],[0,60,16]],[],{symbol:'BTCUSDT'});

// Timing inputs are independent of order IDs and of exchange classifications.
function timed(rows,profile='auto',busy=false){
  const core=MbpSignals.create('NQH7',.25,undefined,profile),start=T0+WARM;
  for(const [at,k,qty,s] of warmup(false))core.trade({ts:start+at,price:20000+k*.25,qty,side:s>0?'buy':'sell'});
  if(busy)for(let i=100;i>0;i--)core.trade({ts:start-i,price:20000,qty:1,side:'sell'});
  for(const [receive,source,ticks,qty=1] of rows)core.trade({
    ts:start+Math.floor(receive/1000),price:20000+ticks*.25,qty,side:'buy',
    receiveUs:start*1000+receive,sourceUs:source==null?undefined:start*1000+source
  });
  core.trade({ts:start+10,price:20000,qty:1,side:'sell'});
  return core.events().filter(e=>e.kind==='sweep'&&e.start>=start);
}
check('cross an ms boundary with microsecond timing',()=>{
  const rows=[[990,null,0,2],[1020,null,1]];
  const [hit]=timed(rows);
  assert.equal(hit.spanUs,30);assert.equal(hit.end-hit.start,1);
  assert.equal(hit.grade,'strong');assert.equal(hit.clock,'receive');
  assert.equal(timed(rows,'fixed').length,0);
});
check('source time separates same-ms callbacks',()=>{
  const rows=[[50,15,0],[60,600,1]];
  assert.equal(timed(rows).length,0);assert.equal(timed(rows,'fixed').length,1);
  const [hit]=timed([[100,50,0],[900,75,1]]);
  assert.equal(hit.clock,'source');assert.equal(hit.spanUs,25);assert.equal(hit.grade,'medium');
});
check('mixed or regressing clocks split candidates',()=>{
  assert.equal(timed([[10,25,0],[20,10,1]]).length,0);
  assert.equal(timed([[10,25,0],[20,null,1]]).length,0);
});
check('activity shrinks the timing window',()=>{
  const rows=[[10,null,0],[190,null,1]];
  assert.equal(timed(rows)[0].grade,'weak');
  assert.equal(timed(rows,'auto',true).length,0);
  assert(timed([[10,null,0],[20,null,1]],'auto',true)[0].windowUs<timed(rows)[0].windowUs);
});
check('limit total span even when adjacent gaps pass',()=>{
  const hits=timed([[0,null,0],[230,null,1],[460,null,2],[690,null,3]]);
  assert.equal(hits.length,1);assert.equal(hits[0].qty,3);
});
if(failures.length){
  console.error(failures.join('\n'));
  console.error('NQ small sweeps: '+failures.length+' of '+cases+' cases failed');
  process.exitCode=1;
}else console.log('NQ small sweeps passed · '+cases+' synthetic cases');
