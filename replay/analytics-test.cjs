const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {profile,groupBars}=require('./flow.js');
const {rangeProfile,cvdSeries}=require('./analytics.js');

const t=(ms,price,qty,side,exact)=>({ms,price,qty,side,exact});
// Candles at span 1000: 0, 1, 3 (2 is blank), 4.
const sample=[
  t(0,100,5,'B'),t(999,101,3,'A'),
  t(1000,101,10,'B'),t(1500,102,4,'N'),t(1999,100,2,'A'),
  t(3000,103,7,'A'),t(3500,102,20,'B'),
  t(4000,99,1,'B')
];
const inCandles=(trades,span,lo,hi)=>trades.filter(x=>{const m=Math.floor(x.ms/span);return m>=lo&&m<=hi});
const bar=(m,open,high,low,close)=>({m,open,high,low,close});

const tests={
  'range: matches profile for every pair, both directions'(){
    for(let a=-2;a<=6;a++)for(let b=-2;b<=6;b++){
      const expected=profile(inCandles(sample,1000,Math.min(a,b),Math.max(a,b)),-Infinity);
      assert.deepEqual(rangeProfile(sample,1000,a,b),expected,`${a}..${b}`);
    }
  },
  'range: exact values for one candle, boundaries inclusive'(){
    const r=rangeProfile(sample,1000,1,1);
    assert.deepEqual([r.total,r.delta,r.poc,r.max,r.val,r.vah,r.inArea,r.vwap],[16,8,101,10,101,102,14,(1010+408+200)/16]);
    assert.deepEqual([...r.levels.keys()].sort((a,b)=>a-b),[100,101,102]);
  },
  'range: empty input, blank candle, out of range'(){
    const empty=profile([],-Infinity);
    for(const r of [rangeProfile([],1000,0,5),rangeProfile(sample,1000,2,2),rangeProfile(sample,1000,9,7),rangeProfile(sample,1000,-5,-1)]){
      assert.deepEqual(r,empty);
      assert.deepEqual([r.total,r.delta,r.poc,r.max,r.vwap,r.levels.size],[0,0,null,0,null,0]);
    }
  },
  'range: only reads the selection plus a binary search'(){
    let reads=0;
    const trades=new Proxy(Array.from({length:1<<16},(_,i)=>t(i*1000,100,1,'B')),{
      get(target,key){if(/^\d+$/.test(key))reads++;return target[key]}
    });
    assert.equal(rangeProfile(trades,1000,30000,30009).total,10);
    assert.ok(reads<100,`read ${reads} trades`);
  },
  'cvd: intrabar extremes, open, unknown side, no blank candle'(){
    const s=cvdSeries(sample,1000);
    assert.ok(s instanceof Map);
    assert.deepEqual([...s],[
      [0,bar(0,0,5,0,2)],
      [1,bar(1,2,12,2,10)],
      [3,bar(3,10,23,3,23)],
      [4,bar(4,23,24,23,24)]
    ]);
    assert.deepEqual([...s.keys()],[...groupBars(sample,1000).keys()]);
  },
  'cvd: transient high and low survive the close; negative totals'(){
    const s=cvdSeries([t(1,100,9,'A'),t(2,100,30,'B'),t(3,100,50,'A'),t(4,100,29,'B')],1000);
    assert.deepEqual(s.get(0),bar(0,0,21,-29,0));
  },
  'cvd: empty input, unknown only, span boundary'(){
    assert.equal(cvdSeries([],1000).size,0);
    assert.deepEqual(cvdSeries([t(5,100,8,'N')],1000).get(0),bar(0,0,0,0,0));
    assert.deepEqual([...cvdSeries([t(999,100,1,'B'),t(1000,100,1,'B')],1000).keys()],[0,1]);
  },
  'BTC: integer satoshi quantities and exact price for VWAP'(){
    const btc=[t(10,65000,1,'B',65000.25),t(20,65000,150000000,'A',65000.75),t(60010,65001,25000,'B',65001.5)];
    const r=rangeProfile(btc,60000,1,0);
    assert.deepEqual([r.total,r.delta,r.poc],[150025001,-149974999,65000]);
    assert.ok(Math.abs(r.vwap-(65000.25+150000000*65000.75+25000*65001.5)/150025001)<1e-6);
    assert.deepEqual([...cvdSeries(btc,60000).values()],[
      bar(0,0,1,-149999999,-149999999),
      bar(1,-149999999,-149974999,-149999999,-149974999)
    ]);
  },
  'inputs are not mutated'(){
    const copy=structuredClone(sample);
    rangeProfile(sample,1000,0,4);cvdSeries(sample,1000);
    assert.deepEqual(sample,copy);
  },
  'browser: inlines after flow.js without require or module'(){
    const source=['flow.js','analytics.js'].map(f=>fs.readFileSync(path.join(__dirname,f),'utf8')).join('\n');
    const out=vm.runInNewContext(source+`
      const trades=[{ms:1,price:100,qty:2,side:'B'}];
      JSON.stringify([rangeProfile(trades,1000,0,0).total,cvdSeries(trades,1000).get(0).close]);`);
    assert.equal(out,'[2,2]');
  }
};

for(const [name,run] of Object.entries(tests)){
  run();
  console.log('ok - '+name);
}
console.log(Object.keys(tests).length+' tests passed');
