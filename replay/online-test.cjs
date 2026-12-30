// Isolated profile. Use --binance to compare the last UTC midnight with official futures candles.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
async function main(){
  const real=process.argv.includes('--binance'),browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const p=await browser.newPage({viewport:{width:1440,height:960}});
    p.setDefaultTimeout(12000);
    const errors=[],requests=[],sockets=[];
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('websocket',s=>sockets.push(s.url()));
    p.on('request',req=>{if(req.url().startsWith('http'))requests.push(req.url())});
    await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    const midnight=Math.floor(Date.now()/86400000)*86400000-86400000;
    const start=midnight-60000,end=midnight+60000;
    const api='https://fapi.binance.com/fapi/v1/**';
    const data=Array.from({length:480},(_,i)=>({a:i+1,f:4*i,l:4*i+1,p:'4201',q:'1.3',m:i%3===1,T:start-120000+i*1000}));
    if(!real)await p.route(api,async route=>{
      const u=new URL(route.request().url()),q=u.searchParams;
      const json=data.filter(t=>t.T>=Number(q.get('startTime'))&&t.T<=Number(q.get('endTime')));
      await route.fulfill({json,headers:{'access-control-allow-origin':'*'}});
    });
    const done=()=>p.waitForFunction(()=>!online.controller,null,{timeout:65000});
    const load=async()=>{
      await p.click('#onlineGo');await done();
      assert.equal(await p.evaluate(()=>onlineActive()),true,await p.textContent('#onlineStatus'));
    };
    await p.click('#onlineToggle');
    assert.equal(requests.length,0);
    await p.selectOption('#onlineSymbol','ETHUSDT');
    await p.fill('#onlineFrom',new Date(start).toISOString().slice(0,19));await p.fill('#onlineTo',new Date(end).toISOString().slice(0,19));
    await load();
    const result=await p.evaluate(()=>({
      count:r.tradeCount,volume:r.volume,cvd:r.cvd,depth:r.hasDepth,
      match:r.trades.every((t,i,rows)=>!i||t.id===rows[i-1].id+1&&t.ms>=rows[i-1].ms),
      visible:fp.g.visible.length>0,chart:mode,stored:!!storageReady
    }));
    assert(result.match&&result.visible&&!result.depth&&!result.stored&&result.chart==='footprint'&&result.count>0);
    if(real){
      const bars=await p.evaluate(async start=>recentApi('klines?symbol=ETHUSDT&interval=1m&limit=2&startTime='+start,new AbortController().signal),start);
      assert.equal(bars.length,2);
      const sum=k=>bars.reduce((a,row)=>a+Math.round(Number(row[k])*1e8),0);
      assert.equal(result.volume,sum(5));assert.equal(result.cvd,2*sum(9)-sum(5));
    }else assert.deepEqual([result.count,result.volume,result.cvd],[120,15600000000,5200000000]);
    console.log('PASS',real?'Binance':'fixture',result);
    assert(!await p.isVisible('#mboRail'));
    assert(await p.evaluate(()=>coreMode()&&!focusDesk.state.items.length&&layers.dist.total>0&&[...layers.series.values()].at(-1).close===r.cvd));
    await p.click('#coreToggle');
    assert.deepEqual(await p.locator('#cards strong').allTextContents().then(vals=>vals.slice(1,3).map(Number)),[(result.volume+result.cvd)/200000,(result.volume-result.cvd)/200000]);
    assert.equal(await p.locator('#l2Tabs button:visible').count(),1);
    assert(await p.locator('#l2Table tr[data-at]').count()>0);
    await p.selectOption('#l2Reaction','5000');
    assert(await p.evaluate(()=>l2View.result.reactions.every(t=>t.due-t.ms===5000)));
    await p.click('#scanEvents');await p.waitForFunction(()=>!beh.running);
    assert(await p.evaluate(()=>beh.all!==null&&beh.kinds.length===4&&beh.all.every(e=>e.ms<=r.time)));
    const n=requests.length;
    await load();assert.equal(requests.length,n,'same window should hit the tab cache');
    await p.click('#back');await p.click('#next');
    await p.focus('#pos');await p.keyboard.press('End');
    // Move to the start, then drag beyond it to extend in place.
    await p.evaluate(()=>{setFpRight(fp.g.first,fp.g.width);refreshFp()});
    const canvas=p.locator('#fpChart');await canvas.scrollIntoViewIfNeeded();
    const box=await canvas.boundingBox();
    await p.mouse.move(box.x+80,box.y+75);await p.mouse.down();
    await p.mouse.move(box.x+340,box.y+75,{steps:4});await p.mouse.up();await done();
    const ext=await p.evaluate(()=>[r.interval.from,r.tradeCount,r.time===r.end,r._trades.every((t,i,a)=>!i||t.id===a[i-1].id+1),$('onlineStatus').textContent]);
    assert(ext[0]===start-120000&&ext[1]>result.count&&ext[2]&&ext[3],JSON.stringify(ext));
    console.log('PASS drag to extend',ext[1]);
    await p.click('#onlineLater');await done();
    assert.equal(await p.evaluate(()=>r.interval.from),end);
    if(real){
      await p.selectOption('#onlineSymbol','BTCUSDT');
      await p.click('#onlineRecent [data-min="5"]');await done();
      const btc=await p.evaluate(()=>[coin(),r.tradeCount,$('onlineStatus').textContent]);
      assert(btc[0]==='BTCUSDT'&&btc[1]>0,JSON.stringify(btc));console.log('PASS recent BTC',btc);
    }
    const before=await p.evaluate(()=>r.interval);
    await p.route(api,async route=>{await new Promise(resolve=>setTimeout(resolve,350));await route.abort().catch(()=>{})});
    await p.click('#onlineRecent [data-min="15"]');await p.click('#onlineCancel');await done();
    assert.deepEqual(await p.evaluate(()=>r.interval),before);
    assert.match(await p.textContent('#onlineStatus'),/取消/);
    assert.deepEqual(sockets,[]);assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
    await p.click('#exitArchive');
    assert(await p.evaluate(()=>!live&&!archived&&r===replay));
    assert.deepEqual(errors,[]);console.log('PASS cancellation, zero market writes and return to ES');
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
