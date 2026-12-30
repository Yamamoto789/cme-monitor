type DetectorName=keyof FlowEvents;
interface DeskState {
  tab:DetectorName;events:FlowEvents|null;anchor:Map<number,AnchoredPoint>|null;sessions:SessionProfile[];
  key?:string|null;book?:DeskBook;sessionKey?:string;sessionBook?:DeskBook;anchorKey?:string;anchorBook?:DeskBook;
}
const desk:DeskState={tab:'divergence',events:null,anchor:null,sessions:[]};
const filters=['eventMin','pivot','windowMs','ticks','refillMs','refills'] as const;
const detectorNames:DetectorName[]=['divergence','absorption','bursts','icebergs'];
const detectorHints:Record<DetectorName,string>={
  divergence:'相鄰轉折點的價格與收盤 CVD 反向。右側 K 線收完才確認。',
  absorption:'高點附近的主動買入後回落，或低點附近的主動賣出後反彈。方向為可能吸收的一方。',
  bursts:'按主動方向、首筆時間和整組價差聚合。列出首次達標時間與截至目前的合計。',
  icebergs:'同價同側的被動成交後反覆補量，可能來自不同訂單。僅為候選，無法確認隱藏量。'
};
function refreshDesk(){
  const span=+$('span').value,params=filters.map(id=>+$(id).value);
  const [minimum,pivot,windowMs,ticks,refillMs,refills]=params;
  const key=[r.pos,r.time,span,priceGroup(),...params].join('/');
  if(desk.key!==key||desk.book!==r){
    desk.key=key;desk.book=r;
    desk.events=detectFlow(fp.bars,layers.series,r.trades,live?null:r.flow!.logs,
      {span,start:r.start||0,time:r.time,pivot,minQty:Math.round(minimum*(live?100000:1)),windowMs,ticks,refillMs,refills});
    for(const b of $('flowTabs').children as HTMLCollectionOf<HTMLElement>){
      const name=b.dataset.detect as DetectorName;
      b.querySelector('b')!.textContent=live&&name==='icebergs'?'—':num(desk.events[name].length);
    }
    renderDetections();
  }
  updateSessions();
}
function renderDetections(){
  const k=desk.tab,span=+$('span').value;
  const unavailable=k==='icebergs'&&live;
  $('detectNote').textContent=unavailable?'Binance 僅提供聚合深度，無逐單 MBO。':detectorHints[k]+'　最近 60 筆 · 點選回看';
  // Each branch below reads only the fields its own detector provides.
  const rows=(desk.events![k] as (DivergenceEvent&AbsorptionEvent&BurstEvent)[]).slice(-60).reverse().map(e=>{
    let desc:string;
    if(k==='divergence')desc=fmt(e.prevP)+' → '+fmt(e.p)+'　CVD '+studyDelta(e.prevCvd)+' → '+studyDelta(e.cvd);
    else if(k==='absorption')desc='主動量 '+studyQty(e.qty)+' · 回退 '+e.retreat+' 格';
    else if(k==='bursts')desc=e.count+' 筆 · '+studyQty(e.qty)+' · '+fmt(e.lo)+'–'+fmt(e.hi);
    else desc='補 '+e.count+' 次 · 配對成交 '+studyQty(e.qty)+' · 起 '+precise(e.firstMs);
    return '<tr data-m="'+e.m+'" data-p="'+e.p+'"><td><button>'+stamp(e.m*span)+'</button></td><td>'+precise(e.ms)+'</td><td class="'+tag(e.side)+'">'+sideName(e.side)+'</td><td>'+fmt(e.p)+'</td><td>'+desc+'</td></tr>';
  });
  $('detectList').innerHTML=column('K 線 UTC','確認 UTC','方向','價位','依據 · '+(live?unit():'口'))+(rows.join('')||empty(unavailable?'此來源不支援':'沒有符合條件的事件'));
}
$('flowTabs').onclick=e=>{
  const btn=(e.target as Element).closest<HTMLElement>('[data-detect]');if(!btn)return;
  desk.tab=btn.dataset.detect as DetectorName;
  for(const b of $('flowTabs').children)b.classList.toggle('active',b===btn);
  renderDetections();
};
$('detectList').onclick=e=>{
  const row=(e.target as Element).closest<HTMLElement>('[data-m]');if(!row)return;
  const m=+row.dataset.m!,p=+row.dataset.p!;
  const event=(desk.events![desk.tab] as (FlowEvent&Partial<DivergenceEvent>)[]).find(t=>t.m===m&&t.p===p);
  const prev=event?.prevM??m,g=fp.g!;
  const width=Math.max(6,Math.min(g.width,g.edge/(m-prev+2)));
  fp.width=width;setFpRight((prev+m+1+g.edge/width)/2,width);
  fp.mouse=fp.step=fp.centre=null;pick(p);fpCanvas.scrollIntoView({block:'center'});
};
$('detSettings').onclick=()=>{
  $('detectOpts').hidden=!$('detectOpts').hidden;
  $('detSettings').setAttribute('aria-expanded',String(!$('detectOpts').hidden));
};
$('detectOpts').onchange=e=>{
  const el=e.target as HTMLInputElement;
  if(el.type==='number'&&(!el.value||!el.validity.valid))el.value=el.defaultValue;
  draw();
};
function paintDivergence(c:Ctx,g:PlotView,cvdY:((cvd:number)=>number)|null,buy:string,sell:string){
  if(!$('markD').checked)return;
  c.save();
  for(const d of desk.events!.divergence){
    if(d.m<g.from||d.prevM>g.to)continue;
    const x=g.x(d.m+.5),y=cvdY?cvdY(d.cvd):g.y(d.p);
    c.strokeStyle=c.fillStyle=d.side==='B'?buy:sell;c.lineWidth=2;
    c.beginPath();c.moveTo(g.x(d.prevM+.5),cvdY?cvdY(d.prevCvd):g.y(d.prevP));
    c.lineTo(x,y);c.stroke();c.beginPath();c.arc(x,y,3,0,2*Math.PI);c.fill();
  }
  c.restore();
}
function paintDetections(c:Ctx,g:PlotView,hit:Cell|null,buy:string,sell:string){
  paintDivergence(c,g,null,buy,sell);
  const notes:string[]=[];
  c.save();
  for(const [key,id,symbol,name] of [['absorption','markA','A','吸收'],['icebergs','markI','I','補量'],['bursts','markB','Σ','聚合']] as const){
    if(!$(id).checked)continue;
    const marked=new Set();
    for(const e of desk.events![key]){
      if(e.m<g.from||e.m>g.to)continue;
      const uid=e.m+'/'+e.p;
      if(marked.has(uid))continue;
      marked.add(uid);
      const x=g.x(e.m+1)-Math.min(10,g.width*.1);
      const y=g.y(e.p)+(key==='absorption'?(e.side==='B'?1:-1)*g.step*.88:0);
      if(hit?.p===e.p&&hit.m===e.m)notes.push(name+' '+studyQty(e.qty));
      if(g.step<12||g.width<66)continue;
      const color=e.side==='B'?buy:sell;
      const left=key==='bursts'?g.x(e.m)+9:x;
      c.fillStyle='#08131f';c.fillRect(left-6,y-6,12,12);
      c.strokeStyle=color;c.lineWidth=1;c.strokeRect(left-6,y-6,12,12);
      c.fillStyle=color;c.font='bold 10px Menlo,monospace';c.fillText(symbol,left,y);
    }
  }
  c.restore();
  if(notes.length){
    const hint=$('studyHover');
    hint.textContent=[hint.textContent===normalHint?'':hint.textContent,...notes].filter(Boolean).join(' · ');
  }
}
function updateSessions(){
  const a=$('euStart').valueAsNumber/60000,b=$('usStart').valueAsNumber/60000;
  if(!(a>0&&a<b&&b<1440))return;
  const day=Math.floor(r.time/86400000);
  const key=[a,b,r.trades.length,day].join('/');
  if(desk.sessionKey===key&&desk.sessionBook===r)return;
  desk.sessionKey=key;desk.sessionBook=r;
  desk.sessions=sessionProfiles(r.trades,r.time,[0,a,b]);
  $('sessionTable').innerHTML=column('時段 UTC','成交量','Delta','VAH','POC','VAL','VWAP')+desk.sessions.map(({t1,t2,dist:d},i)=>{
    const title=['亞洲','歐洲','美洲'][i]+' '+stamp(t1).slice(0,5)+'–'+(i===2?'24:00':stamp(t2).slice(0,5));
    const values=d.total?[studyQty(d.total),studyDelta(d.delta),fmt(d.vah),fmt(d.poc),fmt(d.val),fmt(d.vwap)]:Array(6).fill('—');
    return '<tr><td><button data-session="'+i+'" '+(d.total?'':'disabled')+'>'+title+'</button></td>'+values.map((v,j)=>'<td class="'+(j===3?'gold':j===1?tone(d.delta):'')+'">'+v+'</td>').join('')+'</tr>';
  }).join('');
}
for(const id of ['euStart','usStart'] as const)$(id).onchange=()=>{
  const a=$('euStart').valueAsNumber,b=$('usStart').valueAsNumber;
  if(!(a>0&&a<b)){
    $('sessionNote').textContent='起點需符合 00:00 < 歐洲 < 美洲，已還原時間。';
    for(const [i,k] of (['euStart','usStart'] as const).entries())$(k).value=stamp(desk.sessions[i+1].t1).slice(0,5);
  }else{
    $('sessionNote').textContent='UTC 自訂分段 · 點時段套用至側邊 VP，僅含已收到的成交。';updateSessions();
  }
};
$('sessionTable').onclick=e=>{
  const btn=(e.target as Element).closest<HTMLElement>('button');if(!btn)return;
  const {t1,t2}=desk.sessions[+btn.dataset.session!];
  rememberMarks();layers.notes.range={kind:'range',t1,t2};layerControls();
  toggleLayer(vpCanvas,'toggleVp',true);$('rangeBar').scrollIntoView({block:'start'});
};
function drawAnchor(c:Ctx,g:PlotView,hit:Cell|null){
  const start=layers.notes.anchor;
  if(start==null)return;
  const key=[start,g.span,r.trades.length].join('/');
  if(desk.anchorKey!==key||desk.anchorBook!==r){
    desk.anchor=anchoredSeries(r.trades,g.span,start);desk.anchorBook=r;desk.anchorKey=key;
  }
  const factor=+$('sigma').value,vals=[...desk.anchor!.values()];
  const cursorM=hit?.m??layers.hover?.m;
  const pt=cursorM==null?vals.at(-1):desk.anchor!.get(cursorM);
  $('anchorRead').textContent='AVWAP '+stamp(start)+' UTC　'+(pt?fmt(pt.mean)+(factor?'　'+fmt(pt.mean-factor*pt.sigma)+' – '+fmt(pt.mean+factor*pt.sigma):''):'尚無成交');
  c.save();
  for(const k of factor?[factor,-factor,0]:[0]){
    c.strokeStyle=k?'#91c8ffbb':'#77dfff';c.lineWidth=k?1:2;c.setLineDash(k?[4,3]:[]);
    c.beginPath();
    for(const b of vals)c.lineTo(g.x(b.m+.5),g.y(b.mean+k*b.sigma));
    c.stroke();
  }
  if(vals.length){c.fillStyle='#77dfff';c.beginPath();c.arc(g.x(vals[0].m+.5),g.y(vals[0].mean),4,0,2*Math.PI);c.fill()}
  c.restore();
}
$('sigma').onchange=paintFootprint;
$('clearAnchor').onclick=()=>{rememberMarks();layers.notes.anchor=null;layerControls();paintFootprint()};
