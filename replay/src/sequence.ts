// A 15m decision uses only the completed bar and the 15 constituent minutes.
// Positive distances point back inside the level, regardless of which side is tested.
const sequenceFlow=(()=>{
  const names:Record<SequenceStatus,string>={absorption:'疑似吸收',breakout:'突破回測',false_break:'假突破',unclear:'未確認',missing:'資料不足'};
  const kinds:SequenceKind[]=['absorption','breakout','false_break'];
  const selected=(mode:string)=>mode==='sequence'||mode==='sequence_joint'||kinds.includes(mode as SequenceKind);
  const iso=(t:number)=>new Date(t).toISOString(),hm=(t:number)=>iso(t).slice(11,16);
  const eps=1e-8;
  function plan(book:MonthBook,ms:number,bar:PriceBar,side:Direction,minutes:MinuteBars):Sequence|null{
    const hit=levelFlow.references(book,ms,side).find(({price:p})=>
      bar.low<=p*1.0005+1e-9&&bar.high>=p*.9995-1e-9&&side*(bar.open-p)*10000/p>=-1-eps);
    if(!hit)return null;
    const {price,name}=hit,x=(v:number|string)=>side*(+v-price)*10000/price;
    let typical=0;
    for(let i=1;i<=8;i++){
      const q=book.quarters.get(ms-i*QUARTER);
      if(!q||q.provisional){typical=0;break}
      typical+=(q.volume-side*q.delta)/2/120;
    }
    const z:Sequence={side,name,price,ms,typical,back:x(bar.close),status:'missing',reason:'分鐘資料不完整'};
    const path:{at:number;inner:number;outer:number;close:number;reverse:boolean}[]=[];
    for(let at=ms;at<ms+QUARTER;at+=60000){
      const r=minutes.get(at);
      if(!r||r[0]!==at||r[6]!==at+59999||!(+r[2]>=+r[4]&&+r[4]>=+r[3]&&+r[3]>0&&+r[5]>=+r[9]&&+r[9]>=0))return z;
      const inner=x(side===1?r[2]:r[3]),outer=x(side===1?r[3]:r[2]);
      const buy=Math.round(+r[9]*1e8),vol=Math.round(+r[5]*1e8);
      path.push({at,inner,outer,close:x(r[4]),reverse:vol>0&&20*(side===1?buy:vol-buy)>=11*vol});
    }
    const touch=path.find(t=>t.outer<=5+eps&&t.inner>=-5-eps);
    if(!touch||+minutes.get(ms+QUARTER-60000)![4]!==bar.close)return z;
    const breach=path.find(t=>t.at>=touch.at&&t.outer<=-1+eps);
    const outside=breach&&path.find(t=>t.at>=breach.at&&t.close<=-1+eps);
    const recovery=breach&&path.find(t=>t.at>breach.at&&t.at<=breach.at+180000&&t.close>=1-eps&&t.reverse);
    const retest=outside&&path.find(t=>t.at>outside.at&&t.inner>=-1-eps&&t.close<=-1+eps);
    const failed=outside&&path.some(t=>t.at>outside.at&&t.close>=1-eps);
    const hold=path.find(t=>t.at>touch.at&&t.close>=1-eps);
    return {...z,reason:'',status:'unclear',touch:touch.at,at:breach?.at??touch.at,breach:breach?.at,
      outside:outside?.at,recovery:recovery?.at,retest:retest?.at,failed:!!failed,hold:hold?.at};
  }
  function measure(z:Sequence,seconds:Map<number,DepthSides>,prints:Iterable<TapePrint>,row:Kline|undefined):Sequence{
    if(!z?.at)return z;
    const {at,side,price:p}=z;
    const missing=(reason:string):Sequence=>({...z,status:'missing',reason});
    const near=(px:number)=>Math.abs(px-p)<=p*.0005+1e-9;
    let volume=0,buy=0,local=0,attack=0;
    const hits:TapePrint[]=[],bySecond=new Map<string,number>();
    for(const t of prints){
      if(t.ms<at||t.ms>=at+60000)continue;
      volume+=t.qty;
      if(t.side==='B')buy+=t.qty;
      if(!near(t.exact))continue;
      local+=t.qty;
      if(t.side===(side===1?'A':'B')){
        attack+=t.qty;hits.push(t);
        const k=Math.floor(t.ms/1000)+'/'+t.exact;
        bySecond.set(k,(bySecond.get(k)||0)+t.qty);
      }
    }
    if(!row||row[0]!==at||Math.round(+row[5]*1e8)!==volume||Math.round(+row[9]*1e8)!==buy)
      return missing('該分鐘成交量與交易所不符');
    if(!local)return missing('價位附近沒有成交');
    let drain=0,matched=0,refill=0,n=0,previous:Map<number,number>|undefined,fallen=new Set<number>();
    for(let ms=at;ms<at+60000;ms+=1000){
      const levels=seconds.get(ms);
      if(!levels||levels[0].length!==10||levels[1].length!==10)return missing('十檔快照不完整');
      if(near((levels[0][0][0]+levels[1][0][0])/2))n++;
      const rows=levels[side===1?0:1],now=new Map(rows),cut=rows[9][0];
      let drop=false,add=false,filled=false;
      const next=new Set<number>();
      if(previous)for(const [px,q] of previous){
        if(!near(px)||side*(px-cut)<0)continue; // price left the visible range
        const amount=now.get(px)||0;
        if(amount<q){
          drop=true;if(amount>0)next.add(px);
          if(bySecond.has(ms/1000+'/'+px))filled=true;
        }
        if(amount>q&&fallen.has(px))add=true;
      }
      if(drop)drain++;
      if(filled)matched++;
      if(add)refill++;
      previous=now;fallen=next;
    }
    if(n<3)return missing('價位附近的深度不足 3 秒');
    // Compare the progress of two equal amounts of aggressive volume.
    let first=0,furthest=0,used=0;
    for(const t of hits){
      const advance=side*(hits[0].exact-t.exact)*10000/p;
      if(used*2<attack)first=Math.max(first,advance);
      furthest=Math.max(furthest,advance);used+=t.qty;
    }
    const second=furthest-first;
    const stalled=hits.length>=2&&second<=first/2+eps;
    const strong=attack*20>=local*11;
    let status:SequenceStatus='unclear',confirm:number|undefined;
    if(!z.breach&&strong&&refill>=2&&z.hold&&z.back>=1-eps){
      status='absorption';confirm=z.hold;
    }else if(z.breach&&z.recovery&&z.back>=1-eps){
      status='false_break';confirm=z.recovery;
    }else if(z.retest&&!z.failed&&z.back<=-1+eps&&strong&&drain>=2){
      status='breakout';confirm=z.retest;
    }
    return {...z,status,confirm,dir:status==='unclear'?null:status==='breakout'?-side as Direction:side,
      pressure:attack/local,local,drain,refill,n,matched,first,second,stalled,
      multiple:z.typical>0?attack/z.typical:null};
  }
  function close(book:MonthBook,q:Quarter,bar:PriceBar,minutes:MinuteBars,seconds:Map<number,DepthSides>){
    q.sequences=[];
    for(const side of [1,-1] as const){
      const z=plan(book,q.ms,bar,side,minutes);
      if(!z)continue;
      const prints=z.at&&q.tape?q.tape.rows(z.at+59999,tradeIndex(q.tape,z.at)):[];
      q.sequences.push(measure(z,seconds,prints,minutes.get(z.at!)));
    }
  }
  function describe(z:Sequence){
    const attack=z.side===1?'賣':'買';
    const action=z.status==='breakout'?(z.side===1?'跌破後反彈受阻':'突破後回踩守住'):
      z.status==='false_break'?(z.side===1?'跌破後收回':'衝高後跌回'):'價格守住';
    const evidence=z.status==='absorption'?' · 同價補單 '+z.refill+' 秒'+
      (z.multiple==null?'':' · 進攻方成交量為前 2 小時每分鐘均量的 '+z.multiple.toFixed(2)+' 倍')+
      ' · 前後半量各推進 '+z.first!.toFixed(2)+' / '+z.second!.toFixed(2)+' bp':
      z.status==='false_break'?' · 反向主動成交達 55%':' · 掛量減少 '+z.drain+' 秒，其中 '+z.matched+' 秒有同價主動成交';
    return z.name+' '+z.price.toFixed(1)+' · '+hm(z.touch!)+' 首次觸價 · '+
      (z.breach?hm(z.breach)+' 穿越 · ':'')+hm(z.confirm!)+' '+action+' · '+hm(z.at!)+' 區內主動'+attack+
      ' '+(z.pressure!*100).toFixed(1)+'%'+evidence;
  }
  function list(book:MonthBook,start:number,stop:number){
    const rows:Sequence[]=[];
    for(let ms=Math.max(start,book.start);ms+QUARTER<=stop;ms+=QUARTER){
      const q=book.quarters.get(ms);
      if(!q||q.provisional)continue;
      for(const z of q.sequences||[])rows.push(z);
    }
    return rows;
  }
  function label(z:Sequence){
    if(z.status==='absorption'&&z.multiple!>=1&&z.stalled)return '疑似放量吸收';
    return names[z.status];
  }
  function events(book:MonthBook,start:number,stop:number,mode:string):ScanEvent[]{
    const out:ScanEvent[]=[];
    for(const z of list(book,start,stop)){
      if(!z.dir||kinds.includes(mode as SequenceKind)&&z.status!==mode)continue;
      const q=book.quarters.get(z.ms)!;
      out.push({m:z.ms/QUARTER,ms:z.ms+QUARTER-1,price:q.close,dir:z.dir,joint:true,sequence:z.status,
        name:label(z)+(z.dir===1?'↑':'↓'),why:describe(z),reaction:{...z,at:z.touch!}});
    }
    return out;
  }
  return {label,names,kinds,selected,plan,measure,close,describe,list,events};
})();
