// Compare accepted book updates and normal aggregate trades in transaction
// time. One trade belongs to one (previous T, current T] interval, at one
// exchange price. The 1 USDT display bucket is only used after matching.

interface PriceChange {p:number;diff:number;dir:Direction}
interface FlowStep {session:number;seq:number;time:number;changes:PriceChange[]}
interface FlowPrint {epoch:number|undefined;id:number;time:number;p:number;dir:Direction;q:number|null}
interface WallExit {wall:LiveWall;from:DepthSample;to:DepthSample;size:number;result:FlowEstimate|null}
interface WallScan {frame:DepthSample;threshold:number;walls:LiveWall[]}
class WallFlow {
  declare steps:FlowStep[];
  declare prints:FlowPrint[];
  declare exits:WallExit[];
  constructor(){this.steps=[];this.prints=[];this.exits=[]}
  depth(session:number,msg:DepthUpdate,changes:PriceChange[]){
    const a=this.steps,prev=a.at(-1);
    if(!Number.isSafeInteger(msg.T)||prev&&(session!==prev.session||msg.pu!==prev.seq||
       msg.T<=prev.time||msg.T-prev.time>1400)){
      a.length=0;this.exits=[];
      if(!Number.isSafeInteger(msg.T))return;
    }
    a.push({session,seq:msg.u,time:msg.T,changes});
    while(a.length>250||a[0].time<msg.T-15000)a.shift();
  }
  trade(t:Tick,nq:string|undefined,epoch:number|undefined){
    const a=this.prints,prev=a.at(-1);
    // Matching walks prints in time order. A reversed timestamp breaks that coverage.
    if(prev&&(prev.epoch!==epoch||prev.id+1!==t.id||t.ms<prev.time))a.length=0;
    const normal=nq==null||nq===''?NaN:Math.round(Number(nq)*1e8);
    a.push({epoch,id:t.id,time:t.ms,p:t.exact,dir:t.side==='B'?-1:1,
      q:Number.isSafeInteger(normal)&&normal>=0&&normal<=t.qty?normal:null});
    if(a.length>30000||a[0].time<t.ms-16000){
      let i=Math.max(0,a.length-28000);
      while(a[i].time<t.ms-15000)i++;
      a.splice(0,i);
    }
  }
  analyze(from:DepthSample|undefined,to:DepthSample,wall:LiveWall,online:boolean|undefined):FlowEstimate|null {
    if(!online||!from||!to||from.session!==to.session)return null;
    const a=this.steps,prints=this.prints;
    const lo=a.findIndex(t=>t.seq===from.seq&&t.session===from.session);
    const hi=a.findIndex(t=>t.seq===to.seq&&t.session===to.session);
    if(lo<0||hi<=lo||!prints.length||prints[0].time>a[lo].time)return null;
    const {price,dir}=wall,side=dir===1?'bid':'ask';
    let j=prints.findIndex(t=>t.time>a[lo].time),add=0,drop=0,matched=0;
    if(j<0)return null;
    for(let k=lo+1;k<=hi;k++){
      const step=a[k],fills=new Map<number,number>();
      while(j<prints.length&&prints[j].time<=step.time){
        const t=prints[j++];
        if(t.dir===dir&&Math.floor(t.p)===price){
          if(t.q==null)return null;
          fills.set(t.p,(fills.get(t.p)||0)+t.q);
        }
      }
      for(const ch of step.changes){
        if(ch.dir!==dir||Math.floor(ch.p)!==price)continue;
        if(ch.diff>0){add+=ch.diff;continue}
        if(prints.at(-1)!.time<=step.time)return null; // wait for tape coverage
        const q=Math.min(-ch.diff,fills.get(ch.p)||0);
        if(q)fills.set(ch.p,fills.get(ch.p)!-q);
        drop-=ch.diff;matched+=q;
      }
    }
    const net=Math.round((to[side][price-to.lo]-from[side][price-from.lo])*1e8);
    if(!drop||net!==add-drop)return null;
    return {eat:matched/1e8,pull:(drop-matched)/1e8,add:add/1e8,
      label:matched===0?'疑撤':matched===drop?'疑吃':'混合'};
  }
  update(d:PerpetualDesk,previous:WallScan|undefined,walls:LiveWall[],f:DepthSample,threshold:number){
    const frames=d.frames,online=d.book.connected,prev=previous?.frame;
    if(prev&&previous!.threshold===threshold&&prev.session===f.session&&f.ms>prev.ms&&f.ms-prev.ms<=1400){
      for(const w of previous!.walls){
        const i=w.price-f.lo,size=f[w.dir===1?'bid':'ask'][i];
        if(Number.isFinite(f.levels[i])&&size<threshold){
          this.exits.push({wall:w,from:prev,to:f,size,result:null});
        }
      }
    }
    this.exits=this.exits.filter(e=>e.to.session===f.session&&f.ms-e.to.ms<60000).slice(-20);
    for(const e of this.exits)if(!e.result&&f.ms-e.to.ms<6000)
      e.result=this.analyze(e.from,e.to,e.wall,online);
    const base=frames.findLast(t=>t.ms<=f.ms-5000);
    for(const w of walls)if(w.change5s!<0)w.flow=this.analyze(base,f,w,online);
  }
}
if(typeof module!=='undefined')module.exports={WallFlow};
