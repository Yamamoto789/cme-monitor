// Allow only the gateway's built-in synthetic fixture. No user file or URL inputs.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('.',import.meta.url)));
const frames=JSON.parse(execFileSync('rust-gateway/target/release/cme-gateway',['demo-frames'],{encoding:'utf8'}));
assert.equal(frames.length,147);
const types=['開啟訂單簿','檢查訂閱','行情訂閱','逐單快照','逐單訂閱','成交','價位深度','逐單更新'];
let prev=-Infinity;
const data=frames.map(({kind,ms,ESH7,NQH7})=>{
  assert(types.includes(kind)&&Number.isSafeInteger(ms)&&ms>=prev&&Math.abs(ms)<1000);
  prev=ms;
  function book(b){
    if(!b)return;
    assert(Number.isInteger(b.trades)&&b.trades>=0&&b.trades<=3);
    const rows=b.rows.map(([p,s,q,n,queue])=>{
      assert(Number.isInteger(p)&&['A','B'].includes(s)&&Number.isInteger(q)&&q>0&&q<=500);
      assert((n===null&&queue===null)||(n===1&&queue.length===1&&queue[0]===q));
      return [p,s,q,n,n===null?null:[q]];
    });
    return {rows,trades:b.trades};
  }
  return {ms,kind,ESH7:book(ESH7),NQH7:book(NQH7)};
});
const qty=data.filter(s=>s.ESH7).map(s=>s.ESH7.rows.find(r=>r[0]===22000)?.[2]).slice(-5);
assert.deepEqual(qty,[20,20,500,500,20]);
assert.equal(data.at(-1).ms-data.at(-3).ms,130);
const html=readFileSync('replay/pulse.html','utf8').replace('/* DATA */',()=>JSON.stringify(data))
  .replace('/* PLAYER */',()=>readFileSync('replay/pulse.js','utf8'));
assert(!/https?:|WebSocket|fetch\(|\.cmelog|fixture-|ritToken|ESZ5|\/Users\//i.test(html));
mkdirSync('.local-data/pulse',{recursive:true});
writeFileSync('.local-data/pulse/index.html',html);
