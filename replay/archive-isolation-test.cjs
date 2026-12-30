// Synthetic checks of the local archive: market isolation on import, and cancellable loads.
// Runs the compiled classic scripts in a VM with an in-memory IndexedDB. No browser, network or real data.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {gzipSync}=require('node:zlib');

const later=fn=>setImmediate(fn);
/** Only the parts of IndexedDB that store.js uses. Each request completes in its own task. */
function memoryDatabase(tables={data:new Map(),info:new Map()}){
  const text=key=>JSON.stringify(key);
  const inside=(key,{low,high,openHigh})=>key[0]===low[0]&&key[1]>=low[1]&&(openHigh?key[1]<high[1]:key[1]<=high[1]);
  const stats={reads:0,writes:0};
  const db={close(){},transaction(){
    const queue=[],tx={error:null};let state='open';
    const run=()=>{
      if(state!=='open')return;
      const job=queue.shift();
      if(!job){state='done';tx.oncomplete?.();return}
      job.req.result=job.work();job.req.onsuccess?.();later(run);
    };
    const request=work=>{const req={};queue.push({req,work});return req};
    tx.abort=()=>{
      if(state!=='open')throw new DOMException('finished','InvalidStateError');
      state='aborted';tx.error=new DOMException('aborted','AbortError');
      for(const {req} of queue){req.error=tx.error;req.onerror?.()}
      tx.onabort?.();
    };
    tx.objectStore=name=>({
      get:key=>request(()=>{stats.reads++;return structuredClone(tables[name].get(text(key))?.value)}),
      getAll:range=>request(()=>[...tables[name].values()].filter(x=>inside(x.key,range))
        .sort((a,b)=>a.key[1]-b.key[1]).map(x=>structuredClone(x.value))),
      put:(value,key)=>request(()=>{stats.writes++;tables[name].set(text(key),{key,value:structuredClone(value)})}),
      delete:range=>request(()=>{for(const [k,x] of tables[name])if(inside(x.key,range))tables[name].delete(k)})
    });
    later(run);
    return tx;
  }};
  return {tables,stats,indexedDB:{open(name){
    assert.equal(name,'CME-Monitor-USD-M');
    const req={result:db};later(()=>req.onsuccess());return req;
  }}};
}
/** One page load. Reusing the database is a reload of the same browser profile. */
function openPage(database){
  const nodes=new Map();
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,{id,value:'',textContent:'',innerHTML:'',hidden:true,disabled:false,
      classes:new Set(),setAttribute(){},click(){this.onclick?.()},
      classList:{toggle(name,on){on?node(id).classes.add(name):node(id).classes.delete(name)},
        remove(name){node(id).classes.delete(name)},add(name){node(id).classes.add(name)}}});
    return nodes.get(id);
  };
  const context=vm.createContext({$:node,indexedDB:database.indexedDB,performance,MessageChannel,AbortController,AbortSignal,
    DOMException,DecompressionStream,TextDecoderStream,setTimeout,clearTimeout,structuredClone,
    IDBKeyRange:{bound:(low,high,_,openHigh=false)=>({low,high,openHigh})},
    navigator:{},window:{addEventListener(){}},confirm:()=>true,requestAnimationFrame:()=>0,
    fetch(){throw Error('network used')},console});
  const read=name=>fs.readFileSync(__dirname+'/'+name+'.js','utf8');
  vm.runInContext(`
    const events=[],midnightSample=[],builtIn={key:'cme'},contract=builtIn,replay={start:0,end:0,time:0};
    let r=replay,live=false,playing=false,anim=0,lastTime=0,pan=0,cursor=null,picked=null,pinned=null,focused=null,draws=0;
    const num=String,stamp=String,column=()=>'',empty=()=>'',sideDelta=t=>t.side==='B'?t.qty:t.side==='A'?-t.qty:0;
    const stop=()=>{playing=false},draw=()=>{draws++},animate=()=>{},saveDesk=()=>{},resetFootprint=()=>{};
    const onlineVisible=()=>{},onlineActive=()=>archived&&!!r.interval,dayActive=()=>archived&&!!r.fullDay;
    // The same archive bookkeeping as connect() in app.ts.
    function connect(book){
      if(!(book instanceof HistoryBook)){book=null;archive.token++;archive.pages=[];archive.index=-1}
      archived=!!book;r=book||replay;
    }
    ${read('flow')}
    ${read('history')}
    ${read('store')}
    ${read('archive')}
    ${read('agent')}
  `,context);
  return {node,run:code=>vm.runInContext(code,context),context};
}

const BASE=Date.UTC(2026,0,5,12);
const row=(symbol,rows,kind='trades')=>JSON.stringify({symbol,[kind]:rows});
const book=(ms,bid)=>({ms,bid:bid+.25,ask:bid+.5,low:bid-40,high:bid+41,levels:[['B'+bid,1000],['A'+(bid+1),2000]]});
function recording(header,lines,records){return [header,...lines,JSON.stringify({records})].join('\n')+'\n'}
const file=(name,body)=>new File([body],name);
const lines=[row('BTCUSDT',[[BASE,1,100.5,5],[BASE+10,2,101.5,-2]]),row('BTCUSDT',[book(BASE+5,100)],'frames'),
  row('ETHUSDT',[[BASE+20,1,50.5,7]])];
const perpetual=file('um.cmerec',gzipSync(recording('CME-Monitor/UM/1',lines,4)));
// Same symbols, times and ids, but spot prices and sizes.
const spot=file('spot.cmerec',gzipSync(recording('CME-Monitor/1',[row('BTCUSDT',[[BASE,1,900.5,99],[BASE+30,3,901.5,99]])],2)));

async function settle(page,busy){
  const until=Date.now()+20000;
  while(page.run(busy)){assert(Date.now()<until,'timed out: '+busy);await new Promise(later)}
}
async function importFiles(page,...files){
  page.node('agentFile').onchange({target:{files,value:'x'}});
  await settle(page,'!!archive.importer');
  await new Promise(resolve=>setTimeout(resolve,5));
  return page.node('fillState').textContent;
}
const contents=database=>JSON.stringify([...database.tables.info.values()].map(x=>x.value));

async function importChecks(){
  const database=memoryDatabase();
  let page=openPage(database);
  // Every refusal names its reason and leaves the database untouched.
  const refused=[
    [spot,/spot\.cmerec · 這是現貨錄製檔（CME-Monitor\/1），已辨識現貨檔頭.*需要 CME-Monitor\/UM\/1.*不能混算/],
    [file('v2.cmerec',gzipSync(recording('CME-Monitor/UM/2',lines,4))),/永續錄製檔的版本 2 尚未支援.*需要 CME-Monitor\/UM\/1/],
    [file('s9.cmerec',gzipSync(recording('CME-Monitor/9',lines,4))),/現貨錄製檔的未知版本 9/],
    [file('cm.cmerec',gzipSync(recording('CME-Monitor/CM/1',lines,4))),/未知市場 CM/],
    [file('text.cmerec',gzipSync('hello\nworld\n')),/無法辨識檔頭/],
    [file('raw.cmerec','CME-Monitor/UM/1\n'),/檔案損壞或不完整 · 無法解壓縮/],
    [file('empty.cmerec',gzipSync('')),/檔案損壞或不完整 · 沒有內容/]
  ];
  for(const [input,expected] of refused){
    const said=await importFiles(page,input);
    assert.match(said,expected);assert.match(said,/本次未寫入任何資料$/);
    assert(page.node('fillState').classes.has('error'));
    if(input!==spot)assert.doesNotMatch(said,/這是現貨錄製檔/);
  }
  assert.match(await importFiles(page,perpetual,spot),/spot\.cmerec · 這是現貨錄製檔/,'a mixed choice is refused as a whole');
  assert.equal(database.stats.writes,0);

  assert.match(await importFiles(page,perpetual),/新增 3 筆成交 · 讀取 1 張快照/);
  assert(!page.node('fillState').classes.has('error'));
  const stored=contents(database);
  assert.match(await importFiles(page,perpetual),/新增 0 筆成交/,'ids deduplicate');
  assert.equal(contents(database),stored);

  // Damage found after the header keeps earlier batches, and says so.
  const broken=[
    [recording('CME-Monitor/UM/1',lines,5),/結尾筆數不符/],
    [['CME-Monitor/UM/1',...lines].join('\n')+'\n',/缺少結尾筆數/],
    [recording('CME-Monitor/UM/1',lines,4).slice(0,-1),/最後一行未寫完/],
    [recording('CME-Monitor/UM/1',lines,4)+lines[0]+'\n',/結尾後仍有資料/],
    [recording('CME-Monitor/UM/1',[...lines,'{"symbol":'],4),/第 5 行不是有效 JSON/]
  ];
  for(const [body,expected] of broken){
    const said=await importFiles(page,file('broken.cmerec',gzipSync(body)));
    assert.match(said,/^broken\.cmerec · 檔案損壞或不完整/);assert.match(said,expected);assert.match(said,/已提交的批次保留/);
    assert.equal(contents(database),stored);
  }

  // Reopen. A spot file with the same symbol still changes nothing.
  page=openPage(database);
  assert.match(await importFiles(page,spot),/這是現貨錄製檔/);
  assert.equal(contents(database),stored);
  page.node('archiveSymbol').value='BTCUSDT';
  page.node('archiveStart').value='2026-01-05T12:00:00';page.node('archiveEnd').value='2026-01-05T12:01:00';
  page.node('loadArchive').onclick();await settle(page,'archive.loading');
  assert.deepEqual({...page.run('({archived,n:r.tradeCount,volume:r.volume,cvd:r.cvd,first:r._trades[0].exact,frames:r.frames})')},
    {archived:true,n:2,volume:7,cvd:3,first:100.5,frames:1});
  return database;
}

async function loadChecks(){
  const database=memoryDatabase(),page=openPage(database);
  // Two pages for BTC, one for ETH, with depth dense enough to need many slices.
  page.context.fill=async(symbol,price,seconds)=>{
    for(let at=0;at<seconds;at+=60){
      const trades=[],frames=[];
      for(let i=0;i<60;i++){
        const ms=BASE+(at+i)*1000,levels=[];
        for(let n=0;n<20;n++)trades.push({ms:ms+n*40,id:(at+i)*20+n,exact:price+.5,qty:1+(n+i)%3,side:n%3?'B':'A'});
        for(let p=price-40;p<price+41;p++)levels.push([(p<price?'B':'A')+p,1+(p*7+(at+i)*13)%97]);
        frames.push({ms,bid:price-.5,ask:price+.5,low:price-40,high:price+41,levels});
      }
      await page.context.storeRows(symbol,trades,frames);
    }
  };
  page.run('globalThis.storeRows=storeRows');
  await page.context.fill('BTCUSDT',1000,1500);
  await page.context.fill('ETHUSDT',300,240);
  const choose=symbol=>{
    page.node('archiveSymbol').value=symbol;
    page.node('archiveStart').value='2026-01-05T12:00:00';page.node('archiveEnd').value='2026-01-05T13:00:00';
    page.node('loadArchive').onclick();
  };
  const shown=()=>({...page.run('({symbol:archive.symbol,index:archive.index,pages:archive.pages.length,price:r._trades?.[0].price,loading:archive.loading,archived})')});
  // Pauses the build at its nth check, the only place it can be cancelled.
  page.run(`globalThis.hook=null;const build=HistoryBook.build;
    HistoryBook.build=(chunks,check,time)=>{let n=0;return build(chunks,()=>{hook?.(n++);check()},time)}`);
  const during=action=>new Promise(resolve=>{page.context.hook=n=>{if(n===2){page.context.hook=null;action();resolve()}}});

  // Cancel the first load: nothing is shown and nothing is labelled.
  let point=during(()=>page.node('archiveCancel').onclick());
  choose('BTCUSDT');await point;await settle(page,'archive.loading');
  assert.deepEqual(shown(),{symbol:undefined,index:-1,pages:0,price:undefined,loading:false,archived:false});
  assert.match(page.node('archiveNote').textContent,/已取消載入/);
  assert(page.node('archiveLoad').hidden);

  choose('BTCUSDT');await settle(page,'archive.loading');
  const btc=shown();
  assert.equal(btc.symbol,'BTCUSDT');assert(btc.pages>1);assert.equal(btc.price,1000);

  // Cancel a switch to ETH: the BTC book keeps its own symbol and pages.
  point=during(()=>page.node('archiveCancel').onclick());
  choose('ETHUSDT');await point;await settle(page,'archive.loading');
  assert.deepEqual(shown(),btc);assert.equal(page.run('coin()'),'BTCUSDT');

  // Cancel while blocks are still being read: the queued reads are dropped.
  const before=database.stats.reads;
  choose('BTCUSDT');
  while(database.stats.reads===before)await new Promise(later);
  page.node('archiveCancel').onclick();await settle(page,'archive.loading');
  assert(database.stats.reads-before<10,'queued reads continue');
  assert.deepEqual(shown(),btc);

  // Choose ETH while BTC is indexing: only ETH may appear.
  point=during(()=>choose('ETHUSDT'));
  choose('BTCUSDT');await point;await settle(page,'archive.loading');
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.deepEqual(shown(),{symbol:'ETHUSDT',index:0,pages:1,price:300,loading:false,archived:true});

  // Leave the archive while a page is indexing: the late page must not return.
  choose('BTCUSDT');await settle(page,'archive.loading');
  point=during(()=>page.node('exitArchive').onclick());
  page.node('nextPage').onclick();await point;await settle(page,'archive.loading');
  assert.deepEqual([page.run('archived'),page.run('r===replay'),page.run('archive.index')],[false,true,-1]);

  // Rewind across pages: totals stay continuous and match a direct sum.
  choose('BTCUSDT');await settle(page,'archive.loading');
  const totals=()=>({...page.run('({volume:r.volume,cvd:r.cvd,start:r.start,end:r.end,frames:r.frames,bid:r.bbo.B})')});
  const first=totals();
  page.node('nextPage').onclick();await settle(page,'archive.loading');
  const second=totals();
  page.run('r.seek(r.start-1)');
  assert(page.run('r.volume')>=first.volume);
  page.node('prevPage').onclick();await settle(page,'archive.loading');
  assert.deepEqual(totals(),first);
  let volume=0,cvd=0;
  for(const {value} of database.tables.info.values())if(value.symbol==='BTCUSDT'&&value.start<=second.end){volume+=value.volume;cvd+=value.delta}
  assert.deepEqual([second.volume,second.cvd],[volume,cvd]);
}
(async()=>{
  await importChecks();
  await loadChecks();
  console.log('archive isolation: ok (market refusal, damage, dedup, reopen, cancel, switch, rewind)');
})().catch(e=>{console.error(e);process.exitCode=1});
