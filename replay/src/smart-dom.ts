// USD-M depth analysis. Never read credentials in this document.
// The launcher substitutes only a deadline in a private local copy.
const smartDOM=(()=>{
  const deadline=0; /* LOCAL_DOM_DEADLINE */
  const local=()=>location.protocol==='file:'&&Date.now()<deadline;
  const cap=()=>local()?100:10;
  const expanded=()=>document.body.classList.contains('domOpen');
  const price=(p:number)=>p.toFixed(1);
  const fmt=(q:number)=>q?(q/1e8).toFixed(3):'·';
  const signed=(q:number)=>q>0?'+'+fmt(q):fmt(q);
  const age=(ms:number)=>ms>=60000?Math.floor(ms/60000)+'m':Math.floor(ms/1000)+'s';
  const bucket=(p:number,step:number)=>Math.floor(Math.round(p*10)/step)*step;
  interface TapeVolume {buy:number;sell:number}
  interface LadderRow extends TapeVolume {p:number;B:number;A:number;plus:number;minus:number;since:number}
  let book:PerpetualDesk|null=null,depth:PerpetualBook|null=null,selected:number|null=null;
  let tape:TapeVolume & {id:number;since:number;levels:Map<number,TapeVolume>};
  let previous:VisibleBook|null=null,changes:{ms:number;p:number;side:Side;diff:number}[]=[],stamp=0,anchor=true,updated=0;
  function resetTape(resetFlow=true){
    if(resetFlow)domFlow.clear();
    $('domTape').textContent='等待成交同步';
    tape={levels:new Map(),buy:0,sell:0,id:0,since:0};
  }
  function clear(){
    domFlow.clear();
    depth=null;previous=null;changes=[];stamp=0;anchor=true;updated=0;inlineDOM.update(null);
    $('domRows').replaceChildren();$('domTotals').textContent='等待深度同步';
    $('domHint').textContent='同步後顯示買賣掛量';$('domClock').textContent='—';
    $('domBalance').textContent='';$('domBalance').style.background='';
  }
  function privileges(){
    for(const o of $('domCount').options)o.disabled=+o.value>cap();
    if(+$('domCount').value>cap())$('domCount').value='10';
    $('domAccess').textContent=local()?'本機已校驗':'未校驗 · 10 檔';
    $('domAccess').title=local()?'校驗有效至 '+fullUtc(deadline)+' UTC':'查看本機校驗方式';
  }
  function close(){
    document.body.classList.remove('domOpen');$('domPanel').hidden=true;
    $('domLaunch').setAttribute('aria-expanded','false');
    $('domInfo').close();clear();resetTape();domFlow.reset();selected=book=null;
  }
  function open(d:PerpetualDesk){
    close();book=d;privileges();$('domCount').value=local()?'20':'10';
    if(local())toggle(true);
  }
  function toggle(show:boolean){
    document.body.classList.toggle('domOpen',show);
    $('domPanel').hidden=!show;$('domLaunch').setAttribute('aria-expanded',String(show));
    anchor=true;privileges();if(show){paint(true)}
  }
  function trade(d:PerpetualDesk,t:Tick){
    if(book!==d||t.id<=tape.id)return;
    if(tape.id&&t.id!==tape.id+1)resetTape();
    domFlow.trade(t);tape.id=t.id;tape.since||=t.ms;
    const row=tape.levels.get(t.exact)||{buy:0,sell:0};
    const key=t.side==='B'?'buy':'sell';
    row[key]+=t.qty;tape[key]+=t.qty;tape.levels.set(t.exact,row);
  }
  function capture(d:PerpetualDesk,b:PerpetualBook,ms:number,fresh:FreshPrices){
    if(d!==book)return;
    if(depth!==b||ms<stamp||ms-stamp>3000)clear();
    depth=b;stamp=ms;
    if(+$('domCount').value>cap()){privileges();previous=null;changes=[];anchor=true}
    const count=Math.min(cap(),+$('domCount').value||10);
    if(b.raw.B.size<count||b.raw.A.size<count){clear();return}
    const next:VisibleBook={B:{seen:new Map()},A:{seen:new Map()}};
    for(const side of ['B','A'] as const){
      const raw=b.raw[side],prior=previous?.[side],bid=side==='B';
      const levels=[...raw].sort((a,b)=>bid?b[0]-a[0]:a[0]-b[0]).slice(0,count);
      const seen=next[side].seen;
      for(const [p,q] of levels){
        const old=prior?.seen.get(p);
        seen.set(p,{q,since:old?.since??ms});
        // Crossing the visible rank boundary alone is not an addition.
        if(old||prior&&fresh[side].has(p)){
          const diff=q-(old?.q||0);
          if(diff)changes.push({ms,p,side,diff});
        }
      }
      if(prior)for(const [p,row] of prior.seen){
        if(!seen.has(p)&&!raw.has(p))changes.push({ms,p,side,diff:-row.q});
      }

    }
    mbpPanel.depth(d.book,fresh.ms,next);
    previous=next;inlineDOM.update(next,ms);domFlow.frame(fresh.ms,next);
    while(changes.length&&changes[0].ms<=ms-5000)changes.shift();
    if(expanded()&&!d.split&&ms-updated>=180)paint();
  }
  function ladder(){
    if(!previous||!depth)return null;
    const step=Math.round(+$('domGroup').value*10);
    const groups=new Map<number,LadderRow>(),net={B:0,A:0},sum={B:0,A:0};
    let peak=0;
    for(const side of ['B','A'] as const){
      for(const [p,t] of previous[side].seen){
        const k=bucket(p,step);
        const row=groups.get(k)||{p:k/10,B:0,A:0,plus:0,minus:0,since:stamp,buy:0,sell:0};
        row[side]+=t.q;
        row.since=Math.min(row.since,t.since);sum[side]+=t.q;
        peak=Math.max(peak,row[side]);groups.set(k,row);
      }
    }
    for(const t of changes){
      net[t.side]+=t.diff;
      const row=groups.get(bucket(t.p,step));
      if(row)row[t.diff>0?'plus':'minus']+=Math.abs(t.diff);
    }
    for(const [p,t] of tape.levels){
      const row=groups.get(bucket(p,step));
      if(row){row.buy+=t.buy;row.sell+=t.sell}
    }
    return {rows:[...groups.values()].sort((a,b)=>b.p-a.p),step,peak,net,sum};
  }
  function paint(force=false){
    if(!expanded()||!book)return;
    if(+$('domCount').value>cap()){privileges();clear();return}
    if(!depth||!previous||!currentFeed(stamp)){if(previous)clear();return}
    if(!force&&updated===stamp)return;
    updated=stamp;
    const snapshot=ladder();if(!snapshot||depth.bbo.A==null||depth.bbo.B==null)return;
    const {rows,peak,step,net,sum}=snapshot;
    const share=Math.round(100*sum.B/(sum.B+sum.A));
    const heavy=Math.max(.001,+$('domLarge').value||10)*1e8;
    const balance=$('domBalance');
    balance.style.background='linear-gradient(90deg,#19483e '+share+'%,#552a36 '+share+'%)';
    balance.innerHTML='<span>買 '+fmt(sum.B)+' · '+share+'%</span><span>賣 '+fmt(sum.A)+' · '+(100-share)+'%</span>';
    $('domClock').textContent=stampUtc(stamp)+' UTC · 價差 '+price(depth.bbo.A-depth.bbo.B);
    $('domTotals').textContent='5s 掛量淨變　買 '+signed(net.B)+'　賣 '+signed(net.A);
    $('domTape').textContent=book.book.connected&&tape.since?'自 '+stampUtc(tape.since)+'　主買 '+fmt(tape.buy)+'　主賣 '+fmt(tape.sell)+'　Σ '+fmt(tape.buy+tape.sell)+'　Δ '+signed(tape.buy-tape.sell):'等待成交同步';
    const bar=(q:number,bid:boolean)=>'<span class="'+(bid?'domBid':'domAsk')+(q>=heavy?' domBig':'')+'" style="--bar:'+100*q/Math.max(peak,1)+'%">'+fmt(q)+'</span>';
    const container=$('domRows'),best=bucket(depth.bbo.B,step)/10;
    while(container.children.length>rows.length)container.lastChild!.remove();
    const showTrades=book.book.connected;
    rows.forEach((t,i)=>{
      let el=container.children[i] as HTMLButtonElement & {_prior?:string};
      if(!el){el=document.createElement('button');container.append(el)}
      const delta=t.buy-t.sell;
      el.className='domLine'+(t.p===best?' domMid':'')+(t.p===selected?' domSelected':'');
      el.dataset.price=String(t.p);
      el.title=price(t.p)+(step>1?' ～ '+price(t.p+(step-1)/10):'')+' USDT · 累計成交 '+(showTrades?fmt(t.buy+t.sell):'—')+' BTC';
      const html='<span>'+age(stamp-t.since)+'</span><span class="domUp">'+fmt(t.plus)+'</span><span class="domDown">'+fmt(t.minus)+'</span>'+
        bar(t.B,true)+'<b>'+price(t.p)+'</b>'+bar(t.A,false)+
        '<span class="domDown">'+(showTrades?fmt(t.sell):'—')+'</span><span class="domUp">'+(showTrades?fmt(t.buy):'—')+'</span>'+
        '<span class="'+(delta>0?'domUp':delta<0?'domDown':'')+'">'+(showTrades?signed(delta):'—')+'</span>';
      if(el._prior!==html)el.innerHTML=el._prior=html;
    });
    const t=rows.find(r=>r.p===selected);
    $('domHint').textContent=selected==null?'點價位可固定到主圖 · 金色為大額掛單':price(selected)+(t?'　掛量 '+fmt(t.B+t.A)+'　成交 '+(showTrades?fmt(t.buy+t.sell):'—')+'　5s 淨變 '+signed(t.plus-t.minus):' · 已超出顯示檔位');
    if(anchor&&container.clientHeight){
      const line=container.querySelector<HTMLElement>('.domMid');
      if(line)container.scrollTop=line.offsetTop-container.clientHeight/2;
      anchor=false;
    }
  }
  const stampUtc=(ms:number)=>new Date(ms).toISOString().slice(11,19);
  $('domLaunch').onclick=()=>toggle(true);
  $('domBack').onclick=()=>toggle(false);
  $('domAccess').onclick=()=>$('domInfo').showModal();
  $('domGroup').onchange=()=>{anchor=true;selected=null;paint(true)};
  $('domCount').onchange=()=>{privileges();clear();selected=null};
  $('domLarge').onchange=()=>{const el=$('domLarge');if(!el.validity.valid||!(+el.value>0))el.value=String(10);paint(true)};
  $('domRecenter').onclick=()=>{anchor=true;paint(true)};
  $('domZero').onclick=()=>{resetTape(false);paint(true)};
  let pressed:string|undefined|null;
  $('domRows').onpointerdown=e=>{pressed=(e.target as Element).closest<HTMLElement>('button')?.dataset.price};
  $('domRows').onclick=e=>{
    const row=(e.target as Element).closest<HTMLElement>('button');
    if(!row||!previous||!currentFeed(stamp))return;
    selected=Number(e.detail&&pressed?pressed:row.dataset.price);pressed=null;
    recognition.pinDOM(selected);paint(true);
  };
  function tick(){
    if(!book)return;
    if(+$('domCount').value>cap()){privileges();clear()}
    if(!local()&&$('domAccess').textContent!=='未校驗 · 10 檔')privileges();
    if(previous&&!currentFeed(stamp))clear();
    domFlow.tick(book.book.connected,book.book);
    if(expanded())paint();
  }
  return {open,close,capture,trade,clear,resetTape,tick,ladder,cap};
})();
