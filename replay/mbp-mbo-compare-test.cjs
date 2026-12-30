'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{Readable}=require('node:stream');
const {scores,compare,point,Paired,run}=require('./mbp-mbo-compare.cjs');
const baseline=require('./mbp-mbo-results.json'),updated=require('./mbp-mbo-optimized.json');
assert.equal(updated.sha256,baseline.sha256);
for(const key of ['from','to','groups','trades','fills','records','depthBreaks','unknown','splitTime','noId','sweepControl','controlExact'])
  assert.deepEqual(updated[key],baseline[key]);
assert.deepEqual(updated.main.stop,baseline.main.stop);
for(const period of [updated,updated.later,updated.holdout]){
  for(const m of [...Object.values(period.main),...Object.values(period.relaxed250ms),period.sweepExact,
      period.sweepControl,period.controlExact,...period.phases.map(p=>p.iceberg)])
    assert.deepEqual(m,scores(m.hits,m.predicted,m.reference));
}
const e={kind:'sweep',side:'B',ts:100,start:90,end:100,lo:400,hi:402,qty:4};
assert.equal(scores(0,0,0).precision,null);
assert.equal(scores(0,0,0).recall,null);
assert.equal(compare([e,e],[e]).hits,1);
assert.equal(compare([e],[e,e]).hits,1);
assert.equal(compare([e],[{...e,ts:101}]).hits,0);
assert.equal(compare([e],[{...e,ts:101}],1).hits,1);
assert.equal(compare([e],[{...e,side:'A'}]).hits,0);
assert.equal(compare([e],[{...e,kind:'stop'}]).hits,0);
assert.equal(compare([e],[{...e,qty:1}],0,true).hits,0);
assert.equal(compare([e],[{...e,lo:403,hi:403}]).hits,0);
// A first-fit matcher would discard the second match.
assert.equal(compare([e,{...e,lo:400,hi:400}],[{...e,hi:400},{...e,lo:402}]).hits,2);
const fake={kind:'iceberg',side:'sell',price:100.25,start:7,end:9,ts:10,qty:4};
assert.deepEqual(point(fake),{kind:'iceberg',side:'A',lo:401,hi:401,qty:4,start:7,end:10,ts:10});
const p=new Paired(),tape=[],books=[];
for(const s of p.streams)s.decoder={trade:t=>tape.push(t),depth:x=>books.push(x),resetDepth(){}};
const book={bbo:{B:400,A:401},levels:new Map([['B400',{size:9}],['A401',{size:7}]])};
p.observe(1000,book);p.trade(1000,'B',401,5);p.observe(1001,book);
assert.equal(tape.length,4);
assert.deepEqual(tape[0],{ts:1000,price:100.25,qty:5,side:'buy'});
assert.deepEqual(books,[{ts:1000,bids:[[100,9]],asks:[[100.25,7]]}]);
p.observe(4000,book);
assert(books.every(x=>x.ts<=2501));
assert.equal(p.depthBreaks,1);
(async()=>{
  const file=path.join(__dirname,'../.local-data/sample.csv');
  if(fs.existsSync(file)){
    const r=await run(fs.createReadStream(file),100000);
    assert.equal(r.trades,4256);assert.equal(r.fills,8429);
    assert.deepEqual(r.main.sweep,scores(5,6,5));
    assert.deepEqual(r.sweepExact,scores(3,6,5));
    assert.deepEqual(r.main.iceberg,scores(3,3,8));
    assert.deepEqual(r.main.stop,scores(0,1,1));
    assert.equal(r.splitTime,72);assert.equal(r.noId,0);
  }
  await assert.rejects(run(Readable.from(['a,b,c\n']),100000),/header/);
  await assert.rejects(run(Readable.from(['ts_recv,ts_event,rtype,\n']),100000),/incomplete/);
  if(process.argv.includes('--whole')){
    assert.deepEqual(await run(process.stdin,Infinity),updated);
    console.log('PASS full ESZ5 reproduction');
  }
  console.log('PASS isolation, timestamp boundaries, gaps, one-to-one matching, empty denominators, aggregate consistency and malformed input');
})().catch(e=>{console.error(e);process.exitCode=1});
