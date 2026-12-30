// Offline interaction tests against the actual self-contained build.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
async function main(){
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const p=await browser.newPage({offline:true,viewport:{width:1440,height:1000},deviceScaleFactor:2});
    p.setDefaultTimeout(5000);
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    await p.click('#coreToggle'); // Exercise the expanded workspace.
    const point=(m,price,cvd=false)=>p.evaluate(({m,price,cvd})=>{
      const b=(cvd?cvdCanvas:fpCanvas).getBoundingClientRect();
      return [b.left+fp.g.x(m+.5),b.top+(cvd?30:fp.g.y(price))];
    },{m,price,cvd});
    const drag=async(a,b)=>{
      await p.mouse.move(...a);await p.mouse.down();await p.mouse.move(...b,{steps:6});await p.mouse.up();
    };
    const mark=()=>p.evaluate(()=>layers.notes.items);
    const totals=()=>p.evaluate(()=>[layers.dist.total,layers.dist.delta,layers.dist.poc]);
    assert(await p.evaluate(()=>layers.dist.total===fp.g.visible.reduce((s,b)=>s+b.volume,0)&&layers.series.get(66).close===r.cvd));
    await p.mouse.move(...await point(65,26860));
    assert.match(await p.getAttribute('#cvdCanvas','aria-label'),/01:05:00 -151/);
    await p.mouse.move(...await point(64,0,true));
    assert.match(await p.innerText('#fpInfo'),/01:04:00/);
    const side=await p.evaluate(()=>{const b=vpCanvas.getBoundingClientRect();return [b.left+20,b.top+fp.g.y(26860)]});
    await p.mouse.click(...side);
    assert.equal(await p.evaluate(()=>picked),26860);
    await p.click('#follow');
    await p.click('#drawingModes [data-tool="range"]');
    await drag(await point(65,26860),await point(64,26852));
    const original=await totals();
    assert.deepEqual(original.slice(0,2),[797,135]);
    assert.match(await p.innerText('#rangeInfo'),/01:04:00.*01:06:00/);
    const start=await p.evaluate(()=>fp.g.right);
    await drag(await point(62,0,true),await point(64,0,true));
    assert(await p.evaluate(start=>fp.g.right<start-1,start));
    assert.deepEqual(await totals(),original);
    await p.mouse.move(...await point(63,0,true));await p.mouse.wheel(0,-120);
    await p.waitForFunction(()=>fp.width!=null);
    assert.deepEqual(await totals(),original);
    await p.selectOption('#span','15000');
    assert.deepEqual(await totals(),original);
    await p.selectOption('#span','60000');
    await p.click('#busy');
    assert(await p.evaluate(()=>layers.dist.total===r.trades.filter(t=>t.ms>=3840000).reduce((n,t)=>n+t.qty,0)));
    await p.click('#back');await p.click('#back');
    assert.deepEqual(await totals(),[0,0,null]);
    await p.evaluate(()=>jump(3970000));assert.deepEqual(await totals(),original);
    await p.click('#clearRange');assert(await p.isHidden('#rangeBar'));
    await p.click('#drawingModes [data-tool="line"]');
    await p.mouse.click(...await point(62,26852));
    assert.deepEqual(await mark(),[{kind:'line',p1:26852}]);
    await drag(await point(62,26852),await point(62,26855));
    assert.equal((await mark())[0].p1,26855);
    await p.click('#drawingModes [data-tool="box"]');
    await drag(await point(64,26853),await point(62,26849));
    assert.deepEqual((await mark())[1],{kind:'box',t1:3720000,t2:3900000,p1:26849,p2:26853});
    const corner=await p.evaluate(()=>{const b=fpCanvas.getBoundingClientRect();return [b.left+fp.g.x(65),b.top+fp.g.y(26853)-fp.g.step/2]});
    await drag(corner,await point(65,26854));
    assert.equal((await mark())[1].p2,26854);
    await p.click('#deleteMark');assert.equal((await mark()).length,1);
    await p.click('#undoMark');assert.equal((await mark()).length,2);
    await p.click('#drawingModes [data-tool="line"]');await p.keyboard.press('Escape');
    assert.equal(await p.evaluate(()=>layers.tool),'pan');
    await p.click('#toggleCvd');assert(await p.isHidden('#cvdCanvas'));
    await p.click('#toggleVp');assert(await p.isHidden('#vpCanvas'));
    await p.click('#toggleCvd');await p.click('#toggleVp');
    for(const width of [390,1150,1440]){
      await p.setViewportSize({width,height:850});
      await p.waitForFunction(()=>fp.g.edge===fpCanvas.clientWidth-73);
      assert(await p.evaluate(()=>vpCanvas.clientHeight===fpCanvas.clientHeight&&document.documentElement.scrollWidth<=innerWidth));
    }
    assert.deepEqual(errors,[]);
    console.log('PASS: VP + CVD, range lock across pan, zoom, period and rewind, editable drawings, undo, responsive sizing');
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
