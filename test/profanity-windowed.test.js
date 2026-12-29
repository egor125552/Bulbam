import {describe,it,expect} from "vitest";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {createWindowedRecognizer} from "../web/js/profanity-windowed.js";
import {partialSpan,timedSpans,CENSOR_DELAY_MS} from "../web/js/profanity-core.js";

function fakeModel(){
 const model=new EventTarget(), recognizers=[];
 model.KaldiRecognizer=class {
  constructor(){this.id="r"+recognizers.length;this.pending=0;recognizers.push(this);}
  setWords(){}
  acceptWaveformFloat(){this.pending++;}
  remove(){this.removed=true;}
 };
 return {model,recognizers,emit(r,type,result){model.dispatchEvent(new CustomEvent(type,{detail:{recognizerId:r.id,result}}));}};
}

describe("word onset coverage",()=>{
 it("backs up a partial result far enough to include the first syllables",()=>{
  const span=partialSpan(2300,0,1000,0);
  expect(span.fromFrame).toBeLessThanOrEqual(200);expect(span.toFrame).toBeGreaterThan(2300);
  expect(timedSpans([{word:"блять",start:.05,end:.5}],1000,220,140,1600)).toEqual([{fromFrame:1430,toFrame:2240}]);
 });
 it("forces timed results in overlapping windows and never advances coverage before retirement final",()=>{
  const f=fakeModel(),messages=[],errors=[];
  const session=createWindowedRecognizer({model:f.model,sampleRate:1000,post:m=>messages.push(m),onFailure:()=>errors.push(true)});
  for(let i=0;i<27;i++){
   session.feed(new Float32Array(1600).fill(.1),i*100,(i+1)*100);
   f.emit(f.recognizers[0],"partialresult",{partial:i>=23?"блять": ""});
  }
  expect(f.recognizers[0].removed).toBe(true);expect(f.recognizers.length).toBe(2);
  expect(messages.some(m=>m.type==="coverage")).toBe(false);
  f.emit(f.recognizers[0],"result",{result:[{word:"блять",start:.78,end:1.55}]});
  const span=messages.find(m=>m.type==="span");expect(span).toEqual({type:"span",fromFrame:560,toFrame:1690});
  expect(messages.find(m=>m.type==="coverage")?.throughFrame).toBe(1650);
  expect(messages.findIndex(m=>m.type==="span")).toBeLessThan(messages.findIndex(m=>m.type==="coverage"));
  expect(messages.some(m=>m.type==="refine")).toBe(true);expect(errors).toEqual([]);
  // Second window replays from source frame 1600; local word timestamps
  // must be offset rather than masking an already played first window.
  const next=f.recognizers[1];while(next.pending-->0)f.emit(next,"partialresult",{partial:""});
  f.emit(next,"result",{result:[{word:"блять",start:.3,end:.7}]});
  expect(messages.filter(m=>m.type==="span").at(-1)).toEqual({type:"span",fromFrame:1680,toFrame:2440});
  session.close();
 });
 it("uses native pauses instead of resetting a healthy recognizer unnecessarily",()=>{
  const f=fakeModel(),messages=[];
  const session=createWindowedRecognizer({model:f.model,sampleRate:1000,post:m=>messages.push(m),onFailure:()=>{throw Error("unexpected failure")}});
  for(let i=0;i<20;i++){
   session.feed(new Float32Array(1600).fill(.1),i*100,(i+1)*100);
   f.emit(f.recognizers[0],i===19?"result":"partialresult",i===19?{result:[{word:"привет",start:.4,end:1.6}]}:{partial:"привет"});
  }
  expect(messages.at(-1)).toEqual({type:"coverage",throughFrame:1700});
  for(let i=20;i<32;i++){
   session.feed(new Float32Array(1600),i*100,(i+1)*100);
   f.emit(f.recognizers[0],"partialresult",{partial:""});
  }
  expect(f.recognizers.length).toBe(1);session.close();
 });
 it("does not leak samples whose recognition has not completed",()=>{
  let Processor;const rate=1000;
  vm.runInNewContext(readFileSync(new URL("../web/censor/processor-onset-v2.js",import.meta.url),"utf8"),{
   AudioWorkletProcessor:class{constructor(){this.port={postMessage(){}};}},registerProcessor:(_,c)=>Processor=c,sampleRate:rate,Float32Array,Uint8Array,Math,Number
  });
  const w=new Processor({processorOptions:{delayMs:CENSOR_DELAY_MS}});
  const send=data=>w.port.onmessage({data});const step=n=>{const out=new Float32Array(n);w.process([[new Float32Array(n).fill(.4)]],[[out]]);return out;};
  send({type:"capture",enabled:true});step(CENSOR_DELAY_MS);
  expect(step(150).every(v=>v===0)).toBe(true);
  send({type:"coverage",throughFrame:1000});expect(step(250).every(v=>Math.abs(v-.4)<1e-5)).toBe(true);
  // Coarse hint initially overlaps ordinary speech; exact timing refines it.
  send({type:"provisional",id:"p",fromFrame:250,toFrame:850});
  send({type:"span",fromFrame:400,toFrame:700});send({type:"refine",id:"p"});
  const out=step(600);
  expect(out.slice(0,150).every(v=>Math.abs(v-.4)<1e-5)).toBe(true);
  expect(out.slice(150,450).every(v=>Math.abs(v-.4)>.1)).toBe(true);
  expect(out.slice(450).every(v=>Math.abs(v-.4)<1e-5)).toBe(true);
 });
});
