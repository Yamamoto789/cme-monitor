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
async function ingestAgent(file:File,signal:AbortSignal,stats:AgentStats){
  if(typeof DecompressionStream==='undefined')throw Error('請用支援 gzip 解壓縮的瀏覽器');
  const reader=file.stream().pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream()).getReader();
  let buf='',header=false,ended=false,count=0;
  const invalid=()=>{throw Error('背景錄製檔格式錯誤或不完整')};
  try{
    for(;;){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      if(done)break;
      buf+=value;
      let i;
      while((i=buf.indexOf('\n'))!==-1){
        signal.throwIfAborted();
        if(i>512000||ended)invalid();
        const line=buf.slice(0,i);buf=buf.slice(i+1);
        if(!header){
          if(line!=='CME-Monitor/UM/1')invalid();
          header=true;continue;
        }
        const row:unknown=JSON.parse(line);
        if(typeof row==='object'&&row!==null&&'records' in row){
          if(!count||row.records!==count||Object.keys(row).length!==1)invalid();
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
      if(buf.length>512000)invalid();
    }
    if(buf||!ended)invalid();
  }finally{await reader.cancel().catch(()=>{})}
}
$('importAgent').onclick=()=>$('agentFile').click();
$('agentFile').onchange=e=>{
  const input=e.target as HTMLInputElement,files=Array.from(input.files??[]);input.value='';
  if(!files.length)return;
  fillArchive(async signal=>{
    const stats:AgentStats={added:0,frames:0,ranges:{}};
    for(const file of files)await ingestAgent(file,signal,stats);
    const preferred=$('archiveSymbol').value;
    const symbol=stats.ranges[preferred]?preferred:Object.keys(stats.ranges)[0];
    const {start,end}=stats.ranges[symbol];setBounds(symbol,start,end);
    $('fillState').textContent='背景錄製 · 新增 '+num(stats.added)+' 筆成交 · 讀取 '+num(stats.frames)+' 張快照 · 已填入 '+symbol+' 範圍';
  });
};
