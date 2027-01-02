// Exercise only the distributable files. No gateway, browser profile or live data.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {Script} = require('node:vm');
const read = path => readFileSync(path, 'utf8');
const chart = read('dist/index.html');
const pulse = read('dist/pulse/index.html');
assert.equal(read('dist/LICENSE'), read('LICENSE'));
for (const page of [chart, pulse]) {
  assert(page.includes(read('LICENSE').trim()));
  assert.doesNotMatch(page, /ritToken|\.cmelog|\.local-data|\/Users\/|ESZ5|127\.0\.0\.1|localhost/);
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  new Script(scripts[0][1]);
}
assert.match(chart,/const LiveScenarios=/);
assert.match(chart,/const livePanel=/);
assert.match(chart,/const LiveForward\s*=/);
for(const id of ['forwardPanel','forward10','forward30','forward60','forward300','forwardSide','forwardReset','controlPanel','controlRows','controlDiff','pairPanel','pairRows','crossRows','scenarioPreview','revisionRows','depthHealth'])
  assert.equal(chart.split('id="'+id+'"').length,2);
assert.equal(chart.match(/id="scenarioPanel"/g)?.length,1);
for(const k of ['breakout','falseBreak','defense','continuation','reversal','vacuum','stopReversal'])
  assert(chart.match(/<select id="scenarioFilter"[\s\S]*?<\/select>/)?.[0].includes('value="'+k+'"'));
assert.match(chart, /class="hosted"/);
assert.match(chart, /const events=\[\];/);
assert.match(chart, /const midnightSample=\[\];/);
assert.match(chart, /const deadline=0; \/\* LOCAL_DOM_DEADLINE \*\//);
assert.doesNotMatch(pulse, /https?:|WebSocket|fetch\(/i);
const frames = JSON.parse(pulse.match(/id="fixture">(.+?)<\/script>/)[1]);
assert.deepEqual(frames, JSON.parse(read('replay/fixtures/pulse.json')));
assert.equal(frames.length, 147);
assert(frames[0].ESH7 && frames[0].NQH7);
console.log('PASS public chart, license and 147 synthetic replay frames');
// Run the bundled browser factory with fractional BTC, one observation per sweep.
const code=chart.slice(chart.indexOf('const createBtcRecovery='),chart.indexOf('const livePanel='));
const create=new Script(code+'\n;createBtcRecovery').runInNewContext();
let latest,stats;
const study=create((e,s)=>{latest=e;stats=s});
const side=(p,d)=>Array.from({length:10},(_,i)=>[p+i*d,.05]);
const depth=(t,p)=>study.depth(t,t,side(p,-1),side(p+1,1));
function sweep(t){
  depth(t,400);
  for(const p of [401,402,403])study.trade(t+10,t+10,p,.02,1);
  depth(t+100,403);depth(t+600,403);
  assert.equal(latest.prediction,1);assert.equal(latest.qty,.06);
}
sweep(1000);
for(let t=2100;t<=301600;t+=500)depth(t,404);
assert(stats.every(s=>s.n===1&&s.wins===1&&s.follow===1));
sweep(302000);study.expire(303600);
assert(stats.every(s=>s.excluded===1&&s.n===1));
study.reset();assert(stats.every(s=>!s.n&&!s.excluded));
assert(!chart.includes('/sweep-study'));
console.log('PASS hosted BTC recovery, paired direction, 4 horizons, stale depth and reset');
