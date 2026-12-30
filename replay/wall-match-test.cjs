// Compare against independent price/side/time joins on the actual public tape.
// Test all reducing buckets, including those below the display threshold.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path');
(async()=>{
  const b=await chromium.launch();
  try{
    const p=await b.newPage(),url='https://yamamoto789.github.io/cme-monitor-demo/';
    if(!process.argv[2])await p.route(url,r=>r.fulfill({path:resolve(__dirname,'../cme-monitor-demo/index.html'),contentType:'text/html'}));
    await p.goto(process.argv[2]||url);
    await p.waitForFunction(()=>r.connected&&futuresDesk.data?.wallFlow?.steps.length>80,null,{timeout:105000});
    const result=await p.evaluate(()=>{
      const d=futuresDesk.data,flow=d.wallFlow,counts={};
      let n=0;
      for(const [i,to] of d.frames.entries()){
        const from=d.frames[i-1];if(!from)continue;
        const lo=flow.steps.find(s=>s.seq===from.seq),hi=flow.steps.find(s=>s.seq===to.seq);
        if(!lo||!hi||lo.time<flow.prints[0]?.time||hi.time>=flow.prints.at(-1)?.time)continue;
        const steps=flow.steps.filter(s=>s.time>lo.time&&s.time<=hi.time);
        for(const dir of [1,-1])for(let j=0;j<to.levels.length;j++){
          const price=to.lo+j,side=dir===1?'bid':'ask';
          if(!isFinite(to.levels[j])||!isFinite(from.levels[price-from.lo])||to[side][j]>=from[side][price-from.lo])continue;
          const wall={price,dir},result=flow.analyze(from,to,wall,true);
          if(!result)continue;
          const fills=flow.prints.filter(t=>t.dir===dir&&t.time>lo.time&&t.time<=hi.time&&Math.floor(t.p)===price);
          let match=0,drop=0,adds=0;
          for(const [k,s] of steps.entries())for(const a of s.changes){
            if(a.dir!==dir||Math.floor(a.p)!==price)continue;
            if(a.diff>0){adds+=a.diff;continue}
            drop-=a.diff;
            const volume=fills.filter(t=>t.p===a.p&&t.time>(steps[k-1]||lo).time&&t.time<=s.time).reduce((sum,t)=>sum+t.q,0);
            match+=Math.min(volume,-a.diff);
          }
          if(match/1e8!==result.eat||(drop-match)/1e8!==result.pull||adds/1e8!==result.add)throw Error('independent match differs');
          if(flow.analyze(from,to,wall,false)!==null||flow.analyze({...from,session:null},to,wall,true)!==null)throw Error('gap classified');
          n++;counts[result.label]=(counts[result.label]||0)+1;
        }
      }
      return {n,counts,printCount:flow.prints.length,missingNq:flow.prints.filter(t=>t.q==null).length};
    });
    console.log(result);assert(result.n>0);
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
