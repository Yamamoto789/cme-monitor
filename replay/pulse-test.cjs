const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const url=pathToFileURL(require('node:path').resolve('.local-data/pulse/index.html')).href;
(async()=>{
  const browser=await chromium.launch({channel:'chrome'});
  try{
    for(const [width,height] of [[1280,850],[390,844],[320,700]]){
      const p=await browser.newPage({viewport:{width,height},offline:true});
      p.setDefaultTimeout(2500);
      const errors=[];
      p.on('pageerror',e=>errors.push(e.message));
      p.on('request',r=>{if(r.url()!==url)errors.push(r.url())});
      await p.goto(url);
      const label=id=>p.locator('#'+id).innerText();
      const click=id=>p.locator('#'+id).click();
      await p.screenshot({path:'.local-data/pulse-'+width+'.png',fullPage:true});
      assert.equal(await label('qty'),'500');
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),width);
      assert(await p.evaluate(()=>{const a=document.querySelector('.focus').getBoundingClientRect(),b=document.querySelector('#depth').getBoundingClientRect();return a.top>=b.top&&a.bottom<=b.bottom}));
      await click('nq');assert.equal(await label('qty'),'20');assert.match(await label('level'),/20000.00/);
      await click('es');await click('base');assert.equal(await label('qty'),'20');
      for(const [q,match] of [['20',27],['500',28],['500',27],['20',28]]){
        await click('next');assert.equal(await label('qty'),q);
        assert.match(await label('verified'),new RegExp(match+' / 28'));
      }
      await click('prev');assert.match(await label('queue'),/等待/);
      await click('restart');assert.match(await label('step'),/^步驟 1 /);
      await p.selectOption('#rate','.05');await click('play');await p.waitForTimeout(160);await click('play');
      assert.match(await label('play'),/播放/);
      await p.selectOption('#rate','.25');await click('play');
      await p.waitForFunction(()=>document.getElementById('qty').textContent==='500');
      await p.waitForFunction(()=>document.getElementById('play').textContent.includes('重播'));
      assert.equal(await label('qty'),'20');
      await p.selectOption('#rate','4');await click('play');await p.waitForTimeout(220);
      assert.match(await label('step'),/147 \/ 147/);
      await p.locator('#seek').press('Home');assert.match(await label('step'),/^步驟 1 /);
      assert.deepEqual(errors,[]);
      console.log(width,'OK');
      await p.close();
    }
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
