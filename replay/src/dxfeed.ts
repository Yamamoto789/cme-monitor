// dxLink demo is opt-in. Only TimeAndSale may enter the trade tape.

type DxProduct=[symbol:string,tick:number];
/** dxLink numbers arrive as numbers, except the packed index, which dxDecode keeps as text. */
interface DxSale {
  eventSymbol:string;eventType:'TimeAndSale';index?:string;time:number;sequence:number;type:string;eventFlags:number;
  validTick:boolean;spreadLeg:boolean;price:number;size:number;aggressorSide?:string;
}
interface DxSummary {eventSymbol:string;eventType:'Summary';dayId:number;dayOpenPrice:number;dayHighPrice:number;dayLowPrice:number;prevDayClosePrice:number}
interface DxMessage {type:string;state?:string;data?:(DxSale|DxSummary)[]}
interface DxTrade extends Trade {seq:number}
const dxProducts:Record<string,DxProduct>={
  es:['/ES:XCME',.25],nq:['/NQ:XCME',.25],gc:['/GC:XCEC',.1],
  spy:['SPY',.01],aapl:['AAPL',.01]
};
class DxTape {
  declare dxSymbol:string;
  declare dxTick:number;
  declare rows:Map<string,DxTrade>;
  declare dirty:boolean;
  declare trades:DxTrade[];
  declare time:number;
  declare start:number;
  declare bbo:Quote;
  declare unknown:number;
  declare rejected:number;
  // A trades-only source has no running totals of its own.
  declare volume:number;
  declare cvd:number;
  constructor([symbol,tick]:DxProduct){
    this.dxSymbol=symbol;this.dxTick=tick;this.rows=new Map();this.dirty=false;
    this.trades=[];this.time=0;this.bbo={};this.unknown=0;this.rejected=0;
  }
  ingest(e:DxSale){
    if(e.eventSymbol!==this.dxSymbol||e.eventType!=='TimeAndSale')return;
    // The packed index can exceed JS safe integer range. Preserve it as text on decode.
    const key=e.index??(e.time+'/'+e.sequence);
    if(e.type==='CANCEL'||(e.eventFlags&2)||e.type==='CORRECTION'){
      if(this.rows.delete(key))this.dirty=true;
      if(e.type!=='CORRECTION')return;
    }
    if(!['NEW','CORRECTION'].includes(e.type)||!e.validTick||e.spreadLeg)return;
    const price=Math.round(e.price/this.dxTick);
    if(!Number.isSafeInteger(e.time)||e.time<=0||!Number.isFinite(e.price)||price<=0||
       !Number.isFinite(e.size)||e.size<=0){this.rejected++;return}
    const side=e.aggressorSide==='BUY'?'B':e.aggressorSide==='SELL'?'A':'N';
    this.rows.set(key,{ms:e.time,seq:e.sequence,price,qty:e.size,side});
    this.dirty=true;
  }
  flush(){
    if(!this.dirty)return false;
    this.dirty=false;
    this.trades=[...this.rows.values()].sort((a,b)=>a.ms-b.ms||a.seq-b.seq);
    this.start=this.trades[0]?.ms||0;this.time=this.trades.at(-1)?.ms||0;
    this.unknown=0;
    for(const t of this.trades)if(t.side==='N')this.unknown+=t.qty;
    return true;
  }
}
function dxDecode(data:string):DxMessage {
  return JSON.parse(data.replace(/"index"\s*:\s*(-?\d+)(?=\s*[,}])/g,'"index":"$1"'));
}
function dxConnect(tape:DxTape){
  const symbol=tape.dxSymbol, ws=new WebSocket('wss://demo.dxfeed.com/market-data/dxlink-ws');
  const send=(type:string,channel:number,props={})=>ws.send(JSON.stringify({type,channel,...props}));
  const start=Date.now(),state=$('dxState'),meta=$('dxMeta');
  let authorized=false,opened=false,summary=false,closed=false,seen=start,tradeAt=0;
  let status='連線中',retryAuth=false,lastBeat=start;
  $('dxName').textContent=symbol;
  $('dxSummary').textContent='';state.textContent=status;state.className='gold';meta.textContent='尚無逐筆 · 無 MBO';
  $('dxStop').disabled=false;
  function end(reason?:string){
    if(closed)return;
    closed=true;clearInterval(timer);ws.onclose=ws.onerror=ws.onmessage=ws.onopen=null;ws.close();
    $('dxStop').disabled=true;
    if(reason){
      $('mode').textContent=stocked?'dxFeed Demo · 已停止 · 非 RT':'dxFeed Demo · 暫時未接入數據';
      state.textContent=reason;state.className='gold';
      if(stocked)meta.textContent=stamp(tape.time)+' UTC · '+num(tape.trades.length)+' 筆 · 已凍結 · 無 MBO';
      if(!stocked)display(false,'沒有可繪製的逐筆成交。請重新連線或切換資料來源。');
    }
  }
  function update(){
    const now=Date.now();
    if(tape.flush()){
      layers.seriesKey=null;layers.dist=null;
      display(!!tape.trades.length,'等待有效成交');if(stocked)draw();
    }
    if(now-seen>65000||(!opened&&now-start>15000))return end('連線逾時');
    if(now-lastBeat>20000&&authorized){send('KEEPALIVE',0);lastBeat=now}
    const n=tape.trades.length;
    $('mode').textContent='dxFeed Demo · '+(n?'延遲 · 非 RT':summary?'僅日摘要 · 非 RT':'暫時未接入數據');
    if(n){
      const lag=Math.round((now-tape.time)/1000);
      state.className=now-tradeAt>20000?'gold':'green';
      state.textContent=now-tradeAt>20000?'暫無新成交':'延遲逐筆';
      meta.textContent=stamp(tape.time)+' UTC · 時差 '+lag+' 秒 · '+num(n)+' 筆 · 未分類量 '+qty(tape.unknown)+' · 無 MBO';
      if(n>=50000||now-start>1800000)end('已達試看上限 · 畫面凍結');
    }else{
      state.textContent=status;state.className='gold';
      if(opened&&now-start>8000)display(false,'目前沒有有效逐筆，無法繪製足跡、VRVP 或 CVD。可選 dxFeed SPY／AAPL 測試延遲逐筆，或回到 MBO 回放。');
    }
  }
  const timer=setInterval(update,400);
  $('dxStop').onclick=()=>end('已停止');
  ws.onopen=()=>send('SETUP',0,{version:'0.1-js/1.0.0',keepaliveTimeout:60,acceptKeepaliveTimeout:60});
  ws.onerror=ws.onclose=()=>end('連線中斷');
  ws.onmessage=e=>{
    seen=Date.now();
    try{
      const m=dxDecode(e.data);
      if(m.type==='AUTH_STATE'){
        if(m.state!=='AUTHORIZED'){
          if(retryAuth)return end('測試授權不可用');
          retryAuth=true;send('AUTH',0,{token:'demo'});return;
        }
        authorized=true;status='已連線';
        send('CHANNEL_REQUEST',1,{service:'FEED',parameters:{contract:'AUTO'}});
      }else if(m.type==='CHANNEL_OPENED'){
        opened=true;status='已訂閱 · 等待逐筆';
        send('FEED_SETUP',1,{acceptAggregationPeriod:.1,acceptDataFormat:'FULL'});
        send('FEED_SUBSCRIPTION',1,{add:['Summary','TimeAndSale'].map(type=>({type,symbol}))});
      }else if(m.type==='FEED_DATA'){
        for(const row of m.data!){
          if(row.eventSymbol!==symbol)continue;
          if(row.eventType==='Summary'){
            summary=true;
            const value=(n:number)=>Number.isFinite(n)?n.toFixed(2):'—';
            $('dxSummary').textContent=(Number.isInteger(row.dayId)?new Date(row.dayId*86400000).toISOString().slice(0,10):'')+
              '　開 '+value(row.dayOpenPrice)+'　高 '+value(row.dayHighPrice)+'　低 '+value(row.dayLowPrice)+'　前收 '+value(row.prevDayClosePrice);
          }
          if(row.eventType==='TimeAndSale'){tape.ingest(row);tradeAt=seen}
        }
        if(summary)status='已收到日摘要 · 等待逐筆';
      }else if(m.type==='ERROR'||m.type==='CHANNEL_CLOSED')end('訂閱不可用');
    }catch{end('資料格式異常')}
  };
  return ()=>end();
}
if(typeof module!=='undefined')module.exports={DxTape,dxDecode,dxProducts};
