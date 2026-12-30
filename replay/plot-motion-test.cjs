// Real USD-M feed, disposable browser. Exercise a high-frequency trackpad burst
// in a single rendering frame and check the final transform, not just the label.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{resolve}=require('node:path');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:2});
    const errors=[];p.on('pageerror',e=>errors.push(e.message));
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    const ready=()=>p.waitForFunction(()=>stocked&&r.continuous&&futuresDesk.data?.current&&fp.g?.visible.length>5&&recognition.result?.atr>0,null,{timeout:55000});
    await ready();await p.waitForTimeout(600);
    const settle=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))));
    const sizes=()=>p.evaluate(()=>[fp.g.bottom,cvdCanvas.offsetHeight,$('derivChart').offsetHeight,document.body.scrollHeight]);
    const [initial,c,o]=await sizes();
    console.log('default',await sizes());
    assert(initial>=380&&c+o<110);
    const grip=p.locator('#paneGrip');
    const box=await grip.boundingBox();
    await p.mouse.move(box.x+box.width/2,box.y+box.height/2);
    await p.mouse.down();await p.mouse.move(box.x+box.width/2,box.y+box.height/2-62,{steps:8});await p.mouse.up();await settle();
    const changed=await sizes();
    console.log('resized',changed);
    assert(Math.abs(changed[0]-(initial-62))<=2&&changed[3]<=720);
    await p.click('#paneToggle');await settle();
    const hidden=await sizes();console.log('collapsed',hidden);
    assert(hidden[0]>=initial+c+o&&hidden[1]+hidden[2]===0);
    await p.reload();await ready();await settle();
    assert.equal(await p.getAttribute('#paneToggle','aria-expanded'),'false');
    await p.click('#oiTab');await settle();
    assert.equal((await sizes())[1],changed[1]);
    await grip.dblclick();await settle();assert.equal((await sizes())[1],c);
    await grip.press('ArrowUp');await settle();assert((await sizes())[1]>c);
    await grip.press('Home');await settle();
    await p.click('#toggleCvd');await settle();assert.equal((await sizes())[1],0);
    await p.click('#toggleCvd');await settle();assert.equal((await sizes())[1],c);
    const result=await p.evaluate(async()=>{
      const wait=()=>new Promise(requestAnimationFrame);
      await wait();
      const original=paintFootprint;let count=0;
      paintFootprint=(...args)=>{count++;return original(...args)};
      const box=fpCanvas.getBoundingClientRect(),x=Math.round(box.x+fp.g.edge*.55)-box.x;
      const init={clientX:box.x+x,clientY:box.y+fp.g.bottom*.42,bubbles:true,cancelable:true};
      const anchor=()=>fp.g.left+x/fp.g.width;
      const start=anchor(),width=fp.g.width;
      for(let i=0;i<200;i++)fpCanvas.dispatchEvent(new PointerEvent('pointermove',{...init,clientX:box.x+20+i}));
      const sync=count;
      await wait();
      const hover=count;
      const cursor=$('cursorPlane').getContext('2d');
      const visible=cursor.getImageData(0,0,cursor.canvas.width,cursor.canvas.height).data.some(x=>x);
      count=0;
      for(let i=0;i<24;i++)fpCanvas.dispatchEvent(new WheelEvent('wheel',{...init,deltaY:-6}));
      const wheelSync=count;
      await wait();
      const ratio=fp.g.width/width,error=Math.abs(anchor()-start);
      const wheel=count;
      const right=fp.g.right;
      for(let i=0;i<20;i++)fpCanvas.dispatchEvent(new WheelEvent('wheel',{...init,deltaX:-3}));
      await wait();
      paintFootprint=original;
      return {sync,hover,visible,wheelSync,wheel,error,ratio,pan:(right-fp.g.right)*fp.g.width};
    });
    console.log('input',result);
    assert.equal(result.sync,0);assert(result.visible&&result.hover<=1);
    assert(result.wheelSync===0&&result.wheel===1&&result.error<1e-6);
    assert(Math.abs(result.ratio-Math.exp(.288))<1e-8&&Math.abs(result.pan-60)<1e-5);
    const drag=await p.evaluate(()=>{
      const b=fpCanvas.getBoundingClientRect();
      for(let x=12;x<fp.g.edge-100;x+=8)for(let y=10;y<fp.g.bottom-12;y+=6){
        if(recognition.hitAt({x,y})?.event)return {x:b.x+x,y:b.y+y,right:fp.g.right,label:true};
      }
      return {x:b.x+121,y:b.y+fp.g.bottom-12,right:fp.g.right,label:false};
    });
    await p.mouse.move(drag.x,drag.y);await p.mouse.down();await p.mouse.move(drag.x+100,drag.y+7,{steps:10});await p.mouse.up();await settle();
    console.log('drag',drag,await p.evaluate(()=>[fp.g.right,fp.step,fp.g.width,fp.g.bottom]));
    assert(await p.evaluate(right=>fp.step===null&&fp.g.right<right,drag.right));
    await p.click('#chartType');await settle();
    assert(await p.evaluate(()=>!fp.g.compact&&fp.g.footer===74));
    for(const view of ['Delta','Volume','Bid × Ask'])await p.selectOption('#view',view);
    await p.click('#chartType');await settle();
    for(const [width,height] of [[1280,900],[1024,768],[1440,900],[390,844],[360,800]]){
      await p.setViewportSize({width,height});await p.waitForTimeout(350);
      const dims=await p.evaluate(()=>[document.documentElement.scrollWidth,document.body.scrollHeight,$('fpChart').getBoundingClientRect().top,fp.g.bottom,fpCanvas.offsetHeight]);
      console.log(width,height,dims);
      if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/plot-'+width+'.png'});
      assert(dims[0]<=width);
      if(width>1000)assert(dims[1]<=height+1&&dims[1]>=height-8);
      else assert(dims[2]<440&&dims[3]>320);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS synchronized cursor, wheel, drag, pane controls, persistence and viewport fit');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
