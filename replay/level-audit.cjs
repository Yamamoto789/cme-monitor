// Run with the same real Binance and Tardis files as dom-audit.cjs and its output.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const {readDay,scan,qty}=require('./dom-audit.cjs');
const [folder,control,output]=process.argv.slice(2);
const code=name=>fs.readFileSync(__dirname+'/'+name+'.js','utf8');
const DAY=86400000,QUARTER=900000,quarterAt=t=>Math.floor(t/QUARTER)*QUARTER;
const ui={jointMode:{value:'level'}};
const monthSource=code('month');
const indexFunction=monthSource.slice(monthSource.indexOf('function tradeIndex'),monthSource.indexOf('// Recompute'));
const {levelFlow,jointFlow,domFlow,quarterTape}=vm.runInNewContext(
  indexFunction+code('continuous').split('async function compressedRange')[0]+code('identify').split('const recognition=')[0]+code('level-flow')+code('sequence')+code('dom-flow')+code('joint')+';({levelFlow,jointFlow,domFlow,quarterTape})',
  {DAY,QUARTER,quarterAt,utcDay:t=>Math.floor(t/DAY)*DAY,pastDepth:{},$:id=>ui[id]??={children:[]}});
const prior=new Map(fs.readFileSync(control,'utf8').trim().split(/\r?\n/).slice(1).map(r=>[Date.parse(r.split(',')[0]),r.split(',')]));
const iso=ms=>new Date(ms).toISOString();
async function audit(month){
  const {base,book,day,minutes}=readDay(folder,month),windows=new Map(),events=[];
  levelFlow.clear();domFlow.reset();
  for(const t of jointFlow.candidates(book,day+DAY,12)){
    if(!t.core||t.seed<day||t.ms+3*QUARTER>=day+DAY)continue;
    const bar=book.quarters.get(t.seed),target=levelFlow.plan(book,t.seed,bar,t.dir,minutes);
    const w={t,bar,target,prints:[],frames:new Map()};
    if(target.at)windows.set(target.at,w);
    events.push(w);
  }
  await scan(base+'trades.gz',(line,ms)=>{
    const w=windows.get(ms-ms%60000);
    if(!w)return;
    const a=line.split(',');
    w.prints.push({ms,exact:+a[6],qty:qty(a[7]),side:a[5]==='buy'?'B':'A'});
  });
  // The last observable update per UTC second. No time interpolation.
  await scan(base+'book_snapshot_25.gz',(line,ms)=>{
    const w=windows.get(ms-ms%60000);
    if(w)w.frames.set(ms-ms%1000,line);
  });
  const out=[];
  for(const {t,bar,target,prints,frames} of events){
    for(const [ms,line] of frames){
      const a=line.split(',',44),levels=[[],[]];
      for(let i=4;i<44;i+=4){
        levels[0].push([+a[i+2],qty(a[i+3])]);levels[1].push([+a[i],qty(a[i+1])]);
      }
      frames.set(ms,levels);
    }
    const row=minutes.get(target.at);
    const z=levelFlow.measure(target,frames,prints,row);
    if(target.at){
      const absent=new Map(frames);absent.delete(target.at);
      assert.equal(levelFlow.measure(target,absent,prints,row).status,'missing');
      assert.equal(levelFlow.measure(target,frames,[],row).status,'missing');
      if(z.status!=='missing')assert.equal(row[8],prints.length);
    }
    // Drive the production per-second capture and actual quarterTape read path.
    levelFlow.clear();
    for(const [ms,levels] of frames)levelFlow.capture({ms,levels});
    bar.tape=quarterTape();
    for(const print of prints)bar.tape.ticks.push(print);
    levelFlow.close(book,bar,bar,minutes);
    assert.deepEqual(levelFlow.result(book,t),z);
    delete bar.tape;
    const bp=10000*t.dir*(book.quarters.get(quarterAt(t.ms+3*QUARTER)).close-t.price)/t.price;
    const ref=prior.get(t.ms+1);
    assert(ref&&Number(ref[1])===t.dir&&Math.abs(+ref[10]-bp)<.000001);
    domFlow.results.set(t.ms+1,ref.slice(5,9).map(v=>v===''?null:+v));
    book.quarters.get(t.ms+1-QUARTER).domVerified=['pass','reject'].includes(ref[4]);
    out.push([iso(t.ms+1),t.dir,z.status,z.name,z.price,z.at?iso(z.at):'',z.n,z.local/1e8||'',z.pressure,z.defense,
      z.returnBp,z.reason||'',ref[4],bp.toFixed(6),ref[14]]);
  }
  if(ui.jointMode.value==='level'&&process.argv.includes('--chart')){
    const chart=end=>jointFlow.events({book,oi:new Map()},{span:QUARTER,from:day/QUARTER},end,12);
    for(const mode of ['level','both']){
      ui.jointMode.value=mode;
      const actual=chart(day+DAY-1);
      assert.deepEqual(Array.from(actual,e=>iso(e.ms+1)),out.filter(r=>r[2]==='pass'&&(mode==='level'||r[12]==='pass')).map(r=>r[0]));
      for(const e of actual){
        assert(!chart(e.ms-1).some(t=>t.ms===e.ms));
        assert(chart(e.ms).some(t=>t.ms===e.ms));
      }
    }
    ui.jointMode.value='level';
  }
  return out;
}
(async()=>{
  const rows=[];
  for(const f of fs.readdirSync(folder).filter(f=>f.endsWith('-bars.json')).sort())rows.push(...await audit(f.slice(0,-10)));
  assert.equal(rows.length,prior.size);
  const header='decision_utc,dir,status,level,price,touch_minute_utc,seconds_in_band,volume_btc,attack_share,defense_share,reclaim_bp,missing_reason,dom,move_45m_bp,dom_100ms';
  fs.writeFileSync(output,'\ufeff'+header+'\n'+rows.map(r=>r.join(',')).join('\n')+'\n');
  console.log('All',rows.length,'away',rows.filter(r=>r[2]==='away').length,'missing',rows.filter(r=>r[2]==='missing').length);
  for(const deoverlap of [false,true]){
    let until=0;
    const a=rows.filter(r=>{
      if(!['pass','reject'].includes(r[2])||!['pass','reject'].includes(r[12]))return false;
      const ms=Date.parse(r[0]);
      if(deoverlap&&until>ms)return false;
      until=ms+3*QUARTER;return true;
    });
    for(const [name,list] of [['touch',a],['DOM',a.filter(r=>r[12]==='pass')],['reaction',a.filter(r=>r[2]==='pass')],['both',a.filter(r=>r[2]==='pass'&&r[12]==='pass')],['both100',a.filter(r=>r[2]==='pass'&&r[14]==='pass')]]){
      const n=list.length,hits=list.filter(r=>+r[13]>0).length;
      console.log(deoverlap?'distinct':'all',name,hits+'/'+n,n?(100*hits/n).toFixed(1)+'%':'—',n?(list.reduce((v,r)=>v+Number(r[13]),0)/n).toFixed(2):'—');
    }
  }
})().catch(e=>{console.error(e);process.exitCode=1});
