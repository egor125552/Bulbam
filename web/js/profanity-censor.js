import { CENSOR_DELAY_MS, isProfane, timedSpans } from "./profanity-core.js";
const KEY="bulbam.profanity.v1";
let preference={voice:false,call:false}, modelPromise=null, scriptPromise=null;
export const censorEnabled = kind => preference[kind]===true;
const sessions=new WeakMap();
export const censorSession = stream => sessions.get(stream);
const rawTracks=new WeakMap();
export const rawCensorTrack = track => rawTracks.get(track)??track;
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
function loadScript(){
  if(globalThis.Vosk?.createModel)return Promise.resolve();
  if(!scriptPromise)scriptPromise=new Promise((resolve,reject)=>{
    const script=document.createElement("script");script.src="/censor/vosk.js";script.onload=resolve;script.onerror=()=>{script.remove();reject(new Error("Vosk unavailable"));};document.head.append(script);
  }).catch(e=>{scriptPromise=null;throw e;});
  return scriptPromise;
}
async function loadModel(){
  if(!modelPromise)modelPromise=(async()=>{
    await loadScript();
    const parts=await Promise.all([0,1,2,3].map(async i=>{
      const response=await fetch("/censor/ru-model.part"+i);
      if(!response.ok)throw Error("Модель недоступна");
      return response.blob();
    }));
    const url=URL.createObjectURL(new Blob(parts,{type:"application/gzip"}));
    try{const model=await Vosk.createModel(url);model.setLogLevel?.(-1);return model;}
    finally{URL.revokeObjectURL(url);}
  })().catch(e=>{modelPromise=null;throw e;});
  return modelPromise;
}
export function setupProfanitySettings(){
  const controls={voice:document.querySelector("#profanity-voice"),call:document.querySelector("#profanity-call")};
  const status=document.querySelector("#profanity-status");
  function sync(){for(const k of ["voice","call"])if(controls[k])controls[k].checked=preference[k];}
  let account=null;
  window.addEventListener("bulbam:account-changed",e=>{
    account=e.detail?.account?.userId??null;preference={voice:false,call:false};
    if(account)try{const p=JSON.parse(localStorage.getItem(KEY+"."+account)||"{}");preference={voice:p.voice===true,call:p.call===true};}catch{}
    sync();
  });
  for(const [kind,box] of Object.entries(controls))box?.addEventListener("change",()=>{
    if(!account){sync();return;}
    preference[kind]=box.checked;
    try{localStorage.setItem(KEY+"."+account,JSON.stringify(preference));}catch{}
    if(!box.checked){status.textContent="Настройка действует со следующей записи или звонка.";return;}
    status.textContent="Загружается русская модель, около 46 МБ. Речь остаётся на устройстве.";
    void loadModel().then(()=>{status.textContent="Модель готова. Настройка действует со следующей записи или звонка.";}).catch(()=>{status.textContent="Модель не загружена. Цензура не готова; попробуйте ещё раз.";});
  });
}
export async function makeCensoredStream(raw,{active=true,onFailure=()=>{}}={}){
  const AC=globalThis.AudioContext||globalThis.webkitAudioContext;
  let context,source,worklet,keepalive,recognizer,modelRef,closed=false,failed=false,draining=null;
  const listeners=[];
  let drainResolve,drainReject,drainTimer,drainId=0;
  const endDrain=(error)=>{if(!drainResolve)return;clearTimeout(drainTimer);const done=error?drainReject:drainResolve;drainResolve=drainReject=null;done(error);};
  const orig=raw.getAudioTracks()[0];
  const cleanup=()=>{
    if(closed)return;closed=true;endDrain(new Error("Поток остановлен"));
    for(const [event,callback] of listeners)modelRef?.removeEventListener(event,callback);
    try{recognizer?.remove();}catch{}
    try{source?.disconnect();worklet?.disconnect();keepalive?.disconnect();if(worklet)worklet.port.onmessage=null;}catch{}
    for(const t of raw.getTracks())t.stop();
    void context?.close().catch(()=>{});
  };
  try{
    if(!orig||!AC||!globalThis.AudioWorkletNode)throw Error("Локальная цензура не поддерживается");
    context=new AC({latencyHint:"interactive"});
    await Promise.race([context.resume(),sleep(4000).then(()=>{if(context.state!=="running")throw Error("Звук приостановлен");})]);
    const [model]=await Promise.race([Promise.all([loadModel(),context.audioWorklet.addModule("/censor/processor.js")]),sleep(60000).then(()=>{throw Error("Цензура не успела загрузиться");})]);
    if(context.state!=="running")await context.resume();
    if(context.state!=="running")throw Error("Локальный звук не запущен");
    const channels=orig.getSettings?.().channelCount===2?2:1;
    source=context.createMediaStreamSource(raw);
    worklet=new AudioWorkletNode(context,"bulbam-profanity",{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[channels],processorOptions:{delayMs:CENSOR_DELAY_MS}});
    const destination=context.createMediaStreamDestination();destination.channelCount=channels;
    modelRef=model;
    recognizer=new model.KaldiRecognizer(16000);recognizer.setWords(true);
    function on(event,fn){
      const callback=({detail})=>{if(detail?.recognizerId===recognizer.id)fn(detail);};
      listeners.push([event,callback]);model.addEventListener(event,callback);
    }
    let position=0,previous=0;
    function resample(samples){
      const ratio=context.sampleRate/16000, out=[];
      while(position<samples.length){
        const i=Math.floor(position),frac=position-i;
        out.push((i===0?previous:samples[i-1])*(1-frac)+samples[i]*frac);
        position+=ratio;
      }
      position-=samples.length;previous=samples.at(-1)??0;
      return Float32Array.from(out);
    }
    let frame=0,ackFrame=0,partial="",lastAt=0,late=false;
    const pendingFrames=[];
    const acknowledge=()=>{ackFrame=pendingFrames.shift()??ackFrame;return ackFrame;};
    const patch=span=>worklet.port.postMessage({type:"span",...span});
    const fail=()=>{if(failed||closed)return;failed=true;endDrain(new Error("Ошибка цензуры"));worklet.port.postMessage({type:"fail"});onFailure();};
    on("partialresult",m=>{
      if(closed||failed)return;
      const recognizedFrame=acknowledge();
      // This engine does not expose partial-word timestamps. Approximate only
      // the last newly recognized word; the final callback supplies exact spans.
      const text=String(m?.result?.partial||"");if(!text||text===partial)return;partial=text;
      const last=text.trim().split(/\s+/).at(-1);
      if(isProfane(last)&&recognizedFrame-lastAt>context.sampleRate*.15){
        lastAt=recognizedFrame;patch({fromFrame:Math.max(0,recognizedFrame-context.sampleRate*.88),toFrame:recognizedFrame+context.sampleRate*.06});
      }
    });
    on("result",m=>{
      if(closed||failed)return;
      acknowledge();
      for(const span of timedSpans(m?.result?.result,context.sampleRate))patch(span);
      partial="";
    });
    on("error",fail);
    worklet.onprocessorerror=fail;
    worklet.port.onmessage=({data:m})=>{
      if(closed||failed)return;
      if(m.type==="drained"&&m.id===drainId){endDrain();return;}
      if(m.type==="late"){if(!late){late=true;onFailure("late");}return;}
      if(m.type==="pcm"){
        frame=m.frameEnd;
        // If decoding cannot keep pace, stop output rather than quietly bypass
        // the user's requested filter or queue unlimited private audio.
        if(pendingFrames.length && frame-pendingFrames[0]>context.sampleRate*1.8){fail();return;}
        pendingFrames.push(frame);
        try{recognizer.acceptWaveformFloat(resample(m.samples),16000);}catch{fail();}
      }
    };
    source.connect(worklet);worklet.connect(destination);
    // Keep the processing graph alive even before MediaRecorder/WebRTC attaches.
    keepalive=context.createGain();keepalive.gain.value=0;
    worklet.connect(keepalive);keepalive.connect(context.destination);
    worklet.port.postMessage({type:"capture",enabled:false});
    // Let the browser audio graph and recognizer settle before the first word.
    // WebKit can otherwise drop the start of a freshly-connected media stream.
    await sleep(1500);
    if(failed)throw Error("Распознавание не успевает за звуком");
    worklet.port.postMessage({type:"capture",enabled:active});
    const output=destination.stream,track=output.getAudioTracks()[0],nativeStop=track.stop.bind(track);
    track.stop=()=>{nativeStop();cleanup();};
    orig.addEventListener("ended",()=>{nativeStop();cleanup();try{track.dispatchEvent(new Event("ended"));}catch{}},{once:true});
    rawTracks.set(track,orig);
    const session={
      begin(){if(!closed&&!failed)worklet.port.postMessage({type:"capture",enabled:true});},
      setMuted(muted){orig.enabled=!muted;worklet.port.postMessage({type:"clear"});worklet.port.postMessage({type:"capture",enabled:!muted});},
      flush(){
        if(closed||failed)return Promise.reject(Error("Цензура недоступна"));
        if(!draining){
          draining=new Promise((resolve,reject)=>{
            drainResolve=resolve;drainReject=reject;
            drainTimer=setTimeout(()=>endDrain(Error("Не удалось завершить задержанный звук")),CENSOR_DELAY_MS+5000);
            worklet.port.postMessage({type:"drain",id:++drainId});
          }).finally(()=>{draining=null;});
        }
        return draining;
      },
      get failed(){return failed;}
    };
    sessions.set(output,session);
    return output;
  }catch(e){cleanup();throw e;}
}
