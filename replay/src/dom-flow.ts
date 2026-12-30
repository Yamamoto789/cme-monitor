// The same fixed ten levels and exchange-time cutoffs are used in playback and live.
// Each pair is [price, quantity in 1e-8 BTC], best first. stop is exclusive.

interface DomFrame {ms:number;levels:DepthSides}
type DomTrade=Pick<Tick,'ms'|'exact'|'side'|'qty'>;
/** Displayed size by price. since is when the price first became visible. */
type DomSide=Map<number,{q:number;since:number}>;
function measureDom(frames:DomFrame[],trades:DomTrade[],stop:number):DomShares|null{
  const start=stop-60000,begin=start-3000;
  const sides=[0,1].map(()=>({add:0,pull:0,hold:0,take:0,prints:new Map<string,number>()}));
  for(const t of trades){
    if(t.ms<start||t.ms>=stop)continue;
    const prints=sides[t.side==='B'?1:0].prints;
    const key=Math.floor(t.ms/1000)+'/'+t.exact;
    prints.set(key,(prints.get(key)||0)+t.qty);
  }
  let last=0,prev:DomSide[]|undefined;
  function integrate(until:number){
    if(!prev||until<=start)return;
    for(let k=0;k<2;k++)for(const row of prev[k].values()){
      const dt=until-Math.max(start,last,row.since+3000);
      if(dt>0)sides[k].hold+=dt*row.q/1000;
    }
  }
  for(const {ms,levels} of frames){
    if(ms<begin-1500||ms>=stop)continue;
    if(!prev&&ms>begin||prev&&(ms<last||ms-last>1500))return null;
    integrate(ms);
    const next:DomSide[]=[];
    for(let k=0;k<2;k++){
      const rows=levels[k],prior=prev?.[k],now:DomSide=new Map(),s=sides[k];
      if(rows.length!==10)return null;
      const sign=k===0?1:-1;
      let boundary:number|undefined;
      if(prior)for(const p of prior.keys())boundary=p;
      for(const [p,q] of rows){
        const old=prior?.get(p);
        now.set(p,{q,since:old?.since??ms});
        // Only infer a new level if it was inside the previous observable range.
        if(ms>=start&&prior&&sign*(p-boundary!)>=0)s.add+=Math.max(0,q-(old?.q||0));
      }
      if(ms>=start&&prior)for(const [p,row] of prior){
        if(sign*(p-rows[9][0])<0)continue;
        const drop=row.q-(now.get(p)?.q||0);
        if(drop<=0)continue;
        // A same-price trade can explain at most its own size, even across updates.
        const key=Math.floor(ms/1000)+'/'+p,qty=s.prints.get(key)||0;
        const take=Math.min(qty,drop);
        if(take)s.prints.set(key,qty-take);
        s.take+=take;s.pull+=drop-take;
      }
      next.push(now);
    }
    prev=next;last=ms;
  }
  if(!prev||stop-last>1500)return null;
  integrate(stop);
  const [b,a]=sides;
  const share=(x:number,y:number)=>x+y>0?x/(x+y):null;
  return [share(b.add,a.add),share(a.pull,b.pull),share(b.hold,a.hold),share(a.take,b.take)];
}
const domLabels=['增掛','減掛','持續','消耗'];
function gradeDom(values:Nullable<DomShares>|false,dir:number):DomGrade|null{
  if(!values)return null;
  const votes=values.map(x=>x!=null&&(dir>0?x>=.55:x<=.45));
  const names=domLabels.filter((_,i)=>votes[i]);
  return {names,pass:names.length>=2&&(votes[2]||votes[3])};
}
/** Bin width and the shift of its grid, both in ms. */
type DomGrid=[rate:number,offset:number];
interface DomSample {rate:number;offset:number;values:DomShares|null}
/** flips and missing count grids. dependent is null when no grid could be compared. */
interface DomStability {runs:number;flips:number;missing:number;dependent:boolean|null;rates:number[]}
const domGrids:DomGrid[]=[100,200,500].flatMap(rate=>[0,1,2,3,4].map((k):DomGrid=>[rate,k*rate/5]));
// Keeps the last known state of each bin with its own timestamp, like the public @100ms stream.
function sampleDom(frames:DomFrame[],rate:number,offset:number){
  const out:DomFrame[]=[];
  for(const frame of frames){
    const last=out.at(-1);
    if(last&&Math.floor((last.ms-offset)/rate)===Math.floor((frame.ms-offset)/rate))out.pop();
    out.push(frame);
  }
  return out;
}
function phaseDom(frames:DomFrame[],trades:DomTrade[],stop:number):DomSample[]{
  // A shifted bin can span the close. A later frame must not replace the last state before it.
  const before=frames.filter(f=>f.ms<stop);
  return domGrids.map(([rate,offset])=>({rate,offset,values:measureDom(sampleDom(before,rate,offset),trades,stop)}));
}
// Whether the calculation is repeatable. It says nothing about where price goes next.
function domStability(base:Nullable<DomShares>,samples:DomSample[]|undefined,dir:number):DomStability|null{
  const grade=gradeDom(base,dir);
  if(!grade||!samples)return null;
  const rates=new Set<number>();
  let flips=0,missing=0;
  for(const {rate,values} of samples){
    const other=gradeDom(values,dir);
    if(!other)missing++;
    else if(other.pass!==grade.pass){flips++;rates.add(rate)}
  }
  const runs=samples.length-missing;
  return {runs,flips,missing,dependent:runs?flips>0:null,rates:[...rates]};
}
/** The denominator stays every event. Events without a verdict or a comparison are counted, not dropped. */
function summarizeStability(list:(DomStability|null)[]){
  const compared=list.filter(s=>s?.runs),flipped=compared.filter(s=>s!.flips).length;
  return {total:list.length,compared:compared.length,flipped,missing:list.length-compared.length,
    coverage:list.length?compared.length/list.length:null,ratio:compared.length?flipped/compared.length:null};
}
function passesAllDomSamples(grade:DomGrade|null,s:DomStability|null){
  return !!grade?.pass&&s?.runs===domGrids.length&&s.flips===0&&s.missing===0;
}
const describeStability=(s:DomStability|null)=>!s||!s.runs?'取樣未核對':
  (s.flips?'取樣依賴 '+s.flips+'/'+s.runs+' 組翻轉':'取樣一致 '+s.runs+' 組')+(s.missing?'，'+s.missing+' 組缺資料':'');
const domFlow=(()=>{
  let frames:DomFrame[]=[],trades:DomTrade[]=[],version=0,checked=0,first=0;
  const results=new Map<number,DomShares>(),samples=new Map<number,DomSample[]>();
  function status(message:string){
    for(const id of ['domFlowNow','domPreview'] as const)$(id).textContent=message;
  }
  function clear(){
    frames=[];trades=[];checked=0;levelFlow.clear();
    $('levelWatch').textContent='';status('DOM 60s · 等待掛單與成交同步');
  }
  function reset(){clear();results.clear();samples.clear();first=0;version++}
  function frame(ms:number,next:VisibleBook){
    if(!Number.isSafeInteger(ms)||ms<=0){clear();return}
    const last=frames.at(-1)?.ms;
    if(ms<last!||ms-last!>1500||frames.length>=3000)clear();
    frames.push({ms,levels:(['B','A'] as const).map(side=>Array.from(next[side].seen).slice(0,10).map(([p,t])=>[p,t.q])) as DepthSides});
    levelFlow.capture(frames.at(-1)!);
  }
  function trade(t:Tick){
    if(t.ms<trades.at(-1)?.ms!||trades.length>=100000)clear();
    trades.push({ms:t.ms,exact:t.exact,side:t.side,qty:t.qty});
  }
  function tick(connected:boolean|undefined,book:MonthBook){
    const now=Math.min(frames.at(-1)?.ms??0,trades.at(-1)?.ms??0);
    if(!connected||!now||Date.now()-now>5000){
      $('levelWatch').textContent='';status('DOM 60s · 等待掛單與成交同步');return;
    }
    const stop=Math.floor(now/1000)*1000;
    if(stop===checked)return;
    checked=stop;
    frames=frames.filter(f=>f.ms>=stop-70000);
    trades=trades.filter(t=>t.ms>=stop-70000);
    const since=Math.max(frames[0].ms+3000,trades[0].ms);
    first||=stop;
    const cutoff=quarterAt(stop);
    if(book)$('levelWatch').textContent=levelFlow.watch(book,stop,trades);
    if(!results.has(cutoff)&&since<=cutoff-60000){
      const values=measureDom(frames,trades,cutoff);
      if(values){
        results.set(cutoff,values);samples.set(cutoff,phaseDom(frames,trades,cutoff));version++;
        for(const ms of results.keys())if(ms<cutoff-30*DAY){results.delete(ms);samples.delete(ms)}
        recognition.redraw();
      }
    }
    const values=since<=stop-60000&&measureDom(frames,trades,stop);
    if(!values)status('DOM · 已觀測 '+Math.max(0,Math.min(60,Math.floor((stop-since)/1000)))+' / 60 秒');
    else status('即時預覽 60s · '+values.map((x,i)=>domLabels[i]+(x==null?'—':(x>=.55?'↑':x<=.45?'↓':'≈')+Math.floor(Math.max(x,1-x)*100+1e-9)+'%')).join('  '));
    if($('jointDialog').open)jointFlow.domReport();
  }
  return {clear,reset,frame,trade,tick,results,samples,get version(){return version},get first(){return first}};
})();
