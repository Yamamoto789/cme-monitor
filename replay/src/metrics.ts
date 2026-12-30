// Price units match the footprint scale. BTC uses the exact execution price.
function anchoredSeries(trades:(Trade|Tick)[],span:number,start:number){
  const result=new Map();
  let volume=0,mean=0,m2=0;
  for(const t of trades){
    if(t.ms<start)continue;
    const price=t.exact??t.price,change=price-mean;
    volume+=t.qty;
    mean+=change*t.qty/volume;
    m2+=t.qty*change*(price-mean);
    const m=Math.floor(t.ms/span);
    result.set(m,{m,mean,volume,sigma:Math.sqrt(Math.max(0,m2/volume))});
  }
  return result;
}
// UTC partitions are user-defined analysis windows, not exchange calendars.
function sessionProfiles(trades:(Trade|Tick)[],time:number,starts:number[]){
  const range=typeof module==='undefined'?rangeProfile:require('./analytics.js').rangeProfile;
  const day=Math.floor(time/86400000)*86400000;
  return starts.map((start,i)=>{
    const end=starts[i+1]??1440;
    const t1=day+start*60000,t2=day+end*60000;
    return {t1,t2,dist:range(trades,1,t1,t2-1)};
  });
}
if(typeof module!=='undefined')module.exports={anchoredSeries,sessionProfiles};
