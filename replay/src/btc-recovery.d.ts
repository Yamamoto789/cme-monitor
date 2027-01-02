declare function createBtcRecovery(render:(last:null|{
  now:number;start:number;dir:number;prediction:number;reason:string;qty:number;
  refill:number|null;speed:number|null;efficiency:number|null
},rows:{seconds:number;wins:number;follow:number;n:number;skip:number;excluded:number;pending:unknown[]}[],active:boolean)=>void):{
  trade(now:number,ts:number,p:number,q:number,dir:number):void;
  depth(now:number,ts:number,bids:LivePair[],asks:LivePair[]):void;
  gap():void;reset():void;expire(now:number):void;
};
