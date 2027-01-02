// Private aggregate observations only. No order IDs, full frames or trade tape.
'use strict';
const {DatabaseSync}=require('node:sqlite');
const {join}=require('node:path');
const {mkdirSync}=require('node:fs');
const DEFAULT=join(__dirname,'..','.local-data','sweep-v1.sqlite');
const VERSION='nq-recovery-1';
const periods=[10,30,60,300];
function open(file=DEFAULT){
  if(file===DEFAULT)mkdirSync(join(__dirname,'..','.local-data'),{recursive:true,mode:0o700});
  // Separate lifetime lock prevents a second writer from marking live observations as interrupted.
  const lock=new DatabaseSync(file===':memory:'?file:file+'.writer.sqlite');
  let db;
  try{
    lock.exec('BEGIN EXCLUSIVE');
    db=new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY,version TEXT NOT NULL,symbol TEXT NOT NULL,kind TEXT NOT NULL,
        started INTEGER NOT NULL,observed INTEGER NOT NULL,window INTEGER NOT NULL,
        direction INTEGER NOT NULL,lo INTEGER,hi INTEGER,qty REAL,
        refill REAL,speed REAL,efficiency REAL,reason TEXT,entry REAL NOT NULL,
        prediction INTEGER NOT NULL,price_dir INTEGER NOT NULL,original INTEGER NOT NULL,
        provider INTEGER NOT NULL,atas INTEGER NOT NULL,atas_at INTEGER,first_call INTEGER,sample_key TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outcomes(
        event INTEGER REFERENCES events(id),seconds INTEGER,state TEXT,move REAL,high REAL,low REAL,
        PRIMARY KEY(event,seconds));
      CREATE INDEX IF NOT EXISTS pending ON outcomes(state) WHERE state='pending';
      UPDATE outcomes SET state='restart' WHERE state='pending';`);
    const insert=db.prepare('INSERT INTO events VALUES(NULL,'+Array(23).fill('?').join(',')+')');
    const pending=db.prepare("INSERT INTO outcomes(event,seconds,state) VALUES(?,?,'pending')");
    const finish=db.prepare("UPDATE outcomes SET state=?,move=?,high=?,low=? WHERE event=? AND seconds=? AND state='pending'");
    let tracks=[],previous,dirty=false;
    function write(){
      if(!dirty){db.exec('BEGIN IMMEDIATE');dirty=true}
    }
    function flush(){if(dirty){db.exec('COMMIT');dirty=false}}
    function gap(reason='gap'){
      if(tracks.length){
        write();
        for(const t of tracks)for(const h of periods.slice(t.step))finish.run(reason,null,null,null,t.id,h);
      }
      tracks=[];previous=undefined;flush();
    }
    function mark(e){
      if(!previous||previous.now!==e.now)throw Error('Need same-frame quote');
      const entry=previous.mid;
      write();
      const id=insert.run(VERSION,e.symbol,e.kind,e.start,e.now,e.ms,e.dir,e.lo??null,e.hi??null,e.qty??null,
        e.refill??null,e.speed??null,e.efficiency??null,e.reason,entry,e.prediction,e.priceDir,e.original,
        +e.provider,e.atas,e.atasAt??null,e.first??null,e.sampleKey??require('node:crypto').randomUUID()).lastInsertRowid;
      for(const h of periods)pending.run(id,h);
      tracks.push({id,start:e.now,entry,step:0,high:0,low:0});
    }
    function quote(now,mid){
      if(previous&&(now<previous.now||now-previous.now>=500))gap();
      // Settle from the last observed quote at or before deadline. Never look ahead.
      for(const t of tracks){
        const deadline=t.start+periods[t.step]*1000;
        if(now<=deadline){
          t.high=Math.max(t.high,mid-t.entry);t.low=Math.min(t.low,mid-t.entry);
        }
        if(now>=deadline){
          write();
          finish.run('done',(now===deadline?mid:previous.mid)-t.entry,t.high,t.low,t.id,periods[t.step++]);
        }
      }
      tracks=tracks.filter(t=>t.step<periods.length);
      previous={now,mid};
    }
    return {mark,quote,gap,flush,close(){try{gap('end')}finally{db.close();lock.close()}}};
  }catch(e){db?.close();lock.close();throw e}
}

// Report cohorts separately. A later window never substitutes for a missing earlier one.
function report(file=DEFAULT,seconds=30,window=500,since=0){
  if(!periods.includes(seconds)||![0,50,100,250,500,1000,3000].includes(window))throw Error('Invalid horizon or window');
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const rows=db.prepare(`SELECT symbol,kind,window,started,observed,provider,atas_at,first_call,
      prediction,original,price_dir,atas,state,move,high,low FROM events JOIN outcomes ON event=id
      WHERE version=? AND seconds=? AND observed>=? AND (kind!='sweep' OR window=?) ORDER BY id`);
    const groups=new Map();
    function add(e,name,dir){
      const key=[e.symbol,e.kind,name].join('/');
      if(!groups.has(key))groups.set(key,{symbol:e.symbol,kind:e.kind,name,total:0,excluded:0,pending:0,
        skipped:0,n:0,wins:0,flat:0,sum:0,mfe:0,mae:0,lag:0,lead:0});
      const r=groups.get(key);r.total++;
      if(e.state==='pending'){r.pending++;return}
      if(e.state!=='done'){r.excluded++;return}
      if(!dir){r.skipped++;return}
      r.n++;r.wins+=dir*e.move>0;r.flat+=e.move===0;r.sum+=e.move*dir;
      r.mfe+=dir===1?e.high:-e.low;r.mae+=dir===1?-e.low:e.high;
      if(e.first_call&&e.atas_at)r.lead+=e.atas_at-e.first_call;
      r.lag+=e.observed-e.started;
    }
    for(const e of rows.iterate(VERSION,seconds,since,window)){
      add(e,'prediction',e.prediction);add(e,'price',e.price_dir);add(e,'original',e.original);
      if(e.kind!=='sweep'||!e.provider)continue;
      add(e,'atas',e.atas);
      if(e.atas&&e.prediction){add(e,'pairedModel',e.prediction);add(e,'pairedAtas',e.atas)}
    }
    const latest=db.prepare(`SELECT symbol,observed,window,refill,speed,efficiency,reason FROM events
      WHERE kind='sweep' AND version=? AND observed>=? AND window=? ORDER BY id DESC LIMIT 1`).get(VERSION,since,window);
    return {version:VERSION,seconds,window,since,at:Date.now(),latest,rows:[...groups.values()]};
  }finally{db.close()}
}
module.exports={open,report,DEFAULT};
if(require.main===module){
  const [seconds='30',window='500',days='0']=process.argv.slice(2);
  if(!Number.isInteger(+days)||+days<0)throw Error('Invalid days');
  const result=report(DEFAULT,+seconds,+window,+days?Date.now()-86400000*Number(days):0);
  console.log('NQ 掃單驗證',result.version,seconds+' 秒',window+' ms');
  console.table(result.rows.map(r=>({合約:r.symbol,事件:r.kind,組別:r.name,已驗:r.n,同向:r.wins,
    同向率:r.n?(100*r.wins/r.n).toFixed(1)+'%':'—',平均跳:r.n?(r.sum/r.n).toFixed(2):'—',
    順向:r.n?(r.mfe/r.n).toFixed(2):'—',逆向:r.n?(r.mae/r.n).toFixed(2):'—',
    略過:r.skipped,排除:r.excluded,待驗:r.pending})));

}
