// Deterministic price-axis regression. Test the shipped handlers without a feed.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const code=fs.readFileSync(process.argv[2]||'cme-monitor-demo/index.html','utf8');
const handlers=code.slice(code.indexOf('function zoomFpPrice('),code.indexOf('fpCanvas.onwheel='));
assert(handlers.includes('function plotWheel('));
const frame={edge:720,bottom:440,width:20,right:36,grid:1,step:4,centre:1000,x:m=>m*20,
  visible:Array.from({length:36},(_,m)=>({m,high:1025,low:975,close:1000}))};
const context={r:{continuous:true},fp:{g:frame,right:36},layers:{},queuedWheel:null,plotNavigation:{wheelDirection:()=>'y'},requestPlot:()=>{}};
vm.createContext(context);vm.runInContext(handlers,context);
for(let i=0;i<24;i++)context.plotWheel({deltaMode:0,deltaY:-120,preventDefault(){}},{x:742,y:436},'main');
const {fp}=context;
const y=p=>frame.bottom/2+(fp.centre-p)*fp.step/frame.grid;
const count=frame.visible.filter(k=>y(k.high)<frame.bottom&&y(k.low)>0).length;
console.log('Synthetic wheel burst, candles in view',count,'of',frame.visible.length);
if(process.argv.includes('--baseline')){assert.equal(count,0);process.exit(0)}
assert.equal(count,36);
assert.equal(fp.centre,frame.centre);
assert(fp.step>frame.step&&fp.step<1.2*frame.step);
assert.equal(fp.right,frame.right);
// The gap contains no close. A clipped edge bar must not anchor the zoom.
const gap={...frame,visible:[{m:-1,high:1000,low:1000,close:1000},{m:5,high:1040,low:1040,close:1040},{m:20,high:960,low:960,close:960}]};
context.zoomFpPrice(gap,1e9);
assert([1040,960].some(p=>y(p)>0&&y(p)<frame.bottom));
context.zoomFpPrice(frame,1e-9);
assert(fp.step>.5&&fp.centre===frame.centre);
context.zoomFpPrice({...frame,visible:[]},2);
assert(Number.isFinite(fp.step)&&fp.step>0);
console.log('PASS zoom bounds, time, empty midpoint, clipped candles, empty book');
