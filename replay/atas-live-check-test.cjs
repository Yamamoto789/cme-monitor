// Exercise the same serialized callback as the headless audit without a feed or Playwright.
// Synthetic data and a pinned clock only. Hits are one-to-one pairings of nearby events, not verified truth.
'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {readAudit}=require('./atas-live-check.cjs');
const source=['mbp-signals','atas-audit'].map(name=>readFileSync(join(__dirname,name+'.js'),'utf8')).join('\n');
const NOW=1_800_000_000_000,iso=ms=>new Date(ms).toISOString(),plain=x=>JSON.parse(JSON.stringify(x));

// The page globals used by the callback. Only the audit table needs parsing.
function load(globals){
  const ids={},clock={now:NOW};
  const $=id=>ids[id]??={value:'',checked:false,textContent:'',innerHTML:'',replaceChildren(){this.innerHTML=''},
    querySelectorAll(){
      const texts=(html,tag)=>[...html.matchAll(new RegExp('<'+tag+'[^>]*>(.*?)</'+tag+'>','g'))].map(m=>m[1]);
      return texts(this.innerHTML.split('<tbody>')[1]??'','tr').map(row=>({cells:texts(row,'td').map(textContent=>({textContent}))}));
    }};
  const context={Date:class extends Date{static now(){return clock.now}},$,r:{trades:[]},rit:{},ritAudit:undefined,...globals};
  const page=runInNewContext(source+'\n({AtasAudit,read:'+readAudit+'})',context);
  return {context,clock,$,AtasAudit:page.AtasAudit,read:goal=>plain(page.read(goal))};
}
const at=NOW,to=at-6000,from=to-10000;
function event(end,qty=3){return {kind:'sweep',side:'B',lo:400,hi:401,start:end,end,qty}}

function scoring(){
  const a={first:at-180000,at,readyAt:0,local:new Map(),native:new Map(),mbp:[],render(){}};
  const d={symbol:'NQH7',seen:at/1000,rows:[],mbo:{audit:{at}}},r={trades:[]};
  const {read}=load({rit:{feed:d},ritAudit:a,r}),check=()=>read(10);
  assert.equal(check().elapsed,0);
  a.readyAt=from;
  assert.equal(check().elapsed,9000);
  a.readyAt=from-5000;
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
  a.refined={};a.refinedEvents=[event(to),event(from),{...event(from),kind:'iceberg'}];
  const timed=check().timing;
  assert.deepEqual(timed.refined,[2,1,1,2]);
  assert.deepEqual(timed.size,[2,1,1,2]);
  assert.deepEqual(timed.focus,[0,0,0,0]);
  assert.equal(check().sweepLabels.unknownGateway,1);
  assert.deepEqual(check().stats.replenishIceberg.counts,[1,0,0]);
  assert.deepEqual(timed.fixed,[1,0,0,1]);
  assert.deepEqual(timed.strong,[1,1,0,0]);
  assert.deepEqual(timed.mediumPlus,timed.adaptive);
  assert.equal(timed.weak[0],0);
  assert.deepEqual(timed.windowUs,[88,88]);
  d.mbo.audit.at=at-2000;
  assert.equal(check().stats,undefined);
}

// Hand-made histories. NQ has the older decoders, other roots do not.
function stage({goal=10,first=at-3600000,readyAt=first+60000,symbol='NQH7',mbp=[],local=[],native=[],trades=[],legacy=[],fixed=[],...rest}={}){
  const map=list=>new Map(list.map((e,i)=>[i,e]));
  const audit={first,at,readyAt,mbp,local:map(local),native:map(native),hasRaw:true,hasLabels:true,render(){},
    ...(symbol.startsWith('NQ')?{legacy:{},legacySweeps:legacy,fixed:{},fixedSweeps:fixed}:{}),...rest};
  const page=load({rit:{feed:{symbol,seen:at/1000,rows:[],mbo:{audit:{at}}}},ritAudit:audit,r:{trades}});
  return {...page,audit,out:page.read(goal)};
}
const full=['trades','completeTape','twoPrice','segments','multims','panel'];
const partial=out=>{for(const key of full)assert(!(key in out),key+' in an unfinished window')};

function freshness(){
  // A stale or missing audit reports only its status. An old window must not look current.
  const s=stage();
  for(const [age,ok] of [[1500,true],[1501,false]]){
    s.clock.now=at+age;assert.equal('symbol' in s.read(10),ok,age+' ms');
  }
  assert.deepEqual(Object.keys(s.read(10)),['status','mode']);
  s.clock.now=at;
  const d=s.context.rit.feed;
  for(const delta of [-3000,251]){
    d.seen=(at+delta)/1000;assert.equal(s.read(10).stats,undefined);
  }
  d.seen=at/1000;d.orderMs=at+251;d.depthMs=at;
  assert.equal(s.read(10).stats,undefined);
  d.orderMs=at;assert(s.read(10).stats);
  s.context.ritAudit=undefined;assert.deepEqual(Object.keys(s.read(10)),['status','mode']);
  s.context.rit.feed=undefined;assert.deepEqual(Object.keys(s.read(10)),['status','mode']);
}
function warmup(){
  const seen={mbp:[event(to)],local:[event(to)],native:[event(to)]};
  // Fixed 120 seconds, even when the baseline came much earlier.
  for(const [shift,elapsed,warm] of [[1,0,1],[0,0,0],[-1,1,0]]){
    const {out}=stage({...seen,first:to-120000+shift,readyAt:to-90000});
    assert.equal(out.elapsed,elapsed);assert.equal(out.warm,warm);assert.equal('stats' in out,elapsed>0);
    assert.equal(out.start,shift>0?null:iso(to+shift));partial(out);
  }
  // A late baseline takes over, one second after it was built.
  let {out}=stage({...seen,readyAt:to-1000-4000});
  assert.equal(out.elapsed,4000);assert.equal(out.start,iso(to-4000));partial(out);
  ({out}=stage({...seen,readyAt:to+1500}));
  assert.equal(out.warm,3);assert.equal(out.elapsed,0);assert(!('stats' in out));
  // An hour without a baseline is still no sample, whatever has been observed.
  ({out}=stage({...seen,readyAt:0}));
  assert.deepEqual([out.elapsed,out.baselineMs,out.warm,out.start,out.stop],[0,null,null,null,null]);
  assert(!('stats' in out));
}
function window(){
  for(const goal of [1,180,900]){
    const begin=to-goal*1000,edge=[begin-1,begin,to,to+1].map(ms=>event(ms));
    const inputs={goal,mbp:edge,local:edge,native:edge,legacy:edge,fixed:edge};
    // One millisecond short stays a progress report.
    let {out}=stage({...inputs,readyAt:begin-999});
    assert.equal(out.elapsed,goal*1000-1);assert.deepEqual(out.stats.sweep.counts,[1,1,1]);partial(out);
    // Both ends count, neither neighbour does. An hour of history never widens the window.
    for(const readyAt of [begin-1000,at-3500000]){
      ({out}=stage({...inputs,readyAt}));
      assert.equal(out.elapsed,goal*1000);assert.deepEqual([out.start,out.stop],[iso(begin),iso(to)]);
      for(const key of full)assert(key in out,key);
      assert.deepEqual(out.stats.sweep,{counts:[2,2,2],hits:[2,2,2],exact:[2,2,2]});
      assert.equal(out.timing.fixed[0],2);assert.equal(out.legacy[0].signals,2);
    }
  }
  // An event belongs where it ends, so a reference at its start can fall outside.
  const {out}=stage({mbp:[{...event(from+100),start:from-30000}],native:[event(from-30000)]});
  assert.deepEqual(out.stats.sweep.counts,[1,0,0]);assert.deepEqual(out.stats.sweep.hits,[0,0,0]);
}
function threeWay(){
  const t=from+1000,ice=(start,end,qty)=>({...event(end,qty),start,kind:'iceberg',lo:400,hi:400}),stop=(ms,side)=>({...event(ms),kind:'stop',side});
  const {out}=stage({
    mbp:[event(t),ice(t,t+8000,40),stop(t,'A')],
    local:[event(t+250),ice(t+10,t+10,12),stop(t,'B'),stop(t+2000,'B')],
    native:[event(t+251),ice(t+7000,t+7000,9),ice(t+7001,t+7001,9),ice(t+7002,t+7002,9),stop(t+2000,'B')]
  });
  // Order is MBP/MBO, MBP/ATAS, MBO/ATAS. Exactly 250 ms still pairs.
  assert.deepEqual(out.stats.sweep,{counts:[1,1,1],hits:[1,0,1],exact:[1,0,1]});
  // Pairing is not transitive: one long estimate meets two references seven seconds apart, each only once.
  assert.deepEqual(out.stats.iceberg,{counts:[1,1,3],hits:[1,1,0]});
  assert.deepEqual(out.stats.stop,{counts:[1,2,1],hits:[0,0,1]});

  // A hit is only proximity. Wrong size and a single shared price still pair, and only "exact" tells.
  const near={...event(t+200,500),lo:401,hi:440};
  let sweep=stage({mbp:[event(t)],local:[near],native:[near]}).out.stats.sweep;
  assert.deepEqual(sweep,{counts:[1,1,1],hits:[1,1,1],exact:[0,0,1]});
  // Repeated candidates cannot share one reference, and one candidate cannot use two.
  sweep=stage({mbp:[event(t),event(t+1),event(t+2)],local:[event(t)],native:[event(t),event(t+1)]}).out.stats.sweep;
  assert.deepEqual(sweep,{counts:[3,1,2],hits:[1,2,1],exact:[1,2,1]});
  // The first candidate gives way when the second has only one possible reference.
  sweep=stage({mbp:[event(t),event(t-200)],native:[event(t),event(t+200)]}).out.stats.sweep;
  assert.deepEqual(sweep.hits,[0,2,0]);
  for(const patch of [{side:'A'},{kind:'stop'},{lo:402,hi:403}]){
    const hits=Object.values(stage({mbp:[event(t)],native:[{...event(t),...patch}]}).out.stats).flatMap(x=>x.hits);
    assert(hits.every(n=>n===0),JSON.stringify(patch));
  }

  // Grades partition the adaptive list. The microsecond range ignores millisecond buckets.
  const grade=(ms,grade,clock,windowUs)=>({...event(ms),grade,clock,windowUs,confirmed:grade==='strong',balanced:grade!=='medium'});
  const {timing}=stage({mbp:[grade(t,'strong','source',60),grade(t+1000,'medium','receive',140),grade(t+2000,'weak','ms',1000)],native:[event(t),event(t+2000)]}).out;
  assert.deepEqual([timing.adaptive,timing.mediumPlus,timing.strong,timing.medium,timing.weak],[[3,2,2,0],[2,1,1,0],[1,1,1,0],[1,0,0,0],[1,1,1,0]]);
  assert.deepEqual([timing.source,timing.receive,timing.ms,timing.windowUs],[1,1,1,[60,140]]);
  assert.deepEqual(timing.filtered,[1,1,1,0]);
  assert.deepEqual(timing.balanced,[2,2,2,0]);
  // Without the NQ decoders their fields are absent instead of zero.
  const es=stage({symbol:'ESH7',mbp:[event(t)],native:[event(t)]}).out;
  for(const key of ['timing','legacy','segments','multims'])assert(!(key in es),key);
  assert.deepEqual(Object.keys(es.panel),['raw','native','local']);assert.equal(es.stats.sweep.hits[1],1);assert.equal(es.twoPrice.length,2);
}
function noSample(){
  // A finished but silent window is explicit zeros: no gaps, ratios or NaN (null in JSON).
  let {out}=stage();
  for(const kind of ['sweep','iceberg','stop']){assert.deepEqual(out.stats[kind].counts,[0,0,0]);assert.deepEqual(out.stats[kind].hits,[0,0,0])}
  assert.deepEqual([out.trades,out.completeTape],[0,true]);
  assert.deepEqual(out.twoPrice,Array(2).fill({signals:0,hits:0,exact:0}));
  assert.deepEqual(out.segments.map(s=>[s.reference,s.fresh]),Array(2).fill([0,[0,0,0]]));
  assert.deepEqual(out.timing.adaptive,[0,0,0,0]);assert(!('windowUs' in out.timing));
  assert.doesNotMatch(JSON.stringify([out.stats,out.timing,out.segments,out.twoPrice,out.span2]),/null/);
  // Candidates without references keep the flags that say whether a reference could exist at all.
  for(const seen of [false,true]){
    ({out}=stage({mbp:[event(to)],hasRaw:seen,hasLabels:seen}));
    assert.deepEqual([out.hasRaw,out.hasLabels],[seen,seen]);assert.deepEqual(out.stats.sweep,{counts:[1,0,0],hits:[0,0,0],exact:[0,0,0]});
  }
  // The table then shows a dash, never 0%, and no ATAS rows at all before the first label.
  const s=session();
  for(let i=1;i<=150;i++)assert.equal(s.step(1000,i%5?undefined:'sweep'),'');
  out=s.read(10);
  assert.equal(out.hasLabels,false);assert.deepEqual(out.stats.sweep.counts,[2,0,0]);
  assert.deepEqual(out.panel.raw[0].slice(2),['0','0','—','—']);assert(+out.panel.raw[0][1]>0);
  assert.deepEqual([out.panel.native,out.panel.local,out.panel.grades],[[],[],[]]);
}
function tape(){
  // The page keeps 60,000 prints. If they start after the window, every tape diagnostic is withheld.
  const prints=start=>Array.from({length:60000},(_,i)=>({ms:start+Math.floor(i/10),price:400,side:'B',qty:1}));
  const run={mbp:[event(to)],local:[event(to)],native:[event(to)]};
  let {out}=stage({...run,trades:prints(from+1)});
  assert.equal(out.completeTape,false);assert.equal(out.trades,60000);
  for(const key of ['twoPrice','segments','multims'])assert(!(key in out),key);
  assert.deepEqual(out.stats.sweep.hits,[1,1,1]);assert('panel' in out);
  // The first retained millisecond may already have lost its first print.
  const boundary=prints(from);boundary[0].seq=2;
  out=stage({...run,trades:boundary}).out;
  assert.equal(out.completeTape,false);
  assert(!('twoPrice' in out));
  boundary[0].seq=1;
  assert.equal(stage({...run,trades:boundary}).out.completeTape,true);
  ({out}=stage({...run,trades:prints(from-1)}));
  assert.equal(out.completeTape,true);assert.equal(out.trades,59990);assert('segments' in out);
}
function halves(){
  // A pair across the midpoint counts once overall and in neither half, so halves cannot be added up.
  const middle=(from+to)/2,mbp=[event(middle-1),event(from),event(to)],native=[event(middle),event(from),event(to)];
  const {out}=stage({mbp,native,trades:[]});
  assert.deepEqual(out.stats.sweep.hits,[0,3,0]);
  assert.deepEqual(out.segments.map(s=>[s.reference,...s.fresh]),[[1,2,1,1],[2,1,1,1]]);
  // An unseen resting size is unknown. It is neither consumed nor short.
  const depth=(firstQty,restingBefore,qty=2)=>({...event(from,qty),firstQty,restingBefore});
  const s=stage({mbp:[depth(1,undefined),depth(1,5),depth(5,5),depth(6,5),depth(1,5,3)]}).out.segments[0];
  assert.deepEqual(['fresh','prior','consumed','equal','supported','excludeShort'].map(key=>s[key][0]),[5,4,2,1,3,3]);
}

// The real detector and retention, one synthetic frame per second. "plan" is the independent answer key.
function session(cadence=1){
  const page=load(),{context,clock}=page,rows=Array.from({length:20},(_,i)=>[100009-i,i<10?'A':'B',1000]);
  const plan={mbp:[],local:[],native:[]},mbo={provider:'synthetic',active:0,prints:0,annotated:0};
  const lists={local:[],native:[]},seq={local:0,native:0};
  let frame=0,cursor=0;
  const note=(name,group,end,qty)=>{
    plan[name].push({group,end,qty});
    if(name==='mbp')return;
    lists[name].unshift({id:++seq[name],kind:'sweep',side:'B',ms:end,end,lo:100000,hi:100001,qty});
    lists[name].length=Math.min(lists[name].length,64); // same bound as the gateway
  };
  return {...page,plan,note,
    // Returns the reason when a break discards the segment, as the page does.
    step(ms=1000,add,splitUs){
      clock.now+=ms;frame++;
      const end=clock.now-5,ticks=[],print=(price,qty)=>ticks.push([++cursor,end,price,qty,'B']);
      if(add==='sweep'){print(100000,1);print(100001,2);note('mbp',end,end,3)}
      else if(typeof add==='function')add(end);
      else if(frame%cadence===0)print(100000,1);
      mbo.active+=ticks.length;mbo.prints+=ticks.length;
      mbo.audit={at:clock.now,raw:lists.local,rawSeq:seq.local,native:lists.native,nativeSeq:seq.native};
      const clocks=splitUs==null?undefined:ticks.map((_,i)=>[end*1000+7+i*splitUs,end*1000+100+i*5]);
      const feed=context.rit.feed={symbol:'NQH7',epoch:1,seen:clock.now/1000,rows,ticks,cursor,gaps:0,clocks,mbo:{...mbo}};
      for(const [id,ms,price,qty,side] of ticks)context.r.trades.push({seq:id,ms,price,qty,side});
      context.ritAudit??=new page.AtasAudit(feed.symbol);
      const issue=context.ritAudit.ingest(feed,mbo.audit);
      if(issue)context.ritAudit=undefined;else context.ritAudit.render();
      return issue;
    },
    // Events of one group are 30 seconds from the next, so the pairing is known without the matcher.
    expect(out){
      const [a,b]=[out.start,out.stop].map(Date.parse),lists=['mbp','local','native'].map(k=>plan[k].filter(e=>e.end>=a&&e.end<=b));
      const pairs=(x,y,exact)=>x.filter(e=>y.some(f=>f.group===e.group&&Math.abs(f.end-e.end)<=250&&(!exact||f.qty===e.qty))).length;
      const score=exact=>[[0,1],[0,2],[1,2]].map(([i,j])=>pairs(lists[i],lists[j],exact));
      return {counts:lists.map(x=>x.length),hits:score(false),exact:score(true)};
    }
  };
}
// Complete, MBO only, ATAS 251 ms late, then ATAS with another size and no MBO.
function mixed(s,i,ms=1000){
  if(i%30)return s.step(ms);
  const type=i/30%4,issue=s.step(ms,'sweep'),end=s.plan.mbp.at(-1).end;
  if(type!==3)s.note('local',end,end,3);
  if(type!==1)s.note('native',end,end+(type===2?251:200),type===3?5:3);
  return issue;
}
function rolling(){
  const s=session();let finished=0,first,last,previous=0;
  const start=NOW+1000;
  for(let i=1;i<=1500;i++){
    assert.equal(mixed(s,i),'');
    const out=s.read(900);
    assert(out.elapsed>=previous&&out.elapsed<=900000,'progress at '+i);previous=out.elapsed;
    if(!out.stats){assert(s.clock.now-start<=126000);continue}
    assert(Date.parse(out.start)>=start+120000);
    // Counts stay right on every poll, while old events leave and the table prunes its own history.
    assert.deepEqual(out.stats.sweep,s.expect(out),'poll '+i);
    assert.equal('panel' in out,out.elapsed===900000);
    if(!out.panel)continue;
    if(!finished++){first=out;assert.equal(s.clock.now-start,1026000)}
    last=out;
    assert.equal(out.twoPrice[0].signals,out.stats.sweep.counts[0]);
    // The table is scored separately by the page and has to agree over the same 15 minutes.
    const {counts:[p,r,t],hits,exact}=out.stats.sweep,row=(name,n,label)=>{
      const cells=out.panel[name].find(c=>c[0]===label);assert.deepEqual(cells.slice(1,4),n.map(String),name+' '+label);
    };
    row('raw',[p,r,hits[0]],'掃單');row('native',[p,t,hits[1]],'掃單');row('local',[r,t,hits[2]],'掃單');
    row('raw',[p,r,exact[0]],'價量');row('native',[p,t,exact[1]],'價量');
  }
  // Frame 1 is second 0, so frame 1,027 is the first full window. It then slides with every frame.
  assert.equal(finished,1500-1026);assert.equal(Date.parse(last.start)-Date.parse(first.start),(finished-1)*1000);
  // The three sources disagree by design. Otherwise swapped columns would pass.
  assert.equal(new Set(last.stats.sweep.counts).size,3);assert.equal(new Set(last.stats.sweep.hits).size,3);assert(last.stats.sweep.exact[1]<last.stats.sweep.hits[1]);
  // A short goal reads a short window from the same history. The table still shows 15 minutes.
  const brief=s.read(180);
  assert.equal(brief.elapsed,180000);assert.deepEqual(brief.stats.sweep,s.expect(brief));
  assert(+brief.panel.native[0][1]>brief.stats.sweep.counts[0]);
  // No candidate or reference of a kind: a dash, never 0% or 100%.
  assert.deepEqual(last.panel.native.find(c=>c[0]==='停損').slice(1),['0','0','0','—','—']);
}
// Same two prices and quantities throughout. Deliberately relabel the true
// events on a second run: the detector must never adapt to reference IDs.
function balanced(){
  for(const reverse of [false,true])for(const calibrated of [false,true]){
    const s=session();
    for(let i=0;i<130;i++){
      // Learn the source convention before the measured interval, or
      // deliberately start cold so the first four split pairs pass.
      if(calibrated&&i>=108&&i<113)assert.equal(s.step(1000,'sweep',0),'');
      else assert.equal(s.step(),'');
    }
    for(let i=0;i<10;i++){
      const split=i%2===1;
      assert.equal(s.step(1000,'sweep',split?20:0),'');
      if(split===reverse){
        const end=s.clock.now-5;
        for(const key of ['local','native'])s.note(key,end,end,3);
      }
    }
    for(let i=0;i<7;i++)assert.equal(s.step(),'');
    const out=s.read(20);
    assert.deepEqual(out.timing.adaptive,[10,5,5,5]);
    const n=calibrated?5:9,hits=reverse?n-5:5;
    assert.deepEqual(out.timing.balanced,[n,hits,hits,hits]);
    assert.equal(out.timing.source,10);
    assert.deepEqual(out.panel.native.find(row=>row[0]==='降噪掃單').slice(1,4),[String(n),'5',String(hits)]);
  }
}
function interruption(){
  const s=session();let i=0;
  while(++i<=400)assert.equal(mixed(s,i),'');
  assert.equal(s.read(180).elapsed,180000);
  // 1.5 seconds between frames is still continuous. One more millisecond starts over.
  assert.equal(mixed(s,++i,1500),'');assert.equal(s.read(180).elapsed,180000);
  assert.match(mixed(s,++i,1501),/缺口/);
  assert.deepEqual(Object.keys(s.read(180)),['status','mode']);
  const resumed=s.clock.now+1000;let completed=false;
  for(const end=i+320;i<end;){
    assert.equal(mixed(s,++i),'');
    const out=s.read(180),age=s.clock.now-resumed;
    // Nothing is carried over: full warm-up, full window, and no event from before the break.
    assert.equal(out.elapsed,Math.max(0,Math.min(180000,age-126000)));
    assert.equal('stats' in out,age>126000);assert.equal('panel' in out,age>=306000);
    if(!out.stats)continue;
    assert(Date.parse(out.start)>=resumed+120000);assert.deepEqual(out.stats.sweep,s.expect(out));
    completed ||= 'panel' in out;
  }
  assert(completed);
}
function quiet(){
  // Few prints: the baseline takes longer than 120 seconds and delays the window.
  const s=session(2);let out,waited=0;
  for(let i=1;i<=260;i++){
    assert.equal(s.step(),'');out=s.read(10);
    if(out.baselineMs===null){assert.equal(out.elapsed,0);assert.equal(out.warm,null);assert(!('stats' in out))}
    if(out.panel)break;
    // While unfinished, the start is one second after the baseline. Later it slides.
    if(out.stats){waited++;assert.equal(Date.parse(out.start),NOW+1000+out.baselineMs+1000)}
  }
  assert(out.baselineMs>120000,'baseline '+out.baselineMs);assert.equal(out.elapsed,10000);assert(waited>=9);
  assert.deepEqual(out.stats.sweep,{counts:[0,0,0],hits:[0,0,0],exact:[0,0,0]});
}
function capacity(){
  // 1,024 events per source. One a second fits 15 minutes. Two a second must restart, never score a cut list.
  for(const rate of [1,2]){
    const s=session();let issue='',out;
    for(let i=1;i<=1030&&!issue;i++){
      issue=s.step();const end=s.clock.now-5;
      for(let k=0;k<rate;k++)s.note('native',end-k,end-k,3);
      if(!issue&&i>1000)out=s.read(900);
    }
    if(rate===1){assert.equal(issue,'');assert.equal(out.elapsed,900000);assert.equal(out.stats.sweep.counts[2],900)}
    else{assert.match(issue,/事件過多/);assert.equal(out,undefined);assert(!('stats' in s.read(900)))}
  }
}
for(const test of [scoring,freshness,warmup,window,threeWay,noSample,tape,halves,rolling,balanced,interruption,quiet,capacity])test();
console.log('PASS: readiness, fixed scoring window, exact matching and ID-free two-price diagnostic; '+
  'warm-up, 900 s rolling window, three-way pairing, empty samples, cut tape, breaks and event limits');
