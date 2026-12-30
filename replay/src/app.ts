// compile.mjs checks these ids against view.html, so only a missing page element can break the assertion.
function $<K extends keyof DeskElements>(id:K){return document.getElementById(id) as DeskElements[K]}
let replay=new Replay(events);
let r:DeskBook=replay,live=false,picked:number|null=null,focused:string|null=null,pinned:number|null=null;
let playing=false,lastTime=0,anim=0,shutdown:(()=>void)|null=null,stocked=false;
const green='#43dfbf',red='#ff8296';
const fmt=(p:Nullable<number>)=>p==null?'—':(p*(live?1:(r.dxTick??contract.tick))).toFixed(2);
const stamp=(t:number)=>new Date(t).toISOString().slice(11,19);
const datePrefix=(t:number)=>!live&&!r.dxSymbol&&r.end!>=DAY?chartDate(t)+' ':'';
const eventClock=(t:number)=>datePrefix(t)+precise(t);
const precise=(t:number)=>new Date(t).toISOString().slice(11,23);
const qty=(v:number)=>live?Number((v/100000).toFixed(2)).toString():v.toLocaleString('en-US');
const signed=(v:number)=>(v>0?'+':'')+qty(v),tone=(n:number)=>n>0?'green':n<0?'red':'muted';
const sideDelta=(t:Pick<Trade,'side'|'qty'>)=>t.side==='B'?t.qty:t.side==='A'?-t.qty:0;
const mid=()=>Math.floor(r.bbo.B??r.trades.at(-1)?.price??0),sideName=(s:TradeSide|string)=>s==='B'?'買':'賣';
const tag=(s:TradeSide|string)=>s==='B'?'green':'red';
const age=(t:number)=>t<1000?Math.floor(t)+'ms':t<60000?(t/1000).toFixed(1)+'s':Math.floor(t/60000)+'m '+Math.floor(t%60000/1000)+'s';
const column=(...labels:string[])=>'<thead><tr>'+labels.map(l=>'<th>'+l+'</th>').join('')+'</tr></thead>';
const empty=(msg:string,n=5)=>'<tr><td colspan="'+n+'" class="muted">'+msg+'</td></tr>';
function config(){
  resetFootprint();
  $('coreLast').textContent='';
  $('mode').textContent=r.month?'Binance · 回放 · 非 RT':dayActive()?'整日回放 · 非 RT':onlineActive()?'Binance 歷史 · 非 RT':archived?'本機回放 · 非 RT':live?'Binance · 暫時未接入數據':'Databento · 歷史 MBO · 非 RT';
  $('queueTitle').textContent=live?'價位深度':'逐單掛量 · MBO';
  $('watchTitle').textContent=live?'大額價位':'大額掛單';
  $('watchHint').textContent=live?'每列為一個價位桶的可見總量，無個別訂單 ID。':'依目前剩餘量排序。點選追蹤 ID，≥ 表示初始快照已存在。範圍以買一為中心，單位 Tick。';
  $('replayDomHint').textContent=onlineActive()?'歷史逐筆僅含成交，沒有委託簿深度。':archived?'掛量為約每秒一幀的取樣。± 為相鄰有效快照的淨變化。':live?'± 為區間內每次更新的桶淨變化，包含成交。末欄為兩側總量。':'± 已扣除可配對成交，其餘減量包含撤單、改量及移價。點價位追蹤。';
  for(const [id,def] of [['bubble',live?10:5],['min',live?1:5],['filter',0],['wall',live?100:10]] as const){
    const values=live?[1,5,10,20,50,100,500,1000]:[1,3,5,10,15,20,30,50];
    if(id!=='min')values.unshift(0);
    $(id).innerHTML=values.map(v=>'<option value="'+(live?v*100000:v)+'" '+(v===def?'selected':'')+'>'+(v?'≥ '+v:'全部')+'</option>').join('');
  }
  configureStudies();
  $('span').value=String(r.month?900000:live||r.dxSymbol?5000:contract.endDate&&contract.endDate!==contract.date?900000:60000);$('window').value=String(live?120000:900000);
  picked=pinned=focused=null;pan=0;cursor=null;
}
function footprint(bars:Map<number,FootprintBar>,dist:VolumeProfile){
  const span=+$('span').value,t=Math.floor(r.time/span),n=+$('cols').value;
  const mins=Array.from({length:n},(_,i)=>t-n+1+i),recent=mins.map(m=>bars.get(m));
  const cols=recent.map(b=>clusters(b,+$('ratio').value,+$('min').value,+$('stack').value));
  const prices=recent.flatMap(b=>b?[b.low,b.high]:[]);
  const last=r.trades.at(-1)?.price??mid(),type=$('view').selectedIndex;
  const top=Math.max(last+2,...prices),bottom=Math.min(last-2,...prices);
  const table=$('ladder');
  table.style.minWidth=(n*(live?126:82)+165)+'px';
  let html=column('價格',...mins.map(m=>m*span+span<=(r.start||0)?'—':barTime(m*span,span)+(m===t?' *':'')),'Profile');
  for(let p=top;p>=bottom;p--){
    html+='<tr data-p="'+p+'" class="'+(picked===p?'chosen':'')+'"><td class="price '+(last===p?'current':'')+'">'+fmt(p)+'</td>';
    recent.forEach((b,i)=>{
      const row=b?.rows.get(p);
      if(!row){html+='<td></td>';return}
      const c=cols[i],d=row.buy-row.sell,v=row.buy+row.sell+row.unknown;
      const css=['cell',tone(d),c.poc===p?'poc':'',c.askRun.has(p)?'buyStack':'',c.bidRun.has(p)?'sellStack':''].join(' ');
      const alpha=.075+Math.min(.45,Math.abs(d)/Math.max(1,b!.volume)*1.8);
      html+='<td title="量 '+qty(v)+' · Δ '+signed(d)+'" class="'+css+'" style="background:rgba('+(d>=0?'38,192,161':'250,90,110')+','+alpha+')">'+(type===1?signed(d):type===2?qty(v):
      '<span class="red '+(c.sell.has(p)?'imb':'')+'">'+qty(row.sell)+'</span><em>×</em><span class="green '+(c.buy.has(p)?'imb':'')+'">'+qty(row.buy)+'</span>')+'</td>';
    });
    const v=dist.levels.get(p)?.volume||0;
    html+='<td class="'+(dist.poc===p?'gold':'')+'" style="background:linear-gradient(to right,#78baff38 '+100*v/(dist.max||1)+'%,transparent 0)">'+(v?qty(v):'')+'</td></tr>';
  }
  for(const k of ['delta','volume'] as const)html+='<tr class="tot"><td>'+(k==='delta'?'Delta':'Volume')+'</td>'+recent.map(b=>b?'<td class="'+(k==='delta'?tone(b.delta):'')+'">'+(k==='delta'?signed(b.delta):qty(b.volume))+'</td>':'<td>—</td>').join('')+'<td></td></tr>';
  table.innerHTML=html;
}
function signals(bars:Map<number,FootprintBar>){
  const list:string[]=[],span=+$('span').value,filter=$('signal').selectedIndex,min=+$('min').value;
  for(const b of bars.values()){
    if((b.m+1)*span>r.time||b.m*span<(r.start||0))continue;
    const cl=clusters(b,+$('ratio').value,min,+$('stack').value);
    const emit=(k:number,label:string,p:number,s:Side)=>{if(!filter||filter===k)list.push('<tr data-p="'+p+'" data-jump="'+((b.m+1)*span)+'"><td>'+barTime(b.m*span,span,true)+'</td><td class="'+tag(s)+'">'+label+'</td><td>'+fmt(p)+'</td><td>'+signed(b.delta)+'</td></tr>')};
    for(const [s,run,p] of [['B',cl.askRun,b.high],['A',cl.bidRun,b.low]] as const){
      for(const step of run)if(!run.has(step-(b.grid||1)))emit(1,sideName(s)+'方堆疊',step,s);
      const row=b.rows.get(p);
      if(Math.abs(b.close-p)>=2*(b.grid||1) && row![s==='B'?'buy':'sell']>=Math.max(min,.2*b.volume))
        emit(2,s==='B'?'上沿吸收候選':'下沿吸收候選',p,s);
      if(row!.buy&&row!.sell&&(s==='B'||b.low!==b.high))emit(3,s==='B'?'高點未完成':'低點未完成',p,s);
    }
  }
  $('signals').innerHTML=column('起點 UTC','類型','價位','Δ')+(list.slice(-60).reverse().join('')||empty('尚無符合的已收盤事件',4));
}
function dom(){
  if(r.l2)return renderL2Dom();
  if(dayActive()&&r.hasDepth&&archive.day!.depth)return renderDepth25();
  if(archived&&!r.hasDepth){
    $('dom').innerHTML=empty('此時段缺少有效深度快照',6);
    $('flowstats').textContent=$('details').textContent=$('watch').textContent='';
    $('queue').textContent='成交資料無法重建掛單。';return;
  }
  const center=pinned??mid(),recent=r.flow!.recent(r.time-Number($('look').value));
  const pack=(p:number,s:Side)=>r.levels!.get(s+p)?.size||0;
  let html=column('買 ±','買掛','價格','賣掛','賣 ±',live?'合計':'筆數');
  const points=Array.from({length:17},(_,i)=>center+9-i);
  const max=Math.max(1,...points.flatMap(p=>[pack(p,'B'),pack(p,'A')]));
  const cell=(p:number,s:Side)=>{
    const size=pack(p,s),bid=s==='B',rec=recent.get(s+p),d=rec?rec.add-rec.drop+rec.fill:0;
    const delta='<td class="'+tone(d)+'" title="'+flowText(rec)+'">'+(d?signed(d):'·')+'</td>';
    const vol='<td class="'+tag(s)+'" style="background:linear-gradient(to '+(bid?'left,#43dfbf47':'right,#ff829647')+' '+(size*100/max)+'%,transparent 0)">'+(size?qty(size):'')+'</td>';
    return bid?delta+vol:vol+delta
  };
  for(const p of points){
    if(live&&(p<r.low!||p+1>r.high!)){
      html+='<tr><td colspan="2" class="muted">覆蓋不足</td><td class="price">'+fmt(p)+'</td><td colspan="3">—</td></tr>';
      continue;
    }
    const total=pack(p,'B')+pack(p,'A');
    const count=live?qty(total):(r.levels!.get('B'+p)?.ids!.size||0)+(r.levels!.get('A'+p)?.ids!.size||0);
    html+='<tr data-p="'+p+'" class="'+(picked===p?'chosen':'')+'">'+cell(p,'B')+'<td class="price '+(r.trades.at(-1)?.price===p?'current':'')+'">'+fmt(p)+'</td>'+cell(p,'A')+'<td class="muted">'+(total?count:'')+'</td></tr>';
  }
  $('dom').innerHTML=html;
  const p=picked??mid();
  $('flowstats').innerHTML='<div class="spread"><b class="gold">'+fmt(p)+'</b><small>最近 '+(Number($('look').value)/1000)+' 秒 · '+(live?unit():'口')+'</small></div>'+['B','A'].map(s=>'<div class="num"><b class="'+tag(s)+'">'+sideName(s)+'</b>　'+flowText(recent.get(s+p))+'</div>').join('');
  const q=(r.levels!.get('B'+p)||r.levels!.get('A'+p)) as MboLevel|undefined;
  const title='<div class="spread"><b class="num gold">'+fmt(p)+'</b><b>'+(live?'買 '+qty(pack(p,'B'))+' / 賣 '+qty(pack(p,'A'))+' '+unit():(q?.size||0)+' 口 · '+(q?.ids.size||0)+' 筆')+'</b></div>';
  const [start,end]=windowBounds();
  const coverage=r.flow!.coverage(p,start,end);
  const covered=!live || (p>=r.low! && p+1<=r.high!);
  const stats=archived?'深度為每秒取樣，未估算持續掛量。':coverage.ratio!==null && covered?'主圖內有量 '+(coverage.ratio*100).toFixed(1)+'% · 峰值 '+qty(coverage.peak)+' · 均量 '+qty(Math.round(coverage.mean!*10)/10):'主圖區間或快照覆蓋不足';
  $('queue').innerHTML=title+'<div><small>'+stats+'</small></div>'+(live?'<small>Binance 公開深度不提供 MBO。</small>':'<div class="tokens">'+(q?Array.from(q.ids,([id,size])=>'<button class="'+(id===focused?'active':'')+'" data-id="'+id+'" title="ID '+id+'">'+size+'</button>').join(''):'目前無掛單')+'</div><small>每格一筆掛單 · 點選查看該 ID 的紀錄</small>');
  watch();
}
function flowText(rec={add:0,drop:0,fill:0}){
  return '增 '+qty(rec.add)+'　減 '+qty(rec.drop-rec.fill)+(live?'':'　配對成交 '+qty(rec.fill));
}
function watch(){
  const lo=+$('wall').value,range=+$('range').value,rows:{p:number;side:Side;size:number;id?:string}[]=[];
  for(let p=mid()-range;p<=mid()+range;p++)for(const side of ['B','A'] as const){
    const level=r.levels!.get(side+p);
    if(!level||(live&&(p<r.low!||p+1>r.high!)))continue;
    if(live){
      if(level.size>=lo)rows.push({p,side,size:level.size});
    }else for(const [id,size] of level.ids!)if(size>=lo)rows.push({p,side,size,id});
  }
  rows.sort((a,b)=>b.size-a.size||Math.abs(a.p-mid())-Math.abs(b.p-mid()));
  $('watch').innerHTML=column('價位','方向',live?unit():'口數',live?'距離 $':'同價時間')+(rows.slice(0,48).map(({p,side,size,id})=>{
    const item=r.orders?.get(id!);
    return '<tr data-p="'+p+'" '+(id?'data-id="'+id+'"':'')+' class="'+(id===focused?'chosen':'')+'"><td>'+fmt(p)+'</td><td class="'+tag(side)+'">'+sideName(side)+'</td><td>'+qty(size)+'</td><td>'+(live?Math.abs(p-mid()):(item!.snapshot?'≥':'')+age(r.time-item!.since))+'</td></tr>';
  }).join('')||empty('目前沒有符合條件的掛單',4));
  const history=r.flow!.logs.get(focused!);
  if(!history){$('details').innerHTML='';return}
  const last=history.at(-1);
  const state=last!.after?'簿上 '+last!.after+' 口':'已離簿';
  const life=age((last!.after?r.time:last!.ms)-history[0].ms);
  const matched=history.reduce((s,e)=>s+e.matched,0);
  $('details').innerHTML='<div class="spread"><span class="blue num">#'+focused+'</span><button id="clear">取消追蹤</button></div><p>'+state+' · 配對成交 '+matched+' 口 · '+(history[0].reason==='snapshot'?'≥':'')+life+'</p><div class="row"><small>初始 '+history[0].after+' 口 · '+history.length+' 筆紀錄</small><button id="stepOrder">下一次變動</button></div><div class="scroll"><table>'+column('UTC','價位','餘量','事件')+
   history.slice().reverse().map(e=>'<tr><td>'+precise(e.ms)+'</td><td>'+fmt(e.p)+'</td><td>'+e.after+'</td><td>'+(e.matched?'成交 '+e.matched:({A:'新增',snapshot:'快照',move:'移出',M:'改單',C:'減量'}[e.reason]))+'</td></tr>').join('')+'</table></div>';
}
function tape(){
  const rows=[],mode=$('tapeMode').value;
  $('tapeNote').hidden=mode==='raw';
  if(mode!=='raw'){
    const groups=groupPrints(r.trades,+mode,+$('filter').value);
    for(const t of groups){
      const range=fmt(t.lo)+(t.hi===t.lo?'':'–'+fmt(t.hi));
      rows.push('<tr data-p="'+t.bucket+'" data-jump="'+t.ms+'" class="'+tag(t.side)+'"><td>'+precise(t.ms)+'</td><td>'+range+'</td><td>'+qty(t.qty)+'</td><td>'+t.count+'</td><td>'+sideName(t.side)+'</td></tr>');
    }
    $('tape').innerHTML=column('末筆 UTC','成交區間',live?unit():'口數','筆數','主動')+(rows.join('')||empty('尚無符合的成交'));
    return;
  }
  for(let i=r.trades.length-1;i>=0&&rows.length<60;i--){
    const t=r.trades[i];
    if(t.qty<+$('filter').value)continue;
    rows.push('<tr data-p="'+t.price+'" data-jump="'+t.ms+'" class="'+tag(t.side)+'"><td>'+precise(t.ms)+'</td><td>'+fmt(t.exact??t.price)+'</td><td>'+qty(t.qty)+'</td><td>'+sideName(t.side)+'</td></tr>');
  }
  $('tape').innerHTML=column(archived?'成交 UTC':'接收 UTC','成交價',live?unit():'口數','主動')+(rows.join('')||empty('尚無符合的成交',4));
}
function draw(){
  if(!stocked)return;
  if(!coreMode()&&(onlineActive()||dayActive()))refreshL2();
  if(!coreMode()&&(!live||onlineActive()||dayActive()))refreshBehaviors()
  if(archived)archiveClock();else if(!live&&!r.dxSymbol){$('pos').value=String(r.time);$('time').textContent=datePrefix(r.time)+stamp(r.time)+' / '+datePrefix(r.end!)+stamp(r.end!)}
  const span=+$('span').value,grid=mode==='footprint'?priceGroup():1;
  const stepLabel=span>=DAY?'1 日':span>=3600000?'1 小時':span>=900000?'15 分':'1 分';
  $('back').textContent='−'+stepLabel;$('next').textContent='+'+stepLabel;
  fp.history=r.month?monthChart(r,span,grid):dayActive()&&mode==='footprint'&&span>=900000?dayChart(span,grid):null;
  const last=r.trades.at(-1),bars=fp.history?.bars??groupBars(r.trades,span,grid);
  if(coreMode()){
    fp.bars=bars;bindLayers();drawChart();return;
  }
  const dist=profile(r.trades,r.start||0);
  const sideCards=onlineActive()||dayActive()&&!archive.day!.depth?
    [['主動買 '+unit(),qty((r.volume+r.cvd)/2),'green'],['主動賣 '+unit(),qty((r.volume-r.cvd)/2),'red']]:
    [['買一',fmt(r.bbo.B),'green'],['賣一',fmt(r.bbo.A),'red']];
  $('cards').innerHTML=[[live?coin()+' · 成交':contract.symbol+' · 成交',fmt(last?.exact??last?.price)],...sideCards,[live?'累積 '+unit():'累積口數',qty(r.volume)],['CVD',signed(r.cvd),tone(r.cvd)],[archived?'本段 VWAP':'VWAP',fmt(dist.vwap)],[archived?'本段 POC':'POC',fmt(dist.poc),'gold']].map(([k,v,c])=>'<div><small>'+k+'</small><strong class="'+(c||'')+'">'+v+'</strong></div>').join('');
  fp.bars=bars;
  if(mode==='footprint'){bindLayers();updateStudies();refreshDesk()}
  drawChart();
  if(mode!=='footprint')footprint(bars,dist);
  signals(bars);dom();tape();drawPulse();if(!live)renderMboLab();
  if(onlineActive()){
    $('status').textContent='Binance 永續 · '+coin()+' · 已播 '+num(r.trades.length)+' / '+num(r.tradeCount!)+' 組 · 交易所成交時間 UTC · CVD 自已載入區間起算 · 無歷史深度';
    return;
  }
  $('status').textContent=(archived?coin()+' 逐筆回放 · 本段已播 '+num(r.trades.length)+' / '+num(r.tradeCount!)+' 筆 · '+num(r.frames!)+' 幀 · 成交量及 CVD 跨段累積，整日主圖 15m 以上跨段，其他指標只計本段':live?'Binance BTCUSDT 永續 · 深度更新 '+num(r.frames!)+' 幀 · 序號 '+r.seq+' · 取樣起點 '+stamp(r.start!):'Databento · CME Globex '+contract.symbol+'　／　'+num(r.pos!)+' / '+num(r.events!.length)+' 筆 MBO 記錄　／　簿上 '+num(r.orders!.size)+' 筆')+'　／　成交 '+num(r.trades.length)+' 筆　／　接收時間 UTC　／　頁首及足跡表右欄自樣本起點累積';
}
function num(v:number){return v.toLocaleString('en-US')}
function pick(p:number|null,id:string|null=null){picked=p;focused=id;pinned=p;draw()}
function stop(){playing=false;cancelAnimationFrame(anim);$('play').textContent=r.time===r.end?'↺ 重播':'▶ 播放'}
function jump(ms:number){if(!canSeek())return;if(r.continuous)r.follow=false;resetFootprint();pan=0;cursor=null;if(ms<r.time)focused=null;r.seek!(ms);stop();draw()}
function animate(now:number){
  if(!playing||!canSeek())return;
  if(r.month&&r.waiting){if(r.failure||r.paused)return stop();lastTime=now;anim=requestAnimationFrame(animate);return}
  if(now-lastTime>=(archived?150:90)){r.seek!(r.time+(now-lastTime)*parseInt($('speed').value));lastTime=now;draw()}
  if(archived&&r.time===r.end&&archive.index+1<archive.pages.length){
    showPage(archive.index+1,true);return;
  }
  if(r.time===r.end&&r.continuous)followNow(r);else if(r.time===r.end)stop();else anim=requestAnimationFrame(animate);
}
function display(on:boolean,msg:string){
  stocked=on;
  $('cards').hidden=$('layout').hidden=!on;$('pending').hidden=on;$('pending').textContent=msg;
  if(!on){$('status').textContent='';$('lag').textContent=''}
}
function connect(book?:DeskBook|null){
  if(typeof ritSelect==='function')return ritSelect();
  futuresDesk.close();stopMonth();
  $('monthRetry').hidden=true;
  document.body.classList.remove('monthPending');
  document.body.classList.toggle('monthMode',!!book?.month);
  if(!book?.interval&&!book?.fullDay)onlineVisible(false);
  onlineNav(!!book?.interval);
  if(!((book as unknown) instanceof HistoryBook)){book=null;archive.token++;archive.pages=[];archive.index=-1}
  saveDesk();endPeer();stocked=false;stop();shutdown?.();shutdown=null;archived=!!book;live=archived||$('source').value==='btc';
  document.body.classList.toggle('archived',archived);$('pageNav').hidden=!archived;
  $('pos').min=String(book?.start??0);$('pos').max=String(book?.end??replay.end);
  $('presetMsg').textContent='';layers.hover=null;
  const dx=dxProducts[$('source').value.split(':')[1]];
  document.body.classList.toggle('dxMode',!!dx);
  $('dxPanel').hidden=!dx;$('contractNote').hidden=true;
  if(!book&&['month','continuous'].includes($('source').value))return loadMonth($('source').value==='continuous');
  $('liveStrip').hidden=!book?.continuous;
  if(book?.month&&!coreMode())$('coreToggle').click();
  if(dx){
    if(!coreMode())$('coreToggle').click();
    r=new DxTape(dx);
  }else if(book)r=book;else r=replay;
  $('exitArchive').textContent='返回 '+(contract===builtIn&&!events.length?'BTC 即時':contract.symbol);
  if(book?.month)$('pageNav').hidden=true;
  $('groupUnit').textContent=live?'USDT':'Tick';
  $('alertUnit').textContent=live?unit():'口';
  document.body.classList.toggle('live',live);config();dayNav(book!);loadDesk();
  if(dx){
    $('mode').textContent='dxFeed Demo · 暫時未接入數據';
    display(false,'等待 dxFeed 有效逐筆成交…');
    try{shutdown=dxConnect(r as DxTape)}catch{display(false,'無法連線至 dxFeed');$('dxState').textContent='連線失敗'}
    return;
  }
  if(archived||!live){
    r=book||replay;
    if(book?.continuous)futuresDesk.open(book);
    display(true,'');stop();draw();
    if(book?.continuous)shutdown=startContinuous(book);
    return;
  }
  display(false,'正在建立 Binance 永續訂單簿…');$('feed').textContent='同步中';
  shutdown=streamPerpetual((book,msg)=>{
    $('feed').textContent=msg;
    $('mode').textContent=!book?'Binance · 暫時未接入數據':msg.includes('已停止')?'Binance · 非 RT':book.age!<3000?'Binance · RT 深度':'Binance · 深度待同步';
    if(!book){endPeer();resetFootprint();picked=focused=pinned=null;pan=0;display(false,msg);return}
    const resumed=!stocked;
    r=book;display(true,'');
    if(resumed)switchPeer();
    if(msg.includes('已停止'))endPeer();
    $('lag').textContent=stamp(r.time)+' UTC · 深度距今 '+r.age+' ms';
    draw();
  });
}
$('disconnect').onclick=()=>{$('mode').textContent='Binance · 非 RT';endPeer();shutdown?.();shutdown=null;if($('compareSymbol').value==='eth'){$('compareStatus').textContent='已停止';if(stocked&&fp.g&&mode==='footprint')paintFootprint()}$('feed').textContent='已停止';$('lag').textContent='';if(!stocked)display(false,'已停止接收')};
$('dxRetry').onclick=()=>connect();
$('source').onchange=()=>contractFiles.has($('source').value)?selectContract($('source').value):connect();$('reconnect').onclick=connect as ()=>void;
$('play').onclick=()=>{if(playing)return stop();if(archive.loading||!stocked)return;
  if(r.continuous&&r.follow){r.follow=false;r.seek(r.time);stop();draw();return}
  if(r.continuous&&r.time===r.end)return followNow(r);
  if(r.time===r.end)jump(r.start||0);playing=true;lastTime=performance.now();$('play').textContent='Ⅱ 暫停';anim=requestAnimationFrame(animate)};
$('pos').max=String(replay.end);$('pos').oninput=e=>jump(Number((e.target as HTMLInputElement).value));
$('back').onclick=()=>archiveStep(r.time-replayStep());$('next').onclick=()=>archiveStep(r.time+replayStep());
function replayStep(){const span=+$('span').value;return span>=900000?span:60000}
$('busy').onclick=()=>{picked=pinned=focused=null;jump(65*60000)};
$('example').onclick=()=>{
  $('speed').value='1×';$('window').value='120000';$('span').value='15000';
  jump(354928);pick(26870,'6415555952189')
};
$('modes').onclick=e=>{const target=e.target as HTMLElement;if(!target.dataset.mode)return;mode=target.dataset.mode as ChartMode;
  for(const b of $('modes').children)b.classList.toggle('active',b===e.target);
  const isFp=mode==='footprint';
  document.body.classList.toggle('otherChart',!isFp);
  $('tablePanel').hidden=$('winLabel').hidden=chart.hidden=$('inspect').hidden=isFp;
  if(!isFp){fpExpand(false);cancelLayerGesture();chooseTool('pan');endPeer()}else if(stocked)switchPeer()
  chart.classList.toggle('expanded',mode==='profile');$('heatTools').hidden=mode!=='heat';
  fp.mouse=cursor=null;draw()};
$('unpan').onclick=()=>{if(r.continuous)return followNow(r);pan=0;resetFootprint();drawChart();if(!coreMode())dom()};
$('center').onclick=()=>{pinned=null;dom()};
$('follow').onclick=()=>{picked=pinned=focused=null;draw()};
$('details').onclick=e=>{
  const target=e.target as HTMLElement;
  if(target.id==='clear'){focused=null;watch()}
  if(target.id==='stepOrder'&&focused&&!live){
    const events=r.events!,size=r.flow!.logs.get(focused)!.length;
    stop();
    for(let i=r.pos!;i<events.length;i++) {
      const [,action,,,,id]=events[i];
      if(id!==focused||!['M','C','A'].includes(action))continue;
      while(i<events.length-1&&!(events[i][6]&128))i++;
      jump(events[i][0]);
      if(r.flow!.logs.get(focused)?.length!>size)return;
    }
    target.textContent='此段無後續變動';
  }
};
for(const id of ['queue','watch','dom','tape','ladder','signals'] as const)$(id).onclick=e=>{
  const node=(e.target as Element).closest<HTMLElement>('[data-p],[data-id]');if(!node)return;
  const info=node.dataset;
  if(canSeek()&&info.jump)jump(+info.jump);
  pick(Number(info.p??r.orders!.get(info.id!)?.price),info.id||null);
};
for(const id of ['span','view','ratio','min','stack','look','range','wall','filter','tapeMode','signal','cols','bubble','strength','window'] as const)$(id).onchange=draw;
$('span').onchange=()=>{resetFootprint();draw()};
$('helpBtn').onclick=()=>$('help').showModal();
window.onresize=()=>{if(stocked){drawChart();if(!coreMode())dom()}};
document.onvisibilitychange=()=>{if(document.hidden)stop()};
window.addEventListener('pagehide',()=>{futuresDesk.close();stopMonth();shutdown?.()});
/* LOCAL FEED */
if(events.length)replay.seek(builtIn.defaultMs!);
connect();
