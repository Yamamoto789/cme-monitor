// Run against the staged public page or the Rust loopback server.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
 const browser=await chromium.launch();
 try{
 const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
 const errors=[];p.on('pageerror',e=>{console.error(e.message);errors.push(e.message)});
 const address=process.argv[2]||pathToFileURL(resolve('cme-monitor-demo/index.html')).href;
 const shot=async n=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+n+'.png'})};
 const ready=()=>p.waitForFunction(()=>stocked&&fp.g&&!!recognition.result&&!$('depthStatus').textContent.includes('載入'),null,{timeout:40000});
 await p.goto(address);await ready();
 const rust=await p.isVisible('#historyHour')||await p.evaluate(()=>!!document.querySelector('meta[name="depth-history"]'));
 if(rust){
   console.log('service',await p.textContent('#depthStatus'));
   assert.match(await p.textContent('#depthStatus'),/服務/);
 }
 assert(!await p.isVisible('#ladderChart'));
 await p.tap('#ladderToggle');await p.waitForSelector('#ladderChart');
 await p.waitForFunction(()=>futuresDesk.data.frames.length>3,null,{timeout:45000});
 await shot('mobile-ladder');
 const dims=await p.evaluate(()=>[$('ladderChart').getBoundingClientRect().width,fp.g.edge,document.documentElement.scrollWidth]);
 console.log('mobile DOM',dims);assert(dims[0]<=118&&dims[1]>=190&&dims[2]<=390);
 await p.setViewportSize({width:1440,height:900});await p.waitForTimeout(450);
 await shot('desktop-ladder');
 if(await p.evaluate(()=>depthHistory.memoryOnly)){
   const stamp=await p.evaluate(()=>depthHistory.frames(futuresDesk.data).at(-1).ms);
   await p.reload();await ready();
   await p.waitForFunction(()=>futuresDesk.data.frames.length>=3);
   assert(await p.evaluate(async t=>depthHistory.frames(futuresDesk.data).every(f=>f.ms>t)&&
      !(await indexedDB.databases()).some(d=>d.name==='CME-depth-history'),stamp));
 }else{
 const stamp=await p.evaluate(async()=>{
   const d=futuresDesk.data,t=Date.now()-260000,mid=48000.05;
   const item={ms:t,lo:47875,mid,levels:new Float32Array(251).fill(1),bestBid:48000,bestAsk:48000.1};
   item.levels[120]=73.25;
   depthHistory.record(d,item);depthHistory.record(d,{...item,mid:0});
   return t;
 });
 await p.waitForFunction(async t=>{
   const req=indexedDB.open('CME-depth-history');
   const db=await query(req);
   try{return !!(await query(db.transaction('btc-usdm-v1').objectStore('btc-usdm-v1').get(Math.floor(t/1000))))}
   finally{db.close()}
 },stamp);
 await p.reload();await ready();
 assert(await p.evaluate(t=>{
   const d=futuresDesk.data,all=depthHistory.frames(d),hits=all.filter(f=>f.ms===t);
   return hits.length===1&&hits[0].levels[120]===73.25&&!d.frames.some(f=>f.ms===t)&&!('session' in hits[0]);
 },stamp),'restored snapshots must not enter live signals');
 }
 await p.tap('#mapToggle');await p.waitForSelector('#liqMap');
 if(rust){
   await p.selectOption('#historyHour','1');
   await p.waitForFunction(()=>!!depthHistory.archive&&!$('depthStatus').textContent.includes('讀取中'));
   assert.equal(await p.textContent('#depthStatus'),'沒有快照');
   await p.selectOption('#historyHour','0');
 }
 await p.waitForFunction(()=>futuresDesk.data.frames.length>=4,null,{timeout:45000});
 const map=p.locator('#liqMap'),r=await map.boundingBox();
 await p.mouse.move(r.x+r.width-15,r.y+80);await p.mouse.wheel(0,-120);await p.waitForTimeout(120);
 assert.equal(await p.inputValue('#mapRange'),'20');
 await p.mouse.down();await p.mouse.move(r.x+r.width-15,r.y+38);await p.mouse.up();
 assert.equal(await p.inputValue('#mapRange'),'10');
 await p.tap('#heatIn');assert.equal(await p.inputValue('#mapRange'),'5');
 await p.tap('#heatReset');assert.equal(await p.inputValue('#mapRange'),'50');
 await p.setViewportSize({width:390,height:844});await p.waitForTimeout(300);
 const bounds=await map.boundingBox(),cdp=await p.context().newCDPSession(p);
 const pinch=async(horizontal)=>{
   const point=(x,y,id)=>({x:bounds.x+x,y:bounds.y+y,id});
   const touch=(type,d)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:d?[point(135-(horizontal?d:0),140-(horizontal?0:d),1),point(135+(horizontal?d:0),140+(horizontal?0:d),2)]:[]});
   await touch('touchStart',40);await touch('touchMove',71);await touch('touchEnd');await p.waitForTimeout(120);
 };
 await pinch(false);assert(+(await p.inputValue('#mapRange'))<50);
 await pinch(true);assert.equal(await p.inputValue('#mapSpan'),'60000');
 await p.selectOption('#mapRange','1');await p.waitForTimeout(200);await shot('mobile-map');
 assert(await p.evaluate(()=>document.documentElement.scrollWidth<=390));
 const result=await p.evaluate(()=>{
   const d=futuresDesk.data,original=depthHistory.frames,orig=d.frames,span=$('mapSpan'),range=$('mapRange'),times=[],ctx=$('liqMap').getContext('2d'),badges=[];
   const old=ctx.fillText,oldState=[span.value,range.value];
   try{
     depthHistory.frames=d=>d.frames;span.value='3600000';range.value='50';
     const levels=Float32Array.from({length:251},(_,i)=>.5+(i%11)**2);
     const rows=Array.from({length:3600},(_,i)=>({ms:1000000+i*1000,mid:48000.05,lo:47875,levels,bestBid:48000,bestAsk:48000.1}));
     ctx.fillText=function(t,x,y,...a){if(/^[AB] /.test(t))badges.push([t,y]);return old.call(this,t,x,y,...a)};
     for(let i=0;i<15;i++){
       d.frames=rows.slice(i);const t=performance.now();futuresDesk.heat();times.push(performance.now()-t);
     }
     times.sort((a,b)=>a-b);
     return {badges:badges.slice(-2),median:times[7],max:times[14]};
   }finally{depthHistory.frames=original;d.frames=orig;ctx.fillText=old;[span.value,range.value]=oldState;futuresDesk.heat()}
 });
 console.log('390px, 3600 snapshots, render ms',result);
 assert.deepEqual(result.badges.map(a=>a[0]),['A 48000.1','B 48000.0']);
 assert(result.badges[1][1]-result.badges[0][1]>=19);
 assert.deepEqual(errors,[]);console.log('PASS cache reload, isolation, DOM, price axis, wheel, touch pinch and quote badges');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
