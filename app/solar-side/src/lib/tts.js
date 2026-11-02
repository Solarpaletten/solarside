// src/lib/tts.js — Solar Side · Browser-first TTS (TTS-APPLY-001)
//
// Local voices only (localService === true). RU / DE / EN. No network,
// no backend, no autoplay: speech starts only from an explicit play(),
// replay() or resume() call (wired to buttons in tts-controls.js).
//
// MVP NOTE — Pause/Resume:
//   pause() stops at the current fragment (engine.cancel()); resume() speaks
//   that fragment again FROM ITS START. A fragment is one sentence of at most
//   ~200 characters, so up to ~200 characters may be repeated. This avoids
//   Chrome's unreliable native speechSynthesis.pause()/resume().
//
// v2 (review fixes): an interrupted/canceled event of the ACTIVE session (an
// external cancel, e.g. another page) returns to idle instead of hanging in
// "speaking"; an exception from makeUtterance() or the engine speak call → ENGINE_ERROR;
// voice loading waits (voiceschanged, within the timeout) until a SUITABLE
// local voice for the language exists, even if network voices are already
// listed.
//
// The module has no DOM dependency: the speech engine, the utterance factory,
// the storage and the timers are injected, so it is fully testable with
// `node --test` and fake objects.

export const SUPPORTED = Object.freeze({ ru: "ru-RU", de: "de-DE", en: "en-US" });

// Automatic voice preference per language (first available wins).
export const PREFERRED = Object.freeze({
  ru: ["Milena"],
  de: ["Anna"],
  en: ["Samantha", "Daniel"],
});

// Local voices that are never chosen automatically. They stay selectable in
// the manual settings, marked "Нестандартный" (Architect decision).
export const NONSTANDARD = new Set([
  "Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos",
  "Eddy", "Flo", "Fred", "Good News", "Grandma", "Grandpa", "Jester",
  "Junior", "Kathy", "Organ", "Ralph", "Reed", "Rocko", "Sandy", "Shelley",
  "Superstar", "Trinoids", "Whisper", "Wobble", "Zarvox",
]);

export const RATE_MIN = 0.8;
export const RATE_MAX = 1.3;
export const RATE_DEFAULT = 1.0;
export const MAX_FRAGMENT = 200;
export const PREFS_KEY = "ttsPrefs";

export const ERR = Object.freeze({
  UNSUPPORTED_LANG: "UNSUPPORTED_LANG",
  NO_LOCAL_VOICE: "NO_LOCAL_VOICE",
  ENGINE_ERROR: "ENGINE_ERROR",
  NO_ENGINE: "NO_ENGINE",
});

// "Eddy (German (Germany))" → "Eddy"
export function baseName(name) {
  return String(name || "").replace(/\s*\(.*$/, "").trim();
}

export function isNonstandard(voice) {
  return NONSTANDARD.has(baseName(voice && voice.name));
}

export function langKey(code) {
  const k = String(code || "").trim().toLowerCase().slice(0, 2);
  return Object.prototype.hasOwnProperty.call(SUPPORTED, k) ? k : null;
}

// Minimal deterministic detection, used only when the language is "auto"/empty.
export function detectLang(text) {
  const s = String(text || "");
  const letters = s.match(/\p{L}/gu) || [];
  if (letters.length === 0) return "en";
  const cyr = s.match(/[\u0400-\u04FF]/g) || [];
  if (cyr.length / letters.length > 0.3) return "ru";
  if (/[äöüßÄÖÜ]/.test(s)) return "de";
  return "en";
}

export function resolveLang(lang, text) {
  const k = langKey(lang);
  if (k) return k;
  const raw = String(lang || "").trim().toLowerCase();
  if (raw === "" || raw === "auto") return detectLang(text);
  return null; // explicit unsupported language (e.g. "pl")
}

export function localVoices(voices) {
  return (voices || []).filter((v) => v && v.localService === true);
}

export function voicesFor(voices, key) {
  if (!key) return [];
  return localVoices(voices).filter((v) => langKey(v.lang) === key);
}

// Voice selection: local only → manual preference (if still local) →
// preferred list → first standard local voice → null.
export function pickVoice(voices, key, prefs) {
  const candidates = voicesFor(voices, key);
  if (candidates.length === 0) return null;
  const wanted = prefs && prefs.voices ? prefs.voices[key] : null;
  if (wanted) {
    const manual = candidates.find((v) => v.name === wanted);
    if (manual) return manual;
  }
  for (const name of PREFERRED[key] || []) {
    const v = candidates.find((c) => c.name === name);
    if (v) return v;
  }
  return candidates.find((v) => !isNonstandard(v)) || null;
}

export function clampRate(rate) {
  const r = Number(rate);
  if (!Number.isFinite(r)) return RATE_DEFAULT;
  return Math.min(RATE_MAX, Math.max(RATE_MIN, Math.round(r * 10) / 10));
}

// Split into sentence fragments of at most `max` characters.
export function splitText(text, max = MAX_FRAGMENT) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?…]+[.!?…]*\s*/g) || [clean];
  const out = [];
  for (let s of sentences) {
    s = s.trim();
    while (s.length > max) {
      let cut = s.lastIndexOf(" ", max);
      if (cut <= 0) cut = max;
      out.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    if (s) out.push(s);
  }
  return out;
}

export function sanitizePrefs(raw, voices) {
  const out = { voices: { ru: null, de: null, en: null }, rate: RATE_DEFAULT };
  if (!raw || typeof raw !== "object") return out;
  out.rate = clampRate(raw.rate);
  const local = Array.isArray(voices) ? localVoices(voices) : null;
  for (const key of Object.keys(SUPPORTED)) {
    const name = raw.voices && typeof raw.voices[key] === "string" ? raw.voices[key] : null;
    if (!name) continue;
    if (local === null) { out.voices[key] = name; continue; }
    // A saved voice that is gone or not local (network) is dropped.
    if (local.some((v) => v.name === name && langKey(v.lang) === key)) out.voices[key] = name;
  }
  return out;
}

export async function loadPrefs(storage, voices) {
  try {
    const got = storage ? await storage.get(PREFS_KEY) : null;
    return sanitizePrefs(got ? got[PREFS_KEY] : null, voices);
  } catch {
    return sanitizePrefs(null, voices);
  }
}

export async function savePrefs(storage, prefs) {
  const clean = sanitizePrefs(prefs, null);
  if (storage) await storage.set({ [PREFS_KEY]: clean });
  return clean;
}

// ──────────── Player ────────────
export function createTts({
  engine,
  makeUtterance,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  voicesTimeoutMs = 1500,
} = {}) {
  let state = engine ? "idle" : "error";
  let error = engine ? null : ERR.NO_ENGINE;
  let text = "";
  let key = null;
  let fragments = [];
  let index = 0;
  let session = 0;
  let voice = null;
  let prefs = sanitizePrefs(null, null);
  const listeners = new Set();

  const snapshot = () => ({
    state, error, key, index, total: fragments.length, hasText: fragments.length > 0,
    voice: voice ? voice.name : null,
  });
  const emit = () => { const s = snapshot(); for (const cb of listeners) cb(s); };
  const set = (st, err = null) => { state = st; error = err; emit(); };

  function cancelEngine() {
    session += 1; // invalidates callbacks of any utterance still in flight
    if (engine) { try { engine.cancel(); } catch { /* ignore */ } }
  }

  // Resolve as soon as a suitable LOCAL voice for `k` exists, or at timeout.
  function waitForVoices(k) {
    const list = () => engine.getVoices() || [];
    if (pickVoice(list(), k, prefs) || typeof engine.addEventListener !== "function") {
      return Promise.resolve(list());
    }
    return new Promise((resolve) => {
      let timer = null;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer !== null) clearTimer(timer);
        engine.removeEventListener("voiceschanged", onChange);
        resolve(list());
      };
      const onChange = () => { if (pickVoice(list(), k, prefs)) finish(); };
      engine.addEventListener("voiceschanged", onChange);
      timer = setTimer(finish, voicesTimeoutMs);
    });
  }

  function speakFrom(i, s) {
    if (s !== session || i >= fragments.length) return;
    let settled = false; // one outcome per fragment (onerror and onend may both fire)
    let u;
    try {
      u = makeUtterance(fragments[i]);
      u.voice = voice;
      u.lang = voice.lang;
      u.rate = prefs.rate;
      u.onend = () => {
        if (settled || s !== session) return; // stale: stopped, paused, replayed, new text
        settled = true;
        index = i + 1;
        if (index < fragments.length) { emit(); speakFrom(index, s); }
        else { index = 0; set("idle"); }
      };
      u.onerror = (ev) => {
        if (settled || s !== session) return;
        settled = true;
        const code = ev && ev.error;
        session += 1; // the active session is over either way
        index = 0;
        if (code === "interrupted" || code === "canceled") set("idle"); // external cancel
        else set("error", ERR.ENGINE_ERROR);
      };
      engine.speak(u);
    } catch {
      if (s !== session) return;
      settled = true;
      session += 1;
      try { engine.cancel(); } catch { /* ignore */ }
      index = 0;
      set("error", ERR.ENGINE_ERROR);
    }
  }

  async function start(fromIndex) {
    cancelEngine();
    const s = session;
    index = fromIndex;
    set("speaking");
    const voices = await waitForVoices(key);
    if (s !== session) return; // stopped or replaced while waiting for voices
    voice = pickVoice(voices, key, prefs);
    if (!voice) { index = 0; set("error", ERR.NO_LOCAL_VOICE); return; }
    emit();
    speakFrom(index, s);
  }

  return {
    getState: snapshot,
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },

    // Prepare text without speaking (no autoplay). Stops anything in flight.
    load(newText, lang) {
      cancelEngine();
      text = String(newText || "");
      fragments = splitText(text);
      index = 0;
      voice = null;
      if (!engine) { set("error", ERR.NO_ENGINE); return; }
      key = resolveLang(lang, text);
      if (!key) { set("error", ERR.UNSUPPORTED_LANG); return; }
      set("idle");
    },

    // No-op while speaking or paused (no overlap). Allowed from idle and
    // from NO_LOCAL_VOICE / ENGINE_ERROR (retry).
    async play() {
      if (!engine || fragments.length === 0 || !key) return;
      if (state === "speaking" || state === "paused") return;
      if (state === "error" && error === ERR.UNSUPPORTED_LANG) return;
      await start(0);
    },

    pause() {
      if (state !== "speaking") return;
      cancelEngine();
      set("paused");
    },

    // MVP: resumes from the START of the current fragment.
    async resume() {
      if (state !== "paused") return;
      await start(index);
    },

    togglePause() {
      if (state === "speaking") return this.pause();
      if (state === "paused") return this.resume();
      return undefined;
    },

    stop() {
      cancelEngine();
      index = 0;
      if (state === "speaking" || state === "paused") set("idle");
      else if (state === "error" && error === ERR.ENGINE_ERROR) set("idle");
    },

    // Cancel and restart from the first fragment.
    async replay() {
      if (!engine || fragments.length === 0 || !key) return;
      if (state === "error" && error === ERR.UNSUPPORTED_LANG) return;
      await start(0);
    },

    clear() {
      cancelEngine();
      text = ""; fragments = []; index = 0; key = null; voice = null;
      if (engine) set("idle"); else set("error", ERR.NO_ENGINE);
    },

    setPrefs(next) { prefs = sanitizePrefs(next, null); emit(); },
    getPrefs() { return prefs; },
    voices() { return engine ? engine.getVoices() || [] : []; },
  };
}
