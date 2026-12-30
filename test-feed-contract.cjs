// Exercise the actual emitted guard without a DOM, network, or credentials.
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');
const assert=require('node:assert/strict');
const script=readFileSync(__dirname+'/replay/rithmic.js','utf8').split('const ritToken=')[0];
const guard=runInNewContext(script+'\nisRitFeed');
const session={symbol:'ESH7',epoch:1,connection:'測試',system:'Rithmic Test',engine:'Rust',stopped:false,limit:0};
const feed={...session,rows:[[400,'B',7,2,[3,4]],[401,'A',5,null,null]],seen:123.5,ticks:[[1,123400,400,2,'N']],
  events:[[123400,'未配對減量',400,1,'B']],signals:[],bbo:{B:400,A:401},cursor:1,gaps:0,pairs:0,image:true};
assert(guard(session,'ES'));
assert(guard(feed,'ES'));
assert(guard({...feed,peaks:[[400,'B',90]],heatLost:false,totals:[123400,0,0,2,0,0,0,2]},'ES'));
for(const patch of [{peaks:[[400,'N',7]]},{peaks:[[0,'A',3]]},{heatLost:1},{totals:[1,2,3,4,5,6,7,8]}])
  assert(!guard({...feed,...patch},'ES'));
const sample={id:1,kind:'sweep',side:'B',ms:120000,end:120050,lo:400,hi:402,qty:12,orders:1,fills:3,hidden:0,refreshes:0,priority:false,native:false};
const audit={at:123500,rawSeq:1,nativeSeq:1,raw:[sample],native:[{...sample,native:true}]};
const withAudit=patch=>({...feed,mbo:{active:1,prints:1,events:[],audit:{...audit,...patch}}});
assert(guard(withAudit({}),'ES'));
for(const patch of [{at:NaN},{rawSeq:0},{nativeSeq:0},{native:[sample]},{raw:[sample,sample]},
  {raw:[{...sample,hi:399}]},{raw:[{...sample,native:true}]},{native:null}])assert(!guard(withAudit(patch),'ES'));
assert(guard({...feed,rows:[[400,'B',10,9,[1,1,1,1,1,1,1,1]],[401,'A',4,2,null]]},'ES'));
assert(!guard(feed,'NQ'));
for(const patch of [
  {rows:[[400,'B',7,null,[7]]]}, {rows:[[400,'B',7,2,[7]]]}, {rows:[[400,'B',7,0,[]]]},
  {rows:[[400,'B',7,2,[3,3]]]}, {rows:[[400,'B',9,9,[2,1,1,1,1,1,1,1]]]}, {rows:[[400,'B',2,3,null]]},
  {ticks:[[1,123400,400,-2,'A']]}, {ticks:[[1,123400,400,1,'Z']]}, {cursor:3}, {seen:NaN},
  {events:[[123400,'<span>invalid</span>',400,1,'B']]}, {bbo:{B:'400'}}, {ticks:null}, {stopped:'false'}
])assert(!guard({...feed,...patch},'ES'),JSON.stringify(patch));
const agent=readFileSync(__dirname+'/replay/agent.js','utf8').split('async function ingestAgent')[0];
const batch=runInNewContext(agent+'\nagentBatch',{markets:['BTCUSDT','ETHUSDT']});
const row={symbol:'BTCUSDT',trades:[[1800000000000,9,101.5,-20]]};
assert.equal(batch(row).tape[0].side,'A');
for(const bad of [null,{}, {...row,frames:[]}, {...row,symbol:'NQ'}, {...row,trades:[[1800000000000,9,0,-20]]}])assert.throws(()=>batch(bad));
const {WallFlow}=require('./replay/wall-flow.js');
const flow=new WallFlow();
for(const [id,ms] of [[1,1000],[2,1000],[3,1005],[4,1003],[5,1003]]){
  flow.trade({id,ms,exact:10,side:'B',qty:100000000},'1',1);
}
assert.deepEqual(flow.prints.map(t=>t.id),[4,5]);
console.log('PASS: native API, recorder import and out-of-order trade guards');
