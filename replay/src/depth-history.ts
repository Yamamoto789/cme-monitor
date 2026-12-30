// Only sampled BTCUSDT USD-M price rows enter this cache. No live session,
// order identities or wall counters are restored across a reconnect.
interface HeatSample {interval?:number;until?:number;ms:number;mid:number;lo:number;levels:Float32Array;bestBid?:number;bestAsk?:number}
const depthHistory=(()=>{
  const HOUR=3600000,bytes=1032,store='btc-usdm-v1';
  const server=document.querySelector('meta[name="depth-history"]')?.getAttribute('content')==='v1';
  const memoryOnly=!server&&document.documentElement.classList.contains('hosted');
  const windowData=new DepthWindow();
  if(memoryOnly)$('mapSpan').add(new Option('4 小時','14400000'));
  let db:IDBDatabase|null=null,desk:PerpetualDesk|null=null,generation=0,request=0;
  let samples:HeatSample[]=[],saved=-1,cleaned=0,loading=false,error=false,remote=false,failed=false;
  let controller:AbortController|undefined,span=600000;
  let merged:HeatSample[]=[],latest:DepthSample|undefined,first:DepthSample|undefined;
  const hour=$('historyHour');
  let archive:HeatSample[]|null=null,page=0;
  if(server){
    hour.hidden=false;
    for(let i=1;i<24;i++)hour.add(new Option('前 '+(i+1)+'–'+i+' 小時',String(i)));
  }
  hour.onchange=async()=>{
    const id=++page;
    archive=null;
    $('mapState').hidden=!!+hour.value;
    if(+hour.value&&server){
      const end=Date.now()-HOUR*Number(hour.value);
      archive=[];$('mapSpan').value=String(HOUR);
      futuresDesk.heat();$('depthStatus').textContent='讀取中…';
      try{
        const rows=await fetchRows(end-HOUR,end,AbortSignal.timeout(8000));
        if(id!==page)return;
        archive=rows;
        $('depthStatus').textContent=rows.length?'歷史 · '+rows.length+' 筆':'沒有快照';
      }catch{if(id!==page)return;$('depthStatus').textContent='讀取失敗'}
    }else{status();ensure(+$('mapSpan').value)}
    futuresDesk.heat();
  };
  function status(){
    if(archive)return;
    const el=$('depthStatus');
    if(memoryOnly){
      el.textContent='本頁 · '+windowData.frames().length+' 筆';
      el.title='只保留本頁收到的掛單，關頁即清空。最近 1 分鐘約 100 毫秒一筆，15 分鐘內每秒、1 小時內每 5 秒、更早每 30 秒取一筆，最多 4 小時。';
      return;
    }
    el.textContent=loading?'載入深度…':(remote?'服務＋':'')+(error?'記憶體':'本機')+(failed?' · 服務離線':'')+
      (samples.length?' · '+samples.length+' 筆':'');
    el.title='BTCUSDT 永續 · 歷史深度每秒最多一筆，未觀測期間留白。'+(server?'Rust 歷史服務已配置。':'此頁僅使用本機快取。');
  }
  function connect(){
    return new Promise<IDBDatabase>((ok,bad)=>{
      const req=indexedDB.open('CME-depth-history',1);
      req.onupgradeneeded=()=>req.result.createObjectStore(store);
      req.onsuccess=()=>ok(req.result);
      req.onerror=()=>bad(req.error);
    });
  }
  function valid(f:HeatSample,from:number,to:number){
    if(!f||!Number.isSafeInteger(f.ms)||f.ms<from||f.ms>=to||!(f.bestBid!>0&&f.bestAsk!>f.bestBid!)||
       !Number.isFinite(f.mid)||f.mid!==(f.bestBid!+f.bestAsk!)/2||f.lo!==Math.floor(f.mid)-125||
       !(f.levels instanceof Float32Array)||f.levels.length!==251)return false;
    return f.levels.every(q=>Number.isNaN(q)||Number.isFinite(q)&&q>=0);
  }
  async function fetchRows(from:number,to:number,signal:AbortSignal){
    const res=await fetch('/api/depth?from='+from+'&to='+to,{credentials:'omit',cache:'no-store',
      signal:AbortSignal.any([signal,AbortSignal.timeout(7000)])});
    if(!res.ok||!res.headers.get('Content-Type')?.startsWith('application/octet-stream')||
       Number(res.headers.get('Content-Length'))>3601*bytes)throw Error('歷史服務無效');
    const buf=await res.arrayBuffer(),view=new DataView(buf),rows:HeatSample[]=[];
    if(buf.byteLength%bytes||buf.byteLength>3601*bytes)throw Error('快照長度無效');
    for(let i=0;i<buf.byteLength;i+=bytes){
      const bestBid=view.getFloat64(i+8,true),bestAsk=view.getFloat64(i+16,true);
      const f={ms:view.getFloat64(i,true),bestBid,bestAsk,mid:(bestBid+bestAsk)/2,lo:view.getInt32(i+24,true),
        levels:new Float32Array(buf,i+28,251)};
      if(!valid(f,from,to)||f.ms<=(rows.at(-1)?.ms??0))throw Error('快照無效');
      rows.push(f);
    }
    return rows;
  }
  function redraw(){
    latest=first=undefined;merged=[];status();
    if(desk&&stocked){requestPlot(true);futuresDesk.heat()}
  }
  async function load(duration:number){
    const job=++request,end=Date.now()+1,start=end-duration;
    span=duration;loading=true;status();
    controller?.abort();controller=new AbortController();
    const map=new Map<number,HeatSample>();
    function include(rows:HeatSample[]){
      if(job!==request)return;
      for(const f of [...rows,...samples]){
        const sec=Math.floor(f.ms/1000);
        if(!map.has(sec)||map.get(sec)!.ms<f.ms)map.set(sec,f);
      }
      samples=[...map.values()].sort((a,b)=>a.ms-b.ms);redraw();
    }
    const local=async()=>{
      if(!db)return;
      try{
        const records:HeatSample[]=await query(db.transaction(store).objectStore(store)
          .getAll(IDBKeyRange.bound(Math.floor(start/1000),Math.floor(end/1000)),3601));
        include(records.filter(f=>valid(f,start,end)));
      }catch{if(job===request)error=true}
    };
    const service=async()=>{
      if(!server)return;
      try{
        const rows=await fetchRows(start,end,controller!.signal);
        if(job===request){failed=false;remote=rows.length>0;include(rows)}
      }catch{if(job===request){remote=false;failed=true}}
    };
    await Promise.all([local(),service()]);
    if(job===request){loading=false;redraw()}
  }
  // Lifting a suspended tab can reveal a gap even if its WebSocket reconnects.
  let hiddenAt=0;
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){hiddenAt=Date.now();return}
    if(server&&desk&&hiddenAt&&Date.now()-hiddenAt>3000)void load(span);
    hiddenAt=0;
  });
  function ensure(ms:number){if(!memoryOnly&&desk&&ms>span)void load(HOUR)}
  async function open(d:PerpetualDesk){
    close();desk=d;const id=generation;
    error=failed=remote=false;saved=-1;cleaned=0;loading=true;status();
    if(memoryOnly){loading=false;return}
    try{
      const storage=await connect();
      if(id!==generation){storage.close();return}
      db=storage;
      storage.onversionchange=()=>{storage.close();if(db===storage){db=null;error=true;status()}};
      purge(Date.now());
    }catch{if(id===generation)error=true}
    if(id===generation)void load(+$('mapSpan').value>600000?HOUR:600000);
  }
  function purge(now:number){
    if(!db||now-cleaned<60000)return;
    cleaned=now;
    const s=db.transaction(store,'readwrite').objectStore(store);
    s.delete(IDBKeyRange.upperBound(Math.floor((now-HOUR)/1000),true));
    s.delete(IDBKeyRange.lowerBound(Math.floor((now+15000)/1000),true));
  }
  function record(d:PerpetualDesk,f:DepthSample){
    if(d!==desk)return;
    const sec=Math.floor(f.ms/1000);
    if(memoryOnly){
      windowData.add(f);
      if(saved!==sec){saved=sec;status()}
      return;
    }
    if(sec===saved)return;
    saved=sec;
    const {ms,mid,lo,levels,bestBid,bestAsk}=f;
    const item={ms,mid,lo,levels,bestBid,bestAsk};
    // Keep the hour behind the ten-minute real-time ring, even when writes fail.
    samples.push(item);
    while(samples.length&&samples[0].ms<ms-HOUR)samples.shift();
    if(samples.length===1||sec%10===0)status();
    if(!db||error)return;
    try{
      purge(Date.now());
      const tx=db.transaction(store,'readwrite'),id=generation;
      tx.onabort=()=>{if(generation===id){error=true;status()}};
      tx.objectStore(store).put(item,sec);
    }catch{error=true;status()}
  }
  function close(){
    windowData.clear();page++;hiddenAt=0;archive=null;hour.value='0';$('mapState').hidden=false;
    generation++;request++;controller?.abort();db?.close();db=desk=null;
    span=600000;samples=[];latest=first=undefined;merged=[];
  }
  // Live samples supersede cached observations, including during initial async hydration.
  function frames(d:PerpetualDesk):HeatSample[]{
    if(memoryOnly&&d===desk)return windowData.frames();
    if(d!==desk||!samples.length)return d.frames;
    const tail=d.frames.at(-1),head=d.frames[0];
    if(!head)return samples;
    if(latest!==tail||first!==head){
      first=head;latest=tail;
      merged=[];
      let i=0;
      for(const f of d.frames){
        const previous=merged.at(-1);
        while(i<samples.length&&samples[i].ms<f.ms){
          const old=samples[i++];
          if(old.ms>=tail!.ms-HOUR&&(!previous||old.ms-previous.ms>400)&&f.ms-old.ms>400)merged.push(old);
        }
        merged.push(f);
      }
    }
    return merged;
  }
  return {open,close,ensure,record,frames,memoryOnly,get archive(){return archive}};
})();
