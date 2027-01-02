interface DeskElements {
  ritShow:HTMLInputElement;ritLevels:HTMLDivElement & {_rows?:string|null};ritQueue:HTMLDivElement;
  ritStatus:HTMLElement;ritInfo:HTMLSpanElement;ritEvents:HTMLDivElement;ritSignals:HTMLDivElement;
  ritSeek:HTMLInputElement;ritJump:HTMLButtonElement;ritWarning:HTMLElement;
  ritPerf:HTMLDivElement;ritPlayer:HTMLDivElement;ritProgress:HTMLElement;ritPlay:HTMLButtonElement;ritSpeed:HTMLSelectElement;ritCharts:HTMLElement;
  ritCount:HTMLDivElement;ritStop:HTMLButtonElement;
  // Present only in ATAS X mode.
  ritIceOn:HTMLInputElement;ritSweepOn:HTMLInputElement;ritChainOn:HTMLInputElement;ritIceN:HTMLElement;ritSweepN:HTMLElement;ritChainN:HTMLElement;
  ritCover:HTMLDivElement;ritMboNone:HTMLDivElement;ritMboList:HTMLDivElement;ritMboDetail:HTMLDivElement;
  ritAuditStatus:HTMLElement;ritAuditRows:HTMLElement;ritAuditPair:HTMLSelectElement;ritAuditClear:HTMLButtonElement;ritAuditCounts:HTMLInputElement;
}
type RitRow=[price:number,side:Side,qty:number,count:number|null,queue:number[]|null];
type RitTick=[seq:number,ms:number,price:number,qty:number,side:TradeSide];
type RitEvent=[ms:number,kind:string,price:number,qty:number,side:Side];
type RitMboKind='iceberg'|'sweep'|'stop';
/** Prices in ticks. side is the resting side of an iceberg and the aggressor of the others. id is a local serial, never an order ID. */
interface RitMboEvent {
  id:number;kind:RitMboKind;side:Side;ms:number;end:number;lo:number;hi:number;qty:number;orders:number;fills:number;
  hidden:number;refreshes:number;priority:boolean;native?:boolean|null;
  stopTagged?:boolean;crossed?:boolean;clockShift?:number;
}
/** active counts prints with an aggressor order ID, annotated counts prints ATAS classified, ordinary ones included. Newest event first, 64 at most. */
interface RitMbo {active:number;prints:number;annotated?:number|null;flagged?:[number,number,number];provider?:number;events:RitMboEvent[];withdrawn?:number[];audit?:AtasAuditFrame}
type RitPeak=[number,Side,number];
interface RitMetrics {
  receivedAt?:number|null;cpu?:number|null;peakRss?:number;waitUs?:number[]|null;engineUs?:number[]|null;
  oldestUs?:number|null;lowerBound?:boolean;ackUs?:number|null;
  pending:number;received:number;batch:number;rss:number|null;p99:number|null;writeBytes:number;record:'off'|'on'|'error'|'capped'}
interface RitPlayer {seeking?:boolean;duration?:number;note?:string|null;at:number;total:number;playing:boolean;rate:number}
interface RitSession {
  evicted?:[number,number,number];totals?:[number,number,number,number,number,number,number,number];peaks?:RitPeak[];heatLost?:boolean;
  stats?:RitMetrics;player?:RitPlayer|null;sent?:number;seq?:number;
  symbol:string;epoch:number;connection:string;system:string;engine:string;stopped:boolean;limit:number;status?:string
}
type RithmicFeed=RitSession & ({rows?:undefined}|{
  rows:RitRow[];seen:number;chartMs?:number;orderMs?:number;depthMs?:number;ticks:RitTick[];clocks?:[number,number][];events:RitEvent[];signals:RitEvent[];bbo:Quote;
  cursor:number;gaps:number;pairs:number;image:boolean;mbo?:RitMbo|null
});
type RitDepth=Extract<RithmicFeed,{rows:RitRow[]}>;
interface RitCell {el:HTMLButtonElement;side?:Side;qty?:number;count?:number|null;bar?:number}
interface RitState {
  feed?:RitDepth;root:string;epoch:number;cursor:number;serial:number;timer?:number;selected:number|null;done:boolean;
  rows:RitRow[];system:string;frames:{ms:number;max:number;rows:RitPeak[];spikes:Map<number,RitPeak>;cut?:boolean}[];heatRows:number;
  mbo:{events:RitMboEvent[];stats:RitMbo|null;selected:number|null;key:string;rev:number}
}
// Reject invalid wire data before rendering or mutating the current session.
function isRitFeed(value:unknown,root:string):value is RithmicFeed {
  const record=(v:unknown):v is Record<string,unknown>=>typeof v==='object'&&v!==null&&!Array.isArray(v);
  const uint=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
  const pos=(n:unknown):n is number=>uint(n)&&n>0;
  const side=(s:unknown)=>s==='A'||s==='B';
  function validRow(v:unknown){
    if(!Array.isArray(v)||v.length!==5)return false;
    const [price,direction,qty,count,queue]=v;
    if(!pos(price)||!side(direction)||!pos(qty))return false;
    if(count===null)return queue===null;
    if(!pos(count)||count>qty)return false;
    if(queue===null)return true; // Verified total but no reliable priority.
    if(!Array.isArray(queue)||queue.length!==Math.min(count,8)||!queue.every(pos))return false;
    const shown=queue.reduce((total,q)=>total+q,0);
    return count<=8?shown===qty:shown+count-8<=qty;
  }
  function validMbo(v:unknown){
    if(v==null)return true;
    if(!record(v)||!uint(v.active)||!uint(v.prints)||v.active>v.prints||(v.annotated!=null&&!uint(v.annotated))||
      (v.flagged!=null&&(!Array.isArray(v.flagged)||v.flagged.length!==3||!v.flagged.every(uint)))||
      (v.provider!=null&&v.provider!==-1&&v.provider!==0&&v.provider!==1)||
      (v.withdrawn!==undefined&&(!Array.isArray(v.withdrawn)||v.withdrawn.length>64||!v.withdrawn.every(pos)))||
      !Array.isArray(v.events)||v.events.length>64||!v.events.every(record))return false;
    const validList=(rows:unknown,native?:boolean,seq=0)=>Array.isArray(rows)&&rows.length<=64&&rows.every(record)&&
      new Set(rows.map(e=>e.id)).size===rows.length&&rows.every(e=>
      uint(e.id)&&(e.kind==='iceberg'||e.kind==='sweep'||e.kind==='stop')&&side(e.side)&&pos(e.ms)&&pos(e.end)&&e.end>=e.ms&&
      pos(e.lo)&&pos(e.hi)&&e.hi>=e.lo&&pos(e.qty)&&[e.orders,e.fills,e.hidden,e.refreshes].every(uint)&&
      typeof e.priority==='boolean'&&(e.native==null||typeof e.native==='boolean')&&
      (e.stopTagged===undefined||e.stopTagged===true&&e.kind==='sweep'&&native===undefined)&&
      (e.crossed===undefined||e.crossed===true&&e.kind==='stop'&&e.native===true&&native===undefined)&&
      (e.clockShift===undefined||typeof e.clockShift==='number'&&Number.isSafeInteger(e.clockShift)&&
        Math.abs(e.clockShift)<=1500&&e.kind==='sweep'&&e.native===true&&native===undefined)&&
      (native===undefined||e.native===native&&e.id>0&&e.id<=seq));
    const a=v.audit;
    function validLinks(links:unknown,raw:unknown,native:unknown){
      if(links===undefined)return true;
      if(!Array.isArray(links)||links.length>64||!Array.isArray(raw)||!Array.isArray(native))return false;
      const left=new Set<number>(),right=new Set<number>();
      for(const pair of links){
        if(!Array.isArray(pair)||pair.length!==2||!pair.every(pos))return false;
        const [l,r]=pair,x=raw.find(e=>e.id===l),y=native.find(e=>e.id===r);
        if(left.has(l)||right.has(r)||x?.kind!=='sweep'||y?.kind!=='sweep'||x.side!==y.side||Math.abs(x.end-y.end)>1500)return false;
        left.add(l);right.add(r);
      }
      return true;
    }
    return validList(v.events)&&(a===undefined||record(a)&&uint(a.at)&&uint(a.rawSeq)&&uint(a.nativeSeq)&&
      validList(a.raw,false,a.rawSeq)&&validList(a.native,true,a.nativeSeq)&&
      validLinks(a.sweepLinks,a.raw,a.native)&&
      (a.sweepLabels===undefined||Array.isArray(a.sweepLabels)&&a.sweepLabels.length<=64&&
        a.sweepLabels.every(pair=>Array.isArray(pair)&&pair.length===2&&pos(pair[0])&&uint(pair[1])&&pair[1]<=7)));
  }
  const event=(v:unknown)=>Array.isArray(v)&&v.length===5&&uint(v[0])&&typeof v[1]==='string'&&
    ['新增','加量','成交配對','未配對減量','冰山候選','快速撤量候選','吸收候選'].includes(v[1])&&pos(v[2])&&pos(v[3])&&side(v[4]);
  if(!record(value)||typeof value.symbol!=='string'||!value.symbol.startsWith(root)||
    !/^(ES|NQ)[HMUZ]\d{1,2}$/.test(value.symbol)||!uint(value.epoch)||!uint(value.limit)||
    typeof value.connection!=='string'||typeof value.system!=='string'||typeof value.engine!=='string'||
    typeof value.stopped!=='boolean'||(value.status!==undefined&&typeof value.status!=='string'))return false;
  if(value.evicted!==undefined&&(!Array.isArray(value.evicted)||value.evicted.length!==3||
    !value.evicted.every(uint)||value.evicted[0]%86400000!==0))return false;
  if(value.totals!==undefined&&(!Array.isArray(value.totals)||value.totals.length!==8||
    !value.totals.every(uint)||value.totals[4]%86400000!==0||
    [1,2,3].some(i=>(value.totals as number[])[i+4]>(value.totals as number[])[i])))return false;
  if(value.heatLost!==undefined&&typeof value.heatLost!=='boolean')return false;
  if(value.peaks!==undefined&&(!Array.isArray(value.peaks)||value.peaks.length>16384||
    !value.peaks.every(v=>Array.isArray(v)&&v.length===3&&pos(v[0])&&side(v[1])&&pos(v[2]))))return false;
  if(value.rows===undefined)return value.ticks===undefined;
  const {rows,ticks,bbo,events,signals,cursor,seen,clocks}=value;
  if(value.chartMs!==undefined&&!pos(value.chartMs))return false;
  if((value.orderMs!==undefined||value.depthMs!==undefined)&&
    (!pos(value.chartMs)||!uint(value.orderMs)||!pos(value.depthMs)||value.depthMs>value.chartMs||
      seen!==Math.min(value.orderMs,value.depthMs)/1000))return false;
  if(clocks!==undefined&&(!Array.isArray(ticks)||!Array.isArray(clocks)||clocks.length!==ticks.length||
    !clocks.every((v,i)=>Array.isArray(v)&&v.length===2&&uint(v[0])&&uint(v[1])&&
      (v[1]===0?v[0]===0:Array.isArray(ticks[i])&&Math.floor(v[1]/1000)===ticks[i][1]&&
       (!v[0]||v[0]>=v[1]-5000000&&v[0]<=v[1]+250000)))))return false;
  return uint(cursor)&&uint(value.gaps)&&uint(value.pairs)&&typeof value.image==='boolean'&&
    typeof seen==='number'&&Number.isFinite(seen)&&seen>=0&&record(bbo)&&[bbo.B,bbo.A].every(n=>n===undefined||pos(n))&&
    Array.isArray(rows)&&rows.every(validRow)&&
    Array.isArray(ticks)&&ticks.length<=60000&&ticks.every((v,i)=>Array.isArray(v)&&v.length===5&&pos(v[0])&&
      v[0]===cursor-ticks.length+i+1&&pos(v[1])&&pos(v[2])&&pos(v[3])&&(v[4]==='N'||side(v[4])))&&
    Array.isArray(events)&&events.length<=30&&events.every(event)&&Array.isArray(signals)&&signals.length<=64&&signals.every(event)&&validMbo(value.mbo);
}
// This entry point is injected only into the local, same-origin Rithmic desk.
// The session runner loads the same validation, continuity and audit code without a DOM.
const ritAuditOnly=typeof document==='undefined';
const ritToken=ritAuditOnly?'':location.hash.slice(1);
if(!ritAuditOnly)history.replaceState(null,'','/');
let ritWorker:Worker|undefined,ritReconnects=0,ritMissed=0,ritOverWindow=0;
// Keep the last applied sequence across transport resets, independently of the displayed tail.
let ritContinuity:{symbol:string,epoch:number,cursor:number}|undefined;
const ritTimings={push:[] as number[],apply:[] as number[],frame:[] as number[],ack:[] as number[],age:[] as number[],total:[] as number[]};
let ritPaintPending=false,ritBreak=0,ritResume=0,ritLastSeen=0,ritHeatLoss=0,ritEvicted=0,ritHeatRev=0,ritHeatCut=false;
function ritSample(values:number[],n:number){
  if(!Number.isFinite(n)||n<0)return;
  values.push(n);if(values.length>256)values.shift();
}
function ritPercentiles(values:number[]){
  if(!values.length)return '—';
  const a=values.slice().sort((a,b)=>a-b);
  return [.5,.95,.99].map(p=>a[Math.ceil(a.length*p)-1].toFixed(1)).join(' / ');
}
function ritUtc(ms:number){return new Date(ms).toISOString().slice(5,19).replace('T',' ')}
function ritInterrupt(){
  if(ritLastSeen){ritBreak=ritLastSeen;ritResume=0;ritLastSeen=0}
}
const ritHeaders={Authorization:'Bearer '+ritToken};
const atasRoot=ritAuditOnly?(globalThis as {auditRoot?:string}).auditRoot:document.documentElement.dataset.atas;
let auditSymbol='';
const rit:RitState={rows:[],root:atasRoot||'ES',epoch:0,cursor:0,serial:0,frames:[],heatRows:0,selected:null,done:false,system:atasRoot?'ATAS X':'Rithmic',
  mbo:{events:[],stats:null,selected:null,key:'',rev:0}};
if(!ritAuditOnly){
document.body.classList.add('rit','dxMode');
if(atasRoot)$('source').replaceChildren(new Option(atasRoot+' · ATAS X',atasRoot));
else $('source').replaceChildren(new Option('ES · Rithmic','ES'),new Option('NQ · Rithmic','NQ'));
$('source').onchange=()=>ritSelect();
$('pending').insertAdjacentHTML('beforebegin','<div id="ritFeed"><strong id="ritStatus" role="status">本機連線中</strong><span id="ritInfo"></span><label><input id="ritShow" type="checkbox" checked> 掛單熱圖</label><button id="ritStop">中斷連線</button></div>');
document.body.insertAdjacentHTML('beforeend',`<aside id="ritBook">
<h3>委託簿 <small>掛量單位 · 口</small></h3>
<div id="ritPlayer" hidden>
<div><strong>離線回放</strong><span id="ritProgress"></span></div>
<button data-op="restart">回到起點</button><button id="ritPlay" data-op="play">播放</button><button data-op="step">單步</button>
<select id="ritSpeed" aria-label="回放速度"><option value="slow">0.25×</option><option value="normal" selected>1×</option><option value="fast">4×</option></select>
<div><label>起點後 <input id="ritSeek" type="number" min="0" step="0.001" value="0"> 秒</label><button id="ritJump">跳轉並暫停</button></div>
<small id="ritWarning" role="status"></small></div>
<div id="ritCount"></div>
<details id="ritHealth" open><summary>效能監控 <small id="ritCharts"></small></summary><div id="ritPerf"></div></details>
<div style="display:grid;grid-template-columns:1fr 1.2fr 1fr .75fr;text-align:right;padding:3px 6px"><span>買量</span><span>價格</span><span>賣量</span><span>筆數</span></div>
<div id="ritLevels"></div><div id="ritQueue">選取價位查看排隊順序</div>
<div id="ritSignals"></div><h3>逐單事件 <small>UTC · 價格 · 口數</small></h3><div id="ritEvents"></div>
<div id="ritNote">筆數只在逐單量與價位掛量吻合時顯示。成交配對以同價、同方向的委託 ID 和數量核對。冰山、快速撤量及吸收均為行為候選。<br>明細保留最近 60,000 筆。CVD 從本段首筆累計，缺少的時段不補零。熱圖僅取樣本頁可見期間。未提供歷史回補。</div></aside>`);
if(atasRoot)document.getElementById('ritNote')!.textContent='依 ATAS X 逐筆委託加總，順位完整時顯示前 8 筆。成交依被動單 ID、價位、方向及數量配對。未配對減量不代表撤單。RT 依委託來源時間判斷，成交使用本機接收時間。明細保留最近 60,000 筆，CVD 從本段首筆累計，斷線後重新建簿，無歷史回補。圖上空心箭頭、虛線菱形或帶 ? 者為候選。候選停損連鎖僅依成交推測，未證實為停損委託。';
if(atasRoot)$('ritSignals').insertAdjacentHTML('beforebegin',`<section id="ritMbo" aria-label="MBO 事件">
<h3>MBO 事件 <small>無標註的冰山、停損為候選</small></h3>
<div id="ritMboKinds">
<label data-kind="iceberg" title="同價、同一被動委託 ID 有成交與補量，或由 ATAS 標註"><input id="ritIceOn" type="checkbox" checked>冰山<b id="ritIceN"></b></label>
<label data-kind="sweep" title="同一主動委託 ID 跨價成交，或由 ATAS 標註"><input id="ritSweepOn" type="checkbox" checked>掃單<b id="ritSweepN"></b></label>
<label data-kind="stop" title="100 ms 內至少 100 口、2 跳，多個主動 ID 連續穿價的推測，或由 ATAS 標註"><input id="ritChainOn" type="checkbox" checked>停損連鎖<b id="ritChainN"></b></label></div>
<div id="ritCover"></div>
<details id="ritAudit" open><summary>即時比對 <small>近 15 分鐘</small></summary>
<div><select id="ritAuditPair" aria-label="提示來源與參照">
<option value="raw">MBP 對照本機 MBO</option><option value="native">MBP 對照 ATAS</option>
<option value="local">本機 MBO 對照 ATAS</option>
${atasRoot==='NQ'?'<option value="versions">新舊 MBP 掃單對照 ATAS</option><option value="grades">掃單可信度對照 ATAS</option>':''}</select><button id="ritAuditClear">重新統計</button></div>
<small id="ritAuditStatus">等待逐筆更新</small><div id="ritAuditRows"></div>
<label><input type="checkbox" id="ritAuditCounts"> 顯示未配對與漏報筆數</label>
<small>同類、同向、價區重疊，時間相差最多 250 ms，每筆只配一次。「價量」另要求掃單上下價及口數都相同。比率代表與參照的吻合程度。停損與冰山仍屬推估。僅本機記憶體，斷線清零。</small>
</details><div id="ritMboNone"></div><div id="ritMboList"></div><div id="ritMboDetail" hidden></div></section>`);
document.getElementById('ritBook')!.insertBefore($('scenarioPanel'),document.getElementById('ritHealth'));
livePanel.open(atasRoot?'ATAS X · MBO':'Rithmic',1,!atasRoot);
}
// This is a separate, opt-in, local NQ session. No private rows enter Pages.
if(!ritAuditOnly&&atasRoot==='NQ'&&document.querySelector?.('meta[name="nq-study"]')){
  const study=document.createElement('details'),heading=document.createElement('summary');
  const body=document.createElement('div');
  heading.textContent='掃單後的方向 · 本機累計';
  study.open=true;study.append(heading,body);
  document.getElementById('ritAudit')!.before(study);
  type Row={symbol:string;kind:string;name:string;n:number;wins:number;sum:number;skipped:number;
    excluded:number;pending:number;lag:number;lead:number};
  const labels:Record<string,string>={prediction:'補量判讀',price:'近一秒價格',original:'近期聯合訊號',
    atas:'跟隨 ATAS 掃單',pairedModel:'配對 · 補量',pairedAtas:'配對 · 跟隨'};
  const line=(value:string)=>{
    const el=document.createElement('div');el.textContent=value;el.style.margin='5px 0';body.append(el);
  };
  async function refreshStudy(){
    try{
      const res=await fetch('/sweep-study',{headers:ritHeaders,cache:'no-store',signal:AbortSignal.timeout(3000)});
      if(!res.ok)throw Error();
      const data=await res.json();
      body.replaceChildren();
      if(!data)line('正在讀取本機統計');
      else if(data.error)line('驗證或統計讀取失敗，請檢查終端機');
      else{
        line('500 ms 觀察 · 30 秒後中價 · '+ritUtc(data.at)+' UTC');
        if(Date.now()-data.at>65000)line('統計暫停更新');
        const rows:Row[]=data.rows.filter((x:Row)=>x.kind==='sweep'&&x.symbol===rit.feed?.symbol);
        const last=data.latest;
        if(last&&last.symbol===rit.feed?.symbol){
          const pct=(n:number|null)=>n===null?'—':Math.round(n*100)+'%';
          line('上次觀察 '+ritUtc(last.observed)+' UTC · '+last.reason);
          line('補回 '+pct(last.refill)+' · '+(last.speed===null?'—':last.speed.toFixed(1))+' 口/秒 · 推動效率 '+pct(last.efficiency));
        }
        if(!rows.length)line('等待此合約的掃單樣本');
        for(const r of rows){
          line(labels[r.name]+'　'+(r.n?r.wins+'/'+r.n+' 同向 · '+(r.sum/r.n).toFixed(1)+' 跳':'尚無已驗訊號'));
          if(r.name==='pairedModel'&&r.n)line('首次給出方向平均領先 '+Math.round(r.lead/r.n)+' ms（負數為落後）');
          if(r.name==='prediction')line('略過 '+r.skipped+' · 待驗 '+r.pending+' · 排除 '+r.excluded+
            (r.n?' · 實際平均 '+Math.round(r.lag/r.n)+' ms':''));
        }
        line('配對只算雙方有方向的樣本。跟隨掃單是假設，非 ATAS 預測。未計成本。');
      }
    }catch{body.textContent='暫時無法讀取本機驗證結果'}
    if(!rit.done)setTimeout(refreshStudy,10000);
  }
  void refreshStudy();
}
let ritAudit:AtasAudit|undefined;
let ritHeld:AtasAudit|undefined;
let ritBaseline:AtasBaseline|undefined;
let ritRecovery:{first:number;last:number;seen:number}|undefined;
// Prints that arrived while only the chart depth was late. Resuming needs every one of them.
// They follow a break, and scoring restarts after them.
let ritKept:{ticks:RitTick[];clocks:[number,number][]}={ticks:[],clocks:[]};
// Fixed counters only. No provider strings or market data in the session log.
const ritAuditHealth={starts:0,holds:0,resumed:0,restored:0,partialRestores:0,epoch:0,transport:0,stale:0,depth:0,
  sequence:0,clock:0,capacity:0,manual:0,missing:0,unstable:0,lastReset:'',waiting:false,
  gateway:'waiting',lastLoss:'',chartWatch:0,chartPush:0,holdTimeout:0,carried:0,
  lastDelay:'',frameAgeMs:0,chartAgeMs:0,sourceAgeMs:null as number|null};
type AuditReset='epoch'|'transport'|'stale'|'depth'|'sequence'|'clock'|'capacity'|'manual'|'missing';
function clearRitAudit(reason:string,cause:AuditReset='manual'){
  if(!atasRoot)return;
  if(cause==='manual'||cause==='clock'||cause==='sequence'||cause==='capacity')ritBaseline=undefined;
  else if(ritAudit||ritHeld)ritBaseline=(ritAudit??ritHeld)?.baseline();
  if(ritAudit||ritHeld){ritAuditHealth[cause]++;ritAuditHealth.lastReset=cause}
  if(ritRecovery?.first)ritAuditHealth.unstable++;
  ritAuditHealth.waiting=cause!=='manual'&&(ritAuditHealth.waiting||
    cause==='transport'||cause==='stale'||cause==='depth'||cause==='clock'||cause==='missing'||
    (cause==='epoch'&&ritAuditHealth.starts>0));
  ritRecovery=ritAuditHealth.waiting?{first:0,last:0,seen:0}:undefined;
  ritAudit=ritHeld=undefined;
  ritKept={ticks:[],clocks:[]};
  if(ritAuditOnly)return;
  $('ritAuditStatus').textContent=reason;
  $('ritAuditRows').replaceChildren();
}
if(atasRoot&&!ritAuditOnly){
  $('ritAuditClear').onclick=()=>clearRitAudit('已重設，等待下一批行情');
  $('ritAuditPair').onchange=()=>ritAudit?.render(true);
  $('ritAuditCounts').onchange=()=>ritAudit?.render(true);
}
async function ritControl(op:string){
  try{
    const res=await fetch('/player/'+op,{method:'POST',headers:ritHeaders,signal:AbortSignal.timeout(2500)});
    if(!res.ok)throw Error();
  }catch{$('ritStatus').textContent='回放控制未成功'}
}
if(!ritAuditOnly){
$('ritPlayer').onclick=e=>{
  const op=(e.target as HTMLElement).closest('button')?.dataset.op;
  if(op)void ritControl(op);
};
$('ritJump').onclick=()=>{
  const el=$('ritSeek');
  if(!Number.isFinite(el.valueAsNumber)||!el.reportValidity())return;
  void ritControl('seek-'+Math.round(el.valueAsNumber*1000));
};
$('ritSpeed').onchange=()=>void ritControl($('ritSpeed').value);
}
function ritMetrics(d:RitSession,arrival:number){
  const st=d.stats,p=d.player;
  $('ritPlayer').hidden=!p;
  if(p){
    $('ritProgress').textContent=p.at.toLocaleString()+' / '+p.total.toLocaleString()+' 步';
    $('ritPlay').dataset.op=p.playing?'pause':'play';
    $('ritPlay').textContent=p.playing?'暫停':'播放';
    $('ritPlay').disabled=p.at===p.total||!!p.seeking;
    $('ritJump').disabled=$('ritSeek').disabled=p.duration==null||!!p.seeking;
    $('ritSeek').max=String(Math.floor((p.duration??0)*1000)/1000);
    $('ritWarning').textContent=[p.seeking?'正在定位…':'可跳至 '+$('ritSeek').max+' 秒',p.note].filter(Boolean).join(' · ');
    $('ritSpeed').value=p.rate===4?'fast':p.rate===1?'normal':'slow';
  }
  if(!st||!d.sent)return;
  ritSample(ritTimings.push,arrival-d.sent);
  if(st.ackUs!=null)ritSample(ritTimings.ack,st.ackUs/1000);
  if(st.oldestUs!=null&&!st.lowerBound)ritSample(ritTimings.age,st.oldestUs/1000);
  if(st.lowerBound)ritOverWindow++;
  const t=d.totals,f=rit.frames;
  const lines=[
    'MBO 待快照 '+st.pending+' 筆 · 本批 '+st.batch+' 包',
    'P50 / P95 / P99　閘道 μs',
    '等鎖 '+(st.waitUs?.join(' / ')??'—')+' · 處理 '+(st.engineUs?.join(' / ')??(st.p99==null?'—':'P99 '+st.p99)),
    'P50 / P95 / P99　推送與畫面 ms',
    '批內最舊包 '+ritPercentiles(ritTimings.age)+(st.lowerBound?'（本批超出量測窗）':'')+' · ACK '+ritPercentiles(ritTimings.ack),
    '推送 '+ritPercentiles(ritTimings.push)+' · 套用 '+ritPercentiles(ritTimings.apply),
    '套用後至下幀（估計） '+ritPercentiles(ritTimings.frame),
    '最舊包至下幀（估計） '+ritPercentiles(ritTimings.total),
    ...(ritOverWindow?['累計 '+ritOverWindow+' 批超出量測窗，未計入最舊包延遲']:[]),
    'CPU '+(st.cpu==null?'—':st.cpu.toFixed(1)+'%')+' · RSS '+(st.rss==null?'—':(st.rss/1024).toFixed(1)+' MiB')+' · 峰值 '+(st.peakRss?(st.peakRss/1024).toFixed(1)+' MiB':'—'),
    '已收 '+st.received.toLocaleString()+' 包 · 推送重連 '+ritReconnects+' 次 · 成交明細缺口 '+ritMissed+' 筆',
    ...(ritBreak?['中斷 '+ritUtc(ritBreak)+' → '+(ritResume?ritUtc(ritResume):'等待恢復')+' UTC · 期間深度未知']:[]),
    ...(t?.[0]?['本段自 '+ritUtc(t[0])+' UTC · '+(t[1]+t[2]+t[3])+' 口 · CVD '+(t[1]-t[2])+' · 未分類 '+t[3],
      '當日已收（UTC） '+(t[5]+t[6]+t[7])+' 口 · CVD '+(t[5]-t[6])+' · 未分類 '+t[7]]:[]),
    '熱圖 '+(f.length?ritUtc(f[0].ms)+' → '+ritUtc(f.at(-1)!.ms)+' UTC':'等待取樣'),
    (atasRoot?'250 ms 取樣':'按推送取樣')+' · '+(d.peaks?'批內峰值':'快照')+' · 缺口 '+ritHeatLoss+' · 淘汰 '+ritEvicted+' 幀',
    st.record==='on'?'● 本機錄製中 · 待寫 '+(st.writeBytes/1024).toFixed(1)+' KiB':st.record==='error'?'錄製失敗 · 檔案不完整':st.record==='capped'?'錄製已達分檔上限，停止寫入':'錄製關閉'
  ];
  $('ritPerf').textContent=lines.join('\n');
  $('ritPerf').classList.toggle('fault',st.record==='error'||st.record==='capped');
  $('ritCharts').textContent='WS · '+(typeof gridRenderer==='undefined'?'Canvas':gridRenderer.name);
}
if(!ritAuditOnly){
$('ritShow').onchange=()=>{if(stocked)paintFootprint()};
$('ritLevels').onclick=e=>{const el=(e.target as Element).closest<HTMLElement>('button');if(el){
  if(atasRoot){$('ritLevels').querySelector('.sel')?.classList.remove('sel');el.classList.add('sel')}
  rit.selected=Number(el.dataset.price);ritQueue()}};
}
function ritQueue(){
  const row=rit.rows?.find(v=>v[0]===rit.selected);
  $('ritQueue').textContent=rit.selected==null?'選取價位查看排隊順序':
    fmt(rit.selected)+' · '+(!row?'已離開可見深度':!row[4]?'暫無已核對的排隊資料':'前 '+row[4].length+' 筆（口）  '+row[4].join(' → '));
}
// ATAS X lists the whole book, over 1,000 prices. Keep one button per price and touch only what changed,
// so scroll position, focus and a click in progress survive every push.
const ritCells=new Map<number,RitCell>();
function ritLadder(rows:RitRow[],max:number){
  const node=$('ritLevels'),first=!ritCells.size,prices=new Set(rows.map(v=>v[0]));
  for(const [p,cell] of ritCells)if(!prices.has(p)){cell.el.remove();ritCells.delete(p)}
  let next=node.firstElementChild,bid:HTMLElement|undefined;
  for(const [p,s,q,n] of rows){
    let cell=ritCells.get(p);
    if(!cell){
      const el=document.createElement('button');
      el.dataset.price=String(p);el.className=p===rit.selected?'sel':'';
      el.innerHTML='<span class="green"></span><b>'+fmt(p)+'</b><span class="red"></span><span></span>';
      ritCells.set(p,cell={el});
    }
    const el=cell.el,buy=s==='B',flip=cell.side!==s,bar=Math.round(q/max*1000)/10;
    if(el===next)next=next.nextElementSibling;else node.insertBefore(el,next);
    if(buy)bid??=el;
    if(flip||cell.qty!==q){el.children[0].textContent=buy?String(q):'';el.children[2].textContent=buy?'':String(q)}
    if(cell.count!==n)el.children[3].textContent=String(n??'—');
    if(flip||cell.bar!==bar)el.style.backgroundImage='linear-gradient(to '+(buy?'right,#206f6255 ':'left,#a43b5155 ')+bar+'%,transparent 0)';
    cell.side=s;cell.qty=q;cell.count=n;cell.bar=bar;
  }
  // Measured, because a rounded row height drifts by several screens over this many prices.
  if(first&&bid)node.scrollTop=Math.max(0,bid.offsetTop-node.offsetTop-node.clientHeight/2);
}
function ritReset(symbol:string,cause:AuditReset='manual'){
  clearRitAudit('等待逐筆更新',cause);
  for(const a of Object.values(ritTimings))a.length=0;
  ritHeatCut=ritPaintPending=false;ritHeatRev=ritEvicted=0;
  if(ritAuditOnly){auditSymbol=symbol;rit.feed=undefined;rit.cursor=0;return}
  livePanel.clear();
  sceneGaps=undefined;
  $('ritPerf').textContent='';
  if(atasRoot)$('source').selectedOptions[0].textContent=symbol+' · ATAS X · 等待行情';
  resetFootprint();rit.frames=[];rit.heatRows=0;rit.rows=[];rit.cursor=0;$('ritLevels')._rows=null;rit.selected=null;
  rit.feed=undefined;ritCells.clear();
  Object.assign(rit.mbo,{events:[],stats:null,selected:null,key:''});ritMboView();
  layers.series=new Map();layers.dist=layers.fixed=null;cvdAnchor=null;
  r={rit:true,ritHeat,...(atasRoot?{ritMarks}:{}),dxSymbol:symbol,dxTick:.25,trades:[],time:0,start:0,bbo:{},revision:0,volume:0,cvd:0};
  for(const k of ['ritLevels','ritEvents','ritSignals','ritCount','ritInfo','coreLast'] as const)$(k).textContent='';
  ritQueue();display(false,'等待有效成交 · 委託簿可獨立接收');
  $('mode').textContent=rit.system+' · 暫時未接入數據';
  $('ritStatus').textContent='連線中';
}
function ritSelect(){
  saveDesk();stocked=false;
  if(!coreMode())$('coreToggle').click();
  clearTimeout(rit.timer);
  rit.root=$('source').value;
  livePanel.instrument(rit.root);
  ritContinuity=undefined;ritOverWindow=0;
  rit.epoch=0;
  ritReset(rit.root);
  ritWorker?.terminate();ritBreak=ritResume=ritLastSeen=ritHeatLoss=ritMissed=ritReconnects=0;ritConnect(++rit.serial);
}
function ritCollectHeat(d:RitDepth,ms:number,recent:boolean,max:number){
  const prev=rit.frames.at(-1);
  if(d.heatLost||document.hidden||!recent||!d.image||!d.rows.length||prev&&ms<prev.ms){
    if(!ritHeatCut&&prev){prev.cut=true;ritHeatLoss++;ritHeatRev++}
    ritHeatCut=true;
    if(document.hidden||!recent||!d.image||!d.rows.length||prev&&ms<prev.ms)return;
  }
  const take=!prev||ritHeatCut||ms-prev.ms>=(atasRoot?250:1);
  if(take){
    if(d.rows.length>250000){ritHeatLoss++;ritHeatCut=true;return}
    rit.frames.push({ms,rows:d.rows.map(([p,s,q])=>[p,s,q]),max,spikes:new Map()});
    rit.heatRows+=d.rows.length;
  }
  const f=rit.frames.at(-1)!;
  if(!ritHeatCut&&d.peaks?.length){
    for(const v of d.peaks){
      const key=v[1]==='B'?v[0]:-v[0],prior=f.spikes.get(key);
      if(prior&&prior[2]>=v[2])continue;
      if(!prior){
        if(f.spikes.size>=16384||f.rows.length+f.spikes.size>=250000){ritHeatLoss++;f.cut=true;break}
        rit.heatRows++;
      }
      f.spikes.set(key,v);ritHeatRev++;
    }
  }
  ritHeatCut=false;
  while(rit.frames.length>1800||rit.heatRows>250000){
    const old=rit.frames.shift()!;rit.heatRows-=old.rows.length+old.spikes.size;ritEvicted++;
  }
}
function ritHeat(c:Ctx,g:PlotView){
  if(!$('ritShow').checked||!rit.frames.length)return;
  const {x,y,span,step,bottom,edge,grid}=g;
  c.save();c.beginPath();c.rect(0,0,edge,bottom);c.clip();
  gridRenderer.begin(c);
  const peaks=new Map<number,[number,Side,number]>();
  for(let i=0;i<rit.frames.length;i++){
    let f=rit.frames[i],max=f.max;
    if(i+1<rit.frames.length&&x(rit.frames[i+1].ms/span)<0)continue;
    const a=Math.floor(x(f.ms/span));
    if(a>=edge)break;
    peaks.clear();
    const firstFrame=i;
    // Keep the peak at each price if multiple samples share a screen column.
    for(;;){
      for(const row of f.rows)if((peaks.get(row[0])?.[2]??0)<=row[2])peaks.set(row[0],row);
      if(i+1===rit.frames.length||Math.floor(x(rit.frames[i+1].ms/span))!==a)break;
      f=rit.frames[++i];max=Math.max(max,f.max);
    }
    const b=Math.floor(x((f.cut?f.ms:Math.min(f.ms+1800,rit.frames[i+1]?.ms??f.ms))/span));
    if(b<0)continue;
    for(const [p,s,q] of peaks.values()){
      const v=Math.sqrt(q/max),top=y(Math.floor(p/grid)*grid)-step/2;
      if(top>bottom||top<-step)continue;
      gridRenderer.rect(a,top,Math.max(1,b-a),Math.max(1,step-.6),v>.85?'#fba135':s==='B'?'#24c2b8':'#ff6874',v>.85?.38:.07+v*.21);
    }
    // A peak marks a sample bucket only. Never extend it as standing liquidity.
    for(let j=firstFrame;j<=i;j++)for(const [p,s,q] of rit.frames[j].spikes.values()){
      const top=y(Math.floor(p/grid)*grid)-step/2;
      if(top>bottom||top<-step||q<=(peaks.get(p)?.[2]??0))continue;
      gridRenderer.rect(a,top,1,Math.max(1,step-.6),q>=max?'#fba135':s==='B'?'#24c2b8':'#ff6874',.69);
    }
  }
  gridRenderer.flush('heat');
  c.restore();
}
// ---- ATAS X MBO events ----
// Only an ATAS label or one aggressor ID is conclusive. Everything else stays a candidate in the text and on the chart.
const mboKinds={
  iceberg:{on:'ritIceOn',n:'ritIceN',mark:'冰',color:'#70caff',name:'冰山',guess:'冰山候選'},
  sweep:{on:'ritSweepOn',n:'ritSweepN',mark:'掃',color:'#c1a0ff',name:'主動掃單',guess:'主動掃單'},
  stop:{on:'ritChainOn',n:'ritChainN',mark:'停',color:'#f2b569',name:'停損',guess:'停損連鎖候選'}
} as const;
const mboSure=(e:RitMboEvent)=>!!e.native||e.kind==='sweep';
const mboName=(e:RitMboEvent)=>e.stopTagged?'停損掃單':e.crossed?'停損含掃單':mboKinds[e.kind][e.native?'name':'guess'];
const mboSide=(e:RitMboEvent)=>(e.kind==='iceberg'?'被動':'主動')+sideName(e.side);
const mboPath=(e:RitMboEvent)=>e.lo===e.hi?fmt(e.lo):e.side==='B'?fmt(e.lo)+'→'+fmt(e.hi):fmt(e.hi)+'→'+fmt(e.lo);
const mboShown=()=>rit.mbo.events.filter(e=>$(mboKinds[e.kind].on).checked);
const mboNodes=new Map<number,HTMLButtonElement>();
function ritMboMerge({mbo:m,rows}:RitDepth){
  if(!m)return;
  const own=rit.mbo,key=JSON.stringify([m.events,m.withdrawn]);
  own.stats=m;
  // While the book settles, the gateway withholds rows and events alike. Past events still stand.
  if(key===own.key||!rows.length)return ritMboStatus();
  own.key=key;own.rev++;
  // A full list has dropped older events that the chart can still show. A shorter one is complete.
  const all=new Map(m.events.length<64&&!m.withdrawn?.length?[]:own.events.map(e=>[e.id,e]));
  for(const id of m.withdrawn??[])all.delete(id);
  for(const e of m.events)all.set(e.id,e);
  // Labels carry the source clock, prints the local one, so allow a second before the first print.
  own.events=[...all.values()].filter(e=>e.end>=(r.start||0)-1000).sort((a,b)=>b.id-a.id).slice(0,500);
  ritMboView();
}
function ritMboStatus(){
  const {stats,events}=rit.mbo,none=!stats?.active,labels=stats?.annotated;
  const put=(id:'ritCover'|'ritMboNone'|typeof mboKinds[RitMboKind]['n'],text:string)=>{if($(id).textContent!==text)$(id).textContent=text};
  for(const kind of Object.keys(mboKinds) as RitMboKind[]){
    const n=events.filter(e=>e.kind===kind).length;
    // Without aggressor IDs or labels a zero would claim more than the feed can show.
    put(mboKinds[kind].n,!stats||!n&&(!stats.prints||none&&!labels&&kind!=='iceberg')?'—':String(n));
  }
  const ratio=stats?'（'+num(stats.active)+' / '+num(stats.prints)+' 筆）':'';
  put('ritCover',!stats?.prints&&!labels?'':(!stats!.prints?'尚無成交':none?'成交未附主動 ID'+ratio+(labels?'，掃單與停損只列 ATAS 標註':'，無法判定掃單與停損連鎖'):
    stats!.active<stats!.prints?'主動 ID '+Math.floor(stats!.active/stats!.prints*1000)/10+'%'+ratio+'，缺 ID 的成交不納入推算':'成交皆附主動 ID'+ratio)+
    (labels==null?'':' · ATAS 已分類 '+num(labels)+' 筆')+
    (stats?.flagged&&labels?'（掃單 '+num(stats.flagged[1])+' 筆、停損 '+num(stats.flagged[2])+' 筆）':'')+
    (stats?.provider===-1?' · ATAS 分類訂閱失敗，僅本機推算':stats?.provider===0&&!labels?' · 暫無 ATAS 分類，僅本機推算':'')+
    (stats?.flagged?.[0]?' · 冰山更新 '+num(stats.flagged[0])+' 次':''));
  const on=(Object.keys(mboKinds) as RitMboKind[]).filter(k=>$(mboKinds[k].on).checked);
  put('ritMboNone',mboShown().length?'':!on.length?'三種事件均已關閉':!stats?'本段尚未收到 MBO 事件資料':!stats.prints?'等待本段首筆成交':
    none&&!labels&&!on.includes('iceberg')?'缺主動 ID，所選事件無法判定':'目前沒有符合條件的事件，不代表市場上未發生');
}
// Keep one button per event, so a click, the focus and the scroll position survive updates.
function ritMboView(){
  if(!atasRoot)return;
  const own=rit.mbo,node=$('ritMboList'),shown=mboShown(),rows=shown.slice(0,64),ids=new Set(rows.map(e=>e.id));
  const chosen=shown.find(e=>e.id===own.selected);
  own.selected=chosen?.id??null;
  ritMboStatus();
  for(const [id,el] of mboNodes)if(!ids.has(id)){el.remove();mboNodes.delete(id)}
  let next=node.firstElementChild;
  for(const e of rows){
    let el=mboNodes.get(e.id);
    if(!el){
      el=document.createElement('button');el.dataset.id=String(e.id);el.dataset.kind=e.kind;
      el.innerHTML='<b></b><span class="'+tag(e.side)+'"></span><span></span><span></span><span></span><span></span>';
      mboNodes.set(e.id,el);
    }
    const cells=[mboName(e),mboSide(e),mboPath(e),stamp(e.ms),e.stopTagged?'停損標註':e.native?'ATAS 標註':e.kind==='iceberg'?'補量 '+e.refreshes+' 次':'跨 '+(e.hi-e.lo)+' 跳',qty(e.qty)+' 口'];
    for(const [i,text] of cells.entries())if(el.children[i].textContent!==text)el.children[i].textContent=text;
    el.setAttribute('aria-pressed',String(e===chosen));
    if(el===next)next=next.nextElementSibling;else node.insertBefore(el,next);
  }
  const box=$('ritMboDetail');
  box.hidden=!chosen;
  if(chosen){box.dataset.kind=chosen.kind;box.innerHTML=mboEvidence(chosen)}
}
function mboEvidence(e:RitMboEvent){
  const ice=e.kind==='iceberg',facts=[
    ['時間',precise(e.ms)+(e.end>e.ms?' – '+precise(e.end):'')],
    [ice?'價位':'路徑',mboPath(e)+(e.hi>e.lo?' · '+(e.hi-e.lo)+' 跳':'')],
    ['成交',qty(e.qty)+' 口'+(e.fills?' · '+num(e.fills)+' 筆':'')]];
  if(ice)facts.push(['補量',(e.refreshes?num(e.refreshes)+' 次':'次數未提供')+' · '+(e.priority?'有順位刷新':'未見順位刷新')],['隱藏',e.hidden?(e.native?'ATAS 回報 ':'推算至少 ')+qty(e.hidden)+' 口':'無法推算']);
  else if(e.kind==='stop'&&e.orders)facts.push(['主動單',num(e.orders)+' 筆不同 ID']);
  if(e.clockShift!=null)facts.push(['成交時間對齊','本機末筆較標註'+(e.clockShift===0?'同時':(e.clockShift>0?'晚 ':'早 ')+Math.abs(e.clockShift)+' ms')]);
  const why=e.stopTagged?'同一主動單跨價成交，ATAS 有停損標註。只計一次掃單，未另計停損連鎖。':
    e.crossed?'ATAS 的停損事件包含跨價掃單，成交量只計一次。':
    e.native?'由 ATAS 標註為'+mboKinds[e.kind].name+'，本頁未獨立核對。'+(e.kind==='stop'?'100 ms 內累計至少 100 口、跨至少 2 跳。':e.kind==='sweep'?'同一主動委託在 100 ms 內跨價成交。':'隱藏量至少 5 口。'):ice?'同價、同一被動委託 ID 成交後補量。'+(e.priority?'順位刷新支持此判斷，仍屬候選。':'缺少順位刷新，證據較弱。'):
    e.kind==='sweep'?'同一主動委託 ID 連續跨價成交。':'100 ms 內至少 100 口、跨 2 跳以上，由多個不同主動 ID 連續穿價。行情未標示停損委託，僅為推測。';
  return '<strong>'+mboName(e)+' · '+mboSide(e)+(e.native?' · ATAS 標註':'')+'</strong>'+facts.map(([k,v])=>'<div><span>'+k+'</span><b>'+v+'</b></div>').join('')+'<p>'+why+'</p>';
}
function ritMboPick(id:number|null,locate=false){
  rit.mbo.selected=id;ritMboView();
  const e=rit.mbo.events.find(v=>v.id===rit.mbo.selected),g=fp.g;
  if(e&&!locate)$('ritMboDetail').scrollIntoView({block:'nearest'});
  if(!stocked)return;
  if(e&&locate&&g){
    const m=mboTime(e)/g.span;
    if(m<g.left||m>g.right){setFpRight(m+g.edge/g.width/2,g.width);fp.mouse=null}
    if(g.y(e.hi)<0||g.y(e.lo)>g.bottom)fp.step=fp.centre=null;
  }
  paintFootprint();
}
if(atasRoot&&!ritAuditOnly){
  for(const k of Object.values(mboKinds))$(k.on).onchange=()=>{ritMboView();if(stocked)paintFootprint()};
  $('ritMboList').onclick=e=>{
    const el=(e.target as Element).closest<HTMLElement>('button');
    const id=Number(el?.dataset.id);
    if(el)ritMboPick(id===rit.mbo.selected?null:id,true);
  };
}
// An iceberg keeps trading, so its mark sits at the latest fill with a line back to the first.
const mboTime=(e:RitMboEvent)=>e.kind==='iceberg'?e.end:e.ms;
interface RitMark {e:RitMboEvent;items:RitMboEvent[];x:number;top:number;bottom:number;edge:number;tip:number;up:boolean}
// Marks sit on row borders at the traded time and price. Text appears only where it covers no bar, mark or other text.
function ritMarks(c:Ctx,g:PlotView){
  const {selected}=rit.mbo,marks:RitMark[]=[],half=g.compact?2:g.step/2;
  const level=(p:number)=>g.y(g.compact?p:Math.floor(p/g.grid)*g.grid);
  const [sell,buy]=fpPalettes[$('fpColors').selectedIndex];
  for(const e of mboShown().sort((a,b)=>+(b.id===selected)-+(a.id===selected))){
    if(e.end<g.from*g.span||e.ms>=(g.to+1)*g.span)continue;
    const x=g.x(mboTime(e)/g.span),top=level(e.hi)-half,bottom=level(e.lo)+half;
    if(bottom<0||top>g.bottom)continue;
    // Resting bids are marked below their price and offers above. Aggressors point the way they traded.
    const up=(e.side==='B')!==(e.kind==='iceberg'),edge=up?top:bottom;
    const near=marks.find(m=>m.e.kind===e.kind&&m.e.stopTagged===e.stopTagged&&m.e.crossed===e.crossed&&m.e.side===e.side&&Math.abs(m.x-x)<10&&Math.abs(m.edge-edge)<10);
    if(near){near.items.push(e);continue}
    // The line keeps the exact price. Only the symbol steps outward if a different event is already there.
    let tip=edge;
    while(marks.some(m=>Math.abs(m.x-x)<10&&Math.abs(m.tip-tip)<9))tip+=up?-9:9;
    marks.push({e,items:[e],x,top,bottom,edge,tip,up});
  }
  c.save();c.textAlign='center';c.textBaseline='middle';c.font='600 11px Menlo,Consolas,monospace';
  // Footprint numbers sit mid-row, so a vertical line shows only at the row borders there.
  const gaps=!g.compact&&g.step>=12;
  for(const {e,x,top,bottom,edge,tip,up} of [...marks].reverse()){
    const {color}=mboKinds[e.kind],sure=mboSure(e),ice=e.kind==='iceberg',d=up?-1:1;
    c.strokeStyle=color;c.lineWidth=e.id===selected?3:1.5;c.setLineDash(!ice&&gaps?[6,g.step-6]:sure?[]:[3,3]);c.lineDashOffset=!ice&&gaps?3:0;
    c.beginPath();
    if(ice){c.moveTo(Math.max(-9,Math.min(g.x(e.ms/g.span),x-9)),edge);c.lineTo(x,edge)}
    else{c.moveTo(x,up?bottom:top);c.lineTo(x,edge)}
    c.stroke();c.setLineDash([]);c.lineWidth=1.5;
    c.fillStyle=ice?(e.side==='B'?buy:sell):sure?color:'#0a121e';
    c.beginPath();
    if(ice){c.moveTo(x-5,tip);c.lineTo(x,tip-5);c.lineTo(x+5,tip);c.lineTo(x,tip+5)}
    else{c.moveTo(x-5,tip);c.lineTo(x+5,tip);c.lineTo(x,tip+d*(gaps?5:8))}
    c.closePath();c.fill();c.stroke();
  }
  type Box=[left:number,top:number,right:number,bottom:number];
  const taken:Box[]=marks.map(m=>[m.x-6,m.tip-8,m.x+6,m.tip+8]);
  for(const b of g.visible){
    const k=g.compact&&b.raw||b;
    taken.push([g.x(b.m),level(k.high)-half,g.x(b.m+1),level(k.low)+half]);
  }
  // The chosen event is placed first, then the largest.
  for(const {e,items,x,tip,up} of marks.sort((a,b)=>+(b.e.id===selected)-+(a.e.id===selected)||b.e.qty-a.e.qty)){
    if(x<0||x>g.edge)continue;
    const on=e.id===selected,{mark,color}=mboKinds[e.kind];
    const action=()=>{
      const list=[...items].sort((a,b)=>b.id-a.id);
      ritMboPick(list[list.findIndex(v=>v.id===rit.mbo.selected)+1]?.id??null);
    };
    focusDesk.state.targets.push({l:x-7,r:x+7,t:tip-(up?9:6),b:tip+(up?6:9),action});
    const text=on?mboName(e)+' '+mboSide(e)+' '+qty(e.qty)+(e.native?' · ATAS 標註':''):
      (e.stopTagged||e.crossed?'停掃':mark)+sideName(e.side)+(mboSure(e)?' ':'? ')+qty(e.qty)+(items.length>1?' +'+(items.length-1):'');
    const w=Math.ceil(c.measureText(text).width)+10,h=16,left=Math.max(2,Math.min(g.edge-w-2,x-w/2));
    const near=up?tip-10-h:tip+10;
    let y:number|undefined=[0,18,36].map(d=>near+(up?-d:d)).find(y=>y>=2&&y+h<=g.bottom-2&&!taken.some(b=>left<b[2]&&left+w>b[0]&&y<b[3]&&y+h>b[1]));
    if(y===undefined&&on)y=Math.max(2,Math.min(g.bottom-h-2,near));
    if(y===undefined)continue;
    taken.push([left,y,left+w,y+h]);
    g.labelBoxes?.push({x:left,y,w,h});
    c.fillStyle=on?color:'#0a121ee6';c.strokeStyle=color;c.lineWidth=1;
    c.beginPath();c.roundRect(left,y,w,h,3);c.fill();c.stroke();
    c.fillStyle=on?'#0a1526':color;c.fillText(text,left+w/2,y+h/2+.5);
    focusDesk.state.targets.push({l:left,r:left+w,t:y,b:y+h,action});
  }
  c.restore();
}
function ritTime(d:RitDepth,now:number){
  if(!ritAuditOnly&&!r.rit)return false;
  const freshBook=d.chartMs==null||(now-d.chartMs>=-250&&now-d.chartMs<500);
  const clocksOk=Math.max(d.orderMs??0,d.depthMs??0)<=now+250;
  const recent=atasRoot?!d.stopped&&clocksOk&&freshBook&&d.seen>0&&d.status==='逐筆更新'&&now-d.seen*1000>=-250&&now-d.seen*1000<3000:d.seen&&(!!d.player||now-d.seen*1000<5000);
  if(ritAuditOnly)return recent;
  $('ritCount').style.opacity=recent?'1':'.65';$('ritLevels').style.opacity=recent?'1':'.62';
  const last=r.trades.at(-1);
  const label=atasRoot?(d.stopped?'已停止 · 非 RT':recent?(d.chartMs?'RT · MBP 深度＋MBO 逐筆':'RT · MBO'):'更新延遲 · 非 RT'):d.player?(d.player.at===d.player.total?'回放結束':d.player.playing?'播放中':'暫停'):d.system==='Rithmic Test'?'測試 · 非 RT':recent&&last&&Math.abs(now-last.ms)<3000?'RT':'時效待核';
  $('mode').textContent=d.system+' · '+(!d.seen?(atasRoot?'快照 · 等待逐筆更新':'暫時未接入數據'):label);
  if(atasRoot)$('source').selectedOptions[0].textContent=d.symbol+' · ATAS X · '+(d.seen?label:'快照');
  $('ritInfo').textContent='成交 '+r.trades.length+' 筆  ·  '+(d.player?'歷史事件':d.seen?'距上次更新 '+Math.max(0,Math.floor(now/1000-d.seen))+' 秒':'待接收')+'  ·  同價 ID 配對 '+d.pairs+' 次';
  if(atasRoot&&d.depthMs){
    const age=(ms?:number)=>ms?Math.round(now-ms)+' ms':'待更新';
    $('ritInfo').textContent+='  ·  逐單 '+age(d.orderMs)+'  ·  深度回呼 '+age(d.depthMs)+'  ·  快照 '+age(d.chartMs);
  }
  return recent;
}
function pauseRitAudit(current:AtasAudit){
  if(!ritHeld)ritAuditHealth.holds++;
  current.pause();ritHeld=current;ritAudit=undefined;
  if(ritAuditOnly)return;
  $('ritAuditStatus').textContent='等待委託簿恢復，暫停比對';
  $('ritAuditRows').replaceChildren();
}
// Record the ages at the actual interruption. A later session sample can already be healthy.
function ritDelay(d:RitDepth,now:number,watch:boolean){
  const h=ritAuditHealth;
  h.frameAgeMs=now-(d.mbo?.audit?.at??now);
  h.chartAgeMs=d.chartMs==null?0:now-d.chartMs;
  if(!d.seen){h.sourceAgeMs=null;h.lastDelay='snapshot';return false}
  h.sourceAgeMs=Math.round(now-d.seen*1000);
  const ahead=Math.max(d.orderMs??0,d.depthMs??0)>now+250;
  const lagging=d.orderMs==null?'source':d.orderMs<(d.depthMs??0)?'orders':'depthCallback';
  h.lastDelay=d.stopped?'stopped':ahead||Math.min(h.frameAgeMs,h.chartAgeMs,h.sourceAgeMs)<-250?'future':
    h.frameAgeMs>1500?'frame':h.sourceAgeMs>=3000?lagging:h.chartAgeMs>=500?'chart':'book';
  if(h.lastDelay==='chart'){
    if(watch)h.chartWatch++;else h.chartPush++;
    return d.status==='逐筆更新'&&d.image&&d.rows.length>0;
  }
  return false;
}
const ritClocks=(d:RitDepth)=>d.clocks??d.ticks.map(():[number,number]=>[0,0]);
// Orders and trades are on time and numbered, see ritDelay. A lagging source must still be idle.
function ritKeep(d:RitDepth,at:number,last:number){
  if(ritAuditHealth.lastDelay!=='chart'||at<last||ritKept.ticks.length+d.ticks.length>60000)return false;
  ritKept={ticks:ritKept.ticks.concat(d.ticks),clocks:ritKept.clocks.concat(ritClocks(d))};
  return true;
}
// Pushes can stall while this page stays open. Expire RT on the local clock, not on the next push.
const ritWatch=atasRoot?setInterval(()=>{
  const now=Date.now();
  if(!ritAuditOnly){
    if(rit.feed?.chartMs&&now-rit.feed.chartMs>=500)livePanel.clear('深度過期 · 暫停判讀');
    else livePanel.expire(now);
  }
  if(ritBaseline&&(now-ritBaseline.at>15000||now<ritBaseline.at-250))ritBaseline=undefined;
  if(rit.feed&&!ritTime(rit.feed,now)&&ritAudit){
    if(ritDelay(rit.feed,now,true))pauseRitAudit(ritAudit);
    else clearRitAudit('行情過期，暫停比對',ritAuditHealth.lastDelay==='future'?'clock':'stale');
  }
  if(ritHeld&&(now-ritHeld.lastFrame>1500||now<ritHeld.lastFrame-250)){
    ritAuditHealth.holdTimeout++;
    clearRitAudit('委託簿同步逾時，等待新資料','depth');
  }
},250):undefined;
function ritCompare(d:RitDepth,now:number,recent:boolean){
  const a=d.mbo?.audit;
  if(!a?.at){clearRitAudit('等待支援比對的閘道資料','missing');return}
  if(d.stopped||now-a.at>1500||a.at-now>250){
    ritDelay(d,now,false);
    // The gateway repeats its last frame while the bridge stalls. That is late, not a clock
    // error, and must not discard a baseline that is still inside its own 15 second limit.
    clearRitAudit('等待即時委託簿',!d.stopped&&now-a.at>1500?'stale':'clock');return;
  }
  if(!recent||!d.image||!d.rows.length){
    const current=ritAudit??ritHeld;
    const transient=ritDelay(d,now,false)||(d.status==='買賣簿同步中'&&!d.image&&!d.rows.length)||
      (d.status==='時效待核'&&d.seen>0&&d.image&&d.rows.length);
    if(ritAuditHealth.lastDelay==='future'){clearRitAudit('行情時鐘超前，等待同步','clock');return}
    if(current&&transient&&now-current.lastFrame<=1500&&(current.hold(d,a)||ritKeep(d,a.at,current.lastFrame))){
      pauseRitAudit(current);return;
    }
    clearRitAudit('等待即時委託簿',d.image?'stale':'depth');return;
  }
  // After a genuine outage a single fresh print or repeated heartbeat is
  // insufficient. Require consecutive healthy frames and advancing source time.
  if(ritRecovery){
    const g=ritRecovery;
    if(!g.first||a.at<g.last||a.at-g.last>1500||d.seen<g.seen){
      if(g.first)ritAuditHealth.unstable++;
      g.first=a.at;g.seen=d.seen;
    }
    g.last=a.at;
    if(a.at-g.first<2000||d.seen<=g.seen){
      if(!ritAuditOnly)$('ritAuditStatus').textContent='行情恢復中，等待連續更新';
      return;
    }
    ritRecovery=undefined;ritAuditHealth.waiting=false;
  }
  const held=ritHeld;
  if(held&&(now-held.lastFrame>1500||(ritKept.ticks[0]?.[1]??a.at)<a.at-1500)){
    ritAuditHealth.holdTimeout++;clearRitAudit('委託簿同步逾時，等待新資料','depth');return;
  }
  if(held){ritAudit=held;ritHeld=undefined}
  if(!ritAudit){
    const seed=ritBaseline;
    ritBaseline=undefined;
    const valid=seed&&seed.symbol===d.symbol&&a.at>=seed.at&&a.at-seed.at<=15000&&now-seed.at<=15000;
    ritAudit=new AtasAudit(d.symbol,valid?seed:undefined);ritAuditHealth.starts++;
    if(valid){ritAuditHealth.restored++;if(seed.partial)ritAuditHealth.partialRestores++}
  }
  const kept=ritKept,carried=kept.ticks.length>0;
  ritKept={ticks:[],clocks:[]};
  const issue=ritAudit.ingest(carried?{...d,ticks:kept.ticks.concat(d.ticks),clocks:kept.clocks.concat(ritClocks(d))}:d,a);
  if(issue){
    clearRitAudit(issue,issue.includes('超出')||issue.includes('過多')?'capacity':
      issue.includes('成交時間')?'clock':issue.includes('完整買賣盤')?'depth':'sequence');
    return;
  }
  if(held)ritAuditHealth.resumed++;
  if(carried)ritAuditHealth.carried++;
  if(!ritAuditOnly)ritAudit.render(!!held);
}
let sceneGaps:number|undefined;
function ritScenarios(d:RitDepth,now:number,recent:boolean){
  livePanel.instrument(JSON.stringify([d.system,d.symbol,!!d.player]));
  if(d.player||d.system==='Rithmic Test')return livePanel.clear('回放或測試環境 · 暫停即時判讀');
  if(!recent||d.stopped||!d.image||d.seen*1000>now+250)return livePanel.clear('等待有效的即時深度');
  if(sceneGaps!==undefined&&sceneGaps!==d.gaps)livePanel.clear();
  sceneGaps=d.gaps;
  // Validate the capture before using its trades to settle a deadline. A duplicate
  // capture may carry new trades, but must not advance the depth detector twice.
  const ts=d.chartMs??Math.round(d.seen*1000);
  const fresh=livePanel.ready(now,ts,d.chartMs?500:1500);
  for(const [id,ms,p,q,side] of d.ticks){
    if(side==='N'){livePanel.clear('成交方向不明 · 重新觀察');continue}
    livePanel.trade(now,ms,p,q,side==='B'?1:-1,id);
  }
  if(!fresh)return;
  // Worker sorts prices high to low. Keep nearest rows on each side, not chart buckets.
  const mid=d.rows.findIndex(t=>t[1]==='B');
  if(mid<1)return livePanel.clear('等待雙邊委託');
  const bids:LivePair[]=[],asks:LivePair[]=[];
  for(let i=mid-1;i>=0&&asks.length<20;i--)asks.push([d.rows[i][0],d.rows[i][2]]);
  for(let i=mid;i<d.rows.length&&bids.length<20;i++){
    if(d.rows[i][1]!=='B')return livePanel.clear('委託簿同步中');
    bids.push([d.rows[i][0],d.rows[i][2]]);
  }
  livePanel.depth(now,ts,bids,asks,[],()=>{
    for(const e of d.mbo?.events??[]){
      // Iceberg sides are passive here. A small stop-tagged sweep is not a stop cascade.
      const price=e.side==='B'?e.hi:e.lo;
      livePanel.hint(String(e.id),e.end,e.kind,price,e.side==='B'?1:-1);
    }
  });
}
function ritUpdate(d:RithmicFeed,arrival=Date.now()){
  if(atasRoot){
    const h=ritAuditHealth;
    if(!d.rows){
      h.gateway='waiting';
      if(d.connection.includes('等待新快照')||d.connection.includes('重新同步')||d.connection.includes('不符')){
        h.lastLoss=d.connection.includes('心跳')?'heartbeat':d.connection.includes('委託停止')?'source':
          d.connection.includes('系統時間')?'clock':d.connection.includes('橋接已中斷')?'socket':
          d.connection.includes('買賣簿')?'book':d.connection.includes('合約不符')?'symbol':'invalid';
      }
    }else h.gateway=d.stopped?'stopped':!d.image?'settling':!d.seen?'snapshot':
      d.status==='逐筆更新'?'streaming':'stale';
  }
  if(d.epoch!==rit.epoch||d.symbol!==(ritAuditOnly?auditSymbol:r.dxSymbol)){
    if(rit.epoch&&rit.epoch!==d.epoch&&!d.player)ritInterrupt();
    if(d.player)ritLastSeen=ritBreak=ritResume=0;
    ritReset(d.symbol,'epoch');rit.epoch=d.epoch;
    if(!ritAuditOnly){
      config();loadDesk();
      workspace.notes.range=workspace.notes.anchor=null;
      $('source').selectedOptions[0].textContent=d.symbol+(d.player?' · 離線回放':atasRoot?' · ATAS X':' · Rithmic');
    }
  }
  rit.system=d.system;
  if(!ritAuditOnly){
    $('ritStatus').textContent=d.connection+(d.status?' · '+d.status:'')+(d.engine?' · '+d.engine:'');
  }else if(d.stats?.lowerBound)ritOverWindow++;
  if(!d.rows){
    if(!ritAuditOnly)ritMetrics(d,arrival);
    clearRitAudit('暫時未接入數據','missing');
    rit.feed=undefined;if(ritAuditOnly)return;
    livePanel.clear('等待重新連線');
    $('mode').textContent=d.system+' · 暫時未接入數據';
    if(atasRoot)$('source').selectedOptions[0].textContent=d.symbol+' · ATAS X · 等待行情';
    return;
  }
  const now=Date.now();
  const prior=ritContinuity;
  if(d.ticks.length&&prior?.epoch===d.epoch&&prior.symbol===d.symbol&&d.ticks[0][0]>prior.cursor+1){
    ritInterrupt();ritMissed+=d.ticks[0][0]-prior.cursor-1;ritReset(d.symbol,'sequence');if(!ritAuditOnly)$('ritStatus').textContent='接收出現缺口，已另開新段';
  }else if(d.ticks.length&&rit.cursor&&d.ticks[0][0]<=rit.cursor){
    ritReset(d.symbol);
  }
  rit.cursor=d.cursor;
  ritContinuity={symbol:d.symbol,epoch:d.epoch,cursor:d.cursor};
  if(ritAuditOnly){
    rit.feed=d;
    ritCompare(d,now,!!ritTime(d,now));
    return;
  }
  if(!r.rit)throw Error('unexpected book');
  for(const [seq,ms,price,qty,side] of d.ticks){
    r.trades.push({seq,ms,price,qty,side});
    if(side!=='N')r.retainedVolume=(r.retainedVolume??0)+qty;
    r.retainedCvd=(r.retainedCvd??0)+(side==='B'?qty:side==='A'?-qty:0);
    if(side!=='N')r.volume+=qty;
    r.cvd+=side==='B'?qty:side==='A'?-qty:0;
  }
  if(d.ticks.length){
    const k=r.trades.length-d.ticks.length;
    if(r.trades.slice(k).some((t,i)=>r.trades[k+i-1]?.ms>t.ms))r.trades.sort((a,b)=>a.ms-b.ms||(('seq' in a&&a.seq)||0)-(('seq' in b&&b.seq)||0));
    if(r.trades.length>60000){
      for(const t of r.trades.splice(0,r.trades.length-60000)){
        if(t.side!=='N')r.retainedVolume!-=t.qty;
        r.retainedCvd!-=sideDelta(t);
      }
    }
    r.revision++;
  }
  if(d.totals){
    const [,buy,sell,,day,db,ds]=d.totals;
    r.volume=buy+sell;r.cvd=buy-sell;
    r.evicted=d.evicted;
    r.dayBase={day,priorVolume:r.volume-db-ds,priorCvd:r.cvd-db+ds};
  }
  r.previousVolume=r.volume-(r.retainedVolume??0);
  r.previousCvd=r.cvd-(r.retainedCvd??0);
  const rows=rit.rows=d.rows,mbos=rows.filter(a=>a[3]!=null).length;
  r.bbo=d.bbo;r.start=r.trades[0]?.ms||0;
  const recent=ritTime(d,now),last=r.trades.at(-1);
  if(atasRoot){
    rit.feed=d;ritMboMerge(d);
    ritCompare(d,now,!!recent);
  }
  r.time=last?Math.max(last.ms,Math.floor(d.seen*1000)):0;
  ritScenarios(d,now,!!recent);
  $('ritCount').textContent=(d.image?'深度':'局部深度')+' '+rows.length+' 價  ·  '+(atasRoot?(d.chartMs?'逐單量吻合 '+mbos+' 價':'逐單合計 '+rows.reduce((sum,row)=>sum+(row[3]||0),0)+' 筆'):'MBO 已核對 '+mbos+' 價  ·  重建 '+d.gaps+' 次');
  const max=rows.reduce((a,v)=>Math.max(a,v[2]),1);
  const frameTime=Math.floor(d.seen*1000);
  if(frameTime&&d.image){
    if(ritBreak&&!ritResume&&frameTime>=ritBreak)ritResume=frameTime;
    ritLastSeen=frameTime;
  }
  ritCollectHeat(d,frameTime,!!recent,max);
  ritMetrics(d,arrival);
  if(atasRoot)ritLadder(rows,max);
  else{
    const node=$('ritLevels'),empty=!node.children.length;
    const contents=rows.map(([p,s,q,n])=>{
      const buy=s==='B',color=buy?'#206f6255':'#a43b5155';
      return '<button class="'+(p===rit.selected?'sel':'')+'" data-price="'+p+'" style="background-image:linear-gradient(to '+(buy?'right':'left')+','+color+' '+q/max*100+'%,transparent 0)"><span class="green">'+(buy?q:'')+'</span><b>'+fmt(p)+'</b><span class="red">'+(!buy?q:'')+'</span><span>'+(n??'—')+'</span></button>';
    }).join('');
    if(contents!==node._rows){node.innerHTML=contents;node._rows=contents}
    if(empty&&node.children.length)node.scrollTop=Math.max(0,rows.filter(v=>v[1]==='A').length*26-node.clientHeight/2);
  }
  ritQueue();
  // The gateway still raises its own iceberg signal. The MBO list replaces it.
  const fresh=(v:RitEvent)=>!rit.mbo.stats||v[1]!=='冰山候選';
  $('ritSignals').innerHTML=(d.signals||[]).filter(fresh).slice(0,3).map(([ms,k,p,q,s])=>
    '<div class="ritSignal">'+stamp(ms)+'　'+k+' · '+fmt(p)+' · '+q+' 口</div>').join('');
  $('ritEvents').innerHTML=d.events.filter(fresh).map(([ms,k,p,q,s])=>'<div class="'+(k.includes('候選')?'ritSignal':'')+'"><span>'+stamp(ms)+'</span><span class="'+tag(s)+'">'+k+'</span><span>'+fmt(p)+'</span><b>'+q+'</b></div>').join('')||'等待逐單事件';
  if(!last&&d.seen)$('pending').textContent='已訂閱 '+d.symbol+' · 等待首筆新成交，快照不計入 Footprint';
  if(last){
    if(!stocked)display(true,'');
    const key=[r.revision,Math.floor(r.time/1000),rit.frames.at(-1)?.ms,ritHeatRev,rit.mbo.rev].join('/');
    if(key!==r.drawKey){r.drawKey=key;draw()}
  }
}
function ritConnect(id:number){
  if(rit.done||id!==rit.serial)return;
  const worker=ritWorker=new Worker('/stream-worker.js');
  let closed=false;
  const failed=()=>{
    if(rit.done||id!==rit.serial||closed)return;
    closed=true;worker.terminate();ritReconnects++;
    ritInterrupt();ritReset(rit.root,'transport');rit.epoch=0;
    $('ritStatus').textContent='本機推送中斷 · 正在重新同步';
    rit.timer=setTimeout(()=>ritConnect(id),1000);
  };
  worker.onerror=failed;
  worker.onmessage=({data})=>{
    if(rit.done||id!==rit.serial||closed)return;
    try{
      const arrival=Date.now();
      if(!isRitFeed(data,rit.root))throw Error();
      const start=globalThis.performance?.now();
      ritUpdate(data,arrival);
      if(start!==undefined){
        const end=performance.now();
        ritSample(ritTimings.apply,end-start);
        if(!ritPaintPending&&!document.hidden&&typeof requestAnimationFrame==='function'){
          ritPaintPending=true;const book=r;
          requestAnimationFrame(()=>{if(book===r){
            ritPaintPending=false;
            if(!document.hidden){
              ritSample(ritTimings.frame,performance.now()-end);
              if(data.stats?.receivedAt!=null&&!data.stats.lowerBound)ritSample(ritTimings.total,Date.now()-data.stats.receivedAt);
            }
          }});
        }
      }
      if(data.stopped){closed=true;worker.terminate();return}
      worker.postMessage(data.seq);
    }catch(e){console.warn('行情資料無效',e instanceof Error?e.name:'');failed()}
  };
  worker.postMessage({root:rit.root,token:ritToken});
}
function ritEnd(){
  if(rit.done)return;
  livePanel.close();
  ritContinuity=undefined;
  rit.done=true;ritWorker?.terminate();clearTimeout(rit.timer);clearInterval(ritWatch);rit.serial++;
  fetch('/stop',{method:'POST',headers:ritHeaders,keepalive:true}).catch(()=>{});
  $('source').disabled=$('ritStop').disabled=true;
  ritReset(rit.root);$('ritStatus').textContent='已停止';$('mode').textContent=rit.system+' · 已停止 · 非 RT';
  if(atasRoot)$('source').selectedOptions[0].textContent=rit.root+' · ATAS X · 已停止';
}
if(!ritAuditOnly){
$('ritStop').onclick=ritEnd;
window.addEventListener('pagehide',ritEnd);
}
