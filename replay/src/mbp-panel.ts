// The public feed only exposes price levels. Never manufacture order IDs or
// add a detection to traded volume, Footprint, CVD or verified joint signals.
type FlowKind=MbpKind;
type FlowCandidate=MbpEvent;
const mbpPanel=(()=>{
  const names={iceberg:'冰山',sweep:'掃單',stop:'停損連鎖'},colors={iceberg:'#67bdff',sweep:'#c39aff',stop:'#ffad61'};
  const buttons=[...$('flowFilters').querySelectorAll('button')];
  const disabled=new Set<FlowKind>();
  const id=(e:FlowCandidate)=>e.id;
  const qty=(n:number)=>n.toLocaleString('en-US',{maximumFractionDigits:4});
  const price=(n:number)=>n.toLocaleString('en-US',{minimumFractionDigits:1,maximumFractionDigits:1});
  const make=()=>MbpSignals.create('BTCUSDT',.1);
  type Engine=ReturnType<typeof make>;
  let engine:Engine|undefined,book:MonthBook|undefined,start=0;
  let cached:FlowCandidate[]=[],selected='',lastRows='',lastEvidence='',lastDepth=0;
  const hits:{x:number;y:number;e:FlowCandidate}[]=[];
  const historyRows=new Map<number,FlowCandidate[]>();
  const pending=new Map<number,TickTape>();
  const analyzed=new Set<number>();
  let job:Timer|undefined,epoch=0,activeMs=-1;
  function close(){
    if(book)livePanel.close();
    clearTimeout(job);epoch++;job=undefined;activeMs=-1;
    pending.clear();analyzed.clear();historyRows.clear();hits.length=0;cached=[];
    selected=lastRows=lastEvidence='';book=engine=undefined;lastDepth=0;
  }
  function open(b:MonthBook){
    close();book=b;start=b.end+1;engine=make();
    livePanel.open('Binance · MBP',10);
  }
  const normalized=(t:TapePrint)=>({ts:t.ms,price:t.exact,qty:t.qty/1e8,side:t.side==='B'?'buy' as const:'sell' as const,id:t.id});
  function trade(b:MonthBook,t:Tick){
    if(book!==b||!engine)return;
    analyzed.add(quarterAt(t.ms));
    if(analyzed.size>192)analyzed.delete(analyzed.values().next().value!);
    engine.trade(normalized(t));
    if(b.connected&&b.follow&&!b.stopped)
      livePanel.trade(Date.now(),t.ms,Math.round(t.exact*10),t.qty/1e8,t.side==='B'?1:-1,t.id);
  }
  function depth(b:MonthBook,ts:number,snapshot:VisibleBook){
    if(b!==book||!b.connected||!engine||!currentFeed(ts)||!currentFeed(b.end))return;
    if(lastDepth&&(ts<lastDepth||ts-lastDepth>1500))breakDepth();
    lastDepth=ts;
    const side=(s:Side)=>Array.from(snapshot[s].seen,([p,row]):[number,number]=>[p,row.q/1e8]);
    const bids=side('B'),asks=side('A');
    engine.depth({ts,bids,asks});
    if(!b.follow||b.stopped)return livePanel.clear('回看中 · 暫停即時判讀');
    const now=Date.now();
    if(!livePanel.ready(now,ts))return;
    // Use only levels that were already available, independent of chart zoom.
    const levels=recognition.customPrices.map(p=>({price:Math.round(p*10),name:'自訂價位'}));
    const prev=b.quarters.get(quarterAt(Math.min(b.end,ts))-QUARTER);
    if(prev&&!prev.provisional)levels.push({price:Math.round(prev.high*10),name:'前 15m 高點'},
      {price:Math.round(prev.low*10),name:'前 15m 低點'});
    const ticks=(rows:LivePair[])=>rows.slice(0,20).map(([p,q]):LivePair=>[Math.round(p*10),q]);
    livePanel.depth(now,ts,ticks(bids),ticks(asks),levels,()=>{
      for(const e of engine!.events()){
        const buy=e.kind==='iceberg'?e.resting==='bid':e.side==='buy';
        livePanel.hint(e.id,e.end,e.kind,Math.round(e.price*10),buy?1:-1);
      }
    });
  }
  function breakDepth(){lastDepth=0;engine?.resetDepth();if(book)livePanel.clear('深度重新同步中')}
  function breakStream(){
    if(!engine)return;
    livePanel.clear('成交重新同步中');
    cached=cached.concat(engine.events()).slice(-300);
    engine.reset();lastDepth=0;
  }
  function invalidate(from:number,to:number){
    breakStream();
    cached=cached.filter(e=>e.ts<from||e.ts>=to);
    for(let ms=from;ms<to;ms+=QUARTER){historyRows.delete(ms);analyzed.delete(ms)}
  }
  // Only independently verified closed quarters reach this queue. Scan in
  // short slices so reading an existing day file cannot block a chart gesture.
  function history(b:MonthBook,ms:number,tape:TickTape){
    if(book!==b||ms>=start||historyRows.has(ms)||activeMs===ms||pending.has(ms))return;
    if(pending.size>=32)return;
    pending.set(ms,tape);
    if(job==null)job=setTimeout(next,0);
  }
  function next(){
    job=undefined;activeMs=-1;
    if(!pending.size||!book)return;
    const [ms,tape]=pending.entries().next().value!;
    activeMs=ms;pending.delete(ms);
    // Reuse only a verified, contiguous prior minute in the same tape format.
    const previous=book.quarters.get(ms-QUARTER)?.tape;
    const head=tape.msAt(0);
    const contiguous=previous&&'ticks' in tape&&previous.ticks.at(-1)?.id===book.quarters.get(ms)!.firstId!-1;
    const prior=head<ms?tape:contiguous?previous:undefined;
    function* withWarmup(){
      if(prior)yield* prior.rows(ms-1,tradeIndex(prior,ms-60000));
      yield* tape.rows(ms+QUARTER-1,tradeIndex(tape,ms));
    }
    const decoder=make(),version=epoch,iter=withWarmup();
    function step(){
      if(version!==epoch)return;
      const end=performance.now()+5;
      do{
        const item=iter.next();
        if(item.done){
          historyRows.set(ms,decoder.events().filter(e=>e.ts>=ms));
          if(historyRows.size>192)historyRows.delete(historyRows.keys().next().value!);
          job=setTimeout(next,0);
          if(stocked&&fp.g&&ms+QUARTER>fp.g.bounds[0]&&ms<=fp.g.bounds[1])requestPlot(true);
          return;
        }
        decoder.trade(normalized(item.value));
      }while(performance.now()<end);
      job=setTimeout(step,0);
    }
    step();
  }
  function visible(g:PlotView){
    if(!book||!engine)return [];
    const end=Math.min(book.time,(g.to+1)*g.span-1),begin=g.bounds[0];
    const rows:FlowCandidate[]=[];
    let parts=0;
    const total=1+quarterAt(end)/QUARTER-quarterAt(begin)/QUARTER;
    const tail=engine.events();
    for(const ms of analyzed)if(ms<=end&&ms+QUARTER>begin)parts++;
    // An older viewport can have only K lines, or an already loaded daily tape.
    // Do not download extra files for signals. Keep time and memory bounded.
    for(let t=quarterAt(Math.min(start-1,end));t+QUARTER>begin;t-=QUARTER){
      const data=historyRows.get(t);
      if(data){if(rows.length<600)rows.push(...data);parts++}
      else if(t>=end-24*QUARTER){
        const tape=book.tapes.get(utcDay(t))??book.quarters.get(t)?.tape;
        if(tape)history(book,t,tape);
      }

    }
    rows.push(...cached,...tail);
    const scope=$('flowScope'),note='已分析 '+parts+' / '+total+' 段 15m · '+(!book.follow?'回放':book.stopped?'已停止':currentFeed(lastDepth)?'深度接收中':'深度未同步');
    if(scope.textContent!==note)scope.textContent=note;
    return rows.filter(e=>e.ts>=begin&&e.ts<=end&&e.ts<(g.to+1)*g.span)
      .sort((a,b)=>b.ts-a.ts).slice(0,300);
  }
  function describe(e?:FlowCandidate){
    const box=$('flowEvidence'),b=book!;
    const title=disabled.size===3?'圖上標記已全部隱藏。':!b.follow?'回放僅顯示游標以前的候選。':!b.connected?'等待成交同步。':
      !currentFeed(lastDepth)?'等待連續深度，暫停判讀冰山。':'正在比對成交與掛量，尚未達到門檻。';
    const key=e?id(e)+selected+e.evidence:title;
    if(lastEvidence===key)return;
    lastEvidence=key;box.replaceChildren();
    if(!e){box.textContent=title;return}
    const header=document.createElement('header'),num=document.createElement('strong'),time=document.createElement('small');
    header.dataset.flow=e.kind;
    header.textContent='疑似'+names[e.kind]+' · '+(e.side==='buy'?'主動買入':'主動賣出');
    if(selected){
      const clear=document.createElement('button');clear.textContent='取消固定 ×';
      clear.onclick=()=>{selected='';requestPlot(true)};header.append(clear);
    }
    num.textContent=price(e.price)+'  ·  '+qty(e.qty)+' BTC';
    time.textContent=new Date(e.ts).toISOString().slice(5,23).replace('T',' ')+' UTC';
    box.append(header,num,time,document.createTextNode(e.evidence));
  }
  function select(e:FlowCandidate){
    if(!book||e.ts>book.time||disabled.has(e.kind))return;
    selected=id(e);terminalUI.signals();plotNavigation.halt();
    fp.mouse=layers.hover=null;
    if(fp.g&&(fp.g.y(e.price)<14||fp.g.y(e.price)>fp.g.bottom-14))fp.centre=e.price;
    requestPlot(true);
  }
  function list(rows:FlowCandidate[]){
    const shown=rows.slice(0,60),key=shown.map(id).join('|')+'#'+selected;
    if(lastRows===key)return;
    lastRows=key;
    const root=$('flowRows'),items=document.createDocumentFragment();
    for(const e of shown){
      const row=document.createElement('button');
      row.dataset.flow=e.kind;row.setAttribute('aria-pressed',String(id(e)===selected));
      row.title=fullUtc(e.ts)+' UTC · '+e.evidence;
      const time=document.createElement('time'),label=document.createElement('b'),size=document.createElement('span');
      time.textContent=stamp(e.ts).slice(0,8);label.textContent=names[e.kind].slice(0,2);
      size.className=e.side;size.textContent=(e.side==='buy'?'+':'−')+qty(e.qty);
      row.append(time,label,document.createTextNode(e.price.toFixed(1)),size);
      row.onclick=()=>select(e);items.append(row);
    }
    if(!shown.length)items.append(disabled.size===3?'選取上方類型，顯示圖上標記。':'目前範圍沒有符合條件的候選。');
    root.replaceChildren(items);
  }
  function paint(c:Ctx,g:PlotView){
    hits.length=0;
    if(!book)return;
    const all=visible(g);
    for(const el of buttons){
      const counter=el.querySelector('b')!,count=String(all.filter(e=>e.kind===el.dataset.flow).length);
      if(counter.textContent!==count)counter.textContent=count;
    }
    const rows=all.filter(e=>!disabled.has(e.kind));
    const chosen=rows.find(e=>id(e)===selected);
    if(!chosen)selected='';
    describe(chosen??rows[0]);list(rows);
    const range=$('flowRange'),label=(pending.size||activeMs>=0?'分析成交中':'最近 '+Math.min(rows.length,60)+' 筆')+'　 UTC  /  USDT  /  BTC';
    if(range.textContent!==label)range.textContent=label;
    c.save();c.beginPath();c.rect(0,0,g.edge,g.bottom);c.clip();
    c.setLineDash([]);c.lineWidth=1.3;c.textAlign='center';c.textBaseline='middle';c.font='bold 10px system-ui';
    // Reserve a slot for each type per candle before showing repeated
    // signals. An offset badge is connected to the observed price.
    const first=new Set<string>(),repeats:FlowCandidate[]=[],priority:FlowCandidate[]=[];
    if(chosen)rows.unshift(...rows.splice(rows.indexOf(chosen),1));
    for(const e of rows){
      const group=Math.floor(e.ts/g.span)+'/'+e.kind;
      (first.has(group)?repeats:priority).push(e);first.add(group);
    }
    const primary=priority.length;
    const ordered=priority.concat(repeats);
    for(const [index,e] of ordered.entries()){
      const m=Math.floor(e.ts/g.span);
      const x=g.x(m+(g.compact?.5:1)),y=g.y(e.price),ink=colors[e.kind],fixed=chosen===e;
      if(g.x(m+1)<0||g.x(m)>=g.edge||y<0||y>=g.bottom)continue;
      const cx=Math.max(10,Math.min(g.edge-10,x)),center=Math.max(10,Math.min(g.bottom-10,y));
      const cy=(index<primary?[0,-19,19,-38,38]:[0]).map(d=>center+d)
        .find(py=>py>=9&&py<=g.bottom-9&&!hits.some(h=>Math.abs(cx-h.x)<18&&Math.abs(py-h.y)<18));
      if(cy==null)continue;
      if(Math.abs(cy-y)>9){
        const end=cx+(cx>g.edge-22?-1:1)*12;
        c.strokeStyle=ink;c.beginPath();c.moveTo(cx,cy);c.lineTo(end,cy);c.lineTo(end,y);c.stroke();
        c.fillStyle=ink;c.fillRect(end-2,y-2,4,4);
      }
      if(fixed){
        c.strokeStyle=ink;c.setLineDash([4,4]);c.beginPath();c.moveTo(0,y);c.lineTo(g.edge,y);c.stroke();c.setLineDash([]);
      }
      c.beginPath();c.arc(cx,cy,8,0,Math.PI*2);c.fillStyle=fixed?ink:'#0a1323';c.fill();
      c.strokeStyle=ink;c.stroke();c.fillStyle=fixed?'#09111d':ink;
      c.fillText(names[e.kind][0],cx,cy);
      hits.push({x:cx,y:cy,e});
      g.labelBoxes?.push({x:cx-9,y:cy-9,w:18,h:18});
      if(hits.length>=60)break;
    }
    c.restore();
  }
  for(const btn of buttons)btn.onclick=()=>{
    const k=btn.dataset.flow as FlowKind;
    if(disabled.has(k))disabled.delete(k);else disabled.add(k);
    btn.setAttribute('aria-pressed',String(!disabled.has(k)));requestPlot(true);
  };
  const at=(p:Point)=>hits.find(h=>Math.hypot(p.x-h.x,p.y-h.y)<=10)?.e;
  return {open,close,trade,depth,history,invalidate,breakStream,breakDepth,paint,at,select};
})();
