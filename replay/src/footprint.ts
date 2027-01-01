// X is expressed in bar intervals, Y in integer ticks (whole USD buckets for BTC).
// A null right edge follows the feed. A null centre fits the visible bars.
const fpCanvas=$('fpChart');
const fp:FootprintState={bars:new Map(),g:null,mouse:null,drag:null,beforeClick:null,pendingClick:null,right:null,width:null,centre:null,step:null};
function resetFootprint(){
  plotNavigation.reset();
  cancelLayerGesture();
  cancelAnimationFrame(pointerFrame);pointerFrame=0;queuedWheel=null;needsFullPaint=false;
  Object.assign(fp,{g:null,mouse:null,drag:null,beforeClick:null,pendingClick:null,right:null,width:null,centre:null,step:null});
}
// Separate thresholds keep the chart steady during small trackpad reversals.
const candleEnter=72,footprintEnter=88;
function chartDate(ms:number){
  if(!live&&!r.dxSymbol){
    ms+=Date.parse(contract.date+'T00:00:00Z');
  }
  return dateUtc(ms).slice(5);
}
function barTime(ms:number,span:number,detail=false){
  if(span===DAY)return chartDate(ms);
  const time=stamp(ms).slice(0,detail||span<60000?8:5);
  return (span>=3600000||detail&&(r.month||r.time-(r.start||0)>=DAY))?chartDate(ms)+' '+time:time;
}
// Merge displayed rows only. Candles, volume and delta keep the original trades.
function displayBar(bar:FootprintBar,grid:number){
  const rows=new Map();
  for(const [price,level] of bar.rows){
    const p=Math.floor(price/grid)*grid;
    const row=rows.get(p)||{buy:0,sell:0,unknown:0};
    row.buy+=level.buy;row.sell+=level.sell;row.unknown+=level.unknown;
    rows.set(p,row);
  }
  return {...bar,raw:bar.raw??bar,grid,rows,low:Math.floor(bar.low/grid)*grid,high:Math.floor(bar.high/grid)*grid};
}
// Right padding is visual space only. Data, studies and time labels end at now.
function liveRight(now:number,first:number,edge:number,width:number,span:number){
  if(!r.continuous)return now+1;
  const pad=fp.tail??(span===DAY?0:Math.min(58,edge*.065));
  const room=Math.max(0,(now+1-first)*width-edge);
  return now+1+Math.min(room,edge*.42,Math.max(0,pad))/width;
}
function fpLayout(w:number,h:number):PlotView{
  const span=+$('span').value, start=fp.history?.start??(r.start||0), first=Math.floor(start/span);
  const now=Math.floor(r.time/span), edge=w-(live?(r.continuous&&w<520?68:84):73);
  const target=live?151:125;
  const fitDays=span===DAY&&now-first>=5;
  const initial=fitDays?Math.max(5,Math.min(50,edge/(now-first+1))):edge/Math.max(2,Math.round(edge/target));
  const width=Math.min(edge,fp.width||(r.continuous&&recognition.on()&&!fitDays?Math.max(10,Math.min(26,edge/38)):initial));
  const compact=width<(fp.g?.compact?footprintEnter:candleEnter);
  const collapsed=!!r.continuous&&document.body.classList.contains('panesClosed');
  const footer=collapsed?22:r.continuous&&compact&&recognition.on()?50:74;
  const bottom=h-footer;
  const timeStride=Math.max(1,Math.ceil((span>=3600000&&span<DAY?94:span<60000?80:58)/width));
  const count=edge/width, earliest=Math.min(now+1,first+count);
  const right=Math.max(earliest,fp.right==null?liveRight(now,first,edge,width,span):Math.min(now+1,fp.right));
  if(right>=now+1)fp.right=null;
  const left=right-count;
  const x=(m:number)=>(m-left)*width;
  const from=Math.max(first,Math.floor(left+1e-7)),to=Math.min(now,Math.ceil(right-1e-7)-1);
  const bounds:PlotView['bounds']=[Math.max(start,from*span),Math.min(r.time,(to+1)*span)];
  fp.history?.ensure?.(from,to);
  let visible:FootprintBar[]=[];
  for(let m=from;m<=to;m++){
    const b=fp.bars.get(m);
    if(b)visible.push(b);
  }
  const fallback=mid();
  const high=visible.length?Math.max(...visible.map(b=>(compact&&b.raw||b).high)):fallback;
  const low=visible.length?Math.min(...visible.map(b=>(compact&&b.raw||b).low)):fallback;
  const band=!compact&&coreMode()&&!live&&!r.dxSymbol?28:0;
  let grid=priceGroup();
  if(coreMode()&&(r.month||span>=900000)&&$('priceGroup').value==='auto'){
    const room=Math.max(1,Math.floor((bottom-band-8)/16)-3);
    const needed=Math.ceil((high-low)/room);
    if(fp.step!=null&&fp.g)grid=fp.g.grid;
    else if(!compact&&needed>1)grid=[2,4,5,10,20,25,50,100,200,500,1000].find(n=>n>=needed)??needed;
    if(grid>1)visible=visible.map(b=>displayBar(b,grid));
  }
  const padding=r.continuous&&compact?Math.max(16,bottom*.095):8;
  let step=fp.step??Math.min(32,(bottom-band-padding)/((high-low)/grid+3));
  let centre=fp.centre??((high+low)/2+band*grid/(2*step));
  if(r.continuous)({centre,step}=plotNavigation.priceRange(centre,step,grid,bottom,span,left,width,compact));
  const y=(p:number)=>bottom/2+(centre-p)*step/grid;
  const at=(pt:Point)=>({p:Math.round(centre/grid+(bottom/2-pt.y)/step)*grid,m:Math.floor(left+pt.x/width)});
  return {compact,collapsed,footer,timeStride,grid,span,first,now,edge,bottom,width,left,right,x,y,from,to,bounds,visible,step,centre,at};
}
const fpPalettes=[
  ['#ff8498','#49dfc0','#ac3f59','#087961'],
  ['#ffb371','#77c5ff','#a7501f','#246aa7'],
  ['#49dfc0','#ff8498','#087961','#ac3f59']
];
function cellQty(n:number){return live&&n!==0&&Math.abs(n)<500?String(n/100000):qty(n)}
function cellChange(n:number){return (n>0?'+':'')+cellQty(n)}
function paintFootprint(){
  if(pointerFrame){cancelAnimationFrame(pointerFrame);pointerFrame=0}
  needsFullPaint=false;queuedWheel=null;
  const w=fpCanvas.clientWidth,h=fpCanvas.clientHeight;
  if(!stocked||!w||!h)return;
  const d=window.devicePixelRatio||1,c=fpCanvas.getContext('2d')!;
  if(fpCanvas.width!==Math.round(w*d)||fpCanvas.height!==Math.round(h*d)){
    fpCanvas.width=Math.round(w*d);fpCanvas.height=Math.round(h*d);
  }
  c.setTransform(d,0,0,d,0,0);
  const g=fp.g=fpLayout(w,h);
  const {bottom,edge,span,width,now,x,y,step,visible,from,to,compact}=g;
  if(r.continuous)document.body.classList.toggle('candleView',compact);
  const displayType=compact||r.month&&(!visible.length||visible.every(b=>b.pending))?'K 線':'Footprint';
  if($('chartType').textContent!==displayType)$('chartType').textContent=displayType;
  fpCanvas.setAttribute('aria-label',displayType+' 主圖 · 加減鍵縮放，方向鍵平移，Home 重設圖表'+(r.continuous?'，End 回到最新':''));
  const [sell,buy,sellBg,buyBg]=fpPalettes[$('fpColors').selectedIndex];
  const ink='#d8e5f5',sub='#91a7c2',gold='#ffcd7c',line='#1d2a3d';
  const font=+$('fpFont').value,view=$('view').selectedIndex;
  const candles=$('fpOHLC').checked,imb=$('fpImb').checked;
  const profileOn=$('fpVolume').checked,pocOn=$('fpPOC').checked;
  const hit=r.continuous?null:cursorHit(g);
  const trade=r.trades.at(-1),last=r.month?r.lastPrice:compact?(trade?.exact??trade?.price):trade?.price;
  function rect(a:number,b:number,l:number,h:number,color:string){
    c.fillStyle=color;c.fillRect(a,b,l,h);
  }
  function text(t:string,a:number,b:number,color=ink,size=11,bold=false,limit=Infinity){
    c.font=(bold?'600 ':'')+size+'px Menlo,Consolas,monospace';
    if(Number.isFinite(limit)&&c.measureText(t).width>limit)return;
    c.fillStyle=color;c.fillText(t,a,b);
  }
  function dash(a:number,b:number,l:number,k:number,color:string){
    c.beginPath();c.setLineDash([4,4]);c.strokeStyle=color;c.moveTo(a,b);c.lineTo(l,k);c.stroke();c.setLineDash([]);
  }
  c.textAlign='center';c.textBaseline='middle';
  rect(0,0,w,h,'#0a121e');
  rect(0,bottom,w,h-bottom,'#101a29');
  c.save();c.beginPath();c.rect(0,0,edge,h);c.clip();
  r.ritHeat?.(c,g);
  const unified=r.continuous&&recognition.on();
  if(unified){drawSideProfile(g,hit);recognition.background(c,g)}
  if(x(from)>0){
    rect(0,0,x(from),h,'#09111c');
    if(x(from)>155)text('取樣前無資料',x(from)/2,bottom/2,sub,12);
  }
  let lastLabelEdge=-Infinity;
  for(let m=from;m<=to;m++){
    const a=x(m),centre=a+width/2;
    if(m===now)rect(a,0,width,h,'#509afa0c');
    if(!r.continuous&&(layers.hover?.m??hit?.m)===m)rect(a,0,width,h,'#adcffa0b');
    if(m%g.timeStride===0)rect(Math.round(a),0,1,h,line);
    const incomplete=(m===now&&r.time<(m+1)*span-1)||m*span<(fp.history?.start??(r.start||0));
    const label=barTime(m*span,span)+(incomplete?'*':'');
    if(m%g.timeStride===0){
      const half=label.length*3.5,tx=Math.max(half+3,Math.min(edge-half-3,centre));
      if(tx-half>=lastLabelEdge+7){
        text(label,tx,h-12,m===now?'#8dc4ff':sub,11,m===now);
        lastLabelEdge=tx+half;
      }
    }
  }
  const shortDelta=g.footer===50;
  for(const dy of g.collapsed?[0]:shortDelta?[0,29]:compact?[0,48]:[0,24,48])rect(0,bottom+dy,w,1,line);
  const stride=g.grid*Math.max(1,Math.ceil(15/step));
  const firstP=Math.ceil((g.centre-bottom/2/step*g.grid)/stride)*stride;
  const topP=g.centre+bottom/2/step*g.grid;
  for(let p=firstP;p<=topP;p+=stride)rect(0,Math.round(y(p)-step/2),edge,1,'#142031');
  const tint=(n:number)=>n>0?buy:n<0?sell:sub;
  const vol=(row:LevelVolume)=>row.buy+row.sell+row.unknown;

  const maxVol=Math.max(1,...visible.map(b=>b.volume));
  const deltaScale=maxVol/Math.max(1,...visible.map(b=>Math.abs(b.delta)));
  if(shortDelta)rect(0,bottom+15,edge,1,line);
  if(!g.collapsed)for(const b of visible){
    const a=x(b.m),centre=a+width/2;
    if(shortDelta){
      const dy=13*b.delta/maxVol;
      rect(centre-width*.34,bottom+15,width*.68,-dy*deltaScale,tint(b.delta));
      continue;
    }
    if(compact){
      const barHeight=Math.max(1,43*b.volume/maxVol);
      rect(centre-width*.32,bottom+47-barHeight,width*.64,barHeight,tint(b.close-b.open)+'85');
      continue;
    }
    rect(a+1,bottom+1,(width-2)*b.volume/maxVol,23,'#659de327');
    rect(a+1,bottom+25,width-2,23,tint(b.delta)+'1d');
    text(cellQty(b.volume),centre,bottom+13,ink,12,false,width-3);
    text(cellChange(b.delta),centre,bottom+37,tint(b.delta),12,true,width-3);
  }
  c.beginPath();c.rect(0,0,edge,bottom);c.clip();
  if(unified)recognition.wallBands(c,g,recognition.result!.walls);
  if(r.continuous||r.rit)drawFixed(c,g);
  if(!coreMode()){paintRange(c,g);if(!compact)drawZones(c,g,buy,sell)}
  if(last!=null&&to===now)dash(0,y(last),edge,y(last),'#8bbafa88');
  if(picked!=null)rect(0,y(picked)-step/2,edge,step,'#ffcc7814');
  const labels:Parameters<typeof text>[]=[],borders:[number,number,number,number][]=[];
  const labelCell=(...args:Parameters<typeof text>)=>labels.push(args);
  gridRenderer.begin(c,!!r.rit||visible.some(b=>b.rows.size>10)||visible.length>30,'footprint');
  for(const b of visible){
    if(compact||b.pending){
      const k=b.raw||b,mid=x(b.m+.5),body=Math.min(34,Math.max(2,width*.65));
      const color=tint(k.close-k.open),o=y(k.open),close=y(k.close);
      gridRenderer.rect(mid-.65,y(k.high),1.3,Math.max(1,y(k.low)-y(k.high)),color);
      gridRenderer.rect(mid-body/2,Math.min(o,close)-.75,body,Math.abs(o-close)+1.5,color);
      continue;
    }
    const cl=clusters(b,+$('ratio').value,+$('min').value,+$('stack').value);
    const peak=vol(b.rows.get(cl.poc!)!);
    const a=x(b.m),pad=Math.min(7,width*.06),gutter=candles?Math.min(15,width*.14):0;
    const left=a+pad+gutter,len=width-pad*2-gutter,cx=left+len/2;
    if(candles){
      const k=b.raw??b,color=tint(k.close-k.open),stick=a+pad+gutter*.32;
      const body=Math.max(3,Math.min(8,width*.07)),dy=Math.min(3,step*.25);
      gridRenderer.rect(stick-0.8,y(k.high)-dy,1.6,y(k.low)-y(k.high)+2*dy,color);
      const o=y(k.open),close=y(k.close);
      gridRenderer.rect(stick-body/2,Math.min(o,close)-1.5,body,Math.abs(o-close)+3,color);
    }
    for(const [p,row] of b.rows){
      const cy=y(p),top=cy-step/2,height=Math.max(.6,step-Math.min(1,step*.2));
      if(top>=bottom||top+step<=0)continue;
      const delta=row.buy-row.sell,v=vol(row),pct=v/peak;
      const bigSell=imb&&cl.sell.has(p),bigBuy=imb&&cl.buy.has(p);
      const stackedSell=imb&&cl.bidRun.has(p),stackedBuy=imb&&cl.askRun.has(p);
      const poc=pocOn&&p===cl.poc;
      gridRenderer.rect(left,top,len,height,'#182536');
      if(profileOn)gridRenderer.rect(left,top,len*pct,height,tint(delta)+'38');
      const size=Math.min(font,Math.floor(step-3));
      if(view===0){
        for(const [sign,n,strong,col,bg] of [[-1,row.sell,bigSell,sell,sellBg],[1,row.buy,bigBuy,buy,buyBg]] as const){
          const sideX=sign===1?cx:left;
          if(strong)gridRenderer.rect(sideX+1,top+1,len/2-2,Math.max(.5,height-2),bg);
          const val=cellQty(n),available=len/2-7;
          const px=Math.min(size,Math.floor(available/(.62*val.length)));
          if(px>=9)labelCell(val,cx+sign*len*.25,cy,strong?'#ffffff':n?col:'#708298',px,strong||poc,available);
        }
        if(size>=10&&len>50)labelCell('×',cx,cy,'#8296af',10);
      }else{
        const label=view===1?cellChange(delta):cellQty(v);
        const px=Math.min(size,Math.floor((len-6)/(.62*label.length)));
        if(px>=9)labelCell(label,cx,cy,view===1?tint(delta):ink,px,poc,len-4);
      }
      if(poc){
        borders.push([left+.65,top+.65,len-1.3,Math.max(.5,height-1.3)]);
      }
      if(stackedSell||(view&&bigSell))gridRenderer.rect(left,top,stackedSell?4:2,step,sell);
      if(stackedBuy||(view&&bigBuy))gridRenderer.rect(left+len-(stackedBuy?4:2),top,stackedBuy?4:2,step,buy);
    }
  }
  gridRenderer.flush('footprint');
  for(const args of labels)text(...args);
  if(borders.length){c.strokeStyle=gold;c.lineWidth=1.3;for(const box of borders)c.strokeRect(...box)}
  if(!coreMode()&&!compact){
    drawAnchor(c,g,hit);
    drawMarkers(c,g,buy,sell,hit);
    paintDetections(c,g,hit,buy,sell);
    if(onlineActive()||dayActive())paintL2(c,g);
    paintBehaviors(c,g);
  }else $('studyHover').textContent='滾輪縮放時間 · 拖曳平移 · 右軸縮放價格 · 雙擊重設';
  if(!visible.length)text(r.month&&r.missing?.length?'尚未取得這段逐筆成交':now===to?'等待成交':'這段時間沒有成交',(edge+Math.max(0,x(from)))/2,bottom/2,sub,12);
  if(!coreMode()||r.continuous||r.rit)paintMarks(c,g,text);
  if(!r.continuous&&layers.hover?.m!=null){
    const cx=x(layers.hover.peerMs!=null?layers.hover.peerMs/span:layers.hover.m+.5);
    dash(cx,0,cx,bottom,'#cbe0fe99');
  }
  if(!r.continuous&&layers.hover?.p!=null)dash(0,y(layers.hover.p),edge,y(layers.hover.p),'#cbe0fe99');
  if(picked!=null)dash(0,y(picked),edge,y(picked),gold);
  if(hit){
    const cx=x(hit.m)+width/2,cy=y(hit.p);
    dash(cx,0,cx,bottom,'#cbe0fe99');dash(0,cy,edge,cy,'#cbe0feae');
    if(!compact){c.strokeStyle='#daeaff';c.lineWidth=1;c.strokeRect(x(hit.m)+1,cy-step/2,width-2,step)}
  }
  if(unified||r.rit)g.labelBoxes=[];
  const wallLayout=unified&&recognition.overlay(c,g,last);
  focusDesk.paint(c,g);
  r.ritMarks?.(c,g);
  if(unified)mbpPanel.paint(c,g);
  if(r.continuous)futuresDesk.mark(c,g);
  if(unified||r.rit)livePanel.paint(c,g);
  c.restore();
  const axis=edge+(w-edge)/2;
  rect(edge,0,w-edge,h,'#111d2c');rect(edge,0,1,h,'#2b3c52');
  if(!unified||!(recognition.enabled('levels')||recognition.result?.walls.length)){
    for(let p=firstP;p<=topP;p+=stride)if(y(p)>8&&y(p)<bottom-8)text(fmt(p),axis,y(p),sub,11);
  }
  function flag(p:Nullable<number>,color:string){
    if(p==null||y(p)<0||y(p)>bottom)return;
    const cy=Math.max(10,Math.min(bottom-10,y(p)));
    rect(edge,cy-10,w-edge,20,color);text(fmt(p),axis,cy,'#081722',11,true);
  }
  if(unified)recognition.axis(c,g,w,wallLayout as WallLayout);
  if(to===now)flag(last,'#89bfff');
  flag(picked,gold);if(!r.continuous)flag(layers.hover?.p??hit?.p,'#e3eeff');
  if(!g.collapsed)text(shortDelta?'Δ mBTC':live?unit():'Volume',axis,bottom+(shortDelta?15:compact?24:13),sub);
  if(!compact&&!g.collapsed)text('Delta',axis,bottom+37,sub);
  text('UTC',axis,h-12,sub);
  if(r.continuous){
    plotNavigation.update(g);
    if(!recognition.on())drawSideProfile(g,null);
    drawPlotCursor(g);
  }
  else{
    drawLayers(g,hit,buy,sell);if(!coreMode())drawSyncHeat(g,hit);
    plotReadout(g,hit,buy,sell);
  }
  $('fpLegend').innerHTML=compact?'K 線 · 放大看足跡':(pocOn?'<span class="gold">□ POC</span>　':'')+(view===0?'<span style="color:'+sell+'">Bid</span> × <span style="color:'+buy+'">Ask</span>':view===1?'Ask − Bid':'總成交量');
  $('fpHint').textContent=(compact?'放大看足跡　':'')+(fp.right===null?'跟隨最新':'歷史回看')+'　'+(fp.step===null?'自動':'手動')+'價格軸　'+(live?g.grid+' USDT':g.grid+' Tick')+' / 格';
}
// Hover updates only the transparent cursor, readout and small linked panes.
// The underlying chart and price profile change on new data or viewport edits.
const cursorPlane=$('cursorPlane');
let pointerFrame=0,needsFullPaint=false,queuedWheel:PlotView|null=null;
function requestPlot(full=false){
  if(!r.continuous){paintFootprint();return}
  needsFullPaint||=full;
  if(pointerFrame)return;
  pointerFrame=requestAnimationFrame(()=>{
    pointerFrame=0;
    if(!stocked||!fp.g||!r.continuous)return;
    if(needsFullPaint)paintFootprint();
    else drawPlotCursor(fp.g);
  });
}
function cursorHit(g:PlotView):Cell|null{
  const pt=fp.mouse;
  if(!pt||pt.x<Math.max(0,g.x(g.from))||pt.x>=g.edge||pt.y<0||pt.y>=g.bottom)return null;
  const hit=g.at(pt);
  return hit.m>g.to?null:hit;
}
function plotCursorX(g:PlotView,hit:Cell|null):number|null{
  if(layers.hover?.m!=null)return layers.hover.x??g.x(layers.hover.m+.5);
  return hit?fp.mouse?.x??g.x(hit.m+.5):null;
}
function drawPlotCursor(g:PlotView){
  const canvas=cursorPlane,w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w||!h)return;
  const d=window.devicePixelRatio||1;
  if(canvas.width!==Math.round(w*d)||canvas.height!==Math.round(h*d)){
    canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
  }
  const c=canvas.getContext('2d')!,hit=cursorHit(g),m=layers.hover?.m??hit?.m,p=layers.hover?.p??hit?.p;
  const right=fpCanvas.clientWidth,{edge,bottom,width,step}=g;
  const crossX=plotCursorX(g,hit);
  c.setTransform(d,0,0,d,0,0);c.clearRect(0,0,w,h);
  c.save();c.beginPath();c.rect(0,0,edge,bottom);c.clip();
  c.strokeStyle='#cbe0fe99';c.setLineDash([4,4]);c.beginPath();
  if(m!=null){
    const x=crossX;
    c.fillStyle='#adcffa0c';c.fillRect(g.x(m),0,width,bottom);
    c.moveTo(x!,0);c.lineTo(x!,bottom);
  }
  if(p!=null){const y=g.y(p);c.moveTo(0,y);c.lineTo(edge,y)}
  c.stroke();c.setLineDash([]);
  if(hit&&!g.compact){c.strokeStyle='#daeaff';c.strokeRect(g.x(m!)+1,g.y(p!)-step/2,width-2,step)}
  c.restore();
  if(m!=null&&m>=g.from&&m<=g.to){
    const label=barTime(m*g.span,g.span,true);
    c.font='600 11px Menlo,Consolas,monospace';c.textAlign='center';c.textBaseline='middle';
    const size=Math.min(edge,Math.ceil(c.measureText(label).width)+16);
    const cx=Math.max(size/2,Math.min(edge-size/2,crossX!));
    c.fillStyle='#cedff2';c.beginPath();c.roundRect(cx-size/2,h-21,size,19,3);c.fill();
    c.fillStyle='#0b1b30';c.fillText(label,cx,h-11,size-5);
  }
  if(p!=null&&g.y(p)>=0&&g.y(p)<=bottom){
    const y=Math.max(10,Math.min(bottom-10,g.y(p)));
    c.fillStyle='#e3eeff';c.fillRect(edge,y-10,right-edge,20);
    c.fillStyle='#081722';c.font='600 11px Menlo,Consolas,monospace';c.textAlign='center';c.textBaseline='middle';
    c.fillText(fmt(p),(edge+right)/2,y);
    if(layers.dist&&w>right){
      c.fillStyle='#dbeafe24';c.fillRect(right,g.y(p)-step/2,w-right,step);
    }
  }
  const [sell,buy]=fpPalettes[$('fpColors').selectedIndex];
  futuresDesk.chart(g,hit);drawCvd(g,hit,buy,sell);
  plotReadout(g,hit,buy,sell);
}
function plotReadout(g:PlotView,hit:Cell|null,buy:string,sell:string){
  const {visible,now,span,compact}=g;

  const tint=(n:number)=>n>0?buy:n<0?sell:'#91a7c2';
  const hovered=layers.hover?.m??hit?.m;
  const target=hovered!=null?visible.find(b=>b.m===hovered):visible.at(-1);
  const row=target?.rows.get(hit?.p!);
  const exact=(n:number)=>live?String(n/100000):qty(n);
  const info=[barTime((hovered??target?.m??now)*span,span,true)+' UTC'];
  if(target)for(const [k,key] of [['O','open'],['H','high'],['L','low'],['C','close']] as const)info.push(k+' <b>'+fmt((target.raw??target)[key])+'</b>');
  if(hit&&!compact&&target&&!target.pending){
    info.push('@ <b>'+fmt(hit.p)+'</b>');
    if(row)info.push('<b style="color:'+sell+'">'+exact(row.sell)+'</b> × <b style="color:'+buy+'">'+exact(row.buy)+'</b>',
      'Δ <b>'+(row.buy>row.sell?'+':'')+exact(row.buy-row.sell)+'</b>','Vol <b>'+exact(row.buy+row.sell+row.unknown)+'</b>');
    else info.push('無成交');
  }else if(target)info.push('Vol <b>'+cellQty(target.volume)+'</b>','Δ <b style="color:'+tint(target.delta)+'">'+cellChange(target.delta)+'</b>');
  const html=info.map((s,i)=>'<span'+(i>0&&i<=4&&target&&hit&&!compact?' class="fpExtra"':'')+'>'+s+'</span>').join('');
  if(fp.lastReadout!==html){$('fpInfo').innerHTML=html;fp.lastReadout=html}
}
function fpPoint(e:MouseEvent):Point{
  const r=fpCanvas.getBoundingClientRect();
  return {x:e.clientX-r.left,y:e.clientY-r.top};
}
function setFpRight(right:number,width:number){
  const {now,first,edge}=fp.g!;
  const limit=Math.max(right,first+edge/width);
  if(r.continuous&&limit>=now+1-1e-6)fp.tail=Math.min(edge*.42,Math.max(0,(right-now-1)*width));
  fp.right=limit>=now+1-1e-6?null:limit;
}
function zoomWidth(g:PlotView,factor:number){
  const minWidth=Math.max(5,Math.min(20,g.edge/(g.now-g.first+1)));
  return Math.max(minWidth,Math.min(g.edge,300,g.width*factor));
}
function zoomFpTime(g:PlotView,factor:number,x:number){
  const width=zoomWidth(g,factor);
  x=Math.max(g.x(g.first),Math.min(g.edge,x));
  setFpRight(g.left+x/g.width+(g.edge-x)/width,width);
  fp.width=width;
}
for(const [id,factor] of [['zoomOut',.72],['zoomIn',1/.72]] as const)$(id).onclick=()=>{
  if(!fp.g)return;
  plotNavigation.halt();
  const g=fp.g;
  if(r.continuous&&fp.right==null)fp.width=zoomWidth(g,factor);
  else zoomFpTime(g,factor,fp.right==null?g.edge:g.edge/2);
  fp.mouse=layers.hover=null;refreshFp();
};
// The price ruler scales around the middle of the plot. A pointer near
// either end must not behave like a vertical pan. Only the profile and
// Shift+wheel inside the plot use an explicit price anchor.
function zoomFpPrice(g:PlotView,factor:number,y=g.bottom/2){
  if(!(g.bottom>0&&g.step>0&&g.grid>0))return;
  let high=-Infinity,low=Infinity;
  for(const b of g.visible){
    const bar=b.raw??b;
    high=Math.max(high,bar.high);low=Math.min(low,bar.low);
  }
  const fit=high>=low?Math.min(32,g.bottom*.9/((high-low)/g.grid+3)):g.step;
  // A changed time window can leave a manual scale outside the new limits.
  // Allow gradual motion back into range without snapping on the first input.
  const min=Math.min(g.step,fit/4),max=Math.max(g.step,Math.min(100,fit*8));
  const step=Math.max(min,Math.min(max,g.step*factor));
  let centre=g.centre+(g.bottom/2-y)*g.grid*(1/g.step-1/step);
  // The midpoint can itself be empty (gaps, outlier wicks, manual pan).
  // Keep a real close inside the plot, ignoring horizontally clipped candles.
  let nearest=Infinity;
  for(const b of g.visible){
    const x=g.x(b.m+.5);
    if(x<0||x>g.edge)continue;
    const p=(b.raw??b).close;
    if(Math.abs(p-centre)<Math.abs(nearest-centre))nearest=p;
  }
  if(Number.isFinite(nearest)){
    const radius=g.bottom*.42*g.grid/step;
    centre=Math.min(nearest+radius,Math.max(nearest-radius,centre));
  }
  fp.centre=centre;fp.step=step;
}
function refreshFp(){paintFootprint();if(!coreMode())dom()}
// Compose all wheel deltas against the most recent transform. Avoid running
// history, layout and recognition for intermediate positions within one frame.
function plotWheel(e:WheelEvent,pt:Point,area:'main'|'price'|'time'){
  if(!fp.g)return;
  e.preventDefault();
  const g=queuedWheel??fp.g,unit=e.deltaMode===2?g.bottom:e.deltaMode?16:1;
  const direction=r.continuous?plotNavigation.wheelDirection(e):Math.abs(e.deltaX)>Math.abs(e.deltaY)?'x':'y';
  const sensitivity=r.continuous&&e.ctrlKey ? .009 : .002;
  const factor=Math.exp(-Math.min(.32,Math.max(-.32,e.deltaY*unit*sensitivity)));
  const price=area==='price'||area==='main'&&(pt.x>=g.edge||e.shiftKey);
  if(price){
    if(!e.deltaY)return;
    // Compose fine trackpad deltas but cap the total zoom per painted frame.
    const change=Math.log(g.step/fp.g.step)-e.deltaY*unit*(e.ctrlKey ? .003 : .001);
    const ratio=Math.exp(Math.max(-.16,Math.min(.16,change)));
    zoomFpPrice(fp.g,ratio,area==='main'&&pt.x>=g.edge?undefined:pt.y);
  }
  else if(direction==='x')setFpRight(g.right+e.deltaX*unit/g.width,g.width);
  else zoomFpTime(g,factor,pt.x);
  fp.mouse=area==='main'?pt:null;
  layers.hover=area==='price'?{p:g.at(pt).p}:null;
  if(!r.continuous&&!price)return refreshFp();
  const width=fp.width??g.width,right=fp.right??liveRight(g.now,g.first,g.edge,width,g.span),left=right-g.edge/width;
  queuedWheel={...g,width,left,right,x:(m:number)=>(m-left)*width,centre:fp.centre??g.centre,step:fp.step??g.step};
  if(!r.continuous){
    if(!pointerFrame)pointerFrame=requestAnimationFrame(refreshFp);
    return;
  }
  requestPlot(true);
}
fpCanvas.onwheel=e=>plotWheel(e,fpPoint(e),'main');
fpCanvas.onpointerdown=e=>{
  if(e.button!==0||!fp.g||layers.gesture)return;
  if(queuedWheel)paintFootprint();
  const pt=fpPoint(e),g=fp.g;
  if(r.continuous&&layers.tool==='pan'&&plotNavigation.startTouch(e,pt))return;
  if(fp.drag)return;
  fpCanvas.setPointerCapture(e.pointerId);
  // A drag can begin on an event label or a price tag. Select only on release.
  const target=r.continuous&&recognition.on()&&recognition.hitAt(pt);
  if((r.continuous||r.rit)&&beginMark(e,g,pt))return;
  const scenario=r.rit||r.continuous&&recognition.on()?livePanel.at(pt):undefined;
  if(coreMode()){
    const badge=!scenario&&focusDesk.at(pt);
    if(badge){badge.action();return}
  }else if(beginMark(e,g,pt))return;
  const signal=r.continuous&&recognition.on()?mbpPanel.at(pt):undefined;
  fp.drag={...pt,id:e.pointerId,g,target,signal,scenario,lastX:pt.x,lastAt:performance.now(),kind:pt.x>=g.edge?'price':pt.y>=g.bottom?'time':'pan',moved:false};
};
fpCanvas.onpointermove=e=>{
  const pt=fpPoint(e),d=fp.drag;
  if(r.continuous&&plotNavigation.moveTouch(e,pt))return;
  if(!fp.g||d&&d.id!==e.pointerId)return;
  if(layers.gesture){
    if(e.pointerId===layers.gesture.id)moveMark(pt);
    return;
  }
  fp.mouse=pt;
  const clickable=(r.rit||r.continuous&&recognition.on())&&livePanel.at(pt)||coreMode()&&focusDesk.at(pt)||r.continuous&&recognition.on()&&(mbpPanel.at(pt)||recognition.hitAt(pt));
  fpCanvas.style.cursor=clickable?'pointer':pt.x>=fp.g.edge?'ns-resize':pt.y>=fp.g.bottom?'ew-resize':!coreMode()&&layers.tool==='pan'&&markAt(fp.g,pt)?'move':'crosshair';
  if(d){
    const dx=pt.x-d.x,dy=pt.y-d.y,g=d.g;
    if(Math.hypot(dx,dy)>3)d.moved=true;
    if(d.moved){
      if(d.kind==='price')zoomFpPrice(g,Math.exp(-dy/Math.max(400,g.bottom)));
      else if(d.kind==='time')zoomFpTime(g,Math.exp(-dx/200),d.x);
      else{
        fpCanvas.style.cursor='grabbing';
        if(r.continuous)plotNavigation.track(d,e,pt.x);
        setFpRight(g.right-dx/g.width,g.width);
        if(d.vertical||Math.abs(dy)>5&&(!r.continuous||Math.abs(dy)>Math.abs(dx)*.32)){
          d.vertical=true;fp.centre=g.centre+dy*g.grid/g.step;fp.step=g.step;
        }
      }
    }
  }
  requestPlot(!!d?.moved);
};
fpCanvas.onpointerup=e=>{
  if(r.continuous&&plotNavigation.endTouch(e))return;
  if(layers.gesture)return finishMark(e);
  const d=fp.drag;
  if(!d||e.pointerId!==d.id)return;
  fp.drag=null;
  if(d.moved){
    if(r.continuous&&e.pointerType==='touch')fp.mouse=null;
    fpCanvas.style.cursor='crosshair';
    refreshFp();
    if(r.continuous&&e.pointerType==='touch')plotNavigation.glide(d);
    const dx=fpPoint(e).x-d.x;
    if(d.kind==='pan'&&dx>40&&d.g.left-dx/d.g.width<d.g.first-.25){
      if(onlineActive())earlierOnline();
      else if(dayActive()&&!fp.history&&archive.index>0)showPage(archive.index-1,false,true);
    }
    return;
  }
  if(d.scenario)return livePanel.select(d.scenario,true);
  if(d.signal&&recognition.on())return mbpPanel.select(d.signal);
  if(d.target&&recognition.on())return recognition.pick(d.target);
  if(d.kind!=='pan')return;
  const {m,p}=d.g.at(d);
  if(m<d.g.first||m>d.g.now)return;
  if(canSeek()&&e.shiftKey)archiveStep(Math.min(r.time,(m+1)*d.g.span));
  else {
    // A browser dispatches two single clicks before dblclick. Retain the
    // previously tracked DOM price and MBO ID when resetting the viewport.
    fp.pendingClick={picked,pinned,focused};
    pick(p);
  }
};
fpCanvas.onpointerleave=()=>{fp.mouse=null;requestPlot()};
fpCanvas.onpointercancel=e=>{
  if(r.continuous){plotNavigation.halt();plotNavigation.endTouch(e)}
  cancelLayerGesture();fp.drag=fp.mouse=null;refreshFp();
};
fpCanvas.onclick=e=>{
  if(e.detail===1)fp.beforeClick=fp.pendingClick;
  fp.pendingClick=null;
};
fpCanvas.ondblclick=e=>{
  if(r.continuous&&fp.g){
    const pt=fpPoint(e);
    if(pt.x>=fp.g.edge)return plotNavigation.autoPrice();
    if(pt.y>=fp.g.bottom){
      plotNavigation.halt();fp.width=fp.tail=fp.right=fp.mouse=null;refreshFp();return;
    }
  }
  if(fp.beforeClick)({picked,pinned,focused}=fp.beforeClick);
  resetFootprint();refreshFp();
};
fpCanvas.onkeydown=e=>{
  const g=fp.g;
  if(!g)return;
  plotNavigation.halt();
  if(e.key==='Escape'){
    cancelLayerGesture();layers.selected=-1;chooseTool('pan');layerControls();
  }else if((!coreMode()||r.continuous||r.rit)&&(e.key==='Delete'||e.key==='Backspace')){e.preventDefault();removeMark();return}
  else if(e.key==='End'&&r.continuous){e.preventDefault();return followNow(r)}
  else if(e.key==='Home')resetFootprint();
  else if(['+','=','-'].includes(e.key))zoomFpTime(g,e.key==='-'?.8:1.25,g.edge);
  else if(e.key==='ArrowLeft'||e.key==='ArrowRight')setFpRight(g.right+(e.key==='ArrowLeft'?-1:1),g.width);
  else if(e.key==='ArrowUp'||e.key==='ArrowDown'){fp.centre=g.centre+g.grid*(e.key==='ArrowUp'?1:-1);fp.step=g.step}
  else return;
  e.preventDefault();fp.mouse=null;refreshFp();
};
$('fpStyle').onclick=()=>{
  $('fpPrefs').hidden=!$('fpPrefs').hidden;
  $('fpStyle').setAttribute('aria-expanded',String(!$('fpPrefs').hidden));
};
$('fpPrefs').onchange=paintFootprint;
$('fpFit').onclick=()=>{fp.step=fp.centre=null;paintFootprint()};
function fpExpand(on:boolean){
  $('layout').classList.toggle('wide',on);
  $('wide').textContent=on?'還原主圖':'放大主圖';
  $('wide').setAttribute('aria-pressed',String(on));
}
$('wide').onclick=()=>{
  const wide=!$('layout').classList.contains('wide');
  fpExpand(wide);refreshFp();
  if(wide)$('modes').closest('section')!.scrollIntoView({block:'start'});
};
