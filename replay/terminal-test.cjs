const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:1280,height:720}});
    p.setDefaultTimeout(6000);
    const errors=[];
    p.on('pageerror',e=>{console.error(e.message);errors.push(e.message)});
    const ready=()=>p.waitForFunction(()=>stocked&&fp.g&&recognition.result?.rows.length>2000,null,{timeout:50000});
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    await ready();
    const settle=()=>p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok())))));
    const shot=async name=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+name+'.png'})};
    const dims=()=>p.evaluate(()=>[fp.g.edge,fp.g.bottom,fpCanvas.getBoundingClientRect().top,document.documentElement.scrollWidth,document.body.scrollHeight]);
    await settle();
    const initial=await dims();
    console.log('default',initial);
    assert(initial[2]<130&&initial[1]>425);
    await p.click('#sideButton');await settle();
    assert(!await p.isVisible('#scanPanel'));assert((await dims())[0]>initial[0]+200);
    await p.reload();await ready();await settle();
    assert.equal(await p.getAttribute('#sideButton','aria-expanded'),'false');
    await p.click('#sideButton');await settle();
    assert.equal((await dims())[0],initial[0]);
    await p.click('#mobileLevels');
    await p.click('#levelHistory summary');
    assert(await p.isVisible('#historyRows'));await p.click('#levelHistory summary');
    const open=async id=>{
      await p.click('#'+id+'Button');
      await p.waitForSelector('#'+id+'Menu:popover-open');
      await settle();
      assert(await p.evaluate(id=>{
        const r=$(id+'Menu').getBoundingClientRect();
        return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;
      },id));
    };
    await open('feed');
    assert(await p.isVisible('#onlineToggle')&&await p.isVisible('#liveToggle'));
    await p.click('#helpBtn');assert(await p.isVisible('#help'));await p.keyboard.press('Escape');
    await open('review');await p.click('#back');
    assert(await p.evaluate(()=>!r.follow&&r.time<r.end));
    await p.click('#liveEdge');await settle();
    assert(await p.evaluate(()=>r.follow&&!$('reviewMenu').matches(':popover-open')));
    await open('audit');await p.click('#signalAudit');assert(await p.isVisible('#signalDialog'));
    await p.keyboard.press('Escape');await open('audit');await p.click('#jointOpen');
    assert(await p.isVisible('#jointDialog'));await p.keyboard.press('Escape');
    await p.click('#domLaunch');await settle();assert(await p.isVisible('#domPanel'));
    await p.click('#sideButton');await settle();assert(!await p.isVisible('#domPanel'));
    await p.click('#sideButton');await p.click('#domBack');await settle();
    assert(await p.isVisible('#nearBook'));
    assert(await p.evaluate(()=>{const t=Array.from($('foundEvents').querySelectorAll('button'),b=>+b.dataset.time);return t.length&&t.every((v,i)=>!i||v<=t[i-1])}));
    await p.click('#foundEvents button:first-child');
    assert.equal(await p.getAttribute('#holdLevel','aria-pressed'),'true');
    await p.click('#holdLevel');
    for(const [width,height] of [[1280,720],[1440,900],[1024,768],[390,844],[360,800]]){
      await p.setViewportSize({width,height});await p.evaluate(()=>scrollTo(0,0));await p.waitForTimeout(350);
      const d=await dims();
      console.log(width,d);await shot('desk'+width);
      assert(d[3]<=width);
      if(width>1000)assert(d[4]<=height+2&&d[2]<130);
      else{
        assert(d[2]<245);
        assert(!await p.isVisible('#scanPanel'));
        for(const id of ['feed','review']){await open(id);await p.keyboard.press('Escape')}
        await p.click('#sideButton');
        await open('audit');await p.keyboard.press('Escape');
        await p.click('#mobileDismiss');
      }
    }
    assert.deepEqual(errors,[]);
    console.log('PASS menus, replay, verification, Smart DOM, side preference, event selection and responsive sizes');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
