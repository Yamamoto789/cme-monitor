const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const url=file=>pathToFileURL(resolve(__dirname,'..',file)).href;
const day=86400000;
// Compare the chart with separate official USD-M Kline requests. Real data only.
async function official(p,period,start,end){
  return p.evaluate(async({period,start,end})=>{
    const out=[];
    while(start<=end){
      const page=await recentApi('klines?symbol=BTCUSDT&interval='+period+'&limit=1000&startTime='+start+'&endTime='+end,new AbortController().signal);
      if(!page.length||page.at(-1)[6]<start)throw Error('Incomplete official bars');
      for(const row of page){
        const a=row.map(Number),volume=Math.round(a[5]*1e8),buy=Math.round(a[9]*1e8);
        out.push([a[0],...a.slice(1,5),volume,buy,volume-buy,a[8]]);
      }
      start=page.at(-1)[6]+1;
    }
    return out;
  },{period,start,end});
}
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:1440,height:900}});
    p.setDefaultTimeout(5000);
    const errors=[];
    p.on('pageerror',e=>{errors.push(e.message);console.error(e)});
    const shot=async name=>{if(process.env.SHOT)await p.screenshot({path:process.env.SHOT+'/'+name+'.png'})};
    const target=url('cme-monitor-demo/index.html');
    await p.context().setOffline(true);
    await p.goto(target);
    await p.waitForSelector('#monthRetry');
    assert(await p.evaluate(()=>!stocked&&!events.length&&!midnightSample.length&&!r.trades.length));
    await p.context().setOffline(false);
    await p.selectOption('#source','month');
    await p.waitForFunction(()=>stocked&&r.month,null,{timeout:120000});
    const waitForDetails=async()=>{
      await p.waitForFunction(()=>r.failure||r.complete.size>0&&!r.missing.length&&!r.controller,null,{timeout:150000});
      assert.equal(await p.evaluate(()=>r.failure),'');
      assert(await p.evaluate(()=>layers.dist.total===fp.g.visible.reduce((n,b)=>n+b.volume,0)&&
        fp.g.visible.every(b=>!b.pending)&&!$('time').textContent.includes('NaN')));
    };
    const summary=()=>p.evaluate(()=>[r.start,r.end,r.tradeCount,r.volume,r.cvd,r.pos]);
    const initial=await summary(),[start,end,total]=initial;
    assert.equal(end-start+1,30*day);assert.equal(start%day,0);
    assert(end<Date.now()&&end>Date.now()-8*day&&total>0);
    await waitForDetails();
    assert.deepEqual(await summary(),initial);
    console.log('UTC window',new Date(start),new Date(end),'trades',total,'latest day checked',await p.evaluate(()=>r.tapes.get(utcDay(r.end)).count));
    await shot('recent');
    assert(!await p.isVisible('#mboRail'));
    assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
    const chart=p.locator('#fpChart');
    const type=()=>p.textContent('#chartType');
    assert.equal(await type(),'Footprint');
    for(let i=0;i<3;i++)await p.click('#zoomOut');
    assert.equal(await type(),'K 線');
    assert(await p.evaluate(()=>!focusDesk.state.targets.length&&fp.g.compact));
    for(let i=0;i<3;i++)await chart.press('+');
    assert.equal(await type(),'Footprint');
    for(let i=0;i<16;i++)await chart.press('ArrowLeft');
    await chart.hover({position:{x:345,y:114}});
    const hovered=()=>p.evaluate(()=>fp.g.at(fp.mouse).m);
    const at=await hovered();
    for(const delta of [160,160,160]){
      const before=await p.evaluate(()=>fp.g.width);
      await p.mouse.wheel(0,delta);
      await p.waitForFunction(w=>fp.g.width<w,before);
    }
    await p.waitForFunction(()=>fp.g.compact);
    assert.equal(await hovered(),at);
    await chart.press('Home');
    for(const [span,count,period] of [[900000,2880,'15m'],[3600000,720,'1h'],[day,30,'1d']]){
      await p.selectOption('#span',String(span));
      const expected=await official(p,period,start,end);
      assert.equal(expected.length,count);
      const actual=await p.evaluate(()=>{
        const {span,first,now}=fp.g;
        fp.history.ensure(first,now);
        const out=[];
        let cvd=0;
        for(let m=first;m<=now;m++){
          const b=fp.bars.get(m),k=b.raw||b,series=layers.series.get(m);
          let buy=0,sell=0;
          for(const level of b.rows.values()){buy+=level.buy;sell+=level.sell}
          if(cvd!==series.open||series.close!==cvd+b.delta||!b.pending&&b.delta!==buy-sell)throw Error('CVD mismatch '+m);
          cvd=series.close;
          if(b.pending){
            if(b.rows.size)throw Error('Invented footprint');
            buy=(b.volume+b.delta)/2;sell=b.volume-buy;
          }
          const n=b.count;
          out.push([m*span,k.open,k.high,k.low,k.close,b.volume,buy,sell,n]);
        }
        if(cvd!==r.cvd||layers.dist&&fp.g.visible.reduce((n,b)=>n+b.volume,0)!==layers.dist.total)throw Error('Totals');
        return out;
      });
      assert.equal(actual.length,expected.length);
      actual.forEach((row,i)=>assert.deepEqual(row,expected[i],period+' #'+i));
      console.log('PASS Binance',period,count,'OHLC, volume, buy, sell, trade count and CVD');
    }
    assert.equal(await type(),'K 線');
    assert(await p.evaluate(()=>fp.g.visible.length===30&&!layers.dist&&!$('monthMore').hidden&&fp.g.visible.filter(b=>b.pending).length===29));
    const candleReadout=await p.textContent('#fpInfo');
    await shot('daily');
    for(let i=0;i<5;i++)await p.click('#zoomIn');
    assert.equal(await type(),'Footprint');
    assert(await p.evaluate(()=>fp.g.step>=12&&fp.g.grid>1&&fp.g.visible.filter(b=>!b.pending).every(b=>
      [...b.rows.values()].reduce((n,row)=>n+row.buy+row.sell+row.unknown,0)===b.volume)&&
      !layers.dist));
    assert.equal(await p.textContent('#fpInfo'),candleReadout);
    await shot('detail');
    await p.selectOption('#priceGroup','1');
    assert(await p.evaluate(()=>fp.g.grid===1));
    await p.selectOption('#priceGroup','auto');
    await p.click('#back');
    assert(await p.evaluate(()=>fp.bars.size===29&&fp.g.now===fp.g.first+28&&layers.series.size===29));
    await p.click('#next');
    assert(await p.evaluate(()=>fp.bars.size===30&&fp.g.now===fp.g.first+29));
    assert.deepEqual(await summary(),initial);
    await p.selectOption('#span','900000');
    await p.evaluate(()=>jump(r.end-DAY));
    await waitForDetails();
    assert(await p.evaluate(()=>r.complete.size===2&&r.pos===r.tradeCount-r.tapes.get(utcDay(r.end)).count));
    await p.evaluate(()=>jump(r.end-30000));
    assert(await p.evaluate(()=>r.pos<r.tradeCount&&r.partial.volume<r.quarters.get(Math.floor(r.end/QUARTER)*QUARTER).volume&&
      layers.series.get(fp.g.now).close===r.cvd&&r.pos===r.tradeCount-r.tapes.get(utcDay(r.end)).count+tradeIndex(r.tapes.get(utcDay(r.end)),r.time+1)));
    await p.evaluate(()=>jump(r.end));
    await p.selectOption('#span','5000');
    assert(await p.evaluate(()=>fp.g.visible.length>0&&layers.series.get(fp.g.visible.at(-1).m)?.close===r.cvd));
    for(const width of [1240,980,390]){
      await p.setViewportSize({width,height:850});
      await p.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth&&fp.g.edge>80);
    }
    if(process.argv.includes('--day')){
      await p.setViewportSize({width:1440,height:900});
      await p.click('#onlineToggle');
      await p.click('#daySample');
      await p.waitForFunction(()=>!online.controller,null,{timeout:240000});
      assert(await p.evaluate(()=>dayActive()&&archive.day.verified&&archive.day.count===6589665),
        await p.textContent('#onlineStatus'));
      for(const [span,count] of [[900000,96],[3600000,24],[day,1]]){
        await p.selectOption('#span',String(span),{timeout:30000});
        assert.deepEqual(await p.evaluate(()=>[fp.bars.size,[...fp.bars.values()].reduce((n,b)=>n+b.volume,0),
          layers.series.get(fp.g.now).close,layers.dist.total===fp.g.visible.reduce((n,b)=>n+b.volume,0)]),
          [count,544749388300000,-12975632900000,true]);
      }
      await p.click('#dayFirst');
      assert(await p.evaluate(()=>!fp.bars.size&&!layers.dist.total&&!r.volume));
      await p.click('#exitArchive');
      await p.waitForFunction(()=>stocked&&r.month,null,{timeout:120000});
      assert(await p.evaluate(minCount=>r.continuous&&r.tradeCount>=minCount&&!archive.day,total));
      console.log('PASS verified ETHUSDT 2025-09-01, 6,589,665 trades, day rewind and return to BTC');
    }
    assert.deepEqual(errors,[]);
    console.log('PASS loading failure, retry, real-data zoom, volume profile, CVD and rewind');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
