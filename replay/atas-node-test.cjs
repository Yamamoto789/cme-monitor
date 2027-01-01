'use strict';
const assert=require('node:assert/strict');
const {auditEngine,stream,start}=require('./atas-node.cjs');
const {sampleDesk,createReport}=require('./atas-session.cjs');
let now=1800000000000;
function frame(i){
  return {seq:i+1,symbol:'NQH7',system:'ATAS X',engine:'Rust',epoch:1,limit:0,connection:'test',
    status:'逐筆更新',stopped:false,full:i===0,removed:[],rows:[[401,'A',5,null,null],[400,'B',5,null,null]],
    image:true,chartMs:now,orderMs:now,depthMs:now,seen:now/1000,ticks:i?[[i,now,401,2,'B']]:[],
    cursor:i,pairs:0,events:[],signals:[],gaps:0,bbo:{B:400,A:401},
    mbo:{prints:i,active:i,annotated:i,provider:1,events:[],audit:{at:now,rawSeq:0,nativeSeq:0,raw:[],native:[]}}};
}
const engine=auditEngine('NQ',sampleDesk,{now:()=>now});
try{
  assert.throws(()=>engine.accept({...frame(0),symbol:'ESH7'}));
  assert.throws(()=>engine.accept({...frame(0),system:'Rithmic Test'}));
  const {report,accept}=createReport(now,10);
  const raw=[];
  for(let i=0;i<=1500;i++){
    now+=100;
    const data=frame(i);
    if(i===1230||i===1330){
      raw.unshift({id:raw.length+1,kind:'sweep',ms:now,end:now,lo:401,hi:402,side:'B',qty:2,
        orders:1,fills:2,hidden:0,refreshes:0,priority:false,native:false});
    }
    // Callback arrives after the candidate. Subsequent snapshots may have
    // already evicted its evidence. Neither case changes reference counts.
    Object.assign(data.mbo.audit,{rawSeq:raw.length,raw:[...raw],
      sweepLabels:raw.map(e=>[e.id,i===1235?1:i===1335&&e.id===2?2:0])});
    engine.accept(data);
    if(i%10===0)accept(engine.sample(10));
  }
  assert.equal(report.eligible,2);
  assert.deepEqual(report.stats.sweep.counts,[0,2,0]);
  assert.deepEqual(report.disagreements,{localWithoutMbp:2,localTwoLots:2,otherOnly:1,stopOnly:1});
  assert.equal(report.stats.sweep.hits.length,3);
  assert.equal(report.currentSegment.clocks.ms,1500);
  now+=500;
  assert.equal(engine.sample(10).phase,'offline');
  engine.reset();
  assert.equal(engine.sample(10).health.reconnects,1);
  assert.equal(engine.sample(10).phase,'offline');
  let socket;
  const url=new URL('http://127.0.0.1:4567/#synthetic');
  class Fake{
    static OPEN=1;
    readyState=1;
    sent=[];
    constructor(endpoint,options){
      assert.equal(endpoint,'ws://127.0.0.1:4567/stream/NQ');
      assert.equal(options.headers.origin,url.origin);
      socket=this;
    }
    close(){this.closed=true}
    send(v){this.sent.push(v)}
    deliver(v){
      const payload=new TextEncoder().encode(JSON.stringify(v));
      const bytes=new Uint8Array(4+payload.length);
      new DataView(bytes.buffer).setUint32(0,payload.length,true);
      bytes.set(payload,4);
      this.onmessage({data:bytes.buffer});
    }
  }
  const stop=stream(url,'NQ',engine,Fake);
  try{
    socket.onopen();
    socket.deliver(frame(0));
    assert.deepEqual(socket.sent,['synthetic','1']);
    socket.deliver({...frame(0),seq:2,full:false,rows:[]});
    assert.equal(engine.sample(10).health.levels,2);
    assert.deepEqual(socket.sent,['synthetic','1','2']);
    socket.deliver({...frame(0),seq:4});
    assert.equal(socket.closed,true);
    assert.equal(engine.sample(10).phase,'offline');
  }finally{stop()}
}finally{engine.close()}
// Repeated short delays in the chart clock used to starve scoring despite
// an uninterrupted numbered tape. Six minutes, one stale interval every 45 s.
const continuity=auditEngine('NQ',sampleDesk,{now:()=>now});
try{
  const {accept,report}=createReport(now,30);
  const raw=[],native=[];
  let hidden=0;
  for(let i=0;i<=3600;i++){
    now+=100;
    const data=frame(i);
    const late=i>=450&&i%450<7;
    if(late || i%450>=445){
      const lag=late?500+i%450*100:(i%450-445)*100;
      data.depthMs=data.chartMs=now-lag;
      data.seen=data.depthMs/1000;
    }
    if(late){
      data.image=false;data.rows=[];data.bbo={};data.status='買賣簿同步中';
    }
    if(i%450===120){
      const id=raw.length+1;
      const hit={id,kind:'sweep',ms:now,end:now,lo:401,hi:402,side:'B',qty:2,
        orders:1,fills:2,hidden:0,refreshes:0,priority:false,native:false};
      raw.unshift(hit);
      native.unshift({...hit,native:true,ms:now-650,end:now-650});
    }
    Object.assign(data.mbo.audit,{rawSeq:raw.length,nativeSeq:native.length,raw:late?[]:[...raw],
      native:late?[]:[...native],sweepLinks:late?[]:raw.map(e=>[e.id,e.id])});
    continuity.accept(data);
    if(i%10===0){
      const sample=continuity.sample(30);
      if(late){assert.equal(sample.phase,'offline');hidden++}
      accept(sample);
    }
  }
  assert.equal(hidden,8);
  assert.equal(report.latest.audit.starts,1);
  assert.equal(report.latest.audit.carried,7);
  assert.equal(report.eligible,5);
  assert.equal(report.alignment.verified,5);
  assert.equal(report.alignment.over500,5);
  assert.equal(report.stats.sweep.hits[2],0);
  assert(!/"(sweepLinks|peer|id|qty|lo|hi|side)":/.test(JSON.stringify(report)));
  console.log('PASS six-minute synthetic NQ: 7 resumptions, 5 intact windows, 5 ID matches outside the clock gate');
}finally{continuity.close()}
assert.rejects(start(new URL('https://example.invalid/#synthetic'),sampleDesk),/Invalid local/);
console.log('PASS no-browser ATAS session, labels, expiry, full/delta frames and ACK');
