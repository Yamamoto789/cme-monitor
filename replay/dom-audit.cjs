// Usage: node replay/dom-audit.cjs <directory of YYYY-MM-{bars.json,minutes.json,trades.gz,book_snapshot_25.gz}> <result.csv>
// Binance USD-M BTCUSDT. First UTC day of each month, previous day for warm-up.
const fs=require('node:fs'),vm=require('node:vm'),zlib=require('node:zlib'),assert=require('node:assert/strict');
const [folder,output]=process.argv.slice(2);
const DAY=86400000,QUARTER=900000,quarterAt=t=>Math.floor(t/QUARTER)*QUARTER;
const code=name=>fs.readFileSync(__dirname+'/'+name+'.js','utf8');
const ui={jointMode:{value:'dom'}};
let clock=0;
const {measureDom,gradeDom,jointFlow,domFlow}=vm.runInNewContext(
  code('identify').split('const recognition=')[0]+code('level-flow')+code('sequence')+code('dom-flow')+code('joint')+';({measureDom,gradeDom,jointFlow,domFlow})',
  {DAY,QUARTER,quarterAt,utcDay:t=>Math.floor(t/DAY)*DAY,pastDepth:{},Date:{now:()=>clock},recognition:{redraw(){}},$:id=>ui[id]??={children:[]}});
const qty=v=>Math.round(+v*1e8);
async function scan(file,visit){
  let rest='';
  const stream=fs.createReadStream(file).pipe(zlib.createGunzip({chunkSize:262144}));
  for await(const chunk of stream){
    const lines=(rest+chunk.toString()).split('\n');
    rest=lines.pop();
    for(const line of lines)if(line.startsWith('binance-futures,BTCUSDT,'))visit(line,Math.floor(+line.slice(24,40)/1000));
  }
  assert(!rest);
}
function readDay(folder,month){
  const base=folder+'/'+month+'-',bars=JSON.parse(fs.readFileSync(base+'bars.json'));
  assert.equal(bars.length,192);
  const book={start:bars[0][0],quarters:new Map()},day=book.start+DAY;
  let cvd=0;
  for(const r of bars){
    const [ms,open,high,low,close,v,, ,count,buy]=r.map(Number);
    assert.equal(ms,book.start+book.quarters.size*QUARTER);
    const volume=qty(v),delta=2*qty(buy)-volume;
    book.quarters.set(ms,{ms,open,high,low,close,volume,count,delta,priorCvd:cvd});
    cvd+=delta;
  }
  const minutes=new Map(JSON.parse(fs.readFileSync(base+'minutes.json')).map(row=>[row[0],row]));
  return {base,book,day,minutes};
}
module.exports={readDay,scan,qty};
async function audit(month){
  const {base,book,day,minutes}=readDay(folder,month);
  const events=new Map();
  for(const t of jointFlow.candidates(book,day+DAY,12)){
    if(t.seed<day||!t.core||t.ms+3*QUARTER>=day+DAY)continue;
    events.set(t.ms+1,{t,frames:[],trades:[],volume:0,delta:0,count:0});
  }
  await scan(base+'trades.gz',(line,ms)=>{
    const closed=events.get(quarterAt(ms));
    if(closed&&ms-quarterAt(ms)<2000){
      const a=line.split(',');
      (closed.postTrades??=[]).push({ms,exact:+a[6],qty:qty(a[7]),side:a[5]==='buy'?'B':'A'});
    }
    const stop=quarterAt(ms)+QUARTER,w=events.get(stop);
    if(!w)return;
    const a=line.split(','),q=qty(a[7]),side=a[5]==='buy'?'B':'A';
    w.volume+=q;w.delta+=side==='B'?q:-q;w.count++;
    if(ms>=stop-69000)w.trades.push({ms,exact:+a[6],qty:q,side});
  });
  await scan(base+'book_snapshot_25.gz',(line,ms)=>{
    const stop=quarterAt(ms)+QUARTER,after=ms-quarterAt(ms)<2000;
    const w=events.get(after?quarterAt(ms):stop);
    if(!w||!after&&ms<stop-65000)return;
    const a=line.split(',',44),levels=[[],[]];
    for(let i=4;i<44;i+=4){
      levels[0].push([+a[i+2],qty(a[i+3])]);levels[1].push([+a[i],qty(a[i+1])]);
    }
    (after?(w.postFrames??=[]):w.frames).push({ms,levels});
  });
  const out=[];
  for(const [stop,w] of events){
    const {t,frames,trades}=w,q=book.quarters.get(stop-QUARTER);
    const complete=q.volume===w.volume&&q.delta===w.delta&&q.count===w.count;
    const minute=minutes.get(stop-60000),tail=trades.filter(t=>t.ms>=stop-60000);
    const ok=qty(minute[5])===tail.reduce((s,t)=>s+t.qty,0)&&qty(minute[9])===tail.reduce((s,t)=>s+(t.side==='B'?t.qty:0),0)&&minute[8]===tail.length;
    q.domVerified=ok;
    if(!ok||!complete)console.log(new Date(stop).toISOString(),{complete,ok});
    const metrics=measureDom(frames,trades,stop),grade=gradeDom(metrics,t.dir);
    // Approximate the public @100ms stream using the last known state in each bin.
    function sample(offset){
      const sampled=[];
      for(const frame of frames){
        if(Math.floor((sampled.at(-1)?.ms-offset)/100)===Math.floor((frame.ms-offset)/100))sampled.pop();
        sampled.push(frame);
      }
      return measureDom(sampled,trades,stop);
    }
    const slower=sample(0),slowGrade=gradeDom(slower,t.dir);
    const offsets=[20,40,60,80].map(x=>gradeDom(sample(x),t.dir));
    if(ok&&metrics){
      assert.equal(measureDom(frames.slice(Math.ceil(frames.length/2)),trades,stop),null);
      const truncated=frames.filter(f=>f.ms<stop-5000||f.ms>=stop-2000);
      assert.equal(measureDom(truncated,trades,stop),null);
      // Exchange timestamps from a real sample drive the same clock boundary as the page.
      const feed=f=>domFlow.frame(f.ms,Object.fromEntries(['B','A'].map((side,i)=>[side,{seen:new Map(f.levels[i].map(([p,q])=>[p,{q}]))}])));
      domFlow.clear();
      trades.forEach(domFlow.trade);
      const lastFrames=new Map(frames.map(f=>[Math.floor(f.ms/100),f]));
      [...lastFrames.values()].forEach(feed);
      clock=stop-1;domFlow.tick(true);
      assert(!domFlow.results.has(stop));
      feed(w.postFrames[0]);
      clock=Math.max(w.postFrames[0].ms,w.postTrades[0].ms);domFlow.tick(true);
      assert(!domFlow.results.has(stop));
      domFlow.trade(w.postTrades[0]);domFlow.tick(true);
      assert.deepEqual(domFlow.results.get(stop),slower);
      domFlow.clear();
      assert.deepEqual(domFlow.results.get(stop),slower);
    }
    const later=book.quarters.get(stop+2*QUARTER);
    const bp=10000*t.dir*(later.close-t.price)/t.price;
    const status=!ok?'trades_gap':!metrics?'book_gap':grade.pass?'pass':'reject';
    out.push([new Date(stop).toISOString(),t.dir,t.names.join('|'),t.factors.join('|'),status,
      ...(metrics||[null,null,null,null]).map(x=>x==null?'':x.toFixed(8)),grade?.names.join('|')||'',bp.toFixed(6),frames.length,trades.filter(t=>t.ms>=stop-60000).length,w.count-q.count,
      !ok?'trades_gap':!slower?'book_gap':slowGrade.pass?'pass':'reject',
      ...(slower||[null,null,null,null]).map(x=>x==null?'':x.toFixed(8)),
      ...offsets.map(g=>!ok?'trades_gap':!g?'book_gap':g.pass?'pass':'reject'),+complete]);
  }
  const chart=end=>jointFlow.events({book,oi:new Map()},{span:QUARTER,from:day/QUARTER},end,12);
  const actual=chart(day+DAY-1);
  assert.deepEqual(Array.from(actual,t=>new Date(t.ms+1).toISOString()),out.filter(t=>t[14]==='pass').map(t=>t[0]));
  for(const t of actual){
    assert(t.name.startsWith('DOM')&&t.why.includes('DOM 通過'));
    assert.equal(chart(t.ms-1).some(z=>z.ms===t.ms),false);
    assert(chart(t.ms).some(z=>z.ms===t.ms));
  }
  domFlow.reset();
  assert.equal(chart(day+DAY-1).length,0);
  console.log(month,out.length,out.map(r=>r[4]).join(' '));
  return out;
}
if(require.main===module)(async()=>{
  const rows=[];
  for(const name of fs.readdirSync(folder).filter(n=>n.endsWith('-bars.json')).sort())rows.push(...await audit(name.slice(0,-10)));
  const header='decision_utc,dir,seed,factors,status,bid_add_share,ask_pull_share,bid_hold_share,ask_take_share,aligned,move_45m_bp,depth_frames_65s,trades_60s,count_difference_15m,status_100ms,add_100ms,pull_100ms,hold_100ms,take_100ms,offset20,offset40,offset60,offset80,full_15m_match';
  const good=rows.filter(r=>r[4]==='pass'||r[4]==='reject');
  function summarize(name,list){
    if(!list.length)return;
    const hits=list.filter(r=>+r[10]>0).length;
    const avg=list.reduce((s,r)=>s+Number(r[10]),0)/list.length;
    console.log(name,hits+'/'+list.length,(100*hits/list.length).toFixed(1)+'%',avg.toFixed(2)+' bp');
  }
  summarize('baseline',good);
  const fields=header.split(',');
  for(const key of ['status','status_100ms','offset20','offset40','offset60','offset80']){
    summarize(key,good.filter(r=>r[fields.indexOf(key)]==='pass'));
  }
  let until=0;
  const distinct=good.filter(r=>{
    const ms=Date.parse(r[0]);
    if(ms<until)return false;
    until=ms+3*QUARTER;return true;
  });
  summarize('baseline (non-overlapping)',distinct);
  summarize('DOM (non-overlapping)',distinct.filter(r=>r[4]==='pass'));
  fs.writeFileSync(output,'\ufeff'+header+'\n'+rows.map(r=>r.join(',')).join('\n')+'\n');
})().catch(e=>{console.error(e);process.exitCode=1});
