const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {stripTypeScriptTypes}=require('node:module');

// Reads the TypeScript source, so this runs before replay/compile.mjs has written the classic script.
function load(file=path.join(__dirname,'src/live-scenarios.ts')){
  const code=stripTypeScriptTypes(fs.readFileSync(file,'utf8'));
  const module={exports:{}};
  vm.runInNewContext(code,{module});
  return module.exports;
}
// Read the internal background helper in an isolated test realm, not the public API.
{
  const code=stripTypeScriptTypes(fs.readFileSync(path.join(__dirname,'src/live-scenarios.ts'),'utf8'));
  const bg=vm.runInNewContext(code+';liveBackground(1)');
  const at=s=>bg.read(s*1000);
  for(let s=0;s<904;s++)bg.add(s*1000,1000+s,1,1);
  const x=at(903);
  assert.deepEqual(Array.from(x.trends,t=>[t.span,t.dir]),[[60,1],[300,1],[900,1]]);
  assert.equal(x.levels[0].price,1600,'POC is limited to the latest five completed minutes before the impulse');
  bg.add(903000,5000,1e6,-1);
  assert.deepEqual(at(903),x,'current impulse cannot rewrite its own reference');
  bg.reset();
  for(let s=0;s<63;s++)bg.add(s*1000,500-s,1,1);
  assert.equal(at(62).trends.length,0,'no partial minute');
  assert.equal(at(63).trends[0].dir,0,'an opposing Delta does not confirm price trend');
  for(let i=0;i<257;i++)bg.add(63000,900+i,1,1);
  assert.equal(at(67).levels.length,0,'a truncated profile is unavailable');
  bg.reset();assert.equal(at(903).trends.length,0);
}
const LiveScenarios=load();
const STEP=250,C=20000,T0=1.8e12,SIZE=40;
const plain=x=>JSON.parse(JSON.stringify(x));
// BASELINE=<live-scenarios.ts from before the scenario gates> feeds that version the same input in every case below.
// Raw candidates, the common gate and the price baseline must not differ.
const Baseline=process.env.BASELINE?load(path.resolve(process.env.BASELINE)):null,OWN_GATE=['breakout','vacuum'];
let compared=0;
function create(market){
  const now=LiveScenarios.create(market);
  if(!Baseline)return now;
  const old=Baseline.create(market),both={...now};
  for(const f of ['trade','hint','reset'])both[f]=(...a)=>{old[f](...a);now[f](...a)};
  both.depth=(...a)=>{
    old.depth(...a);now.depth(...a);
    const was=plain(old.events()),is=plain(now.events());
    // The former vacuum caption described the old prices, not the new best quote.
    const raw=({decision,...s})=>s;
    assert.deepEqual(is.map(raw),was.map(raw).map(s=>s.kind!=='vacuum'?s:
      {...s,evidence:s.evidence.map(line=>line.replace('跳，深度尚未回補','跳，原價位掛量仍低'))}),'raw candidates');
    is.forEach(({kind,decision:b},i)=>{
      const a=was[i].decision;
      assert.equal(b?.previousKeep,a?.keep,'previousKeep');
      if(a&&!OWN_GATE.includes(kind))assert.deepEqual(b,{...a,previousKeep:a.keep});
    });
    for(const d of [1,-1]){const a=plain(old.screen(d));assert.deepEqual(plain(now.screen(d)),{...a,previousKeep:a.keep},'price baseline')}
    compared++;
  };
  return both;
}

// A synthetic market around price 0. side=-1 mirrors prices and sides, so each case also runs upside down.
// BTC runs send the same flow in hundredths, because its quantities are fractional.
// Sizes resting on a price stay there until traded or pulled. Buys lift asks and sells hit bids.
class Market {
  constructor(side=1,{levels=[],depth=20,market='cme'}={}){
    Object.assign(this,{side,depthRows:depth,ts:T0,best:0,ask:new Map(),bid:new Map(),engine:create(market),unit:market==='btc'?.01:1,seen:[],last:0});
    this.levels=levels.map(([p,name])=>({price:C+p*side,name}));
  }
  rest(book,p){return book.get(p)??SIZE}
  // best is the lowest ask. The bid sits one tick below.
  buy(p,qty,{hidden=false}={}){
    this.print(p,qty,1);
    if(!hidden)this.ask.set(p,Math.max(0,this.rest(this.ask,p)-qty));
  }
  sell(p,qty,{hidden=false}={}){
    this.print(p,qty,-1);
    if(!hidden)this.bid.set(p,Math.max(0,this.rest(this.bid,p)-qty));
  }
  print(p,qty,dir){this.last=p;this.engine.trade(this.ts,C+p*this.side,qty*this.unit,dir*this.side)}
  hint(kind,p,dir){this.engine.hint(this.ts,kind,C+p*this.side,dir*this.side)}
  // Moves the quote. Prices the quote leaves behind get fresh size when it comes back.
  quote(ask){
    for(const p of [...this.ask.keys()])if(p<ask)this.ask.delete(p);
    for(const p of [...this.bid.keys()])if(p>=ask)this.bid.delete(p);
    this.best=ask;
  }
  book(){
    const walk=(book,p,step)=>{
      const rows=[];
      for(let i=0;rows.length<this.depthRows&&i<60;i++,p+=step)if(this.rest(book,p)>0)rows.push([C+p*this.side,this.rest(book,p)*this.unit]);
      return rows;
    };
    const asks=walk(this.ask,this.best,1),bids=walk(this.bid,this.best-1,-1);
    return this.side>0?[bids,asks]:[asks,bids];
  }
  tick(){
    this.ts+=STEP;
    this.engine.depth(this.ts,...this.book(),this.levels);
    for(const s of plain(this.engine.events())){
      assert(s.ts<=this.ts,'no future timestamp');
      if(!this.seen.some(x=>x.id===s.id&&x.phase===s.phase)){
        assert.equal(s.ts,this.ts,'a state is stamped when it becomes known');
        if(s.phase==='confirmed'){
          assert.equal(typeof s.decision?.keep,'boolean','every raw candidate gets a decision');
          assert(s.decision.reason.length>0);
          // These kinds share the time windows of the public gate, so it gives the common verdict at the same instant.
          if(['breakout','vacuum','continuation'].includes(s.kind))
            assert.equal(s.decision.previousKeep,this.engine.screen(s.dir).keep,'common gate at confirmation');
          if(!OWN_GATE.includes(s.kind))assert.equal(s.decision.keep,s.decision.previousKeep);
          if(process.env.VERBOSE&&this.side===1&&this.unit===1)
            console.log(s.kind,s.decision.previousKeep,'->',s.decision.keep,s.decision.reason,s.decision.facts.join(' | '));
        }
        this.seen.push(s);
      }
    }
  }
  // Balanced trade between -lo and hi. Every level of the range is visited, and rate is contracts per second.
  quiet(ms=14000,rate=8,path=[0,1,2,3,4,3,2,1,0,-1,-2,-3,-4,-3,-2,-1]){
    for(let i=0;i<ms/STEP;i++){
      const p=path[i%path.length];
      this.quote(p+1);
      this.print(p+1,rate/8,1);this.print(p,rate/8,-1);
      this.ask.clear();this.bid.clear();
      this.tick();
    }
  }
  idle(ms){for(let i=0;i<ms/STEP;i++)this.tick()}
  phases(kind){return this.seen.filter(s=>s.kind===kind).map(s=>s.phase)}
  got(kind,phase='confirmed'){return this.seen.find(s=>s.kind===kind&&s.phase===phase)}
  kinds(phase='confirmed'){return [...new Set(this.seen.filter(s=>s.phase===phase).map(s=>s.kind))]}
}
const LEVEL=[[6,'前高']],failed=[];
function both(name,run,options){
  for(const market of ['cme','btc'])for(const side of [1,-1]){
    const m=new Market(side,{...options,market});
    try{run(m,(s,dir)=>{
      assert(s,'missing signal');
      assert.equal(s.dir,dir*side,'direction');
      assert(s.evidence.length>=3&&s.evidence.every(t=>/[\u4e00-\u9fff]/.test(t)),'evidence');
      assert(Number.isInteger(s.price)&&Number.isInteger(s.level));
    },side)}
    catch(e){
      failed.push(name+' '+market+(side>0?' up':' down'));
      console.error(failed.at(-1)+': '+String(e.stack).split('\n').filter(l=>/Error|\.cjs:/.test(l)).slice(0,3).join(' | '));
      console.error(m.seen.map(s=>[s.ts-T0,s.kind,s.dir,s.phase,s.price-C,s.level-C,s.evidence.join(' / ')].join(' ')).join('\n'));
    }
  }
}
// Walks the quote up to just under the level.
function approach(m,to=5){
  for(let p=1;p<=to;p++){m.buy(p,2);m.sell(p-1,1,{hidden:true});m.quote(p+1);m.tick()}
}
// Eats whole levels from a to b, then the quote follows.
function eat(m,a,b){for(let p=a;p<=b;p++){m.buy(p,m.rest(m.ask,p));m.ts+=10}m.quote(b+1);m.tick()}
// Buyers keep hitting one price and the seller refills it after each hit.
function absorb(m,p,n=8,qty=20){for(let i=0;i<n;i++){m.buy(p,qty,{hidden:true});m.tick()}}
function fall(m,from,to,qty=12){for(let p=from;p>=to;p--){m.quote(p+1);m.sell(p,qty,{hidden:true});m.tick()}}
function hold(m,p,n,{buy=0,sell=0}){
  for(let i=0;i<n;i++){m.quote(p+1);if(buy)m.buy(p+1,buy,{hidden:true});if(sell)m.sell(p,sell,{hidden:true});m.tick()}
}

// 1 Breakout.
function breakout(m){
  m.quiet();approach(m);eat(m,6,8);eat(m,9,9);
  for(let i=0;i<14;i++){m.buy(10,6,{hidden:i%2===0});m.sell(9,1,{hidden:true});m.tick()}
}
both('breakout',(m,check)=>{
  breakout(m);
  check(m.got('breakout','forming'),1);check(m.got('breakout'),1);
  assert(m.got('breakout').decision.keep);
  assert.deepEqual(m.kinds(),['breakout']);
  assert.equal(m.got('breakout').level,C+6*m.side);
  assert(m.got('breakout').ts-m.got('breakout','forming').ts>=2000,'needs time outside');
  assert.equal(m.engine.events().filter(s=>s.kind==='breakout').length,1,'one record per id');
  // Confirmation is withdrawn when the level is lost again.
  fall(m,8,4);
  assert.deepEqual(m.phases('breakout'),['forming','confirmed','invalidated']);
  assert.match(m.got('breakout','invalidated').evidence.at(-1),/收回/);
},{levels:LEVEL});
both('a retest resets the time outside the level',(m,check)=>{
  m.quiet();approach(m);eat(m,6,8);eat(m,9,9);
  hold(m,9,6,{buy:1,sell:1});
  m.sell(6,1);m.tick();
  const again=m.ts;
  hold(m,9,10,{buy:6,sell:1});
  assert(!m.got('breakout'),'cannot add time from before the retest');
  hold(m,9,4,{buy:6,sell:1});
  check(m.got('breakout'),1);
  assert(m.got('breakout').ts-again>=3000);
},{levels:LEVEL});
both('breakout from the recent extreme',(m,check)=>{
  m.quiet();m.quote(4);eat(m,4,5);eat(m,6,8);eat(m,9,9);
  for(let i=0;i<14;i++){m.buy(10,6,{hidden:true});m.tick()}
  check(m.got('breakout'),1);
  assert.equal(m.got('breakout').level,C+5*m.side);
  assert.match(m.got('breakout').evidence[0],/近 60 秒/);
});
both('breakout without lasting Delta',m=>{
  m.quiet();approach(m);eat(m,6,8);eat(m,9,9);
  for(let i=0;i<48;i++){m.buy(10,2,{hidden:true});m.sell(9,12,{hidden:true});m.tick()}
  assert.deepEqual(m.phases('breakout'),['forming','invalidated']);
  assert.match(m.got('breakout','invalidated').evidence.at(-1),/逾時/);
},{levels:LEVEL});
both('thin drift through the level',m=>{
  m.quiet();approach(m);
  for(let p=6;p<=10;p++){m.buy(p,2);m.quote(p+1);m.tick()}
  m.idle(5000);
  assert.deepEqual(m.phases('breakout'),[]);
},{levels:LEVEL});

both('a level that is mostly cancelled is not consumed',m=>{
  // 30 contracts print through 6 to 8, but three quarters of the resting size is pulled.
  m.quiet();approach(m);
  for(const p of [6,7,8]){m.buy(p,10);m.quote(p+1);m.tick()}
  for(let i=0;i<16;i++){m.buy(9,3,{hidden:true});m.tick()}
  assert.deepEqual(m.phases('breakout'),[]);
},{levels:LEVEL});

// Keep the baseline identical and change just the liquidity ahead of the push.
both('a standing wall blocks the old breakout, a flash does not',(m,check,side)=>{
  function run(frames){
    const z=new Market(side,{levels:LEVEL,market:m.unit===1?'cme':'btc'});
    z.quiet();approach(z);eat(z,6,8);eat(z,9,9);
    for(let i=0;i<14&&!z.got('breakout');i++){
      if(i>=10-frames)z.ask.set(12,800);
      z.buy(10,6,{hidden:true});z.sell(9,1,{hidden:true});z.tick();
    }
    check(z.got('breakout'),1);
    return z;
  }
  const clean=run(0),wall=run(14),a=clean.got('breakout'),b=wall.got('breakout');
  assert.equal(a.ts,b.ts);assert.equal(a.price,b.price);assert.equal(a.id,b.id);
  assert(a.decision.keep);assert(!b.decision.keep);assert.match(b.decision.reason,/大額掛單/);
  assert(run(1).got('breakout').decision.keep,'a single pulse is insufficient');
  wall.ask.clear();fall(wall,8,4);
  assert.deepEqual(wall.got('breakout','invalidated').decision,b.decision,'later price cannot reclassify');
  assert.equal(clean.engine.screen(-side).keep,false);
  clean.engine.reset();assert.equal(clean.engine.screen(side).keep,false);
},{levels:LEVEL});

both('a strong contrary trend vetoes the same local breakout',(m,check,side)=>{
  for(let i=0;i<78;i++){
    m.quote(80-i);m.sell(79-i,12,{hidden:true});m.tick();m.idle(750);
  }
  breakout(m);
  const s=m.got('breakout');check(s,1);
  assert(!s.decision.keep);assert.match(s.decision.reason,/累計 Delta/);
  assert(s.decision.facts.some(t=>t.includes('1 分')&&!t.includes('5 分')));
  m.engine.reset();m.seen=[];breakout(m);
  assert(m.got('breakout').decision.keep,'a reset must forget the earlier trend');
},{levels:LEVEL});

// The common gate against the scenario gate on one candidate: [previousKeep, keep] and the reason given.
function verdict(m,kind,previous,keep,reason){
  const s=m.got(kind);assert(s,'missing '+kind);
  const text=s.decision.reason+' | '+s.decision.facts.join(' | ');
  assert.deepEqual([s.decision.previousKeep,s.decision.keep],[previous,keep],text);
  assert.match(s.decision.reason,reason,text);
  assert.equal(s.decision.facts.some(t=>t.startsWith('前版共同篩選')),previous!==keep,'a changed verdict is explained');
  return s;
}
// Breaks out to top and trades both ways there while bids or a wall build up, visits path, then buying resumes at end.
function stand(m,{top=9,path=[],end=top,bids=80,wall=0}={}){
  m.quiet();approach(m);eat(m,6,8);eat(m,9,top);
  hold(m,top,9,{buy:1,sell:1});
  if(bids)for(let p=end;p>end-8;p--)m.bid.set(p,bids);
  if(wall)m.ask.set(end+5,wall);
  hold(m,top,8,{buy:1,sell:1});
  for(const [p,n] of path)hold(m,p,n,{buy:1,sell:1});
  hold(m,end,8,{buy:9,sell:1});
}
const oldReason=(m,kind,text)=>assert(m.got(kind).decision.facts.some(t=>t.startsWith('前版共同篩選')&&t.includes(text)),'names the old reason');
both('a supported stand outside the level needs no fresh advance',(m,check)=>{
  stand(m);check(verdict(m,'breakout',false,true,/站穩關鍵位外側/),1);oldReason(m,'breakout','中間價未跟進');
},{levels:LEVEL});
both('a stand without bids behind it is still skipped',m=>{
  stand(m,{bids:0});verdict(m,'breakout',false,false,/同側掛單也未支撐/);
},{levels:LEVEL});
both('a small dip after a long advance is not a failed breakout',m=>{
  stand(m,{top:14,path:[[18,2]],end:16});
  verdict(m,'breakout',false,true,/站穩關鍵位外側/);oldReason(m,'breakout','明顯回撤');
},{levels:LEVEL});
both('a breakout that gave back half is skipped',m=>{
  stand(m,{top:19,end:11});verdict(m,'breakout',false,false,/突破後的推進已明顯回吐/);
},{levels:LEVEL});
both('a stand under a standing wall is still skipped',m=>{
  // The wall is four ticks past the best ask. Without a fresh advance the common gate looks only three ahead.
  stand(m,{top:16,wall:1500});verdict(m,'breakout',false,false,/大額掛單/);
},{levels:LEVEL});

// 2 False break.
function pierce(m){
  m.quiet();approach(m);
  for(const p of [6,7]){m.buy(p,20);m.quote(p+1);m.tick();m.tick()}
  absorb(m,8);
}
both('false break',(m,check)=>{
  pierce(m);fall(m,7,3);hold(m,2,6,{sell:6});
  check(m.got('falseBreak','forming'),-1);check(m.got('falseBreak'),-1);
  assert(m.got('falseBreak').decision.keep);
  assert.deepEqual(m.kinds(),['falseBreak']);
  assert.equal(m.got('falseBreak').level,C+6*m.side);
  // A new extreme cancels it.
  for(let p=3;p<=9;p++){m.quote(p);m.buy(p,2);m.tick()}
  assert.deepEqual(m.phases('falseBreak'),['forming','confirmed','invalidated']);
},{levels:LEVEL});
both('pierce without absorption',m=>{
  m.quiet();approach(m);
  for(const p of [6,7,8]){m.buy(p,3);m.quote(p+1);m.tick()}
  fall(m,7,3);hold(m,2,6,{sell:6});
  assert.deepEqual(m.phases('falseBreak').concat(m.phases('stopReversal')),[]);
},{levels:LEVEL});
both('reclaim without opposing flow',m=>{
  pierce(m);
  for(let p=7;p>=3;p--){m.quote(p+1);m.sell(p,1,{hidden:true});m.buy(p+1,1,{hidden:true});m.tick()}
  hold(m,2,40,{buy:1,sell:1});
  assert.deepEqual(m.phases('falseBreak'),['forming','invalidated']);
},{levels:LEVEL});

// 3 Defense.
both('defense',(m,check)=>{
  m.quiet();approach(m);absorb(m,6);
  check(m.got('defense','forming'),-1);assert(!m.got('defense'),'waits for the rejection');
  fall(m,4,1);
  check(m.got('defense'),-1);
  assert(m.got('defense').decision.keep);
  assert.deepEqual(m.kinds(),['defense']);
  // The same test of the same level is not reported twice.
  approach(m);absorb(m,6);fall(m,4,1);
  hold(m,1,16,{buy:1,sell:1});approach(m);absorb(m,6);fall(m,4,1);
  assert(m.ts-m.got('defense').ts<15000,'still inside the cooldown');
  assert.equal(new Set(m.seen.filter(s=>s.kind==='defense').map(s=>s.id)).size,1);
},{levels:LEVEL});
both('defense fails when the level breaks',m=>{
  m.quiet();approach(m);absorb(m,6);eat(m,6,8);
  assert.deepEqual(m.phases('defense'),['forming','invalidated']);
  assert.match(m.got('defense','invalidated').evidence.at(-1),/越過關鍵位/);
},{levels:LEVEL});
both('touch without refill',m=>{
  // 32 contracts trade and the displayed size falls by exactly that much.
  m.quiet();approach(m);
  for(let i=0;i<8;i++){m.buy(6,4);m.tick()}
  fall(m,4,1);
  assert.deepEqual(m.phases('defense'),[]);
},{levels:LEVEL});
both('refill counts before the shown size is used up',(m,check)=>{
  // 40 contracts trade against 40 shown, and 40 are still shown.
  m.quiet();approach(m);absorb(m,6,8,5);fall(m,4,1);
  check(m.got('defense'),-1);
},{levels:LEVEL});
both('a late book update is not refill',m=>{
  m.quiet();approach(m);
  for(let i=0;i<2;i++){m.print(6,18,1);m.tick();m.ask.set(6,m.rest(m.ask,6)-18)}
  m.tick();m.tick();fall(m,4,1);
  assert.deepEqual(m.phases('defense'),[]);
},{levels:LEVEL});
both('an iceberg hint stands in for visible refill',(m,check)=>{
  m.quiet();approach(m);m.hint('iceberg',6,-1);
  for(let i=0;i<8;i++){m.buy(6,4);m.tick()}
  fall(m,4,1);
  check(m.got('defense'),-1);assert(m.got('defense').evidence.some(t=>t.includes('冰山')));
},{levels:LEVEL});

// 4 Continuation. Bids step up with price while part of each ask is cancelled rather than traded.
function trend(m,{pull=true,add=true,n=40}={}){
  for(let i=0;i<n;i++){
    const p=m.best;
    m.buy(p,8);m.sell(p-1,1);
    if(!add)for(let k=1;k<=8;k++)m.bid.set(p-k,Math.max(1,m.rest(m.bid,p-k)-6));
    if(i%3===2){
      if(pull)for(let k=1;k<4;k++)m.ask.set(p+k,Math.max(8,m.rest(m.ask,p+k)-14));
      else for(let k=1;k<4;k++)m.ask.set(p+k,m.rest(m.ask,p+k)+30);
      m.buy(p,Math.max(1,m.rest(m.ask,p)));m.quote(p+1);
    }
    m.tick();
  }
}
both('continuation',(m,check)=>{
  m.quiet();trend(m,{n:120});
  check(m.got('continuation','forming'),1);check(m.got('continuation'),1);
  assert(m.got('continuation').decision.keep);
  assert.equal(new Set(m.seen.filter(s=>s.kind==='continuation').map(s=>s.id)).size,1,'one per trend leg');
  assert(!m.seen.some(s=>s.dir===-m.side&&s.phase==='confirmed'),'no opposite claim');
});
both('continuation needs the other side to pull',m=>{
  m.quiet();trend(m,{pull:false,n:120});
  assert.deepEqual(m.phases('continuation'),[]);
});
both('continuation needs bids to follow',m=>{
  m.quiet();trend(m,{add:false,n:120});
  assert.deepEqual(m.phases('continuation'),[]);
});
both('continuation fails on a deep pullback',m=>{
  m.quiet();
  while(!m.got('continuation','forming')&&m.ts<T0+60000)trend(m,{n:3});
  const top=m.best;
  fall(m,top-2,top-9,2);
  assert.deepEqual(m.phases('continuation'),['forming','invalidated']);
});

// 5 Reversal. Two legs up, where the second makes a higher high on less buying and lower cumulative Delta.
function legs(m,{second=3,sells=5}={}){
  m.quiet();
  for(let i=0;i<14;i++){m.quote(i-2);m.buy(i-2,15,{hidden:true});m.tick()}
  for(let i=0;i<14;i++){m.quote(i<7?11-i%4:8+i%4);m.sell(m.best-1,sells,{hidden:true});m.tick()}
  for(let i=0;i<6;i++){m.quote(10+Math.floor(i/1.5));m.buy(m.best,second,{hidden:true});m.tick()}
}
const FAR=[[60,'遠高'],[-60,'遠低']];
both('reversal',(m,check)=>{
  legs(m);fall(m,11,5,8);hold(m,5,4,{sell:8});
  check(m.got('reversal','forming'),-1);check(m.got('reversal'),-1);
  assert(m.got('reversal').decision.keep);
  assert.equal(m.got('reversal').level,C+13*m.side);
  for(let p=6;p<=15;p++){m.quote(p);m.buy(p,2,{hidden:true});m.tick()}
  assert.deepEqual(m.phases('reversal'),['forming','confirmed','invalidated']);
},{levels:FAR});
both('a strong second leg is no divergence',m=>{
  legs(m,{second:40});fall(m,11,5,8);hold(m,5,4,{sell:8});
  assert.deepEqual(m.phases('reversal'),[]);
},{levels:FAR});
both('divergence without opposing trades',m=>{
  legs(m);
  for(let p=11;p>=5;p--){m.quote(p+1);m.sell(p,1,{hidden:true});m.buy(p+1,1,{hidden:true});m.tick()}
  assert.deepEqual(m.phases('reversal'),[]);
},{levels:FAR});

// 6 Vacuum.
const gone=(m,from,n,left=4)=>{for(let k=0;k<n;k++)m.ask.set(from+k,left)};
both('vacuum',(m,check)=>{
  m.quiet();m.quote(1);m.idle(1000);
  gone(m,1,12);m.tick();m.tick();
  for(const p of [2,4,6]){m.buy(p-1,2);m.quote(p);m.tick()}
  check(m.got('vacuum','forming'),1);check(m.got('vacuum'),1);
  assert.deepEqual(m.kinds(),['vacuum']);
  assert(!m.got('vacuum').decision.keep,'a thin move alone is not enough');
});
both('vacuum with actual follow-through passes the common filter',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  gone(m,1,12);m.tick();m.tick();
  for(const p of [2,4,6]){m.buy(p-1,6);m.quote(p);m.tick()}
  verdict(m,'vacuum',true,true,/撤量未補回/);
});
both('a book that moved along with the quote is not a vacuum',m=>{
  // The quote steps up six ticks on light buying and finds the same size ahead as before.
  m.quiet();m.quote(1);m.idle(1000);
  m.buy(1,6);m.quote(7);m.tick();m.tick();
  m.buy(7,6,{hidden:true});m.tick();
  const s=verdict(m,'vacuum',true,false,/新報價前方掛量仍超過/);
  assert.match(s.evidence.join(' '),/原價位掛量仍低/);
});
both('buying before the pull is not follow-through',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  m.buy(1,20,{hidden:true});m.tick();
  gone(m,1,12);m.tick();m.tick();
  for(const p of [2,4]){m.buy(p-1,1);m.quote(p);m.tick()}
  verdict(m,'vacuum',true,false,/撤量後主動成交未跟進/);
});
both('selling before the pull does not hide the follow-through',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  m.sell(0,30,{hidden:true});m.tick();
  gone(m,1,12);m.tick();m.tick();
  for(const p of [2,4]){m.buy(p-1,6);m.quote(p);m.tick()}
  verdict(m,'vacuum',false,true,/撤量未補回/);oldReason(m,'vacuum','近期主動成交未支持方向');
});
both('a vacuum is measured from the pull, not from an earlier price',m=>{
  m.quiet();m.quote(4);m.idle(1000);m.quote(1);m.idle(1250);
  gone(m,1,12);m.tick();m.tick();
  for(const p of [2,4]){m.buy(p-1,6);m.quote(p);m.tick()}
  verdict(m,'vacuum',false,true,/撤量未補回/);oldReason(m,'vacuum','中間價未跟進');
});
// One order stays while its neighbours are pulled. Forty is the usual size, 250 stood out before the pull too.
for(const [qty,keep,reason] of [[SIZE,true,/撤量未補回/],[250,false,/大額掛單/]])both('order of '+qty+' left in a vacuum',m=>{
  m.quiet();m.quote(1);m.ask.set(5,qty);m.idle(1250);
  gone(m,1,24);m.ask.set(5,qty);m.tick();m.tick();
  for(let i=0;i<3;i++){m.buy(2,3,{hidden:true});m.quote(2);m.tick()}
  m.buy(3,4);m.quote(4);m.tick();
  verdict(m,'vacuum',false,keep,reason);
  if(keep)oldReason(m,'vacuum','大額掛單');
});
both('depth removed by trades is not a vacuum',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  eat(m,1,3);eat(m,4,6);eat(m,7,9);m.idle(1000);
  assert.deepEqual(m.phases('vacuum'),[]);
});
both('half traded and half pulled is not a vacuum',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  for(let p=1;p<=10;p++){m.buy(p,18);m.ask.set(p,4)}
  m.last=1;m.tick();m.tick();
  for(const p of [3,5,7]){m.buy(p-1,2);m.quote(p);m.tick()}
  assert.deepEqual(m.phases('vacuum'),[]);
});
both('a late print explains the drop',m=>{
  // The book loses five levels one snapshot before their trades arrive.
  m.quiet();m.quote(1);m.idle(1000);
  m.quote(7);m.tick();
  for(let p=1;p<=6;p++)m.print(p,SIZE,1);
  m.tick();m.idle(1000);
  assert.deepEqual(m.phases('vacuum'),[]);
});
both('vacuum is withdrawn when depth returns',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  gone(m,1,12);m.tick();m.tick();
  m.buy(1,2);m.quote(2);m.tick();
  m.ask.clear();m.tick();m.idle(3000);
  assert.deepEqual(m.phases('vacuum'),['forming','invalidated']);
  assert.match(m.got('vacuum','invalidated').evidence.at(-1),/回補/);
});
both('thin depth without a price move says nothing',m=>{
  m.quiet();m.quote(1);m.idle(1000);gone(m,1,12);m.idle(5000);
  assert.deepEqual(m.seen,[]);
});
both('a shifted or shorter window is not a pull',m=>{
  m.quiet();m.quote(1);m.idle(1000);
  m.depthRows=5;m.idle(1500);m.depthRows=20;m.idle(1500);
  // The quote drops, so far asks leave the 20 visible rows while nothing is cancelled.
  for(const q of [-3,-8,-13]){m.sell(q,1,{hidden:true});m.quote(q);m.tick()}
  assert(!m.seen.some(s=>s.kind==='vacuum'&&s.dir===m.side));
});

// 7 Stop run and reversal.
function stopRun(m,{absorbed=true}={}){
  m.quiet();approach(m);
  eat(m,6,10);
  if(absorbed)absorb(m,11);else{m.buy(11,2);m.tick();m.tick()}
  for(let p=9;p>=3;p-=2){m.quote(p+1);m.sell(p,16,{hidden:true});m.tick()}
  hold(m,2,6,{sell:10});
}
both('stop run and reversal',(m,check)=>{
  stopRun(m);
  check(m.got('stopReversal','forming'),-1);check(m.got('stopReversal'),-1);
  assert(m.got('stopReversal').decision.keep);
  assert.deepEqual(m.kinds(),['stopReversal'],'not also a false break');
  assert(m.got('stopReversal').evidence.some(t=>t.includes('疑似停損連鎖')),'labelled as inferred');
  assert(!m.seen.some(s=>s.kind==='breakout'&&s.phase==='confirmed'));
},{levels:LEVEL});
both('sweep without absorption',m=>{
  stopRun(m,{absorbed:false});
  assert.deepEqual(m.phases('stopReversal').concat(m.phases('falseBreak')),[]);
},{levels:LEVEL});
both('a stop hint upgrades a slow pierce',(m,check)=>{
  m.quiet();approach(m);m.hint('stop',7,1);
  for(const p of [6,7]){m.buy(p,20);m.quote(p+1);m.tick();m.tick()}
  absorb(m,8);fall(m,7,3);hold(m,2,6,{sell:6});
  check(m.got('stopReversal'),-1);assert.deepEqual(m.phases('falseBreak'),[]);
},{levels:LEVEL});

// Shared rules.
both('quiet trade stays silent',m=>{m.quiet(120000);assert.deepEqual(m.seen,[])});
both('warm-up',m=>{m.quiet(4000);approach(m);absorb(m,6);assert.deepEqual(m.seen,[])},{levels:LEVEL});
both('depth gap',m=>{
  m.quiet();approach(m);absorb(m,6);
  assert.deepEqual(m.phases('defense'),['forming']);
  m.ts+=4000;m.tick();
  assert.match(m.got('defense','invalidated').evidence.at(-1),/中斷/);
  // The rejection that follows cannot borrow evidence from before the gap.
  fall(m,4,1);
  assert.deepEqual(m.phases('defense'),['forming','invalidated']);
},{levels:LEVEL});
both('a gap noticed by a trade',m=>{
  m.quiet();approach(m);absorb(m,6);
  m.ts+=4000;m.sell(5,1);
  const [s]=plain(m.engine.events());
  assert.deepEqual([s.phase,s.ts],['invalidated',m.ts]);
},{levels:LEVEL});
{
  // An unusable book does not count as depth, so it cannot hide an outage.
  const m=new Market(1,{levels:LEVEL});
  m.quiet();approach(m);absorb(m,6);
  for(let i=0;i<12;i++){m.ts+=STEP;m.engine.depth(m.ts,[],[[C+6,5]],[]);m.engine.depth(m.ts,[[C+7,5]],[[C+6,5]],[])}
  m.tick();
  assert.deepEqual(m.phases('defense'),['forming','invalidated']);
}
{
  const m=new Market(1,{levels:LEVEL});
  breakout(m);
  const before=plain(m.engine.events());
  const copy=m.engine.events();copy[0].evidence.push('x');copy[0].phase='forming';
  assert.deepEqual(plain(m.engine.events()),before,'callers cannot edit the log');
  m.engine.trade(m.ts-1000,C-50,500,-1);m.engine.trade(m.ts,C+9,0,1);m.engine.trade(m.ts,NaN,5,1);
  m.engine.depth(m.ts-1000,...m.book(),[]);
  assert.deepEqual(plain(m.engine.events()),before,'late and malformed input is ignored');
  m.engine.reset();assert.deepEqual(plain(m.engine.events()),[]);
  // The same input after a reset gives the same records, ids included.
  const again=new Market(1,{levels:LEVEL});again.engine=m.engine;breakout(again);
  assert.deepEqual(plain(again.engine.events()),before);
  // Seeking back drops records that would now lie in the future.
  again.engine.trade(T0,C,1,1);assert.deepEqual(plain(again.engine.events()),[]);
}
{
  // Random trade with balanced sides and steady depth. The log stays bounded and never holds two open opposites.
  let seed=7;const rnd=()=>(seed=seed*48271%2147483647)/2147483647;
  const m=new Market(1);let p=0;const every=new Map(),start=process.hrtime.bigint();
  for(let i=0;i<14400;i++){
    p+=rnd()<.25?(rnd()<.5?1:-1):0;m.quote(p+1);
    for(let k=0;k<3;k++)rnd()<.5?m.buy(p+1,1+Math.floor(rnd()*6)):m.sell(p,1+Math.floor(rnd()*6));
    for(const book of [m.ask,m.bid])for(const [k,q] of book)book.set(k,q+(SIZE-q)*.3|0||1);
    m.ts+=STEP;m.engine.depth(m.ts,...m.book(),[]);
    if(i%20)continue;
    const log=m.engine.events();for(const s of log)every.set(s.id,s);
    const forming=log.filter(s=>s.phase==='forming');
    assert(log.length<=64);assert(new Set(forming.map(s=>s.dir)).size<=1,'no contradictory forming signals');
    assert.equal(new Set(log.map(s=>s.id)).size,log.length);
  }
  const ms=Number(process.hrtime.bigint()-start)/1e6;
  const count={};for(const s of every.values())count[s.kind+' '+s.phase]=(count[s.kind+' '+s.phase]??0)+1;
  if(process.env.VERBOSE)console.log(count);
  console.log('random hour: '+every.size+' signals, '+[...every.values()].filter(s=>s.phase==='confirmed').length+' confirmed, '+ms.toFixed(0)+' ms');
}
assert.deepEqual(failed,[]);
if(Baseline){assert(compared>20000);console.log('same raw candidates, common gate and price baseline on '+compared+' snapshots')}
console.log('live scenarios ok');
