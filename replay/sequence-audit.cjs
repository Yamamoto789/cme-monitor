// node replay/sequence-audit.cjs DATA_DIR results.csv
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const {readDay,scan,qty}=require('./dom-audit.cjs');
const [folder,output]=process.argv.slice(2);
const code=name=>fs.readFileSync(__dirname+'/'+name+'.js','utf8');
const DAY=86400000,QUARTER=900000,quarterAt=t=>Math.floor(t/QUARTER)*QUARTER;
const monthSource=code('month');
const index=monthSource.slice(monthSource.indexOf('function tradeIndex'),monthSource.indexOf('// Recompute'));
const ui={jointMode:{value:'sequence'}};
const {sequenceFlow:f,levelFlow,quarterTape,jointFlow}=vm.runInNewContext(
  index+code('continuous').split('async function compressedRange')[0]+code('identify').split('const recognition=')[0]+
  code('level-flow')+code('sequence')+code('dom-flow')+code('joint')+';({sequenceFlow,levelFlow,quarterTape,jointFlow})',
  {DAY,QUARTER,quarterAt,utcDay:t=>Math.floor(t/DAY)*DAY,pastDepth:{},$:id=>ui[id]??={children:[]}});
const iso=t=>t?new Date(t).toISOString():'';
async function audit(month){
  const {base,book,day,minutes}=readDay(folder,month),windows=new Map(),out=[];
  for(let ms=day;ms<day+DAY;ms+=QUARTER){
    const bar=book.quarters.get(ms);
    for(const dir of [1,-1]){
      const z=f.plan(book,ms,bar,dir,minutes);
      if(z?.at&&!windows.has(z.at))windows.set(z.at,{prints:[],frames:new Map()});
    }
  }
  await scan(base+'trades.gz',(line,ms)=>{
    const w=windows.get(ms-ms%60000);
    if(!w)return;
    const a=line.split(',');
    w.prints.push({ms,exact:+a[6],qty:qty(a[7]),side:a[5]==='buy'?'B':'A'});
  });
  await scan(base+'book_snapshot_25.gz',(line,ms)=>{
    const w=windows.get(ms-ms%60000);
    if(w)w.frames.set(ms-ms%1000,line);
  });
  const joined=jointFlow.candidates(book,day+DAY,12).filter(t=>t.core);
  for(let ms=day;ms<day+DAY;ms+=QUARTER){
    const bar=book.quarters.get(ms);bar.tape=quarterTape();levelFlow.clear();
    for(let at=ms;at<ms+QUARTER;at+=60000){
      const w=windows.get(at);
      if(!w)continue;
      for(const t of w.prints)bar.tape.ticks.push(t);
      for(const [time,line] of w.frames){
        const a=line.split(',',44),levels=[[],[]];
        for(let i=4;i<44;i+=4){
          levels[0].push([+a[i+2],qty(a[i+3])]);levels[1].push([+a[i],qty(a[i+1])]);
        }
        levelFlow.capture({ms:time,levels});
        w.frames.set(time,levels);
      }
    }
    levelFlow.close(book,bar,bar,minutes);
    delete bar.tape;
    for(const z of bar.sequences){
      const w=windows.get(z.at);
      assert(w);
      const target=f.plan(book,ms,bar,z.side,minutes),row=minutes.get(z.at);
      const absent=new Map(w.frames);absent.delete(z.at);
      assert.equal(f.measure(target,absent,w.prints,row).status,'missing');
      assert.equal(f.measure(target,w.frames,[],row).status,'missing');
      const later=book.quarters.get(ms+3*QUARTER);
      const bp=later&&z.dir?10000*z.dir*(later.close-bar.close)/bar.close:null;
      const j=joined.find(t=>t.seed===ms&&t.dir===z.dir);
      const after=j&&book.quarters.get(ms+4*QUARTER);
      out.push([iso(ms+QUARTER),z.side,z.name,z.price,iso(z.touch),iso(z.at),z.pressure,z.drain,z.refill,
        z.status,z.dir,bp?.toFixed(6),iso(z.confirm),z.n,z.local?z.local/1e8:'',z.reason,
        j?iso(j.ms+1):'',after?(10000*j.dir*(after.close-j.price)/j.price).toFixed(6):'',z.matched,z.multiple,z.first,z.second,z.stalled]);
    }
    assert.equal(f.events(book,ms,ms+QUARTER-1,'sequence').length,0);
    assert.equal(f.events(book,ms,ms+QUARTER,'sequence').length,bar.sequences.filter(t=>t.dir).length);
  }
  if(process.argv.includes('--chart')){
    for(const mode of ['sequence',...f.kinds,'sequence_joint']){
      ui.jointMode.value=mode;
      const chart=end=>jointFlow.events({book,oi:new Map()},{span:QUARTER,from:day/QUARTER},end,12);
      const actual=chart(day+DAY-1);
      const expected=out.filter(r=>r[10]&&(mode==='sequence'||mode===r[9]||mode==='sequence_joint'&&r[16])).map(r=>[mode==='sequence_joint'?r[16]:r[0],r[9],r[10]].join('/'));
      assert.deepEqual(Array.from(actual,e=>[iso(e.ms+1),e.sequence,e.dir].join('/')).sort(),expected.sort());
      assert.deepEqual(Array.from(chart(day+DAY/2-1),e=>e.ms),Array.from(actual.filter(e=>e.ms<day+DAY/2),e=>e.ms));
    }
  }
  return out;
}
(async()=>{
  const rows=[];
  for(const f of fs.readdirSync(folder).filter(f=>f.endsWith('-bars.json')).sort())rows.push(...await audit(f.slice(0,-10)));
  const header='decision_utc,side,level,price,touch_utc,focus_utc,pressure,drain,refill,status,dir,move_45m_bp,confirm_minute_utc,seconds_in_band,volume_btc,reason,joint_utc,joint_move_45m_bp,matched_seconds,attack_multiple,first_advance_bp,second_advance_bp,stalled';
  fs.writeFileSync(output,'\ufeff'+header+'\n'+rows.map(r=>r.join(',')).join('\n')+'\n');
  for(const kind of [...f.kinds,'unclear','missing']){
    const a=rows.filter(r=>r[9]===kind),b=a.filter(r=>r[11]!=null);
    console.log(kind,a.length,'hits',b.filter(r=>+r[11]>0).length,'of',b.length,'joined',a.filter(r=>r[16]).length);
  }
})().catch(e=>{console.error(e);process.exitCode=1});
