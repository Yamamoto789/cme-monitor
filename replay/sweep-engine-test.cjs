'use strict';
// 全合成資料，離線執行 node replay/sweep-engine-test.cjs
const assert=require('node:assert/strict');
const {create}=require('./sweep-engine.cjs');

const T=1.8e12,C=80000,WINDOWS=[50,100,250,500,1000,3000];
const FIELDS=['id','start','sourceEnd','dir','lo','hi','qty','ms','refill','speed','efficiency','prediction','reason'];
const near=(a,b,why)=>assert.ok(Math.abs(a-b)<1e-9,`${why??''} ${a} ≠ ${b}`);

// 情境一律以買方掃單書寫，d=-1 時價格鏡射且買賣側對調。價格是相對 C 的 tick。
function book(d,bid,ask,thin={}){
  const rows=(from,step)=>Array.from({length:12},(_,i)=>from+i*step)
    .map(p=>[d*p+C,thin[p]??10]);
  const passive=rows(ask,1),support=rows(bid,-1);
  return d>0?{bids:support,asks:passive}:{bids:passive,asks:support};
}
const buy=(d,...rows)=>rows.map(([p,qty,side=1])=>({price:d*p+C,qty,dir:d*side}));
const SWEEP=[[1,4],[2,3],[3,2]];
// 掃單前 bid 0／ask 1，中價 .5，賣側 1 至 3 合計 30 口。掃到 3 之後賣側由 4 開始。
function start(d,e=create()){
  assert.deepEqual(e.frame({now:T,...book(d,0,1),trades:[]}),[]);
  const first=e.frame({now:T+10,...book(d,0,4),trades:buy(d,...SWEEP)});
  return {e,first};
}
const at=(e,ms,b,trades=[])=>e.frame({now:T+10+ms,...b,trades});

for(const d of [1,-1]){
  const side=d>0?'買':'賣';
  const lo=Math.min(d+C,3*d+C),hi=Math.max(d+C,3*d+C);

  // 首次輸出
  {
    const {first}=start(d);
    assert.equal(first.length,1,side);
    const a=first[0];
    assert.deepEqual(Object.keys(a),FIELDS);
    assert.deepEqual([a.start,a.dir,a.lo,a.hi,a.qty,a.ms],[T+10,d,lo,hi,9,0]);
    assert.deepEqual([a.refill,a.speed,a.prediction],[null,null,0],'ms=0 不得假裝已看到補量');
    near(a.efficiency,1.5/2.5,side);
  }
  // 反轉　被掃側補回 24/30，中價回到原點
  {
    const {e,first}=start(d);
    const [a]=at(e,50,book(d,0,1,{1:8,2:8,3:8}));
    assert.equal(a.ms,50);near(a.refill,.8);near(a.speed,24/.05);near(a.efficiency,0);
    assert.equal(a.prediction,-d,side+'方掃單遭補量壓回');
    assert.equal(a.id,first[0].id);
  }
  // 延續　被掃側沒有補量，支撐側跟上
  {
    const {e}=start(d);
    const [a]=at(e,50,book(d,3,4));
    near(a.refill,0);near(a.speed,0);near(a.efficiency,1.2);
    assert.equal(a.prediction,d,side+'方掃單延續');
  }
  // 棄權　補量與價格推動互相矛盾，以及中間地帶
  {
    const {e}=start(d);
    assert.equal(at(e,50,book(d,0,4))[0].prediction,0,'未補量但價格沒有守住');
    const [a]=at(e,100,book(d,2,3,{3:10}));
    near(a.refill,1/3);assert.equal(a.prediction,0);
  }
  // 掃單在 ms=0 之後仍可吃掉區內殘量，谷底跟著下修
  {
    const e=create();
    e.frame({now:T,...book(d,0,1),trades:[]});
    const [z]=e.frame({now:T+10,...book(d,0,3,{3:6}),trades:buy(d,...SWEEP)});
    assert.equal(z.refill,null);
    near(at(e,50,book(d,2,3,{3:2}))[0].refill,0);
    const [a]=at(e,100,book(d,2,3,{3:9}));
    near(a.refill,7/28);near(a.speed,70);
  }
  // 凍結值不受後續同向成交影響，同一段連續掃單也不重複成立
  {
    const {e,first}=start(d);
    const rows=[...at(e,20,book(d,3,7),buy(d,[4,5],[5,5],[6,5])),...at(e,60,book(d,6,9),buy(d,[7,5],[8,5]))];
    assert.equal(rows.length,1);
    for(const k of ['id','start','sourceEnd','dir','lo','hi','qty'])assert.equal(rows[0][k],first[0][k],k);
  }
  // 深度沒有延伸到區間遠端時不能當成零
  {
    const {e}=start(d);
    const b=book(d,-9,-8),k=d>0?'asks':'bids';
    b[k]=b[k].slice(0,8);
    const [a]=at(e,50,b);
    assert.deepEqual([a.refill,a.speed,a.prediction],[null,null,0]);
    assert.ok(a.efficiency<0,'反向越過原點');
  }
  // 掃單前深度沒有涵蓋，或區間沒有耗減
  {
    const e=create(),b=book(d,0,1,{1:1,2:1,3:1});
    e.frame({now:T,...b,trades:[]});
    e.frame({now:T+10,...b,trades:buy(d,...SWEEP)});
    const [a]=at(e,50,book(d,3,4));
    near(a.refill,0,'耗減三口剛好達標');
    const f=create();
    f.frame({now:T,...b,trades:[]});
    f.frame({now:T+10,...b,trades:buy(d,...SWEEP)});
    assert.equal(at(f,50,b)[0].refill,null,'沒有耗減');
    const g=create();
    g.frame({now:T,...book(d,0,1),trades:[]});
    g.frame({now:T+10,...book(d,0,40),trades:buy(d,[1,4],[2,4],[30,4])});
    const [c]=at(g,50,book(d,39,40));
    assert.deepEqual([c.refill,c.prediction],[null,0],'掃單前只看到 12 檔');
  }
  // 基準中價已越過極值，推動效率沒有意義
  {
    const e=create();
    e.frame({now:T,...book(d,3,4),trades:[]});
    const [a]=e.frame({now:T+10,...book(d,3,4),trades:buy(d,...SWEEP)});
    assert.equal(a.efficiency,null);
    assert.equal(at(e,50,book(d,3,4))[0].prediction,0);
  }
  // 跨幀掃單，以第一筆成交前的深度為基準
  {
    const e=create();
    e.frame({now:T,...book(d,0,1),trades:[]});
    assert.deepEqual(e.frame({now:T+5,...book(d,0,2),trades:buy(d,[1,4])}),[]);
    assert.deepEqual(e.frame({now:T+15,...book(d,0,3),trades:buy(d,[2,3])}),[]);
    const [z]=e.frame({now:T+25,...book(d,0,4),trades:buy(d,[3,2])});
    assert.deepEqual([z.start,z.lo,z.hi,z.qty],[T+25,lo,hi,9]);
    near(e.frame({now:T+75,...book(d,0,1),trades:[]})[0].refill,1);
  }
  // 不成立的成交
  const none=(why,...trades)=>{
    const e=create();
    e.frame({now:T,...book(d,0,1),trades:[]});
    assert.deepEqual(e.frame({now:T+10,...book(d,0,4),trades}),[],why);
  };
  none('只有兩個價位',...buy(d,[1,9],[1,9],[2,9]));
  none('不足五口',...buy(d,[1,1],[2,1],[3,2]));
  none('中間有反向成交',...buy(d,[1,4],[2,4],[2,1,-1],[3,4]));
  none('價格回頭',...buy(d,[1,4],[2,4],[1,4],[2,4]));
  none('逆著主動方向跨價',...buy(d,[3,4],[2,4],[1,4]));
  none('方向不明',...buy(d,[1,4],[2,4]),{price:2*d+C,qty:1,dir:0},...buy(d,[3,4]));
  for(const bad of [null,{price:C+.5,qty:1,dir:d},{price:C,qty:0,dir:d},{price:C,qty:NaN,dir:d}])
    none('格式不符',...buy(d,[1,4],[2,4]),bad,...buy(d,[3,4]));
  // 三檔花了 120 毫秒，屬於一般推進
  {
    const e=create();
    e.frame({now:T,...book(d,0,1),trades:[]});
    const out=[1,2,3].flatMap(p=>e.frame({now:T+p*60,...book(d,p-1,p+1),trades:buy(d,[p,9])}));
    assert.deepEqual(out,[]);
  }
}

// 每個窗口各一次，標記的名義時間不得早於實際時間所屬窗口
{
  const {e,first}=start(1);
  const got=[];
  for(let ms=5;ms<=6000;ms+=5)for(const a of at(e,ms,book(1,3,4)))got.push([a.ms,ms]);
  assert.deepEqual(got,WINDOWS.map(w=>[w,w]));
  assert.equal(first.length,1);
}
// 漏過的窗口不回填
{
  const {e}=start(1),seen=[];
  for(const ms of [49,120,130,700,1400,2200,2999,3100,3200])for(const a of at(e,ms,book(1,3,4)))seen.push([a.ms,ms]);
  assert.deepEqual(seen,[[100,120],[500,700],[1000,1400],[3000,3100]]);
}
// 無效深度不輸出也不推進窗口，恢復後只報當下窗口
{
  const good=book(1,3,4);
  for(const bad of [{bids:null,asks:null},{bids:[],asks:good.asks},{bids:good.bids.slice(0,4),asks:good.asks},
    {bids:good.asks,asks:good.asks},{bids:good.bids,asks:[...good.asks].reverse()},
    {bids:good.bids,asks:good.asks.map(([p,q],i)=>[p,i===2?0:q])},
    {bids:good.bids,asks:good.asks.map(([p,q],i)=>[i===2?p-1:p,q])},
    {bids:good.bids,asks:good.asks.map(([p,q])=>[p+.25,q])}]){
    const {e}=start(1);
    assert.deepEqual(at(e,50,bad),[]);
    assert.deepEqual(at(e,110,good).map(a=>a.ms),[100]);
  }
}
// 掃單當下的深度短暫交叉，等下一個有效深度才確認，基準仍是掃單前
{
  const e=create(),crossed={bids:book(1,5,9).bids,asks:book(1,0,4).asks};
  e.frame({now:T,...book(1,0,1),trades:[]});
  assert.deepEqual(e.frame({now:T+10,...crossed,trades:buy(1,...SWEEP)}),[]);
  const [z]=e.frame({now:T+40,...book(1,0,4),trades:buy(1,[3,1])});
  assert.deepEqual([z.start,z.ms,z.qty],[T+40,0,10]);
  near(e.frame({now:T+90,...book(1,0,1),trades:[]})[0].refill,1);
  const late=create();
  late.frame({now:T,...book(1,0,1),trades:[]});
  late.frame({now:T+10,...crossed,trades:buy(1,...SWEEP)});
  assert.deepEqual(late.frame({now:T+111,...book(1,0,4),trades:[]}),[],'太晚才有深度就不宣稱剛掃單');
}
// 首幀、長中斷與時間倒退都只建立基準
{
  const e=create();
  assert.deepEqual(e.frame({now:T,...book(1,0,4),trades:buy(1,...SWEEP)}),[],'首幀成交可能是積存');
  for(const now of [T+1001,T-1,NaN]){
    const {e}=start(1);
    assert.deepEqual(e.frame({now:now+10,...book(1,0,4),trades:buy(1,...SWEEP)}),[]);
    assert.deepEqual(e.frame({now:T+1100,...book(1,3,4),trades:[]}),[],'舊事件已作廢');
  }
  const {e:held}=start(1);
  assert.equal(at(held,1000,book(1,3,4))[0].ms,1000,'剛好一秒仍視為連續');
}
// reset 清掉所有狀態，識別碼仍不重複
{
  const {e,first}=start(1);
  e.reset();
  const again=start(1,e).first;
  assert.notEqual(again[0].id,first[0].id);
  assert.deepEqual({...again[0],id:0},{...first[0],id:0});
  e.reset();
  assert.deepEqual(at(e,60,book(1,3,4)),[]);
}
// 同一幀內兩段反向掃單各自成立，彼此獨立
{
  const e=create();
  e.frame({now:T,...book(1,0,1),trades:[]});
  const rows=e.frame({now:T+10,...book(1,0,1),trades:[...buy(1,...SWEEP),...buy(1,[0,4,-1],[-1,3,-1],[-2,2,-1])]});
  assert.deepEqual(rows.map(a=>[a.dir,a.lo-C,a.hi-C,a.qty]),[[1,1,3,9],[-1,-2,0,9]]);
  assert.equal(new Set(rows.map(a=>a.id)).size,2);
}
// 不改動輸入，也不受呼叫端事後改寫影響
{
  const e=create(),b=book(1,0,1);
  const freeze=x=>{if(x&&typeof x==='object'){Object.values(x).forEach(freeze);Object.freeze(x)}return x};
  e.frame({now:T,...b,trades:[]});
  b.asks.forEach(r=>{r[1]=999});b.asks.length=0;
  e.frame(freeze({now:T+10,...book(1,0,4),trades:buy(1,...SWEEP)}));
  near(at(e,50,freeze(book(1,0,1)))[0].refill,1);
}
// 大量事件時只追蹤最近 64 個
{
  const e=create();
  e.frame({now:T,...book(1,0,1),trades:[]});
  const one=[...buy(1,...SWEEP),...buy(1,[3,1,-1])];
  const many=Array.from({length:500},()=>one).flat();
  const opened=e.frame({now:T+10,...book(1,0,4),trades:many});
  assert.ok(opened.length<=64,String(opened.length));
  assert.equal(at(e,50,book(1,3,4)).length,opened.length);
  for(let i=0;i<20;i++)at(e,60+i,book(1,0,4),many);
  assert.ok(at(e,130,book(1,3,4)).length<=64);
}
// 長時間隨機行情　識別碼與窗口不重複、凍結值不變、欄位有效、重播一致、記憶體不累積
{
  const run=(steps,keep)=>{
    let seed=7;
    const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;
    const e=create(),events=new Map(),log=[];
    let now=T,p=0,total=0;
    for(let i=0;i<steps;i++){
      now+=rnd()<.001?1500:Math.floor(rnd()*40);
      const d=rnd()<.5?1:-1,n=rnd()<.2?3+Math.floor(rnd()*3):1;
      const trades=Array.from({length:n},(_,k)=>({price:C+p+d*k,qty:1+Math.floor(rnd()*5),dir:d}));
      if(rnd()<.6)p+=d*(n-1);
      const thin={};
      for(let k=-14;k<15;k++)thin[p+k]=1+Math.floor(rnd()*20);
      const b=rnd()<.02?{bids:[],asks:[]}:book(1,p-1,p+1,thin);
      for(const a of e.frame({now,...b,trades})){
        total++;
        if(!keep)continue;
        log.push(a);
        const old=events.get(a.id);
        assert.equal(!old,a.ms===0);
        if(old){
          assert.ok(a.ms>old.ms&&now-a.start>=a.ms);
          assert.ok(!WINDOWS.some(w=>w>a.ms&&w<=now-a.start),'不得標成較早的窗口');
          for(const k of ['start','dir','lo','hi','qty'])assert.equal(a[k],old[k]);
        }
        assert.ok([1,-1,0].includes(a.prediction)&&a.reason);
        for(const k of ['refill','speed','efficiency'])assert.ok(a[k]===null||Number.isFinite(a[k]),k);
        if(a.refill===null||a.efficiency===null)assert.equal(a.prediction,0);
        assert.equal(a.refill===null,a.speed===null);
        events.set(a.id,a);
      }
    }
    return {log,total};
  };
  const a=run(20000,true);
  assert.ok(a.log.length>1000);
  for(const v of [1,-1,0])assert.ok(a.log.some(t=>t.prediction===v),'三種結果都要出現');
  assert.deepEqual(run(20000,true).log,a.log);
  if(global.gc){
    run(20000,false);global.gc();
    const before=process.memoryUsage().heapUsed;
    const t=process.hrtime.bigint(),n=run(300000,false).total;
    const us=Number(process.hrtime.bigint()-t)/300000/1000;
    global.gc();
    console.log(`30 萬幀 ${n} 筆輸出，含產生資料平均 ${us.toFixed(1)} 微秒／幀，堆積變化 ${((process.memoryUsage().heapUsed-before)/1e6).toFixed(2)} MB`);
  }
}
console.log('sweep-engine 合成測試通過');
