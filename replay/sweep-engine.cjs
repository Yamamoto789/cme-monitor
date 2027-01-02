'use strict';
// NQ 掃單後流動性恢復的方向預測。純狀態機，不讀時鐘、不做 I/O，也不接觸任何 ATAS 標註。
//
// 輸入 frame({now,bids,asks,trades})
//   now     本機接收毫秒，不得倒退。可選 ts 為來源毫秒，只限制成形跨度及配對，不回填預測時間。
//   bids    [整數 tick 價格,口數][]，由近至遠。asks 同。每側至少 MIN_BOOK 檔才算有效深度。
//   trades  本幀新成交 {price,qty,dir}[]，依成交順序，dir 1 主買、-1 主賣。呼叫端不得重送。
//   深度過期但有新成交時，bids/asks 傳 null，成交照常辨識，輸出等下一個有效深度。
//
// 輸出每項
//   id          字串，同一個 create() 內唯一，reset() 後也不重複。
//   start       確認掃單並首次輸出的那一幀 now（毫秒），不是第一筆成交的時間。
//   dir,lo,hi   掃單方向與成交價區間（tick）。qty 為口數。四者與 start 在 ms=0 凍結。
//   ms          名義窗口。實際經過時間是該幀 now-start，必定大於或等於 ms。
//   refill      補量比例，無單位。被掃側 [lo,hi] 的（目前口數－谷底）÷（掃單前口數－谷底）。
//               谷底是 ms=0 起觀測到的最低口數。1 代表補回原量，可大於 1。
//   speed       補量速度，口／秒。（目前口數－谷底）÷ 實際經過時間。
//   efficiency  價格推動效率，無單位。中價沿 dir 的淨位移 ÷ 掃單前中價到掃單極值的距離。
//               1 代表中價停在極值，0 代表回到原點，負值代表反向越過原點。
//   prediction  絕對價格方向，1 漲、-1 跌、0 棄權。reason 為中文理由。
//   refill、speed、efficiency 無法確定時為 null。ms=0 尚無補量觀測，前兩者必為 null 且棄權。
//
// 預測門檻是待驗證的假設，未經真實行情校準。speed 與 refill 同源，只回報、不重複計票。

const WINDOWS=[50,100,250,500,1000,3000];
const MIN_LEVELS=3,MIN_QTY=5;  // 至少三個不同成交價、合計五口
const SPAN=100;                // 掃單成形與相鄰成交的最長間隔，毫秒
const GAP=1000;                // 有效深度中斷超過此毫秒數，中間過程未知，全部重來
const MIN_BOOK=5,MAX_BOOK=64;  // 每側有效檔數下限，以及只讀取的最近檔數
const MIN_DRAIN=3;             // 被掃區間至少減少的口數，太少則比例沒有意義
const MAX_ACTIVE=64;           // 同時追蹤的事件上限，超過時捨棄最舊的
const REVERT={refill:.6,efficiency:.4};   // 補量高且價格守不住，預測逆掃單方向
const FOLLOW={refill:.25,efficiency:.8};  // 補量低且價格守住，預測順掃單方向

// 複製最近檔位，呼叫端之後改動陣列也不影響基準。sign 為 1 是賣側，價格須遞增。
function side(list,sign){
  if(!Array.isArray(list)||list.length<MIN_BOOK)return null;
  const out=[];
  for(const row of list.slice(0,MAX_BOOK)){
    if(!Array.isArray(row))return null;
    const [p,q]=row;
    if(!Number.isSafeInteger(p)||!Number.isSafeInteger(q)||q<=0)return null;
    if(out.length&&(p-out.at(-1)[0])*sign<=0)return null;
    out.push([p,q]);
  }
  return out;
}
function readBook(now,bids,asks){
  const bid=side(bids,-1),ask=side(asks,1);
  return bid&&ask&&bid[0][0]<ask[0][0]?{now,bid,ask,mid:(bid[0][0]+ask[0][0])/2}:null;
}
// 被掃側在 [lo,hi] 的可見口數。深度沒有延伸到區間遠端時回傳 null，不把看不到當成零。
function zone(book,{dir,lo,hi}){
  const rows=dir>0?book.ask:book.bid;
  if((rows.at(-1)[0]-(dir>0?hi:lo))*dir<0)return null;
  let sum=0;
  for(const [p,q] of rows)if(p>=lo&&p<=hi)sum+=q;
  return sum;
}
const validTrade=t=>!!t&&Number.isSafeInteger(t.price)&&Number.isSafeInteger(t.qty)&&t.qty>0&&(t.dir===1||t.dir===-1);

function create({minQty=MIN_QTY,minDrain=MIN_DRAIN}={}){
  let run,ready,active,book,clock,count=0;

  function clear(){run=null;ready=[];active=[];book=null;clock=-Infinity}

  // 同向、價格不回頭的連續主動成交。每段只成立一次，被打斷後才可能有下一個事件。
  function trade(now,t){
    if(!validTrade(t)){run=null;return}
    const stamp=t.ts??now;
    if(!run||stamp<run.stamp||stamp-run.stamp>SPAN||t.dir!==run.dir||(t.price-run.last)*t.dir<0||now-run.now>SPAN)
      run={dir:t.dir,legs:[],hit:null};
    run.last=t.price;run.now=now;run.stamp=stamp;
    if(run.hit){
      // 輸出時已另存一份，之後的延續不會改寫凍結值。
      const h=run.hit;
      h.qty+=t.qty;h.now=now;h.sourceEnd=stamp;h.lo=Math.min(h.lo,t.price);h.hi=Math.max(h.hi,t.price);
      return;
    }
    const legs=run.legs,end=legs.at(-1);
    if(end&&end.price===t.price&&end.now===now&&end.stamp===stamp)end.qty+=t.qty;
    else legs.push({price:t.price,qty:t.qty,now,stamp,book}); // book 是這筆成交之前的最後有效深度
    while(legs[0].now<now-SPAN||legs[0].stamp<stamp-SPAN)legs.shift();
    let levels=1,qty=legs[0].qty;
    for(let i=1;i<legs.length;i++){qty+=legs[i].qty;if(legs[i].price!==legs[i-1].price)levels++}
    if(levels<MIN_LEVELS||qty<minQty)return;
    const from=legs[0].price;
    run.hit={dir:t.dir,sourceEnd:stamp,lo:Math.min(from,t.price),hi:Math.max(from,t.price),qty,now,book:legs[0].book};
    run.legs=[];
    ready.push(run.hit);
  }

  function open(now,h){
    const e={id:now+'-'+ ++count,start:now,sourceEnd:h.sourceEnd,dir:h.dir,lo:h.lo,hi:h.hi,qty:h.qty,next:0,low:null,
      before:zone(h.book,h),mid:h.book.mid,reach:((h.dir>0?h.hi:h.lo)-h.book.mid)*h.dir};
    active.push(e);
    if(active.length>MAX_ACTIVE)active.shift();
    return e;
  }

  function report(e,ms,elapsed,cur,mid){
    let refill=null,speed=null,prediction=0,reason;
    const efficiency=e.reach>=1?(mid-e.mid)*e.dir/e.reach:null;
    if(ms>0&&cur!==null&&e.before!==null&&e.before-e.low>=minDrain){
      refill=(cur-e.low)/(e.before-e.low);
      speed=(cur-e.low)*1000/elapsed;
    }
    if(ms===0)reason='掃單剛確認，尚無補量觀測';
    else if(refill===null)reason='深度未涵蓋掃單區間或耗減不足，棄權';
    else if(efficiency===null)reason='掃單前中價已接近或越過極值，無法衡量推動效率，棄權';
    else if(refill>=REVERT.refill&&efficiency<=REVERT.efficiency){
      prediction=-e.dir;
      reason=e.dir>0?'賣方補量且漲幅守不住，預測回落':'買方補量且跌幅守不住，預測回升';
    }else if(refill<=FOLLOW.refill&&efficiency>=FOLLOW.efficiency){
      prediction=e.dir;
      reason=e.dir>0?'賣方未補量且漲幅守住，預測續漲':'買方未補量且跌幅守住，預測續跌';
    }else reason='補量與價格推動未形成一致方向，棄權';
    return {id:e.id,start:e.start,sourceEnd:e.sourceEnd,dir:e.dir,lo:e.lo,hi:e.hi,qty:e.qty,ms,refill,speed,efficiency,prediction,reason};
  }

  function frame({now,bids,asks,trades}={}){
    if(!Number.isFinite(now)){clear();return []}
    if(now<clock||book&&now-book.now>GAP)clear();
    clock=now;
    // 沒有先前的有效深度就沒有掃單前基準，成交也可能是連線時補送的積存，因此不採用。
    if(book&&Array.isArray(trades))for(const t of trades)trade(now,t);
    ready=ready.filter(h=>now-h.now<=SPAN).slice(-MAX_ACTIVE);
    const cur=readBook(now,bids,asks);
    if(!cur)return [];

    const out=[],live=[];
    for(const e of active){
      const qty=zone(cur,e),elapsed=now-e.start;
      if(qty!==null)e.low=e.low===null?qty:Math.min(e.low,qty);
      // 只報目前已到的最大窗口，較早而漏掉的窗口不補。
      const i=WINDOWS.findLastIndex(w=>w<=elapsed);
      if(i>=e.next){out.push(report(e,WINDOWS[i],elapsed,qty,cur.mid));e.next=i+1}
      if(e.next<WINDOWS.length)live.push(e);
    }
    active=live;
    for(const h of ready){
      const e=open(now,h);
      e.low=zone(cur,e);
      out.push(report(e,0,0,e.low,cur.mid));
    }
    ready=[];book=cur;
    return out;
  }

  clear();
  return {reset:clear,frame};
}

module.exports={create};
