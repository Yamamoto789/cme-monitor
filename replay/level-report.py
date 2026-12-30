"""Generate a self-contained local drill-down from level-audit.cjs output."""
import csv
import json
import sys
from pathlib import Path
source = Path(sys.argv[1])
with source.open(encoding='utf-8-sig') as f:
    rows = list(csv.DictReader(f))
page = """<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>BTCUSDT 永續｜價位反應逐筆驗證</title>
<style>
*{box-sizing:border-box}body{color:#dae6f5;background:#0b131f;font:14px/1.55 system-ui,sans-serif;margin:0 auto;max-width:1260px;padding:30px 3%;font-variant-numeric:tabular-nums}
h1{margin:4px 0;font-size:clamp(21px,3vw,29px)}p,small,footer{color:#a9bcd1}small{letter-spacing:.05em}p{margin:8px 0 18px}
.filters,.stats{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.stats{margin:16px 0;display:grid;grid-template-columns:repeat(4,1fr)}
.stats div,details{border:1px solid #253b52;border-radius:8px;background:#101e2e;padding:14px 16px;color:#a6bbd3}strong{display:block;font-size:22px;color:#f2f6fa}
select,button{color:inherit;background:#14283d;border:1px solid #2f506e;border-radius:6px;padding:8px;font:inherit;cursor:pointer}
input{accent-color:#63c7ff}button[aria-pressed=true]{color:#97daff;border-color:#54bbff}.scroll{overflow:auto;max-height:52vh;border:1px solid #263950;border-radius:6px}
table{width:100%;border-collapse:collapse;text-align:right;white-space:nowrap}td,th{padding:10px;border-bottom:1px solid #243349}
th{background:#182b40;color:#a5c5e6;position:sticky;top:0;font-weight:500}td:first-child,th:first-child{text-align:left}
tr:hover{background:#16283e}.pos{color:#62e1b0}.neg{color:#ff8894}.muted{color:#91a3b8}
details{margin-top:14px}summary{cursor:pointer;color:#90d6ff}footer{font-size:12px;margin-top:14px}a{color:#85cdff}
@media(max-width:680px){.stats{grid-template-columns:1fr 1fr}.stats div{padding:10px}strong{font-size:18px}body{padding:16px 12px}.scroll{font-size:12px}}
</style>
<small>BTCUSDT 永續　/　15m　/　2026 年每月 1 日　/　UTC</small>
<h1>關鍵價位的訂單流反應</h1>
<p>從 75 筆原有聯合訊號中，找出觸價且資料完整的事件。按訊號方向計算確認收盤後 45 分鐘的變動，正值表示方向相符。</p>
<div class="filters">
<select id="group" aria-label="篩選條件"><option value="base">可比較的聯合訊號</option><option value="dom">符合 DOM</option><option value="level">符合價位反應</option><option value="both" selected>價位反應＋DOM</option><option value="missing">資料不足</option><option value="away">未觸價</option><option value="all">全部原始事件</option></select>
<select id="side" aria-label="方向"><option value="">雙向</option><option value="1">偏多</option><option value="-1">偏空</option></select>
<select id="result" aria-label="結果"><option value="">全部結果</option><option value="yes">方向相符</option><option value="no">方向不符</option></select>
<label><input type="checkbox" id="separate"> 排除重疊</label>
<button id="sort" aria-pressed="false">按變動幅度排序</button></div>
<div class="stats" aria-live="polite" id="stats"></div>
<div class="scroll"><table><thead><tr><th>確認時間</th><th>方向</th><th>參考價位</th><th>觸價時間</th><th>進攻方成交</th><th>防守方掛量</th><th>價位反應</th><th>DOM</th><th>45 分鐘後</th></tr></thead><tbody id="rows"></tbody></table></div>
<details><summary>如何解讀這些欄位？</summary>
<p>支撐看主動賣出和買方掛量，壓力看主動買入和賣方掛量。只統計第一次觸價那一分鐘、距參考價上下 0.05% 的成交和掛單。任一佔比達 55%，且該根 K 線收回價位內側至少 1 bp，才符合價位反應。DOM 另看下一根確認 K 線收盤前的 60 秒。</p>
<p>同一根 K 線若觸及多個價位，先看昨日，再看前 8 小時、前 2 小時。觸價時間顯示該分鐘的起點。資料不足和未觸價組也列出原訊號的後續變動，但不納入共同對照組。排除重疊會先在同方向篩選範圍的共同樣本內保留最早的事件，再跳過接下來 45 分鐘內的事件。</p></details>
<footer>資料來自 Binance USDⓈ-M 及 <a href="https://docs.tardis.dev/historical-data-details/binance-futures">Tardis</a>。本機離線報告，未扣交易成本。1 bp = 0.01%。變動按訊號方向換算，未計入槓桿。</footer>
<script>
const data=DATA_ROWS;
const el=id=>document.getElementById(id),fmt=x=>x==null?'—':(x>0?'+':'')+x.toFixed(2)+' bp',pct=v=>v?(+v*100).toFixed(1)+'%':'—';
const labels={pass:'符合',reject:'未符合',away:'未觸價',missing:'資料不足'};
function draw(){
 const group=el('group').value,side=el('side').value,result=el('result').value;
 const compare=!['all','missing','away'].includes(group);
 el('separate').disabled=!compare;
 let until=0;
 const a=data.filter(t=>{
   if(side&&side!==t.dir)return false;
   if(!compare)return group==='all'||t.status===group;
   if(!['pass','reject'].includes(t.status)||!['pass','reject'].includes(t.dom))return false;
   const ms=Date.parse(t.decision_utc);
   if(el('separate').checked&&ms<until)return false;
   until=ms+2700000;
   return (group==='base'||group==='dom'||t.status==='pass')&&(group==='base'||group==='level'||t.dom==='pass');
 }).filter(t=>!result||(+t.move_45m_bp>0)===(result==='yes'));
 if(el('sort').ariaPressed==='true')a.sort((x,y)=>Math.abs(+y.move_45m_bp)-Math.abs(+x.move_45m_bp));
 const v=a.map(t=>+t.move_45m_bp).sort((x,y)=>x-y),n=v.length,h=v.filter(x=>x>0).length;
 el('stats').replaceChildren(...[['方向相符',h+' / '+n],['同向率',n?(100*h/n).toFixed(1)+'%':'—'],['均值',n?fmt(v.reduce((x,y)=>x+y)/n):'—'],['中位數',n?fmt((v[Math.floor(n/2)]+v[Math.floor((n-1)/2)])/2):'—']].map(([label,value])=>{
   const box=document.createElement('div'),s=document.createElement('strong');box.textContent=label;s.textContent=value;box.append(s);return box
 }));
 el('rows').replaceChildren(...a.map(t=>{
   const tr=document.createElement('tr'),bp=+t.move_45m_bp;
   for(const s of [t.decision_utc.slice(5,16).replace('T',' '),t.dir==='1'?'偏多':'偏空',t.price?t.level+' '+(+t.price).toLocaleString('en-US'):'—',t.touch_minute_utc.slice(11,16)||'—',pct(t.attack_share),pct(t.defense_share),t.missing_reason||labels[t.status],labels[t.dom],fmt(bp)]){
     tr.insertCell().textContent=s;
   }
   tr.lastChild.className=bp>0?'pos':'neg';
   if(t.status==='pass')tr.children[6].className='pos';
   if(!t.volume_btc)tr.className='muted';
   return tr;
 }));
}
document.querySelector('.filters').onchange=draw;
el('sort').onclick=()=>{el('sort').ariaPressed=el('sort').ariaPressed==='true'?'false':'true';draw()};
draw();
</script></html>"""
source.with_suffix('.html').write_text(page.replace('DATA_ROWS', json.dumps(rows,ensure_ascii=False).replace('<',r'\u003c')))
