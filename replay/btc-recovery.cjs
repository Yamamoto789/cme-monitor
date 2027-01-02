// Browser session only. The same factory is exercised by the public-feed smoke test.
function btcRecovery(create,render){
  const units=1e8;
  const engine=create({minQty:5000000,minDrain:3000000});
  const book=rows=>rows.map(([p,q])=>[p,Math.round(q*units)]);
  let last,latest,stats,prior,source;
  const horizons=[10,30,60,300];
  function gap(){
    engine.reset();last=latest=prior=source=null;
    for(const s of stats){
      s.excluded+=s.pending.length;s.pending=[];
    }
    render(latest,stats,false);
  }
  function reset(){
    stats=horizons.map(seconds=>({seconds,wins:0,follow:0,n:0,skip:0,excluded:0,pending:[]}));
    gap();
  }
  reset();
  function trade(now,ts,price,qty,dir){
    if(!last)return;
    if(now-last>=1000||now<last||now-ts>=1000||ts>now+250)return gap();
    engine.frame({now,trades:[{ts,price,qty:Math.round(qty*units),dir}]});
  }
  function depth(now,ts,bids,asks){
    if(bids.length<5||asks.length<5||now-ts>=1000||ts>now+250)return gap();
    if(last&&(now-last>=1000||now<last||ts-source>=1000||ts<source))gap();
    if(ts===source)return;
    const mid=(bids[0][0]+asks[0][0])/2;
    for(const s of stats){
      while(s.pending.length&&s.pending[0].due<=now){
        const p=s.pending.shift(),move=(now===p.due?mid:prior)-p.entry;
        s.n++;s.wins+=move*p.prediction>0;s.follow+=move*p.dir>0;
      }
    }
    last=now;source=ts;prior=mid;
    for(const e of engine.frame({now,bids:book(bids),asks:book(asks)})){
      if(e.ms!==500)continue;
      latest={...e,now,speed:e.speed===null?null:e.speed/units,qty:e.qty/units};
      for(const s of stats){
        if(!e.prediction){s.skip++;continue}
        s.pending.push({due:now+1000*s.seconds,entry:mid,dir:e.dir,prediction:e.prediction});
      }
    }
    render(latest,stats,true);
  }
  return {trade,depth,gap,reset,expire(now){if(last&&(now-last>=1000||now<last))gap()}};
}
if(typeof module!=='undefined')module.exports=btcRecovery;
