// Offline, synthetic data only: node replay/dom-phase-test.cjs
// Reads the TypeScript source directly, so it needs no build.
// Checks that a DOM verdict is repeatable when the sampling grid moves. No returns are measured here.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const blank=require('ts-blank-space').default;

const source=name=>blank(readFileSync(join(__dirname,'src',name+'.ts'),'utf8'),node=>{throw Error(node.getText())});
let clock=0;
const labels={},QUARTER=900000,STOP=Math.ceil(1_800_000_000_000/QUARTER)*QUARTER;
const stubs={DAY:86400000,quarterAt:t=>Math.floor(t/QUARTER)*QUARTER,Date:{now:()=>clock},$:id=>labels[id]??={open:false},
  levelFlow:{clear(){},capture(){},watch(){return ''}},recognition:{redraw(){}},jointFlow:{domReport(){}}};
// A plain function, because property lookups in a separate vm context make the benchmark several times slower.
const dom=new Function(...Object.keys(stubs),source('dom-flow')+
  ';return {passesAllDomSamples,measureDom,gradeDom,sampleDom,phaseDom,domStability,summarizeStability,describeStability,domGrids,domFlow}')(...Object.values(stubs));
const plain=x=>JSON.parse(JSON.stringify(x));

function random(seed){
  return ()=>{seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296};
}
// Raw book updates every 15-60 ms. bias tilts resting size, additions and takers towards one side.
// flicker is the share of updates that add an order and pull it again 20-70 ms later.
function flow(seed,{bias=0,flicker=.3}={}){
  const rnd=random(seed),mid=50000,frames=[],trades=[],due=[];
  const base=[.5+bias/2,.5-bias/2],book=[0,1].map(k=>Array.from({length:10},()=>Math.round((1+rnd()*4)*base[k]*1e8)));
  const price=(k,i)=>k?mid+1+i:mid-i;
  for(let ms=STOP-66000;ms<STOP;ms+=15+Math.floor(rnd()*46)){
    while(due.length&&due[0].ms<=ms){const {k,i,q}=due.shift();book[k][i]=Math.max(1e6,book[k][i]-q)}
    const k=rnd()<base[0]?0:1,i=Math.floor(rnd()*10),q=Math.round((.2+rnd()*2)*1e8);
    if(rnd()<flicker){book[k][i]+=q;due.push({ms:ms+20+Math.floor(rnd()*51),k,i,q});due.sort((a,b)=>a.ms-b.ms)}
    else if(rnd()<.5)book[k][i]+=Math.round(q/4);
    else book[1-k][i]=Math.max(1e6,book[1-k][i]-Math.round(q/4));
    if(rnd()<.35){
      const buy=rnd()<base[0],hit=buy?1:0,size=Math.min(book[hit][0]-1e6,Math.round(rnd()*4e7));
      if(size>0){trades.push({ms,exact:price(hit,0),side:buy?'B':'A',qty:size});book[hit][0]-=size}
    }
    frames.push({ms,levels:[0,1].map(k=>book[k].map((q,i)=>[price(k,i),q]))});
  }
  return {frames,trades};
}
// Second implementation, written per price and per second. Prices never leave the ten levels here.
function oracle(frames,trades,stop){
  const start=stop-60000,sum={add:[0,0],loss:[0,0],hold:[0,0],take:[0,0]};
  const prints=new Map(),drops=new Map();
  for(const t of trades)if(t.ms>=start&&t.ms<stop){
    const key=[t.side==='B'?1:0,Math.floor(t.ms/1000),t.exact].join();prints.set(key,(prints.get(key)||0)+t.qty);
  }
  const used=frames.filter(f=>f.ms>=stop-64500&&f.ms<stop),since=used[0].ms+3000;
  for(let n=0;n<used.length;n++)for(const k of [0,1])for(let i=0;i<10;i++){
    const [p,q]=used[n].levels[k][i],until=used[n+1]?.ms??stop;
    sum.hold[k]+=q*Math.max(0,until-Math.max(used[n].ms,start,since))/1000;
    if(!n||used[n].ms<start)continue;
    const diff=q-used[n-1].levels[k][i][1];
    if(diff>0)sum.add[k]+=diff;
    else if(diff<0){const key=[k,Math.floor(used[n].ms/1000),p].join();drops.set(key,(drops.get(key)||0)-diff)}
  }
  for(const [key,q] of drops){sum.loss[+key[0]]+=q;sum.take[+key[0]]+=Math.min(q,prints.get(key)||0)}
  const share=(x,y)=>x+y?x/(x+y):null,pull=k=>sum.loss[k]-sum.take[k];
  return [share(sum.add[0],sum.add[1]),share(pull(1),pull(0)),share(sum.hold[0],sum.hold[1]),share(sum.take[1],sum.take[0])];
}
const without=(frames,from,to)=>frames.filter(f=>f.ms<STOP-from||f.ms>=STOP-to);
const check=(frames,trades,dir=1)=>dom.domStability(dom.measureDom(frames,trades,STOP),dom.phaseDom(frames,trades,STOP),dir);

// 1. The grids: three rates, five phases each, phase 0 included.
assert.deepEqual(plain(dom.domGrids).filter(g=>g[0]===100),[[100,0],[100,20],[100,40],[100,60],[100,80]]);
assert.equal(dom.domGrids.length,15);

// 2. Sampling keeps the last state of each bin with its own time and never reorders or invents one.
{
  const {frames}=flow(1);
  for(const [rate,offset] of dom.domGrids){
    const out=dom.sampleDom(frames,rate,offset),last=new Map(frames.map(f=>[Math.floor((f.ms-offset)/rate),f]));
    assert.deepEqual(plain(out.map(f=>f.ms)),[...last.values()].map(f=>f.ms));
    assert(out.every(f=>frames.includes(f)));
  }
}

// 3. The measurement agrees with the second implementation, raw and on every grid.
let compared=0;
for(let seed=1;seed<=12;seed++){
  const {frames,trades}=flow(seed,{bias:(seed%5-2)/10});
  for(const list of [frames,...dom.domGrids.map(g=>dom.sampleDom(frames,...g))]){
    const want=oracle(list,trades,STOP),got=dom.measureDom(list,trades,STOP);
    want.forEach((x,i)=>assert(Math.abs(x-got[i])<1e-9,[seed,i,x,got[i]].join(' ')));compared++;
  }
}

// 4. A book without flicker and with a strong tilt gives one verdict on every grid.
{
  const {frames,trades}=flow(3,{bias:.6,flicker:0}),s=check(frames,trades);
  assert.deepEqual(plain(s),{runs:15,flips:0,missing:0,dependent:false,rates:[]});
  assert.equal(dom.describeStability(s),'取樣一致 15 組');
}

// 5. A planted case. Bids rest larger, and every 200 ms one bid order lives for 30 ms.
// Raw updates see it added 300 times. Of the 100 ms grids, only the ones shifted by 40 and 60 ms do.
{
  const frames=[];
  for(let ms=STOP-64000;ms<STOP;ms+=10){
    const phase=ms%200,extra=phase>=30&&phase<60?4e7:0,slow=(Math.floor(ms/1000)-STOP/1000+64)*1e5;
    frames.push({ms,levels:[0,1].map(k=>Array.from({length:10},(_,i)=>k?[101+i,1e8+(i?0:slow)]:[100-i,1.5e8+(i?0:extra)]))});
  }
  const trades=[],base=dom.measureDom(frames,trades,STOP),s=check(frames,trades);
  assert(dom.gradeDom(base,1).pass);
  const at100=dom.phaseDom(frames,trades,STOP).filter(x=>x.rate===100).map(x=>dom.gradeDom(x.values,1).pass);
  assert.deepEqual(plain(at100),[false,false,true,true,false]);
  assert.deepEqual(plain(s),{runs:15,flips:13,missing:0,dependent:true,rates:[100,200,500]});
  assert.equal(dom.describeStability(s),'取樣依賴 13/15 組翻轉');
  assert.deepEqual(plain(s),plain(check(frames,trades)));
}

// 6. Missing depth is missing data. It is never graded, and never counted as a stable reject.
const gaps={
  'hole 1.6 s':f=>without(f,30000,28400),'hole 10 s':f=>without(f,40000,30000),
  'late start':f=>f.filter(x=>x.ms>=STOP-62000),'early end':f=>f.filter(x=>x.ms<STOP-2000),empty:()=>[]
};
for(const [name,cut] of Object.entries(gaps)){
  const {frames,trades}=flow(5),list=cut(frames);
  assert.equal(dom.measureDom(list,trades,STOP),null,name);
  assert.equal(check(list,trades),null,name);
  assert.equal(dom.describeStability(null),'取樣未核對');
}
// A hole just under the limit can pass at the raw rate and fail on a coarser grid. That is reported.
{
  const {frames,trades}=flow(6);
  const a=frames.findIndex(f=>f.ms>=STOP-30000),b=frames.findIndex(f=>f.ms>frames[a].ms+1440);
  const s=check(frames.filter((_,i)=>i<=a||i>=b),trades);
  assert(s&&s.missing>0&&s.runs+s.missing===15,JSON.stringify(s));
  assert.match(dom.describeStability(s),/組缺資料$/);
}

// 7. Benchmark over a fixed set of 240 windows. Every scenario keeps the same denominator.
const table=[];
const events=Array.from({length:240},(_,i)=>({seed:1000+i,dir:i%2?1:-1,bias:((i%9)-4)/40}));
for(const [name,cut] of [['no gap',f=>f],['1 in 4 windows with a 2 s gap',(f,i)=>i%4?f:without(f,20000,18000)]]){
  // Every rate reads the same measurements, so the rows differ only in the grids they include.
  const measured=events.map(({seed,dir,bias},i)=>{
    const {frames,trades}=flow(seed,{bias}),list=cut(frames,i);
    return {dir,base:dom.measureDom(list,trades,STOP),samples:dom.phaseDom(list,trades,STOP)};
  });
  for(const rates of [[100],[200],[500],[100,200,500]]){
    const s=dom.summarizeStability(measured.map(({dir,base,samples})=>dom.domStability(base,samples.filter(x=>rates.includes(x.rate)),dir)));
    assert.equal(s.total,240);assert.equal(s.compared+s.missing,240);
    assert.equal(s.missing,name==='no gap'?0:60);
    table.push({scenario:name,grid:rates.join('/')+' ms',flipped:s.flipped+'/'+s.compared,
      ratio:(100*s.ratio).toFixed(1)+'%',coverage:(100*s.coverage).toFixed(1)+'%',missing:s.missing});
  }
}
assert(table.some(r=>!r.flipped.startsWith('0/')),'The benchmark must contain unstable windows');
assert.deepEqual(plain(dom.summarizeStability([])),{total:0,compared:0,flipped:0,missing:0,coverage:null,ratio:null});

// 8. The live collector stores the grids beside the verdict, and drops both on reset.
{
  const {frames,trades}=flow(9),{domFlow}=dom;
  const feed=f=>domFlow.frame(f.ms,Object.fromEntries(['B','A'].map((s,k)=>[s,{seen:new Map(f.levels[k].map(([p,q])=>[p,{q}]))}])));
  trades.forEach(domFlow.trade);frames.forEach(feed);
  const after={...frames.at(-1),ms:STOP+20};
  feed(after);domFlow.trade({ms:STOP+30,exact:50001,side:'B',qty:1e6});
  clock=STOP+40;domFlow.tick(true);
  assert.deepEqual(plain(domFlow.results.get(STOP)),plain(dom.measureDom(frames,trades,STOP)));
  assert.deepEqual(plain(domFlow.samples.get(STOP)),plain(dom.phaseDom(frames,trades,STOP)));
  domFlow.clear();assert(domFlow.samples.has(STOP));
  domFlow.reset();assert.equal(domFlow.samples.size+domFlow.results.size,0);
  // A break inside the last minute clears the window, so no verdict and no grid is stored.
  trades.forEach(domFlow.trade);without(frames,30000,28000).forEach(feed);feed(after);
  domFlow.trade({ms:STOP+30,exact:50001,side:'B',qty:1e6});domFlow.tick(true);
  assert.equal(domFlow.samples.size+domFlow.results.size,0);
}
console.table(table);
console.log('PASS '+compared+' measurements against a second implementation, grid dependence, gaps and fixed denominators');
console.log('Synthetic order flow. The flip ratios do not estimate real markets, and no signal returns were tested.');

const stable={runs:15,flips:0,missing:0};
assert(dom.passesAllDomSamples({pass:true},stable));
assert(!dom.passesAllDomSamples({pass:false},stable));
for(const result of [null,{...stable,flips:1},{...stable,runs:14,missing:1}])
  assert(!dom.passesAllDomSamples({pass:true},result));
