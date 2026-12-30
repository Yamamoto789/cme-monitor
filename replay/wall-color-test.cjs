// Sample the unified chart renderer independently of the current order book.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const errors=[];p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(12000);
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    await p.waitForFunction(()=>stocked&&fp.g?.compact&&recognition.result?.rows.length,null,{timeout:45000});
    const colors=(sizes=[10,20,29.628,37.993,40,37.993])=>p.evaluate(sizes=>{
      const canvas=document.createElement('canvas');canvas.width=310;canvas.height=140;
      const c=canvas.getContext('2d'),g={...fp.g,y:v=>v,x:()=>224,edge:310,bottom:140};
      const walls=sizes.map((size,i)=>({size,dir:i===5?-1:1,price:10+i*20}));
      recognition.wallBands(c,g,walls);
      return walls.map(({price})=>[...c.getImageData(112,price,1,1).data]);
    },sizes);
    const rgb=await colors();console.log('unified wall RGBA',rgb);
    if(process.env.BASELINE){assert(rgb[2].slice(0,3).every((v,i)=>Math.abs(v-rgb[3][i])<=2)&&rgb[3][2]===255);return}
    assert(rgb[0][2]>rgb[0][1]&&rgb[0][1]>rgb[0][0]);
    assert(rgb[1][2]>rgb[0][2]);
    assert(rgb[2][0]>230&&rgb[2][1]>180&&rgb[2][2]<120);
    assert(rgb[3][0]>225&&rgb[3][1]<70&&rgb[3][2]<20);
    assert.deepEqual(rgb[3],rgb[5],'quantity sets the hue for both sides');
    assert.deepEqual(await colors([29.628,37.993]),rgb.slice(2,4));
    const crowded=await colors([39,41,42,45,68]);
    assert(crowded[1][2]>crowded[1][0]&&crowded[4][0]>crowded[4][2]);
    const shot=async name=>{if(process.env.TEST_SCREEN)await p.screenshot({path:process.env.TEST_SCREEN+'/'+name+'.png'})};
    if(process.env.TEST_SCREEN){
      await p.waitForFunction(()=>recognition.result.walls.some(t=>fp.g.y(t.price)>0&&fp.g.y(t.price)<fp.g.bottom),null,{timeout:60000});
      await shot('mobile-walls');
    }
    for(const width of [390,320]){
      await p.setViewportSize({width,height:width===390?844:640});
      await p.waitForFunction(()=>fp.g.edge<=innerWidth);
      const inView=sel=>p.locator(sel).evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===el;
      });
      assert(await inView('#mapToggle'),'heatmap must be reachable without horizontal scrolling');
      await p.tap('#mapToggle');
      await p.waitForFunction(()=>!!$('mapRead').textContent);
      assert(await inView('#mapBack'));
      assert(await p.evaluate(()=>$('liqMap').getBoundingClientRect().top<innerHeight/2&&document.documentElement.scrollWidth<=innerWidth));
      await shot('mobile-map-'+width);
      await p.tap('#liqKey');
      await p.selectOption('#heatPalette','blue');
      await p.tap('#heatAuto');
      await p.tap('#heatPrefs [popovertargetaction=hide]');
      await p.tap('#mapBack');
      await p.waitForFunction(()=>recognition.on()&&!!recognition.result);
      assert.notDeepEqual((await colors())[3],rgb[3]);
      const clipped=await colors([40,60]);assert.deepEqual(clipped[0],clipped[1]);
      await p.tap('#mapToggle');await p.tap('#liqKey');await p.tap('#heatDefault');
      await p.tap('#heatPrefs [popovertargetaction=hide]');await p.tap('#mapBack');
      assert.deepEqual(await colors(),rgb);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS main wall spectrum, side independence, clipping, palette and mobile navigation');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
