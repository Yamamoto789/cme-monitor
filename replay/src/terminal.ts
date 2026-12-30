// The continuous desk borrows the real controls. Restore their original slots
// when changing feeds so the offline workspace keeps its own layout and bindings.
const terminalUI=(()=>{
  type MenuName='review'|'feed'|'audit'|'draw';
  const slots:{el:HTMLElement;slot:Comment}[]=[],body=document.body;
  const menus:`${MenuName}Menu`[]=['reviewMenu','feedMenu','auditMenu','drawMenu'];
  const buttonFor=(id:`${MenuName}Menu`)=>$(id.replace('Menu','Button') as `${MenuName}Button`);
  const menuObserver=new ResizeObserver(reposition);
  const side=$('sideButton');
  const narrow=matchMedia('(max-width: 1000px)');
  let folded=false,desktopVp:boolean|null=null;
  // Workspace saves can run while the compact layout temporarily hides VRVP.
  const savedVp=()=>desktopVp??!vpCanvas.hidden;
  function restoreProfile(){
    if(desktopVp===null)return;
    paneToggle('toggleVp',vpCanvas,desktopVp);
    desktopVp=null;
  }
  function layout(){
    if(!slots.length)return;
    if(narrow.matches){
      desktopVp=savedVp();
      paneToggle('toggleVp',vpCanvas,false);
    }else restoreProfile();
    setSide(narrow.matches||(folded&&!body.classList.contains('domOpen')));
  }
  narrow.addEventListener('change',layout);
  function showBook(book:boolean,flow=false){
    $('scanPanel').classList.toggle('flowView',flow);
    $('mbpInspector').hidden=!flow;
    $('flowTab').setAttribute('aria-pressed',String(flow));
    $('scanPanel').classList.toggle('bookView',book);
    $('mobileBook').setAttribute('aria-pressed',String(book));
    $('mobileLevels').setAttribute('aria-pressed',String(!book&&!flow));
    $('scanPanel').scrollTop=0;
  }
  function selectTab(book:boolean){
    if(body.classList.contains('domOpen'))$('domBack').click();
    showBook(book);
  }
  function signals(){
    if(body.classList.contains('domOpen'))$('domBack').click();
    setSide(false);showBook(false,true);
  }
  $('flowTab').onclick=signals;
  $('mobileLevels').onclick=()=>selectTab(false);
  $('mobileBook').onclick=()=>selectTab(true);
  $('domBack').addEventListener('click',()=>showBook(false));
  $('domLaunch').addEventListener('click',()=>showBook(true));
  function dismiss(){
    setSide(true);
    side.focus({preventScroll:true});
  }
  $('mobileDismiss').onclick=dismiss;
  window.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.defaultPrevented&&narrow.matches&&$('scanPanel').getClientRects().length&&
       !document.querySelector(':popover-open,dialog[open]'))dismiss();
  });
  try{folded=localStorage.getItem('cme-monitor.side')==='closed'}catch{}
  function move(id:keyof DeskElements,into:keyof DeskElements,before?:keyof DeskElements){
    const el=$(id),slot=document.createComment(id);
    el.before(slot);slots.push({el,slot});$(into).insertBefore(el,before?$(before):null);
  }
  function setSide(hide:boolean,save=false){
    body.classList.toggle('sideClosed',hide);
    side.setAttribute('aria-expanded',String(!hide));
    side.title=narrow.matches?(hide?'展開價位與盤口':'收合面板'):(hide?'展開右側面板':'收合右側面板');
    side.setAttribute('aria-label',side.title);
    if(save&&!narrow.matches){
      folded=hide;
      try{localStorage.setItem('cme-monitor.side',hide?'closed':'open')}catch{}
    }
  }
  side.onclick=()=>setSide(!body.classList.contains('sideClosed'),true);
  function position(menu:HTMLElement,trigger:HTMLElement){
    const r=trigger.getBoundingClientRect(),gap=7;
    const left=Math.max(gap,Math.min(innerWidth-menu.offsetWidth-gap,r.right-menu.offsetWidth));
    const top=r.bottom+gap+menu.offsetHeight<=innerHeight?r.bottom+gap:Math.max(gap,r.top-menu.offsetHeight-gap);
    menu.style.left=left+'px';menu.style.top=top+'px';
  }
  function reposition(){
    for(const id of menus){
      const menu=$(id);
      if(menu.matches(':popover-open'))position(menu,buttonFor(id));
    }
  }
  for(const id of menus){
    const menu=$(id),trigger=buttonFor(id);
    trigger.setAttribute('aria-controls',id);
    menu.addEventListener('toggle',()=>{
      const open=menu.matches(':popover-open');
      trigger.setAttribute('aria-expanded',String(open));
      if(open)position(menu,trigger);
    });
    menuObserver.observe(menu);
  }
  window.addEventListener('resize',reposition);
  window.addEventListener('scroll',reposition,{passive:true});
  for(const id of ['signalAudit','jointOpen','helpBtn','onlineToggle','openContract','liveEdge'] as const){
    $(id).addEventListener('click',()=>{
      const menu=$(id).closest<HTMLElement>('[popover]');
      if(menu?.matches(':popover-open'))menu.hidePopover();
    },true);
  }
  function open(){
    $('terminalBar').hidden=false;
    for(const id of ['source','mode','coreLast'] as const)move(id,'instrument');
    move('mapToggle','coreBar','coreSettings');
    move('derivBar','terminalBar','terminalActions');
    move('offline','reviewMenu');
    move('liveEdge','reviewMenu');
    move('monthNav','feedMenu','dataActions');
    for(const id of ['onlineToggle','openContract','helpBtn'] as const)move(id,'dataActions');
    $('levelHistory').open=false;
    $('source').querySelector<HTMLOptionElement>('[value=continuous]')!.label='BTCUSDT 永續';
    $('source').title='Binance BTCUSDT 永續 · 近 30 日與即時行情';
    showBook(body.classList.contains('domOpen'),!narrow.matches&&!body.classList.contains('domOpen'));
    layout();
  }
  function close(){
    if(!slots.length)return;
    for(const id of menus)if($(id).matches(':popover-open'))$(id).hidePopover();
    for(const {el,slot} of slots.reverse())slot.replaceWith(el);
    restoreProfile();
    slots.length=0;
    $('source').querySelector('[value=continuous]')!.removeAttribute('label');
    $('source').removeAttribute('title');
    delete $('mode').dataset.feed;$('mode').removeAttribute('title');
    $('terminalBar').hidden=true;body.classList.remove('sideClosed','candleView');
  }
  function status(book:MonthBook){
    if(!slots.length)return;
    const mode=$('mode'),warn=book.failure||book.paused||/待核對|缺值|重連/.test($('liveState').textContent);
    const d=futuresDesk.data,now=Date.now();
    const trades=book.connected&&book.lastId!=null&&currentFeed(book.end,now);
    const depth=d?.depth&&d.frames.at(-1)?.session===d.session&&currentFeed(d.frames.at(-1)!.ms,now);
    const message=!book.follow?'回放 · 非 RT':book.stopped?'已停止 · 非 RT':
      trades&&depth?'RT · 成交＋深度':trades?'成交 RT · 深度待接':depth?'深度 RT · 成交待接':'暫時未接入數據';
    const text='Binance · '+message;
    if(mode.textContent!==text)mode.textContent=text;
    mode.dataset.feed=!book.follow?'replay':book.stopped?'stopped':trades&&depth&&!warn?'live':'waiting';
    mode.title=$('liveState').textContent;
    const trigger=$('feedButton');
    trigger.classList.toggle('warning',!!warn);
    trigger.classList.toggle('pending',!$('monthMore').hidden);
    trigger.title=[$('liveState').textContent,$('monthState').textContent].filter(Boolean).join(' · ');
  }
  return {open,close,status,setSide,savedVp,signals,levels:()=>showBook(false)};
})();
