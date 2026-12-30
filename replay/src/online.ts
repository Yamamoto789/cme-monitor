// Public historical trades live only in this tab. No archive writes or subscriptions.
const online:{controller:AbortController|null;cache:Map<string,Tick[]>;size:number}={controller:null,cache:new Map(),size:0};
const onlineActive=()=>archived&&!!r.interval;
const onlineEnd=()=>Math.floor((Date.now()-15000)/1000)*1000;
function onlineNote(message:string,error=false){
  const el=$('onlineStatus');el.textContent=message;el.classList.toggle('error',error);
}
function onlineBounds(symbol:string,from:number,to:number){
  $('onlineSymbol').value=symbol;
  $('onlineFrom').value=dateInput(from);
  $('onlineTo').value=dateInput(to);
}
function onlineVisible(on:boolean){
  if(on){
    if(!$('archivePanel').hidden)archiveVisible(false);
    if($('onlinePanel').hidden&&!onlineActive())onlineNote('短區間最多 1 小時、10 萬組聚合成交。看全天請選「載入整日」。');
    if(dayActive()&&$('onlinePanel').hidden){
      onlineNote(dayReport());
      $('onlineSymbol').value=archive.day!.symbol;
      $('dayDate').value=dateUtc(archive.day!.dayMs);
      dayLink();
    }
    if(!$('onlineTo').value){
      const end=onlineEnd();onlineBounds(coin(),end-300000,end);
    }
  }else online.controller?.abort();
  $('onlinePanel').hidden=!on;
  $('onlineToggle').setAttribute('aria-expanded',String(on));
}
function onlineBusy(on:boolean){
  for(const el of document.querySelectorAll<HTMLButtonElement|HTMLInputElement|HTMLSelectElement>('#onlinePanel .tools button:not(#onlineCancel),#onlinePanel input,#onlinePanel select,#onlineEarlier,#onlineLater'))el.disabled=on;
  $('onlineCancel').hidden=!on;
}
function onlineNav(on:boolean){
  $('onlineEarlier').hidden=$('onlineLater').hidden=!on;
  $('prevPage').hidden=$('nextPage').hidden=on;
}
async function onlineTrades(symbol:string,from:number,to:number,signal:AbortSignal){
  const key=[symbol,from,to].join('/');
  const cached=online.cache.get(key);
  if(cached)return cached;
  const rows=await fetchTickRange(symbol,from,to,signal,n=>onlineNote('正在核對成交序號 · 已讀 '+num(n)+' 組'));
  signal.throwIfAborted();
  if(!rows.length)throw Error('該區間未取得成交，請換一個時段');
  // Bound the cache by both number of intervals and actual trade count.
  while(online.cache.size>=8||online.size+rows.length>TICK_MAX_TRADES){
    const first=online.cache.keys().next().value!;
    online.size-=online.cache.get(first)!.length;online.cache.delete(first);
  }
  online.cache.set(key,rows);online.size+=rows.length;
  return rows;
}
async function loadOnline(symbol:string,from:number,to:number,extend=false){
  if(online.controller||archive.loading)return;
  onlineVisible(true);
  const ctrl=online.controller=new AbortController();
  onlineBusy(true);onlineNote('正在定位 '+symbol+' 永續聚合成交…');
  const prior=r;
  try{
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||to<=from)throw Error('請選擇有效的 UTC 起訖時間');
    if(extend&&(!onlineActive()||prior.interval!.from!==to||symbol!==coin()))throw Error('目前時段已變更');
    if(extend&&prior.interval!.to-from>TICK_MAX_SPAN)throw Error('回看範圍已達 1 小時，請另選更早的區間');
    const earlier=await onlineTrades(symbol,from,to,ctrl.signal);
    ctrl.signal.throwIfAborted();
    if(extend&&prior!==r)return;
    const step=extend?prior.interval!.step:to-from;
    let rows=earlier;
    if(extend){
      if(earlier.at(-1)!.id+1!==prior._trades![0].id)throw Error('兩段成交 ID 無法銜接，保留原圖');
      if(earlier.length+prior.tradeCount!>TICK_MAX_TRADES)throw Error('合計超過 10 萬組聚合成交，請另選更早的區間');
      rows=earlier.concat(prior._trades as Tick[]);to=prior.interval!.to;
    }
    const book=await HistoryBook.build([{trades:rows,start:rows[0].ms,end:rows.at(-1)!.ms}],
      ()=>ctrl.signal.throwIfAborted(),extend?prior.time:Infinity);
    ctrl.signal.throwIfAborted();
    if(r!==prior||online.controller!==ctrl)return;
    book.interval={symbol,from,to,step};
    online.controller=null;
    if(!extend){
      Object.assign(archive,{symbol,pages:[],index:-1});
      $('savedSource').textContent=symbol+' 永續 · 聚合成交';
      $('source').value='saved';connect(book);
      if(mode!=='footprint')$('modes').querySelector<HTMLElement>('[data-mode="footprint"]')!.click();
    }else{
      stop();
      // Keep the same time and zoom on screen, revealing a few earlier candles.
      const g=fp.g;
      if(g&&mode==='footprint')fp.right=g.right-Math.max(1,Math.floor((g.right-g.left)/2));
      r=book;layers.book=null;
      $('pos').min=String(book.start);$('pos').max=String(book.end);
      fp.mouse=fp.drag=null;draw();
    }
    onlineBounds(symbol,from,to);
    $('pageState').textContent=symbol+' · '+fullUtc(from)+' – '+fullUtc(to)+' UTC · '+num(rows.length)+' 組';
    onlineNote('聚合成交 ID 已核對 · 拖過足跡圖左端可載入更早成交，CVD 將自新起點重算。');
  }catch(err){
    onlineNote(ctrl.signal.aborted?'已取消查詢，保留原圖':(err as Error).message,!ctrl.signal.aborted);
  }finally{
    if(online.controller===ctrl)online.controller=null;
    onlineBusy(false);
  }
}
function earlierOnline(){
  if(!onlineActive()||online.controller)return;
  const {symbol,from,step,to}=r.interval!;
  const extra=Math.min(step,300000,TICK_MAX_SPAN-(to-from));
  if(extra<=0){
    onlineVisible(true);onlineNote('回看範圍已達 1 小時，請另選更早的區間',true);return;
  }
  return loadOnline(symbol,from-extra,from,true);
}
$('onlineEarlier').onclick=earlierOnline;
$('onlineLater').onclick=()=>{
  if(!onlineActive())return;
  const {symbol,to,step}=r.interval!;
  const end=Math.min(to+step,onlineEnd());
  if(end<=to){
    onlineVisible(true);onlineNote('已接近目前時間，請稍後再試或切換即時行情');return;
  }
  loadOnline(symbol,to,end);
};
$('onlineToggle').onclick=()=>onlineVisible($('onlinePanel').hidden as boolean);
$('onlineCancel').onclick=()=>online.controller?.abort();
$('onlineGo').onclick=()=>loadOnline($('onlineSymbol').value,Date.parse($('onlineFrom').value+'Z'),Date.parse($('onlineTo').value+'Z'));
$('onlineRecent').onclick=e=>{
  const target=e.target as HTMLElement;
  if(!target.dataset.min)return;
  const to=onlineEnd(),from=to-Number(target.dataset.min)*60000;
  onlineBounds($('onlineSymbol').value,from,to);
  loadOnline($('onlineSymbol').value,from,to);
};
window.addEventListener('pagehide',()=>online.controller?.abort());
