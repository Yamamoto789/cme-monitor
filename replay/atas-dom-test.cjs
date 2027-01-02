// ATAS X price ladder, RT expiry, MBO panel and chart marks, from the TypeScript source with a counting DOM stub.
// Synthetic rows only. No browser, network, gateway or generated files.
const {readFileSync}=require('node:fs'),{join}=require('node:path');
const {createContext,runInContext}=require('node:vm'),assert=require('node:assert/strict');
const TOGGLES=['ritIceOn','ritSweepOn','ritChainOn'];
const ROW=27.4,VIEW=370; // Any row height works. The ladder has to measure it.

function page(blank,atas,study=null){
  const ops={made:0,moved:0,text:0,style:0,html:0,scroll:0},ids={},timers=[],workers=[],markup=[],calls=[];
  let clock=1_800_000_000_000,scrolled=0;
  class El {
    constructor(tag='div'){this.tag=tag;this.dataset={};this.kids=[];this.data='';this.parent=null;this.clientHeight=VIEW;
      const el=this;this.css={};this.style=new Proxy(this.css,{set(o,k,v){ops.style++;o[k]=v;return true}});
      this.classes=new Set();this.classList={add:c=>this.classes.add(c),remove:c=>this.classes.delete(c),toggle(c,on){on?el.classes.add(c):el.classes.delete(c)}};}
    get className(){return [...this.classes].join(' ')} set className(v){this.classes=new Set(v.split(' ').filter(Boolean))}
    get children(){return this.kids} get firstElementChild(){return this.kids[0]??null}
    // The ladder walks forward, so remember the position instead of searching for it.
    get nextElementSibling(){const k=this.parent.kids;if(k[this.at]!==this)this.at=k.indexOf(this);const n=k[this.at+1]??null;if(n)n.at=this.at+1;return n}
    insertBefore(el,next){ops.moved++;el.remove(true);const k=this.kids,i=next?k.indexOf(next):k.length;k.splice(i,0,el);el.parent=this;el.at=i;return el}
    remove(quiet){if(!this.parent)return;if(!quiet)ops.moved++;const k=this.parent.kids;k.splice(k.indexOf(this),1);this.parent=null}
    get textContent(){return this.data+this.kids.map(k=>k.textContent).join('')}
    set textContent(v){ops.text++;for(const k of this.kids)k.parent=null;this.kids=[];this.data=String(v);if(this.top)this.top=0}
    set innerHTML(html){ops.html++;this.html=html;for(const k of this.kids)k.parent=null;this.data='';
      const tag=/^<button/.test(html)?/<(button)( [^>]*)?>.*?<\/button>/g:/<(\w+)([^>]*)>([^<]*)<\/\1>/g;
      this.kids=[...html.matchAll(tag)].map(([,t,,text],i)=>{const el=new El(t);el.data=text??'';el.parent=this;el.at=i;return el})}
    get offsetTop(){return this.parent&&this.parent.id==='ritLevels'?500+Math.round(this.parent.kids.indexOf(this)*ROW):500}
    get scrollTop(){return this.top??0} set scrollTop(v){ops.scroll++;this.top=v}
    querySelector(sel){return this.kids.find(k=>k.classes.has(sel.slice(1)))??null}
    closest(tag){let el=this;while(el&&el.tag!==tag)el=el.parent;return el??null}
    replaceChildren(...k){this.kids=k} get selectedOptions(){return [this.kids[0]]}
    setAttribute(k,v){(this.attrs??={})[k]=v} scrollIntoView(){calls.push('reveal')}
    insertAdjacentHTML(at,html){markup.push(html)} append(...k){if(study)this.kids.push(...k)} before(el){ids.study=el} click(){}
  }
  const $=id=>{if(!ids[id]){ids[id]=new El();ids[id].id=id}return ids[id]};
  for(const id of ['ritShow',...(atas?TOGGLES:[])])$(id).checked=true;
  class Clock extends Date{static now(){return clock}}
  const context=createContext({$,Map,Set,Date:Clock,console:{warn(){}},
    location:{hash:'#test',host:'test'},history:{replaceState(){}},window:{addEventListener(){}},
    document:{querySelector:s=>s==='meta[name="nq-study"]'&&study,documentElement:{dataset:atas?{atas}:{}},body:new El(),hidden:false,getElementById:$,createElement:t=>{ops.made++;return new El(t)}},
    Option:class{constructor(text,value){const el=new El('option');el.data=text;el.value=value;return el}},
    Worker:class{constructor(){workers.push(this);this.sent=[]} postMessage(v){this.sent.push(v)} terminate(){this.dead=true}},
    setInterval:(fn,ms)=>timers.push({fn,ms}),clearInterval:id=>{if(id)timers[id-1].dead=true},setTimeout:()=>1,clearTimeout(){},
    fetch:async url=>({ok:true,json:async()=>url==='/sweep-study'?study:null}),AbortSignal:{timeout(){}},layers:{},cvdAnchor:null,workspace:{notes:{}},r:{},stocked:false,gridRenderer:{name:'test'},
    resetFootprint(){},config(){},loadDesk(){},saveDesk(){},paintFootprint(){calls.push('paint')},draw(){calls.push('draw')},
    fp:{g:null},focusDesk:{state:{targets:[]}},setFpRight:(...a)=>calls.push(['right',...a]),fpPalettes:[['#sell','#buy']],
    precise:t=>'~'+t,sideName:s=>s==='B'?'買':'賣',qty:n=>n.toLocaleString('en-US'),num:n=>n.toLocaleString('en-US'),coreMode:()=>true,
    display(on){context.stocked=on},fmt:p=>(p/4).toFixed(2),stamp:t=>String(t),tag:s=>s==='B'?'green':'red',sideDelta:t=>t.side==='B'?t.qty:t.side==='A'?-t.qty:0});
  const source=['mbp-signals','live-scenarios','live-forward','live-panel','atas-audit','rithmic'].map(n=>readFileSync(join(__dirname,'src',n+'.ts'),'utf8')).join('\n');
  runInContext(blank(source,node=>{throw Error('Cannot erase '+node.getText())}),context,{filename:'rithmic.ts'});
  $('fpColors').selectedIndex=0;$('source').value=atas||'ES';context.ritSelect();
  let seq=0;
  return {$,ops,workers,timers,context,ids,markup,calls,read:code=>runInContext(code,context),
    now:()=>clock,
    wait(ms){clock+=ms;for(const t of timers)if(!t.dead)t.fn()},
    worker:()=>workers.at(-1),
    push(rows,patch={}){
      const symbol=(atas||'ES')+'H7',bid=rows?.find(v=>v[1]==='B')?.[0],ask=rows?.findLast(v=>v[1]==='A')?.[0];
      const d={seq:++seq,symbol,epoch:1,connection:'測試',system:atas?'ATAS X':'Rithmic',engine:'Rust',stopped:false,limit:0,
        ...(rows?{rows,status:'逐筆更新',seen:clock/1000,ticks:[],events:[],signals:[],bbo:{B:bid,A:ask},cursor:0,gaps:0,pairs:0,image:true}:{}),...patch};
      for(const k in ops)ops[k]=0;
      workers.at(-1).onmessage({data:structuredClone(d)});
      assert.equal(!!workers.at(-1).dead,d.stopped,'feed was rejected');
      return {...ops};
    }
  };
}
const book=(n,mid=100000)=>Array.from({length:n},(_,i)=>{const p=mid+n/2-1-i;return [p,p>=mid?'A':'B',5+i%7,1,[5+i%7]]});
const quantity=(row,q)=>{row[2]=q;row[4]=[q]};
const prices=p=>p.$('ritLevels').kids.map(el=>+el.dataset.price);
const cells=el=>el.kids.map(k=>k.textContent);
const rt=p=>[p.$('mode').textContent,p.$('source').selectedOptions[0].textContent];
const live=p=>rt(p).every(t=>/(^| )RT · MBO$/.test(t));
const dead=p=>rt(p).every(t=>!/RT/.test(t.replace('非 RT','')));

function ladder(blank){
  const p=page(blank,'NQ'),node=p.$('ritLevels');let rows=book(1400);
  assert.equal(p.push(rows).made,1400);
  assert.deepEqual(prices(p),rows.map(v=>v[0]));
  assert.deepEqual(cells(node.kids[0]),['','25174.75','5','1']);
  assert.deepEqual(cells(node.kids[700]),['5','24999.75','','1']);
  // The first view is centred on the best bid whatever the real row height is.
  assert(Math.abs(node.scrollTop-(700*ROW-VIEW/2))<=1,'spread is off screen: '+node.scrollTop);

  // An identical book leaves every row alone.
  const before=[...node.kids];node.top=1234;
  let ops=p.push(rows);assert.equal(ops.made+ops.moved+ops.scroll,0);const idle={...ops};
  // Twenty changed quantities write twenty rows.
  for(let i=690;i<710;i++)quantity(rows[i],rows[i][2]===9?8:9);
  ops=p.push(rows);
  assert.equal(ops.made+ops.moved+ops.scroll,0);
  assert.equal(ops.text-idle.text,40);assert(ops.style-idle.style<=20&&ops.html===idle.html);
  assert(node.kids.every((el,i)=>el===before[i])&&node.scrollTop===1234);

  // Choose a price, then keep its queue, highlight and node through updates.
  const chosen=node.kids[705],price=+chosen.dataset.price;
  node.onclick({target:chosen.kids[1]});
  assert.equal(chosen.className,'sel');assert.match(p.$('ritQueue').textContent,/前 1 筆（口）  9$/);
  rows[705][3]=2;rows[705][4]=[3,6];p.push(rows);
  assert.match(p.$('ritQueue').textContent,/前 2 筆（口）  3 → 6$/);
  assert.deepEqual(cells(chosen),['9',(price/4).toFixed(2),'','2']);

  // Prices enter at both ends and in the middle, and leave. Survivors keep their node and their order.
  const gone=rows.splice(705,1)[0];rows.splice(10,3);
  rows.unshift([200000,'A',2,1,[2]]);rows.push([4,'B',2,1,[2]]);
  ops=p.push(rows);
  assert.equal(ops.made,2);assert.equal(ops.moved,6);assert.equal(ops.scroll,0);
  assert.deepEqual(prices(p),rows.map(v=>v[0]));assert.match(p.$('ritQueue').textContent,/已離開可見深度/);
  rows=[...rows,gone].sort((a,b)=>b[0]-a[0]);p.push(rows);
  assert.deepEqual(prices(p),rows.map(v=>v[0]));
  const back=node.kids.filter(el=>el.className==='sel');assert.deepEqual(back.map(el=>+el.dataset.price),[price]);
  node.onclick({target:node.kids[3]});assert.deepEqual(node.kids.filter(el=>el.className==='sel'),[node.kids[3]]);

  // The best bid turns into an ask of the same size.
  const top=rows.findIndex(v=>v[1]==='B'),swap=rows[top],text=cells(node.kids[top]);swap[1]='A';p.push(rows);
  assert.deepEqual(cells(node.kids[top]),['',text[1],text[0],text[3]]);assert.match(node.kids[top].css.backgroundImage,/to left,#a43b5155/);

  // Now with a larger size too. A new peak rescales the other bars, and missing priority shows no queue.
  const i=rows.findIndex(v=>v[1]==='B'),el=node.kids[i];rows[i]=[rows[i][0],'A',100,3,null];p.push(rows);
  assert.equal(node.kids[i],el);assert.deepEqual(cells(el),['',(rows[i][0]/4).toFixed(2),'100','3']);
  assert.equal(el.css.backgroundImage,'linear-gradient(to left,#a43b5155 100%,transparent 0)');
  assert.equal(node.kids[0].css.backgroundImage,'linear-gradient(to left,#a43b5155 2%,transparent 0)');
  node.onclick({target:el});assert.match(p.$('ritQueue').textContent,/暫無已核對的排隊資料/);

  // A new session starts over, with no row or selection left from the old one.
  rows=book(1300,90000);assert.equal(p.push(rows,{epoch:2}).made,1300);
  assert.deepEqual(prices(p),rows.map(v=>v[0]));assert(!node.querySelector('.sel'));
  assert(Math.abs(node.scrollTop-(650*ROW-VIEW/2))<=1);
}
function expiry(blank){
  const rows=book(20),open=()=>{const p=page(blank,'NQ');p.push(rows);assert(live(p),rt(p).join());return p};
  // No further push arrives. The page itself has to withdraw RT.
  let p=open();p.wait(2900);assert(live(p));p.wait(150);
  assert(dead(p),rt(p).join());assert.match(rt(p)[0],/更新延遲 · 非 RT/);assert.equal(p.$('ritLevels').css.opacity,'.62');
  p.wait(5000);assert.match(p.$('ritInfo').textContent,/距上次更新 8 秒/);
  p.push(rows);assert(live(p));assert.equal(p.$('ritLevels').css.opacity,'1');
  // Pushes continue but the source clock, or the gateway verdict, does not support RT.
  for(const lag of [3000,-300]){p=open();p.push(rows,{seen:(p.now()-lag)/1000});assert(dead(p),lag+' ms '+rt(p))}
  for(const patch of [{status:'時效待核'},{seen:0,status:'快照 · 等待增量'},{stopped:true}]){
    p=open();p.push(rows,patch);assert(dead(p),JSON.stringify(patch)+rt(p));p.wait(500);assert(dead(p));
  }
  // The feed is cleared, the stream drops, or the user stops.
  p=open();p.push(null);assert(dead(p));p.wait(500);assert(dead(p));
  p=open();p.push(null,{epoch:2});assert(dead(p));assert.equal(p.$('ritLevels').kids.length,0);
  p=open();p.worker().onmessage({data:null});assert(dead(p));p.wait(500);assert(dead(p));assert.equal(p.$('ritLevels').kids.length,0);
  p=open();p.$('ritStop').onclick();p.wait(500);assert(dead(p));assert(rt(p).every(t=>/已停止/.test(t)));assert(p.timers.every(t=>t.dead));
}
function others(blank){
  // Rithmic keeps its own markup, its own five second rule and only the shared scenario expiry timer.
  const p=page(blank,''),rows=book(40),node=p.$('ritLevels');
  let ops=p.push(rows,{ticks:[[1,p.now(),100000,2,'B']],cursor:1});
  assert.equal(p.timers.length,1);assert.equal(ops.made,0);assert.equal(node.kids.length,40);
  assert(node.html.startsWith('<button class="" data-price="100019" style="background-image:linear-gradient(to left,#a43b5155 45.45454545454545%,transparent 0)"><span class="green"></span><b>25004.75</b><span class="red">5</span><span>1</span></button>'));
  assert.equal(node.scrollTop,20*26-VIEW/2);assert.equal(p.$('mode').textContent,'Rithmic · RT');
  const html=node.html,at=p.now()/1000;p.wait(4000);p.push(rows,{seen:at,cursor:1});
  assert.equal(node.html,html);assert.equal(p.$('mode').textContent,'Rithmic · 時效待核');assert.equal(node.css.opacity,'1');
  // Even if its gateway sends MBO events, this page has no panel, no marks and its own signals.
  p.push(rows,{cursor:1,...feed([event(1)]),signals:[[1,'冰山候選',99999,5,'B']],events:[[1,'冰山候選',99999,5,'B']]});
  assert.match(p.$('ritSignals').html,/冰山候選/);assert.match(p.$('ritEvents').html,/冰山候選/);
  assert(!('ritMarks' in p.context.r));assert(!p.markup.join('').includes('ritMbo'));
  assert(!Object.keys(p.ids).some(id=>id.startsWith('ritMbo')||id==='ritCover'||TOGGLES.includes(id)));
  assert.equal(page(blank,'NQ').context.r.ritMarks.name,'ritMarks');
  // The one call in the shared chart is optional and comes after the bars and labels.
  const plot=readFileSync(join(__dirname,'src/footprint.ts'),'utf8');
  assert.equal(plot.split('ritMarks').length,2);assert(plot.includes('focusDesk.paint(c,g);\n  r.ritMarks?.(c,g);'));
}
const event=(id,patch={})=>({id,kind:'sweep',side:'B',ms:1_799_999_990_000+id,end:1_799_999_990_050+id,lo:100001,hi:100004,qty:120,
  orders:1,fills:9,hidden:0,refreshes:0,priority:false,...patch});
const ice=(id,patch={})=>event(id,{kind:'iceberg',lo:99999,hi:99999,qty:48,fills:12,hidden:30,refreshes:5,priority:true,...patch});
const stop=(id,patch={})=>event(id,{kind:'stop',side:'A',lo:99990,hi:99998,qty:1310,orders:7,fills:22,...patch});
const feed=(events,patch={})=>({mbo:{active:90,prints:100,events,...patch}});
const list=p=>p.$('ritMboList').kids.map(el=>el.kids.map(k=>k.textContent).join('|'));
const says=(p,id)=>p.$(id).textContent;
const counts=p=>['ritIceN','ritSweepN','ritChainN'].map(id=>says(p,id));
const trade=(p,seq=1,ms=p.now()-20000)=>({ticks:[[seq,ms,100000,2,'B']],cursor:seq});

function liveScenarios(blank){
  const p=page(blank,'NQ'),rows=book(120);
  const read=expr=>JSON.parse(p.read('JSON.stringify('+expr+')'));
  p.read(`const calls=[];
    for(const key of ['depth','hint','trade','clear']){
      const fn=livePanel[key];livePanel[key]=(...args)=>{calls.push([key,...args]);return fn(...args)};
    }`);
  const frame=(cursor,chartMs=p.now())=>({chartMs,orderMs:p.now(),depthMs:chartMs,seen:chartMs/1000,cursor});
  p.push(rows,frame(0));
  const [,,ts,bids,asks]=read('calls.find(c=>c[0]==="depth")');
  assert.equal(bids.length,20);assert.equal(asks.length,20);
  assert.equal(bids[0][0],99999);assert.equal(asks[0][0],100000);
  p.wait(60);
  p.push(rows,{...frame(1,ts),...trade(p,1,p.now())});
  assert.equal(p.read('calls.filter(c=>c[0]==="depth").length'),1);
  assert.deepEqual(read('calls.find(c=>c[0]==="trade").slice(3)'),[100000,2,1,1]);
  p.wait(60);
  const times={ms:p.now()-20,end:p.now()};
  p.push(rows,{...frame(1),...feed([ice(2,{...times,side:'A'}),event(1,times)])});
  assert.deepEqual(read('calls.filter(c=>c[0]==="hint").map(c=>c.slice(3))'),[['iceberg',99999,-1],['sweep',100004,1]]);
  p.wait(500);assert.match(says(p,'scenarioState'),/過期/);
  p.push(rows,{...frame(1),image:false});assert.match(says(p,'scenarioState'),/等待/);
  p.push(null);assert.match(says(p,'scenarioState'),/重新連線/);
  console.log('PASS live CME3 depth order, trade, passive-side and sweep hints, stale capture and disconnect');
}

function forwardBook(blank){
  const p=page(blank,'NQ'),rows=book(60);
  // Only the detector is stubbed. Real gateway validation, expiry and statistics stay on.
  p.read(`let once=true;
    LiveScenarios.create=()=>({reset(){},depth(){},trade(){},hint(){},events(){
      if(!once)return [];
      once=false;
      return [{decision:{keep:true,reason:'測試通過',facts:[]},kind:'reversal',id:'short',dir:-1,phase:'confirmed',price:100000,level:100000,ts:Date.now(),evidence:[]}];
    }});
    livePanel.open('ATAS X · MBO',1,false)`);
  // First capture has no eligible print. Arm the test signal on the next depth frame.
  p.push(rows,{chartMs:p.now()});p.read('once=true');
  for(let i=1;i<=41;i++){
    p.wait(250);
    p.push(rows,{chartMs:p.now(),ticks:[[i,p.now(),i===1?100000:99996,1,'A']],cursor:i});
  }
  p.$('forward10').onclick();
  assert.match(says(p,'forwardCounts'),/同向 1 .*排除 0/);
  assert.match(says(p,'forwardRange'),/順向 4.0 跳/);
  p.wait(500);
  p.$('forward30').onclick();
  assert.match(says(p,'forwardCounts'),/同向 0 .*排除 1/);
  p.push(rows,{epoch:2,chartMs:p.now()});
  p.$('forward10').onclick();
  assert.match(says(p,'forwardCounts'),/同向 1 .*排除 0/);
  p.push(rows,{symbol:'NQM7',epoch:3,chartMs:p.now()});
  assert.match(says(p,'forwardCounts'),/同向 0 .*排除 0/);
  p.$('forward300').onclick();
  assert.match(says(p,'forwardCounts'),/排除 0/);
  console.log('PASS short forward validation, CME3 stale depth exclusion, same-contract reconnect and rollover isolation');
}

function panel(blank){
  const p=page(blank,'NQ'),rows=book(20),markup=p.markup.join('');
  for(const id of [...TOGGLES,'ritIceN','ritSweepN','ritChainN','ritCover','ritMboNone','ritMboList','ritMboDetail'])
    assert.equal(markup.split('id="'+id+'"').length,2,id);
  // A gateway without the object, then a segment without prints. Nothing is presented as a zero.
  const legacy=[[1,'冰山候選',99999,5,'B'],[1,'吸收候選',99999,20,'B']];
  p.push(rows,{signals:legacy,events:legacy});
  assert.match(says(p,'ritMboNone'),/尚未收到 MBO/);assert.equal(says(p,'ritCover'),'');assert.deepEqual(counts(p),['—','—','—']);
  assert.match(p.$('ritSignals').html,/冰山候選/);
  p.push(rows,{...feed([],{active:0,prints:0}),signals:legacy,events:legacy});
  assert.match(says(p,'ritMboNone'),/等待本段首筆成交/);assert.deepEqual(counts(p),['—','—','—']);
  // The older iceberg signal leaves both lists. Other signals stay.
  for(const id of ['ritSignals','ritEvents']){assert.doesNotMatch(p.$(id).html,/冰山候選/);assert.match(p.$(id).html,/吸收候選/)}

  // No aggressor ID and no label: sweeps and stop chains are unknown, icebergs are not.
  p.push(rows,{...trade(p),...feed([],{active:0})});
  assert.match(says(p,'ritCover'),/未附主動 ID（0 \/ 100 筆），無法判定掃單與停損連鎖/);assert.deepEqual(counts(p),['0','—','—']);
  p.$('ritIceOn').checked=false;p.$('ritIceOn').onchange();assert.match(says(p,'ritMboNone'),/缺主動 ID，所選事件無法判定/);
  p.$('ritIceOn').checked=true;p.$('ritIceOn').onchange();assert.match(says(p,'ritMboNone'),/不代表市場上未發生/);
  // ATAS labels need no aggressor ID.
  const at={cursor:1};
  p.push(rows,{...at,...feed([stop(2,{native:true,orders:0})],{active:0,annotated:3})});
  assert.match(says(p,'ritCover'),/只列 ATAS 標註 · ATAS 已分類 3 筆/);assert.deepEqual(counts(p),['0','0','1']);
  assert.deepEqual(list(p),['停損|主動賣|24999.50→24997.50|1799999990002|ATAS 標註|1,310 口']);
  p.push(rows,{...at,...feed([],{active:2999,prints:3000})});assert.match(says(p,'ritCover'),/^主動 ID 99\.9%（2,999 \/ 3,000 筆）/);
  assert.equal(list(p).length,0); // A short list is complete, so a withdrawn event goes.
  p.push(rows,{...at,...feed([],{active:100})});assert.match(says(p,'ritCover'),/^成交皆附主動 ID/);

  // Without a label an iceberg or a stop chain is a candidate, whatever its evidence.
  p.push(rows,{...at,...feed([stop(5),ice(4,{side:'A'}),event(3)])});
  assert.deepEqual(list(p),['停損連鎖候選|主動賣|24999.50→24997.50|1799999990005|跨 8 跳|1,310 口',
    '冰山候選|被動賣|24999.75|1799999990004|補量 5 次|48 口','主動掃單|主動買|25000.25→25001.00|1799999990003|跨 3 跳|120 口']);
  assert.deepEqual(counts(p),['1','1','1']);assert.equal(says(p,'ritMboNone'),'');

  // Evidence opens on a click and follows the event. Nodes and scroll survive updates and new events.
  const node=p.$('ritMboList'),[chain,frozen]=node.kids,detail=p.$('ritMboDetail');
  assert.equal(detail.hidden,true);node.onclick({target:frozen.kids[2]});
  assert.equal(detail.hidden,false);assert.equal(frozen.attrs['aria-pressed'],'true');
  assert.match(detail.html,/冰山候選 · 被動賣.*48 口 · 12 筆.*5 次 · 有順位刷新.*推算至少 30 口.*仍屬候選/);
  node.top=40;let ops=p.push(rows,{...at,...feed([event(6),stop(5),ice(4,{side:'A',qty:60,refreshes:6,priority:false}),event(3)])});
  assert.equal(ops.made,1);assert.equal(ops.moved,1);assert.equal(node.scrollTop,40);
  assert.equal(node.kids[2],frozen);assert.equal(frozen.kids[5].textContent,'60 口');assert.match(detail.html,/60 口.*未見順位刷新.*證據較弱/);
  ops=p.push(rows,{...at,...feed([event(6),stop(5),ice(4,{side:'A',qty:60,refreshes:6,priority:false}),event(3)])});
  assert.equal(ops.made+ops.moved,0);
  node.onclick({target:chain.kids[0]});assert.match(detail.html,/7 筆不同 ID.*行情未標示停損委託，僅為推測/);
  // A label that arrives later replaces the guess, and is still attributed to ATAS.
  p.push(rows,{...at,...feed([event(6),stop(5,{native:true}),event(3)])});
  assert.match(list(p)[1],/^停損\|主動賣.*ATAS 標註/);assert.match(detail.html,/由 ATAS 標註為停損，本頁未獨立核對/);assert.doesNotMatch(detail.html,/候選/);
  // A brief cross in the book empties rows and events together. The events, the open evidence and the marks stay.
  const kept=list(p);p.push([],{...at,...feed([],{active:95}),status:'買賣簿同步中'});
  assert.deepEqual(list(p),kept);assert.equal(detail.hidden,false);assert.match(says(p,'ritCover'),/95 \/ 100/);
  // Hiding the kind closes its evidence. The count stays.
  p.$('ritChainOn').checked=false;p.$('ritChainOn').onchange();
  assert.equal(list(p).length,2);assert.equal(detail.hidden,true);assert.deepEqual(counts(p),['0','2','1']);
  // A native iceberg has no refill count. That is not zero refills.
  p.push(rows,{...at,...feed([ice(7,{native:true,refreshes:0,fills:0}),event(3)])});node.onclick({target:node.kids[0]});
  assert.match(detail.html,/冰山 · 被動買 · ATAS 標註.*<b>48 口<\/b>.*次數未提供 · 有順位刷新.*ATAS 回報 30 口/);
  for(const id of TOGGLES){p.$(id).checked=false;p.$(id).onchange()}assert.match(says(p,'ritMboNone'),/均已關閉/);
  for(const id of TOGGLES){p.$(id).checked=true;p.$(id).onchange()}

  // Full lists keep earlier events for the chart, with a bound. The panel shows the newest 64.
  const batch=from=>Array.from({length:64},(_,i)=>event(from+63-i));
  for(let i=0;i<10;i++)p.push(rows,{...at,...feed(batch(100+i*64))});
  assert.equal(p.read('mboShown().length'),500);assert.equal(list(p).length,64);assert.equal(node.kids[0].dataset.id,'739');
  const tagged=batch(676);
  tagged[0]={...tagged[0],stopTagged:true};
  p.push(rows,{...at,...feed(tagged)});
  assert.match(list(p)[0],/^停損掃單.*停損標註/);
  node.onclick({target:node.kids[0]});
  assert.match(detail.html,/只計一次掃單/);
  const promoted=[stop(740,{native:true,crossed:true}),...tagged.slice(1)];
  p.push(rows,{...at,...feed(promoted,{withdrawn:[739]})});
  assert.equal(p.read('rit.mbo.events.some(e=>e.id===739)'),false);
  assert.equal(p.read('mboShown().length'),500);
  assert.equal(detail.hidden,true);
  assert.match(list(p)[0],/^停損含掃單/);
  node.onclick({target:node.kids[0]});
  assert.match(detail.html,/成交量只計一次/);
  // A missed print, a new epoch, a dropped stream and a stop each start clean.
  node.onclick({target:node.kids[0]});
  const late=p.now()-5000;p.push(rows,{ticks:[[9,late,100000,2,'B']],cursor:9,...feed([event(900,{ms:late-10,end:late}),event(899)])});
  assert.deepEqual(node.kids.map(el=>el.dataset.id),['900'],'events before the new segment');assert.equal(detail.hidden,true);
  p.push(rows,{epoch:2,cursor:0,...feed([event(1)])});assert.equal(list(p).length,1);
  p.push(rows,{epoch:3,cursor:0});assert.equal(list(p).length,0);assert.match(says(p,'ritMboNone'),/尚未收到 MBO/);
  p.push(rows,{epoch:3,cursor:0,...feed([event(1)])});p.worker().onmessage({data:null});
  assert.equal(list(p).length,0);assert.deepEqual(counts(p),['—','—','—']);
  const q=page(blank,'NQ');q.push(rows,{...trade(q),...feed([event(1)])});q.$('ritStop').onclick();assert.equal(list(q).length,0);
  assert.deepEqual(TOGGLES.map(id=>q.$(id).checked),[true,true,true]);

  // Anything outside the contract is rejected before it is shown.
  const ok=feed([event(1),ice(2,{native:false}),stop(3,{native:true})],{annotated:0});
  const guard=(mbo)=>{const g=page(blank,'NQ');g.push(rows,{mbo});return true};
  assert(guard(ok.mbo)&&guard(null));
  for(const bad of [[],{...ok.mbo,active:101},{...ok.mbo,annotated:-1},{...ok.mbo,events:null},{...ok.mbo,events:[null]},{...ok.mbo,events:batch(1).concat(event(99))},
    ...[{id:-1},{kind:'<b>'},{side:'N'},{end:1},{hi:1},{qty:0},{fills:1.5},{hidden:'9'},{priority:1},{native:'yes'},
      {stopTagged:'yes'},{crossed:true},{clockShift:1},{native:true,clockShift:1501}].map(x=>({...ok.mbo,events:[event(1,x)]})),
    {...ok.mbo,events:[event(1),ice(1)]}])assert.throws(()=>guard(bad),/rejected/,JSON.stringify(bad).slice(0,90));
}
function chart(blank){
  const p=page(blank,'NQ'),rows=book(20),{context}=p,base=1_799_999_990_000,span=5000,first=base/span;
  p.push(rows,{...trade(p,1,base),...feed([])});
  // Two 200 px bars, 20 px per tick, 100000 at the middle. Only the first bar has traded this range.
  const view=(patch={})=>({compact:false,grid:1,span,edge:400,bottom:600,width:200,step:20,left:first,right:first+2,from:first,to:first+1,
    x:m=>(m-first)*200,y:n=>300+(100000-n)*20,visible:[{m:first,high:100005,low:99995}],...patch});
  function paint(events,g=view(),full){
    if(events)p.push(rows,{cursor:1,...feed(events,full)});
    const texts=[],dashes=[],points=[],fills=[],boxes=[];let path=[],dash=[];
    context.focusDesk.state.targets=[];
    context.ritMarks(new Proxy({},{get:(o,k)=>k in o?o[k]:({measureText:t=>({width:t.length*8}),setLineDash:v=>dash=v,beginPath:()=>path=[],
      moveTo:(...a)=>path.push(a.map(Math.round)),lineTo:(...a)=>path.push(a.map(Math.round)),fill:()=>{if(path.length)fills.push(o.fillStyle)},roundRect:(...a)=>boxes.push(a),stroke:()=>{if(path.length){points.push(path);dashes.push(dash.join())}path=[]},
      fillText:(t,x,y)=>texts.push([t,x,y])})[k]??(()=>{}),set:(o,k,v)=>{o[k]=v;return true}}),g);
    return {texts,points,dashes,fills,boxes,targets:context.focusDesk.state.targets};
  }
  // Time and price come from the event. 2.5 s is half a bar, 100001 to 100004 spans y 290 down to 210.
  const middle={ms:base+2500,end:base+2600},candles=view({compact:true}),dark='#0a121e';
  let out=paint([event(1,middle)]);
  assert.deepEqual(out.points,[[[100,290],[100,210]],[[95,210],[105,210],[100,205]]]);assert.deepEqual(out.fills,['#c1a0ff']);
  // Footprint numbers sit mid-row, 10 px from each border, so the line shows only within 3 px of a border.
  assert.equal(out.dashes[0],'6,14');assert.equal(paint(null,candles).dashes[0],'');
  // The label moves just past the bar, whose top is y 190. Deep inside a bar there is only the mark.
  assert.deepEqual(out.texts.map(t=>t[0]),['掃買 120']);assert(out.boxes[0][1]+16<190);
  out=paint([event(1,{...middle,lo:99999,hi:100001})]);assert.equal(out.texts.length,0);assert.equal(out.targets.length,1);
  out=paint([event(1,{...middle,side:'A',lo:99995})]);
  assert.deepEqual(out.points[1],[[95,410],[105,410],[100,415]]);assert.deepEqual(out.texts.map(t=>t[0]),['掃賣 120']);
  // An unlabelled stop chain is hollow with a question mark, and dashed on candles. An ATAS label makes it solid.
  const last={...middle,lo:99995};
  out=paint([stop(1,last)]);assert.deepEqual(out.fills,[dark]);assert.deepEqual(out.texts.map(t=>t[0]),['停賣? 1,310']);assert.equal(paint(null,candles).dashes[0],'3,3');
  out=paint([stop(1,{...last,native:true})]);assert.deepEqual(out.fills,['#f2b569']);assert.deepEqual(out.texts.map(t=>t[0]),['停賣 1,310']);assert.equal(paint(null,candles).dashes[0],'');
  // Icebergs run from the first to the latest fill, below a resting bid and above a resting offer.
  const rest={ms:base+1000,end:base+2500};
  out=paint([ice(1,{...rest,lo:99995,hi:99995})]);assert.deepEqual(out.points[0],[[40,410],[100,410]]);assert.deepEqual(out.texts.map(t=>t[0]),['冰買? 48']);assert.equal(out.dashes[0],'3,3');assert.deepEqual(out.fills,['#buy']);
  out=paint([ice(1,{...rest,side:'A',lo:100005,hi:100005})]);assert.deepEqual(out.points[0],[[40,190],[100,190]]);assert.deepEqual(out.texts.map(t=>t[0]),['冰賣? 48']);assert.deepEqual(out.fills,['#sell']);
  // Grouped rows use the row the footprint puts that price in. Candles use the exact price.
  assert.equal(paint([ice(1,{...rest,lo:99999,hi:99999})],view({grid:4})).points[0][0][1],390);
  assert.equal(paint(null,view({grid:4,compact:true})).points[0][0][1],322);
  // Events off the visible time or price range are skipped.
  for(const patch of [{ms:base-9000,end:base-8000},{ms:base+10000,end:base+10000},{lo:200000,hi:200001},{lo:5,hi:6}])
    assert.equal(paint([event(1,{native:true,...patch})]).points.length,0,JSON.stringify(patch));

  // Similar neighbours share one mark. A click walks through the group, then closes.
  const same=n=>event(n,{ms:base+2500+n,end:base+2500+n,hi:100005,qty:100+n});
  out=paint([same(3),same(2),same(1),event(4,{ms:base+3000,end:base+3000,hi:100005})]);
  assert.equal(out.points.length,4);assert.deepEqual(out.texts.map(t=>t[0]),['掃買 120','掃買 103 +2']);
  const group=()=>paint(null).targets.find(t=>t.l<=100&&t.r>=100&&t.t<=188&&t.b>=188),seen=[];
  for(let i=0;i<4;i++){group().action();seen.push(context.document.getElementById('ritMboDetail').hidden?null:/(\d+) 口/.exec(p.$('ritMboDetail').html)[1])}
  assert.deepEqual(seen,['103','102','101',null]);
  // A stop chain and a sweep at one spot keep their prices and show both symbols. The larger label is nearer.
  out=paint([event(2,{...middle,hi:100005}),stop(1,{...middle,side:'B',lo:100001,hi:100005})]);
  assert.deepEqual(out.points.filter(v=>v.length===2),[[[100,290],[100,190]],[[100,290],[100,190]]]);
  assert.deepEqual(out.points.filter(v=>v.length===3).map(v=>v[0][1]),[181,190]);
  assert.deepEqual(out.texts.map(t=>t[0]),['停買? 1,310','掃買 120']);assert(out.texts[0][2]>out.texts[1][2]);
  // Whatever arrives, unselected text covers no bar and no other text, and stays inside the plot.
  let seed=7;const pick=n=>(seed=seed*16807%2147483647)%n,make=[event,ice,stop];
  for(let round=0;round<40;round++)for(const g of [view(),candles]){
    out=paint(Array.from({length:40},(_,i)=>{const lo=99990+pick(20),ms=base+pick(9990);
      return make[pick(3)](40-i,{side:'AB'[pick(2)],ms,end:ms,lo,hi:lo+pick(5),qty:1+pick(3000),native:!pick(2)})}),g);
    const all=[...out.boxes,[0,g.y(100005)-(g.compact?2:10),200,g.compact?204:220]];
    for(const [i,[x,y,w,h]] of out.boxes.entries()){
      assert(x>=0&&x+w<=g.edge&&y>=0&&y+h<=g.bottom);
      for(const [a,b,c,d] of all.slice(i+1))assert(x>=a+c||x+w<=a||y>=b+d||y+h<=b,'covered text');
    }
  }
  // The chosen event always has its full label, inside the plot.
  out=paint([event(1,{...middle,lo:99999,hi:100001}),ice(2,{...rest,native:true})]);
  assert.equal(out.texts.length,0);p.$('ritMboList').onclick({target:p.$('ritMboList').kids[0]});
  out=paint(null);assert.deepEqual(out.texts.map(t=>t[0]),['冰山 被動買 48 · ATAS 標註']);assert(out.boxes[0][1]>330&&out.boxes[0][1]+16<600);

  // The list brings an event into view only if it is outside the plot. Closing it leaves the chart alone.
  context.fp={g:view(),step:9,centre:9};p.calls.length=0;
  const click=i=>p.$('ritMboList').onclick({target:p.$('ritMboList').kids[i]});
  click(1);assert.deepEqual(p.calls,['paint']);assert.equal(context.fp.step,9);
  click(1);assert.deepEqual(p.calls,['paint','paint']);
  p.push(rows,{cursor:1,...feed([event(9,{ms:base+20000,end:base+20000,lo:100300,hi:100301})])});p.calls.length=0;click(0);
  assert.deepEqual(p.calls,[['right',first+5,200],'paint']);assert.equal(context.fp.step,null);assert.equal(context.fp.centre,null);
  // A change without a print still redraws, an identical push does not.
  const push=qty=>{p.calls.length=0;p.push(rows,{cursor:1,...feed([ice(9,{qty})])});return p.calls.includes('draw')};
  assert.deepEqual([push(50),push(50),push(51)],[true,false,true]);
}
function partialWarmup(blank){
  for(const duration of [59000,61000]){
    const p=page(blank,'NQ'),rows=book(4);
    let cursor=0;
    function frame(dt,epoch){
      p.wait(dt);
      const at=p.now(),audit={at,rawSeq:0,nativeSeq:0,raw:[],native:[]};
      p.push(rows,{chartMs:at,epoch,ticks:[[++cursor,at-5,100000,1,'B']],cursor,
        ...feed([],{audit,prints:cursor,active:cursor})});
    }
    frame(0,1);
    for(let t=0;t<duration;t+=400)frame(400,1);
    assert(p.read('ritAudit.readyAt'));
    for(let i=0;i<6;i++)frame(400,2);
    const credit=duration>60000;
    assert.equal(p.read('ritAudit.restored'),credit);
    assert.equal(p.read('ritAuditHealth.partialRestores'),Number(credit));
    assert.equal(p.read('ritAudit.scoreFrom'),p.now()+(credit?60000:120000));
    assert.equal(p.read('ritAudit.trades'),0);
    if(credit){
      p.wait(600);assert(dead(p));frame(100,2);
      assert.equal(p.read('ritAudit.scoreFrom'),p.now()+60000,'a pause earns no warm-up credit');
      for(let i=0;i<6;i++)frame(400,3);
      assert.equal(p.read('ritAudit.restored'),false,'no chain of unfinished seeds');
    }
  }
}
function auditRecovery(blank){
  const p=page(blank,'NQ'),rows=book(40),start=p.now();
  let cursor=0;
  function send(delta,patch={},print=false){
    p.wait(delta);
    const at=p.now(),ticks=print?[[++cursor,at-5,100000,1,'B']]:[];
    const audit={at,raw:[],native:[],rawSeq:0,nativeSeq:0};
    p.push(rows,{cursor,ticks,...feed([],{audit,prints:cursor,active:cursor}),...patch});
  }
  send(0);
  for(let i=0;i<130;i++)send(1000,{},true);
  const ready=p.read('ritAudit.readyAt');
  assert(ready);
  const chart=()=>({chartMs:p.now()});
  const idle=page(blank,'NQ');
  idle.push(rows,{seen:0,...feed([],{audit:{at:idle.now(),raw:[],native:[],rawSeq:0,nativeSeq:0}})});
  assert.equal(idle.read('ritAuditHealth.sourceAgeMs'),null);
  assert.equal(idle.read('ritAuditHealth.lastDelay'),'snapshot');
  send(0,chart());
  const frames=p.read('ritAudit.frames');
  send(180,{chartMs:p.now()});
  assert.equal(p.read('ritAudit.frames'),frames,'one chart image is only one observation');
  p.wait(320);
  assert(dead(p));assert.equal(p.read('ritAudit'),undefined);
  assert.equal(p.read('ritHeld.readyAt'),ready);
  send(120,chart(),true);
  assert(!dead(p));assert.equal(p.read('ritAudit.first'),start);
  assert.equal(p.read('ritAudit.scoreFrom'),p.now()+1000);
  send(150,{chartMs:p.now()-380});
  assert(dead(p));assert.equal(p.read('ritHeld.first'),start);
  send(100,chart());assert.equal(p.read('ritAudit.readyAt'),ready);
  assert.equal(p.read('ritAuditHealth.chartWatch'),1);
  assert.equal(p.read('ritAuditHealth.chartPush'),1);
  const pending={status:'買賣簿同步中',rows:[],image:false,bbo:{}};
  send(100,pending);
  assert(dead(p));assert.equal(p.read('ritAudit'),undefined);
  send(300);
  assert.equal(p.read('ritAudit.first'),start,'brief unchanged settling must not discard the warm baseline');
  assert.equal(p.read('ritAudit.readyAt'),ready);
  assert(live(p));
  assert.equal(p.read('ritAudit.scoreFrom'),p.now()+1000);
  assert.equal(p.read('ritAuditHealth.resumed'),3);
  for(let i=0;i<10;i++)send(1000,{},true);
  // Simulate a new book on the same contract. A single good frame or
  // repeated heartbeats are not enough to start yet another warm-up.
  const image={epoch:2};
  send(300,image);
  const seen=p.now()/1000;
  for(let i=0;i<2;i++)send(1000,{...image,seen});
  assert.equal(p.read('ritAudit'),undefined);
  send(100,image);
  assert.equal(p.read('ritAudit.restored'),true);
  assert.equal(p.read('ritAudit.scoreFrom'),p.now()+60000);
  assert.equal(p.read('ritAudit.trades+ritAudit.native.size+ritAudit.local.size+ritAudit.mbp.length'),0);
  assert.equal(p.read('ritAudit.readyAt'),0);
  for(let i=0;i<3;i++)send(1000,image,true);
  assert(p.read('ritAudit.readyAt')>ready);
  // A second break in the recovery minute cannot renew the cache.
  send(100,{...image,...pending},true);
  assert.equal(p.read('ritAudit'),undefined);
  assert.equal(p.read('ritHeld'),undefined);
  for(let i=0;i<3;i++)send(1000,image);
  assert.equal(p.read('ritAudit.restored'),false);
  for(let i=0;i<130;i++)send(1000,image,true);
  send(100,{...image,...pending});p.wait(16000);
  for(let i=0;i<3;i++)send(1000,image);
  assert.equal(p.read('ritAudit.restored'),false);
  assert.equal(p.read('ritAudit.scoreFrom'),p.now()+120000);
  for(let i=0;i<130;i++)send(1000,image,true);
  for(let i=0;i<3;i++)send(1000,{symbol:'NQM7',epoch:3});
  assert.equal(p.read('ritAudit.restored'),false);
  assert.equal(p.read('ritAuditHealth.restored'),1);
  assert.equal(p.read('ritAuditHealth.resumed'),3);
  const priorTimeout=p.read('ritAuditHealth.holdTimeout');
  send(0,{symbol:'NQM7',epoch:3,...chart()});
  p.wait(501);assert(p.read('ritHeld'));
  p.wait(1000);assert.equal(p.read('ritHeld'),undefined);
  assert.equal(p.read('ritAuditHealth.holdTimeout'),priorTimeout+1);
}
// The chart depth is late while orders and trades are not.
function lateDepth(blank){
  const settling={status:'買賣簿同步中',image:false,bbo:{}};
  function open(seconds=130){
    const p=page(blank,'NQ'),rows=book(40);
    let cursor=0,chart=0;
    const raw=[];
    const send=(dt,{fresh=true,prints=1,patch={},shape=rows}={})=>{
      p.wait(dt);
      const at=p.now();
      if(fresh)chart=at;
      const ticks=Array.from({length:prints},(_,i)=>[++cursor,at-5,100000+i,1,'B']);
      p.push(shape,{cursor,ticks,clocks:prints?ticks.map((_,i)=>[0,(at-5)*1000+i*10]):undefined,chartMs:chart,
        ...feed([],{audit:{at,raw,native:[],rawSeq:raw.length,nativeSeq:0},prints:cursor,active:cursor}),...patch});
      return at;
    };
    send(0,{prints:0});
    for(let i=0;i<seconds*2.5;i++)send(400);
    assert(p.read('ritAudit'));
    return {p,send,raw,lose:n=>cursor+=n};
  }
  const first=p=>p.read('ritAudit?.first');
  // Both forms of a late image, each with prints: an old capture, and the book the gateway hides.
  for(const late of [{},{shape:[],patch:settling}]){
    const {p,send,raw}=open(),start=first(p),ready=p.read('ritAudit.readyAt'),trades=p.read('ritAudit.trades');
    const scored=p.read('ritAudit.scoreFrom');
    p.context.seen=[];
    p.read('const push0=ritAudit.decoder.trade;ritAudit.decoder.trade=x=>{seen.push([!!x.breakBefore,x.ts]);push0(x)}');
    send(200);
    for(const dt of [520,240,240,240]){
      send(dt,{fresh:false,prints:2,...late});
      assert(dead(p));assert.equal(p.read('ritAudit'),undefined);assert.equal(p.read('ritHeld.first'),start);
    }
    raw.unshift(event(1,{ms:p.now(),end:p.now(),native:false}));
    const back=send(240,{prints:1});
    assert(!dead(p));
    assert.equal(first(p),start,'the numbered tape never stopped');
    assert.equal(p.read('ritAudit.readyAt'),ready);
    assert.equal(p.read('ritAudit.trades'),trades+1+8+1,'every print once');
    assert(back+1000>scored);assert.equal(p.read('ritAudit.scoreFrom'),back+1000,'nothing from the pause is scored');
    assert(p.read('[...ritAudit.local.values()].every(e=>e.end<ritAudit.scoreFrom)'));
    assert.deepEqual(p.context.seen.filter(v=>v[0]).length,1);
    assert.equal(p.read('ritAuditHealth.carried'),1);
    assert.equal(p.read('ritAuditHealth.stale+ritAuditHealth.depth+ritAuditHealth.sequence+ritAuditHealth.clock'),0);
    assert.equal(p.read('ritKept.ticks.length'),0);
  }
  // The time without depth never counts as warm-up.
  {
    const {p,send}=open(30),due=p.read('ritAudit.scoreFrom'),last=p.now();
    send(600,{fresh:false});send(600,{fresh:false});
    const back=send(200);
    assert.equal(p.read('ritAudit.scoreFrom'),due+back-last);
  }
  // A print missing from the pause, more than 1.5 s, or a lagging source ends the segment.
  {
    const {p,send,lose}=open(),start=first(p);
    send(600,{fresh:false});lose(1);send(200,{fresh:false,prints:0});
    assert.equal(p.read('ritHeld.first'),start);
    send(200,{prints:0});
    assert.equal(p.read('ritAudit'),undefined);assert.equal(p.read('ritAuditHealth.lastReset'),'sequence');
  }
  {
    const {p,send}=open();
    for(let i=0;i<9;i++)send(240,{fresh:false});
    assert.equal(p.read('ritHeld'),undefined);assert.equal(p.read('ritAudit'),undefined);
    assert.equal(p.read('ritKept.ticks.length'),0);assert.equal(p.read('ritAuditHealth.holdTimeout'),1);
    assert(p.read('ritBaseline'),'the baseline keeps its separate 15 s limit');
  }
  {
    const {p,send}=open(),now=p.now();
    send(200,{patch:{status:'時效待核',seen:(now-3200)/1000}});
    assert.equal(p.read('ritHeld'),undefined);assert.equal(p.read('ritAudit'),undefined);
    assert.equal(p.read('ritAuditHealth.stale'),1);
  }
  console.log('PASS late chart depth: hidden at once, resumed only with every print, never scored or counted as warm-up');
}
// The gateway repeats its last frame once a second while the bridge is silent.
function stalledFrames(blank){
  for(const [ahead,kept] of [[0,true],[400,false]]){
    const p=page(blank,'NQ'),rows=book(40);
    let cursor=0,last;
    const send=dt=>{
      p.wait(dt);const at=p.now();
      last={cursor,chartMs:at,seen:at/1000,...feed([],{audit:{at,raw:[],native:[],rawSeq:0,nativeSeq:0},prints:cursor+1,active:cursor+1})};
      p.push(rows,{...last,cursor:++cursor,ticks:[[cursor,at-5,100000,1,'B']]});
      last.cursor=cursor;
    };
    for(let i=0;i<330;i++)send(400);
    for(let i=0;i<2;i++){for(let t=0;t<1000;t+=250)p.wait(250);p.push(rows,last)}
    assert(dead(p));assert.equal(p.read('ritAudit'),undefined);assert.equal(p.read('ritHeld'),undefined);
    if(ahead)p.push(rows,{...last,mbo:{...last.mbo,audit:{...last.mbo.audit,at:p.now()+ahead}}});
    assert.equal(!!p.read('ritBaseline'),kept);
    for(let i=0;i<6;i++)send(400);
    assert.equal(p.read('ritAudit.restored'),kept,ahead+' ms');
    assert.equal(p.read('ritAudit.scoreFrom'),p.now()+(kept?60000:120000));
    assert.equal(p.read('ritAudit.trades+ritAudit.mbp.length'),0);
  }
  console.log('PASS a repeated late frame keeps the 15 s baseline, a clock ahead does not');
}
function audit(blank){
  const p=page(blank,'NQ'),rows=book(40),base=p.now(),a={raw:[],native:[],at:base,rawSeq:0,nativeSeq:0};
  let cursor=0,annotated=0;
  function send(delta,ticks=[],clocks){
    p.wait(delta);a.at=p.now();
    const prints=ticks.map(([price,q,side])=>[++cursor,a.at-5,price,q,side]);
    p.push(rows,{ticks:prints,clocks,cursor,...feed([],{active:cursor,prints:cursor,annotated,audit:a})});
  }
  const status=()=>says(p,'ritAuditStatus'),table=()=>p.$('ritAuditRows').html;
  const select=v=>{p.$('ritAuditPair').value=v;p.$('ritAuditPair').onchange()};
  send(0);
  assert.match(status(),/暖機/);
  const depth=p.read('ritAudit.decoder.depth');
  p.context.probe={};
  p.read('const originalTrade=ritAudit.decoder.trade,originalDepth=ritAudit.decoder.depth;ritAudit.decoder.trade=x=>{probe.trade=x;originalTrade(x)};ritAudit.decoder.depth=x=>{probe.depth=x;originalDepth(x)}');
  for(let i=0;i<127;i++)send(1000,[[100000,1,i%2?'A':'B']]);
  assert.equal(typeof depth,'function');
  assert.deepEqual(Object.keys(p.context.probe.trade).sort(),['price','qty','side','ts']);
  const d=p.context.probe.depth;
  assert.deepEqual([d.bids.length,d.asks.length,d.bids[0][0],d.asks[0][0]],[10,10,24999.75,25000]);
  assert(d.bids.concat(d.asks).every(r=>r.length===2));
  select('native');assert.match(status(),/暫無 ATAS/);select('raw');
  const ms=p.now()+995;
  a.rawSeq=1;a.raw=[event(1,{ms,end:ms,lo:100000,hi:100008,qty:12,native:false})];
  send(1000,[[100000,4,'B'],[100004,4,'B'],[100008,4,'B']]);
  send(200,[[100008,1,'A']]);
  annotated=3;a.nativeSeq=1;a.native=[event(1,{ms:ms+100,end:ms+100,lo:100000,hi:100008,qty:15,native:true})];
  send(500);
  for(let i=0;i<8;i++)send(1000);
  assert.equal(p.read('ritAudit.local.size'),1);
  assert.match(table(),/掃單<\/td><td>1<\/td><td>1<\/td><td>1<\/td><td>100.0%/);
  assert.match(table(),/價量<\/td><td>1<\/td><td>1<\/td><td>1/);
  for(const v of ['native','local']){
    select(v);
    assert.match(table(),/掃單<\/td><td>1<\/td><td>1<\/td><td>1/);
    assert.match(table(),/價量<\/td><td>1<\/td><td>1<\/td><td>0/);
  }
  p.$('ritAuditCounts').checked=true;p.$('ritAuditCounts').onchange();
  assert.match(table(),/價量<\/td><td>1<\/td><td>1<\/td><td>0<\/td><td>1<\/td><td>1/);
  p.$('ritAuditCounts').checked=false;p.$('ritAuditCounts').onchange();
  a.native[0].qty=12;send(1000);
  assert.match(table(),/價量<\/td><td>1<\/td><td>1<\/td><td>1/);
  assert.equal(p.read('ritAudit.native.size'),1);
  a.native[0].ms=a.native[0].end=ms-500;a.sweepLinks=[[1,1]];send(1000);
  assert.match(table(),/同單核對.*價量及成交筆數一致 1 筆.*250 ms 的有 1 筆/);
  assert.equal(p.read("isRitFeed({...rit.feed,mbo:{...rit.feed.mbo,audit:{...rit.feed.mbo.audit,sweepLinks:[[1,1],[1,1]]}}},'NQ')"),false);
  a.sweepLinks=[];a.native[0].ms=a.native[0].end=ms+100;send(1000);
  assert.match(table(),/價量及成交筆數一致 0 筆/);
  // Compare both decoders from identical ticks. An unknown side separates runs.
  const stamp=p.now()+995;
  a.nativeSeq=2;
  a.native=[event(2,{ms:stamp,end:stamp,lo:100000,hi:100001,qty:3,native:true})];
  send(1000,[[100000,1,'B'],[100001,2,'B']]);
  send(1000,[[100000,1,'B'],[100000,1,'N'],[100001,2,'B']]);
  for(let i=0;i<8;i++)send(1000);
  select('versions');
  assert(table().includes('F1　舊掃單 66.7% · 新掃單 100.0% · ≥3 口 100.0%'));
  for(const name of ['新掃單','新價量'])assert(table().includes(name+'</td><td>2</td><td>2</td><td>2'));
  for(const name of ['舊掃單','舊價量'])assert(table().includes(name+'</td><td>1</td><td>2</td><td>1'));
  select('raw');assert.equal(p.read('ritAudit.mbp.length'),2);
  const us=(p.now()+995)*1000;
  send(1000,[[100000,2,'B'],[100001,2,'B']],[[us+10,us+20],[us+750,us+30]]);
  send(1000,[[100000,2,'B'],[100001,2,'B']],[[0,us+1000030],[0,us+1000060]]);
  for(let i=0;i<8;i++)send(1000);
  select('grades');
  assert.equal(p.read('ritAudit.fixedSweeps.length'),4);
  assert.equal(p.read('ritAudit.mbp.length'),3);
  assert.equal(p.read('ritAudit.mbp.at(-1).spanUs'),30);
  assert(table().includes('來源 μs 2 · 接收 μs 2'));
  assert(table().includes('固定 1ms</td><td>4'));
  assert(table().includes('自適應</td><td>3'));
  assert(table().includes('降噪</td><td>'+p.read('ritAudit.mbp.filter(e=>e.balanced).length')+'</td>'));
  assert(table().includes('掛量篩選</td><td>'+p.read('ritAudit.mbp.filter(e=>e.confirmed).length')+'</td>'));
  select('native');
  assert(table().indexOf('分筆掃單')>=0&&table().indexOf('分筆掃單')<table().indexOf('降噪掃單'));
  assert(table().includes('精選掃單'));
  a.rawSeq=2;a.raw=[event(2,{ms:p.now(),end:p.now(),native:false})];
  a.sweepLabels=[[2,1]];send(1000);
  a.sweepLabels=[[2,0]];
  for(let i=0;i<7;i++)send(1000);
  select('local');
  assert.match(table(),/未配對掃單 1 筆.*其他 1/);
  assert.equal(p.read("isRitFeed({...rit.feed,mbo:{...rit.feed.mbo,audit:{...rit.feed.mbo.audit,sweepLabels:[[2,8]]}}},'NQ')"),false);
  delete a.sweepLabels;
  assert.equal(p.read("isRitFeed({...rit.feed,clocks:[[0,123]]},'NQ')"),false);
  a.rawSeq=4;a.raw=[ice(4,{ms:a.at,end:a.at,native:false})];send(1000);
  assert.match(status(),/序號/);assert.equal(p.read('ritAudit'),undefined);
  send(1000);assert.match(status(),/暖機/);
  for(let i=0;i<120;i++)send(1000,[[100000,1,'B']]);
  a.rawSeq=5;a.raw=[ice(5,{ms:p.now()+990,end:p.now()+990,native:false,side:'A'})];
  send(1000,[[100000,1,'B']]);
  assert.equal(p.read('ritAudit.local.get(5).side'),'B');
  p.$('ritAuditClear').onclick();assert.equal(p.read('ritAudit'),undefined);
  send(500);p.wait(3100);assert.equal(p.read('ritAudit'),undefined);
  const h={start:1000,end:1000,kind:'sweep',side:'B',lo:1,hi:2,qty:5},match=p.read('auditMatches');
  assert.equal(match([h,h],[h]),1);assert.equal(match([h],[h,h]),1);
  assert.equal(match([h,{...h,hi:1}],[{...h,hi:1},{...h,lo:2}]),2);
  assert.equal(match([h],[{...h,start:1251,end:1251}]),0);
  assert.equal(match([h],[{...h,side:'A'}]),0);
  console.log('PASS locally isolated MBP, independent references, delayed updates, matching, gaps and reset');
}
import('ts-blank-space').then(async({default:blank})=>{
  const sample=page(blank,'NQ',{at:1800000000000,latest:{symbol:'NQH7',observed:1800000000000,
    reason:'預測續漲',refill:.15,speed:12,efficiency:.9},rows:[
    {symbol:'NQH7',kind:'sweep',name:'prediction',n:2,wins:1,sum:4,lag:1100,skipped:3,pending:1,excluded:0},
    {symbol:'NQM7',kind:'sweep',name:'price',n:99,wins:99,sum:100}]});
  sample.read("rit.feed={symbol:'NQH7'}");
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(sample.ids.study.textContent,/預測續漲.*補回 15%.*1\/2 同向.*略過 3/);
  assert.doesNotMatch(sample.ids.study.textContent,/99/);
  assert.equal(page(blank,'NQ').ids.study,undefined);
  const p=page(blank,'NQ'),rows=book(4);
  rows[0][3]=rows[0][4]=null;
  p.push(rows,{chartMs:p.now()});
  assert(rt(p).every(t=>t.includes('RT · MBP 深度＋MBO 逐筆')));
  assert.match(p.$('ritCount').textContent,/逐單量吻合 3 價/);
  p.wait(500);assert(dead(p));
  p.push(rows,{chartMs:p.now()});assert(!dead(p));
  p.push(rows,{chartMs:p.now(),orderMs:p.now()+251,depthMs:p.now()});
  assert(dead(p),'a fresh DOM must not mask an order clock from the future');
  p.push(rows,{chartMs:p.now(),orderMs:p.now(),depthMs:p.now()});assert(!dead(p));
  assert.match(p.$('ritInfo').textContent,/逐單 0 ms.*深度回呼 0 ms.*快照 0 ms/);
  assert.equal(p.read("isRitFeed({...rit.feed,depthMs:rit.feed.chartMs+1},'NQ')"),false);
  retention(blank);ladder(blank);expiry(blank);others(blank);liveScenarios(blank);forwardBook(blank);panel(blank);chart(blank);audit(blank);auditRecovery(blank);partialWarmup(blank);lateDepth(blank);stalledFrames(blank);
  console.log('PASS: ATAS X ladder keeps rows, order, scroll and selection; RT expires without a push; MBO panel and marks; Rithmic unchanged');
}).catch(e=>{console.error(e);process.exitCode=1});

function retention(blank){
  const p=page(blank,'NQ'),rows=book(4),t=p.now(),day=Math.floor(t/86400000)*86400000;
  const ticks=Array.from({length:60000},(_,i)=>[i+1,t-60000+i,100000,i%2?1:3,i%2?'A':'B']);
  p.push(rows,{ticks,cursor:60000,totals:[t-60000,90000,30000,0,day,90000,30000,0]});
  p.wait(20);
  p.push(rows,{ticks:[[60001,t,100000,7,'A']],cursor:60001,totals:[t-60000,90000,30007,0,day,90000,30007,0],
    peaks:[[99999,'B',70]]});
  assert.equal(p.read('r.trades.length'),60000);
  assert.equal(p.read('r.cvd'),59993);assert.equal(p.read('r.volume'),120007);
  assert.equal(p.read('r.previousCvd'),3);assert.equal(p.read('r.previousVolume'),3);
  assert.equal(p.read('rit.frames[0].spikes.get(99999)[2]'),70);
  assert.equal(p.read('rit.rows.find(v=>v[0]===99999)[2]'),7);
  // A fresh Worker receives the retained tail again, including already seen trades.
  const reconnect=()=>{p.worker().onerror();p.read('ritConnect(rit.serial)')};
  reconnect();
  const tail=ticks.map(([seq,...rest])=>[seq+2,...rest]);
  p.push(rows,{ticks:tail,cursor:60002});
  assert.equal(p.read('ritMissed'),0);
  assert.equal(p.read('r.trades.length'),60000);
  reconnect();
  p.push(rows,{ticks:[[60006,t,100000,2,'B']],cursor:60006});
  assert.equal(p.read('ritMissed'),3);
  const late=page(blank,'NQ');
  late.push(rows,{ticks:[[120001,t,100000,2,'B']],cursor:120001});
  assert.equal(late.read('ritMissed'),0);
  late.push(rows,{epoch:2,ticks:[[130001,t,100000,2,'B']],cursor:130001});
  assert.equal(late.read('ritMissed'),0);
  const slow=page(blank,'NQ');
  const stats={received:3000,batch:3000,lowerBound:true,oldestUs:12000,pending:0,record:'off'};
  slow.push(rows,{stats,sent:t});
  assert.equal(slow.read('ritTimings.age.length'),0);
  slow.worker().onerror();slow.read('ritConnect(rit.serial)');
  slow.push(rows,{stats:{...stats,batch:0,lowerBound:false,oldestUs:null},sent:t});
  assert.match(slow.$('ritPerf').textContent,/累計 1 批超出量測窗/);
  slow.push(rows,{ticks:[[4,t,100000,1,'B']],cursor:4});
  assert.equal(slow.read('ritMissed'),3); // A known empty book is different from a late join.
  slow.read('ritSelect()');
  assert.equal(slow.read('ritOverWindow'),0);
  slow.push(rows,{ticks:[[10,t,100000,1,'B']],cursor:10});
  assert.equal(slow.read('ritMissed'),0);
  p.wait(250);
  p.push(rows,{epoch:2,ticks:[[1,t+270,100000,2,'B']],cursor:1});
  assert.equal(p.read('r.cvd'),2);assert.equal(p.read('r.previousCvd'),0);
  assert.equal(p.read('rit.frames.length'),1);assert.equal(p.read('ritBreak>0&&ritResume>=ritBreak'),true);
  p.wait(300);
  p.push(rows,{epoch:2,ticks:[[9,t+570,100000,2,'A']],cursor:9,totals:[t,50,2,1,day,50,2,1]});
  assert.equal(p.read('ritMissed'),10);assert.equal(p.read('r.cvd'),48);assert.equal(p.read('r.previousCvd'),50);
  p.read(`for(let i=1;i<=2400;i++)ritCollectHeat({image:true,rows:rit.rows},Date.now()+i*250,true,9)`);
  assert.equal(p.read('rit.frames.length'),1800);
  p.read(`for(let i=1;i<=260;i++)ritCollectHeat({image:true,rows:Array(1000).fill(rit.rows[0])},Date.now()+(i+2400)*250,true,9)`);
  assert.equal(p.read('rit.heatRows'),250000);assert.equal(p.read('rit.frames.length'),250);
  const a=page(blank,'NQ');a.push(rows);
  let count=0;
  for(const ms of [1,8,33,100,250])for(const phase of [0,20,40,60,80])for(const ack of [33,500]){
    a.wait(phase+ack);
    const peak=101+count++;
    a.push(rows,{peaks:[[99999,'B',peak]]});
    a.wait(ms);a.push(rows,{peaks:[[99999,'B',7]]});
    assert(a.read('rit.frames.some(f=>f.spikes.get(99999)?.[2]==='+peak+')'));
  }
  a.push(rows,{heatLost:true});assert(a.read('ritHeatLoss>0'));
  console.log('PASS epoch, gap, rolling CVD, 1800 frames / 250k rows and '+count+' pushed peak cases');
}
