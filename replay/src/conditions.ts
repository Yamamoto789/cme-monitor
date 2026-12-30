// Two chronological cursors measure 60s delta without retaining a second copy of the tape.
function annotateContext(series:PriceSeries,list:(BehaviorEvent|WallCase)[],until:number){
  const head=series.rows(until),tail=series.rows(until);
  let a=head.next(),b=tail.next(),cvd=0,base:number|null=null;
  const amount=(t:Print)=>t.side==='B'?t.qty:t.side==='A'?-t.qty:0;
  for(const e of list){
    while(!a.done&&a.value.ms<=e.ms){cvd+=amount(a.value);a=head.next()}
    while(!b.done&&b.value.ms<=e.ms-60000){cvd-=amount(b.value);base=b.value.exact;b=tail.next()}
    e.cvd60=base==null?null:cvd;
    e.div=base==null?'':e.reference!<base&&cvd>0?'B':e.reference!>base&&cvd<0?'A':'';
  }
}
interface CaseConfig {
  lead:string;kind:string;within:number;side:string;div:boolean;clock(ms:number):number;start:number;end:number;until:number;
}
interface SavedCases {symbol:string;groups:MeasuredCase[][]}
function caseFilter(events:ScoredCase[],config:CaseConfig):ScoredCase[]{
  const {lead,kind,within,side,div,clock,start,end,until}=config;
  const latest:Partial<Record<Side,ScoredCase>>={},result:ScoredCase[]=[];
  for(const e of events){
    if(e.ms>until)break;
    const m=clock(e.ms);
    if(start!==end&&!(start<end?m>=start&&m<end:m>=start||m<end))continue;
    if(side&&e.side!==side)continue;
    const first=latest[e.side];
    if(e.kind===kind&&(!div||e.div===e.side)&&(!lead||first&&e.ms>first.ms&&e.ms-first.ms<=within))result.push(e);
    if(e.kind===lead)latest[e.side]=e;
  }
  return result;
}
if(typeof module!=='undefined')module.exports={annotateContext,caseFilter};
if(typeof document!=='undefined'){
  const researchDays=new Map<string,Map<string,SavedCases>>(),researchIds=['leadEvent','leadWindow','endEvent','studyDir','requireCvd','studyClock','studyFrom','studyTo'] as const;
  const eastern=new Intl.DateTimeFormat('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  function minuteAt(t:number):number{
    if($('studyClock').value==='UTC')return Math.floor(t/60000)%1440;
    const key=Math.floor(t/60000);
    if(beh.localMinutes.has(key))return beh.localMinutes.get(key)!;
    const [h,m]=eastern.format(t).split(':').map(Number),minute=h*60+m;
    beh.localMinutes.set(key,minute);return minute;
  }
  window.setupConditions=()=>{
    beh.localMinutes=new Map();
    const depth=!live||!!r.l2;
    const choices=()=>beh.kinds.map(k=>new Option(behaviorKinds[k][0],k));
    for(const id of ['leadEvent','endEvent'] as const){
      const el=$(id),value=el.value;
      el.replaceChildren(...(id==='leadEvent'?[new Option('不限','')]:[]),...choices());
      if(depth)el.add(new Option('單次吸收候選','absorb'));
      if(depth&&id==='endEvent')el.add(new Option('補量牆 vs 抽牆','walls'));
      if([...el.options].some(o=>o.value===value))el.value=value;
    }
    $('research').hidden=false;
  };
  function describe(list:MeasuredCase[],group:string,now:number,walls:boolean){
    return studyHorizons.map((h,i)=>{
      const d=studyDistribution(list,i,now) as Extract<StudyDistribution,{up:number}>,n=(v:number)=>v.toFixed(2);
      let crosses=0;
      if(walls)for(const e of list){
        const o=e.outcomes[i];
        if(e.ms+h<=now&&o&&o.mfe>(e.price-e.reference)*(e.side==='B'?1:-1)+1e-8)crosses++;
      }
      const cells=[group,h/1000+' 秒',d.n,d.pending+d.missing,...(d.n?[(d.up*100).toFixed(1)+'%',n(d.avg),n(d.p50),n(d.mfe),n(d.mae),walls?(100*crosses/d.n).toFixed(1)+'%':'—']:Array(6).fill('—'))];
      return '<tr><td>'+cells.join('</td><td>')+'</td></tr>';
    }).join('');
  }
  window.renderConditions=(action='')=>{
    if(!beh.all||!$('research').open)return;
    const now=Math.min(beh.until,r.time),offset=live?0:Date.parse(contract.date+'T00:00:00Z');
    const start=$('studyFrom').valueAsNumber/60000,end=$('studyTo').valueAsNumber/60000;
    if(!Number.isFinite(start+end)){
      $('researchStats').replaceChildren();$('researchExamples').replaceChildren();$('researchDates').textContent='';
      $('researchNote').textContent='請填寫時段起訖';return;
    }
    const config={start,end,side:$('studyDir').value,within:+$('leadWindow').value*1000,lead:$('leadEvent').value,
      div:$('requireCvd').checked,clock:(ms:number)=>minuteAt(ms+offset),until:now};
    const kind=$('endEvent').value,walls=kind==='walls';
    const product=live?coin():contract.symbol.match(/^(ES|NQ|GC)/)![0],date=live?dateUtc(now):contract.date;
    const key=JSON.stringify([product,config.lead,config.within,kind,config.side,config.div,$('studyClock').value,start,end,
      +$('behQty').value,+$('behStep').value,+$('behWall').value]);
    if(action==='clear')researchDays.delete(key);
    const days=researchDays.get(key)||new Map<string,SavedCases>();
    const all=walls||kind==='absorb'||config.lead==='absorb'?(beh.all as ScoredCase[]).concat(beh.cases).sort((a,b)=>a.ms-b.ms):beh.all;
    const labels=walls?['補量牆','抽牆']:[kind==='absorb'?'單次吸收':behaviorKinds[kind as BehaviorKind][0]];
    const groups=(walls?['refill','pull']:[kind]).map(k=>caseFilter(all,{...config,kind:k}));
    const crossDay=live?dateUtc(beh.from!)!==date:now>=DAY;
    $('studyAdd').disabled=crossDay;
    if(action==='add'&&!crossDay){
      // Freeze only matured measurements. Re-adding a UTC date replaces that day's snapshot.
      days.set(date,{symbol:live?coin():contract.symbol,groups:groups.map(list=>list.map(e=>({
        ms:e.ms,side:e.side,price:e.price,reference:e.reference,
        outcomes:e.outcomes.map((v,i)=>e.ms+studyHorizons[i]<=now?v:null)
      })))});
      researchDays.set(key,days);
    }
    const notes=walls?'向上比較賣牆，向下比較買牆。穿牆率計算後續成交嚴格穿過牆價的比例。':'先後兩項須在指定時段、同一假設方向，後項確認時起算。';
    $('researchNote').textContent=notes+'  背離採最近 60 秒價差與主動淨量反向，方向取淨量。起訖相同為全天。'+(crossDay?'跨 UTC 日的短區間只看本次。':'');
    let html=column('條件','窗口','樣本','未計','同向率','平均','中位','MFE','MAE','穿牆率');
    groups.forEach((list,i)=>{
      html+=describe(list,labels[i],now,walls);
      if(days.size){
        const saved:MeasuredCase[]=[];
        for(const [day,row] of days)for(const e of row.groups[i]){
          if(day>date||day===date&&e.ms>now)continue;
          saved.push(day===date?{...e,outcomes:e.outcomes.map((v,j)=>e.ms+studyHorizons[j]<=now?v:null)}:e);
        }
        html+=describe(saved,'已加入 · '+labels[i],Infinity,walls);
      }
    });
    $('researchStats').innerHTML=html;
    $('researchDates').textContent='比較限本分頁與相同條件，每 UTC 日保留一次，重加會替換。'+[...days].filter(([d])=>d<=date).map(([d,x])=>x.symbol+' '+d).join('　');
    const matches=groups.flat().sort((a,b)=>b.ms-a.ms).slice(0,20);
    $('researchExamples').innerHTML=column('本次確認 UTC','事件','方向','基準價','60 秒 Δ')+
      (matches.map(e=>'<tr data-ms="'+e.ms+'"><td>'+precise(e.ms)+'</td><td>'+(e.kind==='pull'?'抽牆':e.kind==='refill'?'補量牆':e.kind==='absorb'?'單次吸收':behaviorKinds[e.kind as BehaviorKind][0])+'</td><td class="'+tag(e.side)+'">'+(e.side==='B'?'↑':'↓')+'</td><td>'+e.reference.toFixed(2)+'</td><td>'+(e.cvd60==null?'—':live?qty(e.cvd60):e.cvd60/1e8)+'</td></tr>').join('')||empty('此區間沒有符合條件的樣本'));
  };
  for(const id of researchIds)$(id).onchange=()=>renderConditions();
  $('research').ontoggle=()=>renderConditions();
  $('researchExamples').onclick=e=>{
    const row=(e.target as Element).closest<HTMLElement>('[data-ms]');if(row)archiveStep(+row.dataset.ms!);
  };
  $('usOpen').onclick=()=>{
    $('studyClock').value='America/New_York';$('studyFrom').value='09:30';$('studyTo').value='10:00';renderConditions();
  };
  $('studyAll').onclick=()=>{$('studyFrom').value=$('studyTo').value='00:00';renderConditions()};
  $('studyAdd').onclick=()=>renderConditions('add');
  $('studyClear').onclick=()=>renderConditions('clear');
}
