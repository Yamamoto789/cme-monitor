const clickDeskControl=require('./desk-controls.cjs');
// Real Binance USD-M bars only. Run with Playwright Chromium in a clean context.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{resolve}=require('node:path');
(async()=>{
  const b=await chromium.launch();
  try{
    const p=await b.newPage({viewport:{width:1440,height:900},hasTouch:true});
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    await p.waitForFunction(()=>stocked&&fp.g?.compact&&recognition.result?.rows.length>2000,null,{timeout:60000});
    p.setDefaultTimeout(6000);
    const frames=()=>p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))));
    await clickDeskControl(p,'liveToggle');
    const checked=await p.evaluate(()=>{
      let ranges=0,count=0;
      for(const threshold of [12,32])for(let i=1;i<=28;i++){
        const start=utcDay(r.end)-i*DAY+((i%4)-1)*QUARTER;
        for(const n of [8,38,120]){
          const stop=Math.min(quarterAt(r.end),start+n*QUARTER);
          const all=jointFlow.candidates(r,stop,threshold).filter(t=>t.ms>=start);
          const view=jointFlow.candidates(r,stop,threshold,start).filter(t=>t.ms>=start);
          if(JSON.stringify(all)!==JSON.stringify(view))throw Error('Viewport signal mismatch '+start);
          count+=all.length;ranges++;
        }
      }
      return {count,ranges};
    });
    assert(checked.count>0);console.log('Full vs viewport',checked);
    const box=await p.locator('#fpChart').boundingBox();
    const geo=()=>p.evaluate(()=>[fp.g.width,fp.g.right,fp.g.edge,fp.g.bottom,fp.g.step,fp.g.now]);
    const [w,right,edge,bottom,step,now]=await geo();
    assert(right>now+1);
    assert(await p.evaluate(()=>fp.g.to===fp.g.now&&fp.g.bounds[1]<=r.time&&fp.g.visible.at(-1).m===fp.g.now));
    const x=box.x+edge*.44,y=box.y+bottom*.53;
    await p.mouse.move(x,y);
    await p.mouse.wheel(-220,0);await frames();
    const pan=await geo();
    assert(Math.abs((right-pan[1])*w-220)<.01);
    assert(await p.isVisible('#jumpNow'));
    const axisX=box.x+edge+29;
    await p.mouse.move(axisX,y);await p.mouse.wheel(0,-130);await frames();
    assert(await p.isVisible('#fitPrice'));
    if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/nav.png'});
    await p.mouse.dblclick(axisX,y);
    assert(await p.evaluate(()=>fp.step===null&&fp.centre===null));
    assert.deepEqual((await geo()).slice(0,2),pan.slice(0,2));
    await p.click('#jumpNow');await frames();
    assert(await p.evaluate(()=>r.follow&&fp.right===null&&fp.g.to===fp.g.now));
    await p.locator('#derivChart').hover({position:{x:120,y:23}});await frames();
    assert(await p.evaluate(()=>layers.hover?.m===Math.floor(fp.g.left+120/fp.g.width)));
    const oi=await p.locator('#derivChart').boundingBox();
    await p.mouse.move(oi.x+180,oi.y+19);await p.mouse.down();
    await p.mouse.move(oi.x+330,oi.y+19,{steps:10});await p.mouse.up();await frames();
    assert(Math.abs(((await geo())[1]-right)*w+150)<.01);
    await p.locator('#fpChart').press('End');await frames();
    assert.equal((await geo())[0],w);
    assert(await p.evaluate(()=>fp.right===null&&r.follow));
    await p.click('#fundTab');await p.locator('#derivChart').hover();await frames();
    assert(await p.evaluate(()=>layers.hover==null));
    await p.click('#oiTab');
    await p.setViewportSize({width:390,height:844});await p.waitForTimeout(450);
    await p.locator('#fpChart').scrollIntoViewIfNeeded();
    const mobile=await p.locator('#fpChart').boundingBox();
    const client=await p.context().newCDPSession(p);
    const touch=async(type,...xs)=>client.send('Input.dispatchTouchEvent',{type,touchPoints:xs.map((x,id)=>({x:mobile.x+x,y:mobile.y+136,id}))});
    const before=await geo();
    await touch('touchStart',68,148);
    for(let i=1;i<=6;i++)await touch('touchMove',68-5*i,148+5*i);
    await touch('touchEnd');await frames();
    const after=await geo();
    assert(Math.abs(after[0]/before[0]-1.75)<.01);
    const time=g=>g[1]-(g[2]-108)/g[0];
    assert(Math.abs(time(after)-time(before))<.01);
    assert(await p.evaluate(()=>!fp.drag&&picked==null));
    await touch('touchStart',40);
    for(let x=50;x<=145;x+=15)await touch('touchMove',x);
    await touch('touchEnd');await frames();
    const released=await geo();await p.waitForTimeout(160);
    const coast=await geo();
    assert(coast[1]<released[1]&&released[1]<after[1]);
    await p.click('#jumpNow');await p.waitForTimeout(300);
    assert(await p.evaluate(()=>fp.right===null&&fp.g.to===fp.g.now));
    await p.emulateMedia({reducedMotion:'reduce'});
    await touch('touchStart',42);
    for(let x=52;x<=142;x+=15)await touch('touchMove',x);
    await touch('touchEnd');await frames();
    const stopped=await geo();await p.waitForTimeout(180);
    assert.equal((await geo())[1],stopped[1]);
    assert.deepEqual(errors,[]);
    console.log('PASS right margin, axis reset, OI sync, touch pinch, momentum, reduced motion and live edge');
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
