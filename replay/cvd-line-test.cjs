// Check the real CVD canvas commands with fully populated and pending bars.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
(async()=>{
  const b=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const local=process.argv[2]==='--offline';
    const p=await b.newPage({viewport:{width:1280,height:820},offline:local});
    const errors=[];p.on('pageerror',e=>errors.push(e.message));
    const url=process.argv[2]&&!local?process.argv[2]:pathToFileURL(resolve(local?'CME Monitor.html':'cme-monitor-demo/index.html')).href;
    await p.goto(url);
    const ready=()=>p.waitForFunction(()=>stocked&&fp.g&&workspace.key&&fp.g.visible.length>=4);
    await ready();
    await p.evaluate(()=>localStorage.setItem(workspace.key,JSON.stringify({controls:{cvdStyle:'bars'}})));
    await p.reload();await ready();
    const check=async()=>{
      await p.waitForSelector('#cvdCanvas');
      const result=await p.evaluate(()=>{
        const ctx=cvdCanvas.getContext('2d'),{lineTo,arc,fillRect}=ctx,series=layers.series;
        const g={...fp.g,visible:[0,1,3,4].map(m=>({m,volume:100})),from:0,to:4,x:m=>m*40,width:40};
        const results=[];
        try{
          for(const pending of [false,true]){
            const paths=[],dots=[],bodies=[];
            layers.series=new Map(g.visible.map(({m})=>[m,{m,open:0,high:1000,low:-1000,close:m*10,priorVolume:0,pending}]));
            ctx.lineTo=function(x,y){paths.push(x);return lineTo.call(this,x,y)};
            ctx.arc=function(...args){dots.push(args[1]);return arc.apply(this,args)};
            ctx.fillRect=function(x,y,w,h){if(w===2||w===13.6)bodies.push(x);return fillRect.call(this,x,y,w,h)};
            drawCvd(g,null,'#00aa88','#ee4466');
            results.push({paths,dots,bodies,height:cvdCanvas.clientHeight});
          }
        }finally{Object.assign(ctx,{lineTo,arc,fillRect});layers.series=series;paintFootprint()}
        return results;
      });
      for(const row of result){
        assert.deepEqual(row.paths,[60,180],'connect only adjacent closing values');
        assert.equal(row.dots.length,4);assert.deepEqual(row.bodies,[]);
        assert(row.dots[0]-row.dots[3]>row.height*.5,'fit to line rather than wick extremes');
      }
    };
    await check();
    if(local){await p.click('#coreToggle');await check()}
    else{await p.click('#chartType');await check();await p.setViewportSize({width:390,height:844});await check()}
    assert.deepEqual(errors,[]);
    console.log('PASS CVD line, legacy setting, complete/pending data, gaps and scale',local?'offline':'perpetual');
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
