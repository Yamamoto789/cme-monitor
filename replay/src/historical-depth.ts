// Binance bookDepth contains cumulative quantities by distance, without exact price levels.
const pastDepth=(()=>{
  /** Cumulative BTC per band, bids and asks alternating. */
  interface BandFrame {ms:number;q:Float64Array}
  interface BandRow {m:number;count:number;q:Float64Array;last?:number}
  interface PastDepthState {
    d:PerpetualDesk;days:Map<number,BandFrame[]>;quarters:Map<number,{n:number;bid:number;ask:number}>;errors:Map<number,string>;version:number;
    ctrl?:AbortController|null;busy?:boolean;cache?:{key:string;rows:Map<number,BandRow>};
  }
  const bands=[.2,1,2,3,4,5];
  let state:PastDepthState|null|undefined;
  async function load(day:number,signal:AbortSignal){
    const stem='BTCUSDT-bookDepth-'+dateUtc(day);
    const url='https://data.binance.vision/data/futures/um/daily/bookDepth/BTCUSDT/'+stem+'.zip';
    async function get(suffix:string){
      const resp=await fetch(url+suffix,{credentials:'omit',signal:AbortSignal.any([signal,AbortSignal.timeout(25000)])});
      if(!resp.ok)throw Error(resp.status===404?'未發布':'HTTP '+resp.status);
      return resp;
    }
    const checksum=(await (await get('.CHECKSUM')).text()).trim().split(/\s+/);
    if(!/^[a-f0-9]{64}$/.test(checksum[0])||checksum[1]!==stem+'.zip')throw Error('校驗檔格式不符');
    const data=await (await get('')).arrayBuffer();
    const hash=await crypto.subtle.digest('SHA-256',data);
    if(Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')!==checksum[0])throw Error('校驗失敗');
    const file=new File([data],stem+'.zip');
    const csv=await new Response(await dailyStream(file,stem+'.csv')).text();
    signal.throwIfAborted();
    const lines=csv.trim().split(/\r?\n/);
    if(lines.shift()!=='timestamp,percentage,depth,notional')throw Error('欄位不符');
    const frames:BandFrame[]=[];
    let frame:BandFrame|undefined;
    for(const line of lines){
      const [stamp,range,qty,amount]=line.split(',');
      const ms=Date.parse(stamp.replace(' ','T')+'Z');
      const k=bands.indexOf(Math.abs(+range));
      if(k<0||!(ms>=day&&ms<day+DAY)||ms<frame?.ms!||!qty||!amount||
        !(+qty>=0&&Number.isFinite(+qty)&&+amount>=0&&Number.isFinite(+amount)))throw Error('深度數值或日期不符');
      if(!frame||frame.ms!==ms){
        frame={ms,q:new Float64Array(12).fill(NaN)};frames.push(frame);
      }
      const index=2*k+(+range>0?1:0);
      if(!Number.isNaN(frame.q[index]))throw Error('快照重複');
      frame.q[index]=+qty;
    }
    if(!frames.length||frames.some(f=>f.q.some(Number.isNaN)))throw Error('深度快照不完整');
    return frames;
  }
  function open(d:PerpetualDesk){
    close();state={d,days:new Map(),quarters:new Map(),errors:new Map(),version:0};
    $('pastStatus').textContent='';$('retryDepth').hidden=true;
  }
  function close(){
    stop();state=null;$('pastControls').hidden=true;
  }
  function stop(){
    if(!state)return;
    state.ctrl?.abort();state.ctrl=null;
    if(state.busy){state.busy=false;$('pastStatus').textContent='暫停下載'}
  }
  function status(s:PastDepthState){
    const msg=[...s.errors].map(([ms,e])=>dateUtc(ms)+' '+e);
    $('pastStatus').textContent=(s.busy?'讀取中 · ':'')+s.days.size+' 日已核對'+(msg.length?' · 缺 '+msg.length+' 日，'+msg[0]:'')+' · 無快照處留白';
    $('pastStatus').title=msg.join('\n');
    $('retryDepth').hidden=!msg.length||!!s.busy;
    $('lastDepth').disabled=!s.days.size;jointFlow.refresh();
  }
  async function start(forStudy=false){
    const s=state;
    if(!s||s.busy||(!forStudy&&$('pastControls').hidden))return;
    const end=utcDay(s.d.book.end);
    const ctrl=s.ctrl=new AbortController();
    s.busy=true;status(s);
    for(let day=end-DAY;day>=Math.max(s.d.book.start,end-30*DAY);day-=DAY){
      if(s.days.has(day)||s.errors.has(day))continue;
      try{
        const frames=await load(day,ctrl.signal);
        if(ctrl.signal.aborted)return;
        for(const f of frames){
          const ms=quarterAt(f.ms),v=s.quarters.get(ms)||{n:0,bid:0,ask:0};
          v.n++;v.bid+=f.q[0];v.ask+=f.q[1];s.quarters.set(ms,v);
        }
        s.days.set(day,frames);s.version++;
      }catch(e){if(ctrl.signal.aborted)return;s.errors.set(day,(e as Error).message)}
      status(s);
      if(fp.g)futuresDesk.chart(fp.g);
    }
    s.busy=false;status(s);
  }
  function latest(){
    const last=state!.d.book.time;
    for(const day of [...state!.days.keys()].sort((a,b)=>b-a)){
      const frame=state!.days.get(day)!.findLast(f=>f.ms<=last);
      if(frame)return frame;
    }
  }
  $('lastDepth').onclick=()=>{
    const f=latest();if(!f||!fp.g)return;
    const g=fp.g;
    fp.width=null;fp.centre=fp.step=fp.mouse=layers.hover=null;
    fp.right=Math.floor(f.ms/g.span)+1;
    draw();
  };
  $('retryDepth').onclick=()=>{state!.errors.clear();start()};
  $('pastBand').onchange=()=>{if(fp.g)futuresDesk.chart(fp.g)};
  function aggregate(s:PastDepthState,g:PlotView){
    const end=Math.min(s.d.book.time,(g.to+1)*g.span-1),start=g.from*g.span;
    const key=[s.version,start,g.span,Math.min(end,utcDay(s.d.book.end)-1)].join('/');
    if(s.cache?.key===key)return s.cache.rows;
    const rows=new Map<number,BandRow>();
    for(let day=utcDay(start);day<=end;day+=DAY){
      for(const f of s.days.get(day)||[]){
        if(f.ms<start||f.ms>end)continue;
        const m=Math.floor(f.ms/g.span);
        let row=rows.get(m);
        if(!row){row={m,count:0,q:new Float64Array(12)};rows.set(m,row)}
        for(let k=0;k<12;k++)row.q[k]+=f.q[k];
        row.count++;row.last=f.ms;
      }
    }
    for(const row of rows.values())for(let k=0;k<12;k++)row.q[k]/=row.count;
    s.cache={key,rows};return rows;
  }
  function chart(g:PlotView,ctx:LayerSurface,current:number){
    if(!state)return;
    const {c,w,h,label}=ctx,rows=aggregate(state,g),last=latest();
    const k=$('pastBand').selectedIndex*2;
    const row=rows.get(current);
    const text=row?fullUtc(row.last!).slice(5)+' UTC · '+row.count+' 次均值　買 '+row.q[k].toFixed(2)+'　賣 '+row.q[k+1].toFixed(2)+' BTC':
      last?'本柱無快照 · 最近 '+fullUtc(last.ms)+' UTC':'暫無已核對快照';
    label('±'+bands[k/2]+'%　'+text,8,12,'#bdd9ee','left',11,g.edge-14);
    const base=(h+22)/2,amp=(h-26)/2;
    const peak=Math.max(.001,...Array.from(rows.values(),r=>Math.max(r.q[k],r.q[k+1])));
    c.save();c.beginPath();c.rect(0,22,g.edge,h-22);c.clip();
    c.fillStyle='#486177';c.fillRect(0,base,g.edge,1);
    for(const r of rows.values()){
      const x=g.x(r.m);
      if(r===row){c.fillStyle='#ffffff15';c.fillRect(x,22,g.width,h-22)}
      for(const side of [0,1]){
        c.fillStyle=side?'#f27981':'#43cfaa';
        c.fillRect(x+g.width*.06,base,g.width*.88,(side?1:-1)*amp*r.q[k+side]/peak);
      }
    }
    c.restore();
    if(!rows.size){label(last?'點「前往最近快照」查看歷史掛量':state.busy?'核對日檔…':'此區間沒有資料',g.edge/2,base,'#fbce87','center',11,g.edge-6);return}
    label('買 '+peak.toFixed(0),g.edge+6,h*.34,'#43cfaa');
    label('賣 '+peak.toFixed(0),g.edge+6,h*.76,'#f27981');
  }
  return {open,close,start,stop,chart,get data(){return state}};
})();
