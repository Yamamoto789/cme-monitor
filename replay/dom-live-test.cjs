const clickDeskControl=require('./desk-controls.cjs');
// Real anonymous Binance feeds. No fixtures or authenticated calls.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
(async()=>{
  const b=await chromium.launch();
  try{
    const p=await b.newPage({viewport:{width:1280,height:720}}),errors=[];
    p.on('pageerror',e=>{console.log(e.message);errors.push(e.message)});
    p.on('request',r=>{if(r.headers()['x-mbx-apikey']||/historicalTrades|[?&](signature|apiKey)=/i.test(r.url()))errors.push('unexpected auth')});
    await p.goto(process.argv.slice(2).find(a=>!a.startsWith('--'))||require('node:url').pathToFileURL(require('node:path').resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    await p.waitForFunction(()=>r.connected&&futuresDesk.data?.depth?.frames>10,null,{timeout:100000});
    for(const mode of ['level','both']){
      await p.selectOption('#jointMode',mode);
      await p.waitForFunction(()=>recognition.result?.events.length===0);
      assert.match(await p.textContent('#foundEvents'),/觸價/);
    }
    await p.selectOption('#jointMode','dom');
    assert.equal(await p.inputValue('#span'),'900000');
    await clickDeskControl(p,'jointOpen');
    assert.equal(await p.locator('#jointResults tr').count(),10);
    console.log(await p.textContent('#jointDOM'));
    assert.match(await p.textContent('#levelReport'),/資料不足/);
    await p.click('#levelAudit details:last-child summary');
    assert.match(await p.locator('#levelAudit details:last-child').innerText(),/10\/20/);
    if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/audit.png'});
    await p.keyboard.press('Escape');await p.click('#domLaunch');
    for(let i=0;i<20;i++){
      await p.waitForTimeout(5000);
      console.log(await p.textContent('#domFlowNow'));
      if((await p.textContent('#domFlowNow')).includes('預覽'))break;
    }
    assert.match(await p.textContent('#domFlowNow'),/預覽.*增掛.*減掛.*持續.*消耗/);
    console.log(await p.textContent('#levelWatch'));
    assert.match(await p.textContent('#levelWatch'),/高點|低點/);
    if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/watch.png'});
    await p.click('#domBack');await clickDeskControl(p,'jointOpen');
    assert.match(await p.textContent('#domPreview'),/預覽/);
    if(process.argv.includes('--close')){
      const cutoff=await p.evaluate(()=>quarterAt(domFlow.first+65000)+QUARTER);
      console.log('Testing UTC close',new Date(cutoff).toISOString());
      await p.waitForFunction(ms=>r.quarters.get(ms-QUARTER)?.reactions&&!r.quarters.get(ms-QUARTER)?.provisional&&r.end>=ms+4000,cutoff,
        {timeout:Math.max(10000,cutoff-Date.now()+90000)});
      console.log(new Date(cutoff).toISOString(),await p.evaluate(ms=>[domFlow.results.get(ms),r.quarters.get(ms-QUARTER).domVerified,r.quarters.get(ms-QUARTER).reactions,$('jointDOM').textContent],cutoff));
    }
    assert.deepEqual(errors,[]);
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
