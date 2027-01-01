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
