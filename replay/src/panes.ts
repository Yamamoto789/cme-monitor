const hist=$('histCanvas'),compare=$('compareChart');
interface PeerState {
  book:PerpetualBook|null;stop:(()=>void)|null;series:Map<number,FootprintBar>;source?:DeskBook|null;key?:string|null;
}
const peer:PeerState={book:null,stop:null,series:new Map()};
$('compareSpan').innerHTML=$('span').innerHTML;
function paneToggle(id:keyof DeskElements,panel:HTMLElement,on:boolean){
  panel.hidden=!on;$(id).setAttribute('aria-pressed',String(on));
}
function endPeer(){
  peer.stop?.();peer.stop=null;peer.book=null;peer.source=null;peer.series.clear();peer.key=null;
}
function switchPeer(){
  endPeer();
  const eth=live&&!archived&&$('compareSymbol').value==='eth';
  $('compareStatus').textContent=eth?'ETHUSDT · 同步中':(live?coin():contract.symbol)+' · 時間同步';
  if(eth&&!shutdown)$('compareStatus').textContent='已停止 · 請先重新連線';
  if(!coreMode()&&eth&&!$('comparePane').hidden&&mode==='footprint'&&shutdown){
    peer.stop=streamPerpetual((book,msg)=>{
      peer.book=book;$('compareStatus').textContent='ETHUSDT · '+msg;
      if(stocked&&fp.g&&mode==='footprint')paintFootprint();
    },'ETHUSDT');
  }
}
$('toggleHist').onclick=()=>{paneToggle('toggleHist',hist,hist.hidden as boolean);paintFootprint()};
$('toggleCompare').onclick=()=>{
  paneToggle('toggleCompare',$('comparePane'),$('comparePane').hidden as boolean);switchPeer();paintFootprint();
  if(!$('comparePane').hidden)$('comparePane').scrollIntoView({block:'nearest'});
};
$('compareSymbol').onchange=()=>{switchPeer();paintFootprint()};
$('compareSpan').onchange=paintFootprint;
function drawHistogram(g:PlotView,hit:Cell|null,buy:string,sell:string){
  if(hist.hidden)return;
  const {c,w,h,label}=layerCanvas(hist),mid=80;
  const peak=Math.max(1,...g.visible.map(b=>b.volume)),delta=Math.max(1,...g.visible.map(b=>Math.abs(b.delta)));
  const m=layers.hover?.m??hit?.m,b=m!=null?fp.bars.get(m):g.visible.at(-1);
  c.save();c.beginPath();c.rect(0,0,g.edge,h);c.clip();
  c.fillStyle='#2a3a50';for(const y of [0,48,mid])c.fillRect(0,y,w,1);
  for(const bar of g.visible){
    const x=g.x(bar.m+.5),bw=Math.min(48,g.width*.55),v=bar.volume/peak*42;
    c.fillStyle='#5488c7';c.fillRect(x-bw/2,48-v,bw,v);
    c.fillStyle=bar.delta>0?buy:sell;c.fillRect(x-bw/2,mid,bw,-bar.delta/delta*28);
  }
  if(m!=null){c.fillStyle='#cbe0fe99';c.fillRect(g.x(m+.5),0,1,h)}
  c.restore();
  c.fillStyle='#132135';c.fillRect(g.edge,1,w-g.edge,h-1);
  const axis=(w+g.edge)/2;
  for(const [caption,value,y,color] of [['Volume',b?studyQty(b.volume):'—',14,'#aaccff'],['Delta',b?studyDelta(b.delta):'—',68,b?.delta!>0?buy:b?.delta!<0?sell:'#a1b2c5']] as const){
    label(caption,axis,y,'#9db4d2','center');label(value,axis,y+18,color,'center',13,w-g.edge-5);
  }
  hist.setAttribute('aria-label',b?'Volume '+studyQty(b.volume)+' Delta '+studyDelta(b.delta):'無成交');
}
function drawPeer(g:PlotView,hit:Cell|null,buy:string,sell:string){
  if($('comparePane').hidden)return;
  const {c,w,h,label}=layerCanvas(compare);
  const other=$('compareSymbol').value==='eth',book=other?peer.book:r;
  $('compareInfo').textContent='';
  if(!book){label('等待第二商品行情',w/2,h/2,'#a6bdd5','center');return}
  const span=+$('compareSpan').value,key=[span,book.trades.length].join('/');
  if(peer.key!==key||peer.source!==book){
    peer.key=key;peer.source=book;
    // Keep exact perpetual prices in the comparison view, including ETH sub-dollar moves.
    const trades=book.live?book.trades.map(t=>({...t,price:t.exact!})):book.trades;
    peer.series=groupBars(trades,span);
  }
  const start=g.left*g.span,end=g.right*g.span;
  const x=(t:number)=>g.x(t/g.span),duration=span/g.span*g.width;
  const bars=[...peer.series.values()].filter(b=>b.m*span<end&&(b.m+1)*span>start);
  const fmtPx=(n:number)=>book.live?n.toFixed(2):fmt(n);
  if(!bars.length){label('這段時間沒有成交',g.edge/2,h/2,'#a6bdd5','center');return}
  const high=Math.max(...bars.map(b=>b.high)),low=Math.min(...bars.map(b=>b.low));
  const y=(p:number)=>high===low?h/2:18+(high-p)*(h-48)/(high-low);
  c.save();c.beginPath();c.rect(0,0,g.edge,h);c.clip();
  for(const m of [0,.25,.5,.75,1]){
    c.fillStyle='#1d2a3d';c.fillRect(0,y(low+(high-low)*m),g.edge,1);
  }
  const stride=Math.max(1,Math.ceil(78/duration));
  let at=layers.hover?.m??hit?.m;
  const cross=layers.hover?.peerMs??(at!=null?(at+.5)*g.span:null);
  for(const b of bars){
    const l=Math.max(0,x(b.m*span)),right=Math.min(g.edge,x((b.m+1)*span)),cx=(l+right)/2;
    const body=Math.max(1,Math.min(32,(right-l)*.56));
    c.fillStyle=b.close>b.open?buy:b.close<b.open?sell:'#a6b7cc';
    c.fillRect(cx-.6,y(b.high),1.2,Math.max(1,y(b.low)-y(b.high)));
    c.fillRect(cx-body/2,Math.min(y(b.open),y(b.close)),body,Math.max(1.5,Math.abs(y(b.open)-y(b.close))));
    if(b.m%stride===0)label(barTime(b.m*span,span),cx,h-10,'#91a8c3','center',10);
  }
  if(cross!=null){c.fillStyle='#cee4ff99';c.fillRect(x(cross),0,1,h-20)}
  c.restore();
  const b=cross==null?bars.at(-1):peer.series.get(Math.floor(cross/span));
  if(b)$('compareInfo').textContent=barTime(b.m*span,span,true)+'　O '+fmtPx(b.open)+'　H '+fmtPx(b.high)+'　L '+fmtPx(b.low)+'　C '+fmtPx(b.close);
  else $('compareInfo').textContent=stamp(cross!)+'　無成交';
  for(const p of high===low?[low]:[high,(high+low)/2,low])label(fmtPx(p),(g.edge+w)/2,y(p),'#b2c6dd','center',11,w-g.edge-5);
}
for(const canvas of [hist,compare]){
  canvas.onpointerdown=e=>{
    const {x}=layerPointer(canvas,e);
    if(x>=fp.g!.edge||e.button!==0)return;
    canvas.setPointerCapture(e.pointerId);layers.cvdDrag={x,g:fp.g!,id:e.pointerId};
  };
  canvas.onpointermove=e=>{
    const pt=layerPointer(canvas,e),d=layers.cvdDrag;
    if(d&&e.pointerId===d.id){
      setFpRight(d.g.right+(d.x-pt.x)/d.g.width,d.g.width);
      fp.g=fpLayout(fpCanvas.clientWidth,fpCanvas.clientHeight);
    }
    const g=fp.g,m=g!.at(pt).m;
    layers.hover=pt.x<g!.edge&&m>=g!.from&&m<=g!.to?{m,peerMs:(g!.left+pt.x/g!.width)*g!.span}:null;
    paintFootprint();
  };
  canvas.onpointerleave=cvdCanvas.onpointerleave;
  canvas.onpointerup=canvas.onpointercancel=cvdCanvas.onpointerup;
  canvas.onwheel=e=>{
    e.preventDefault();
    zoomFpTime(fp.g!,Math.exp(-Math.min(160,Math.max(-160,e.deltaY))*.002),Math.min(fp.g!.edge,layerPointer(canvas,e).x));
    layers.hover=null;refreshFp();
  };
}
