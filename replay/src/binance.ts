// Public Binance USD-M perpetual data only. BTC quantities stored as satoshis. Prices grouped by whole USDT.

type PerpetualNotify=(book:PerpetualBook|null,message:string)=>void;
/** Recorder hooks. It owns the book's trades and flow log, and empties them on flush. */
interface PerpetualCapture {
  /** gap is set after a break. No later snapshot can rebuild the depth inside it. */
  ready(book:PerpetualBook,gap?:DepthGap):void;tick(book:PerpetualBook,ms:number):void;
  flush(book:PerpetualBook|null,frames?:BookFrame[]):void;trade?(data:AggTrade):void;
}
/** Local receipt times of the last update before a break and the snapshot after it. */
interface DepthGap {from:number;to:number}
// History playback drops a book after 2.5 s without a frame. A recorder waits longer than that before
// it reconnects, so sizes and holding times never run from one session into the next.
const SESSION_BREAK=2600,STREAM_STALE=5000;
const gapTime=(ms:number)=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
class PerpetualBook {
  declare live:boolean;
  declare raw:Record<Side,Map<number,number>>;
  declare bbo:{B:number;A:number};
  declare levels:Map<string,BookLevel>;
  declare flow:Flow;
  declare trades:Tick[];
  declare seq:number|null;
  declare time:number;
  declare pos:number;
  declare volume:number;
  declare cvd:number;
  declare frames:number;
  declare low:number;
  declare high:number;
  declare start:number;
  declare age?:number;
  declare tradeId?:number;
  constructor() {
    this.live=true;
    this.raw={B:new Map(),A:new Map()};
    this.bbo={B:null,A:null} as unknown as PerpetualBook['bbo']; // Set by the snapshot, before the book is used.
    this.levels=new Map();
    this.flow=new (typeof module==='undefined'?Flow:require('./flow.js').Flow)();
    this.trades=[];
    this.seq=null;
    this.time=this.pos=this.volume=this.cvd=this.frames=0;
  }
  snapshot(data:DepthSnapshot,ms:number) {
    if(!Number.isSafeInteger(data.lastUpdateId)||!data.bids?.length||!data.asks?.length)throw Error('快照無效');
    this.seq=data.lastUpdateId;
    this.low=Number(data.bids.at(-1)![0]);this.high=Number(data.asks.at(-1)![0]);
    this.update(data.bids,data.asks,ms,true);
  }
  diff(msg:DepthUpdate,ms:number) {
    if(!Number.isSafeInteger(msg.U)||!Number.isSafeInteger(msg.u)||msg.U>msg.u)throw Error('深度序號無效');
    if(msg.u<this.seq!||this.frames&&msg.u===this.seq)return;
    // USD-M update IDs can jump. Bridge the snapshot once, then follow pu.
    if(this.frames?msg.pu!==this.seq:msg.U>this.seq!&&msg.pu!==this.seq)throw Error('深度序號中斷');
    this.update(msg.b,msg.a,ms,false);
    this.seq=msg.u;this.frames++;this.pos++;
  }
  update(bids:QuoteRow[],asks:QuoteRow[],ms:number,snapshot:boolean) {
    const dirty=new Map<string,number>();
    for(const [s,rows] of [['B',bids],['A',asks]] as const){
      for(const [px,q] of rows){
        const price=Number(px),qty=Math.round(Number(q)*1e8);
        if(!Number.isFinite(price)||!Number.isSafeInteger(qty)||qty<0)throw Error('無效的掛量');
        if(price<this.low || price>this.high)continue;
        const p=Math.floor(price),k=s+p;
        const rec=this.levels.get(k)||{size:0};
        const old=this.raw[s].get(price)||0;
        if(qty===old)continue;
        if(!dirty.has(k))dirty.set(k,rec.size);
        rec.size+=qty-old;
        if(qty)this.raw[s].set(price,qty);else this.raw[s].delete(price);
        if(rec.size)this.levels.set(k,rec);else this.levels.delete(k);
      }
    }
    this.bbo.B=Math.max(...this.raw.B.keys());
    this.bbo.A=Math.min(...this.raw.A.keys());
    if(!Number.isFinite(this.bbo.B)||!Number.isFinite(this.bbo.A)||this.bbo.B>=this.bbo.A)
      throw Error('超出快照範圍或報價交叉');
    for(const [k,old] of dirty){
      const p=Number(k.slice(1));
      if(!snapshot)this.flow.move(ms,p,k[0] as Side,(this.levels.get(k)?.size||0)-old);
      this.flow.record(ms,p,this.levels.get('B'+p)?.size||0,this.levels.get('A'+p)?.size||0);
    }
  }
  trade(msg:AggTrade,ms:number) {
    if(!Number.isSafeInteger(msg.a)||typeof msg.m!=='boolean')throw Error('成交資料無效');
    if(msg.a<=this.tradeId!)return;
    if(this.tradeId!==undefined&&msg.a!==this.tradeId+1)throw Error('成交序號中斷');
    const exact=Number(msg.p),qty=Math.round(Number(msg.q)*1e8);
    if(!Number.isFinite(exact)||!Number.isSafeInteger(qty)||qty<=0)throw Error('成交欄位無效');
    this.tradeId=msg.a;
    this.trades.push({ms,side:msg.m?'A':'B',price:Math.floor(exact),qty,exact} as Tick);
    this.volume+=qty;this.cvd+=msg.m?-qty:qty;this.pos++;
  }
}

function streamPerpetual(notify:PerpetualNotify,symbol='BTCUSDT',capture:PerpetualCapture|null=null) {
  if(!['BTCUSDT','ETHUSDT'].includes(symbol))throw Error('未知商品');
  const stream=symbol.toLowerCase();
  let closed=false,session=0,socket:WebSocket|undefined,prints:WebSocket|undefined,timer:Timer|undefined,retry:Timer|undefined,controller:AbortController|undefined,attempts=0;
  let lastDepth=0; // Kept across sessions, so a failed retry does not shorten the reported gap.
  function cleanup(){
    session++; clearInterval(timer); clearTimeout(retry);
    controller?.abort();
    for(const ws of [socket,prints])if(ws){ws.onmessage=ws.onclose=ws.onerror=null;ws.close()}
  }
  function start() {
    const token=++session,book=new PerpetualBook(),pending:DepthUpdate[]=[];
    let ready=false,requested=false,seen=Date.now(),depthSeen=0;
    const current=()=>!closed && token===session;
    function fail(reason:string){
      if(!current())return;
      if(capture&&ready)capture.flush(book);
      cleanup();
      attempts++;
      notify(null,reason+((capture||attempts<=3)?' · 將重新同步':' · 請重連')+
        (capture&&lastDepth?' · 深度自 '+gapTime(lastDepth)+' UTC 中斷':''));
      if(capture||attempts<=3)retry=setTimeout(start,Math.max(capture?SESSION_BREAK:0,Math.min(30000,1500*attempts)));
    }
    controller=new AbortController();
    socket=new WebSocket('wss://fstream.binance.com/public/ws/'+stream+'@depth@100ms');
    prints=new WebSocket('wss://fstream.binance.com/market/ws/'+stream+'@aggTrade');
    prints.onerror=prints.onclose=socket.onerror=socket.onclose=()=>fail('Binance 連線中斷');
    async function sync() {
      requested=true;
      try{
        const resp=await fetch('https://fapi.binance.com/fapi/v1/depth?symbol='+symbol+'&limit=1000',
          {cache:'no-store',signal:controller!.signal,credentials:'omit'});
        if(!resp.ok)throw Error('快照 HTTP '+resp.status);
        const data=await resp.json();
        if(!current())return;
        if(data.lastUpdateId<pending[0].U&&data.lastUpdateId!==pending[0].pu)throw Error('快照過舊');
        const now=Date.now();
        book.start=now;book.time=now;
        book.snapshot(data,now);
        for(const d of pending)book.diff(d,now);
        pending.length=0;
        ready=true;
        const gap=lastDepth?{from:lastDepth,to:now}:undefined;
        lastDepth=now;
        if(capture){
          capture.ready(book,gap);
          if(gap)notify(null,'錄製中 · 深度缺口 '+gapTime(gap.from)+' – '+gapTime(gap.to)+
            ' UTC 不可恢復 · 成交只回補最近 1,000 筆，其餘需匯入日檔');
        }
      }catch(e){fail((e as Error).message)}
    }
    prints.onmessage=socket.onmessage=event=>{
      if(!current())return;
      try {
        const data=JSON.parse(event.data);
        const ms=Date.now();
        if(data.s!==symbol||(data.st!=null&&data.st!==1)||Math.abs(ms-data.E)>15000)throw Error('商品或事件時間異常');
        if(data.e==='depthUpdate'){
          // After sleep, queued messages can run before the timer and would hide the stall.
          if(ready&&ms-depthSeen>STREAM_STALE)throw Error('行情過期');
          depthSeen=ms;
          if(!ready){pending.push(data);if(!requested)sync();return}
          book.diff(data,ms);
          lastDepth=ms;
          if(capture)capture.tick(book,ms);
        }else if(data.e==='aggTrade' && ready){
          book.trade(data,data.T);
          capture?.trade?.(data);
        }
      } catch(e){fail((e as Error).message)}
    };
    timer=setInterval(()=>{
      if(!current())return;
      const now=Date.now();
      if((!ready&&now-seen>12000)||(ready&&now-depthSeen>STREAM_STALE))return fail('行情過期');
      if(!ready || !book.frames)return;
      if(capture){if(book.frames>100)attempts=0;return}
      if(now-book.start>=1800000||book.trades.length>75000||book.flow.changes>500000){
        cleanup();notify(book,'已達取樣上限 · 已停止');return;
      }
      book.time=now; book.age=now-depthSeen;
      if(book.frames>100)attempts=0;
      notify(book,'接收中');
    },250);
  }
  start();
  return ()=>{closed=true;cleanup()};
}
if(typeof module!=='undefined')module.exports=PerpetualBook;
