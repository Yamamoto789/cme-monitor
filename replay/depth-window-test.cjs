const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {DepthWindow,currentFeed,sampleLife}=vm.runInNewContext(fs.readFileSync(__dirname+'/depth-window.js','utf8')+'\n;({DepthWindow,currentFeed,sampleLife})');
const now=20000000;
for(const [age,expected] of [[-10000,false],[-1001,false],[-1000,true],[-80,true],[0,true],[2999,true],[3000,false],[NaN,false]])
 assert.equal(currentFeed(now-age,now),expected,'age '+age);
const w=new DepthWindow(),levels=new Float32Array(251);
const add=(ms,session=1)=>w.add({ms,mid:1.5,bestBid:1,bestAsk:2,levels,session});
for(let t=0;t<=now;t+=100)add(t);
const rows=w.frames();
assert(rows.length<=2350);
for(const [a,b,interval] of [[0,60000,100],[60000,900000,1000],[900000,3600000,5000],[3600000,14400000,30000]]){
 const tier=rows.filter(f=>now-f.ms>=a&&now-f.ms<b&&f.interval===interval);
 assert(tier.length>1);
 assert(tier.every((f,i)=>!i||Math.floor(f.ms/interval)-Math.floor(tier[i-1].ms/interval)===1));
}
assert(rows[0].ms>=now-14400000&&rows.at(-1).ms===now);
assert(rows.every((f,i)=>(!i||f.ms>rows[i-1].ms)&&!('session' in f)&&!('bid' in f)));
add(now-1);assert.equal(w.frames(),rows);
add(now+120,2);assert.equal(sampleLife(rows.at(-1)),100);
add(now+18000,2);assert.equal(sampleLife(w.frames().at(-2)),100);
w.clear();assert.equal(w.frames().length,0);
console.log('PASS depth window, session gaps, bounded tiers and freshness');
