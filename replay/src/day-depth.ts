// Tardis Binance USD-M book_snapshot_25. Keep the first actual exchange update
// in each UTC second, at its own timestamp. Never fill a missing second.
async function readDayDepth(file:File,symbol:string,dayMs:number,signal:AbortSignal,progress?:(rows:number,kept:number)=>void):Promise<SampledDepth>{
  if(!markets.includes(symbol)||!Number.isSafeInteger(dayMs)||dayMs%DAY)throw Error('商品或日期無效');
  const compressed=/\.gz$/i.test(file.name);
  if(!compressed&&!/\.csv$/i.test(file.name))throw Error('請選擇 book_snapshot_25 的 CSV 或 CSV.GZ');
  const input=compressed?file.stream().pipeThrough(new DecompressionStream('gzip')):file.stream();
  const reader=input.pipeThrough(new TextDecoderStream()).getReader();
  const times=new Int32Array(86400).fill(-1),data=new Array<Float64Array>(86400);
  const columns=['exchange','symbol','timestamp','local_timestamp'];
  for(let i=0;i<25;i++)for(const side of ['asks','bids'] as const)columns.push(side+'['+i+'].price',side+'['+i+'].amount');
  const header=columns.join(','),prefix='binance-futures,'+symbol+',';
  let rows=0,kept=0,last=-1,seenHeader=false,rest='',lastYield=performance.now();
  function parse(line:string){
    if(!line)return;
    if(!seenHeader){
      if(line!==header)throw Error('請選擇 Tardis book_snapshot_25 原始快照，欄位不符');
      seenHeader=true;return;
    }
    if(!line.startsWith(prefix))throw Error('深度交易所或商品與成交不符');
    const end=line.indexOf(',',prefix.length),ts=Number(line.slice(prefix.length,end));
    const offset=Math.floor(ts/1000)-dayMs;
    if(!Number.isSafeInteger(ts)||offset<0||offset>=DAY)throw Error('深度日期不符，請選擇同一 UTC 日');
    if(offset<last)throw Error('深度時間倒退，已保留原圖');
    rows++;last=offset;
    const second=Math.floor(offset/1000);
    if(times[second]!==-1)return;
    const fields=line.split(',');
    if(fields.length!==104)throw Error('深度快照檔位不完整，行 '+(rows+1));
    const values=new Float64Array(100);
    let ask=0,bid=Infinity;
    for(let i=0;i<100;i+=4){
      const a=+fields[i+4],b=+fields[i+6],aq=Math.round(+fields[i+5]*1e8),bq=Math.round(+fields[i+7]*1e8);
      if(!(a>ask&&b<bid&&a>b&&b>0&&a<1e8&&aq>0&&bq>0&&Number.isSafeInteger(aq)&&Number.isSafeInteger(bq)))
        throw Error('深度價格或掛量異常，行 '+(rows+1));
      values.set([a,aq,b,bq],i);ask=a;bid=b;
    }
    times[second]=offset;data[second]=values;kept++;
  }
  const abort=()=>reader.cancel().catch(()=>{});
  signal.addEventListener('abort',abort,{once:true});
  try{
    while(true){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      signal.throwIfAborted();
      if(done)break;
      const lines=(rest+value).split('\n');rest=lines.pop()!;
      if(rest.length>8192)throw Error('深度資料格式錯誤');
      for(const line of lines)parse(line.endsWith('\r')?line.slice(0,-1):line);
      if(performance.now()-lastYield>60){
        progress?.(rows,kept);
        await new Promise(resolve=>setTimeout(resolve));
        lastYield=performance.now();
      }
    }
    parse(rest.trimEnd());
    if(!kept)throw Error('未找到深度快照');
  }finally{
    signal.removeEventListener('abort',abort);
    await reader.cancel().catch(()=>{});
  }
  return {rows,kept,frames(from:number,to:number){
    const frames:BookFrame[]=[];
    for(let s=Math.max(0,Math.floor((from-dayMs-2500)/1000));s<86400&&dayMs+s*1000<=to;s++){
      if(times[s]===-1)continue;
      const ms=dayMs+times[s];
      if(ms>to||ms<from-2500)continue;
      const raw=data[s],buckets=new Map<string,number>();
      for(let i=0;i<100;i+=2){
        const key=(i%4?'B':'A')+Math.floor(raw[i]);
        buckets.set(key,(buckets.get(key)||0)+raw[i+1]);
      }
      // Outermost buckets may be partial. Keep exact boundaries for Flow's
      // comparison of fully covered levels and the raw 25 pairs for the DOM.
      frames.push({ms,raw,ask:raw[0],bid:raw[2],low:raw[98],high:raw[96],levels:[...buckets]});
    }
    return frames;
  }};
}

function renderDepth25(){
  const frame=r._frames![r.frames!-1],raw=frame.raw!;
  let html=column('買量','買價','賣價','賣量');
  let max=0;
  for(let i=1;i<100;i+=2)max=Math.max(max,raw[i]);
  const size=(q:number,bid:boolean)=>'<td style="background:linear-gradient(to '+(bid?'left,#23665b':'right,#79384d')+' '+(100*q/max)+'%,transparent 0)">'+qty(q)+'</td>';
  for(let i=0;i<100;i+=4){
    html+='<tr>'+size(raw[i+3],true)+'<td class="green">'+fmt(raw[i+2])+'</td><td class="red">'+fmt(raw[i])+'</td>'+size(raw[i+1],false)+'</tr>';
  }
  $('dom').innerHTML=html;
  $('flowstats').textContent=precise(frame.ms)+' UTC · 雙邊各 25 檔 · '+unit();
  $('queue').textContent='熱圖以 1 USDT 分組，邊緣價位只含前 25 檔的可見量。';
  $('watch').textContent=$('details').textContent='';
  const threshold=+$('wall').value;
  const levels:{side:Side;price:number;size:number}[]=[];
  for(let i=0;i<100;i+=2)if(raw[i+1]>=threshold)levels.push({side:i%4?'B':'A',price:raw[i],size:raw[i+1]});
  $('watch').innerHTML=column('原價','方向',unit())+(levels.sort((a,b)=>b.size-a.size).map(t=>
    '<tr><td>'+fmt(t.price)+'</td><td class="'+tag(t.side)+'">'+sideName(t.side)+'</td><td>'+qty(t.size)+'</td></tr>').join('')||empty('前 25 檔沒有符合的掛量',3));
}
