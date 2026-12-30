// Ordered adapter tuples: receiver millisecond, action, side, integer ticks, quantity, opaque ID, flags.
class Replay {
  declare events:MboEvent[];
  declare end:number;
  declare flow:Flow;
  declare pos:number;
  declare time:number;
  declare volume:number;
  declare cvd:number;
  declare unknown:number;
  declare aggressor:string|null;
  declare bars:Map<number,FootprintBar&{start:number}>;
  declare trades:Trade[];
  declare profile:Map<number,number>;
  declare orders:Map<string,RestingOrder>;
  declare levels:Map<string,MboLevel>;
  declare bbo:Required<Quote>;
  constructor(events:MboEvent[]) {
    this.events = events;
    this.end = events.at(-1)?.[0]??0;
    this.reset();
  }
  reset() {
    this.flow = new (typeof module==="undefined"?Flow:require("./flow.js").Flow)();
    this.pos = this.time = this.volume = this.cvd = this.unknown = 0;
    this.aggressor=null;this.bars = new Map();
    this.trades = [];
    this.profile = new Map();
    this.orders = new Map();
    this.levels = new Map();
    this.bbo = {B: null, A: null};
  }
  change(id:string, side:Side, price:number, qty:number, ms:number, reason:string, matched=0) {
    const key = side + price;
    const queue = this.levels.get(key) || {size:0, ids:new Map()};
    const before = queue.ids.get(id) || 0;
    const prior=this.orders.get(id);
    this.flow.log(id,ms,price,side,before,qty,matched,reason);
    if(reason!=='snapshot')this.flow.move(ms,price,side,qty-before,matched);
    queue.size += qty - before;
    if (qty) {
      if (qty > before) queue.ids.delete(id);
      queue.ids.set(id, qty);
      this.orders.set(id, {side, price, qty, since:prior?.since??ms, snapshot:prior?.snapshot??(reason==='snapshot')});
      this.levels.set(key, queue);
      const best = this.bbo[side];
      if (best === null || (side === 'B' ? price>best : price<best)) this.bbo[side] = price;
    } else {
      queue.ids.delete(id);
      this.orders.delete(id);
      if (!queue.size) {
        this.levels.delete(key);
        if (this.bbo[side] === price) {
          let best:number|null = null;
          for (const k of this.levels.keys()) {
            if (k[0] !== side) continue;
            const p = Number(k.slice(1));
            if (best === null || (side==='B' ? p>best : p<best)) best=p;
          }
          this.bbo[side]=best;
        }
      }
    }
    this.flow.record(ms,price,this.levels.get('B'+price)?.size||0,this.levels.get('A'+price)?.size||0);
  }
  trade(ms:number, side:TradeSide, price:number, qty:number) {
    const m = Math.floor(ms/60000);
    const bar = this.bars.get(m) || {m,open:price,high:price,low:price,close:price,
      volume:0,delta:0,rows:new Map(),start:this.cvd};
    this.bars.set(m,bar);
    const row = bar.rows.get(price) || {sell:0,buy:0,unknown:0};
    const delta = side==='B' ? qty : side==='A' ? -qty : 0;
    if (!delta) this.unknown+=qty;
    row[delta>0?'buy':delta<0?'sell':'unknown']+=qty;
    bar.rows.set(price,row);
    this.profile.set(price,(this.profile.get(price)||0)+qty);
    bar.high=Math.max(bar.high,price);
    bar.low=Math.min(bar.low,price);
    bar.close=price;
    bar.volume+=qty;
    bar.delta+=delta;
    this.cvd+=delta;
    this.volume+=qty;
    this.trades.push({ms,side,price,qty});
  }
  apply([recv,action,side,price,qty,id,flags]:MboEvent,ms=recv) {
    if (action==='R') {
      this.flow.depth.clear(); this.flow.pending.clear(); this.flow.moves=[];
      this.aggressor=null;this.orders.clear(); this.levels.clear(); this.bbo={B:null,A:null};
      return;
    }
    // F is informational. A repriced aggressor can also receive its own F.
    const key=side+price+'/'+id;
    if(action==='F'){
      if(this.aggressor===side+'/'+id&&id!=='0')return;
      this.flow.pending.set(key,(this.flow.pending.get(key)||0)+qty);
      return;
    }
    if(action==='N')return;
    if (action==='T'){this.aggressor=side+'/'+id;return this.trade(ms,side,price,qty)}
    const old=this.orders.get(id)!;
    if (!['A','M','C'].includes(action) || !['A','B'].includes(side) ||
        (action==='A' ? old : !old)) throw Error('Invalid MBO transition at '+this.pos);
    let matched=0;
    if (action==='C') {
      if (old.side!==side || old.price!==price || old.qty<qty) throw Error('Invalid size or price');
      const pending=this.flow.pending.get(key)||0;
      matched=Math.min(pending,qty);
      this.flow.pending.set(key,pending-matched);
      qty=old.qty-qty;
    } else if(action==='M'&&old.side===side&&old.price===price&&qty<old.qty){
      const pending=this.flow.pending.get(key)||0;
      matched=Math.min(pending,old.qty-qty);
      this.flow.pending.set(key,pending-matched);
    } else if (old && (old.side!==side || old.price!==price)) {
      this.change(id,old.side,old.price,0,ms,'move');
    }
    this.change(id,side as Side,price,qty,ms,(flags&32)?'snapshot':action,matched);
  }
  seek(ms:number) {
    const target=Math.max(0,Math.min(this.end,Math.floor(ms)));
    if (target<this.time) this.reset();
    // Don't publish a partial multi-record event. Preserve file order within a millisecond.
    while (this.pos<this.events.length && this.events[this.pos][0]<=target) {
      let end=this.pos;
      while (end<this.events.length && !(this.events[end][6]&128)) end++;
      if (end===this.events.length || this.events[end][0]>target) break;
      while (this.pos<=end) this.apply(this.events[this.pos++],this.events[end][0]);
      this.flow.pending.clear();this.aggressor=null;
    }
    this.time=target;
    return this;
  }
}
if (typeof module !== 'undefined') module.exports=Replay;
