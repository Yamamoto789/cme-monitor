const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
  const browser=await chromium.launch();
  try{
    const local=process.argv[2]==='--offline';
    const p=await browser.newPage({viewport:{width:1440,height:900},hasTouch:true,offline:local});
    p.setDefaultTimeout(9000);
    const errors=[];p.on('pageerror',e=>errors.push(e.message));
    const url=local?pathToFileURL(resolve('CME Monitor.html')).href:process.argv[2]||pathToFileURL(resolve('cme-monitor-demo/index.html')).href;
    await p.goto(url);
    const ready=()=>p.waitForFunction(()=>stocked&&fp.g,null,{timeout:50000});
    const settle=()=>p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))));
    const shot=async name=>{if(process.env.TEST_SCREEN)await p.locator('#heatPrefs').screenshot({path:process.env.TEST_SCREEN+'/'+name+'.png'})};
    await ready();
    if(local){
      await p.click('#coreToggle');
      await p.click('#syncHeat');
      await p.click('#heatSync button.depthKey');
    }else{
      await p.click('#coreSettings');
      await p.click('#corePrefs [popovertarget="heatPrefs"]');
    }
    await p.waitForSelector('#heatPrefs:popover-open');
    await shot('filter-controls');
    const checks=await p.evaluate(()=>{
      const f=depthFilter,k=f.kernel(5);
      const v=Float32Array.of(0,0,0,100,0,0,0),out=new Float32Array(v.length);
      f.blur(v,0,v.length,k,out,0);
      const missing=Float32Array.of(4,4,NaN,20,20),separate=new Float32Array(5);
      f.blur(missing,0,5,k,separate,0);
      const input=[0,NaN,...Array.from({length:100},(_,i)=>i===99?1000000:i+1)];
      const s=f.scale(input,1000000,.71);
      const bars=[{lo:0,levels:v},{lo:0,levels:new Float32Array(7)}],map=f.frames('map',bars,0,7,5);
      return {raw:[...v],blur:[...out],separate:[...separate],cap:s.cap,gamma:s.gamma,
        indexes:[s.index(NaN),s.index(0),s.index(10),s.index(95),s.index(1e6)],
        single:f.scale([4,4,4],4,.71).index(4),empty:f.scale([],0,.71).index(0),
        gap:map.pixels.slice(7).every(x=>x===0),peak:map.peak,reuse:map===f.frames('map',bars,0,7,5)};
    });
    assert.deepEqual(checks.raw,[0,0,0,100,0,0,0]);
    assert.deepEqual(checks.separate,[4,4,NaN,20,20]);
    assert(checks.blur[3]>checks.blur[2]&&checks.blur[2]===checks.blur[4]&&checks.blur[2]>0&&checks.blur[3]<100);
    assert(Math.abs(checks.blur.reduce((a,b)=>a+b)-100)<2);
    assert.equal(checks.cap,95);
    assert(checks.gamma!==.71&&checks.indexes[2]>0&&checks.indexes[2]<255);
    assert.deepEqual(checks.indexes.slice(-2),[255,255]);
    assert.deepEqual(checks.indexes.slice(0,2),[0,0]);
    assert(checks.single===255&&checks.empty===0&&checks.gap&&checks.peak===100&&checks.reuse);
    assert(await p.evaluate(()=>{
      for(const n of [1,2,8,99,1024,10001]){
        const input=Array.from({length:n},(_,i)=>(i*731%67)+1);
        const model=depthFilter.scale(input,100,.71);
        const expected=input.sort((a,b)=>a-b)[Math.ceil(n*.95)-1];
        if(model.cap!==expected)return false;
      }
      return true;
    }));
    if(local){
      const spans=await p.evaluate(()=>{
        const orig=r.flow,fixture=new Flow(),spans=[];
        try{
          r.flow=fixture;
          fixture.record(0,101,0,0);
          fixture.record(0,103,40,0);
          fixture.record(50,102,0,10);
          fixture.record(95,101,500,0);
          depthFilter.history(100,105,0,90,3,(p,a,b)=>{if(p===101)spans.push([a,b])});
          return spans;
        }finally{r.flow=orig}
      });
      assert.deepEqual(spans,[[50,90]]);
    }
    await p.click('#heatPlain');await settle();
    assert(await p.evaluate(()=>depthFilter.kernel(4).length===1&&depthFilter.scale([1,10,1000],1000,.71).cap===1000&&!$('heatAuto').checked));
    await p.click('#heatDefault');await p.selectOption('#heatSmooth','1.5');await p.selectOption('#heatPalette','blue');
    await p.locator('#heatLow').press('ArrowRight');
    await p.locator('#heatHigh').press('ArrowLeft');
    await settle();
    assert(await p.evaluate(()=>{
      const s=depthFilter.scale(Array.from({length:100},(_,i)=>i+1),100,.71);
      return s.floor===1&&s.cap===94&&s.index(1)===0&&s.index(94)===255;
    }));
    await p.keyboard.press('Escape');
    if(local){
      await p.click('#syncHeat');await p.click('[data-mode="heat"]');
      assert.equal(await p.locator('#heatTools .depthKey').count(),1);
      assert.equal(await p.locator('#heatTools [style*="gradient"]').count(),0);
      assert.equal(await p.locator('#strength option:checked').textContent(),'1×');
      assert(await p.evaluate(()=>getComputedStyle(document.querySelector('#heatTools .depthKey i')).backgroundImage.includes('linear-gradient')));
      await p.click('#heatTools button.depthKey');
    }else{
      await p.click('#coreSettings');await p.click('#mapToggle');
      await p.click('#liqKey');
      assert(await p.evaluate(()=>{
        const d=futuresDesk.data,canvas=$('liqMap'),old=d.frames;
        const levels=new Float32Array(100).fill(2);
        levels[65]=987.25;
        try{
          d.frames=Array.from({length:41},(_,i)=>({lo:47950,mid:48000,levels,ms:1e6+i*500}));
          canvas.onpointermove({offsetX:35,offsetY:(canvas.clientHeight-66)*.345});
          futuresDesk.heat();
          return $('mapRead').textContent.includes('掛量 987.25 BTC')&&levels[65]===987.25&&levels[66]===2;
        }finally{d.frames=old;canvas.onpointerleave()}
      }),'raw quantity under the cursor must survive smoothing and clipping');
    }
    await p.waitForSelector('#heatPrefs:popover-open');
    assert.equal(await p.inputValue('#heatSmooth'),'1.5');
    for(const [width,height] of [[390,844],[320,640],[844,390]]){
      await p.setViewportSize({width,height});await settle();
      if(width===320)await shot('filter-mobile');
      assert(await p.evaluate(()=>{
        const el=$('heatPrefs'),b=el.getBoundingClientRect();
        return b.width>0&&b.left>=0&&b.right<=innerWidth+1&&b.top>=0&&b.bottom<=innerHeight+1&&el.scrollWidth<=el.clientWidth;
      }),String(width));
    }
    await p.reload();await p.waitForFunction(()=>typeof depthFilter==='object');
    assert(await p.evaluate(()=>$('heatLow').value==='1'&&$('heatHigh').value==='94'&&$('heatSmooth').value==='1.5'&&$('heatPalette').value==='blue'));
    assert.deepEqual(errors,[]);
    console.log('PASS heatmap Gaussian symmetry, gaps, clipping, auto contrast, raw peak, controls, mobile and reload',url);
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
