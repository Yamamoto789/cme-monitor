// Read the same already-sorted top ten levels as Smart DOM. Never substitute
// stored heat samples for a current bid, ask or selectable price.
const inlineDOM=(()=>{
  const canvas=$('ladderChart'),button=$('ladderToggle'),wide=matchMedia('(min-width:1101px)');
  const key=()=>'cme-monitor.ladder.'+(wide.matches?'wide':'narrow');
  let active=false,last=0,stamp=0,book:VisibleBook|null=null;
  const hits:{y:number;h:number;p:number}[]=[];
  function paint(force=false){
    if(!active||canvas.hidden||document.hidden||!canvas.clientWidth)return;
    const now=Date.now();
    if(!force&&now-last<160)return;
    last=now;hits.length=0;
    const {c,w,h,label}=layerCanvas(canvas);
    const small=w<112,px=small?9:11,margin=small?3:6;
    const header=23,spread=23,rows=Math.min(10,Math.max(1,Math.floor((h-header-spread)/30)));
    const step=Math.min(27,Math.floor((h-header-spread)/(2*rows)));
    const center=header+rows*step,up='#56e2bd',down='#ff829c';
    c.fillStyle='#0a1421';c.fillRect(0,0,w,h);
    label('DOM',margin,12,'#a6c2e2','left',10);
    label('BTC',w-margin,12,'#7790aa','right',10);
    if(!book||!currentFeed(stamp,now)){
      label('等待深度',w/2,h/2,'#9bacbf','center',10);
      return;
    }
    const bids=[...book.B.seen].slice(0,rows),asks=[...book.A.seen].slice(0,rows);
    if(!bids.length||!asks.length)return;
    const max=Math.max(1,...bids.map(a=>a[1].q),...asks.map(a=>a[1].q));
    for(const side of [asks,bids]){
      const buy=side===bids,color=buy?up:down;
      side.forEach(([p,{q}],i)=>{
        const y=buy?center+spread+i*step:center-(i+1)*step;
        if(!i){c.fillStyle=color+'14';c.fillRect(0,y,w,step-1)}
        const bar=(w-2)*Math.sqrt(q/max);
        c.fillStyle=color+'38';c.fillRect(w-bar,y,bar,step-1);
        if(!i){c.fillStyle=color;c.fillRect(0,y,2,step-1)}
        label(p.toFixed(1),margin,y+step/2,!i?color:'#c0cfe0','left',px,w*.53-margin-1);
        label((q/1e8).toFixed(3),w-margin,y+step/2,color,'right',px,w*.47-margin-1);
        hits.push({y,h:step,p});
      });
    }
    c.fillStyle='#19293b';c.fillRect(0,center,w,spread);
    label('價差',margin,center+spread/2,'#a5bbcf','left',10);
    label((asks[0][0]-bids[0][0]).toFixed(1),w-margin,center+spread/2,'#ffda8c','right',11);
  }
  function update(next:VisibleBook|null,ms=0){
    if(!book&&!next)return;
    book=next;stamp=ms;paint(!next);
  }
  function set(show:boolean){
    canvas.hidden=!show;button.setAttribute('aria-pressed',String(show));
    if(active){paint(true);if(stocked)requestPlot(true)}
  }
  function restore(){
    if(!active)return;
    let v=null;try{v=localStorage.getItem(key())}catch{}
    set(v===null?wide.matches:v==='1');
  }
  button.onclick=()=>{const show=!!canvas.hidden;set(show);try{localStorage.setItem(key(),show?'1':'0')}catch{}};
  canvas.onclick=e=>{
    if(!book||!currentFeed(stamp))return;
    const row=hits.find(t=>e.offsetY>=t.y&&e.offsetY<t.y+t.h);
    if(row)recognition.pinDOM(row.p);
  };
  wide.addEventListener('change',restore);
  new ResizeObserver(()=>paint(true)).observe(canvas);
  document.addEventListener('visibilitychange',()=>paint(true));
  function open(){active=true;restore()}
  function close(){active=false;book=null;hits.length=0;canvas.hidden=true}
  return {open,close,update};
})();
