// Bind annotations to the feed instance, time and exchange ticks, never to pixels.
const layers={book:null,tool:'pan',gesture:null,hover:null,cvdDrag:null,series:new Map(),dist:null} as unknown as LayerState;
const vpCanvas=$('vpCanvas'),cvdCanvas=$('cvdCanvas');
function bindLayers(){
  if(layers.book!==r){
    if(live&&layers.book?.live){
      workspace.notes.anchor=null;workspace.notes.range=null;workspace.notes.history=[];
    }
    layers.fixed=null;cvdAnchor=null;layers.book=r;layers.notes=workspace.notes;
    layers.selected=-1;layers.dist=null;layers.seriesKey=null;
    cancelLayerGesture();chooseTool('pan');
  }
  const span=+$('span').value;
  const key=[r.trades.length,span,fp.history?.grid,r.month?r.time:0,r.revision].join('/');
  if(key!==layers.seriesKey){
    layers.series=fp.history?.series??cvdSeries(r.trades,span);
    if(r.rit){
      r.quarters=new Map();
      let priorVolume=r.previousVolume??0;
      for(const t of r.trades){
        const b=layers.series.get(Math.floor(t.ms/span)),day=utcDay(t.ms);
        if(!r.quarters.has(day)){
          const [,buy,sell]=r.evicted?.[0]===day?r.evicted:[0,0,0];
          r.quarters.set(day,r.dayBase?.day===day?r.dayBase:
            {priorVolume:priorVolume-buy-sell,priorCvd:b!.open+(r.previousCvd??0)-buy+sell});
        }
        b!.priorVolume??=priorVolume;
        if(t.side!=='N')priorVolume+=t.qty;
        b!.endVolume=priorVolume;
      }
    }
    if(!fp.history&&r.previousCvd)for(const b of layers.series.values()){
      for(const k of ['open','high','low','close'] as const)b[k]+=r.previousCvd!;
    }
    layers.seriesKey=key;
    layers.dist=null;
  }
  layerControls();
}
function layerControls(){
  const {range,history,items}=layers.notes;
  $('undoMark').disabled=!history.length;
  $('deleteMark').disabled=!items[layers.selected];
  $('rangeBar').hidden=!range;
  $('anchorBar').hidden=layers.notes.anchor==null;
  $('drawUndo').disabled=!history.length;
  $('drawDelete').disabled=!items[layers.selected];
  $('drawClear').disabled=!range;
}
function rememberMarks(){
  const n=layers.notes;
  n.history.push({items:n.items.slice(),range:n.range,anchor:n.anchor});
  if(n.history.length>50)n.history.shift();
}
function chooseTool(tool:DrawTool){
  layers.tool=tool;
  for(const b of $('drawChoices').children as HTMLCollectionOf<HTMLElement>){
    b.setAttribute('aria-pressed',String(b.dataset.tool===tool));
    if(b.dataset.tool===tool)$('drawButton').textContent=tool==='pan'?'繪圖 ▾':b.textContent.trim();
  }
  for(const b of $('drawingModes').children as HTMLCollectionOf<HTMLElement>){
    const on=b.dataset.tool===tool;
    b.classList.toggle('active',on);b.setAttribute('aria-pressed',String(on));
  }
}
function cancelLayerGesture(){
  layers.gesture=layers.hover=layers.cvdDrag=null;
}
function removeMark(){
  if(!layers.notes.items[layers.selected])return;
  rememberMarks();layers.notes.items.splice(layers.selected,1);
  layers.selected=-1;layerControls();paintFootprint();
}
$('deleteMark').onclick=removeMark;
$('undoMark').onclick=()=>{
  const n=layers.notes,old=n.history.pop();
  if(!old)return;
  Object.assign(n,old);layers.selected=-1;layerControls();paintFootprint();
};
$('clearRange').onclick=()=>{
  rememberMarks();layers.notes.range=null;layerControls();paintFootprint();
};
function toggleLayer(canvas:HTMLCanvasElement,button:keyof DeskElements,show:boolean){
  canvas.hidden=!show;$(button).setAttribute('aria-pressed',String(show));
  $('fpPanel').classList.toggle('noCvd',cvdCanvas.hidden as boolean);
  fp.mouse=null;cancelLayerGesture();refreshFp();
}
$('toggleVp').onclick=()=>toggleLayer(vpCanvas,'toggleVp',vpCanvas.hidden as boolean);
$('toggleCvd').onclick=()=>toggleLayer(cvdCanvas,'toggleCvd',cvdCanvas.hidden as boolean);
$('drawingModes').onclick=e=>{
  const tool=(e.target as Element).closest<HTMLElement>('button')?.dataset.tool as DrawTool|undefined;
  if(!tool)return;
  if(tool==='range'&&vpCanvas.hidden)toggleLayer(vpCanvas,'toggleVp',true);
  layers.selected=-1;cancelLayerGesture();chooseTool(tool);layerControls();
  fpCanvas.focus({preventScroll:true});paintFootprint();
};
function boxBounds(g:PlotView,b:BoxMark){
  const x1=g.x(b.t1/g.span),x2=g.x(b.t2/g.span);
  return {left:Math.min(x1,x2),right:Math.max(x1,x2),
    top:g.y(Math.max(b.p1,b.p2))-g.step/2,bottom:g.y(Math.min(b.p1,b.p2))+g.step/2};
}
function markAt(g:PlotView,pt:Point):MarkHit|null{
  const items=layers.notes.items,near=(a:number,b:number)=>Math.abs(a-b)<=5;
  for(let i=items.length-1;i>=0;i--){
    const b=items[i];
    if(directed(b.kind)){
      const hit=pathHit(g,b as PathMark,pt);
      if(hit)return {i,...hit};
      continue;
    }
    if(b.kind==='line'){
      if(near(pt.y,g.y(b.p1)))return {i};
      continue;
    }
    const {left,right,top,bottom}=boxBounds(g,b as BoxMark);
    if(pt.x<left-5||pt.x>right+5||pt.y<top-5||pt.y>bottom+5)continue;
    const x=near(pt.x,left)?'t1':near(pt.x,right)?'t2':null;
    const y=near(pt.y,top)?'p2':near(pt.y,bottom)?'p1':null;
    if(x||y)return {i,corner:x&&y?[x,y]:null};
  }
  return null;
}
function layerPoint(g:PlotView,pt:Point):Cell{
  const {m,p}=g.at(pt);
  return {m:Math.max(g.first,Math.min(g.now,m)),p:r.continuous?Math.round((g.centre+(g.bottom/2-pt.y)*g.grid/g.step)*10)/10:p};
}
function beginMark(e:PointerEvent,g:PlotView,pt:Point){
  if(pt.x>=g.edge||pt.y>=g.bottom||e.shiftKey)return false;
  const found=layers.tool==='pan'?markAt(g,pt):null;
  layers.selected=found?.i??-1;layerControls();
  if(!found&&layers.tool==='pan')return false;
  const start=layerPoint(g,pt);
  if(layers.tool==='anchor'){
    rememberMarks();layers.notes.anchor=start.m*g.span;
    chooseTool('pan');layerControls();paintFootprint();return true;
  }
  const original=found?layers.notes.items[found.i]:null;
  layers.gesture={id:e.pointerId,g,start,original,corner:found?.corner,kind:original?.kind??layers.tool as MarkGesture['kind']};
  moveMark(pt);return true;
}
function moveMark(pt:Point){
  // finishMark() stores the preview, whose shape follows d.kind.
  const d=layers.gesture!,{g,start,kind,corner}=d,b=d.original as PathMark|BoxMark|null;
  const curr=layerPoint(g,pt),span=g.span;
  if(kind==='line')d.preview={kind,p1:curr.p};
  else if(directed(kind)){
    const at=(curr.m+.5)*span;
    if(!b)d.preview={kind,t1:(start.m+.5)*span,t2:at,p1:start.p,p2:curr.p};
    else if(corner)d.preview={...b,['t'+corner]:at,['p'+corner]:curr.p} as PathMark;
    else{
      const dt=(curr.m-start.m)*span,dp=curr.p-start.p;
      d.preview={...b,t1:b.t1+dt,t2:b.t2+dt,p1:b.p1+dp,p2:b.p2+dp};
    }
  }
  else if(!b){
    d.preview={kind:kind as 'box'|'range',t1:Math.min(start.m,curr.m)*span,t2:(Math.max(start.m,curr.m)+1)*span,
      p1:Math.min(start.p,curr.p),p2:Math.max(start.p,curr.p)};
  }else if(corner){
    const [tx,py]=corner as BoxCorner;
    const t=tx==='t1'?Math.min(b.t2-1,curr.m*span):Math.max(b.t1+1,(curr.m+1)*span);
    const p=py==='p1'?Math.min(b.p2,curr.p):Math.max(b.p1,curr.p);
    d.preview={...b,[tx]:t,[py]:p};
  }else{
    const dt=Math.max(g.first*span-b.t1,Math.min((g.now+1)*span-b.t2,(curr.m-start.m)*span));
    const dp=curr.p-start.p;
    d.preview={...b,t1:b.t1+dt,t2:b.t2+dt,p1:b.p1+dp,p2:b.p2+dp};
  }
  paintFootprint();
}
function finishMark(e:PointerEvent){
  const d=layers.gesture;
  if(!d||d.id!==e.pointerId)return;
  const n=layers.notes;
  const mark=d.preview as PathMark,empty=directed(d.kind)&&mark.t1===mark.t2&&mark.p1===mark.p2;
  if(!empty&&(!d.original||JSON.stringify(d.original)!==JSON.stringify(d.preview))){
    rememberMarks();
    if(d.kind==='range')n.range=d.preview as RangeMark;
    else if(d.original)n.items[layers.selected]=d.preview as Mark;
    else layers.selected=n.items.push(d.preview as Mark)-1;
  }
  layers.gesture=null;chooseTool('pan');layerControls();paintFootprint();
}
function layerRange():Nullable<RangeMark>{
  return layers.gesture?.kind==='range'?layers.gesture.preview as RangeMark:layers.notes.range;
}
function paintRange(c:Ctx,g:PlotView){
  const range=layerRange();
  if(!range)return;
  const a=g.x(range.t1/g.span),b=g.x(range.t2/g.span);
  c.fillStyle='#a486ff13';c.fillRect(a,0,b-a,g.bottom);
  c.fillStyle='#bda4ffae';
  for(const pos of [a,b-1])c.fillRect(pos,0,1,g.bottom);
}
function paintMarks(c:Ctx,g:PlotView,text:TextPainter){
  const items=layers.notes.items.slice(),d=layers.gesture;
  if(d&&d.kind!=='range')items[d.original?layers.selected:items.length]=d.preview as Mark;
  items.forEach((b,i)=>{
    const active=i===layers.selected||b===d?.preview;
    const color=active?'#ffdf96':'#efa94e';
    c.fillStyle=c.strokeStyle=color;c.lineWidth=active?2:1.25;
    if(directed(b.kind)){drawPath(c,g,b as PathMark,active,text);return}
    if(b.kind==='line'){
      const y=g.y(b.p1);
      c.fillRect(0,y,g.edge,active?2:1);
      c.fillRect(0,y-9,70,18);text(fmt(b.p1),35,y,'#112337',11,true);return;
    }
    const {left,right,top,bottom}=boxBounds(g,b as BoxMark);
    c.fillStyle='#ffbe5d13';c.fillRect(left,top,right-left,bottom-top);
    c.strokeRect(left,top,right-left,bottom-top);
    if(active){
      c.fillStyle=color;
      for(const x of [left,right])for(const y of [top,bottom])c.fillRect(x-3,y-3,6,6);
    }
  });
  const hint={anchor:'點 K 線設定 AVWAP 起點',line:'點擊要標記的價位',box:'拖曳框選時間與價格',range:'左右拖曳選擇首尾 K 線'}[layers.tool as 'anchor'|'line'|'box'|'range'];
  if(hint)$('studyHover').textContent=hint+'　·　Esc 取消';
}
function layerCanvas(el:HTMLCanvasElement):LayerSurface{
  const w=el.clientWidth,h=el.clientHeight,d=window.devicePixelRatio||1;
  if(el.width!==Math.round(w*d)||el.height!==Math.round(h*d)){
    el.width=Math.round(w*d);el.height=Math.round(h*d);
  }
  const c=el.getContext('2d')!;
  c.setTransform(d,0,0,d,0,0);c.fillStyle='#0e1928';c.fillRect(0,0,w,h);
  c.textBaseline='middle';
  function label(t:string|number,x:number,y:number,color='#a6bdd5',align:CanvasTextAlign='left',size=11,max=w){
    c.textAlign=align;c.fillStyle=color;c.font=size+'px Menlo,Consolas,monospace';
    c.fillText(String(t),x,y,max);
  }
  return {c,w,h,label};
}
function drawSideProfile(g:PlotView,hit:Cell|null){
  const range=coreMode()?null:layerRange(),lo=range?.t1??g.from*g.span,hi=range?.t2??(g.to+1)*g.span;
  // The end is exclusive. Millisecond boundaries keep a fixed range unchanged across periods.
  if(r.month&&(g.visible.some(b=>b.pending)||!g.visible.length||r.waiting&&g.to===g.now||g.span<QUARTER&&r.missing.length)){
    layers.dist=null;
    $('studyHover').textContent='VRVP 需完整可視區逐筆 · CVD 依已收完的官方 K 線淨量顯示';
    if(!vpCanvas.hidden){
      const {w,h,label}=layerCanvas(vpCanvas);
      label('VRVP · 待逐筆',w/2,h/2,'#91a7c2','center',11,w-6);
      vpCanvas.setAttribute('aria-label','待逐筆，尚無完整成交分佈');
    }
    return;
  }
  const area=coreMode()?+$('vaPct').value/100:.7;
  if(!layers.dist||layers.lo!==lo||layers.hi!==hi||layers.grid!==g.grid||layers.area!==area){
    layers.grid=g.grid;layers.area=area;
    layers.dist=fp.history?dayProfile(g,range??null,area):rangeProfile(r.trades,1,lo,hi-1,g.grid,area);
    layers.lo=lo;layers.hi=hi;
  }
  const d=layers.dist;
  if(!coreMode()&&layers.notes.range){
    $('rangeInfo').textContent='固定 VP　'+stamp(lo)+' – '+stamp(hi)+' UTC　Vol '+studyQty(d.total)+'　Δ '+studyDelta(d.delta)+'　VWAP '+fmt(d.vwap);
  }
  if(vpCanvas.hidden)return;
  const {w,c,h,label}=layerCanvas(vpCanvas),gold='#ffcd7c';
  c.save();c.beginPath();c.rect(0,0,w,g.bottom);c.clip();
  const hover=r.continuous?null:layers.hover?.p??hit?.p;
  const style=coreMode()?$('vpStyle').value:'volume';
  const [sell,buy]=fpPalettes[$('fpColors').selectedIndex];
  let maxDelta=1;
  if(style==='delta')for(const v of d.levels.values())maxDelta=Math.max(maxDelta,Math.abs(v.delta));
  for(const [p,row] of d.levels){
    const y=g.y(p),top=y-g.step/2;
    if(top+g.step<0||top>g.bottom)continue;
    const len=(w-6)*row.volume/d.max;
    const height=Math.max(.5,g.step-1),inside=p>=d.val&&p<=d.vah;
    if(style==='volume'){
      c.fillStyle=p===d.poc?'#ab7733':inside?'#32629a':'#233c57';
      c.fillRect(0,top,len,height);
    }else{
      c.globalAlpha=inside?.5:.23;
      if(style==='split'){
        let left=0;
        for(const [side,color] of [['sell',sell],['buy',buy],['unknown','#a2aec2']] as const){
          const width=len*row[side]/row.volume;
          c.fillStyle=color;c.fillRect(left,top,width,height);left+=width;
        }
      }else{
        c.fillStyle=row.delta>0?buy:sell;
        c.fillRect(w/2,top,(w/2-2)*row.delta/maxDelta,height);
      }
      c.globalAlpha=1;
      if(p===d.poc){c.strokeStyle=gold;c.lineWidth=1.3;c.strokeRect(.7,top,w-1.4,height)}
      if(p===d.val||p===d.vah){c.fillStyle='#96c9ff';c.fillRect(0,top,3,height)}
    }
    if(g.step>=13)label(style==='delta'?studyDelta(row.delta):qty(row.volume),w-6,y,p===d.poc?gold:'#eaf2ff','right',11,w-10);
  }
  if(hover!=null){
    c.fillStyle='#dbeafe24';c.fillRect(0,g.y(hover)-g.step/2,w,g.step);
    const row=d.levels.get(hover);
    if(layers.hover?.p!=null)$('studyHover').textContent=(coreMode()?'VRVP '+fmt(hover)+'　主賣 '+studyQty(row?.sell||0)+' × 主買 '+studyQty(row?.buy||0):'VP '+fmt(hover))+'　量 '+studyQty(row?.volume||0)+'　Δ '+studyDelta(row?.delta||0);
  }
  if(coreMode()&&hover==null)$('studyHover').textContent='VRVP '+$('vaPct').value+'%　量 '+studyQty(d.total)+'　Δ '+studyDelta(d.delta)+'　·　可視 K 線';
  if(!d.total)label('無成交',w/2,g.bottom/2,'#98a9bf','center');
  c.restore();
  c.fillStyle='#293b50';c.fillRect(0,g.bottom,w,1);
  for(const [i,k] of (['vah','poc','val'] as const).entries()){
    if(g.collapsed)break;
    const y=g.bottom+g.footer*(i+.5)/3,color=k==='poc'?gold:'#a4c8fa';
    label(k.toUpperCase(),4,y,color,'left',10);
    label(fmt(d[k]),w-4,y,color,'right',11,w-31);
  }
  vpCanvas.setAttribute('aria-label',(range?'固定':'可視')+'成交分佈，量 '+studyQty(d.total)+'，VAH '+fmt(d.vah)+'，POC '+fmt(d.poc)+'，VAL '+fmt(d.val));
}
// CVD display choices never change the raw series used by recognition.
let cvdAnchor:{book:DeskBook;time:number;volume:number;delta:number}|null=null;
$('cvdReset').onclick=()=>{
  if(!(r.continuous||r.rit)||(r as MonthBook).waiting&&cvdAnchor?.book!==r)return;
  cvdAnchor=cvdAnchor?.book===r?null:{book:r,time:r.time,volume:r.volume,delta:r.cvd};
  paintFootprint();
};
$('cvdBase').onchange=()=>{cvdAnchor=null};
/** buy, sell and reset exist only for sources that offer the CVD base and split controls. */
interface CvdViewBar extends CvdBar {reset?:boolean;buy?:number;sell?:number}
function cvdView(g:PlotView):CvdViewBar[]{
  const mode=$('cvdBase').value,anchor=cvdAnchor?.book===r?cvdAnchor:null;
  const rows:CvdViewBar[]=[];
  let start:{delta:number;volume:number|undefined}|null=null,previousDay:number|undefined;
  for(const b of g.visible){
    const c=layers.series.get(b.m),ms=b.m*g.span;
    if(!c||anchor&&(ms+g.span<=anchor.time||r.time<anchor.time))continue;
    const day=utcDay(ms),session=(r as RithmicBook|MonthBook).quarters!.get(day);
    start??={delta:c.open,volume:c.priorVolume};
    const base=anchor??(mode==='view'?start:mode==='day'&&session?
      {delta:session.priorCvd,volume:session.priorVolume}:{delta:0,volume:0});
    const partial=anchor&&ms<=anchor.time;
    const close=c.close-base.delta,volume=(r.rit?c.endVolume!:c.priorVolume!+b.volume)-base.volume!;
    rows.push({m:b.m,open:partial?0:c.open-base.delta,close,
      low:partial?Math.min(0,close):c.low-base.delta,high:partial?Math.max(0,close):c.high-base.delta,
      pending:c.pending||!!partial,reset:!anchor&&mode==='day'&&day!==previousDay,
      buy:(volume+close)/2,sell:(volume-close)/2});
    previousDay=day;
  }
  return rows;
}
function drawCvd(g:PlotView,hit:Cell|null,buy:string,sell:string){
  if(cvdCanvas.hidden||document.body.classList.contains('panesClosed'))return;
  const {c,w,h,label}=layerCanvas(cvdCanvas);
  const configurable=r.continuous||r.rit;
  const split=configurable&&$('cvdSplit').checked,scale=configurable?$('cvdScale').value:'fit';
  const bars:CvdViewBar[]=configurable?cvdView(g):g.visible.map(b=>layers.series.get(b.m)).filter(b=>b!==undefined);
  const at=layers.hover?.m??hit?.m,bar=at==null?bars.at(-1):bars.find(b=>b.m===at);
  let high=bars.length?Math.max(...bars.map(b=>split?Math.max(b.buy!,b.sell!):b.close)):0;
  let low=bars.length?Math.min(...bars.map(b=>split?Math.min(b.buy!,b.sell!):b.close)):0;
  if(scale==='sym'){high=Math.max(Math.abs(high),Math.abs(low));low=-high}
  if(scale==='zero'){high=Math.max(high,0);low=Math.min(low,0)}
  if(configurable){
    const reset=$('cvdReset'),name=cvdAnchor?.book===r?'取消歸零':'CVD 歸零';
    if(reset.textContent!==name)reset.textContent=name;
    reset.disabled=!!(r as MonthBook).waiting&&cvdAnchor?.book!==r;
  }
  const pad=h<67?5:12;
  const y=(n:number)=>high===low?h/2:pad+(high-n)*(h-2*pad)/(high-low);
  const middle=g.edge+(w-g.edge)/2;
  c.fillStyle='#293b50';c.fillRect(0,0,w,1);
  c.save();c.beginPath();c.rect(0,0,g.edge,h);c.clip();
  for(let m=g.from;m<=g.to;m++){
    if(m%g.timeStride===0){c.fillStyle='#1d2a3d';c.fillRect(Math.round(g.x(m)),0,1,h)}
    if(m===at){c.fillStyle='#aacfff12';c.fillRect(g.x(m),0,g.width,h)}
  }
  if(high>0&&low<0){c.fillStyle='#68809c';c.fillRect(0,y(0),g.edge,1)}
  if(split){
    for(const key of ['buy','sell'] as const){
      c.fillStyle=c.strokeStyle=key==='buy'?buy:sell;c.lineWidth=1.6;
      let prev:CvdViewBar|undefined;
      for(const b of bars){
        const x=g.x(b.m+.5),cy=y(b[key]!);
        if(prev&&!b.reset&&prev.m+1===b.m){
          c.beginPath();c.moveTo(g.x(prev.m+.5),y(prev[key]!));c.lineTo(x,cy);c.stroke();
        }
        c.beginPath();c.arc(x,cy,1.7,0,2*Math.PI);c.fill();prev=b;
      }
    }
  }else{
    let prev:CvdViewBar|null=null;
    for(const b of bars){
      const x=g.x(b.m+.5),cy=y(b.close);
      c.fillStyle=c.strokeStyle=b.close>=b.open?buy:sell;
      if(prev&&!b.reset&&prev.m+1===b.m){
        c.lineWidth=1.8;c.beginPath();c.moveTo(g.x(prev.m+.5),y(prev.close));c.lineTo(x,cy);c.stroke();
      }
      c.beginPath();c.arc(x,cy,h<67?1.7:2.7,0,Math.PI*2);c.fill();prev=b;
    }
  }
  if(!coreMode())paintDivergence(c,g,y,buy,sell);
  if(at!=null){
    const x=r.continuous?plotCursorX(g,hit):g.x(at+.5);c.fillStyle='#cbe0fe88';c.fillRect(x!,0,1,h);
  }
  if(!bars.length)label('無成交',g.edge/2,h/2,'#95aac1','center');
  c.restore();
  c.fillStyle='#132135';c.fillRect(g.edge,1,w-g.edge,h);
  const narrow=w-g.edge<120;
  if(split){
    const value=(n:number)=>r.rit?qty(n):(n/1e8).toLocaleString('en-US',{maximumFractionDigits:3});
    label('買 '+(bar?value(bar.buy!):'—'),middle,h*.3,buy,'center',11,w-g.edge-5);
    label('賣 '+(bar?value(bar.sell!):'—'),middle,h*.7,sell,'center',11,w-g.edge-5);
    cvdCanvas.setAttribute('aria-label',bar?'主買 '+value(bar.buy!)+(r.rit?' 口 · 主賣 ':' BTC · 主賣 ')+value(bar.sell!)+(r.rit?' 口':' BTC'):'無成交');
    return;
  }
  const title=!configurable?'CVD':cvdAnchor?.book===r?'CVD 歸零':({all:'CVD',day:'CVD 日內',view:'CVD 可視'} as Record<string,string>)[$('cvdBase').value];
  label(title,middle,h<67?h*.3:14,'#99baf4','center',11);
  label(bar?studyDelta(bar.close):'—',middle,h<67?h*.7:34,'#f0f6ff','center',h<67?12:14,w-g.edge-6);
  if(bar){
    if(h>=117)for(const [i,k] of (['open','high','low'] as const).entries()){
      label(k[0].toUpperCase()+' '+(bar.pending&&k!=='open'?'—':studyDelta(bar[k])),middle,55+16*i,'#9fb5d0','center',11,w-g.edge-7);
    }
    if(h>=67)label(barTime(bar.m*g.span,g.span,true),middle,h-13,'#93bfff','center',narrow?10:11);
  }
  cvdCanvas.setAttribute('aria-label','CVD '+(bar?barTime(bar.m*g.span,g.span,true)+' '+studyDelta(bar.close):'無成交'));
}
function drawLayers(g:PlotView,hit:Cell|null,buy:string,sell:string){
  if(!r.continuous||!recognition.on())drawSideProfile(g,hit);
  drawCvd(g,hit,buy,sell);
  if(!coreMode()){drawHistogram(g,hit,buy,sell);drawPeer(g,hit,buy,sell)}
}
function layerPointer(canvas:HTMLCanvasElement,e:MouseEvent){
  const box=canvas.getBoundingClientRect();
  return {x:e.clientX-box.left,y:e.clientY-box.top};
}
vpCanvas.onpointermove=e=>{
  const pt=layerPointer(vpCanvas,e);
  layers.hover=pt.y<fp.g!.bottom?{p:fp.g!.at(pt).p}:null;
  requestPlot();
};
vpCanvas.onclick=e=>{
  const pt=layerPointer(vpCanvas,e);
  if(pt.y<fp.g!.bottom)pick(fp.g!.at(pt).p);
};
vpCanvas.onwheel=e=>plotWheel(e,layerPointer(vpCanvas,e),'price');
function startTimeDrag(canvas:HTMLCanvasElement,e:PointerEvent){
  if(!fp.g||e.button!==0||layers.cvdDrag)return;
  plotNavigation.halt();
  const {x}=layerPointer(canvas,e);
  if(x>=fp.g.edge)return;
  canvas.setPointerCapture(e.pointerId);
  layers.cvdDrag={x,g:fp.g,id:e.pointerId};
}
function moveTimeDrag(canvas:HTMLCanvasElement,e:PointerEvent){
  if(!fp.g)return;
  const pt=layerPointer(canvas,e),d=layers.cvdDrag;
  if(d&&d.id===e.pointerId){
    setFpRight(d.g.right+(d.x-pt.x)/d.g.width,d.g.width);
  }
  const g=fp.g,right=fp.right??liveRight(g.now,g.first,g.edge,g.width,g.span);
  const m=d?Math.floor(right-(g.edge-pt.x)/g.width):g.at(pt).m;
  layers.hover=m>=g.first&&m<=g.now&&pt.x>=0&&pt.x<g.edge?{m,x:pt.x}:null;
  requestPlot(!!d);
}
cvdCanvas.onpointerdown=e=>startTimeDrag(cvdCanvas,e);
cvdCanvas.onpointermove=e=>moveTimeDrag(cvdCanvas,e);
cvdCanvas.onwheel=e=>plotWheel(e,layerPointer(cvdCanvas,e),'time');
cvdCanvas.onpointerup=cvdCanvas.onpointercancel=()=>{layers.cvdDrag=null;refreshFp()};
cvdCanvas.onpointerleave=vpCanvas.onpointerleave=()=>{layers.hover=null;requestPlot()};
