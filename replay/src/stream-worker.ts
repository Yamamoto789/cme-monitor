// Dedicated worker for the local page only. The token is never a URL parameter.
(()=>{
  type FeedFrame={seq:number;epoch:number;symbol:string;full:boolean;removed?:number[];rows?:RitRow[];ticks?:RitTick[]};
  let socket:WebSocket|undefined,seq=0,epoch=0,symbol='',waiting=false;
  const book=new Map<number,RitRow>();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const end=()=>{socket?.close();self.postMessage(null)};
  self.onmessage=(event:MessageEvent)=>{
    if(socket){
      if(!waiting||event.data!==seq||socket.readyState!==WebSocket.OPEN){end();return}
      waiting=false;socket.send(String(seq));return;
    }
    const {root,token}=event.data;
    if(!['NQ','ES'].includes(root)||!token){end();return}
    const ws=socket=new WebSocket('ws://'+self.location.host+'/stream/'+root);
    ws.binaryType='arraybuffer';
    ws.onopen=()=>ws.send(token);
    ws.onclose=ws.onerror=end;
    ws.onmessage=({data})=>{
      try{
        if(waiting||!(data instanceof ArrayBuffer))throw Error();
        const bytes=new DataView(data),n=bytes.getUint32(0,true),start=n+4;
        if(start>data.byteLength||(data.byteLength-start)%33||data.byteLength-start>60000*33)throw Error();
        const msg:FeedFrame=JSON.parse(decoder.decode(new Uint8Array(data,4,n)));
        if(msg.seq!==seq+1||(!msg.full&&(msg.epoch!==epoch||seq===0||msg.symbol!==symbol)))throw Error();
        seq=msg.seq;epoch=msg.epoch;symbol=msg.symbol;
        if(msg.full)book.clear();
        if(msg.rows){
          if(!Array.isArray(msg.removed)||!Array.isArray(msg.rows))throw Error();
          for(const p of msg.removed)if(!book.delete(p))throw Error();
          for(const row of msg.rows)book.set(row[0],row);
          msg.rows=Array.from(book.values()).sort((a,b)=>b[0]-a[0]);
          msg.ticks=[];
          const value=(i:number)=>Number(bytes.getBigUint64(i,true));
          for(let pos=start;pos<data.byteLength;pos+=33){
            msg.ticks.push([value(pos),value(pos+8),value(pos+16),value(pos+24),String.fromCharCode(bytes.getUint8(pos+32)) as TradeSide]);
          }
        }else if(start!==data.byteLength)throw Error();
        waiting=true;self.postMessage(msg);
      }catch{end()}
    };
  };
})();
