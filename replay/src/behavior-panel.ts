const behaviorKinds:Record<BehaviorKind,[name:string,note:string]>={
  sweep:['掃蕩收回','突破最近最多 60 秒的高低點，10 秒內回到區間內。方向取收回方向。'],
  ladder:['跨檔掃單候選','同毫秒同向成交連續吃過至少三個不同價位，方向取主動方。無法判斷是否同一張委託。'],
  exhaustion:['動能衰竭','連續三個 5 秒區間主動方占比達 60%，高量延續但每單位量的推進效率減半。假設向反方向發展。'],
  trapped:['受困候選','單側主動量占比達 70% 且放量，30 秒內反向穿出成交區。方向取穿出方向。'],
  spoof:['反覆抽牆候選','30 秒內成交價兩次接近同側掛牆，每次快速減量至少 80%，可配對成交不超過峰值 10%。方向朝消失的流動性，無法確認操縱意圖。'],
  zone:['吸收區','兩分鐘內兩次相鄰同側吸收，分別守住至少 3 秒。方向取承接方，穿越區界、深度中斷或 5 分鐘後失效。']
};
interface BehaviorState {
  source:DeskBook|DaySession|null;token:number;running:boolean;all:ScoredBehavior[]|null;filtered:ScoredBehavior[];page:number;
  selected:ScoredBehavior|null;cases:(WallCase&Scored)[];kinds:BehaviorKind[];localMinutes:Map<number,number>;
  symbol?:string;last?:number|null;until:number;from?:number;
}
const beh={source:null,token:0,running:false,all:null,filtered:[],page:0,selected:null} as unknown as BehaviorState;
function resetBehaviors(){
  $('research').hidden=true;beh.cases=[];
  beh.token++;beh.running=false;beh.all=null;beh.filtered=[];beh.selected=null;beh.page=0;
  for(const o of $('behType').options)if(o.value)o.textContent=behaviorKinds[o.value as BehaviorKind][0];
  $('behResults').hidden=true;$('behaviorStats').replaceChildren();$('behaviorList').replaceChildren();
  $('scanEvents').textContent='掃描至回放時間';$('behaviorPrompt').textContent='';
  $('behScope').textContent='';$('behReturn').hidden=true;
}
function configureBehaviors(on:boolean,l2:boolean){
  const es=!live;on=on||es;l2=l2||es;
  $('behaviorGo').hidden=!on;
  resetBehaviors();beh.source=null;$('behaviorPanel').hidden=!on;
  if(!on)return;
  beh.source=es?replay:dayActive()?archive.day!:r;
  const btc=coin()==='BTCUSDT';
  $('behUnit').textContent=es?'口':unit();
  $('behPriceUnit').textContent=es?'點':'USDT';
  $('behStatsUnit').textContent=es?'點':'USDT';
  $('behQty').min=$('behWall').min=String(es?1:.01);
  $('behQty').step=$('behWall').step=es?'1':'any';
  $('behStep').min=$('behStep').step=String(es ? contract.tick : .01);
  $('behWallBox').hidden=!l2;
  if(es){
    $('behQty').value='5';$('behStep').value=String(contract.tick);$('behWall').value='20';beh.symbol=contract.symbol;
  }else if(beh.symbol!==coin()){
    $('behQty').value=String(btc?250:5000);$('behStep').value=String(btc?5:.5);$('behWall').value=String(btc?500:10000);
    beh.symbol=coin();
  }
  beh.kinds=(Object.keys(behaviorKinds) as BehaviorKind[]).slice(0,l2?6:4);
  $('behType').replaceChildren(new Option('全部行為',''),...beh.kinds.map(k=>new Option(behaviorKinds[k][0],k)));
  $('behSide').value='';
  renderBehaviors();
}
function behaviorPause(){
  return new Promise<void>(resolve=>setTimeout(resolve,0));
}
async function runBehaviors(){
  if(beh.running){resetBehaviors();renderBehaviors();$('behaviorPrompt').textContent='已取消';return}
  const day=dayActive()?archive.day:null;
  if(live&&!day&&!onlineActive())return;
  for(const id of ['behQty','behStep',...(!live||r.l2?['behWall'] as const:[])] as const){
    if(!$(id).reportValidity()||!$(id).value){$(id).focus();return}
  }
  stop();resetBehaviors();
  const es=!live,scale=es?1e8:1e5,token=beh.token,until=r.time;
  const series=es?tickSeries(r.trades.map(t=>({...t,exact:Math.round(t.price*contract.tick*100)/100,qty:t.qty*scale}))):day?.series??tickSeries(r._trades as Tick[]);
  const options:DepthBehaviorOptions={minQty:Math.round(+$('behQty').value*scale),step:+$('behStep').value,
    near:es ? contract.tick*2 :coin()==='BTCUSDT'?5:.5,wallQty:Math.round(+$('behWall').value*scale)};
  const check=()=>{if(token!==beh.token)throw new DOMException('已取消','AbortError')};
  const pause=async (label:string)=>{
    check();$('behaviorPrompt').textContent=label;await behaviorPause();check();
  };
  beh.running=true;$('scanEvents').textContent='取消掃描';draw();
  try{
    await pause('正在掃描逐筆成交…');
    const multi:BehaviorEvent[]=[],wallCases:WallCase[]=[];options.wallCases=wallCases;
    const events=detectTradeBehaviors(collectRuns(series.rows(until),multi,options.minQty),until,options);
    for(const e of multi)events.push(e);
    if(es||day?.depth?.incremental){
      await pause('正在核對掛量與成交…');
      const depth=await depthBehaviors(es?esDepthBatches(replay.events,until):(day!.depth as IncrementalDepth).batches(until),series.rows(until),options,ms=>pause('深度掃描至 '+stamp(ms)+' UTC'));
      check();for(const e of depth)events.push(e);
    }
    await pause('計算四個觀察窗…');
    events.sort((a,b)=>a.ms-b.ms);scoreEvents(series,events,until);
    if(wallCases.length>200000)throw Error('牆事件超過 20 萬筆，請提高門檻');
    const observations=(events as (BehaviorEvent|WallCase)[]).concat(wallCases).sort((a,b)=>a.ms-b.ms);
    if(wallCases.length)scoreEvents(series,wallCases,until);
    annotateContext(series,observations,until);
    // scoreEvents() and annotateContext() have filled the scored fields by now.
    beh.cases=wallCases as (WallCase&Scored)[];
    setupConditions();
    if(es)for(const e of events)e.detail=e.detail.replaceAll('幣','口');
    beh.all=events as ScoredBehavior[];beh.until=until;beh.from=series.count?series.msAt(0):until;
  }catch(e){
    if(token===beh.token)$('behaviorPrompt').textContent='掃描中止 · '+(e as Error).message;
  }finally{
    if(token===beh.token){
      beh.running=false;$('scanEvents').textContent='掃描至回放時間';beh.last=null;draw();
    }
  }
}
function refreshBehaviors(){
  if(beh.source!==(dayActive()?archive.day:r))configureBehaviors(true,!!r.l2);
  if(beh.all&&beh.last!==r.time)renderBehaviors();
}
function renderBehaviors(){
  const kind=$('behType').value as BehaviorKind|'',side=$('behSide').value;
  const note=kind?behaviorKinds[kind][1]:'從已載入資料起點掃描到回放游標。方向是供檢驗的假設，所有訊號都只在確認後出現。';
  $('behHint').textContent=note+(!live||r.l2?'':'　另加 L2 增量檔可分析反覆抽牆與吸收區。');
  if(!beh.all)return;
  beh.last=r.time;
  const now=Math.min(r.time,beh.until),counts:Partial<Record<BehaviorKind,number>>={};
  renderConditions();
  const list=beh.filtered=beh.all.filter(e=>{
    if(e.ms>now||(side&&side!==e.side))return false;
    counts[e.kind]=(counts[e.kind]||0)+1;
    return !kind||kind===e.kind;
  });
  for(const o of $('behType').options)if(o.value)o.textContent=behaviorKinds[o.value as BehaviorKind][0]+' · '+num(counts[o.value as BehaviorKind]||0);
  $('behaviorPrompt').textContent=r.time>beh.until?'超過掃描範圍，請重新掃描':'已確認 '+num(list.length)+' 筆';
  $('behReturn').hidden=r.time===beh.until;
  const clock=live?fullUtc:stamp;
  $('behScope').textContent=(live?'':contract.symbol+' · ')+(beh.from==null||beh.from>now?'尚無成交':clock(beh.from)+' – '+clock(now)+' UTC');
  $('behResults').hidden=false;
  const decimal=(v:number)=>v.toFixed(2),delta=(v:number)=>'<span class="'+tone(v)+'">'+(v>0?'+':'')+decimal(v)+'</span>';
  const ds=studyHorizons.map((_,i)=>studyDistribution(list,i,now) as Extract<StudyDistribution,{up:number}>); // Read only when n>0.
  const max=Math.max(.01,...ds.filter(d=>d.n).flatMap(d=>[Math.abs(d.p10),Math.abs(d.p90)])),x=(v:number)=>50+v/max*49;
  const labels=['5 秒','30 秒','1 分','5 分'];
  $('behaviorStats').innerHTML=column('觀察窗','樣本','未到期','無成交','同向率','平均價差','P10','分布','中位數','P90','MFE','MAE')+
    ds.map((d,i)=>'<tr><td>'+labels[i]+'</td><td>'+num(d.n)+'</td><td>'+num(d.pending)+'</td><td>'+num(d.missing)+'</td>'+
      (d.n?'<td>'+(100*d.up).toFixed(1)+'%</td><td>'+delta(d.avg)+'</td><td>'+decimal(d.p10)+'</td><td><div class="dist"><i style="background:#518fba;left:'+x(d.p10)+'%;width:'+Math.max(1,x(d.p90)-x(d.p10))+'%"></i><b style="left:'+x(d.p50)+'%"></b></div></td><td>'+delta(d.p50)+'</td><td>'+decimal(d.p90)+'</td><td class="green">'+decimal(d.mfe)+'</td><td class="red">'+decimal(d.mae)+'</td>':'<td colspan="8" class="muted">尚無完整樣本</td>')+'</tr>').join('');
  const pages=Math.max(1,Math.ceil(list.length/40)),idx=$('behHorizon').selectedIndex;
  beh.page=Math.min(pages-1,beh.page);
  $('behNew').disabled=!beh.page;$('behOld').disabled=beh.page===pages-1;
  $('behPage').textContent=(beh.page+1)+' / '+pages;
  const end=list.length-beh.page*40;
  $('behaviorList').innerHTML=column('確認 UTC','行為','假設','基準價','觀察區間','量 '+(live?unit():'口'),'方向價差','判定依據')+
    (list.slice(Math.max(0,end-40),end).reverse().map((e,i)=>{
      const value=e.ms+studyHorizons[idx]>now?'觀察中':e.outcomes[idx]?delta(e.outcomes[idx].d):'無成交';
      const state=e.kind==='zone'?(e.until!<=now?' · 已失效':' · 有效'):'';
      return '<tr data-index="'+(end-i-1)+'" class="'+(e===beh.selected?'selected':'')+'"><td>'+precise(e.ms)+'</td><td>'+behaviorKinds[e.kind][0]+state+'</td><td class="'+tag(e.side)+'">'+(e.side==='B'?'↑':'↓')+'</td><td>'+decimal(e.reference)+'</td><td>'+decimal(e.low)+' – '+decimal(e.high)+'</td><td>'+(live?qty(e.qty):e.qty/1e8)+'</td><td>'+value+'</td><td>'+e.detail+'</td></tr>';
    }).join('')||empty('這段時間沒有符合條件的事件',8));
}
function paintBehaviors(c:Ctx,g:PlotView){
  if(!beh.all||!$('behMarks').checked)return;
  const markers={sweep:'收',ladder:'掃',exhaustion:'衰',trapped:'困',spoof:'抽',zone:'吸'};
  c.save();c.font='600 11px sans-serif';c.textAlign='center';c.textBaseline='middle';
  const occupied=new Set(),tick=(p:number)=>live?Math.floor(p):Math.round(p/contract.tick);
  for(let i=beh.filtered.length-1;i>=0;i--){
    const e=beh.filtered[i];
    if(e.ms+300000<g.bounds[0])break;
    if(e.ms>g.bounds[1])continue;
    const x=g.x(e.ms/g.span),color=e.side==='B'?green:red;
    if(e.kind==='zone'&&e.until!>g.bounds[0]){
      const right=g.x(Math.min(e.until!,g.bounds[1],beh.until)/g.span);
      const top=g.y(tick(e.high))-g.step*.48,bottom=g.y(tick(e.low))+g.step*.48;
      c.fillStyle=color+'25';c.fillRect(x,top,right-x,bottom-top);
      c.strokeStyle=color+'a0';c.strokeRect(x,top,right-x,bottom-top);
    }
    if(e.ms<g.bounds[0])continue;
    const levelY=g.y(tick(e.reference));
    if(levelY<0||levelY>g.bottom)continue;
    const y=Math.max(8,Math.min(g.bottom-8,levelY+(e.side==='B'?1:-1)*(g.step/2+8)));
    const key=Math.round(x/16)+'/'+Math.round(y/14);
    if(occupied.has(key)&&e!==beh.selected)continue;
    occupied.add(key);
    const pos=Math.min(g.edge-8,x);
    c.fillStyle=color;c.fillRect(pos-7,y-7,14,14);c.fillStyle='#061119';c.fillText(markers[e.kind],pos,y);
  }
  c.restore();
}
$('behaviorGo').onclick=()=>{$('behaviorPanel').scrollIntoView({block:'start'});$('scanEvents').focus({preventScroll:true})};
$('behReturn').onclick=()=>{if(beh.all){beh.page=0;beh.selected=null;archiveStep(beh.until)}};
$('scanEvents').onclick=runBehaviors;
for(const id of ['behStep','behQty','behWall'] as const)$(id).oninput=()=>{resetBehaviors();renderBehaviors();draw()};
for(const id of ['behType','behSide','behHorizon','behMarks'] as const)$(id).onchange=()=>{
  beh.page=0;renderBehaviors();draw();
};
$('behNew').onclick=()=>{beh.page--;renderBehaviors()};
$('behOld').onclick=()=>{beh.page++;renderBehaviors()};
$('behaviorList').onclick=e=>{
  const row=(e.target as Element).closest<HTMLElement>('[data-index]');if(!row)return;
  const target=beh.selected=beh.filtered[+row.dataset.index!];beh.page=0;
  if(mode!=='footprint')$('modes').querySelector<HTMLElement>('[data-mode="footprint"]')!.click();
  beh.last=null;archiveStep(target.ms);
  fpCanvas.scrollIntoView({block:'center'});
};
