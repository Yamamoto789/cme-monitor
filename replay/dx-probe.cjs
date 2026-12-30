const symbols=process.argv.slice(2);
if(!symbols.length)symbols.push('/ES:XCME','/NQ:XCME','/GC:XCEC');
const ws=new WebSocket('wss://demo.dxfeed.com/market-data/dxlink-ws');
const send=(type,channel,rest={})=>ws.send(JSON.stringify({type,channel,...rest}));
const count={},samples=new Set();
ws.onopen=()=>send('SETUP',0,{version:'0.1-js/1.0.0',keepaliveTimeout:60,acceptKeepaliveTimeout:60});
ws.onerror=e=>console.error(e.message,e.error?.cause?.code);
ws.onclose=e=>{console.log('closed',e.code);process.exit()};
ws.onmessage=e=>{
 const m=JSON.parse(e.data);
 if(!['FEED_CONFIG','FEED_DATA'].includes(m.type))console.log(JSON.stringify(m).slice(0,500));

 if(m.type==='AUTH_STATE'&&m.state==='AUTHORIZED')send('CHANNEL_REQUEST',1,{service:'FEED',parameters:{contract:'AUTO'}});
 if(m.type==='CHANNEL_OPENED'){
  send('FEED_SETUP',1,{acceptAggregationPeriod:.1,acceptDataFormat:'FULL'});
  send('FEED_SUBSCRIPTION',1,{add:symbols.flatMap(symbol=>[...['Quote','Trade','Profile','Summary'].map(type=>({type,symbol})),{type:'Candle',symbol:symbol+'{=1m}',fromTime:Date.now()-3600000},{type:'TimeAndSale',symbol,fromTime:Date.now()-960000},{type:'Order',symbol,source:'GLBX'},{type:'Order',symbol,source:'glbx'}])});
 }
 if(m.type==='FEED_DATA')for(const obj of m.data){
  const k=obj.eventSymbol+' '+obj.eventType;
  count[k]=(count[k]||0)+1;
  if(!samples.has(k)){samples.add(k);console.log(k,obj.aggressorSide,obj.scope,obj.type,obj.validTick,obj.dayId,obj.dayOpenPrice!=null,Number.isFinite(obj.dayClosePrice), obj.time?Math.round((Date.now()-obj.time)/1000):null)}
 }
};
setTimeout(()=>{console.log(count);ws.close()},24000);
