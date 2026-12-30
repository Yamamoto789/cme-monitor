// A full UTC trading day stays in RAM. Only the visible segment expands to JS trades.
const dayActive=()=>archived&&!!r.fullDay;
// Count played trades, even if two pages split a burst at the same millisecond.
// The cache contains bars only. Rebuild on rewind, never read past the playhead.
function dayChart(span:number,grid:number):DayChart{
  const day=archive.day!,limit=(day.pages[archive.index] as DayPage).from+r.trades.length;
  let cache=day.chart;
  if(!cache||cache.span!==span||cache.grid!==grid||limit<cache.count){
    cache=day.chart={start:day.dayMs,span,grid,count:0,cvd:0,bars:new Map(),series:new Map()};
  }
  if(limit>cache.count){
    const batch:TapePrint[]=[];
    function flush(){
      groupBars(batch,span,grid,cache!.bars);
      cvdSeries(batch,span,cache!.series,cache!.cvd);
      cache!.cvd=cache!.series.get(Math.floor(batch.at(-1)!.ms/span))!.close;
      batch.length=0;
    }
    for(const t of day.series.rows(Infinity,cache.count,limit)){
      batch.push(t);
      if(batch.length===8192)flush();
    }
    if(batch.length)flush();
    cache.count=limit;
  }
  return cache;
}
function dayProfile(g:PlotView,range:RangeMark|null,area:number){
  if(range){
    const {t1,t2}=range,series=archive.day!.series;
    let lo=0,hi=fp.history!.count!;
    while(lo<hi){
      const m=Math.floor((lo+hi)/2);
      if(series.msAt(m)<t1)lo=m+1;else hi=m;
    }
    return profile(series.rows(t2-1,lo,fp.history!.count),t1,60000,g.grid,area);
  }
  // The visible range spans whole bars, so their price levels already have
  // the buy and sell totals. No need to rescan millions of trades on pan.
  function* levels():Generator<Trade>{
    for(const b of g.visible)for(const [price,row] of b.rows){
      const ms=b.m*g.span;
      if(row.buy)yield {ms,price,qty:row.buy,side:'B'};
      if(row.sell)yield {ms,price,qty:row.sell,side:'A'};
    }
  }
  return profile(levels(),-Infinity,g.span,g.grid,area);
}
function dayLink(){
  const symbol=$('onlineSymbol').value,date=$('dayDate').value;
  const free=/-01$/.test(date);
  $('l2Link').hidden=$('dayLink').hidden=!free;
  if(free)$('l2Link').href='https://datasets.tardis.dev/v1/binance-futures/incremental_book_L2/'+date.replaceAll('-','/')+'/'+symbol+'.csv.gz';
  if(free)$('dayLink').href='https://datasets.tardis.dev/v1/binance-futures/book_snapshot_25/'+date.replaceAll('-','/')+'/'+symbol+'.csv.gz';
  $('dayDepthHint').textContent=free?'兩種深度檔可能同名，請用對應按鈕選取 CSV.GZ':'每月 1 日有免費深度，其餘日可選自備檔';
}
function dayControls(){
  const last=Math.floor(Date.now()/DAY)*DAY-DAY;
  $('dayDate').max=dateUtc(last);
  if(!$('dayDate').value)$('dayDate').value=dateUtc(last-DAY);
  dayLink();
}
async function fetchTradeFile(symbol:string,dayMs:number,signal:AbortSignal,progress=onlineNote){
  const name=symbol+'-trades-'+dateUtc(dayMs)+'.zip';
  const url='https://data.binance.vision/data/futures/um/daily/trades/'+symbol+'/'+name;
  async function get(suffix:string){
    const res=await fetch(url+suffix,{credentials:'omit',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(180000)])});
    if(!res.ok)throw Error('Binance 檔案 HTTP '+res.status+'，請選擇已公布的 UTC 日期或開啟本機日檔');
    return res;
  }
  const digest=(await (await get('.CHECKSUM')).text()).trim().split(/\s+/)[0];
  if(!/^[0-9a-f]{64}$/.test(digest))throw Error('官方校驗碼格式錯誤');
  const res=await get(''),size=Number(res.headers.get('content-length')),limit=256*1024*1024;
  const parts:Uint8Array<ArrayBuffer>[]=[],reader=res.body!.getReader();
  let bytes=0;
  try{
    for(;;){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      if(done)break;
      bytes+=value.length;
      if(bytes>limit||size>limit)throw Error('日檔超過 256 MiB，請改用較短區間');
      parts.push(value);
      progress('下載 '+symbol+' · '+(bytes/1048576).toFixed(1)+(size?' / '+(size/1048576).toFixed(1):'')+' MiB');
    }
  }finally{await reader.cancel().catch(()=>{})}
  progress('核對官方 SHA-256…');
  const file=new File(parts,name);
  parts.length=0;
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()));
  if(Array.from(hash,n=>n.toString(16).padStart(2,'0')).join('')!==digest)throw Error('逐筆檔案校驗失敗');
  return file;
}
function dayPages(tape:Pick<DayTape,'dayMs'|'pages'>){
  // Do not attribute a future trade to the previous page. A burst within a
  // single minute can span two pages, including at identical timestamps.
  return tape.pages.map((page,i)=>{
    const prev=tape.pages[i-1],next=tape.pages[i+1];
    const boundary=(before:DayPage,after:DayPage)=>Math.max(before.end+1,Math.floor(after.start/60000)*60000);
    const start=prev?Math.min(page.start,boundary(prev,page)):tape.dayMs;
    const end=next?boundary(page,next)-1:tape.dayMs+DAY-1;
    return {...page,start,end};
  });
}
function dayReport(){
  const d=archive.day!;
  return (d.verified?'SHA-256 已核對':'本機檔 · 未核對官方雜湊')+' · '+num(d.count)+' 筆成交 · '+d.pages.length+' 段'+
    (d.depth?.incremental?' · L2 '+num(d.depth.rows)+' 行 / '+num(d.depth.updates)+' 批 / '+d.depth.resets+' 次快照':d.depth?' · '+num(d.depth.rows)+' 張快照取樣為 '+num(d.depth.kept)+' 幀':' · 尚未載入深度');
}
async function loadDay(file:File|null=null,depthOnly:boolean|'l2'=false){
  if(online.controller||archive.loading)return;
  const symbol=$('onlineSymbol').value,dayMs=$('dayDate').valueAsNumber;
  const ctrl=online.controller=new AbortController(),signal=ctrl.signal;
  onlineBusy(true);
  try{
    if(!markets.includes(symbol)||!Number.isSafeInteger(dayMs)||dayMs<0||dayMs+DAY>Date.now())throw Error('請選擇已結束的 UTC 交易日');
    let tape:DaySession,index:number,target:number|undefined;
    if(depthOnly){
      if(!dayActive()||archive.day!.symbol!==symbol||archive.day!.dayMs!==dayMs)throw Error('請先載入同商品、同日期的整日成交');
      const previous=archive.day!;
      const incremental=depthOnly==='l2';
      onlineNote(incremental?'串流解析 L2 增量，請稍候…':'正在核對 Tardis 25 檔快照…');
      const depth=incremental?await readL2(file!,symbol,dayMs,signal,(n,k,t)=>onlineNote('L2 · '+stamp(dayMs+t)+' UTC · '+num(n)+' 行 / '+num(k)+' 批')):await readDayDepth(file!,symbol,dayMs,signal,(n,k)=>onlineNote('深度 · 已讀 '+num(n)+' 張，保留 '+num(k)+' 幀'));
      if(previous!==archive.day||!dayActive())return;
      target=r.time;
      const pages=incremental?dayPages({dayMs,pages:previous.l2Pages()}):previous.basePages!;
      tape={...previous,depth,pages};
      index=pages.findIndex(p=>p.end>=target!);
    }else{
      onlineNote(file?'正在讀取本機成交檔…':'查詢 Binance 官方日檔…');
      const input=file||await fetchTradeFile(symbol,dayMs,signal);
      tape=await readDayTape(input,symbol,dayMs,signal,n=>onlineNote('正在核對成交序號 · '+num(n)+' 筆'));
      tape.verified=!file;
      tape.basePages=tape.pages=dayPages(tape);index=tape.pages.length-1;
    }
    signal.throwIfAborted();
    onlineNote('正在建立回放索引…');
    const next={symbol,day:tape,pages:tape.pages,from:dayMs,to:dayMs+DAY};
    if(!await showPage(index,false,true,target,next,beginLoad(signal)))return onlineNote('未載入，保留原圖');
    onlineNote(dayReport());
    if(depthOnly)$('modes').querySelector<HTMLElement>('[data-mode="heat"]')!.click();
    else if(mode!=='footprint')$('modes').querySelector<HTMLElement>('[data-mode="footprint"]')!.click();
  }catch(e){
    onlineNote(signal.aborted?'已取消，保留原圖':(e as Error).message||'讀取失敗',!signal.aborted);
  }finally{
    if(online.controller===ctrl)online.controller=null;
    onlineBusy(false);
  }
}
function dayNav(book:DeskBook|null){
  const on=!!book?.fullDay,depth=on&&!!archive.day!.depth;
  const l2=!!book?.l2;
  const enabled=on||!!book?.interval;
  configureBehaviors(enabled,l2);
  $('l2Panel').hidden=!enabled;
  $('dayNav').hidden=!on;
  if(enabled){
    $('l2Title').textContent=l2?'L2 訂單流':'大單價格反應';
    for(const id of ['l2Wall','l2Hold','l2Window','l2Near'] as const)($(id).parentNode as HTMLElement).hidden=!l2;
    for(const b of $('l2Tabs').children as HTMLCollectionOf<HTMLElement>)b.hidden=!l2&&b.dataset.list!=='reactions';
    l2View.tab=l2?'walls':'reactions';
    setupL2();
  }else clearL2();
  ($('wall').parentNode as HTMLElement).hidden=l2;
  ($('look').parentNode!.parentNode as HTMLElement).hidden=($('range').parentNode as HTMLElement).hidden=$('follow').hidden=depth;
  if(!on){
    archive.day=null;
    $('daySelect').replaceChildren();
    return;
  }
  const d=archive.day!;
  $('daySummary').textContent=d.symbol+' · '+dateUtc(d.dayMs)+' UTC · '+num(d.count)+' 筆';
  $('daySelect').replaceChildren(...d.pages.map((p,i)=>new Option(stamp(p.start)+' – '+stamp(p.end)+' · '+num(p.count)+' 筆',String(i))));
  if(l2){
    $('replayDomHint').textContent='L2 逐批更新 · 雙邊各 25 檔 · 點買價或賣價查看持續時間和掛量變化';
    $('watchHint').textContent='達門檻並持續指定時間的附近價位。L2 無逐委託 ID。';
    $('queueTitle').textContent='價位追蹤';
    $('watchTitle').textContent='活躍流動性牆';
  }else if(depth){
    $('replayDomHint').textContent='Tardis · 每秒第一張可用快照，超過 2.5 秒失效。掛量變化無法區分成交及撤單。';
    $('watchHint').textContent='只統計當前雙邊各 25 檔，不含逐委託 ID。';
  }else $('replayDomHint').textContent='只有整日成交。可於歷史逐筆加入同日的 Tardis 深度檔。';
}
function daySeek(ms:number){
  if(!dayActive()||!Number.isFinite(ms))return;
  const i=(archive.pages as DayPage[]).findIndex(p=>p.end>=ms);
  if(i<0)return;
  if(i===archive.index)jump(ms);
  else showPage(i,false,false,ms);
}
function dayClock(){
  $('daySeek').value=String(r.time-archive.day!.dayMs);
  $('dayTime').value=stamp(r.time);
  $('daySelect').value=String(archive.index);
}
$('dayGo').onclick=()=>loadDay();
$('dayDate').onchange=dayLink;
$('onlineSymbol').onchange=dayLink;
$('daySample').onclick=()=>{
  $('dayDate').value='2025-09-01';$('onlineSymbol').value='ETHUSDT';dayLink();loadDay();
};
for(const [button,input,depth] of [['dayOpen','dayFile',false],['depthOpen','depthFile',true],['l2Open','l2File','l2']] as const){
  $(button).onclick=()=>$(input).click();
  $(input).onchange=e=>{
    const target=e.target as HTMLInputElement,file=target.files![0];target.value='';
    if(file)loadDay(file,depth);
  };
}
$('daySelect').onchange=e=>showPage(+(e.target as HTMLSelectElement).value,false,true);
$('dayTime').onfocus=$('daySeek').onpointerdown=()=>stop();
$('daySeek').oninput=e=>{$('dayTime').value=stamp(+(e.target as HTMLInputElement).value)};
$('daySeek').onchange=e=>daySeek(archive.day!.dayMs+Number((e.target as HTMLInputElement).value));
$('dayTime').onchange=e=>daySeek(archive.day!.dayMs+(e.target as HTMLInputElement).valueAsNumber);
$('dayFirst').onclick=()=>showPage(0);
$('dayLast').onclick=()=>showPage(archive.pages.length-1,false,true);
dayControls();
