// Audio playback: online Youdao pronunciation for words/phrases + Web Speech API
// for example sentences, slow playback, offline mode, and Hands-free Commute Player.

let audioCtxUnlocked = false;
let currentAudio = null;
let cachedVoices = [];
let commuteController = null;

function loadVoices() {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
  cachedVoices = window.speechSynthesis.getVoices() || [];
  return cachedVoices;
}

if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
  loadVoices();
  window.speechSynthesis.onvoiceschanged = () => loadVoices();
}

export function unlockAudio() {
  if (audioCtxUnlocked || typeof window === 'undefined') return;
  audioCtxUnlocked = true;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    }
  } catch {
    // ignore
  }
}

function pickVoice(lang) {
  const voices = cachedVoices.length ? cachedVoices : loadVoices();
  if (!voices.length) return null;
  const isZh = lang.startsWith('zh');
  if (isZh) {
    return (
      voices.find((v) => /zh[-_]CN/i.test(v.lang) && /Tingting|Meijia|Google/i.test(v.name)) ||
      voices.find((v) => /zh/i.test(v.lang)) ||
      null
    );
  }
  const isUk = lang === 'en-GB';
  const preferredNames = isUk
    ? ['Daniel', 'Martha', 'Arthur', 'Serena', 'Google UK English Female', 'Google UK English Male']
    : ['Samantha', 'Ava', 'Nicky', 'Allison', 'Alex', 'Google US English'];
  for (const name of preferredNames) {
    const found = voices.find((v) => v.name.includes(name) && v.lang.startsWith('en'));
    if (found) return found;
  }
  return (
    voices.find((v) => v.lang.toLowerCase() === lang.toLowerCase()) ||
    voices.find((v) => v.lang.startsWith('en')) ||
    null
  );
}

export function stopAllAudio() {
  if (currentAudio) {
    try {
      currentAudio.pause();
      currentAudio.src = '';
    } catch {
      // ignore
    }
    currentAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // ignore
    }
  }
}

export function speakTTS(text, lang = 'en-US', rate = 0.98) {
  return new Promise((resolve) => {
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      typeof SpeechSynthesisUtterance === 'undefined' ||
      !text
    ) {
      resolve(false);
      return;
    }

    const runSpeak = () => {
      try {
        const utt = new SpeechSynthesisUtterance(text);
        utt.lang = lang;
        utt.rate = rate;
        const voice = pickVoice(lang);
        if (voice) utt.voice = voice;
        // Prevent Safari GC cutting utterance mid-sentence
        window.__fwUtterance = utt;
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        utt.onend = () => finish(true);
        utt.onerror = () => finish(false);
        setTimeout(() => finish(true), Math.max(2500, text.length * 140));
        window.speechSynthesis.speak(utt);
      } catch {
        resolve(false);
      }
    };

    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
        setTimeout(runSpeak, 35);
      } else {
        runSpeak();
      }
    } catch {
      resolve(false);
    }
  });
}

function playYoudaoAudio(cleanText, accent = 'US') {
  return new Promise((resolve) => {
    if (typeof Audio === 'undefined') {
      resolve(false);
      return;
    }
    const type = accent === 'UK' ? 1 : 2;
    const url = `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(cleanText)}&type=${type}`;
    const audio = new Audio(url);
    currentAudio = audio;
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          audio.pause();
        } catch {
          // ignore
        }
        resolve(false);
      }
    }, 1500);

    audio.oncanplaythrough = () => {
      clearTimeout(timer);
    };
    audio.onended = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(true);
      }
    };
    audio.onerror = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(false);
      }
    };
    audio.play().catch(() => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(false);
      }
    });
  });
}

export async function speakWord(cleanText, opts = {}) {
  const accent = opts.accent || 'US';
  const rate = opts.rate || 1.0;
  const lang = accent === 'UK' ? 'en-GB' : 'en-US';
  if (!cleanText) return false;

  stopAllAudio();

  const wordCount = cleanText.trim().split(/\s+/).length;
  const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

  // Use Youdao only for words/short phrases at normal speed; slow or offline goes to Web Speech API
  if (online && rate >= 0.9 && wordCount <= 5) {
    const ok = await playYoudaoAudio(cleanText, accent);
    if (ok) return true;
  }
  return speakTTS(cleanText, lang, rate);
}

export async function speakSentence(sentence, opts = {}) {
  const accent = opts.accent || 'US';
  const rate = opts.rate || 0.96;
  const lang = accent === 'UK' ? 'en-GB' : 'en-US';
  if (!sentence) return false;
  stopAllAudio();
  // Sentences ALWAYS go straight to speechSynthesis (Youdao returns HTTP 500 on full sentences)
  return speakTTS(sentence, lang, rate);
}

export async function speakChinese(text, rate = 1.05) {
  if (!text) return false;
  return speakTTS(text, 'zh-CN', rate);
}

/**
 * Hands-free Commute Mode ("随身听模式"): loops through items speaking
 * English -> pause -> Chinese meaning -> English example -> pause.
 */
export function startCommutePlayer(items, opts = {}) {
  stopCommutePlayer();
  if (!items || !items.length) return null;

  let index = 0;
  let stopped = false;
  let paused = false;
  const accent = opts.accent || 'US';
  const onUpdate = opts.onUpdate || (() => {});

  const sleep = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  async function loop() {
    while (!stopped) {
      if (paused) {
        await sleep(250);
        continue;
      }
      const item = items[index];
      onUpdate({ index, total: items.length, item, playing: true, paused: false });

      await speakWord(item.clean || item.w, { accent, rate: 0.96 });
      if (stopped || paused) continue;
      await sleep(750);
      if (stopped || paused) continue;

      await speakChinese(item.cn, 1.05);
      if (stopped || paused) continue;
      await sleep(550);
      if (stopped || paused) continue;

      await speakSentence(item.ex, { accent, rate: 0.94 });
      if (stopped || paused) continue;
      await sleep(1300);
      if (stopped || paused) continue;

      index = (index + 1) % items.length;
    }
  }

  const ctrl = {
    togglePause() {
      paused = !paused;
      if (paused) stopAllAudio();
      onUpdate({ index, total: items.length, item: items[index], playing: !paused, paused });
      return !paused;
    },
    next() {
      stopAllAudio();
      index = (index + 1) % items.length;
      onUpdate({ index, total: items.length, item: items[index], playing: !paused, paused });
    },
    prev() {
      stopAllAudio();
      index = (index - 1 + items.length) % items.length;
      onUpdate({ index, total: items.length, item: items[index], playing: !paused, paused });
    },
    stop() {
      stopped = true;
      stopAllAudio();
      onUpdate({ index, total: items.length, item: items[index], playing: false, paused: false, stopped: true });
    },
  };

  commuteController = ctrl;
  loop();
  return ctrl;
}

export function stopCommutePlayer() {
  if (commuteController) {
    commuteController.stop();
    commuteController = null;
  }
}
