// The compact desk and the full workspace share one feed, one playhead and one MBO scan.
function coreMode(){ return document.body.classList.contains('coreMode') }
const focusDesk=(()=>{
  const labels={ice:'冰山候選',stop:'停損群候選',sweep:'掃單'};
  const colors={ice:'#70caff',stop:'#f2b569',sweep:'#c1a0ff'};
  type MboKind=keyof typeof labels;
  interface MboItem {x:MboResult;kind:MboKind;price:number;size:number}
  interface FocusState {
    events:MboEvent[]|null|undefined;items:MboItem[];selected:MboResult|null;targets:{l:number;r:number;t:number;b:number;action():void}[];limit:number;
    key?:string|null;listBook?:DeskBook|null;
  }
  const state:FocusState={events:null,items:[],selected:null,targets:[],limit:80};
  const slots:{node:Element;back:Comment;destination:Element}[]=[];
  function slot(node:Element,destination:Element){
    const back=document.createComment(node.id||'control');
    node.before(back);slots.push({node,back,destination});
  }
  for(const el of [$('span'),$('view'),$('priceGroup').parentNode as Element,$('toggleVp'),$('toggleCvd'),$('paneToggle'),$('fpStyle'),$('zoomPair'),$('unpan'),$('fullDesk')])slot(el,$('coreControls'));
  for(const id of ['ratio','min','stack'] as const)slot($(id).parentNode as Element,$('imbControls'));
  function setCore(on:boolean,initial=false){
    document.body.classList.toggle('coreMode',on);
    for(const {node,back,destination} of slots)on?destination.append(node):back.after(node);
    $('coreToggle').textContent=on?'更多工具':'核心看盤';
    $('toggleVp').textContent=on?'VRVP':'側邊 VP';
    if(initial)return;
    try{localStorage.setItem('cme-monitor.layout',on?'core':'full')}catch{}
    if(!stocked)return;
    if(on&&!archive.running&&!archive.importer)archiveVisible(false);
    cancelLayerGesture();chooseTool('pan');resetFootprint();
    layers.dist=null;
    if(on&&mode!=='footprint')($('modes').firstElementChild as HTMLElement).click();
    switchPeer();draw();
  }
  let initial=true;
  try{initial=localStorage.getItem('cme-monitor.layout')!=='full'}catch{}
  setCore(initial||document.documentElement.classList.contains('hosted'),true);
  $('coreToggle').onclick=()=>setCore(!coreMode());
  $('coreSettings').onclick=()=>{
    $('corePrefs').hidden=!$('corePrefs').hidden;
    $('coreSettings').setAttribute('aria-expanded',String(!$('corePrefs').hidden));
  };
  $('corePrefs').onchange=e=>{
    const el=e.target as HTMLInputElement;
    if(!el.validity.valid||!el.value)el.value=el.defaultValue;
    paintFootprint();
  };
  $('mboSwitch').onchange=()=>{state.limit=80;paintFootprint()};
  $('moreEvents').onclick=()=>{state.limit+=80;renderList()};
  function refresh(){
    const last=r.trades.at(-1);
    $('coreLast').textContent=r.continuous?fmt(r.lastPrice):(live?coin():(r.dxSymbol||contract.symbol))+'  '+fmt(r.month?r.lastPrice:live?last?.exact??last?.price:last?.price)+(live?' · 無 MBO':'');
    if(state.events!==r.events){
      Object.assign(state,{events:r.events,key:null,selected:null,items:[],targets:[],limit:80,listBook:null});
      $('mboEvents').scrollTop=0;
      if(live||r.dxSymbol)renderList();
    }
    if(live||r.dxSymbol)return;
    const key=[r.pos,...(['iceQty','iceRefills','stopLevels','sweepLevels'] as const).map(k=>$(k).value),
      ...(Object.keys(labels) as MboKind[]).map(k=>$(k+'On' as `${MboKind}On`).checked)].join('/');
    if(key===state.key)return;
    state.key=key;
    const book=r as Replay,a=MboLab.at(book),chain=new Set<string>();
    const groups={
      ice:MboLab.latestIcebergs(a,book.pos,+$('iceQty').value,+$('iceRefills').value,Infinity),
      stop:MboLab.recent(a.stops,book.pos,x=>{
        if(x.levels<+$('stopLevels').value)return false;
        if(x.start===undefined)return true;
        const id=x.side+x.start;
        if(chain.has(id))return false;
        chain.add(id);return true;
      },Infinity),
      sweep:MboLab.recent(a.sweeps,book.pos,x=>x.levels>=+$('sweepLevels').value,Infinity)
    };
    const items:MboItem[]=[];
    for(const [kind,rows] of Object.entries(groups) as [MboKind,MboResult[]][]){
      const input=$(kind+'On' as `${MboKind}On`);
      input.parentNode!.querySelector('b')!.textContent=num(rows.length);
      if(input.checked)for(const x of rows)items.push({x,kind,price:(x.price??(x.side==='B'?x.hi:x.lo))!,size:(x.filled??x.qty)!});
    }
    items.sort((a,b)=>b.x.pos-a.x.pos);
    const changed=items.length!==state.items.length||items.some((item,i)=>item.x!==state.items[i].x);
    if(!changed&&state.listBook===r)return;
    state.listBook=r;state.items=items;
    if(!items.some(i=>i.x===state.selected))state.selected=null;
    renderList();
  }
  function description({kind,x}:MboItem){
    return (kind==='ice'?'被動':'主動')+sideName(x.side)+' · '+(kind==='ice'?fmt(x.price):x.levels+' 檔');
  }
  function renderList(){
    const list=$('mboEvents'),selected=state.items.findIndex(i=>i.x===state.selected);
    const end=Math.max(selected+1,state.limit);
    const scroll=list.scrollTop;
    list.innerHTML=state.items.slice(0,end).map((item,i)=>{
      const {x,kind,size}=item;
      return '<button data-index="'+i+'" data-kind="'+kind+'" aria-pressed="'+(i===selected)+'"><b>'+labels[kind]+
        (kind==='sweep'&&!x.id?' · 推估':'')+'</b><span class="num muted">'+eventClock(x.ms)+'</span><span class="'+tag(x.side)+'">'+description(item)+
        '</span><span class="num">'+qty(size)+' 口</span></button>';
    }).join('')||'<div class="hint">沒有符合目前篩選條件的事件</div>';
    list.scrollTop=scroll;
    $('moreEvents').hidden=state.items.length<=end;
    const box=$('mboEvidence'),item=state.items[selected];
    box.replaceChildren();
    if(!item){
      box.textContent='點選事件定位主圖，回放時間保持不變。冰山與停損群依成交和掛量推估。';
      return;
    }
    const {kind,x,size}=item;
    box.dataset.kind=kind;
    let note:string;
    if(kind==='ice'){
      note=(x.type==='swap'?'換 ID 補量，證據較弱':'同 ID')+' · 最大顯示 '+qty(x.shown!)+' 口 · 補量 '+x.refills+' 次 · 超量成交 '+qty(x.hidden!)+' 口。';
    }else if(kind==='stop'){
      note=(x.aggressors?x.aggressors+' 個主動 ID 在同一事件內推進':x.events+' 個同向事件連鎖，無主動 ID')+'。無法確認停損委託類型。';
    }else{
      note=(x.id?'同一主動 ID':'缺主動 ID，按方向推估')+' · '+x.passive+' 筆被動單 · 配對 '+qty(x.paired!)+' 口。';
    }
    const title=document.createElement('b');
    title.textContent=labels[kind]+' · '+(kind==='ice'?fmt(x.price):fmt(x.lo)+' – '+fmt(x.hi))+' · '+qty(size)+' 口';
    box.append(title,document.createElement('br'),note);
    if(x.clip!=null)box.append(document.createElement('br'),'本次顯示 '+qty(x.before!)+' → '+qty(x.after!)+' 口 · 被動成交 '+qty(x.clip)+' 口');
    if(x.executions){
      const path=document.createElement('div');
      path.className='executionPath num';
      for(const [price,volume] of x.executions){
        const row=document.createElement('div');
        row.textContent=fmt(price)+'  ×  '+qty(volume)+' 口';path.append(row);
      }
      box.append(path);
    }
    if(x.id||x.ids?.length)box.append(document.createElement('br'),'ID '+(x.id||x.ids!.join(' / ')));
    const button=document.createElement('button');
    button.id='eventReplay';button.textContent='回放至 '+eventClock(x.ms);
    button.onclick=()=>{jump(x.ms);locate(x)};
    box.append(button);
  }
  function locate(x:MboResult|undefined){
    if(!x||!state.items.some(i=>i.x===x))return;
    state.selected=x;
    const g=fp.g!,m=Math.floor(x.ms/g.span);
    if(playing)stop();
    fp.mouse=fp.step=fp.centre=layers.hover=null;
    if(g.compact)fp.width=Math.min(125,g.edge);
    const width=fp.width??g.width;
    setFpRight(m+.5+g.edge/(2*width),width);
    renderList();paintFootprint();
    const list=$('mboEvents'),selected=list.querySelector<HTMLElement>('[aria-pressed=true]');
    if(selected){
      const dy=selected.getBoundingClientRect().top-list.getBoundingClientRect().top;
      if(dy<0||dy+selected.offsetHeight>list.clientHeight)list.scrollTop+=dy-list.clientHeight/2;
    }
    if(innerWidth<=920)fpCanvas.scrollIntoView({block:'center'});
  }
  $('mboEvents').onclick=e=>{
    const button=(e.target as Element).closest<HTMLElement>('button[data-index]');
    if(button)locate(state.items[+button.dataset.index!]?.x);
  };
  function paint(c:Ctx,g:PlotView){
    state.targets=[];
    if(!coreMode())return;
    refresh();
    if(live||r.dxSymbol||g.compact)return;
    const byBar=new Map<number,MboItem[]>();
    for(const item of state.items){
      const m=Math.floor(item.x.ms/g.span);
      if(m<g.from||m>g.to)continue;
      if(!byBar.has(m))byBar.set(m,[]);
      byBar.get(m)!.push(item);
    }
    c.save();
    c.font='600 11px Menlo,monospace';c.textAlign='center';c.textBaseline='middle';
    for(const [m,items] of byBar){
      const index=Math.max(0,items.findIndex(i=>i.x===state.selected));
      const item=items[index],{kind,x,size}=item,active=x===state.selected;
      const color=colors[kind],cx=g.x(m+.5);
      const label=({ice:'冰',stop:'停',sweep:'掃'})[kind]+(g.width>=68?' '+qty(size):'')+(items.length>1?' +':'');
      const width=Math.min(g.width-3,c.measureText(label).width+16);
      const level=(p:number)=>g.y(Math.floor(p/g.grid)*g.grid);
      const top=level((x.hi??x.price)!),bottom=level((x.lo??x.price)!);
      const lineX=g.x(m)+Math.max(2,Math.min(6,g.width*.04));
      c.fillStyle=active?color:color+'30';c.strokeStyle=color;c.lineWidth=1;
      c.beginPath();c.roundRect(cx-width/2,4,width,19,4);c.fill();c.stroke();
      c.fillStyle=active?'#0a1526':color;c.fillText(label,cx,14,width-5);
      const action=()=>locate(items[(active?index+1:index)%items.length].x);
      state.targets.push({l:cx-width/2,r:cx+width/2,t:3,b:24,action});
      c.save();c.beginPath();c.rect(0,26,g.edge,g.bottom-26);c.clip();
      c.strokeStyle=color;c.setLineDash([2,4]);c.beginPath();c.moveTo(lineX,26);c.lineTo(lineX,top);c.stroke();c.setLineDash([]);
      const y1=top-g.step*.44,y2=bottom+g.step*.44;
      c.fillStyle=color;c.fillRect(lineX-1.5,y1,3,Math.max(3,y2-y1));
      c.fillRect(lineX,y1,6,2);c.fillRect(lineX,y2-2,6,2);
      c.strokeStyle=active?color:color+'a8';c.lineWidth=active?2:1;
      c.strokeRect(lineX+1,y1,g.width-(lineX-g.x(m))-3,Math.max(2,y2-y1));
      c.restore();
    }
    c.restore();
  }
  const at=(pt:Point)=>state.targets.find(t=>pt.x>=t.l&&pt.x<=t.r&&pt.y>=t.t&&pt.y<=t.b);
  return {paint,at,state};
})();
