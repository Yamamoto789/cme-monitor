const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),zlib=require('node:zlib');
const HistoryBook=require('./history.js'),analyze=require('./l2-analysis.js');
const ctx=vm.createContext({DAY:86400000,markets:['ETHUSDT'],performance,setTimeout,DecompressionStream,TextDecoderStream});
vm.runInContext(fs.readFileSync(__dirname+'/l2-book.js','utf8'),ctx);
const start=Date.UTC(2025,8,1);
function read(rows,signal=new AbortController().signal){
 const lines=rows.map(([offset,snap,side,p,q])=>{
  const t=(offset+start)*1000;
  return ['binance-futures','ETHUSDT',t,t,!!snap,side,p,q].join(',');
 });
 const csv='exchange,symbol,timestamp,local_timestamp,is_snapshot,side,price,amount\n'+lines.join('\n');
 const file=Object.assign(new Blob([zlib.gzipSync(csv)]),{name:'test.csv.gz'});
 return ctx.readL2(file,'ETHUSDT',start,signal);
}
(async()=>{
 const snapshot=[[10,1,'bid',100,2],[10,1,'bid',99,17],[10,1,'ask',101,5000],[10,1,'ask',102,2]];
 const d=await read([[0,0,'ask',90,6],...snapshot,[100,0,'ask',101,0],[100,0,'bid',101,5],
   [200,0,'bid',101,6],[300,0,'bid',101,0],[400,1,'bid',90,4],[400,1,'ask',95,2]]);
 assert.deepEqual([d.rows,d.resets,d.updates,d.skipped],[11,2,5,1]);
 const {frames,events}=d.segment(start,start+3000);
 assert.equal(frames.length,5);
 assert.equal(frames[0].raw[1],5000e8);
 assert.equal(frames[1].bid,101);assert.equal(frames[1].ask,102);
 assert.equal(frames[2].raw[3],6e8);assert.equal(frames[3].bid,100);
 const b=new HistoryBook([{start,end:start+3000,trades:[],frames}]);
 b.seek(start+399);assert.equal(b.bbo.B,100);
 b.seek(start+400);assert.equal(b.bbo.B,90);
 assert.equal(b.flow.point(100,start+400).b,0);
 b.seek(start+3000);assert(!b.hasDepth);
 b.seek(start+10);assert.equal(b.bbo.A,101);
 assert.equal(analyze(events,[],start+200,{}).levels.get('B101').qty,6e8);
 const rows=snapshot.slice();
 for(let i=1000;i<=1801000;i+=1000)rows.push([i,0,'bid',100,3]);
 const long=await read(rows);
 const seg=long.segment(start+1800000,start+1801000);
 assert.equal(seg.frames[0].bid,100);assert.equal(seg.frames[0].ask,101);
 assert.equal(analyze(seg.events,[],start+1800000,{}).levels.get('B100').since,start+10);
 const gap=await read([...snapshot,...rows.filter(row=>row[0]>=6000)]);
 const afterGap=gap.segment(start+1800000,start+1801000);
 assert.equal(analyze(afterGap.events,[],start+1800000,{}).levels.get('B100').since,start+6000);
 const side=ctx.l2Side(1),ref=new Map();
 let seed=917;
 for(let i=0;i<6000;i++){
   seed=seed*48271%2147483647;
   const p=seed%500+1000,q=seed%3===0?0:seed;
   side.update(p,q);if(q)ref.set(p,q);else ref.delete(p);
   if(i%21===0)assert.deepEqual(Array.from(side.best().slice(0,25)),[...ref.keys()].sort((a,b)=>b-a).slice(0,25));
 }
 await assert.rejects(read([[10,0,'ask',100,4]]),/快照/);
 await assert.rejects(read([...snapshot,[9,0,'ask',102,4]]),/倒退/);
 await assert.rejects(read([...snapshot,[11,0,'bid',99,-1]]),/異常/);
 await assert.rejects(read(snapshot,AbortSignal.abort()),{name:'AbortError'});
 console.log('PASS L2 batches, overwrite, zero, reset, checkpoints, top 25, rewind and cancellation');
})().catch(e=>{console.error(e);process.exitCode=1});
