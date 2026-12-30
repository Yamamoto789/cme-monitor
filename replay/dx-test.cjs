const {DxTape,dxDecode,dxProducts}=require('./dxfeed.js');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const book=new DxTape(dxProducts.es);
const t={eventSymbol:'/ES:XCME',eventType:'TimeAndSale',type:'NEW',validTick:true,sequence:0,time:100,price:5500.5,size:6,aggressorSide:'BUY'};
const send=(index,other)=>book.ingest({...t,index,...other});
assert.equal(dxDecode('{"index":9100032421486521292}').index,'9100032421486521292');
send(2);send(2);send(3,{time:99,aggressorSide:'SELL'});send(4,{validTick:false});send(5,{spreadLeg:true});
send(6,{eventType:'Summary'});send(7,{eventSymbol:'SPY'});book.flush();
assert.deepEqual(book.trades.map(t=>[t.side,t.price]),[['A',22002],['B',22002]]);
send(2,{type:'CORRECTION',size:3,aggressorSide:'UNDEFINED'});send(3,{type:'CANCEL'});book.flush();
assert.equal(book.unknown,3);assert.equal(book.trades.length,1);
(async()=>{
 const browser=await chromium.launch();
 try{
 const net=process.argv.includes('--network');
 const p=await browser.newPage({offline:!net,viewport:{width:1440,height:900}});
 const errors=[];
 p.on('pageerror',e=>{console.log(e.message);errors.push(e.message)});
 p.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,160))});
 await p.goto(pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
 p.setDefaultTimeout(15000);
 assert(await p.evaluate(()=>!events.length&&!midnightSample.length));
 if(!net){
  await p.waitForSelector('#monthRetry');
  assert(await p.evaluate(()=>!stocked&&!r.trades.length));
 }else{
  await p.waitForFunction(()=>stocked&&r.month,null,{timeout:120000});
  assert(!await p.isVisible('#mboRail'));
  for(const symbol of ['spy','es','nq','gc','aapl']){
   await p.selectOption('#source','dx:'+symbol);
   assert(!await p.isVisible('#mboRail'));
   await p.waitForFunction(()=>$('dxSummary').textContent||stocked);
   await p.waitForTimeout(symbol.length>2?5200:800);
   console.log(symbol,await p.evaluate(()=>[$('dxState').textContent,$('dxMeta').textContent,$('dxSummary').textContent.length,stocked]));
   if(symbol.length>2){
    await p.waitForFunction(()=>stocked&&r.trades.length&&layers.dist?.total>0);
    if(process.env.SHOT)await p.screenshot({path:process.env.SHOT+'/dx.png'});
    assert(await p.evaluate(()=>layers.series.size>0&&fp.g.visible.length>0&&$('coreLast').textContent.includes(fmt(r.trades.at(-1).price))));
   }
  }
  await p.click('#dxStop');assert.equal(await p.textContent('#dxState'),'已停止');
  await p.selectOption('#source','month');
  await p.waitForFunction(()=>stocked&&r.month&&shutdown===null,null,{timeout:120000});
 }
 if(net)for(const width of [1240,980,390]){
  await p.setViewportSize({width,height:850});await p.waitForTimeout(120);
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&fp.g.edge>80));
 }
 assert.deepEqual(errors,[]);console.log('PASS hosted demo, tape deduplication and corrections');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
