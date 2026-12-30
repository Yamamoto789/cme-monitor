// Binance USD-M incremental_book_L2. Signed cents (positive bids), absolute
// quantities in 1e-8 units. Keep only compact changes and 15-minute checkpoints.

/** Changes of one 15-minute step, plus every level [signed cents, size, since] at its start. */
interface L2Block {checkpoint:Float64Array;last:number;continuity:number;words:Uint32Array}
interface L2Quote {qty:number;since:number}
async function readL2(file:File,symbol:string,dayMs:number,signal:AbortSignal,progress?:(rows:number,updates:number,last:number)=>void):Promise<IncrementalDepth>{
  if(!markets.includes(symbol)||!Number.isSafeInteger(dayMs)||dayMs%DAY)throw Error('商品或日期無效');
  if(!/\.csv(\.gz)?$/i.test(file.name))throw Error('請選擇 incremental_book_L2 的 CSV 或 CSV.GZ');
  const stream=/\.gz$/i.test(file.name)?file.stream().pipeThrough(new DecompressionStream('gzip')):file.stream();
  const reader=stream.pipeThrough(new TextDecoderStream()).getReader();
  const prefix='binance-futures,'+symbol+',',levels=new Map<number,L2Quote>(),blocks:L2Block[]=[],step=900000,wide=4294967295;
  let words=new Uint32Array(131072),used=0,checkpointBytes=0;
  let continuity=0,rows=0,updates=0,resets=0,skipped=0,prevLocal=-1,prevTs=-1,previousReset=false,last=-1;
  function put(n:number){
    if(used===words.length){
      const bigger=new Uint32Array(used*2);bigger.set(words);words=bigger;
    }
    words[used++]=n;
  }
  function save(){
    if(blocks.length)blocks.at(-1)!.words=words.slice(0,used);
    used=0;
  }
  function checkpoint(){
    save();
    checkpointBytes+=levels.size*24;
    if(checkpointBytes>190000000)throw Error('L2 價位過多，已停止載入');
    const checkpoint=new Float64Array(levels.size*3);
    let i=0;
    for(const [key,v] of levels){checkpoint[i++]=key;checkpoint[i++]=v.qty;checkpoint[i++]=v.since}
    blocks.push({checkpoint,last,continuity} as L2Block); // save() adds words when the step ends.
  }
  function parse(line:string){
    if(!line)return;
    if(!header){
      if(line!=='exchange,symbol,timestamp,local_timestamp,is_snapshot,side,price,amount')
        throw Error('欄位不符，請使用 Tardis incremental_book_L2 原始檔');
      header=true;return;
    }
    if(++rows>60000000)throw Error('L2 超過 6,000 萬行，已停止以控制記憶體');
    const bad=()=>Error('第 '+(rows+1)+' 行的商品、時間或掛量異常');
    if(!line.startsWith(prefix))throw bad();
    const a=prefix.length,b=line.indexOf(',',a),c=line.indexOf(',',b+1),d=line.indexOf(',',c+1),
      e=line.indexOf(',',d+1),f=line.indexOf(',',e+1);
    if(b<=a||c<=b+1||d<=c+1||e<=d+1||f<=e+1||f+1>=line.length)throw bad();
    const ts=+line.slice(a,b),local=+line.slice(b+1,c),snap=line.slice(c+1,d),side=line.slice(d+1,e);
    const px=+line.slice(e+1,f)*100,price=Math.round(px),amount=+line.slice(f+1)*1e8,q=Math.round(amount);
    const offset=Math.floor(ts/1000)-dayMs,reset=snap==='true';
    if(!Number.isSafeInteger(ts)||!Number.isSafeInteger(local)||offset<0||offset>=DAY||
       (!reset&&snap!=='false')||(side!=='bid'&&side!=='ask')||!(price>0&&price<2**31)||
       Math.abs(price-px)>1e-5||!Number.isSafeInteger(q)||amount<0||Math.abs(amount-q)>.01)throw bad();
    if(!reset&&!resets){skipped++;return}
    if(local!==prevLocal||reset!==previousReset){
      if(local<prevLocal||offset<last)throw Error('L2 時間倒退，行 '+(rows+1));
      while(blocks.length<=Math.floor(offset/step))checkpoint();
      if(reset||offset-last>2500)continuity=offset;
      if(reset){levels.clear();resets++}
      put(0);put(offset+(reset?DAY:0));updates++;
      last=offset;prevTs=ts;prevLocal=local;previousReset=reset;
    }else if(ts!==prevTs)throw Error('同一批更新包含不同時間');
    const key=side==='bid'?price:-price;
    if(q){
      const old=levels.get(key);
      if(old)old.qty=q;else levels.set(key,{qty:q,since:offset});
      if(levels.size>300000)throw Error('L2 價位過多');
    }else levels.delete(key);
    put(key);
    if(q<wide)put(q);else{put(wide);put(q);put(Math.floor(q/4294967296))}
  }
  let header=false,rest='',yielded=performance.now();
  const abort=()=>reader.cancel().catch(()=>{});
  signal.addEventListener('abort',abort,{once:true});
  try{
    for(;;){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      signal.throwIfAborted();if(done)break;
      const text=rest+value;let start=0,end;
      while((end=text.indexOf('\n',start))!==-1){
        if(end-start>512)throw Error('L2 單行過長');
        parse(text.slice(start,text.charCodeAt(end-1)===13?end-1:end));start=end+1;
      }
      rest=text.slice(start);
      if(rest.length>512)throw Error('L2 格式異常');
      if(performance.now()-yielded>45){
        progress?.(rows,updates,last);
        await (globalThis.scheduler?.yield?globalThis.scheduler.yield():new Promise(resolve=>setTimeout(resolve,0)));
        yielded=performance.now();
      }
    }
    parse(rest.trimEnd());
    if(!resets)throw Error('缺少 L2 起始快照');
    save();levels.clear();words=null as unknown as Uint32Array<ArrayBuffer>; // Frees the buffer. Nothing is parsed after this.
  }finally{
    signal.removeEventListener('abort',abort);
    await reader.cancel().catch(()=>{});
  }
  function segment(from:number,to:number):L2Segment{
    const begin=Math.max(0,from-dayMs-30000),first=Math.floor(begin/step);
    if(first>=blocks.length)return {events:[],frames:[]};
    const state=new Map<number,L2Quote>(),events:L2Event[]=[],frames:DepthFrame[]=[];
    let {checkpoint:base,last:previous,continuity:sinceReset}=blocks[first];
    for(let i=0;i<base.length;i+=3)state.set(base[i],{qty:base[i+1],since:base[i+2]});
    let event:L2Event|null=null,seeded=false;
    const seed=()=>{
      if(seeded)return;
      seeded=true;
      if(previous<0||!state.size)return;
      const changes:L2Change[]=[];
      for(const [k,v] of state)changes.push([k>0?'B':'A',Math.abs(k)/100,v.qty,dayMs+Math.max(v.since,sinceReset)]);
      events.push({ms:dayMs+previous,changes,reset:true,seed:true});
      state.clear();
    };
    outer:for(let j=first;j<blocks.length;j++){
      const w=blocks[j].words;
      for(let i=0;i<w.length;){
        const k=w[i++]|0;
        let n=w[i++];
        if(k===0){
          const reset=n>=DAY,offset=n%DAY;
          if(offset+dayMs>to)break outer;
          if(offset<begin){
            if(reset||offset-previous>2500)sinceReset=offset;
            if(reset)state.clear();previous=offset;
          }else{
            seed();
            event={ms:dayMs+offset,reset,changes:[]};events.push(event);
          }
        }else{
          if(n===wide)n=w[i++]+w[i++]*4294967296;
          if(event)event.changes.push([k>0?'B':'A',Math.abs(k)/100,n]);
          else if(n)state.set(k,{qty:n,since:state.get(k)?.since??previous});
          else state.delete(k);
        }
      }
    }
    seed();
    rebuildL2(events,frames,from);
    return {events,frames};
  }
  // Stream signed cents and absolute sizes for whole-day studies. Pairs live for one yield.
  function* batches(until:number):Generator<DepthBatch,void,unknown>{
    const pairs:number[]=[];
    for(const {words:w} of blocks){
      for(let i=0;i<w.length;){
        i++;
        const n=w[i++],ms=dayMs+n%DAY;
        if(ms>until)return;
        pairs.length=0;
        while(i<w.length&&w[i]){
          const k=w[i++]|0,q=w[i++];
          pairs.push(k,q===wide?w[i++]+w[i++]*4294967296:q);
        }
        yield {ms,reset:n>=DAY,pairs};
      }
    }
  }
  return {incremental:true,rows,updates,resets,skipped,segment,batches};
}

/** One side of the book, by exact price (sizes) and by whole USDT (buckets). best() is sorted, best first. */
interface L2Side {update(price:number,qty:number):void;best():number[];buckets:Map<number,number>;sizes:Map<number,number>}
// Maintain the best levels with a bounded sorted index. The backing map
// retains deeper quotes, including levels outside the current heatmap.
function l2Side(sign:Direction):L2Side{
  const sizes=new Map<number,number>(),buckets=new Map<number,number>();
  let top:number[]=[],cutoff=-Infinity;
  const rank=(p:number)=>sign*p;
  function update(price:number,qty:number){
    const old=sizes.get(price)||0;
    if(qty===old)return;
    const p=Math.floor(price),sum=(buckets.get(p)||0)+qty-old;
    if(sum)buckets.set(p,sum);else buckets.delete(p);
    if(qty)sizes.set(price,qty);else sizes.delete(price);
    if((old&&qty)||rank(price)<cutoff)return;
    let lo=0,hi=top.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(rank(top[mid])>rank(price))lo=mid+1;else hi=mid}
    if(!qty){if(top[lo]===price)top.splice(lo,1)}
    else{
      top.splice(lo,0,price);
      if(top.length>128){top.pop();cutoff=rank(top.at(-1)!)}
    }
  }
  function best(){
    if(top.length<25&&top.length<sizes.size){
      top=[...sizes.keys()].sort((a,b)=>sign*(b-a)).slice(0,128);
      cutoff=top.length<sizes.size?rank(top.at(-1)!):-Infinity;
    }
    return top;
  }
  return {update,best,buckets,sizes};
}
function rebuildL2(events:L2Event[],frames:DepthFrame[],from:number){
  let sides!:Record<Side,L2Side>,last=-Infinity,invalid=false; // The first event is always a reset.
  for(const ev of events){
    if(ev.reset)sides={B:l2Side(1),A:l2Side(-1)};
    for(const [s,p,q] of ev.changes)sides[s].update(p,q);
    const bid=sides.B.best(),ask=sides.A.best();
    const broken=!bid.length||!ask.length||bid[0]>=ask[0];
    if(broken||invalid||ev.ms-last>2500&&!ev.reset){
      ev.reset=true;ev.changes=[];
      if(!broken)for(const s of ['B','A'] as const)for(const [p,q] of sides[s].sizes)ev.changes.push([s,p,q]);
    }
    invalid=broken;last=ev.ms;
    if(ev.ms<from-2500)continue;
    if(broken){frames.push({ms:ev.ms,invalid:true,levels:[],reset:true});continue}
    const raw=new Float64Array(Math.min(25,bid.length,ask.length)*4);
    for(let i=0;i<raw.length;i+=4){
      const a=ask[i/4],b=bid[i/4];
      raw[i]=a;raw[i+1]=sides.A.sizes.get(a)!;raw[i+2]=b;raw[i+3]=sides.B.sizes.get(b)!;
    }
    const mid=Math.floor(bid[0]),low=mid-20,high=mid+21;
    const levels:BookFrame['levels']=[];
    for(let p=low;p<high;p++)for(const s of ['B','A'] as const){
      const q=sides[s].buckets.get(p);if(q)levels.push([s+p,q]);
    }
    frames.push({ms:ev.ms,reset:ev.reset,raw,bid:bid[0],ask:ask[0],low,high,levels});
  }
}
