// src/lib/voice-recorder.js — Solar Side · microphone capture (CONVERSATION-R0)
//
// One utterance at a time: Start → Stop (process) or Cancel (discard).
// Every way out — Stop, Cancel, recorder error, permission refusal, device
// loss, panel close, time/size limit, a getUserMedia promise that resolves
// after Cancel — goes through release(), which stops ALL MediaStream tracks,
// detaches every handler and clears every timer. release() is idempotent.
// Audio is kept in memory only (Blob); nothing is persisted here.
// Dependencies are injected so the module runs under node:test without a browser.

export const VOICE_LIMITS = Object.freeze({
  maxMs: 60_000,
  maxBytes: Math.floor(1.8 * 1024 * 1024),
  minMs: 500,
  timesliceMs: 1000,
  bitsPerSecond: 32_000,
  stopGraceMs: 2000,
});

export const MIME_CANDIDATES = Object.freeze(["audio/webm;codecs=opus", "audio/ogg;codecs=opus"]);

export class VoiceError extends Error {
  constructor(code, cause) {
    super(code);
    this.name = "VoiceError";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

export function pickMimeType(MediaRecorderCtor) {
  const ok = MediaRecorderCtor && typeof MediaRecorderCtor.isTypeSupported === "function";
  if (!ok) return null;
  for (const m of MIME_CANDIDATES) if (MediaRecorderCtor.isTypeSupported(m)) return m;
  return null;
}

export function mapMediaError(err) {
  const name = err && err.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "permission_denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return "no_device";
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return "device_busy";
  return "unknown";
}

export function createVoiceRecorder({
  mediaDevices,
  MediaRecorderCtor,
  BlobCtor = globalThis.Blob,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  limits = VOICE_LIMITS,
  onEvent = () => {},
} = {}) {
  let state = "idle"; // idle | requesting | recording | stopping
  let seq = 0;
  let stream = null;
  let recorder = null;
  let chunks = [];
  let bytes = 0;
  let startedAt = 0;
  let mimeType = null;
  let timeTimer = null;
  let graceTimer = null;
  let pendingStop = null; // { resolve, reason }
  const live = new Set(); // every track ever handed to us and not yet stopped

  function stopTracks(s) {
    if (!s || typeof s.getTracks !== "function") return;
    for (const t of s.getTracks()) {
      try { t.onended = null; } catch { /* ignore */ }
      try { t.stop(); } catch { /* ignore */ }
      live.delete(t);
    }
  }

  function release(reason, { keepChunks = false } = {}) {
    if (timeTimer !== null) { clearTimer(timeTimer); timeTimer = null; }
    if (graceTimer !== null) { clearTimer(graceTimer); graceTimer = null; }
    const r = recorder;
    recorder = null;
    if (r) {
      r.ondataavailable = null;
      r.onerror = null;
      r.onstop = null;
      try { if (r.state !== "inactive") r.stop(); } catch { /* ignore */ }
    }
    stopTracks(stream);
    stream = null;
    if (!keepChunks) { chunks = []; bytes = 0; }
    state = "idle";
    return reason;
  }

  function finish(reason) {
    // Build the utterance from what was captured, then release everything.
    const durationMs = Math.max(0, now() - startedAt);
    const blob = new BlobCtor(chunks, { type: mimeType || "audio/webm" });
    const result = { blob, mimeType, durationMs, bytes, reason };
    release(reason);
    const p = pendingStop;
    pendingStop = null;
    if (p) p.resolve(result);
    return result;
  }

  function beginStop(reason) {
    if (state !== "recording") return pendingStop ? pendingStop.promise : Promise.resolve(null);
    state = "stopping";
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    pendingStop = { resolve, promise, reason };
    const r = recorder;
    r.onstop = () => finish(reason);
    graceTimer = setTimer(() => { graceTimer = null; if (pendingStop) finish(reason); }, limits.stopGraceMs);
    try { r.stop(); } catch { finish(reason); }
    return promise;
  }

  function fail(code, cause) {
    release(code);
    const p = pendingStop;
    pendingStop = null;
    if (p) p.resolve(null);
    onEvent({ type: "error", code, cause });
  }

  async function start({ deviceId } = {}) {
    if (state !== "idle") throw new VoiceError("busy");
    const my = ++seq;
    state = "requesting";
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      state = "idle";
      throw new VoiceError("no_device");
    }
    const audio = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    };
    let s;
    try {
      s = await mediaDevices.getUserMedia({ audio });
    } catch (e) {
      if (my !== seq) return { cancelled: true };
      state = "idle";
      throw new VoiceError(mapMediaError(e), e);
    }
    if (s && typeof s.getTracks === "function") for (const t of s.getTracks()) live.add(t);
    if (my !== seq || state !== "requesting") {
      stopTracks(s); // late stream after Cancel / panel close: release at once
      return { cancelled: true };
    }
    stream = s;
    mimeType = pickMimeType(MediaRecorderCtor);
    if (!mimeType) {
      release("unsupported_format");
      throw new VoiceError("unsupported_format");
    }
    try {
      recorder = new MediaRecorderCtor(stream, { mimeType, audioBitsPerSecond: limits.bitsPerSecond });
    } catch (e) {
      release("recorder_error");
      throw new VoiceError("recorder_error", e);
    }
    chunks = [];
    bytes = 0;
    recorder.ondataavailable = (ev) => {
      if (!ev || !ev.data || !ev.data.size) return;
      chunks.push(ev.data);
      bytes += ev.data.size;
      onEvent({ type: "tick", ms: Math.max(0, now() - startedAt), bytes });
      if (state === "recording" && bytes >= limits.maxBytes) {
        onEvent({ type: "autostop", reason: "limit_size", result: beginStop("limit_size") });
      }
    };
    recorder.onerror = (ev) => fail("recorder_error", ev && ev.error);
    for (const t of stream.getTracks()) {
      t.onended = () => { if (state === "recording" || state === "stopping") fail("device_lost"); };
    }
    startedAt = now();
    try {
      recorder.start(limits.timesliceMs);
    } catch (e) {
      release("recorder_error");
      throw new VoiceError("recorder_error", e);
    }
    state = "recording";
    timeTimer = setTimer(() => {
      timeTimer = null;
      if (state === "recording") onEvent({ type: "autostop", reason: "limit_time", result: beginStop("limit_time") });
    }, limits.maxMs);
    return { cancelled: false, mimeType };
  }

  // Stop: finish the utterance and hand it over (final chunk included).
  function stop() { return beginStop("stop"); }

  // Cancel: discard everything, release at once. Safe in every state.
  function cancel(reason = "cancel") {
    seq += 1; // a getUserMedia still pending becomes stale
    const p = pendingStop;
    pendingStop = null;
    release(reason);
    if (p) p.resolve(null);
  }

  return {
    start,
    stop,
    cancel,
    state: () => state,
    liveTracks: () => live.size,
    elapsedMs: () => (state === "recording" || state === "stopping" ? Math.max(0, now() - startedAt) : 0),
  };
}
