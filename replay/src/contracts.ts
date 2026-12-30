// Use millisecond offsets from the earliest UTC midnight. Never splice contract months.

interface ContractInfo {
  symbol:string;date:string;tick:number;events:MboEvent[];defaultMs?:number;endDate?:string;range?:string;key?:string;
  base?:number;instrument?:string;
}
interface ContractPart extends ContractInfo {base:number;instrument:string;endDate:string;lo:number;hi:number}
const builtIn:ContractInfo={symbol:'ESZ5',date:'2025-09-22',tick:.25,events,defaultMs:3970000};
let contract:ContractInfo=builtIn;
const contractFiles=new Map<string,ContractInfo>([['cme',builtIn]]);
async function parseContract(file:File,limit:number):Promise<ContractPart>{
  if(!/\.csv(\.gz)?$/i.test(file.name))throw Error('請選 Databento MBO CSV 或 CSV.GZ');
  const raw=file.stream(),stream=/\.gz$/i.test(file.name)?raw.pipeThrough(new DecompressionStream('gzip')):raw;
  const reader=stream.pipeThrough(new TextDecoderStream()).getReader();
  let rest='',fields:Record<string,number>|undefined,info:Omit<ContractPart,'lo'|'hi'>|undefined,prev=-1,line=0,lo=Infinity,hi=-Infinity;
  const rows:MboEvent[]=[];
  function parse(lineText:string){
    if(!lineText)return;
    line++;
    const parts=lineText.replace(/\r$/,'').split(',');
    if(!fields){
      fields=Object.fromEntries(parts.map((k,i)=>[k,i]));
      if(!['ts_recv','action','price','side','size','flags','order_id','symbol','instrument_id','rtype'].every(k=>Object.hasOwn(fields!,k)))throw Error('缺少 Databento MBO 欄位');
      return;
    }
    const f=(k:string)=>parts[fields![k]],symbol=f('symbol'),time=f('ts_recv'),bad:(msg:string)=>never=msg=>{throw Error('第 '+line+' 行 · '+msg)};
    const match:RegExpExecArray|null=/^(ES|NQ|GC)[FGHJKMNQUVXZ]\d{1,4}$/.exec(symbol);
    if(!match||f('rtype')!=='160'||!/^\d+$/.test(f('instrument_id')))bad('僅接受 ES、NQ 或 GC 單一合約 MBO');
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(time))bad('ts_recv 須為 UTC ISO 時間');
    const at=Date.parse(time),date=time.slice(0,10),ms=at-(info?.base??Date.parse(date+'T00:00:00Z'));
    if(!Number.isSafeInteger(at)||at<0||ms<prev||new Date(at).toISOString().slice(0,10)!==date)bad('時間異常或倒退');
    prev=ms;
    if(!info)info={symbol,date,base:at-ms,instrument:f('instrument_id'),endDate:date,tick:match![1]==='GC'?.1:.25,events:rows};
    if(info.symbol!==symbol||info.instrument!==f('instrument_id'))bad('每檔限單一合約');
    info.endDate=date;
    const a=f('action'),s=f('side'),q=+f('size'),flags=+f('flags'),id=f('order_id'),n=+f('price')/info.tick,p=Math.round(n);
    if(!/^[RAMCFTN]$/.test(a)||!/^\d+$/.test(id)||!/^\d+$/.test(f('flags'))||flags>255||
       !/^\d+$/.test(f('size'))||q>4294967295||!/^[BAN]$/.test(s))bad('委託欄位不符');
    if(!rows.length&&a!=='R')bad('缺少起始 Reset 快照');
    if(!['R','N'].includes(a)){
      if(!Number.isSafeInteger(p)||p<1||p>1e7||Math.abs(p-n)>.00001||!q||s==='N'&&a!=='T')bad('價格、Tick 或口數不符');
      if(a==='T'){lo=Math.min(lo,p);hi=Math.max(hi,p);if(hi-lo>20000)bad('成交價格跨度過大')}
    }
    if(rows.length>=limit)bad('超過合計 50 萬筆上限');
    rows.push([ms,a as MboAction,s as TradeSide,p,q,id,flags]);
  }
  try{
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      const lines=(rest+value).split('\n');rest=lines.pop()!;
      if(rest.length>4096)throw Error('CSV 行過長');
      for(const s of lines)parse(s);
    }
    parse(rest);
  }finally{await reader.cancel().catch(()=>{})}
  if(!rows.length||!(rows.at(-1)![6]&128)||!Number.isFinite(lo))throw Error('缺少完整結尾事件或成交');
  return {...info!,lo,hi};
}
async function mergeContracts(files:File[]){
  const parts:ContractPart[]=[];
  let remaining=500000;
  for(const file of files){
    const part=await parseContract(file,remaining);
    remaining-=part.events.length;
    parts.push(part);
  }
  parts.sort((a,b)=>a.base-b.base);
  const info:ContractPart&Pick<ContractInfo,'range'|'key'|'defaultMs'>={...parts[0],events:[]};
  let endDate='';
  for(const part of parts){
    if(info.symbol!==part.symbol||info.instrument!==part.instrument)throw Error('請選同一月份與 instrument_id 的單一合約');
    if(part.date<=endDate)throw Error('檔案的 UTC 日期重疊');
    endDate=part.endDate;
    info.hi=Math.max(info.hi,part.hi);info.lo=Math.min(info.lo,part.lo);
    if(info.hi-info.lo>20000)throw Error('合計成交價格跨度過大');
    for(const row of part.events){row[0]+=part.base-info.base;info.events.push(row)}
  }
  info.endDate=endDate;
  info.range=info.date+(endDate===info.date?'':' – '+endDate);
  info.key=info.symbol+'.'+info.range;
  const book=new Replay(info.events);book.seek(book.end);
  info.defaultMs=book.end;
  return {info,book};
}
function selectContract(key:string,book?:Replay){
  const info=contractFiles.get(key);
  if(!info)return;
  if(!live&&!r.dxSymbol)contract.defaultMs=r.time;
  contract=info;replay=book||new Replay(info.events);
  replay.seek(info.defaultMs!);
  $('source').value=key;
  $('contractDate').textContent=(info.range??info.date)+(' UTC');
  $('busy').hidden=$('example').hidden=info!==builtIn;
  connect();
}
$('openContract').onclick=()=>$('contractInput').click();
$('contractInput').onchange=async e=>{
  const input=e.target as HTMLInputElement,files=[...input.files!];input.value='';if(!files.length)return;
  $('openContract').disabled=true;
  const note=$('contractNote');note.hidden=false;note.textContent='正在驗證 MBO 事件…';
  try{
    const {info,book}=await mergeContracts(files),key=info.key!;
    if(!contractFiles.has(key)){
      if(contractFiles.size>=7)throw Error('分頁最多同時保留六份外部檔案');
      $('source').add(new Option(info.symbol+' · '+info.range,key));
    }
    contractFiles.set(key,info);selectContract(key,book);
    note.hidden=false;note.textContent=info.symbol+' · '+num(info.events.length)+' 筆 MBO · '+info.tick+' 點 / Tick · 分頁記憶體';
  }catch(err){note.textContent='未載入 · '+(err as Error).message}
  finally{$('openContract').disabled=false}
};
