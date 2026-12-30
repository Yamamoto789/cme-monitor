// The small index can be scanned without deserializing raw trades or depth.
const BLOCK=15000,DAY=86400000,markets=['BTCUSDT','ETHUSDT'];
const dateUtc=(ms:number)=>new Date(ms).toISOString().slice(0,10);
const fullUtc=(ms:number)=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
const bucket=(ms:number)=>Math.floor(ms/BLOCK)*BLOCK;
/** One 15 s block of the local database. info rows are listed without loading data rows. */
interface BlockInfo {
  symbol:string;base:number;start:number;end:number;count:number;depth:number;first?:number;last?:number;
  gaps:number;volume:number;delta:number;
  /** Written since gap times are kept. Absent in blocks stored earlier. */
  span?:{trades?:[first:number,last:number];frames?:[first:number,last:number];holes:TradeHole[];blind:DepthHole[]};
}
/** Missing trade IDs between two stored trades, with the times of those trades. */
interface TradeHole {from:number;to:number;count:number}
/** No depth snapshot for more than 2.5 s. The book in between is unknown, not unchanged. */
interface DepthHole {from:number;to:number}
interface GapReport {
  trades:TradeHole[];depth:DepthHole[];missing:number;
  /** False when some block predates gap times, so its bounds are only known to 15 s. */
  exact:boolean;
  /** Nothing is missing between the first and last row. Says nothing about time outside them. */
  continuous:boolean;
}
const DEPTH_STALE=2500;
interface BlockData {tape:Float64Array;frames:BookFrame[]}
type BlockPage=BlockInfo[]&{previousVolume?:number;previousCvd?:number};
let storageReady:Promise<IDBDatabase>|null|undefined;
function openStore(){
  if(!storageReady)storageReady=new Promise((resolve,reject)=>{
    const req=indexedDB.open('CME-Monitor-USD-M',1);
    req.onupgradeneeded=()=>{
      for(const name of ['data','info'] as const)req.result.createObjectStore(name);
    };
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{req.result.onversionchange=()=>{req.result.close();storageReady=null};resolve(req.result)};
  });
  return storageReady;
}
function commit(tx:IDBTransaction){
  return new Promise<void>((resolve,reject)=>{
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error||Error('資料庫寫入失敗'));
  });
}
function query<T>(req:IDBRequest<T>){
  return new Promise<T>((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
  });
}
async function listBlocks(symbol:string,from=0,to=8640000000000000){
  const db=await openStore();
  return query<BlockInfo[]>(db.transaction('info').objectStore('info').getAll(
    IDBKeyRange.bound([symbol,bucket(from)],[symbol,bucket(to-1)])));
}
function unpack(tape:Float64Array):Tick[]{
  const rows:Tick[]=[];
  for(let i=0;i<tape.length;i+=4){
    const exact=tape[i+2],signed=tape[i+3];
    rows.push({ms:tape[i],id:tape[i+1],price:Math.floor(exact),exact,qty:Math.abs(signed),side:signed>0?'B':'A'});
  }
  return rows;
}
function tradeRow(ms:number,id:number,price:string|number,size:string|number,maker:boolean):StoredTrade {
  const qty=Math.round(Number(size)*1e8),exact=Number(price);
  if(!Number.isSafeInteger(id)||id<0||!Number.isSafeInteger(ms)||ms<0||!Number.isSafeInteger(qty)||qty<=0||
    !Number.isFinite(exact)||exact<=0||typeof maker!=='boolean')throw Error('逐筆欄位無效');
  return {ms,id,exact,qty,side:maker?'A':'B'};
}
async function storeRows(symbol:string,trades:StoredTrade[],frames:BookFrame[]=[]){
  if(!markets.includes(symbol))throw Error('不支援的商品');
  const parts=new Map<number,{trades:StoredTrade[];frames:BookFrame[]}>();
  function part(ms:number){
    const key=bucket(ms);
    if(!parts.has(key))parts.set(key,{trades:[],frames:[]});
    return parts.get(key)!;
  }
  for(const t of trades)part(t.ms).trades.push(t);
  for(const f of frames)part(f.ms).frames.push(f);
  if(!parts.size)return 0;
  const db=await openStore(),tx=db.transaction(['data','info'],'readwrite');
  const data=tx.objectStore('data'),info=tx.objectStore('info');
  let added=0;
  for(const [base,rows] of parts){
    const key=[symbol,base],req:IDBRequest<BlockData|undefined>=data.get(key);
    req.onsuccess=()=>{
      const prior=req.result;
      const byId=new Map<number,StoredTrade>();
      if(prior)for(const t of unpack(prior.tape))byId.set(t.id,t);
      const before=byId.size;
      for(const t of rows.trades)byId.set(t.id,t);
      added+=byId.size-before;
      const sorted=[...byId.values()].sort((a,b)=>a.ms-b.ms||a.id-b.id);
      const tape=new Float64Array(sorted.length*4);
      let gaps=0,volume=0,delta=0;
      const holes:TradeHole[]=[],blind:DepthHole[]=[];
      sorted.forEach((t,i)=>{
        tape[i*4]=t.ms;tape[i*4+1]=t.id;tape[i*4+2]=t.exact;tape[i*4+3]=t.side==='B'?t.qty:-t.qty;
        volume+=t.qty;delta+=t.side==='B'?t.qty:-t.qty;
        if(i&&t.id>sorted[i-1].id+1){
          const count=t.id-sorted[i-1].id-1;
          gaps+=count;holes.push({from:sorted[i-1].ms,to:t.ms,count});
        }
      });
      const snapshots=new Map<number,BookFrame>();
      for(const f of [...(prior?.frames||[]),...rows.frames])snapshots.set(f.ms,f);
      const frames=[...snapshots.values()].sort((a,b)=>a.ms-b.ms);
      frames.forEach((f,i)=>{if(i&&f.ms-frames[i-1].ms>DEPTH_STALE)blind.push({from:frames[i-1].ms,to:f.ms})});
      const range=(list:{ms:number}[]):[number,number]|undefined=>list.length?[list[0].ms,list.at(-1)!.ms]:undefined;
      const span={trades:range(sorted),frames:range(frames),holes,blind};
      const start=Math.min(sorted[0]?.ms??Infinity,frames[0]?.ms??Infinity);
      const end=Math.max(sorted.at(-1)?.ms??0,frames.at(-1)?.ms??0);
      data.put({tape,frames},key);
      info.put({symbol,base,start,end,count:sorted.length,depth:frames.length,
        first:sorted[0]?.id,last:sorted.at(-1)?.id,gaps,volume,delta,span},key);
    };
  }
  await commit(tx);return added;
}
function summarizeBlocks(blocks:BlockInfo[]){
  let total=0,frames=0,missing=0,last:number|null|undefined=null;
  for(const b of blocks){
    total+=b.count;frames+=b.depth;missing+=b.gaps;
    if(!b.count)continue;
    if(last!=null)missing+=Math.max(0,b.first!-last-1);
    last=b.last;
  }
  return {total,frames,missing};
}
// Pass every block of one symbol. Grouping by day first would hide a gap that crosses midnight.
function blockGaps(blocks:BlockInfo[]):GapReport{
  const trades:TradeHole[]=[],depth:DepthHole[]=[];
  let last:{id:number;ms:number}|undefined,seen:number|undefined,exact=true;
  for(const b of [...blocks].sort((a,b)=>a.base-b.base)){
    if(blocks[0].symbol!==b.symbol)throw Error('缺口需按商品分開核對');
    const {span}=b;
    if(!span)exact=false;
    if(b.count){
      const [from,to]=span?.trades??[b.base+BLOCK,b.base];
      if(last&&b.first!>last.id+1)trades.push({from:last.ms,to:from,count:b.first!-last.id-1});
      if(span)trades.push(...span.holes);
      else if(b.gaps)trades.push({from:b.base,to:b.base+BLOCK,count:b.gaps});
      if(!last||b.last!>last.id)last={id:b.last!,ms:to};
    }
    if(b.depth){
      const [from,to]=span?.frames??[b.start,b.end];
      if(seen!=null&&from-seen>DEPTH_STALE)depth.push({from:seen,to:from});
      if(span)depth.push(...span.blind);
      seen=to;
    }
  }
  return {trades,depth,missing:trades.reduce((n,h)=>n+h.count,0),exact,
    continuous:exact&&last!=null&&seen!=null&&!trades.length&&!depth.length};
}
function describeGaps(report:GapReport){
  const longest=(list:DepthHole[])=>{
    const {from,to}=list.reduce((a,b)=>b.to-b.from>a.to-a.from?b:a);
    return '最長 '+fullUtc(from)+' – '+fullUtc(to)+' UTC';
  };
  const parts=[];
  if(report.trades.length)parts.push('成交缺號 '+report.trades.length+' 段共 '+report.missing+' 筆，'+longest(report.trades)+'，可匯入日檔補回');
  if(report.depth.length)parts.push('深度中斷 '+report.depth.length+' 段，'+longest(report.depth)+'，不可恢復');
  if(!report.exact)parts.push('含舊版區塊，缺口時間僅準至 15 秒');
  else if(!parts.length)parts.push(report.continuous?'首末資料之間未見缺口':'深度或成交未錄製，無法判定完整');
  return parts.join(' · ')+' · 首末資料以外未驗證';
}
function pageBlocks(blocks:BlockInfo[]){
  const groups:BlockPage[]=[];let page:BlockPage=[],n=0,f=0;
  for(const b of blocks){
    if(page.length&&(n+b.count>30000||f+b.depth>1200||b.end-page.at(-1)!.end>300000)){
      groups.push(page);page=[];n=f=0;
    }
    page.push(b);n+=b.count;f+=b.depth;
  }
  if(page.length)groups.push(page);
  return groups;
}
async function loadBlocks(blocks:BlockInfo[],from:number,to:number,signal?:AbortSignal){
  const db=await openStore();
  signal?.throwIfAborted();
  const tx=db.transaction('data'),data=tx.objectStore('data');
  // Drops the reads still queued. A finished transaction refuses to abort.
  const cancel=()=>{try{tx.abort()}catch{}};
  signal?.addEventListener('abort',cancel,{once:true});
  const chunks=await Promise.all(blocks.map(async b=>{
    const stored=await query<BlockData|undefined>(data.get([b.symbol,b.base]));
    signal?.throwIfAborted();
    if(!stored)return null;
    const within=(x:{ms:number})=>x.ms>=from&&x.ms<to;
    const trades=unpack(stored.tape).filter(within),frames=stored.frames.filter(within);
    if(!trades.length&&!frames.length)return null;
    return {trades,frames,start:Math.min(trades[0]?.ms??Infinity,frames[0]?.ms??Infinity),
      end:Math.max(trades.at(-1)?.ms??0,frames.at(-1)?.ms??0)};
  })).finally(()=>signal?.removeEventListener('abort',cancel));
  return chunks.filter(chunk=>chunk!==null);
}
async function deleteDay(symbol:string,ms:number){
  const db=await openStore(),tx=db.transaction(['data','info'],'readwrite');
  const range=IDBKeyRange.bound([symbol,ms],[symbol,ms+DAY],false,true);
  for(const key of ['data','info'] as const)tx.objectStore(key).delete(range);
  await commit(tx);
}
const recentSeen=new Map<string,{id:number;ms:number}>();
/** The endpoint returns at most 1,000 trades. gap is what this page's previous call can no longer reach. */
async function recentTrades(symbol:string,signal?:AbortSignal){
  if(!markets.includes(symbol))throw Error('未知商品');
  const response=await fetch('https://fapi.binance.com/fapi/v1/trades?symbol='+symbol+'&limit=1000',
    {credentials:'omit',cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('近期成交 HTTP '+response.status);
  const rows:{time:number;id:number;price:string;qty:string;isBuyerMaker:boolean}[]=await response.json();
  const trades=rows.map(t=>tradeRow(t.time,t.id,t.price,t.qty,t.isBuyerMaker));
  signal?.throwIfAborted();
  const added=await storeRows(symbol,trades);
  const seen=recentSeen.get(symbol),first=trades[0],last=trades.at(-1);
  const gap:TradeHole|null=seen&&first&&first.id>seen.id+1?{from:seen.ms,to:first.ms,count:first.id-seen.id-1}:null;
  if(last&&!(seen&&seen.id>=last.id))recentSeen.set(symbol,{id:last.id,ms:last.ms});
  return {added,first:first?.ms,last:last?.ms,gap};
}
// A Binance daily trades ZIP has one regular deflated CSV. No paths are extracted.
async function dailyStream(file:File,expected:string){
  if(file.name.endsWith('.csv'))return file.stream();
  const head=new DataView(await file.slice(0,30).arrayBuffer());
  if(head.getUint32(0,true)!==0x04034b50||head.getUint16(8,true)!==8||head.getUint16(6,true)&9)
    throw Error('請使用 Binance 原始 ZIP 或已解壓的 CSV');
  const n=head.getUint16(26,true),offset=30+n+head.getUint16(28,true);
  const len=head.getUint32(18,true);
  if(await file.slice(30,30+n).text()!==expected||!len||offset+len>file.size)throw Error('ZIP 檔名或長度無效');
  return file.slice(offset,offset+len).stream().pipeThrough(new DecompressionStream('deflate-raw'));
}
async function ingestDaily(file:File,signal:AbortSignal,progress:(count:number,added:number)=>void){
  const match=/^(BTCUSDT|ETHUSDT)-trades-(\d{4}-\d{2}-\d{2})\.(zip|csv)$/.exec(file.name);
  if(!match)throw Error('僅接受原始 BTCUSDT 或 ETHUSDT 的 trades-YYYY-MM-DD.zip／csv');
  const [,symbol,date]=match,start=Date.parse(date+'T00:00Z');
  if(!Number.isFinite(start))throw Error('日期無效');
  const stream=await dailyStream(file,symbol+'-trades-'+date+'.csv');
  let buffer='',batch:StoredTrade[]=[],added=0,count=0;
  async function flush(){
    added+=await storeRows(symbol,batch);batch=[];progress(count,added);
  }
  function parse(line:string){
    if(!line.trim())return;
    if(!count&&line.trim()==='id,price,qty,quote_qty,time,is_buyer_maker')return;
    const [id,p,q,,ts,maker,extra]=line.split(',');
    if(extra!==undefined)throw Error('請選 Binance USDⓈ-M 永續合約日檔');
    const ms=+ts;
    if(!(ms>=start&&ms<start+DAY)||!(/^(true|false)$/i.test(maker)))throw Error('商品日期或逐筆格式不符，行 '+(count+1));
    batch.push(tradeRow(ms,+id,p,q,maker.toLowerCase()==='true'));count++;
  }
  const reader=stream.pipeThrough(new TextDecoderStream()).getReader();
  try{
    while(true){
      signal.throwIfAborted();
      const {value,done}=await reader.read();if(done)break;
      const lines=(buffer+value).split('\n');buffer=lines.pop()!;
      if(buffer.length>2048)throw Error('CSV 格式異常');
      for(const line of lines)parse(line);
      if(batch.length>=24000)await flush();
    }
    parse(buffer);await flush();
    if(!count)throw Error('空檔案');
    return {count,added,symbol};
  }finally{await reader.cancel().catch(()=>{})}
}
