// Only preferences and user geometry are persisted. Never restore a connection.

interface SavedDesk {
  controls?:Partial<Record<string,string|boolean>>;sync?:boolean;panes?:boolean[];items?:Mark[];range?:RangeMark|null;anchor?:number|null;wide?:boolean;mode?:string;
}
// loadDesk() sets notes before the chart can be drawn or saved.
const workspace={key:null,pending:null} as {key:string|null;pending:Timer|null;notes:DeskNotes};
const settingIds:readonly ControlId[]=['iceOn','stopOn','sweepOn','iceQty','iceRefills','stopLevels','sweepLevels','vpStyle','vaPct','priceGroup','speedAlert','depthAlert','tradeAlert','span','view','ratio','min','stack','fpFont','fpColors','fpVolume','fpPOC','fpImb','fpOHLC',
  'studySide','bigMin','volumeMin','deltaMin','showBig','showHits','showZones','onlyImb','onlyOpen',
  'euStart','usStart','compareSpan','sigma','markD','markA','markI','markB','look','filter','tapeMode','signal','wall','range','strength','bubble','cols','window',...filters];
const panes:[button:keyof DeskElements,panel:keyof DeskElements][]=[['toggleHist','histCanvas'],['toggleVp','vpCanvas'],['toggleCvd','cvdCanvas'],['toggleCompare','comparePane']];
const defaults=new Map<ControlId,string|boolean>(settingIds.map(id=>[id,$(id).type==='checkbox'?($(id) as HTMLInputElement).checked:$(id).value]));
function snapshotControls():Record<string,string|boolean>{
  return Object.fromEntries(settingIds.map(id=>[id,$(id).type==='checkbox'?($(id) as HTMLInputElement).checked:$(id).value]));
}
function saveDesk(){
  clearTimeout(workspace.pending!);
  if(!workspace.key)return;
  const notes=workspace.notes;
  const payload={controls:snapshotControls(),sync:!$('heatSync').hidden,panes:panes.map(([,id])=>id==='vpCanvas'?terminalUI.savedVp():!$(id).hidden),
    items:notes?.items||[],range:notes?.range??null,anchor:notes?.anchor??null,
    wide:$('layout').classList.contains('wide'),mode};
  try{
    localStorage.setItem(workspace.key,JSON.stringify(payload));$('saveState').textContent='✓ 已存本機';
  }catch{$('saveState').textContent='無法儲存 · 僅本頁'}
}
function queueDeskSave(){
  if(!workspace.key)return;
  clearTimeout(workspace.pending!);workspace.pending=setTimeout(saveDesk,180);
}
function validTime(t:unknown):t is number{return Number.isSafeInteger(t)&&(t as number)>=0&&(t as number)<8640000000000000}
function validPair<T extends {t1?:unknown;t2?:unknown}>(b:Nullable<T>):b is T&{t1:number;t2:number}{return !!b&&validTime(b.t1)&&validTime(b.t2)&&b.t2>b.t1}
function loadDesk(){
  workspace.key='cme-monitor.desk.v1.'+(live?'um.':'')+(r.dxSymbol?'dx.'+r.dxSymbol:r.continuous?'continuous.BTCUSDT':r.month?'recent.BTCUSDT':archived?'archive.'+coin():live?coin():contract===builtIn?contract.symbol:contract.key);
  let data:SavedDesk={}; // Whatever this browser stored earlier. Each field is checked before use.
  try{
    data=JSON.parse(localStorage.getItem(workspace.key)||'{}')||{};
    $('saveState').textContent=data.controls?'✓ 已載入本機設定':'自動儲存';
  }catch{$('saveState').textContent='僅本頁 · 儲存不可用'}
  // A new live session has no historical trades. Keep horizontal levels, but do
  // not silently show a locked profile or VWAP based on an unobserved time span.
  if(live)data={...data,range:null,anchor:null};
  const dynamic=new Set<ControlId>(['span','window','min','filter','wall','bubble','bigMin','volumeMin','deltaMin','compareSpan']);
  $('compareSpan').value='15000';
  $('compareSymbol').value='same';$('compareSymbol').disabled=!live||archived;
  $('compareSymbol').options[0].textContent=live?coin():contract.symbol;
  $('eventMin').step=live?'0.00001':'1';$('eventMin').min=$('eventMin').step;
  for(const id of settingIds){
    const el=$(id),fallback=dynamic.has(id)?el.value:defaults.get(id),value=data.controls?.[id]??fallback;
    if(el.type==='checkbox'){(el as HTMLInputElement).checked=typeof value==='boolean'?value:defaults.get(id) as boolean;continue}
    el.value=value as string;
    if(el.value===''||!el.validity.valid)el.value=fallback as string;
  }
  if(!($('euStart').valueAsNumber>0&&$('euStart').valueAsNumber<$('usStart').valueAsNumber)){
    $('euStart').value='08:00';$('usStart').value='13:00';
  }
  for(const [i,[btn,id]] of panes.entries())paneToggle(btn,$(id),data.panes?.[i]??(btn!=='toggleCompare'));
  $('fpPanel').classList.toggle('noCvd',cvdCanvas.hidden as boolean);
  const items=Array.isArray(data.items)?data.items.filter(b=>b&&Number.isFinite(b.p1)&&
    (b.kind==='line'||b.kind==='box'&&validPair(b)&&Number.isFinite(b.p2)||
      directed(b.kind)&&validTime(b.t1)&&validTime(b.t2)&&Number.isFinite(b.p2))):[];
  workspace.notes={items,range:validPair(data.range)?data.range:null,anchor:validTime(data.anchor)?data.anchor:null,history:[]};
  layers.book=null;desk.key=null;
  if(coreMode())data.mode='footprint';
  const btn=[...$('modes').children as HTMLCollectionOf<HTMLElement>].find(b=>b.dataset.mode===data.mode)??$('modes').firstElementChild as HTMLElement;
  if(mode!==btn.dataset.mode)btn.click();
  fpExpand(!!data.wide&&mode==='footprint');
  setHeatSync(!!data.sync);switchPeer();
}
document.addEventListener('change',e=>{if(settingIds.includes((e.target as Element).id as ControlId))queueDeskSave()});
document.addEventListener('click',e=>{
  if((e.target as Element).closest<HTMLElement>('#modes,#layerSwitch,#wide,#undoMark,#deleteMark,#clearRange,#clearAnchor,#sessionTable,#studyDefaults'))queueDeskSave();
});
fpCanvas.addEventListener('pointerup',queueDeskSave);
fpCanvas.addEventListener('keydown',queueDeskSave);
window.addEventListener('pagehide',()=>{saveDesk();endPeer()});
