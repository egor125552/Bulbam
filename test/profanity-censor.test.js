import {describe,it,expect} from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {isProfane,timedSpans,partialSpan,CENSOR_DELAY_MS} from "../web/js/profanity-core.js";

describe("local profanity censor",()=>{
 it("recognizes Russian forms without censoring common innocent words",()=>{
  for(const word of ["блять","блядь","пиздец","нахуй","хуёвый","ёбаный","заебал"])expect(isProfane(word),word).toBe(true);
  for(const word of ["бляха","хулиган","художник","худой","ребёнок","хулиганский","худи","хороший","лебедь","учебник"])expect(isProfane(word),word).toBe(false);
 });
 it("converts only finite explicit word timings to padded spans",()=>{
  expect(timedSpans([{word:"привет",start:.1,end:.5},{word:"блять",start:1,end:1.5},{word:"нахуй",start:NaN,end:4}],1000)).toEqual([{fromFrame:780,toFrame:1640}]);
 });
 it("replaces the requested span with 1000 Hz, preserves other samples and fails closed",()=>{
  let Processor;const messages=[];
  const sampleRate=8000;
  vm.runInNewContext(readFileSync(new URL("../web/censor/processor-onset-v2.js",import.meta.url),"utf8"),{
   AudioWorkletProcessor:class{constructor(){this.port={postMessage(m){messages.push(m.type==="drained"?m:null);}};}},
   registerProcessor:(_,c)=>Processor=c, sampleRate,Float32Array,Uint8Array,Math,Number
  });
  const w=new Processor({processorOptions:{delayMs:CENSOR_DELAY_MS}});
  w.port.onmessage({data:{type:"capture",enabled:true}});
  const size=800,delay=sampleRate*CENSOR_DELAY_MS/1000;
  function step(input){const dst=new Float32Array(input.length);w.process([[input]],[[dst]]);return dst;}
  const wave=new Float32Array(size).fill(.37);
  expect(step(wave).every(v=>v===0)).toBe(true);
  w.port.onmessage({data:{type:"span",fromFrame:200,toFrame:600}});
  w.port.onmessage({data:{type:"coverage",throughFrame:100000}});
  for(let i=1;i<delay/size;i++)step(wave);
  const out=step(wave);
  expect(out[100]).toBeCloseTo(.37);
  expect(out.slice(200,600).every(v=>Math.abs(v-.37)>.1)).toBe(true);
  expect(out[650]).toBeCloseTo(.37);
  expect(out[300]).toBeCloseTo(out[308]);
  expect(Math.max(...out.slice(200,600))).toBeCloseTo(.2);
  expect(Math.min(...out.slice(200,600))).toBeCloseTo(-.2);
  w.port.onmessage({data:{type:"clear"}});
  expect(step(wave).every(v=>v===0)).toBe(true);
  w.port.onmessage({data:{type:"drain",id:7}});
  for(let i=0;i<delay/size+1;i++)step(wave);
  expect(messages).toContainEqual({type:"drained",id:7});
  w.port.onmessage({data:{type:"fail"}});
  expect(step(wave).every(v=>v===0)).toBe(true);
 });
 it("provides named native toggle controls and a settings category",()=>{
  const html=readFileSync(new URL("../web/index.html",import.meta.url),"utf8");
  const settings=readFileSync(new URL("../web/js/settings-screens.js",import.meta.url),"utf8");
  expect(html).toMatch(/<label[^>]*><input id="profanity-voice" type="checkbox"[^>]*> Запикивать мои голосовые сообщения<\/label>/);
  expect(html).toMatch(/<label[^>]*><input id="profanity-call" type="checkbox"[^>]*> Запикивать мой голос в звонках<\/label>/);
  expect(settings).toContain('sections: ["profanity-title"]');
 });
});
