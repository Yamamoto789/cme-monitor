'use strict';
const assert=require('node:assert/strict');
const {mkdtempSync,readdirSync,unlinkSync,rmdirSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {study}=require('./sweep-study.cjs');
const {open,report}=require('./sweep-ledger.cjs');
const {create}=require('./sweep-engine.cjs');
const T=1800000000000;
const temp=mkdtempSync(join(tmpdir(),'nq-study-')),file=join(temp,'check.sqlite');
let run;
try{
  const rows=(p,s)=>Array.from({length:10},(_,i)=>[p+i*s,10]);
  const e=create();
  e.frame({now:T,bids:rows(400,-1),asks:rows(401,1),trades:[]});
  assert.deepEqual(e.frame({now:T+20,bids:rows(403,-1),asks:rows(404,1),
    trades:[401,402,403].map((price,i)=>({price,qty:3,dir:1,ts:T-300+150*i}))}),[]);
  run=study(open(file));
  assert.throws(()=>open(file),/locked/);
  let native=[],cursor=0;
  function feed(dt,bid=400,ask=401,prints=[],extra={}){
    const now=T+dt;
    const ticks=prints.map(p=>[++cursor,now,p,3,'B']);
    run.accept({symbol:'NQH7',system:'ATAS X',image:true,status:'逐筆更新',seen:now/1000,
      epoch:1,gaps:0,chartMs:now,ticks,cursor,rows:[...rows(ask,1).reverse().map(([p,q])=>[p,'A',q]),
        ...rows(bid,-1).map(([p,q])=>[p,'B',q])],
      mbo:{provider:1,events:[{kind:'sweep',side:'A'}],audit:{at:now,rawSeq:0,raw:[],nativeSeq:native.length,native}},...extra},now);
  }
  feed(0);feed(100);feed(200,400,404,[401,402,403]);feed(250,403,404);
  native=[{id:1,ms:T+200,end:T+200,side:'B',kind:'sweep',lo:401,hi:403}];
  feed(400,403,404);feed(700,403,404);
  for(let dt=800;dt<=30700;dt+=100)feed(dt,405,406);
  const row=(ms,name,sec=30)=>report(file,sec,ms).rows.find(r=>r.name===name);
  assert.equal(row(50,'prediction').wins,1);
  assert.equal(row(50,'atas').skipped,1,'late classification cannot enter a past prediction');
  assert.equal(row(500,'pairedModel').lead,150);
  assert.equal(row(500,'pairedAtas').n,1);
  assert.equal(row(500,'prediction').sum,2);
  assert.equal(row(500,'prediction',60).pending,1);
  assert.equal(row(250,'prediction'),undefined,'missed window not filled in');
  feed(30800,405,406,[],{gaps:1});
  assert.equal(row(500,'prediction',60).excluded,1);
  assert.equal(row(500,'prediction').wins,1);
  run.close();run=null;
  const writer=open(file);
  writer.quote(T+86400000,10);
  writer.mark({now:T+86400000,start:T+86400000,symbol:'NQM7',kind:'breakout',ms:0,dir:-1,
    reason:'synthetic',prediction:-1,original:0,priceDir:1,provider:false,atas:0});
  for(let ms=200;ms<10000;ms+=200)writer.quote(T+86400000+ms,ms===200?12:7);
  writer.quote(T+86410001,30);
  writer.close();
  const day=report(file,10,500,T+86400000).rows;
  assert.equal(day.length,3);
  assert.equal(day[0].sum,3);assert.equal(day[0].mae,2);assert.equal(day[0].mfe,3);
  assert.equal(day[2].skipped,1);
  const db=new DatabaseSync(file);
  db.exec("UPDATE outcomes SET state='pending' WHERE state='end'");
  db.close();
  open(file).close();
  assert.equal(report(file,30,500,T+86400000).rows[0].excluded,1);
  assert.equal(row(500,'prediction').wins,1);
  console.log('PASS NQ sweep timing, SQLite reopen, isolated native proxy, paired lead, no backfill, gaps and horizons');
}finally{
  run?.close();
  for(const name of readdirSync(temp)){
    assert.match(name,/^check\.sqlite(?:\.writer\.sqlite)?(?:-wal|-shm|-journal)?$/);
    unlinkSync(join(temp,name));
  }
  rmdirSync(temp);
}
