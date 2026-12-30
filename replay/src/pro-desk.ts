const priceGroup=()=>Number($('priceGroup').value)||1;
const groupPrice=(p:number)=>Math.floor(p/priceGroup())*priceGroup();
const syncCanvas=$('syncCanvas');
let syncView:{at(pt:Point):{p:number;ms:number};g:PlotView}|null=null;
function setHeatSync(on:boolean){
  paneToggle('syncHeat',$('heatSync'),on);
  $('fpPanel').classList.toggle('withHeat',on);
  if(!on){syncView=null;layers.hover=null}
}
$('syncHeat').onclick=()=>{setHeatSync($('heatSync').hidden as boolean);queueDeskSave();paintFootprint()};
$('priceGroup').onchange=()=>{resetFootprint();layers.dist=null;desk.key=null;draw()};
function drawSyncHeat(g:PlotView,hit:Cell|null){
  if($('heatSync').hidden)return;
  const {c,w,h,label}=layerCanvas(syncCanvas),edge=g.edge;
  const top=Math.ceil(g.centre+g.bottom*g.grid/(2*g.step)),bottom=Math.floor(g.centre-g.bottom*g.grid/(2*g.step));
  const dy=(h-20)/(top-bottom+1),y=(p:number)=>(top-p+.5)*dy,x=(ms:number)=>g.x(ms/g.span);
  const at=(pt:Point)=>({p:Math.round(top+.5-pt.y/dy),ms:Math.floor((g.left+pt.x/g.width)*g.span)});
  syncView={at,g};
  const start=Math.max(r.start||0,g.left*g.span),end=Math.min(r.time,g.right*g.span);
  c.save();c.beginPath();c.rect(0,0,edge,h-20);c.clip();
  gridRenderer.begin(c);
  depthFilter.history(bottom,top,start,end,dy,(p,from,to,color)=>{
    const l=x(from);
    gridRenderer.rect(l,y(p)-dy/2,x(to)-l+.18,Math.max(1,dy*.97),color);
  });
  gridRenderer.flush('heat');
  c.strokeStyle='#d5e6ff99';c.beginPath();
  const trades=r.trades.filter(t=>t.ms>=start&&t.ms<=end);
  for(const t of trades)c.lineTo(x(t.ms),y(t.price));c.stroke();
  for(const t of trades)if(t.qty>=+$('bubble').value){
    c.beginPath();c.arc(x(t.ms),y(t.price),Math.min(10,1+Math.sqrt(t.qty/(live?1e6:1))),0,Math.PI*2);
    c.fillStyle=(t.side==='B'?depthInk.buy:depthInk.sell)+'ed';c.fill();
    c.strokeStyle=depthInk.outline;c.lineWidth=1;c.stroke();
  }
  const m=layers.hover?.m??hit?.m,p=layers.hover?.p??hit?.p;
  const ms=layers.hover?.peerMs??(m==null?null:Math.min(end,(m+.5)*g.span));
  if(ms!=null||p!=null){
    c.strokeStyle='#e6efffce';c.setLineDash([4,3]);c.beginPath();
    if(ms!=null){c.moveTo(x(ms),0);c.lineTo(x(ms),h-20)}
    if(p!=null){c.moveTo(0,y(p));c.lineTo(edge,y(p))}
    c.stroke();
  }
  c.restore();
  for(let p=bottom;p<=top;p+=Math.max(1,Math.ceil(16/dy)))label(fmt(p),edge+6,y(p));
  for(let i=g.from;i<=g.to;i+=Math.max(1,Math.ceil(76/g.width)))label(stamp(i*g.span),g.x(i)+3,h-10);
  let text=r.flow!.depth.size?'同步時間軸 · 原始價位 · Shift 點擊回放':'此段沒有深度 · 僅顯示成交';
  if(ms!=null&&p!=null&&ms<=end&&ms>=start){
    const f=archived?r._frames![HistoryBook._count(r._frameMs!,ms)-1]:null;
    const valid=!live||(!archived?p>=r.low!&&p+1<=r.high!:f&&!f.invalid&&ms-f.ms<=2500&&p>=Math.floor(f.low)&&p<f.high);
    const v=r.flow!.point(p,ms);
    text=precise(ms)+' UTC · '+fmt(p)+' · '+(valid?'買 '+qty(v?.b||0)+' / 賣 '+qty(v?.a||0):'無有效深度');
  }
  $('heatRead').textContent=text;
}
syncCanvas.onpointermove=e=>{
  if(!syncView)return;
  const pt=layerPointer(syncCanvas,e),{p,ms}=syncView.at(pt),g=syncView.g;
  layers.hover=pt.x<g.edge&&ms>=g.bounds[0]&&ms<=g.bounds[1]?{m:Math.floor(ms/g.span),peerMs:ms,p}:null;
  paintFootprint();
};
syncCanvas.onpointerleave=()=>{layers.hover=null;paintFootprint()};
syncCanvas.onclick=e=>{
  if(!layers.hover)return;
  const {peerMs,p}=layers.hover;
  if(e.shiftKey&&canSeek()){layers.hover=null;jump(peerMs!)}else pick(p!);
};
syncCanvas.onwheel=e=>{
  e.preventDefault();if(!fp.g)return;
  const x=Math.min(fp.g.edge,layerPointer(syncCanvas,e).x);
  zoomFpTime(fp.g,Math.exp(-Math.min(160,Math.max(-160,e.deltaY))*.002),x);
  layers.hover=null;refreshFp();
};
$('mboGo').onclick=()=>$('mboLab').scrollIntoView({block:'start'});
$('alertPrefs').onclick=()=>{
  $('alertTools').hidden=!$('alertTools').hidden;
  $('alertPrefs').setAttribute('aria-expanded',String(!$('alertTools').hidden));
};
function drawPulse(){
  const start=r.time-1000,scale=live?1e5:1;
  let n=0,big=0,move=0,level=null;
  for(let i=r.trades.length-1;i>=0&&r.trades[i].ms>start;i--){n++;big=Math.max(big,r.trades[i].qty)}
  const available=!archived||r.hasDepth;
  if(available)for(const [key,v] of r.flow!.recent(start)){
    const delta=v.add-v.drop;
    if(Math.abs(delta)>Math.abs(move)){level=key;move=delta}
  }
  const item=(label:string,value:string,test:boolean)=>'<span class="'+(test?'gold':'muted')+'">'+(test?'● ':'')+label+'　<b>'+value+'</b></span>';
  const active=(id:InputId,v:number)=>$(id).validity.valid&&+$(id).value>0&&v>=+$(id).value;
  $('pulse').innerHTML=item('成交速度',n+' 筆/s',active('speedAlert',n))+
    item('最大單筆',qty(big),active('tradeAlert',big/scale))+
    item('最大掛量淨變動',!available?'無深度':level?sideName(level[0])+' '+fmt(+level.slice(1))+'　'+signed(move):'—',active('depthAlert',Math.abs(move)/scale))+
    '<small>近 1 秒 · '+(live?unit():'口')+' · 減量包含成交</small>';
}
for(const id of ['tradeAlert','speedAlert','depthAlert'] as const)$(id).onchange=drawPulse;
const templateKey=()=>(live?workspace.key:'cme-monitor.desk.v1.'+contract.symbol.match(/^(ES|NQ|GC)/)![0])+'.preset.'+$('presetSlot').value;
$('savePreset').onclick=()=>{
  try{
    const values=snapshotControls();delete values.compareSymbol;
    localStorage.setItem(templateKey(),JSON.stringify({values,sync:!$('heatSync').hidden,panes:panes.map(([,el])=>!$(el).hidden)}));
    $('presetMsg').textContent='已存 '+$('presetSlot').value;
  }catch{$('presetMsg').textContent='儲存失敗'}
};
$('applyPreset').onclick=()=>{
  try{
    const data:{values:Record<string,unknown>;sync?:unknown;panes:unknown[]}|null=JSON.parse(localStorage.getItem(templateKey())!);
    if(!data){$('presetMsg').textContent='此模板尚未儲存';return}
    for(const id of settingIds){
      const el=$(id),v=data.values[id],old=el.value;
      if(el.type==='checkbox'){if(typeof v==='boolean')(el as HTMLInputElement).checked=v}
      else if(typeof v==='string'){el.value=v;if(!el.value||!el.validity.valid)el.value=old}
    }
    setHeatSync(!!data.sync);
    for(const [i,[btn,id]] of panes.entries())paneToggle(btn,$(id),!!data.panes[i]);
    $('fpPanel').classList.toggle('noCvd',cvdCanvas.hidden as boolean);
    resetFootprint();desk.key=null;layers.dist=null;switchPeer();draw();queueDeskSave();
    $('presetMsg').textContent='已套用 '+$('presetSlot').value;
  }catch{$('presetMsg').textContent='無法讀取模板'}
};
$('fullDesk').onclick=async()=>{
  if(document.fullscreenElement){await document.exitFullscreen();return}
  const root=document.documentElement;
  if(root.classList.contains('deskOnly')){root.classList.remove('deskOnly');updateFull();return}
  try{await root.requestFullscreen()}catch{root.classList.add('deskOnly');updateFull()}
};
function updateFull(){
  $('fullDesk').textContent=document.fullscreenElement||document.documentElement.classList.contains('deskOnly')?'退出全螢幕':'全螢幕';
  requestAnimationFrame(()=>{if(stocked)drawChart()});
}
document.addEventListener('fullscreenchange',updateFull);
document.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.altKey||e.metaKey||e.repeat||e.defaultPrevented||$('help').open)return;
  if(e.key==='Escape'&&document.documentElement.classList.contains('deskOnly')){document.documentElement.classList.remove('deskOnly');updateFull();return}
  if((e.target as Element).closest<HTMLElement>('input,textarea,select,[contenteditable]'))return;
  if(e.code==='Space'&&canSeek()&&!(e.target as Element).closest<HTMLElement>('button')){e.preventDefault();$('play').click()}
  if(!coreMode()&&mode==='footprint'&&e.code==='KeyH')$('syncHeat').click();
  if(mode==='footprint'&&e.code==='KeyF')$('fullDesk').click();
});
