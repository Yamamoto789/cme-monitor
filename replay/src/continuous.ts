// USD-M REST and WebSocket share the aggregate ID (a). Raw ID gaps
// between groups are normal. Never infer a fill count by subtracting raw IDs.
const quarterAt=(ms:number)=>Math.floor(ms/QUARTER)*QUARTER;
function quarterTape():QuarterTape{
  const ticks:Tick[]=[];
  return {ticks,get count(){return ticks.length},msAt:(i:number)=>ticks[i].ms,
    *rows(until:number,from=0,to=ticks.length){
      for(let i=from;i<to&&ticks[i].ms<=until;i++)yield ticks[i];
    }};
}
async function compressedRange(start:number,stop:number,throughId:number|null,signal:AbortSignal,progress:(count:number)=>void){
  const out=quarterTape();
  let next:number|undefined,last:Tick|undefined,empty=0;
  for(;;){
    const param=next==null?'startTime='+start:'fromId='+next;
    const page=await tickGet('aggTrades?symbol=BTCUSDT&limit=1000&'+param,signal);
    if(!Array.isArray(page))throw Error('聚合成交格式異常');
    for(const a of page){
      const t=streamRow(a);
      if(t.ms<start||last&&(t.ms<last.ms||t.id!==next))
        throw Error('歷史成交序號中斷');
      if(t.ms>=stop)return out;
      out.ticks.push(t);
      last=t;next=a.a+1;
      if(throughId!=null&&t.id>=throughId){
        if(t.id>throughId)throw Error('未取得交接成交');
        return out;
      }
    }
    if(!page.length&&++empty>8)throw Error('等待歷史成交逾時');
    if(page.length)empty=0;
    progress(out.count);
    if(page.length<1000)await tickSleep(480,signal);
  }
}
async function fillQuarter(book:MonthBook,ms:number,signal:AbortSignal,progress:(text:string)=>void){
  const q=book.quarters.get(ms)!;
  const tape=await compressedRange(ms,ms+QUARTER,null,signal,n=>progress('核對成交 '+num(n)+' 組'));
  const part=aggregateTicks(tape,ms,ms+QUARTER,q.priorCvd);
  if(!part||(['open','high','low','close','volume','delta'] as const).some(k=>q[k]!==part[k]))
    throw Error('成交與官方 K 線不符');
  const after=book.quarters.get(ms+QUARTER);
  if(after?.firstId!=null&&after.firstId!==tape.ticks.at(-1)!.id+1)throw Error('跨 K 線序號不連續');
  signal.throwIfAborted();
  Object.assign(q,part,{tape,count:q.count,firstId:tape.ticks[0].id,lastId:tape.ticks.at(-1)!.id});
  mbpPanel.history(book,ms,tape);
  book.revision++;book.chart=null;book.seek(book.time);
}
function appendTick(book:MonthBook,t:Tick){
  if(t.id<=book.lastId!)return;
  if((book.lastId!=null&&t.id!==book.lastId+1)||t.ms<book.end)throw Error('成交缺口');
  const ms=quarterAt(t.ms);
  let q=book.quarters.get(ms);
  if(!q){
    const prior=book.quarters.get(ms-QUARTER);
    if(!prior)throw Error('缺少前一根 K 線');
    const priorCvd=prior.priorCvd+prior.delta;
    q={ms,priorCvd,priorVolume:prior.priorVolume+prior.volume,priorCount:prior.priorCount+prior.count,
      open:t.exact,high:t.exact,low:t.exact,volume:0,count:0,delta:0,min:priorCvd,max:priorCvd,
      firstId:t.id,provisional:true,rows:new Map(),tape:quarterTape()} as Quarter; // close follows below.
    book.quarters.set(ms,q);
    // Keep the ladder for older bars while bounding raw prints even on a paused chart.
    for(const [key,bar] of book.quarters){
      if(bar.tape&&key<ms-12*QUARTER&&key!==quarterAt(book.time))delete bar.tape;
    }
  }
  q.lastId=t.id;q.tape!.ticks.push(t);
  q.close=t.exact;q.high=Math.max(q.high,t.exact);q.low=Math.min(q.low,t.exact);
  q.volume+=t.qty;q.delta+=t.side==='B'?t.qty:-t.qty;q.count+=t.n!;
  q.max=Math.max(q.max!,q.priorCvd+q.delta);q.min=Math.min(q.min!,q.priorCvd+q.delta);
  const row=q.rows!.get(t.price)||{buy:0,sell:0,unknown:0};
  row[t.side==='B'?'buy':'sell']+=t.qty;q.rows!.set(t.price,row);
  book.lastId=t.id;book.end=t.ms;book.tradeCount+=t.n!;
  mbpPanel.trade(book,t);
}
function followNow(book:MonthBook){
  plotNavigation.halt();fp.tail=null;
  book.follow=true;
  stop();book.seek(book.end);fp.right=null;fp.centre=fp.step=null;fp.mouse=layers.hover=null;
  book.chart=null;book.revision++;draw();
}
function updateStreamControls(book:MonthBook){
  $('liveEdge').hidden=book.follow&&fp.right==null;

  terminalUI.status(book);
  if(!playing)$('play').textContent=book.follow?'Ⅱ 暫停':'▶ 播放';
}
// Compare only the trades actually used by DOM. An earlier aggregate-trade
// discrepancy does not invalidate a separately verified last minute.
function verifyDomMinute(tape:TickTape|undefined,stop:number,row:Kline|undefined){
  if(!tape||!row||row[0]!==stop-60000||row[6]!==stop-1)return false;
  let volume=0,buy=0;
  for(const t of tape.rows(stop-1,tradeIndex(tape,stop-60000))){
    volume+=t.qty;if(t.side==='B')buy+=t.qty;
  }
  return volume>0&&volume===Math.round(+row[5]*1e8)&&buy===Math.round(+row[9]*1e8);
}
// At the boundary the 1m endpoint may still be catching up. Read it once
// more on incomplete or conflicting evidence. Never relax the volume checks.
async function closedMinutes(book:MonthBook,end:number,signal:AbortSignal){
  const tape=book.quarters.get(end-QUARTER)?.tape;
  const path='klines?symbol=BTCUSDT&interval=1m&startTime='+(end-QUARTER)+'&endTime='+(end-1)+'&limit=15';
  let best:MinuteBars=new Map();
  for(let attempt=0;attempt<2;attempt++){
    if(attempt)await tickSleep(4500,signal);
    try{
      const rows=await recentApi<Kline[]>(path,signal);
      const minutes:MinuteBars=new Map(rows.map(row=>[row[0],row]));
      if(minutes.size>=best.size)best=minutes;
      if(minutes.size===15&&verifyDomMinute(tape,end,minutes.get(end-60000)))break;
    }catch(e){
      signal.throwIfAborted();
      if(/HTTP (418|429)/.test((e as Error).message))break;
    }
  }
  return best;
}
function applyOfficialBars(book:MonthBook,bars:Map<number,Quarter>,minutes:MinuteBars){
  let count=0,volume=0,delta=0,gaps=0;
  const first=bars.keys().next().value!;
  for(let ms=first;ms<=book.end;ms+=QUARTER){
    const q=book.quarters.get(ms)!,official=bars.get(ms);
    q.priorCount+=count;q.priorVolume+=volume;q.priorCvd+=delta;
    if(q.min!=null){q.min+=delta;q.max!+=delta}
    if(!official)continue;
    levelFlow.close(book,q,official,minutes);
    q.domVerified=verifyDomMinute(q.tape,ms+QUARTER,minutes.get(ms+QUARTER-60000));
    count+=official.count-q.count;
    volume+=official.volume-q.volume;
    delta+=official.delta-q.delta;
    // Never apportion missing volume to guessed price levels.
    if((['open','high','low','close','volume','delta'] as const).some(k=>q[k]!==official[k])){
      gaps++;
      for(const key of ['rows','tape','min','max'] as const)delete q[key];
      for(const key of ['open','high','low','close','volume','delta'] as const)q[key]=official[key];
    }
    q.count=official.count;q.provisional=false;
  }
  book.tradeCount+=count;
  book.chart=null;book.revision++;book.seek(book.time);
  return gaps;
}
function startContinuous(book:MonthBook){
  const label=$('liveState'),toggle=$('liveToggle');
  let session:{controller:AbortController;socket?:WebSocket;timer?:Timer}|null|undefined,retry:Timer|null|undefined,attempt=0,closed=false;
  function state(message:string,ready=false){
    book.connected=ready;label.textContent=message;label.classList.toggle('green',ready);
    updateStreamControls(book);
  }
  function cleanup(){
    clearTimeout(retry!);
    if(!session)return;
    const {socket,controller,timer}=session;
    mbpPanel.breakStream();session=null;controller.abort();clearInterval(timer);
    if(socket){socket.onclose=socket.onerror=socket.onmessage=null;socket.close()}
  }
  function run(){
    cleanup();book.stopped=false;
    const controller=new AbortController(),signal=controller.signal;
    const current:NonNullable<typeof session>=session={controller};
    book.tradeEpoch=(book.tradeEpoch||0)+1;
    const pending:Tick[]=[];
    let ready=false,seen=Date.now(),dirty=false;
    state('連線中…');
    function fail(message:string){
      if(current!==session||closed)return;
      cleanup();smartDOM.resetTape();
      const delay=Math.min(30000,1500*2**Math.min(5,attempt++));
      state(message+' · 等待重連');
      retry=setTimeout(run,delay);
    }
    let checking=false,nextCheck=0;
    async function reconcile(){
      const end=quarterAt(book.end);
      let start=end;
      while(book.quarters.get(start-QUARTER)?.provisional)start-=QUARTER;
      if(start===end)return;
      checking=true;
      try{
        const [bars,minutes]=await Promise.all([
          recentQuarters(start,end,signal),
          closedMinutes(book,end,signal)
        ]);
        signal.throwIfAborted();
        const gaps=applyOfficialBars(book,bars,minutes);
        if(gaps){layers.dist=null;mbpPanel.invalidate(start,end)}
        draw();
        state(gaps?'即時聚合 · 已採官方收盤，逐價缺值':'● 即時成交 · 聚合',true);
      }catch(e){
        if(!signal.aborted){
          state('即時聚合 · 收盤待核對',true);
          nextCheck=Date.now()+15000;
        }
      }finally{checking=false}
    }
    function publish(){
      if(!checking&&Date.now()>=nextCheck&&book.end%QUARTER>=1500&&book.quarters.get(quarterAt(book.end)-QUARTER)?.provisional)reconcile();
      if(!dirty)return;
      dirty=false;
      $('pos').max=String(book.end);
      if(book.follow){
        book.seek(book.end);
        const cache=book.chart;
        if(cache){
          const m=Math.floor(book.time/cache.span);
          cache.bars.delete(m);cache.series.delete(m);
        }
        book.revision++;draw();
      }
    }
    async function sync(first:Tick){
      try{
        if(book.lastId==null){
          // Buffer WebSocket messages until REST covers the first buffered ID.
          // Deduplicate the overlap by aggregate ID.
          const tape=await compressedRange(book.end+1,Infinity,first.id,signal,n=>state('接續當前 K 線 · '+num(n)+' 組'));
          signal.throwIfAborted();
          const previous=book.quarters.get(quarterAt(tape.ticks[0].ms)-QUARTER);
          if(previous?.lastId!=null&&previous.lastId+1!==tape.ticks[0].id)
            throw Error('交接成交序號不連續');
          for(const t of tape.ticks)appendTick(book,t);
        }else{
          // Resume at the next aggregate, up to the first buffered event.
          while(book.lastId+1<first.id){
            const count=Math.min(1000,first.id-book.lastId-1);
            state('補回缺口 · 剩 '+num(first.id-book.lastId-1)+' 組');
            const rows=await tickGet('aggTrades?symbol=BTCUSDT&limit='+count+'&fromId='+(book.lastId+1),signal);
            signal.throwIfAborted();
            if(!rows.length||rows[0].a!==book.lastId+1)throw Error('補數尚未公布');
            for(const a of rows)appendTick(book,streamRow(a));
          }
        }
        for(const t of pending)appendTick(book,t);
        pending.length=0;
        ready=dirty=true;attempt=0;
        state('● 即時成交 · 聚合',true);publish();
      }catch(e){fail((e as Error).message)}
    }
    try{
      const socket=current.socket=new WebSocket('wss://fstream.binance.com/market/ws/btcusdt@aggTrade');
      socket.onmessage=e=>{
        if(session!==current)return;
        try{
          const a:AggTrade=JSON.parse(e.data);
          if(a.e!=='aggTrade'||a.s!=='BTCUSDT'||(a.st!=null&&a.st!==1))throw Error('成交商品異常');
          const t=streamRow(a);futuresDesk.print(book,t,a.nq);
          seen=Date.now();
          if(ready){appendTick(book,t);dirty=true}
          else{
            pending.push(t);
            if(pending.length===1)sync(t);
            if(pending.length>150000)throw Error('同步佇列已滿');
          }
        }catch(e){fail((e as Error).message)}
      };
      socket.onerror=socket.onclose=()=>fail('即時連線中斷');
      current.timer=setInterval(()=>{
        if(Date.now()-seen>20000)return fail('成交逾時');
        if(ready)publish();
      },250);
    }catch(e){fail('WebSocket 連線失敗')}
  }
  toggle.textContent='停止接收';
  toggle.onclick=()=>{
    if(session||retry){cleanup();retry=null;book.stopped=true;futuresDesk.pause();state('已停止接收');toggle.textContent='重新連線'}
    else{toggle.textContent='停止接收';futuresDesk.resume();run()}
  };
  run();
  return ()=>{closed=true;cleanup();toggle.onclick=null};
}
$('liveEdge').onclick=()=>{if(r.continuous)followNow(r)};
