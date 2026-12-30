// The main chart never reads data past replay.time. Panning does not change the book.
// One intensity scale for liquidity. Only the trade markers encode aggressor side.
const depthInk=(()=>{
  // The spectrum uses hue for the last ranks: cyan, pale yellow, gold, orange, red.
  // The alternate ramp keeps perceived brightness increasing through the peak.
  const spectrum=['#1b1b29','#1a1c2b','#181e2c','#162331','#152d3d','#12364b','#0c435f','#0b5474','#08648d','#0575a6','#0d91cd','#80cfeb','#fff5af','#ffbf0a','#fa5804','#eb1003'];
  const blue=['#061023','#0a1e41','#0d2b60','#113a7e','#16499c','#1b58bc','#3064d0','#9064be','#ff644d'];
  function palette(stops:string[]){
    const anchors=stops.map(hex=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)));
    const rgb=Array.from({length:256},(_,i)=>{
      const x=i*(anchors.length-1)/255,j=Math.min(Math.floor(x),anchors.length-2);
      return anchors[j].map((v,k)=>Math.round(v+(anchors[j+1][k]-v)*(x-j)));
    });
    const hex=rgb.map(row=>'#'+row.map(v=>v.toString(16).padStart(2,'0')).join(''));
    const overlay=hex.map((color,i)=>color+Math.round(208*(i/255)**.65).toString(16).padStart(2,'0'));
    const gradient='linear-gradient(90deg,'+stops.join(',')+')';
    return {rgb,hex,overlay,gradient};
  }
  const cool=palette(blue),thermal=palette(spectrum);
  const ink={...thermal,buy:'#21c5a3',sell:'#ff537c',outline:'#080f1ddd',select(name:string){
    Object.assign(ink,name==='blue'?cool:thermal);
    document.documentElement.style.setProperty('--depth-ramp',ink.gradient);
  }};
  return ink;
})();
// Display only. Depth samples, wall detection, hover values and DOM stay in source units.
const depthFilter=(()=>{
  const key='cme-monitor.heat.v1';
  const smooth=$('heatSmooth'),auto=$('heatAuto'),low=$('heatLow'),high=$('heatHigh');
  const colors=$('heatPalette');
  const defaults={palette:'spectrum',smooth:'auto',auto:true,low:0,high:95};
  function load(v:Partial<typeof defaults>){
    colors.value=v.palette==='blue'?'blue':defaults.palette;
    smooth.value=Array.from(smooth.options).some(o=>o.value===v.smooth)?v.smooth!:defaults.smooth;
    auto.checked=typeof v.auto==='boolean'?v.auto:true;
    low.value=String(Number.isInteger(v.low)?v.low:defaults.low);
    high.value=String(Number.isInteger(v.high)?v.high:defaults.high);
  }
  try{load(JSON.parse(localStorage.getItem(key)||'{}')??{})}catch{load(defaults)}
  let version=0,pending=0;
  function labels(){
    depthInk.select(colors.value);
    $('heatFloor').textContent=+low.value?'P'+low.value:'不截斷';
    $('heatCeil').textContent=+high.value<100?'P'+high.value:'不截斷';
    $('heatHint').textContent=(+high.value<100?'最高約 '+(100-Number(high.value))+'% 的掛量共用頂端紅色。':'高掛量不截斷。')+
      '只計算可見的正掛量。平滑沿價格軸進行，游標與盤口保留原始數值。';
  }
  labels();
  function refresh(){
    labels();version++;
    if(!pending)pending=requestAnimationFrame(()=>{
      pending=0;
      try{localStorage.setItem(key,JSON.stringify({palette:colors.value,smooth:smooth.value,auto:auto.checked,low:+low.value,high:+high.value}))}catch{}
      if(stocked){drawChart();futuresDesk.heat()}
    });
  }
  $('heatPrefs').addEventListener('input',refresh);
  $('heatDefault').onclick=()=>{load(defaults);refresh()};
  $('heatPlain').onclick=()=>{load({palette:colors.value,smooth:'0',low:0,high:100,auto:false});refresh()};

  function kernel(px:number){
    const sigma=smooth.value==='auto'?(px>=8?.6:px>=3?.85:1.2):+smooth.value;
    return Array.from({length:1+Math.ceil(sigma*3)},(_,i)=>i?Math.exp(-i*i/(2*sigma*sigma)):1);
  }
  // Each column is independent. Stop at coverage gaps and renormalize at either edge.
  function blur(src:Float32Array,offset:number,len:number,k:number[],out:Float32Array,at:number){
    for(let j=0;j<len;j++){
      const q=src[offset+j];
      if(!Number.isFinite(q)){out[at+j]=NaN;continue}
      let sum=q,weight=1;
      for(let r=1;r<k.length&&j>=r;r++){
        const v=src[offset+j-r];if(!Number.isFinite(v))break;
        sum+=v*k[r];weight+=k[r];
      }
      for(let r=1;r<k.length&&j+r<len;r++){
        const v=src[offset+j+r];if(!Number.isFinite(v))break;
        sum+=v*k[r];weight+=k[r];
      }
      out[at+j]=sum/weight;
    }
  }
  // Select a rank in place instead of sorting the whole ten-minute depth window.
  function nth(data:Float32Array,n:number,index:number){
    let left=0,right=n-1;
    for(let pass=0;left<right;pass++){
      if(pass===32){data.subarray(left,right+1).sort();break}
      const pivot=data[(left+right)>>>1];
      let i=left,j=right;
      while(i<=j){
        while(data[i]<pivot)i++;
        while(data[j]>pivot)j--;
        if(i<=j){const t=data[i];data[i++]=data[j];data[j--]=t}
      }
      if(index<=j)right=j;
      else if(index>=i)left=i;
      else break;
    }
    return data[index];
  }
  // Nearest rank on visible positive volumes, after smoothing. Empty cells do not
  // drag the percentiles toward zero. Map the median to roughly 35% brightness.
  function scale(values:ArrayLike<number>,base:number,exponent:number,gain=1,plainMax=255){
    const adaptive=auto.checked,lower=+low.value,upper=+high.value;
    let floor=0,cap=base,gamma=exponent;
    if(adaptive||lower||upper<100){
      const sample=new Float32Array(values.length);
      let count=0;
      for(let i=0;i<values.length;i++)if(values[i]>0&&Number.isFinite(values[i]))sample[count++]=values[i];
      if(count){
        const rank=(p:number)=>nth(sample,count,Math.max(0,Math.ceil(count*p/100)-1));
        if(adaptive||upper<100)cap=rank(upper);
        if(lower)floor=rank(lower);
        if(floor>=cap)floor=0;
        if(adaptive){
          const mid=(rank(50)-floor)/(cap-floor);
          gamma=mid>0&&mid<1?Math.max(.4,Math.min(1.6,Math.log(.35)/Math.log(mid))):.8;
        }
      }
    }
    const span=Math.max(1e-12,cap-floor)*gain;
    const max=adaptive||lower||upper<100?255:plainMax;
    const index=(q:number)=>!(q>floor)?0:Math.min(255,Math.round(max*Math.pow(Math.min(1,(q-floor)/span),gamma)));
    return {floor,cap,gamma,index};
  }
  type Cache={rows:HeatSample[];stride:number;key:string;pixels:Uint8Array;bands:Uint8Array;height:number;peak:number};
  const cache:Partial<Record<'map'|'overlay',Cache>>={};
  function frames(view:'map'|'overlay',rows:HeatSample[],lo:number,hi:number,px:number,threshold=0){
    const k=kernel(px),split=view==='map';
    const stride=split?hi-lo:rows.reduce((n,f)=>Math.max(n,f.levels.length),0);
    // Interpolate strength before looking up the colour. Interpolating RGB directly
    // between blue and red would erase the narrow yellow shoulder of a strong level.
    const steps=split&&k.length>1&&colors.value==='spectrum'?Math.min(9,Math.max(1,2*Math.floor(px/2)+1)):1;
    const height=stride*steps;
    const id=[version,lo,hi,rows.length,k[1],threshold,steps].join('/');
    const old=cache[view];
    if(old&&old.key===id&&rows.every((f,i)=>f===old.rows[i]))return old;
    const values=new Float32Array(stride*rows.length);
    let peak=.001;
    for(let i=0;i<rows.length;i++){
      const f=rows[i],start=Math.max(lo,f.lo),end=Math.min(hi,f.lo+f.levels.length);
      const offset=start-f.lo;
      if(end<=start)continue;
      blur(f.levels,offset,end-start,k,values,i*stride+(split?start-lo:offset));
      for(let j=offset;j<end-f.lo;j++)if(f.levels[j]>peak)peak=f.levels[j];
    }
    const {index}=scale(values,split?peak:threshold*1.5,split?.71:1,1,split?275:255);
    const pixels=new Uint8Array(values.length);
    for(let j=0;j<values.length;j++)pixels[j]=index(values[j]);
    const bands=steps===1?pixels:new Uint8Array(pixels.length*steps);
    if(steps>1){
      const middle=steps>>1;
      for(let i=0;i<pixels.length;i++){
        const center=pixels[i],p=i%stride,at=i*steps+middle;
        bands[at]=center;
        for(let j=1;j<=middle;j++){
          const a=p&&pixels[i-1]&&center?pixels[i-1]:center;
          const b=p<stride-1&&pixels[i+1]&&center?pixels[i+1]:center;
          bands[at-j]=Math.round(center+(a-center)*j/steps);
          bands[at+j]=Math.round(center+(b-center)*j/steps);
        }
      }
    }
    return cache[view]={rows:rows.slice(),stride,key:id,pixels,bands,height,peak};
  }

  type ReplayHeat={key:string;prices:number[];times:number[];shades:Uint8Array};
  const replayCache=new WeakMap<Flow,ReplayHeat>();
  // Replay is sparse. Merge adjacent levels' change times without sampling ahead
  // or creating a dense time-by-price matrix for a full session.
  function history(bottom:number,top:number,start:number,end:number,dy:number,
                   paint:(p:number,from:number,to:number,color:string)=>void){
    const flow=r.flow!,depth=flow.depth,k=kernel(dy),radius=k.length-1;
    const key=[version,bottom,top,start,end,live,archived,r.low,r.high,flow.changes,depth.size,k[1],$('strength').value].join('/');
    function render(data:ReplayHeat){
      const {prices,times,shades}=data;
      for(let i=0;i<shades.length;i++)if(shades[i])paint(prices[i],times[i*2],times[i*2+1],depthInk.hex[shades[i]]);
    }
    const saved=replayCache.get(flow);
    if(saved?.key===key)return render(saved);
    const visible=(p:number)=>p>=bottom&&p<=top&&(!live||archived||(p>=r.low!&&p+1<=r.high!));
    const sizes:number[]=[],times:number[]=[],prices:number[]=[];
    for(const [p,own] of depth){
      if(!visible(p)||!own.length)continue;
      const streams:{rows:DepthPoint[];pos:number;weight:number;since:number}[]=[];
      for(const direction of [-1,1]){
        let since=own[0].ms;
        for(let d=direction<0?0:1;d<=radius;d++){
          const level=p+direction*d,rows=depth.get(level);
          if(!rows?.length||!visible(level))break;
          since=Math.max(since,rows[0].ms);
          if(since>=end)break;
          let a=0,b=rows.length;
          while(a<b){const m=(a+b)>>>1;if(rows[m].ms<=start)a=m+1;else b=m}
          streams.push({rows,pos:a-1,weight:k[d],since});
        }
      }
      let t=start;
      while(t<end){
        let next=end,sum=0,weight=0,known=false;
        for(const s of streams){
          const rows=s.rows;
          while(s.pos+1<rows.length&&rows[s.pos+1].ms<=t)s.pos++;
          if(s.pos+1<rows.length)next=Math.min(next,rows[s.pos+1].ms);
          if(t<s.since||s.pos<0)continue;
          const row=rows[s.pos];
          if(rows===own)known=true;
          weight+=s.weight;sum+=s.weight*(row.b+row.a);
        }
        if(known&&sum>0){sizes.push(sum/weight);times.push(t,next);prices.push(p)}
        t=next;
      }
    }
    const {index}=scale(sizes,live?6e8:85,.5,+$('strength').value);
    const data={key,prices,times,shades:Uint8Array.from(sizes,index)};
    replayCache.set(flow,data);
    render(data);
  }
  return {frames,history,scale,kernel,blur};
})();
const chart=$('chart');
interface ChartGeometry {top:number;bottom:number;dy:number;base:number;right:number;start:number;end:number;duration:number}
let mode:ChartMode='footprint',pan=0,drag:(Point&{pan:number})|null=null,cursor:Point|null=null,geom:ChartGeometry;
function windowBounds():[start:number,end:number]{
  if(mode==='footprint'&&fp.g)return fp.g.bounds;
  const first=r.start||0, length=+$('window').value||Math.max(r.time-first,1000);
  pan=Math.min(pan,Math.max(0,r.time-first-length));
  return [Math.max(first,r.time-pan-length),r.time-pan];
}
function drawChart(){
  if(mode==='footprint')return paintFootprint();
  const ctx=chart.getContext('2d')!,w=chart.clientWidth,h=chart.clientHeight,d=window.devicePixelRatio||1;
  if(!w)return;
  if(chart.width!==Math.round(w*d)||chart.height!==Math.round(h*d)){
    chart.width=Math.round(w*d);chart.height=Math.round(h*d);
  }
  ctx.setTransform(d,0,0,d,0,0);
  ctx.fillStyle='#0b1320';ctx.fillRect(0,0,w,h);
  const [start,end]=windowBounds(),duration=Math.max(1,end-start),right=w-74;
  const trades=r.trades.filter(t=>t.ms>=start&&t.ms<=end);
  const dist=profile(trades,start);
  const x=(t:number)=>8+(right-8)*(t-start)/duration;
  const prices=Array.from(dist.levels.keys());
  const ref=mid(), padding=mode==='heat'?6:1;
  let top=(prices.length?Math.max(...prices):ref)+padding;
  let bottom=(prices.length?Math.min(...prices):ref)-padding;
  if(mode==='profile'){top--;bottom++}
  const n=top-bottom+1,base=mode==='profile'?48:12,area=(mode==='profile'?h-26:h-90)-base,dy=area/n;
  const y=(p:number)=>base+(top-p+.5)*dy;
  const line=(x1:number,y1:number,x2:number,y2:number,col:string,size=1)=>{
    ctx.beginPath();ctx.strokeStyle=col;ctx.lineWidth=size;ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke()
  };
  const label=(txt:string,x:number,y:number,c='#a4b9d1',align:CanvasTextAlign='left')=>{
    ctx.fillStyle=c;ctx.font='11px Menlo,monospace';ctx.textAlign=align;ctx.fillText(txt,x,y)
  };
  const dot=(x:number,y:number,r:number,col:string)=>{
    ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fillStyle=col;ctx.fill();
    ctx.strokeStyle='#050b18b0';ctx.lineWidth=.75;ctx.stroke()
  };
  const px=(p:number|null)=>fmt(p);
  geom={top,bottom,dy,base,right,start,end,duration};
  if(mode==='heat'){
    gridRenderer.begin(ctx);
    depthFilter.history(bottom,top,start,end,dy,(p,from,to,color)=>{
      const l=x(from);
      gridRenderer.rect(l,y(p)-dy*.48,Math.max(0,x(to)-l+.3),dy*.96,color);
    });
    gridRenderer.flush('heat');
  }
  for(let p=top;p>=bottom;p-=Math.max(1,Math.ceil(16/dy))){
    line(8,y(p),right,y(p),'#7d9db321');label(px(p),right+7,y(p)+4)
  }
  if(mode==='profile'){
    label('POC '+px(dist.poc)+'   VAL '+px(dist.val)+'   VAH '+px(dist.vah),12,16,'#ffca76');
    label('VWAP '+px(dist.vwap)+'   TPO · 1 min',12,34,'#a6c6f7');
    const inner=Math.max(65,right-141);
    for(const [p,v] of dist.levels){
      const width=inner*v.volume/dist.max;
      const bh=Math.max(1,dy*.84);
      ctx.fillStyle=p===dist.poc?'#ffc46c':p>=dist.val&&p<=dist.vah?'#437db8':'#284563';
      ctx.fillRect(10,y(p)-bh/2,width,bh);
      if(dy>=13||p===dist.poc||Math.abs(p-dist.poc!)>=Math.ceil(13/dy)&&((p-bottom)%Math.ceil(13/dy)===0)){
        label(qty(v.volume),inner+54,y(p)+4,'#deebfa','right');
        label(signed(v.delta),inner+112,y(p)+4,v.delta>=0?green:red,'right');
        label(String(v.periods.size),inner+139,y(p)+4,'#b5c3dd','right');
      }
    }
    label('成交量 / Delta / TPO',10,h-8);
  }else{
    const ticks=Math.min(w<560?3:6,Math.max(1,Math.floor(duration/1000)));
    for(let j=0;j<=ticks;j++){
      const ms=start+duration*j/ticks;
      line(x(ms),base,x(ms),h-24,'#859fab22');
      label(stamp(ms),Math.max(5,x(ms)-23),h-7)
    }
    const span=+$('span').value;
    const bars=groupBars(trades,span);
    if(mode==='candle'){
      const bw=Math.min(26,Math.max(2,(right-8)*span/duration*.63));
      for(const b of bars.values()){
        const l=Math.max(start,b.m*span),rt=Math.min(end,(b.m+1)*span),xc=x((l+rt)/2);
        const c=b.close>=b.open?green:red;
        line(xc,y(b.low)+1,xc,y(b.high)-1,c);
        ctx.fillStyle=c;ctx.fillRect(xc-bw/2,Math.min(y(b.open),y(b.close)),bw,Math.max(1.8,Math.abs(y(b.open)-y(b.close))));
      }
      label('K · '+span/1000+'s',10,12);
    }else{
      let prev:Trade|undefined;
      for(const t of trades){
        if(prev)line(x(prev.ms),y(prev.price),x(t.ms),y(t.price),'#e7edffb5',1.15);
        prev=t;
      }
      for(const t of trades){
        if(t.qty<+$('bubble').value)continue;
        const rad=Math.min(13,1.6+Math.sqrt(t.qty/(live?1e6:1))*1.28);
        dot(x(t.ms),y(t.price),rad,(t.side==='B'?depthInk.buy:depthInk.sell)+'ed')
      }
    }
    let value=r.previousCvd||0;
    for(const t of r.trades){if(t.ms>=start)break;value+=sideDelta(t)}
    const points:[ms:number,cvd:number][]=[[start,value]];
    let hi=value,lo=value;
    for(const t of trades){value+=sideDelta(t);hi=Math.max(hi,value);lo=Math.min(lo,value);points.push([t.ms,value])}
    const cy=(v:number)=>h-33-(v-lo)/Math.max(1,hi-lo)*42;
    line(8,h-85,right,h-85,'#2b3949');
    ctx.beginPath();ctx.strokeStyle='#98bfff';ctx.lineWidth=1.4;
    for(const [t,v] of points)ctx.lineTo(x(t),cy(v));
    ctx.stroke();label('CVD',right+7,h-61);label(signed(value),right+7,h-42,'#98bfff');
    if(trades.length){
      const last=trades.at(-1);
      ctx.fillStyle='#ffcb75';ctx.fillRect(right,y(last!.price)-9,73,18);
      label(px(last!.exact??last!.price),right+7,y(last!.price)+4,'#121824')
    }
  }
  if(picked!==null&&picked<=top&&picked>=bottom){
    ctx.setLineDash([5,4]);line(8,y(picked),right,y(picked),'#ffd082');ctx.setLineDash([])
  }
  let tip=(pan?'檢視歷史 · ':'')+stamp(start)+' — '+stamp(end)+' UTC　成交 '+qty(dist.total)+'　Δ '+signed(dist.delta)+'　VWAP '+px(dist.vwap);
  if(cursor && cursor.x<=right&&cursor.y>=base&&cursor.y<base+area){
    const p=top-Math.floor((cursor.y-base)/dy);
    const ms=Math.min(end,Math.max(start,start+(cursor.x-8)*duration/(right-8)));
    line(cursor.x,base,cursor.x,h-24,'#c4d3e4a0');line(8,y(p),right,y(p),'#c4d3e4a0');
    const level=r.flow!.point(p,ms),v=dist.levels.get(p);
    const sample=archived?r._frames![HistoryBook._count(r._frameMs!,ms)-1]:null;
    const missing=archived?(!sample||sample.invalid||ms-sample.ms>2500||(sample.raw&&!r.l2?
      p<Math.floor(sample.low)||p>Math.floor(sample.high):p<sample.low||p+1>sample.high)):(p<r.low!||p+1>r.high!);
    tip=live&&mode!=='profile'&&missing?'快照未完整覆蓋此價位':mode==='profile'?px(p)+'　成交 '+qty(v?.volume||0)+'　Δ '+signed(v?.delta||0)+'　TPO '+(v?.periods.size||0)
      :stamp(ms)+' UTC　'+px(p)+'　買掛 '+qty(level?.b||0)+'　賣掛 '+qty(level?.a||0)+'　· 點選固定價位';
  }
  $('inspect').textContent=tip;
}
function pointer(e:MouseEvent){const b=chart.getBoundingClientRect();return {x:e.clientX-b.left,y:e.clientY-b.top}}
chart.onpointerdown=e=>{
  chart.setPointerCapture(e.pointerId);drag={...pointer(e),pan};cursor=null;
};
chart.onpointermove=e=>{
  cursor=pointer(e);
  if(drag&&mode!=='profile')pan=Math.max(0,drag.pan+(cursor.x-drag.x)*geom.duration/(geom.right-8));
  drawChart()
};
chart.onpointerup=e=>{
  if(!drag)return;
  const pt=pointer(e);
  if(Math.abs(pt.x-drag.x)<4&&Math.abs(pt.y-drag.y)<4){
    const p=geom.top-Math.floor((pt.y-geom.base)/geom.dy);
    if(canSeek()&&mode!=='profile'&&(e.shiftKey||pt.y>chart.clientHeight-85)){
      const time=geom.start+Math.max(0,Math.min(1,(pt.x-8)/(geom.right-8)))*geom.duration;
      jump(time);
    }else if(p>=geom.bottom&&p<=geom.top)pick(p);
  }
  drag=null;
};
chart.onpointercancel=()=>{drag=null};
chart.onpointerleave=()=>{cursor=null;drawChart()};
chart.onwheel=e=>{
  if(!e.deltaY)return;
  e.preventDefault();
  const win=$('window');win.selectedIndex=Math.min(win.length-1,Math.max(0,win.selectedIndex+Math.sign(e.deltaY)));
  drawChart();
};
