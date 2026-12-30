// Fixed, pre-existing reference prices. All timestamps are exchange time.
// At most one price per direction and seed, chosen before looking at the tape.
const levelFlow=(()=>{
  /** A plan is either a level with its touch minute, or a status that says why there is none. */
  type LevelTarget=LevelReaction|(ReferenceLevel&{at:number;returnBp:number;status?:undefined});
  const seconds=new Map<number,DepthSides>();
  const second=(ms:number)=>Math.floor(ms/1000)*1000;
  const inside=(x:number,p:number)=>Math.abs(x-p)<=p*.0005+1e-9;
  function references(book:MonthBook,ms:number,dir:Direction):ReferenceLevel[]{
    const low=dir===1,extreme=low?'low':'high',suffix=low?'低點':'高點';
    const day=utcDay(ms),out:ReferenceLevel[]=[];
    for(const [name,end,n] of [['昨日',day,96],['前 8 小時',ms,32],['前 2 小時',ms,8]] as const){
      let best:number|null|undefined;
      for(let k=1;k<=n;k++){
        const q=book.quarters.get(end-k*QUARTER);
        if(!q||q.provisional){best=null;break}
        if(best==null||dir*(q[extreme]-best)<0)best=q[extreme];
      }
      if(best!>0&&!out.some(t=>t.price===best))out.push({name:name+suffix,price:best!,dir});
    }
    return out;
  }
  function plan(book:MonthBook,ms:number,bar:PriceBar,dir:Direction,minutes:MinuteBars):LevelTarget{
    const hit=references(book,ms,dir).find(({price:p})=>bar.low<=p*1.0005&&bar.high>=p*.9995);
    if(!hit)return {status:'away'};
    const p=hit.price;
    for(let at=ms;at<ms+QUARTER;at+=60000){
      const row=minutes.get(at);
      if(!row||row[0]!==at||row[6]!==at+59999||!(+row[2]>=+row[3]&&+row[3]>0))break;
      if(+row[3]<=p*1.0005&&+row[2]>=p*.9995)
        return {...hit,at,returnBp:dir*(bar.close-p)/p*10000};
    }
    return {...hit,status:'missing'};
  }
  function measure(target:LevelTarget,frames:Map<number,DepthSides>,prints:Iterable<TapePrint>,row:Kline|undefined):LevelReaction{
    if(target.status)return target;
    const {at,price:p,dir,returnBp}=target as ReferenceLevel&{at:number;returnBp:number};
    const missing=(reason:string):LevelReaction=>({...target,status:'missing',reason});
    let volume=0,buy=0,local=0,attack=0;
    for(const t of prints){
      if(t.ms<at||t.ms>=at+60000)continue;
      volume+=t.qty;
      if(t.side==='B')buy+=t.qty;
      if(!inside(t.exact,p))continue;
      local+=t.qty;
      if(t.side===(dir===1?'A':'B'))attack+=t.qty;
    }
    if(!row||row[0]!==at||volume!==Math.round(+row[5]*1e8)||buy!==Math.round(+row[9]*1e8))
      return missing('成交量未能核對');
    if(!local)return missing('價位附近沒有成交');
    let n=0,bid=0,ask=0;
    for(let ms=at;ms<at+60000;ms+=1000){
      const levels=frames.get(ms);
      if(!levels||levels[0].length!==10||levels[1].length!==10)return missing('十檔快照不完整');
      if(!inside((levels[0][0][0]+levels[1][0][0])/2,p))continue;
      n++;
      for(const [px,q] of levels[0])if(inside(px,p))bid+=q;
      for(const [px,q] of levels[1])if(inside(px,p))ask+=q;
    }
    if(n<3||!bid||!ask)return missing('價位附近的掛單樣本不足');
    const pressure=attack/local,defense=(dir===1?bid:ask)/(bid+ask);
    const back=returnBp>=1,absorption=pressure>=.55,wall=defense>=.55;
    return {...target,n,local,pressure,defense,back,absorption,wall,
      status:back&&(absorption||wall)?'pass':'reject'};
  }
  // Keep only the last ten-level observation of each second, in memory.
  function capture({ms,levels}:DomFrame){
    const at=second(ms);
    seconds.set(at,levels);
    while(seconds.keys().next().value!<at-2*QUARTER)seconds.delete(seconds.keys().next().value!);
  }
  function close(book:MonthBook,q:Quarter,bar:PriceBar,minutes:MinuteBars){
    sequenceFlow.close(book,q,bar,minutes,seconds);
    q.reactions={};
    for(const dir of [1,-1] as const){
      const t=plan(book,q.ms,bar,dir,minutes);
      if(t.status)q.reactions[dir]=t;
      else if(!q.tape)q.reactions[dir]={...t,status:'missing'};
      else q.reactions[dir]=measure(t,seconds,q.tape.rows(t.at!+59999,tradeIndex(q.tape,t.at!)),minutes.get(t.at!));
    }
  }
  function result(book:MonthBook,t:Pick<JointSignal,'seed'|'dir'>):LevelReaction{
    const q=book.quarters.get(t.seed);
    if(!q||q.provisional)return {status:'missing'};
    return q.reactions?.[t.dir]??{status:'missing'};
  }
  function describe(z:LevelReaction){
    if(z.status==='away')return '未觸及關鍵價位';
    const ref=z.name?z.name+' '+z.price!.toFixed(1)+' · ':'';
    if(z.status==='missing')return ref+(z.reason||'缺少觸價時的逐價資料');
    const up=z.dir===1;
    const label=!z.back?(up?'未站上低點 1 bp':'未回落至高點下方 1 bp'):z.status==='reject'?'買賣力道未達門檻':
      [z.absorption&&(up?'疑似承接賣壓':'疑似吸收買盤'),z.wall&&(up?'買方掛量較大':'賣方掛量較大')].filter(Boolean).join('、');
    return ref+label+' · '+new Date(z.at!).toISOString().slice(11,16)+' UTC · '+
      (up?'主動賣 ':'主動買 ')+(100*z.pressure!).toFixed(1)+'% · '+(up?'買':'賣')+'方掛量 '+(100*z.defense!).toFixed(1)+'%';
  }
  function watch(book:MonthBook,stop:number,trades:DomTrade[]){
    const px=trades.at(-1)?.exact,ms=quarterAt(stop);
    if(!px)return '';
    const refs=[...references(book,ms,1),...references(book,ms,-1)];
    const nearest=refs.sort((a,b)=>Math.abs(a.price-px)-Math.abs(b.price-px))[0];
    if(!nearest)return '';
    const {price:p,dir,name}=nearest,caption=name+' '+p.toFixed(1);
    if(!inside(px,p))return caption+' · 距現價 '+(100*Math.abs(px-p)/px).toFixed(2)+'%';
    let local=0,attack=0;
    for(const t of trades)if(t.ms>=stop-60000&&t.ms<stop&&inside(t.exact,p)){
      local+=t.qty;
      if(t.side===(dir===1?'A':'B'))attack+=t.qty;
    }
    return '正在測試'+caption+(local&&trades[0].ms<=stop-60000?' · 近 60 秒區內主動'+(dir===1?'賣':'買')+' '+(100*attack/local).toFixed(1)+'%':'');
  }
  return {references,plan,measure,capture,close,result,describe,watch,clear:()=>seconds.clear()};
})();
