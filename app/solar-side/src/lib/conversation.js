// src/lib/conversation.js — CONVERSATION LIVE L1 (CL-07 D1–D7, L1 scope only)
// One vertical feed of utterances for two sides (A = me, B = partner), ONE
// microphone (shared recorder), STT → entry → automatic translation (D1, can be
// switched off) via the injected translate() (/v1/translate-air, ≤ 1200 chars).
// Entries keep speaking order (placeholder created when the recording ends).
// Session memory only. Pure logic: no DOM. Recorder = lib/voice-recorder.js.
import { VOICE_LIMITS } from "./voice-recorder.js";
import { mapSttError, VOICE_MESSAGES } from "./voice-flow.js";

export const CONV_SIDES = Object.freeze(["a", "b"]);
export const CONV_MAX_CHARS = 1200;        // /v1/translate-air input limit (VF)
export const CONV_FEED_HINT = 4000;        // D4: hint
export const CONV_FEED_LIMIT = 5000;       // D4: offer full screen (never blocks recording)
export const CONV_SRC_AUTO = "auto";
// sttHint: /v1/stt accepts a language hint only for ru/de/en; others use auto-detect.
export const CONV_LANGS = Object.freeze([
  { code: "ru", label: "Русский", sttHint: true },
  { code: "de", label: "Deutsch", sttHint: true },
  { code: "en", label: "English", sttHint: true },
  { code: "pl", label: "Polski", sttHint: false },
  { code: "lt", label: "Lietuvių", sttHint: false },
]);
const CODES = new Set(CONV_LANGS.map((l) => l.code));
export const CONV_DEFAULTS = Object.freeze({ a: { src: "ru", tgt: "de" }, b: { src: CONV_SRC_AUTO, tgt: "ru" } });

export const CONV_MESSAGES = Object.freeze({
  ...VOICE_MESSAGES,
  not_started: "Запись не началась",
  stt_unavailable: "Этот Solar Core не поддерживает распознавание речи (нет /v1/stt) — проверьте Core URL в настройках",
  empty_original: "Нет текста для перевода",
  too_long: `Текст длиннее ${CONV_MAX_CHARS} символов — сократите и переведите вручную`,
  provider: "Ошибка сервиса перевода — текст сохранён, нажмите «Перевести»",
  bad_request: "Сервер не принял текст",
  stale: "Текст изменён — нажмите «Перевести» ещё раз",
});

export function sttLanguage(code) {
  const l = CONV_LANGS.find((x) => x.code === code);
  return l && l.sttHint ? code : undefined;
}

// Rough script-based estimate, shown as «≈ xx» only (D6): never treated as fact.
export function estimateLang(text) {
  const s = String(text || "");
  const letters = s.match(/\p{L}/gu) || [];
  if (!letters.length) return "";
  const cyr = (s.match(/[\u0400-\u04FF]/g) || []).length;
  if (cyr / letters.length > 0.3) return "ru";
  if (/[ąćęłńśźż]/i.test(s)) return "pl";
  if (/[čėįšųūž]/i.test(s)) return "lt";
  if (/[äöüß]/i.test(s)) return "de";
  return "en";
}

export function mapConvSttError(err) {
  const status = err && typeof err.status === "number" ? err.status : -1;
  if (status === 404) return "stt_unavailable";
  return mapSttError(err);
}

export function mapTranslateError(err) {
  if (err && err.name === "AbortError") return "cancelled";
  const status = err && typeof err.status === "number" ? err.status : -1;
  if (status === 0) return "network";
  if (status === 401) return "auth";
  if (status === 422) return "too_long";
  if (status === 429) return "rate_limit";
  if (status === 400) return "bad_request";
  if (status >= 500) return "provider";
  return "unknown";
}

// Free STT gate (CL-05 R4): authorised POST /v1/stt with an EMPTY body is rejected with
// 400 STT_EMPTY_AUDIO before any provider call. Proves route + auth + validation only.
export async function probeStt({ baseUrl, apiKey, fetchImpl = globalThis.fetch }) {
  const url = String(baseUrl || "").replace(/\/+$/, "") + "/v1/stt";
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "X-API-Key": apiKey || "", "Content-Type": "multipart/form-data; boundary=x" },
      body: "",
    });
  } catch {
    return { ok: false, code: "network" };
  }
  let code = "";
  try { const j = await res.json(); code = (j && (j.error || (j.detail && j.detail.error))) || ""; } catch { /* no body */ }
  if (res.status === 400 && code === "STT_EMPTY_AUDIO") return { ok: true, code: "ok" };
  if (res.status === 404) return { ok: false, code: "stt_unavailable" };
  if (res.status === 401) return { ok: false, code: "auth" };
  if (res.status === 503) return { ok: false, code: "stt_disabled" };
  return { ok: false, code: "unknown" };
}

export function createConversation({
  recorder,                   // lib/voice-recorder.js instance (shared, one microphone)
  transcribe,                 // (blob, { language, signal }) → { text }
  translate,                  // ({ text, targetLanguage, signal }) → { translation, provider, model }
  onChange = () => {},        // (view) after every change
  getDeviceId = () => undefined,  // (side) → deviceId | undefined   (D5)
  beforeRecord = () => {},    // e.g. stop TTS so it is not recorded
  makeAbortController = () => new AbortController(),
  minMs = VOICE_LIMITS.minMs,
  defaults = CONV_DEFAULTS,
  autoTranslate = true,       // D1
  now = () => Date.now(),
}) {
  const sides = {};
  for (const s of CONV_SIDES) {
    sides[s] = { src: defaults[s].src, tgt: defaults[s].tgt, phase: "idle", ms: 0, msg: "", err: false, sttTok: 0, finishing: 0 };
  }
  const entries = [];          // speaking order
  let nextId = 1;
  let active = null;           // side that holds the microphone (requesting | recording)
  let auto = !!autoTranslate;
  const sttAborts = new Set();

  const entryView = (e) => ({
    id: e.id, side: e.side, ts: e.ts, status: e.status, original: e.original, rev: e.rev,
    src: e.src, tgt: e.tgt, langEst: e.langEst, translation: e.translation, provider: e.provider, model: e.model,
    stale: e.stale, translating: e.translating, msg: e.msg, err: e.err,
    canTranslate: e.status === "ready" && !e.translating && !!e.original.trim() && e.original.length <= CONV_MAX_CHARS,
  });
  const totalChars = () => entries.reduce((n, e) => n + e.original.length + e.translation.length, 0);
  function view() {
    const sv = {};
    for (const s of CONV_SIDES) { const x = sides[s]; sv[s] = { src: x.src, tgt: x.tgt, phase: x.phase, ms: x.ms, msg: x.msg, err: x.err, micActive: active === s }; }
    const chars = totalChars();
    return {
      auto, active, sides: sv, entries: entries.map(entryView), chars,
      feedHint: chars >= CONV_FEED_HINT, feedFull: chars >= CONV_FEED_LIMIT,
    };
  }
  const emit = () => onChange(view());
  const sideSay = (s, code, isErr = false) => { sides[s].msg = code ? (CONV_MESSAGES[code] || CONV_MESSAGES.unknown) : ""; sides[s].err = isErr; };
  const byId = (id) => entries.find((e) => e.id === id);

  async function translateEntry(id) {
    const e = byId(id);
    if (!e || e.status !== "ready") return;
    const text = e.original.trim();
    e.msg = ""; e.err = false;
    if (!text) { e.msg = CONV_MESSAGES.empty_original; e.err = true; emit(); return; }
    if (e.original.length > CONV_MAX_CHARS) { e.msg = CONV_MESSAGES.too_long; e.err = true; emit(); return; }
    if (e.src !== CONV_SRC_AUTO && e.src === e.tgt) { e.msg = CONV_MESSAGES.same_language; e.err = true; emit(); return; }
    const snap = { rev: e.rev, tgt: e.tgt };
    const seq = ++e.trSeq;
    if (e.trAbort) { try { e.trAbort.abort(); } catch { /* ignore */ } }
    const ab = makeAbortController();
    e.trAbort = ab; e.translating = true; emit();
    let resp;
    try {
      resp = await translate({ text, targetLanguage: snap.tgt, signal: ab.signal });
    } catch (err) {
      if (seq !== e.trSeq) return;      // superseded or cancelled: never an error message
      e.translating = false; e.trAbort = null;
      const code = mapTranslateError(err);
      if (code !== "cancelled") { e.msg = CONV_MESSAGES[code] || CONV_MESSAGES.unknown; e.err = true; }
      emit();
      return;
    }
    if (seq !== e.trSeq) return;        // a newer request owns this entry
    e.translating = false; e.trAbort = null;
    e.translation = String((resp && resp.translation) || "").trim();
    e.provider = (resp && resp.provider) || ""; e.model = (resp && resp.model) || "";
    e.stale = e.rev !== snap.rev || e.tgt !== snap.tgt;
    e.msg = e.stale ? CONV_MESSAGES.stale : ""; e.err = false;
    emit();
  }

  async function processResult(s, tok, res, notice) {
    const x = sides[s];
    if (tok !== x.sttTok || x.finishing === tok) return; // stale or already handled (Stop + limit)
    x.finishing = tok;
    if (!res) { x.phase = "idle"; emit(); return; }
    if ((res.durationMs || 0) < minMs) { x.phase = "idle"; sideSay(s, "too_short", true); emit(); return; }
    // placeholder keeps speaking order even when STT results come back out of order
    const e = {
      id: nextId++, side: s, ts: now(), status: "transcribing", original: "", rev: 0,
      src: x.src, tgt: x.tgt, langEst: "", translation: "", provider: "", model: "",
      stale: false, translating: false, msg: "", err: false, trSeq: 0, trAbort: null,
    };
    entries.push(e);
    x.phase = "idle";
    sideSay(s, notice === "limit_time" || notice === "limit_size" ? notice : "");
    emit();
    const ab = makeAbortController();
    sttAborts.add(ab);
    let out;
    try {
      out = await transcribe(res.blob, { language: sttLanguage(e.src), signal: ab.signal });
    } catch (err) {
      sttAborts.delete(ab);
      const i = entries.indexOf(e);
      if (i < 0) return;                 // removed by destroy
      entries.splice(i, 1);
      const code = mapConvSttError(err);
      sideSay(s, code === "cancelled" ? "cancelled" : code, code !== "cancelled");
      emit();
      return;
    }
    sttAborts.delete(ab);
    if (entries.indexOf(e) < 0) return;
    const text = String((out && out.text) || "").trim();
    if (!text) { entries.splice(entries.indexOf(e), 1); sideSay(s, "empty_transcript", true); emit(); return; }
    e.original = text; e.rev = 1; e.status = "ready";
    e.langEst = e.src === CONV_SRC_AUTO ? estimateLang(text) : "";
    emit();
    if (auto) await translateEntry(e.id);
  }

  async function finalize(s) {
    const x = sides[s];
    if (active !== s) return;
    if (x.phase === "requesting") {
      recorder.cancel("switch");
      active = null; x.sttTok += 1; x.phase = "idle"; sideSay(s, "not_started"); emit();
      return;
    }
    const tok = x.sttTok;
    const res = await recorder.stop();
    if (active === s) active = null;
    processResult(s, tok, res, res && res.reason); // not awaited: STT continues while the other side records
  }

  async function startRecording(s) {
    const x = sides[s];
    if (!x || active === s) return false;
    if (active) await finalize(active);
    if (active || recorder.state() !== "idle") { sideSay(s, "busy", true); emit(); return false; }
    beforeRecord();
    active = s;
    const tok = ++x.sttTok;
    x.phase = "requesting"; x.ms = 0; sideSay(s, "requesting"); emit();
    let r;
    try {
      r = await recorder.start({ deviceId: getDeviceId(s) || undefined });
    } catch (err) {
      if (tok !== x.sttTok) return false;
      if (active === s) active = null;
      x.phase = "idle"; sideSay(s, mapConvSttError(err), true); emit();
      return false;
    }
    if (tok !== x.sttTok || (r && r.cancelled)) {
      if (active === s && tok === x.sttTok) { active = null; x.phase = "idle"; emit(); }
      return false;
    }
    x.phase = "recording"; sideSay(s, "recording"); emit();
    return true;
  }

  function stop(s) { return active === s && sides[s].phase === "recording" ? finalize(s) : Promise.resolve(); }

  function cancel(s) {
    const x = sides[s];
    if (active !== s) return;
    recorder.cancel("cancel"); active = null;
    x.sttTok += 1; x.phase = "idle"; sideSay(s, "cancelled"); emit();
  }

  function onRecorderEvent(ev) {
    const s = active;
    if (!s || !ev) return;
    const x = sides[s];
    if (ev.type === "tick") { x.ms = ev.ms || 0; emit(); return; }
    if (ev.type === "autostop") {
      const tok = x.sttTok;
      Promise.resolve(ev.result).then((res) => { if (active === s) active = null; processResult(s, tok, res, ev.reason); });
      return;
    }
    if (ev.type === "error") {
      active = null; x.sttTok += 1; x.phase = "idle"; sideSay(s, ev.code || "recorder_error", true); emit();
    }
  }

  function editEntry(id, text) {
    const e = byId(id);
    if (!e || e.status !== "ready") return false;
    const t = String(text ?? "");
    if (t === e.original) return true;
    e.original = t; e.rev += 1;
    if (e.translation) { e.stale = true; e.msg = CONV_MESSAGES.stale; }
    if (e.src === CONV_SRC_AUTO) e.langEst = estimateLang(t);
    emit();
    return true;
  }

  function setLangs(s, { src, tgt } = {}) {   // NEXT utterances of that side + a manual «Перевести» (QA-01)
    const x = sides[s];
    if (!x) return;
    if (src && (src === CONV_SRC_AUTO || CODES.has(src))) x.src = src;
    if (tgt && CODES.has(tgt)) x.tgt = tgt;
    emit();
  }

  function setAuto(on) { auto = !!on; emit(); }

  function leave() { return active ? finalize(active) : Promise.resolve(); }   // keep usable audio
  function destroy() {                                                         // panel closing
    if (active) { recorder.cancel("panel_closed"); active = null; }
    for (const s of CONV_SIDES) { sides[s].sttTok += 1; sides[s].phase = "idle"; }
    for (const ab of sttAborts) { try { ab.abort(); } catch { /* ignore */ } }
    sttAborts.clear();
    for (const e of entries) { e.trSeq += 1; if (e.trAbort) { try { e.trAbort.abort(); } catch { /* ignore */ } } e.translating = false; }
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].status === "transcribing") entries.splice(i, 1);
  }

  // QA-01: a MANUAL (re)translation uses the side's CURRENT target language, so a language
  // changed after the utterance is honoured; the automatic translation right after STT keeps
  // the language that was selected when the utterance was recorded.
  function retranslateEntry(id) {
    const e = byId(id);
    if (e && e.status === "ready" && sides[e.side]) e.tgt = sides[e.side].tgt;
    return translateEntry(id);
  }

  return {
    startRecording, stop, cancel, editEntry, translateEntry: retranslateEntry, setLangs, setAuto,
    onRecorderEvent, leave, destroy, view, activeSide: () => active,
  };
}

// Plain-text transcript for «⧉ Диалог» and the full-screen view.
export function transcriptText(entries, titles = { a: "Я", b: "Собеседник" }) {
  const lines = [];
  for (const e of entries) {
    if (e.status !== "ready") continue;
    const lang = e.src === CONV_SRC_AUTO ? (e.langEst ? `≈${e.langEst}` : "auto") : e.src;
    lines.push(`${titles[e.side] || e.side} (${lang} → ${e.tgt}): ${e.original}`);
    lines.push(e.translation ? `  → ${e.translation}${e.stale ? " (устарел)" : ""}` : "  → (не переведено)");
  }
  return lines.join("\n");
}
