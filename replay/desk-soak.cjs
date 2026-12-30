// Driven by the ignored Rust synthetic_desk_soak test. Only loopback is reachable.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {chromium}=require('playwright-core');
async function run(){
  const url=new URL(readFileSync(0,'utf8')),cycles=Number(process.argv[2]);
  assert(url.hostname==='127.0.0.1'&&url.protocol==='http:'&&url.hash);
  const b=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL||'chrome',headless:true});
  try{
    const p=await b.newPage({viewport:{width:1440,height:920}});
    await p.route('**/*',route=>new URL(route.request().url()).origin===url.origin?route.continue():route.abort());
    const errors=[];p.on('pageerror',e=>errors.push(e.name));
    await p.goto(url.href);
    await p.waitForFunction(()=>typeof rit!=='undefined'&&rit.epoch>0);
    await p.evaluate(()=>{
      const update=ritUpdate;

      ritUpdate=(d,arrival)=>{
        if(d.connection==='slow'&&d.ticks?.length){
          const until=performance.now()+95;
          while(performance.now()<until){} // Deliberately keep the previous batch unacknowledged.
        }
        update(d,arrival);
      };
    });
    for(let cycle=0;cycle<cycles;cycle++)for(const phase of ['normal','burst','slow','reconnect']){
      console.log('ready');
      await p.waitForFunction(phase=>$('ritStatus').textContent.startsWith(phase)&&rit.rows.length===2,phase);
      console.log('ready');
      if(phase==='reconnect'){
        await p.waitForFunction(()=>rit.cursor>0);
        await p.evaluate(()=>ritWorker.onerror());
      }
      await p.waitForFunction(()=>rit.cursor===1600&&$('ritStatus').textContent.startsWith('drain'));
      const report=await p.evaluate(()=>({
        cvd:r.cvd,volume:r.volume,prints:r.trades.length,bid:rit.rows.find(v=>v[1]==='B')[2],
        spike:rit.frames.some(f=>f.spikes.get(400)?.[2]===99||f.rows.some(v=>v[0]===400&&v[2]===99)),
        heatGap:ritBreak>0&&ritResume>=ritBreak,
        missed:ritMissed,reconnects:ritReconnects,perf:$('ritPerf').textContent.split('\n').slice(0,9),
        drainMs:Date.now()-ritLastSeen,heap:performance.memory?.usedJSHeapSize
      }));
      assert.deepEqual([report.cvd,report.volume,report.prints,report.bid,report.missed],[-800,2400,1600,4,0]);
      if(phase==='reconnect')assert(report.reconnects>cycle&&report.heatGap);
      else assert(report.spike);
      console.error(JSON.stringify({cycle,phase,...report}));
    }
    assert.deepEqual(errors,[]);
    const results=await p.evaluate(async()=>{
      const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;
      document.body.replaceChildren(canvas);
      const ctx=canvas.getContext('2d'),stats=[];
      for(const enabled of [false,true]){
        const grid=new GridRenderer();grid.enabled=enabled;
        const samples=[],frame=()=>new Promise(requestAnimationFrame);
        let last=await frame();
        for(let i=0;i<65;i++){
          ctx.clearRect(0,0,1280,720);grid.begin(ctx);
          for(let j=0;j<40000;j++)grid.rect((j%250)*5,Math.floor(j/250)*4,5,4,j%3?'#24c2b8':'#ff6874',.35);
          grid.flush('heat');
          const t=await frame();if(i>=5)samples.push(t-last);last=t;
        }
        samples.sort((a,b)=>a-b);
        stats.push({renderer:grid.name,pct:[50,95,99].map(n=>+samples[Math.ceil(samples.length*n/100)-1].toFixed(2)),
          over33:samples.filter(n=>n>1000/30+.1).length,n:samples.length});
      }
      return stats;
    });
    console.error(JSON.stringify(results));
    assert.deepEqual(results.map(r=>r.renderer),['Canvas','WebGL2'],'WebGL2 unavailable, cannot compare two renderers');
  }finally{await b.close()}
}
run().catch(e=>{console.error(e.name,e.code||'',e instanceof assert.AssertionError?e.message:'desk soak failed');process.exitCode=1});
