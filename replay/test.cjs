const assert = require('node:assert/strict');
const fs = require('node:fs');
const Replay = require('./engine.js');
const doc = fs.readFileSync(__dirname+'/../CME Monitor.html','utf8');
const events = JSON.parse(doc.match(/^const events=(\[.*\]);$/m)[1]);
const r = new Replay(events);
r.seek(0);
assert.deepEqual([r.orders.size, r.trades.length, r.bbo.B, r.bbo.A],[8831,0,26859,26860]);
function checkBook() {
  let n=0, qty=0;
  for (const [key,level] of r.levels) {
    let size=0;
    for (const [id,q] of level.ids){
      n++; size+=q;
      const o=r.orders.get(id);
      assert.equal(o.side+o.price,key);
      assert.equal(o.qty,q);
    }
    assert.equal(size,level.size);
    qty+=size;
  }
  assert.equal(n,r.orders.size);
  assert.ok(r.bbo.B<r.bbo.A);
  return qty;
}
for(let t=0;t<r.end;t+=60000){r.seek(t);checkBook()}
for(const t of [0,3970000,100,3900000]){
  r.seek(t);r.seek(r.end);
  assert.equal(checkBook(),23705);
  assert.deepEqual([r.orders.size,r.trades.length,r.volume,r.cvd,r.unknown,r.bars.size],
    [9219,4256,10458,-204,0,73]);
  assert.deepEqual(r.bbo,{B:26861,A:26862});
  assert.equal(r.levels.get('B26861').size,2);
  assert.equal(r.levels.get('A26862').size,21);
  assert.equal([...r.profile.values()].reduce((a,b)=>a+b,0),r.volume);
  const rows=[...r.bars.values()].flatMap(b=>Array.from(b.rows.values()));
  assert.equal(rows.reduce((a,b)=>a+b.buy,0),5127);
  assert.equal(rows.reduce((a,b)=>a+b.sell,0),5331);
}
const f = new Replay([[0,'A','A',500,8,'1',128],[1,'T','B',500,3,'2',0],
  [1,'F','A',500,3,'1',0],[2,'C','A',500,3,'1',128],[3,'M','A',501,4,'1',128]]);
assert.equal(f.seek(1).volume,0); // No intermediate state for an unfinished event.
assert.equal(f.seek(2).orders.get('1').qty,5);
assert.equal(f.volume,3);
assert.equal(f.seek(3).bbo.A,501);
assert.equal(f.levels.has('A500'),false);
console.log('PASS: ESZ5 sample, 73 book checks, four rewind paths, footprint, partial fills, price change');

const {Flow,clusters,profile,groupBars}=require('./flow.js');
const Spot=require('./binance.js');
const row=(buy,sell)=>({buy,sell,unknown:0});
const synthetic={low:1,high:5,rows:new Map([[1,row(0,3)],[2,row(9,2)],[3,row(6,4)],[4,row(12,0)],[5,row(99,0)]])};
const c=clusters(synthetic,3,6,3);
assert.deepEqual([...c.askRun],[2,3,4]); // zero denominators excluded
assert.equal(c.poc,5);
assert.equal(clusters(synthetic,3,7,3).askRun.size,0);
const sell=clusters({low:0,high:2,rows:new Map([[0,row(0,6)],[1,row(1,6)],[2,row(2,0)]])},3,3,2);
assert.deepEqual([...sell.bidRun],[0,1]);
const p=profile(r.trades,0);
assert.deepEqual([p.total,p.delta,p.poc],[10458,-204,26860]);
assert.equal(p.vwap,70231780.25*4/10458);
assert.ok(p.val<=p.poc&&p.poc<=p.vah&&p.inArea>=p.total*.70);
for(const span of [5000,15000,60000,180000,300000]){
  const bars=[...groupBars(r.trades,span).values()];
  assert.equal(bars.reduce((n,b)=>n+b.delta,0),-204);
  assert.equal(bars.reduce((n,b)=>n+b.volume,0),10458);
}
assert.equal(r.flow.moves.reduce((n,x)=>n+x.matched,0),10200);
assert.equal(f.flow.recent(0).get('A500').fill,3);
assert.equal(f.flow.point(500,1).a,8);
assert.equal(f.flow.point(500,2).a,5);
assert.equal(f.flow.point(500,3).a,0);
const flow=new Flow();
flow.record(2,20,1,0);flow.record(4,20,3,0);flow.record(6,20,0,0);
assert.deepEqual(flow.coverage(20,0,8),{peak:3,ratio:0.5,mean:1});
const id='6415555952189';
r.seek(354928);
assert.equal(r.orders.get(id).qty,115);
assert.equal(r.flow.logs.get(id)[0].after,119);
assert.equal(r.flow.logs.get(id).length,2);
r.seek(392235);
assert(!r.orders.has(id));
assert.equal(r.flow.logs.get(id).length,32);
assert.equal(r.flow.logs.get(id).reduce((n,e)=>n+e.matched,0),119);
assert(!r.seek(354927).flow.logs.has(id));
console.log('PASS: 119-lot example, profile, VWAP, five intervals, both diagonal directions, fill matching, history');

const spot=new Spot();
spot.snapshot({lastUpdateId:10,bids:[['10.01','0.001'],['9.99','1']],asks:[['10.02','1'],['13.00','2']]},1);
spot.diff({U:9,u:9,b:[['10.01','1']],a:[]},2);
assert.equal(spot.levels.get('B10').size,100000);
spot.diff({U:9,u:12,b:[['10.01','0.015'],['10.00','0.005']],a:[]},3);
assert.equal(spot.levels.get('B10').size,2000000);
assert.equal(spot.levels.get('A10').size,100000000);
spot.diff({U:27,u:33,pu:12,b:[['10.01','0']],a:[]},4);
assert.equal(spot.bbo.B,10);
assert.equal(spot.flow.point(10,4).b,500000);
assert.throws(()=>spot.diff({U:45,u:55,pu:32,b:[],a:[]},5),/中斷/);
const tr={p:'10.01',q:'0.001',m:true,a:2};
spot.trade(tr,4);spot.trade(tr,4);
assert.equal(spot.cvd,-100000);
spot.trade({...tr,a:3,m:false},5);
assert.equal(spot.cvd,0);assert.equal(spot.volume,200000);
assert.throws(()=>spot.trade({...tr,a:5},6),/中斷/);
console.log('PASS: perpetual sequence gap, deduplication, side, exact quantities, depth buckets, stale updates');
