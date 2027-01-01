// Confirmed bars only. Fixed-price history describes prior reactions, not forecasts.
function levelReactions(rows:Quarter[],p:number,tolerance:number){
  const out=[];
  let lastEnd=-1;
  for(let i=1;i+3<rows.length;i++){
    const q=rows[i],prior=rows[i-1],end=rows[i+3];
    if(i<=lastEnd||end.ms-prior.ms!==3600000||Math.abs(prior.close-p)<=tolerance||
       q.low>p+tolerance||q.high<p-tolerance)continue;
    const side:Direction=prior.close>p?1:-1;
    const result=Math.abs(end.close-p)<=tolerance?0:Math.sign(end.close-p)*side;
    out.push({ms:q.ms,side,result});lastEnd=i+3;
  }
  return out;
}
function identifyBars(bars:ScanBar[],threshold:number){
  const turns:ScanTurn[]=[],events:ScanEvent[]=[],tr:number[]=[];
  const event=(b:ScanBar,name:string,dir:Direction,price:number,why:string)=>events.push({m:b.m,name,dir,price,why});
  for(let i=0;i<bars.length;i++){
    const b=bars[i],before=bars[i-1]?.close??b.open;
    tr.push(Math.max(b.high,before)-Math.min(b.low,before));
    if(i>=4){
      const win=bars.slice(i-4,i+1),z=bars[i-2];
      if(b.m-win[0].m===4)for(const dir of [1,-1] as const){
        const k=dir===1?'low':'high';
        if(win.every(a=>a===z||dir*(a[k]-z[k])>0))turns.push({m:z.m,price:z[k],dir,known:b.m});
      }
    }
    if(i<8||b.m-bars[i-8].m!==8)continue;
    const prior=bars.slice(i-8,i),avg=prior.reduce((s,a)=>s+a.volume,0)/8;
    for(const dir of [1,-1] as const){
      const k=dir===1?'low':'high',ref=prior.reduce((a,c)=>dir*(c[k]-a[k])<=0?c:a);
      const beyond=dir*(b[k]-ref[k])<0;
      if(beyond&&b.close>Math.min(...prior.map(t=>t.low))&&b.close<Math.max(...prior.map(t=>t.high)))
        event(b,'假突破',dir,ref[k],(dir===1?'跌破前 8 根低點':'突破前 8 根高點')+'，收盤回到區間內');
      if(beyond&&dir*(b.cvd-ref.cvd)>0)
        event(b,'背離',dir,b[k],'價格創 8 根新'+(dir===1?'低':'高')+'，收盤 CVD 未跟隨');
      if(b.volume>=avg&&b.volume>0&&-dir*b.delta/b.volume>=threshold/100&&
         b.high>b.low&&dir*(b.close-(b.high+b.low)/2)>=(b.high-b.low)*.15)
        event(b,'吸收候選',dir,b[k],'量達前 8 根均量，Δ 佔比 '+(100*b.delta/b.volume).toFixed(1)+'%，收在 K 線'+(dir===1?'上':'下')+'半部');
    }
  }
  const n=Math.min(14,tr.length);
  const atr=n?tr.slice(-n).reduce((a,b)=>a+b,0)/n:0;
  const move=bars.length>8?bars.at(-1)!.close-bars.at(-9)!.close:null;
  return {turns,events,atr,trend:move==null?'資料不足':move>atr?'上漲':move< -atr?'下跌':'盤整'};
}
// Use the book as of the cutoff, even if the level was below the wall
// threshold then. Unobserved buckets have a NaN total but zero side arrays.
function wallChange5s(frames:DepthSample[],wall:LiveWall){
  const current=frames.at(-1),side=wall.dir===1?'bid':'ask';
  if(!current||current.ms!==wall.ms)return null;
  for(let j=frames.length-1;j>=0;j--){
    const f=frames[j],i=wall.price-f.lo;
    if(f.session!==current.session||!Number.isFinite(f.levels[i])||!Number.isFinite(f[side][i]))return null;
    if(j+1<frames.length){
      const gap=frames[j+1].ms-f.ms;
      if(gap<=0||gap>1400)return null;
    }
    if(f.ms<=wall.ms-5000)return (Math.round(wall.size*1e8)-Math.round(f[side][i]*1e8))/1e8;
  }
  return null;
}
const recognition=(()=>{
  const red='#ff7c83',green='#54d69d',gold='#ffc37d';
  const wallInk=(dir:Direction)=>dir===1?'#75caff':'#ff93b1';
  const wallName=(dir:Direction)=>dir===1?'買牆':'賣牆';
  const ink=(dir:Direction)=>dir===1?green:red;
  const price=new Intl.NumberFormat('en-US',{minimumFractionDigits:1,maximumFractionDigits:1}).format;
  const amt=(n:number)=>'$'+(n>=1e6?(n/1e6).toFixed(2)+'M':n>=1000?(n/1000).toFixed(1)+'K':Math.round(n));
  const settings={scanBps:3,scanSize:5,scanWall:10,scanDelta:12};
  type PriceSize=[number,number];
  type Zone={ms:number;p:number;volume:number;n:number};
  interface ScanResult {
    key:string;list:ScanLevel[];rows:Quarter[];events:ScanEvent[];turns:ScanTurn[];last:number;atr:number;
    trend:string;zones:Zone[];buckets:Map<number,Zone>;size:number;walls:LiveWall[];end:number
  }
  interface ScanState {
    d:PerpetualDesk;layers:Record<string,boolean>;custom:number[];hits:ScanHit[];mins:Map<number,Omit<Zone,'n'>>;
    config:typeof settings;version:number;selected?:ScanLevel|null;cache?:ScanResult|null;fixed?:boolean;
    lastFrame?:DepthSample|null;bookHTML?:string|null;wallScan?:WallScan;panelData?:ScanResult;
    options:ScanLevel[];optionKey?:string;stats?:string;history?:string;eventKey?:string
  }
  const keys=Object.keys(settings) as (keyof typeof settings)[];
  let state:ScanState|null=null;
  const tools=[
    ['levels','價位','M3 5H16 M3 12H21 M3 19H13 M18 3V7 M15 17V21'],
    ['prefs','門檻','M3 7H21 M3 17H21 M8 4V10 M16 14V20'],
    ['add','自訂','M12 4V20 M4 12H20'],
    ['swing','波段','M2 18L8 7L13 15L19 4L22 11'],
    ['events','事件','M5 21V3H19L15 8L19 13H5'],
    ['trades','大單','M14 10A5 5 0 1 1 4 10A5 5 0 1 1 14 10 M20 17A3 3 0 1 1 14 17A3 3 0 1 1 20 17'],
    ['walls','掛單','M3 4H20V7H3Z M3 11H15V14H3Z M3 18H10V21H3Z'],
    ['liqs','強平','M5 5L19 19 M19 5L5 19'],
    ['zones','密集區','M3 5H21V9H3Z M3 14H21V19H3Z'],
    ['foot','足跡','M4 3H20V21H4Z M12 3V21 M4 9H20 M4 15H20']
  ];
  const rail=$('scanRail');
  for(const [key,name,path] of tools){
    const button=document.createElement('button');button.dataset.layer=key;
    button.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+path+'"/></svg>'+name;
    button.onclick=()=>{
      if(!state)return;
      if(key==='foot'){$('chartType').click();return}
      const show=!enabled(key);state.layers[key]=show;
      button.setAttribute('aria-pressed',String(show));
      if(key==='prefs')$('scanTools').hidden=!show;
      if(key==='add'){$('levelEntry').hidden=!show;if(show)$('customPrice').focus()}
      render();
    };
    rail.append(button);
  }
  function enabled(key:string){return !!state?.layers[key]}
  function on(){return state&&!state.d.split}
  function render(){if(state&&stocked){state.cache=null;paintFootprint()}}
  function setLevel(l:ScanLevel|null,fixed=true){
    if(!state)return;
    if(!l)fixed=false;
    if(fixed&&on()&&!document.body.classList.contains('domOpen')){
      terminalUI.levels();
      if(innerWidth>1000)terminalUI.setSide(false);
    }
    state.selected=l&&fixed&&l.id!=='自訂'?{...l,at:state.cache?.end??state.d.book.time}:l;state.fixed=fixed;
    $('holdLevel').textContent=fixed?'取消固定':'固定';
    $('holdLevel').setAttribute('aria-pressed',String(fixed));
  }
  function mode(show:boolean){
    document.body.classList.toggle('unified',show);
    $('mapToggle').textContent=show?'熱圖':'合併主圖';
    $('mapToggle').title=show?'開啟獨立掛單熱圖與 K 線雙圖':'返回合併主圖';
    for(const id of ['scanPanel','scanRail','scanTrend'] as const)$(id).hidden=!show;
    $('sideButton').hidden=!show;
    $('levelEntry').hidden=!show||!enabled('add');$('scanTools').hidden=!show||!enabled('prefs');
    if(state)state.cache=null;
    fp.width=null;fp.step=fp.centre=null;
  }
  function open(d:PerpetualDesk){
    state={d,options:[],layers:{},custom:[],hits:[],mins:new Map(),config:{...settings},version:0};
    for(const b of rail.children as HTMLCollectionOf<HTMLElement>){
      const k=b.dataset.layer;if(!k)continue;
      b.setAttribute('aria-pressed',String(state.layers[k]=!['prefs','add','foot'].includes(k)));
    }
    for(const k of keys)$(k).value=String(settings[k]);
    $('jointMode').value='all';setLevel(null,false);mode(true);smartDOM.open(d);
    $('nearRows').textContent='等待永續深度…';$('bookSpread').textContent='';
  }
  function close(){
    if(!state)return;
    smartDOM.close();jointFlow.reset();mode(false);state=null;
  }
  function stopped(){if(state){state.bookHTML=null;state.lastFrame=null;orderBook(null);render()}}
  function orderBook(b:PerpetualBook|null){
    const el=$('nearRows');
    if(!b){el.textContent='即時深度未連線';$('bookSpread').textContent='';return}
    const bids=[...b.raw.B].sort((a,z)=>z[0]-a[0]).slice(0,10);
    const asks=[...b.raw.A].sort((a,z)=>a[0]-z[0]).slice(0,10);
    if(!bids.length||!asks.length)return;
    const total=(rows:PriceSize[])=>rows.reduce((v,[p,q])=>v+p*q,0);
    const bid=Math.round(100*total(bids)/(total(bids)+total(asks)));
    $('bookSpread').textContent='10 檔 · 價差 '+(asks[0][0]-bids[0][0]).toFixed(1);
    let html='<div class="bookRatio" style="background:linear-gradient(90deg,#22503f '+bid+'%,#572b36 '+bid+'%)"><b>買 '+bid+'%</b><b>賣 '+(100-bid)+'%</b></div>';
    const peak=Math.max(...bids.concat(asks).map(a=>a[1]));
    for(let i=0;i<Math.min(bids.length,asks.length);i++){
      const [p,q]=bids[i],[a,v]=asks[i];
      html+='<div class="bookPair" data-bid="'+p+'" data-ask="'+a+'"><i>'+amt(p*q/1e8)+'</i><i style="color:'+green+';background:linear-gradient(to left,#194034 '+100*q/peak+'%,transparent 0)">'+price(p)+'</i><i style="color:'+red+';background:linear-gradient(to right,#452a39 '+100*v/peak+'%,transparent 0)">'+price(a)+'</i><i>'+amt(a*v/1e8)+'</i></div>';
    }
    if(state&&html!==state.bookHTML)el.innerHTML=state.bookHTML=html;
  }
  function update(d:PerpetualDesk){
    if(!state||d!==state.d||!on())return;
    const f=d.frames.at(-1);
    if(!d.depth||!f||!currentFeed(f.ms)||f.session!==d.session){
      if(state.lastFrame||state.bookHTML)stopped();
      else orderBook(null);
      return;
    }
    orderBook(d.depth);
    if(state.lastFrame===f)return;
    state.lastFrame=f;
    if(stocked&&d.book.follow)paintFootprint();
  }
  function liveWalls(d:PerpetualDesk,f:DepthSample,threshold:number){
    if(!state)return [];
    const cached=state.wallScan;
    if(cached?.frame===f&&cached.threshold===threshold)return cached.walls;
    const walls:LiveWall[]=[];
    for(const side of ['bid','ask'] as const)for(let i=0;i<f.levels.length;i++){
      const p=f.lo+i,q=f[side][i];
      if(!(q>=threshold))continue;
      let start=f.ms;
      for(let j=d.frames.length-2;j>=0;j--){
        const prev=d.frames[j];
        if(prev.session!==f.session||start-prev.ms>1400||!(prev[side][p-prev.lo]>=threshold))break;
        start=prev.ms;
      }
      if(f.ms-start>=3000)walls.push({price:p,size:q,ms:f.ms,start,dir:side==='bid'?1:-1});
    }
    const top=walls.sort((a,b)=>b.size-a.size).slice(0,5);
    for(const wall of top)wall.change5s=wallChange5s(d.frames,wall);
    d.wallFlow.update(d,cached,top,f,threshold);
    state.wallScan={frame:f,threshold,walls:top};
    return state.wallScan.walls;
  }
  async function minutes(d:PerpetualDesk,signal:AbortSignal){
    // A 1m VWAP is a proxy for the minute's traded location, never an order book.
    const s=state!;if(!s)return;
    let end=Math.floor(Date.now()/60000)*60000-1;
    const fetchPage=async(last:number,limit:number)=>{
      const rows=await recentApi<Kline[]>('klines?symbol=BTCUSDT&interval=1m&limit='+limit+'&endTime='+last,signal);
      if(signal.aborted||s!==state||d!==s.d)return;
      for(const [ms,,,,,qty,finish,quote] of rows){
        const vwap=+quote/+qty;
        if(ms%60000||finish!==ms+59999||finish>last||!(vwap>0&&Number.isFinite(vwap)&&+qty>0))continue;
        s.mins.set(ms,{ms,p:vwap,volume:+quote});
      }
      s.version++;render();
    };
    for(let i=0;i<3&&!signal.aborted;i++){
      try{await fetchPage(end,1000)}catch{}
      end-=60000000;
    }
    if(signal.aborted)return;
    const timer=setInterval(async()=>{
      const last=Math.floor(Date.now()/60000)*60000-1;
      try{await fetchPage(last,5)}catch{}
      for(const ms of s.mins.keys())if(ms<last-3000*60000)s.mins.delete(ms);
    },60000);
    signal.addEventListener('abort',()=>clearInterval(timer),{once:true});
  }
  function collect(g:PlotView):ScanResult{
    const s=state!,d=s.d,book=d.book,ref=book.lastPrice??g.visible.at(-1)?.raw?.close;
    const end=Math.min(book.time,(g.to+1)*g.span-1);
    const f=d.frames.at(-1);
    const latest=book.follow&&g.to===g.now&&d.depth&&f&&f.session===d.session&&currentFeed(f.ms)&&f.ms<g.right*g.span;
    const key=[g.from,g.to,g.span,g.grid,book.time,book.revision,s.version,domFlow.version,$('jointMode').value,d.oi.size,d.latest,pastDepth.data?.version,d.liq.length,latest&&f.ms,layers.dist?.total].join('/');
    if(s.cache?.key===key)return s.cache;
    const rows=[];
    for(const q of book.quarters.values())if(q.ms+QUARTER-1<=end&&q.ms>=end-30*DAY)rows.push(q);
    if(s.fixed&&(s.selected?.at??0)>end)setLevel(null);
    const bars:ScanBar[]=[];
    if(g.span>=QUARTER){
      for(const q of rows){
        const m=Math.floor(q.ms/g.span);
        if((m+1)*g.span-1>end||m<g.from-40||m>g.to||m*g.span<book.start)continue;
        let b=bars.at(-1);
        if(!b||m!==b.m){b={m,open:q.open,high:q.high,low:q.low,close:q.close,cvd:q.priorCvd,volume:0,delta:0};bars.push(b)}
        b.high=Math.max(b.high,q.high);b.low=Math.min(b.low,q.low);
        b.close=q.close;b.volume+=q.volume;b.delta+=q.delta;b.cvd=q.priorCvd+q.delta;
      }
    }else for(const b of g.visible){
      if(b.raw&&(b.m+1)*g.span-1<=end)bars.push({...b.raw,m:b.m,volume:b.volume,delta:b.delta,cvd:layers.series.get(b.m)?.close??NaN});
    }
    const {events,turns,trend,atr}=identifyBars(bars,s.config.scanDelta);
    const last=(g.to===g.now?ref:g.visible.at(-1)?.raw?.close)??NaN;
    const list:ScanLevel[]=[];
    function add(id:string,name:string,p:number|null,why:string,ms=0){
      if(p!=null&&p>0&&Number.isFinite(p))list.push({id,name,p,why,ms});
    }
    const day=utcDay(end),week=day-((new Date(day).getUTCDay()+6)%7)*DAY;
    for(const [until,n,tag,desc] of [[day,1,'PD','昨日'],[week,7,'PW','上週']] as const){
      const period=rows.filter(q=>q.ms>=until-n*DAY&&q.ms<until);
      if(period.length===96*n){
        add(tag+'H',desc+'高點',Math.max(...period.map(q=>q.high)),desc+'完整 UTC 時段最高成交價',until);
        add(tag+'L',desc+'低點',Math.min(...period.map(q=>q.low)),desc+'完整 UTC 時段最低成交價',until);
      }
    }
    for(const t of turns.slice(-8).reverse())add(t.dir===1?'低點':'高點',t.dir===1?'波段低點':'波段高點',t.price,'左右各兩根 K 線收盤後確認的轉折',(t.known+1)*g.span-1);
    const dist=layers.dist;
    if(dist?.total){
      for(const [k,name] of [['poc','POC 最大量價位'],['vah','VAH 價值區上緣'],['val','VAL 價值區下緣']] as const)add(k.toUpperCase(),name,dist[k],'依可視區逐價成交計算，資料已核對');
      const peaks=[...dist.levels].filter(([p,t])=>t.volume>=dist.max*.5&&p!==dist.poc&&t.volume>(dist.levels.get(p-g.grid)?.volume||0)&&t.volume>=(dist.levels.get(p+g.grid)?.volume||0));
      for(const [p] of peaks.sort((a,b)=>b[1].volume-a[1].volume).slice(0,4))add('HVN','HVN 高量節點',p,'局部量峰，至少為 POC 成交量的一半');
    }
    const buckets=new Map<number,Zone>(),size=Math.max(1,Math.round((atr||50)/10));
    for(const t of s.mins.values()){
      if(t.ms<g.from*g.span||t.ms+59999>end)continue;
      const p=Math.round(t.p/size)*size,rec=buckets.get(p)||{p,ms:t.ms,volume:0,n:0};
      rec.ms=Math.min(t.ms,rec.ms);rec.volume+=t.volume;rec.n++;buckets.set(p,rec);
    }
    const zones:Zone[]=[];
    for(const z of [...buckets.values()].sort((a,b)=>b.volume-a.volume)){
      if(z.n<2||zones.some(a=>Math.abs(a.p-z.p)<size*2))continue;
      zones.push(z);
      if(enabled('zones'))add('密集','成交密集區',z.p,'按 1m 均價估算 · 每格 '+size+' USDT · '+z.n+' 根共 '+amt(z.volume),z.ms);
      if(zones.length>=8)break;
    }
    const walls=latest&&enabled('walls')?liveWalls(d,f,s.config.scanWall):[];
    for(const t of walls){
      const name=wallName(t.dir);
      const why=name+' '+price(t.price)+'–'+price(t.price+.9)+' USDT · '+wallSummary(t)+' · 已連續達標 '+((t.ms-t.start)/1000).toFixed(1)+' 秒';
      list.push({id:'掛單',name,p:t.price,why,ms:t.start,dir:t.dir});
    }
    for(const p of s.custom)add('自訂','自訂價位',p,'手動加入，僅本次看盤有效');
    let active=events.filter(e=>e.m>=g.from);
    if(enabled('events')===false)active.length=0;
    if(enabled('trades'))for(const t of d.trades){
      if(t.ms<g.bounds[0]||t.ms>end||t.qty/1e8<s.config.scanSize)continue;
      active.push({m:Math.floor(t.ms/g.span),ms:t.ms,name:t.side==='B'?'大買':'大賣',dir:t.side==='B'?1:-1,price:t.exact,why:(t.side==='B'?'主動買 ':'主動賣 ')+fmtSize(t.qty/1e8)+' BTC · 聚合成交'});
    }
    if(enabled('liqs'))for(const t of d.liq)if(t.ms>=g.bounds[0]&&t.ms<=end)active.push({m:Math.floor(t.ms/g.span),ms:t.ms,name:t.short?'空單強平':'多單強平',dir:t.short?1:-1,price:t.price,why:'強平快照 '+amt(t.usd)});
    for(const t of walls)active.push({m:g.now,ms:t.start,name:wallName(t.dir),wall:true,dir:t.dir,price:t.price,why:wallSummary(t)+' · 1 USDT 價格區間 · 連續達標至少 3 秒'});
    if(latest&&enabled('walls'))for(const e of d.wallFlow.exits){
      if(e.to.ms>end||e.to.ms<g.bounds[0])continue;
      const t=e.wall,why=wallName(t.dir)+(e.size?'降至門檻下':'歸零')+' · '+fmtSize(t.size)+' → '+fmtSize(e.size)+' BTC · '+flowSummary(e.result);
      active.push({m:Math.floor(e.to.ms/g.span),ms:e.to.ms,exit:true,name:wallName(t.dir)+' · '+(e.result?.label??'待核'),dir:t.dir,price:t.price,why});
    }
    active=active.map(e=>e.name==='假突破'?{...e,name:'刺穿收回'}:e);
    const joint=jointFlow.events(d,g,end,s.config.scanDelta);
    if(g.span===QUARTER&&!['all','off'].includes($('jointMode').value))active=[];
    active.sort((a,b)=>(b.ms??(b.m+1)*g.span-1)-(a.ms??(a.m+1)*g.span-1));
    active=[...joint.reverse(),...active];
    const nearest=list.slice().sort((a,b)=>Math.abs(a.p-last)-Math.abs(b.p-last));
    if(!s.fixed)s.selected=nearest.find(l=>l.id!=='掛單')||nearest[0];
    else if(s.selected?.id==='掛單'){
      const selected=s.selected;
      const current=list.find(l=>same(l,s.selected));
      const exit=active.find(e=>e.exit&&e.price===selected.p&&e.dir===selected.dir&&(e.ms??0)>=(selected.ms??0));
      s.selected=current?{...current,at:s.selected.at}:{...s.selected,why:exit?.why??'已固定價位 · 目前未顯示該掛單牆'};
    }
    if(s.selected&&!list.some(l=>same(l,s.selected)))list.unshift(s.selected);
    return s.cache={key,list,rows,events:active,turns,last,atr,trend,zones,buckets,size,walls,end};
  }
  const fmtSize=(n:number)=>n.toFixed(3);
  const fmtChange=(n:Nullable<number>)=>n==null?'—':(n>0?'+':'')+fmtSize(n);
  const flowSummary=(f:Nullable<FlowEstimate>)=>f?'估計成交消耗 '+fmtSize(f.eat)+' · 疑似撤單或移價 '+fmtSize(f.pull)+' · 增掛 '+fmtSize(f.add)+' BTC':'成交與深度尚未對齊，無法判定';
  const wallSummary=(t:LiveWall)=>fmtSize(t.size)+' BTC · '+(t.change5s==null?'5 秒資料不足':'5 秒淨變化 '+fmtChange(t.change5s)+' BTC')+((t.change5s??0)<0?' · '+flowSummary(t.flow):'');
  const same=(a:Nullable<ScanLevel>,b:Nullable<ScanLevel>)=>a&&b&&a.p===b.p&&a.id===b.id&&(a.id!=='掛單'||a.dir===b.dir);
  // The dashed glow projects the current price across the chart. Only the
  // solid segment describes time observed in the live depth stream.
  // Live wall guides share one scale across both sides. Keep a minimum
  // range of three thresholds so tiny changes never fill the spectrum.
  function wallScale(walls:LiveWall[],threshold:number){
    let low=threshold,high=4*threshold;
    if($('heatAuto').checked&&walls.length){
      const sizes=walls.map(t=>t.size);
      high=Math.max(high,...sizes);
      low=Math.min(high-3*threshold,high/2,...sizes);
    }
    return (size:number)=>Math.round(145+110*Math.min(1,Math.max(0,(size-low)/(high-low))));
  }
  function wallBands(c:Ctx,g:PlotView,walls:LiveWall[]){
    if(!state||!walls.length)return;
    const shadeFor=wallScale(walls,state.config.scanWall);
    c.save();
    // liveWalls is sorted largest first. Keep peaks visible at crowded prices.
    for(let i=walls.length-1;i>=0;i--){
      const t=walls[i];
      const y=g.y(t.price);
      if(y<0||y>g.bottom)continue;
      const shade=shadeFor(t.size),color=depthInk.hex[shade];
      const selected=state.fixed&&state.selected?.id==='掛單'&&state.selected.p===t.price&&state.selected.dir===t.dir;
      const band=g.compact?5:3,fade=c.createLinearGradient(0,y-band,0,y+band);
      for(const p of [0,.18,.29,.39,.5,.61,.71,.82,1]){
        const weight=1-Math.abs(2*p-1);
        fade.addColorStop(p,weight?depthInk.hex[Math.round(shade*Math.sqrt(weight))]:depthInk.hex[120]+'00');
      }
      c.globalAlpha=selected?.72:g.compact?.48:.22;
      c.fillStyle=fade;c.fillRect(0,y-band,g.edge,band*2);
      // A bright live key fits in the empty right margin only. Never stretch
      // a fresh observation backwards across historical candles.
      const pad=Math.max(0,g.x(g.now+1));
      c.globalAlpha=1;
      if(pad<g.edge)c.fillRect(pad,y-band,g.edge-pad,band*2);
      c.strokeStyle=color;c.lineWidth=selected?3:g.compact?2:1.5;c.setLineDash([7,4]);
      c.beginPath();c.moveTo(0,y);c.lineTo(g.edge,y);c.stroke();
    }
    c.restore();
  }
  function background(c:Ctx,g:PlotView){
    const s=state!,d=s.d,a=collect(g);
    s.hits=[];
    // A separate estimate may fill the side panel while exact VRVP is unavailable.
    // It is never used for the POC, value area or high-volume node calculations.
    if(!vpCanvas.hidden&&!layers.dist&&a.buckets.size&&enabled('zones')){
      const {c:vp,w,label}=layerCanvas(vpCanvas);
      const peak=Math.max(...Array.from(a.buckets.values(),z=>z.volume));
      const height=Math.max(1,Math.min(18,g.step*a.size/g.grid-1));
      vp.save();vp.beginPath();vp.rect(0,0,w,g.bottom);vp.clip();
      for(const z of a.buckets.values()){
        const width=Math.max(1,(w-6)*z.volume/peak);
        vp.fillStyle=z.p>a.last?'#697aa4':'#387e89';
        vp.fillRect(1,g.y(z.p)-height/2,width,height);
      }
      vp.restore();
      if(!g.collapsed)label('1m 均價估算',w/2,g.bottom+14,gold,'center',10,w-4);
      label('VRVP 待補',w/2,g.bottom+(g.collapsed?11:34),'#a9bfd3','center',10,w-4);
      vpCanvas.setAttribute('aria-label','依 1 分鐘均價估算的成交額分佈，等待逐筆資料');
    }
    rail.querySelector('[data-layer=foot]')?.setAttribute('aria-pressed',String(!g.compact));
    const {edge,bottom,x,y}=g;
    c.save();c.beginPath();c.rect(0,0,edge,bottom);c.clip();
    if(enabled('zones'))for(const z of a.zones){
      const left=Math.max(0,x((z.ms+60000)/g.span)),cy=y(z.p);
      if(left>=edge||cy<0||cy>bottom)continue;
      const color=z.p>a.last?'128,146,205':'65,164,178';
      const fade=c.createLinearGradient(left,0,edge,0);
      const alpha=(g.compact?.22:.13)*Math.sqrt(z.volume/a.zones[0].volume);
      fade.addColorStop(0,'rgba('+color+',.03)');
      fade.addColorStop(.65,'rgba('+color+','+alpha*.72+')');
      fade.addColorStop(1,'rgba('+color+','+alpha+')');
      const height=Math.max(4,Math.min(18,g.step*a.size/g.grid*1.35));
      c.fillStyle=fade;c.fillRect(left,cy-height*.5,edge-left,height);
      c.globalAlpha=.13;c.fillRect(left,cy-height,edge-left,height*2);c.globalAlpha=1;
    }
    if(enabled('walls')){
      const frames=depthHistory.frames(d);
      const bins=new Map<number,HeatSample>();
      for(const f of frames){
        if(f.ms<g.bounds[0]||f.ms>a.end)continue;
        const px=Math.floor(x(f.ms/g.span));
        bins.set(px,f);
      }
      if(bins.size){
        const half=g.bottom*g.grid/(2*g.step);
        const {pixels,stride}=depthFilter.frames('overlay',[...bins.values()],Math.floor(g.centre-half),Math.ceil(g.centre+half),g.step/g.grid,s.config.scanWall);
        let column=0;
        for(const [px,f] of bins){
          for(let i=0;i<f.levels.length;i++){
            const shade=pixels[column*stride+i];
            if(!shade)continue;
            c.fillStyle=depthInk.overlay[shade];
            c.fillRect(px,y(f.lo+i+.5),Math.max(1,g.width*Math.min(f.interval??500,sampleLife(f))/g.span),Math.max(1,g.step/g.grid));
          }
          column++;
        }
      }
    }
    if(enabled('levels')){
      for(const l of a.list){
        if(l.id==='密集'||l.id==='掛單'||l.id==='HVN')continue;
        const cy=y(l.p),left=Math.max(0,x((l.ms??0)/g.span));
        c.fillStyle=l.p>a.last?'#ff788947':'#70edbb47';
        c.fillRect(left,cy,edge-left,1);
      }
      const l=s.selected;
      if(l&&l.id!=='掛單'){
        const cy=y(l.p),tol=l.p*s.config.scanBps/10000;
        c.fillStyle='#a9cfff14';c.fillRect(0,y(l.p+tol),edge,2*g.step*tol/g.grid);
        c.strokeStyle='#c1d9ff';c.setLineDash([6,4]);c.beginPath();c.moveTo(0,cy);c.lineTo(edge,cy);c.stroke();c.setLineDash([]);
      }
    }
    c.restore();
  }
  function overlay(c:Ctx,g:PlotView,last:Nullable<number>){
    const s=state!,a=s.cache!;
    if(!a)return;
    const shadeFor=wallScale(a.walls,s.config.scanWall);
    for(let i=a.walls.length-1;i>=0;i--){
      const t=a.walls[i];
      const left=Math.max(0,g.x(t.start/g.span)),right=Math.min(g.edge,g.x(t.ms/g.span));
      if(right<=left)continue;
      c.fillStyle=depthInk.hex[shadeFor(t.size)];
      c.fillRect(left,g.y(t.price)-1.5,Math.max(1,right-left),3);
    }
    if(g.compact&&enabled('swing')){
      c.save();c.strokeStyle='#e7ba6d99';c.lineWidth=1.2;c.beginPath();
      for(const t of a.turns)c.lineTo(g.x(t.m+.5),g.y(t.price));
      c.stroke();c.restore();
    }
    if(g.span===QUARTER&&enabled('levels')){
      c.save();c.setLineDash([3,3]);c.strokeStyle='#f9bb67bd';
      for(const e of a.events){
        if(!e.reaction)continue;
        const y=g.y(e.reaction.price),left=Math.max(0,g.x(e.reaction.at/g.span)),right=Math.min(g.edge,g.x(e.m+(e.sequence?1:.5)));
        if(y<0||y>g.bottom||right<=left||right>g.edge)continue;
        c.beginPath();c.moveTo(left,y);c.lineTo(right,y);c.lineTo(right,g.y(e.price));c.stroke();
      }
      c.restore();
    }
    const layout=wallLayout(g,last);
    for(const b of layout.labels)g.labelBoxes?.push({x:5,y:b.cy-10,w:layout.width,h:20});
    const placed:{x:number;y:number;w:number}[]=[];
    for(const e of a.events){
      if(e.wall||e.exit)continue;
      const px=g.x(e.m+.5),py=g.y(e.price),large=e.name==='大買'||e.name==='大賣';
      if(px<0||px>g.edge||py<0||py>g.bottom)continue;
      const color=ink(e.dir);
      c.fillStyle=color;
      if(large){
        c.beginPath();c.arc(g.x((e.ms??e.m*g.span)/g.span),py,4,0,Math.PI*2);c.fill();continue;
      }
      if((!g.compact&&!e.sequence)||placed.length>=18)continue;
      const w=e.name.length*11+8,l=Math.max(0,Math.min(g.edge-w,px-w/2));
      const top=Math.max(2,Math.min(g.bottom-17,py+(e.dir===1?10:-26)));
      if(l<layout.width+9&&layout.labels.some(b=>Math.abs(b.cy-top-8)<19))continue;
      if(placed.some(b=>b.x<l+w+3&&b.x+b.w+3>l&&Math.abs(b.y-top)<19))continue;
      placed.push({x:l,y:top,w});
      g.labelBoxes?.push({x:l,y:top,w,h:16});
      c.beginPath();c.moveTo(px,py);c.lineTo(px-4,py+7*e.dir);c.lineTo(px+4,py+7*e.dir);c.fill();
      c.fillStyle=e.joint?'#263e64':'#090f1be8';c.fillRect(l,top,w,16);
      if(e.joint){c.strokeStyle=e.reaction?'#f9bb67':'#87bcff';c.strokeRect(l+.5,top+.5,w-1,15)}
      c.fillStyle=color;c.textAlign='center';c.font='600 10px sans-serif';c.fillText(e.name,l+w/2,top+8);
      s.hits.push({x:l,y:top,w,h:16,event:e});
    }
    c.save();c.fillStyle='#99adc8';c.font='10px sans-serif';c.textAlign='left';
    const note=[a.walls.length?'虛線 · 即時牆量'+($('heatAuto').checked?'（自動）':' 1–4×門檻'):'',enabled('zones')&&a.zones.length?'淡色 · 1m 成交估算':''].filter(Boolean).join('    ');
    if(note&&g.compact&&c.measureText(note).width+14<g.edge&&!layout.labels.some(b=>b.cy<29))c.fillText(note,7,11);
    c.restore();
    return layout;
  }
  function wallLayout(g:PlotView,last:Nullable<number>){
    const taken=[g.to===g.now?last:null,picked].filter(p=>p!=null).map(g.y)
      .filter(y=>y>=0&&y<=g.bottom).map(y=>Math.max(10,Math.min(g.bottom-10,y)));
    const s=state!,labels:WallLabel[]=[],slots:number[]=[],lastY=last==null?g.bottom/2:g.y(last);
    // Reserve the live price flag first, then move only the labels, never
    // the bands. Keep price order so the leaders cannot cross one another.
    const distance=(t:LiveWall)=>Math.abs(g.y(t.price)-lastY);
    for(const wall of s.cache!.walls.slice().sort((a,b)=>distance(a)-distance(b)||b.price-a.price)){
      const y=g.y(wall.price);
      if(y<0||y>g.bottom)continue;
      const level=s.cache!.list.find(l=>l.id==='掛單'&&l.p===wall.price&&l.dir===wall.dir);
      if(!level)continue;
      const start=Math.max(10,Math.min(g.bottom-10,y));
      // Prefer the same side of the last price, even when several walls
      // cluster within one row. Only cross the flag if space runs out.
      const side=Math.sign(y-lastY)||wall.dir;
      let slot;
      for(let i=0;i<=2*g.bottom;i++){
        const pos=start+(i%2?1:-1)*Math.ceil(i/2);
        if(pos<10||pos>g.bottom-10||taken.some(v=>Math.abs(v-pos)<20))continue;
        if((pos-lastY)*side>=0){slot=pos;break}
        slot??=pos;
      }
      if(slot==null)continue;
      taken.push(slot);slots.push(slot);labels.push({level,y,cy:slot,size:wall.size,qty:fmtSize(wall.size)+' BTC',change:wall.change5s,cause:(wall.change5s??0)<0?wall.flow?.label??'待核':''});
    }
    labels.sort((a,b)=>a.y-b.y||(a.level.dir??0)-(b.level.dir??0));slots.sort((a,b)=>a-b);
    labels.forEach((label,i)=>label.cy=slots[i]);
    const width=Math.min(g.edge*.69,(g.edge<360?124:148)+(labels.some(l=>l.cause)?(g.edge<360?24:33):0));
    return {taken,labels,width};
  }
  function wallLabels(c:Ctx,g:PlotView,w:number,{labels,width}:WallLayout){
    const s=state!,edge=g.edge;
    const shadeFor=wallScale(s.cache!.walls,s.config.scanWall);
    for(const {level,y,cy,size,qty,change,cause} of labels){
      const color=wallInk(level.dir!),selected=s.fixed&&same(level,s.selected);
      const bg=selected?color:level.dir===1?'#103e55':'#51263f',fg=selected?'#09141f':color;
      // Keep the last candle clear. The two ends of a crowded band use
      // matching label rows, with leaders back to the actual price.
      const x=5,base=Math.min(width,g.edge<360?124:148),end=x+(cause?width:base);
      c.strokeStyle=color;c.lineWidth=1.5;
      c.beginPath();c.moveTo(end,cy);c.lineTo(end+15,y);c.lineTo(end+22,y);c.stroke();
      c.fillStyle=bg;c.beginPath();c.roundRect(x,cy-9,end-x,18,3);c.fill();
      const split=x+base*.52;
      c.fillStyle=fg;c.font='600 '+(g.edge<360?10:11)+'px Menlo,monospace';
      c.fillText(qty,(x+split)/2,cy,split-x-6);
      c.fillStyle=(change??0)>0?'#10362f':(change??0)<0?'#42252b':'#182537';
      c.beginPath();c.roundRect(split,cy-9,end-split,18,[0,3,3,0]);c.fill();
      c.fillStyle=(change??0)>0?'#6befb0':(change??0)<0?'#ff9690':'#a8b9ce';
      const cut=cause?x+Math.min(base,width*.82):end;
      c.fillText('5s '+fmtChange(change),(split+cut)/2,cy,cut-split-5);
      if(cause){
        c.fillStyle=cause==='成交'?'#7be5da':cause==='疑撤'?'#ffcd83':'#d3dafa';
        c.fillText(cause,(cut+end)/2,cy,end-cut-3);
      }
      s.hits.push({x,y:cy-9,w:end-x,h:18,level});
      c.font='600 10px Menlo,monospace';
      c.beginPath();c.moveTo(edge-26,y);c.lineTo(edge-17,y);c.lineTo(edge-1,cy);c.stroke();
      c.fillStyle=bg;
      c.fillRect(edge,cy-9,w-edge,18);
      c.fillStyle=depthInk.hex[shadeFor(size)];c.fillRect(edge,cy-9,3,18);
      c.fillStyle=fg;
      c.fillText(level.name+' '+level.p.toLocaleString('en-US'),edge+(w-edge+3)/2,cy,w-edge-6);
      s.hits.push({x:edge,y:cy-9,w:w-edge,h:18,level,bandY:y});
    }
  }
  function axis(c:Ctx,g:PlotView,w:number,layout:WallLayout){
    const s=state!,a=s.cache!;
    if(!a)return;
    if(enabled('levels')||a.walls.length){
      c.save();c.textAlign='center';c.font='600 10px Menlo,monospace';c.textBaseline='middle';
      const {taken}=layout;
      wallLabels(c,g,w,layout);
      const order=enabled('levels')?[s.selected,...a.list.filter(l=>!same(l,s.selected))].filter((l):l is ScanLevel=>!!l&&l.id!=='掛單'):[];
      for(const l of order){
        const y=g.y(l.p),sel=same(l,s.selected);
        if(y<10||y>g.bottom-10||taken.some(t=>Math.abs(t-y)<18))continue;
        taken.push(y);
        c.fillStyle=sel?'#24456a':'#0e1a29';c.fillRect(g.edge,y-8.5,w-g.edge,17);
        c.fillStyle=sel?'#c0e3ff':l.p>a.last?red:green;
        c.fillText(l.id+' '+price(l.p),g.edge+(w-g.edge)/2,y,w-g.edge-4);
        s.hits.push({x:g.edge,y:y-9,w:w-g.edge,h:18,level:l});
      }
      const stride=g.grid*Math.max(1,Math.ceil(35/g.step));
      const lo=g.centre-g.bottom/2*g.grid/g.step;
      for(let p=Math.ceil(lo/stride)*stride;g.y(p)>8;p+=stride){
        const y=g.y(p);if(y>g.bottom-9||taken.some(t=>Math.abs(y-t)<17))continue;
        c.fillStyle='#92a6c0';c.fillText(price(p),g.edge+(w-g.edge)/2,y);
      }
      c.restore();
    }
    if(s.panelData!==a){panel(a,g);s.panelData=a}
  }
  function panel(a:ScanResult,g:PlotView){
    const s=state!,l=s.selected,options=a.list.slice().sort((a,b)=>b.p-a.p);
    const str=options.map(v=>v.name+v.p).join('|');
    s.options=options;
    if(s.optionKey!==str){
      s.optionKey=str;
      $('levelList').replaceChildren(...options.map((v,i)=>new Option(v.name+'　'+price(v.p),String(i))));
    }
    $('levelList').selectedIndex=options.findIndex(v=>same(v,l));
    const trend=$('scanTrend');
    trend.textContent=a.trend+' · ATR '+a.atr.toFixed(1);
    trend.style.color=a.trend==='上漲'?green:a.trend==='下跌'?red:gold;
    let history='',sample='',html='<div class="scanMuted">等待更多 K 線收盤</div>';
    if(l&&Number.isFinite(a.last)){
      const tol=l.p*s.config.scanBps/10000;
      let side:Direction=a.last>=l.p?1:-1;
      if(Math.abs(a.last-l.p)<=tol){
        const prior=a.rows.findLast(q=>Math.abs(q.close-l.p)>tol);
        if(prior)side=prior.close>l.p?1:-1;
      }
      const tests=levelReactions(a.rows,l.p,tol),matched=tests.filter(t=>t.side===side&&t.result);
      const n=matched.length,k=matched.filter(t=>t.result<0).length;
      const pct=n>=5?Math.round(100*k/n):null;
      const role=(Math.abs(a.last-l.p)<=tol?'測試':'')+(side===1?'支撐':'壓力');
      const dist=100*(l.p-a.last)/a.last;
      const distance=Math.abs(dist)<.005?'＜0.01%':(dist>0?'+':'')+dist.toFixed(2)+'%';
      html='<div class="levelPrice">'+price(l.p)+'<b style="color:'+ink(side)+'">'+role+'</b><small>'+distance+'</small></div>'+
        '<div class="evidence">'+l.why+'</div>';
      sample=n+' 次';
      history=
        '<div class="levelRow" title="最多回看 30 日。價格從同側觸及 ±'+s.config.scanBps+' bp 範圍後，第 3 根 15m 收在另一側的比例。不計未定與重疊樣本，至少 5 次才顯示。僅為事後統計，並非預測。">同側歷史穿越率 <strong>'+(pct==null?'樣本不足':pct+'%')+'</strong></div>'+
        '<div class="levelMeter" style="background:'+(pct==null?'#293449':'linear-gradient(90deg,#4bb68d '+(100-pct)+'%,#f47a7f '+(100-pct)+'%)')+'"></div>'+
        '<div class="levelRow"><span>守住 '+(n-k)+'</span><span>有效 '+n+' 次</span><span>穿越 '+k+'</span></div>'+
        '<div class="levelRow"><span>近期 <b style="color:'+green+'">支撐</b> / <b style="color:'+red+'">壓力</b></span><span>15m · 3 根後判定</span></div>'+
        '<div class="roleTrack">'+tests.slice(-16).map(t=>'<i style="background:'+ink(t.side)+'" title="'+fullUtc(t.ms)+' UTC · '+(t.side===1?'支撐':'壓力')+' · '+(t.result===0?'未定':t.result===1?'守住':'穿越')+'"></i>').join('')+'</div>';
    }
    if(html!==s.stats){$('levelStats').innerHTML=s.stats=html}
    if(history!==s.history){
      $('levelHistory').hidden=!history;
      $('levelSample').textContent=sample;
      $('historyRows').innerHTML=s.history=history;
    }
    const isSequence=sequenceFlow.selected($('jointMode').value);
    $('eventPeriod').textContent=String(a.events.length);
    if(g.span!==QUARTER&&!['all','off'].includes($('jointMode').value))$('jointMode').value='all';
    for(const btn of $('sequenceTabs').children as HTMLCollectionOf<HTMLElement>){
      const pressed=$('jointMode').value===btn.dataset.kind;
      if(btn.getAttribute('aria-pressed')!==String(pressed))btn.setAttribute('aria-pressed',String(pressed));
    }
    const caption=g.span===QUARTER?'聯合＋一般':'聯合限 15m';
    if($('jointMode').options[0].textContent!==caption)$('jointMode').options[0].textContent=caption;
    // Keep the chart's existing priority for label placement. The list follows time.
    const eventTime=(e:ScanEvent)=>e.joint&&e.ms!==undefined?e.ms+1:e.ms??(e.m+1)*g.span-1;
    const recent=a.events.slice().sort((a,b)=>eventTime(b)-eventTime(a)).slice(0,50);
    const key=g.span+' '+$('jointMode').value+' '+domFlow.version+' '+recent.map(t=>t.m+t.name+t.price+t.why+t.ms).join('/');
    if(key!==s.eventKey){
      s.eventKey=key;
      $('foundEvents').replaceChildren(...recent.map(e=>{
        const button=document.createElement('button');
        const time=eventTime(e);
        const at=g.span===DAY?dateUtc(time).slice(5):stamp(time).slice(0,5);
        button.dataset.time=String(time);
        button.innerHTML='<span>'+at+'</span><b style="color:'+(e.wall?wallInk(e.dir):ink(e.dir))+'">'+e.name+'</b><span>'+price(e.price)+'</span>';
        if(e.joint)button.className=e.reaction?'joined tested':'joined';button.title=fullUtc(time)+' UTC · '+e.why;button.onclick=()=>selectEvent(e,g);return button;
      }));
      if(!recent.length)$('foundEvents').textContent=isSequence?
        '目前沒有已確認的型態。只計開啟本頁後有完整十檔資料的觸價，15m 收盤後才標記。':['level','both'].includes($('jointMode').value)?
        '目前沒有符合條件的訊號。只分析開啟本頁後的觸價，下一根 15m K 線收盤後確認。':$('jointMode').value==='stableDom'?'需原始判定與 15 組取樣全部通過。缺少資料或判定翻轉的訊號會被排除。':$('jointMode').value==='dom'?(domFlow.results.size?'目前範圍沒有 DOM 聯合 · 僅計本頁觀測':'需連續觀測收盤前 60 秒，等待 15m 收盤 · 僅計本頁觀測'):'目前範圍沒有符合條件的事件';
    }
  }
  function selectEvent(e:ScanEvent,g:PlotView){
    if(e.wall){
      const level=state?.cache?.list.find(l=>l.id==='掛單'&&l.p===e.price&&l.dir===e.dir);
      if(level){setLevel(level);render()}
      return;
    }
    setLevel({id:e.name,name:e.reaction?.name||e.name,p:e.reaction?.price??e.price,ms:e.reaction?.at??0,why:fullUtc(e.joint&&e.ms!==undefined?e.ms+1:e.ms??(e.m+1)*g.span-1)+' UTC · '+e.why},true);render();
  }
  function hitAt(pt:Point){
    if(!state||!fp.g)return;
    const hit=state.hits.find(h=>pt.x>=h.x&&pt.x<=h.x+h.w&&pt.y>=h.y&&pt.y<=h.y+h.h);
    if(hit||pt.x>=fp.g.edge||pt.y>=fp.g.bottom)return hit;
    // When several walls share a few pixels, use the closest band. The
    // individual axis badges still select each side at the same price.
    let nearest,distance=4;
    for(const h of state.hits){
      if(h.bandY==null)continue;
      const offset=Math.abs(pt.y-h.bandY);
      if(offset<distance){nearest=h;distance=offset}
    }
    return nearest;
  }
  function pick(hit:ScanHit){
    if(hit.event&&fp.g)selectEvent(hit.event,fp.g);
    else{setLevel(hit.level??null);render()}
  }
  $('holdLevel').onclick=()=>{if(state?.selected){setLevel(state.selected,!state.fixed);render()}};
  $('levelList').onchange=e=>{if(state){setLevel(state.options[+$('levelList').value]);render()}};
  $('levelEntry').onsubmit=e=>{
    e.preventDefault();if(!state)return;
    const p=+$('customPrice').value;
    if(!state.custom.includes(p))state.custom.push(p);
    setLevel({id:'自訂',name:'自訂價位',p,why:'手動加入，僅本次看盤有效'});render();
  };
  $('dropCustom').onclick=()=>{if(!state)return;state.custom=[];if(state.selected?.id==='自訂')setLevel(null);render()};
  for(const key of keys)$(key).onchange=e=>{
    if(!state)return;
    const el=$(key);
    if(el.validity.valid&&+el.value>0)state.config[key]=+el.value;
    el.value=String(state.config[key]);render();
  };
  $('scanReset').onclick=()=>{
    if(!state)return;
    for(const k of keys)$(k).value=String(state.config[k]=settings[k]);
    render();
  };
  $('nearRows').onclick=e=>{
    const row=(e.target as Element).closest<HTMLElement>('.bookPair');
    if(!row||!state)return;
    pinDOM(Number(e.clientX<row.getBoundingClientRect().left+row.clientWidth/2?row.dataset.bid:row.dataset.ask));
  };
  function pinDOM(p:number){
    if(!state||!Number.isFinite(p))return;
    state.layers.levels=true;
    rail.querySelector('[data-layer=levels]')?.setAttribute('aria-pressed','true');
    setLevel({id:'DOM',name:'即時盤口',p,why:'從盤口選取 · 價格為該格下緣（USDT）'});
    if(fp.g&&(fp.g.y(p)<12||fp.g.y(p)>fp.g.bottom-12))fp.centre=p;
    render();
  }
  return {get customPrices(){return state?.custom??[]},pinDOM,open,close,enabled,on,update,stopped,minutes,mode,background,wallBands,overlay,axis,hitAt,pick,redraw:render,get threshold(){return state?.config.scanDelta??settings.scanDelta},get result(){return state?.cache}};
})();
