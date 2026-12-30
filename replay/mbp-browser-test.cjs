// Public USD-M, disposable profile. No mock feed. The HTML may be staged or deployed.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
 const browser=await chromium.launch();
 try{
  const p=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];
  p.on('websocket',ws=>ws.on('socketerror',e=>console.log('WebSocket',new URL(ws.url()).pathname,e)));
  p.on('response',res=>{if(res.status()>=400)console.log('HTTP',res.status(),new URL(res.url()).pathname)});
  p.on('requestfailed',req=>{if(req.failure()?.errorText!=='net::ERR_ABORTED')console.log(new URL(req.url()).pathname,req.failure()?.errorText)});
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  p.on('request',req=>{if(/historicalTrades|[?&](signature|apiKey)=|\/spot\//i.test(req.url())||req.headers()['x-mbx-apikey'])errors.push('unexpected request')});
  const status=()=>p.evaluate(()=>[$('mode').textContent,$('liveState').textContent,$('monthState').textContent,$('flowRange').textContent,$('flowFilters').innerText,$('feed').textContent]);
  const shot=async name=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+name+'.png'})};
  const wait=async(fn,ms=65000)=>p.waitForFunction(fn,null,{timeout:ms}).catch(async e=>{console.log(await status());throw e});
  const res=await p.goto(process.argv[2]||pathToFileURL(resolve('cme-monitor-demo/index.html')).href);
  if(process.argv[2]){
    const hash=buf=>require('node:crypto').createHash('sha256').update(buf).digest('hex');
    assert.equal(res.status(),200);
    const online=hash(await res.body());
    assert.equal(online,hash(require('node:fs').readFileSync('cme-monitor-demo/index.html')));
    console.log('PASS public HTML SHA-256',online);
  }
  await wait(()=>stocked&&r.connected&&futuresDesk.data?.frames.length>6);
  console.log('joined',await status());
  await shot('desktop');
  assert(await p.isVisible('#mbpInspector'));
  assert(await p.evaluate(()=>depthHistory.memoryOnly&&depthHistory.frames(futuresDesk.data).length>futuresDesk.data.frames.length));
  assert(!(await p.evaluate(async()=>(await indexedDB.databases()).some(x=>x.name==='CME-depth-history'))));
  await p.click('#mobileLevels');assert(await p.isVisible('#levelList'));
  await p.click('#domLaunch');await wait(()=>$('domRows').children.length===20);
  assert.equal(await p.evaluate(()=>smartDOM.cap()),10);
  const skew=await p.evaluate(()=>{
    const actual=Date.now;
    try{
      Date.now=()=>actual()-10000;
      smartDOM.tick();terminalUI.status(r);recognition.update(futuresDesk.data);
      return [$('domRows').children.length,$('mode').dataset.feed,recognition.result?.walls.length];
    }finally{Date.now=actual}
  });
  assert.deepEqual(skew,[0,'waiting',0]);
  await wait(()=>$('domRows').children.length===20&&$('mode').dataset.feed==='live');
  console.log('PASS clock rollback and recovery');
  await p.click('#domBack');await p.click('#flowTab');
  await p.click('#mapToggle');await p.selectOption('#mapSpan','14400000');await shot('heat');
  await p.click('#mapToggle');
  for(const span of [3600000,86400000,900000]){
    await p.selectOption('#span',String(span));await p.waitForFunction(s=>fp.g.span===s&&fp.g.visible.length>0,span);
  }
  await p.click('[data-layer=foot]');await wait(()=>!fp.g.compact);
  await wait(()=>fp.g.visible.some(b=>!b.pending&&b.rows.size));
  await shot('foot');
  await p.click('[data-layer=foot]');await wait(()=>fp.g.compact);
  await wait(()=>$('flowRows').children.length>0,100000);
  console.log('candidates',await status());
  await p.click('#flowRows button:first-child');await wait(()=>!!$('flowEvidence').querySelector('button'));
  await p.click('#mobileLevels');
  const chosen=await p.evaluate(()=>{
    fpCanvas.addEventListener('pointerdown',e=>{window.pressed=mbpPanel.at(fpPoint(e))?.evidence},{once:true,capture:true});
    const g=fp.g;
    for(let x=0;x<g.edge;x+=5)for(let y=0;y<g.bottom;y+=5){
      const e=mbpPanel.at({x,y});
      if(e&&e.ts<=r.time){
        const xs=[],ys=[];
        for(let i=-10;i<=10;i++){
          if(mbpPanel.at({x:x+i,y})===e)xs.push(x+i);
          if(mbpPanel.at({x,y:y+i})===e)ys.push(y+i);
        }
        return {x:(xs[0]+xs.at(-1))/2,y:(ys[0]+ys.at(-1))/2,kind:e.kind};
      }
    }
  });
  assert(chosen);
  const bounds=await p.locator('#fpChart').boundingBox();
  await p.mouse.click(bounds.x+chosen.x,bounds.y+chosen.y);
  await wait(()=>!$('mbpInspector').hidden&&!!$('flowEvidence').querySelector('button')&&!!window.pressed&&$('flowEvidence').textContent.includes(window.pressed),6000);
  await shot('selected');
  const rewind=await p.evaluate(()=>{
    const shown=$('flowRows').children.length;
    const active=r.time;
    const oldest=Math.min(...[...$('flowRows').children].map(el=>Date.parse(el.title.slice(0,19).replace(' ','T')+'Z')));
    jump(oldest-1);
    const noFuture=[...$('flowRows').children].every(el=>Date.parse(el.title.slice(0,19).replace(' ','T')+'Z')<=r.time);
    const noPin=!$('flowEvidence').querySelector('button');
    followNow(r);
    return {shown,active,noFuture,noPin};
  });
  assert(rewind.shown>0&&rewind.noFuture&&rewind.noPin);
  console.log('PASS no lookahead on rewind',rewind.shown);
  for(const k of ['iceberg','sweep','stop'])await p.click('#flowFilters [data-flow='+k+']');
  await wait(()=>!$('flowRows').children.length);
  for(const k of ['iceberg','sweep','stop'])await p.click('#flowFilters [data-flow='+k+']');
  await p.setViewportSize({width:390,height:844});await p.waitForTimeout(350);
  await p.click('#sideButton');await p.click('#flowTab');await shot('mobile');
  assert(await p.isVisible('#flowEvidence'));
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=390));
  await p.click('#mobileBook');assert(await p.isVisible('#nearBook'));
  await p.click('#mobileDismiss');assert(!(await p.isVisible('#scanPanel')));
  assert.deepEqual(errors,[]);
  console.log('PASS signals, chart evidence, filters, Smart DOM, heat, zoom, periods, mobile');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
