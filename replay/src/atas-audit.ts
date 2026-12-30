// Local ATAS X only. The detector never receives order IDs or annotations.
interface AtasAuditFrame {
  at:number;rawSeq:number;nativeSeq:number;raw:RitMboEvent[];native:RitMboEvent[];
}
interface AuditHit {
  kind:MbpKind;side:Side;start:number;end:number;lo:number;hi:number;qty:number;
  firstQty?:number;restingBefore?:number;
  grade?:SweepGrade;clock?:SweepClock;windowUs?:number;spanUs?:number;
}
function auditMatches(events:AuditHit[],refs:AuditHit[],exact=false){
  // Maximum-cardinality assignment, so a long observation cannot absorb two
  // references or block a shorter one that has only a single possible match.
  const edges=events.map(e=>{
    const list:number[]=[];
    for(let j=0;j<refs.length;j++){
      const f=refs[j];
      if(e.side!==f.side||e.kind!==f.kind||e.start>f.end+250||e.end<f.start-250)continue;
      if(exact?(e.lo!==f.lo||e.hi!==f.hi||e.qty!==f.qty):(e.lo>f.hi||e.hi<f.lo))continue;
      list.push(j);
    }
    return list;
  });
  const owners=new Int32Array(refs.length).fill(-1),seen=new Int32Array(refs.length);
  function take(i:number,round:number):boolean{
    for(const j of edges[i]){
      if(seen[j]===round)continue;
      seen[j]=round;
      if(owners[j]===-1||take(owners[j],round)){owners[j]=i;return true}
    }
    return false;
  }
  return events.reduce((n,_,i)=>n+Number(take(i,i+1)),0);
}
class AtasAudit {
  private decoder:MbpSignalCore;
  private fixed?:MbpSignalCore;
  private fixedSweeps:AuditHit[]=[];
  private clockCounts={source:0,receive:0,ms:0};
  private sourceFine=false;
  private legacy?:MbpSignalCore;
  private legacySweeps:AuditHit[]=[];
  private interrupted=false;
  private detected=new WeakSet<MbpEvent>();
  private mbp:AuditHit[]=[];
  private local=new Map<number,AuditHit>();
  private native=new Map<number,AuditHit>();
  private rawSeq=0;private nativeSeq=0;private cursor=0;private gaps=0;
  private first=0;private at=0;private depth=0;private printed=0;private painted=0;
  private frames=0;private trades=0;private unknown=0;
  private active=0;private annotations=0;private hasRaw=false;private hasLabels=false;
  private baselineAt=0;
  constructor(symbol:string){
    this.decoder=MbpSignals.create(symbol,.25,ts=>{this.baselineAt=ts});
    if(symbol.startsWith('NQ')){
      this.legacy=MbpSignals.create(symbol,.25,undefined,'legacy');
      this.fixed=MbpSignals.create(symbol,.25,undefined,'fixed');
    }
  }
  get readyAt(){return this.baselineAt}
  private merge(rows:RitMboEvent[],dest:Map<number,AuditHit>,seq:number,prior:number){
    if(seq<prior||seq-prior>rows.length)return false;
    let added=0;
    for(const e of rows){
      if(e.id>prior)added++;
      else if(!dest.has(e.id))continue; // ignored before reset, or expired
      const ice=e.kind==='iceberg';
      // Don't extend the matching interval for every iceberg update.
      const first=dest.get(e.id)?.start??e.end;
      dest.set(e.id,{kind:e.kind,side:ice?(e.side==='A'?'B':'A'):e.side,start:ice?first:e.ms,
        end:ice?first:e.end,lo:e.lo,hi:e.hi,qty:e.qty});
    }
    return added===seq-prior;
  }
  ingest(d:RitDepth,a:AtasAuditFrame){
    const m=d.mbo!,at=a.at;
    if(!this.first){
      // Never replay an existing backlog against one current depth image.
      this.first=this.at=at;this.rawSeq=a.rawSeq;this.nativeSeq=a.nativeSeq;
      this.cursor=d.cursor;this.gaps=d.gaps;this.active=m.active;this.annotations=m.annotated??0;
    }else{
      if(at<this.at||at-this.at>1500||d.gaps!==this.gaps||d.cursor-this.cursor!==d.ticks.length)
        return '時間或行情有缺口，重新統計';
      if(!this.merge(a.raw,this.local,a.rawSeq,this.rawSeq)||!this.merge(a.native,this.native,a.nativeSeq,this.nativeSeq))
        return '事件序號不連續，重新統計';
      this.rawSeq=a.rawSeq;this.nativeSeq=a.nativeSeq;
      this.hasRaw ||= m.active>this.active;this.hasLabels ||= (m.annotated??0)>this.annotations;
      this.cursor=d.cursor;
      for(const [i,[,ts,p,qty,side]] of d.ticks.entries()){
        if(side==='N'){this.unknown++;this.interrupted=true;continue}
        if(ts<this.printed||ts<at-1500||ts>at+250)return '成交時間異常，重新統計';
        this.printed=ts;this.trades++;
        const trade:MbpTrade={ts,price:p/4,qty,side:side==='B'?'buy':'sell'};
        if(this.interrupted){trade.breakBefore=true;this.interrupted=false}
        const stamp=d.clocks?.[i];
        if(stamp?.[1]){
          this.sourceFine ||= stamp[0]%1000!==0;
          if(stamp[0]&&this.sourceFine)trade.sourceUs=stamp[0];
          trade.receiveUs=stamp[1];
        }
        this.clockCounts[trade.sourceUs?'source':trade.receiveUs?'receive':'ms']++;
        this.decoder.trade(trade);this.legacy?.trade(trade);this.fixed?.trade(trade);
      }
    }
    this.at=at;
    if(at-this.depth>=100){
      // The gateway sends rows in descending price order, asks first.
      const bids:[number,number][]=[],asks:[number,number][]=[];
      const split=d.rows.findIndex(row=>row[1]==='B');
      if(split<1||d.rows[split-1][0]<=d.rows[split][0])return '等待完整買賣盤';
      for(let i=split-1;i>=0&&asks.length<10;i--)asks.push([d.rows[i][0]/4,d.rows[i][2]]);
      for(let i=split;i<d.rows.length&&bids.length<10;i++)bids.push([d.rows[i][0]/4,d.rows[i][2]]);
      this.depth=at;this.frames++;
      const depth={ts:at,bids,asks};
      this.decoder.depth(depth);this.legacy?.depth(depth);this.fixed?.depth(depth);
    }
    if(!this.collect(this.decoder,this.mbp)||this.fixed&&!this.collect(this.fixed,this.fixedSweeps)||this.legacy&&!this.collect(this.legacy,this.legacySweeps))
      return '提示超出緩衝，重新統計';
    if(this.mbp.length>1024||this.fixedSweeps.length>1024||this.legacySweeps.length>1024||this.native.size>1024||this.local.size>1024)return '事件過多，重新統計';
    return '';
  }
  private collect(decoder:MbpSignalCore,target:AuditHit[]){
    const events=decoder.events();
    if(events.length===300&&!this.detected.has(events[0]))return false;
    for(const e of events){
      if(this.detected.has(e))continue;
      this.detected.add(e);
      const p=Math.round(e.price*4),q=Math.round((e.from??e.price)*4);
      if(target!==this.mbp&&e.kind!=='sweep')continue;
      target.push({kind:e.kind,start:e.start,end:e.kind==='iceberg'?e.ts:e.end,side:e.side==='buy'?'B':'A',
        lo:Math.min(p,q),hi:Math.max(p,q),qty:e.qty,grade:e.grade,clock:e.clock,windowUs:e.windowUs,spanUs:e.spanUs,firstQty:e.firstQty,restingBefore:e.restingBefore});
    }
    return true;
  }
  render(force=false){
    if(!force&&this.at-this.painted<1000)return;
    this.painted=this.at;
    const pair=$('ritAuditPair').value||'raw',to=this.at-6000;
    const cutoff=Math.max(this.first+120000,to-900000);
    const from=Math.max(cutoff,this.legacy&&pair!=='local'?this.baselineAt+1000:0);
    const valid=(e:AuditHit)=>e.end>=from&&e.end<=to;
    this.mbp=this.mbp.filter(e=>e.end>=from);
    this.legacySweeps=this.legacySweeps.filter(e=>e.end>=from);
    this.fixedSweeps=this.fixedSweeps.filter(e=>e.end>=from);
    // Keep reference histories independent of the selected comparison.
    for(const history of [this.local,this.native])for(const [k,e] of history)if(e.end<cutoff)history.delete(k);
    const primary=(pair==='local'?[...this.local.values()]:this.mbp).filter(valid);
    const refs=[...(pair==='raw'?this.local:this.native).values()].filter(valid);
    const waiting=to<from?'暖機與等待標註，尚餘 '+Math.ceil((from-to)/1000)+' 秒':
      !this.trades?'等待有效成交':this.legacy&&pair!=='local'&&!this.baselineAt?'等待 MBP 累積成交基準':
      pair!=='raw'&&!this.hasLabels&&!refs.length?'暫無 ATAS 分類':null;
    const status=waiting??('統計 '+Math.floor((to-from)/1000)+' 秒 · 保留 6 秒等待標註');
    $('ritAuditStatus').textContent=status+' · 本段 '+this.trades+' 筆成交、'+this.frames+' 次深度'+(this.unknown?' · 略過 '+this.unknown+' 筆方向不明':'');
    const box=$('ritAuditRows');
    if(waiting){box.replaceChildren();return}
    const pct=(n:number,d:number)=>d?(100*n/d).toFixed(1)+'%':'—';
    const counts=$('ritAuditCounts').checked;
    let html='<table><thead><tr><th>類型</th><th>提示</th><th>參照</th><th>配對</th>'+
      (counts?'<th>未配對</th><th>漏報</th>':'<th>精確率</th><th>召回率</th>')+'</tr></thead><tbody>';
    const versions=pair==='versions',grades=pair==='grades';
    const sweeps=primary.filter(x=>x.kind==='sweep');
    const old=versions?this.legacySweeps.filter(valid):[];
    const large=versions?sweeps.filter(x=>x.qty>=3):[];
    const fixed=this.fixedSweeps.filter(valid);
    const rows:[MbpKind,string,AuditHit[],boolean?][]=grades?[
      ['sweep','固定 1ms',fixed],['sweep','自適應',sweeps],
      ['sweep','中以上',sweeps.filter(x=>x.grade!=='weak')],['sweep','強',sweeps.filter(x=>x.grade==='strong')],
      ['sweep','固定價量',fixed,true],['sweep','動態價量',sweeps,true]
    ]:versions?[
      ['sweep','舊掃單',old],['sweep','新掃單',sweeps],['sweep','≥3 口',large],
      ['sweep','舊價量',old,true],['sweep','新價量',sweeps,true],['sweep','≥3 價量',large,true]
    ]:[
      ['sweep','掃單',sweeps],['sweep','價量',sweeps,true],
      ['iceberg','冰山',primary.filter(x=>x.kind==='iceberg')],['stop','停損',primary.filter(x=>x.kind==='stop')]
    ];
    const f1:string[]=[];
    for(const [kind,name,a,exact] of rows){
      const b=refs.filter(x=>x.kind===kind);
      if(!versions&&!grades&&pair!=='native'&&kind!=='iceberg'&&!this.hasRaw){
        html+='<tr><td>'+name+'</td><td colspan="5">等待主動委託 ID</td></tr>';continue;
      }
      const n=auditMatches(a,b,exact);
      if(versions&&!exact)f1.push(name+' '+(b.length?pct(2*n,a.length+b.length):'—'));
      const left=counts?a.length-n:b.length?pct(n,a.length):'—',right=counts?b.length-n:pct(n,b.length);
      html+='<tr><td>'+name+'</td><td>'+a.length+'</td><td>'+b.length+'</td><td>'+n+'</td><td>'+
        left+'</td><td>'+right+'</td></tr>';
    }
    if(grades){
      const c=this.clockCounts,x=sweeps.at(-1);
      const timing=x?.clock==='source'?'來源':x?.clock==='receive'?'接收':'毫秒';
      const latest=x?'最近候選 · '+(x.grade==='strong'?'強':x.grade==='medium'?'中':'弱')+' · '+x.qty+' 口 · '+timing+
        (x.clock==='ms'?'分桶':'窗 '+x.windowUs+' μs')+' · 首價成交 '+x.firstQty+' / 掛量 '+(x.restingBefore??'未知'):'尚無掃單候選';
      html+='</tbody></table><small>本段時鐘 · 來源 μs '+c.source+' · 接收 μs '+c.receive+' · 毫秒 '+c.ms+
        '<br>'+latest+'<br>強弱依成交量、跨價、時間與先前掛量分級，並非機率。各列均對照全部 ATAS 掃單。</small>';
      box.innerHTML=html;return;
    }
    box.innerHTML=html+'</tbody></table>'+(versions?'<small>F1　'+f1.join(' · ')+'<br>≥3 口只篩新版提示，參照保留全部掃單。</small>':'');
  }
}
