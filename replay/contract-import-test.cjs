const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const url=file=>pathToFileURL(resolve(__dirname,'..',file)).href;
const day=86400000;
const csv=(date,id=11)=>({name:date+'.csv',mimeType:'text/csv',buffer:Buffer.from([
  'ts_recv,action,price,side,size,flags,order_id,symbol,instrument_id,rtype',
  date+'T00:00:00Z,R,,N,0,128,0,NQZ6,'+id+',160',
  date+'T01:30:00Z,T,20000.25,B,10,128,1,NQZ6,'+id+',160',
  date+'T23:59:59Z,T,20000.75,A,7,128,2,NQZ6,'+id+',160'
].join('\n'))});
(async()=>{
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const p=await browser.newPage({offline:true,viewport:{width:1440,height:900}});
    p.setDefaultTimeout(5000);
    const errors=[];
    p.on('pageerror',e=>{errors.push(e.message);console.error(e)});
    await p.goto(url('CME Monitor.html'));
    await p.setInputFiles('#contractInput',[csv('2026-10-03'),csv('2026-10-01')]);
    await p.waitForFunction(()=>contract.symbol==='NQZ6');
    await p.selectOption('#priceGroup','4');
    await p.selectOption('#span',String(day));
    assert.deepEqual(await p.evaluate(()=>[[...fp.bars.keys()],r.cvd,layers.dist.total,fp.bars.get(2).raw,
      chartDate(r.time)]),[[0,2],6,34,{open:80001,high:80003,low:80001,close:80003},'10-03']);
    await p.click('#back');
    assert(await p.evaluate(()=>r.cvd===3&&fp.bars.size===1&&layers.dist.total===17));
    for(const [second,message] of [[csv('2026-10-01'),'重疊'],[csv('2026-10-02',22),'instrument_id']]){
      await p.setInputFiles('#contractInput',[csv('2026-10-01'),second]);
      await p.waitForFunction(msg=>$('contractNote').textContent.includes(msg),message);
      assert(await p.evaluate(()=>r.cvd===3&&fp.bars.size===1));
    }
    assert.deepEqual(errors,[]);
    console.log('PASS multi-file contracts and rejection');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
