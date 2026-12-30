// node replay/mbo-lab-test.cjs  (the sample part reads the public ESZ5 excerpt .local-data/sample.csv)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Replay = require('./engine.js');
const Lab = require('./mbo-lab.js');

// Synthetic product: prices are arbitrary ticks, unrelated to ES.
let clock = 0;
const event = (ms, ...rows) => rows.map((x, i) => [ms, x[0], x[1], x[2], x[3], x[4], i === rows.length - 1 ? 128 : 0]);
const run = events => new Lab.Analyzer(events).sync(events.length);

{ // Queue priority and lifecycle: increase and price move lose priority.
  const events = [
    ...event(1, ['A', 'B', 70, 5, 'a']), ...event(2, ['A', 'B', 70, 3, 'b']), ...event(3, ['A', 'B', 70, 2, 'c']),
    ...event(4, ['M', 'B', 70, 9, 'a']), ...event(5, ['M', 'B', 70, 1, 'b']),
    ...event(6, ['T', 'A', 70, 1, 'x'], ['F', 'B', 70, 1, 'c'], ['C', 'B', 70, 2, 'c']),
    ...event(7, ['M', 'B', 69, 9, 'a'])];
  const r = new Replay(events).seek(5);
  assert.deepEqual(Lab.queueAt(r, 'B', 70).map(x => [x.id, x.ahead, x.behind]), [['b', 0, 11], ['c', 1, 9], ['a', 3, 0]]);
  const a = run(events);
  assert.deepEqual(a.lifecycle('c', events.length).map(x => x.type), ['新增', '被動成交', '成交＋減量']);
  assert.deepEqual(a.lifecycle('a', events.length).map(x => x.type), ['新增', '增量（排隊重排）', '移價']);
  assert.deepEqual(a.lifecycle('a', 4).map(x => x.after), [5, 9]);
  assert.equal(a.fills[0].trade.id, 'x');
}
{ // Sweep and stop candidate with aggressor IDs; never emitted for a single aggressor.
  const book = event(1, ['A', 'B', 100, 2, 'b1'], ['A', 'B', 99, 2, 'b2'], ['A', 'B', 98, 2, 'b3']);
  const one = run([...book, ...event(2,
    ['T', 'A', 100, 2, 'm'], ['F', 'B', 100, 2, 'b1'], ['T', 'A', 99, 2, 'm'], ['F', 'B', 99, 2, 'b2'])]);
  assert.deepEqual([one.sweeps.length, one.sweeps[0].levels, one.sweeps[0].passive, one.stops.length], [1, 2, 2, 0]);
  const two = run([...book, ...event(2,
    ['T', 'A', 100, 2, 'm'], ['F', 'B', 100, 2, 'b1'], ['T', 'A', 99, 2, 's'], ['F', 'B', 99, 2, 'b2'])]);
  assert.deepEqual([two.sweeps.length, two.stops.length, two.stops[0].aggressors, two.stops[0].levels], [0, 1, 2, 2]);
}
{ // Without aggressor IDs the result stays an inference and says so (aggressors null).
  const a = run([...event(10, ['T', 'B', 50, 1, '0']), ...event(20, ['T', 'B', 51, 1, '0']), ...event(500, ['T', 'B', 52, 1, ''])]);
  assert.equal(a.stops.length, 1);
  assert.equal(a.stops[0].aggressors, null);
  assert.equal(a.sweeps.length, 0);
}
{ // Same-ID refill, overfill, and the weaker new-ID refill.
  const same = [...event(1, ['A', 'A', 10, 5, 'ice'])];
  for (let t = 2; t < 5; t++) same.push(...event(t, ['T', 'B', 10, 5, 'm' + t], ['F', 'A', 10, 5, 'ice'], ['M', 'A', 10, 5, 'ice']));
  let hit = Lab.latestIcebergs(run(same), same.length, 10, 2)[0];
  assert.deepEqual([hit.type, hit.filled, hit.shown, hit.refills], ['same', 15, 5, 3]);
  assert.equal(Lab.latestIcebergs(run(same), 4, 10, 2).length, 0); // only one refill known then
  const over = [...event(1, ['A', 'A', 10, 2, 'h']), ...event(2, ['T', 'B', 10, 12, 'm'], ['F', 'A', 10, 12, 'h'], ['C', 'A', 10, 2, 'h'])];
  assert.equal(Lab.latestIcebergs(run(over), over.length, 10, 2)[0].hidden, 10);
  const swap = [];
  for (let i = 0; i < 3; i++) swap.push(...event(i * 100, ['A', 'A', 10, 4, 'n' + i]),
    ...event(i * 100 + 1, ['T', 'B', 10, 4, 'm' + i], ['F', 'A', 10, 4, 'n' + i], ['C', 'A', 10, 4, 'n' + i]));
  hit = Lab.latestIcebergs(run(swap), swap.length, 8, 2)[0];
  assert.deepEqual([hit.type, hit.refills, hit.filled], ['swap', 2, 8]);
}
{ // Reset ends a lifecycle; partial events are not consumed.
  const events = [...event(1, ['A', 'B', 7, 1, 'z']), ...event(2, ['R', 'N', 0, 0, '0']),
    [3, 'A', 'B', 7, 1, 'y', 0]];
  const a = run(events);
  assert.equal(a.pos, 2);
  assert.deepEqual(a.lifecycle('z', a.pos).map(x => x.type), ['新增', '簿重置']);
  assert.equal(a.lifecycle('y', a.pos).length, 0);
}
{ // A repriced order that aggresses reports its own F: it is not a passive fill.
  const events = [...event(1, ['A', 'A', 20, 1, 'p'], ['A', 'B', 18, 1, 'agg']),
    ...event(2, ['T', 'B', 20, 1, 'agg'], ['F', 'B', 20, 1, 'agg'], ['F', 'A', 20, 1, 'p'], ['C', 'B', 18, 1, 'agg'], ['C', 'A', 20, 1, 'p'])];
  const a = run(events);
  assert.deepEqual(a.fills.map(f => [f.id, f.trade.id]), [['p', 'agg']]);
  assert.deepEqual(a.lifecycle('agg', events.length).map(x => x.type), ['新增', '主動成交', '主動方成交回報', '離簿']);
}
{ // Two events sharing a millisecond stay separate in the lifecycle.
  const events = [...event(1, ['T', 'B', 20, 1, 'q'], ['A', 'B', 20, 5, 'q']),
    ...event(1, ['T', 'A', 20, 2, 's'], ['F', 'B', 20, 2, 'q'], ['M', 'B', 20, 3, 'q'])];
  assert.deepEqual(run(events).lifecycle('q', events.length).map(x => x.type), ['主動成交', '新增', '被動成交', '成交改量']);
}
{ // Unpaired F does not count as a confirmed passive fill or a replenishment.
  const a=run([...event(1,['A','A',10,3,'i']),...event(2,['F','A',10,15,'i'])]);
  assert.equal(a.icebergs.length,0);
}
{ // An unrelated opposite trade ends an inferred stop chain.
  const a=run([...event(1,['T','B',50,1,'0']),...event(2,['T','A',49,1,'0']),...event(3,['T','B',51,2,'0'])]);
  assert.equal(a.stops.length,0);
}
console.log('PASS: synthetic queue, lifecycle, sweeps, stop/iceberg candidates, reset, event boundaries');

// Public ESZ5 sample.
const lines = fs.readFileSync(__dirname + '/../.local-data/sample.csv', 'utf8').trim().split('\n');
const keys = lines.shift().split(',');
const col = Object.fromEntries(keys.map((k, i) => [k, i]));
const events = lines.map(line => {
  const c = line.split(','), ts = c[col.ts_recv];
  return [(+ts.slice(11, 13) * 3600 + +ts.slice(14, 16) * 60 + +ts.slice(17, 19)) * 1000 + +ts.slice(20, 23),
    c[col.action], c[col.side], Math.round(Number(c[col.price] || 0) * 4), +c[col.size], c[col.order_id], +c[col.flags]];
});
const r = new Replay(events);
let t0 = performance.now();
r.seek(r.end);
const engineMs = performance.now() - t0;
t0 = performance.now();
const full = new Lab.Analyzer(events).sync(r.pos);
const scanMs = performance.now() - t0;

const id = '6415555952189';
const life = full.lifecycle(id, r.pos);
const first = life.find(x => x.type === '新增');
assert.equal(first.after, 119);
console.log('example ID rows before resting:', life.slice(0, life.indexOf(first)).map(x => x.type + ' ' + x.size));
assert.equal(life.filter(x => x.type === '被動成交').reduce((n, x) => n + x.size, 0), 119);
assert.equal(life.filter(x => x.type === '被動成交').reduce((n, x) => n + x.size, 0),
  events.filter(e => e[1] === 'F' && e[5] === id).reduce((n, e) => n + e[4], 0));
assert.equal(life.filter(x => x.type === '成交改量').length > 0, true); // CME reports partial fills as F then M
assert.equal(life.at(-1).after, 0);
const aggressorReports = events.filter(e => e[1] === 'F').length - full.fills.length;
const unmatched = full.fills.filter(f => !f.trade).length;
const mismatched = full.fills.filter(f => f.trade && f.trade.filled !== f.trade.qty).length;
assert.deepEqual([full.fills.length,aggressorReports,unmatched,mismatched],[8429,95,0,0]);
assert.equal(full.fills.reduce((sum,x)=>sum+x.qty,0),r.volume);
assert.equal(r.flow.logs.get(id).reduce((sum,row)=>sum+row.matched,0),119);

// Incremental stepping equals one pass, and a rewind view never sees the future.
const step = new Lab.Analyzer(events);
const walker = new Replay(events);
for (let ms = 0; ms <= r.end; ms += 9973) step.sync(walker.seek(ms).pos);
step.sync(r.pos);
for (const k of ['fills', 'sweeps', 'stops', 'icebergs']) assert.deepEqual(step[k], full[k], k);
for (const ms of [354928, 3000000, 100]) {
  const at = new Replay(events).seek(ms);
  const fresh = new Lab.Analyzer(events).sync(at.pos);
  for (const k of ['fills', 'sweeps', 'stops', 'icebergs'])
    assert.equal(Lab.upTo(full[k], at.pos), fresh[k].length, k);
  assert.deepEqual(full.lifecycle(id, at.pos), fresh.lifecycle(id, at.pos));
  // Analyzer book agrees with the engine book.
  assert.equal(fresh.orders.size, at.orders.size);
  for (const [oid, o] of at.orders) {
    const mine = fresh.orders.get(oid);
    assert.deepEqual([mine.side, mine.price, mine.qty], [o.side, o.price, o.qty]);
  }
}
for (const side of ['B', 'A']) {
  const q = Lab.queueAt(r, side, r.bbo[side]);
  assert.equal(q.at(-1).ahead + q.at(-1).qty, r.levels.get(side + r.bbo[side]).size);
}
const ice = Lab.latestIcebergs(full, r.pos, 10, 2, Infinity);
assert.equal(ice.length,8);
assert.equal(new Set(ice.map(i=>i.id)).size,7);
for (const t of [...full.sweeps,...full.stops]){
  assert.equal(t.executions.reduce((s,[,q])=>s+q,0),t.qty);
  assert.equal(new Set(t.executions.map(([p])=>p)).size,t.levels);
}
console.log('PASS: sample lifecycle, incremental = one pass, rewind filter, book agreement');
console.log({records: events.length, engineMs: Math.round(engineMs), analyzerMs: Math.round(scanMs),
  passiveFills: full.fills.length, aggressorReports, unmatchedFills: unmatched, qtyMismatchFills: mismatched,
  sweeps3: full.sweeps.filter(x => x.levels >= 3).length, stops3: full.stops.filter(x => x.levels >= 3).length,
  icebergSame: ice.filter(x => x.type === 'same').length, icebergOver: ice.filter(x => x.hidden).length,
  icebergSwap: ice.filter(x => x.type === 'swap').length});

{ // UI smoke test with a minimal DOM, in the same single-script scope the build produces.
  const node = () => ({innerHTML: '', textContent: '', value: '', dataset: {}, hidden: false,
    classList: {toggle() {}}, blur() {}, appendChild() {}});
  const parts = {'.mboLevel': node(), '.mboId': node(), '.mboNote': node(), table: node()};
  const section = {...node(), querySelector: s => parts[s], querySelectorAll: () => []};
  const calls = [];
  const context = {document: {getElementById: () => section, createElement: node, head: node(), activeElement: null},
    r, live: false, playing: false, picked: null, focused: null, Date, setTimeout, clearTimeout,
    fmt: p => (p / 4).toFixed(2), qty: String, age: String, precise: String, canSeek: () => true,
    jump: ms => calls.push(['jump', ms]), pick: (p, i = null) => calls.push(['pick', p, i])};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(__dirname + '/mbo-lab.js', 'utf8'), context);
  const click = (attr, dataset) => section.onclick({target: {closest: s => s === attr ? {dataset} : null}});
  context.renderMboLab();
  context.focused = id;
  for (const tab of ['queue', 'life', 'fills', 'ice', 'stops', 'sweeps']) {
    t0 = performance.now();
    click('[data-tab]', {tab});
    assert.match(parts.table.innerHTML, /<tbody>/, tab);
    assert.doesNotMatch(parts.table.innerHTML, /undefined|NaN/, tab);
    console.log('render', tab, (performance.now() - t0).toFixed(1) + 'ms');
  }
  click('tr[data-p]', {jump: '354928', p: '26870'});
  assert.deepEqual(calls, [['jump', 354928], ['pick', 26870, id]]);
  context.live = true;
  parts.table.innerHTML = 'kept';
  context.renderMboLab();
  assert.equal(parts.table.innerHTML, 'kept');
}
{ // Compiles together with the page scripts without top-level name clashes.
  const all = ['flow', 'engine', 'mbo-lab', 'app'].map(n => fs.readFileSync(__dirname + '/' + n + '.js', 'utf8'));
  new vm.Script(all.join('\n'));
}
console.log('PASS: all six views render, click actions, live guard, script compiles');
