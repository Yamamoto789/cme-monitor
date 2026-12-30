// Use real, public Binance USD-M depth. Compare the pixels' drawing coordinates
// and clickable labels with the per-side frames, not with synthetic orders.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
const clickDeskControl=require('./desk-controls.cjs');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:1280,height:720}});
    const errors=[];
    p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
    const page=resolve(__dirname,'../cme-monitor-demo/index.html');
    const url='https://yamamoto789.github.io/cme-monitor-demo/';
    // Stage only our own HTML in this disposable browser. All market requests are live.
    if(process.argv[2]==='--stage')await p.route(url,r=>r.fulfill({path:page,contentType:'text/html'}));
    await p.goto(process.argv[2]==='--stage'?url:process.argv[2]||pathToFileURL(page).href);
    const ready=()=>p.waitForFunction(()=>r.connected&&recognition.result?.walls.some(t=>fp.g.y(t.price)>0&&fp.g.y(t.price)<fp.g.bottom),null,{timeout:80000});
    await p.waitForFunction(()=>futuresDesk.data?.frames.length>8,null,{timeout:65000});
    console.log('depth ready',await p.evaluate(()=>[$('liveState').textContent,r.connected,recognition.result?.walls.length]));
    await ready();
    await p.waitForFunction(()=>recognition.result.walls.some(t=>Number.isFinite(t.change5s)),null,{timeout:25000});
    // Remove observations from a copy of the live window, leaving the feed intact.
    assert(await p.evaluate(()=>{
      const wall=recognition.result.walls.find(t=>t.change5s!=null);
      const frames=futuresDesk.data.frames;
      const start=frames.findLastIndex(f=>f.ms<=wall.ms-5000);
      const window=frames.slice(start),first=window[0];
      const missing=first.levels.slice();missing[wall.price-first.lo]=NaN;
      return wallChange5s(window,wall)===wall.change5s&&
        wallChange5s(window.slice(1),wall)===null&&
        wallChange5s([{...first,session:null},...window.slice(1)],wall)===null&&
        wallChange5s([{...first,levels:missing},...window.slice(1)],wall)===null&&
        wallChange5s([first,...window.slice(-2)],wall)===null;
    }),'missing history, coverage or session treated as a change');
    const shot=async label=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+label+'.png'})};
    const check=()=>p.evaluate(()=>{
      const c=fpCanvas.getContext('2d'),texts=[],lines=[],fills=[];
      const {fillText,lineTo,fillRect}=c;
      try{
        c.fillText=function(...args){texts.push(args);return fillText.apply(this,args)};
        c.lineTo=function(...args){if(this.getLineDash().join()==='7,4')lines.push(args);return lineTo.apply(this,args)};
        c.fillRect=function(...args){if(this.fillStyle instanceof CanvasGradient||args[3]===3)fills.push(args);return fillRect.apply(this,args)};
        paintFootprint();
      }finally{Object.assign(c,{fillText,lineTo,fillRect})}
      const g=fp.g,d=futuresDesk.data;
      const labels=texts.filter(([s])=>/^[買賣]牆 /.test(s));
      const amounts=texts.filter(([s])=>/^\d+\.\d{3} BTC$/.test(s));
      const changes=texts.filter(([s])=>/^5s (?:[+-]?\d+\.\d{3}|—)$/.test(s));
      const walls=recognition.result.walls.filter(t=>g.y(t.price)>=0&&g.y(t.price)<=g.bottom);
      if(amounts.length!==walls.length)throw Error('missing or duplicate quantities');
      if(changes.length!==walls.length)throw Error('missing or duplicate changes');
      if(!walls.length||labels.length!==walls.length||texts.some(([s])=>s==='掛單牆'))throw Error('missing or duplicate wall labels');
      for(const wall of walls){
        const {dir,price,start,ms,size}=wall,side=dir===1?'bid':'ask';
        const frames=d.frames.filter(f=>f.ms>=start&&f.ms<=ms);
        if(ms-start<3000||frames.length<4||frames.some((f,i)=>f.session!==d.session||!(f[side][price-f.lo]>=+$('scanWall').value)||i&&f.ms-frames[i-1].ms>1400))throw Error('invalid depth');
        if(size!==frames.at(-1)[side][price-frames.at(-1).lo])throw Error('wrong size');
        const y=g.y(price);
        const bandHit=recognition.hitAt({x:g.edge-4,y});
        if(!bandHit?.event&&bandHit?.level?.p!==price)throw Error('wrong band on click');
        const left=Math.max(0,g.x(start/g.span)),right=Math.min(g.edge,g.x(ms/g.span));
        if(right>left&&!fills.some(([x,top,w,h])=>x===left&&top===y-1.5&&h===3&&w===Math.max(1,right-left)))throw Error('invalid observation length');
        if(!lines.some(([x,py])=>x===g.edge&&py===y)||!fills.some(([x,top,w,h])=>x===0&&w===g.edge&&Math.abs(top+h/2-y)<1e-6))throw Error('misaligned price band');
        const label=labels.find(([s])=>s===(dir===1?'買牆 ':'賣牆 ')+price.toLocaleString('en-US'));
        if(!label)throw Error('wrong price text');
        const [,x,cy]=label,hit=recognition.hitAt({x,y:cy});
        if(hit?.level?.p!==price||hit.level.dir!==dir)throw Error('wrong wall on click');
        const amount=amounts.find(t=>t[2]===cy);
        if(!amount||amount[0]!==size.toFixed(3)+' BTC')throw Error('incorrect displayed BTC depth');
        const tag=recognition.hitAt({x:amount[1],y:cy});
        if(tag?.level!==hit.level||tag.x<0||tag.x+tag.w>g.edge||tag.y<0||tag.y+tag.h>g.bottom)throw Error('quantity not linked to its visible wall');
        const base=d.frames.findLast(f=>f.ms<=ms-5000);
        const window=base?d.frames.filter(f=>f.ms>=base.ms&&f.ms<=ms):[];
        const continuous=window.length&&window.every((f,i)=>f.session===d.session&&Number.isFinite(f.levels[price-f.lo])&&(!i||f.ms-window[i-1].ms<=1400));
        const net=continuous?Math.round((size-base[side][price-base.lo])*1e8)/1e8:null;
        const expected=net==null?'—':(net>0?'+':'')+net.toFixed(3);
        const change=changes.find(t=>t[2]===cy);
        if(change?.[0]!=='5s '+expected||net!==wall.change5s||change[1]<=amount[1]||
          recognition.hitAt({x:change[1],y:cy})!==tag)throw Error('incorrect displayed net change or hit area');
        if(labels.some(l=>l!==label&&Math.abs(l[2]-cy)<19))throw Error('label collision');
        const last=g.y(r.lastPrice);
        if(last>=0&&last<=g.bottom&&Math.abs(Math.max(10,Math.min(g.bottom-10,last))-cy)<19)throw Error('last price obscured');
      }
      return labels.map(([s,x,y])=>[s,amounts.find(t=>t[2]===y)[0],changes.find(t=>t[2]===y)[0]]);
    });
    console.log('candles',await check());await shot('walls');
    await p.click('[data-layer=levels]');await ready();await check();
    await p.click('[data-layer=levels]');
    await p.click('#chartType');await p.waitForFunction(()=>!fp.g.compact);
    await ready();console.log('footprint',await check());await shot('walls-foot');
    await p.click('#chartType');await ready();
    const target=await p.evaluate(()=>{
      const g=fp.g;
      for(let y=0;y<g.bottom;y++){
        const hit=recognition.hitAt({x:g.edge+20,y});
        if(hit?.level?.id==='掛單'){
          const r=fpCanvas.getBoundingClientRect();
          return [r.left+g.edge+20,r.top+hit.y+9];
        }
      }
      throw Error('no hit');
    });
    await p.mouse.click(...target);
    assert.equal(await p.getAttribute('#holdLevel','aria-pressed'),'true');
    assert.match(await p.textContent('#levelStats'),/USDT.*BTC.*秒/);
    await shot('pinned');await p.click('#holdLevel');
    assert(await p.evaluate(()=>{
      const el=$('scanWall'),old=el.value;
      el.value='1000000';el.dispatchEvent(new Event('change'));
      const empty=!recognition.result.walls.length;
      el.value=old;el.dispatchEvent(new Event('change'));
      return empty&&recognition.result.walls.length>0;
    }));
    await p.click('[data-layer=walls]');assert(await p.evaluate(()=>!recognition.result.walls.length&&!recognition.result.events.some(e=>e.wall)));
    await p.click('[data-layer=walls]');await ready();
    for(const span of [3600000,86400000,900000]){
      await p.selectOption('#span',String(span));await ready();console.log(span,await check());
    }
    await p.setViewportSize({width:390,height:844});await p.waitForTimeout(500);await ready();await check();await shot('walls-mobile');
    await clickDeskControl(p,'back');
    await p.waitForFunction(()=>!r.follow&&!recognition.result.walls.length);
    await clickDeskControl(p,'liveEdge');await ready();
    await clickDeskControl(p,'liveToggle');
    await p.waitForFunction(()=>!futuresDesk.data.depth&&!recognition.result.walls.length);
    assert.deepEqual(errors,[]);
    console.log('PASS live wall prices, depth, 5s changes, gaps, band alignment, labels, selection, zoom, layers and replay');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
