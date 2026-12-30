// A wall and its activity are still calculated from the separate, full-sided live ring.
// These downsampled frames are only for display. Keep actual observations, never
// averages or synthetic prices. A break follows a sample as it ages through tiers.
function currentFeed(ms:number,now=Date.now()){
  const age=now-ms;
  return age>=-1000&&age<3000;
}
function sampleLife(f:HeatSample){
  return Math.min((f.interval??1000)+250,(f.until??Infinity)-f.ms);
}
class DepthWindow {
  private tiers=[100,1000,5000,30000].map(interval=>({interval,rows:[] as HeatSample[]}));
  private ages=[60000,900000,3600000,14400000];
  private cached?:HeatSample[];
  private previous?:HeatSample;
  private session?:number;
  clear(){
    for(const t of this.tiers)t.rows.length=0;
    this.cached=this.previous=this.session=undefined;
  }
  add(f:DepthSample){
    const {ms,lo,mid,levels,bestBid,bestAsk}=f,prev=this.previous;
    if(prev&&ms<=prev.ms)return;
    if(prev&&(this.session!==f.session||ms-prev.ms>500))prev.until=prev.ms+100;
    this.session=f.session;
    const row:HeatSample={ms,lo,mid,levels,bestBid,bestAsk};
    this.previous=row;this.cached=undefined;
    this.push(0,row);
    for(let i=0;i<this.tiers.length;i++){
      const {rows}=this.tiers[i],cut=ms-this.ages[i];
      let n=0;
      while(n<rows.length&&rows[n].ms<cut){
        if(i+1<this.tiers.length)this.push(i+1,rows[n]);
        n++;
      }
      if(n)rows.splice(0,n);
    }
  }
  private push(i:number,row:HeatSample){
    const {interval,rows}=this.tiers[i],prev=rows.at(-1);
    row.interval=interval;
    if(prev&&Math.floor(prev.ms/interval)===Math.floor(row.ms/interval))rows.pop();
    rows.push(row);
  }
  frames(){
    return this.cached??=this.tiers.slice().reverse().flatMap(t=>t.rows);
  }
}
