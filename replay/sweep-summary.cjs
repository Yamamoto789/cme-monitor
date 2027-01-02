'use strict';
// A read-only worker keeps the historical scan off the market-data callback.
const {Worker,parentPort,isMainThread}=require('node:worker_threads');
if(!isMainThread){
  const {report}=require('./sweep-ledger.cjs');
  parentPort.on('message',()=>{
    try{parentPort.postMessage(report())}
    catch{parentPort.postMessage({error:true})}
  });
}
function publisher(url){
  const worker=new Worker(__filename);
  let next=0,payload='',failures=0,busy=false;
  worker.on('message',v=>{payload=JSON.stringify(v);busy=false});
  worker.on('error',()=>{payload='{"error":true}';busy=true});
  return {
    async update(active){
      if(!active)payload='{"error":true}';
      if(!busy&&Date.now()>=next){worker.postMessage(1);busy=true;next=Date.now()+30000}
      const body=payload;
      try{
        const response=await fetch(url.origin+'/sweep-study',{method:'POST',redirect:'error',
          headers:{Origin:url.origin,Authorization:'Bearer '+url.hash.slice(1)},body,signal:AbortSignal.timeout(1500)});
        if(!response.ok)throw Error();
        failures=0;if(payload===body)payload='';
        return true;
      }catch{return ++failures<3}
    },
    close:()=>worker.terminate()
  };
}
module.exports={publisher};
