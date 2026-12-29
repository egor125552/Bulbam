// Strict Russian profanity, not general insults. No speech is stored.
const patterns = [
  /^(?:бля|блять|бляд[а-я]*|блят[а-я]*)$/u,
  /^(?:(?:на|по|до|от|за|про|вы|пере|раз|об|под|при|с|у)?ху(?:й|я|е|и|ю)[а-я]*|хуйн[а-я]*|оху[а-я]*)$/u,
  /^(?:(?:на|по|до|от|за|про|вы|пере|раз|об|под|при|с|у)?п[ие]зд[а-я]*)$/u,
  /^(?:(?:за|вы|у|на|до|от|пере|раз|под|по|въ|съ|объ|про|при|недо)?еб(?:а[тнл]|у[чт]|л[а-я]*|е[тшм]|н[а-я]*|енн|ан)[а-я]*)$/u,
  /^(?:еб|ебать|ебал|ебала|ебут|ебаный|ебаная|ебанный)$/u
];
const exceptions = new Set(["бляха","бляхи","бляхой","бляшка","бляшки","худой","худые","худшего","хулиган","хулигана","хулиганы","хулиганство","хулиганский","хулио","худи","худеть","художник","художественный","хула","хулить","хула","хуже"]);
export function isProfane(value) {
  const word = String(value ?? "").toLowerCase().replace(/ё/g,"е").replace(/^[^а-я]+|[^а-я]+$/gu,"");
  return Boolean(word && !exceptions.has(word) && !/^хулиган/u.test(word) && patterns.some(p => p.test(word)));
}
// Keep a bounded recognition window ahead of the actual playout head.
export const CENSOR_DELAY_MS = 4200;
export const ASR_WINDOW_MS = 2650;
export const ASR_OVERLAP_MS = 1050;
export function timedSpans(words, sampleRate, padMs=220, tailMs=140, originFrame=0) {
  return (Array.isArray(words)?words:[]).filter(w => isProfane(w?.word) && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    .map(w => ({fromFrame:Math.max(0, originFrame+Math.floor(w.start*sampleRate)-Math.round(padMs*sampleRate/1000)),toFrame:originFrame+Math.ceil(w.end*sampleRate)+Math.round(tailMs*sampleRate/1000)}));
}


// A provisional word is deliberately wider at its onset. It is refined using
// the forced final result before that audio is played whenever possible.
export function partialSpan(frame, startFrame, sampleRate, followingWords=0) {
  const lag=Math.min(1500,Math.max(0,followingWords)*420);
  return {
    fromFrame:Math.max(0,startFrame-Math.round(sampleRate*.22),Math.floor(frame-sampleRate*(2.15+lag/1000))),
    toFrame:Math.max(startFrame+1,Math.ceil(frame+sampleRate*.20))
  };
}
