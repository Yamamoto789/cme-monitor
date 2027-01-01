const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),v8=require('node:v8'),vm=require('node:vm');
const {stripTypeScriptTypes}=require('node:module');

// Reads the TypeScript source, so this runs before replay/compile.mjs has written the classic script.
function load(){
  const code=stripTypeScriptTypes(fs.readFileSync(path.join(__dirname,'src/live-forward.ts'),'utf8'));
  const module={exports:{}};
  vm.runInNewContext(code,{module});
  return module.exports;
}
const LiveForward=load();
const T=1.8e12,P=20000,HORIZONS=[10,30,60,300];
const KINDS=['breakout','falseBreak','defense','continuation','reversal','vacuum','stopReversal'];
const plain=x=>JSON.parse(JSON.stringify(x));
const ZERO={wins:0,losses:0,flat:0,pending:0,excluded:0,sum:0,mfe:0,mae:0};

let serial=0;
const sig=(more={})=>({kind:'breakout',dir:1,phase:'confirmed',ts:T,price:P,level:P,evidence:[],id:'s'+serial++,...more});
const row=(f,seconds,kind='breakout',dir)=>plain(f.rows(seconds,kind,dir))[0];
const is=(f,seconds,want,kind='breakout',dir)=>assert.deepEqual(row(f,seconds,kind,dir),{kind,...ZERO,...want});
const start=(...signals)=>{const f=LiveForward.create();for(const s of signals)f.signal(s);return f};

const quote=(c,ms,p=P)=>{c.trade(T+ms,p);c.advance(T+ms)};
function warm(c,price=()=>P){
  for(let ms=0;ms<60000;ms+=500)quote(c,ms,price(ms));
}
const pair=(got,want)=>{
  const full=Object.fromEntries(['kept','rejected'].map(g=>[g,{...ZERO,...want[g]}]));
  assert.deepEqual(plain(got),{all:add([full.kept,full.rejected]),...full});
};
const add=parts=>Object.fromEntries(Object.keys(ZERO).map(f=>[f,parts.reduce((n,p)=>n+p[f],0)]));
const tests={
  'revision outcomes use the same candidate once, with symmetric gap and reset handling'(){
    const c=LiveForward.compare(()=>0);
    warm(c);quote(c,60000);
    for(const [kind,dir,old,keep] of [['breakout',1,false,true],['vacuum',-1,true,false],
      ['defense',1,true,true],['vacuum',1,false,false]]){
      const s=sig({ts:T+60000,kind,dir,decision:{previousKeep:old}});
      c.candidate(s,keep);
      c.candidate({...s,decision:{previousKeep:!old}},!keep);
    }
    assert.equal(c.revision(10).all.pending,4);
    for(let ms=61000;ms<=70000;ms+=1000)quote(c,ms,P+2);
    const r=c.revision(10);
    assert.deepEqual(plain(r.added),{...ZERO,wins:1,sum:2,mfe:2});
    assert.deepEqual(plain(r.removed),{...ZERO,losses:1,sum:-2,mae:2});
    assert.deepEqual(plain(r.previous),add([r.added,r.removed]));
    assert.equal(r.kept.wins,2);assert.equal(r.rejected.losses,1);
    assert.equal(c.revision(10,'breakout').previous.wins,0);
    assert.equal(c.revision(10,'vacuum',-1).previous.losses,1);
    assert.equal(c.revision(10,undefined,1).removed.losses,0);
    c.gap();
    assert.equal(c.revision(30).previous.excluded,2);
    assert.equal(c.revision(30).kept.excluded,2);
    assert.equal(c.revision(10).added.wins,1);
    c.reset();for(const v of Object.values(c.revision(10)))assert.deepEqual(plain(v),ZERO);
  },
  'controls and joint use the same eligibility, start and deadline for long and short'(){
    for(const d of [1,-1]){
      const c=LiveForward.compare(()=>0);
      warm(c);
      c.signal(sig({ts:T+59500}));
      assert(!c.rows(10).ready);
      assert.equal(c.rows(10).joint[0].pending,0);
      quote(c,60000,P+2*d);
      const signal=sig({ts:T+60000,price:P+2*d,dir:d});
      c.signal(signal);c.signal(signal);
      assert(c.rows(10).ready);
      assert.equal(c.rows(10).joint[0].pending,1);
      assert.equal(c.rows(10).price.pending,1);
      assert.equal(c.rows(10).random.pending,1);
      for(let ms=61000;ms<=360000;ms+=1000)quote(c,ms,P+4*d);
      for(const h of HORIZONS){
        const x=c.rows(h,'breakout',d);
        for(const p of [x.price,x.joint[0]]){
          assert.equal(p.wins,1);assert.equal(p.sum,2);assert.equal(p.mfe,2);assert.equal(p.mae,0);
        }
        assert.equal(c.rows(h,'vacuum',d).joint[0].wins,0);
        assert.equal(c.rows(h,'vacuum',d).price.wins,1);
        assert.equal(c.rows(h,undefined,-d).price.wins,0);
        const random=c.rows(h).random;
        assert.equal(random.sum,2*d);
        assert.equal(random.flat,(300-h)/10);
        assert.equal(random.pending,h/10);
      }
    }
  },
  'random time and direction are drawn in advance, not per print or per depth frame'(){
    const draws=[.25,.99,.75,0];
    const c=LiveForward.compare(()=>draws.shift()??0);
    warm(c);assert.equal(draws.length,2);
    for(let ms=60000;ms<62500;ms+=100)quote(c,ms,P+1);
    assert.equal(c.rows(10).random.pending,0);
    quote(c,62500,P);
    for(let i=0;i<40;i++)c.advance(T+62500+i);
    assert.equal(c.rows(10,undefined,-1).random.pending,1);
    assert.equal(c.rows(10,undefined,1).random.pending,0);
    for(let ms=63000;ms<=72000;ms+=500)quote(c,ms,P-1);
    c.trade(T+72501,P+20);
    assert.equal(c.rows(10).random.sum,1,'do not count the price after the deadline');
    for(let ms=73000;ms<=77000;ms+=500)quote(c,ms);
    assert.equal(c.rows(10).random.pending,0);
    quote(c,77500);
    assert.equal(c.rows(10,undefined,1).random.pending,1);
  },
  'prior full seconds, strict two-tick threshold and separate directional cooldowns'(){
    const c=LiveForward.compare(()=>.2);
    warm(c,ms=>ms===0?P+10:P);
    quote(c,60000,P+1);quote(c,60500,P+3);
    assert.equal(c.rows(10).price.pending,0,'first second still in range');
    quote(c,61000,P+4);
    assert.equal(c.rows(10).price.pending,0,'one tick not enough');
    quote(c,61500,P+5);quote(c,61700,P+6);
    assert.equal(c.rows(10).price.pending,1);
    quote(c,62000,P-2);quote(c,62500,P+8);
    assert.equal(c.rows(10,undefined,1).price.pending,1);
    assert.equal(c.rows(10,undefined,-1).price.pending,1);
    for(let ms=63000;ms<=76000;ms+=500)quote(c,ms);
    quote(c,76500,P+10);
    assert.equal(c.rows(10,undefined,1).price.pending,1);
    assert.equal(c.rows(10,undefined,1).price.losses,1);
  },
  'comparison gap excludes pending horizons, restarts warm-up and reset clears all groups'(){
    const c=LiveForward.compare(()=>0);
    warm(c);quote(c,60000,P+3);
    c.signal(sig({ts:T+60000,price:P+3}));
    for(let ms=61000;ms<=70000;ms+=1000)quote(c,ms,P+3);
    c.gap();c.gap();
    const done=c.rows(10),incomplete=c.rows(30);
    for(const p of [done.random,done.price,done.joint[0]])assert.equal(p.flat,1);
    for(const p of [incomplete.random,incomplete.price,incomplete.joint[0]]){
      assert.equal(p.pending,0);assert(p.excluded>0);
    }
    quote(c,71000,P+900);assert(!c.rows(10).ready);
    assert.equal(c.rows(10).price.pending,0);
    c.reset();assert.deepEqual(plain(c.rows(10)),plain(LiveForward.compare().rows(10)));
  },
  'comparison stops on a stale print or backward time'(){
    for(const jump of [3000,-1]){
      const c=LiveForward.compare(()=>0);
      warm(c);quote(c,60000,P-8);
      c.advance(T+60000+jump);
      const x=c.rows(10);
      assert(!x.ready);assert.equal(x.price.excluded,1);assert.equal(x.random.excluded,1);
    }
  },
  'gate groups use the same warm-up, price, deadline and direction as joint'(){
    for(const d of [1,-1])for(const keep of [true,false]){
      const c=LiveForward.compare(()=>0),group=keep?'kept':'rejected';
      warm(c);
      c.candidate(sig({ts:T+59500}),keep);
      for(const h of HORIZONS)pair(c.paired(h),{});
      quote(c,60000);
      const s=sig({ts:T+60000,dir:d});
      for(const bad of [{phase:'forming'},{phase:'invalidated'},{ts:T+59999},{ts:T+60001},{price:P+.5}])c.candidate({...s,...bad},keep);
      pair(c.paired(10),{});
      c.candidate(s,keep);
      pair(c.paired(10),{[group]:{pending:1}});
      assert.equal(c.rows(10).joint[0].pending,0,'candidate must not touch joint');
      for(let ms=61000;ms<70000;ms+=1000)quote(c,ms,P-d);
      c.trade(T+70000,P+3*d);c.trade(T+70001,P+50*d);
      pair(c.paired(10),{[group]:{wins:1,sum:3,mfe:3,mae:1}});
      pair(c.paired(10,'breakout',d),{[group]:{wins:1,sum:3,mfe:3,mae:1}});
      pair(c.paired(10,'breakout',-d),{});
      pair(c.paired(10,'vacuum'),{});
      pair(c.paired(30),{[group]:{pending:1}});
      assert.throws(()=>c.paired(20),/Unsupported horizon/);
      assert.throws(()=>c.pricePaired(20),/Unsupported horizon/);
      assert.deepEqual(Object.keys(c.rows(10)),['ready','joint','random','price']);
    }
  },
  'an id stays in its first gate group at every horizon'(){
    for(const keep of [true,false]){
      const c=LiveForward.compare(()=>0),group=keep?'kept':'rejected';
      warm(c);quote(c,60000);
      const s=sig({ts:T+60000});
      c.candidate(s,keep);c.candidate(s,!keep);
      for(let ms=61000;ms<=360000;ms+=1000){
        quote(c,ms,P+2);
        c.candidate({...s,ts:T+ms,price:P+2},!keep);
        c.candidate({...s,ts:T+ms,price:P+2,kind:'vacuum',dir:-1},!keep);
        for(const h of HORIZONS)pair(c.paired(h),{[group]:ms<60000+h*1000?{pending:1}:{wins:1,sum:2,mfe:2}});
      }
    }
  },
  'a gap or silence excludes open samples in their own gate group and reset clears them'(){
    for(const cut of [c=>c.gap(),c=>c.advance(T+73000),c=>c.advance(T+69999),c=>c.trade(T+70500,0)]){
      const c=LiveForward.compare(()=>0),kept=sig({ts:T+60000,price:P+3}),rejected=sig({ts:T+60000,price:P+3,dir:-1});
      warm(c);
      c.trade(T+60000,P+3);c.advance(T+60000,()=>false);
      c.candidate(kept,true);c.candidate(rejected,false);
      for(let ms=61000;ms<=70000;ms+=1000)quote(c,ms,P+4);
      cut(c);
      pair(c.paired(10),{kept:{wins:1,sum:1,mfe:1},rejected:{losses:1,sum:-1,mae:1}});
      pair(c.pricePaired(10),{rejected:{wins:1,sum:1,mfe:1}});
      for(const h of [30,60,300]){
        pair(c.paired(h),{kept:{excluded:1},rejected:{excluded:1}});
        pair(c.pricePaired(h),{rejected:{excluded:1}});
      }
      // A fresh 60 s warm-up is needed, and the old id still cannot change group.
      const at=ms=>ms+100000;
      for(let ms=0;ms<60000;ms+=500)quote(c,at(ms));
      c.candidate(sig({ts:T+at(59500)}),true);
      quote(c,at(60000));
      c.candidate({...kept,ts:T+at(60000)},false);
      pair(c.paired(300),{kept:{excluded:1},rejected:{excluded:1}});
      c.reset();
      for(const h of HORIZONS){pair(c.paired(h),{});pair(c.pricePaired(h),{})}
      warm(c);quote(c,60000);c.candidate({...kept,price:P},false);
      pair(c.paired(10),{rejected:{pending:1}});
    }
  },
  'the price gate is asked once, when the breakout triggers'(){
    for(const d of [1,-1])for(const keep of [true,false]){
      const c=LiveForward.compare(()=>0),asked=[],group=keep?'kept':'rejected';
      let ts=0,answer=keep;
      const step=(ms,p)=>{ts=ms;c.trade(T+ms,p);c.advance(T+ms,dir=>{asked.push([ts,dir]);return answer})};
      for(let ms=0;ms<59500;ms+=500)step(ms,P);
      step(59500,P+9*d);step(59600,P);
      assert.deepEqual(asked,[],'not during warm-up');
      for(let ms=60000;ms<=120000;ms+=500)step(ms,P);
      step(120500,P+d);assert.deepEqual(asked,[]);
      step(121000,P+3*d);
      assert.deepEqual(asked,[[121000,d]]);
      answer=!keep;
      c.advance(T+121001,()=>assert.fail('no new trade'));
      step(121200,P);step(121400,P+5*d);
      assert.deepEqual(asked,[[121000,d]],'not during the cooldown');
      for(let ms=122000;ms<=131000;ms+=500)step(ms,P+4*d);
      for(const dir of [undefined,d])pair(c.pricePaired(10,dir),{[group]:{wins:1,sum:1,mfe:2,mae:3}});
      pair(c.pricePaired(10,-d),{});
      pair(c.paired(10),{});
    }
  },
  'without a gate no price pair is recorded, and a failing gate leaves the baseline alone'(){
    const c=LiveForward.compare(()=>0);
    warm(c);quote(c,60000,P+3);
    assert.equal(c.rows(10).price.pending,1);
    for(const h of HORIZONS)pair(c.pricePaired(h),{});
    c.trade(T+60500,P-3);
    assert.throws(()=>c.advance(T+60500,()=>{throw Error('gate')}),/gate/);
    c.advance(T+60600,()=>assert.fail('asked twice'));
    assert.equal(c.rows(10).price.pending,2);
    pair(c.pricePaired(10),{});
  },
  'gate groups match separate runs, add up to all and leave the old groups unchanged'(){
    let seed=11,samples=0;
    const rnd=n=>(seed=(seed*48271)%2147483647)%n;
    const draws=()=>{let s=5;return ()=>(s=(s*48271)%2147483647)/2147483647};
    for(let run=0;run<20;run++){
      // gated is under test. plainRun never sees a gate. Each other run gets one group through the old signal().
      const gated=LiveForward.compare(draws()),plainRun=LiveForward.compare(draws());
      const ref={kept:LiveForward.compare(draws()),rejected:LiveForward.compare(draws())};
      const priceRef={kept:LiveForward.compare(draws()),rejected:LiveForward.compare(draws())};
      const others=[plainRun,...Object.values(ref),...Object.values(priceRef)],sent=[];
      let ts=T,price=P;
      for(let i=0;i<4000;i++){
        ts+=rnd(400)?100*rnd(5):rnd(2)?4000:-200;
        price+=rnd(7)-3;
        for(const c of [gated,...others])c.trade(ts,price);
        if(!rnd(900))for(const c of [gated,...others])c.gap();
        if(rnd(2))continue;
        const asked=[];
        for(const c of others)c.advance(ts);
        gated.advance(ts,dir=>{const keep=!!rnd(2);asked.push([dir,keep]);return keep});
        assert(asked.length<2);
        for(const [dir,keep] of asked)priceRef[keep?'kept':'rejected'].signal(sig({ts,price,dir}));
        if(!rnd(8)){
          const s=sig({ts,price,kind:KINDS[rnd(7)],dir:rnd(2)?1:-1}),keep=!!rnd(2);
          if(gated.rows(10).ready)sent.push(s);
          for(const c of [gated,plainRun,ref[keep?'kept':'rejected']])c.signal(s);
          gated.candidate(s,keep);gated.candidate(s,!keep);
        }else if(sent.length)gated.candidate({...sent[rnd(sent.length)],ts,price},!!rnd(2));
      }
      for(const h of HORIZONS){
        for(const dir of [undefined,1,-1]){
          for(const kind of [undefined,...KINDS]){
            const got=plain(gated.paired(h,kind,dir));
            assert.deepEqual(plain(gated.rows(h,kind,dir)),plain(plainRun.rows(h,kind,dir)));
            for(const g of ['kept','rejected'])assert.deepEqual(got[g],add(plain(ref[g].rows(h,kind,dir)).joint));
            assert.deepEqual(got.all,add([got.kept,got.rejected]));
            assert.deepEqual(got.all,add(plain(gated.rows(h,kind,dir)).joint));
          }
          const got=plain(gated.pricePaired(h,dir));
          for(const g of ['kept','rejected'])assert.deepEqual(got[g],add(plain(priceRef[g].rows(h,undefined,dir)).joint));
          assert.deepEqual(got.all,add([got.kept,got.rejected]));
          assert.deepEqual(got.all,add([plain(gated.rows(h,undefined,dir)).price]));
        }
        for(const x of [gated.paired(h),gated.pricePaired(h)])for(const g of [x.kept,x.rejected])samples+=g.wins+g.losses;
      }
    }
    assert(samples>1000,'the random runs must settle samples, got '+samples);
  },
  'gate groups share the cap on open samples'(){
    const c=LiveForward.compare(()=>0);
    warm(c);quote(c,60000);
    for(let i=0;i<600;i++){const s=sig({ts:T+60000});c.signal(s);c.candidate(s,i%2===0)}
    for(const h of HORIZONS){
      pair(c.paired(h),{kept:{pending:256,excluded:44},rejected:{pending:256,excluded:44}});
      assert.deepEqual(plain(c.paired(h)).all,add(plain(c.rows(h)).joint));
    }
  },
  'empty rows cover every kind and horizon'(){
    const f=LiveForward.create();
    for(const h of HORIZONS)assert.deepEqual(plain(f.rows(h)),KINDS.map(kind=>({kind,...ZERO})));
    assert.equal(f.rows(10,'vacuum').length,1);
    for(const h of [0,20,10000,NaN])assert.throws(()=>f.rows(h),/Unsupported horizon/);
    f.rows(10)[0].wins=9;
    is(f,10,{});
  },
  'both directions mirror each other'(){
    for(const dir of [1,-1]){
      const f=start(sig({dir}));
      f.trade(T+1000,P+5*dir);f.trade(T+2000,P-3*dir);f.trade(T+9000,P+2*dir);f.advance(T+10000);
      is(f,10,{wins:1,sum:2,mfe:5,mae:3});
      is(f,10,{wins:1,sum:2,mfe:5,mae:3},'breakout',dir);
      is(f,10,{},'breakout',-dir);
      is(f,10,{},'vacuum');
      is(f,30,{pending:1});
    }
  },
  'loss, flat and one-sided paths'(){
    for(const dir of [1,-1]){
      let f=start(sig({dir}));
      f.trade(T+8000,P-4*dir);f.advance(T+10000);
      is(f,10,{losses:1,sum:-4,mae:4});
      f=start(sig({dir}));
      f.trade(T+8000,P+4*dir);f.trade(T+9000,P);f.advance(T+10000);
      is(f,10,{flat:1,mfe:4});
      assert(!Object.is(f.rows(10,'breakout')[0].sum,-0));
    }
  },
  'kinds and directions are added up separately'(){
    const f=start(sig(),sig({dir:-1}),sig({kind:'vacuum'}),sig());
    f.trade(T+9000,P+2);f.advance(T+10000);
    is(f,10,{wins:2,losses:1,sum:2,mfe:4,mae:2});
    is(f,10,{wins:2,sum:4,mfe:4},'breakout',1);
    is(f,10,{losses:1,sum:-2,mae:2},'breakout',-1);
    is(f,10,{wins:1,sum:2,mfe:2},'vacuum');
    assert.deepEqual(plain(f.rows(10)).map(r=>r.kind),KINDS);
    assert.deepEqual(plain(f.rows(10,undefined,-1)).map(r=>r.losses),[1,0,0,0,0,0,0]);
  },
  'every trade in the last millisecond counts, none after it'(){
    const f=start(sig());
    f.trade(T+9000,P+1);f.trade(T+10000,P+7);f.trade(T+10000,P-2);f.trade(T+10000,P+3);
    is(f,10,{pending:1});
    f.trade(T+10001,P+50);
    is(f,10,{wins:1,sum:3,mfe:7,mae:2});
    f.trade(T+29000,P-60);f.advance(T+30000);
    is(f,30,{losses:1,sum:-60,mfe:50,mae:60});
    is(f,10,{wins:1,sum:3,mfe:7,mae:2});
  },
  'a depth update settles on the deadline but not before'(){
    const f=start(sig());
    f.trade(T+9000,P+1);f.advance(T+9999);
    is(f,10,{pending:1});
    f.advance(T+10000);
    is(f,10,{wins:1,sum:1,mfe:1});
    f.trade(T+10000,P+9);f.advance(T+10000);
    is(f,10,{wins:1,sum:1,mfe:1});
  },
  'only trades received after the signal count'(){
    const f=LiveForward.create();
    f.trade(T-500,P+90);f.trade(T,P-90);
    f.signal(sig());
    f.trade(T,P+1);f.trade(T+9000,P);f.advance(T+10000);
    is(f,10,{flat:1,mfe:1});
  },
  'the last trade must be under 3 seconds old at the deadline'(){
    for(const [age,want] of [[2999,{wins:1,sum:1,mfe:1}],[3000,{excluded:1}]])for(const late of [false,true]){
      const f=start(sig());
      f.trade(T+10000-age,P+1);
      if(late)f.trade(T+10001,P+1);else f.advance(T+10000);
      is(f,10,want);
    }
    const f=start(sig());
    f.advance(T+10000);
    is(f,10,{excluded:1});
    is(f,30,{pending:1});
  },
  'four horizons settle on their own prices'(){
    for(const how of ['advance','trade']){
      const f=start(sig());
      HORIZONS.forEach((h,i)=>{
        f.trade(T+h*1000-1,P+(i%2?-1:1)*(i+1));
        f[how](T+h*1000+(how==='trade'?1:0),P);
      });
      is(f,10,{wins:1,sum:1,mfe:1});
      is(f,30,{losses:1,sum:-2,mfe:1,mae:2});
      is(f,60,{wins:1,sum:3,mfe:3,mae:2});
      is(f,300,{losses:1,sum:-4,mfe:3,mae:4});
    }
  },
  'one late update settles every horizon it passed'(){
    const f=start(sig());
    f.trade(T+9000,P+1);f.advance(T+70000);
    is(f,10,{wins:1,sum:1,mfe:1});
    is(f,30,{excluded:1});is(f,60,{excluded:1});is(f,300,{pending:1});
  },
  'invalidation does not stop the observation'(){
    const s=sig(),f=start(sig({phase:'forming'}),sig({phase:'invalidated'}),{...s,phase:'forming'});
    is(f,10,{});
    f.signal(s);
    f.trade(T+1000,P-6);
    f.signal({...s,phase:'invalidated',ts:T+1000,price:P-6});
    f.trade(T+9000,P-8);f.advance(T+10000);
    is(f,10,{losses:1,sum:-8,mae:8});
    is(f,300,{pending:1});
  },
  'a repeated id keeps its first price and time'(){
    const s=sig(),f=start(s,s);
    f.trade(T+1000,P+4);
    f.signal({...s,ts:T+1000,price:P+4});
    f.trade(T+9000,P+5);f.advance(T+10000);
    f.signal(s);
    is(f,10,{wins:1,sum:5,mfe:5});
    is(f,300,{pending:1});
  },
  'a gap excludes what is open and keeps what is done'(){
    const s=sig(),f=start(s);
    f.trade(T+9000,P+2);f.advance(T+10000);
    f.gap();f.gap();
    is(f,10,{wins:1,sum:2,mfe:2});
    for(const h of [30,60,300])is(f,h,{excluded:1});
    f.signal(s);
    f.trade(T+20000,P+99);f.advance(T+30000);
    is(f,30,{excluded:1});
    f.signal(sig({ts:T+30000,price:P+99}));
    f.trade(T+39000,P+98);f.advance(T+40000);
    is(f,10,{wins:1,losses:1,sum:1,mfe:2,mae:1});
  },
  'a signal that already missed trades is excluded'(){
    const f=LiveForward.create();
    f.trade(T+1,P);f.signal(sig());
    for(const h of HORIZONS)is(f,h,{excluded:1});
    f.advance(T+500);f.gap();f.signal(sig({ts:T+400}));
    for(const h of HORIZONS)is(f,h,{excluded:2});
    f.signal(sig({ts:T+500}));
    for(const h of HORIZONS)is(f,h,{excluded:2,pending:1});
  },
  'time running backwards and broken values end the path'(){
    for(const hit of [f=>f.trade(T+4000,P),f=>f.advance(T+4000),f=>f.trade(NaN,P),f=>f.trade(T+6000,P+.5),f=>f.advance(NaN)]){
      const f=start(sig());
      f.trade(T+5000,P+1);hit(f);
      for(const h of HORIZONS)is(f,h,{excluded:1});
      f.signal(sig({ts:T+6000}));
      f.trade(T+15000,P+1);f.advance(T+16000);
      is(f,10,{excluded:1,wins:1,sum:1,mfe:1});
    }
    const f=start(sig({ts:NaN}),sig({price:NaN}),sig({price:P+.5}));
    is(f,10,{});
  },
  'reset clears totals, ids and time'(){
    const s=sig(),f=start(s);
    f.trade(T+9000,P+2);f.advance(T+10000);f.reset();
    for(const h of HORIZONS)assert.deepEqual(plain(f.rows(h)),KINDS.map(kind=>({kind,...ZERO})));
    f.signal(s);f.trade(T+9000,P-1);f.advance(T+10000);
    is(f,10,{losses:1,sum:-1,mae:1});
    is(start(),10,{});
  },
  'random streams match a reference that keeps every trade'(){
    let seed=7;
    const rnd=n=>(seed=(seed*48271)%2147483647)%n;
    for(let run=0;run<40;run++){
      const f=LiveForward.create(),signals=[],trades=[];
      let ts=T,price=P,order=0,closed=0;
      // Steps of 100 ms put many events on exact deadlines and on the same millisecond.
      while(ts<T+400000){
        ts+=100*(rnd(20)?rnd(5):rnd(37));
        if(rnd(4)){
          // A depth update already closed this millisecond.
          if(ts===closed)ts+=100;
          price+=rnd(7)-3;trades.push({ts,price,order:order++});f.trade(ts,price);
        }else{
          f.advance(ts);closed=ts;
          if(!rnd(6)){
            const s=sig({ts,price,kind:KINDS[rnd(7)],dir:rnd(2)?1:-1});
            signals.push({...s,order:order++});f.signal(s);
          }else if(signals.length)f.signal({...signals[rnd(signals.length)],phase:rnd(2)?'confirmed':'invalidated'});
        }
      }
      f.advance(ts);
      for(const h of HORIZONS)for(const dir of [1,-1]){
        const want=Object.fromEntries(KINDS.map(k=>[k,{kind:k,...ZERO}]));
        for(const s of signals.filter(s=>s.dir===dir)){
          const end=s.ts+h*1000,r=want[s.kind];
          if(end>ts){r.pending++;continue}
          const seen=trades.filter(t=>t.order>s.order&&t.ts<=end),final=seen.at(-1);
          if(!final||end-final.ts>=3000){r.excluded++;continue}
          const moves=[0,...seen.map(t=>(t.price-s.price)*dir)],move=moves.at(-1);
          r[move>0?'wins':move<0?'losses':'flat']++;
          r.sum+=move;r.mfe+=Math.max(...moves);r.mae-=Math.min(...moves);
        }
        assert.deepEqual(plain(f.rows(h,undefined,dir)),Object.values(want).map(r=>({...r,mae:r.mae||0})),'run '+run+' '+h+'s '+dir);
      }
    }
  },
  'open samples are capped and the excess is reported'(){
    const f=LiveForward.create();
    for(let i=0;i<600;i++)f.signal(sig());
    for(const h of HORIZONS)is(f,h,{pending:512,excluded:88});
  },
  'an id that is still being sent is never forgotten'(){
    const f=LiveForward.create(),s=sig({kind:'vacuum'});
    f.signal(s);
    for(let i=0;i<2000;i++){f.signal(sig());f.signal(s)}
    is(f,10,{pending:1},'vacuum');
  },
  'only the latest 512 ids are remembered'(){
    for(const [newer,want] of [[511,{excluded:1}],[512,{excluded:1,pending:1}]]){
      const s=sig({kind:'vacuum'}),f=start(s);
      for(let i=0;i<newer;i++)f.signal(sig());
      f.gap();f.signal(s);
      is(f,10,want,'vacuum');
    }
  },
  'memory and cost stay flat over a long session'(){
    v8.setFlagsFromString('--expose_gc');
    const gc=vm.runInNewContext('gc'),f=LiveForward.create();
    let ts=T,signals=0;
    const run=n=>{
      for(let i=0;i<n;i++){
        ts+=10;f.trade(ts,P+i%9);
        if(i%25===0)f.advance(ts);
        if(i%200===0){f.signal(sig({ts,kind:KINDS[signals%7],dir:signals%2?1:-1}));signals++}
      }
      gc();gc();return process.memoryUsage().heapUsed;
    };
    const before=run(100000),began=process.hrtime.bigint(),after=run(1000000);
    const ms=Number(process.hrtime.bigint()-began)/1e6;
    assert(after-before<1e6,'heap grew by '+(after-before)+' bytes');
    assert(ms<10000,'1 million trades took '+ms+' ms');
    for(const h of HORIZONS){
      const all=plain(f.rows(h)).reduce((n,r)=>n+r.wins+r.losses+r.flat+r.pending+r.excluded,0);
      assert.equal(all,signals);
    }
    console.log('  1 million trades in '+Math.round(ms)+' ms, heap change '+Math.round((after-before)/1024)+' KiB');
  }
};
for(const [name,run] of Object.entries(tests)){
  try{run()}catch(e){e.message=name+': '+e.message;throw e}
}
console.log('live-forward: '+Object.keys(tests).length+' tests passed');
