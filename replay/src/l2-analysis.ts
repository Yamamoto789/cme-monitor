// L2 order-flow analysis: one merged pass over depth events and trades, never past `now`.
// Qty is base*1e8, price is raw USDT. L2 has no order ids, so a drop in size is never called a cancel.

/** Trades at one price and the displayed size left there. */
interface L2Cluster {
  key:string;side:Side;price:number;start:number;end:number;traded:number;refill:number;qtyStart:number;qty:number;
}
interface OpenApproach {
  firstMs:number;lastMs:number;qtyBefore:number;qty:number;traded:number;seen:number;added:number;removed:number;observed:boolean;
}
interface OpenWall {
  side:Side;price:number;start:number;end:number|null;active:boolean;endReason:string|null;qty:number;peak:number;
  lastApproach:OpenApproach|null;
}
function analyzeL2(events:L2Event[],trades:(Trade|Tick)[],now:number,options:Partial<L2Options>={}):L2Result{
  const {wallQty=Infinity,bigQty=Infinity,holdMs=0,windowMs=0,reactionMs=0,near=0,limit=200}=options;
  const book=new Map<string,L2Level>(),recent=new Map<string,L2Level&{last:number}>(),open=new Map<string,OpenWall>(),clusters=new Map<string,L2Cluster>();
  const wallsByPrice:OpenWall[]=[],ended:OpenWall[]=[],absorbed:L2Absorption[]=[],bigs:(Trade|Tick)[]=[],gaps:[from:number,to:number][]=[];
  // Price-ordered so that the clusters a trade breaks through are always at the tail.
  const ladder:Record<Side,L2Cluster[]>={B:[],A:[]},rank:Record<Side,(p:number)=>number>={B:(p:number)=>p,A:(p:number)=>-p};
  let ti=0,lastMs:number|null=null as number|null,batch=newBatch();

  function newBatch(){return {fills:new Map<string,number>(),prices:new Set<number>(),lo:Infinity,hi:-Infinity,first:0,last:0}}
  function lower<T>(list:T[],value:number,of:(item:T)=>number){
    let l=0,h=list.length;
    while(l<h){const m=(l+h)>>>1;if(of(list[m])<value)l=m+1;else h=m}
    return l;
  }
  const priceOf=(w:OpenWall)=>w.price;

  function finish(c:L2Cluster,interrupted?:boolean){
    clusters.delete(c.key);
    if(c.qtyStart<=0||c.qty<=0||c.traded<bigQty||c.refill<=0)return;
    const due=c.end+reactionMs;
    absorbed.push({side:c.side,price:c.price,start:c.start,end:c.end,traded:c.traded,refill:c.refill,
      qtyStart:c.qtyStart,qty:c.qty,status:interrupted&&lastMs!<due?'interrupted':now<due?'pending':'held'});
  }
  function drop(c:L2Cluster){
    const list=ladder[c.side],of=(x:L2Cluster)=>rank[c.side](x.price);
    list.splice(lower(list,of(c),of),1);
  }

  // Trade-only effects. A price through a level inside its response window voids the candidate.
  function takeTrade(t:Trade|Tick){
    const price=t.exact??t.price;
    if(t.qty>=bigQty){bigs.push(t);if(bigs.length>limit)bigs.shift()}
    if(lastMs===null)return;
    for(const side of ['B','A'] as const){
      const list=ladder[side],r=rank[side];
      while(list.length&&r(list[list.length-1].price)>r(price)){
        const c=list.pop()!;
        if(t.ms<=c.end+reactionMs)clusters.delete(c.key);else finish(c);
      }
    }
    if(t.side!=='B'&&t.side!=='A')return;
    const side=t.side==='B'?'A':'B',key=side+price;
    let c:L2Cluster|null|undefined=clusters.get(key);
    if(c&&(t.ms-c.start>windowMs||t.ms>c.end+reactionMs)){drop(c);finish(c);c=null}
    if(!c){
      const qty=book.get(key)?.qty||0;
      c={key,side,price,start:t.ms,end:t.ms,traded:0,refill:0,qtyStart:qty,qty};
      clusters.set(key,c);
      const of=(x:L2Cluster)=>rank[side](x.price);
      ladder[side].splice(lower(ladder[side],of(c),of),0,c);
    }
    c.end=t.ms;c.traded+=t.qty;
    batch.prices.add(price);
    batch.fills.set(key,(batch.fills.get(key)||0)+t.qty);
    if(!batch.first)batch.first=t.ms;
    batch.last=t.ms;batch.lo=Math.min(batch.lo,price);batch.hi=Math.max(batch.hi,price);
  }

  // Opens or extends the approach record of walls near this batch of trades (before the book updates).
  function approach(){
    if(!batch.prices.size||!wallsByPrice.length)return;
    const prices=[...batch.prices].sort((a,b)=>a-b);
    let j=0;
    for(let i=lower(wallsByPrice,batch.lo-near-1e-9,priceOf);i<wallsByPrice.length;i++){
      const w=wallsByPrice[i];
      if(w.price>batch.hi+near+1e-9)break;
      while(j<prices.length&&prices[j]<w.price-near-1e-9)j++;
      if(j===prices.length||prices[j]>w.price+near+1e-9)continue;
      let a=w.lastApproach;
      if(!a||batch.first>a.lastMs+reactionMs)
        a=w.lastApproach={firstMs:batch.first,lastMs:batch.last,qtyBefore:w.qty,qty:w.qty,
          traded:0,seen:0,added:0,removed:0,observed:false};
      a.lastMs=batch.last;
      a.traded+=batch.fills.get(w.side+w.price)||0;
    }
  }

  function closeWall(key:string,w:OpenWall,end:number,reason:string){
    open.delete(key);
    wallsByPrice.splice(wallsByPrice.indexOf(w,lower(wallsByPrice,w.price,priceOf)),1);
    if(end-w.start<holdMs)return;
    w.end=end;w.active=false;w.endReason=reason;
    ended.push(w);
    if(ended.length>limit)ended.shift();
  }

  function observe(key:string,qty:number,ms:number){
    const c=clusters.get(key);
    if(c&&ms<=c.end+reactionMs){c.qty=qty;c.refill=Math.max(0,qty+c.traded-c.qtyStart)}
  }

  function apply(event:L2Event,snapshot:boolean){
    const ms=event.ms;
    for(const [side,price,qty,since] of event.changes){
      const key=side+price,level=book.get(key),before=level?.qty||0;
      if(!snapshot&&ms>now-windowMs&&qty!==before){
        let r=recent.get(key);
        if(!r)recent.set(key,r={side,price,added:0,removed:0} as L2Level&{last:number}); // qty, last and since follow.
        r.qty=qty;r.last=ms;r.since=level?.since??ms;
        if(qty>before)r.added+=qty-before;else r.removed+=before-qty;
      }
      if(!qty)book.delete(key);
      else if(level)level.qty=qty;
      else book.set(key,{side,price,since:since??ms,qty,added:0,removed:0});

      let w=open.get(key);
      if(w){
        const a=w.lastApproach;
        if(a&&ms<=a.lastMs+reactionMs){
          if(qty>before)a.added+=qty-before;else a.removed+=before-qty;
          a.qty=qty;
        }
        w.qty=qty;
        if(qty>w.peak)w.peak=qty;
        if(!qty||qty<wallQty)closeWall(key,w,ms,qty?'below':'removed');
      }else if(qty&&qty>=wallQty){
        w={side,price,start:ms,end:null,active:true,endReason:null,qty,peak:qty,lastApproach:null};
        open.set(key,w);
        wallsByPrice.splice(lower(wallsByPrice,price,priceOf),0,w);
      }
      observe(key,qty,ms);
    }
    // Levels that traded count as observed even when their displayed size did not change.
    for(const key of batch.fills.keys())observe(key,book.get(key)?.qty||0,ms);
    // The first book update after a near trade confirms the approach was observed.
    if(batch.last){
      for(let i=lower(wallsByPrice,batch.lo-near-1e-9,priceOf);i<wallsByPrice.length;i++){
        const w=wallsByPrice[i],a=w.lastApproach;
        if(w.price>batch.hi+near+1e-9)break;
        if(a&&a.lastMs===batch.last){a.observed=true;a.seen=a.traded}
      }
      // Walls that just ended left the index, but their record is still unmarked.
      for(let i=ended.length-1;i>=0&&ended[i].end===ms;i--){
        const a=ended[i].lastApproach;
        if(a&&a.lastMs===batch.last){a.observed=true;a.seen=a.traded}
      }
    }
    batch=newBatch();
  }

  function takeTrades(until:number){
    while(ti<trades.length&&trades[ti].ms<=until)takeTrade(trades[ti++]);
  }

  for(const event of events){
    if(event.ms>now)break;
    const snapshot=lastMs===null||!!event.reset;
    if(snapshot){
      if(lastMs!==null){
        gaps.push([lastMs,event.ms]);
        for(const [key,w] of open)closeWall(key,w,lastMs,'reset');
        for(const c of [...clusters.values()])finish(c,true);
        ladder.B.length=ladder.A.length=0;
        book.clear();recent.clear();
        // Trades inside the gap have no book to compare against.
        lastMs=null;
      }
      takeTrades(event.ms);
      batch=newBatch();
    }else{
      takeTrades(event.ms);
      approach();
    }
    apply(event,snapshot);
    lastMs=event.ms;
  }
  takeTrades(now);
  approach();
  for(const c of [...clusters.values()])finish(c);

  for(const [key,r] of recent){
    const level=book.get(key);
    if(level){level.added=r.added;level.removed=r.removed}
  }

  const active=[...open.values()].filter(w=>now-w.start>=holdMs)
    .sort((a,b)=>b.qty-a.qty).slice(0,limit);
  const walls=ended.concat(active).map((w):L2Wall=>{
    const a=w.lastApproach;
    let lastApproach:WallApproach|null=null;
    if(a){
      const refill=a.observed&&a.seen?Math.max(0,a.qty+a.seen-a.qtyBefore):0;
      const outcome=!a.observed?'unobserved':!a.qty?'gone':a.qty<a.qtyBefore?'weakened':
        a.seen?'refilled':a.qty>a.qtyBefore?'strengthened':'unchanged';
      lastApproach={firstMs:a.firstMs,lastMs:a.lastMs,qtyBefore:a.qtyBefore,qty:a.qty,traded:a.traded,
        added:a.added,removed:a.removed,refill,outcome,pending:now<a.lastMs+reactionMs};
    }
    return {side:w.side,price:w.price,start:w.start,end:w.end,active:w.active,endReason:w.endReason,
      duration:(w.active?now:w.end!)-w.start,qty:w.qty,peak:w.peak,lastApproach};
  }).sort((a,b)=>a.start-b.start);

  const reactions=bigs.map((t):L2Reaction=>{
    const price=t.exact??t.price,due=t.ms+reactionMs;
    const interrupted=gaps.some(([from,to])=>to>t.ms&&from<due);
    const status=interrupted?'interrupted':now<due?'pending':'done';
    let endPrice:number|null=null,change:number|null=null,follow:number|null=null;
    if(status==='done'){
      // Last trade at or before the deadline; t itself guarantees one exists.
      let l=0,h=ti;
      while(l<h){const m=(l+h)>>>1;if(trades[m].ms<=due)l=m+1;else h=m}
      endPrice=trades[l-1].exact??trades[l-1].price;
      change=endPrice-price;
      follow=t.side==='B'?change:-change;
    }
    return {ms:t.ms,id:t.id,side:t.side,price,qty:t.qty,due,status,endPrice,change,follow};
  });

  const absorptions=absorbed.sort((a,b)=>a.end-b.end).slice(-limit);
  return {walls,absorptions,reactions,levels:book,changes:[...recent.values()]};
}
if(typeof module!=='undefined')module.exports=analyzeL2;
