// Isolated Chromium, public Binance live feed only. No account or private data.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path');
(async()=>{
  const b=await chromium.launch();
  try{
    const p=await b.newPage({viewport:{width:1440,height:900}});
    const errors=[];p.on('pageerror',e=>{console.log(e.message);errors.push(e.message)});
    const url='https://yamamoto789.github.io/cme-monitor-demo/';
    if(!process.argv[2])await p.route(url,r=>r.fulfill({path:resolve(__dirname,'../cme-monitor-demo/index.html'),contentType:'text/html'}));
    await p.goto(process.argv[2]||url);
    p.setDefaultTimeout(8000);
    const shot=async id=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+id+'.png'})};
    await p.waitForFunction(()=>r.connected&&futuresDesk.data?.frames.length>=9&&fp.g,null,{timeout:105000});
    console.log('feed',await p.textContent('#mode'));
    assert.match(await p.textContent('#mode'),/Binance.*RT/);
    const draw=async(kind,x1,y1,x2,y2)=>{
      await p.click('#drawButton');await p.click('#drawChoices [data-tool="'+kind+'"]');
      const [left,top,w,h]=await p.evaluate(()=>{const r=fpCanvas.getBoundingClientRect();return [r.left,r.top,fp.g.edge,fp.g.bottom]});
      await p.mouse.move(left+w*x1,top+h*y1);await p.mouse.down();
      await p.mouse.move(left+w*x2,top+h*y2,{steps:9});await p.mouse.up();
      if(kind!=='range')assert.equal(await p.evaluate(()=>layers.notes.items.at(-1)?.kind),kind);
    };
    await draw('segment',.12,.22,.45,.31);
    await draw('ray',.31,.69,.73,.52);
    await draw('infinite',.63,.72,.48,.82);
    await draw('line',.23,.87,.23,.87);
    await draw('box',.25,.35,.41,.46);
    await draw('ruler',.45,.35,.68,.16);
    await p.click('#drawButton');await shot('drawing');await p.click('#drawDelete');
    assert.equal(await p.evaluate(()=>layers.notes.items.length),5);
    await p.click('#drawButton');await p.click('#drawUndo');
    assert.equal(await p.evaluate(()=>layers.notes.items.length),6);
    const ends=await p.evaluate(()=>[fp.g.now-1.5,fp.g.now-.5].map(m=>fp.g.x(m)/fp.g.edge));
    await draw('range',ends[0],.43,ends[1],.57);
    console.log('range',await p.evaluate(()=>[layers.notes.range,r.missing.slice(0,4),$('monthState').textContent]));
    await p.waitForFunction(()=>layers.fixed?.dist?.total>0,null,{timeout:100000});
    const original=await p.evaluate(()=>{
      const {t1,t2}=layers.notes.range,d=layers.fixed.dist;
      if(t2>r.time)throw Error('use closed bars for time invariance');
      const bars=fp.g.visible.filter(b=>b.m*fp.g.span>=t1&&b.m*fp.g.span<t2);
      if(bars.reduce((s,b)=>s+b.volume,0)!==d.total||bars.reduce((s,b)=>s+b.delta,0)!==d.delta)throw Error('different profile totals');
      if(!(d.val<=d.poc&&d.poc<=d.vah&&d.levels.get(d.poc).volume===d.max))throw Error('invalid VA or POC');
      return [t1,t2,d.total,d.poc];
    });
    await shot('profile');console.log('FRVP',original);
    await p.selectOption('#span','3600000');
    assert.deepEqual(await p.evaluate(()=>[layers.notes.range.t1,layers.notes.range.t2,layers.fixed.dist.total,layers.fixed.dist.poc]),original);
    await p.selectOption('#span','900000');
    await p.click('#coreSettings');
    for(const key of ['view','day','all']){
      await p.selectOption('#cvdBase',key);
      const ok=await p.evaluate(k=>{
        const rows=cvdView(fp.g),last=rows.at(-1),first=rows[0];
        const prior=k==='all'?0:k==='view'?layers.series.get(first.m).open:r.quarters.get(utcDay(r.time)).priorCvd;
        return last.close===r.cvd-prior&&rows.every(t=>t.buy-t.sell===t.close&&t.buy>=0&&t.sell>=0);
      },key);assert(ok,key);
    }
    await p.selectOption('#cvdBase','view');await p.selectOption('#cvdScale','sym');await p.check('#cvdSplit');
    assert.match(await p.getAttribute('#cvdCanvas','aria-label'),/主買.*主賣/);
    await shot('cvd');await p.uncheck('#cvdSplit');await p.click('#cvdReset');
    assert(await p.evaluate(()=>cvdView(fp.g).at(-1).close===r.cvd-cvdAnchor.delta));
    await p.click('#cvdReset');await p.click('#coreSettings');
    await p.click('#drawButton');await p.click('#drawClear');assert(await p.evaluate(()=>!layers.notes.range));
    await p.setViewportSize({width:390,height:844});await p.click('#drawButton');await shot('mobile-drawing');
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=390&&$('drawMenu').getBoundingClientRect().right<=390));
    await p.keyboard.press('Escape');
    await p.selectOption('#source','dx:nq');await p.waitForFunction(()=>$('mode').textContent.includes('dxFeed'));
    console.log('NQ',await p.textContent('#mode'));
    assert.match(await p.textContent('#mode'),/暫時未接入數據|非 RT/);
    assert.deepEqual(errors,[]);console.log('PASS tools, fixed profile, CVD modes, status');
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
