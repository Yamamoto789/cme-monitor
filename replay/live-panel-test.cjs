// Exercise the live feed boundary and chart controls independently of the detector thresholds.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const read=n=>fs.readFileSync(path.join(__dirname,n+'.js'),'utf8');
class El{
  children=[]; own=''; dataset={}; checked=true; value='';
  get textContent(){return this.own+this.children.map(el=>el.textContent).join(' ')}
  set textContent(s){this.own=s;this.children=[]}
  append(...nodes){this.children.push(...nodes)}
  replaceChildren(){this.children=[];this.own=''}
  querySelectorAll(){return []}
  setAttribute(k,v){this[k]=v}
}
const ids={},$=id=>ids[id]??=new El(),calls=[],opened=[];
let now=1800000000000,watch,events=[],hints=[];
const core={
  trade(...args){calls.push(['trade',...args])},
  hint(...args){calls.push(['hint',...args])},
  depth(...args){calls.push(['depth',...args])},
  reset(){events=[];calls.push(['reset'])},events(){return events}
};
const QUARTER=900000,quarterAt=ms=>Math.floor(ms/QUARTER)*QUARTER;
const r={continuous:true,follow:true,connected:true,end:now,quarters:new Map()};
const ctx=vm.createContext({$,r,clearTimeout,QUARTER,quarterAt,currentFeed:ms=>Math.abs(now-ms)<3000,
  Date:class extends Date{static now(){return now}},setInterval(fn){watch=fn;return 1},clearInterval(){watch=null},
  document:{createElement:()=>new El()},workspace:{notes:{items:[{kind:'line',p1:101.1}]}},recognition:{customPrices:[102.3]},
  LiveScenarios:{create:()=>core},MbpSignals:{create:()=>({depth(){},trade(){},resetDepth(){},reset(){},events:()=>hints})},
  stamp:ms=>String(ms),terminalUI:{signals(){opened.push(1)}},stocked:false});
const {livePanel,mbpPanel}=vm.runInContext(read('live-forward')+'\n'+read('live-panel')+'\n'+read('mbp-panel')+'\n;({livePanel,mbpPanel})',ctx);
const rows=(a,b)=>({seen:new Map([[a,{q:2e8}],[b,{q:1e8}]])});
function depth(ms=now){mbpPanel.depth(r,ms,{B:rows(100,99.9),A:rows(100.1,100.2)})}
function trade(id){r.end=now;mbpPanel.trade(r,{ms:now,id,exact:100.1,qty:5e7,side:'B'})}
const by=k=>calls.filter(a=>a[0]===k);
r.quarters.set(quarterAt(now)-QUARTER,{high:101,low:99});
r.quarters.set(quarterAt(now),{high:888,low:1});
mbpPanel.open(r);trade(1);depth();
assert.equal(by('trade').length,0,'no pre-book trades');
const first=by('depth')[0];
assert.deepEqual(JSON.parse(JSON.stringify(first.slice(2,4))),[[[1000,2],[999,1]],[[1001,2],[1002,1]]]);
assert.deepEqual(Array.from(first[4],l=>l.price).sort((a,b)=>a-b),[990,1010,1011,1023]);
now+=100;trade(2);
hints=[{id:'a',end:now,kind:'iceberg',resting:'ask',price:100.1,side:'buy'},
  {id:'b',end:now-4000,kind:'stop',price:100.1,side:'buy'}];
depth(now-100);assert.equal(by('depth').length,1,'a duplicate capture does not advance the detector');
depth();now+=100;depth();
assert.deepEqual(by('trade')[0].slice(2),[1001,.5,1]);
assert.equal(by('hint').length,1);assert.deepEqual(by('hint')[0].slice(2),['iceberg',1001,-1]);
const signal={kind:'breakout',dir:1,price:1001,level:1000,evidence:['主動買入','跨價成交'],id:'test'};
events=[{...signal,ts:now,phase:'forming'}];now+=100;depth();
assert.match($('scenarioList').textContent,/形成中/);
assert.match($('scenarioDetail').textContent,/100\.1.*主動買入/);
const text=[];
const chart=new Proxy({measureText:()=>({width:88}),fillText:(s,x,y)=>text.push({s,x,y})},{get:(o,k)=>o[k]??(()=>{})});
const g={span:1000,edge:360,bottom:180,x:()=>300,y:p=>p===100?90:999};
livePanel.paint(chart,g);assert.match(text[0].s,/形成中/);
const id=livePanel.at(text[0]);assert.equal(id,'test');livePanel.select(id,true);assert.equal(opened.length,1);
events=[{...signal,ts:now,phase:'confirmed'}];now+=100;depth();
assert.match($('scenarioList').textContent,/條件成立/);assert.equal($('scenarioList').children.length,1);
const filter=$('scenarioFilter');filter.value='vacuum';filter.onchange();assert.equal($('scenarioList').children.length,0);
filter.value='';filter.onchange();
events=[{...signal,ts:now,phase:'invalidated'}];now+=100;depth();livePanel.paint(chart,g);
assert.equal(livePanel.at(text[0]),undefined);assert.match($('scenarioList').textContent,/已失效/);
trade(4);assert.equal($('scenarioList').children.length,0);assert.equal(by('reset').length,1);
now+=100;depth();now+=1500;watch();assert.equal(by('reset').length,2);
now+=100;trade(5);depth();r.follow=false;watch();assert.match($('scenarioState').textContent,/回看/);
const before=calls.length;now+=100;trade(6);depth();assert.equal(calls.length,before);
r.follow=true;depth();mbpPanel.breakStream();assert.equal(calls.at(-1)[0],'reset');
mbpPanel.close();assert.equal(watch,null);assert.equal($('scenarioPanel').hidden,true);
livePanel.open('ATAS X · MBO',1,false);
now+=100;
events=[{...signal,ts:now,phase:'invalidated'},{...signal,id:'bounce',ts:now,kind:'defense',phase:'confirmed'}];
livePanel.depth(now,now,[[1000,2]],[[1001,1]],[],()=>{});
assert.match($('scenarioList').children[0].textContent,/支撐守住.*250\.00/);
assert.match($('scenarioDetail').textContent,/成交價 250\.25/);
text.length=0;
livePanel.paint(chart,{...g,y:p=>p===1000?90:999});
assert.match(text[0].s,/支撐守住/);
livePanel.close();
console.log('PASS live MBP input, price units, closed levels, passive hint direction, chart, state transitions, gaps and replay isolation');

// Feed the real detector + validator through the public adapter. A formed
// signal should not be scored. Once confirmed, even an invalidation must count.
ctx.LiveScenarios=require('./live-scenarios.js');
ctx.recognition.customPrices=[2000.6];
ctx.workspace.notes.items=[];r.quarters.clear();hints=[];
now=Math.ceil(now/250)*250;mbpPanel.open(r);
let seq=500;
function print(p,q,side='B'){
  r.end=now;
  mbpPanel.trade(r,{ms:now,id:++seq,exact:2000+p/10,qty:q*1e6,side});
}
function book(ask){
  const levels=(p,d)=>({seen:new Map(Array.from({length:10},(_,i)=>[2000+(p+d*i)/10,{q:4e7}]))});
  mbpPanel.depth(r,now,{B:levels(ask-1,-1),A:levels(ask,1)});
}
function advance(p,q=1,side='B',ms=250){
  now+=ms;print(p,q,side);book(p+(side==='B'?1:0));
}
book(1);
const pathUp=[0,1,2,3,4,3,2,1,0,-1,-2,-3,-4,-3,-2,-1];
for(let i=0;i<56;i++){
  const p=pathUp[i%16];now+=250;print(p+1,1);print(p,1,'A');book(p+1);
}
for(let p=1;p<=5;p++){now+=250;print(p,2);print(p-1,1,'A');book(p+1)}
now+=250;print(6,40);print(7,40);print(8,40);book(9);
assert.match($('scenarioList').textContent,/有效突破.*形成中/);
assert.match($('forwardBrief').textContent,/尚無樣本/);
advance(9,40);
for(let i=0;i<15&&!$('scenarioList').textContent.includes('條件成立');i++){
  now+=250;print(10,6);print(9,1,'A');book(10);
}
assert.match($('scenarioList').textContent,/有效突破.*條件成立/);
const started=now;
const row=sec=>$('forward'+sec).children.map(el=>el.textContent);
assert.deepEqual(row(10),['10 秒','0','1','—','—']);
advance(11,2);advance(4,1,'A');
assert.match($('scenarioList').textContent,/已失效/);
filter.value='vacuum';filter.onchange();
assert.deepEqual(row(10).slice(1,3),['0','0']);
while(now-started<10000)advance(6);
advance(20); // Too late for 10 s, even though this is a favorable print.
filter.value='breakout';filter.onchange();
assert.deepEqual(row(10),['10 秒','1','0','0.0%','-3.0']);
$('forward10').onclick();
assert.match($('forwardRange').textContent,/順向 2.0 跳.*逆向 5.0 跳/);
const side=$('forwardSide');
side.value='-1';side.onchange();assert.equal(row(10)[1],'0');
side.value='1';side.onchange();assert.equal(row(10)[1],'1');
while(now-started<301000)advance(now-started<30000?9:now-started<60000?10:7,1,'B',500);
assert.equal($('scenarioList').children.length,0,'chart labels have expired');
assert.deepEqual([30,60,300].map(s=>row(s).slice(1)),[
  ['1','0','0.0%','0.0'],['1','0','100.0%','+1.0'],['1','0','0.0%','-2.0']
]);
$('forward30').onclick();
assert.match($('forwardCounts').textContent,/同向 0 · 反向 0 · 持平 1/);
mbpPanel.breakStream();assert.equal(row(300)[1],'1','completed results survive gaps');
$('forwardReset').onclick();assert.equal(row(300)[1],'1');
$('forwardReset').onclick();assert.equal(row(300)[1],'0');
side.value='';side.onchange();filter.value='';filter.onchange();mbpPanel.close();
console.log('PASS live Binance adapter → detector → four forward horizons, invalidation, filters, elapsed labels and reset');
