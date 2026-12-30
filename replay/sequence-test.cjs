const clickDeskControl=require('./desk-controls.cjs');
const {chromium}=require('playwright'),assert=require('node:assert/strict');
(async()=>{
 const b=await chromium.launch();
 try{
  const p=await b.newPage({viewport:{width:1280,height:720}}),errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(r.headers()['x-mbx-apikey']||/historicalTrades|[?&](signature|apiKey)=/i.test(r.url()))errors.push('unexpected auth')});
  await p.goto(process.argv[2]||require('node:url').pathToFileURL(require('node:path').resolve(__dirname,'../cme-monitor-demo/index.html')).href);
  await p.waitForFunction(()=>r.connected&&domFlow.first>0,null,{timeout:85000});
  for(const kind of ['breakout','absorption','false_break']){
    await p.click('[data-kind='+kind+']');
    assert.equal(await p.inputValue('#jointMode'),kind);
    assert.equal(await p.inputValue('#span'),'900000');
    assert.match(await p.textContent('#foundEvents'),/型態/);
  }
  for(const mode of ['sequence','sequence_joint']){
    await p.selectOption('#jointMode',mode);
    assert(await p.evaluate(()=>recognition.result.events.every(t=>t.sequence)));
  }
  await p.selectOption('#span','3600000');
  assert.equal(await p.inputValue('#jointMode'),'all');
  await p.click('[data-kind=absorption]');
  for(const width of [1280,390]){
    await p.setViewportSize({width,height:width===390?844:720});
    await p.waitForTimeout(500);
    await p.locator('#sequenceTabs').scrollIntoViewIfNeeded();
    if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/tabs'+width+'.png'});
    assert(await p.evaluate(()=>document.body.scrollWidth<=innerWidth&&[...$('sequenceTabs').children].every(x=>x.scrollWidth<=x.clientWidth+1)));
    await clickDeskControl(p,'jointOpen');
    await p.click('#sequenceAudit details:last-child summary');
    assert.match(await p.locator('#sequenceAudit').innerText(),/635/);
    assert(await p.evaluate(()=>$('jointDialog').scrollWidth<=$('jointDialog').clientWidth+1));
    await p.keyboard.press('Escape');
  }
  assert.deepEqual(errors,[]);console.log('PASS sequence controls, timeframe, desktop, mobile and unauthenticated feed');
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
