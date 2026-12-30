// Drawing geometry is always stored in exchange time and price coordinates.
function directed(kind:string):kind is DirectedKind{return ['segment','ray','infinite','ruler'].includes(kind)}
function pathPoints(g:PlotView,b:PathMark){
  const x=g.x(b.t1/g.span),y=g.y(b.p1),dx=g.x(b.t2/g.span)-x,dy=g.y(b.p2)-y;
  return {x,y,dx,dy};
}
function pathHit(g:PlotView,b:PathMark,pt:Point):{corner?:1|2}|undefined{
  const {x,y,dx,dy}=pathPoints(g,b);
  const near=(a:number,b:number)=>Math.hypot(pt.x-a,pt.y-b)<=6;
  if(near(x,y))return {corner:1};
  if(near(x+dx,y+dy))return {corner:2};
  const t=((pt.x-x)*dx+(pt.y-y)*dy)/(dx*dx+dy*dy);
  if((t<0&&b.kind!=='infinite')||(t>1&&!['infinite','ray'].includes(b.kind)))return;
  if(near(x+dx*t,y+dy*t))return {};
}
function drawPath(c:Ctx,g:PlotView,b:PathMark,active:boolean,text:TextPainter){
  const {x,y,dx,dy}=pathPoints(g,b);
  const extend=1+(Math.hypot(g.edge,g.bottom)+Math.hypot(x,y))/Math.max(.001,Math.hypot(dx,dy));
  const left=b.kind==='infinite'?-extend:0,right=['infinite','ray'].includes(b.kind)?extend:1;
  c.save();
  if(b.kind==='ruler'){
    c.fillStyle=dy<=0?'#32d8ad27':'#ff718629';c.fillRect(x,y,dx,dy);
    c.strokeStyle=dy<=0?'#57dcb6':'#ff8198';c.setLineDash([4,3]);c.strokeRect(x,y,dx,dy);c.setLineDash([]);
    const dp=b.p2-b.p1,minutes=Math.abs(b.t2-b.t1)/60000;
    const str=(dp>0?'+':'')+(r.rit?dp+' ticks  ':dp.toFixed(1)+' USDT  ')+(dp>0?'+':'')+(100*dp/b.p1).toFixed(2)+'%  '+(minutes>=1440?(minutes/1440).toFixed(1)+'d':minutes>=60?(minutes/60).toFixed(1)+'h':minutes+'m');
    c.font='600 11px Menlo,monospace';
    const w=Math.min(g.edge,Math.ceil(c.measureText(str).width)+12);
    const tx=Math.max(w/2,Math.min(g.edge-w/2,x+dx/2)),ty=Math.max(11,Math.min(g.bottom-11,Math.min(y,y+dy)-14));
    c.fillStyle='#142a40';c.fillRect(tx-w/2,ty-10,w,20);
    c.fillStyle='#e9f3ff';c.textAlign='center';c.fillText(str,tx,ty,w-6);
  }
  c.beginPath();c.moveTo(x+dx*left,y+dy*left);c.lineTo(x+dx*right,y+dy*right);c.stroke();
  if(active||b.kind==='ray'){
    c.fillStyle=c.strokeStyle;
    for(const a of [0,1]){c.beginPath();c.arc(x+a*dx,y+a*dy,3,0,2*Math.PI);c.fill()}
  }
  c.restore();
}
$('drawChoices').onclick=e=>{
  const tool=(e.target as Element).closest<HTMLElement>('button')?.dataset.tool as DrawTool|undefined;
  if(!tool)return;
  plotNavigation.halt();cancelLayerGesture();layers.selected=-1;chooseTool(tool);layerControls();
  $('drawMenu').hidePopover();fpCanvas.focus({preventScroll:true});paintFootprint();
};
for(const [id,source] of [['drawUndo','undoMark'],['drawDelete','deleteMark'],['drawClear','clearRange']] as const){
  $(id).onclick=()=>{$(source).click();$('drawMenu').hidePopover()};
}
// Fixed profile stays independent of VRVP. Never fill missing levels using
// candle midpoints or minute VWAP. Reuse verified quarter ladders when possible.
function fixedProfile(book:MonthBook,range:RangeMark,area:number){
  const stop=Math.min(range.t2,book.time+1),start=range.t1;
  if(start<book.start||stop<=start)return null;
  const parts:(Quarter|QuarterPart)[]=[];
  for(let t=quarterAt(start);t<stop;t+=QUARTER){
    const q=book.quarters.get(t),lo=Math.max(t,start),hi=Math.min(t+QUARTER,stop);
    if(!q)return null;
    let part:Quarter|QuarterPart|null|undefined=q;
    if(lo!==t||hi!==t+QUARTER){
      if(lo===t&&hi===book.time+1)part=book.partial;
      else{
        const tape=q.tape??book.tapes.get(utcDay(t));
        if(!tape)return null;
        part=aggregateTicks(tape,lo,hi,0);
        if(!part)continue;
      }
    }
    if(!part?.rows)return null;
    parts.push(part);
  }
  function* levels():Generator<Trade>{
    for(const part of parts)for(const [price,row] of part.rows!){
      if(row.buy)yield {price,ms:part.ms,qty:row.buy,side:'B'};
      if(row.sell)yield {price,ms:part.ms,qty:row.sell,side:'A'};
    }
  }
  return profile(levels(),start,QUARTER,1,area);
}
function drawFixed(c:Ctx,g:PlotView){
  const range=layerRange();
  if(!range){layers.fixed=null;return}
  paintRange(c,g);
  const left=g.x(range.t1/g.span),right=g.x(range.t2/g.span);
  if(right<=0||left>=g.edge||layers.gesture?.kind==='range')return;
  const area=+$('vaPct').value/100,stop=Math.min(range.t2,r.time+1);
  const key=[range.t1,range.t2,stop,area,r.rit?r.revision:(r as MonthBook).complete.size].join('/');
  if(layers.fixed?.key!==key||layers.fixed.book!==r||layers.fixed.revision!==r.revision&&(!layers.fixed.dist||stop===r.time+1)){
    layers.fixed={book:r,key,revision:r.revision,dist:r.rit?rangeProfile(r.trades,1,range.t1,stop-1,1,area):fixedProfile(r as MonthBook,range,area)};
  }
  const d=layers.fixed.dist;
  c.save();c.textAlign='left';c.font='600 10px Menlo,monospace';
  const x=Math.max(0,left),width=Math.min((right-left)*.55,g.edge*.28),end=Math.min(g.edge,right);
  if(d?.total){
    const h=Math.max(1,g.step/g.grid);
    for(const [p,row] of d.levels){
      const y=g.y(p);if(y<0||y>g.bottom)continue;
      const v=width*row.volume/d.max;
      c.fillStyle=p===d.poc?'#ffcd76':p>=d.val&&p<=d.vah?'#b89af5b5':'#918fbb78';
      c.fillRect(x,y-h/2,v,h);
    }
    for(const p of [d.val,d.vah,d.poc]){
      c.fillStyle=p===d.poc?'#ffcf78':'#c5a8ff';
      c.fillRect(x,g.y(p!),end-x,1);
    }
  }
  const note=!d?'FRVP · 待逐筆，請在「資料」載入':!d.total?'FRVP · 無成交':'FRVP  VAH '+fmt(d.vah)+'  POC '+fmt(d.poc)+'  VAL '+fmt(d.val);
  const w=Math.min(g.edge,c.measureText(note).width+12),tx=Math.min(x,g.edge-w);
  c.fillStyle='#201c37f5';c.fillRect(tx,21,w,18);c.fillStyle='#dfcfff';c.fillText(note,tx+5,30,w-10);
  c.restore();
}
