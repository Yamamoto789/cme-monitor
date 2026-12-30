const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path'),{pathToFileURL}=require('node:url');
const {tickSeries}=require('./event-study.js'),{annotateContext,caseFilter}=require('./conditions.js');
const {groupBars,clusters}=require('./flow.js');
const series=tickSeries([{ms:0,side:'B',exact:100,qty:2},{ms:10000,side:'B',exact:98,qty:10},{ms:60000,side:'A',exact:99,qty:3},{ms:61000,side:'A',exact:99,qty:40}]);
const list=[{ms:10000,reference:98,kind:'sweep',side:'B'},{ms:60000,reference:99,kind:'zone',side:'B'}];
annotateContext(series,list,60000);
assert.deepEqual(list.map(e=>e.div),['','B']);assert.equal(list[1].cvd60,7);
const config={within:50000,kind:'zone',lead:'sweep',clock:ms=>ms/1000,div:true,start:5,end:61,until:60000};
assert.equal(caseFilter(list,config).length,1);
for(const opt of [{start:11},{end:60},{within:49999},{until:59999},{side:'A'}])assert.equal(caseFilter(list,{...config,...opt}).length,0);
const bar=groupBars([{ms:0,price:100,qty:1,side:'A'},{ms:1,price:103,qty:1,side:'A'},{ms:2,price:106,qty:7,side:'B'}],5000,4).get(0);
assert.equal(bar.rows.get(100).sell,2);assert(clusters(bar,3,1,1).buy.has(104));
function fixture(symbol,p,date='2025-09-22'){
 const row=(ms,a,s,q,price,id)=>[date+'T13:30:'+String(ms).padStart(2,'0')+'.001000000Z',160,55,a,s,price,q,id,128,symbol].join(',');
 const csv=['ts_recv,rtype,instrument_id,action,side,price,size,order_id,flags,symbol',row(0,'R','N',0,'',0),row(1,'A','B',7,p,123),row(2,'A','A',10,p+1,124),row(3,'T','B',3,p+1,125),row(4,'T','A',2,p,126)];
 return {name:symbol+'.csv',mimeType:'text/csv',buffer:Buffer.from(csv.join('\n'))};
}
(async()=>{
 const b=await chromium.launch();
 try{
 const p=await b.newPage({offline:true,viewport:{width:1480,height:980}});
 p.setDefaultTimeout(9000);
 const errors=[];p.on('pageerror',e=>{errors.push(e.message);console.error(e)});
 await p.goto(pathToFileURL(path.resolve(__dirname,'../CME Monitor.html')).href);
 await p.click('#coreToggle'); // Exercise the expanded workspace.
 const ev=fn=>p.evaluate(fn);
 await p.click('#syncHeat');await p.selectOption('#priceGroup','4');
 assert(await ev(()=>fp.g.grid===4&&[...fp.bars.values()].every(b=>[...b.rows.keys()].every(k=>!(k%4)))));
 await p.locator('#syncCanvas').scrollIntoViewIfNeeded();
 const box=await p.locator('#syncCanvas').boundingBox();
 await p.mouse.move(box.x+250,box.y+65);
 assert(await ev(()=>layers.hover?.peerMs&&$('heatRead').textContent.includes('UTC')));
 await p.click('#fpStyle');await p.selectOption('#fpColors','橙／藍');
 await p.click('#savePreset');await p.selectOption('#priceGroup','2');await p.click('#applyPreset');
 assert.equal(await ev(()=>fp.g.grid),4);
 await p.click('#fullDesk');await p.waitForFunction(()=>!!document.fullscreenElement||document.documentElement.classList.contains('deskOnly'));
 await p.click('#fullDesk');await p.waitForFunction(()=>!document.fullscreenElement&&!document.documentElement.classList.contains('deskOnly'));
 for(const tab of ['queue','fills','ice','stops','sweeps','life'])await p.click('#mboLab [data-tab="'+tab+'"]');
 await p.fill('.mboId','6415555952189');await p.press('.mboId','Enter');
 assert(await ev(()=>focused==='6415555952189'&&$('mboLab').querySelectorAll('tr').length>1));
 await p.click('#scanEvents');await p.waitForFunction(()=>!beh.running);
 await p.click('#research summary');await p.selectOption('#endEvent','trapped');
 assert.equal(await p.locator('#researchStats tr').count(),5);
 await p.selectOption('#leadEvent','sweep');await p.selectOption('#endEvent','absorb');
 await p.check('#requireCvd');assert.equal(await p.locator('#researchStats tr').count(),5);
 await p.uncheck('#requireCvd');await p.selectOption('#leadEvent','');await p.selectOption('#endEvent','trapped');
 await p.click('#usOpen');assert.equal(await p.locator('#researchExamples tr[data-ms]').count(),0);
 await p.click('#studyAll');await p.click('#studyAdd');assert.equal(await p.locator('#researchStats tr').count(),9);
 await p.click('#studyAdd');assert.equal(await p.locator('#researchStats tr').count(),9);
 const load=async file=>{await p.setInputFiles('#contractInput',file);await p.waitForFunction(()=>!$('openContract').disabled);console.log(await p.textContent('#contractNote'))};
 await load(fixture('GCZ5',3000.1));assert.deepEqual(await ev(()=>[contract.symbol,contract.tick,fmt(r.bbo.B),fp.g.grid]),['GCZ5',.1,'3000.10',1]);
 await p.selectOption('#priceGroup','5');
 await load(fixture('NQZ5',21000.25));assert.deepEqual(await ev(()=>[contract.symbol,contract.tick,fmt(r.bbo.B),fp.g.grid]),['NQZ5',.25,'21000.25',1]);
 await p.click('#scanEvents');await p.waitForFunction(()=>!beh.running);
 await p.click('#studyAdd');
 await load(fixture('NQZ5',21000.25,'2025-09-23'));
 await p.click('#scanEvents');await p.waitForFunction(()=>!beh.running);
 await p.click('#studyAdd');assert.match(await p.textContent('#researchDates'),/2025-09-22.*2025-09-23/);
 await load(fixture('NQZ5',20000.01));assert.equal(await ev(()=>fmt(r.bbo.B)),'21000.25');
 await p.selectOption('#source','GCZ5.2025-09-22');assert.equal(await ev(()=>fp.g.grid),5);
 await p.selectOption('#source','cme');assert.equal(await ev(()=>fp.g.grid),4);
 await load(path.resolve(__dirname,'../.local-data/sample.csv'));
 assert.deepEqual(await ev(()=>[contract.symbol,contract.events.length,r.volume]),['ESZ5',100000,10458]);
 assert.deepEqual(errors,[]);
 console.log('PASS MBO, tick grouping, dual chart, crosshair, templates, fullscreen, filters, imports, isolation');
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
