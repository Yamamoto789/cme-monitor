// Package the compiled classic scripts. This build tool never contacts a data provider.
import {readFileSync,writeFileSync,renameSync,mkdirSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {Script} from 'node:vm';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
process.chdir(fileURLToPath(new URL('.',import.meta.url)));
const read=file=>readFileSync(file,'utf8');
const mode=process.argv[2]??'';
assert(['','--pages','--online','--local-feed'].includes(mode)&&process.argv.length<=3,'Expected --pages or --online');
const local='.local-data';
mkdirSync(local,{recursive:true});
const template=read('replay/view.html').replace('/* IDENTIFY STYLES */',()=>read('replay/identify.css'))
.replace('/* TERMINAL STYLES */',()=>read('replay/terminal.css'))
.replace(/^\/\* ([A-Z0-9-]+) \*\/$/gm,(_,name)=>read('replay/'+name.toLowerCase()+'.js'));
function build(events=[],midnight=[]){
  const encode=value=>JSON.stringify(value).replaceAll('<','\\u003c');
  return template.replace('/* EVENTS */',()=>encode(events)).replace('/* MIDNIGHT */',()=>encode(midnight));
}
function emit(path,html){
  assert(html.includes('const events=[')&&html.includes('const midnightSample=['));
  const script=html.split('<script>').at(-1).split('</script>')[0];
  new Script(script,{filename:path});
  const tmp=path+'.'+process.pid+'.tmp';
  writeFileSync(tmp,html,{mode:0o600,flag:'wx'});
  renameSync(tmp,path);
  console.log(path);
}
const live=build().replace(/connect-src [^"]+/, "connect-src 'self'; worker-src 'self'; frame-src 'none'; base-uri 'none'")
.replace('</style>',()=>read('replay/rithmic.css')+'</style>')
.replace('<title>CME Monitor · Order Flow</title>','<title>CME Monitor · Rithmic</title>')
.replace('/* LOCAL FEED */',()=>read('replay/atas-audit.js')+'\n'+read('replay/rithmic.js'));
assert(live.includes("connect-src 'self'")&&live.includes('const ritToken=')&&live.includes('function ritSelect('));
if(mode==='--local-feed'){emit(local+'/rithmic.html',live);process.exit(0)}
const recovery='const createBtcRecovery=(()=>{const module={exports:{}};\n'+read('replay/sweep-engine.cjs')+
  '\nconst make=module.exports.create;\n'+read('replay/btc-recovery.cjs')+'\nreturn render=>btcRecovery(make,render)})();';
const hosted=build().replace('/* BTC RECOVERY */',()=>recovery).replace('<html lang="zh-Hant">','<html lang="zh-Hant" class="hosted">')
.replace(/<option value="cme">[^<]*<\/option>/,'').replaceAll('ESZ5','BTCUSDT').replaceAll('2025-09-22','最近 30 日')
.replace('重新開啟仍預設離線。','重新開啟會向 Binance 讀取最近 30 日行情。')
.replace(/<p><strong>(?:119 口案例|本機行情庫|切換來源|事件回測|條件研究|偵測設定|時段與儲存|DOM|量／Δ 與雙圖|AVWAP|熱圖|成交分佈|下方訂單流事件表)<\/strong>.*?<\/p>/g,'')
.replace(/\$\('example'\).onclick=.*?\n}/s,'').replace('追蹤 119 口','範例')
.replace('點「逐單分析」可查 ID、配對與跨檔事件。','');
assert(!/64155559|ESZ5|2025-09-22|ritToken|<option value="cme">/.test(hosted));
assert(hosted.includes('const events=[];')&&hosted.includes('const midnightSample=[];')&&hosted.includes('class="hosted"'));
assert.equal(hosted.split('const deadline=0; /* LOCAL_DOM_DEADLINE */').length,2);
if(mode){
  const dest=mode==='--pages'?'dist':'cme-online/dist';
  mkdirSync(dest,{recursive:true});
  emit(dest+'/index.html',hosted);
  process.exit(0);
}
emit(local+'/rithmic.html',live);
emit(local+'/smart-dom.html',hosted);
if(existsSync(local+'/sample.csv')){
  const data=read(local+'/sample.csv');
  assert.equal(createHash('sha256').update(data).digest('hex'),'b13b2b3fca7bb4f8e12fc02b5f827bcee569cafea68453b09515c65387161db9');
  let last=0;
  const events=data.trimEnd().split(/\r?\n/).slice(1).map(line=>{
    const [ts,,,,instrument,action,side,price,size,,id,flags,,,symbol]=line.split(',');
    const ticks=Number(price)*4,ms=Date.parse(ts)-Date.UTC(2025,8,22);
    assert(ts.startsWith('2025-09-22') && symbol==='ESZ5' && instrument==='294973' && Number.isInteger(ticks) && ms>=last);
    last=ms;
    return [ms,action,side,ticks,Number(size),id,Number(flags)];
  });
  assert(events.length===100000 && events[0][1]==='R' && (events.at(-1)[6]&128));
  const midnight=local+'/um-midnight.json';
  emit('CME Monitor.html',build(events,existsSync(midnight)?JSON.parse(read(midnight)):[]));
}
