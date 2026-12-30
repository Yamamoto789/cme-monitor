// All decisions use only the seed bar and the following closed 15m bar.
// Outcomes are attached separately and are never consulted by the chart.
const jointFlow=(()=>{
  interface ScoredMove {bp:number}
  interface MoveStats {n:number;hits:number;mean:number|null}
  interface StudyRow extends JointSignal {after:number;bp:number}
  type EnrichedRow=StudyRow&{oi:number|null;depth:number|null};
  interface JointReport {
    start:number;stop:number;split:number;threshold:number;rows:StudyRow[];
    stats?:{name:string;parts:MoveStats[]}[];visible?:EnrichedRow[];
  }
  interface SessionSignal extends JointSignal {values:DomShares|null|undefined;grade:DomGrade|null;bp:number|null;reaction:LevelReaction}
  let cached:{book:MonthBook;stop:number;floor:number;threshold:number;revision:number;signals:JointSignal[]}|null|undefined,report:JointReport|null|undefined;
  const stats=(list:ScoredMove[]):MoveStats=>({n:list.length,hits:list.filter(t=>t.bp>0).length,
    mean:list.length?list.reduce((n,t)=>n+t.bp,0)/list.length:null});
  function candidates(book:MonthBook,stop:number,threshold:number,visibleFrom:number|null=null):JointSignal[]{
    const start=Math.max(book.start,utcDay(stop-1)-30*DAY);
    // For panning, retain the full prior UTC day of the first possible seed.
    // This also covers its 32-bar reference, 8-bar lookback and confirmation.
    // Still check the entire prefix for gaps, exactly as in the full study.
    const floor=visibleFrom==null?start:Math.max(start,utcDay(visibleFrom-QUARTER)-DAY);
    if(cached?.book===book&&cached.floor===floor&&cached.stop===stop&&cached.threshold===threshold&&cached.revision===book.revision)return cached.signals;
    const bars:ScanBar[]=[],daily=new Map<number,{low:number;high:number;n:number}>();
    for(let ms=start;ms<stop;ms+=QUARTER){
      const q=book.quarters.get(ms);
      if(!q||q.provisional)break;
      if(ms<floor)continue;
      bars.push({ms,m:ms/QUARTER,open:q.open,high:q.high,low:q.low,close:q.close,volume:q.volume,delta:q.delta,cvd:q.priorCvd+q.delta});
      const day=utcDay(ms),d=daily.get(day)||{low:Infinity,high:-Infinity,n:0};
      d.low=Math.min(d.low,q.low);d.high=Math.max(d.high,q.high);d.n++;daily.set(day,d);
    }
    const seeds=new Map<number,ScanSignal[]>();
    for(const e of identifyBars(bars,threshold).events){
      if(!seeds.has(e.m))seeds.set(e.m,[]);
      seeds.get(e.m)!.push(e);
    }
    const signals:JointSignal[]=[];
    for(let i=32;i+1<bars.length;i++){
      const b=bars[i],next=bars[i+1],group=seeds.get(b.m);
      if(!group||group.some(e=>e.dir!==group[0].dir))continue;
      const dir=group[0].dir,prior=bars.slice(i-32,i),day=daily.get(utcDay(b.ms!)-DAY);
      const edge=dir>0?Math.min(...prior.map(t=>t.low)):Math.max(...prior.map(t=>t.high));
      const touch=(p:number)=>dir*(b.close-p)>0&&(dir>0?b.low<=p*1.0005:b.high>=p*.9995);
      const levels:string[]=[];
      if(touch(edge))levels.push(dir>0?'8h 低':'8h 高');
      if(day?.n===96&&touch(dir>0?day.low:day.high))levels.push(dir>0?'昨低':'昨高');
      const factors:string[]=[];
      if(group.length>1)factors.push('多個同向訊號');
      if(levels.length)factors.push(levels.join('/'));
      if(next.volume>0&&dir*next.delta*10>=next.volume)factors.push('Δ '+(100*next.delta/next.volume).toFixed(1)+'%');
      const confirmed=dir*(next.close-b.close)>0;
      signals.push({seed:b.ms!,ms:next.ms!+QUARTER-1,dir,confirmed,level:levels.length>0,
        names:group.map(e=>e.name),factors,price:next.close,core:confirmed&&factors.length>0});
    }
    cached={book,stop,floor,threshold,revision:book.revision,signals};
    return signals;
  }
  function extra(t:JointSignal,d:PerpetualDesk){
    const prior=d.oi.get(t.ms+1-1200000),now=d.oi.get(t.ms+1-300000);
    const oi=prior!>0&&now!>0?now!-prior!:null;
    const bucket=pastDepth.data?.quarters?.get(t.seed);
    const depth=bucket&&bucket.n>=24&&bucket.bid+bucket.ask>0?(bucket.bid-bucket.ask)/(bucket.bid+bucket.ask):null;
    return {oi,depth};
  }
  function verifiedWindow(book:MonthBook,stop:number){
    const q=book.quarters.get(stop-QUARTER);
    return q?.domVerified&&!q.provisional?domFlow.results.get(stop):null;
  }
  const stability=(book:MonthBook,t:{ms:number;dir:number})=>
    domStability(verifiedWindow(book,t.ms+1),domFlow.samples.get(t.ms+1),t.dir);
  function events(d:PerpetualDesk,g:PlotView,end:number,threshold:number):ScanEvent[]{
    if(g.span!==QUARTER||$('jointMode').value==='off')return [];
    const mode=$('jointMode').value,stop=quarterAt(end+1);
    const raw=sequenceFlow.selected(mode)&&mode!=='sequence_joint';
    const list=raw||mode==='all'?sequenceFlow.events(d.book,g.from*QUARTER,stop,mode):[];
    if(raw)return list;
    for(const t of candidates(d.book,stop,threshold,g.from*QUARTER)){
      if(!t.core||t.ms<g.from*QUARTER)continue;
      const grade=gradeDom(verifiedWindow(d.book,t.ms+1),t.dir);
      const reaction=levelFlow.result(d.book,t),key=reaction.status==='pass';
      const seq=d.book.quarters.get(t.seed)?.sequences?.find(z=>z.dir===t.dir);
      if(mode==='sequence_joint'&&!seq)continue;
      if(mode==='sequence_joint'){
        const found=seq!;
        list.push({m:quarterAt(t.ms)/QUARTER,ms:t.ms,price:t.price,dir:t.dir,joint:true,sequence:found.status,
          name:sequenceFlow.label(found)+'＋聯合'+(t.dir===1?'↑':'↓'),reaction:{...found,at:found.touch!},
          why:sequenceFlow.describe(found)+' · 下一根收盤同向確認 · '+t.factors.join('、')});
        continue;
      }
      if((mode==='level'||mode==='both')&&(!key||mode==='both'&&!grade?.pass))continue;
      if(mode==='dom'&&!grade?.pass)continue;
      const sampling=grade?stability(d.book,t):null;
      if(mode==='stableDom'&&!passesAllDomSamples(grade,sampling))continue;
      const detail=grade?'DOM '+(grade.pass?'通過':'未通過')+' '+grade.names.length+'/4 '+grade.names.join('、')+
        ' · '+describeStability(sampling):'DOM 資料不足';
      const {oi,depth}=extra(t,d);
      const why=(seq?'上一根出現'+sequenceFlow.names[seq.status]+' · ':'')+(reaction.name||reaction.status==='away'?levelFlow.describe(reaction)+' · ':'')+
        t.names.map(n=>n==='假突破'?'刺穿收回':n).join('＋')+' · 下一根收盤確認 · '+t.factors.join('、')+' · '+detail+
        (oi==null?'':' · 未平倉量變化 '+oi.toFixed(2)+' BTC')+
        (depth==null?'':' · 歷史掛量差 '+(depth*100).toFixed(1)+'%');
      list.push({m:quarterAt(t.ms)/QUARTER,ms:t.ms,dir:t.dir,price:t.price,joint:true,
        name:(key?(grade?.pass?'DOM＋':'')+(t.dir===1?'守住支撐':'遇壓回落'):grade?.pass?'DOM':'聯合')+
          (t.dir===1?'↑':'↓'),why,reaction:key?reaction as ReactionRef:null});
    }
    return list.sort((a,b)=>a.ms!-b.ms!);
  }
  function study(book:MonthBook,end:number,threshold:number):JointReport{
    const stop=utcDay(end+1),start=Math.max(book.start,stop-30*DAY);
    const split=stop-Math.ceil((stop-start)/DAY/3)*DAY;
    for(let ms=start;ms<stop;ms+=QUARTER){
      const bar=book.quarters.get(ms);
      if(!bar||bar.provisional)throw Error('等待完整 15m 資料 · '+fullUtc(ms));
    }
    const rows:StudyRow[]=[];
    for(const t of candidates(book,stop,threshold)){
      const later=t.ms+3*QUARTER;
      // Neither formation nor outcome may straddle the evaluation boundary.
      if(t.seed<start||later>=stop||t.seed<split&&later>=split)continue;
      const after=book.quarters.get(quarterAt(later))!.close;
      rows.push({...t,after,bp:10000*t.dir*(after-t.price)/t.price});
    }
    return {start,stop,split,threshold,rows};
  }
  function select<T extends {ms:number}>(list:T[],mode:string):T[]{
    let until=0;
    return list.filter(t=>{
      if(mode==='separate'&&t.ms<until)return false;
      until=t.ms+3*QUARTER;return true;
    });
  }
  function sessionRows():SessionSignal[]{
    const end=recognition.result?.end!;
    if(!domFlow.first||!Number.isFinite(end)||!futuresDesk.data)return [];
    const book=futuresDesk.data.book,dir=+$('jointDir').value;
    const rows:SessionSignal[]=[];
    for(const t of candidates(book,quarterAt(end+1),recognition.threshold)){
      if(!t.core||t.ms+1<domFlow.first||dir&&t.dir!==dir)continue;
      const values=verifiedWindow(book,t.ms+1),grade=gradeDom(values,t.dir);
      const later=t.ms+3*QUARTER,q=book.quarters.get(quarterAt(later));
      const bp=later<=end&&q&&!q.provisional?10000*t.dir*(q.close-t.price)/t.price:null;
      rows.push({...t,values,grade,bp,reaction:levelFlow.result(book,t)});
    }
    return rows;
  }
  function observedSequences():(Sequence&{bp:number|null})[]{
    const end=recognition.result?.end!,book=futuresDesk.data?.book;
    if(!book||!domFlow.first||!Number.isFinite(end))return [];
    return sequenceFlow.list(book,quarterAt(domFlow.first),quarterAt(end+1)).map(z=>{
      const after=book.quarters.get(z.ms+3*QUARTER),entry=book.quarters.get(z.ms)!.close;
      const bp=z.dir&&after&&!after.provisional&&z.ms+4*QUARTER<=end+1?10000*z.dir*(after.close-entry)/entry:null;
      return {...z,bp};
    });
  }
  function reportSequences(summary:(list:ScoredMove[])=>string){
    const all=observedSequences(),dir=+$('jointDir').value;
    $('sequenceExport').disabled=!all.length;
    const counts=(k:SequenceStatus)=>all.filter(z=>z.status===k).length;
    const lines=[all.length?'本頁觸價 '+all.length+' 次 · 未確認 '+counts('unclear')+' · 資料不足 '+counts('missing'):
      '等待觸價和 15m 收盤，開啟本頁前的掛單不補估。'];
    for(const k of sequenceFlow.kinds){
      const matches=select(all.filter(z=>z.status===k&&(!dir||z.dir===dir)),$('jointSpacing').value);
      if(!matches.length)continue;
      const done=matches.filter((z):z is Sequence&{bp:number}=>z.bp!=null);
      lines.push(sequenceFlow.names[k]+'　'+summary(done)+(done.length<matches.length?' · 等待結果 '+(matches.length-done.length)+' 筆':''));
    }
    $('sequenceResults').textContent=lines.join('\n');
  }
  for(const b of $('sequenceTabs').children as HTMLCollectionOf<HTMLElement>)b.onclick=()=>{
    const el=$('jointMode');
    el.value=el.value===b.dataset.kind?'all':b.dataset.kind!;(el.onchange as ()=>void)();
  };
  $('sequenceExport').onclick=()=>{
    const iso=(t:number|undefined)=>t?new Date(t).toISOString():'';
    const csv=['decision_utc,side,level,price,touch_utc,focus_utc,pressure,drain,refill,status,dir,move_45m_bp,confirm_minute_utc,seconds_in_band,volume_btc,reason,matched_seconds,attack_multiple,first_advance_bp,second_advance_bp,stalled',
      ...observedSequences().map(z=>[iso(z.ms+QUARTER),z.side,z.name,z.price,iso(z.touch),iso(z.at),z.pressure,z.drain,z.refill,
        z.status,z.dir,z.bp?.toFixed(6),iso(z.confirm),z.n,z.local?z.local/1e8:'',z.reason,z.matched,z.multiple,z.first,z.second,z.stalled].join(','))].join('\r\n');
    const link=document.createElement('a');link.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv'}));
    link.download='BTCUSDT-sequences.csv';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  };
  // Repeatability of the calculation, over every signal. Direction results are reported separately.
  function samplingReport(rows:SessionSignal[]){
    if(!rows.length||!futuresDesk.data)return '';
    const {total,compared,flipped,missing}=summarizeStability(rows.map(t=>stability(futuresDesk.data!.book,t)));
    return '\n計算一致性　'+(compared?'改變取樣後翻轉 '+flipped+'/'+compared+'（'+(100*flipped/compared).toFixed(1)+'%）':'尚無可比較的訊號')+
      ' · 覆蓋 '+compared+'/'+total+' · 缺資料 '+missing+' 筆 · 不代表訊號效果';
  }
  function domReport(){
    const rows=sessionRows(),covered=rows.filter(t=>t.grade);
    const sample=select(covered,$('jointSpacing').value);
    const done=sample.filter((t):t is SessionSignal&{bp:number}=>t.bp!=null);
    const summary=(list:ScoredMove[])=>{
      const s=stats(list);
      if(!s.n)return '尚無可評估的訊號';
      const sorted=list.map(t=>t.bp).sort((a,b)=>a-b);
      const mid=(sorted[Math.floor((s.n-1)/2)]+sorted[Math.floor(s.n/2)])/2;
      return s.hits+'/'+s.n+' 同向 · '+(100*s.hits/s.n).toFixed(1)+'% · 均值 '+s.mean!.toFixed(2)+' bp · 中位數 '+mid.toFixed(2)+' bp';
    };
    reportSequences(summary);
    const eligible=rows.filter(t=>['pass','reject'].includes(t.reaction.status!)&&t.grade);
    const comparable=select(eligible,$('jointSpacing').value).filter((t):t is SessionSignal&{bp:number}=>t.bp!=null);
    const away=rows.filter(t=>t.reaction.status==='away').length;
    const level=(t:SessionSignal)=>t.reaction.status==='pass',depth=(t:SessionSignal)=>t.grade!.pass;
    const lines=['未觸及關鍵價位 '+away+' 筆 · 資料不足 '+(rows.length-away-eligible.length)+' 筆 · 資料完整 '+eligible.length+' 筆'];
    if(comparable.length){
      for(const [label,list] of [['原聯合訊號',comparable],['加上 DOM',comparable.filter(depth)],
        ['加上價位反應',comparable.filter(level)],['兩者皆符合',comparable.filter(t=>level(t)&&depth(t))]] as const){
        lines.push(label+'　'+(list.length?summary(list):'沒有符合的訊號'));
      }
    }else lines.push('下一根 K 線收盤確認訊號，45 分鐘後再看結果。');
    $('levelReport').textContent=lines.join('\n');
    $('domExport').disabled=!rows.length;
    const n=[...domFlow.results.keys()].filter(ms=>ms<=recognition.result?.end!+1).length;
    const checked=[...domFlow.results.keys()].filter(ms=>ms<=recognition.result?.end!+1&&verifiedWindow(futuresDesk.data!.book,ms)).length;
    $('jointDOM').textContent=(n?'已核對 '+checked+' / '+n+' 根 K 線的最後一分鐘':'等待完整的 15m 收盤資料')+
      (rows.length?' · 聯合訊號 '+rows.length+' 筆 · 資料不足 '+(rows.length-covered.length)+' 筆':'')+
      (sample.length?' · 符合 DOM '+sample.filter(t=>t.grade!.pass).length+' 筆 · 待評估 '+(sample.length-done.length)+' 筆':'')+
      (done.length?'\n原聯合訊號　'+summary(done)+'\n其中符合 DOM　'+summary(done.filter(t=>t.grade!.pass)):
        '\n只統計開啟本頁後觀測到的收盤資料。')+samplingReport(rows);
  }
  $('domExport').onclick=()=>{
    const csv=['decision_utc,dir,status,bid_add_share,ask_pull_share,bid_hold_share,ask_take_share,aligned,move_45m_bp,threshold_pct,level_status,level,level_price,touch_minute_utc,seconds_in_band,volume_btc,attack_share,defense_share,reclaim_bp,reason,both,sampling_runs,sampling_flips,sampling_missing,sampling_dependent',
      ...sessionRows().map(t=>({t,s:stability(futuresDesk.data!.book,t)})).map(({t,s})=>[new Date(t.ms+1).toISOString(),t.dir,!t.grade?'missing':t.grade.pass?'pass':'reject',
        ...(t.values||[null,null,null,null]),t.grade?.names.join('|'),t.bp?.toFixed(6),recognition.threshold,t.reaction.status,t.reaction.name,t.reaction.price,
        t.reaction.at?new Date(t.reaction.at).toISOString():'',t.reaction.n,t.reaction.local?t.reaction.local/1e8:'',
        t.reaction.pressure,t.reaction.defense,t.reaction.returnBp,t.reaction.reason,
        t.grade&&['pass','reject'].includes(t.reaction.status!)?+(t.grade.pass&&t.reaction.status==='pass'):'',
        s?.runs,s?.flips,s?.missing,s?.dependent==null?'':+s.dependent].join(','))].join('\r\n');
    const link=document.createElement('a');link.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv'}));
    link.download='BTCUSDT-DOM-session.csv';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  };
  function render(){
    domReport();
    if(!report||!futuresDesk.data)return;
    const {start,stop,split,threshold,rows}=report;
    const all:EnrichedRow[]=rows.map(t=>({...t,...extra(t,futuresDesk.data!)}));
    const mode=$('jointSpacing').value,dir=+$('jointDir').value;
    const statsBy:{name:string;parts:MoveStats[]}[]=[],out=$('jointResults');out.replaceChildren();
    const pct=(s:MoveStats)=>s.n?(100*s.hits/s.n).toFixed(1)+'%':'—';
    const fmt=(s:MoveStats)=>s.n?(s.mean!>0?'+':'')+s.mean!.toFixed(2):'—';
    $('jointRange').textContent=dateUtc(start)+' – '+dateUtc(stop-1)+' UTC · 吸收門檻 '+threshold+'% · 後段自 '+dateUtc(split);
    for(const [name,filter] of [
      ['原訊號（下一根收盤）',t=>true],['下一根收盤確認',t=>t.confirmed],['聯合訊號（至少 1 項）',t=>t.core],
      ['聯合訊號（至少 2 項）',t=>t.core&&t.factors.length>=2],
      ['有未平倉量資料',t=>t.core&&t.oi!=null],['其中未平倉量增加',t=>t.core&&t.oi!>0],
      ['有掛量資料',t=>t.core&&t.depth!=null],['其中掛量偏向訊號方向',t=>t.core&&t.dir*t.depth!>=.10],
      ['未平倉量與掛量皆有資料',t=>t.core&&t.depth!=null&&t.oi!=null],
      ['兩項皆符合',t=>t.core&&t.oi!>0&&t.dir*t.depth!>=.10]
    ] as [name:string,filter:(t:EnrichedRow)=>boolean][]){
      const eligible=all.filter(t=>(!dir||t.dir===dir)&&filter(t));
      const parts=[eligible.filter(t=>t.seed<split),eligible.filter(t=>t.seed>=split)].map(a=>stats(select(a,mode)));
      statsBy.push({name,parts});
      const tr=document.createElement('tr');
      tr.innerHTML='<td>'+name+'</td>'+parts.map(s=>'<td>'+(s.n?s.hits+'/'+s.n:'—')+'</td><td class="'+(s.n&&s.n<30?'jointCaution':'')+'">'+pct(s)+'</td><td>'+fmt(s)+'</td>').join('');
      out.append(tr);
    }
    report.stats=statsBy;report.visible=all;
    const base=statsBy[0].parts,core=statsBy[2].parts;
    $('jointSummary').textContent=['前段','後段'].map((name,i)=>{
      const a=base[i],b=core[i];
      if(!b.n)return name+' · 沒有聯合訊號';
      const diff=100*(b.hits/b.n-a.hits/a.n);
      return name+' · '+a.n+' → '+b.n+' 筆，同向率 '+(diff>0?'+':'')+diff.toFixed(1)+' 個百分點';
    }).join('　｜　');
    const s=pastDepth.data;
    $('jointDepth').textContent=s!.busy?'核對中 '+s!.days.size+' 日':s!.days.size>=30?'已核對 30 日':s!.errors.size?'重試缺少的日期':'載入歷史掛量';
    $('jointDepth').disabled=s!.busy||s!.days.size>=30;
    $('jointStatus').textContent='OI '+futuresDesk.data.oi.size+' 筆 · 掛量 '+s!.days.size+' 日'+(s!.errors.size?' · '+s!.errors.size+' 日缺資料，最早為 '+dateUtc([...s!.errors.keys()][0]):'');
    $('jointExport').disabled=!all.length;
  }
  function open(){
    report=null;domReport();$('jointResults').replaceChildren();$('jointExport').disabled=true;
    try{
      report=study(r as MonthBook,recognition.result!.end,recognition.threshold);
      render();
    }catch(e){$('jointRange').textContent=(e as Error).message}
    $('jointDialog').showModal();
  }
  function refresh(){if($('jointDialog').open)render()}
  $('jointDialog').onclose=()=>{if($('pastControls').hidden)pastDepth.stop()};
  for(const b of $('jointPeriod').children as HTMLCollectionOf<HTMLElement>)b.onclick=()=>{
    document.querySelector<HTMLElement>('.jointTable')!.dataset.period=b.dataset.period;
    for(const btn of $('jointPeriod').children)btn.setAttribute('aria-pressed',String(btn===b));
  };
  $('jointOpen').onclick=open;
  $('jointDir').onchange=$('jointSpacing').onchange=render;
  $('jointMode').onchange=()=>{
    if(+$('span').value!==QUARTER&&$('jointMode').value!=='off'){
      $('span').value=String(QUARTER);($('span').onchange as ()=>void)();
    }
    recognition.redraw();
  };
  $('jointDepth').onclick=()=>{pastDepth.data!.errors.clear();pastDepth.start(true)};
  $('jointExport').onclick=()=>{
    if(!report)return;
    const iso=(ms:number)=>new Date(ms).toISOString();
    const csv=['seed_open_utc,decision_utc,period,dir,seeds,confirmed,extra_count,factors,joint,delta_oi_btc,depth_imbalance,close,close_45m,move_bp,threshold_pct',
      ...report.visible!.map(t=>[iso(t.seed),iso(t.ms+1),t.seed<report!.split?'early':'late',t.dir,t.names.join('|'),+t.confirmed,t.factors.length,t.factors.join('|'),+t.core,t.oi,t.depth,t.price,t.after,t.bp.toFixed(6),report!.threshold].join(','))].join('\r\n');
    const link=document.createElement('a');link.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv'}));
    link.download='BTCUSDT-joint-'+dateUtc(report.stop-1)+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  };
  function reset(){cached=report=null;if($('jointDialog').open)$('jointDialog').close()}
  return {events,refresh,study,candidates,reset,domReport,get report(){return report}};
})();
