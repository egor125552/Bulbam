// A delayed in-memory ring. Audio never exits except through the filtered track.
class BulbamProfanity extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.delay = Math.round(sampleRate * (options.processorOptions.delayMs / 1000));
    this.maxDelay=this.delay+Math.ceil(sampleRate*4);
    this.size=this.maxDelay+Math.ceil(sampleRate);
    this.ring = Array.from({length:2},()=>new Float32Array(this.size));
    this.mask = new Uint8Array(this.size);
    this.played = new Uint8Array(this.size);
    this.captured = new Uint8Array(this.size);
    this.frame=0;this.playCursor=0;this.enabled=false; this.failed=false; this.phase=0;
    this.spans=[]; this.provisional=new Map(); this.reviewedThrough=0; this.warnedUnreviewed=false; this.drain=null; this.chunk=new Float32Array(4096); this.pos=0;
    this.port.onmessage=({data:m})=>{
      if(m.type==="capture") this.enabled=Boolean(m.enabled);
      if(m.type==="drain"){this.enabled=false;this.drain={id:m.id,target:this.frame};}
      if(m.type==="clear"){ for(const a of this.ring)a.fill(0);this.mask.fill(0);this.played.fill(0);this.captured.fill(0);this.playCursor=Math.max(this.playCursor,this.frame-this.delay);this.spans=[]; this.provisional.clear(); this.drain=null; this.chunk.fill(0); }
      if(m.type==="fail"){this.failed=true; this.enabled=false;for(const a of this.ring)a.fill(0);}
      if(m.type==="coverage"&&Number.isFinite(m.throughFrame))this.reviewedThrough=Math.max(this.reviewedThrough,Math.floor(m.throughFrame));
      if(m.type==="provisional"&&Number.isFinite(m.fromFrame)&&Number.isFinite(m.toFrame)&&m.toFrame>m.fromFrame){
        this.provisional.set(m.id,[Math.max(0,Math.floor(m.fromFrame)),Math.ceil(m.toFrame)]);
      }
      if(m.type==="refine")this.provisional.delete(m.id);
      if(m.type==="span"){
        const a=Math.max(0,Math.floor(m.fromFrame)),b=Math.ceil(m.toFrame);
        if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a)return;
        const first=this.playCursor,end=Math.min(this.frame,b);
        for(let i=Math.max(first,a);i<end;i++)this.mask[i%this.size]=1;
        if(b>this.frame)this.spans.push([a,b]);
        // An overlapping decoder can repeat a span after it has already been
        // censored. Warn only if the late result really overlaps audible raw
        // samples. Samples held by the review gate were never released.
        const oldest=Math.max(0,this.frame-this.size+1);
        let leaked=a<oldest&&a<first;
        for(let i=Math.max(a,oldest);!leaked&&i<Math.min(b,first);i++){
          const slot=i%this.size;
          leaked=this.played[slot]===1&&Math.max(Math.abs(this.ring[0][slot]),Math.abs(this.ring[1][slot]))>.015;
        }
        if(leaked)this.port.postMessage({type:"late"});
      }
    };
  }
  process(inputs,outputs){
    const src=inputs[0]||[],out=outputs[0]||[];
    if(!out.length)return true;
    for(let i=0;i<out[0].length;i++){
      const f=this.frame++,write=f%this.size;
      for(let c=0;c<2;c++)this.ring[c][write]=this.enabled&&!this.failed?(src[c]?.[i]??src[0]?.[i]??0):0;
      this.played[write]=0;this.captured[write]=this.enabled&&!this.failed?1:0;
      this.mask[write]=this.spans.some(([a,b])=>f>=a&&f<b)?1:0;
      this.chunk[this.pos++]=(this.ring[0][write]+this.ring[1][write])/2;
      if(this.pos===this.chunk.length){this.port.postMessage({type:"pcm",samples:this.chunk,frameEnd:this.frame},[this.chunk.buffer]);this.chunk=new Float32Array(4096);this.pos=0;this.spans=this.spans.filter(([,b])=>b>this.frame);for(const [id,[,b]] of this.provisional)if(b<=this.playCursor)this.provisional.delete(id);}
      const p=this.playCursor,idx=p%this.size;
      this.phase=(this.phase+1000/sampleRate)%1;
      const tone=Math.sin(this.phase*2*Math.PI)*0.20;
      const ready=f-p>=this.delay;
      if(f-p>this.maxDelay&&!this.failed){
        this.failed=true;this.enabled=false;this.port.postMessage({type:"overflow"});
      }
      let provisional=false;
      if(this.provisional.size)for(const [a,b] of this.provisional.values()){if(p>=a&&p<b){provisional=true;break;}}
      const unreviewed=p>=this.reviewedThrough;
      const exact=Boolean(this.mask[idx]);
      const marked=exact||provisional&&!unreviewed;
      const silent=!this.captured[idx]||Math.max(Math.abs(this.ring[0][idx]),Math.abs(this.ring[1][idx]))<.0001;
      // Keep the delayed source cursor at the first unreviewed non-silent
      // sample. This preserves normal speech even when recognition briefly
      // falls behind, without leaking the beginning of a later matched word.
      const hold=ready&&unreviewed&&!exact&&!silent;
      if(hold&&!this.warnedUnreviewed){this.warnedUnreviewed=true;this.port.postMessage({type:"unreviewed"});}
      for(let c=0;c<out.length;c++)out[c][i]=this.failed||!ready||hold?0:marked?tone:unreviewed?0:this.ring[Math.min(c,1)][idx];
      if(ready&&!hold&&!this.failed){
        this.played[idx]=marked?2:unreviewed?0:1;this.playCursor++;
      }
    }
    if(this.drain&&this.playCursor>=this.drain.target){this.port.postMessage({type:"drained",id:this.drain.id});this.drain=null;}
    return true;
  }
}
registerProcessor("bulbam-profanity",BulbamProfanity);
