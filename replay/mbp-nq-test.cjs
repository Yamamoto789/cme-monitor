// Offline, synthetic data only: node replay/mbp-nq-test.cjs
// Small NQ sweeps: one tick across two prices, same aggressor side, same millisecond.
// Also the confirmed flag that marks the subset backed by the book and tape before the first print.
// And the balanced flag that sets aside runs that look like several orders in a row.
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

// ---- confirmed: a subset for filtering, never fewer candidates ----
// It asks whether the last snapshot before the first print, less the prints since then, fits a sweep.
// The trade-off is deliberate. Missing, old or contradicted evidence reads false, so real sweeps after a
// cancellation or between snapshots are left out. These cases check the rule only. They say nothing
// about precision or recall against real NQ trades, which has not been measured.
const BOOK={0:3,1:4,2:5};
// Same step format as play(). A step may also be a snapshot, [ms, {ticks from mid: size on the side being hit}].
function judge(steps,{dir=1,symbol='NQH7',profile='auto',clock='ms'}={}){
  const {tick,mid,lot}=MARKET[symbol],core=MbpSignals.create(symbol,tick,undefined,profile),start=T0+WARM;
  const price=k=>+(mid+dir*k*tick).toFixed(8);
  let id=1000;
  const print=([at,k,qty,s=1,missing=0,breakBefore=false,us=0])=>core.trade({ts:start+at,price:price(k),qty:qty*lot,
    side:s*dir>0?'buy':'sell',id:id+=1+missing,breakBefore,
    ...(clock==='ms'?{}:{receiveUs:(start+at)*1000+us}),...(clock==='source'?{sourceUs:(start+at)*1000+us+7}:{})});
  function snapshot([at,rows]){
    const hit=Object.entries(rows).map(([k,q])=>[price(+k),q]);
    const other=[[price(Math.min(...Object.keys(rows).map(Number))-1),9]];
    core.depth({ts:start+at,bids:dir>0?other:hit,asks:dir>0?hit:other});
  }
  for(const row of warmup(false))print(row);
  for(const row of steps)typeof row[1]==='object'?snapshot(row):print(row);
  // Prints wait for the book, so end with both. Neither may affect the flag.
  print([steps.at(-1)[0]+200,0,1,-1]);snapshot([steps.at(-1)[0]+201,{0:90}]);
  return core.events().filter(e=>e.kind==='sweep'&&e.start>=start);
}
// The length of the expected list also proves that every candidate is still reported.
function verdict(name,steps,want,options={}){
  for(const dir of [1,-1])check(label('confirmed · '+name,dir),()=>{
    const events=judge(steps,{...options,dir});
    assert.deepEqual(events.map(e=>e.confirmed),want);
    for(const e of events)if(e.confirmed)assert(e.firstQty>=e.restingBefore);
  });
}
const seen=[-50,BOOK];
for(const [name,yes,no] of [
  ['starting size cleared, or one lot short',[seen,[0,0,3],[0,1,1]],[seen,[0,0,2],[0,1,1]]],
  ['split prints add up, or stay short',[seen,[0,0,1],[0,0,2],[0,1,1]],[seen,[0,0,1],[0,0,1],[0,1,9]]],
  ['next price cleared too, or one lot short',[seen,[0,0,3],[0,1,4],[0,2,1]],[seen,[0,0,3],[0,1,3],[0,2,1]]],
  ['skipped price was empty, or displayed',[[-50,{0:3,2:5}],[0,0,3],[0,2,1]],[seen,[0,0,3],[0,2,1]]],
  ['starts at the best price, or behind it',[[-50,{1:4,2:5}],[0,1,4],[0,2,1]],[seen,[0,1,4],[0,2,1]]],
  ['better price traded away first, or only in part',[seen,[-20,0,3],[0,1,4],[0,2,1]],[seen,[-20,0,2],[0,1,4],[0,2,1]]],
  // Earlier prints cannot complete a run that is short by itself, and used-up size cannot vouch again.
  ['own volume clears the row, or needs earlier prints',[seen,[-20,0,1],[0,0,3],[0,1,1]],[seen,[-20,0,1],[0,0,2],[0,1,1]]],
  ['size left at the start, or used up',[seen,[-20,0,2],[0,0,3],[0,1,1]],[seen,[-20,0,3],[0,0,3],[0,1,1]]],
  ['newer snapshot replaces used-up size, or none',[seen,[-20,0,3],[-10,BOOK],[0,0,3],[0,1,1]],[seen,[-20,0,3],[-10,{1:4}],[0,0,3],[0,1,1]]],
  ['sellers do not use up asks, buyers do',[seen,[-20,0,3,-1],[0,0,3],[0,1,1]],[seen,[-20,0,3,1],[0,0,3],[0,1,1]]],
  // Trades known to be missing after the snapshot may have used the size, until the next snapshot.
  ['missing trades before the snapshot, or after it',[[-20,0,1,1,1],[-10,BOOK],[0,0,3],[0,1,1]],[seen,[-20,-1,1,-1,1],[0,0,3],[0,1,1]]],
  ['unknown side before the snapshot, or after it',[[-20,0,1,1,0,true],[-10,BOOK],[0,0,3],[0,1,1]],[seen,[0,0,3,1,0,true],[0,1,1]]],
  // The snapshot must be older than the first print, by 250 ms at most.
  ['oldest snapshot allowed, or 1 ms older',[[-250,BOOK],[0,0,3],[0,1,1]],[[-251,BOOK],[0,0,3],[0,1,1]]],
  ['1 ms before the run, or the same millisecond',[[-1,BOOK],[0,0,3],[0,1,1]],[[0,BOOK],[0,0,3],[0,1,1]]],
  // Later snapshots neither revoke nor supply evidence.
  ['refilled right after, or first seen after',[seen,[0,0,3],[0,1,1],[1,{0:90}],[100,{0:90}]],[[0,0,3],[0,1,1],[1,BOOK],[100,BOOK]]]
]){verdict(name+' · yes',yes,[true]);verdict(name+' · no',no,[false])}
verdict('prices beyond the visible rows do not object',[[-50,{0:3}],[0,0,3],[0,1,1],[0,2,1]],[true]);
verdict('start price not displayed',[[-50,{1:4,2:5}],[0,0,3],[0,1,1]],[false]);
verdict('no snapshot at all',[[0,0,3],[0,1,1]],[false]);
verdict('one snapshot vouches once',[seen,[0,0,3],[0,1,1],[5,0,3],[5,1,1]],[true,false]);
verdict('a new snapshot vouches again',[seen,[0,0,3],[0,1,1],[4,BOOK],[5,0,3],[5,1,1]],[true,true]);
// Known cost: the better price was cancelled, not traded, which the tape cannot show.
verdict('cancelled better price is left out',[seen,[0,1,4],[0,2,1]],[false]);
for(const clock of ['receive','source']){
  // A snapshot between two prints of one run is already too late to count.
  const run=(first,during)=>[[-50,{0:first}],[0,0,3,1,0,false,990],[0,during],[1,1,1,1,0,false,20]];
  verdict(clock+' clock across a millisecond',run(3,{1:4}),[true],{clock});
  verdict(clock+' clock ignores a snapshot during the run',run(4,{0:1}),[false],{clock});
}
check('confirmed · depth resync drops the evidence',()=>{
  const core=MbpSignals.create('NQH7',.25),at=T0+WARM;
  for(const [t,k,qty,s] of warmup(false))core.trade({ts:at+t,price:20000+k*.25,qty,side:s>0?'buy':'sell'});
  core.depth({ts:at-50,bids:[[19999.75,9]],asks:[[20000,3]]});core.trade({ts:at-40,price:19999.75,qty:1,side:'sell'});
  core.resetDepth();
  for(const [t,k,qty] of [[0,0,3],[0,1,1],[5,1,1]])core.trade({ts:at+t,price:20000+k*.25,qty,side:'buy'});
  assert.deepEqual(core.events().filter(e=>e.start===at).map(e=>e.confirmed),[false]);
});
// ---- balanced: sets aside runs that look like several orders, never fewer candidates ----
// Again these cases check the rule only, not its precision or recall against real NQ trades.
const at=(ms,us,k,qty=1)=>[ms,k,qty,1,0,false,us];
// Two-price runs before the snapshot. They show whether the source stamps the fills of one order alike.
const history=(together,apart=0)=>Array.from({length:together+apart},(_,i)=>[at(-390+i*3,0,0),at(-390+i*3,i<together?0:20,1)]).flat();
function balance(name,steps,want,options={}){
  for(const dir of [1,-1])check(label('balanced · '+name,dir),()=>
    assert.deepEqual(judge(steps,{clock:'source',...options,dir}).map(e=>e.balanced),want));
}
const aged=history(5),full={0:9,1:9,2:9};
// One source instant is kept, however small, and whatever the book shows.
for(const [name,before] of [['known source',aged],['new source',[]]]){
  balance('one instant, two lots, no book · '+name,[...before,at(0,0,0),at(0,0,1)],[true]);
  balance('one instant, two lots, larger book · '+name,[...before,[-50,full],at(0,0,0),at(0,0,1)],[true]);
}
// Split instants are set aside at any size, even when each order cleared its price.
for(const qty of [1,4,500])balance('two instants, '+qty+' lots each',[...aged,at(0,0,0,qty),at(0,20,1,qty)],[false]);
balance('two instants one microsecond apart',[...aged,at(0,0,0),at(0,1,1)],[false]);
balance('two instants across a millisecond',[...aged,at(0,985,0),at(1,1,1)],[false]);
balance('three prices, three instants',[...aged,at(0,0,0),at(0,20,1),at(0,40,2)],[false]);
for(const dir of [1,-1])check(label('balanced · a cleared book does not excuse two instants',dir),()=>{
  const [e,...more]=judge([...aged,seen,at(0,0,0,3),at(0,20,1)],{dir,clock:'source'});
  assert.equal(more.length,0);assert.equal(e.confirmed,true);assert.equal(e.balanced,false);
});
// A real sweep stays when a stranger joins it.
balance('sweep, then another order',[...aged,at(0,0,0),at(0,0,1),at(0,20,2)],[true]);
balance('another order, then a sweep',[...aged,at(0,0,0),at(0,20,1),at(0,20,2)],[true]);
balance('another order at the first price',[...aged,at(0,0,0),at(0,20,0),at(0,20,1)],[true]);
balance('same instant only at one price',[...aged,at(0,0,0),at(0,0,0),at(0,20,1),at(0,20,1)],[false]);
balance('each run judged by itself',[...aged,at(0,0,0),at(0,20,1),at(5,0,0),at(5,0,1),at(9,0,0),at(9,20,1)],[false,true,false]);
// Split stamps count only once the source has shown that it stamps fills together. The run itself is one split.
const apart=[at(0,0,0),at(0,20,1)];
balance('too little known about the source',[...history(4),...apart],[true]);
balance('a fifth of the steps together',[...history(5,19),...apart],[false]);
balance('less than a fifth together',[...history(5,20),...apart],[true]);
balance('missing trades forget the source',[...aged,[-100,0,1,-1,1],...apart],[true]);
// Whole-millisecond stamps may be a coarse clock. judge() adds 7 us to the source.
balance('coarse stamps teach nothing',[...aged.map(([ms,k,qty,s,m,b])=>[ms,k,qty,s,m,b,993]),...apart],[true]);
balance('whole millisecond, one instant',[...aged,at(0,993,0),at(0,993,1)],[true]);

// Without a known source it takes both signs, slow steps and a visible price that was not traded out.
for(const [clock,before] of [['receive',[]],['source',[]],['source',history(5,30)]]){
  const slow=before.length?100:81,rule=(name,steps,want)=>balance(clock+(before.length?' stamped singly':'')+' · '+name,[...before,...steps],want,{clock});
  rule('slow and size left',[seen,at(0,0,0,2),at(0,slow,1)],[false]);
  rule('slow, price traded out',[seen,at(0,0,0,3),at(0,slow,1)],[true]);
  rule('slow, no book',[at(0,0,0),at(0,slow,1)],[true]);
  rule('slow, start not displayed',[[-50,{1:4,2:5}],at(0,0,0),at(0,slow,1)],[true]);
  rule('fast, size left',[seen,at(0,0,0),at(0,20,1)],[true]);
}
const later=[at(0,0,0,2),at(0,81,1)],by={clock:'receive'};
balance('80 us is still fast',[seen,at(0,0,0,2),at(0,80,1)],[true],by);
balance('large lots do not outweigh both signs',[[-50,{0:900}],at(0,0,0,500),at(0,81,1,500)],[false],by);
balance('one fast step is enough',[seen,at(0,0,0),at(0,100,1),at(0,110,2)],[true],by);
balance('earlier prints used the size',[seen,at(-20,0,0),...later],[true],by);
balance('opposite prints do not use it',[seen,[-20,0,1,-1],...later],[false],by);
balance('displayed price skipped',[seen,at(0,0,0,3),at(0,81,2)],[false],by);
balance('empty price skipped',[[-50,{0:3,2:5}],at(0,0,0,3),at(0,81,2)],[true],by);
balance('next price not traded out',[seen,at(0,0,0,3),at(0,81,1,3),at(0,170,2)],[false],by);
balance('snapshot 250 ms old',[[-250,BOOK],...later],[false],by);
balance('snapshot 251 ms old is unknown',[[-251,BOOK],...later],[true],by);
balance('snapshot of the same millisecond is unknown',[[0,BOOK],...later],[true],by);
balance('unknown side may have used the size',[seen,[-20,-1,1,-1,0,true],...later],[true],by);
balance('milliseconds alone never set a run aside',[seen,[0,0,1],[0,1,1]],[true],{clock:'ms'});
// What the source has shown says nothing about prints that lack its stamp.
check('balanced · a known source does not judge receive times',()=>{
  const pairs=[0,1,2,3,4].flatMap(i=>[[i*1000,i*1000+7,0],[i*1000+9,i*1000+7,1]]);
  assert.equal(timed([...pairs,[6000,6007,0],[6020,6027,1]]).at(-1).balanced,false);
  const hit=timed([...pairs,[6000,null,0],[6020,null,1]]).at(-1);
  assert.equal(hit.clock,'receive');assert.equal(hit.spanUs,20);assert.equal(hit.balanced,true);
});
// In a busy market the window shrinks, and half of it becomes the limit.
check('balanced · limit follows the window',()=>{
  const crowd=Array.from({length:120},(_,i)=>[-45+Math.floor(i/3),-1,1,-1]),tally={true:0,false:0};
  for(let us=1;us<=100;us++)for(const e of judge([[-50,full],...crowd,at(0,0,0),at(0,us,1)],by)){
    assert(e.windowUs<160);assert.equal(e.balanced,us<=e.windowUs/2,us+' of '+e.windowUs+' us');tally[e.balanced]++;
  }
  assert(tally.true>=20&&tally.false>=20,JSON.stringify(tally));
});
// Older profiles and other markets carry no such fields, not even undefined ones.
for(const [symbol,profile,steps] of [
  ['NQH7','fixed',[seen,[0,0,3],[0,1,1]]],['NQH7','legacy',[seen,...wide(0,0)]],
  ['ESH7','auto',[seen,[0,0,8],[0,30,16],[0,60,32]]],['BTCUSDT','auto',[seen,[0,0,8],[0,30,16],[0,60,32]]]
])for(const dir of [1,-1])check(label('no confirmed or balanced field · '+symbol+' '+profile,dir),()=>{
  const events=judge(steps,{dir,symbol,profile});
  assert.equal(events.length,1);assert(!('confirmed' in events[0]||'balanced' in events[0]));
});
// Random tape and books, checked against the raw rows. The answer key sees only rows before the run and the run itself.
check('confirmed · matches a direct recount',()=>{
  let state=20261231;
  const roll=n=>(state=Math.imul(state^state>>>15,0x2c1b3c6d)+0x9e3779b9|0,(state>>>8)%n);
  const core=MbpSignals.create('NQH7',.25),rows=[],books=[],events=[],known=new Set();
  const feed=(ts,k,qty,s)=>{rows.push({ts,k,qty,s});core.trade({ts,price:20000+k*.25,qty,side:s>0?'buy':'sell'})};
  for(const [at,k,qty,s] of warmup(false))feed(T0+WARM+at,k,qty,s);
  let mid=0;
  for(let i=0,ts=T0+WARM;i<4000;i++,ts+=1+roll(40)){
    if(roll(3)===0){
      const side=dir=>new Map([0,1,2,3].filter(j=>!j||roll(5)).map(j=>[mid+(dir>0?j:-1-j),1+roll(3)]));
      const book={ts,1:side(1),'-1':side(-1)},list=map=>[...map].map(([k,q])=>[20000+k*.25,q]);
      books.push(book);core.depth({ts,bids:list(book[-1]),asks:list(book[1])});
      ts++;
    }
    const s=roll(2)?1:-1;
    let k=mid+(s>0?0:-1)+s*(roll(6)?0:1);
    for(let n=1+roll(4);n--;k+=s*[0,1,1,1,2][roll(5)])feed(ts,k,1+roll(4),s);
    if(roll(4)===0)mid=Math.max(-20,Math.min(20,mid+s));
    for(const e of core.events())if(!known.has(e)){
      known.add(e);
      assert.equal('confirmed' in e,e.kind==='sweep');
      if(e.kind==='sweep'&&e.start>=T0+WARM)events.push(e);
    }
  }
  const tally={true:0,false:0};
  let next=0;
  for(const e of events.sort((a,b)=>a.id.split(':').at(-1)-b.id.split(':').at(-1))){
    const s=e.side==='buy'?1:-1,from=Math.round((e.from-20000)*4),to=Math.round((e.price-20000)*4);
    let last;
    for(;;next++){
      if(rows[next].ts!==e.start||rows[next].s!==s||rows[next].k!==from)continue;
      let sum=0;
      for(last=next;rows[last]?.ts===e.start&&rows[last].s===s&&sum<e.qty;last++)sum+=rows[last].qty;
      if(sum===e.qty&&rows[last-1].k===to)break;
    }
    const total=(list,k)=>list.filter(r=>r.k===k).reduce((sum,r)=>sum+r.qty,0);
    const own=rows.slice(next,last),book=books.findLast(b=>b.ts<e.start);
    const visible=book&&e.start-book.ts<=250?book[s]:new Map();
    const before=rows.slice(0,next).filter(r=>r.s===s&&r.ts>book?.ts);
    const want=visible.has(from)&&visible.get(from)>total(before,from)&&[...visible].every(([k,q])=>
      (k-from)*s<0?total(before,k)>=q:(to-k)*s<=0||total(own,k)>=q);
    assert.equal(e.confirmed,want,'at '+(e.start-T0-WARM)+' ms');
    tally[want]++;next=last;
  }
  // Both answers must be common, or the comparison would prove little.
  assert(tally.true>=100&&tally.false>=100,JSON.stringify(tally));
});

check('fine source separates consecutive orders at their shared price',()=>{
  const rows=[[20,15,0,1],[30,15,1,2],[40,35,1,4],[50,35,2,8]];
  assert.deepEqual(timed(rows).map(e=>e.qty),[15]);
  assert.deepEqual(timed(rows,'refined').map(e=>e.qty),[3,12]);
  assert.deepEqual(timed([[10,11,0],[20,12,1]],'refined'),[]);
  assert.equal(timed([[10,null,0],[20,null,1]],'refined').length,1);
});
function refill(dir,mode){
  const core=MbpSignals.create('NQH7',.25,undefined,'refined'),start=T0+WARM;
  for(const [at,k,qty,s] of warmup(false))core.trade({ts:start+at,price:20000+k*.25,qty,side:s>0?'buy':'sell'});
  const depth=(at,q)=>{
    const hit=[[20000,q],[20000+dir*.25,1]],other=[[20000-dir*.25,4]];
    core.depth({ts:start+at,bids:dir>0?other:hit,asks:dir>0?hit:other});
  };
  depth(-30,3);
  for(let i=0;i<3;i++){
    const at=i*200;
    if(mode!=='cancel')core.trade({ts:start+at,price:20000,qty:3,side:dir>0?'buy':'sell',breakBefore:mode==='unknown'});
    depth(at+50,mode==='flat'?3:1);
    depth(at+(mode==='duplicate'?50:130),3);
    if(mode==='gap')core.resetDepth(true);
  }
  depth(1200,3);
  return core.events().filter(e=>e.kind==='iceberg');
}
for(const dir of [1,-1]){
  check('repeated fill-supported drops and refills '+dir,()=>{
    const hits=refill(dir,'normal');
    assert.equal(hits.length,1);assert.equal(hits[0].qty,9);assert.equal(hits[0].refills,3);
    assert.equal(hits[0].refilled,6);assert.equal(hits[0].resting,dir===1?'ask':'bid');
  });
  for(const mode of ['flat','duplicate','gap','cancel','unknown'])
    check('no refill from '+mode+' '+dir,()=>assert.deepEqual(refill(dir,mode),[]));
}

if(failures.length){
  console.error(failures.join('\n'));
  console.error('NQ small sweeps: '+failures.length+' of '+cases+' cases failed');
  process.exitCode=1;
}else console.log('NQ small sweeps passed · '+cases+' synthetic cases');
