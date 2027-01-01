// One live stream per desk. Every observation is stamped when received on this page.
// Never mix a historical candle, a delayed MBO label or a replay cursor into the tape.
type LivePair=[number,number];
const livePanel=(()=>{
  const labels:Record<LiveKind,string>={breakout:'有效突破',falseBreak:'假突破',defense:'守住關鍵位',
    continuation:'趨勢延續',reversal:'潛在反轉',vacuum:'流動性真空',stopReversal:'掃流動性後反轉'};
  const phase={forming:'形成中',confirmed:'條件成立',invalidated:'已失效'};
  const name=(s:LiveSignal)=>s.kind==='defense'?(s.dir===1?'支撐守住':'遇阻回落'):labels[s.kind];
  const ink=(s:LiveSignal)=>s.phase==='invalidated'?'#90a2bb':s.dir===1?'#50dfb4':'#ff8191';
  const root=$('scenarioPanel'),status=$('scenarioState'),detail=$('scenarioDetail'),list=$('scenarioList');
  const filter=$('scenarioFilter'),marks=$('scenarioMarks');
  let engine:ReturnType<typeof LiveScenarios.create>|undefined;
  let activity=0,capture=0,observed=0,since=0,tradeAt=0,serial=0,source='',scale=1,cache='',chosen='';
  let timer:Timer|undefined,signals:LiveSignal[]=[],hits:{x:number;y:number;w:number;id:string}[]=[];
  const seen=new Set<string>();
  // CME chart coordinates are ticks. Only the price labels use index points.
  const fmtPrice=(p:number)=>(p/(scale===10?10:4)).toLocaleString('en-US',{minimumFractionDigits:scale===10?1:2,maximumFractionDigits:scale===10?1:2});
  const price=(p:number)=>scale===10?p/10:p;
  const repaint=()=>{if(stocked&&fp.g&&(r.continuous||r.rit))requestPlot(true)};
  const rows=()=>signals.filter(s=>!filter.value||s.kind===filter.value);
  // Score the raw live stream independently of the chart's filter, marker limit and retention.
  const forward=LiveForward.create();
  const horizons=[
    {sec:10,label:'10 秒',button:$('forward10')},{sec:30,label:'30 秒',button:$('forward30')},
    {sec:60,label:'1 分',button:$('forward60')},{sec:300,label:'5 分',button:$('forward300')}
  ];
  const direction=$('forwardSide'),reset=$('forwardReset');
  let selected=horizons[1],lastUpdate=0,signature='',scope='',armedUntil=0;
  type Result=Omit<LiveForwardRow,'kind'>;
  const count=(v:Result)=>v.wins+v.losses+v.flat;
  const ratio=(v:Result)=>count(v)?(100*v.wins/count(v)).toFixed(1)+'%':'—';
  const mean=(value:number,n:number)=>n?(value>0?'+':'')+(value/n).toFixed(1):'—';
  function cell(el:HTMLElement,value:string,move=0){
    const span=document.createElement('span');
    span.textContent=value;
    if(move)span.dataset.move=move>0?'up':'down';
    el.append(span);
  }
  function disarm(now:number){
    if(armedUntil&&now>=armedUntil){armedUntil=0;reset.textContent='歸零'}
  }
  function updateStats(now:number,force=false){
    disarm(now);
    if(!force&&now>=lastUpdate&&now-lastUpdate<500)return;
    lastUpdate=now;
    const kind=filter.value as LiveKind|'',dir=direction.value==='1'?1:direction.value==='-1'?-1:undefined;
    const data=horizons.map(h=>{
      const parts=forward.rows(h.sec,kind||undefined,dir);
      const total=parts.reduce<Result>((v,p)=>{
        v.wins+=p.wins;v.losses+=p.losses;v.flat+=p.flat;v.pending+=p.pending;v.excluded+=p.excluded;
        v.sum+=p.sum;v.mfe+=p.mfe;v.mae+=p.mae;return v;
      },{wins:0,losses:0,flat:0,pending:0,excluded:0,sum:0,mfe:0,mae:0});
      return {h,total,parts};
    });
    const key=JSON.stringify([kind,dir,selected.sec,data.map(d=>d.parts)]);
    if(signature===key)return;
    signature=key;
    $('forwardKind').textContent=kind?labels[kind]:'全部情境';
    for(const {h,total:v,parts} of data){
      const n=count(v),b=h.button;
      b.replaceChildren();b.setAttribute('aria-pressed',String(h===selected));
      cell(b,h.label);cell(b,String(n));cell(b,String(v.pending));cell(b,ratio(v));cell(b,mean(v.sum,n),v.sum);
      if(h!==selected)continue;
      $('forwardBrief').textContent=h.label+' · '+(n?ratio(v)+' / '+n+' 筆':v.pending?'待驗 '+v.pending+' 筆':v.excluded?'排除 '+v.excluded+' 筆':'尚無樣本');
      $('forwardCounts').textContent='同向 '+v.wins+' · 反向 '+v.losses+' · 持平 '+v.flat+' · 排除 '+v.excluded;
      $('forwardRange').textContent=n?'平均最大順向 '+(v.mfe/n).toFixed(1)+' 跳 · 逆向 '+(v.mae/n).toFixed(1)+' 跳':'平均最大順向 —  ·  逆向 —';
      const split=$('forwardKinds');split.replaceChildren();
      if(!kind)for(const p of parts){
        if(!count(p)&&!p.pending&&!p.excluded)continue;
        const line=document.createElement('div');
        cell(line,labels[p.kind]);cell(line,count(p)?ratio(p)+' · '+count(p)+' 筆':p.pending?'待驗 '+p.pending+' 筆':'排除 '+p.excluded+' 筆');
        split.append(line);
      }
      $('forwardNote').textContent=!n?(v.pending?'追蹤中，等待到期':v.excluded?'尚無完整樣本':'等待訊號成立'):
        n<30?'樣本少於 30 筆，僅供觀察':'同向率含持平樣本，未計交易成本';
    }
  }
  function resetStats(){
    forward.reset();armedUntil=0;reset.textContent='歸零';updateStats(Date.now(),true);
  }
  function instrument(key:string){
    if(scope===key)return;
    scope=key;clear();resetStats();
  }
  for(const h of horizons)h.button.onclick=()=>{selected=h;updateStats(Date.now(),true)};
  direction.onchange=()=>updateStats(Date.now(),true);
  reset.onclick=()=>{
    const now=Date.now();
    if(now<armedUntil){resetStats();return}
    armedUntil=now+4000;reset.textContent='確認全清';
  };
  function render(message=''){
    const shown=rows(),items=shown.slice(0,6);
    const focus=items.find(s=>s.id===chosen)??items[0];
    if(!focus||focus.id!==chosen)chosen='';
    const hint=message||(!tradeAt?'等待連續成交與雙邊深度':!focus?(observed-since<8000?'正在累積成交基準':'觀察中 · 尚無符合條件的訊號'):source);
    const key=JSON.stringify([hint,chosen,items]);
    if(cache===key)return;
    cache=key;status.textContent=hint;
    list.replaceChildren();detail.replaceChildren();detail.hidden=!focus;
    if(!focus)return;
    for(const s of items){
      const btn=document.createElement('button');
      btn.dataset.side=s.dir===1?'up':'down';btn.dataset.phase=s.phase;
      btn.setAttribute('aria-pressed',String(s===focus));
      const title=document.createElement('b'),px=document.createElement('span'),state=document.createElement('small');
      title.textContent=(s.dir===1?'↑ ':'↓ ')+name(s);
      px.textContent=fmtPrice(s.level);state.textContent=phase[s.phase];
      btn.title=stamp(s.ts)+' UTC · '+s.evidence.join(' · ');
      btn.append(title,px,state);btn.onclick=()=>select(s.id);list.append(btn);
    }
    const caption=document.createElement('div');
    caption.textContent=stamp(focus.ts)+' UTC · '+source+' · 成交價 '+fmtPrice(focus.price);
    detail.append(caption);
    for(const fact of focus.evidence){
      const line=document.createElement('div');line.textContent=fact;detail.append(line);
    }
  }
  function select(id:string,fromPlot=false){
    if(!rows().some(s=>s.id===id))return;
    chosen=chosen===id&&!fromPlot?'':id;
    if(fromPlot&&r.continuous)terminalUI.signals();
    if(fromPlot&&r.rit)root.scrollIntoView({block:'nearest'});
    render();repaint();
  }
  function clear(reason='等待連續成交與雙邊深度'){
    if(!engine)return;
    const redraw=signals.length>0;
    if(activity||capture||tradeAt){engine.reset();forward.gap();updateStats(Date.now(),true)}
    seen.clear();signals=[];hits=[];chosen='';activity=capture=observed=since=tradeAt=serial=0;
    render(reason);if(redraw)repaint();
  }
  function close(){
    clearInterval(timer);timer=undefined;
    clear();engine=undefined;root.hidden=true;
  }
  function expire(now:number){
    disarm(now);
    if(r.continuous&&!r.follow)clear('回看中 · 暫停即時判讀');
    else if(capture&&(now<observed||now-activity>=1500||now-capture>=1500||tradeAt&&now-tradeAt>=3000))
      clear('行情延遲 · 等待重新同步');
  }
  function open(label:string,divisor:number,watch=true){
    close();source=label;scale=divisor;engine=LiveScenarios.create(scale===10?'btc':'cme');cache='';
    scope=label;resetStats();root.hidden=false;render();
    if(watch)timer=setInterval(()=>expire(Date.now()),250);
  }
  function trade(now:number,ts:number,p:number,q:number,dir:Direction,id:number){
    if(!engine||!capture)return;
    if(now<observed||now-ts>=1500||ts>now+250||now-activity>=1500||serial&&id!==serial+1||
      tradeAt&&now-tradeAt>=3000||!Number.isSafeInteger(p)||p<=0||!Number.isFinite(q)||q<=0){
      clear('成交中斷 · 等待重新同步');return;
    }
    serial=id;tradeAt=observed=now;
    engine.trade(now,p,q,dir);
    forward.trade(now,p);
  }
  function hint(id:string,end:number,kind:MbpKind,p:number,dir:Direction){
    if(!engine||!tradeAt||end<since||observed-end>1500||end>observed+250||seen.has(id))return;
    seen.add(id);
    if(seen.size>512)seen.delete(seen.values().next().value!);
    engine.hint(observed,kind,p,dir);
  }
  function ready(now:number,ts:number,ttl=1500){
    if(!engine)return false;
    if(now<observed||ts<capture||now-ts>=ttl||ts>now+250||!Number.isSafeInteger(ts)||ts<=0){
      clear('深度不同步 · 暫停判讀');return false;
    }
    if(capture&&(now-activity>=ttl||ts-capture>=ttl||tradeAt&&now-tradeAt>=3000))clear();
    if(ts===capture||now===activity)return false;
    return true;
  }
  function depth(now:number,ts:number,bids:LivePair[],asks:LivePair[],levels:LiveLevel[],hints:()=>void){
    const valid=(a:LivePair[],dir:Direction)=>a.length>0&&a.every(([p,q],i)=>Number.isSafeInteger(p)&&p>0&&Number.isFinite(q)&&q>0&&(!i||(a[i-1][0]-p)*dir>0));
    if(!engine||!valid(bids,1)||!valid(asks,-1)||bids[0][0]>=asks[0][0])return clear('委託簿同步中');
    if(!capture)since=now;
    activity=observed=now;capture=ts;
    for(const m of workspace.notes?.items??[]){
      if(m.kind==='line')levels.push({price:Math.round(m.p1*(scale===10?10:1)),name:'水平線'});
    }
    hints();
    engine.depth(now,bids,asks,levels);
    forward.advance(now);
    const events=engine.events();
    let opened=false;
    for(const e of events)if(tradeAt&&e.ts===now&&e.phase==='confirmed'){
      forward.signal(e);opened=true;
    }
    updateStats(now,opened);
    const next=events.filter(e=>e.ts>=since&&e.ts<=now&&now-e.ts<=60000)
      .sort((a,b)=>b.ts-a.ts||Number(a.phase==='invalidated')-Number(b.phase==='invalidated')).slice(0,32);
    const changed=next.length!==signals.length||next.some((s,i)=>s.id!==signals[i]?.id||s.phase!==signals[i].phase||s.ts!==signals[i].ts);
    signals=next;render();
    if(changed)repaint();
  }
  function paint(c:Ctx,g:PlotView){
    hits=[];
    if(!marks.checked||!engine||r.continuous&&!r.follow)return;
    const visible=rows().slice(0,6).filter(s=>s.phase!=='invalidated');
    const active=visible.find(s=>s.id===chosen);
    if(active)visible.unshift(...visible.splice(visible.indexOf(active),1));
    if(!visible.length||g.edge<120||g.bottom<56)return;
    c.save();c.beginPath();c.rect(0,0,g.edge,g.bottom);c.clip();
    c.font='600 11px system-ui';c.textBaseline='middle';c.textAlign='left';c.lineWidth=1;
    for(const s of visible){
      const x=g.x(s.ts/g.span),y=g.y(price(s.level)),pending=s.phase==='forming';
      if(x<0||x>g.edge||y<0||y>g.bottom)continue;
      const label=(s.dir===1?'↑ ':'↓ ')+name(s)+(pending?' · 形成中':'');
      const w=Math.min(g.edge-8,Math.ceil(c.measureText(label).width)+14);
      const left=Math.max(4,Math.min(g.edge-w-4,x-w-16));
      const cy=[0,-23,23,-46,46].map(d=>y+d).find(v=>v>=14&&v<=g.bottom-14&&
        !hits.some(h=>left<h.x+h.w+3&&left+w+3>h.x&&Math.abs(h.y-v)<22));
      if(cy===undefined)continue;
      c.strokeStyle=c.fillStyle=ink(s);
      c.setLineDash(pending?[3,3]:[]);
      c.beginPath();c.moveTo(s===active?0:left+w,cy);c.lineTo(x,y);c.lineTo(g.edge,y);c.stroke();c.setLineDash([]);
      c.fillRect(x-2,y-2,4,4);
      c.fillStyle='#0a1627';c.fillRect(left,cy-10,w,20);c.strokeRect(left,cy-10,w,20);
      c.fillStyle=ink(s);c.fillText(label,left+7,cy,w-12);
      hits.push({x:left,y:cy,w,id:s.id});
      if(hits.length===3)break;
    }
    c.restore();
  }
  const at=(p:Point)=>hits.find(h=>p.x>=h.x&&p.x<=h.x+h.w&&Math.abs(p.y-h.y)<=10)?.id;
  filter.onchange=()=>{chosen='';render();updateStats(Date.now(),true);repaint()};
  marks.onchange=repaint;
  return {open,close,clear,expire,trade,hint,ready,depth,paint,select,at,instrument};
})();
