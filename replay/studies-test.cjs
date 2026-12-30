const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {groupBars}=require('./flow.js');
const {scanStudies}=require('./studies.js');

const base={span:1000,start:0,time:100000,ratio:3,minQty:10,stack:3,bigMin:50,volumeMin:0,deltaMin:0,direction:'both',imbOnly:false};
const t=(ms,price,qty,side)=>({ms,price,qty,side});
const scan=(trades,opts)=>{
  const o={...base,...opts};
  return scanStudies(groupBars(trades,o.span),trades,o);
};
// Buy stack on 101..103 (diagonal against sells at 100..102).
const buyStack=ms=>[
  t(ms,100,10,'A'),t(ms+1,101,10,'A'),t(ms+2,102,10,'A'),
  t(ms+3,101,30,'B'),t(ms+4,102,30,'B'),t(ms+5,103,30,'B')
];
// Sell stack on 200..202 (diagonal against buys at 201..203).
const sellStack=ms=>[
  t(ms,203,10,'B'),t(ms+1,202,10,'B'),t(ms+2,201,10,'B'),
  t(ms+3,202,30,'A'),t(ms+4,201,30,'A'),t(ms+5,200,30,'A')
];
const tests={
  'empty input'(){
    assert.deepEqual(scan([]),{big:[],hits:[],zones:[]});
  },
  'big: threshold, identity, unknown side, no merging, direction'(){
    const trades=[t(1,100,49,'B'),t(2,100,50,'B'),t(2,100,50,'B'),t(3,100,99,'N'),t(4,100,70,'A'),t(5,100,30,'A'),t(5,100,30,'A')];
    const {big}=scan(trades);
    assert.equal(big.length,3);
    assert.equal(big[0],trades[1]);
    assert.equal(big[1],trades[2]);
    assert.equal(big[2],trades[4]);
    assert.deepEqual(scan(trades,{direction:'buy'}).big,[trades[1],trades[2]]);
    assert.deepEqual(scan(trades,{direction:'sell'}).big,[trades[4]]);
  },
  'hits: inclusive thresholds, unknown volume, zero delta, order, open bar'(){
    const trades=[t(1,105,20,'B'),t(2,103,10,'A'),t(3,103,10,'N'),t(4,104,10,'B'),t(5,104,10,'A'),t(1001,100,19,'B')];
    const opts={time:1001,volumeMin:20};
    assert.deepEqual(scan(trades,{...opts,deltaMin:10}).hits,[{m:0,p:103,volume:20,delta:-10},{m:0,p:105,volume:20,delta:20}]);
    assert.deepEqual(scan(trades,opts).hits.map(h=>h.p),[103,104,105]);
    assert.deepEqual(scan(trades,{...opts,direction:'buy'}).hits.map(h=>h.p),[105]);
    assert.deepEqual(scan(trades,{...opts,direction:'sell'}).hits.map(h=>h.p),[103]);
    assert.deepEqual(scan(trades,{...opts,volumeMin:19}).hits.map(h=>[h.m,h.p]),[[0,103],[0,104],[0,105],[1,100]]);
  },
  'hits: imbOnly needs imbalance in the delta direction'(){
    assert.deepEqual(scan(buyStack(0),{imbOnly:true,time:6}).hits.map(h=>h.p),[101,102,103]);
    assert.deepEqual(scan(sellStack(0),{imbOnly:true,time:6}).hits.map(h=>h.p),[200,201,202]);
    // 101 has a buy imbalance but net selling.
    const mixed=[...buyStack(0),t(10,101,100,'A')];
    assert.ok(!scan(mixed,{imbOnly:true,ratio:2,minQty:1}).hits.some(h=>h.p===101&&h.delta>0));
    const opposite=[t(1,100,10,'A'),t(2,101,30,'B'),t(3,101,40,'A')];
    assert.deepEqual(scan(opposite,{imbOnly:true}).hits,[]);
  },
  'zones: inclusive range, both sides, direction, stack size'(){
    const trades=[...buyStack(0),...sellStack(10)];
    assert.deepEqual(scan(trades).zones,[{m:0,lo:101,hi:103,side:'B',end:null},{m:0,lo:200,hi:202,side:'A',end:null}]);
    assert.deepEqual(scan(trades,{direction:'buy'}).zones.map(z=>z.side),['B']);
    assert.deepEqual(scan(trades,{direction:'sell'}).zones.map(z=>z.side),['A']);
    assert.deepEqual(scan(trades,{stack:4}).zones,[]);
  },
  'zones: only closed, non-partial bars'(){
    assert.equal(scan(buyStack(0),{time:999}).zones.length,0);
    assert.equal(scan(buyStack(0),{time:1000}).zones.length,1);
    assert.equal(scan(buyStack(0),{start:1}).zones.length,0);
    assert.equal(scan(buyStack(1000),{start:1000,time:2000}).zones.length,1);
  },
  'retest: same bar excluded, gap skip ignored, edges inclusive, first only'(){
    const trades=[...buyStack(0),t(1000,100,1,'A'),t(1001,104,1,'B')];
    assert.equal(scan(trades).zones[0].end,null);
    for(const price of [101,102,103]){
      const all=[...trades,t(3000,price,1,'N'),t(5000,price,1,'B')];
      assert.equal(scan(all).zones[0].end,3);
      // Still-open bar counts as a retest.
      assert.equal(scan(all,{time:3000}).zones[0].end,3);
    }
  },
  'retest: overlapping zones close independently'(){
    const trades=[...buyStack(0),...buyStack(1000).map(x=>({...x,price:x.price+2})),t(2000,105,1,'B'),t(3000,101,1,'B')];
    const {zones}=scan(trades);
    assert.deepEqual(zones.slice(0,2),[{m:0,lo:101,hi:103,side:'B',end:1},{m:1,lo:103,hi:105,side:'B',end:2}]);
  },
  'inputs are not mutated'(){
    const trades=buyStack(0),bars=groupBars(trades,1000);
    const before=structuredClone([trades,bars]);
    scanStudies(bars,trades,base);
    assert.deepEqual([trades,bars],before);
  },
  'browser inline: no require or module'(){
    const src=['flow.js','studies.js'].map(f=>fs.readFileSync(path.join(__dirname,f),'utf8')).join('\n');
    const ctx=vm.createContext({trades:buyStack(0),opts:base});
    const out=vm.runInContext(src+'\nJSON.stringify(scanStudies(groupBars(trades,opts.span),trades,opts).zones)',ctx);
    assert.equal(JSON.parse(out).length,1);
  }
};
for(const [name,run] of Object.entries(tests)){
  run();
  console.log('ok',name);
}
console.log(Object.keys(tests).length+' tests passed');
