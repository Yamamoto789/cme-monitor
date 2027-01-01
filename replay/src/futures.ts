// BTCUSDT USD-M. Cache sampled price levels separately from live-only trading signals.

interface ForceOrder {e?:string;st?:number;o?:{s:string;S:string;T:number;z:string;ap:string}}
interface MarkPrice {e:string;s:string;r:string;E:number;T:number}
interface OpenInterestPoint {symbol:string;timestamp:number;sumOpenInterest:string}
function liquidationPrint(a:Nullable<ForceOrder>,symbol='BTCUSDT'):Liquidation|null{
  const o=a?.o;
  if(a?.e!=='forceOrder'||o?.s!==symbol||(a.st!=null&&a.st!==1)||
     !['BUY','SELL'].includes(o.S)||!Number.isSafeInteger(o.T)||o.T<=0||
     !(+o.z>0&&+o.ap>0&&Number.isFinite(+o.z*+o.ap)))return null;
  return {ms:o.T,price:+o.ap,size:+o.z,short:o.S==='BUY',usd:+o.z*+o.ap};
}
// A missing REST bridge is not a transport failure. Re-seed on the same
// stream and publish only after the buffered suffix is contiguous and fresh.
function futuresDepthSync(
  load:(signal:AbortSignal)=>Promise<DepthSnapshot>,
  publish:(b:PerpetualBook,t:DepthUpdate,first:boolean,fresh:FreshPrices,changes:PriceChange[])=>void,
  clear:()=>void,report:(message:string)=>void
){
  let book:PerpetualBook|null=null,seed:PerpetualBook|null=null;
  let queue:DepthUpdate[]=[],request:AbortController|undefined,timer:Timer|undefined;
  let failures=0,retries=0,gaps=0,disconnects=0,connected=false,lastReason='',lastTs=0;
  let retryAfter=0,refreshAfter=0,refreshed=0;
  let refill:{token:AbortController;updates:DepthUpdate[];next?:PerpetualBook}|undefined;
  const status=(message:string)=>{
    report(message+' · 補快照 '+retries+' · 缺序 '+gaps+' · 斷線 '+disconnects+
      (refreshed?' · 擴充 '+refreshed:'')+(lastReason?' · 上次'+lastReason:''));
  };
  function discard(){
    refill?.token.abort();refill=undefined;
    if(book)clear();
    book=seed=null;lastTs=0;
  }
  function recover(reason:string,delay=0){
    discard();lastReason=reason;
    request?.abort();request=undefined;
    if(!connected||timer!==undefined)return;
    const ms=Math.max(delay,Math.min(15000,500*2**Math.min(5,failures++)));
    const now=Date.now();
    retryAfter=Math.max(retryAfter,now+ms);
    schedule(retryAfter-now);
  }
  function schedule(ms:number){
    status('等候補快照');
    timer=setTimeout(()=>{timer=undefined;retryAfter=0;void fetchSeed()},ms);
  }
  function check(b:PerpetualBook){
    if(b.raw.B.size<100||b.raw.A.size<100)throw Error('深度不足');
  }
  function snapshot(data:DepthSnapshot){
    const b=new PerpetualBook();
    b.flow={record(){},move(){}} as unknown as Flow;
    b.snapshot(data,Date.now());check(b);
    return b;
  }
  // A 1000-level snapshot has fixed price bounds. When price runs towards
  // either edge, rebuild in parallel while the visible ladder is still valid.
  function align(){
    if(!book||!refill?.next)return;
    const next=refill.next;
    try{for(const t of refill.updates)next.diff(t,t.E)}
    catch{refill=undefined;status('擴充快照過舊');return}
    refill.updates=[];
    if(next.seq!>book.seq!)return;
    refill=undefined;
    if(next.seq!==book.seq||Math.min(next.raw.A.size,next.raw.B.size)<100)return;
    // At the same sequence every price inside the overlap (including
    // absent levels) must agree. Never smooth over an inconsistent book.
    const low=Math.max(next.low,book.low),high=Math.min(next.high,book.high);
    for(const side of ['B','A'] as const){
      const a=book.raw[side],b=next.raw[side];
      if(book.bbo[side]!==next.bbo[side]||
         [...a,...b].some(([p])=>p>=low&&p<=high&&a.get(p)!==b.get(p))){
        recover('同序快照不符');return;
      }
    }
    // Preserve object identity, queue analytics and the live scoring clock.
    book.low=next.low;book.high=next.high;book.levels=next.levels;book.raw=next.raw;
    refreshed++;status('深度已銜接');
  }
  function extend(b:PerpetualBook,t:DepthUpdate,now:number){
    if(refill){
      if(refill.updates.length>=256){refill.token.abort();refill=undefined;return}
      refill.updates.push(t);align();return;
    }
    if(Math.min(b.raw.A.size,b.raw.B.size)>=500||now<Math.max(refreshAfter,retryAfter))return;
    refreshAfter=now+5000;
    const token=new AbortController();
    refill={token,updates:[t]};
    load(token.signal).then(data=>{
      if(refill?.token!==token)return;
      refill.next=snapshot(data);align();
    }).catch(e=>{
      if(refill?.token!==token)return;
      refill=undefined;
      if(/HTTP (429|418)/.test(String(e)))retryAfter=Date.now()+60000;
      status('擴充失敗，原深度仍有效');
    });
  }
  function bridge(){
    if(!seed)return;
    const b=seed;
    let latest:DepthUpdate|undefined;
    for(const t of queue){
      if(t.u<b.seq!||b.frames&&t.u===b.seq)continue;
      if(b.frames?t.pu!==b.seq:t.U>b.seq!&&t.pu!==b.seq){
        if(b.frames)gaps++;
        recover(b.frames?'增量缺序':'快照過舊');return;
      }
      try{b.diff(t,t.E)}catch{recover('快照銜接失敗');return}
      latest=t;
    }
    queue=[];
    if(!latest)return; // Snapshot ahead of stream. Keep it until an update covers it.
    if(Date.now()-latest.T>=1500){status('等待新深度');return}
    try{check(b)}catch{recover('快照深度不足');return}
    seed=null;book=b;lastTs=latest.T;failures=0;
    // Never replay stale frames into live scenarios or attribute pre-snapshot
    // size to a fresh add. The first frame is a new baseline.
    publish(b,latest,true,{B:new Set(),A:new Set(),ms:latest.T},[]);
    status('深度已銜接');
  }
  async function fetchSeed(){
    if(!connected||request||timer!==undefined||seed||book||!queue.length)return;
    // A new socket must not bypass a REST rate limit.
    const remaining=retryAfter-Date.now();
    if(remaining>0){schedule(remaining);return}
    if(failures)retries++;
    const token=request=new AbortController();
    status('讀取深度快照');
    try{
      const data=await load(token.signal);
      if(request!==token)return;
      seed=snapshot(data);request=undefined;
    }catch(e){
      if(request!==token)return;
      request=undefined;
      const code=String(e).match(/HTTP (\d{3})/)?.[1];
      recover(code?'快照 HTTP '+code:'快照失敗',code==='429'||code==='418'?60000:0);return;
    }
    bridge();
  }
  function transport(open:boolean){
    connected=open;
    if(!open){
      disconnects++;lastReason='連線中斷';discard();queue=[];
      request?.abort();request=undefined;clearTimeout(timer);timer=undefined;
    }
    status(open?'等候深度':'等候重連');
  }
  function receive(t:DepthUpdate){
    if(!connected)return;
    const now=Date.now();
    if(t.s!=='BTCUSDT'||t.e!=='depthUpdate'||![t.U,t.u,t.pu,t.E,t.T].every(Number.isSafeInteger)||
       t.U>t.u||!Array.isArray(t.a)||!Array.isArray(t.b)||t.T>now+250||Math.abs(now-t.E)>15000){
      queue=[];recover('深度資料異常');return;
    }
    if(book){
      if(t.u<=book.seq!)return;
      if(t.pu!==book.seq){gaps++;queue=[t];recover('增量缺序');return}
      if(t.T<lastTs){queue=[t];recover('時間倒退');return}
      if(now-t.T>=1500||t.T-lastTs>=1500){
        // The book can catch up if pu is intact. The live observations cannot:
        // clear them immediately and resume in a new session with a fresh quote.
        const held=book;discard();seed=held;lastReason='深度延遲';
        queue=[t];bridge();return;
      }
      const fresh:FreshPrices={B:new Set(),A:new Set(),ms:t.T},changes:PriceChange[]=[];
      try{
        for(const [side,rows] of [['B',t.b],['A',t.a]] as const){
          for(const [px,q] of rows){
            const p=+px,old=book.raw[side].get(p)||0;
            if(+q>0&&!old)fresh[side].add(p);
            const diff=Math.round(+q*1e8)-old;
            if(diff&&p>=book.low&&p<=book.high)changes.push({p,diff,dir:side==='B'?1:-1});
          }
        }
        book.diff(t,t.E);
      }catch{recover('深度越界、交叉或格式異常');return}
      try{check(book)}catch{recover('單側不足 100 檔');return}
      lastTs=t.T;publish(book,t,false,fresh,changes);
      extend(book,t,now);return;
    }
    if(queue.length>=256)queue.shift();
    queue.push(t);
    if(seed)bridge();else if(!request&&timer===undefined)void fetchSeed();
  }
  return {receive,transport};
}
const futuresDesk=(()=>{
  const five=300000,sym='BTCUSDT',up='#39d7ac',down='#ff5478',blue='#59cafa';
  type DerivTab='oi'|'delta'|'fund'|'past';
  let desk:PerpetualDesk|null|undefined,active:AbortController|null|undefined,tab:DerivTab='oi',hover:number|null|undefined,probe:Point|null|undefined;
  const btcFormat=new Intl.NumberFormat('en-US',{maximumFractionDigits:3});
  const fmtBTC=(n:Nullable<number>)=>Number.isFinite(n)?btcFormat.format(n!):'—';
  const rate=(n:Nullable<number>)=>Number.isFinite(n)?(n!>0?'+':'')+(n!*100).toFixed(6)+'%':'—';
  const usd=(n:number)=>'$'+Math.round(n).toLocaleString('en-US');
  const side=(n:number)=>n<0?down:up;
  const put=(id:keyof DeskElements,t:string,color='')=>{const el=$(id);if(el.textContent!==t)el.textContent=t;el.style.color=color};
  const grip=$('paneGrip'),paneButton=$('paneToggle'),panel=$('fpPanel');
  let closed=false,preferred:number|null=null,solo:number|null=null,resizeDrag:{id:number;y:number;height:number}|null=null,paneFrame=0;
  try{
    const saved=JSON.parse(localStorage.getItem('cme-monitor.panes')||'{}');
    closed=saved.closed===true;
    if(Number.isFinite(saved.solo))solo=saved.solo;
    if(Number.isFinite(saved.height))preferred=saved.height;
  }catch{}
  function savePanes(){
    try{localStorage.setItem('cme-monitor.panes',JSON.stringify({closed,height:preferred,solo}))}catch{}
  }
  function paneBounds(){
    const available=Math.floor(innerHeight-$('plotRow').getBoundingClientRect().top-scrollY-9);
    const total=innerWidth>1000?available:Math.max(330,Math.min(900,available));
    const cvd=!cvdCanvas.hidden;
    const min=cvd?83:45,max=Math.max(min,Math.min(300,total-236,Math.floor(total*.46)));
    const initial=Math.min(130,Math.max(89,Math.round(total*.17)));
    const height=Math.min(max,Math.max(min,preferred??initial));
    const oi=cvd?Math.round(height*.54):Math.min(max,Math.max(min,solo??Math.round(initial*.54)));
    return {total,min,max,oi,cvd:cvd?height-oi:0};
  }
  function fit(){
    if(!desk)return;
    const plot=$('plotRow'),v=paneBounds(),used=v.cvd+v.oi;
    const prop=(el:HTMLElement,key:string,val:number)=>{if(el.style.getPropertyValue(key)!==val+'px')el.style.setProperty(key,val+'px')};
    prop(panel,'--cvd-h',v.cvd);prop(panel,'--oi-h',v.oi);
    prop(plot,'--plot',Math.max(236,v.total-(closed?0:used)));
    for(const [k,n] of [['min',v.min],['max',v.max],['now',used]] as const)grip.setAttribute('aria-value'+k,String(n));
  }
  function showPanes(hide:boolean){
    closed=hide;
    document.body.classList.toggle('panesClosed',hide);
    paneButton.textContent=hide?'展開副圖':'收合副圖';
    paneButton.setAttribute('aria-expanded',String(!hide));
    $('toggleCvd').setAttribute('aria-pressed',String(!hide&&!cvdCanvas.hidden));
    fit();
    if(stocked&&fp.g)paintFootprint();
  }
  paneButton.onclick=()=>{showPanes(!closed);savePanes()};
  $('toggleCvd').addEventListener('click',e=>{
    if(desk&&closed){
      e.stopImmediatePropagation();cvdCanvas.hidden=false;panel.classList.remove('noCvd');
      showPanes(false);savePanes();
    }
  },true);
  function resizePanes(target:number|null){
    const {min,max}=paneBounds();
    const size=target==null?null:Math.round(Math.max(min,Math.min(max,target)));
    if(cvdCanvas.hidden)solo=size;else preferred=size;
    if(!paneFrame)paneFrame=requestAnimationFrame(()=>{
      paneFrame=0;if(!desk)return;
      fit();paintFootprint();
    });
  }
  grip.onpointerdown=e=>{
    if(e.button||resizeDrag)return;
    grip.setPointerCapture(e.pointerId);
    resizeDrag={id:e.pointerId,y:e.clientY,height:+grip.getAttribute('aria-valuenow')!};
  };
  grip.onpointermove=e=>{
    if(resizeDrag?.id===e.pointerId)resizePanes(resizeDrag.height+resizeDrag.y-e.clientY);
  };
  grip.onlostpointercapture=()=>{resizeDrag=null;savePanes()};
  grip.ondblclick=()=>{resizePanes(null);savePanes()};
  grip.onkeydown=e=>{
    if(!['Home','ArrowUp','ArrowDown'].includes(e.key))return;
    e.preventDefault();resizePanes(e.key==='Home'?null:+grip.getAttribute('aria-valuenow')!+(e.key==='ArrowUp'?10:-10));savePanes();
  };
  let frame:number|undefined;
  function scheduleFit(){
    if(!desk||resizeDrag||frame)return;
    frame=requestAnimationFrame(()=>{
      frame=0;if(!desk||!stocked)return;
      fit();paintFootprint();heat();
    });
  }
  const observer=new ResizeObserver(scheduleFit);
  window.addEventListener('resize',scheduleFit);
  function close(){
    currentFrame=undefined;mbpPanel.close();viewCache=undefined;imageBands=undefined;inlineDOM.close();depthHistory.close();terminalUI.close();plotNavigation.reset();pastDepth.close();recognition.close();observer.disconnect();
    if(desk){
      $('coreControls').insertBefore($('priceGroup').parentNode!,$('toggleVp'));
      $('coreControls').insertBefore($('fpStyle'),$('zoomPair'));
      for(const key of ['role','tabindex','title'] as const)$('chartType').removeAttribute(key);
      $('plotRow').style.removeProperty('--plot');
    }
    pause();desk=hover=probe=null;
    document.body.classList.remove('perpDesk','splitDesk','panesClosed');
    $('toggleCvd').setAttribute('aria-pressed',String(!cvdCanvas.hidden));
    for(const id of ['derivBar','liquidity','derivChart','derivDetail','liqLog'] as const)$(id).hidden=true;
  }
  function open(book:MonthBook){
    desk={book,wallFlow:new WallFlow(),oi:new Map(),rates:[],liq:[],frames:[],trades:[],sum:0,seen:new Set(),split:false};
    document.body.classList.add('perpDesk');
    for(const id of ['derivBar','liquidity','derivChart'] as const)$(id).hidden=false;
    pastDepth.open(desk);recognition.open(desk);$('liquidity').hidden=true;
    $('mapToggle').setAttribute('aria-pressed','false');
    $('liquidTab').setAttribute('aria-expanded','false');
    $('corePrefs').prepend($('priceGroup').parentNode!,$('fpStyle'));
    $('chartType').setAttribute('role','button');$('chartType').tabIndex=0;
    $('chartType').title='切換 K 線與 Footprint';
    for(const id of ['layout','terminalBar','offline','coreBar','fpInfo','plotRow','monthNav','derivBar','cvdCanvas','derivDetail','liqLog','liquidity','scanTools','levelEntry','pastControls'] as const)observer.observe($(id));
    mbpPanel.open(book);terminalUI.open();inlineDOM.open();void depthHistory.open(desk);showPanes(closed);select('oi');resume();
  }
  function pause(){
    if(!desk)return;
    $('depthHealth').hidden=true;pastDepth.stop();active?.abort();active=null;smartDOM.clear();smartDOM.resetTape();desk.depth=null;desk.listening=false;recognition.stopped();
    put('mapState','已停止');ticker();
  }
  function resume(){
    if(!desk||active)return;
    const d=desk,ctrl=active=new AbortController(),sig=ctrl.signal;
    const valid=()=>!sig.aborted;
    const later=(f:()=>void,n:number)=>{const id=setTimeout(()=>{sig.removeEventListener('abort',cancel);if(valid())f()},n);
      function cancel(){clearTimeout(id)}sig.addEventListener('abort',cancel,{once:true})};
    function repeat(fn:()=>unknown,ms:number){
      const run=async()=>{try{await fn()}catch{}if(valid())later(run,ms)};
      run();
    }
    // T is the payload the stream documents. Each receiver checks the fields it relies on.
    function socket<T>(path:string,receive:(data:T)=>void,status:(open:boolean)=>void,check=0){
      let attempt=0;
      function connect(){
        let ws:WebSocket|undefined,last=Date.now(),closed=false,timer:Timer|undefined;
        function end(){
          if(closed)return;
          closed=true;clearInterval(timer);sig.removeEventListener('abort',end);
          if(ws){ws.onclose=ws.onmessage=ws.onerror=ws.onopen=null;ws.close()}
          status(false);
          if(valid())later(connect,Math.min(30000,1500*2**Math.min(5,attempt++)));
        }
        try{
          ws=new WebSocket('wss://fstream.binance.com/'+path);
          sig.addEventListener('abort',end,{once:true});
          ws.onerror=ws.onclose=end;
          ws.onopen=()=>status(true);
          ws.onmessage=e=>{
            try{const a:T=JSON.parse(e.data);last=Date.now();receive(a);attempt=0}
            catch{end()}
          };
          if(check)timer=setInterval(()=>{if(Date.now()-last>check)end()},2000);
        }catch{end()}
      }
      connect();
    }
    async function loadOI(end:number,limit:number){
      const res=await fetch('https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&limit='+limit+(end?'&endTime='+end:''),{
        credentials:'omit',cache:'no-store',signal:AbortSignal.any([sig,AbortSignal.timeout(14000)])});
      if(!res.ok)throw Error('OI '+res.status);
      const data:OpenInterestPoint[]=await res.json();sig.throwIfAborted();
      for(const t of data){
        if(t.symbol!==sym||!Number.isSafeInteger(t.timestamp)||!Number.isFinite(+t.sumOpenInterest)||+t.sumOpenInterest<=0)throw Error('OI');
        d.oi.set(t.timestamp,+t.sumOpenInterest);
        d.latest=Math.max(d.latest||0,t.timestamp);
      }
      for(const t of d.oi.keys())if(t<d.latest!-31*DAY)d.oi.delete(t);
      ticker();jointFlow.refresh();if(fp.g)chart(fp.g);
      return data[0]?.timestamp as number|undefined;
    }
    let oldest:number|undefined,backfilled=false;
    async function backfill(){
      try{
        const first=await loadOI(oldest?oldest-1:0,500);
        if(!first||first<=d.book.start||first<=Date.now()-30*DAY||oldest&&first>=oldest){backfilled=true;return}
        oldest=first;later(backfill,650);
      }catch{if(valid()&&!backfilled)later(backfill,90000)}
    }
    pastDepth.start();backfill();recognition.minutes(d,sig);
    later(()=>repeat(()=>loadOI(0,12),60000),60000);
    repeat(async()=>{
      const a=await recentApi<{symbol:string;openInterest:string;time:number}>('openInterest?symbol=BTCUSDT',sig);
      if(valid()&&a.symbol===sym&&+a.openInterest>0&&Number.isSafeInteger(a.time)){
        d.current={time:a.time,v:+a.openInterest};ticker();
      }
    },15000);
    repeat(async()=>{
      const arr=await recentApi<{symbol:string;fundingTime:number;fundingRate:string}[]>('fundingRate?symbol=BTCUSDT&limit=120',sig);
      sig.throwIfAborted();
      d.rates=arr.filter(a=>a.symbol===sym&&Number.isSafeInteger(a.fundingTime)&&Number.isFinite(+a.fundingRate))
        .map(a=>({time:a.fundingTime,v:+a.fundingRate})).sort((a,b)=>a.time-b.time);
      if(fp.g)chart(fp.g);
    },60000);
    socket<MarkPrice>('market/ws/btcusdt@markPrice@1s',a=>{
      if(a.s===sym&&a.e==='markPriceUpdate'&&a.r!==''&&Number.isFinite(+a.r)&&a.T>0){
        d.funding={v:+a.r,time:a.E,next:a.T};ticker();
      }
    },()=>{},10000);
    socket<ForceOrder>('market/ws/btcusdt@forceOrder',a=>{
      const item=liquidationPrint(a);
      if(!item)return;
      const key=[item.ms,item.short,item.price,item.size].join('/');
      if(d.seen.has(key))return;
      d.seen.add(key);d.liq.push(item);d.sum+=item.usd;
      if(d.liq.length>5000){d.liq.shift();d.seen.delete(d.seen.values().next().value!)}
      ticker();log();if(stocked)paintFootprint();
    },on=>{d.listening=on;if(on)d.since??=Date.now();if(valid())ticker()});
    const sync=futuresDepthSync(
      signal=>recentApi<DepthSnapshot>('depth?symbol=BTCUSDT&limit=1000',signal),
      (book,t,first,fresh,changes)=>{
        if(first){d.session=(d.session||0)+1;d.depth=book}
        d.wallFlow.depth(d.session!,t,changes);
        smartDOM.capture(d,book,t.E,fresh);
        const last=d.frames.at(-1);
        const full=first||!last||last.session!==d.session||t.E-last.ms>=450;
        if(full||depthHistory.memoryOnly)sample(d,book,t.E,full);
      },
      ()=>{d.depth=null;currentFrame=undefined;mbpPanel.breakDepth();smartDOM.clear()},
      message=>{if(valid())put('depthHealth',message)}
    );
    $('depthHealth').hidden=false;
    socket<DepthUpdate>('public/ws/btcusdt@depth@100ms',sync.receive,sync.transport,8000);
    repeat(()=>{terminalUI.status(d.book);ticker();heat();recognition.update(d);smartDOM.tick()},500);
  }
  let currentFrame:DepthSample|undefined;
  function sample(d:PerpetualDesk,b:PerpetualBook,ms:number,full:boolean){
    const mid=(b.bbo.A+b.bbo.B)/2,lo=Math.floor(mid)-125,levels=new Float32Array(251),bid=new Float64Array(251),ask=new Float64Array(251);
    for(let i=0;i<levels.length;i++){
      const p=i+lo;
      if(p<b.low||p+1>b.high){levels[i]=NaN;continue}
      bid[i]=(b.levels.get('B'+p)?.size||0)/1e8;
      ask[i]=(b.levels.get('A'+p)?.size||0)/1e8;
      levels[i]=bid[i]+ask[i];
    }
    const frame={ms,mid,lo,levels,bid,ask,bestBid:b.bbo.B,bestAsk:b.bbo.A,session:d.session!,seq:b.seq!};
    currentFrame=frame;depthHistory.record(d,frame);
    if(!full)return;
    d.frames.push(frame);
    while(d.frames.length>1400||d.frames[0]?.ms<ms-600000)d.frames.shift();
  }
  function print(book:MonthBook,t:Tick,nq:string|undefined){
    if(!active||desk?.book!==book)return;
    const a=desk.trades;
    if(a.at(-1)?.id!>=t.id)return;
    desk.wallFlow.trade(t,nq,book.tradeEpoch);
    a.push(t);smartDOM.trade(desk,t);
    if(a.length>50000||a[0].ms<t.ms-610000){
      let i=Math.max(0,a.length-48000);while(a[i]?.ms<t.ms-600000)i++;a.splice(0,i);
    }
  }
  function ticker(){
    const d=desk;if(!d)return;
    const now=Date.now(),v=d.current,o=d.latest,delta=d.oi.get(o!)!-d.oi.get(o!-five)!,f=d.funding;
    put('oiNow',v?fmtBTC(v.v):'—',blue);
    put('oiAt',v?'BTC · '+stamp(v.time)+(!active?' 暫停':now-v.time>45000?' 過期':''):'等待 OI');
    put('oiChange',Number.isFinite(delta)?(delta>0?'+':'')+fmtBTC(delta):'—',side(delta));
    put('oiPeriod',o?'BTC · '+stamp(o).slice(0,5)+(now-o>660000?' 過期':''):'等待快照');
    put('fundNow',rate(f?.v),'#f3c377');
    put('fundDue',f?(active&&now-f.time<10000?'結算 '+stamp(Math.max(0,f.next-now)):'已暫停'):'等待費率');
    put('liqSum',d.sum?usd(d.sum):d.listening?'等待事件':'—');
    put('liqAt',!active?'已停止':d.listening?'自 '+stamp(d.since!)+' UTC':'連線中');
    for(const [id,meta,label] of [['oiTab','oiAt','未平倉量'],['deltaTab','oiPeriod','5 分鐘未平倉量變化'],['fundTab','fundDue','資金費率'],['liquidTab','liqAt','本頁強平快照']] as const){
      const button=$(id),info=$(meta).textContent;
      button.title=label+' · '+info;
      button.classList.toggle('stale',/暫停|過期|已停止/.test(info));
    }
    if(tab==='fund')put('derivDetail','本期費率 '+rate(f?.v)+'　下次結算 '+(f?fullUtc(f.next)+' UTC':'—')+'　上次結算 '+rate(d.rates.at(-1)?.v));
    if(!active)return;
    const last=d.frames.at(-1);
    const synced=d.depth&&last&&last.session===d.session&&currentFeed(last.ms,now);
    put('mapState',synced?'● 即時 · '+stamp(last.ms):'同步深度中',synced?up:'#f4c373');
  }
  function log(){
    if(!desk||$('liqLog').hidden)return;
    $('liqLog').textContent='BTCUSDT · 本頁收到的強平快照，最多每秒一筆。金額按已成交量和均價計算，斷線無回補。';
    for(const t of desk.liq.slice(-50).reverse()){
      const el=document.createElement('div');el.style.color=t.short?up:down;
      for(const s of [fullUtc(t.ms),t.short?'空單強平':'多單強平',t.price.toFixed(1),t.size+' BTC',usd(t.usd)]){
        const cell=document.createElement('span');cell.textContent=s;el.append(cell)
      }
      $('liqLog').append(el);
    }
  }
  function select(k:DerivTab){
    hover=null;layers.hover=null;tab=k;
    $('pastControls').hidden=k!=='past';
    if(k==='past')pastDepth.start();else pastDepth.stop();
    for(const t of ['oi','delta','fund','past'] as const)$(`${t}Tab` as const).setAttribute('aria-pressed',String(t===k));
    $('derivDetail').hidden=k!=='fund';
    if(desk){ticker();if(fp.g&&stocked)chart(fp.g)}
  }
  function diamond(c:Ctx,x:number,y:number,t:Liquidation){
    c.save();c.translate(x,y);c.rotate(Math.PI/4);c.fillStyle=t.short?up:down;
    c.fillRect(-5,-5,10,10);c.strokeStyle='#ffeab3';c.strokeRect(-5,-5,10,10);c.restore();
  }
  function mark(c:Ctx,g:PlotView){
    if(!desk||!desk.split&&!recognition.enabled('liqs'))return;
    for(const t of desk.liq){
      if(t.ms<g.bounds[0]||t.ms>desk.book.time||t.ms>=g.bounds[1])continue;
      diamond(c,g.x(Math.floor(t.ms/g.span)+.5),g.y(t.price),t);
    }
  }
  function line(c:Ctx,x:number,y:number,X:number,Y:number,color:string,dashed=false){
    c.strokeStyle=color;c.beginPath();if(dashed)c.setLineDash([3,4]);
    c.moveTo(x,y);c.lineTo(X,Y);c.stroke();if(dashed)c.setLineDash([]);
  }
  function chart(g:PlotView,hit?:Cell|null){
    const d=desk;if(!d||!g||closed)return;
    const {c,w,h,label}=layerCanvas($('derivChart'));
    if(!w||!h)return;
    if(tab==='past')return pastDepth.chart(g,{c,w,h,label},hover==null?hit?.m??layers.hover?.m??g.to:Math.floor(g.left+hover/g.width));
    const funding=tab==='fund',bars=tab==='delta',rows:{m:number;x:number;v:number;delta:number;t:number}[]=[];
    if(funding){
      const samples=d.rates.filter(t=>t.time<=d.book.time&&t.time>d.book.time-30*DAY);
      const col=g.edge/Math.max(1,samples.length),amp=Math.max(.00000001,...samples.map(t=>Math.abs(t.v)));
      const selected=hover==null?samples.length-1:Math.min(samples.length-1,Math.max(0,Math.floor(hover/col)));
      const v=samples[selected];
      label('結算費率 · 30 日',9,13,'#f5cc7d');
      label(v?fullUtc(v.time).slice(5,16)+' UTC  '+rate(v.v):'無結算資料',125,13,'#d3e4fc','left',11,Math.max(1,g.edge-130));
      const zero=(h+19)/2;
      line(c,0,zero,g.edge,zero,'#3a4a61');
      samples.forEach((t,i)=>{
        c.fillStyle=i===selected?'#ffcf77':side(t.v);c.fillRect(i*col,zero,Math.max(1,col*.75),-t.v/amp*(h-23)/2);
      });
      label(rate(amp),g.edge+5,h*.32);label(rate(-amp),g.edge+5,h*.75);
      return;
    }
    const current=hover==null?hit?.m??layers.hover?.m??g.to:Math.floor(g.left+hover/g.width);
    for(let m=g.from;m<=g.to;m++){
      const start=m*g.span,end=Math.min(d.book.time,start+g.span);
      const t=Math.floor(end/five)*five;
      const v=d.oi.get(t)!;
      const first=g.span>=five?start:t-five;
      const delta=t>first?v-d.oi.get(first)!:NaN;
      if(Number.isFinite(v)&&t>start)rows.push({m,x:g.x(m+.5),v,delta,t});
    }
    const title=bars?'ΔOI · BTC':'OI  /  ΔOI · BTC';
    const row=rows.find(a=>a.m===current)??(current===g.to?rows.at(-1):null);
    const small=h<85;
    if(!small)label(title,9,13,blue);
    if(!rows.length){
      label('OI · 區間內尚無 5m 快照',w/2,h/2,'#9bb0c7','center');return;
    }
    if(row){
      const delta=Number.isFinite(row.delta)?'  Δ '+(row.delta>0?'+':'')+fmtBTC(row.delta):'';
      if(!small)label(stamp(row.t).slice(0,5)+'  '+fmtBTC(row.v)+delta,124,13,'#d3e4fc','left',11,w-130);
    }
    const values=rows.map(a=>a.v),lo=Math.min(...values),hi=Math.max(...values);
    const max=Math.max(.000001,...rows.map(a=>Math.abs(a.delta)||0));
    const top=small?4:24,amp=bars?(h-top-5)/2:Math.max(7,Math.min(15,h*.19));
    const zero=bars?top+amp:h-amp-3,range=Math.max(1,zero-amp-top-5);
    const y=(v:number)=>top+(hi===lo?.5:(hi-v)/(hi-lo))*range;
    c.save();c.beginPath();c.rect(0,top-3,g.edge,h-top+3);c.clip();
    line(c,0,zero,g.edge,zero,'#3a4a61');
    let prev:typeof rows[number]|undefined;
    for(const a of rows){
      if(a.m===current){c.fillStyle='#afcfff0e';c.fillRect(g.x(a.m),top-3,g.width,h-top+3)}
      if(Number.isFinite(a.delta)){
        c.fillStyle=side(a.delta);c.fillRect(a.x-g.width*.3,zero,g.width*.6,-amp*a.delta/max);
      }
      if(!bars){
        const yy=y(a.v),color=blue;
        if(prev&&(a.m===prev.m+1||g.span<five&&a.t-prev.t===five)){
          line(c,prev.x,y(prev.v),a.x,yy,color);
        }
        c.fillStyle=color;c.fillRect(a.x-1.8,yy-1.8,3.6,3.6);
      }
      prev=a;
    }
    const cross=plotCursorX(g,hit!);
    if(cross!=null)line(c,cross,top-3,cross,h,'#cbe0fe88');
    c.restore();
    if(small){
      const mid=(g.edge+w)/2,room=w-g.edge-6;
      const delta=row?.delta;
      label(bars?'ΔOI · BTC':'OI · BTC',mid,h*.21,blue,'center',10,room);
      const val=bars?delta:row?.v;
      label(fmtBTC(val),mid,h*.51,bars&&Number.isFinite(delta)?side(delta!):'#e1edfc','center',12,room);
      label(bars?(row?stamp(row.t).slice(0,5)+' UTC':'—'):'Δ '+(delta!>0?'+':'')+fmtBTC(delta),mid,h*.82,bars||!Number.isFinite(delta)?'#9cb4d4':side(delta!),'center',10,room);
      return;
    }
    label(bars?'+'+fmtBTC(max):fmtBTC(hi),g.edge+6,31);
    label(bars?'−'+fmtBTC(max):fmtBTC(lo),g.edge+6,bars?h-13:Math.max(49,h-46));
  }
  // Cache the raster between pointer moves. Only columns fitting the viewport
  // enter the Gaussian filter. The crosshair always reads the source samples.
  const raster=document.createElement('canvas');
  let imageBands:Uint8Array|undefined,imagePalette:string|undefined;
  let viewCache:{all:HeatSample[];start:number;end:number;limit:number;rows:HeatSample[];until:number[]}|undefined;
  function mapColumns(all:HeatSample[],start:number,end:number,limit:number){
    if(viewCache&&viewCache.all===all&&viewCache.start===start&&viewCache.end===end&&viewCache.limit===limit)return viewCache;
    const rows:HeatSample[]=[],until:number[]=[];
    let lastBin=-1,pooled=false;
    for(const f of all){
      if(f.ms<start||f.ms>end)continue;
      const bin=Math.min(limit-1,Math.floor((f.ms-start)*limit/(end-start)));
      if(bin===lastBin){
        // Pool by absolute price, never by a moving array offset.
        const j=rows.length-1,old=rows[j];
        const lo=Math.min(old.lo,f.lo),hi=Math.max(old.lo+old.levels.length,f.lo+f.levels.length);
        if(hi-lo<=512){
          // Copy only once per pixel unless the covered price interval grows.
          if(!pooled||lo!==old.lo||hi-lo!==old.levels.length){
            const values=new Float32Array(hi-lo).fill(NaN);
            values.set(old.levels,old.lo-lo);
            rows[j]={ms:old.ms,mid:old.mid,lo,levels:values};pooled=true;
          }
          const values=rows[j].levels;
          for(let k=0;k<f.levels.length;k++){
            const q=f.levels[k],i=f.lo-lo+k;
            if(q>=0&&!(values[i]>=q))values[i]=q;
          }
        }else{rows[j]=f;pooled=false}
        if(rows[j]!==f)rows[j]={...rows[j],interval:f.interval,until:f.until===undefined?undefined:rows[j].ms+f.until-f.ms};
        until[j]=f.ms;
      }else{rows.push(f);until.push(f.ms);lastBin=bin;pooled=false}
    }
    return viewCache={all,start,end,limit,rows,until};
  }
  function heat(){
    const d=desk;if(!d||!d.split)return;
    const {c,w,h,label}=layerCanvas($('liqMap'));
    if(!w||!h)return;
    const all=depthHistory.archive??depthHistory.frames(d),last=all.at(-1);
    if(!last){label(depthHistory.archive?'此時段無深度快照':'等待永續合約深度快照',w/2,h/2,'#9dbadb','center');put('mapRead','1 USDT / 格　·　掛量與成交以 BTC 顯示');return}
    const range=+$('mapRange').value,span=+$('mapSpan').value;
    $('heatIn').disabled=range===1;$('heatOut').disabled=range===100;
    const end=last.ms,start=Math.max(end-span,Math.min(all[0].ms,end-5000));
    const top=Math.round(last.mid)+range,n=range*2,edge=w-69,stop=edge-Math.min(62,w*.1),bottom=h-66;
    if(stop<1||bottom<1)return;
    const x=(ms:number)=>(ms-start)/(end-start)*stop,y=(p:number)=>(top-p)*bottom/n;
    const {rows:frames,until}=mapColumns(all,start,end,Math.min(850,Math.ceil(stop)));
    const count=frames.length;
    const col=(f:HeatSample,j:number)=>f.levels[top-j-1-f.lo];
    const {bands,height,peak}=depthFilter.frames('map',frames,top-n,top,bottom/n);
    if(imageBands!==bands||imagePalette!==depthInk.gradient){
      raster.width=count;raster.height=height;
      const ctx=raster.getContext('2d')!,pixels=ctx.createImageData(count,height),data=pixels.data;
      for(let i=0;i<count;i++)for(let j=0;j<height;j++){
        const rgb=depthInk.rgb[bands[i*height+height-1-j]],idx=4*(j*count+i);
        data[idx]=rgb[0];data[idx+1]=rgb[1];data[idx+2]=rgb[2];data[idx+3]=255;
      }
      ctx.putImageData(pixels,0,0);imageBands=bands;imagePalette=depthInk.gradient;
    }
    c.fillStyle='#0a101a';c.fillRect(0,0,edge,bottom);
    c.save();c.beginPath();c.rect(0,0,stop,bottom);c.clip();
    for(let i=0;i<count;i++){
      const a=x(frames[i].ms),b=x(Math.min(frames[i+1]?.ms??end,until[i]+sampleLife(frames[i])));
      c.drawImage(raster,i,0,1,height,Math.floor(a),0,Math.max(1,Math.ceil(b)-Math.floor(a)),bottom);
    }
    // Keep both paths at the actual exchange quotes. Alternating dashes
    // reveal both colours when a one-tick spread falls below one pixel.
    for(const side of ['bestAsk','bestBid'] as const){
      c.beginPath();c.strokeStyle=side==='bestBid'?'#58f6c8':'#ff7592';c.lineWidth=1.3;
      if(range>10){c.setLineDash([4,4]);c.lineDashOffset=side==='bestBid'?4:0}
      let prev:HeatSample|undefined;
      for(const f of all){
        if(f.ms<start||f.ms>end||f[side]==null)continue;
        if(!prev||f.ms-prev.ms>sampleLife(prev))c.moveTo(x(f.ms),y(f[side]!));
        else c.lineTo(x(f.ms),y(f[side]!));
        prev=f;
      }
      c.stroke();
    }
    c.setLineDash([]);c.lineDashOffset=0;
    const min=+$('mapMin').value,vol=new Map<number,[buy:number,sell:number]>(),bubbles=new Map<string,{size:number;t:Tick}>();
    for(const t of d.trades){
      if(t.ms<start||t.ms>end)continue;
      const i=Math.floor(x(t.ms)/6),size=t.qty/1e8;
      const v:[number,number]=vol.get(i)||[0,0];v[t.side==='B'?0:1]+=size;vol.set(i,v);
      if(size<min)continue;
      const k=i+'/'+t.price+'/'+t.side,o=bubbles.get(k)||{size:0,t};o.size+=size;bubbles.set(k,o);
    }
    for(const {size,t} of bubbles.values()){
      c.beginPath();c.arc(x(t.ms),y(t.exact),Math.min(16,1.3+Math.sqrt(size)*3),0,Math.PI*2);
      c.fillStyle=(t.side==='B'?depthInk.buy:depthInk.sell)+'ed';c.fill();
      c.strokeStyle=depthInk.outline;c.lineWidth=1;c.stroke();
    }
    for(const t of d.liq)if(t.ms>=start&&t.ms<=end)diamond(c,x(t.ms),y(t.price),t);
    c.restore();
    const vmax=Math.max(.001,...Array.from(vol.values(),v=>v[0]+v[1]));
    for(const [i,v] of vol){
      const base=h-20;
      c.fillStyle=depthInk.buy;c.fillRect(i*6,base,5,-41*v[0]/vmax);
      c.fillStyle=depthInk.sell;c.fillRect(i*6,base-41*v[0]/vmax,5,-41*v[1]/vmax);
    }
    for(let j=0;j<n;j++){
      const q=col(last,j);if(!q)continue;
      const p=top-j-1,len=(edge-stop)*Math.sqrt(q/peak);
      const idx=p-last.lo;
      const live=currentFrame?.levels===last.levels?currentFrame:undefined;
      // A single dollar bin can contain both sides. Historical totals do not
      // carry a side split, so show an ambiguous bin in a neutral shade.
      if(live?.bid?.[idx]&&live.ask[idx]){
        const split=len*live.bid[idx]/q;
        c.fillStyle=depthInk.buy+'ad';c.fillRect(edge-split,y(p+1),split,Math.max(1,bottom/n-.5));
        c.fillStyle=depthInk.sell+'ad';c.fillRect(edge-len,y(p+1),len-split,Math.max(1,bottom/n-.5));
      }else{
        const color=live?.ask?.[idx]||p>(last.bestBid??last.mid)?depthInk.sell:
          live?.bid?.[idx]||p+1<=(last.bestAsk??last.mid)?depthInk.buy:'#96a9cb';
        c.fillStyle=color+'ad';c.fillRect(edge-len,y(p+1),len,Math.max(1,bottom/n-.5));
      }
    }
    const stride=range<=1?.2:range<=2?.5:range<=5?1:range<=10?2:range===20?5:range===50?10:20;
    const quotes=last.bestBid!=null&&last.bestAsk!=null;
    const askY=y(last.bestAsk??last.mid),bidY=y(last.bestBid??last.mid);
    const badgeA=Math.max(10,Math.min(bottom-30,askY,(askY+bidY)/2-10));
    const badgeB=Math.min(bottom-10,Math.max(badgeA+20,bidY));
    for(let p=Math.ceil((top-n)/stride)*stride;p<top;p+=stride){
      line(c,0,y(p),edge,y(p),'#8ebaca25',true);
      // Reserve the live price badge and keep the outer ticks inside the map.
      const py=y(p);
      if(py>=7&&py<=bottom-7&&(quotes?Math.min(Math.abs(py-badgeA),Math.abs(py-badgeB)):Math.abs(py-y(last.mid)))>=17)label(p.toFixed(1),w-5,py,'#adc0d5','right');
    }
    const steps=Math.max(2,Math.floor(stop/98));
    for(let i=0;i<=steps;i++){
      const px=stop*i/steps;
      line(c,px,0,px,h-20,'#8ebaca40',true);
      label(stamp(start+(end-start)*i/steps),Math.max(28,px),h-10,'#8fa7bd','center',10);
    }
    if(quotes){
      for(const [side,price,py,center,color] of [['A',last.bestAsk!,askY,badgeA,'#ff829c'],['B',last.bestBid!,bidY,badgeB,'#56e2bd']] as const){
        line(c,stop,py,edge,center,color);
        c.fillStyle=color;c.fillRect(edge,center-9,w-edge,18);
        label(side+' '+price.toFixed(1),w-4,center,'#071822','right',11,w-edge-7);
      }
    }else label(last.mid.toFixed(2),w-4,y(last.mid),'#a2e4fb','right');
    label('Vol BTC',w-4,h-44,'#92a9c1','right');
    label('UTC',w-4,h-10,'#92a9c1','right');
    if(probe&&probe.x<edge&&probe.y<bottom){
      const {x:px,y:py}=probe,t=start+Math.min(1,px/stop)*(end-start);
      const frame=all.findLast(f=>f.ms<=t),p=Math.floor(top-py*n/bottom);
      const size=frame&&t-frame.ms<sampleLife(frame)?frame.levels[p-frame.lo]:null;
      line(c,px,0,px,h-20,'#ffdf74');line(c,0,py,edge,py,'#ffdf74aa',true);
      const near=Array.from(bubbles.values()).find(b=>Math.abs(x(b.t.ms)-px)<6&&Math.abs(y(b.t.exact)-py)<6);
      const text=near?'　'+(near.t.side==='B'?'主買 ':'主賣 ')+fmtBTC(near.size)+' BTC':'';
      put('mapRead',stamp(t)+' UTC　'+p+' USDT　掛量 '+fmtBTC(size)+' BTC'+text);
    }else{
      const fresh=d.depth&&!depthHistory.archive&&currentFeed(last.ms)&&d.frames.at(-1)?.session===d.session;
      const spread=quotes?'買一 '+last.bestBid!.toFixed(1)+'　賣一 '+last.bestAsk!.toFixed(1)+'　價差 '+(last.bestAsk!-last.bestBid!).toFixed(1):'';
      put('mapRead',(fresh?'':'歷史 '+stamp(last.ms)+' UTC　')+spread+'　峰值 '+fmtBTC(peak)+' BTC');
    }
  }
  for(const k of ['oi','delta','fund','past'] as const)$(`${k}Tab` as const).onclick=()=>{if(closed){showPanes(false);savePanes()}select(k)};
  $('liquidTab').onclick=()=>{
    $('liqLog').hidden=!$('liqLog').hidden;$('liquidTab').setAttribute('aria-expanded',String(!$('liqLog').hidden));log();
  };
  $('mapBack').onclick=()=>{if(desk?.split)$('mapToggle').click()};
  $('mapToggle').onclick=()=>{
    if(!desk)return;
    plotNavigation.halt();desk.split=!desk.split;
    document.body.classList.toggle('splitDesk',desk.split);
    recognition.mode(!desk.split);
    $('mapToggle').setAttribute('aria-pressed',String(desk.split));$('liquidity').hidden=!desk.split;
    draw();heat();
  };
  $('chartType').onkeydown=e=>{
    if(desk&&['Enter',' '].includes(e.key)){e.preventDefault();e.stopPropagation();$('chartType').click()}
  };
  $('chartType').onclick=()=>{
    if(!desk||!fp.g)return;
    plotNavigation.halt();fp.width=fp.g.compact?151:desk.split?10:null;fp.centre=fp.step=null;fp.mouse=null;draw();
  };
  const mapCanvas=$('liqMap'),touches=new Map<number,Point>();
  let dragY:number|undefined,pinch=0,pinchTime=false,wheelSum=0,wheelTime=0;
  function zoomMap(direction:number,time=false){
    const select=time?$('mapSpan'):$('mapRange');
    const index=Math.max(0,Math.min(select.options.length-1,select.selectedIndex+direction));
    if(index===select.selectedIndex)return;
    select.selectedIndex=index;select.dispatchEvent(new Event('change'));
  }
  $('heatIn').onclick=()=>zoomMap(-1);
  $('heatOut').onclick=()=>zoomMap(1);
  $('heatReset').onclick=()=>{$('mapRange').value='50';$('mapSpan').value='300000';probe=null;heat()};
  mapCanvas.addEventListener('wheel',e=>{
    if(!desk?.split)return;
    e.preventDefault();
    if(e.timeStamp-wheelTime>200||Math.sign(wheelSum)!==Math.sign(e.deltaY))wheelSum=0;
    wheelTime=e.timeStamp;wheelSum+=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?100:1);
    if(Math.abs(wheelSum)>=38){zoomMap(Math.sign(wheelSum),e.shiftKey||e.offsetY>mapCanvas.clientHeight-32);wheelSum=0}
  },{passive:false});
  mapCanvas.onpointerdown=e=>{
    if(e.button!==0)return;
    mapCanvas.setPointerCapture(e.pointerId);touches.set(e.pointerId,{x:e.clientX,y:e.clientY});
    dragY=e.offsetX>=mapCanvas.clientWidth-69?e.clientY:undefined;
    if(touches.size===2){
      const [a,b]=touches.values();
      pinchTime=Math.abs(a.x-b.x)>Math.abs(a.y-b.y);
      pinch=Math.hypot(a.x-b.x,a.y-b.y);dragY=undefined;probe=null;
    }
  };
  mapCanvas.onpointerup=mapCanvas.onpointercancel=mapCanvas.onlostpointercapture=e=>{
    touches.delete(e.pointerId);dragY=undefined;pinch=0;
  };
  let pendingHeat:Timer|null|undefined;
  mapCanvas.onpointermove=e=>{
    if(touches.has(e.pointerId))touches.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if(touches.size>=2){
      const [a,b]=touches.values(),dist=Math.hypot(a.x-b.x,a.y-b.y);
      if(pinch>0&&(dist>pinch*1.24||dist<pinch*.8)){zoomMap(dist>pinch?-1:1,pinchTime);pinch=dist}
      return;
    }
    if(dragY!=null){
      if(Math.abs(e.clientY-dragY)>34){zoomMap(e.clientY<dragY?-1:1);dragY=e.clientY}
      return;
    }
    probe={x:e.offsetX,y:e.offsetY};
    if(!pendingHeat)pendingHeat=setTimeout(()=>{pendingHeat=null;heat()},50);
  };
  mapCanvas.onpointerleave=()=>{probe=null;heat()};
  for(const id of ['mapRange','mapSpan','mapMin'] as const)$(id).onchange=()=>{
    probe=null;if(!depthHistory.archive)depthHistory.ensure(+$('mapSpan').value);heat();
  };
  const deriv=$('derivChart');
  // Funding uses its own 30-day time scale. Never project those slots onto bars.
  deriv.onpointerdown=e=>{if(tab!=='fund'&&desk)startTimeDrag(deriv,e)};
  deriv.onpointerup=deriv.onpointercancel=e=>{
    if(layers.cvdDrag?.id===e.pointerId)cvdCanvas.onpointerup!(e);
  };
  deriv.onpointermove=e=>{
    if(!fp.g||!desk)return;
    if(tab!=='fund')return moveTimeDrag(deriv,e);
    hover=e.offsetX;layers.hover=null;requestPlot();
  };
  deriv.onpointerleave=()=>{hover=layers.hover=null;if(desk&&fp.g)requestPlot()};
  deriv.onwheel=e=>{
    if(tab==='fund'||!desk)return;
    hover=null;plotWheel(e,layerPointer(deriv,e),'time');
  };
  return {open,close,print,pause,resume,chart,mark,heat,get data(){return desk}};
})();
