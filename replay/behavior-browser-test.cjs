// Offline. Provide original ETHUSDT 2025-09-01 Binance spot trades ZIP and Tardis incremental L2 CSV.GZ.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
 const browser=await chromium.launch();
 try{
  const p=await browser.newPage({offline:true,viewport:{width:1480,height:950}});
  const errors=[],sockets=[];
  p.on('pageerror',e=>{errors.push(e.message);console.error(e)});
  p.on('websocket',s=>sockets.push(s.url()));
  await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
  await p.click('#coreToggle'); // Exercise the expanded workspace.
  await p.selectOption('#tapeMode','100');
  assert(await p.evaluate(()=>$('tape').rows[0].cells.length===5&&!$('tapeNote').hidden));
  await p.selectOption('#tapeMode','raw');
  await p.click('#behaviorGo');
  await p.click('#scanEvents');await p.waitForFunction(()=>!beh.running);
  console.log('ESZ5',await p.evaluate(()=>beh.kinds.map(k=>[k,beh.filtered.filter(e=>e.kind===k).length])));
  assert(await p.evaluate(()=>beh.all.length>0&&beh.all.every(e=>e.reference>6000&&e.reference<7000&&!e.detail.includes('幣'))));
  await p.click('#onlineToggle');await p.selectOption('#onlineSymbol','ETHUSDT');await p.fill('#dayDate','2025-09-01');
  const wait=async()=>{
   await p.waitForFunction(()=>!online.controller&&!archive.loading&&!beh.running,null,{timeout:240000});
   console.log(await p.textContent('#onlineStatus'),await p.textContent('#behaviorPrompt'));
  };
  await p.setInputFiles('#dayFile',process.argv[2]);await wait();
  await p.click('#scanEvents');await wait();
  const counts=()=>p.evaluate(()=>Object.fromEntries(beh.kinds.map(k=>[k,beh.filtered.filter(e=>e.kind===k).length])));
  const base=await counts();console.log(base);assert.equal(Object.keys(base).length,4);
  assert(await p.evaluate(()=>beh.all.length>0&&beh.all.every(t=>t.ms<=r.time)));
  await p.setInputFiles('#l2File',process.argv[3]);await wait();
  assert(await p.evaluate(()=>!!r.l2&&!beh.all));
  await p.click('#scanEvents');await p.waitForFunction(()=>$('behaviorPrompt').textContent.includes('深度掃描'),null,{timeout:30000});
  await p.click('#scanEvents');assert(await p.evaluate(()=>!beh.all&&!beh.running));
  await p.click('#scanEvents');await wait();
  await p.click('#research summary');
  await p.selectOption('#endEvent','walls');
  console.log('refill / pull',await p.evaluate(()=>[beh.cases.filter(e=>e.kind==='refill').length,beh.cases.filter(e=>e.kind==='pull').length]));
  assert(await p.evaluate(()=>$('researchStats').rows.length===9&&beh.cases.some(e=>e.kind==='pull')&&beh.cases.some(e=>e.kind==='refill')));
  await p.click('#studyAdd');assert.equal(await p.locator('#researchStats tr').count(),17);
  await p.click('#studyClear');await p.click('#research summary');
  const all=await counts();console.log(all);
  assert.deepEqual(all,{sweep:403,ladder:9723,exhaustion:52,trapped:793,spoof:1495,zone:43});
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await p.selectOption('#behSide','B');
  assert(await p.evaluate(()=>beh.filtered.length>0&&beh.filtered.every(t=>t.side==='B')));
  await p.selectOption('#behSide','');
  await p.click('#behOld');assert.equal(await p.evaluate(()=>beh.page),1);
  await p.click('#behNew');assert.equal(await p.evaluate(()=>beh.page),0);
  assert.equal(Object.keys(all).length,6);assert(Object.values(all).every(n=>n>0));
  for(const k of Object.keys(base))assert.equal(base[k],all[k]);
  for(const k of Object.keys(all)){
   await p.selectOption('#behType',k);
   assert.equal(await p.locator('#behaviorStats tbody tr').count(),4);
   assert.equal(await p.evaluate(()=>beh.filtered.length),all[k]);
  }
  await p.selectOption('#behType','zone');
  await p.selectOption('#behHorizon',{index:3});
  const details=await p.evaluate(()=>{
   const first=beh.filtered.find(e=>e.ms+300000<=r.time);
   const s=archive.day.series,last=studyEnd(s,first.ms),stop=studyEnd(s,first.ms+300000),dir=first.side==='B'?1:-1;
   let mfe=0,mae=0,d=0;
   for(let i=last;i<stop;i++){d=(s.priceAt(i)-s.priceAt(last-1))*dir;mfe=Math.max(mfe,d);mae=Math.max(mae,-d)}
   return {computed:first.outcomes[3],independent:{d:Math.round(d*100)/100,mfe,mae}};
  });console.log(details);assert.deepEqual(details.computed,details.independent);
  const when=await p.evaluate(()=>beh.filtered.at(-1).ms);
  await p.locator('#behaviorList tr[data-index]').first().click();
  assert.deepEqual(await p.evaluate(()=>[r.time,mode,beh.filtered.at(-1).ms]),[when,'footprint',when]);
  assert.match(await p.locator('#behaviorList tr[data-index]').first().textContent(),/觀察中/);
  await p.evaluate(()=>daySeek(1756684800000));assert.equal(await p.evaluate(()=>beh.filtered.length),0);
  await p.click('#behReturn');assert.equal(await p.evaluate(()=>beh.filtered.length),all.zone);
  await p.fill('#behQty','2000');assert(await p.evaluate(()=>!beh.all&&$('behResults').hidden));
  await p.click('#exitArchive');assert(await p.evaluate(()=>beh.source===replay&&!beh.all&&!$('behaviorPanel').hidden));
  assert.deepEqual(errors,[]);assert.deepEqual(sockets,[]);assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);
  console.log('PASS whole-day spot scan, L2 cancellation, stats, jump, replay cutoff and release');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
