// Seven cause-and-effect scenarios inferred from trades plus a 20-level book. Pure, no DOM, no clock of its own.
// Prices are integer ticks, qty is contracts or BTC, ts is UNIX ms. dir is where the scenario points, so a failed
// break above resistance is -1. trade() is O(1). Every judgement runs in depth() on data already received.

type LiveKind='breakout'|'falseBreak'|'defense'|'continuation'|'reversal'|'vacuum'|'stopReversal';
/** previousKeep is the common gate alone on the same data. It equals keep wherever no scenario gate applies. */
interface LiveDecision {keep:boolean;previousKeep:boolean;reason:string;facts:string[]}
type LiveVeto='data'|'spread'|'flow'|'move'|'book'|'wall'|'trend'|'profile'|'retreat';
interface LiveSignal {
  decision?:LiveDecision;
  kind:LiveKind;dir:1|-1;phase:'forming'|'confirmed'|'invalidated';ts:number;price:number;level:number;evidence:string[];id:string;
}
interface LiveLevel {price:number;name:string}
interface LiveBucket {t:number;hi:number;lo:number;close:number;buy:number;sell:number;cvd:number}
/** One depth snapshot. bidNet and askNet are size added (+) or pulled (-) after removing traded size. */
interface LiveBook {
  ts:number;mid:number;last:number;bid:Map<number,number>;ask:Map<number,number>;bidEnd:number;askEnd:number;
  bidNet:number;askNet:number;buys:Map<number,number>;sells:Map<number,number>;
}
interface LiveHint {ts:number;kind:'iceberg'|'sweep'|'stop';price:number;dir:1|-1}
interface LiveBurst {start:number;ts:number;from:number;to:number;levels:number;qty:number}
/** A signal still being watched. Reaching stop cancels it. */
interface LiveTrack {
  sig:LiveSignal;opened:number;stop:number;stopWhy:string;until:number;cvd:number;volume:number;
}
/** One push into one level. dir is the push, so a test of support is -1. ext is ticks beyond the level. */
interface LiveEpisode {
  dir:1|-1;level:number;name:string;start:number;rate:number;book:LiveBook;
  vol:Map<number,number>;settled:Map<number,number>;refill:Map<number,number>;
  push:number;opp:number;ext:number;extTs:number;cross:number;outside:number;reclaim:number;
  afterPush:number;afterOpp:number;backPush:number;backOpp:number;proof:string[]|null;track:LiveTrack|null;
}
interface LiveThin {ref:LiveBook;since:number;track:LiveTrack|null}
interface LiveDrain {levels:number;hits:number;before:number;after:number;traded:number}

// Longer windows are independent of chart zoom and never seeded with historical bars.
// Keep at most 15 minutes of one-second summaries and 5 minutes of grouped volume.
interface LiveSecond {
  t:number;open:number;close:number;qty:number;delta:number;prices:Map<number,number>|null;
}
function liveBackground(grid:number){
  const seconds:LiveSecond[]=[];
  function add(ts:number,p:number,q:number,d:number){
    const t=Math.floor(ts/1000);
    let b=seconds.at(-1);
    if(!b||b.t!==t){
      while(seconds.length&&seconds[0].t<t-903)seconds.shift();
      for(let i=seconds.length-1;i>=0&&seconds[i].t>=t-306;i--)
        if(seconds[i].t<t-303)seconds[i].prices=null;
      b={t,open:p,close:p,qty:0,delta:0,prices:new Map()};
      seconds.push(b);
    }
    b.close=p;b.qty+=q;b.delta+=q*d;
    const key=Math.floor(p/grid)*grid;
    if(b.prices){
      if(b.prices.size>=256&&!b.prices.has(key))b.prices=null; // never use a truncated profile
      else b.prices.set(key,(b.prices.get(key)??0)+q);
    }
  }
  // Freeze the reference before the latest impulse. Price and CVD must agree
  // on a directional regime. Nested windows cannot earn multiple votes.
  function read(ts:number){
    const end=Math.floor(ts/1000)-3;
    const bars=seconds.filter(b=>b.t<end);
    const trends:{span:number;dir:number;delta:number}[]=[];
    for(const span of [60,300,900]){
      if(!bars.length||bars[0].t>end-span)continue;
      const a=bars.filter(b=>b.t>=end-span);
      if(a.length<span/3)continue;
      let path=0,prev=a[0].open,delta=0,qty=0;
      for(const b of a){
        path+=Math.abs(b.close-prev);prev=b.close;delta+=b.delta;qty+=b.qty;
      }
      const move=prev-a[0].open;
      const dir=Math.abs(move)>=Math.max(6,.25*path)&&Math.sign(move)*delta>=.1*qty?Math.sign(move):0;
      trends.push({span,dir,delta:delta/qty});
    }
    const levels:LiveLevel[]=[];
    const rows=bars.filter(b=>b.t>=end-300);
    if(trends.length&&rows.length&&rows.every(b=>b.prices)){
      const bins=new Map<number,number>();
      let total=0;
      for(const b of rows)for(const [p,q] of b.prices!){total+=q;bins.set(p,(bins.get(p)??0)+q)}
      const keys=[...bins.keys()].sort((a,b)=>a-b);
      const peak=keys.reduce((a,b)=>bins.get(a)!>=bins.get(b)!?a:b);
      let lo=keys.indexOf(peak),hi=lo,covered=bins.get(peak)!;
      while(covered<.7*total&&(lo||hi<keys.length-1)){
        const up=bins.get(keys[hi+1])??-1,down=bins.get(keys[lo-1])??-1;
        covered+=up>down?bins.get(keys[++hi])!:bins.get(keys[--lo])!;
      }
      levels.push({name:'POC',price:peak},{name:'VAH',price:keys[hi]+grid-1},{name:'VAL',price:keys[lo]});
    }
    return {trends,levels};
  }
  return {add,read,reset(){seconds.length=0}};
}

const LiveScenarios={
  create(market:'cme'|'btc'='cme'){
    // The absolute floors are separately scaled for fractional BTC quantities.
    // Ratios and the adaptive baseline always use the feed's original quantity.
    const btc=market==='btc',unit=btc ? .01 : 1;
    const background=liveBackground(btc?10:1);
    const px=(p:number)=>btc?(p/10).toFixed(1):(p/4).toFixed(2);
    const BUCKET=250,KEEP=60000,BOOK_KEEP=8500,GAP=2500,WARMUP=8000,LIMIT=64;
    const PIERCE=2,MIN_QTY=20*unit,SHARE=.6,WAVE=10000,WATCH=20000;
    // A higher rank explains the same move more specifically and replaces a forming lower one.
    const RANK:Record<LiveKind,number>={stopReversal:5,falseBreak:4,breakout:3,defense:3,reversal:2,vacuum:1,continuation:1};
    const NAME:Record<LiveKind,string>={breakout:'有效突破',falseBreak:'假突破',defense:'守住關鍵位',continuation:'趨勢延續',
      reversal:'潛在反轉',vacuum:'流動性真空',stopReversal:'掃流動性後反轉'};
    const COOLDOWN:Record<LiveKind,number>={breakout:15000,falseBreak:15000,defense:15000,continuation:30000,
      reversal:20000,vacuum:8000,stopReversal:15000};
    const BOTH=[1,-1] as const;

    let buckets:LiveBucket[]=[],books:LiveBook[]=[],hints:LiveHint[]=[],active:LiveTrack[]=[];
    let buys=new Map<number,number>(),sells=new Map<number,number>();
    let burst:Record<1|-1,LiveBurst|null>={1:null,'-1':null},sweeps:Record<1|-1,LiveBurst|null>={1:null,'-1':null};
    let episodes:Record<1|-1,LiveEpisode|null>={1:null,'-1':null},watch:Record<1|-1,LiveLevel|null>={1:null,'-1':null};
    let thin:Record<1|-1,LiveThin|null>={1:null,'-1':null},thinSeen:Record<1|-1,number>={1:0,'-1':0};
    let clock=0,since=0,depthTs=0,last=0,hi=-Infinity,lo=Infinity,cvd=0,volume=0,rate=0,ready=false;
    const records=new Map<string,LiveSignal>(),ended=new Map<string,{ts:number;level:number}>();

    const share=(a:number,b:number)=>a+b>0?a/(a+b):0;
    const pct=(v:number)=>Math.round(100*v)+'%';
    const sec=(ms:number)=>ms<100?'少於 0.1 秒':(ms/1000).toFixed(1)+' 秒';
    const num=(v:number)=>btc?Number(v.toFixed(4))+' BTC':Math.round(v)+' 口';
    const push=(d:1|-1)=>d>0?'主動買':'主動賣';
    const bump=(m:Map<number,number>,p:number,q:number)=>{m.set(p,(m.get(p)??0)+q)};

    function clear(ts:number){
      background.reset();
      buckets=[];books=[];hints=[];active=[];buys=new Map();sells=new Map();
      burst={1:null,'-1':null};sweeps={1:null,'-1':null};episodes={1:null,'-1':null};watch={1:null,'-1':null};
      thin={1:null,'-1':null};thinSeen={1:0,'-1':0};
      since=ts;depthTs=0;last=0;hi=-Infinity;lo=Infinity;cvd=0;volume=0;rate=0;ready=false;
    }
    function reset(){clear(0);clock=0;records.clear();ended.clear()}
    // Late data is dropped. A jump back means a replay seek, where later records would be future data.
    function advance(ts:number){
      if(!Number.isFinite(ts))return false;
      if(ts<clock){
        if(clock-ts<=GAP)return false;
        reset();
      }
      if(depthTs&&ts-depthTs>GAP){
        for(const t of active)if(t.sig.phase==='forming')finish(t,ts,'深度中斷 '+sec(ts-depthTs)+'，條件重置');
        clear(ts);
      }
      clock=ts;
      if(!since)since=ts;
      return true;
    }

    function save(t:LiveTrack,phase:LiveSignal['phase'],ts:number,evidence:string[]){
      t.sig={...t.sig,phase,ts,price:last||t.sig.price,evidence};
      records.set(t.sig.id,t.sig);
      if(records.size>LIMIT)records.delete(records.keys().next().value!);
    }
    function finish(t:LiveTrack,ts:number,why:string){
      save(t,'invalidated',ts,[...t.sig.evidence,'失效：'+why]);
      ended.set(t.sig.kind+t.sig.dir,{ts,level:t.sig.level});
      active=active.filter(a=>a!==t);
    }
    function confirm(t:LiveTrack,ts:number,more:string[],pulled?:LiveThin){
      // Keep the old detector running even when the new decision is to abstain.
      // Otherwise a veto would change the next candidate and bias the comparison.
      t.sig.decision=decide(t,pulled);
      save(t,'confirmed',ts,[...t.sig.evidence,...more]);
      ended.set(t.sig.kind+t.sig.dir,{ts,level:t.sig.level});
      t.until=ts+(t.sig.kind==='vacuum'?5000:WATCH);
    }
    // Returns null while the same wave already has an equal or better explanation.
    function open(kind:LiveKind,dir:1|-1,ts:number,level:number,stop:number,stopWhy:string,life:number,evidence:string[]){
      const old=ended.get(kind+dir),levelled=RANK[kind]>=3;
      if(old&&ts-old.ts<COOLDOWN[kind]&&(!levelled||Math.abs(old.level-level)<=4))return null;
      const replaced:LiveTrack[]=[];
      for(const a of active){
        const s=a.sig,same=s.dir===dir;
        // A breakout needs consumed size and a vacuum needs pulled size, so both may describe one move.
        if(same&&(kind==='vacuum'?s.kind:s.kind==='vacuum'?kind:'')==='breakout')continue;
        if(s.phase==='forming'){
          if(RANK[kind]<=RANK[s.kind])return null;
          replaced.push(a);
        }else if(same?ts-a.opened<=WAVE&&!(levelled&&s.kind==='vacuum'):s.kind==='breakout'&&s.level===level)return null;
      }
      for(const a of replaced)finish(a,ts,'同波證據改判為'+NAME[kind]);
      const t:LiveTrack={opened:ts,stop,stopWhy,until:ts+life,cvd,volume,
        sig:{kind,dir,phase:'forming',ts,price:last,level,evidence,id:kind+':'+(dir>0?'up':'down')+':'+level+':'+ts}};
      active.push(t);save(t,'forming',ts,evidence);
      return t;
    }
    function settle(ts:number){
      for(const t of active.slice()){
        const s=t.sig,worst=s.dir>0?lo:hi;
        if(Number.isFinite(worst)&&(worst-t.stop)*s.dir<=0)finish(t,ts,t.stopWhy);
        else if(ts>t.until){
          if(s.phase==='forming')finish(t,ts,'逾時未確認');
          else active=active.filter(a=>a!==t);
        }
      }
    }

    /** Size resting against a push in direction d. Undefined when the price lies outside the visible book. */
    function resting(b:LiveBook,d:1|-1,p:number){
      const end=d>0?b.askEnd:b.bidEnd;
      return (p-end)*d>0?undefined:(d>0?b.ask:b.bid).get(p)??0;
    }
    // Signed on purpose: a print that reaches us one snapshot before or after its book change cancels out.
    function netChange(a:LiveBook,b:LiveBook,d:1|-1){
      const prints=d>0?b.buys:b.sells,prices=new Set([...(d>0?a.ask:a.bid).keys(),...(d>0?b.ask:b.bid).keys(),...prints.keys()]);
      let net=0;
      for(const p of prices){
        const x=resting(a,d,p),y=resting(b,d,p);
        if(x!==undefined&&y!==undefined)net+=y-x+(prints.get(p)??0);
      }
      return net;
    }
    function flow(from:number,to=Infinity){
      let buy=0,sell=0;
      for(let i=buckets.length-1;i>=0&&buckets[i].t>=from;i--)if(buckets[i].t<to){buy+=buckets[i].buy;sell+=buckets[i].sell}
      return {buy,sell};
    }
    function closeAt(t:number){
      for(let i=buckets.length-1;i>=0;i--)if(buckets[i].t+BUCKET<=t)return buckets[i].close;
      return null;
    }
    const hinted=(kind:LiveHint['kind'],dir:1|-1,from:number,a:number,b:number)=>
      hints.some(h=>h.kind===kind&&h.dir===dir&&h.ts>=from&&h.price>=Math.min(a,b)-3&&h.price<=Math.max(a,b)+3);

    /** Levels come from the caller. Without one nearby, the extreme that stood for 3 to 60 seconds is used. */
    function findLevel(d:1|-1,ts:number,levels:LiveLevel[]):LiveLevel|null{
      let sum=0,n=0;
      for(let i=buckets.length-1;i>=0&&buckets[i].t>=ts-10000;i--){sum+=buckets[i].close;n++}
      if(!n)return null;
      const mean=sum/n;
      let best:LiveLevel|null=null;
      for(const l of levels){
        if((l.price-last)*d<0||(l.price-last)*d>40||(l.price-mean)*d<1)continue;
        if(!best||(l.price-best.price)*d<0)best=l;
      }
      if(best&&(best.price-last)*d<=8)return best;
      let top=-Infinity,bottom=Infinity,recent=-Infinity;
      for(const b of buckets){
        const far=(d>0?b.hi:b.lo)*d,near=(d>0?b.lo:b.hi)*d;
        if(b.t+BUCKET<=ts-3000)top=Math.max(top,far);else recent=Math.max(recent,far);
        bottom=Math.min(bottom,near);
      }
      const price=top*d;
      if(!Number.isFinite(top)||recent>top||top-bottom<6||(price-mean)*d<1||(price-last)*d<0)return best;
      return {price,name:d>0?'近 60 秒高點':'近 60 秒低點'};
    }

    function touch(d:1|-1,ts:number,price:number,qty:number,dir:1|-1){
      let e=episodes[d];
      if(!e){
        const w=watch[d],book=books.at(-1);
        if(!ready||!w||!book||(price-w.price)*d<-1)return;
        e=episodes[d]={dir:d,level:w.price,name:w.name,start:ts,rate,book,vol:new Map(),settled:new Map(),refill:new Map(),
          push:0,opp:0,ext:-Infinity,extTs:ts,cross:0,outside:0,reclaim:0,afterPush:0,afterOpp:0,backPush:0,backOpp:0,proof:null,track:null};
      }
      const at=(price-e.level)*d,with_=dir===d;
      if(at>e.ext){e.ext=at;e.extTs=ts}
      // Keep the first cross for the wave deadline, but require uninterrupted time outside.
      if(at>=1){
        if(!e.cross)e.cross=ts;
        if(!e.outside){e.outside=ts;e.afterPush=e.afterOpp=0}
        e.reclaim=0;
      }else if(e.cross&&!e.reclaim){e.reclaim=ts;e.outside=0}
      if(at>=-1){
        if(with_){e.push+=qty;bump(e.vol,price,qty)}else e.opp+=qty;
      }
      if(e.outside){if(with_)e.afterPush+=qty;else e.afterOpp+=qty}
      // Flow since the last push at the level, which is the response that has to carry the rejection.
      if(with_&&at>=(e.cross?1:-1))e.backPush=e.backOpp=0;
      else if(with_)e.backPush+=qty;
      else e.backOpp+=qty;
    }

    function judge(e:LiveEpisode,ts:number,cur:LiveBook){
      const d=e.dir,away=-d as 1|-1,now=(last-e.level)*d,need=Math.max(MIN_QTY,3*e.rate),reply=Math.max(5*unit,e.rate/2);
      const edge=e.level+d*e.ext;
      let traded=0,held=0,refill=0;
      for(const [p,v] of e.vol){
        traded+=v;
        const before=resting(e.book,d,p);
        if(before===undefined)continue;
        // Only prints older than the previous snapshot count, so a late book update cannot look like a refill.
        const done=e.settled.get(p)??0,left=resting(cur,d,p);
        let add=done-before;
        // Visible size counts only while the extreme is still being hit. Orders reposted after a retreat do not.
        if(left!==undefined&&v>done&&(p-edge)*d>=-1)add=Math.max(add,left-before+done);
        const best=Math.max(e.refill.get(p)??0,Math.min(done,Math.max(0,add)));
        e.refill.set(p,best);
        // Judged price by price, so levels swept on the way do not dilute the price that absorbed.
        if(best>=.4*v){held+=v;refill+=best}
      }
      e.settled=new Map(e.vol);
      const ice=hinted('iceberg',away,e.start-1000,e.level,edge);
      if(!e.proof&&(ice?traded:held)>=need&&share(e.push,e.opp)>=.55)
        e.proof=[push(d)+' '+num(ice?traded:held)+'在'+e.name+' '+px(e.level)+' 附近遭承接（門檻 '+num(need)+'）',
          ice?'冰山偵測顯示被動'+(away>0?'買':'賣')+'方承接':'成交後補回 '+num(refill)+'，佔 '+pct(refill/held)];
      if(e.track?.sig.phase==='invalidated'){
        if(RANK[e.track.sig.kind]>=4){episodes[d]=null;return}
        e.track=null;
      }

      if(e.ext<PIERCE){
        const rejected=e.proof&&now<=-3&&e.backOpp>=reply&&share(e.backOpp,e.backPush)>=SHARE;
        if(!e.track&&e.proof&&ts-e.start>=500&&(now>=-2||rejected))
          e.track=open('defense',away,ts,e.level,e.level+d*PIERCE,'價格越過關鍵位 '+PIERCE+' 跳',15000,
            [...e.proof,'最多越過 '+Math.max(0,e.ext)+' 跳，關鍵位未失守']);
        if(e.track&&rejected){
          confirm(e.track,ts,['離開關鍵位 '+-now+' 跳','反向'+push(away)+' '+num(e.backOpp)+'，佔 '+pct(share(e.backOpp,e.backPush))]);
          episodes[d]=null;return;
        }
      }else{
        if(now>=PIERCE&&!e.track){
          let shown=0,eaten=0;
          for(let k=0;k<Math.min(e.ext,30);k++){
            const p=e.level+d*k,q=resting(e.book,d,p);
            if(q!==undefined){shown+=q;eaten+=e.vol.get(p)??0}
          }
          const s=sweeps[d],swept=s&&s.ts>=e.start&&(s.to-e.level)*d>=PIERCE,told=hinted('sweep',d,e.start-1000,e.level,edge);
          if(traded>=need&&share(e.push,e.opp)>=SHARE&&(told||shown>0&&eaten>=.5*shown))
            e.track=open('breakout',d,ts,e.level,e.level-d,'價格收回關鍵位內側',Math.max(1000,e.cross+WAVE-ts),
              [push(d)+' '+num(traded)+'穿越'+e.name+' '+px(e.level)+'（門檻 '+num(need)+'）',
                told?'掃單偵測同向':swept?sec(s.ts-s.start)+'內連掃 '+s.levels+' 檔':'沿途掛單 '+num(shown)+'，成交消耗 '+num(eaten),
                '關鍵位附近'+push(d)+'佔 '+pct(share(e.push,e.opp))+'，已越過 '+now+' 跳']);
        }
        const t=e.track;
        if(t?.sig.kind==='breakout'&&t.sig.phase==='forming'&&e.outside&&ts-e.outside>=3000&&now>=3){
          const f=flow(ts-1500),recent=(f.buy-f.sell)*d,total=share(e.afterPush,e.afterOpp);
          if(total>=SHARE&&recent>=reply)
            confirm(t,ts,['站穩 '+sec(ts-e.outside)+'，推進 '+now+' 跳','突破後'+push(d)+'佔 '+pct(total)+'，近 1.5 秒 Delta 仍同向 '+num(recent)]);
        }
        if(now<=0&&e.reclaim&&e.proof&&(!t||t.sig.kind==='breakout')&&ts-e.cross<=WAVE){
          const s=sweeps[d],told=hinted('stop',d,e.start-1000,e.level,edge);
          const run=s&&s.ts>=e.start&&(s.from-e.level)*d<=1&&(s.to-e.level)*d>=PIERCE&&s.qty>=Math.max(MIN_QTY,2*e.rate)&&e.reclaim-e.extTs<=5000;
          const next=open(told||run?'stopReversal':'falseBreak',away,ts,e.level,e.level+d*(e.ext+1),'價格再創穿越極值',8000,
            [...(told?['同方向出現停損連鎖訊號']:run?['疑似停損連鎖，'+sec(s.ts-s.start)+'內連掃 '+s.levels+' 檔共 '+num(s.qty)]:[]),
              '刺穿'+e.name+' '+px(e.level)+' 最多 '+e.ext+' 跳',...e.proof,'穿越後 '+sec(e.reclaim-e.cross)+'收回']);
          if(next)e.track=next;
        }
        const r=e.track;
        if(r&&RANK[r.sig.kind]>=4&&now<=-PIERCE&&ts-e.reclaim>=1000&&e.backOpp>=reply&&share(e.backOpp,e.backPush)>=SHARE){
          confirm(r,ts,['收回內側 '+-now+' 跳並維持 '+sec(ts-e.reclaim),'反向'+push(away)+' '+num(e.backOpp)+'，佔 '+pct(share(e.backOpp,e.backPush))]);
          episodes[d]=null;return;
        }
      }
      if(e.track?.sig.phase==='forming')return;
      if(now<=-10||ts-(e.cross||e.start)>(e.cross?WAVE:WATCH))episodes[d]=null;
    }

    function drain(ref:LiveBook,cur:LiveBook,d:1|-1):LiveDrain{
      const m:LiveDrain={levels:0,hits:0,before:0,after:0,traded:0},later=books.slice(books.indexOf(ref)+1);
      let n=0;
      for(const [p,q] of d>0?ref.ask:ref.bid){
        if(n++>=10)break;
        const left=resting(cur,d,p);
        if(left===undefined)continue;
        let done=0;
        for(const b of later)done+=(d>0?b.buys:b.sells).get(p)??0;
        m.levels++;m.before+=q;m.after+=left;m.traded+=done;
        if(q-left-done>=.4*q)m.hits++;
      }
      return m;
    }
    function vacuum(d:1|-1,ts:number,cur:LiveBook){
      const empty=(m:LiveDrain)=>m.levels>=5&&m.hits>=4&&m.before>=MIN_QTY&&m.before-m.after>=.5*m.before&&m.traded<=.35*(m.before-m.after);
      let c=thin[d];
      if(!c){
        const ref=books.find(b=>ts-b.ts<=1200)!;
        if(ref===cur||!empty(drain(ref,cur,d))){thinSeen[d]=0;return}
        // The second snapshot gives delayed prints a chance to explain the drop.
        if(++thinSeen[d]<2)return;
        c=thin[d]={ref,since:ts,track:null};
      }
      const t=c.track,m=drain(c.ref,cur,d),move=(cur.mid-c.ref.mid)*d,printed=(last-c.ref.last)*d;
      const over=t&&t.sig.phase!=='forming'?'':!empty(m)?'深度已回補或改由成交解釋':ts-c.since>3000?'3 秒內價格未加速':null;
      if(over!==null){
        if(over&&t)finish(t,ts,over);
        thin[d]=null;thinSeen[d]=0;return;
      }
      const level=(d>0?c.ref.ask:c.ref.bid).keys().next().value!;
      if(!t){
        if(move>=1)c.track=open('vacuum',d,ts,level,level-d*3,'價格退回深度驟降前的區間',4000,
          [(d>0?'賣':'買')+'方 '+m.hits+' 檔深度同步驟降，'+num(m.before)+' → '+num(m.after),
            '同價成交僅 '+num(m.traded)+'，解釋 '+pct(m.traded/(m.before-m.after))+'的減量','中價同向移動 '+move+' 跳']);
        return;
      }
      const old=books.find(b=>b.ts>=c.ref.ts-3000)!,span=(c.ref.ts-old.ts)/1000;
      const before=span>0?Math.abs(c.ref.mid-old.mid)/span:0,speed=move/Math.max(.25,(ts-c.ref.ts)/1000);
      if(move>=3&&printed>=2&&speed>=Math.max(1.5,2*before))
        confirm(t,ts,['中價加速至每秒 '+speed.toFixed(1)+' 跳，先前 '+before.toFixed(1),'成交價同向移動 '+printed+' 跳，原價位掛量仍低'],c);
    }

    /** Fading push in direction d, with price making a new extreme that cumulative Delta does not confirm. */
    function reversal(d:1|-1,ts:number){
      const away=-d as 1|-1,live=active.find(a=>a.sig.kind==='reversal'&&a.sig.dir===away);
      if(live&&live.sig.phase!=='forming'||ts-since<12000)return;
      const from=ts-30000,far=(b:LiveBucket)=>(d>0?b.hi:b.lo)*d;
      let top:LiveBucket|null=null,prior:LiveBucket|null=null,base=Infinity;
      for(const b of buckets)if(b.t>=from&&(!top||far(b)>=far(top)))top=b;
      if(!top||ts-top.t<500||ts-top.t>8000)return;
      for(const b of buckets){
        if(b.t<from||b.t>=top.t)continue;
        base=Math.min(base,(d>0?b.lo:b.hi)*d);
        if(b.t<=top.t-3000&&(!prior||far(b)>=far(prior)))prior=b;
      }
      if(!prior||far(top)-far(prior)<1||far(top)-base<6)return;
      const side=(f:{buy:number;sell:number},x:1|-1)=>x>0?f.buy:f.sell;
      const first=side(flow(prior.t-3000,prior.t+BUCKET),d),second=side(flow(top.t-3000,top.t+BUCKET),d);
      const gap=(prior.cvd-top.cvd)*d,after=flow(top.t+BUCKET),opp=side(after,away),with_=side(after,d);
      const back=far(top)-last*d,need=Math.max(10*unit,rate);
      if(first<Math.max(MIN_QTY,rate)||second>.6*first||gap<Math.max(5*unit,.1*first))return;
      if(opp<need||share(opp,with_)<SHARE)return;
      const edge=far(top)*d;
      const t=live??(back>=2?open('reversal',away,ts,edge,edge+d,'價格再創極值',8000,
        ['創新'+(d>0?'高 ':'低 ')+px(edge)+'，越過前'+(d>0?'高 ':'低 ')+px(far(prior)*d),
          push(d)+'由 '+num(first)+' 降至 '+num(second)+'，動能衰竭','累計 Delta 較前一極值落後 '+num(gap)+'，形成背離']):null);
      if(t&&back>=4&&ts-top.t>=1500&&last*d<far(prior))
        confirm(t,ts,['自極值反向 '+back+' 跳，並收回前一極值內側','反向'+push(away)+' '+num(opp)+'，佔 '+pct(share(opp,with_))]);
    }

    function continuation(d:1|-1,ts:number){
      const t=active.find(a=>a.sig.kind==='continuation'&&a.sig.dir===d);
      if(t){
        const moved=(last-t.sig.price)*d,total=volume-t.volume,part=total>0?((cvd-t.cvd)*d/total+1)/2:0;
        if(t.sig.phase==='forming'&&ts-t.opened>=1500&&moved>=2&&part>=SHARE)
          confirm(t,ts,['形成後再推進 '+moved+' 跳','後續'+push(d)+'佔 '+pct(part)]);
        return;
      }
      if(ts-since<WARMUP||!books.length||books[0].ts>ts-6000)return;
      const from=ts-8000,start=closeAt(from),half=closeAt(ts-4000);
      if(start===null||half===null)return;
      const progress=(last-start)*d;
      if(progress<6||(half-start)*d<1||(last-half)*d<1)return;
      let positive=0,newest=0;
      for(let i=0;i<4;i++){
        const f=flow(from+i*2000,from+(i+1)*2000);
        newest=(f.buy-f.sell)*d;
        if(newest>0)positive++;
      }
      const f=flow(from),with_=d>0?f.buy:f.sell,part=share(with_,d>0?f.sell:f.buy);
      if(positive<3||newest<=0||part<SHARE||with_<Math.max(MIN_QTY,3*rate))return;
      let peak=-Infinity,pull=0;
      for(const b of buckets)if(b.t>=from){
        pull=Math.max(pull,peak-(d>0?b.lo:b.hi)*d);
        peak=Math.max(peak,(d>0?b.hi:b.lo)*d);
      }
      if(pull>.4*progress)return;
      let added=0,against=0,shown=0;
      for(const b of books){
        added+=d>0?b.bidNet:b.askNet;against+=d>0?b.askNet:b.bidNet;
        for(const q of (d>0?b.ask:b.bid).values())shown+=q;
      }
      const need=Math.max(5*unit,.1*shown/books.length);
      if(added<need||against>-need)return;
      const stop=last-d*Math.ceil(progress/2);
      open('continuation',d,ts,stop,stop,'回撤超過推進幅度一半',8000,
        ['8 秒推進 '+progress+' 跳，最大回撤 '+Math.max(0,pull)+' 跳',push(d)+' '+num(with_)+'，佔 '+pct(part)+'，四段中 '+positive+' 段 Delta 同向',
          '同向掛量淨增 '+num(added)+'，對側扣除成交後淨減 '+num(-against)]);
    }

    // Evidence for every gate, read once at the current depth timestamp. No outcome feedback.
    // The common gate stops at its first veto. A scenario gate asks for all of them.
    function inspect(d:1|-1,kind:LiveKind,all:boolean){
      const facts:string[]=[],vetoes:{code:LiveVeto;reason:string;facts:string[]}[]=[];
      const stop={facts,vetoes,more:null},cur=books.at(-1);
      // True when there is no reason to read further.
      const veto=(code:LiveVeto,reason:string)=>{vetoes.push({code,reason,facts:facts.slice()});return !all||code==='data'};
      if(!ready||!cur||!last||cur.ts!==clock){veto('data','成交與深度尚未同步');return stop}
      const t=cur.ts,base=books.find(b=>b.ts>=t-4000)!;
      const recent=books.filter(b=>b.ts>=t-1000);
      if(t-base.ts<3000||recent.length<3||t-recent[0].ts<400){veto('data','連續深度不足');return stop}
      // A failed push and the response are opposite flows. Start the response
      // at the last adverse quote extreme, excluding its incoming prints.
      const turn=kind==='defense'||kind==='falseBreak'||kind==='stopReversal'||kind==='reversal';
      let ref=base;
      if(turn)for(const b of books)if(b.ts>=base.ts&&(b.mid-ref.mid)*d<=0)ref=b;
      const tally=(from:number)=>{
        let qty=0,same=0;
        for(const b of books)if(b.ts>from){
          for(const v of b.buys.values()){qty+=v;if(d===1)same+=v}
          for(const v of b.sells.values()){qty+=v;if(d===-1)same+=v}
        }
        return {qty,same,weak:qty<Math.max(5*unit,.5*rate)||same<.55*qty};
      };
      const from=Math.max(t-2000,ref.ts),{qty,same,weak}=tally(from);
      const move=(cur.mid-ref.mid)*d;
      const spread=(b:LiveBook)=>b.ask.keys().next().value!-b.bid.keys().next().value!;
      const typical=recent.map(spread).sort((a,b)=>a-b)[Math.floor(recent.length/2)];
      const width=spread(cur);
      facts.push('近 '+sec(t-from)+push(d)+'佔 '+pct(share(same,qty-same))+'，中間價'+(turn?'從轉折處':'近 4 秒')+'順向 '+move+' 跳');
      if(width>Math.max(2,typical*2)&&veto('spread','買賣價差突然擴大'))return stop;
      if(weak&&veto('flow','近期主動成交未支持方向'))return stop;
      if(move<1&&veto('move','中間價未跟進'))return stop;
      const own=(b:LiveBook)=>d>0?b.bid:b.ask,opp=(b:LiveBook)=>d>0?b.ask:b.bid;
      const size=(side:Map<number,number>,n:number)=>{
        let sum=0,i=0;
        for(const q of side.values()){sum+=q;if(++i>=n)break}
        return sum;
      };
      if(Math.min(cur.ask.size,cur.bid.size)<5){veto('data','可見深度不足五檔');return stop}
      const near=recent.map(b=>share(size(own(b),5),size(opp(b),5)));
      const pressure=near.reduce((a,b)=>a+b,0)/near.length;
      const passive=recent.reduce((v,b)=>v+d*(b.bidNet-b.askNet),0);
      const threshold=.1*(size(cur.bid,5)+size(cur.ask,5));
      const backing=pressure>=.55||passive>=threshold;
      facts.push('近 1 秒同側前五檔佔 '+pct(pressure)+'，扣除成交後同側淨增量減對側為 '+num(passive));
      if(pressure<=.35&&passive<=-threshold&&veto('book','對側掛量佔優且淨變化不利'))return stop;
      const ahead=(advance:number)=>Math.max(3,Math.min(20,Math.ceil(advance/2)));
      // Use the same price across snapshots. One oversized frame is not a wall.
      // Sizes are judged against their own book unless an earlier book is given as the yardstick.
      const wall=(distance:number,scale?:LiveBook)=>{
        const front=opp(cur).keys().next().value!,large=(b:LiveBook)=>4*size(opp(b),10)/Math.min(10,opp(b).size);
        for(const [p,q] of opp(cur)){
          if((p-front)*d>distance)break;
          const heavy=(b:LiveBook)=>{
            const side=opp(b),v=side.get(p)??0;
            if(side.size<5||v<=0||(p-side.keys().next().value!)*d>distance)return false;
            return v>=Math.max(10*unit,large(scale??b));
          };
          if(heavy(cur)&&recent.filter(heavy).length>=.7*recent.length)return '前方 '+px(p)+' 持續有大額掛單 '+num(q);
        }
        return '';
      };
      const blocked=wall(ahead(move));
      if(blocked&&veto('wall',blocked))return stop;
      const bg=background.read(t);
      const describe=bg.trends.map(w=>w.span/60+' 分'+(w.dir>0?'偏多':w.dir<0?'偏空':'盤整')+'（淨主動量 '+pct(w.delta)+'）');
      facts.push(describe.join(' · ')||'長週期資料累積中，僅依短線判讀');
      if(bg.trends.some(w=>w.dir===-d)&&veto('trend','價格趨勢與累計 Delta 同時逆向'))return stop;
      const profile=(distance:number)=>bg.levels.filter(l=>(l.price-last)*d>0&&(l.price-last)*d<=distance)
        .sort((a,b)=>(a.price-b.price)*d)[0] as LiveLevel|undefined;
      const barrier=profile(ahead(move));
      if(barrier){
        facts.push('前方成交分佈 '+barrier.name+' '+px(barrier.price));
        if(!backing&&veto('profile','逼近成交分佈關鍵位，掛單未配合'))return stop;
      }
      // A large recent impulse alone is not permission to chase the tail.
      const peak=Math.max(...recent.filter(b=>b.ts>=ref.ts).map(b=>b.mid*d));
      if(peak-cur.mid*d>=Math.max(2,.5*move)&&veto('retreat','價格已從近期極值明顯回撤'))return stop;
      return {facts,vetoes,more:{cur,move,backing,tally,ahead,wall,profile}};
    }
    function common(e:ReturnType<typeof inspect>):LiveDecision{
      const v=e.vetoes[0];
      if(v)return {keep:false,previousKeep:false,reason:v.reason,facts:v.facts};
      return {keep:true,previousKeep:true,reason:e.more?.backing?'成交、價格與掛單同向':'成交與價格同向，掛單未明顯阻擋',facts:e.facts};
    }
    // The common gate by direction alone, for the independent first-cross experiment.
    function screen(d:1|-1){return common(inspect(d,'breakout',false))}

    /** Opposing size within the distance of the ten levels ahead of the quote before the pull, then and now. */
    function room(ref:LiveBook,cur:LiveBook,d:1|-1){
      const side=(b:LiveBook)=>d>0?b.ask:b.bid,front=(b:LiveBook)=>side(b).keys().next().value!;
      const tenth=Array.from(side(ref).keys()).slice(0,10).at(-1)!;
      // Compare only what both books show.
      const span=Math.min((tenth-front(ref))*d,((d>0?cur.askEnd:cur.bidEnd)-front(cur))*d);
      const sum=(b:LiveBook)=>{let v=0;for(const [p,q] of side(b))if((p-front(b))*d<=span)v+=q;return v};
      return {span,before:sum(ref),after:sum(cur)};
    }
    // The common gate measures the last 2 and 4 seconds, whatever the scenario. A breakout confirms after standing
    // outside its level, when a fresh advance is no longer due. A vacuum starts at the pull, so what came before it says
    // nothing. Both are measured from their own origin here. Spread, opposing book, wall and trend still veto.
    function decide(t:LiveTrack,pulled?:LiveThin):LiveDecision{
      const {kind,dir:d,level}=t.sig,own=kind==='breakout'||!!pulled,e=inspect(d,kind,own),old=common(e),m=e.more;
      if(!own||!m)return old;
      const start=pulled?pulled.ref.mid:level,since=pulled?pulled.ref.ts:t.opened,progress=(m.cur.mid-start)*d;
      let peak=progress;
      for(const b of books)if(b.ts>=since)peak=Math.max(peak,(b.mid-start)*d);
      const facts=e.facts.slice(),paused=e.vetoes.some(v=>v.code==='move'||v.code==='retreat');
      facts.push('中間價'+(pulled?'自撤量前推進 ':'在關鍵位外 ')+progress+' 跳，期間最多 '+peak+' 跳');
      const left=pulled?room(pulled.ref,m.cur,d):null,follow=pulled?m.tally(Math.max(m.cur.ts-2000,pulled.since)):null;
      if(left&&follow)facts.push('報價前方 '+left.span+' 跳內掛單為撤量前的 '+pct(left.after/left.before)+
        '，撤量後'+push(d)+' '+num(follow.same)+'，佔 '+pct(share(follow.same,follow.qty-follow.same)));
      const reject=()=>{
        const hard=e.vetoes.find(v=>v.code==='spread'||v.code==='book'||v.code==='trend'||v.code==='flow'&&!pulled);
        if(hard)return hard.reason;
        // The look-ahead covers the whole advance. In a vacuum every ordinary order towers over what is left of the
        // book, so the yardstick is the book before the pull.
        const distance=m.ahead(Math.max(m.move,progress)),blocked=m.wall(distance,pulled?.ref),barrier=m.profile(distance);
        if(blocked)return blocked;
        // Prices the quote has passed look pulled in drain(), even when the orders only moved along with it.
        // The pull itself was defined as losing half, so getting half back ends it.
        if(left&&left.after>.5*left.before)return '新報價前方掛量仍超過原先一半';
        if(follow?.weak)return '撤量後主動成交未跟進';
        if(barrier&&!m.backing)return '逼近成交分佈 '+barrier.name+' '+px(barrier.price)+'，掛單未配合';
        if(progress<1||peak-progress>=Math.max(2,.5*progress))return (pulled?'撤量':'突破')+'後的推進已明顯回吐';
        if(paused&&!m.backing)return '價格暫停推進，同側掛單也未支撐';
        return '';
      };
      const why=reject(),keep=!why;
      if(keep!==old.keep)facts.push('前版共同篩選'+(old.keep?'會通過':'會略過，因'+old.reason));
      return {keep,previousKeep:old.keep,facts,
        reason:why||(pulled?'對側撤量未補回，主動成交跟進':paused?'站穩關鍵位外側，同側掛單支撐':'突破後成交與價格延續')};
    }

    return {
      screen,
      trade(ts:number,price:number,qty:number,dir:1|-1):void{
        if(!(qty>0)||!Number.isFinite(qty)||!Number.isFinite(price)||!advance(ts))return;
        const t=Math.floor(ts/BUCKET)*BUCKET;
        let b=buckets.at(-1);
        if(!b||b.t!==t){
          b={t,hi:price,lo:price,close:price,buy:0,sell:0,cvd};buckets.push(b);
          while(buckets[0].t<ts-KEEP)buckets.shift();
        }
        background.add(ts,price,qty,dir);
        cvd+=qty*dir;volume+=qty;last=price;
        b.hi=Math.max(b.hi,price);b.lo=Math.min(b.lo,price);b.close=price;b.cvd=cvd;
        if(dir>0)b.buy+=qty;else b.sell+=qty;
        hi=Math.max(hi,price);lo=Math.min(lo,price);
        bump(dir>0?buys:sells,price,qty);
        let s=burst[dir];
        if(s&&ts-s.ts<=150&&ts-s.start<=600&&(price-s.to)*dir>=0){
          s.ts=ts;s.qty+=qty;
          if(price!==s.to){s.levels++;s.to=price}
        }else s=burst[dir]={start:ts,ts,from:price,to:price,levels:1,qty};
        if(s.levels>=4)sweeps[dir]=s;
        for(const d of BOTH)touch(d,ts,price,qty,dir);
      },
      depth(ts:number,bids:[number,number][],asks:[number,number][],levels:{price:number;name:string}[]):void{
        // A one-sided or crossed book is not evidence. If it persists, the gap rule resets the engine.
        if(!bids.length||!asks.length||bids[0][0]>=asks[0][0]||!advance(ts))return;
        const cur:LiveBook={ts,mid:(bids[0][0]+asks[0][0])/2,last,bid:new Map(bids),ask:new Map(asks),
          bidEnd:bids.at(-1)![0],askEnd:asks.at(-1)![0],bidNet:0,askNet:0,buys,sells};
        const prev=books.at(-1);
        if(prev){cur.askNet=netChange(prev,cur,1);cur.bidNet=netChange(prev,cur,-1)}
        buys=new Map();sells=new Map();
        books.push(cur);depthTs=ts;
        while(books[0].ts<ts-BOOK_KEEP)books.shift();
        while(hints.length&&hints[0].ts<ts-WATCH)hints.shift();

        settle(ts);
        // The baseline stops 3 seconds back, so the move under test does not raise its own threshold.
        const from=Math.max(since,ts-33000),f=flow(from,ts-3000);
        rate=(f.buy+f.sell)/Math.max(1,(ts-3000-from)/1000);
        ready=ts-since>=WARMUP&&books.length>=5&&f.buy+f.sell>0;
        if(ready){
          for(const d of BOTH){const e=episodes[d];if(e)judge(e,ts,cur)}
          for(const d of BOTH)vacuum(d,ts,cur);
          for(const d of BOTH)reversal(d,ts);
          for(const d of BOTH)continuation(d,ts);
          for(const d of BOTH)watch[d]=findLevel(d,ts,levels);
        }
        hi=-Infinity;lo=Infinity;
      },
      hint(ts:number,kind:'iceberg'|'sweep'|'stop',price:number,dir:1|-1):void{
        if(!Number.isFinite(price)||!advance(ts))return;
        hints.push({ts,kind,price,dir});
        if(hints.length>LIMIT)hints.shift();
      },
      /** One entry per id with its latest phase, oldest first, at most 64. */
      events():LiveSignal[]{return Array.from(records.values(),s=>({...s,evidence:s.evidence.slice()}))},
      reset
    };
  }
};
if(typeof module!=='undefined')module.exports=LiveScenarios;
