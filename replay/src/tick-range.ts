// Public Binance USD-M aggregate trades for [from,to) in UTC ms. Needs tradeRow and markets from store.js.
const TICK_API='https://fapi.binance.com/fapi/v1/';
const TICK_MAX_TRADES=100000,TICK_MAX_SPAN=3600000,TICK_MAX_PAGES=110,TICK_PACE=570;
let tickBlockedUntil=0,nextAggregateAt=0;

function tickSleep(ms:number,signal?:AbortSignal){
  return new Promise<void>((resolve,reject)=>{
    if(signal?.aborted)return reject(signal.reason);
    const abort=()=>{clearTimeout(timer);reject(signal!.reason)};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve()},ms);
    signal?.addEventListener('abort',abort,{once:true});
  });
}

async function tickGet(path:string,signal?:AbortSignal):Promise<AggTrade[]>{
  for(let attempt=0;;attempt++){
    signal?.throwIfAborted();
    const blocked=Math.ceil((tickBlockedUntil-Date.now())/1000);
    if(blocked>0)throw Error('Binance 限流中，請於 '+blocked+' 秒後再試');
    // Each futures aggTrades request costs 20 weight. Share a per-tab
    // pacing gate across catch-up, viewport history and interval lookups.
    if(path.startsWith('aggTrades?')){
      const slot=Math.max(Date.now(),nextAggregateAt);
      nextAggregateAt=slot+TICK_PACE;
      if(slot>Date.now())await tickSleep(slot-Date.now(),signal);
      if(tickBlockedUntil>Date.now())continue;
    }
    const timeout=AbortSignal.timeout(15000);
    let response,body,failure;
    try{
      response=await fetch(TICK_API+path,{credentials:'omit',cache:'no-store',
        signal:signal?AbortSignal.any([signal,timeout]):timeout});
      if(response.ok)body=await response.json();
    }catch(error){failure=error}
    signal?.throwIfAborted();
    if(!failure&&response!.ok){
      if(!Array.isArray(body))throw Error('Binance 回應格式無效');
      return body;
    }
    const status=response?.status;
    if(status===429||status===418){
      const header=Number(response!.headers?.get('retry-after'));
      const wait=header>0?header:status===418?120:60;
      if(status===429&&wait<=10&&attempt<2){await tickSleep(wait*1000,signal);continue}
      tickBlockedUntil=Date.now()+wait*1000;
      throw Error('Binance 限流（HTTP '+status+'），請於 '+Math.ceil(wait)+' 秒後再試');
    }
    if(status!>=400&&status!<500)throw Error('Binance 逐筆讀取失敗（HTTP '+status+'）');
    if(attempt<2){await tickSleep(1000*(attempt+1),signal);continue}
    throw Error(status&&!response!.ok?'Binance 伺服器錯誤（HTTP '+status+'）':'Binance 網路連線、逾時或回應解析失敗，請稍後重試');
  }
}

async function fetchTickRange(symbol:string,from:number,to:number,signal?:AbortSignal,onProgress?:(count:number)=>void){
  signal?.throwIfAborted();
  if(!markets.includes(symbol))throw Error('不支援的商品');
  if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||to<=from)throw Error('時間區間無效');
  if(to-from>TICK_MAX_SPAN)throw Error('逐筆區間最長 1 小時');
  if(to>Date.now())throw Error('結束時間不可晚於現在');

  const trades=[];
  let next;
  for(let i=0;i<TICK_MAX_PAGES;i++){
    const args=next==null?'startTime='+from+'&endTime='+(to-1):'fromId='+next;
    const page=await tickGet('aggTrades?symbol='+symbol+'&limit=1000&'+args,signal);
    for(const a of page){
      const trade=streamRow(a);
      if(trade.ms<from||next!=null&&(trade.id!==next||trade.ms<trades.at(-1)!.ms))throw Error('聚合成交序號或時間中斷');
      if(trade.ms>=to)return trades;
      if(trades.length>=TICK_MAX_TRADES)throw Error('聚合成交超過 10 萬組，請縮短區間');
      trades.push(trade);next=trade.id+1;
    }
    onProgress?.(trades.length);
    if(page.length<1000)return trades;
  }
  throw Error('分頁次數超過上限');
}

function streamRow(a:AggTrade):Tick{
  const t=tradeRow(a.T,a.a,a.p,a.q,a.m);
  if(!Number.isSafeInteger(a.f)||!Number.isSafeInteger(a.l)||a.f<0||a.l<a.f)
    throw Error('成交範圍異常');
  return {...t,price:Math.floor(t.exact),n:1};
}
