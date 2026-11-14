// src/lib/voice-flow.js — Solar Side · one voice utterance (CONVERSATION-R0)
//
//   idle → requesting → recording ─Stop / limit→ transcribing (/v1/stt)
//        → translating (existing Translate R1 via the injected translate())
//        → done
//   Cancel / panel close / History / Settings → idle (everything released)
//   any failure → error(code)
//
// Stop  = finish the utterance and PROCESS it (STT → translate).
// Cancel = DISCARD it: recorder released, STT request aborted, a translation
//          in flight made stale through the injected cancelTranslate().
// Each utterance owns a token; an answer for an older token is ignored.

import { VoiceError, VOICE_LIMITS } from "./voice-recorder.js";

export const VOICE_STATES = Object.freeze({
  IDLE: "idle",
  REQUESTING: "requesting",
  RECORDING: "recording",
  TRANSCRIBING: "transcribing",
  TRANSLATING: "translating",
  DONE: "done",
  ERROR: "error",
});

export const VOICE_MESSAGES = Object.freeze({
  requesting: "Запрашиваю доступ к микрофону…",
  recording: "Слушаю… нажмите «Стоп», когда закончите",
  transcribing: "Распознаю речь…",
  translating: "Перевожу…",
  done: "",
  cancelled: "Отменено",
  limit_time: "Достигнут лимит 60 секунд — запись остановлена",
  limit_size: "Достигнут лимит размера — запись остановлена",
  permission_denied: "Нет доступа к микрофону. Разрешите микрофон для Solar Side в настройках Chrome.",
  no_device: "Микрофон не найден",
  device_busy: "Микрофон занят другим приложением",
  device_lost: "Микрофон отключён во время записи",
  unsupported_format: "Этот браузер не поддерживает запись WebM/Opus",
  recorder_error: "Ошибка записи звука",
  too_short: "Слишком короткая запись — говорите дольше",
  empty_transcript: "Ничего не распознано",
  same_language: "Исходный и целевой язык совпадают",
  too_large: "Запись слишком большая",
  network: "Solar Core недоступен",
  auth: "Неверный API key (Settings)",
  rate_limit: "Слишком много запросов — подождите минуту",
  stt_disabled: "Распознавание речи не настроено в Solar Core",
  stt_timeout: "Распознавание заняло слишком долго",
  stt_provider: "Ошибка сервиса распознавания",
  bad_audio: "Сервер не принял запись",
  busy: "Запись уже идёт",
  unknown: "Неизвестная ошибка",
});

export function mapSttError(err) {
  if (err instanceof VoiceError) return err.code;
  if (err && err.name === "AbortError") return "cancelled";
  const status = err && typeof err.status === "number" ? err.status : -1;
  if (status === 0) return "network";
  if (status === 401) return "auth";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limit";
  if (status === 503) return "stt_disabled";
  if (status === 504) return "stt_timeout";
  if (status === 502) return "stt_provider";
  if (status === 400 || status === 422) return "bad_audio";
  return "unknown";
}

export function createVoiceFlow({
  recorder,
  transcribe,                 // (blob, { language, signal }) → { text }
  translate,                  // (text) → Promise (existing Translate R1 flow)
  cancelTranslate = () => {}, // makes a translation in flight stale
  getDirection,               // () → { source, target }
  onState = () => {},
  minMs = VOICE_LIMITS.minMs,
  makeAbortController = () => new AbortController(),
}) {
  let state = VOICE_STATES.IDLE;
  let token = 0;
  let abort = null;
  let finishing = 0; // token whose utterance is already being finished (Stop or limit)

  function set(next, info = {}) {
    state = next;
    onState(next, info);
  }
  const isCurrent = (t) => t === token;

  async function processUtterance(t, result, notice) {
    if (!isCurrent(t)) return;
    if (!result) return; // released by an error/cancel path that already reported
    if (result.durationMs < minMs || !result.blob || !result.blob.size) {
      set(VOICE_STATES.ERROR, { code: "too_short" });
      return;
    }
    const dir = getDirection();
    const language = dir && dir.source && dir.source !== "auto" ? dir.source : undefined;
    abort = makeAbortController();
    set(VOICE_STATES.TRANSCRIBING, { notice });
    let text = "";
    try {
      const resp = await transcribe(result.blob, { language, signal: abort.signal });
      if (!isCurrent(t)) return;
      text = String((resp && resp.text) || "").trim();
    } catch (e) {
      if (!isCurrent(t)) return;
      const code = mapSttError(e);
      if (code === "cancelled") return;
      set(VOICE_STATES.ERROR, { code });
      return;
    } finally {
      if (isCurrent(t)) abort = null;
    }
    if (!text) {
      set(VOICE_STATES.ERROR, { code: "empty_transcript" });
      return;
    }
    set(VOICE_STATES.TRANSLATING, { transcript: text });
    try {
      await translate(text);
    } catch (e) {
      if (!isCurrent(t)) return;
      set(VOICE_STATES.ERROR, { code: mapSttError(e), transcript: text });
      return;
    }
    if (isCurrent(t)) set(VOICE_STATES.DONE, { transcript: text });
  }

  function onRecorderEvent(ev) {
    if (!ev) return;
    const t = token;
    if (ev.type === "autostop" && state === VOICE_STATES.RECORDING && finishing !== t) {
      finishing = t;
      Promise.resolve(ev.result).then((r) => processUtterance(t, r, ev.reason));
    } else if (ev.type === "error" && (state === VOICE_STATES.RECORDING || state === VOICE_STATES.REQUESTING)) {
      token += 1;
      set(VOICE_STATES.ERROR, { code: ev.code });
    } else if (ev.type === "tick" && state === VOICE_STATES.RECORDING) {
      onState(state, { tick: true, ms: ev.ms, bytes: ev.bytes });
    }
  }

  async function start({ deviceId } = {}) {
    if (state === VOICE_STATES.REQUESTING || state === VOICE_STATES.RECORDING
        || state === VOICE_STATES.TRANSCRIBING || state === VOICE_STATES.TRANSLATING) return false;
    const t = ++token;
    set(VOICE_STATES.REQUESTING);
    try {
      const r = await recorder.start({ deviceId });
      if (!isCurrent(t) || (r && r.cancelled)) return false;
    } catch (e) {
      if (!isCurrent(t)) return false;
      set(VOICE_STATES.ERROR, { code: mapSttError(e) });
      return false;
    }
    set(VOICE_STATES.RECORDING, { ms: 0, bytes: 0 });
    return true;
  }

  async function stop() {
    if (state !== VOICE_STATES.RECORDING || finishing === token) return;
    const t = token;
    finishing = t;
    const result = await recorder.stop();
    await processUtterance(t, result, "stop");
  }

  function cancel(reason = "cancelled") {
    const wasTranslating = state === VOICE_STATES.TRANSLATING;
    const active = state !== VOICE_STATES.IDLE && state !== VOICE_STATES.DONE && state !== VOICE_STATES.ERROR;
    token += 1;
    recorder.cancel(reason);
    if (abort) { try { abort.abort(); } catch { /* ignore */ } abort = null; }
    if (wasTranslating) cancelTranslate(reason);
    if (active) set(VOICE_STATES.IDLE, { code: "cancelled", reason });
  }

  return { start, stop, cancel, state: () => state, onRecorderEvent };
}
