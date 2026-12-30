interface ArchiveDay {symbol:string;day:number;blocks:BlockInfo[]}
interface ArchiveWriter {
  symbol:string;state:string;trades:number;frames:number;work:Promise<unknown>;pending:number;
  hole?:string;polling?:Promise<void>|null;stop?:()=>void;finish?:()=>Promise<void>;
}
interface ArchiveState {
  pages:(BlockPage|DayPage)[];index:number;token:number;writers:ArchiveWriter[];running:boolean;importer:AbortController|null;loading:boolean;
  loader:AbortController|null;symbol?:string;days?:ArchiveDay[];day?:DaySession|null;from?:number;to?:number;
}
/** A range waiting for its first page. chunks holds that page when it is already read. */
interface ArchiveSession {symbol:string;pages:(BlockPage|DayPage)[];from:number;to:number;day:DaySession|null;chunks?:HistoryChunk[]}
const archive:ArchiveState={pages:[],index:-1,token:0,writers:[],running:false,importer:null,loading:false,loader:null};
let archived=false;
const coin=()=>archived?archive.symbol!:'BTCUSDT';
const unit=()=>coin()==='ETHUSDT'?'mETH':'mBTC';
const canSeek=()=>!r.dxSymbol&&(!live||archived);
const archiveMsg=(msg:string,error=false)=>{$('archiveNote').textContent=msg;$('archiveNote').classList.toggle('error',error)};
const dateInput=(ms:number)=>new Date(ms).toISOString().slice(0,19);
const setBounds=(symbol:string,start:number,end:number)=>{
  $('archiveSymbol').value=symbol;$('archiveStart').value=dateInput(start);
  $('archiveEnd').value=dateInput(Math.floor(end/1000)*1000+1000);
};
function archiveVisible(on:boolean){
  if(on)onlineVisible(false);
  $('archivePanel').hidden=!on;$('archiveToggle').setAttribute('aria-expanded',String(on));
  if(on)refreshArchive();
}
$('archiveToggle').onclick=()=>archiveVisible($('archivePanel').hidden as boolean);
$('refreshArchive').onclick=()=>refreshArchive();
async function refreshArchive(){
  try{
    const groups=new Map<string,ArchiveDay>(),reports:string[]=[];
    for(const symbol of markets){
      const blocks=await listBlocks(symbol);
      if(blocks.length)reports.push(symbol+' · '+describeGaps(blockGaps(blocks)));
      for(const b of blocks){
        const day=Math.floor(b.base/DAY)*DAY,key=symbol+day;
        if(!groups.has(key))groups.set(key,{symbol,day,blocks:[]});
        groups.get(key)!.blocks.push(b);
      }
    }
    const days=[...groups.values()].sort((a,b)=>b.day-a.day);
    archive.days=days;
    $('archiveGaps').textContent=reports.join('\n');
    const table=days.map(({symbol,day,blocks},i)=>{
      const {total,frames,missing}=summarizeBlocks(blocks);
      const first=blocks[0].start,last=blocks.at(-1)!.end;
      return '<tr><td><button data-day="'+i+'">'+symbol+' · '+dateUtc(day)+'</button></td><td>'+stamp(first)+' – '+stamp(last)+'</td><td>'+num(total)+'</td><td>'+num(frames)+'</td><td class="'+(missing?'gold':'muted')+'">'+num(missing)+'</td><td><button class="removeDay" data-remove="'+i+'" '+(archive.running||archive.importer?'disabled':'')+'>刪除</button></td></tr>';
    });
    $('archiveDays').innerHTML=column('商品與日期 UTC','首末資料','逐筆','深度快照','內部缺號','管理')+(table.join('')||empty('尚無錄製 · 可先回補近期成交',6));
    if(!$('archiveStart').value&&days.length){
      const {symbol,blocks}=days[0];setBounds(symbol,blocks[0].start,blocks.at(-1)!.end);
    }
    const estimate=await navigator.storage?.estimate?.().catch(()=>null);
    $('diskState').textContent=days.length+' 個商品日'+(estimate?' · 瀏覽器已用 '+(estimate.usage!/1048576).toFixed(1)+' MB':'');
  }catch(e){archiveMsg('無法開啟本機資料庫 · '+(e as Error).message,true)}
}
$('archiveDays').onclick=async e=>{
  const btn=(e.target as Element).closest<HTMLElement>('button');if(!btn)return;
  const {day,blocks,symbol}=archive.days![+(btn.dataset.day??btn.dataset.remove)!];
  if(btn.dataset.day!=null){setBounds(symbol,blocks[0].start,blocks.at(-1)!.end);return}
  if(archive.running||archive.importer||archive.loading)return;
  if(!confirm('永久刪除本機 '+symbol+' '+dateUtc(day)+' UTC 的逐筆與深度？'))return;
  try{
    if(archived&&!dayActive()&&!onlineActive()&&archive.symbol===symbol)$('exitArchive').click();
    await deleteDay(symbol,day);$('archiveStart').value=$('archiveEnd').value='';
    await refreshArchive();archiveMsg('已刪除選取的商品日');
  }catch(err){archiveMsg((err as Error).message,true)}
};
/** An import refused before its first write. */
class UnwrittenError extends Error {}
async function fillArchive(task:(signal:AbortSignal)=>Promise<unknown>){
  if(archive.importer)return;
  const controller=archive.importer=new AbortController();
  $('cancelImport').hidden=false;$('importAgent').disabled=$('fillRecent').disabled=$('importDaily').disabled=true;
  $('fillState').classList.remove('error');$('fillState').textContent='處理中…';
  try{await task(controller.signal)}
  catch(e){
    $('fillState').classList.add('error');
    $('fillState').textContent=controller.signal.aborted?'已取消 · 已提交的批次保留，可重新匯入去重':
      (e as Error).message+(e instanceof UnwrittenError?' · 本次未寫入任何資料':' · 已提交的批次保留，可重新匯入去重');
  }finally{
    archive.importer=null;$('cancelImport').hidden=true;
    $('importAgent').disabled=$('fillRecent').disabled=$('importDaily').disabled=false;await refreshArchive();
  }
}
$('sampleDay').hidden=!midnightSample.length;
$('sampleDay').onclick=()=>fillArchive(async()=>{
  const added=await storeRows('ETHUSDT',midnightSample.map(row=>tradeRow(...row)));
  setBounds('ETHUSDT',1758585540000,1758585659999);
  $('fillState').textContent='永續跨日範例 · '+num(midnightSample.length)+' 筆中新增 '+num(added)+' 筆 · 按載入區間回放';
});
$('cancelImport').onclick=()=>archive.importer?.abort();
$('fillRecent').onclick=()=>fillArchive(async signal=>{
  const symbol=$('fillSymbol').value;
  const result=await recentTrades(symbol,signal);
  if(result.first!=null)setBounds(symbol,result.first,result.last!);
  $('fillState').textContent=symbol+' · 新增 '+num(result.added)+' 筆 · 不含深度'+tradeGapText(result.gap);
});
$('importDaily').onclick=()=>$('zipInput').click();
$('zipInput').onchange=e=>{
  const input=e.target as HTMLInputElement,files=[...input.files!];input.value='';
  if(!files.length)return;
  fillArchive(async signal=>{
    let total=0;
    for(const file of files){
      signal.throwIfAborted();
      const result=await ingestDaily(file,signal,(n,added)=>{
        $('fillState').textContent=file.name+' · 已讀 '+num(n)+' · 新增 '+num(added);
      });
      total+=result.added;
    }
    $('fillState').textContent=files.length+' 個檔 · 共新增 '+num(total)+' 筆';
    $('archiveStart').value=$('archiveEnd').value='';
  });
};
function tradeGapText(h:TradeHole|null){
  return h?' · 近期回補未涵蓋 '+num(h.count)+' 筆（'+fullUtc(h.from)+' – '+fullUtc(h.to)+' UTC），可匯入日檔核對':'';
}
function recLabel(){
  if(!archive.running)return;
  $('recState').textContent=archive.writers.map(w=>w.symbol+' '+w.state+' · '+num(w.trades)+' 筆 / '+num(w.frames)+' 幀'+(w.hole??'')).join('　');
}
function startWriter(symbol:string){
  const w:ArchiveWriter={symbol,state:'同步中',trades:0,frames:0,work:Promise.resolve(),pending:0};
  let last=0,book:PerpetualBook|null=null,failed=false,lastPoll=0;
  // The archive stores raw futures IDs only. Never mix aggregate stream
  // IDs with imported trades. Poll /trades only during explicit recording.
  function pollRaw(){
    if(w.polling)return;
    lastPoll=Date.now();
    w.polling=recentTrades(symbol).then(({added,gap})=>{w.trades+=added;if(gap)w.hole=tradeGapText(gap);recLabel()})
      .catch(()=>{w.state='錄製中 · 近期回補失敗';recLabel()}).finally(()=>{w.polling=null});
  }
  function fail(e:unknown){
    if(failed)return;
    failed=true;w.stop?.();w.state='錄製失敗 · '+(e as Error).message;recLabel();
  }
  const capture:PerpetualCapture={
    ready(b:PerpetualBook){
      book=b;last=0;w.state='錄製中';recLabel();
      pollRaw();
    },
    tick(b:PerpetualBook,ms:number){
      if(ms-lastPoll>=2000)pollRaw();
      if(ms-last<1000)return;
      const frames:BookFrame[]=[];
      if(ms-last>=1000){
        last=ms;
        const mid=Math.floor(b.bbo.B),low=Math.max(b.low,mid-40),high=Math.min(b.high,mid+41);
        const levels=[...b.levels].filter(([k])=>+k.slice(1)>=low&&+k.slice(1)+1<=high).map(([k,v]):[string,number]=>[k,v.size]);
        frames.push({ms,bid:b.bbo.B,ask:b.bbo.A,low,high,levels});
      }
      capture.flush(b,frames);
    },
    flush(b:PerpetualBook|null,frames=[]){
      if(b){b.trades.length=0;b.flow=new Flow()}
      if(!frames.length||failed)return;
      if(w.pending>=12){fail(Error('寫入積壓，請釋放空間'));return}
      w.pending++;
      w.work=w.work.then(async()=>{
        await storeRows(symbol,[],frames);
        w.frames+=frames.length;recLabel();
      }).catch(fail).finally(()=>w.pending--);
    }
  };
  w.stop=streamPerpetual((_,msg)=>{w.state=msg;recLabel()},symbol,capture);
  w.finish=async()=>{w.stop!();capture.flush(book);await Promise.all([w.work,w.polling]);await recentTrades(symbol).catch(()=>{w.state="最後回補失敗"})};
  return w;
}
async function recordToggle(){
  const btn=$('recordBtn');
  btn.disabled=true;
  try{
    if(archive.running){
      await Promise.all(archive.writers.map(w=>w.finish!()));
      archive.running=false;btn.textContent='開始錄製';
      $('recState').textContent=archive.writers.map(w=>w.symbol+' '+(w.state.includes('失敗')?w.state:'已停止')+' · '+num(w.trades)+' 筆 / '+num(w.frames)+' 幀'+(w.hole??'')).join('　');
      $('archiveStart').value=$('archiveEnd').value='';
    }else{
      const symbols=markets.filter((s,i)=>$(i?'recETH':'recBTC').checked);
      if(!symbols.length)throw Error('請至少選一個商品');
      await openStore();
      archive.writers=symbols.map(startWriter);archive.running=true;
      btn.textContent='停止並寫入';recLabel();
    }
    $('recBTC').disabled=$('recETH').disabled=archive.running;
    for(const el of [btn,$('archiveToggle')])el.classList.toggle('recording',archive.running);
    $('archiveToggle').textContent=archive.running?'● 錄製中 · 行情庫':'行情庫';
    await refreshArchive();
  }catch(e){archiveMsg((e as Error).message,true)}
  finally{btn.disabled=false}
}
$('recordBtn').onclick=recordToggle;
window.addEventListener('beforeunload',e=>{if(archive.running||archive.importer){e.preventDefault();e.returnValue=true}});
window.addEventListener('pagehide',()=>{for(const w of archive.writers)w.finish!()});
/** Starts a load and replaces any earlier one. Until it commits, the page on screen stays as it was. */
function beginLoad(outer?:AbortSignal){
  archive.loader?.abort();
  const loader=archive.loader=new AbortController(),token=++archive.token,pages=archive.pages;
  archive.loading=true;stop();
  const cancel=()=>loader.abort();
  if(outer?.aborted)cancel();else outer?.addEventListener('abort',cancel,{once:true});
  // Most pages are ready before this shows.
  const notice=setTimeout(()=>{$('archiveLoad').hidden=false},200);
  const job={
    signal:loader.signal,
    // connect() moves the token and other sources replace the pages. Either makes this load stale.
    cancelled(){
      if(token!==archive.token||pages!==archive.pages)loader.abort();
      return loader.signal.aborted;
    },
    check(){if(job.cancelled())throw loader.signal.reason},
    end(){
      clearTimeout(notice);outer?.removeEventListener('abort',cancel);
      if(archive.loader!==loader)return;
      archive.loader=null;archive.loading=false;$('archiveLoad').hidden=true;
    }
  };
  return job;
}
$('archiveCancel').onclick=()=>{archive.loader?.abort();archiveMsg('已取消載入，保留原圖')};
/** Resolves to true once the page is on screen. next replaces the loaded range together with its first page. */
async function showPage(index:number,resume=false,fromEnd=false,target:number|null=null,next:ArchiveSession|null=null,job?:ReturnType<typeof beginLoad>){
  const session=next??archive,page=session.pages[index];
  if(!page||!next&&archive.loading)return false;
  // A loaded day supplies DayPages. Database pages are lists of blocks.
  const slice=page as DayPage,day=session.day;
  job??=beginLoad();
  try{
    const l2=day?.depth?.incremental?day.depth.segment(slice.start,slice.end):null;
    const chunks:HistoryChunk[]=next?.chunks??(day?[{start:slice.start,end:slice.end,trades:slice.trades(),frames:l2?.frames??(day.depth as SampledDepth|undefined)?.frames(slice.start,slice.end)??[]}]:
      await loadBlocks(page as BlockPage,session.from!,session.to!,job.signal));
    job.check();
    if(!chunks.length)throw Error('區間內沒有資料');
    const book=await HistoryBook.build(chunks,job.check,target??(fromEnd?Infinity:-Infinity));
    job.check();
    if(day){
      if(l2)book.l2=l2;
      let prior:(Trade|Tick)[]=[];
      for(let i=index-1;i>=0&&day.pages[i].end>=slice.start-30000;i--){
        prior=day.pages[i].trades().filter(t=>t.ms>=slice.start-30000).concat(prior as Tick[]);
      }
      book.reactionTrades=prior.concat(book._trades);
    }
    book.fullDay=!!day;book.previousVolume=page.previousVolume;book.previousCvd=page.previousCvd;
    book.seek(book.time);
    // Nothing below waits, so symbol, pages and book always change together.
    if(next){
      if(archived)saveDesk();
      const {symbol,pages,from,to}=next;
      Object.assign(archive,{symbol,pages,from,to,day});
      if(!day){
        archiveMsg('已分成 '+pages.length+' 個回放段，累積成交量與 CVD 跨段延續。');
        archiveVisible(false);
      }
    }
    archive.index=index;
    if(!archived||next){
      $('savedSource').textContent=archive.symbol+(day?' · 整日回放':' · 本機回放');
      $('source').value='saved';connect(book);
    }else{
      resetFootprint();pan=0;cursor=picked=pinned=focused=null;r=book;
      $('pos').min=String(book.start);$('pos').max=String(book.end);draw();
    }
    $('pageState').textContent=archive.symbol+' · '+(index+1)+' / '+archive.pages.length+' 段 · '+fullUtc(book.start)+' – '+fullUtc(book.end)+' UTC';
    $('prevPage').disabled=!index;$('nextPage').disabled=index===archive.pages.length-1;
    $('play').textContent=book.time===book.end?'↺ 重播':'▶ 播放';
    if(resume){
      playing=true;lastTime=performance.now();$('play').textContent='Ⅱ 暫停';anim=requestAnimationFrame(animate);
    }
    return true;
  }catch(e){
    if(!job.cancelled()){archiveMsg((e as Error).message,true);archiveVisible(true)}
    return false;
  }finally{job.end()}
}
$('loadArchive').onclick=async()=>{
  const symbol=$('archiveSymbol').value;
  const from=Date.parse($('archiveStart').value+'Z'),to=Date.parse($('archiveEnd').value+'Z');
  if(!(to>from))return archiveMsg('請選擇有效的 UTC 起訖範圍',true);
  const job=beginLoad();
  archiveMsg('正在載入 '+symbol+'…');
  try{
    const blocks=(await listBlocks(symbol,from,to)).filter(b=>b.end>=from&&b.start<to);
    job.check();
    if(!blocks.length)throw Error('指定範圍沒有已儲存資料');
    const pages=pageBlocks(blocks);
    const chunks=await loadBlocks(pages[0],from,to,job.signal);
    job.check();
    if(!chunks.length)throw Error('指定範圍沒有已儲存資料');
    // Prefix totals exclude any trades preceding the requested lower boundary.
    let volume=0,delta=0;
    for(const [i,page] of pages.entries()){
      page.previousVolume=volume;page.previousCvd=delta;
      if(i===0){
        for(const chunk of chunks)for(const t of chunk.trades){volume+=t.qty;delta+=sideDelta(t)}
      }else for(const info of page){volume+=info.volume;delta+=info.delta}
    }
    await showPage(0,false,true,null,{symbol,pages,from,to,day:null,chunks},job);
  }catch(e){if(!job.cancelled())archiveMsg((e as Error).message,true)}
  finally{job.end()}
};
$('prevPage').onclick=()=>showPage(archive.index-1,false,true);
$('nextPage').onclick=()=>showPage(archive.index+1,false,true);
$('exitArchive').onclick=()=>{$('source').value=contract===builtIn?(events.length?'cme':'continuous'):contract.key!;connect()};
function archiveStep(ms:number){
  if(!archived||r.month||onlineActive()||ms>=r.start!&&ms<=r.end!)return jump(ms);
  if(dayActive())return daySeek(Math.max(archive.day!.dayMs,Math.min(archive.day!.dayMs+DAY-1,ms)));
  const idx=(archive.pages as BlockPage[]).findIndex(page=>page.at(-1)!.end>=ms);
  const i=idx<0?archive.pages.length-1:idx;
  if(i===archive.index)return jump(ms);
  return showPage(i,false,false,ms);
}
function archiveClock(){
  if(dayActive())dayClock();
  if(r.month){$('time').textContent=fullUtc(r.time)+' UTC'+(r.waiting?' · 等待逐筆':' · '+num(r.pos)+' 筆');$('pos').value=String(r.time);return}
  $('pos').value=String(r.time);
  $('time').textContent=fullUtc(r.time)+' UTC';
  $('snapshotState').textContent=onlineActive()||dayActive()&&!archive.day!.depth?'原始逐筆 · 無深度':r.hasDepth?(r.l2?'L2 更新 · ':'取樣深度 · ')+(r.time-r.frameTime!)+' ms':'只有成交 · 此刻無有效深度';
}
