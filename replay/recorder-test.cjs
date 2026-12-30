// Accelerated transport simulation. No sockets, sleeping or writes to local storage.
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const {Flow}=require('./flow.js');
let prints;
let clock=1700000000000,socket,interval,retry,connected=0,lastSeq=10;
class Socket{
  constructor(url){if(url.endsWith('@aggTrade'))prints=this;else socket=this}
  close(){this.closed=true}
  sendData(data){this.onmessage({data:JSON.stringify({s:'BTCUSDT',E:clock,...data})})}
}
const context=vm.createContext({Flow,Date:class extends Date{static now(){return clock}},WebSocket:Socket,AbortController,
  setInterval:fn=>interval=fn,clearInterval:()=>{},clearTimeout:()=>{},setTimeout:fn=>retry=fn,
  fetch:async()=>({ok:true,json:async()=>({lastUpdateId:lastSeq,bids:[['99','1'],['98','2']],asks:[['100','3'],['101','1']]})})});
vm.runInContext(fs.readFileSync(__dirname+'/binance.js','utf8'),context);
async function main(){
  let count=0,flushed=0,errors=0;
  const capture={
    ready(){connected++},
    trade(){count++},
    tick(book){this.flush(book)},
    flush(book){flushed+=book.trades.length;book.trades.length=0;book.flow=new Flow()}
  };
  const stop=context.streamPerpetual(()=>errors++,'BTCUSDT',capture);
  function depth(){socket.sendData({e:'depthUpdate',U:lastSeq,pu:lastSeq,u:++lastSeq,b:[],a:[]})}
  depth();await new Promise(setImmediate);
  for(let i=0;i<80000;i++){
    clock+=100;
    prints.sendData({e:'aggTrade',a:i+1,T:clock,p:'99',q:'0.02',m:true});
    depth();if(i%3===0)interval();
  }
  assert.equal(count,80000);assert.equal(flushed,count);assert.equal(errors,0);
  assert.equal(connected,1);assert(!socket.closed);
  prints.sendData({e:'aggTrade',a:80002,T:clock,p:'99',q:'0.02',m:true});
  assert(socket.closed);assert.equal(errors,1);
  retry();depth();await new Promise(setImmediate);assert.equal(connected,2);
  stop();assert(socket.closed);
  console.log('PASS simulated 8,000 seconds, 80k trades, gap recovery and shutdown');
}
main().catch(e=>{console.error(e);process.exitCode=1});
