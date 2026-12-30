// The small index can be scanned without deserializing raw trades or depth.
const BLOCK=15000,DAY=86400000,markets=['BTCUSDT','ETHUSDT'];
const dateUtc=(ms:number)=>new Date(ms).toISOString().slice(0,10);
const fullUtc=(ms:number)=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
const bucket=(ms:number)=>Math.floor(ms/BLOCK)*BLOCK;
/** One 15 s block of the local database. info rows are listed without loading data rows. */
interface BlockInfo {
  symbol:string;base:number;start:number;end:number;count:number;depth:number;first?:number;last?:number;
  gaps:number;volume:number;delta:number;
}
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
      sorted.forEach((t,i)=>{
        tape[i*4]=t.ms;tape[i*4+1]=t.id;tape[i*4+2]=t.exact;tape[i*4+3]=t.side==='B'?t.qty:-t.qty;
        volume+=t.qty;delta+=t.side==='B'?t.qty:-t.qty;
        if(i&&t.id>sorted[i-1].id+1)gaps+=t.id-sorted[i-1].id-1;
      });
      const snapshots=new Map<number,BookFrame>();
      for(const f of [...(prior?.frames||[]),...rows.frames])snapshots.set(f.ms,f);
      const frames=[...snapshots.values()].sort((a,b)=>a.ms-b.ms);
      const start=Math.min(sorted[0]?.ms??Infinity,frames[0]?.ms??Infinity);
      const end=Math.max(sorted.at(-1)?.ms??0,frames.at(-1)?.ms??0);
      data.put({tape,frames},key);
      info.put({symbol,base,start,end,count:sorted.length,depth:frames.length,
        first:sorted[0]?.id,last:sorted.at(-1)?.id,gaps,volume,delta},key);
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
async function loadBlocks(blocks:BlockInfo[],from:number,to:number){
  const db=await openStore(),data=db.transaction('data').objectStore('data');
  const chunks=await Promise.all(blocks.map(async b=>{
    const stored=await query<BlockData|undefined>(data.get([b.symbol,b.base]));
    if(!stored)return null;
    const within=(x:{ms:number})=>x.ms>=from&&x.ms<to;
    const trades=unpack(stored.tape).filter(within),frames=stored.frames.filter(within);
    if(!trades.length&&!frames.length)return null;
    return {trades,frames,start:Math.min(trades[0]?.ms??Infinity,frames[0]?.ms??Infinity),
      end:Math.max(trades.at(-1)?.ms??0,frames.at(-1)?.ms??0)};
  }));
  return chunks.filter(chunk=>chunk!==null);
}
async function deleteDay(symbol:string,ms:number){
  const db=await openStore(),tx=db.transaction(['data','info'],'readwrite');
  const range=IDBKeyRange.bound([symbol,ms],[symbol,ms+DAY],false,true);
  for(const key of ['data','info'] as const)tx.objectStore(key).delete(range);
  await commit(tx);
}
async function recentTrades(symbol:string,signal?:AbortSignal){
  if(!markets.includes(symbol))throw Error('未知商品');
  const response=await fetch('https://fapi.binance.com/fapi/v1/trades?symbol='+symbol+'&limit=1000',
    {credentials:'omit',cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('近期成交 HTTP '+response.status);
  const rows:{time:number;id:number;price:string;qty:string;isBuyerMaker:boolean}[]=await response.json();
  const trades=rows.map(t=>tradeRow(t.time,t.id,t.price,t.qty,t.isBuyerMaker));
  signal?.throwIfAborted();
  const added=await storeRows(symbol,trades);
  return {added,first:trades[0]?.ms,last:trades.at(-1)?.ms};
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
