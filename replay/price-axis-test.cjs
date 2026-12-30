// Run against the historical or fixed Pages HTML. Only uses public market data.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{resolve}=require('node:path');
const clickControl=require('./desk-controls.cjs');
const baseline=process.argv.includes('--baseline');
const local=process.argv.includes('--offline');
const page=process.argv.find(a=>a.endsWith('.html'))||(local?'CME Monitor.html':'cme-monitor-demo/index.html');
(async()=>{
  const b=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL||'chrome'});
  try{
    const p=await b.newPage({viewport:{width:1280,height:720},offline:local,hasTouch:true});
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(pathToFileURL(resolve(page)).href);
    if(local)await p.evaluate(()=>{fp.width=20;refreshFp()});
    await p.waitForFunction(()=>stocked&&fp.g?.compact&&fp.g.visible.length>=5,null,{timeout:45000});
    if(!local)await clickControl(p,'liveToggle');
    const settle=()=>p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))));
    const state=()=>p.evaluate(()=>{
      const g=fp.g,box=fpCanvas.getBoundingClientRect(),all=g.visible.filter(b=>g.x(b.m+.5)>0&&g.x(b.m+.5)<g.edge);
      const candles=all.filter(b=>{const k=b.raw||b;return g.y(k.high)<g.bottom&&g.y(k.low)>0});
      return {count:candles.length,total:all.length,step:g.step,centre:g.centre,width:g.width,right:g.right,bottom:g.bottom,x:box.x+g.edge+22,top:box.y};
    });
    const start=await state();
    async function wheel(y,deltaY,n=1,ctrlKey=false,deltaMode=0){
      await p.evaluate(({y,deltaY,n,ctrlKey,deltaMode})=>{
        const box=fpCanvas.getBoundingClientRect();
        for(let i=0;i<n;i++)fpCanvas.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,clientX:box.left+fp.g.edge+22,clientY:box.top+y*fp.g.bottom,deltaY,ctrlKey,deltaMode}));
      },{y,deltaY,n,ctrlKey,deltaMode});
      await settle();return state();
    }
    const fit=async()=>{await p.evaluate(()=>plotNavigation.autoPrice());
      // Automatic fitting interpolates back from a manual scale over several frames.
      await p.waitForFunction(()=>!pointerFrame&&fp.step===null&&fp.centre===null,null,{timeout:3000});
      await settle()};
    const drag=async (fraction,dy)=>{
      const {x,top,bottom}=await state(),y=top+bottom*fraction;
      await p.mouse.move(x,y);await p.mouse.down();await p.mouse.move(x,y+dy,{steps:10});await p.mouse.up();
      await settle();return state();
    };
    const up=await drag(.94,-start.bottom*.78);
    await fit();
    const fitted=await state();
    const burst=await wheel(.99,-120,24);
    console.log({page,start,up,fitted,burst});
    if(baseline)return;
    function check(s){
      assert(s.count>0,'no candles in price viewport');
      assert.equal(s.width,start.width);assert.equal(s.right,start.right);
      assert(Number.isFinite(s.centre)&&Number.isFinite(s.step)&&s.step>0);
    }
    check(up);check(burst);assert(up.step>start.step&&up.step<start.step*2.5);
    assert.equal(up.centre,start.centre);
    assert(burst.step>fitted.step&&burst.step<fitted.step*1.25);
    for(const y of [.01,.99]){
      await fit();
      for(let i=0;i<22;i++)check(await wheel(y,-120,8,i%2===0));
      for(let i=0;i<30;i++)check(await wheel(y,100,8,false,i%3));
    }
    await fit();
    const tiny=await wheel(.05,-4);check(tiny);assert(tiny.step>start.step&&tiny.step<start.step*1.02);
    const back=await wheel(.95,4);assert(Math.abs(back.step/start.step-1)<1e-8);
    assert(Math.abs(back.centre-start.centre)<1e-6);
    const down=await drag(.05,start.bottom*.78);check(down);assert(down.step<start.step&&down.step>start.step*.4);
    if(!local){
      await p.mouse.dblclick(start.x,start.top+start.bottom*.55);await settle();
      assert(await p.evaluate(()=>fp.step===null&&fp.centre===null));
      check(await state());
    }
    assert.deepEqual(errors,[]);
    console.log('PASS price axis, upper/lower edges, drag, wheel burst, fit and time invariance');
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
