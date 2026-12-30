// Rolling 30 completed UTC days. Binance klines supply real OHLC and taker
// totals. Price-level rows and intra-bar CVD extremes require the trade files.
const QUARTER=900000;
let monthRequest:AbortController|null=null;
const utcDay=(ms:number)=>Math.floor(ms/DAY)*DAY;

async function recentApi<T>(path:string,signal:AbortSignal):Promise<T>{
  const res=await fetch(TICK_API+path,{
    signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),cache:'no-store',credentials:'omit'});
  if(!res.ok)throw Error('Binance API HTTP '+res.status);
  return res.json();
}
async function recentEnd(signal:AbortSignal){
  const {serverTime}=await recentApi<{serverTime:number}>('time',signal);
  if(!Number.isSafeInteger(serverTime)||serverTime<DAY*30)throw Error('無法取得交易所時間');
  const yesterday=utcDay(serverTime)-DAY;
  for(let day=yesterday;day>=yesterday-6*DAY;day-=DAY){
    const url='https://data.binance.vision/data/futures/um/daily/trades/BTCUSDT/BTCUSDT-trades-'+dateUtc(day)+'.zip.CHECKSUM';
    const res=await fetch(url,{credentials:'omit',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
    if(res.status===404)continue;
    if(!res.ok||!/^[a-f0-9]{64}\s/.test(await res.text()))throw Error('無法確認最新逐筆日檔 · HTTP '+res.status);
    return day+DAY;
  }
  throw Error('最近一週沒有可驗證的日檔');
}
async function recentQuarters(start:number,end:number,signal:AbortSignal){
  const rows=new Map<number,Quarter>();
  let cvd=0,volume=0,count=0;
  for(let from=start;from<end;){
    const stop=Math.min(end,from+1000*QUARTER);
    const page=await recentApi<Kline[]>('klines?symbol=BTCUSDT&interval=15m&limit=1000&startTime='+from+'&endTime='+(stop-1),signal);
    if(!Array.isArray(page)||page.length!==(stop-from)/QUARTER)throw Error('15m 資料不完整');
    for(const row of page){
      const [ms,open,high,low,close,v,until,,n,buy]=row.map(Number);
      const qty=Math.round(v*1e8),takerBuy=Math.round(buy*1e8),delta=2*takerBuy-qty;
      if(ms!==from||until!==ms+QUARTER-1||![open,high,low,close].every(x=>Number.isFinite(x)&&x>0)||
        low>Math.min(open,close)||high<Math.max(open,close)||!Number.isSafeInteger(qty)||qty<0||
        !Number.isSafeInteger(takerBuy)||takerBuy<0||takerBuy>qty||!Number.isSafeInteger(n)||n<0)throw Error('15m 資料欄位或順序不符');
      rows.set(ms,{ms,open,high,low,close,volume:qty,delta,count:n,priorCvd:cvd,priorVolume:volume,priorCount:count});
      cvd+=delta;volume+=qty;count+=n;from+=QUARTER;
    }
  }
  return rows;
}

function stopMonth(){
  monthRequest?.abort();monthRequest=null;
  if(typeof r!=='undefined'&&r.month){
    clearTimeout(r.timer!);r.controller?.abort();r.bulk=false;
  }
}
async function loadMonth(continuous=false){
  const ctrl=monthRequest=new AbortController(),signal=ctrl.signal;
  $('mode').textContent='Binance · 暫時未接入數據';
  $('coreLast').textContent='';
  document.body.classList.add('monthPending');
  display(false,'BTCUSDT 永續 · 確認 Binance 最新完整交易日…');
  try{
    const archiveStop=await recentEnd(signal);
    const stop=continuous?quarterAt((await recentApi<{serverTime:number}>('time',signal)).serverTime):archiveStop;
    if(!Number.isSafeInteger(stop)||stop<archiveStop)throw Error('交易所時間不一致');
    const start=utcDay(stop)-30*DAY;
    const quarters=await recentQuarters(start,stop,signal);
    signal.throwIfAborted();
    const book=new HistoryBook([{start,end:stop-1,trades:[]}]);
    Object.assign(book as unknown as MonthBook,{month:true,continuous,follow:continuous,archiveStop,quarters,tapes:new Map(),complete:new Set(),revision:0,
      tradeCount:[...quarters.values()].reduce((n,q)=>n+q.count,0),seek:seekMonth} satisfies MonthState);
    book.seek(book.end);
    monthRequest=null;
    Object.assign(archive,{symbol:'BTCUSDT',pages:[],index:-1,switching:false});
    connect(book as unknown as MonthBook);
  }catch(error){
    if(signal.aborted)return;
    monthRequest=null;
    $('mode').textContent='Binance · 暫時未接入數據';
    display(false,'無法讀取最近 30 日 · '+(error as Error).message+'。可重試或選「歷史逐筆」載入其他日期。');
    $('monthRetry').hidden=false;
  }
}
$('monthRetry').onclick=()=>connect();

function tradeIndex(series:TickTape,ms:number){
  let lo=0,hi=series.count;
  while(lo<hi){
    const mid=Math.floor((lo+hi)/2);
    if(series.msAt(mid)<ms)lo=mid+1;else hi=mid;
  }
  return lo;
}
// Recompute at most the unfinished quarter. Earlier totals are from completed bars.
function seekMonth(this:MonthBook,ms:number):MonthBook{
  this.time=Math.max(this.start,Math.min(this.end,Math.floor(ms)));
  const t=Math.floor(this.time/QUARTER)*QUARTER,q=this.quarters.get(t)!;
  this.partial=null;
  let part:Quarter|QuarterPart|null=q;
  if(this.time<t+QUARTER-1){
    const tape=q.tape??this.tapes.get(utcDay(t));
    part=this.continuous&&this.follow&&this.time===this.end?q:tape?aggregateTicks(tape,t,this.time+1,q.priorCvd):null;
    this.partial=part;
  }
  this.lastPrice=part?.close??this.quarters.get(t-QUARTER)?.close;
  this.volume=q.priorVolume+(part?.volume||0);
  this.cvd=q.priorCvd+(part?.delta||0);
  this.pos=q.priorCount+(part?.count||0);
  this.waiting=this.time<t+QUARTER-1&&!q.tape&&!this.tapes.has(utcDay(t));
  return this;
}
function aggregateTicks(tape:TickTape,from:number,to:number,priorCvd:number):QuarterPart|null{
  const lo=tradeIndex(tape,from),hi=tradeIndex(tape,to);
  if(lo===hi)return null;
  let count=0,open:number|undefined,close:number|undefined,low=Infinity,high=-Infinity,volume=0,cvd=priorCvd,min=cvd,max=cvd;
  const rows=new Map<number,LevelVolume>();
  for(const {exact,price,side,qty,n} of tape.rows(to-1,lo,hi)){
    count+=n??1;
    open??=exact;close=exact;low=Math.min(low,exact);high=Math.max(high,exact);
    volume+=qty;cvd+=side==='B'?qty:-qty;min=Math.min(min,cvd);max=Math.max(max,cvd);
    const row=rows.get(price)||{buy:0,sell:0,unknown:0};
    if(side==='B')row.buy+=qty;else row.sell+=qty;
    rows.set(price,row);
  }
  return {ms:from,open:open!,high,low,close:close!,volume,delta:cvd-priorCvd,count,priorCvd,rows,min,max};
}
async function addMonthDay(book:MonthBook,day:number,signal:AbortSignal,progress:(text:string)=>void){
  const file=await fetchTradeFile('BTCUSDT',day,signal,progress);
  const {series}=await readDayTape(file,'BTCUSDT',day,signal,n=>progress('已讀 '+num(n)+' 筆'));
  const verified:QuarterPart[]=[];
  let sliced=performance.now();
  for(let ms=day;ms<day+DAY;ms+=QUARTER){
    signal.throwIfAborted();
    const q=book.quarters.get(ms)!,part=aggregateTicks(series,ms,ms+QUARTER,q.priorCvd);
    if(!part&&!q.count)continue;
    if(!part||(['open','high','low','close','volume','delta','count'] as const).some(k=>part[k]!==q[k]))
      throw Error('逐筆與官方 15m 不符 · '+stamp(ms));
    verified.push(part);
    if(performance.now()-sliced>35){await new Promise(resolve=>setTimeout(resolve));sliced=performance.now()}
  }
  signal.throwIfAborted();
  for(const q of verified)Object.assign(book.quarters.get(q.ms)!,q);
  book.complete.add(day);
  // Keep the compact 15m price ladders but bound the raw trades retained for replay.
  if(book.tapes.size>=2){
    const old=[...book.tapes.keys()].find(t=>!book.keep.has(t));
    if(old!=null)book.tapes.delete(old);
  }
  book.tapes.set(day,series);
  book.revision++;book.chart=null;book.seek(book.time);
}
function recentBar(book:MonthBook,m:number,span:number,grid:number):{b:FootprintBar;c:CvdBar}|undefined{
  const start=m*span,stop=Math.min(start+span,book.time+1);
  const parts:(Quarter|QuarterPart)[]=[];
  if(span<QUARTER){
    const tape=book.quarters.get(quarterAt(start))?.tape??book.tapes.get(utcDay(start));
    if(!tape)return;
    const first=Math.floor(start/QUARTER)*QUARTER;
    const q=book.quarters.get(first)!;
    const before=aggregateTicks(tape,first,start,q.priorCvd);
    const part=aggregateTicks(tape,start,stop,q.priorCvd+(before?.delta||0));
    if(part)parts.push({...part,priorVolume:q.priorVolume+(before?.volume||0)});
  }else{
    for(let t=start;t<stop;t+=QUARTER){
      const q=t+QUARTER<=stop?book.quarters.get(t):book.partial;
      if(q?.count)parts.push(q);
    }
  }
  if(!parts.length)return;
  const raw={open:parts[0].open,close:parts.at(-1)!.close,high:Math.max(...parts.map(p=>p.high)),low:Math.min(...parts.map(p=>p.low))};
  const level=(p:number)=>Math.floor(p/grid)*grid;
  const b:FootprintBar={m,grid,raw,open:level(raw.open),close:level(raw.close),high:level(raw.high),low:level(raw.low),
    volume:0,delta:0,count:0,rows:new Map(),pending:parts.some(p=>!p.rows)||book.waiting&&stop===book.time+1};
  const c={m,open:parts[0].priorCvd,priorVolume:parts[0].priorVolume??(book.quarters.get(quarterAt(start))!.priorVolume),pending:b.pending} as CvdBar; // close, low and high follow below.
  for(const p of parts){
    b.volume+=p.volume;b.delta+=p.delta;b.count!+=p.count;
    if(!b.pending)for(const [price,row] of p.rows!){
      const k=level(price),sum=b.rows.get(k)||{buy:0,sell:0,unknown:0};
      sum.buy+=row.buy;sum.sell+=row.sell;b.rows.set(k,sum);
    }
  }
  c.close=c.open+b.delta;
  c.low=b.pending?Math.min(c.open,c.close):Math.min(...parts.map(p=>p.min!));
  c.high=b.pending?Math.max(c.open,c.close):Math.max(...parts.map(p=>p.max!));
  return {b,c};
}
function monthChart(book:MonthBook,span:number,grid:number):MonthChart{
  let cache=book.chart;
  if(!cache||cache.span!==span||cache.grid!==grid){
    const bars=new Map<number,FootprintBar>(),series=new Map<number,CvdBar>();
    cache=book.chart={start:book.start,span,grid,bars,series,time:book.time,ensure(from:number,to:number){
      if(bars.size>4096){bars.clear();series.clear()}
      for(let m=from;m<=to;m++){
        if(bars.has(m))continue;
        const pair=recentBar(book,m,span,grid);
        if(pair){bars.set(m,pair.b);series.set(m,pair.c)}
      }
      requestVisibleDays(book,from,to,span);
    }};
  }
  if(cache.time!==book.time){
    if(book.time<cache.time){cache.bars.clear();cache.series.clear()}
    else{
      const m=Math.floor(cache.time/span);
      cache.bars.delete(m);cache.series.delete(m);
    }
    cache.time=book.time;
  }
  return cache;
}
function requestVisibleDays(book:MonthBook,from:number,to:number,span:number){
  const dates:number[]=[];
  for(let t=utcDay(to*span);t>=utcDay(from*span);t-=DAY)dates.push(t);
  book.keep=new Set(span<QUARTER?dates:[]);
  if(book.time%QUARTER!==QUARTER-1)book.keep.add(utcDay(book.time));
  const missing=dates.filter(t=>t<book.archiveStop&&(span<QUARTER?!book.tapes.has(t):!book.complete.has(t)));
  const end=Math.min(book.time,(to+1)*span-1);
  const first=quarterAt(from*span);
  if(book.continuous){
    updateStreamControls(book);
    for(let t=quarterAt(end);t>=Math.max(first,book.archiveStop);t-=QUARTER){
      const q=book.quarters.get(t);
      if(q&&(span<QUARTER?!q.tape:!q.rows))missing.push(t);
    }
    // Retain price ladders, but retire print arrays outside the viewport and recent tail.
    if(book.lastTrim!==first||book.trimSpan!==span){
      for(const [t,q] of book.quarters){
        if(q.tape&&t<book.end-12*QUARTER&&t!==quarterAt(book.time)&&(span>=QUARTER||t<first||t>end))delete q.tape;
      }
      book.lastTrim=first;book.trimSpan=span;
    }
  }
  if(book.waiting){
    const t=book.time>=book.archiveStop?quarterAt(book.time):utcDay(book.time),i=missing.indexOf(t);
    if(i>=0)missing.splice(i,1);
    missing.unshift(t);
  }
  const key=dates.join()+'/'+(span<QUARTER)+'/'+(book.waiting?quarterAt(book.time):'')+(book.continuous?'/'+first+'/'+quarterAt(end):'');
  if(key!==book.viewKey){
    book.viewKey=key;book.bulk=false;book.failure='';book.paused=false;
    clearTimeout(book.timer!);book.timer=null;
    if(book.controller&&!missing.includes(book.loadingDay!))book.controller.abort();
  }
  book.missing=missing;
  const button=$('monthMore'),status=$('monthState');
  $('monthDates').textContent=dateUtc(book.start)+' – '+dateUtc(book.end)+' UTC';
  const days=missing.filter(t=>t<book.archiveStop).length,quarters=missing.length-days;
  // A short fixed profile can request just its selected quarters. Do not
  // opt into a whole viewport or a multi-day archive download.
  const fixed=book.continuous&&layers.notes?.range;
  const needed=fixed&&fixed.t2-fixed.t1<=8*QUARTER?
    missing.find(t=>t>=book.archiveStop&&t<fixed.t2&&t+QUARTER>fixed.t1):undefined;
  if(needed!=null&&!book.waiting&&!book.bulk)missing.unshift(...missing.splice(missing.indexOf(needed),1));
  const many=(book.continuous&&!$('pastControls').hidden&&span>=QUARTER||days>2||quarters>(span===3600000?32:10))&&!book.bulk&&needed==null;
  button.hidden=!missing.length;
  if(!missing.length){
    status.textContent=book.continuous?'可視區成交已接續':'可視區逐筆已核對 · 30 日成交 '+num(book.tradeCount)+' 筆';
    book.bulk=false;return;
  }
  if(book.failure||book.paused||many){
    status.textContent=book.failure||'逐價資料待補 '+(days?days+' 日檔 ':'')+(quarters?quarters+' 根 15m':'');
    button.textContent=book.failure?'重試逐筆':'載入可視逐筆';
    if(!book.waiting||book.failure||book.paused)return;
  }
  button.textContent='停止下載';
  if(book.controller||book.timer)return;
  status.textContent='準備讀取 '+dateUtc(missing[0])+' 逐筆…';
  book.timer=setTimeout(async()=>{
    book.timer=null;
    if(r!==book||!book.month||!stocked||book.controller||!book.missing.length)return;
    const day=book.loadingDay=book.missing[0];
    const ctrl=book.controller=new AbortController();
    try{
      const load=day>=book.archiveStop?fillQuarter:addMonthDay;
      await load(book,day,ctrl.signal,msg=>{
        if(!ctrl.signal.aborted&&r===book)status.textContent=(day>=book.archiveStop?stamp(day)+' · 剩 '+missing.length+' 段':dateUtc(day))+' · '+msg;
      });
    }catch(e){
      if(!ctrl.signal.aborted)book.failure=dateUtc(day)+' · '+(e as Error).message;
    }finally{
      book.controller=null;
      if(r===book&&stocked){layers.dist=null;draw()}
    }
  },220);
}
$('monthMore').onclick=()=>{
  if(!r.month)return;
  if($('monthMore').textContent==='停止下載'){
    clearTimeout(r.timer!);r.timer=null;r.controller?.abort();r.paused=true;r.bulk=false;
  }else{r.bulk=true;r.paused=false;r.failure=''}
  draw();
};
