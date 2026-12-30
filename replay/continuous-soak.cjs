// Companion to continuous_desk_soak. The loopback capability is only read from stdin.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {chromium}=require('playwright-core');

async function run(){
  const url=new URL(readFileSync(0,'utf8')),rounds=Number(process.argv[2]),unit=Number(process.argv[3]);
  assert(url.hostname==='127.0.0.1'&&url.protocol==='http:'&&url.hash);
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL||'chrome',headless:true,
    args:['--enable-precise-memory-info']});
  try{
    const p=await browser.newPage({viewport:{width:1440,height:920}});
    await p.route('**/*',route=>new URL(route.request().url()).origin===url.origin?route.continue():route.abort());
    const errors=[];
    p.on('pageerror',e=>errors.push(e.name));
    await p.goto(url.href);
    await p.waitForFunction(()=>typeof rit!=='undefined'&&rit.epoch>0);
    console.log('ready');
    await p.waitForFunction(()=>rit.rows.length===2);
    await p.evaluate(()=>{
      const update=ritUpdate;
      const empty=()=>({push:[],apply:[],frame:[],total:[],age:[],ack:[],maxBatch:0,over:0,baseline:0,
        cpu:0,rss:0,heap:0,peak:0,gaps:0,ready:false});
      let phase='',m=empty(),breaking=false;
      window.reports=[];
      ritUpdate=(d,arrival)=>{
        const start=performance.now(),st=d.stats;
        if(!['drain','finish','baseline'].includes(d.connection)&&d.connection!==phase){
          phase=d.connection;m=empty();breaking=false;
        }
        if(phase==='slow'&&d.ticks?.length){
          const delay=m.apply.length===5?500:95;
          while(performance.now()-start<delay){} // Withhold the ACK on the browser's main thread.
        }
        update(d,arrival);
        const end=performance.now();
        if(!phase||m.ready)return;
        m.cpu=Math.max(m.cpu,st.cpu??0);
        m.rss=Math.max(m.rss,st.rss??0);
        m.heap=Math.max(m.heap,performance.memory.usedJSHeapSize);
        m.peak=Math.max(m.peak,st.peakRss);
        m.gaps=Math.max(m.gaps,d.gaps);
        if(st.batch){
          m.maxBatch=Math.max(m.maxBatch,st.batch);
          if(st.lowerBound)m.over++;
          else m.age.push(st.oldestUs/1000);
        }else if(d.ticks?.length)m.baseline++;
        if(st.ackUs!=null)m.ack.push(st.ackUs/1000);
        m.push.push(performance.timeOrigin+start-d.sent);
        m.apply.push(end-start);
        if(phase==='reconnect'&&!breaking&&d.ticks?.length){
          breaking=true;
          setTimeout(()=>ritWorker.onerror(),0);
        }
        const done=['drain','finish'].includes(d.connection);
        const bucket=m;
        if(done)m.ready=true;
        requestAnimationFrame(()=>{
          bucket.frame.push(performance.now()-end);
          if(st.receivedAt!=null&&!st.lowerBound)bucket.total.push(Date.now()-st.receivedAt);
          if(!done)return;
          const metrics={};
          for(const [name,v] of Object.entries(bucket)){
            if(!Array.isArray(v)){metrics[name]=v;continue}
            v.sort((a,b)=>a-b);
            metrics[name]=v.length?[50,95,99].map(n=>+v[Math.ceil(v.length*n/100)-1].toFixed(2)):null;
          }
          window.reports.push({phase,...metrics,n:bucket.apply.length,measured:bucket.total.length,
            received:st.received,cursor:rit.cursor,count:r.trades.length,cvd:r.cvd,volume:r.volume,
            tail:r.trades.every((t,i)=>t.seq===rit.cursor-r.trades.length+i+1&&t.qty===(t.seq%2?1:2)&&t.side===(t.seq%2?'B':'A')),
            book:rit.rows.map(v=>v.slice(0,3)),missed:ritMissed,heatCuts:ritHeatLoss,reconnects:ritReconnects,
            displayedOver:ritOverWindow,
            breakMs:ritResume-ritBreak,endCpu:st.cpu,endRss:st.rss,endHeap:performance.memory.usedJSHeapSize});
        });
      };
    });
    console.log('ready');
    let groups=0,over=0;
    for(let round=1;round<=rounds;round++){
      for(const phase of ['normal','burst','slow','reconnect','idle']){
        await p.waitForFunction(()=>window.reports.length>0,null,{timeout:(unit*4+20)*1000});
        const v=await p.evaluate(()=>window.reports.shift());
        console.error(JSON.stringify({round,...v}));
        if(phase!=='idle')groups+=unit*3200;
        assert.equal(v.phase,phase);
        over+=v.over;
        assert.equal(v.displayedOver,over);
        assert.deepEqual([v.received,v.cursor,v.count,v.cvd,v.volume,v.missed,v.gaps,v.tail],
          [groups*4,groups*2,Math.min(60000,groups*2),-groups,groups*3,0,0,true]);
        assert.deepEqual(v.book,[[401,'A',5],[400,'B',4]]);
        assert.equal(v.reconnects,round-Number(!['reconnect','idle'].includes(phase)));
        if(phase==='slow')assert(v.over>0);
        if(phase==='reconnect')assert(v.breakMs>0&&v.baseline===1);
        if(phase!=='idle')assert(v.measured>0&&v.maxBatch>0);
        assert.deepEqual(errors,[]);
        console.log('ready');
      }
    }
  }finally{await browser.close()}
}
run().catch(e=>{console.error(e.name,e.code||'',e instanceof assert.AssertionError?e.message:'continuous soak failed');process.exitCode=1});
