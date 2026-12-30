const assert=require('node:assert/strict');
const {anchoredSeries,sessionProfiles}=require('./metrics.js');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const hour=3600000;
const trades=[{ms:0,qty:3,price:100,side:'B'},{ms:8*hour,qty:1,price:102,side:'A'},
  {ms:13*hour,qty:3,price:106,side:'B'}];
const v=anchoredSeries(trades,hour,1);
assert.deepEqual([...v.keys()],[8,13]);
assert.equal(v.get(13).mean,105);
assert.equal(v.get(13).sigma,Math.sqrt(3));
assert.equal(anchoredSeries([{...trades[0],exact:100.37}],hour,0).get(0).mean,100.37);
assert.deepEqual(sessionProfiles(trades,15*hour,[0,480,780]).map(t=>t.dist.total),[3,1,3]);
async function main(){
  const net=process.argv.includes('--binance');
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const p=await browser.newPage({offline:!net,viewport:{width:1440,height:1000}});
    const errors=[],sockets=[];
    p.on('pageerror',e=>errors.push(e.message));p.on('websocket',ws=>sockets.push(ws.url()));
    await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    await p.click('#coreToggle'); // Exercise the expanded workspace.
    p.setDefaultTimeout(5000);
    const target=async(m,px)=>p.evaluate(([m,px])=>{
      const box=fpCanvas.getBoundingClientRect();return [box.left+fp.g.x(m+.5),box.top+fp.g.y(px)];
    },[m,px]);
    await p.mouse.move(...await target(65,26860));
    assert.match(await p.getAttribute('#histCanvas','aria-label'),/483 Delta \+93/);
    const stats=await p.evaluate(()=>Object.fromEntries(Object.entries(desk.events).map(([k,v])=>[k,v.length])));
    console.log('ESZ5',stats);
    assert(Object.values(stats).every(n=>n>0));
    await p.click('#drawingModes [data-tool="anchor"]');await p.mouse.click(...await target(64,26853));
    assert(await p.evaluate(()=>{
      const rows=r.trades.filter(t=>t.ms>=3840000),v=rows.reduce((n,t)=>n+t.qty,0);
      const mean=rows.reduce((n,t)=>n+t.price*t.qty,0)/v;
      const sigma=Math.sqrt(rows.reduce((n,t)=>n+t.qty*(t.price-mean)**2,0)/v);
      return Math.abs(desk.anchor.get(66).mean-mean)<1e-6&&Math.abs(desk.anchor.get(66).sigma-sigma)<1e-6;
    }));
    await p.selectOption('#sigma','2');
    await p.click('#drawingModes [data-tool="line"]');await p.mouse.click(...await target(62,26851));
    await p.click('#fpStyle');await p.selectOption('#fpColors',{index:1});await p.click('#fpStyle');
    await p.click('#toggleCompare');await p.selectOption('#compareSpan','5000');
    const pos=await p.evaluate(()=>{const b=compare.getBoundingClientRect();return [b.left+fp.g.x(65.5),b.top+50]});
    await p.mouse.move(...pos);assert.match(await p.innerText('#fpInfo'),/01:05:00/);
    await p.waitForFunction(()=>document.getElementById('saveState').textContent.includes('已存'));
    await p.reload();
    assert(await p.evaluate(()=>layers.notes.items.length===1&&layers.notes.anchor===3840000&&$('sigma').value==='2'&&
      $('fpColors').selectedIndex===1&&!$('comparePane').hidden&&$('compareSpan').value==='5000'));
    assert.equal(sockets.length,0);
    await p.fill('#euStart','00:30');await p.fill('#usStart','01:00');
    await p.press('#usStart','Tab');
    assert(await p.evaluate(()=>desk.sessions.every(s=>s.dist.total>0)&&desk.sessions.reduce((n,s)=>n+s.dist.total,0)===r.volume));
    await p.click('[data-session="1"]');
    assert(await p.evaluate(()=>layers.dist.total===desk.sessions[1].dist.total));
    await p.click('#clearRange');
    for(const k of Object.keys(stats)){
      await p.click('[data-detect="'+k+'"]');
      assert(await p.locator('#detectList tr[data-m]').count()>0);
    }
    await p.click('[data-detect="divergence"]');await p.click('#detectList button');
    assert(await p.evaluate(()=>fp.g.from<=56&&fp.g.to>=59&&picked===26842&&r.time===3970000));
    await p.evaluate(()=>jump(3719999));
    assert(await p.evaluate(()=>!desk.events.divergence.some(e=>e.m===59)&&!desk.anchor.size));
    await p.evaluate(()=>jump(3720000));
    assert(await p.evaluate(()=>desk.events.divergence.some(e=>e.m===59)));
    if(net){
      await p.selectOption('#source','btc');
      await p.waitForFunction(()=>stocked&&live&&r.trades.length>0,null,{timeout:35000});
      assert(await p.evaluate(()=>!layers.notes.items.length&&!desk.events.icebergs.length));
      await p.click('#toggleCompare');await p.selectOption('#compareSymbol','eth');
      await p.waitForFunction(()=>peer.book?.frames>=40&&peer.series.size>0,null,{timeout:35000});
      const report=await p.evaluate(()=>({
        btc:r.trades.length,eth:peer.book.trades.length,ethFrames:peer.book.frames,
        qty:[...peer.series.values()].reduce((s,b)=>s+b.volume,0),expected:peer.book.volume,
        trades:peer.book.trades.every(t=>t.exact>0),noMbo:!desk.events.icebergs.length
      }));
      console.log(report);assert.equal(report.qty,report.expected);assert(report.trades&&report.noMbo);
      await p.click('#disconnect');assert(await p.evaluate(()=>!peer.stop&&!shutdown));
      await p.selectOption('#source','cme');
      assert(await p.evaluate(()=>layers.notes.items.length===1&&layers.notes.anchor===3840000));
    }
    assert.deepEqual(errors,[]);
    console.log('PASS: AVWAP, histogram, detectors, sessions, synchronized panes, local persistence and replay timing');
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
