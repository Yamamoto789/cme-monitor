// Stream the recorder's versioned, gzip-compressed JSON lines into the existing 15 s blocks.
interface AgentStats {added:number;frames:number;ranges:Record<string,{start:number;end:number}>}
function agentBatch(row:unknown){
  const validMs=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=1483228800000&&n<4102444800000;
  const price=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n)&&n>0&&n<1e9;
  function check(ok:unknown):asserts ok {if(!ok)throw Error('背景錄製欄位無效')};
  check(typeof row==='object'&&row!==null&&'symbol' in row&&typeof row.symbol==='string'&&markets.includes(row.symbol)&&
    !('records' in row)&&('trades' in row)!==('frames' in row));
  const symbol=row.symbol,trades='trades' in row?row.trades:[],frames='frames' in row?row.frames:[];
  check(Array.isArray(trades)&&Array.isArray(frames)&&trades.length<=1000&&frames.length<=60);
  check(trades.length+frames.length>0);
  const tape=trades.map((t):StoredTrade=>{
    check(Array.isArray(t)&&t.length===4);
    const [ms,id,exact,signed]=t;
    check(validMs(ms)&&Number.isSafeInteger(id)&&id>=0&&price(exact)&&Number.isSafeInteger(signed)&&signed!==0);
    return {ms,id,exact,qty:Math.abs(signed),side:signed>0?'B':'A'};
  });
  const depth=frames.map((frame:unknown):BookFrame=>{
    check(typeof frame==='object'&&frame!==null);
    const {ms,bid,ask,low,high,levels}=frame as Record<string,unknown>;
    check(validMs(ms)&&price(bid)&&price(ask)&&price(low)&&price(high)&&low<=bid&&bid<ask&&low<high&&high-low<=81);
    check(Array.isArray(levels)&&levels.length<=162);
    const seen=new Set();
    for(const pair of levels){
      check(Array.isArray(pair)&&pair.length===2);
      const [k,q]=pair;
      check(typeof k==='string'&&/^[AB][0-9]{1,9}$/.test(k)&&!seen.has(k)&&Number.isSafeInteger(q)&&q>0);
      const p=Number(k.slice(1));
      check(p>=low&&p+1<=high);seen.add(k);
    }
    return {ms,bid,ask,low,high,levels};
  });
  return {symbol,tape,depth};
}
// The first line names the market and version. The local database holds perpetual contracts only.
const AGENT_FORMAT='CME-Monitor/UM/1',AGENT_LINE=512000;
const agentDamaged=(file:File,detail:string)=>Error(file.name+' · 檔案損壞或不完整 · '+detail);
/** Explains why a first line cannot be imported here, or returns null for the supported format. */
function agentRefusal(line:string){
  if(line===AGENT_FORMAT)return null;
  const only='此行情庫只收 Binance USDⓈ-M 永續，需要 '+AGENT_FORMAT;
  const match=/^CME-Monitor\/(?:([A-Z][A-Z0-9-]{0,15})\/)?([0-9]{1,6})$/.exec(line);
  if(!match)return '無法辨識檔頭，檔案損壞或不是背景錄製檔。'+only;
  const [,market,version]=match;
  if(market==='UM')return '永續錄製檔的版本 '+version+' 尚未支援。'+only;
  if(market)return '未知市場 '+market+'（'+line+'）。'+only;
  if(version!=='1')return '現貨錄製檔的未知版本 '+version+'。'+only;
  return '這是現貨錄製檔（'+line+'），已辨識現貨檔頭。'+only+'。現貨與永續的同名商品不能混算';
}
/** Yields complete lines. Decompression and text errors are reported as damage, cancelling is not. */
async function* agentLines(file:File,signal:AbortSignal){
  if(typeof DecompressionStream==='undefined')throw Error('請用支援 gzip 解壓縮的瀏覽器');
  const reader=file.stream().pipeThrough(new DecompressionStream('gzip') as ReadableWritablePair<Uint8Array,Uint8Array>)
    .pipeThrough(new TextDecoderStream('utf-8',{fatal:true}) as ReadableWritablePair<string,Uint8Array>).getReader();
  let buf='';
  try{
    for(;;){
      signal.throwIfAborted();
      const {value,done}=await reader.read().catch(()=>{signal.throwIfAborted();throw agentDamaged(file,'無法解壓縮或解碼')});
      if(done)break;
      buf+=value;
      let from=0,i;
      while((i=buf.indexOf('\n',from))!==-1){
        signal.throwIfAborted();
        if(i-from>AGENT_LINE)throw agentDamaged(file,'單行過長');
        const line=buf.slice(from,i);from=i+1;
        yield line;
      }
      buf=buf.slice(from);
      if(buf.length>AGENT_LINE)throw agentDamaged(file,'單行過長');
    }
    if(buf)throw agentDamaged(file,'最後一行未寫完');
  }finally{await reader.cancel().catch(()=>{})}
}
/** Refuses another market, an unknown version or an unreadable file before anything is stored. */
async function checkAgentFile(file:File,signal:AbortSignal){
  let refusal:string|null='檔案損壞或不完整 · 沒有內容';
  try{
    for await(const line of agentLines(file,signal)){refusal=agentRefusal(line);break}
  }catch(e){
    signal.throwIfAborted();
    throw new UnwrittenError((e as Error).message);
  }
  if(refusal)throw new UnwrittenError(file.name+' · '+refusal);
}
async function ingestAgent(file:File,signal:AbortSignal,stats:AgentStats){
  let line=0,ended=false,count=0;
  for await(const text of agentLines(file,signal)){
    if(!line++){
      const refusal=agentRefusal(text);
      if(refusal)throw Error(file.name+' · '+refusal);
      continue;
    }
    if(ended)throw agentDamaged(file,'結尾後仍有資料');
    let row:unknown;
    try{row=JSON.parse(text)}catch{throw agentDamaged(file,'第 '+line+' 行不是有效 JSON')}
    if(typeof row==='object'&&row!==null&&'records' in row){
      if(!count||row.records!==count||Object.keys(row).length!==1)throw agentDamaged(file,'結尾筆數不符');
      ended=true;continue;
    }
    const {symbol,tape,depth}=agentBatch(row);
    stats.added+=await storeRows(symbol,tape,depth);
    stats.frames+=depth.length;count+=depth.length+tape.length;
    const range=stats.ranges[symbol]??={start:Infinity,end:0};
    for(const {ms} of [...tape,...depth]){
      range.start=Math.min(range.start,ms);range.end=Math.max(range.end,ms);
    }
    $('fillState').textContent=file.name+' · 已讀 '+num(count)+' 筆成交與快照';
  }
  if(!ended)throw agentDamaged(file,'缺少結尾筆數');
}
$('importAgent').onclick=()=>$('agentFile').click();
$('agentFile').onchange=e=>{
  const input=e.target as HTMLInputElement,files=Array.from(input.files??[]);input.value='';
  if(!files.length)return;
  fillArchive(async signal=>{
    const stats:AgentStats={added:0,frames:0,ranges:{}};
    // One wrong file refuses the whole selection, so a mixed choice never imports half.
    for(const file of files)await checkAgentFile(file,signal);
    for(const file of files)await ingestAgent(file,signal,stats);
    const preferred=$('archiveSymbol').value;
    const symbol=stats.ranges[preferred]?preferred:Object.keys(stats.ranges)[0];
    const {start,end}=stats.ranges[symbol];setBounds(symbol,start,end);
    $('fillState').textContent='背景錄製 · 新增 '+num(stats.added)+' 筆成交 · 讀取 '+num(stats.frames)+' 張快照 · 已填入 '+symbol+' 範圍';
  });
};
