interface StudyOptions {
  span:number;start:number;time:number;ratio:number;minQty:number;stack:number;bigMin:number;volumeMin:number;deltaMin:number;
  direction:string;imbOnly:boolean;
}
function scanStudies(bars:Map<number,FootprintBar>,trades:(Trade|Tick)[],opts:StudyOptions):StudyResult {
  const {span,start,time,ratio,minQty,stack,bigMin,volumeMin,deltaMin,direction,imbOnly}=opts;
  // Browser builds inline flow.js into the same script; Node loads it here.
  const find=typeof clusters==='function'?clusters:require('./flow.js').clusters;
  const wanted=(side:TradeSide|null)=>direction==='both'||side===(direction==='buy'?'B':'A');
  const big=trades.filter(t=>(t.side==='B'||t.side==='A')&&t.qty>=bigMin&&wanted(t.side));
  const hits:StudyHit[]=[],zones:StudyZone[]=[];
  // price -> zones not yet retested that cover it
  const open=new Map<number,StudyZone[]>();
  for(const b of bars.values()){
    const {m,grid=1}=b;
    // Retest before adding this bar's zones: only later bars count.
    for(const p of b.rows.keys()){
      const waiting=open.get(p);
      if(!waiting)continue;
      for(const zone of waiting)zone.end??=m;
      open.delete(p);
    }
    const complete=m*span>=start&&(m+1)*span<=time;
    const cl=complete||imbOnly?find(b,ratio,minQty,stack):null;
    const found:StudyHit[]=[];
    for(const [p,row] of b.rows){
      const volume=row.buy+row.sell+row.unknown,delta=row.buy-row.sell;
      if(!(volume>=volumeMin&&Math.abs(delta)>=deltaMin))continue;
      const side=delta>0?'B':delta<0?'A':null;
      if(!wanted(side))continue;
      if(imbOnly&&!(side&&cl![side==='B'?'buy':'sell'].has(p)))continue;
      found.push({m,p,volume,delta});
    }
    hits.push(...found.sort((x,y)=>x.p-y.p));
    if(!complete)continue;
    const made:StudyZone[]=[];
    for(const [run,side] of [[cl!.askRun,'B'],[cl!.bidRun,'A']] as const){
      if(!wanted(side))continue;
      for(const lo of run){
        if(run.has(lo-grid))continue;
        let hi=lo;
        while(run.has(hi+grid))hi+=grid;
        made.push({m,lo,hi,side,end:null});
      }
    }
    for(const zone of made.sort((x,y)=>x.lo-y.lo)){
      zones.push(zone);
      for(let p=zone.lo;p<=zone.hi;p+=grid){
        const waiting=open.get(p);
        if(waiting)waiting.push(zone);else open.set(p,[zone]);
      }
    }
  }
  return {big,hits,zones};
}
if(typeof module!=='undefined') module.exports={scanStudies};
