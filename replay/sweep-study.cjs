'use strict';
const scenarios=require('./live-scenarios.js');
// Called only after isRitFeed validation. Local arrival time is the only decision clock.
function study(store,detector=require('./sweep-engine.cjs').create()){
  const legacy=scenarios.create('cme');
  let prior,lastValid,lastChart,prices,natives,trades,latest,claimed,started,lastTrade;
  function reset(reason='gap'){
    store.gap(reason);detector.reset();legacy.reset();
    prior=latest=undefined;lastChart=started=lastTrade=0;
    trades=[];prices=[];natives=[];claimed=new Map();
  }
  reset();
  function accept(d,now){
    const a=d.mbo?.audit,chart=d.chartMs??a?.at;
    const fresh=(t,ttl)=>Number.isFinite(t)&&t<=now+250&&now-t<ttl;
    if(d.system!=='ATAS X'||d.player||!/^NQ[HMUZ]\d{1,2}$/.test(d.symbol)||!d.image||d.stopped||
       d.status!=='逐筆更新'||!a||!fresh(chart,500)||!fresh(a.at,1500)||!fresh(1000*d.seen,3000)||
       (d.orderMs??0)>now+250||(d.depthMs??0)>now+250||!d.rows?.length)return reset('offline');
    const state={symbol:d.symbol,epoch:d.epoch,gaps:d.gaps,cursor:d.cursor,now,chart,raw:a.rawSeq,native:a.nativeSeq};
    if(!prior){prior=state;started=lastValid=now;lastChart=chart;return}
    const validSeq=(list,seq,prev)=>seq>=prev&&new Set(list.filter(e=>e.id>prev).map(e=>e.id)).size===seq-prev;
    if(now<prior.now||now-lastValid>=500||chart<prior.chart||state.symbol!==prior.symbol||
       state.epoch!==prior.epoch||state.gaps!==prior.gaps||state.cursor-prior.cursor!==d.ticks.length||
       !validSeq(a.raw,state.raw,prior.raw)||!validSeq(a.native,state.native,prior.native)||
       d.ticks.some(([id,ts,,,s],i)=>id!==prior.cursor+i+1||s==='N'||!fresh(ts,1500))||
       d.ticks.length>8192)return reset();
    trades=[];
    for(const [,ts,price,qty,s] of d.ticks){
      const dir=s==='B'?1:-1;
      trades.push({price,qty,dir,ts});legacy.trade(now,price,qty,dir);lastTrade=now;
    }
    // Never use the display lane, merged hints, sweepLinks or label bits.
    for(const h of a.raw)if(h.id>prior.raw&&h.end>=started&&fresh(h.end,1500))
      legacy.hint(now,h.kind,h.side==='B'?h.hi:h.lo,h.side==='B'?1:-1);
    for(const h of a.native)if(h.id>prior.native&&h.kind==='sweep'&&fresh(h.end,1500))
      natives.push({...h,arrival:now});
    prior=state;
    if(chart===lastChart){
      detector.frame({now,bids:null,asks:null,trades});
      return;
    }
    lastValid=now;lastChart=chart;
    const i=d.rows.findIndex(r=>r[1]==='B');
    if(i<1||d.rows.slice(i).some(r=>r[1]!=='B')||d.rows[i-1][0]<=d.rows[i][0])return reset('book');
    const pairs=([p,,q])=>[p,q];
    const bids=d.rows.slice(i,i+20).map(pairs),asks=d.rows.slice(Math.max(0,i-20),i).reverse().map(pairs);
    const mid=(bids[0][0]+asks[0][0])/2;
    if(bids.length<5||asks.length<5)return reset('book');
    store.quote(now,mid);
    prices.push({now,mid});
    while(prices.length>1&&prices[1].now<=now-1000)prices.shift();
    const priceDir=prices[0].now<=now-1000?Math.sign(mid-prices[0].mid):0;
    legacy.depth(now,bids,asks,[]);
    const base={symbol:d.symbol,now,priceDir,provider:false,atas:0};
    for(const s of legacy.events())if(s.ts===now&&s.phase==='confirmed'&&s.decision&&now-lastTrade<3000){
      const prediction=s.decision.keep?s.dir:0;
      store.mark({...base,start:now,ms:0,kind:s.kind,dir:s.dir,lo:s.level,hi:s.level,
        prediction,original:s.decision.previousKeep?s.dir:0,reason:s.decision.reason});
      if(prediction)latest={now,dir:prediction};
    }

    natives=natives.filter(h=>now-h.arrival<=4000);
    for(const [id,item] of claimed)if(now-item.start>4000)claimed.delete(id);
    const events=detector.frame({now,bids,asks,trades});
    for(const e of events){
      if(e.ms===0){
        const end=e.sourceEnd;
        claimed.set(e.id,{sampleKey:require('node:crypto').randomUUID(),start:e.start,end,dir:e.dir,lo:e.lo,hi:e.hi});
      }
      const m=claimed.get(e.id);
      if(!m)continue;
      // One-to-one, online, only among native reports available by this frame.
      if(!m.hit&&d.mbo.provider===1){
        const hit=natives.filter(h=>!h.used&&h.side===(m.dir===1?'B':'A')&&h.lo<=m.hi&&h.hi>=m.lo&&
          Math.abs(h.end-m.end)<=250).sort((x,y)=>Math.abs(x.end-m.end)-Math.abs(y.end-m.end))[0];
        if(hit){hit.used=true;m.hit=hit}
      }
      const available=d.mbo.provider===1;
      if(e.prediction&&!m.first)m.first=now;
      store.mark({...base,...e,sampleKey:m.sampleKey,first:m.first,kind:'sweep',provider:available,atas:available&&m.hit?m.dir:0,
        atasAt:available?m.hit?.arrival:null,original:latest&&now-latest.now<=3000?latest.dir:0});
    }
    store.flush();
  }
  return {accept,reset,close(){store.close()}};
}
module.exports={study};
