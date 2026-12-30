const clickDeskControl=require('./desk-controls.cjs');
// Public, real USD-M data. For the extended layout, provide a disposable local
// test page produced by dom_access.page(). No key is available to this test.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
(async()=>{
 const browser=await chromium.launch();
 try{
  const p=await browser.newPage({viewport:{width:1280,height:720}}),errors=[];
  const local=process.argv[3]==='local';
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',req=>{
    if(/historicalTrades|[?&](signature|apiKey)=/i.test(req.url())||req.headers()['x-mbx-apikey'])errors.push('unexpected authenticated browser request');
  });
  await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
  await p.waitForFunction(()=>r.connected&&futuresDesk.data?.depth?.frames>20&&$('nearRows').children.length===11,null,{timeout:95000});
  assert.equal(await p.evaluate(()=>smartDOM.cap()),local?100:10);
  if(!local){
    await p.click('#domLaunch');
    assert.deepEqual(await p.evaluate(()=>[...$('domCount').options].map(o=>o.disabled)),[false,true,true,true]);
    await p.evaluate(()=>{$('domCount').value='100';$('domCount').onchange()});
    assert.equal(await p.inputValue('#domCount'),'10');
  }
  await p.waitForFunction(()=>$('domRows').children.length>=20);
  await p.click('#domAccess');assert(await p.isVisible('#domInfo'));await p.keyboard.press('Escape');
  for(const n of local?[20,50,100,10]:[10]){
    await p.selectOption('#domCount',String(n));
    await p.waitForFunction(n=>$('domRows').children.length===n*2,n);
    for(const step of [.1,.5,1,2,5,10]){
      await p.selectOption('#domGroup',String(step));
      const ok=await p.evaluate(({n,step})=>{
        const x=smartDOM.ladder(),b=futuresDesk.data.depth;
        if(!x||!b)return false;
        for(const side of ['B','A']){
          const subset=[...b.raw[side]].sort(([p],[q])=>side==='B'?q-p:p-q).slice(0,n);
          if(x.sum[side]!==subset.reduce((s,a)=>s+a[1],0))return false;
          for(const row of x.rows){
            const match=subset.filter(([p])=>p>=row.p-1e-6&&p<row.p+step-1e-6);
            if(row[side]!==match.reduce((s,a)=>s+a[1],0))return false;
          }
        }
        return true;
      },{n,step});assert(ok,'visible MBP mismatch '+n+' '+step);
    }
    await p.selectOption('#domGroup','0.1');
    console.log('Matched both sides, all 6 intervals',n);
  }
  // Recompute net change from consecutive raw price maps, excluding boundary churn.
  const flow=await p.evaluate(()=>new Promise((resolve,reject)=>{
    const snapshots=[],original=smartDOM.capture;
    const timeout=setTimeout(()=>{smartDOM.capture=original;reject(Error('no continuous 5s window'))},35000);
    smartDOM.capture=(d,b,ms,fresh)=>{
      original(d,b,ms,fresh);
      if(snapshots.at(-1)?.book!==b)snapshots.length=0;
      snapshots.push({book:b,ms,B:new Map(b.raw.B),A:new Map(b.raw.A)});
      if(ms-snapshots[0].ms<=5100)return;
      smartDOM.capture=original;clearTimeout(timeout);
      const expected={B:0,A:0};
      for(let i=1;i<snapshots.length;i++){
        const a=snapshots[i-1],z=snapshots[i];
        if(z.ms<=ms-5000)continue;
        for(const side of ['B','A']){
          const top=m=>new Set([...m.keys()].sort((a,b)=>side==='B'?b-a:a-b).slice(0,10));
          const first=top(a[side]),last=top(z[side]);
          for(const p of new Set([...first,...last])){
            if(a[side].has(p)&&!first.has(p)||z[side].has(p)&&!last.has(p))continue;
            expected[side]+=(z[side].get(p)||0)-(a[side].get(p)||0);
          }
        }
      }
      resolve({observations:snapshots.length,expected,actual:smartDOM.ladder().net});
    };
  }));
  assert.deepEqual(flow.actual,flow.expected);
  console.log('Independently matched rolling net depth',flow);
  await p.fill('#domLarge','0.001');await p.locator('#domLarge').blur();
  await p.waitForFunction(()=>document.querySelectorAll('#domRows .domBig').length>=10);
  await p.click('#domRecenter');
  await p.evaluate(()=>document.querySelector('#domRows .domMid').click());
  assert(await p.evaluate(()=>$('holdLevel').getAttribute('aria-pressed')==='true'&&$('levelList').selectedOptions[0].textContent.includes('即時盤口')));
  await p.waitForFunction(()=>$('domTape').textContent.includes('Σ'));
  // Compare every displayed active buy/sell against the independent print buffer.
  assert(await p.evaluate(()=>{
    const since=Date.parse(new Date().toISOString().slice(0,10)+'T'+$('domTape').textContent.slice(2,10)+'Z');
    const d=futuresDesk.data;
    if(!Number.isFinite(since)||d.trades[0].ms<since)return false;
    return smartDOM.ladder().rows.every(t=>{
      const trades=d.trades.filter(v=>v.exact===t.p);
      return t.buy===trades.filter(v=>v.side==='B').reduce((s,v)=>s+v.qty,0)&&
             t.sell===trades.filter(v=>v.side==='A').reduce((s,v)=>s+v.qty,0);
    });
  }));
  await p.click('#domZero');
  await p.waitForFunction(()=>$('domTape').textContent.includes('Σ')&&smartDOM.ladder()?.rows.some(t=>t.plus||t.minus),null,{timeout:35000});
  console.log('Tape and net',await p.evaluate(()=>[$('domTape').textContent,$('domTotals').textContent]));
  for(const [width,height] of [[1280,720],[1440,900],[390,844]]){
    await p.setViewportSize({width,height});await p.waitForTimeout(450);
    const dims=await p.evaluate(()=>[document.body.scrollWidth,document.body.scrollHeight,$('domRows').clientWidth,$('domRows').scrollHeight]);
    console.log('Layout',dims);
    assert(dims[0]<=width&&dims[2]>300);
    if(width>1000)assert(dims[1]<=height+2);
    if(process.env.DOM_TEST_DIR)await p.screenshot({path:process.env.DOM_TEST_DIR+'/'+width+'.png',fullPage:true});
  }
  await p.setViewportSize({width:1280,height:720});
  if(local){
    await p.selectOption('#domCount','100');
    await p.waitForFunction(()=>$('domRows').children.length===200);
    await p.evaluate(()=>{const now=Date.now();Date.now=()=>now+9*3600000;smartDOM.tick()});
    assert.equal(await p.inputValue('#domCount'),'10');
    assert.equal(await p.evaluate(()=>smartDOM.cap()),10);
  }
  await clickDeskControl(p,'liveToggle');
  assert.equal(await p.locator('#domRows button').count(),0);
  await p.click('#domBack');assert(await p.isVisible('#nearBook'));
  assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
  assert.deepEqual(errors,[]);
  console.log('PASS depth, controls, highlighter, price pin, shutdown and privacy');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
