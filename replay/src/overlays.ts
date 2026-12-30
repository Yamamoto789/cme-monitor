// Keep scans out of pointer events. Only the visible bars are painted.

type StudyTab=keyof StudyResult;
interface StudyCell {A:number;B:number;count:number;matched:boolean}
const studies:StudyResult&{tab:StudyTab;byBar:Map<number,Map<number,StudyCell>>;bigMin?:number}={tab:'big',big:[],hits:[],zones:[],byBar:new Map()};
const studyInputs=['bigMin','volumeMin','deltaMin'] as const;
const studyQty=(n:number)=>live?String(n/100000):qty(n);
const studyDelta=(n:number)=>(n>0?'+':'')+studyQty(n);
const normalHint=$('studyHover').textContent;
function configureStudies(){
  const values=live?[10,25,10]:[20,50,15];
  for(const [i,id] of studyInputs.entries()){
    const el=$(id);
    el.step=live?'0.00001':'1';
    el.min=i===0?el.step:'0';
    el.value=String(values[i]);el.defaultValue=String(values[i]);
  }
  $('studyUnit').textContent=live?'數量單位 '+unit():'數量單位 口';
  $('studySide').value='both';
  for(const id of ['showBig','showHits','showZones'] as const)$(id).checked=true;
  $('onlyImb').checked=$('onlyOpen').checked=false;
}
function updateStudies(){
  const span=+$('span').value;
  const amounts={} as Record<typeof studyInputs[number],number>;
  for(const id of studyInputs){
    const el=$(id);
    const n=el.value!==''&&el.validity.valid?el.valueAsNumber:Number(el.defaultValue);
    amounts[id]=Math.round(n*(live?100000:1));
  }
  const result=scanStudies(fp.bars,r.trades,{span,start:r.start||0,time:r.time,...amounts,
    ratio:+$('ratio').value,minQty:+$('min').value,stack:+$('stack').value,
    direction:$('studySide').value,imbOnly:$('onlyImb').checked});
  if($('onlyOpen').checked)result.zones=result.zones.filter(z=>z.end===null);
  Object.assign(studies,result,amounts);
  studies.byBar.clear();
  function slot(m:number,p:number){
    if(!studies.byBar.has(m))studies.byBar.set(m,new Map());
    const rows=studies.byBar.get(m)!;
    if(!rows.has(p))rows.set(p,{A:0,B:0,count:0,matched:false});
    return rows.get(p)!;
  }
  for(const t of studies.big){
    const row=slot(Math.floor(t.ms/span),groupPrice(t.price));
    const side=t.side as Side;row[side]=Math.max(row[side],t.qty);row.count++;
  }
  for(const h of studies.hits)slot(h.m,h.p).matched=true;
  $('nBig').textContent=num(studies.big.length);
  $('nHits').textContent=num(studies.hits.length);
  $('nZones').textContent=num(studies.zones.length);
  renderStudyList();
}
function renderStudyList(){
  const {tab}=studies,span=+$('span').value;
  const headings:Record<StudyTab,string[]>={big:['成交 UTC','成交價','主動','單筆量'],hits:['起點 UTC','價位','總量','Delta'],zones:['起點 UTC','失衡區','方向','首次回測']};
  // Each branch below reads only the fields its own tab provides.
  const rows=(studies[tab] as (Trade&StudyHit&StudyZone)[]).slice(-60).reverse().map(item=>{
    const big=tab==='big',zone=tab==='zones';
    const m=big?Math.floor(item.ms/span):item.m;
    const p=big?item.price:zone?item.lo:item.p;
    const side='<span class="'+tag(item.side)+'">'+sideName(item.side)+'</span>';
    let values:string[];
    if(big)values=[precise(item.ms),fmt(item.exact??item.price),side,studyQty(item.qty)];
    else if(zone)values=[stamp(m*span),fmt(item.lo)+' – '+fmt(item.hi),side,
      item.end===null?'<span class="blue">未回測</span>':stamp(item.end*span)];
    else values=[stamp(m*span)+((m+1)*span>r.time?'*':''),fmt(p),studyQty(item.volume),
      '<span class="'+tone(item.delta)+'">'+studyDelta(item.delta)+'</span>'];
    values[0]='<button>'+values[0]+'</button>';
    return '<tr data-m="'+m+'" data-p="'+p+'"><td>'+values.join('</td><td>')+'</td></tr>';
  });
  $('studyList').innerHTML=column(...headings[tab])+(rows.join('')||empty('目前沒有符合條件的紀錄',4));
}
function drawZones(c:Ctx,g:PlotView,buy:string,sell:string){
  if(!$('showZones').checked)return;
  for(const z of studies.zones){
    if(z.m>=g.to||z.end!==null&&z.end<g.from)continue;
    const x1=Math.max(0,g.x(z.m+1)),x2=z.end===null?g.edge:Math.min(g.edge,g.x(z.end+.5));
    const top=g.y(z.hi)-g.step/2,h=(1+(z.hi-z.lo)/g.grid)*g.step;
    if(x2<=x1||top>g.bottom||top+h<0)continue;
    const color=z.side==='B'?buy:sell;
    c.fillStyle=color+(z.end===null?'20':'0f');c.fillRect(x1,top,x2-x1,h);
    c.fillStyle=color+(z.end===null?'ac':'63');
    c.fillRect(x1,top,x2-x1,1);c.fillRect(x1,top+h-1,x2-x1,1);
    if(z.end!==null&&x2<g.edge)c.fillRect(x2-1,top,1,h);
  }
}
function drawMarkers(c:Ctx,g:PlotView,buy:string,sell:string,hit:Cell|null){
  const big=$('showBig').checked,hits=$('showHits').checked;
  const {x,y,width,step}=g;
  const pad=Math.min(7,width*.06);
  const gutter=$('fpOHLC').checked?Math.min(15,width*.14):0;
  for(const b of g.visible){
    const rows=studies.byBar.get(b.m);
    if(!rows)continue;
    for(const [p,cell] of rows){
      const cy=y(p);
      if(cy<-step||cy>g.bottom+step)continue;
      if(hits&&cell.matched){
        const cx=x(b.m+1)-pad/2,s=Math.max(1,Math.min(3.6,step*.33,pad*.55));
        c.fillStyle='#ccaaff';c.beginPath();
        c.moveTo(cx,cy-s);c.lineTo(cx+s,cy);c.lineTo(cx,cy+s);c.lineTo(cx-s,cy);c.fill();
      }
      if(!big||!cell.count)continue;
      for(const side of ['A','B'] as const){
        const size=cell[side];
        if(!size)continue;
        const both=cell.A&&cell.B;
        const space=pad+gutter;
        const cx=x(b.m)+space*(both?(side==='A'?.27:.74):.52);
        const radius=Math.max(1,Math.min(space*(both?.22:.42),step*.44,4.5*Math.sqrt(size/studies.bigMin!)));
        const color=side==='B'?buy:sell;
        c.beginPath();c.arc(cx,cy,radius,0,2*Math.PI);
        c.fillStyle='#081320';c.fill();c.fillStyle=color+'65';c.fill();
        c.strokeStyle=color;c.lineWidth=1.4;c.stroke();
      }
    }
  }
  const notes=[];
  if(hit){
    const cell=studies.byBar.get(hit.m)?.get(hit.p);
    if(cell?.count&&big){
      notes.push('大單 '+cell.count+' 筆');
      if(cell.A)notes.push('最大賣 '+studyQty(cell.A));
      if(cell.B)notes.push('最大買 '+studyQty(cell.B));
    }
    if(hits&&cell?.matched)notes.push('◆ 符合篩選');
    if($('showZones').checked){
      for(const z of studies.zones){
        if(hit.m<=z.m||hit.p<z.lo||hit.p>z.hi||z.end!==null&&hit.m>z.end)continue;
        notes.push(sideName(z.side)+'方失衡區 '+stamp(z.m*g.span)+(hit.m===z.end?' 首次回測':''));
        if(notes.length>=5)break;
      }
    }
  }
  $('studyHover').textContent=notes.length?notes.join(' · '):normalHint;
}
$('studyToggle').onclick=()=>{
  $('studyPrefs').hidden=!$('studyPrefs').hidden;
  $('studyToggle').setAttribute('aria-expanded',String(!$('studyPrefs').hidden));
};
$('studyDefaults').onclick=()=>{configureStudies();draw()};
$('studyPrefs').onchange=e=>{
  const el=e.target as HTMLInputElement;
  if(el.type==='number'&&(!el.validity.valid||el.value===''))el.value=el.defaultValue;
  draw();
};
$('studyTabs').onclick=e=>{
  const target=(e.target as Element).closest<HTMLElement>('button[data-study]');
  if(!target)return;
  studies.tab=target.dataset.study as StudyTab;
  for(const btn of $('studyTabs').children)btn.classList.toggle('active',btn===target);
  renderStudyList();
};
$('studyList').onclick=e=>{
  const row=(e.target as Element).closest<HTMLElement>('tr[data-m]');
  if(!row||!fp.g)return;
  const {m,p}=row.dataset;
  const {edge,width}=fp.g;
  setFpRight(+m!+.5+edge/width/2,width);
  fp.mouse=fp.step=fp.centre=null;
  pick(+p!);
  fpCanvas.scrollIntoView({block:'nearest'});
};
