const clickDeskControl=require('./desk-controls.cjs');
const {chromium}=require('playwright'),fs=require('fs'),assert=require('assert/strict');
const path=require('node:path'),{execFileSync}=require('node:child_process');
const output=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'cme-joint-'));
console.log('Test directory',output);
(async()=>{const b=await chromium.launch();try{
const p=await b.newPage({viewport:{width:1280,height:720}}),errors=[];
p.on('pageerror',e=>{console.log(e.message,e.stack.slice(0,200));errors.push(e.message)});
await p.goto(process.argv[2]||require('url').pathToFileURL(path.resolve(__dirname,'../cme-monitor-demo/index.html')).href);
await p.waitForFunction(()=>r.connected&&recognition.result?.rows.length>2000,null,{timeout:65000});
await clickDeskControl(p,'jointOpen');await p.click('#jointDepth');
console.log('range',await p.textContent('#jointRange'));
const data=await p.evaluate(async()=>{
const stop=jointFlow.report.stop,arr=[];
for(let t=stop-90*DAY;t<stop;t+=10*DAY)arr.push(...await recentApi('klines?symbol=BTCUSDT&interval=15m&limit=960&startTime='+t+'&endTime='+(t+10*DAY-1),new AbortController().signal));
return arr;
});fs.writeFileSync(output+'/raw.json',JSON.stringify(data));
await p.waitForFunction(()=>!pastDepth.data.busy&&futuresDesk.data.oi.size>7800,null,{timeout:160000});
console.log('status',await p.textContent('#jointStatus'));
assert(await p.evaluate(()=>pastDepth.data.days.size>0));
assert.equal(data.length,8640);
const save=async key=>{const t=await p.evaluate(()=>jointFlow.report.stats);fs.writeFileSync(output+'/'+key+'.json',JSON.stringify(t));};
await save('all');
await p.screenshot({path:output+'/study.png'});
const dl=p.waitForEvent('download');await p.click('#jointExport');await (await dl).saveAs(output+'/study.csv');
await p.selectOption('#jointSpacing','separate');await save('separate');
await p.selectOption('#jointSpacing','all');
for(const d of ['1','-1']){await p.selectOption('#jointDir',d);await save('dir'+d)}
const data2=await p.evaluate(()=>({oi:[...futuresDesk.data.oi],depth:[...pastDepth.data.quarters],rows:jointFlow.report.visible}));
fs.writeFileSync(output+'/actual.json',JSON.stringify(data2));
assert.equal(fs.readFileSync(output+'/study.csv','utf8').trim().split('\n').length,data2.rows.length+1);
execFileSync('python3',[path.resolve(__dirname,'verify-joint.py'),output],{stdio:'inherit'});
await p.keyboard.press('Escape');
// Replay a prefix of real bars at five different dates and compare to full history.
const audit=await p.evaluate(()=>{
 const stop=jointFlow.report.stop,full=jointFlow.candidates(r,stop,12);
 return [2,8,13,20,25].every(n=>{
   const end=stop-n*DAY+7*QUARTER;
   const prefix=jointFlow.candidates(r,end,12);
   return prefix.length>0&&JSON.stringify(prefix)===JSON.stringify(full.filter(t=>t.ms<end));
 });
});
assert(audit);
await p.selectOption('#jointMode','only');await p.waitForTimeout(500);
await p.screenshot({path:output+'/main.png',fullPage:true});
assert(await p.evaluate(()=>recognition.result.events.every(e=>e.joint&&e.ms<=recognition.result.end&&e.m===Math.floor(e.ms/QUARTER))));
assert(await p.evaluate(()=>document.body.scrollHeight<=722));
if(await p.locator('#foundEvents button.joined').count())await p.locator('#foundEvents button.joined').first().click();
await p.selectOption('#span','3600000');assert(await p.evaluate(()=>!recognition.result.events.some(e=>e.joint)));
await p.selectOption('#span','900000');await p.selectOption('#jointMode','all');await p.setViewportSize({width:390,height:844});await clickDeskControl(p,'jointOpen');await p.waitForTimeout(300);await p.screenshot({path:output+'/mobile.png'});
await p.click('#jointPeriod button[data-period=early]');
assert(await p.evaluate(()=>document.body.scrollWidth<=390&&document.querySelector('.jointTable').scrollWidth<=document.querySelector('.jointTable').clientWidth+1));
assert.deepEqual(errors,[]);
console.log('PASS raw prices, decisions, filters, prefix checks, CSV, mobile and desktop');
}finally{await b.close()}})();
