const {chromium}=require('playwright'), assert=require('node:assert/strict');
(async()=>{
 const url=require('fs').readFileSync(0,'utf8').trim(),real=process.argv.includes('--market');
 const b=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL||'chrome',headless:true});
 try{
 const p=await b.newPage({viewport:{width:1440,height:920}}),errors=[],polls=[];
 p.on('request',req=>{if(new URL(req.url()).pathname.startsWith('/feed/'))polls.push(1)});
 p.on('pageerror',e=>{errors.push(e.name);console.error('page',e.name,e.message.slice(0,140),e.stack?.split('\n')[1]?.substring(0,125))});
 p.on('console',m=>{if(['error','warning'].includes(m.type()))console.log('console',m.text().slice(0,110))});
 p.setDefaultTimeout(4500);await p.goto(url);
 const stats=()=>p.evaluate(()=>({status:$('ritStatus')?.textContent,info:$('ritInfo')?.textContent,symbol:r.dxSymbol,mode:$('mode').textContent,book:$('ritCount')?.textContent,draw:!!fp.g,cvd:layers.series.size,profile:!!layers.dist,events:rit.rows?.filter(x=>x[3]).length,heat:rit.frames.length,errors:document.documentElement.scrollWidth>innerWidth}));
 await p.waitForFunction(()=>typeof rit!=='undefined'&&rit.epoch>0,null,{timeout:20000});
 if(real){
    for(const root of ['ES','NQ','ES','NQ']){
      await p.selectOption('#source',root);
      await p.waitForTimeout(23000);
      const result=await stats(); console.log(JSON.stringify(result)); assert(!result.status.includes("停止"));
    }
 }else{
    await p.waitForTimeout(950);console.log(await stats());
    await p.screenshot({path:process.env.RIT_SCREEN});
    const es=await stats();
    if(process.env.RIT_ENGINE==='rust'){
      assert.match(await p.textContent('#ritPerf'),/MBO 待快照.*本批/);
      assert.equal(polls.length,0);
      const renderer=await p.evaluate(()=>{
        const metrics={name:gridRenderer.name,...gridRenderer.draws};
        const canvas=document.createElement('canvas');canvas.width=canvas.height=32;
        const ctx=canvas.getContext('2d');
        const sample=enabled=>{
          gridRenderer.enabled=enabled;gridRenderer.begin(ctx);
          gridRenderer.rect(4,5,10,10,'#12ab34');gridRenderer.flush('footprint');
          const rgba=[...ctx.getImageData(8,8,1,1).data];
          ctx.clearRect(0,0,32,32);return rgba;
        };
        const gpu=sample(true),fallback=sample(false);
        gridRenderer.enabled=true;paintFootprint();
        return {metrics,gpu,fallback};
      });
      console.log('raster',renderer);
      assert.deepEqual(renderer.gpu,[18,171,52,255]);
      assert.deepEqual(renderer.gpu,renderer.fallback);
      if(renderer.metrics.name==='WebGL2')assert(renderer.metrics.heat>0&&renderer.metrics.footprint>0);
      if(process.env.CME_REPLAY==='1'){
        assert.match(es.mode,/回放結束/);
        await p.click('#ritPlayer [data-op="restart"]');
        await p.waitForFunction(()=>!rit.rows.length&&$('ritProgress').textContent.startsWith('0 /'));
        await p.click('#ritPlayer [data-op="step"]');
        await p.waitForFunction(()=>$('ritProgress').textContent.startsWith('1 /'));
        await p.selectOption('#ritSpeed','slow');
        await p.click('#ritPlay');
        await p.waitForFunction(()=>rit.rows.some(row=>row[0]===22000&&row[2]===500));
        await p.waitForFunction(()=>$('ritPlay').disabled&&rit.rows.some(row=>row[0]===22000&&row[2]===20));
        assert.equal(await p.evaluate(()=>r.trades.length),3);
        await p.fill('#ritSeek','0.1');await p.click('#ritJump');
        await p.waitForFunction(()=>$('ritStatus').textContent.includes('已定位')&&rit.rows.some(row=>row[0]===22000&&row[2]===500));
        assert.equal(await p.evaluate(()=>r.trades.length),3);
        await p.click('#ritPlay');
        await p.waitForFunction(()=>$('ritPlay').disabled&&rit.rows.some(row=>row[0]===22000&&row[2]===20));
        console.log('PASS offline seek, resume, restart, step, 0.25x, 500 to 20 lots');
      }
    }
    assert.equal(es.symbol,'ESH7');assert.equal(es.draw,true);
    assert.equal(es.events,28);assert.equal(es.errors,false);
    assert.equal(es.profile,true);assert(es.cvd>0);
    if(process.env.RIT_ENGINE==="rust")assert.match((await stats()).status,/Rust/);
    await p.selectOption('#source','NQ');
    await p.waitForFunction(()=>r.dxSymbol==='NQH7'&&fp.g);
    assert.equal(await p.evaluate(()=>r.trades.length),3);
    await p.click('#ritLevels button');await p.waitForTimeout(550);
    assert.match(await p.textContent('#ritQueue'),/前 1/);
    await p.selectOption('#span','900000');await p.click('#drawButton');
    await p.click('#drawChoices [data-tool=range]');await p.waitForTimeout(100);
    const box=await p.locator('#fpChart').boundingBox();
    await p.mouse.move(box.x+box.width-180,box.y+100);await p.mouse.down();await p.mouse.move(box.x+box.width-90,box.y+160);await p.mouse.up();
    assert.equal(await p.evaluate(()=>layers.fixed?.dist?.total),9);
    await p.click('#coreSettings');await p.check('#cvdSplit');
    assert.match(await p.getAttribute('#cvdCanvas','aria-label'),/主買 9 口/);
    await p.click('#cvdReset');
    assert.match(await p.getAttribute('#cvdCanvas','aria-label'),/主買 0 口/);
    await p.click('#coreSettings');
    console.log('tools',await p.evaluate(()=>({range:!!layers.notes.range,profile:layers.fixed?.dist?.total,cvd:layers.series.size,layout:!!fp.g})));
    await p.setViewportSize({width:390,height:844});await p.waitForTimeout(450);
    const mobile=await stats();console.log('mobile',mobile);
    assert.equal(mobile.symbol,'NQH7');assert.equal(mobile.events,28);
    assert.equal(mobile.errors,false);assert(mobile.draw&&mobile.profile&&mobile.cvd>0);
 }
 await p.click('#ritStop');await p.waitForTimeout(200);
 assert.deepEqual(errors,[]);
 }finally{await b.close()}
})().catch(e=>{console.error(e.name,e.message.split('\n')[0].split('http')[0]);process.exitCode=1})
