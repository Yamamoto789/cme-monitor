// One live stream per desk. Every observation is stamped when received on this page.
// Never mix a historical candle, a delayed MBO label or a replay cursor into the tape.
type LivePair=[number,number];
const livePanel=(()=>{
  let recovery:ReturnType<typeof createBtcRecovery>|undefined;
  function openRecovery(){
    $('btcRecovery').hidden=false;
    const pct=(n:number|null)=>n===null?'—':Math.round(100*n)+'%';
    let cached='';
    return createBtcRecovery((last,rows,active)=>{
      const scores=rows.map(r=>[r.seconds+'s',r.n?r.wins+'/'+r.n:'—',r.n?r.follow+'/'+r.n:'—',r.pending.length,r.excluded].join('  ')).join('\n');
      const key=[active,last?.now,scores,rows[0].skip].join('|');
      if(cached===key)return;
      cached=key;
      $('btcRecoveryState').textContent=active?'BTCUSDT · MBP':'等待同步';
      const call=$('btcCall');
      call.dataset.move=String(last?.prediction||0);
      call.textContent=last?new Date(last.now).toISOString().slice(11,19)+' UTC · '+last.reason:
        active?'等待符合條件的掃單':'深度或成交中斷時暫停驗證';
      $('btcFacts').textContent=last?(last.dir>0?'主買 ':'主賣 ')+last.qty.toFixed(3)+' BTC · '+(last.now-last.start)+' ms\n補回 '+
        pct(last.refill)+' · '+(last.speed===null?'—':last.speed.toFixed(3))+' BTC/s · 推動 '+pct(last.efficiency):'100 ms 內至少 3 個價位、合計 0.05 BTC';
      const grid=$('btcScores');
      grid.replaceChildren();
      for(const text of ['期限  補量  跟隨  待驗  排除',...scores.split('\n')]){
        for(const field of text.split('  '))cell(grid,field);
      }
      $('btcSkipped').textContent='略過 '+rows[0].skip+' 筆 · 補量與跟隨均列同向筆數／已驗筆數';
    });
  }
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
  const format=(digits:number)=>new Intl.NumberFormat('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits});
  const btcPrice=format(1),cmePrice=format(2);
  const fmtPrice=(p:number)=>scale===10?btcPrice.format(p/10):cmePrice.format(p/4);
  const price=(p:number)=>scale===10?p/10:p;
  const repaint=()=>{if(stocked&&fp.g&&(r.continuous||r.rit))requestPlot(true)};
  const rows=()=>signals.filter(s=>!filter.value||s.kind===filter.value);
  // Score the raw live stream independently of the chart's filter, marker limit and retention.
  const forward=LiveForward.create(),comparison=LiveForward.compare();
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
  function drawResult(body:HTMLElement,label:string,p:Result){
    const n=count(p),row=document.createElement('div');
    cell(row,label);cell(row,n?p.wins+' / '+n:'—');cell(row,ratio(p));cell(row,mean(p.sum,n),p.sum);
    const note=document.createElement('small');
    note.textContent='待驗 '+p.pending+' · 排除 '+p.excluded+' · 持平 '+p.flat;
    row.append(note);body.append(row);
  }
  function drawPair(body:HTMLElement,note:HTMLElement,{all,kept,rejected}:LiveForwardPair){
    body.replaceChildren();
    drawResult(body,'篩選前',all);drawResult(body,'保留',kept);drawResult(body,'略過',rejected);
    const n=count(all),k=count(kept),r=count(rejected);
    const keptShare=n?'已驗保留率 '+(100*k/n).toFixed(1)+'%':'等待結算';
    if(!k||!r){
      note.textContent=keptShare+' · 保留與略過都需有已驗樣本才能比較。';
      return;
    }
    const pp=(kept.wins/k-all.wins/n)*100,ticks=kept.sum/k-all.sum/n;
    note.textContent=keptShare+' · 保留比篩選前 '+mean(pp,1)+' 個百分點，平均 '+mean(ticks,1)+' 跳。'+
      (Math.min(k,r)<30?'分組不足 30 筆，僅供觀察。':'');
  }
  let comparisonKey='';
  function updateComparison(kind:LiveKind|'',dir?:1|-1){
    const stats=comparison.rows(selected.sec,kind||undefined,dir);
    const paired=comparison.revision(selected.sec,kind||undefined,dir),cross=comparison.pricePaired(selected.sec,dir);
    const key=JSON.stringify([selected.sec,dir,kind,stats,paired,cross]);
    if(key===comparisonKey)return;
    comparisonKey=key;
    $('pairState').textContent=selected.label+' · '+(stats.ready?'觀察中':'待滿 60 秒');
    $('pairLabel').textContent=kind?labels[kind]:'七種情境合計';
    drawPair($('pairRows'),$('pairNote'),paired);
    const revision=$('revisionRows');
    revision.replaceChildren();
    drawResult(revision,'前版',paired.previous);
    drawResult(revision,'本版',paired.kept);
    drawResult(revision,'新增保留',paired.added);
    drawResult(revision,'改為略過',paired.removed);
    const oldN=count(paired.previous),newN=count(paired.kept);
    const changed=count(paired.added)+count(paired.removed);
    $('revisionNote').textContent=!changed?'目前沒有已結算的改判。':!oldN||!newN?
      '其中一版尚無已驗樣本，無法比較。':
      '本版比前版 '+mean((paired.kept.wins/newN-paired.previous.wins/oldN)*100,1)+' 個百分點，平均 '+
      mean(paired.kept.sum/newN-paired.previous.sum/oldN,1)+' 跳。'+(changed<30?'已驗改判不足 30 筆。':'');
    drawPair($('crossRows'),$('crossNote'),cross);
    const joint=forwardTotals(stats.joint),groups=[joint,stats.random,stats.price];
    const names=[kind?labels[kind]:'聯合識別','隨機時點','價格突破'];
    const body=$('controlRows'),diff=$('controlDiff');
    body.replaceChildren();diff.replaceChildren();
    $('controlState').textContent=selected.label+' · '+(stats.ready?'觀察中':'待滿 60 秒');
    for(const [i,p] of groups.entries()){
      const n=count(p);
      drawResult(body,names[i],p);
      if(!i)continue;
      const m=count(joint),line=document.createElement('div');
      cell(line,'對比'+names[i]);
      if(n&&m){
        const pp=(joint.wins/m-p.wins/n)*100,delta=joint.sum/m-p.sum/n;
        cell(line,mean(pp,1)+' 百分點',pp);cell(line,mean(delta,1)+' 跳',delta);
      }else cell(line,'尚無可比樣本');
      diff.append(line);
    }
    $('controlNote').textContent=groups.some(p=>count(p)>0&&count(p)<30)?
      '有組別少於 30 筆，差值僅供觀察。':'差值為聯合識別減去各基準組。';
  }
  function updateStats(now:number,force=false){
    disarm(now);
    if(!force&&now>=lastUpdate&&now-lastUpdate<500)return;
    lastUpdate=now;
    const kind=filter.value as LiveKind|'',dir=direction.value==='1'?1:direction.value==='-1'?-1:undefined;
    updateComparison(kind,dir);
    const data=horizons.map(h=>{
      const parts=forward.rows(h.sec,kind||undefined,dir);
      const total=forwardTotals(parts);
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
      if(!kind){
        const head=document.createElement('div');
        for(const title of ['情境','同向／已驗','同向率'])cell(head,title);
        split.append(head);
        for(const p of parts){
          const line=document.createElement('div'),done=count(p);
          cell(line,labels[p.kind]);
          cell(line,done?p.wins+' / '+done:p.pending?'待驗 '+p.pending:p.excluded?'排除 '+p.excluded:'無樣本');
          cell(line,ratio(p));
          line.dataset.sample=done===0?'empty':done<30?'small':'ready';
          line.title='同向 '+p.wins+' · 反向 '+p.losses+' · 持平 '+p.flat+' · 待驗 '+p.pending+' · 排除 '+p.excluded;
          split.append(line);
        }
      }
      const small=parts.some(p=>count(p)>0&&count(p)<30);
      $('forwardNote').textContent=!n?(v.pending?'追蹤中，等待到期':v.excluded?'尚無完整樣本':'等待訊號成立'):
        small?(kind?'樣本少於 30 筆，僅供觀察':'黃色數字代表不足 30 筆，僅供觀察'):'同向率含持平樣本，未計交易成本';
    }
  }
  function resetStats(){
    recovery?.reset();forward.reset();comparison.reset();armedUntil=0;reset.textContent='歸零';updateStats(Date.now(),true);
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
      btn.dataset.side=s.dir===1?'up':'down';btn.dataset.phase=s.decision?.keep===false?'filtered':s.phase;
      btn.setAttribute('aria-pressed',String(s===focus));
      const title=document.createElement('b'),px=document.createElement('span'),state=document.createElement('small');
      title.textContent=(s.dir===1?'↑ ':'↓ ')+name(s);
      px.textContent=fmtPrice(s.level);state.textContent=s.decision?.keep===false?'已略過':phase[s.phase];
      btn.title=stamp(s.ts)+' UTC · '+s.evidence.join(' · ');
      btn.append(title,px,state);btn.onclick=()=>select(s.id);list.append(btn);
    }
    const caption=document.createElement('div');
    const levelName=focus.kind==='continuation'?'回撤失效位':focus.kind==='reversal'?'極值':'參考位';
    caption.textContent=stamp(focus.ts)+' UTC · '+source+' · '+levelName+' '+fmtPrice(focus.level)+' · 成交價 '+fmtPrice(focus.price);
    detail.append(caption);
    const verdict=focus.decision;
    if(verdict&&verdict.previousKeep!==undefined&&verdict.previousKeep!==verdict.keep){
      const change=document.createElement('div');
      change.textContent=verdict.keep?'前版略過，本版保留':'前版保留，本版略過';
      detail.append(change);
    }
    const reasons=verdict?[(verdict.keep?'通過 · ':'略過 · ')+verdict.reason,...verdict.facts]:[];
    for(const fact of [...reasons,...focus.evidence]){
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
    recovery?.gap();
    const redraw=signals.length>0;
    if(activity||capture||tradeAt){engine.reset();forward.gap();comparison.gap();updateStats(Date.now(),true)}
    seen.clear();signals=[];hits=[];chosen='';activity=capture=observed=since=tradeAt=serial=0;
    render(reason);if(redraw)repaint();
  }
  function close(){
    clearInterval(timer);timer=undefined;
    clear();engine=undefined;root.hidden=true;
    if(recovery){recovery=undefined;$('btcRecovery').hidden=true}
  }
  function expire(now:number){
    recovery?.expire(now);
    disarm(now);
    if(r.continuous&&!r.follow)clear('回看中 · 暫停即時判讀');
    else if(capture&&(now<observed||now-activity>=1500||now-capture>=1500||tradeAt&&now-tradeAt>=3000))
      clear('行情延遲 · 等待重新同步');
  }
  function open(label:string,divisor:number,watch=true){
    close();source=label;scale=divisor;engine=LiveScenarios.create(scale===10?'btc':'cme');cache='';
    if(scale===10&&typeof createBtcRecovery==='function')recovery=openRecovery();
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
    recovery?.trade(now,ts,p,q,dir);
    engine.trade(now,p,q,dir);
    forward.trade(now,p);
    comparison.trade(now,p);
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
    recovery?.depth(now,ts,bids,asks);
    for(const m of workspace.notes?.items??[]){
      if(m.kind==='line')levels.push({price:Math.round(m.p1*(scale===10?10:1)),name:'水平線'});
    }
    hints();
    engine.depth(now,bids,asks,levels);
    forward.advance(now);
    const detector=engine;
    comparison.advance(now,d=>detector.screen(d).keep);
    const events=engine.events();
    let opened=false;
    for(const e of events)if(tradeAt&&e.ts===now&&e.phase==='confirmed'){
      const keep=e.decision?.keep===true;
      comparison.candidate(e,keep);opened=true;
      if(keep){forward.signal(e);comparison.signal(e)}
    }
    updateStats(now,opened);
    const next=events.filter(e=>e.ts>=since&&e.ts<=now&&now-e.ts<=60000)
      .sort((a,b)=>b.ts-a.ts||Number(a.phase==='invalidated')-Number(b.phase==='invalidated')).slice(0,32);
    const changed=next.length!==signals.length||next.some((s,i)=>s.id!==signals[i]?.id||s.phase!==signals[i].phase||s.ts!==signals[i].ts);
    signals=next;render();
    if(changed)repaint();
  }
  // Compute all placements first. Paint leaders underneath the labels so even
  // several signals at the same tick cannot draw through each other's text.
  const half=21;
  function paint(c:Ctx,g:PlotView){
    hits=[];
    if(!marks.checked||!engine||r.continuous&&!r.follow)return;
    const visible=rows().filter(s=>s.phase==='confirmed'&&s.decision?.keep||
      s.phase==='forming'&&$('scenarioPreview').checked).slice(0,6);
    const active=visible.find(s=>s.id===chosen);
    if(active)visible.unshift(...visible.splice(visible.indexOf(active),1));
    if(!visible.length||g.edge<120||g.bottom<56)return;
    const blocked=g.labelBoxes??[];
    const bars=(g.visible??[]).map(b=>{
      const v=g.compact&&b.raw||b;
      return {x:g.x(b.m),y:g.y(v.high),w:g.width,h:g.y(v.low)-g.y(v.high)};
    });
    const boxes:{s:LiveSignal;x:number;y:number;left:number;cy:number;w:number;title:string;info:string}[]=[];
    c.save();c.beginPath();c.rect(0,0,g.edge,g.bottom);c.clip();
    c.textAlign='left';c.textBaseline='middle';
    const titleFont='600 13px system-ui',infoFont='500 12px system-ui';
    const candidates=[];
    let w=0;
    for(const s of visible){
      const x=g.x(s.ts/g.span),y=g.y(price(s.level));
      if(x<0||x>g.edge||y<0||y>g.bottom)continue;
      const title=(s.dir===1?'↑ ':'↓ ')+name(s);
      const info=(s.phase==='forming'?'形成中':'已成立')+' · '+fmtPrice(s.level);
      c.font=titleFont;
      const titleWidth=c.measureText(title).width;
      c.font=infoFont;
      const measured=Math.ceil(Math.max(titleWidth,c.measureText(info).width))+18;
      if(measured>g.edge-8)continue;
      w=Math.max(w,measured);
      candidates.push({s,x,y,title,info});
    }
    for(const {s,x,y,title,info} of candidates){
      let best=Infinity,slot:{left:number;cy:number}|undefined;
      const min=half+5,max=g.bottom-min;
      const mid=Math.max(min,Math.min(max,Math.round(y)));
      const offset=Math.min(96,Math.max(20,(g.width||0)*.55+12));
      const sides=[x-w-offset,x+offset,x-w/2].map(l=>Math.round(Math.max(4,Math.min(g.edge-w-4,l))));
      // Neighbouring prices can be a fraction of a pixel apart. Reuse the
      // established label spacing rather than rounding each level separately.
      const slots=new Set([0,-48,48,-96,96,-144,144,-192,192].map(d=>mid+d));
      for(const hit of hits){slots.add(hit.y-48);slots.add(hit.y+48)}
      for(const left of new Set(sides)){
        for(const cy of slots){
          if(cy<min||cy>max)continue;
          const overlaps=(b:{x:number;y:number;w:number;h:number})=>
            left<b.x+b.w+4&&left+w+4>b.x&&cy-half<b.y+b.h+3&&cy+half+3>b.y;
          if(Math.abs(cy-y)<half+7&&x>left-9&&x<left+w+9)continue;
          if(hits.some(h=>left<h.x+h.w+5&&left+w+5>h.x&&Math.abs(cy-h.y)<2*half+5))continue;
          if(blocked.some(overlaps))continue;
          // Prefer empty chart space over the last candle or Footprint cells.
          const distance=Math.abs(cy-y)+Math.abs(left+w/2-x)*.3+(left<x&&x<left+w?160:0);
          if(distance>=best)continue;
          let cost=distance;
          for(const bar of bars)if(overlaps(bar))cost+=g.compact?38:90;
          if(cost<best){best=cost;slot={left,cy}}
        }
      }
      if(!slot)continue;
      boxes.push({s,x,y,...slot,w,title,info});
      hits.push({x:slot.left,y:slot.cy,w,id:s.id});
      if(boxes.length===3)break;
    }
    // Same candle: assign the available slots in price order. Preserve the
    // precise time/price anchors and the click target of each signal.
    if(boxes.length>1&&Math.max(...boxes.map(b=>b.x))-Math.min(...boxes.map(b=>b.x))<12){
      const slots=hits.slice().sort((a,b)=>a.y-b.y);
      boxes.slice().sort((a,b)=>a.y-b.y).forEach((b,i)=>{
        b.left=slots[i].x;b.cy=slots[i].y;slots[i].id=b.s.id;
      });
    }
    for(const {s,x,y,left,cy,w} of boxes){
      const start=Math.max(left+2,Math.min(left+w-2,x));
      c.lineWidth=s===active?2:1.4;c.strokeStyle=ink(s);
      c.setLineDash(s.phase==='forming'?[4,3]:[]);
      c.beginPath();c.moveTo(start,cy);c.lineTo(x,y);
      c.lineTo(g.edge,y);c.stroke();
      if(s===active){c.beginPath();c.moveTo(0,y);c.lineTo(x,y);c.stroke()}
      c.setLineDash([]);c.beginPath();c.arc(x,y,4,0,Math.PI*2);
      c.fillStyle=ink(s);c.fill();c.strokeStyle='#08111e';c.stroke();
    }
    for(const {s,left,cy,w,title,info} of boxes){
      const pending=s.phase==='forming',accent=ink(s);
      c.beginPath();c.roundRect(left+.5,cy-half+.5,w-1,2*half-1,6);
      c.fillStyle=s===active?(s.dir===1?'#0e3938':'#442436'):'#091624';c.fill();
      c.strokeStyle=s===active?accent:accent+'a8';c.lineWidth=s===active?2:1;
      c.setLineDash(pending?[4,3]:[]);c.stroke();c.setLineDash([]);
      c.fillStyle=accent;c.font=titleFont;c.fillText(title,left+10,cy-8);
      c.fillStyle=pending?'#ffda91':'#e3edf9';c.font=infoFont;c.fillText(info,left+10,cy+9);
    }
    c.restore();
  }
  const at=(p:Point)=>hits.find(h=>p.x>=h.x&&p.x<=h.x+h.w&&Math.abs(p.y-h.y)<=half)?.id;
  filter.onchange=()=>{chosen='';render();updateStats(Date.now(),true);repaint()};
  marks.onchange=repaint;
  $('scenarioPreview').onchange=repaint;
  return {open,close,clear,expire,trade,hint,ready,depth,paint,select,at,instrument};
})();
