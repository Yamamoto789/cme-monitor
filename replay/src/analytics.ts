// Inlined after flow.js in the browser, so profile() is already global there.
// trades must be sorted by ms and end at the current replay time.
function rangeProfile(trades:(Trade|Tick)[],span:number,first:number,last:number,grid=1,area=.7) {
  const base=typeof module!=='undefined'?require('./flow.js').profile:profile;
  function lowerBound(m:number) {
    let l=0,h=trades.length;
    while(l<h){
      const mid=(l+h)>>1;
      if(Math.floor(trades[mid].ms/span)<m) l=mid+1; else h=mid;
    }
    return l;
  }
  const from=lowerBound(Math.min(first,last)),to=lowerBound(Math.max(first,last)+1);
  return base(trades.slice(from,to),-Infinity,60000,grid,area);
}
// Quantities stay in feed units (contracts, or satoshi for BTC).
function cvdSeries(trades:(Trade|Tick)[],span:number,bars=new Map(),cvd=0) {
  for(const {ms,qty,side} of trades){
    const m=Math.floor(ms/span);
    let b=bars.get(m);
    if(!b)bars.set(m,b={m,open:cvd,high:cvd,low:cvd,close:cvd});
    cvd+=side==='B'?qty:side==='A'?-qty:0;
    b.close=cvd;b.high=Math.max(b.high,cvd);b.low=Math.min(b.low,cvd);
  }
  return bars;
}
if(typeof module!=='undefined') module.exports={rangeProfile,cvdSeries};
