// Optional offline real-file test. Pass the ETHUSDT 2025-09-01 trades ZIP and Tardis incremental CSV.GZ.
const assert=require('node:assert/strict'),{chromium}=require('playwright');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
async function main(){
 const b=await chromium.launch();
 try{
  const p=await b.newPage({offline:true,viewport:{width:1480,height:950}});
  const errors=[],sockets=[];
  p.on('pageerror',e=>{errors.push(e.message);console.error(e)});
  p.on('websocket',s=>sockets.push(s.url()));
  await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
  await p.click('#coreToggle'); // Exercise the expanded workspace.
  p.setDefaultTimeout(10000);
  await p.click('#onlineToggle');await p.selectOption('#onlineSymbol','ETHUSDT');
  await p.fill('#dayDate','2025-09-01');
  assert.match(await p.getAttribute('#l2Link','href'),/incremental_book_L2\/2025\/09\/01\/ETHUSDT/);
  const wait=async()=>{
    await p.waitForFunction(()=>!online.controller&&!archive.loading,null,{timeout:240000});
    console.log(await p.textContent('#onlineStatus'));
  };
  await p.setInputFiles('#dayFile',process.argv[2]);await wait();
  assert(await p.evaluate(()=>!r.l2&&l2View.result.reactions.length>0&&l2View.tab==='reactions'));
  await p.setInputFiles('#l2File',process.argv[3]);await wait();
  assert(await p.evaluate(()=>!!r.l2&&dayActive()));
  assert.deepEqual(await p.evaluate(()=>[r.volume,r.cvd,archive.day.depth.rows,archive.day.depth.updates,archive.day.depth.resets]),
    [51383003950000,-2153550870000,43579935,863964,2]);
  for(const [t,a,aq,bid,bq] of [[1015,4391.4,4603990000,4391.39,1090830000],[60000,4389.96,297180000,4389.95,8163600000],[43262000,4392.28,906230000,4392.27,9895510000],[86399999,4314.51,13190000,4314.50,11988020000]]){
    const data=await p.evaluate(async t=>{
      const stamp=performance.now();
      await daySeek(1756684800000+t);
      return {top:Array.from(r._frames[r.frames-1].raw.slice(0,4)),qty:l2View.result.levels.get('B'+r.bbo.B)?.qty,
        counts:['walls','changes','absorptions','reactions'].map(k=>l2View.result[k].length),
        ms:performance.now()-stamp};
    },t);
    console.log(t,data);assert.deepEqual(data.top,[a,aq,bid,bq]);assert.equal(data.qty,bq);
  }
  await p.click('[data-mode="footprint"]');
  await p.locator('#dom td[data-l2]').first().click();
  assert.match(await p.textContent('#details'),/持續/);
  await p.click('#l2Unpin');
  for(const tab of ['walls','changes','absorptions','reactions']){
    await p.click('[data-list="'+tab+'"]');
    assert(await p.locator('#l2Table [data-at]').count()>0,tab);
  }
  await p.locator('#l2Table tr[data-at]').first().click();
  await p.evaluate(()=>daySeek(1756684800901));
  assert(await p.evaluate(()=>!r.hasDepth&&!l2View.result.walls.length&&!r.flow.depth.size));
  await p.evaluate(()=>jump(1756684800902));
  assert(await p.evaluate(()=>r.hasDepth&&l2View.result.levels.get('B4391.39').qty===1335300000));
  await p.click('#exitArchive');
  assert(await p.evaluate(()=>!archive.day&&!l2View.result&&!l2View.book&&$('l2Panel').hidden));
  assert.deepEqual(await p.evaluate(()=>indexedDB.databases()),[]);assert.deepEqual(sockets,[]);assert.deepEqual(errors,[]);
  console.log('PASS offline L2 reconstruction, analysis tabs, rewind and release');
 }finally{await b.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
