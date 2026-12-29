import { ASR_WINDOW_MS, ASR_OVERLAP_MS, isProfane, timedSpans, partialSpan } from "./profanity-core.js";

/** Bounded, overlapping local recognition. The old Vosk browser build emits
 * FinalResult() on remove(); using that documented worker path forces a word
 * timing result even when a talker never pauses. PCM remains in memory. */
export function createWindowedRecognizer({model,sampleRate,post,onFailure}){
  const windowFrames=Math.round(sampleRate*ASR_WINDOW_MS/1000);
  const overlapFrames=Math.round(sampleRate*ASR_OVERLAP_MS/1000);
  let frame=0,active=null,recent=[],closed=false,failed=false,reviewed=0;
  const states=new Map(), listeners=[], provisional=new Map();
  let confirmed=[];
  const fail=()=>{if(closed||failed)return;failed=true;onFailure();};
  function begin(start){
    const recognizer=new model.KaldiRecognizer(16000);
    recognizer.setWords(true);
    const state={recognizer,start,end:start,lastBoundary:start,pending:[],retiring:false,utterance:0,partials:new Map()};
    states.set(recognizer.id,state);return state;
  }
  function accept(state,chunk){
    state.pending.push({sourceEnd:chunk.end,sentAt:frame});
    state.end=chunk.end;
    state.recognizer.acceptWaveformFloat(chunk.samples,16000);
  }
  function event(type,fn){
    const handler=({detail})=>{
      const state=states.get(detail?.recognizerId);
      if(!closed&&!failed&&state)fn(state,detail);
    };
    listeners.push([type,handler]);model.addEventListener(type,handler);
  }
  const keyOf=word=>String(word??"").toLowerCase().replace(/ё/g,"е").replace(/^[^а-я]+|[^а-я]+$/gu,"");
  function family(word){const w=keyOf(word);if(/^бля/u.test(w))return "бля";if(/п[ие]зд/u.test(w))return "пизд";if(/ху[йяеию]/u.test(w))return "хуй";if(/еб/u.test(w))return "еб";return w;}
  function matches(span,c){
    return span.family===c.family&&span.fromFrame<c.toFrame&&span.toFrame>c.fromFrame&&
      c.observed>=span.fromFrame-sampleRate*.15&&c.observed<=span.toFrame+sampleRate*1.35;
  }
  function refine(id){provisional.delete(id);post({type:"refine",id});}
  function patchSpans(state,m){
    const words=Array.isArray(m?.result?.result)?m.result.result:[];
    const spans=words.flatMap(w=>timedSpans([w],sampleRate,220,140,state.start).map(s=>({...s,word:keyOf(w.word),family:family(w.word)})));
    for(const span of spans){confirmed.push(span);post({type:"span",fromFrame:span.fromFrame,toFrame:span.toFrame});}
    // A precise, confirmed span supersedes the wide provisional estimate.
    // Keep an unmatched provisional hit rather than risking a leaked word.
    for(const span of spans){
      const candidates=[...state.partials].filter(([id,c])=>provisional.has(id)&&matches(span,c)).sort((a,b)=>Math.abs(a[1].observed-span.toFrame)-Math.abs(b[1].observed-span.toFrame));
      if(candidates.length){const [id]=candidates[0];state.partials.delete(id);refine(id);}
      // The overlapping window may independently have recognized the same
      // swear word. Drop its coarse estimate once exact timings are known.
      for(const [id,c] of provisional)if(c.recognizerId!==state.recognizer.id&&matches(span,c))refine(id);
    }
    state.partials.clear();state.utterance++;
  }
  event("partialresult",(state,m)=>{
    const ack=state.pending.shift();
    if(!ack)return;
    const tokens=String(m?.result?.partial||"").trim().split(/\s+/).filter(Boolean);
    for(let i=0;i<tokens.length;i++){
      if(!isProfane(tokens[i]))continue;
      const key=state.recognizer.id+":"+state.utterance+":"+i;
      if(state.partials.has(key))continue;
      const span=partialSpan(ack.sourceEnd,state.start,sampleRate,tokens.length-i-1);
      const candidate={...span,word:keyOf(tokens[i]),family:family(tokens[i]),observed:ack.sourceEnd,recognizerId:state.recognizer.id};
      state.partials.set(key,candidate);
      if(!confirmed.some(s=>matches(s,candidate))){provisional.set(key,candidate);post({type:"provisional",id:key,...span});}
    }
  });
  event("result",(state,m)=>{
    const ack=state.pending.shift();
    patchSpans(state,m);
    if(ack){
      // A native endpoint already gives complete word timings. Reuse the
      // decoder instead of creating new recognizers for ordinary pauses.
      state.lastBoundary=ack.sourceEnd;
      reviewed=Math.max(reviewed,Math.max(state.start,ack.sourceEnd-Math.round(sampleRate*.30)));
      post({type:"coverage",throughFrame:reviewed});
    }
    // remove() is queued after all AcceptWaveform calls, and its final result
    // is a separate event, without a corresponding PCM chunk.
    if(state.retiring&&!ack){
      reviewed=Math.max(reviewed,Math.max(state.start,state.end-overlapFrames));
      post({type:"coverage",throughFrame:reviewed});
      states.delete(state.recognizer.id);
    }
  });
  event("error",fail);
  function feed(samples,start,end){
    if(closed||failed||!samples.length)return;
    frame=end;
    confirmed=confirmed.filter(s=>s.toFrame>frame-sampleRate*7);
    for(const [id,c] of provisional)if(c.toFrame<=frame-sampleRate*7)provisional.delete(id);
    // A retired decoder that hangs must not let unresolved speech through.
    for(const state of states.values()){
      if(state.pending.length&&frame-state.pending[0].sentAt>sampleRate*4.5){fail();return;}
      if(state.retiring&&frame-state.end>sampleRate*6){fail();return;}
    }
    const chunk={samples,start,end};
    recent.push(chunk);recent=recent.filter(c=>c.end>frame-overlapFrames);
    try{
      if(!active)active=begin(start);
      accept(active,chunk);
      // Only force a decoder boundary during uninterrupted sound; a normal
      // recognition endpoint already advances the safe playout watermark.
      // Avoid extra work in silent gaps and while the previous decoder retires.
      let speaking=false;
      for(let i=0;i<samples.length;i++){if(Math.abs(samples[i])>.008){speaking=true;break;}}
      if(states.size===1&&frame-active.lastBoundary>=windowFrames&&(speaking||frame-reviewed>sampleRate*3)){
        const previous=active;previous.retiring=true;previous.recognizer.remove();
        active=begin(recent[0].start);
        for(const c of recent)accept(active,c);
      }
    }catch{fail();}
  }
  function close(){
    if(closed)return;closed=true;
    for(const [name,handler] of listeners)model.removeEventListener(name,handler);
    for(const state of states.values())if(!state.retiring)try{state.recognizer.remove();}catch{}
    states.clear();provisional.clear();confirmed=[];recent=[];active=null;
  }
  return {feed,close};
}
