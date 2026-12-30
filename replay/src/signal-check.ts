// Descriptive event study. Only use completed UTC sessions behind the chart cursor.

interface SignalSample {ms:number;name:string;dir:Direction;close:number;after:number;move:number}
interface SignalRow {name:string;dir:Direction;n:number;wins:number;base:number;all:number;total:number}
interface SignalReport {start:number;stop:number;threshold:number;rows:SignalRow[];samples:SignalSample[]}
function checkSignals(book:MonthBook,end:number,threshold:number):SignalReport{
  const stop=utcDay(end+1),start=Math.max(book.start,stop-30*DAY);
  const bars:ScanBar[]=[];
  for(let ms=start;ms<stop;ms+=QUARTER){
    const q=book.quarters.get(ms);
    if(!q||q.provisional)throw Error('15m 尚未完成核對 · '+fullUtc(ms));
    bars.push({...q,m:ms/QUARTER,cvd:q.priorCvd+q.delta});
  }
  if(bars.length<12)throw Error('回放時間之前尚無完整交易日');
  const {events}=identifyBars(bars,threshold);
  const samples:SignalSample[]=[],rows:SignalRow[]=[];
  for(const name of ['假突破','背離','吸收候選'] as const)for(const dir of [1,-1] as const){
    const signals=new Set(events.filter(e=>e.name===name&&e.dir===dir).map(e=>e.m));
    let n=0,wins=0,base=0,all=0,total=0;
    for(let i=8;i+3<bars.length;i++){
      const b=bars[i],after=bars[i+3],diff=dir*(after.close-b.close);
      all++;if(diff>0)base++;
      if(!signals.has(b.m))continue;
      n++;if(diff>0)wins++;
      total+=10000*diff/b.close;
      samples.push({ms:b.ms!,name,dir,close:b.close,after:after.close,move:10000*diff/b.close});
    }
    rows.push({name,dir,n,wins,base,all,total});
  }
  return {start,stop,threshold,rows,samples:samples.sort((a,b)=>b.ms-a.ms)};
}
const signalCheck=(()=>{
  let report:SignalReport|null|undefined;
  const pct=(n:number,d:number)=>d?(100*n/d).toFixed(1)+'%':'—';
  const label=(t:SignalRow)=>t.name+(t.dir===1?' ↑':' ↓');
  $('signalAudit').onclick=()=>{
    const modal=$('signalDialog');
    report=null;$('signalCSV').disabled=true;
    try{
      const s=report=checkSignals(r as MonthBook,recognition.result!.end,recognition.threshold);
      $('checkRange').textContent=dateUtc(s.start)+' 至 '+dateUtc(s.stop-1)+' UTC · '+(s.stop-s.start)/DAY+' 日 · 吸收 Δ 門檻 '+s.threshold+'%';
      $('checkResults').innerHTML=s.rows.map(t=>'<tr><td>'+label(t)+'</td><td>'+t.wins+' / '+t.n+'</td><td>'+pct(t.wins,t.n)+'</td><td>'+pct(t.base,t.all)+'</td><td>'+(t.n?(t.total/t.n).toFixed(1):'—')+'</td></tr>').join('');
      $('signalCSV').disabled=!s.samples.length;
    }catch(e){$('checkRange').textContent=(e as Error).message;$('checkResults').replaceChildren()}
    modal.showModal();
  };
  $('signalCSV').onclick=()=>{
    if(!report)return;
    const csv=['bar_open_utc,event,direction,close,close_after_45m,signed_move_bp,absorption_threshold_pct',
      ...report.samples.map(t=>[new Date(t.ms).toISOString(),t.name,t.dir,t.close,t.after,t.move.toFixed(5),report!.threshold].join(','))].join('\r\n');
    const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv'}));
    a.download='BTCUSDT-events-'+dateUtc(report.stop-1)+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
  };
  return {get report(){return report}};
})();
