// Called after both packers. Never copy a directory of local feed data into Pages.
import assert from 'node:assert/strict';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const dir = 'cme-monitor-demo';
const license = readFileSync('LICENSE', 'utf8').trimEnd();
const main = readFileSync(dir + '/index.html', 'utf8');
const pulse = readFileSync('.local-data/pulse/index.html', 'utf8');
assert(license.startsWith('MIT License\n'));
for (const page of [main, pulse]) {
  assert(page.includes(license), 'Missing MIT notice');
  assert(!/ritToken|\.cmelog|\/Users\/|ESZ5/.test(page), 'Unexpected local content');
}
assert(main.includes('class="hosted"') && main.includes('const events=[];') && main.includes('const midnightSample=[];'));
assert(!/https?:|WebSocket|fetch\(/i.test(pulse));
const frames = JSON.parse(pulse.match(/<script type="application\/json" id="fixture">(.+?)<\/script>/)[1]);
assert.equal(frames.length, 147);
mkdirSync(dir + '/pulse', {recursive: true});
writeFileSync(dir + '/pulse/index.html', pulse);
writeFileSync(dir + '/LICENSE', license + '\n');
console.log('Built public chart, synthetic replay and MIT notice. No deployment.');
