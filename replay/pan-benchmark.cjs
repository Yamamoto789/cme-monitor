const clickDeskControl=require('./desk-controls.cjs');
// Reproducible horizontal pan on two builds. Pass the baseline HTML as argv[2].
// Compare the exact same UTC window of public, closed Binance 15m bars.
const {chromium}=require('playwright');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
const assert=require('node:assert/strict');
(async()=>{
  const browser=await chromium.launch();
  try{
    const files=[process.argv[2],resolve(__dirname,'../cme-monitor-demo/index.html')].filter(Boolean);
    let base;
    for(const file of files){
      const p=await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:2});
      const errors=[];
      p.on('pageerror',e=>errors.push(e.message));
      await p.goto(pathToFileURL(resolve(file)).href);
      await p.waitForFunction(()=>stocked&&r.continuous&&fp.g?.compact&&recognition.result?.zones.length&&r.connected,null,{timeout:80000});
      await clickDeskControl(p,'liveToggle');
      const data=await p.evaluate(async anchor=>{
        const original=paintFootprint,target=anchor??fp.g.now-290;
        let prior,stamp;
        const frames=[],cost=[],shifts=[],events=[];
        function summary(values){
          values.sort((a,b)=>a-b);
          return [.5,.95,1].map(q=>+values[Math.ceil(q*values.length)-1].toFixed(2));
        }
        let total=0;
        paintFootprint=()=>{const t=performance.now();original();total+=performance.now()-t};
        try{
          for(let i=0;i<160;i++){
            total=0;
            setFpRight(target-i*.55,fp.g.width);
            requestPlot(true);
            const now=await new Promise(requestAnimationFrame);
            const g=fp.g;
            if(i>=10){
              const price=g.visible[Math.floor(g.visible.length/2)].raw.close;
              frames.push(now-stamp);
              cost.push(total);
              shifts.push(Math.abs(prior.y(price)-g.y(price)));
              events.push([g.from,g.to,recognition.result.events.map(e=>[e.m,e.name,e.price])]);
            }
            prior=g;stamp=now;
          }
        }finally{paintFootprint=original}
        return {target,events,paintMs:summary(cost),frameMs:summary(frames),axisPx:summary(shifts)};
      },base?.target);
      assert.deepEqual(errors,[]);
      console.log(file,'median / p95 / max',data.target,data.paintMs,data.frameMs,data.axisPx);
      if(base)assert.deepEqual(data.events,base.events);
      base=data;await p.close();
    }
    console.log('PASS',base.events.length,'measured positions per build');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
