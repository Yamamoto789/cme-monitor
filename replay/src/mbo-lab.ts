// MBO lab. Input is the engine tuple [ms,action,side,ticks,qty,orderId,flags]; no product constants.
const MboLab = (() => {
  interface LabOrder {side:Side;price:number;qty:number;start:number;shown:number;filled:number;refills:number;hidden:number}
  interface TouchedOrder {side:Side;price:number;before:number;fill:number;order?:LabOrder}
  interface AddedOrder {id:string;side:Side;price:number;qty:number}
  interface LabFill {pos:number;ms:number;id:string;side:TradeSide;price:number;qty:number;trade:LabTrade|null}
  interface LabTrade {pos:number;ms:number;side:TradeSide;price:number;qty:number;id:string|null;filled:number;fills:LabFill[]}
  interface LifeRow {ms:number;side:TradeSide;price:number;size:number;before:number;after:number;type:string;from?:number}
  interface SwapChain {ms:number;size:number;filled:number;refills:number;start:number;id:string|null}
  interface PriceChain {ms:number;tip:number;qty:number;lo:number;hi:number;events:number;prices:Set<number>;start:number}
  interface BookTarget {price:number;side:Side}
  const LAST = 128, SNAPSHOT = 32;
  const hasId = (id:string|number|null|undefined) => id !== undefined && id !== null && id !== '' && id !== '0' && id !== 0;

  // Number of records with rec.pos <= pos. Lists are appended in pos order.
  function upTo(list:readonly {pos:number}[], pos:number) {
    let l = 0, h = list.length;
    while (l < h) {
      const m = (l + h) >> 1;
      if (list[m].pos <= pos) l = m + 1; else h = m;
    }
    return l;
  }

  // Forward-only. Every result carries the position of its event end, so a rewind
  // is a filter (rec.pos <= replay.pos) and never a recompute or a look-ahead.
  class Analyzer {
    declare ms:number[]; declare ends:number[]; declare resets:number[];
    declare orders:Map<string,LabOrder>; declare byId:Map<string,number[]>;
    declare fills:LabFill[]; declare sweeps:MboSweep[]; declare stops:MboStop[]; declare icebergs:MboIceberg[];
    declare swap:Map<string,SwapChain>; declare last:Record<Side,PriceChain|null>;
    declare events:MboEvent[]; declare pos:number; declare refillMs:number; declare chainMs:number;
    constructor(events:MboEvent[], {refillMs = 500, chainMs = 100} = {}) {
      this.events = events;
      this.refillMs = refillMs;
      this.chainMs = chainMs;
      this.pos = 0;
      this.ms = [];
      this.ends = [];
      this.byId = new Map();
      this.resets = [];
      this.orders = new Map();
      this.fills = [];
      this.sweeps = [];
      this.stops = [];
      this.icebergs = [];
      this.clearChains();
    }
    clearChains() {
      this.swap = new Map();
      this.last = {B: null, A: null};
    }
    sync(pos:number) {
      const events = this.events, limit = Math.min(pos, events.length);
      while (this.pos < limit) {
        let end = this.pos;
        while (end < events.length && !(events[end][6] & LAST)) end++;
        if (end >= limit) break;
        this.event(this.pos, end);
        this.pos = end + 1;
      }
      return this;
    }
    event(from:number, end:number) {
      const events = this.events, ms = events[end][0], pos = end + 1;
      const touched = new Map<string,TouchedOrder>(), trades:LabTrade[] = [], added:AddedOrder[] = [];
      let trade:LabTrade|null = null;
      const note = (id:string, o:LabOrder) => {
        let t = touched.get(id);
        if (!t) touched.set(id, t = {before: o.qty, side: o.side, price: o.price, fill: 0});
        return t;
      };
      for (let i = from; i <= end; i++) {
        const [, action, side, price, qty, id, flags] = events[i];
        this.ms[i] = ms; this.ends[i] = pos;
        if (action === 'R') {
          this.orders.clear(); this.clearChains(); touched.clear(); this.resets.push(i); trade = null; trades.length = added.length = 0;
          continue;
        }
        if (hasId(id)) {
          const rows = this.byId.get(id);
          if (rows) rows.push(i); else this.byId.set(id, [i]);
        }
        if (action === 'T') {
          trade = {pos, ms, side, price, qty, id: hasId(id) ? id : null, filled: 0, fills: []};
          trades.push(trade);
          continue;
        }
        const old = this.orders.get(id);
        if (action === 'F') {
          // A resting order repriced to cross also gets an F under its own aggressor ID: not passive.
          if (trade && trade.id === id && trade.side === side) continue;
          // Pairing relies on record order inside one event: T, then its passive F rows.
          const match = trade && trade.price === price && trade.side !== side && trade.side !== 'N' ? trade : null;
          const fill = {pos, ms, id, side, price, qty, trade: match};
          if (match) { match.filled += qty; match.fills.push(fill); }
          this.fills.push(fill);
          if (match && old && old.side === side && old.price === price) note(id, old).fill += qty;
          continue;
        }
        if (action === 'A' && side!=='N') {
          this.orders.set(id, {side, price, qty, start: pos, shown: qty, filled: 0, refills: 0, hidden: 0});
          if (!(flags & SNAPSHOT)) added.push({id, side, price, qty});
        } else if (action === 'M' || action === 'C') {
          if (!old) continue;
          note(id, old);
          if (action === 'C') old.qty -= qty;
          else {
            if(side==='N')continue;
            if (old.price !== price || old.side !== side) {
              // A new resting price cannot inherit hidden volume from the previous level.
              this.orders.set(id, {side, price, qty, start: pos, shown: qty, filled: 0, refills: 0, hidden: 0});
              touched.get(id)!.order = old;
              continue;
            }
            old.price = price; old.side = side; old.qty = qty; old.shown = Math.max(old.shown, qty);
          }
          if (old.qty <= 0) { old.qty = 0; this.orders.delete(id); }
          const t = touched.get(id)!;
          t.order = old;
        }
      }
      this.refills(pos, ms, touched, added);
      this.aggressors(pos, ms, trades);
    }
    refills(pos:number, ms:number, touched:Map<string,TouchedOrder>, added:AddedOrder[]) {
      for (const [id, t] of touched) {
        if (!t.fill) continue;
        const o = t.order || this.orders.get(id);
        if (!o) continue;
        const live = this.orders.get(id);
        const after = live === o && live.price === t.price && live.side === t.side ? live.qty : 0;
        const refill = Math.max(0, after - Math.max(0, t.before - t.fill));
        o.filled += t.fill;
        o.hidden += Math.max(0, t.fill - t.before);
        if (refill) o.refills++;
        o.shown = Math.max(o.shown, after);
        if (o.refills || o.hidden) this.icebergs.push({pos, ms, key: 'id:' + id + ':' + o.start, type: 'same', id,
          side: t.side, price: t.price, before: t.before, clip: t.fill, after, filled: o.filled, shown: o.shown, refills: o.refills, hidden: o.hidden});
        // Fully filled clip: a same-size new order at this price may be a synthetic refill.
        if (!live && t.fill >= t.before && o.shown >= 2) {
          const key = t.side + t.price;
          const prior = this.swap.get(key);
          const chain:SwapChain = prior && prior.id === id ? prior : {filled: 0, refills: 0, start: pos,ms,size:o.shown,id:null};
          Object.assign(chain, {ms, size: o.shown, filled: chain.filled + o.filled, id: null});
          this.swap.set(key, chain);
        }
      }
      for (const {id, side, price, qty} of added) {
        const key = side + price, chain = this.swap.get(key);
        if (!chain || chain.id !== null) continue;
        if (ms - chain.ms > this.refillMs) { this.swap.delete(key); continue; }
        if (qty !== chain.size) continue;
        chain.id = id;
        chain.refills++;
        this.icebergs.push({pos, ms, key: 'px:' + key + ':' + chain.start, type: 'swap', id,
          side, price, filled: chain.filled, shown: chain.size, refills: chain.refills, hidden: 0});
      }
    }
    aggressors(pos:number, ms:number, trades:LabTrade[]) {
      // One group per aggressor ID (or per side when the feed gives none) within the event.
      const groups = new Map<string,Omit<MboSweep,'passive'|'levels'>&{passive:Set<string>}>();
      for (const t of trades) {
        if (t.side !== 'B' && t.side !== 'A') continue;
        const key = t.side + (t.id ?? '');
        let g = groups.get(key);
        if (!g) groups.set(key, g = {pos, ms, side: t.side, id: t.id, qty: 0, paired: 0, executions: [],
          lo: t.price, hi: t.price, first: t.price, last: t.price, prices: new Set(), passive: new Set()});
        g.qty += t.qty; g.paired += t.filled; g.last = t.price;
        g.lo = Math.min(g.lo, t.price); g.hi = Math.max(g.hi, t.price);
        g.prices.add(t.price);
        g.executions.push([t.price, t.qty]);
        for (const f of t.fills) g.passive.add(f.id);
      }
      const sides:Record<Side,MboSweep[]> = {B: [], A: []};
      for (const group of groups.values()) {
        const g:MboSweep={...group,levels:group.prices.size,passive:group.passive.size};
        sides[g.side].push(g);
        if (g.levels >= 2) this.sweeps.push(g);
      }
      for (const side of ['B', 'A'] as const) {
        const list = sides[side];
        if (!list.length) { if (trades.length) this.last[side] = null; continue; }
        const dir = side === 'B' ? 1 : -1;
        const prices = new Set<number>();
        let qty = 0, edge = null, extended = 0;
        for (const g of list) {
          const tip = side === 'B' ? g.hi : g.lo;
          if (edge !== null && (tip - edge) * dir > 0) extended++;
          edge = edge === null || (tip - edge) * dir > 0 ? tip : edge;
          qty += g.qty;
          for (const p of g.prices) prices.add(p);
        }
        const lo = Math.min(...list.map(g => g.lo)), hi = Math.max(...list.map(g => g.hi));
        if (list.some(g => g.id !== null)) {
          this.last[side] = null;
          if (list.some(g => g.id === null)) continue;
          if (list.length >= 2 && extended) this.stops.push({pos, ms, side, lo, hi, qty,
            levels: prices.size, executions: list.flatMap(g => g.executions), aggressors: list.length, ids: list.map(g => g.id)});
          continue;
        }
        // No aggressor ID: only a price chain across neighbouring events can be observed.
        const prev = this.last[side], tip = side === 'B' ? hi : lo;
        const linked = prev && ms - prev.ms <= this.chainMs && (tip - prev.tip) * dir > 0;
        const chain = linked ? {ms, tip, qty: prev.qty + qty, lo: Math.min(prev.lo, lo), hi: Math.max(prev.hi, hi),
          events: prev.events + 1, prices: new Set([...prev.prices, ...prices]), start: prev.start}
          : {ms, tip, qty, lo, hi, events: 1, prices, start: pos};
        this.last[side] = chain;
        if (chain.events >= 2) this.stops.push({pos, ms, side, lo: chain.lo, hi: chain.hi, qty: chain.qty,
          levels: chain.prices.size, aggressors: null, events: chain.events, ids: [], start: chain.start});
      }
    }
    // Full history of one order ID as known at replay position `pos`.
    lifecycle(id:string, pos = this.pos) {
      const out:LifeRow[] = [], rows = this.byId.get(id) || [];
      let qty = 0, price:number|null = null, fill = 0, at = 0, reset = 0, aggressed = null;
      const clear = (until:number) => {
        for (; reset < this.resets.length && this.resets[reset] < until; reset++) {
          if (!qty) continue;
          const last = out[out.length - 1];
          out.push({ms: this.ms[this.resets[reset]], side: last.side, price:price??last.price, size: 0, before: qty, after: 0, type: '簿重置'});
          qty = 0; price = null;
        }
      };
      for (const i of rows) {
        if (i >= pos) break;
        const [, action, side, p, size, , flags] = this.events[i];
        clear(i);
        if (this.ends[i] !== at) { fill = 0; aggressed = null; at = this.ends[i]; }
        const row:LifeRow = {ms: this.ms[i], side, price: p, size, before: qty, after: qty, type: action};
        if (action === 'F') { if(aggressed!==side)fill += size; row.type = aggressed === side ? '主動方成交回報' : '被動成交'; }
        else if (action === 'T') { aggressed = side; row.type = '主動成交'; }
        else if (action === 'A' && side!=='N') { row.after = size; row.type = flags & SNAPSHOT ? '快照' : '新增'; }
        else if (action === 'C') {
          const matched = Math.min(fill, size);
          fill -= matched;
          row.after = Math.max(0, qty - size);
          row.type = matched === size ? '成交扣量' : matched ? '成交＋減量' : row.after ? '部分減量' : '離簿';
        } else if (action === 'M') {
          row.after = size;
          const moved = price !== null && p !== price;
          const matched = Math.min(fill, Math.max(0, qty - size));
          fill -= matched;
          if (moved) { row.type = '移價'; row.from = price!; }
          else row.type = size > qty ? (fill ? '成交後補量' : '增量（排隊重排）') : matched ? '成交改量' : size < qty ? '減量' : '改單';
        } else continue;
        if (action !== 'F' && action !== 'T') { qty = row.after; price = p; }
        out.push(row);
      }
      clear(pos);
      return out;
    }
  }

  // Priority as rebuilt by the engine: receive order, size increase or price move goes to the back.
  function queueAt(replay:Replay, side:Side, price:number) {
    const level = replay.levels.get(side + price);
    if (!level) return [];
    let ahead = 0, n = 0;
    return Array.from(level.ids, ([id, qty]) => {
      const row = {n: ++n, id, qty, ahead, behind: level.size - ahead - qty, order: replay.orders.get(id)!};
      ahead += qty;
      return row;
    });
  }

  function latestIcebergs(a:Analyzer, pos:number, minQty:number, refills:number, limit = 100) {
    const seen = new Set(), out = [];
    for (let i = upTo(a.icebergs, pos) - 1; i >= 0 && out.length < limit; i--) {
      const x = a.icebergs[i];
      if (seen.has(x.key)) continue;
      seen.add(x.key);
      if (x.filled >= minQty && (x.hidden > 0 || x.refills >= refills)) out.push(x);
    }
    return out;
  }

  function recent<T extends {pos:number}>(list:readonly T[], pos:number, test:(item:T)=>boolean = () => true, limit = 100) {
    const out = [];
    for (let i = upTo(list, pos) - 1; i >= 0 && out.length < limit; i--)
      if (test(list[i])) out.push(list[i]);
    return out;
  }

  const esc = (v:unknown) => String(v).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const TABS = [['queue', '佇列位置'], ['life', 'ID 生命週期'], ['fills', '被動成交配對'],
    ['ice', '冰山候選'], ['stops', '停損群候選'], ['sweeps', 'Sweeps Tracker']];
  const opt = {tab: 'queue', levels: 3, minQty: 10, refills: 2};
  let root:HTMLElement, el:{level:HTMLSelectElement;id:HTMLInputElement;note:HTMLDivElement;table:HTMLTableElement};
  let analyzer:Analyzer, signature = '', drawn = 0, timer:number|undefined;
  // UI actions and the lab's views run only on a replay with a real order book.
  const current=()=>r as Replay;

  const name = (s:Side|TradeSide) => s === 'B' ? '買' : s === 'A' ? '賣' : '—';
  const tone = (s:Side|TradeSide) => s === 'B' ? 'green' : s === 'A' ? 'red' : 'muted';
  const head = (...labels:string[]) => '<thead><tr>' + labels.map(l => '<th>' + l + '</th>').join('') + '</tr></thead>';
  const range = (lo:number, hi:number) => fmt(lo) + (lo === hi ? '' : '–' + fmt(hi));
  const short = (id:string) => '<span title="' + esc(id) + '">#' + esc(String(id).slice(-8)) + '</span>';
  const link = (ms:number, p:number, id?:string|null) => ' data-jump="' + ms + '" data-p="' + p + '"' + (id == null ? '' : ' data-id="' + esc(id) + '"') + ' tabindex="0"';
  const none = (n:number, text:string) => '<tr><td colspan="' + n + '" class="muted">' + text + '</td></tr>';

  function mount(section:HTMLElement) {
    root = section;
    const style = document.createElement('style');
    style.textContent = '#mboLab{margin-top:9px}#mboLab .tools input[type=number]{width:70px}#mboLab .mboId{width:190px}' +
      '#mboLab .scroll{max-height:320px}#mboLab td{padding:3px 6px}#mboLab th{position:sticky;top:0;background:var(--panel)}' +
      '#mboLab tbody tr[data-p]{cursor:pointer}#mboLab tbody tr[data-p]:hover{background:#93bfff1f}#mboLab tr.chosen{background:#ffca7630}';
    document.head.appendChild(style);
    const select = (key:'levels'|'refills', label:[text:string,tabs:string], values:number[]) => '<label data-for="' + label[1] + '">' + label[0] + '<select data-opt="' + key + '">' +
      values.map(v => '<option value="' + v + '"' + (v === opt[key] ? ' selected' : '') + '>' + v + '</option>').join('') + '</select></label>';
    root.innerHTML = '<div class="head spread"><h2>MBO 逐單分析</h2><div class="tabs">' +
      TABS.map(([k, label]) => '<button data-tab="' + k + '">' + label + '</button>').join('') + '</div></div>' +
      '<div class="tools"><label>價位<select class="mboLevel" aria-label="佇列價位"></select></label>' +
      '<label>Order ID<input class="mboId" type="text" spellcheck="false" placeholder="貼上完整 ID 後按 Enter"></label>' +
      select('levels', ['最少跨檔', 'sweeps stops'], [2, 3, 5, 8]) +
      '<label data-for="ice">成交量 ≥<input type="number" min="1" data-opt="minQty" value="' + opt.minQty + '"></label>' +
      select('refills', ['補量次數 ≥', 'ice'], [1, 2, 3, 5]) + '</div>' +
      '<div class="hint mboNote"></div><div class="scroll"><table></table></div>';
    el = {level: root.querySelector<HTMLSelectElement>('.mboLevel')!, id: root.querySelector<HTMLInputElement>('.mboId')!,
      note: root.querySelector<HTMLDivElement>('.mboNote')!, table: root.querySelector<HTMLTableElement>('table')!};
    root.onclick = e => {
      const tab = (e.target as Element).closest<HTMLElement>('[data-tab]');
      if (tab?.dataset.tab && Object.hasOwn(views,tab.dataset.tab)) { opt.tab = tab.dataset.tab; render(); return; }
      const row = (e.target as Element).closest<HTMLElement>('tr[data-p]');
      if (row) open(row.dataset);
    };
    root.onkeydown = e => {
      if (!(e.target instanceof HTMLElement)||e.key !== 'Enter') return;
      if (e.target === el.id) find(el.id.value.trim());
      else if (e.target.dataset?.jump) open(e.target.dataset);
    };
    root.onchange = e => {
      if(!(e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement))return;
      const key = e.target.dataset.opt;
      if (key==='levels'||key==='refills'||key==='minQty') { opt[key] = Math.max(1, Number(e.target.value) || 1); render(); }
      else if (e.target === el.level) {
        e.target.blur();
        if (!e.target.value) pick(null);
        else pick(Number(e.target.value.slice(1)));
      }
    };
  }

  function open(data:DOMStringMap) {
    const p = Number(data.p), id = data.id ?? focused;
    if (data.jump !== undefined && canSeek()) jump(Number(data.jump));
    pick(p, id);
  }

  function find(id:string) {
    if (!id) return pick(picked);
    const rows = analyzer.lifecycle(id, current().pos);
    if (!rows.length) { el.note.textContent = '目前回放時間之前找不到此 Order ID。'; return; }
    opt.tab = 'life';
    pick(current().orders.get(id)?.price ?? rows[rows.length - 1].price, id);
  }

  // The side of a picked price comes from the book; a tracked order wins.
  function target():BookTarget|null {
    const order = focused == null ? null : current().orders.get(focused);
    if (order) return {side: order.side, price: order.price};
    const price = picked ?? current().bbo.B ?? current().bbo.A;
    if (price == null) return null;
    return {price, side: current().levels.has('B' + price) ? 'B' : current().levels.has('A' + price) ? 'A' : 'B'};
  }

  function levelOptions(chosen:BookTarget|null) {
    if (document.activeElement === el.level) return;
    let html = '<option value="">自動（買一）</option>', found = false;
    const add = (side:Side, p:number) => {
      const level = current().levels.get(side + p), on = chosen && chosen.side === side && chosen.price === p;
      found ||= !!on;
      html += '<option value="' + side + p + '"' + (on && picked != null ? ' selected' : '') + '>' + name(side) + ' ' + fmt(p) +
        ' · ' + qty(level?.size || 0) + ' 口／' + (level?.ids.size || 0) + ' 筆</option>';
    };
    for (const [side, dir] of [['A', 1], ['B', -1]] as const) {
      const prices = [];
      for (let p = current().bbo[side], i = 0; p != null && i < 200 && prices.length < 10; p += dir, i++)
        if (current().levels.has(side + p)) prices.push(p);
      if (side === 'A') prices.reverse();
      for (const p of prices) add(side, p);
    }
    if (chosen && !found) add(chosen.side, chosen.price);
    el.level.innerHTML = html;
  }

  const views:Record<string,(a:Analyzer,chosen:BookTarget|null)=>[string,string]> = {
    queue(a, chosen) {
      const rows = chosen ? queueAt(current(), chosen.side, chosen.price) : [];
      const at = rows.findIndex(x => x.id === focused);
      const shown = rows.slice(0, 100);
      if (at >= 100) shown.push(rows[at]);
      const mine = at < 0 ? '' : '追蹤單排第 ' + rows[at].n + '／' + rows.length + '，前方 ' + qty(rows[at].ahead) + ' 口，後方 ' + qty(rows[at].behind) + ' 口。';
      return [mine + (chosen ? name(chosen.side) + ' ' + fmt(chosen.price) + '。' : '') +
        '順位為推估：依資料接收順序重建，增量與移價排到隊尾；不含隱藏量與隱含單，實際撮合優先權可能不同。' + (rows.length > 100 ? '只列前 100 筆。' : ''),
      head('順位', 'Order ID', '掛量', '前方量', '後方量', '同價時間') + '<tbody>' + (shown.map(x =>
        '<tr data-p="' + chosen!.price + '" data-id="' + esc(x.id) + '" tabindex="0" class="' + (x.id === focused ? 'chosen' : '') + '"><td>' + x.n + '</td><td>' + short(x.id) +
        '</td><td>' + qty(x.qty) + '</td><td>' + qty(x.ahead) + '</td><td>' + qty(x.behind) + '</td><td>' + (x.order.snapshot ? '≥' : '') + age(current().time - x.order.since) + '</td></tr>').join('') ||
        none(6, '此價位目前沒有可見掛單')) + '</tbody>'];
    },
    life(a) {
      const rows = focused == null ? [] : a.lifecycle(focused, current().pos);
      const filled = rows.reduce((n, x) => n + (x.type === '被動成交' ? x.size : 0), 0);
      const order = focused == null ? null : current().orders.get(focused);
      return [focused == null ? '在佇列、成交配對或既有掛單清單點選一筆，或貼上完整 Order ID。' :
        'ID ' + esc(focused) + ' · ' + (order ? '簿上 ' + qty(order.qty) + ' 口' : '已不在簿上') + ' · 被動成交 ' + qty(filled) + ' 口。以快照起始的委託，更早歷史未提供。' + (rows.length > 200 ? '只列最近 200 筆。' : ''),
      head('接收 UTC', '事件', '方向', '價位', '事件量', '掛量 前→後') + '<tbody>' + (rows.slice(-200).reverse().map(x =>
        '<tr' + link(x.ms, x.price, focused) + '><td>' + precise(x.ms) + '</td><td>' + x.type + '</td><td class="' + tone(x.side) + '">' + name(x.side) + '</td><td>' +
        (x.from === undefined ? '' : fmt(x.from) + '→') + fmt(x.price) + '</td><td>' + qty(x.size) + '</td><td>' + qty(x.before) + '→' + qty(x.after) + '</td></tr>').join('') ||
        none(6, '尚無紀錄')) + '</tbody>'];
    },
    fills(a) {
      const rows = recent(a.fills, current().pos, f => focused == null || f.id === focused || f.trade?.id === focused);
      return ['被動方 ID、價位、口數來自 F 記錄（資料確認）。主動方依同一事件內 T→F 順序配對；「量吻合」表示該 T 的口數等於所配 F 合計。' + (focused == null ? '' : '目前只列追蹤 ID。'),
      head('接收 UTC', '被動方', '被動 Order ID', '價位', '口數', '主動方 ID', '配對') + '<tbody>' + (rows.map(f =>
        '<tr' + link(f.ms, f.price, f.id) + '><td>' + precise(f.ms) + '</td><td class="' + tone(f.side) + '">' + name(f.side) + '</td><td>' + short(f.id) + '</td><td>' + fmt(f.price) +
        '</td><td>' + qty(f.qty) + '</td><td>' + (f.trade?.id != null ? short(f.trade.id) : '未提供') + '</td><td>' +
        (!f.trade ? '無對應 T' : f.trade.filled === f.trade.qty ? '量吻合' : '量不吻合') + '</td></tr>').join('') || none(7, '尚無被動成交')) + '</tbody>'];
    },
    ice(a) {
      const rows = latestIcebergs(a, current().pos, opt.minQty, opt.refills);
      return ['皆為推估，資料沒有冰山委託旗標。同 ID：成交後顯示量回補（也可能是人工加量），或單次成交超過原顯示量。換 ID：吃完後 ' + a.refillMs + ' ms 內同價同量新單，可能只是不同交易者，證據較弱。',
      head('最後 UTC', '規則', '方向', '價位', 'Order ID', '累積被動成交', '最大顯示', '補量次數', '超出顯示量') + '<tbody>' + (rows.map(x =>
        '<tr' + link(x.ms, x.price, x.id) + '><td>' + precise(x.ms) + '</td><td>' + (x.type === 'swap' ? '換 ID 補量（弱）' : x.hidden ? '同 ID 超量成交' : '同 ID 回補') +
        '</td><td class="' + tone(x.side) + '">' + name(x.side) + '</td><td>' + fmt(x.price) + '</td><td>' + short(x.id) + '</td><td>' + qty(x.filled) + '</td><td>' + qty(x.shown) +
        '</td><td>' + x.refills + '</td><td>' + (x.hidden ? qty(x.hidden) : '—') + '</td></tr>').join('') || none(9, '尚無符合條件的候選')) + '</tbody>'];
    },
    stops(a) {
      const seen = new Set();
      const rows = recent(a.stops, current().pos, x => {
        if (x.levels < opt.levels) return false;
        if (x.start === undefined) return true;
        const key = x.side + x.start;
        return !seen.has(key) && !!seen.add(key);
      });
      return ['僅為候選，非確認：資料不提供委託類型。有主動方 ID 時，條件是同一事件內多個同向主動 ID 且價格持續推進；沒有 ID 時，僅看 ' + a.chainMs + ' ms 內相鄰事件的同向價格連鎖。',
      head('接收 UTC', '主動', '價位區間', '跨檔', '口數', '依據') + '<tbody>' + (rows.map(x =>
        '<tr' + link(x.ms, x.side === 'B' ? x.hi : x.lo) + '><td>' + precise(x.ms) + '</td><td class="' + tone(x.side) + '">' + name(x.side) + '</td><td>' + range(x.lo, x.hi) +
        '</td><td>' + x.levels + '</td><td>' + qty(x.qty) + '</td><td title="' + esc(x.ids.join(' ')) + '">' +
        (x.aggressors ? '同事件 ' + x.aggressors + ' 個主動 ID' : x.events + ' 個事件價格連鎖（無主動 ID）') + '</td></tr>').join('') || none(6, '尚無符合條件的候選')) + '</tbody>'];
    },
    sweeps(a) {
      const total = {B: [0, 0], A: [0, 0]};
      for (let i = upTo(a.sweeps, current().pos) - 1; i >= 0; i--) {
        const x = a.sweeps[i];
        if (x.levels >= opt.levels) { total[x.side][0]++; total[x.side][1] += x.qty; }
      }
      const rows = recent(a.sweeps, current().pos, x => x.levels >= opt.levels);
      return ['累積：主動買 ' + total.B[0] + ' 次／' + qty(total.B[1]) + ' 口，主動賣 ' + total.A[0] + ' 次／' + qty(total.A[1]) +
        ' 口。跨檔＝同一事件、同一主動 ID 的不同成交價數；沒有 ID 時按同事件同方向合併（推估）。',
      head('接收 UTC', '主動', '價位區間', '跨檔', '口數', '被動單數', '主動 Order ID') + '<tbody>' + (rows.map(x =>
        '<tr' + link(x.ms, x.last, x.id) + '><td>' + precise(x.ms) + '</td><td class="' + tone(x.side) + '">' + name(x.side) + '</td><td>' + range(x.lo, x.hi) + '</td><td>' + x.levels +
        '</td><td>' + qty(x.qty) + '</td><td>' + x.passive + '</td><td>' + (x.id != null ? short(x.id) : '未提供（推估）') + '</td></tr>').join('') || none(7, '尚無跨檔掃單')) + '</tbody>'];
    }
  };

  function at(book:Pick<Replay,'events'|'pos'>) {
    if (!analyzer || analyzer.events !== book.events) {
      analyzer = new Analyzer(book.events);
      signature = '';
    }
    return analyzer.sync(book.pos);
  }

  function render() {
    const section = document.getElementById('mboLab');
    if (!section) return;
    const events = r.events;
    if (live || !events || !r.levels) return;
    if (root !== section) { mount(section); signature = ''; }
    at(current());
    const next = [r.pos, r.time, picked, focused, opt.tab, opt.levels, opt.minQty, opt.refills].join('|');
    if (next === signature) return;
    // While playing, repaint at most 4 times a second; the timer paints the last frame.
    clearTimeout(timer); timer = undefined;
    const now = Date.now();
    if (playing && now - drawn < 250) { timer = setTimeout(render, 250); return; }
    signature = next; drawn = now;

    const chosen = target();
    levelOptions(chosen);
    if (document.activeElement !== el.id) el.id.value = focused ?? '';
    for (const b of root.querySelectorAll<HTMLElement>('[data-tab]')) b.classList.toggle('active', b.dataset.tab === opt.tab);
    for (const label of root.querySelectorAll<HTMLElement>('[data-for]')) label.hidden = !label.dataset.for!.split(' ').includes(opt.tab);
    const [note, html] = views[opt.tab](analyzer, chosen);
    el.note.innerHTML = note;
    el.table.innerHTML = html;
  }

  return {Analyzer, at, queueAt, latestIcebergs, recent, upTo, render};
})();
function renderMboLab() { MboLab.render(); }
if (typeof module !== 'undefined') module.exports = MboLab;
