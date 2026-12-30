// node replay/day-tape-test.cjs  (in-memory mock files only; no network, no user data)
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),zlib=require('node:zlib');
const HistoryBook=require('./history.js');

const context=vm.createContext({console,setTimeout,performance,DOMException,TextDecoderStream,DecompressionStream,Blob,TextEncoder});
const source=['store.js','day-tape.js'].map(f=>fs.readFileSync(path.join(__dirname,f),'utf8')).join('\n');
vm.runInContext(source+'\nthis.readDayTape=readDayTape;this.limits=DAY_TAPE_LIMITS;',context);
const {readDayTape,limits}=context;
const plain=value=>JSON.parse(JSON.stringify(value));

const DAY=Date.UTC(2025,0,2),OLD=Date.UTC(2024,0,2);
const file=(name,data)=>Object.assign(new Blob([data]),{name});
const csvName=(day,symbol='BTCUSDT')=>symbol+'-trades-'+new Date(day).toISOString().slice(0,10)+'.csv';
const row=(id,ms,{price='100.75',qty='0.00100000',maker='True',micro=false}={})=>
  [id,price,qty,'0.1',micro?ms*1000+7:ms,maker].join(',');
const read=(lines,{day=DAY,signal,progress}={})=>readDayTape(file(csvName(day),lines.join('\n')+'\n'),'BTCUSDT',day,signal,progress);

function zip(name,content){
  const data=zlib.deflateRawSync(content),head=Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50,0);head.writeUInt16LE(8,8);
  head.writeUInt32LE(data.length,18);head.writeUInt32LE(content.length,22);head.writeUInt16LE(name.length,26);
  return Buffer.concat([head,Buffer.from(name),data]);
}

// Rows per UTC minute offset.
function day(groups){
  const lines=[];let id=5000;
  for(const [minute,n] of groups)for(let i=0;i<n;i++,id++)
    lines.push(row(id,DAY+minute*60000+Math.floor(i*59999/n),{maker:id%3?'False':'True'}));
  return lines;
}

async function main(){
  // Values, futures timestamps, CRLF, missing final newline, ZIP.
  const two=[row(7,DAY+1,{price:'100.75',qty:'0.5',maker:'True'}),row(8,DAY+2,{price:'101.00',qty:'1.25',maker:'false'})];
  const inputs=[
    file(csvName(DAY),two.join('\r\n')),
    file(csvName(DAY).replace('.csv','.zip'),zip(csvName(DAY),Buffer.from(two.join('\n')+'\n'))),
  ];
  for(const input of inputs){
    const tape=await readDayTape(input,'BTCUSDT',DAY);
    assert.deepEqual([tape.symbol,tape.dayMs,tape.count,tape.volume,tape.cvd,tape.firstId,tape.lastId],['BTCUSDT',DAY,2,175000000,75000000,7,8]);
    assert.deepEqual(plain(tape.pages[0].trades()),[
      {ms:DAY+1,id:7,price:100,exact:100.75,qty:50000000,side:'A'},
      {ms:DAY+2,id:8,price:101,exact:101,qty:125000000,side:'B'}]);
  }
  const old=await read([row(1,OLD+5,{micro:false})],{day:OLD});
  assert.equal(old.pages[0].start,OLD+5);

  // Quarter-hour, trade-count and burst paging.
  const lines=day([[0,10],[14,10],[15,10],[16,20000],[17,20000],[18,45000],[19,130000],[20,5]]);
  const seen=[];
  const tape=await read(lines,{progress:n=>seen.push(n)});
  assert.equal(tape.count,lines.length);
  assert.equal(seen.at(-1),lines.length);
  assert.ok(seen.every((n,i)=>!i||n>=seen[i-1]));
  assert.deepEqual(plain(tape.pages.map(p=>p.count)),[20,20010,20000,45000,60000,60000,10005]);
  let id=tape.firstId,volume=0,cvd=0;
  for(const page of tape.pages){
    assert.ok(page.count<=limits.pageMax);
    assert.deepEqual([page.previousVolume,page.previousCvd],[volume,cvd]);
    const rows=page.trades();
    assert.deepEqual([rows.length,rows[0].ms,rows.at(-1).ms],[page.count,page.start,page.end]);
    for(const t of rows){assert.equal(t.id,id++);volume+=t.qty;cvd+=t.side==='B'?t.qty:-t.qty}
  }
  assert.deepEqual([tape.volume,tape.cvd,tape.lastId],[volume,cvd,id-1]);

  // HistoryBook accepts a page and carries totals.
  const last=tape.pages.at(-1),book=new HistoryBook([{trades:last.trades(),start:last.start,end:last.end}]);
  book.previousVolume=last.previousVolume;book.previousCvd=last.previousCvd;book.seek(book.end);
  assert.deepEqual([book.volume,book.cvd],[tape.volume,tape.cvd]);

  // Rejections.
  const ok=row(1,DAY+10);
  const gapped=await read(['id,price,qty,quote_qty,time,is_buyer_maker',ok,row(3,DAY+11)]);
  assert.equal(gapped.pages[0].trades()[1].id,3);
  const cases=[
    [[ok,row(1,DAY+11)],/id 重複/],[[row(1,DAY,{micro:true})],/不屬於/],
    [[ok,row(2,DAY+9)],/時間倒退/],[[row(1,DAY-1)],/不屬於/],[[row(1,DAY+86400000)],/不屬於/],
    [[row(1,DAY,{price:'0'})],/價格/],[[row(1,DAY,{price:'1e3'})],/價格/],
    [[row(1,DAY,{qty:'-1'})],/數量/],[[row(1,DAY,{qty:'0'})],/數量/],
    [[row(1,DAY,{maker:'yes'})],/方向/],[['id,price,qty'],/欄位數/],[[ok+',x'],/欄位數/],
    [[''],/沒有任何成交/],[['x'.repeat(3000)],/過長/],
  ];
  for(const [input,pattern] of cases)await assert.rejects(read(input),pattern);
  const good=file(csvName(DAY),ok);
  await assert.rejects(readDayTape(good,'BTCUSDT',DAY+1),/UTC 零時/);
  await assert.rejects(readDayTape(good,'ETHUSDT',DAY),/檔名/);
  await assert.rejects(readDayTape(good,'DOGEUSDT',DAY),/僅支援/);
  const zipName=csvName(DAY).replace('.csv','.zip');
  await assert.rejects(readDayTape(file(zipName,'nope'),'BTCUSDT',DAY),/原始 ZIP/);
  await assert.rejects(readDayTape(file(zipName,zip('other.csv',Buffer.from(ok))),'BTCUSDT',DAY),/ZIP/);
  const whole=zip(csvName(DAY),Buffer.from(lines.slice(0,5000).join('\n')));
  const broken=Buffer.from(whole);broken.fill(0xff,30+csvName(DAY).length,200);
  await assert.rejects(readDayTape(file(zipName,broken),'BTCUSDT',DAY),/讀取或解壓/);
  await assert.rejects(readDayTape(file(zipName,whole.subarray(0,whole.length-100)),'BTCUSDT',DAY),/ZIP 檔名或長度/);

  // Cancel before start and during parsing.
  const cancelled={name:'AbortError',message:'已取消讀取整日成交'};
  await assert.rejects(read([ok],{signal:AbortSignal.abort()}),cancelled);
  const ctrl=new AbortController();
  await assert.rejects(read(lines,{signal:ctrl.signal,progress:()=>ctrl.abort()}),cancelled);

  // Cap.
  const cap=limits.maxTrades;limits.maxTrades=1;
  await assert.rejects(read([ok,row(2,DAY+11)]),/上限/);
  limits.maxTrades=cap;

  console.log('day-tape tests passed');
}
main().catch(err=>{console.error(err);process.exitCode=1});
