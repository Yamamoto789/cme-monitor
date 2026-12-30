// Times archive loading in a real browser: node replay/history-browser-test.cjs [page.html] [--json] [--slow]
// --slow makes the processor four times slower. Run it alone, other work distorts the times.
// Uses a throwaway Chrome profile with every host blocked, and synthetic data in that profile's own database.
// Without a page it assembles one from view.html and the compiled scripts, as pack-ui.mjs does.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {pathToFileURL}=require('node:url');

const chrome=process.env.CME_CHROME||['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);
assert(chrome,'Set CME_CHROME to a Chrome or Chromium program');
const dir=mkdtempSync(join(tmpdir(),'cme-history-'));
function assemble(){
  const read=name=>readFileSync(join(__dirname,name),'utf8');
  const html=read('view.html').replace('/* IDENTIFY STYLES */',()=>read('identify.css'))
    .replace('/* TERMINAL STYLES */',()=>read('terminal.css'))
    .replace(/^\/\* ([A-Z0-9-]+) \*\/$/gm,(_,name)=>read(name.toLowerCase()+'.js'))
    .replace('/* EVENTS */','[]').replace('/* MIDNIGHT */','[]');
  const path=join(dir,'page.html');writeFileSync(path,html);return path;
}
/** Runs inside the page. */
async function measure(){
  const BASE=Date.UTC(2026,0,5,12),sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const settled=async()=>{while(archive.loading)await sleep(5)};
  // Prices wander, so depth levels keep changing. seconds stays below one page (5 minutes).
  async function fill(symbol,seconds,perSecond,price){
    for(let at=0;at<seconds;at+=15){
      const trades=[],frames=[];
      for(let i=at;i<at+15;i++){
        const ms=BASE+i*1000,mid=price+Math.round(20*Math.sin(i/9)),levels=[];
        for(let n=0;n<perSecond;n++)trades.push({ms:ms+Math.floor(n*1000/perSecond),id:i*perSecond+n,exact:mid+n%7,qty:1000+n,side:n%3?'B':'A'});
        for(let p=mid-40;p<mid+41;p++)levels.push([(p<mid?'B':'A')+p,1+(p*7+i*13)%97]);
        frames.push({ms,bid:mid-.5,ask:mid+.5,low:mid-40,high:mid+41,levels});
      }
      await storeRows(symbol,trades,frames);
    }
  }
  await fill('BTCUSDT',285,20,60000);   // ordinary: 5,700 trades, 285 snapshots
  await fill('ETHUSDT',285,100,3000);   // dense: 28,500 trades, close to the page limit
  // The most depth one page can hold is 1,200 snapshots. Four a second reaches it.
  function extreme(){
    const trades=[],frames=[];
    for(let i=0;i<30000;i++)trades.push({ms:BASE+i*10,id:i,price:100+i%9,exact:100+i%9,qty:1+i%50,side:i%3?'B':'A'});
    for(let i=0;i<1200;i++){
      const levels=[];for(let p=60;p<222;p++)levels.push([(p<141?'B':'A')+p,1+(p*7+i*13)%97]);
      frames.push({ms:BASE+i*250,bid:140.5,ask:141.5,low:60,high:222,levels});
    }
    return [{start:BASE,end:BASE+299999,trades,frames}];
  }
  // main() keeps sending real key presses. The delay is from the press until the page can handle it.
  let inputDelay=0;
  addEventListener('keydown',e=>{inputDelay=Math.max(inputDelay,performance.now()-e.timeStamp)},true);
  /** Longest stall seen by a stream of posted tasks, plus the browser's own long-task entries. */
  async function watch(work){
    const tasks=[],channel=new MessageChannel(),observer=new PerformanceObserver(list=>tasks.push(...list.getEntries()));
    observer.observe({type:'longtask'});
    let last=performance.now(),running=true,heap=0,stall=0;
    channel.port1.onmessage=()=>{
      const now=performance.now();stall=Math.max(stall,now-last);last=now;
      heap=Math.max(heap,performance.memory?.usedJSHeapSize??0);
      if(running)setTimeout(()=>channel.port2.postMessage(0),1);
    };
    channel.port2.postMessage(0);
    globalThis.gc?.();
    await sleep(60);tasks.length=stall=inputDelay=0;
    const before=performance.memory?.usedJSHeapSize??0,start=performance.now();
    await work();
    const ms=performance.now()-start;
    await sleep(80);running=false;observer.disconnect();channel.port1.close();
    const round=x=>Math.round(x*10)/10;
    return {ms:round(ms),stall:round(stall),input:round(inputDelay),longTasks:tasks.length,longest:round(Math.max(0,...tasks.map(t=>t.duration))),
      heapMB:round(Math.max(0,heap-before)/1048576)};
  }
  const median=rows=>Object.fromEntries(Object.keys(rows[0]).map(k=>[k,rows.map(r=>r[k]).sort((a,b)=>a-b)[rows.length>>1]]));
  const repeat=async(n,make)=>{const rows=[];for(let i=0;i<n;i++)rows.push(await watch(make()));return median(rows)};
  const result={};
  const ranges={ordinary:'BTCUSDT',dense:'ETHUSDT'};
  for(const [name,symbol] of Object.entries(ranges)){
    const blocks=await listBlocks(symbol),pages=pageBlocks(blocks);
    if(pages.length!==1)throw Error(name+' needs one page, got '+pages.length);
    const chunks=await loadBlocks(pages[0],0,BASE+DAY);
    result[name+' read']=await repeat(5,()=>()=>loadBlocks(pages[0],0,BASE+DAY));
    result[name+' index, at once']=await repeat(5,()=>async()=>{new HistoryBook(chunks).seek(Infinity)});
    if(HistoryBook.build)result[name+' index, sliced']=await repeat(5,()=>()=>HistoryBook.build(chunks,undefined,Infinity));
    const book=new HistoryBook(chunks);
    result[name+' seek start to end']=await repeat(5,()=>async()=>{book.seek(book.start);book.seek(book.end)});
    result[name+' whole load with drawing']=await repeat(5,()=>async()=>{
      setBounds(symbol,BASE,BASE+284999);$('loadArchive').click();await sleep(0);
      while(archive.loading||$('loadArchive').disabled)await sleep(1);
    });
    if(!archived||archive.symbol!==symbol||r.frames!==285)throw Error('Load failed: '+$('archiveNote').textContent);
    result[name+' draw']=await repeat(5,()=>async()=>{draw()});
  }
  const chunks=extreme();
  result['page limit index, at once']=await repeat(5,()=>async()=>{new HistoryBook(chunks).seek(Infinity)});
  if(HistoryBook.build){
    result['page limit index, sliced']=await repeat(5,()=>()=>HistoryBook.build(chunks,undefined,Infinity));
    // Cancel and switch through the real page.
    const label=()=>[archive.symbol,archive.pages.length,r._trades[0].price,r.volume].join('/');
    const shown=label();
    setBounds('BTCUSDT',BASE,BASE+284999);$('loadArchive').click();$('archiveCancel').click();await settled();
    if(label()!==shown)throw Error('Cancelling changed the page');
    setBounds('ETHUSDT',BASE,BASE+284999);$('loadArchive').click();
    setBounds('BTCUSDT',BASE,BASE+284999);$('loadArchive').click();await settled();await sleep(100);
    if(archive.symbol!=='BTCUSDT'||Math.abs(r._trades[0].price-60000)>50)throw Error('An older load replaced a newer one');
  }
  return result;
}
async function main(){
  const args=process.argv.slice(2),given=args.find(a=>!a.startsWith('--'));
  const page=given?resolve(given):assemble();
  const child=spawn(chrome,['--headless=new','--remote-debugging-pipe','--user-data-dir='+join(dir,'profile'),'--no-first-run',
    '--no-default-browser-check','--disable-extensions','--disable-background-networking','--disable-component-update','--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=127.0.0.1:9','--js-flags=--expose-gc','--enable-precise-memory-info',
    '--window-size=1480,980','about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const closed=new Promise(done=>child.once('exit',done));
  try{
    let id=0,buffer='';const waiting=new Map(),errors=[];
    child.stdio[4].setEncoding('utf8').on('data',text=>{
      const parts=(buffer+text).split('\0');buffer=parts.pop();
      for(const part of parts){
        const message=JSON.parse(part);
        if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.exception?.description);
        const wait=waiting.get(message.id);waiting.delete(message.id);
        if(wait)message.error?wait.reject(Error(message.error.message)):wait.resolve(message.result);
      }
    });
    closed.then(()=>{for(const wait of waiting.values())wait.reject(Error('Chrome closed'))});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
      waiting.set(++id,{resolve,reject});child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Runtime.enable',{},sessionId);
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId);
    const evaluate=async expression=>{
      const {result,exceptionDetails}=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId);
      if(exceptionDetails)throw Error(exceptionDetails.exception?.description??exceptionDetails.text);
      return result.value;
    };
    for(let i=0;!await evaluate("document.readyState==='complete'&&typeof HistoryBook==='function'");i++){
      assert(i<100,'Page did not start');await new Promise(done=>setTimeout(done,50));
    }
    if(args.includes('--slow'))await send('Emulation.setCPUThrottlingRate',{rate:4},sessionId);
    const key=type=>send('Input.dispatchKeyEvent',{type,key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16},sessionId).catch(()=>{});
    const typing=setInterval(()=>{key('rawKeyDown');key('keyUp')},9);
    const result=await evaluate('('+measure+')()').finally(()=>clearInterval(typing));
    if(args.includes('--json'))console.log(JSON.stringify(result));else console.table(result);
    assert.deepEqual(errors,[]);
    const sliced=result['page limit index, sliced'];
    if(sliced)assert(sliced.longest<result['page limit index, at once'].longest||!sliced.longTasks,'Slicing left a long task');
    console.log('history browser: ok');
  }finally{
    child.kill();await closed;
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});
