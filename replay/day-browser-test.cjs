// Optional: --network downloads the ETH example day. To test depth too,
// provide an original ETHUSDT.csv.gz from Tardis, 2025-09-01 book_snapshot_25.
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const assert=require('node:assert/strict');
async function main(){
  const btc=process.argv.some(s=>s.includes('BTCUSDT-trades-')),net=process.argv.includes('--network'),depth=process.argv.slice(2).find(s=>s.endsWith('.gz'));
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const page=await browser.newPage({offline:!net,viewport:{width:1490,height:1000}});
    const errors=[],sockets=[];
    page.on('pageerror',e=>{errors.push(String(e));console.error(e)});
    page.on('websocket',s=>sockets.push(s.url()));
    page.on('console',m=>{if(m.type()==='error')console.log('Browser error',m.text().slice(0,200))});
    await page.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    await page.click('#coreToggle'); // Exercise the expanded workspace.
    page.setDefaultTimeout(8000);
    const wait=async()=>{
      await page.waitForFunction(()=>!online.controller&&!archive.loading,null,{timeout:210000});
      const msg=await page.textContent('#onlineStatus');console.log(msg);
      assert(await page.evaluate(()=>dayActive()),msg);
    };
    await page.click('#onlineToggle');
    if(net)await page.click('#daySample');
    else{
      await page.selectOption('#onlineSymbol',btc?'BTCUSDT':'ETHUSDT');
      await page.fill('#dayDate','2025-09-01');
      const file=process.argv.find(s=>s.endsWith('.zip'));
      if(file)await page.setInputFiles('#dayFile',file);
      else{
        const rows=Array.from({length:96},(_,i)=>[200+i,'4391.40','0.5',0,(1756684800000+i*900000+900),!!(i%2)].join(','));
        await page.setInputFiles('#dayFile',{name:'ETHUSDT-trades-2025-09-01.csv',mimeType:'text/csv',buffer:Buffer.from(rows.join('\n'))});
      }
    }
    await wait();
    const full=await page.evaluate(()=>[r.volume,r.cvd,archive.day.count,archive.pages.length,archive.day.verified,r.time,r.tradeCount]);
    console.log('End',full);
    if(btc)assert.deepEqual(full.slice(0,3),[1605360219000,-98762017000,2729384]);
    else if(net||process.argv.some(s=>s.endsWith('.zip')))assert.deepEqual(full.slice(0,3),[544749388300000,-12975632900000,6589665]);
    else assert.deepEqual(full.slice(0,3),[4800000000,0,96]);
    assert.equal(full[4],net);assert.equal(full[5],1756771199999);
    assert(full[6]<=60000);
    if(full[2]===96){
      for(const [span,count] of [[900000,96],[3600000,24],[86400000,1]]){
        await page.selectOption('#span',String(span));
        assert.deepEqual(await page.evaluate(()=>[fp.bars.size,layers.series.size,layers.series.get(fp.g.now).close,
          [...fp.bars.values()].reduce((n,b)=>n+b.volume,0),fp.g.visible.reduce((n,b)=>n+b.volume,0)===layers.dist.total]),
          [count,count,0,4800000000,true]);
      }
      await page.selectOption('#daySelect','2');
      assert.deepEqual(await page.evaluate(()=>[layers.dist.total,layers.series.get(fp.g.now).close]),[150000000,50000000]);
      await page.click('#dayFirst');
      assert(await page.evaluate(()=>!fp.bars.size&&!layers.series.size&&!layers.dist.total));
      await page.selectOption('#span','5000');
    }
    await page.click('#dayFirst');
    assert(await page.evaluate(()=>archive.index===0&&r.time===1756684800000&&r.volume===0));
    await page.selectOption('#daySelect','2');
    assert(await page.evaluate(()=>r.cvd===archive.pages[3].previousCvd&&r.volume===archive.pages[3].previousVolume));
    await page.click('#prevPage');
    assert(await page.evaluate(()=>archive.index===1&&r.cvd===archive.pages[2].previousCvd));
    await page.evaluate(()=>{jump(r.end-50);$('play').click()});
    await page.waitForFunction(()=>archive.index===2&&playing);
    await page.evaluate(()=>stop());
    await page.fill('#dayTime','12:01:02');
    await page.locator('#dayTime').blur();
    assert.equal(await page.evaluate(()=>r.time),1756728062000);
    await page.evaluate(()=>{$('daySeek').value=1500;$('daySeek').dispatchEvent(new Event('change'))});
    if(depth){
      await page.setInputFiles('#depthFile',depth);await wait();
      const view=await page.evaluate(()=>[archive.day.depth?.rows,archive.day.depth?.kept,mode,r.bbo.B,r.bbo.A,r.frameTime,$('dom').querySelectorAll('tbody tr').length]);
      console.log('Depth',view);
      assert.deepEqual(view,[831148,86398,'heat',4391.39,4391.40,1756684801015,25]);
      assert(await page.evaluate(()=>r.flow.depth.size>0&&r._frames[r.frames-1].raw[3]===1090830000));
      assert(await page.evaluate(()=>{
        const c=$('chart'),ctx=c.getContext('2d'),pixels=ctx.getImageData(0,0,c.width,c.height).data;
        for(let i=0;i<pixels.length;i+=4)if(pixels[i]===255&&pixels[i+1]===236&&pixels[i+2]===167)return true;
        return false;
      }),'missing bright heat pixels');
      await page.evaluate(()=>jump(1756684800901));
      assert(await page.evaluate(()=>!r.hasDepth&&r.bbo.B===null&&!r.flow.depth.size));
      await page.evaluate(()=>jump(1756684800902));
      assert(await page.evaluate(()=>r.hasDepth&&r.bbo.B===4391.39&&r._frames[r.frames-1].raw[3]===1335300000));
      await page.click('#nextPage');assert(await page.evaluate(()=>r.hasDepth&&r.frames>0));
      await page.click('#dayLast');assert(await page.evaluate(()=>r.volume===archive.day.volume&&r.cvd===archive.day.cvd));
    }
    await page.setInputFiles('#depthFile',{name:'wrong.csv',mimeType:'text/csv',buffer:Buffer.from('wrong header\n')});
    await page.waitForFunction(()=>!online.controller);
    assert.match(await page.textContent('#onlineStatus'),/欄位不符/);
    assert(await page.evaluate(()=>dayActive()&&archive.day.count>0));
    assert.deepEqual(await page.evaluate(()=>indexedDB.databases()),[]);assert.deepEqual(sockets,[]);
    await page.click('#exitArchive');
    assert(await page.evaluate(()=>!archive.day&&!archive.pages.length&&r===replay&&$('dayNav').hidden));
    assert.deepEqual(errors,[]);console.log('PASS whole day, time, paging, no recording and release');
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
