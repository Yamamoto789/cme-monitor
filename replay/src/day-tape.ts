// Whole-day USD-M trades from a local Binance file, kept in typed arrays only. Needs dailyStream (store.js).
// Integrity of the file itself (SHA-256) is the caller's job.
const DAY_TAPE_LIMITS={maxTrades:20000000,chunk:65536,pageTrades:30000,pageMax:60000,pageMs:900000,sliceMs:40};

/** One fixed-size run of prints. ids and ms are offsets from base and from the UTC day. */
interface TapeChunk {base:number;ids:Uint32Array;ms:Uint32Array;price:Float64Array;qty:Float64Array;maker:Uint8Array}
async function readDayTape(file:File,symbol:string,dayMs:number,signal?:AbortSignal,onProgress?:(count:number)=>void):Promise<DaySession>{
  const {maxTrades,chunk:size,pageTrades,pageMax,pageMs,sliceMs}=DAY_TAPE_LIMITS;
  const fail=(message:string)=>Object.assign(Error(message),{dayTape:true});
  const aborted=()=>new DOMException('已取消讀取整日成交','AbortError');
  const check=()=>{if(signal?.aborted)throw aborted()};
  let reader:ReadableStreamDefaultReader<string>|undefined,onAbort:(()=>void)|undefined,count=0,line=0;
  try{
    check();
    if(symbol!=='BTCUSDT'&&symbol!=='ETHUSDT')throw fail('僅支援 BTCUSDT 或 ETHUSDT');
    if(!Number.isSafeInteger(dayMs)||dayMs<0||dayMs>=8640000000000000||dayMs%86400000)throw fail('日期必須是 UTC 零時');
    const end=dayMs+86400000;
    const base=symbol+'-trades-'+new Date(dayMs).toISOString().slice(0,10);
    if(file?.name!==base+'.csv'&&file?.name!==base+'.zip')throw fail('檔名必須是原始的 '+base+'.zip 或 .csv');

    // Futures IDs may skip. Keep each original ID using a per-chunk offset.
    const chunks:TapeChunk[]=[],minutes:{m:number;from:number}[]=[];
    const decimal=/^\d+(\.\d+)?$/,digits=/^\d+$/;
    let chunk!:TapeChunk,firstId=0,lastId=-1,lastMs=-1,minute=-1,volume=0,cvd=0;
    const bad=(what:string)=>fail(what+'，行 '+line);
    function parse(text:string){
      line++;
      if(text.endsWith('\r'))text=text.slice(0,-1);
      if(!text)return;
      if(line===1&&text==='id,price,qty,quote_qty,time,is_buyer_maker')return;
      const a=text.indexOf(','),b=text.indexOf(',',a+1),c=text.indexOf(',',b+1),
        d=text.indexOf(',',c+1),e=text.indexOf(',',d+1),f=text.indexOf(',',e+1);
      if(a<0||b<0||c<0||d<0||e<0||f>=0)throw bad('CSV 欄位數不符');
      const idText=text.slice(0,a),priceText=text.slice(a+1,b),qtyText=text.slice(b+1,c),
        timeText=text.slice(d+1,e),maker=text.slice(e+1,f<0?text.length:f).toLowerCase();
      const id=Number(idText),price=Number(priceText),qty=Math.round(Number(qtyText)*1e8),stamp=Number(timeText);
      if(!digits.test(idText)||!Number.isSafeInteger(id))throw bad('交易 id 無效');
      if(!decimal.test(priceText)||!(price>0&&price<Infinity))throw bad('價格無效');
      if(!decimal.test(qtyText)||!Number.isSafeInteger(qty)||qty<=0)throw bad('數量無效');
      if(maker!=='true'&&maker!=='false')throw bad('成交方向無效');
      if(!digits.test(timeText))throw bad('時間無效');
      const ms=stamp;
      if(!(ms>=dayMs&&ms<end))throw bad('成交時間不屬於所選日期');
      if(!count)firstId=id;
      else if(id<=lastId)throw bad('交易 id 重複或倒退');
      lastId=id;
      if(ms<lastMs)throw bad('成交時間倒退');
      if(count>=maxTrades)throw fail('成交超過 '+maxTrades+' 筆上限');
      const i=count%size;
      if(!i)chunks.push(chunk={base:id,ids:new Uint32Array(size),ms:new Uint32Array(size),price:new Float64Array(size),qty:new Float64Array(size),maker:new Uint8Array(size)});
      if(id-chunk.base>0xffffffff)throw bad('交易 id 間距過大');
      chunk.ids[i]=id-chunk.base;
      chunk.ms[i]=ms-dayMs;chunk.price[i]=price;chunk.qty[i]=qty;chunk.maker[i]=maker==='true'?1:0;
      const m=Math.floor(ms/60000);
      if(m!==minute){minute=m;minutes.push({m,from:count})}
      volume+=qty;cvd+=maker==='true'?-qty:qty;
      if(!Number.isSafeInteger(volume))throw bad('累積成交量超出可精確計算範圍');
      lastMs=ms;count++;
    }

    let sliced=performance.now();
    async function breathe(){
      onProgress?.(count);
      await (globalThis.scheduler?.yield?globalThis.scheduler.yield():new Promise(resolve=>setTimeout(resolve)));
      check();
      sliced=performance.now();
    }

    const stream=await dailyStream(file,base+'.csv');
    reader=stream.pipeThrough(new TextDecoderStream()).getReader();
    onAbort=()=>{reader!.cancel().catch(()=>{})};
    signal?.addEventListener('abort',onAbort,{once:true});
    let rest='';
    while(true){
      check();
      const {value,done}=await reader.read();
      check();
      if(done)break;
      const text=rest+value;
      let at=0,end;
      while((end=text.indexOf('\n',at))>=0){
        if(end-at>2048)throw bad('CSV 單行過長');
        parse(text.slice(at,end));at=end+1;
        if(!(line&1023)&&performance.now()-sliced>=sliceMs)await breathe();
      }
      rest=text.slice(at);
      if(rest.length>2048)throw bad('CSV 單行過長');
      if(performance.now()-sliced>=sliceMs)await breathe();
    }
    if(rest)parse(rest);
    if(!count)throw fail('檔案沒有任何成交');

    // Page ranges: whole UTC minutes, cut at quarter hours or ~30k trades; only a burst minute is split.
    const ranges:{from:number;to:number;quarter:number}[]=[];
    let open:typeof ranges[number]|null=null;
    const close=()=>{if(open)ranges.push(open);open=null};
    minutes.forEach(({m,from},k)=>{
      const to=minutes[k+1]?.from??count,quarter=Math.floor(m*60000/pageMs);
      if(open&&(open.quarter!==quarter||to-open.from>pageTrades))close();
      if(!open)open={from,to:from,quarter};
      while(to-open.from>pageMax){
        open.to=open.from+pageMax;close();
        open={from:ranges.at(-1)!.to,to:0,quarter};
      }
      open.to=to;
    });
    close();

    const msAt=(i:number)=>dayMs+chunks[Math.floor(i/size)].ms[i%size];
    function makePage(from:number,to:number,previousVolume:number,previousCvd:number):DayPage{
      return {from,start:msAt(from),end:msAt(to-1),count:to-from,previousVolume,previousCvd,
        trades(){
          const rows=new Array<Tick>(to-from);
          for(let i=from;i<to;i++){
            const part=chunks[Math.floor(i/size)],j=i%size,exact=part.price[j];
            rows[i-from]={ms:dayMs+part.ms[j],id:part.base+part.ids[j],price:Math.floor(exact),exact,qty:part.qty[j],side:part.maker[j]?'A':'B'};
          }
          return rows;
        }};
    }
    const pages:DayPage[]=[],minutesL2:{from:number;to?:number;volume:number;cvd:number;boundary:number}[]=[];
    let priorVolume=0,priorCvd=0;
    for(const {from,to} of ranges){
      pages.push(makePage(from,to,priorVolume,priorCvd));
      let current:typeof minutesL2[number]|undefined;
      for(let i=from;i<to;i++){
        if(!current||msAt(i)>=current.boundary){
          current={from:i,volume:priorVolume,cvd:priorCvd,boundary:(Math.floor(msAt(i)/60000)+1)*60000};
          minutesL2.push(current);
        }
        current!.to=i+1;
        const part=chunks[Math.floor(i/size)],j=i%size;
        priorVolume+=part.qty[j];priorCvd+=part.maker[j]?-part.qty[j]:part.qty[j];
      }
      if(performance.now()-sliced>=sliceMs)await breathe();
    }
    check();
    onProgress?.(count);
    check();
    const series:DaySeries={count,msAt,priceAt:(i:number)=>chunks[Math.floor(i/size)].price[i%size],
      *rows(until:number,from=0,to=count){
        for(let i=from;i<to;i++){
          const ms=msAt(i);if(ms>until)break;
          const part=chunks[Math.floor(i/size)],j=i%size;
          yield {ms,price:Math.floor(part.price[j]),exact:part.price[j],qty:part.qty[j],side:part.maker[j]?'A':'B'};
        }
      }};
    return {symbol,dayMs,count,volume,cvd,series,firstId,lastId,pages,l2Pages:()=>minutesL2.map(m=>makePage(m.from,m.to!,m.volume,m.cvd))};
  }catch(caught){
    const err=caught as Error&{dayTape?:boolean};
    if(signal?.aborted)throw aborted();
    if(err?.dayTape)throw err;
    const detail=String((err as Error)?.message||err);
    throw Error(/[一-鿿]/.test(detail)?detail:'讀取或解壓整日成交失敗，請確認檔案完整（'+detail+'）',{cause:err});
  }finally{
    if(onAbort)signal?.removeEventListener('abort',onAbort);
    await reader?.cancel().catch(()=>{});
  }
}
if(typeof module!=='undefined')module.exports={readDayTape,DAY_TAPE_LIMITS};
