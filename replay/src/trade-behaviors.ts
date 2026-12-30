// Inlined in the browser and required by Node. One pass, O(1) memory: trades are never retained.
// qty is coin*1e8, prices are trade.exact in USDT; trades must be sorted by ms.

interface TradeBehaviorOptions {minQty?:number;step?:number;bucketMs?:number}
/** Aggressive volume of one side inside one time bucket. */
interface SideRun {qty:number;start:number;lo:number;hi:number}
interface FlowBucket {
  id:number;base:number|null;start:number;open:number;close:number;hi:number;lo:number;dir:Direction|0;B:SideRun;A:SideRun;
}
interface TrapZone {id:number;dir:Direction;start:number;lo:number;hi:number;qty:number}
interface Breach {ref:number;start:number;lo:number;hi:number;far:number;qty:number}
function detectTradeBehaviors(trades:Iterable<Print>,now?:number,options:TradeBehaviorOptions={}):BehaviorEvent[] {
  const {minQty=1e8,step=0.5,bucketMs=5000}=options;
  const LOOKBACK=12,WARMUP=6,RECLAIM=2,TRAP=6,COOLDOWN=6,RUN=3,EPS=1e-9;
  const end=now??Infinity,out:BehaviorEvent[]=[],last=new Map<string,number>();
  const history:FlowBucket[]=[],run:FlowBucket[]=[],traps:TrapZone[]=[];
  const breach:Record<Direction,Breach|null>={1:null,'-1':null};
  let bar:FlowBucket|null=null,firstId:number|null=null,refHi:number|null=null,refLo:number|null=null,base:number|null=0,price=0;

  const sideOf=(dir:number):Side=>dir>0?'B':'A';
  const coins=(q:number)=>(q/1e8).toFixed(q<1e9?2:1);

  function emit(kind:BehaviorKind,dir:number,ms:number,start:number,at:number,low:number,high:number,qty:number,detail:string) {
    const side=sideOf(dir),key=kind+side;
    if(ms-(last.get(key)??-Infinity)<COOLDOWN*bucketMs)return;
    last.set(key,ms);
    out.push({kind,ms,start,side,price:at,low,high,qty,detail});
  }

  function closeBar() {
    const b=bar!,ms=(b.id+1)*bucketMs;
    history.push(b);
    const total=b.B.qty+b.A.qty;
    b.dir=b.B.qty>=b.A.qty?1:-1;
    const dom=b[sideOf(b.dir)],share=dom.qty/total;

    if(share>=0.7 && b.base!==null && dom.qty>=Math.max(minQty,b.base*1.5))
      traps.push({id:b.id,dir:b.dir,start:dom.start,lo:dom.lo,hi:dom.hi,qty:dom.qty});

    const prev=run[run.length-1];
    if(prev && (prev.id+1!==b.id || prev.dir!==b.dir))run.length=0;
    if(share<0.6 || b.base===null || dom.qty<minQty){run.length=0;return}
    run.push(b);
    if(run.length>RUN)run.shift();
    if(run.length<RUN)return;

    const [x,y,z]=run as [FlowBucket,FlowBucket,FlowBucket],dir=b.dir,side=sideOf(dir);
    // "High volume" is measured against the average that preceded the whole run.
    if(run.some(r=>r[side].qty<x.base!))return;
    const early=(y.close-x.open)*dir,late=(z.close-y.close)*dir;
    const earlyQty=x[side].qty+y[side].qty,lateQty=z[side].qty;
    if(early+EPS<step || lateQty<earlyQty/2*0.8)return;
    if(Math.max(0,late)/lateQty>early/earlyQty*0.5)return;
    const qty=earlyQty+lateQty;
    emit('exhaustion',-dir,ms,x.start,b.close,Math.min(x.lo,y.lo,z.lo),Math.max(x.hi,y.hi,z.hi),qty,
      `主動${dir>0?'買':'賣'}盤連續放量 ${coins(qty)} 幣，但價格推進減弱；${dir>0?'向下':'向上'}反轉僅為假設`);
  }

  function openBar(id:number,ms:number,p:number) {
    if(firstId===null)firstId=id;
    while(history.length && history[0].id<id-LOOKBACK)history.shift();
    let hi=-Infinity,lo=Infinity,sum=0;
    for(const h of history) {
      if(h.hi>hi)hi=h.hi;
      if(h.lo<lo)lo=h.lo;
      sum+=h.B.qty+h.A.qty;
    }
    const ready=id-firstId>=WARMUP && history.length>0;
    refHi=ready?hi:null;refLo=ready?lo:null;
    base=ready?sum/Math.min(LOOKBACK,id-firstId):null;
    while(traps.length && id-traps[0].id>TRAP)traps.shift();
    bar={id,base,start:ms,open:p,close:p,hi:p,lo:p,dir:0,
      B:{qty:0,start:0,lo:Infinity,hi:-Infinity},A:{qty:0,start:0,lo:Infinity,hi:-Infinity}};
  }

  function sweep(dir:Direction,ms:number,p:number,qty:number) {
    let c=breach[dir];
    if(c && ms-c.start>RECLAIM*bucketMs)c=breach[dir]=null;
    if(!c) {
      const ref=dir>0?refHi:refLo;
      // Only a fresh cross counts; staying outside after a timeout is not a new breakout.
      if(ref===null || (p-ref)*dir<=EPS || (price-ref)*dir>EPS)return;
      c=breach[dir]={ref,start:ms,lo:Math.min(ref,p),hi:Math.max(ref,p),far:0,qty:0};
    }
    if(p<c.lo)c.lo=p;
    if(p>c.hi)c.hi=p;
    const beyond=(p-c.ref)*dir;
    if(beyond>EPS) {
      c.qty+=qty;
      if(beyond>c.far)c.far=beyond;
      return;
    }
    // Back at or inside the level.
    if(c.far+EPS<step){breach[dir]=null;return}
    if(c.far-beyond+EPS<step || beyond>-EPS)return;
    breach[dir]=null;
    if(c.qty<minQty)return;
    emit('sweep',-dir,ms,c.start,p,c.lo,c.hi,c.qty,
      `掃過前${dir>0?'高':'低'} ${c.ref} 後收回，區外成交 ${coins(c.qty)} 幣`);
  }

  function trapped(ms:number,p:number) {
    for(let i=0;i<traps.length;i++) {
      const t=traps[i];
      const gap=t.dir>0?t.lo-p:p-t.hi;
      if(gap+EPS<step)continue;
      traps.splice(i--,1);
      emit('trapped',-t.dir,ms,t.start,p,t.lo,t.hi,t.qty,
        `集中主動${t.dir>0?'買':'賣'} ${coins(t.qty)} 幣後${t.dir>0?'跌破':'突破'}成交區，該批${t.dir>0?'買':'賣'}方可能受困`);
    }
  }

  for(const trade of trades) {
    const {ms,exact,qty,side}=trade;
    if(ms>end)break;
    if(side!=='B' && side!=='A')continue;
    const id=Math.floor(ms/bucketMs);
    if(!bar)openBar(id,ms,exact);
    else if(id!==(bar as FlowBucket).id){closeBar();openBar(id,ms,exact)}

    if(traps.length)trapped(ms,exact);
    sweep(1,ms,exact,qty);
    sweep(-1,ms,exact,qty);

    price=exact;
    const current=bar as unknown as FlowBucket;
    current.close=exact;
    if(exact>current.hi)current.hi=exact;
    if(exact<current.lo)current.lo=exact;
    const s=current[side];
    if(!s.qty)s.start=ms;
    s.qty+=qty;
    if(exact>s.hi)s.hi=exact;
    if(exact<s.lo)s.lo=exact;
  }
  // The last bucket only counts once it has fully elapsed.
  if(bar && ((bar as FlowBucket).id+1)*bucketMs<=end)closeBar();
  return out;
}
if(typeof module!=='undefined') module.exports=detectTradeBehaviors;
