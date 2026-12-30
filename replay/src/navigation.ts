// Viewport state only. Never advance the replay clock to animate a gesture.
const plotNavigation=(()=>{
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  const nav=$('plotNav'),fit=$('fitPrice'),latest=$('jumpNow');
  const touches=new Map<number,Point>();
  let pinch:{g:PlotView;anchor:number;distance:number}|null=null,coast=0,axisTime=0,wheelAxis='',lastWheel=0;
  function halt(){
    if(coast)cancelAnimationFrame(coast);
    coast=0;
  }
  function reset(){
    halt();touches.clear();pinch=safari=null;axisTime=0;wheelAxis='';nav.hidden=true;
    fp.tail=null;
  }
  function update(g:PlotView){
    const manual=fp.step!=null||fp.centre!=null,away=fp.right!=null||!(r as MonthBook).follow;
    nav.hidden=!manual&&!away;
    fit.hidden=!manual;latest.hidden=!away;
    if(!nav.hidden){
      nav.style.right=(cursorPlane.clientWidth-g.edge+8)+'px';
      nav.style.bottom=(g.footer+9)+'px';
    }
  }
  function autoPrice(){
    halt();fp.centre=fp.step=fp.mouse=layers.hover=null;refreshFp();
  }
  fit.onclick=autoPrice;
  latest.onclick=()=>{halt();followNow(r as MonthBook)};
  // Interpolate the displayed price range, never the individual bars. Use a
  // time constant so 60 Hz and 120 Hz screens settle in the same time.
  function priceRange(centre:number,step:number,grid:number,bottom:number,span:number,left:number,width:number,compact:boolean):PriceRange{
    const prev=fp.g,now=performance.now(),dt=now-axisTime;
    axisTime=now;
    if(!prev||reduce.matches||!compact||!prev.compact||fp.step!=null||fp.centre!=null||
        span!==prev.span||prev.bottom!==bottom||
        Math.abs(left-prev.left)*width>prev.edge*.9)return {centre,step};
    const target=grid/step,old=prev.grid/prev.step;
    const difference=(Math.abs(centre-prev.centre)+bottom*.5*Math.abs(target-old))/target;
    if(difference<.35||difference>bottom*1.5)return {centre,step};
    const k=1-Math.exp(-Math.min(dt,24)/58);
    if(!coast)requestPlot(true);
    return {centre:prev.centre+(centre-prev.centre)*k,step:grid/(old+(target-old)*k)};
  }
  function wheelDirection(e:WheelEvent){
    halt();
    const now=performance.now(),x=Math.abs(e.deltaX),y=Math.abs(e.deltaY);
    // A diagonal trackpad swipe often alternates its dominant axis in the tail.
    if(!x||!y||e.ctrlKey||e.shiftKey||e.deltaMode!==0||now-lastWheel>120||!wheelAxis||
        (wheelAxis==='x'?y>3*x&&y>6:x>3*y&&x>6))wheelAxis=!e.ctrlKey&&x>y?'x':'y';
    lastWheel=now;
    return wheelAxis;
  }
  function startTouch(e:PointerEvent,point:Point){
    halt();
    if(e.pointerType!=='touch')return false;
    fpCanvas.setPointerCapture(e.pointerId);
    touches.set(e.pointerId,point);
    if(touches.size===1)return false;
    if(touches.size===2){
      const [a,b]=touches.values() as Iterable<Point> as [Point,Point],g=fp.g!;
      const mid=Math.min(g.edge,(a.x+b.x)/2);
      pinch={g,anchor:g.left+mid/g.width,distance:Math.max(12,Math.hypot(a.x-b.x,a.y-b.y))};
      fp.mouse=fp.drag=layers.hover=null;
    }
    return true;
  }
  function moveTouch(e:PointerEvent,point:Point){
    if(!touches.has(e.pointerId))return false;
    touches.set(e.pointerId,point);
    if(!pinch)return false;
    if(touches.size!==2)return true;
    const [a,b]=touches.values(),{g,anchor,distance}=pinch;
    const mid=Math.min(g.edge,Math.max(0,(a.x+b.x)/2));
    const factor=Math.hypot(a.x-b.x,a.y-b.y)/distance;
    const width=zoomWidth(g,factor);
    fp.width=width;
    setFpRight(anchor+(g.edge-mid)/width,width);
    requestPlot(true);
    return true;
  }
  function endTouch(e:PointerEvent){
    if(!touches.delete(e.pointerId)||!pinch)return false;
    // Don't interpret the final finger release as a click.
    if(touches.size===0)pinch=null;
    requestPlot(true);
    return true;
  }
  function track(d:PlotDrag,e:PointerEvent,x:number){
    if(e.pointerType!=='touch')return;
    const now=performance.now(),dt=now-d.lastAt;
    if(dt>0)d.speed=dt>90?0:.45*(d.speed||0)+.55*(x-d.lastX)/Math.max(6,dt);
    d.lastX=x;d.lastAt=now;
  }
  function glide(d:PlotDrag){
    if(reduce.matches||d.vertical||d.kind!=='pan'||!(Math.abs(d.speed!)>.24)||
        performance.now()-d.lastAt>65)return;
    let speed=Math.max(-2.2,Math.min(2.2,d.speed!)),last=performance.now();
    function frame(now:number){
      coast=0;
      if(!stocked||!r.continuous||!fp.g||fp.drag)return;
      if(now-last>100){requestPlot(true);return}
      const dt=Math.max(0,now-last),decay=Math.exp(-dt/135),g=fp.g;
      last=now;
      setFpRight(g.right-speed*135*(1-decay)/g.width,g.width);
      speed*=decay;
      if(Math.abs(speed)>.035&&(dt===0||Math.abs((fp.right??liveRight(g.now,g.first,g.edge,g.width,g.span))-g.right)>.00001))coast=requestAnimationFrame(frame);
      paintFootprint();
    }
    coast=requestAnimationFrame(frame);
  }
  // Safari exposes trackpad pinch separately from Chrome's Ctrl+wheel.
  let safari:{g:PlotView;x:number}|null=null;
  fpCanvas.addEventListener('gesturestart',e=>{
    if(!r.continuous||!fp.g)return;
    e.preventDefault();halt();safari={g:fp.g,x:fpPoint(e as MouseEvent).x};
  },{passive:false});
  fpCanvas.addEventListener('gesturechange',e=>{
    if(!safari||!r.continuous||!fp.g)return;
    e.preventDefault();
    if(touches.size<2){zoomFpTime(safari.g,(e as Event&{scale:number}).scale,safari.x);requestPlot(true)}
  },{passive:false});
  fpCanvas.addEventListener('gestureend',()=>{safari=null});
  return {reset,halt,update,autoPrice,priceRange,wheelDirection,startTouch,moveTouch,endTouch,track,glide};
})();
