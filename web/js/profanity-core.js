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
export const CENSOR_DELAY_MS = 2400;
export function timedSpans(words, sampleRate, padMs=70) {
  return (Array.isArray(words)?words:[]).filter(w => isProfane(w?.word) && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    .map(w => ({fromFrame:Math.max(0, Math.floor(w.start*sampleRate)-Math.round(padMs*sampleRate/1000)),toFrame:Math.ceil(w.end*sampleRate)+Math.round(padMs*sampleRate/1000)}));
}
