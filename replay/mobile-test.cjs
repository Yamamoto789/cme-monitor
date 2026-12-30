const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const errors=[];
    p.on('pageerror',err=>errors.push(err.message));
    p.setDefaultTimeout(6000);
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    const ready=()=>p.waitForFunction(()=>stocked&&fp.g?.visible.length>5&&recognition.result?.rows.length,null,{timeout:50000});
    const settle=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))));
    const tap=async id=>{await p.tap('#'+id);await settle()};
    const show=async id=>assert(await p.isVisible('#'+id),id+' should be visible');
    const hide=async id=>assert(!await p.isVisible('#'+id),id+' should be hidden');
    const shot=async name=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+name+'.png'})};
    await ready();
    for(const [width,height] of [[390,844],[320,640],[360,800],[844,390],[768,1024]]){
      await p.setViewportSize({width,height});await settle();
      await hide('scanPanel');await hide('vpCanvas');await show('sideButton');
      const before=await p.evaluate(()=>[fp.g.edge,fp.g.bottom,document.documentElement.scrollWidth,$('fpChart').getBoundingClientRect().top]);
      console.log(width,height,before);
      assert(before[0]>=width-(width<520?80:105)&&before[2]<=width);
      assert(before[1]>=Math.min(180,height*.45)&&before[3]+before[1]<=height);
      await tap('sideButton');await show('levelPanel');await hide('nearBook');
      await shot('levels'+width);
      assert(await p.evaluate(edge=>{
        const panel=$('scanPanel'),r=panel.getBoundingClientRect();
        return fp.g.edge===edge&&scrollY===0&&panel.scrollWidth<=panel.clientWidth&&r.bottom<=innerHeight+1&&
          (r.top>=innerHeight*.55||r.right<=innerWidth*.45);
      },before[0]));
      await tap('mobileBook');await show('nearBook');await hide('levelPanel');
      await tap('domLaunch');await show('domPanel');await hide('nearBook');
      await shot('book'+width);
      await tap('domBack');await show('levelPanel');
      await tap('mobileDismiss');await hide('scanPanel');
      await tap('toggleVp');await show('vpCanvas');
      assert(await p.evaluate(edge=>fp.g.edge<edge, before[0]));
      await tap('toggleVp');await hide('vpCanvas');
      assert.equal(await p.evaluate(()=>fp.g.edge),before[0]);
    }
    await p.evaluate(()=>saveDesk());
    await p.reload();await ready();await hide('vpCanvas');
    await p.setViewportSize({width:1280,height:800});await settle();
    await show('vpCanvas');await show('scanPanel');await show('flowTab');await hide('mobileDismiss');
    await tap('sideButton');await tap('toggleVp');
    await p.setViewportSize({width:390,height:844});await settle();
    await tap('sideButton');await tap('toggleVp');await show('scanPanel');await show('vpCanvas');
    await p.setViewportSize({width:1280,height:800});await settle();
    await hide('scanPanel');await hide('vpCanvas');
    assert.deepEqual(errors,[]);
    console.log('PASS touch inspector, DOM, VRVP, rotation and desktop preferences');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
