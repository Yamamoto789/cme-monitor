// Opt-in, public USD-M streams only. Use the demo's snapshot synchronizer and recovery model.
const {readFileSync}=require('node:fs'),vm=require('node:vm');
const src=readFileSync(__dirname+'/futures.js','utf8');
const syncFactory=vm.runInNewContext(src.slice(src.indexOf('function futuresDepthSync('),src.indexOf('const futuresDesk='))+';futuresDepthSync',
  {PerpetualBook:require('./binance.js'),AbortController,Date,setTimeout,clearTimeout});
let books=0,trades=0,stats,serial=0,breaks=0;
const model=require('./btc-recovery.cjs')(require('./sweep-engine.cjs').create,(_,rows)=>{
  stats=rows;
});
const gap=()=>{breaks++;model.gap()};
const sync=syncFactory(async signal=>{
  const r=await fetch('https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=1000',{signal});
  if(!r.ok)throw Error('snapshot '+r.status);
  return r.json();
},(b,t)=>{
  const side=(k,d)=>[...b.raw[k]].sort((a,b)=>d*(a[0]-b[0])).slice(0,10).map(([p,q])=>[Math.round(p*10),q/1e8]);
  books++;model.depth(Date.now(),t.T,side('B',-1),side('A',1));
},gap,()=>{});
const depth=new WebSocket('wss://fstream.binance.com/public/ws/btcusdt@depth@100ms');
const tape=new WebSocket('wss://fstream.binance.com/market/ws/btcusdt@aggTrade');
depth.onopen=()=>sync.transport(true);
depth.onmessage=e=>sync.receive(JSON.parse(e.data));
tape.onmessage=e=>{
  const t=JSON.parse(e.data);
  if(t.s!=='BTCUSDT'||t.e!=='aggTrade'||(t.st!=null&&t.st!==1))return;
  if(serial&&serial+1!==t.a)gap();
  serial=t.a;trades++;
  model.trade(Date.now(),t.T,Math.round(+t.p*10),+t.q,t.m?-1:1);
};
depth.onclose=tape.onclose=()=>{gap();process.exitCode=1};
function report(){
  console.log(JSON.stringify({books,trades,breaks,results:stats.map(({seconds,wins,follow,n,skip,excluded,pending})=>
    ({seconds,wins,follow,n,skip,excluded,pending:pending.length}))}));
}
setInterval(report,30000);
setTimeout(()=>{report();process.exit(process.exitCode||(!books||!trades?1:0))},Number(process.argv[2]||90)*1000);
