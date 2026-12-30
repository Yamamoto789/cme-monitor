"""Render a private, self-contained report from the audited CSV and UTC minute candles."""
import json,csv,sys,datetime as dt
from pathlib import Path
folder,source=map(Path,sys.argv[1:])
with source.open(encoding='utf-8-sig') as f:
    records=list(csv.DictReader(f))
def stamp(s):
    return int(dt.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()*1000)
minutes={}
for file in folder.glob('*-minutes.json'):
    for r in json.loads(file.read_text()):
        minutes[r[0]]=list(map(float,r[1:5]))
for r in records:
    start=stamp(r['decision_utc'])-900000
    p=float(r['price'])
    if r['status']=='unclear':
        side=int(r['side'])
        x=lambda v: side*(v/p-1)*10000
        m=range(start,start+900000,60000)
        crossed=next((i for i in m if x(minutes[i][2 if side==1 else 1])<=-1+1e-8),None)
        inside=next((i for i in m if crossed and i>crossed and x(minutes[i][3])>=1-1e-8),None)
        # indices for stored OHLC are open, high, low, close
        if crossed and inside and inside>crossed+180000:
            r['explain']=f'越界後過了 {(inside-crossed)//60000} 分鐘才收回，超過假突破的 3 分鐘期限。'
        elif not crossed and int(r['refill'])<2:
            r['explain']='沒有越界，且同價掛量回補不足兩次。'
        elif not crossed and float(r['pressure'])<.55:
            r['explain']='沒有越界，且進攻方成交未達 55%。'
        elif crossed and x(minutes[start+840000][3])<=-1+1e-8 and float(r['pressure'])<.55:
            r['explain']='收在界外，但首次穿越時的進攻方成交未達 55%。'
        elif crossed and not inside:
            r['explain']='越界後沒有收回，突破回測的條件也未全部達成。'
    r['curve']=[[round(10000*(v/p-1),3) for v in minutes[ms]] for ms in range(start,start+900000,60000)]
page="""<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BTCUSDT｜訂單流型態回顧</title>
<style>
*{box-sizing:border-box}body{background:#0b121e;color:#dce7f9;font:14px/1.6 system-ui,sans-serif;margin:0 auto;max-width:1240px;padding:24px 3%;font-variant-numeric:tabular-nums}
h1{margin:2px 0 8px;font-size:25px}h2{font-size:17px;margin:0}p,footer{color:#a3b8cd;margin:8px 0}small{color:#82bde7;letter-spacing:.06em}
nav,.controls,.metrics{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}
button,select{border:1px solid #365271;border-radius:6px;color:inherit;background:#15263b;padding:8px 12px;cursor:pointer;font:inherit}button[aria-pressed=true]{border-color:#fbc778;color:#fbd697;background:#302822}
.metrics{display:grid;grid-template-columns:repeat(4,1fr)}.metrics div,article,.scroll{border:1px solid #24384f;border-radius:8px;background:#101d2e}
.metrics div{padding:10px 16px;color:#a5bbd2}strong{display:block;font-size:22px;color:#eef5ff}
main{display:grid;grid-template-columns:1.05fr 1fr;gap:12px}article{padding:16px;min-width:0}svg{display:block;width:100%;margin:12px 0}
.scroll{overflow:auto;max-height:485px}table{width:100%;border-collapse:collapse;white-space:nowrap;text-align:right}
td,th{padding:9px 8px;border-bottom:1px solid #28384c}th{background:#1d2f44;position:sticky;top:0;color:#aec7e2}
tbody tr{cursor:pointer}tbody tr:hover,tr.active{background:#253c55}td:first-child,th:first-child{text-align:left}.up{color:#57dcab}.down{color:#ff9297}.gold{color:#ffca75}
footer{font-size:12px;margin-top:16px}a{color:#8eceff}
@media(max-width:900px){main{display:flex;flex-direction:column}.metrics{grid-template-columns:repeat(2,1fr)}.scroll{max-height:320px}body{padding:14px}button,select{padding:6px 8px;font-size:13px}article{padding:11px}}
</style>
<small>BTCUSDT 永續　／　15m　／　2026 年每月首日 UTC</small>
<h1>關鍵價位的訂單流反應</h1>
<p>選取一筆事件，查看當時的 15 根分鐘 K 線。金色虛線是關鍵價位，藍色標示檢查掛單和成交的分鐘。</p>
<nav id="tabs"></nav>
<div class="controls"><select id="dir" aria-label="方向"><option value="">雙向</option><option value="1">偏多</option><option value="-1">偏空</option></select>
<select id="outcome" aria-label="結果"><option value="">全部結果</option><option value="win">方向相符</option><option value="loss">方向不符</option></select>
<label><input type="checkbox" id="distinct"> 排除重疊</label>
<label><input type="checkbox" id="joint"> 只看下一根聯合確認</label></div>
<div id="metrics" class="metrics"></div>
<main><article id="detail"></article><div class="scroll"><table><thead><tr><th>確認時間</th><th>型態</th><th>方向</th><th>參考價</th><th>45m 後</th></tr></thead><tbody id="rows"></tbody></table></div></main>
<footer>資料來自 Binance USDⓈ-M K 線與 <a href="https://docs.tardis.dev/historical-data-details/binance-futures">Tardis 逐筆成交和逐價快照</a>。未扣交易成本。1 bp = 0.01%。<br>
同一根可同時測試高低兩側。觸價和反應時間是該分鐘起點。確認時間為 15m 收盤，勾選聯合確認時延後一根，並以新的收盤價重計結果。按訊號方向計算變動，平盤不算同向。跨日未滿 45 分鐘不計。排除重疊時，先按型態和方向篩選，再保留第一筆可評估事件，跳過其後 45 分鐘內的事件。<br>
進攻方在低點為主動賣，在高點為主動買。掛量回補限同價位連續三秒先減後增，不代表同一張委託。未確認及資料不足不計績效。報告只在本機運行。</footer>
<script>
const data=DATA_ROWS,$=id=>document.getElementById(id),labels={signals:'全部型態',absorption:'疑似吸收',breakout:'突破回測',false_break:'假突破',unclear:'未確認',missing:'資料不足'};
const hm=v=>v?v.slice(11,16):'—',fmt=v=>v===null?'—':(v>0?'+':'')+v.toFixed(2),stamp=v=>v.slice(5,16).replace('T',' ');
let kind='signals';
for(const [key,label] of Object.entries(labels)){
 const b=document.createElement('button');b.dataset.key=key;b.textContent=label;b.onclick=()=>{kind=key;draw()};$('tabs').append(b);
}
function show(t,row){
 document.querySelector('.active')?.classList.remove('active');
 if(!t){$('detail').textContent='沒有符合條件的事件。';return}
 row.className='active';
 const c=t.curve,lim=Math.max(5,...c.flat().map(Math.abs)),y=v=>114-98*v/lim;
 const focus=(Date.parse(t.focus_utc)-Date.parse(t.decision_utc))/60000+15;
 let plot='<rect x="'+(16+focus*30)+'" width="30" height="224" fill="#1b405e"/>';
 for(const v of [-lim,0,lim]){
  const color=v===0?'#ffcb70':'#7891af';
  plot+='<path d="M14 '+y(v)+'H468" stroke="'+color+'" stroke-dasharray="4 4"/><text fill="'+color+'" x="474" y="'+(y(v)+4)+'">'+fmt(v)+'</text>';
 }
 c.forEach(([o,h,l,cl],i)=>{
   const x=31+i*30,color=cl>o?'#4ed5a9':'#ff808a';
   plot+='<path d="M'+x+' '+y(h)+'V'+y(l)+'" stroke="'+color+'"/><rect x="'+(x-8)+'" width="16" y="'+Math.min(y(o),y(cl))+'" height="'+Math.max(1,Math.abs(y(o)-y(cl)))+'" fill="'+color+'"/>';
   if(i%5===0)plot+='<text fill="#9cb6cc" x="'+(x-15)+'" y="241">'+hm(new Date(Date.parse(t.decision_utc)+(i-15)*60000).toISOString())+'</text>';
 });
 const s=t.side==='1'?'賣':'買';
 const desc=t.status==='missing'?t.reason:t.status==='absorption'?'未穿越 1 bp，防守方多次在同價補回掛量，收盤守住。':t.status==='breakout'?'價格穿越，之後回測仍收在外側，直到 15m 收盤也未收回。':t.status==='false_break'?'穿越後三分鐘內收回，反向成交佔比達 55%，15m 收盤仍在內側。':'有觸價，但未滿足完整型態條件。';
 const lines=[t.explain||desc,'首次觸價 '+hm(t.touch_utc)+'　檢查成交 '+hm(t.focus_utc)+'　反應 '+hm(t.confirm_minute_utc)];
 if(t.pressure){
  lines.push('區內成交 '+(+t.volume_btc).toFixed(3)+' BTC · 主動'+s+' '+(+t.pressure*100).toFixed(1)+'%');
  lines.push('掛量減少 '+t.drain+' 秒 · 同價有成交 '+t.matched_seconds+' 秒 · 回補 '+t.refill+' 秒');
  if(t.status==='absorption')lines.push('進攻方成交為近兩小時同向每分鐘均量的 '+(+t.attack_multiple).toFixed(2)+' 倍。前、後半量各推進 '+(+t.first_advance_bp).toFixed(2)+' / '+(+t.second_advance_bp).toFixed(2)+' bp。');
 }
 $('detail').replaceChildren();
 const title=document.createElement('h2');title.textContent=stamp(t.decision_utc)+' · '+labels[t.status];$('detail').append(title);
 const ref=document.createElement('div');ref.className='gold';ref.textContent=t.level+'　'+t.price+' USDT · 相對價差 bp';$('detail').append(ref);
 const chart=document.createElement('div');chart.innerHTML='<svg viewBox="0 0 536 252" font-size="12">'+plot+'</svg>';$('detail').append(chart);
 for(const l of lines){const p=document.createElement('p');p.textContent=l;$('detail').append(p)}
}
function draw(){
 for(const b of $('tabs').children)b.setAttribute('aria-pressed',b.dataset.key===kind);
 const skip=['missing','unclear'].includes(kind);
 for(const id of ['dir','joint','distinct','outcome'])$(id).disabled=skip;
 const joint=!skip&&$('joint').checked;
 let until=0;
 const a=data.filter(t=>kind==='signals'?t.dir:t.status===kind).map(t=>({...t,when:joint?t.joint_utc:t.decision_utc,move:joint?t.joint_move_45m_bp:t.move_45m_bp})).filter(t=>{
   if(skip)return true;
   if(!t.when||$('dir').value&&t.dir!==$('dir').value)return false;
   if($('distinct').checked){const ms=Date.parse(t.when);if(ms<until||!t.move)return false;until=ms+2700000}
   return !$('outcome').value||t.move&&(+t.move>0)===($('outcome').value==='win');
 });
 const v=a.filter(t=>t.move).map(t=>+t.move).sort((x,y)=>x-y),n=v.length,h=v.filter(x=>x>0).length;
 $('metrics').replaceChildren(...[['事件數',a.length],['同向／可評估',n?h+' / '+n+' · '+(100*h/n).toFixed(1)+'%':'—'],['均值 bp',n?fmt(v.reduce((x,y)=>x+y)/n):'—'],['中位數 bp',n?fmt((v[Math.floor(n/2)]+v[Math.floor((n-1)/2)])/2):'—']].map(([l,v])=>{const d=document.createElement('div'),b=document.createElement('strong');d.textContent=l;b.textContent=v;d.append(b);return d}));
 $('rows').replaceChildren(...a.map(t=>{
   const tr=document.createElement('tr');tr.tabIndex=0;
   for(const s of [stamp(t.when),labels[t.status],t.dir==='1'?'偏多':t.dir? '偏空':'—',t.price,t.move?fmt(+t.move)+' bp':'—'])tr.insertCell().textContent=s;
   tr.lastChild.className=!t.move?'':+t.move>0?'up':'down';
   tr.onclick=()=>show(t,tr);tr.onkeydown=e=>{if(e.key==='Enter')tr.click()};return tr;
 }));
 $('rows').closest('.scroll').scrollTop=0;show(a[0],$('rows').firstChild);
}
document.querySelector('.controls').onchange=draw;draw();
</script></html>"""
source.with_suffix('.html').write_text(page.replace('DATA_ROWS',json.dumps(records,ensure_ascii=False).replace('<',r'\u003c')))
