// Local audit only. Execute our compiled classic scripts, never code from the gateway.
'use strict';
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const local=name=>readFileSync(join(__dirname,name+'.js'),'utf8');

function auditEngine(root,sampleDesk,clock=Date){
  if(!['NQ','ES'].includes(root))throw Error('Invalid root');
  const source=['mbp-signals','atas-audit','rithmic'].map(local).join('\n');
  return runInNewContext(source+`
  ;({
    accept(d){
      if(!isRitFeed(d,atasRoot)||d.system!=='ATAS X'||d.player)throw Error('Invalid ATAS feed');
      ritUpdate(d);
    },
    reset(){
      ritReconnects++;ritReset(rit.root,'transport');rit.epoch=0;
      globalThis.sessionAuditState=null;
    },
    close(){clearInterval(ritWatch)},
    sample:(${sampleDesk.toString()})
  })`,{auditRoot:root,Date:clock,setInterval,clearInterval,performance},
  {filename:'atas-audit-runtime.js',contextCodeGeneration:{strings:false,wasm:false}});
}

function stream(url,root,engine,Socket=WebSocket){
  // Reuse the worker's binary decoder, full-image, delta and ACK checks.
  const decoder=local('stream-worker');
  let stopped=false,retry,current;
  function connect(){
    let closed=false;
    const self={location:{host:url.host},postMessage(data){
      if(stopped||closed)return;
      if(!data){lost();return}
      try{
        engine.accept(data);
        if(data.stopped){stop();return}
        self.onmessage({data:data.seq});
      }catch{lost()}
    }};
    function lost(){
      if(stopped||closed)return;
      closed=true;current?.close();engine.reset();
      retry=setTimeout(connect,1000);
    }
    class LocalSocket extends Socket{
      constructor(endpoint){
        if(endpoint!=='ws://'+url.host+'/stream/'+root)throw Error('Invalid endpoint');
        super(endpoint,{headers:{origin:url.origin}});
        current=this;
      }
    }
    runInNewContext(decoder,{self,WebSocket:LocalSocket,ArrayBuffer,TextDecoder},
      {filename:'stream-worker.js',contextCodeGeneration:{strings:false,wasm:false}});
    self.onmessage({data:{root,token:url.hash.slice(1)}});
  }
  function stop(){stopped=true;clearTimeout(retry);current?.close()}
  connect();
  return stop;
}

async function start(url,sampleDesk){
  if(url.origin!=='http://127.0.0.1:'+url.port||!url.port||!url.hash||url.username||url.password||
     url.pathname!=='/'||url.search)throw Error('Invalid local gateway');
  const response=await fetch(url.origin+'/',{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!response.ok)throw Error('Gateway unavailable');
  const root=/<html lang="zh-Hant" data-atas="(NQ|ES)">/.exec(await response.text())?.[1];
  const engine=auditEngine(root,sampleDesk);
  let observer;
  if(process.env.CME_SWEEP_STUDY==='1'){
    try{
      if(root!=='NQ')throw Error('NQ required');
      const {study}=require('./sweep-study.cjs');
      const detector=require('./sweep-engine.cjs').create();
      observer=study(require('./sweep-ledger.cjs').open(),detector);
      console.error('NQ 掃單驗證已開啟 · 僅保存本機事件與結果');
    }catch(e){engine.close();throw e}
  }
  const receiver=observer?{
    accept(d){
      const now=Date.now();
      engine.accept(d);
      if(observer)try{observer.accept(d,now)}catch(e){
        console.error('掃單驗證已停止，原比對繼續',e.name,e.code);
        try{observer.close()}catch{}
        observer=null;
      }
    },
    reset(){engine.reset();observer?.reset('transport')}
  }:engine;
  let stop;
  try{stop=stream(url,root,receiver)}catch(e){engine.close();observer?.close();throw e}
  return {
    studying:()=>!!observer,
    sample(seconds){
      const v=engine.sample(seconds);
      // No paint, no frame latency, no heatmap history in this mode.
      delete v.health.frameP99;delete v.health.heatCuts;
      v.health.heap=process.memoryUsage().heapUsed;
      return v;
    },
    close(){stop();engine.close();observer?.close()}
  };
}
module.exports={auditEngine,stream,start};
