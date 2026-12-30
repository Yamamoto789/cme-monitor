// Static Pages player. Snapshots are sparse across symbols, never across steps.
(()=>{
  type SymbolKey='ESH7'|'NQH7';
  type DepthRow=[number,'A'|'B',number,number|null,number[]|null];
  type Snapshot={rows:DepthRow[];trades:number};
  type Frame={ms:number;kind:string}&Partial<Record<SymbolKey,Snapshot>>;
  const el=(id:string)=>document.getElementById(id)!;
  const steps:Frame[]=JSON.parse(el('fixture').textContent!);
  const books={} as Record<SymbolKey,Snapshot>;
  const history=steps.map(s=>{
    if(s.ESH7)books.ESH7=s.ESH7;
    if(s.NQH7)books.NQH7=s.NQH7;
    return {...books};
  });
  const level=(s:SymbolKey)=>s==='ESH7'?22000:80000;
  const quote=(i:number,s:SymbolKey)=>history[i][s].rows.find(row=>row[0]===level(s));
  const peak=history.findIndex((_,i)=>quote(i,'ESH7')?.[2]===500);
  const last=steps.length-1,base=peak-2;
  const marks=[base,peak,last],ids=['base','peak','end'];
  const offset=(i:number)=>steps[i].ms-steps[base].ms;
  const seek=el('seek') as HTMLInputElement,rate=el('rate') as HTMLSelectElement;
  const price=(tick:number)=>(tick/4).toFixed(2);
  let symbol:SymbolKey='ESH7',idx=peak,playing=false,raf=0,clock=offset(peak),started=0,current=clock;
  seek.max=String(last);
  function drawGraph(){
    const x=(ms:number)=>20+ms/offset(last)*412;
    const y=(qty:number)=>99-qty/500*85;
    const [a,b,c]=marks.map(i=>quote(i,symbol)![2]);
    const tx=x(offset(peak)),end=x(offset(last));
    const path='M20 '+y(a)+' H'+tx+' V'+y(b)+' H'+end+' V'+y(c)+' H450';
    el('trace').innerHTML='<defs><linearGradient id="area" x2="0" y2="1"><stop stop-color="#50e1bd" stop-opacity=".29"/><stop offset="1" stop-color="#50e1bd" stop-opacity=".03"/></linearGradient></defs>'+
      [14,56,99].map(v=>'<path d="M10 '+v+'H450" stroke="#2d3e4f" stroke-dasharray="4 4"/>').join('')+
      '<path d="'+path+' V105 H20 Z" fill="url(#area)"/><path d="'+path+'" stroke="#50e1bd" stroke-width="2" fill="none"/>'+
      marks.map((i,j)=>'<text x="'+x(offset(i))+'" y="124" font-size="12" fill="#a9c0d6" text-anchor="middle">'+(j?'+':'')+offset(i)+' ms</text>').join('')+
      '<g id="cursor"><path d="M0 5V106" stroke="#fff" stroke-dasharray="3 3"/><circle id="dot" r="5" stroke="#101923" stroke-width="2" fill="white"/></g>';
    marks.forEach((i,j)=>{
      el(ids[j]).innerHTML=['起始掛量','ES 加量時','ES 回落時'][j]+'<strong>'+quote(i,symbol)![2]+' 口</strong>';
    });
    el('level').textContent=symbol+' · '+price(level(symbol))+' 買量';
    el('symbol').textContent=symbol+' · 訂單簿';
    el('es').setAttribute('aria-pressed',String(symbol==='ESH7'));
    el('nq').setAttribute('aria-pressed',String(symbol==='NQH7'));
  }
  function move(ms:number){
    current=ms;
    el('cursor').setAttribute('transform','translate('+(20+Math.max(0,ms)/offset(last)*412)+' 0)');
    el('elapsed').textContent=idx<base?'建立初始盤口':'+'+Math.max(0,Math.round(ms))+' ms';
  }
  function render(center=false){
    const before=performance.now();
    const book=history[idx][symbol],q=quote(idx,symbol);
    seek.value=String(idx);
    el('step').textContent='步驟 '+(idx+1)+' / '+steps.length;
    el('event').textContent=steps[idx].kind+' · '+book.trades+' 筆成交';
    (el('prev') as HTMLButtonElement).disabled=idx===0;
    (el('next') as HTMLButtonElement).disabled=idx===last;
    el('play').textContent=playing?'Ⅱ 暫停':idx===last?'↻ 重播':'▶ 播放';
    ids.forEach((id,i)=>el(id).setAttribute('aria-pressed',String(idx===marks[i])));
    el('qty').textContent=q?String(q[2]):'—';
    el('verified').textContent='逐單核對 '+book.rows.filter(r=>r[3]!=null).length+' / '+book.rows.length+' 檔';
    el('queue').textContent=price(level(symbol))+'　'+(q?.[4]?'排隊量　'+q[4].join('、')+' 口':q?'等待逐單量與價位掛量吻合':'等待深度快照');
    el('explain').textContent=idx<base?'正在建立 ES 和 NQ 的訂單簿。可用單步檢查訂閱和快照，或點上方按鈕跳到指定時刻。':
      symbol==='NQH7'?'同一時段，NQ 的買一掛量保持在 20 口。切回 ES 比較 130 毫秒內的變化。':
      q?.[3]==null?'逐單更新已到，價位總量尚未跟上。此時保留上次價位掛量，暫不顯示委託數。再按一次單步即可核對。':
      '買一從 20 口增至 500 口，130 毫秒後回落至 20 口。這段合成資料只有掛量變化，沒有相應成交。';
    move(current);
    el('cursor').style.display=idx<base?'none':'';
    el('dot').setAttribute('cy',String(99-(q?.[2]??0)/500*85));
    const depth=el('depth'),scroll=depth.scrollTop;
    const max=Math.max(1,...book.rows.map(r=>r[2]));
    const box=(qty:number)=>'<i style="width:'+qty/max*100+'%"></i>'+qty;
    depth.innerHTML=book.rows.map(([p,side,n,count])=>
      '<div class="tick'+(p===level(symbol)?' focus':'')+'"><span class="bid">'+(side==='B'?box(n):'')+'</span><span>'+price(p)+'</span><span class="ask">'+(side==='A'?box(n):'')+'</span><span class="muted">'+(count??'—')+'</span></div>').join('')||'<div class="empty">等待 '+symbol+' 深度快照</div>';
    const focus=depth.querySelector<HTMLElement>('.focus');
    depth.scrollTop=focus&&(center||!scroll)?focus.offsetTop-depth.offsetTop-Math.floor(depth.clientHeight/focus.clientHeight/2)*focus.clientHeight:scroll;
    el('duration').textContent='瀏覽器更新訂單簿 '+(performance.now()-before).toFixed(2)+' ms · 不含繪製';
  }
  function jump(i:number){
    cancelAnimationFrame(raf);playing=false;
    idx=Math.min(last,Math.max(0,i));
    current=offset(idx);render(true);
  }
  function advance(now:number){
    const time=clock+(now-started)*Number(rate.value);
    const from=idx;
    while(idx<last&&offset(idx+1)<=time)idx++;
    if(idx===last){jump(last);return}
    if(idx!==from)render(true);
    move(time);raf=requestAnimationFrame(advance);
  }
  function toggle(){
    if(playing){cancelAnimationFrame(raf);playing=false;render();return}
    if(idx===last){idx=0;current=offset(0)}
    playing=true;clock=current;started=performance.now();render(true);raf=requestAnimationFrame(advance);
  }
  function select(s:SymbolKey){symbol=s;drawGraph();render(true)}
  el('es').onclick=()=>select('ESH7');
  el('nq').onclick=()=>select('NQH7');
  ids.forEach((id,i)=>el(id).onclick=()=>jump(marks[i]));
  seek.oninput=()=>jump(Number(seek.value));
  el('prev').onclick=()=>jump(idx-1);
  el('next').onclick=()=>jump(idx+1);
  el('restart').onclick=()=>jump(0);
  el('play').onclick=toggle;
  rate.onchange=()=>{if(playing){clock=current;started=performance.now()}};
  document.addEventListener('keydown',e=>{
    if(e.altKey||e.metaKey||e.ctrlKey||(e.target as HTMLElement).matches('input,select'))return;
    if(e.key==='ArrowLeft'||e.key==='ArrowRight')jump(idx+(e.key==='ArrowLeft'?-1:1));
    else if(e.key===' '&&!(e.target as HTMLElement).matches('button'))toggle();
    else return;
    e.preventDefault();
  });
  select('ESH7');
})();
