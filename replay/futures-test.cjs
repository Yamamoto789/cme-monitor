const clickDeskControl=require('./desk-controls.cjs');
// Real USD-M endpoints in a disposable profile. Optionally verify an actual
// captured forceOrder envelope from another instrument WITHOUT injecting it.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:1280,height:720}});
    const errors=[],sockets=new Set(),sources=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('websocket',ws=>{sockets.add(ws);ws.on('close',()=>sockets.delete(ws))});
    p.on('request',req=>sources.push(req.url()));
    await p.addInitScript(()=>{
      window.connections=[];
      window.WebSocket=class extends WebSocket{
        constructor(...args){super(...args);window.connections.push(this)}
      };
    });
    const checkClosed=async()=>{
      console.log('After stop',await p.evaluate(()=>window.connections.map(s=>s.readyState)));
      await p.waitForFunction(()=>window.connections.every(s=>s.readyState===WebSocket.CLOSED),null,{timeout:40000});
      assert.equal(sockets.size,0);
    };
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    const wait=fn=>p.waitForFunction(fn,null,{timeout:100000});
    await wait(()=>{
      const d=futuresDesk.data;
      return r.connected&&d?.frames.length>6&&d.trades.length&&d.current&&d.oi.size>=8000&&d.funding&&d.listening&&d.rates.length>=80;
    });
    const stats=await p.evaluate(async()=>{
      const d=futuresDesk.data,at=d.latest,shown=Number($('oiChange').textContent.replaceAll(',',''));
      const rows=await (await fetch('https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&limit=4&endTime='+(at+1),{cache:'no-store'})).json();
      const a=rows.find(r=>r.timestamp===at-300000),b=rows.find(r=>r.timestamp===at);
      if(!a||!b)throw Error('Missing OI verification snapshots at '+at+' in '+rows.map(t=>t.timestamp));
      const value=+b.sumOpenInterest-+a.sumOpenInterest;
      if(d.oi.get(at)!==+b.sumOpenInterest||d.oi.get(at-300000)!==+a.sumOpenInterest||!Number.isFinite(shown)||Math.abs(value-shown)>0.00001)throw Error('ΔOI mismatch '+JSON.stringify({at,shown,value,now:d.oi.get(at),prior:d.oi.get(at-300000),a,b}));
      if(!d.rates.every((a,i)=>Number.isFinite(a.v)&&(!i||a.time>d.rates[i-1].time)))throw Error('funding history');
      if(!$('fundNow').textContent.includes((d.funding.v*100).toFixed(6)))throw Error('funding percentage');
      if(!(d.depth.bbo.B<d.depth.bbo.A&&d.frames.at(-1).levels.some(v=>v>0)))throw Error('invalid order book');
      return [d.current.v,value,d.oi.size,d.funding.v,d.rates.length,d.liq.length,d.frames.length,d.trades.length];
    });
    console.log('OI, delta, history, funding, settlements, liquidation snapshots, frames, prints',stats);
    if(process.argv[3]){
      const a=JSON.parse(require('fs').readFileSync(process.argv[3],'utf8'));
      const [other,t]=await p.evaluate(a=>[liquidationPrint(a),liquidationPrint(a,a.o.s)],a);
      assert.equal(other,null);assert.equal(t.usd,a.o.z*a.o.ap);assert.equal(t.short,a.o.S==='BUY');
      console.log('PASS forceOrder parser and BTC symbol isolation',a.o.s);
    }
    assert([...sockets].some(ws=>ws.url().endsWith('btcusdt@forceOrder')));
    await p.click('#liquidTab');assert(await p.isVisible('#liqLog'));await p.click('#liquidTab');
    await p.click('#fundTab');assert.match(await p.textContent('#derivDetail'),/上次結算 [+-]?\d/);
    await p.click('#deltaTab');await p.click('#oiTab');
    await wait(()=>recognition.on()&&fp.g.compact&&recognition.result.zones.length&&$('nearRows').children.length>4);
    const overview=await p.evaluate(()=>{
      const a=recognition.result,prior=utcDay(a.end)-DAY;
      const day=a.rows.filter(t=>t.ms>=prior&&t.ms<prior+DAY);
      if(a.list.find(l=>l.id==='PDH').p!==Math.max(...day.map(t=>t.high))||
         a.list.find(l=>l.id==='PDL').p!==Math.min(...day.map(t=>t.low)))throw Error('prior session mismatch');
      return [a.list.length,a.zones.length,a.events.length,a.walls.length,a.atr];
    });
    console.log('Confirmed levels, zones, events, walls, ATR',overview);
    for(const span of [3600000,86400000,900000]){
      await p.selectOption('#span',String(span));
      await waitSpan(span);
    }
    async function waitSpan(span){
      await p.waitForFunction(span=>fp.g.span===span&&recognition.result?.atr>0,span);
      assert(await p.evaluate(()=>{
        const {rows,events,end,turns}=recognition.result;
        return rows.every(t=>t.ms+QUARTER-1<=end)&&turns.every(t=>t.known===t.m+2&&(t.known+1)*fp.g.span-1<=end)&&
          events.every(t=>t.ms!=null||(t.m+1)*fp.g.span-1<=end);
      }));
    }
    await p.click("#mobileLevels");
    await p.selectOption('#levelList',{label:await p.evaluate(()=>[...$('levelList').options].find(o=>o.textContent.startsWith('昨日高點')).textContent)});
    assert.match(await p.textContent('#levelStats'),/昨日完整 UTC/);
    await p.click('#holdLevel');
    await p.click('[data-layer=add]');await p.fill('#customPrice','45678.9');
    await p.click('#levelEntry button');assert.match(await p.textContent('#levelStats'),/45,678.9/);
    await p.click('#dropCustom');await p.click('[data-layer=add]');
    assert.equal(await p.getAttribute('#holdLevel','aria-pressed'),'false');
    assert(await p.evaluate(()=>$('levelList').selectedIndex>=0));
    await p.click('[data-layer=prefs]');await p.fill('#scanBps','4');await p.locator('#scanBps').blur();
    await p.click('#scanReset');await p.click('[data-layer=prefs]');
    await p.click('[data-layer=zones]');assert(!await p.evaluate(()=>recognition.result.list.some(l=>l.id==='密集')));
    await p.click('[data-layer=zones]');
    await p.click('#holdLevel');assert.equal(await p.getAttribute('#holdLevel','aria-pressed'),'true');
    await p.click('#holdLevel');
    await p.click('[data-layer=foot]');await wait(()=>!fp.g.compact);
    await p.click('[data-layer=foot]');await wait(()=>fp.g.compact);
    for(const [w,h] of [[1280,720],[1440,900],[390,844]]){
      await p.setViewportSize({width:w,height:h});await p.waitForTimeout(750);
      const dims=await p.evaluate(()=>[document.documentElement.scrollWidth,document.body.scrollHeight,$('scanPanel').clientWidth,$('fpChart').clientWidth]);
      console.log('viewport',w,h,dims);assert(dims[0]<=w&&dims[3]>140);
      if(w>1000)assert(dims[1]<=h+2&&dims[2]>150);
      else assert(dims[2]===0&&dims[3]>=w-20);
    }
    await p.setViewportSize({width:1280,height:720});
    await p.click('#mapToggle');await wait(()=>!recognition.on()&&!$('liqMap').hidden);
    await p.selectOption('#mapSpan','60000');await p.selectOption('#mapRange','20');await p.selectOption('#mapMin','0.1');
    await p.locator('#liqMap').hover();await wait(()=>$('mapRead').textContent.includes('掛量'));
    await p.click('#mapToggle');assert(!await p.isVisible('#liqMap'));
    await p.click('#chartType');await wait(()=>!fp.g.compact);
    await clickDeskControl(p,'liveToggle');await p.waitForTimeout(1200);
    await checkClosed();assert(await p.evaluate(()=>!futuresDesk.data.listening&&!futuresDesk.data.depth));
    await clickDeskControl(p,'liveToggle');await wait(()=>r.connected&&futuresDesk.data.listening&&futuresDesk.data.depth?.frames>3);
    await p.selectOption('#source','month');await wait(()=>stocked&&r.month&&!r.continuous);
    assert(!await p.isVisible('#liquidity'));await checkClosed();
    assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
    assert(!sources.some(url=>/\/spot\/|\/api\/v3\//.test(url)));
    assert.deepEqual(errors,[]);
    console.log('PASS layout, charts, filters, pause, resume, shutdown and no recording');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
