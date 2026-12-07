// Voice input and output.
//
// Speech-to-text has two engines:
//   device: the browser's built-in SpeechRecognition (free; on iPhone the audio is processed
//           by Apple's speech service, in Chrome by Google's)
//   openai: records audio with MediaRecorder, stops on silence, and sends it to OpenAI's
//           transcription endpoint with the user's OpenAI key (billed per minute)
// Text-to-speech uses the browser's speechSynthesis (on-device, free).

export function voiceSupport() {
  return {
    device: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
    openai: !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder),
    tts: 'speechSynthesis' in window,
  };
}

export function resolveLang(lang) {
  return lang || navigator.language || 'en-US';
}

// ------------------------------------------------------------------ recognition

// Common interface: start() resolves with the final transcript ('' if nothing was said);
// stop() ends listening early and still delivers what was heard; abort() discards it.
class DeviceRecognizer {
  constructor({ lang, onInterim }) {
    this.lang = lang; this.onInterim = onInterim;
  }
  start() {
    return new Promise((resolve, reject) => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      const r = new SR();
      this.r = r;
      r.lang = this.lang;
      r.interimResults = true;
      r.continuous = false;
      r.maxAlternatives = 1;
      let finalText = '', interim = '', aborted = false;
      r.onresult = ev => {
        interim = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const t = ev.results[i][0].transcript;
          if (ev.results[i].isFinal) finalText += t; else interim += t;
        }
        this.onInterim?.((finalText + ' ' + interim).trim());
      };
      r.onerror = ev => {
        if (ev.error === 'no-speech' || ev.error === 'aborted') return; // onend resolves
        reject(new VoiceError(ev.error === 'not-allowed' || ev.error === 'service-not-allowed'
          ? 'Microphone or speech recognition is not allowed. Check the permission, or switch to OpenAI transcription in Settings → AI → Voice.'
          : `Speech recognition failed (${ev.error}).`, ev.error));
      };
      r.onend = () => resolve(aborted ? '' : (finalText || interim).trim());
      this.abortFlag = () => { aborted = true; };
      try { r.start(); } catch (e) { reject(new VoiceError(`Could not start speech recognition: ${e.message}`)); }
    });
  }
  stop() { try { this.r?.stop(); } catch { /* already stopped */ } }
  abort() { this.abortFlag?.(); try { this.r?.abort(); } catch { /* already stopped */ } }
}

class OpenAIRecognizer {
  // stream: a MediaStream kept open for the voice session, so the permission prompt appears once.
  // lang: only when the user chose one language; otherwise OpenAI detects it, which is what
  // lets one sentence mix Hebrew, Russian and English.
  // getPrompt(): words to expect (recent foods and brands), so names are spelled right.
  constructor({ lang, key, model, getStream, getPrompt, onInterim, onLevel, onUsage }) {
    Object.assign(this, { lang, key, model, getStream, getPrompt, onInterim, onLevel, onUsage });
  }
  async start() {
    if (!this.key) throw new VoiceError('OpenAI transcription needs an OpenAI API key (Settings → AI, provider ChatGPT).');
    const stream = await this.getStream();
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };

    // Silence detection: stop ~1.4 s after speech ends, or after 8 s if nobody speaks.
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser(); an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    const t0 = performance.now();
    let heard = false, lastLoud = t0, timer;

    const done = new Promise(resolve => { rec.onstop = resolve; });
    this.finish = () => { if (rec.state !== 'inactive') rec.stop(); };
    this.discard = false;
    rec.start(250);
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      let sum = 0; for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      this.onLevel?.(Math.min(rms * 8, 1));
      if (rms > 0.02) { heard = true; lastLoud = now; }
      const secs = (now - t0) / 1000;
      this.onInterim?.(heard ? `Listening… ${Math.floor(secs)}s` : 'Listening…');
      if ((heard && now - lastLoud > 1400) || (!heard && secs > 8) || secs > 45) { this.finish(); return; }
      timer = requestAnimationFrame(tick);
    };
    timer = requestAnimationFrame(tick);
    await done;
    cancelAnimationFrame(timer);
    ctx.close().catch(() => {});
    this.onLevel?.(0);
    if (this.discard || !heard) return '';

    const seconds = (performance.now() - t0) / 1000;
    const type = rec.mimeType || mime || 'audio/webm';
    const ext = type.includes('mp4') || type.includes('aac') ? 'm4a' : 'webm';
    const form = new FormData();
    form.append('file', new Blob(chunks, { type }), `speech.${ext}`);
    form.append('model', this.model);
    const iso = (this.lang || '').split('-')[0];
    if (iso) form.append('language', iso);
    let prompt = '';
    try { prompt = (await this.getPrompt?.()) || ''; } catch { /* transcribe without hints */ }
    if (prompt && this.model !== 'whisper-1') form.append('prompt', prompt);
    this.onInterim?.('Transcribing…');
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { authorization: `Bearer ${this.key}` }, body: form,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json())?.error?.message || msg; } catch { /* keep statusText */ }
      throw new VoiceError(`Transcription failed (${res.status}): ${msg}`);
    }
    await this.onUsage?.({ provider: 'openai', model: this.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, seconds: Math.round(seconds * 10) / 10 });
    const data = await res.json();
    return String(data.text || '').trim();
  }
  stop() { this.finish?.(); }
  abort() { this.discard = true; this.finish?.(); }
}

export class VoiceError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export function createRecognizer(opts) {
  const sup = voiceSupport();
  const engine = opts.engine === 'openai' || !sup.device ? 'openai' : 'device';
  if (engine === 'openai' && !sup.openai) throw new VoiceError('This browser cannot record audio.');
  return engine === 'device' ? new DeviceRecognizer(opts) : new OpenAIRecognizer(opts);
}

// ------------------------------------------------------------------ speech output

// Pick a speaking language from the text itself, so a Hebrew reply isn't read by an English voice.
export function langForText(text, fallback) {
  if (/[֐-׿]/.test(text)) return 'he-IL';
  if (/[Ѐ-ӿ]/.test(text)) return 'ru-RU';
  if (/[؀-ۿ]/.test(text)) return 'ar-SA';
  return fallback;
}

export function voicesFor(lang) {
  if (!('speechSynthesis' in window)) return [];
  const base = lang.split('-')[0].toLowerCase();
  return speechSynthesis.getVoices().filter(v => v.lang.toLowerCase().replace('_', '-').startsWith(base));
}

let speaking = null;
export function speak(text, { lang, voiceURI, rate = 1 } = {}) {
  cancelSpeech();
  if (!text || !('speechSynthesis' in window)) return Promise.resolve();
  return new Promise(resolve => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = rate;
    const all = speechSynthesis.getVoices();
    const chosen = all.find(v => v.voiceURI === voiceURI && v.lang.toLowerCase().startsWith(lang.split('-')[0].toLowerCase()))
      || voicesFor(lang)[0];
    if (chosen) u.voice = chosen;
    // Some engines never fire onend (or fire it twice): settle once, with a length-based timeout.
    let settled = false;
    const settle = () => { if (!settled) { settled = true; clearTimeout(t); speaking = null; resolve(); } };
    const t = setTimeout(settle, 2000 + (text.length / 12) * 1000 / rate);
    u.onend = settle; u.onerror = settle;
    speaking = settle;
    speechSynthesis.speak(u);
  });
}

export function cancelSpeech() {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  speaking?.();
}

// iOS only lets speech start from a user gesture once; call this inside a tap handler.
export function unlockSpeech() {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  speechSynthesis.speak(u);
}

// ------------------------------------------------------------------ voice commands

const ACCEPT = [
  'log it', 'log this', 'save', 'save it', 'accept', 'yes', 'yeah', 'yep', 'confirm', 'correct', 'looks good', 'ok', 'okay', 'sounds good', 'thats right', 'that is right', 'perfect', 'good',
  'כן', 'שמור', 'תשמור', 'אשר', 'מאשר', 'נכון', 'בסדר', 'אוקיי', 'מעולה',
  'да', 'сохрани', 'сохранить', 'подтверждаю', 'верно', 'ок', 'окей', 'хорошо', 'правильно', 'записывай', 'запиши',
];
const CANCEL = [
  'cancel', 'start over', 'never mind', 'nevermind', 'discard', 'stop',
  'בטל', 'ביטול', 'תבטל', 'עזוב',
  'отмена', 'отменить', 'отмени', 'заново', 'стоп',
];

function norm(t) {
  return t.toLowerCase().replace(/[.,!?;:'"״׳«»]/g, '').replace(/\s+/g, ' ').trim();
}

// Only short utterances count as commands, so "yes, and add a banana" is a correction.
export function voiceCommand(text) {
  const t = norm(text);
  if (!t || t.split(' ').length > 4) return null;
  const has = list => list.some(p => t === p || t.startsWith(`${p} `) || t.endsWith(` ${p}`));
  if (has(CANCEL)) return 'cancel';
  if (has(ACCEPT)) return 'accept';
  return null;
}
