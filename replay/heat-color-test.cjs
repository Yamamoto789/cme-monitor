// Exercise the actual chart renderer with fixed-size depth bands in a disposable tab.
const {chromium}=require('playwright'),assert=require('node:assert/strict');
const {resolve}=require('node:path'),{pathToFileURL}=require('node:url');
(async()=>{
  const browser=await chromium.launch();
  try{
    const p=await browser.newPage({viewport:{width:1440,height:900},hasTouch:true});
    p.setDefaultTimeout(12000);
    const errors=[];p.on('pageerror',e=>errors.push(e.message));
    await p.goto(process.argv[2]||pathToFileURL(resolve(__dirname,'../cme-monitor-demo/index.html')).href);
    await p.waitForFunction(()=>stocked&&fp.g&&!!futuresDesk.data,null,{timeout:45000}).catch(async e=>{
      console.log('Load state',await p.evaluate(()=>[$('mode').textContent,$('busy').textContent.slice(0,140)]),errors);
      throw e;
    });
    const shot=async (name,sel)=>{if(process.env.TEST_SCREEN)await p.locator(sel).screenshot({path:process.env.TEST_SCREEN+'/'+name+'.png'})};
    const settle=()=>p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(ok)))));
    await shot('main-heat','#plotRow');
    await p.click('#mapToggle');await settle();
    await p.waitForFunction(()=>!!$('mapRead').textContent);
    if(process.env.TEST_SCREEN)await p.waitForFunction(()=>futuresDesk.data.frames.length>=14,null,{timeout:45000});
    await shot('live-heat','#liquidity');
    const old=!!process.env.BASELINE;
    const light=([r,g,b])=>.2126*r+.7152*g+.0722*b;
    if(!old){
      const colors=await p.evaluate(()=>({rgb:depthInk.rgb,hex:depthInk.hex,overlay:depthInk.overlay}));
      assert.equal(await p.inputValue('#heatPalette'),'spectrum');
      assert.equal(colors.hex.length,256);
      assert.equal(colors.overlay.length,256);
      assert.equal(colors.overlay[0].slice(-2),'00');
      assert(parseInt(colors.overlay[89].slice(-2),16)>100);
      assert.equal(parseInt(colors.overlay[255].slice(-2),16),208);
      assert(colors.rgb.slice(35,171).every(([r,g,b])=>b>g&&g>r),'weak to medium liquidity should be blue');
      assert(colors.rgb[255][0]>2*Math.max(...colors.rgb[255].slice(1)),'peak should be red');
      colors.rgb.forEach((row,i)=>{
        assert.equal('#'+row.map(v=>v.toString(16).padStart(2,'0')).join(''),colors.hex[i]);
        if(i>0&&i<=170)assert(light(row)>=light(colors.rgb[i-1])-0.23,'blue ramp darkened at '+i);
      });
      assert(colors.rgb[204][0]>240&&colors.rgb[204][1]>230&&colors.rgb[221][2]<35,'yellow shoulder');
      assert(await p.evaluate(()=>{
        const raw=Float32Array.of(0,0,1,30,1,0,NaN,2,2);
        const {pixels,bands,height}=depthFilter.frames('map',[{lo:0,levels:raw}],0,9,9);
        const factor=height/9;
        return factor>1&&pixels.every((value,i)=>bands[i*factor+(factor>>1)]===value)&&
          bands.slice(6*factor,7*factor).every(x=>!x)&&bands.some(x=>x>=175&&x<220);
      }),'interpolate strength, preserve cell centres and unknown bins');
      await p.click('#liqKey');
      await p.selectOption('#heatPalette','blue');await settle();
      const blue=await p.evaluate(()=>depthInk.rgb);
      assert(blue.every((r,i)=>!i||light(r)>=light(blue[i-1])),'blue-only alternative must keep monotonic brightness');
      await p.selectOption('#heatPalette','spectrum');await p.keyboard.press('Escape');await settle();
    }
    for(const [width,height] of [[1440,900],[390,844],[320,640]]){
      await p.setViewportSize({width,height});await settle();
      const result=await p.evaluate(()=>{
        const canvas=$('liqMap'),d=futuresDesk.data,original={frames:d.frames,liq:d.liq,trades:d.trades,depth:d.depth};
        const n=100,mid=48000,lo=mid-n/2;
        const levels=new Float32Array(n);
        for(let i=0;i<n;i++)levels[i]=i<10?0:i<20?.01:i<30?.08:i<40?.2:i<60?.4:i<70?.55:i<80?.7:i<90?.85:1;
        try{
          d.depth=null;d.liq=[];d.trades=[];
          d.frames=Array.from({length:61},(_,i)=>({ms:1000000+i*500,mid,lo,levels}));
          const ctx=canvas.getContext('2d'),draw=ctx.fillText,ticks=[];
          ctx.fillText=function(text,x,y,...rest){
            if(/^\d+\.\d$/.test(text))ticks.push(y);
            return draw.call(this,text,x,y,...rest);
          };
          try{futuresDesk.heat()}finally{ctx.fillText=draw}
          const y=i=>Math.floor((1-(i+.5)/n)*(canvas.height-66));
          const rgb=[4,14,24,34,44,64,74,84,94].map(i=>[...ctx.getImageData(15,y(i),1,1).data].slice(0,3));
          const legend=document.querySelector('#liqKey i');
          return {ticks,bottom:canvas.height-66,width:document.documentElement.scrollWidth,rgb,legend:legend&&getComputedStyle(legend).backgroundImage};
        }finally{Object.assign(d,original);futuresDesk.heat()}
      });
      console.log(width,result.width,result.rgb.map(c=>c.join('/')).join(' '));
      const clear=result.ticks.length>1&&result.ticks.every(y=>y>=7&&y<=result.bottom-7&&Math.abs(y-result.bottom/2)>=17);
      assert.equal(clear,!old,'axis tick must clear the price badge and chart edges');
      if(!old){
        assert(result.width<=width);
        assert(result.legend.includes('linear-gradient'));
        assert(await p.evaluate(()=>$('liquidity').querySelectorAll('.depthKey').length===1&&
          $('liquidity').clientWidth>=$('liquidity').scrollWidth));
        const intensity=result.rgb.map(light);
        assert(intensity.slice(0,7).every((v,i)=>!i||v>=intensity[i-1]));
        assert(result.rgb.slice(0,6).every(([r,g,b])=>b>r),'ordinary size should stay cool');
        const [r,g,b]=result.rgb.at(-1);
        assert(r>2*Math.max(g,b),'maximum size should render red');
      }
      if(width===390)await shot('mobile-heat','#liquidity');
    }
    assert.deepEqual(errors,[]);
    console.log('PASS heatmap scale and responsive layout');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
