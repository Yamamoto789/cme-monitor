// Run against an isolated disposable browser profile. No network without --binance.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
async function main(){
  const net=process.argv.includes('--binance'),browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const p=await browser.newPage({offline:!net,viewport:{width:1420,height:960}});
    const errors=[];p.on('pageerror',e=>errors.push(String(e)));
    await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    await p.click('#coreToggle'); // Exercise the expanded workspace.
    p.setDefaultTimeout(8000);
    await p.click('#archiveToggle');
    const data=await p.evaluate(async()=>{
      const start=Date.UTC(2025,8,22,23,59,40);
      const trades=Array.from({length:33001},(_,i)=>tradeRow(start+i,i+1,'4000.02','.03',!!(i%2)));
      const count=await storeRows('ETHUSDT',trades);
      const duplicate=await storeRows('ETHUSDT',trades.slice(-90));
      await storeRows('ETHUSDT',[],[{ms:start,bid:4000.02,ask:4000.03,low:3960,high:4040,levels:[['B4000',3000],['A4000',9000]]}]);
      const blocks=await listBlocks('ETHUSDT');
      return {count,duplicate,start,summary:summarizeBlocks(blocks),pages:pageBlocks(blocks).length};
    });
    assert.deepEqual(data.summary,{total:33001,frames:1,missing:0});
    assert.equal(data.duplicate,0);assert.equal(data.pages,2);
    await p.reload();await p.click('#archiveToggle');await p.waitForFunction(()=>archive.days?.length===2);
    await p.selectOption('#archiveSymbol','ETHUSDT');
    await p.fill('#archiveStart','2025-09-22T23:59:40');await p.fill('#archiveEnd','2025-09-23T00:01');
    await p.click('#loadArchive');await p.waitForFunction(()=>archived&&!archive.loading);
    assert(await p.evaluate(()=>!r.hasDepth&&r.bbo.B===null));
    await p.focus('#pos');await p.keyboard.press('Home');
    assert(await p.evaluate(()=>r.hasDepth&&r.bbo.B===4000.02&&r.trades.length===1));
    await p.selectOption('#speed','120×');await p.click('#play');
    await p.waitForFunction(()=>archive.index===1&&!archive.loading&&!playing);
    assert(await p.evaluate(()=>r.time===r.end&&dateUtc(r.time)==='2025-09-23'&&!r.hasDepth&&
      r.volume===33001*3000000&&r.cvd===3000000&&[...layers.series.values()].at(-1).close===3000000));
    await p.click('#prevPage');await p.waitForFunction(()=>archive.index===0&&!archive.loading);
    await p.click('#exitArchive');assert(await p.evaluate(()=>!archived&&!live&&r===replay));
    await p.click('#archiveToggle');
    await p.evaluate(async()=>{await deleteDay('ETHUSDT',Date.UTC(2025,8,22));await deleteDay('ETHUSDT',Date.UTC(2025,8,23));await refreshArchive()});
    assert.equal(await p.evaluate(()=>archive.days.length),0);
    if(await p.isVisible('#sampleDay')){
      await p.click('#sampleDay');await p.waitForFunction(()=>!archive.importer&&archive.days.length===2);
      await p.click('#loadArchive');await p.waitForFunction(()=>archived&&!archive.loading);
      assert(await p.evaluate(()=>r.tradeCount===1396&&r.volume===23426820000&&r.cvd===-9732340000&&!r.hasDepth));
      await p.click('#exitArchive');await p.click('#archiveToggle');
      await p.evaluate(async()=>{for(const d of archive.days)await deleteDay(d.symbol,d.day);await refreshArchive()});
    }
    if(net){
      await p.click('#fillRecent');
      await p.waitForFunction(()=>!archive.importer&&archive.days?.length===1,null,{timeout:30000});
      await p.check('#recETH');await p.click('#recordBtn');
      await p.waitForFunction(()=>archive.running&&archive.writers.every(w=>w.frames>=6&&w.trades>0),null,{timeout:45000});
      await p.click('#recordBtn');await p.waitForFunction(()=>!archive.running&&!$('recordBtn').disabled);
      const check=await p.evaluate(async()=>Promise.all(markets.map(async symbol=>{
        const blocks=await listBlocks(symbol);
        const book=new HistoryBook(await loadBlocks(blocks,0,Date.now()+30000));book.seek(book.end);
        return {symbol,...summarizeBlocks(blocks),frames:book.frames,tradeCount:book.tradeCount};
      })));
      console.log(check);
      for(const b of check){assert(b.total>=1000&&b.frames>=6);assert.equal(b.tradeCount,b.total)}
      await p.context().setOffline(true);await p.reload();await p.click('#archiveToggle');
      await p.waitForFunction(()=>archive.days?.length>=2);
      await p.click('#archiveDays button[data-day]');await p.click('#loadArchive');await p.waitForFunction(()=>archived);
      assert(await p.evaluate(()=>r.tradeCount>0&&r.frames>0));
    }
    assert.deepEqual(errors,[]);console.log('PASS: database, deduplication, cross-day pagination, expiry, seek, reload and replay');
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
