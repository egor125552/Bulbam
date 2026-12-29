// A delayed in-memory ring. Audio never exits except through the filtered track.
class BulbamProfanity extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.delay = Math.round(sampleRate * (options.processorOptions.delayMs / 1000));
    this.size = this.delay + Math.ceil(sampleRate * 2);
    this.ring = Array.from({length:2},()=>new Float32Array(this.size));
    this.mask = new Uint8Array(this.size);
    this.frame=0; this.enabled=false; this.failed=false; this.phase=0;
    this.spans=[]; this.drain=null; this.chunk=new Float32Array(4096); this.pos=0;
    this.port.onmessage=({data:m})=>{
      if(m.type==="capture") this.enabled=Boolean(m.enabled);
      if(m.type==="drain"){this.enabled=false;this.drain={id:m.id,at:this.frame+this.delay+128};}
      if(m.type==="clear"){ for(const a of this.ring)a.fill(0);this.mask.fill(0);this.spans=[]; this.drain=null; this.chunk.fill(0); }
      if(m.type==="fail"){this.failed=true; this.enabled=false;for(const a of this.ring)a.fill(0);}
      if(m.type==="span"){
        const a=Math.max(0,Math.floor(m.fromFrame)),b=Math.ceil(m.toFrame);
        if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a)return;
        const first=Math.max(0,this.frame-this.delay),end=Math.min(this.frame,b);
        for(let i=Math.max(first,a);i<end;i++)this.mask[i%this.size]=1;
        if(b>this.frame)this.spans.push([a,b]);
        if(a<first)this.port.postMessage({type:"late"});
      }
    };
  }
  process(inputs,outputs){
    const src=inputs[0]||[],out=outputs[0]||[];
    if(!out.length)return true;
    for(let i=0;i<out[0].length;i++){
      const f=this.frame++,write=f%this.size;
      for(let c=0;c<2;c++)this.ring[c][write]=this.enabled&&!this.failed?(src[c]?.[i]??src[0]?.[i]??0):0;
      this.mask[write]=this.spans.some(([a,b])=>f>=a&&f<b)?1:0;
      this.chunk[this.pos++]=(this.ring[0][write]+this.ring[1][write])/2;
      if(this.pos===this.chunk.length){this.port.postMessage({type:"pcm",samples:this.chunk,frameEnd:this.frame},[this.chunk.buffer]);this.chunk=new Float32Array(4096);this.pos=0;this.spans=this.spans.filter(([,b])=>b>this.frame);}
      const p=f-this.delay,idx=p%this.size;
      this.phase=(this.phase+1000/sampleRate)%1;
      const tone=Math.sin(this.phase*2*Math.PI)*0.20;
      for(let c=0;c<out.length;c++)out[c][i]=this.failed||p<0?0:this.mask[idx]?tone:this.ring[Math.min(c,1)][idx];
    }
    if(this.drain&&this.frame>=this.drain.at){this.port.postMessage({type:"drained",id:this.drain.id});this.drain=null;}
    return true;
  }
}
registerProcessor("bulbam-profanity",BulbamProfanity);
