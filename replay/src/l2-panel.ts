// Price-level observations, not order identity or cancellation attribution.

interface L2View {
  tab:L2Tab;pin:string|null;symbol:string|null;result:L2Result|null;key:string|null;book:DeskBook|null;o?:L2Options;band?:number;
}
const l2View:L2View={tab:'walls',pin:null,symbol:null,result:null,key:null,book:null};
const l2Names:Record<ApproachOutcome,string>={gone:'消失',weakened:'減弱',strengthened:'增強',unchanged:'持平',refilled:'疑似補量',unobserved:'待更新'};
const l2Ms=(n:number)=>n<1000?n+' ms':n<60000?(n/1000).toFixed(1)+' 秒':Math.floor(n/60000)+' 分 '+Math.floor(n%60000/1000)+' 秒';
function clearL2(){
  Object.assign(l2View,{pin:null,book:null,result:null,key:null});
  $('l2Table').replaceChildren();
}
function setupL2(){
  clearL2();
  if(l2View.symbol!==coin()){
    const btc=coin()==='BTCUSDT';
    $('l2Wall').value=String(btc?500:10000);$('l2Big').value=String(btc?100:1000);$('l2Near').value=String(btc?5:.5);
    l2View.symbol=coin();
  }
  $('l2Unit').textContent=unit()+(r.l2?' · 逐批更新':' · 逐筆成交');
}
function l2Options():L2Options{
  const n=(id:InputId|SelectId)=>{const el=$(id);return el.value!==''&&el.validity.valid?Number(el.value):Number((el as HTMLInputElement).defaultValue)};
  return {wallQty:Math.round(n('l2Wall')*100000),bigQty:Math.round(n('l2Big')*100000),
    holdMs:n('l2Hold'),windowMs:n('l2Window'),reactionMs:n('l2Reaction'),near:n('l2Near'),limit:250};
}
function refreshL2(){
  const o=l2Options(),pin=l2View.pin;
  const key=[r.time,pin,...Object.values(o)].join('/');
  if(l2View.book===r&&l2View.key===key)return;
  const center=r.bbo.B??r.trades.at(-1)?.exact??0,band=coin()==='ETHUSDT'?20:80;
  const events:L2Event[]=[];
  for(const ev of r.l2?.events||[]){
    if(ev.ms>r.time)break;
    const changes=ev.changes.filter(([s,p])=>Math.abs(p-center)<=band||(pin&&s+p===pin));
    events.push({...ev,changes});
  }
  // A stale tail cannot establish continued presence or a successful hold.
  if(events.length&&r.time-events.at(-1)!.ms>2500)events.push({ms:r.time,reset:true,changes:[]});
  const result=analyzeL2(events,r.reactionTrades??r._trades!,r.time,o);
  result.walls=result.walls.filter(w=>w.active||w.end!>=r.start!);
  result.absorptions=result.absorptions.filter(a=>a.end>=r.start!||a.end+o.reactionMs>=r.start!);
  result.reactions=result.reactions.filter(t=>t.ms>=r.start!||t.due>=r.start!);
  result.changes=result.changes
    .sort((a,b)=>b.added+b.removed-a.added-a.removed).slice(0,60);
  Object.assign(l2View,{result,book:r,key,o,band});
  drawL2List();
}
function drawL2List(){
  const {tab,result,band,o}=l2View;
  if(!result)return;
  // Each branch below reads only the fields its own tab provides.
  const list=result[tab] as (Omit<L2Wall&L2Absorption&L2Reaction&L2Level,'status'>&{status:string;last:number})[],items=tab==='changes'?list:list.slice(-60).reverse();
  const labels:Record<L2Tab,string[]>={
    walls:['開始 UTC','掛單','價格','持續','峰值','現量／結束','接近後','推算補量'],
    changes:['首次可見','掛單','價格','持續','掛量','增加','減少','淨變化'],
    absorptions:['末筆 UTC','承接方','價格','同價成交','初始掛量','推算補量','反應'],
    reactions:['成交 UTC','主動方','成交價','數量','到期價','價差','方向反應']
  };
  const hints={
    walls:'成交接近前後的掛量變化。消失只代表該側價位歸零，減少可能來自成交、撤單或移價。',
    changes:'依統計窗內總增減量排序，保留窗內歸零的價位。持續時間自掛量連續非零起算。',
    absorptions:'同價成交達大單門檻，有推算補量且反應窗內未成交穿價才列為候選。無法判斷是否同一委託人。',
    reactions:'價差為反應窗結束前最後成交價減大單成交價。主動賣出後下跌列為順向，反應窗未滿不顯示結果。'
  };
  for(const b of $('l2Tabs').children as HTMLCollectionOf<HTMLElement>){
    const active=b.dataset.list===tab;
    b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));
    b.querySelector('b')!.textContent=String(Math.min(result[b.dataset.list as L2Tab].length,60));
  }
  $('l2Hint').textContent=hints[tab];
  $('l2Note').textContent=!r.l2?'依逐筆成交計算 · 最多列 60 筆 · 點列定位至反應窗結束或目前進度':'掛量範圍為現價附近 ±'+band+' USDT · 每頁回溯最多 30 秒 · 牆持續為本觀察段下限 · 最多列 60 筆 · 點列定位';
  const body=items.map(t=>{
    const stampAt=t.ms??t.end??t.since??t.start;
    const clock=precise(t.ms??t.since??(tab==='walls'?t.start:t.end));
    let cells=[clock,'<span class="'+tag(t.side)+'">'+sideName(t.side)+'</span>',fmt(t.price)];
    if(tab==='walls'){
      const a=t.lastApproach;
      cells.push(l2Ms(t.duration),qty(t.peak),t.active?qty(t.qty):t.endReason==='reset'?'重置':t.endReason==='below'?'低於門檻':'歸零',
        a?l2Names[a.outcome]+(a.pending?' ⋯':''):'未接近',a?.refill?qty(a.refill):'—');
    }else if(tab==='changes')cells.push(l2Ms((t.qty?r.time:t.last)-t.since),t.qty?qty(t.qty):'歸零','+'+qty(t.added),'−'+qty(t.removed),signed(t.added-t.removed));
    else if(tab==='absorptions')cells.push(qty(t.traded),qty(t.qtyStart),qty(t.refill),t.status==='held'?'守住候選':t.status==='interrupted'?'中斷':'觀察中');
    else cells.push(qty(t.qty),fmt(t.endPrice),t.change==null?'—':(t.change>0?'+':'')+t.change.toFixed(2),
      t.status==='pending'?'觀察中':t.status==='interrupted'?'中斷':t.follow!>0?'順向':t.follow!<0?'逆向':'持平');
    const at=tab==='changes'?t.last:tab==='walls'?(t.end??t.lastApproach?.lastMs??r.time):
      Math.min(r.time,tab==='reactions'?t.due:stampAt+o!.reactionMs);
    return '<tr data-at="'+at+'" data-price="'+t.price+'" data-side="'+(tab==='reactions'?(t.side==='B'?'A':'B'):t.side)+'"><td>'+cells.join('</td><td>')+'</td></tr>';
  });
  $('l2Table').innerHTML=column(...labels[tab])+(body.join('')||empty('目前沒有符合門檻的事件',labels[tab].length));
}
function renderL2Dom(){
  const {result,pin,o}=l2View;
  if(!result)return;
  if(!r.hasDepth){
    $('dom').innerHTML=empty('此刻無有效 L2 更新',4);
    for(const id of ['flowstats','queue','details','watch'] as const)$(id).textContent='';
    return;
  }
  const raw=r._frames![r.frames!-1].raw!;
  let html=column('買量','買價','賣價','賣量');
  const cell=(s:Side,p:number,v:string)=>'<td data-l2="'+s+p+'" class="'+tag(s)+(pin===s+p?' l2pick':'')+'">'+v+'</td>';
  for(let i=0;i<raw.length;i+=4){
    const [a,aq,b,bq]=raw.subarray(i,i+4);
    html+='<tr>'+cell('B',b,qty(bq))+cell('B',b,fmt(b))+cell('A',a,fmt(a))+cell('A',a,qty(aq))+'</tr>';
  }
  $('dom').innerHTML=html;
  $('flowstats').textContent=precise(r.frameTime!)+' UTC · '+raw.length/4+' 檔 · '+unit()+' · 熱圖 1 USDT / 格';
  const k=pin||'B'+r.bbo.B,level=result.levels.get(k);
  $('queue').innerHTML='<div class="spread"><b class="'+tag(k[0])+'">'+sideName(k[0])+' '+fmt(+k.slice(1))+'</b>'+
    (pin?'<button id="l2Unpin">跟隨買一</button>':'跟隨買一')+'</div>';
  $('details').textContent=level?'持續 '+l2Ms(r.time-level.since)+' · 掛量 '+qty(level.qty)+' '+unit()+
    ' · '+o!.windowMs/1000+' 秒增 '+qty(level.added)+' / 減 '+qty(level.removed):'此側目前沒有可見掛量';
  const rows=result.walls.filter(w=>w.active).sort((a,b)=>b.qty-a.qty).slice(0,30).map(w=>
    '<tr data-l2="'+w.side+w.price+'"><td>'+fmt(w.price)+'</td><td class="'+tag(w.side)+'">'+sideName(w.side)+'</td><td>'+qty(w.qty)+'</td><td>'+l2Ms(w.duration)+'</td></tr>');
  $('watch').innerHTML=column('價位','方向',unit(),'持續')+(rows.join('')||empty('沒有達標的活躍牆',4));
}
function paintL2(c:Ctx,g:PlotView){
  if(!$('l2Marks').checked||!l2View.result)return;
  const {walls,absorptions,reactions}=l2View.result;
  const x=(t:number)=>g.x(t/g.span),y=(p:number)=>g.y(Math.floor(p));
  c.save();c.lineWidth=2;c.globalAlpha=.8;
  for(const w of walls){
    if((w.end??r.time)<g.bounds[0]||w.start>g.bounds[1])continue;
    c.strokeStyle=w.side==='B'?green:red;
    const py=y(w.price)+(w.side==='B'?1:-1)*g.step*.43;
    c.beginPath();c.moveTo(x(Math.max(w.start,r.start!)),py);c.lineTo(x(w.end??r.time),py);c.stroke();
  }
  for(const a of absorptions)if(a.status==='held'){
    c.strokeStyle='#ffce74';c.beginPath();c.arc(x(a.end),y(a.price),5,0,Math.PI*2);c.stroke();
  }
  for(const t of reactions)if(t.status==='done'&&t.follow){
    c.fillStyle=t.follow>0?'#8fcaff':'#ed9dfe';
    const px=x(t.ms),py=y(t.price),d=t.change!>0?-1:1;
    c.beginPath();c.moveTo(px,py+6*d);c.lineTo(px-4,py);c.lineTo(px+4,py);c.fill();
  }
  c.restore();
}
$('l2Tabs').onclick=e=>{
  const b=(e.target as Element).closest<HTMLElement>('[data-list]');if(!b)return;
  l2View.tab=b.dataset.list as L2Tab;drawL2List();
};
$('l2Panel').onchange=e=>{
  if(!l2View.result)return;
  const el=e.target as HTMLInputElement;
  if(!el.checkValidity()||el.value===''){el.value=el.defaultValue}
  draw();
};
$('l2Table').onclick=e=>{
  const row=(e.target as Element).closest<HTMLElement>('[data-at]');if(!row||!l2View.result)return;
  if(r.l2)l2View.pin=row.dataset.side!+row.dataset.price!;
  jump(Math.max(r.start!,+row.dataset.at!));
};
for(const id of ['dom','watch','queue'] as const)$(id).addEventListener('click',e=>{
  if(!r.l2)return;
  const cell=(e.target as Element).closest<HTMLElement>('[data-l2]');
  if(!cell&&(e.target as Element).id!=='l2Unpin')return;
  l2View.pin=cell?.dataset.l2||null;refreshL2();renderL2Dom();
});
