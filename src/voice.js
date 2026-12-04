// Free in-browser voice: dictation via the Web Speech API, questions read aloud via speechSynthesis.
// Chrome and Edge send dictated audio to their own speech service; Firefox has no dictation (typing still works).

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const canListen = !!SR;
export const canSpeak = 'speechSynthesis' in window;

// Push-to-talk dictation. onText(text) gets the live transcript (final + in-progress words) for this take;
// onState(listening, error) reports start/stop.
export function createDictation({ onText, onState }) {
  let rec = null, wanted = false, dead = false, finalText = '';

  const begin = lang => {
    rec = new SR();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = e => {
      if (dead) return; // aborted: drop late results
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += `${r[0].transcript.trim()} `;
        else interim += r[0].transcript;
      }
      onText((finalText + interim).trim());
    };
    rec.onerror = e => {
      if (e.error === 'no-speech' || e.error === 'aborted') return; // onend restarts or finishes
      wanted = false;
      const msg = e.error === 'not-allowed' || e.error === 'service-not-allowed'
        ? 'Microphone access is blocked. Allow it in the browser address bar and try again.'
        : `Dictation error: ${e.error}`;
      onState(false, msg);
    };
    // Chrome ends a session after a pause; keep listening until the user stops.
    rec.onend = () => {
      if (wanted) { try { rec.start(); return; } catch { /* fall through */ } }
      wanted = false;
      onState(false);
    };
    rec.start();
  };

  return {
    get listening() { return wanted; },
    start(lang) {
      if (!SR) return;
      finalText = '';
      wanted = true;
      dead = false;
      try { begin(lang); onState(true); } catch (e) { wanted = false; onState(false, e.message); }
    },
    stop() { wanted = false; rec?.stop(); },
    abort() { wanted = false; dead = true; rec?.abort(); }, // stop and discard words not yet delivered
  };
}

function pickVoice(lang) {
  const all = speechSynthesis.getVoices();
  const base = lang.split('-')[0];
  const vs = all.filter(v => v.lang === lang).concat(all.filter(v => v.lang.startsWith(base) && v.lang !== lang));
  return vs.find(v => /natural|neural|online/i.test(v.name))
    || vs.find(v => /google/i.test(v.name))
    || vs.find(v => /samantha|daniel|karen|serena|ava/i.test(v.name))
    || vs.find(v => v.default) || vs[0] || null;
}
if (canSpeak) speechSynthesis.getVoices(); // voices load lazily in Chrome

export function speak(text, lang, onEnd = () => {}) {
  if (!canSpeak) return onEnd();
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const v = pickVoice(lang);
  if (v) u.voice = v;
  u.lang = v?.lang || lang;
  u.rate = 1.03;
  u.onend = u.onerror = () => onEnd();
  speechSynthesis.speak(u);
}

export const stopSpeaking = () => { if (canSpeak) speechSynthesis.cancel(); };
