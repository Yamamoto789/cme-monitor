// Optional smoke test. Requires Playwright + Chromium. No network unless --binance is passed.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
async function main(){
  const network=process.argv.includes('--binance');
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try {
    const p=await browser.newPage({viewport:{width:1420,height:960},offline:!network});
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    await p.click('#coreToggle'); // Exercise the expanded workspace.
    p.setDefaultTimeout(5000);
    // Default chart: compare an actual price row, bar totals and synchronized DOM.
    assert(await p.isVisible('#fpChart'));
    assert(!await p.isVisible('#ladder'));
    assert.deepEqual(await p.evaluate(()=>[mode,fp.g.span,fp.g.to,fp.bars.get(65).volume,
      fp.bars.get(65).delta,fp.bars.get(65).rows.get(26860)]),
      ['footprint',60000,66,483,93,{sell:102,buy:83,unknown:0}]);
    const point=await p.evaluate(()=>{
      const box=fpCanvas.getBoundingClientRect();
      return {x:box.x+fp.g.x(65.5),y:box.y+fp.g.y(26860),axis:box.x+fp.g.edge+18};
    });
    await p.mouse.move(point.x,point.y);
    assert.match(await p.innerText('#fpInfo'),/102 × 83\s+Δ -19\s+Vol 185/);
    // Default ESZ5 snapshot and independently verified first retest.
    assert.deepEqual(await p.evaluate(()=>[studies.big.length,studies.hits.length,studies.zones]),
      [31,37,[{m:3,lo:26864,hi:26866,side:'B',end:32},{m:65,lo:26853,hi:26857,side:'B',end:null}]]);
    assert.match(await p.innerText('#studyHover'),/最大買 31.*符合篩選/);
    await p.click('#studyToggle');
    await p.check('#onlyOpen');
    assert.equal(await p.innerText('#nZones'),'1');
    await p.selectOption('#studySide','sell');
    assert(await p.evaluate(()=>!studies.zones.length&&studies.big.length&&studies.big.every(t=>t.side==='A')&&
      studies.hits.length&&studies.hits.every(h=>h.delta<0)));
    await p.check('#onlyImb');
    assert(await p.evaluate(()=>studies.hits.length&&studies.hits.every(h=>{
      const rows=fp.bars.get(h.m).rows;
      return rows.get(h.p).sell>=3*rows.get(h.p+1).buy;
    })));
    await p.fill('#bigMin','10000');await p.press('#bigMin','Tab');
    assert.equal(await p.innerText('#nBig'),'0');
    await p.click('#studyDefaults');
    assert.deepEqual(await p.evaluate(()=>[studies.big.length,studies.hits.length,studies.zones.length]),[31,37,2]);
    await p.click('#studyToggle');
    for(const tab of ['hits','big','zones']){
      await p.click('[data-study="'+tab+'"]');
      assert(await p.locator('#studyList tr[data-p]').count()>0);
    }
    await p.click('#studyList tr[data-m="3"] button');
    assert(await p.evaluate(()=>r.time===3970000&&fp.g.visible.some(b=>b.m===3)&&picked===26864));
    await p.click('#unpan');await p.click('#follow');
    await p.evaluate(()=>window.scrollTo(0,0));
    await p.mouse.move(point.x,point.y);
    console.log('PASS studies: zones, hits, bubbles, direction, imbalance, threshold, history selection');
    await p.mouse.click(point.x,point.y);
    assert.equal(await p.innerText('#dom .chosen .price'),'6715.00');
    await p.mouse.dblclick(point.x,point.y+45);
    assert.equal(await p.evaluate(()=>picked),26860);
    await p.mouse.move(point.x,point.y);
    const geom=()=>p.evaluate(()=>[fp.g.width,fp.g.step,fp.g.right,r.time]);
    const before=await geom();
    await p.mouse.down();await p.mouse.move(point.x+before[0]*2,point.y,{steps:8});await p.mouse.up();
    assert((await geom())[2]<before[2]-1);
    assert.equal((await geom())[3],before[3]);
    await p.mouse.move(point.axis,point.y);await p.mouse.wheel(0,-110);
    await p.waitForFunction(()=>fp.step!==null);
    assert((await geom())[1]>before[1]);
    await p.mouse.move(point.x,point.y);await p.mouse.wheel(0,-110);
    await p.waitForFunction(()=>fp.width!==null);
    assert((await geom())[0]>before[0]);
    await p.click('#unpan');assert.deepEqual(await geom(),before);
    await p.click('#fpStyle');
    for(const id of ['fpVolume','fpPOC','fpImb','fpOHLC']){
      await p.uncheck('#'+id);await p.check('#'+id);
    }
    await p.selectOption('#fpFont','15');await p.selectOption('#fpColors',{index:1});
    await p.click('#fpStyle');
    for(const view of ['Volume','Delta','Bid × Ask'])await p.selectOption('#view',view);
    await p.click('#wide');assert(!await p.isVisible('#dom'));
    await p.click('#wide');assert(await p.isVisible('#dom'));
    await p.locator('#fpChart').press('ArrowLeft');
    assert.equal((await geom())[2],before[2]-1);
    await p.locator('#fpChart').press('Home');
    assert.deepEqual(await geom(),before);
    await p.locator('#fpChart').evaluate(el=>el.scrollIntoView({block:'center'}));
    const shiftPt=await p.evaluate(()=>{
      const box=fpCanvas.getBoundingClientRect();
      return [box.x+fp.g.x(63.5),box.y+fp.g.bottom/2];
    });
    await p.keyboard.down('Shift');await p.mouse.click(...shiftPt);await p.keyboard.up('Shift');
    assert.equal(await p.evaluate(()=>r.time),64*60000);
    await p.click('#busy');
    assert(await p.evaluate(()=>fp.g.bounds[1]===r.time && !fp.bars.has(66) &&
      [...fp.bars.values()].reduce((n,b)=>n+b.volume,0)===r.volume));
    await p.focus('#pos');await p.keyboard.press('Home');
    assert(await p.evaluate(()=>fp.g.visible.length===0&&r.volume===0&&
      !studies.big.length&&!studies.hits.length&&!studies.zones.length));
    console.log('PASS footprint: ESZ5 cell, DOM, pan, axes, controls, keyboard, rewind');
    await p.click('#example');
    assert.match(await p.innerText('#details'),/初始 119 口/);
    await p.click('#stepOrder');
    assert.equal(await p.evaluate(()=>r.time),354929);
    await p.click('#next');
    assert.match(await p.innerText('#details'),/已離簿 · 配對成交 119 口/);
    await p.click('#follow');
    for(const mode of ['profile','candle','heat'])await p.click('[data-mode="'+mode+'"]');
    await p.click('#busy');await p.click('#play');
    await p.waitForFunction(()=>r.time>3900500);
    await p.click('#play');await p.click('#signals tr[data-p]');
    await p.locator('#pos').focus();await p.keyboard.press('End');
    assert.deepEqual(await p.evaluate(()=>[r.cvd,r.volume,r.orders.size]),[-204,10458,9219]);
    await p.click('#watch tr[data-id]');
    await p.click('#follow');
    await p.selectOption('#span','5000');await p.selectOption('#view','Delta');
    await p.selectOption('#filter','10');
    await p.setViewportSize({width:390,height:860});
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=390));
    await p.click('[data-mode="footprint"]');
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=390&&fp.g.width>50));
    await p.setViewportSize({width:1420,height:960});
    if(network){
      await p.click('[data-tool="line"]');
      await p.locator('#fpChart').click({position:{x:90,y:135}});
      assert.equal(await p.evaluate(()=>layers.notes.items.length),1);
      await p.selectOption('#source','btc');
      await p.waitForFunction(()=>live&&stocked&&r.frames>=120&&r.trades.length>0,null,{timeout:45000});
      await p.click('#studyToggle');
      await p.fill('#bigMin','0.00001');await p.press('#bigMin','Tab');
      await p.fill('#volumeMin','0');await p.press('#volumeMin','Tab');
      await p.fill('#deltaMin','0');await p.press('#deltaMin','Tab');
      const stats=await p.evaluate(()=>{
        const checks=[];
        for(const s of ['B','A']){
          const sums=new Map();
          for(const [px,n] of r.raw[s]){
            const p=Math.floor(px);sums.set(p,(sums.get(p)||0)+n);
          }
          checks.push([...sums].every(([p,n])=>n===r.levels.get(s+p)?.size));
        }
        checks.push(r.cvd===r.trades.reduce((a,t)=>a+(t.side==='B'?t.qty:-t.qty),0));
        checks.push(mode==='footprint'&&fp.g.span===5000&&fp.g.visible.length>0);
        checks.push([...fp.bars.values()].reduce((sum,b)=>sum+b.volume,0)===r.volume);
        checks.push([...fp.bars.values()].reduce((sum,b)=>sum+b.delta,0)===r.cvd);
        checks.push(studies.bigMin===1&&studies.big.length===r.trades.length);
        checks.push(studies.hits.reduce((sum,h)=>sum+h.volume,0)===r.volume);
        checks.push(studies.hits.reduce((sum,h)=>sum+h.delta,0)===r.cvd);
        checks.push(layers.notes.items.length===0&&!layers.notes.range);
        checks.push(layers.series.get(Math.floor(r.trades.at(-1).ms/fp.g.span))?.close===r.cvd);
        const visible=r.trades.filter(t=>t.ms>=fp.g.from*fp.g.span&&t.ms<(fp.g.to+1)*fp.g.span);
        checks.push(layers.dist.total===visible.reduce((n,t)=>n+t.qty,0));
        checks.push(layers.dist.delta===visible.reduce((n,t)=>n+sideDelta(t),0));
        return {checks,frames:r.frames,trades:r.trades.length,elapsedMs:r.time-r.start};
      });
      console.log(stats);assert.ok(stats.checks.every(Boolean));
      await p.click('#disconnect');
      const n=await p.evaluate(()=>r.pos);await p.waitForTimeout(500);
      assert.equal(await p.evaluate(()=>r.pos),n);
      await p.selectOption('#source','cme');
      assert.equal(await p.evaluate(()=>r.volume),10458);
      assert.equal(await p.evaluate(()=>studies.bigMin),20);
      assert.equal(await p.evaluate(()=>layers.notes.items.length),1);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS browser',network?'with Binance':'offline');
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
