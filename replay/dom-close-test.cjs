// Replay a real discrepancy and a matched close through the same verification path.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
(async()=>{
  const b=await chromium.launch();
  try{
    const p=await b.newPage({viewport:{width:1280,height:720}}),errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(process.argv[2]||require('node:url').pathToFileURL(require('node:path').resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    await p.waitForFunction(()=>r.connected&&domFlow.first>0,null,{timeout:70000});
    for(const [at,expected] of [['04:45',false],['05:15',true]]){
      const x=await p.evaluate(async at=>{
        const stop=Date.parse('2026-12-29T'+at+'Z'),ms=stop-QUARTER;
        const sig=AbortSignal.timeout(90000);
        const [bars,tape]=await Promise.all([
          recentQuarters(ms,stop,sig),compressedRange(ms,stop,null,sig,()=>{})
        ]);
        const base=r.quarters.get(ms),original=r.quarters.get(stop);
        const book={quarters:new Map([[ms-QUARTER,r.quarters.get(ms-QUARTER)]]),end:ms-1,tradeCount:base.priorCount,revision:0,seek(){}};
        for(const t of tape.ticks)appendTick(book,t);
        const next=await tickGet('aggTrades?symbol=BTCUSDT&limit=1&fromId='+(book.lastId+1),sig);
        appendTick(book,streamRow(next[0]));
        const q=book.quarters.get(ms),diff=q.volume-base.volume,last=book.quarters.get(stop);
        const minutes=await closedMinutes(book,stop,sig);
        const gaps=applyOfficialBars(book,bars,minutes);
        return {gaps,diff,groups:tape.count,verified:q.domVerified,closed:!q.provisional,missing:!q.rows&&!q.tape,
          aligned:['open','high','low','close','volume','count','delta','priorCvd','priorVolume','priorCount'].every(k=>q[k]===base[k]),
          next:['priorCvd','priorVolume','priorCount'].every(k=>last[k]===original[k]),
          count:book.tradeCount===original.priorCount+1,range:last.min===Math.min(last.priorCvd,last.priorCvd+last.delta)&&last.max===Math.max(last.priorCvd,last.priorCvd+last.delta),
          unavailable:!verifyDomMinute(tape,stop,undefined)};
      },at);
      console.log(at,x);
      assert.equal(x.verified,expected);
      assert(x.closed&&x.aligned&&x.next&&x.range&&x.count&&x.unavailable&&(!x.gaps||x.missing));
    }
    assert.deepEqual(errors,[]);
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
