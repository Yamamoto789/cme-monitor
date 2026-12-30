// Use only an isolated, offline profile. Pass one .cmerec containing both markets.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const {readFileSync}=require('node:fs');
const {gunzipSync,gzipSync}=require('node:zlib');
async function main(){
  const file=process.argv[2];
  const rows=gunzipSync(readFileSync(file)).toString().trim().split('\n').slice(1,-1).map(s=>JSON.parse(s));
  const browser=await chromium.launch({channel:process.env.CME_CHROME_CHANNEL});
  try{
    const p=await browser.newPage({offline:true,viewport:{width:1480,height:980}});
    const errors=[];p.on('pageerror',e=>errors.push(String(e)));
    await p.goto(pathToFileURL(resolve(__dirname,'../CME Monitor.html')).href);
    await p.click('#coreToggle'); // Exercise the expanded workspace.
    p.setDefaultTimeout(8000);
    await p.click('#archiveToggle');
    assert(await p.isVisible('#importAgent'));
    const upload=async f=>{
      await p.setInputFiles('#agentFile',f);
      await p.waitForFunction(()=>!archive.importer);
      return p.textContent('#fillState');
    };
    assert.match(await upload({name:'spot.cmerec',mimeType:'application/octet-stream',
      buffer:gzipSync('CME-Monitor/1\n')}),/現貨.*CME-Monitor\/UM\/1.*未寫入/);
    assert.match(await upload({name:'bad.cmerec',mimeType:'application/octet-stream',
      buffer:gzipSync('CME-Monitor/UM/1\n{"symbol":"BTCUSDT","trades":[[0,2,1,9]]}\n')}),/無效/);
    assert.match(await upload(file),/已填入/);
    assert.match(await upload(file),/新增 0 筆/);
    await p.reload();await p.click('#archiveToggle');
    for(const symbol of ['BTCUSDT','ETHUSDT']){
      const batches=rows.filter(r=>r.symbol===symbol);
      const trades=batches.flatMap(b=>b.trades||[]),frames=batches.flatMap(b=>b.frames||[]);
      assert(trades.length>0&&frames.length>0);
      const result=await p.evaluate(async s=>summarizeBlocks(await listBlocks(s)),symbol);
      assert.equal(result.total,trades.length);assert.equal(result.frames,frames.length);
      await p.selectOption('#archiveSymbol',symbol);
      await p.evaluate(({symbol,first,last})=>setBounds(symbol,first,last),{
        symbol,first:Math.min(trades[0][0],frames[0].ms),last:Math.max(trades.at(-1)[0],frames.at(-1).ms)});
      await p.click('#loadArchive');await p.waitForFunction(()=>archived&&!archive.loading);
      const state=await p.evaluate(()=>{
        const end={volume:r.volume,cvd:r.cvd};
        const f=r._frames.at(-1);r.seek(f.ms);
        return {...end,bid:r.bbo.B,ask:r.bbo.A,depth:r.hasDepth};
      });
      assert.deepEqual(state,{volume:trades.reduce((v,t)=>v+Math.abs(t[3]),0),
        cvd:trades.reduce((v,t)=>v+t[3],0),bid:frames.at(-1).bid,ask:frames.at(-1).ask,depth:true});
      console.log(symbol,result,state);
      await p.click('#exitArchive');await p.click('#archiveToggle');
    }
    assert.deepEqual(errors,[]);
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
