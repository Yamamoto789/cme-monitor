// Offline test of the default compact layout using the public historical ESZ5 excerpt.
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const assert=require('node:assert/strict');
const {rangeProfile}=require('./analytics');
const profile=rangeProfile([{ms:1,price:101,side:'B',qty:6},{ms:2,price:102,side:'A',qty:2},
  {ms:2,price:103,side:'N',qty:1},{ms:3,price:106,side:'B',qty:3}],1,1,3,4,.8);
assert.deepEqual([profile.poc,profile.val,profile.vah,profile.total,profile.delta,profile.inArea],[100,100,104,12,7,12]);
assert.equal(profile.vwap,(101*6+102*2+103+106*3)/12);
assert.deepEqual([profile.levels.get(100).delta,profile.levels.get(100).unknown],[4,1]);
(async()=>{
 const b=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
 try{
  const p=await b.newPage({offline:true,viewport:{width:1440,height:900}});
  p.setDefaultTimeout(4000);
  const errors=[];
  p.on('pageerror',e=>{errors.push(e.message);console.error(e)});
  p.on('websocket',s=>errors.push(s.url()));
  await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
  const ev=fn=>p.evaluate(fn);
  const counts=()=>ev(()=>[...$('mboSwitch').querySelectorAll('b')].map(el=>+el.textContent));
  for(const id of ['fpChart','vpCanvas','cvdCanvas','mboRail'])assert(await p.isVisible('#'+id));
  for(const id of ['histCanvas','mboLab','dom','flowPanel','studyMatches','behaviorGo','archiveToggle'])assert(!await p.isVisible('#'+id));
  assert.deepEqual(await counts(),[5,1,5]);
  assert.deepEqual(await ev(()=>[layers.series.get(65).close,layers.series.get(66).close,fp.bars.get(65).rows.get(26860)]),[-151,-95,{sell:102,buy:83,unknown:0}]);
  const pt=await ev(()=>{const b=fpCanvas.getBoundingClientRect();return [b.x+fp.g.x(65.5),b.y+fp.g.y(26860)]});
  await p.mouse.move(...pt);
  assert.match(await p.innerText('#fpInfo'),/102 × 83\s+Δ -19\s+Vol 185/);
  await p.mouse.click(pt[0],await ev(()=>fpCanvas.getBoundingClientRect().y+14));
  assert.match(await p.innerText('#mboEvidence'),/冰山候選.*6715.00.*59 口/);
  await p.click('#mboEvents [data-kind=stop]');
  assert.match(await p.innerText('#mboEvidence'),/2 個主動 ID/);
  assert(await ev(()=>r.time===3970000&&fp.g.from<=1&&fp.g.to>=1&&focusDesk.state.selected.ms===65607));
  await p.click('#eventReplay');
  assert.deepEqual(await counts(),[0,1,0]);
  await ev(()=>jump(65606));assert.deepEqual(await counts(),[0,0,0]);
  assert.equal(await p.locator('#eventReplay').count(),0);
  await ev(()=>jump(r.end));assert.deepEqual(await counts(),[8,1,5]);
  assert.deepEqual(await ev(()=>focusDesk.state.items.filter(i=>i.x.id==='6415556011527').map(i=>[i.x.price,i.size])),[[26862,45],[26860,126]]);
  await p.click('#mboEvents [data-kind=sweep]');
  assert.match(await p.innerText('#mboEvidence'),/同一主動 ID/);
  await p.click('#mboSwitch [data-kind=sweep]');
  assert.equal(await p.locator('#mboEvents [data-kind=sweep]').count(),0);
  assert(!await p.isVisible('#eventReplay'));
  await p.click('#coreSettings');await p.selectOption('#stopLevels','4');
  assert.deepEqual(await counts(),[8,0,5]);
  await p.selectOption('#priceGroup','4');await p.selectOption('#vaPct','90');
  assert.equal(await p.locator('#cvdStyle').count(),0);await p.selectOption('#vpStyle','delta');
  const totals=()=>ev(()=>{
    const d=layers.dist;
    return d.inArea>=d.total*.9&&d.total===fp.g.visible.reduce((n,b)=>n+b.volume,0)&&
      d.delta===fp.g.visible.reduce((n,b)=>n+b.delta,0)&&[...d.levels].every(([p,row])=>
        row.delta===row.buy-row.sell&&row.volume===row.buy+row.sell+row.unknown&&
        row.delta===fp.g.visible.reduce((n,b)=>n+(b.rows.get(p)?.buy||0)-(b.rows.get(p)?.sell||0),0))&&
      layers.series.get(fp.g.now).close===r.cvd;
  });
  assert(await totals());
  await p.focus('#fpChart');await p.keyboard.press('ArrowLeft');assert(await totals());
  await p.click('#toggleVp');assert(!await p.isVisible('#vpCanvas'));await p.click('#toggleVp');
  await p.click('#toggleCvd');assert(!await p.isVisible('#cvdCanvas'));await p.click('#toggleCvd');
  await p.reload();assert(await ev(()=>coreMode()&&!('cvdStyle' in snapshotControls())&&!$('sweepOn').checked&&fp.g.grid===4));
  await p.click('#coreToggle');await p.click('[data-mode=heat]');
  await p.click('#coreToggle');assert(await ev(()=>coreMode()&&mode==='footprint'&&fp.g.grid===4));
  for(const width of [1280,980,820,390]){
    await p.setViewportSize({width,height:800});await p.waitForTimeout(110);
    assert(await ev(()=>document.documentElement.scrollWidth<=innerWidth&&fp.g.edge>80),'overflow at '+width);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS core desk: three MBO overlays, replay, repricing, VRVP, Footprint, CVD, persistence and responsive layout');
 }finally{await b.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
