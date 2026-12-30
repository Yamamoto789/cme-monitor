// Independent synthetic snapshot fixture. Never opens user data.
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),zlib=require('node:zlib');
const HistoryBook=require('./history.js');
const env=vm.createContext({performance,TextDecoderStream,DecompressionStream,setTimeout});
for(const f of ['store','day-depth'])vm.runInContext(fs.readFileSync(__dirname+'/'+f+'.js','utf8'),env);
const day=Date.UTC(2025,8,1);
const columns=['exchange','symbol','timestamp','local_timestamp'];
for(let i=0;i<25;i++)for(const side of ['asks','bids'])columns.push(side+'['+i+'].price',side+'['+i+'].amount');
function frame(offset,ask=101){
  const fields=['binance-futures','ETHUSDT',(day+offset)*1000,(day+offset)*1000];
  for(let i=0;i<25;i++)fields.push(ask+i*.01,1,100.99-i*.01,2);
  return fields.join(',');
}
const file=lines=>Object.assign(new Blob([zlib.gzipSync([columns.join(','),...lines].join('\r\n'))]),{name:'ETHUSDT.csv.gz'});
const read=(lines,signal=new AbortController().signal)=>env.readDayDepth(file(lines),'ETHUSDT',day,signal);
(async()=>{
  const d=await read([frame(200),frame(500,102),frame(1010,103),frame(6000)]);
  assert.equal(d.rows,4);assert.equal(d.kept,3);
  const frames=d.frames(day+1001,day+6050);
  assert.equal(frames.length,3);
  assert.equal(frames[0].ask,101);assert.equal(frames[1].ask,103);
  assert.equal(new Map(frames[0].levels).get('B100'),50*1e8);
  assert.equal(d.frames(day+5530,day+5999).length,0);
  const book=new HistoryBook([{start:day,end:day+6050,trades:[],frames}]);
  book.seek(day+199);assert(!book.hasDepth);
  book.seek(day+3510);assert(book.hasDepth);
  book.seek(day+3511);assert(!book.hasDepth);assert.equal(book.flow.point(100,book.time).b,0);
  book.seek(day+6000);assert(book.hasDepth);
  book.seek(day+450);assert.equal(book.bbo.A,101);
  await assert.rejects(read([frame(0,99)]),/價格/);
  await assert.rejects(read([frame(0).replace('ETH','BTC')]),/商品/);
  await assert.rejects(read([frame(-5)]),/日期/);
  await assert.rejects(read([frame(800),frame(5)]),/倒退/);
  await assert.rejects(read([]),/未找到/);
  await assert.rejects(read([frame(0)],AbortSignal.abort()),{name:'AbortError'});
  console.log('PASS snapshot sampling, boundary carry, stale gap, rewind, validation and cancellation');
})().catch(e=>{console.error(e);process.exitCode=1});
