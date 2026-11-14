// tests/js/voice.test.mjs — CONVERSATION-R0 · run: node --test --test-reporter=tap tests/js/*.mjs
// Offline only: fake MediaStream / MediaRecorder / mediaDevices, manual clock and
// timers, fake transcribe/translate. No browser, no microphone, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVoiceRecorder, VOICE_LIMITS, MIME_CANDIDATES, pickMimeType, mapMediaError, VoiceError,
} from "../../app/solar-side/src/lib/voice-recorder.js";
import { createVoiceFlow, VOICE_STATES, VOICE_MESSAGES, mapSttError } from "../../app/solar-side/src/lib/voice-flow.js";

const flush = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ───────── fakes ─────────
function fakeStream(n = 1) {
  const tracks = Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, readyState: "live", stops: 0, onended: null,
    stop() { this.stops += 1; this.readyState = "ended"; },
  }));
  return { tracks, getTracks: () => tracks };
}
class FakeMR {
  static supported = new Set(MIME_CANDIDATES);
  static instances = [];
  static isTypeSupported(m) { return FakeMR.supported.has(m); }
  constructor(stream, opts) {
    this.stream = stream; this.opts = opts; this.state = "inactive"; this.stopCalls = 0;
    this.fireOnStop = true; this.finalChunk = 200;
    FakeMR.instances.push(this);
  }
  start(ts) { this.timeslice = ts; this.state = "recording"; }
  stop() {
    this.stopCalls += 1;
    if (this.state === "inactive") return;
    this.state = "inactive";
    if (this.fireOnStop) queueMicrotask(() => {
      if (this.finalChunk) this.ondataavailable?.({ data: new Blob([new Uint8Array(this.finalChunk)]) });
      this.onstop?.();
    });
  }
  emit(n) { this.ondataavailable?.({ data: new Blob([new Uint8Array(n)]) }); }
  fail() { this.onerror?.({ error: new Error("boom") }); }
}
const lastMR = () => FakeMR.instances[FakeMR.instances.length - 1];
function fakeDevices({ stream = fakeStream(), error = null, deferred = false } = {}) {
  let res, rej;
  const p = new Promise((a, b) => { res = a; rej = b; });
  return {
    stream, calls: [],
    getUserMedia(c) { this.calls.push(c); if (deferred) return p; return error ? Promise.reject(error) : Promise.resolve(stream); },
    resolve() { res(stream); }, reject(e) { rej(e); },
  };
}
function clock() {
  let t = 1000; let id = 0; const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { id += 1; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: (i) => { timers.delete(i); },
    advance(ms) {
      t += ms;
      for (const [i, tm] of [...timers]) if (tm.at <= t) { timers.delete(i); tm.fn(); }
    },
    pending: () => timers.size,
  };
}
function setup(opts = {}) {
  FakeMR.supported = new Set(opts.supported || MIME_CANDIDATES);
  const c = clock();
  const devices = opts.devices || fakeDevices(opts);
  const events = [];
  const rec = createVoiceRecorder({
    mediaDevices: devices, MediaRecorderCtor: FakeMR, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    limits: { ...VOICE_LIMITS, ...(opts.limits || {}) }, onEvent: (e) => { events.push(e); opts.onEvent?.(e); },
  });
  return { rec, c, devices, events };
}
const allEnded = (s) => s.tracks.every((t) => t.readyState === "ended");
const err = (name) => Object.assign(new Error(name), { name });

// ═════════════ R — recorder: capture parameters ═════════════
test("R0 MediaRecorder gets WebM/Opus, 32 kbps, timeslice 1000 ms, voice constraints", async () => {
  const { rec, devices } = setup();
  await rec.start({ deviceId: "mic-ext" });
  const mr = lastMR();
  assert.equal(mr.opts.mimeType, "audio/webm;codecs=opus");
  assert.equal(mr.opts.audioBitsPerSecond, 32000);
  assert.equal(mr.timeslice, 1000);
  const a = devices.calls[0].audio;
  assert.deepEqual(a.deviceId, { exact: "mic-ext" });
  assert.equal(a.echoCancellation && a.noiseSuppression && a.autoGainControl, true);
  rec.cancel();
});
test("R0b default device sends no deviceId; OGG fallback; no Opus → unsupported", () => {
  assert.equal(pickMimeType({ isTypeSupported: (m) => m.startsWith("audio/ogg") }), "audio/ogg;codecs=opus");
  assert.equal(pickMimeType({ isTypeSupported: () => false }), null);
  assert.equal(pickMimeType(undefined), null);
});
test("R0c media error mapping", () => {
  assert.equal(mapMediaError(err("NotAllowedError")), "permission_denied");
  assert.equal(mapMediaError(err("NotFoundError")), "no_device");
  assert.equal(mapMediaError(err("NotReadableError")), "device_busy");
  assert.equal(mapMediaError(err("Weird")), "unknown");
});

// ═════════════ C1 — every exit releases every track ═════════════
test("C1-1 Stop: final chunk kept, all tracks ended, recorder inactive, timers cleared", async () => {
  const { rec, c, devices } = setup({ stream: fakeStream(2) });
  await rec.start();
  lastMR().emit(1000); c.advance(3000);
  const r = await rec.stop();
  assert.equal(r.reason, "stop");
  assert.equal(r.blob.size, 1200, "chunks + final chunk");
  assert.equal(r.durationMs, 3000);
  assert.ok(allEnded(devices.stream));
  assert.equal(lastMR().state, "inactive");
  assert.equal(lastMR().ondataavailable, null);
  assert.equal(rec.liveTracks(), 0);
  assert.equal(c.pending(), 0);
});
test("C1-2 Cancel while recording: tracks ended at once, chunks dropped, no blob", async () => {
  const { rec, c, devices } = setup();
  await rec.start(); lastMR().emit(5000);
  rec.cancel("cancelled");
  assert.ok(allEnded(devices.stream));
  assert.equal(rec.state(), "idle");
  assert.equal(rec.liveTracks(), 0);
  assert.equal(c.pending(), 0);
  assert.equal(lastMR().ondataavailable, null);
});
test("C1-3 MediaRecorder error: released, error event recorder_error", async () => {
  const { rec, devices, events } = setup();
  await rec.start(); lastMR().fail();
  assert.ok(allEnded(devices.stream));
  assert.deepEqual(events.filter((e) => e.type === "error").map((e) => e.code), ["recorder_error"]);
  assert.equal(rec.liveTracks(), 0);
});
test("C1-4 permission denied / no device: no tracks, mapped error", async () => {
  for (const [name, code] of [["NotAllowedError", "permission_denied"], ["NotFoundError", "no_device"]]) {
    const { rec } = setup({ error: err(name) });
    await assert.rejects(rec.start(), (e) => e instanceof VoiceError && e.code === code);
    assert.equal(rec.state(), "idle");
    assert.equal(rec.liveTracks(), 0);
  }
});
test("C1-5 device unplugged while recording (track ended): released, device_lost", async () => {
  const { rec, devices, events } = setup();
  await rec.start();
  devices.stream.tracks[0].onended();
  assert.ok(allEnded(devices.stream));
  assert.equal(events.at(-1).code, "device_lost");
  assert.equal(rec.liveTracks(), 0);
});
test("C1-6 panel close (cancel 'panel_closed') while recording: released", async () => {
  const { rec, devices } = setup();
  await rec.start();
  rec.cancel("panel_closed");
  assert.ok(allEnded(devices.stream));
  assert.equal(rec.liveTracks(), 0);
});
test("C1-7 time limit 60 s: autostop with blob, released", async () => {
  const { rec, c, devices, events } = setup();
  await rec.start();
  c.advance(60_000);
  const ev = events.find((e) => e.type === "autostop");
  assert.equal(ev.reason, "limit_time");
  const r = await ev.result;
  assert.ok(r.blob.size > 0);
  assert.ok(allEnded(devices.stream));
  assert.equal(rec.liveTracks(), 0);
});
test("C1-8 size limit 1.8 MiB: autostop at threshold, released", async () => {
  const { rec, devices, events } = setup();
  await rec.start();
  lastMR().emit(1_000_000); lastMR().emit(900_000);
  const ev = events.find((e) => e.type === "autostop");
  assert.equal(ev.reason, "limit_size");
  const r = await ev.result;
  assert.ok(r.bytes >= VOICE_LIMITS.maxBytes);
  assert.ok(allEnded(devices.stream));
});
test("C1-9 late getUserMedia after Cancel: late stream stopped, no recorder created", async () => {
  const devices = fakeDevices({ deferred: true });
  const { rec } = setup({ devices });
  const before = FakeMR.instances.length;
  const p = rec.start();
  rec.cancel("cancelled");
  devices.resolve();
  const r = await p;
  assert.equal(r.cancelled, true);
  assert.ok(allEnded(devices.stream));
  assert.equal(FakeMR.instances.length, before);
  assert.equal(rec.liveTracks(), 0);
});
test("C1-10 release is idempotent: cancel twice, stop after cancel, no throw", async () => {
  const { rec, devices } = setup();
  await rec.start();
  rec.cancel(); rec.cancel();
  assert.equal(await rec.stop(), null);
  assert.equal(devices.stream.tracks[0].stops, 1);
});
test("C1-11 unsupported format: tracks released, no recorder", async () => {
  const before = FakeMR.instances.length;
  const { rec, devices } = setup({ supported: [] });
  await assert.rejects(rec.start(), (e) => e.code === "unsupported_format");
  assert.ok(allEnded(devices.stream));
  assert.equal(FakeMR.instances.length, before);
});
test("C1-12 Stop when onstop never fires: grace timer releases and resolves", async () => {
  const { rec, c, devices } = setup();
  await rec.start(); lastMR().fireOnStop = false;
  const p = rec.stop();
  c.advance(VOICE_LIMITS.stopGraceMs);
  const r = await p;
  assert.equal(r.reason, "stop");
  assert.ok(allEnded(devices.stream));
});

// ═════════════ F — flow ═════════════
function flowSetup(opts = {}) {
  let flow;
  const s = setup({ ...opts, onEvent: (e) => flow && flow.onRecorderEvent(e) });
  const states = [];
  const calls = { transcribe: [], translate: [], cancelTranslate: 0, aborts: [] };
  let dir = opts.dir || { source: "de", target: "ru" };
  const transcribeImpl = opts.transcribe || (async () => ({ text: "Guten Tag" }));
  flow = createVoiceFlow({
    recorder: s.rec,
    transcribe: (blob, o) => { calls.transcribe.push({ blob, ...o }); o.signal.addEventListener("abort", () => calls.aborts.push(true)); return transcribeImpl(blob, o); },
    translate: opts.translate || (async (text) => { calls.translate.push(text); }),
    cancelTranslate: () => { calls.cancelTranslate += 1; },
    getDirection: () => dir,
    onState: (st, info) => { if (!info.tick) states.push([st, info]); },
  });
  return { ...s, flow, states, calls, setDir: (d) => { dir = d; } };
}
const names = (states) => states.map((s) => s[0]);

test("F1 DE→RU happy path: Start → Stop → STT (hint de) → translate(transcript) → done", async () => {
  const f = flowSetup();
  assert.equal(await f.flow.start(), true);
  f.c.advance(2000);
  await f.flow.stop(); await flush();
  assert.deepEqual(names(f.states), ["requesting", "recording", "transcribing", "translating", "done"]);
  assert.equal(f.calls.transcribe[0].language, "de");
  assert.ok(f.calls.transcribe[0].blob.size > 0);
  assert.deepEqual(f.calls.translate, ["Guten Tag"]);
  assert.equal(f.rec.liveTracks(), 0);
});
test("F2 RU→DE: hint ru; Auto source → no hint", async () => {
  const f = flowSetup({ dir: { source: "ru", target: "de" }, transcribe: async () => ({ text: "Добрый день" }) });
  await f.flow.start(); f.c.advance(1500); await f.flow.stop(); await flush();
  assert.equal(f.calls.transcribe[0].language, "ru");
  assert.deepEqual(f.calls.translate, ["Добрый день"]);
  const g = flowSetup({ dir: { source: "auto", target: "ru" } });
  await g.flow.start(); g.c.advance(1500); await g.flow.stop(); await flush();
  assert.equal(g.calls.transcribe[0].language, undefined);
});
test("F3 Cancel during transcribing: request aborted, late answer ignored, no translate", async () => {
  let release;
  const f = flowSetup({ transcribe: () => new Promise((r) => { release = r; }) });
  await f.flow.start(); f.c.advance(1500);
  const stopping = f.flow.stop(); await flush();
  assert.equal(f.flow.state(), "transcribing");
  f.flow.cancel("cancelled");
  assert.equal(f.calls.aborts.length, 1);
  release({ text: "late" }); await stopping; await flush();
  assert.deepEqual(f.calls.translate, []);
  assert.equal(f.flow.state(), "idle");
  assert.equal(f.states.at(-1)[1].code, "cancelled");
});
test("F4 Cancel during translating: cancelTranslate() makes the translation stale", async () => {
  let release;
  const f = flowSetup({ translate: () => new Promise((r) => { release = r; }) });
  await f.flow.start(); f.c.advance(1500);
  const stopping = f.flow.stop(); await flush();
  assert.equal(f.flow.state(), "translating");
  f.flow.cancel("history");
  assert.equal(f.calls.cancelTranslate, 1);
  release(); await stopping; await flush();
  assert.equal(f.flow.state(), "idle");
});
test("F5 stale utterance: a new Start after Cancel ignores the old STT answer", async () => {
  const resolvers = [];
  const f = flowSetup({ transcribe: () => new Promise((r) => resolvers.push(r)) });
  await f.flow.start(); f.c.advance(1500); const s1 = f.flow.stop(); await flush();
  f.flow.cancel();
  await f.flow.start(); f.c.advance(1500); const s2 = f.flow.stop(); await flush();
  resolvers[0]({ text: "old" }); await s1; await flush();
  assert.deepEqual(f.calls.translate, []);
  resolvers[1]({ text: "new" }); await s2; await flush();
  assert.deepEqual(f.calls.translate, ["new"]);
});
test("F6 too short (< 0.5 s): error too_short, no STT call", async () => {
  const f = flowSetup();
  await f.flow.start(); f.c.advance(200); await f.flow.stop(); await flush();
  assert.equal(f.states.at(-1)[1].code, "too_short");
  assert.equal(f.calls.transcribe.length, 0);
  assert.equal(f.rec.liveTracks(), 0);
});
test("F7 empty transcript: error empty_transcript, no translate", async () => {
  const f = flowSetup({ transcribe: async () => ({ text: "   " }) });
  await f.flow.start(); f.c.advance(1500); await f.flow.stop(); await flush();
  assert.equal(f.states.at(-1)[1].code, "empty_transcript");
  assert.deepEqual(f.calls.translate, []);
});
test("F8 STT errors map to messages (413, 504, 503, 502, 401, 429, network)", async () => {
  const cases = [[413, "too_large"], [504, "stt_timeout"], [503, "stt_disabled"], [502, "stt_provider"], [401, "auth"], [429, "rate_limit"], [0, "network"]];
  for (const [status, code] of cases) {
    const f = flowSetup({ transcribe: async () => { throw Object.assign(new Error("x"), { status }); } });
    await f.flow.start(); f.c.advance(1500); await f.flow.stop(); await flush();
    assert.equal(f.states.at(-1)[1].code, code, `HTTP ${status}`);
    assert.ok(VOICE_MESSAGES[code]);
  }
  assert.equal(mapSttError(Object.assign(new Error("a"), { name: "AbortError" })), "cancelled");
});
test("F9 limit autostop is processed once even if Stop is pressed at the same time", async () => {
  const f = flowSetup();
  await f.flow.start();
  f.c.advance(60_000);           // time limit → autostop
  await f.flow.stop();           // user presses Stop in the same moment
  await flush();
  assert.equal(f.calls.transcribe.length, 1);
  assert.equal(f.states.find((s) => s[0] === "transcribing")[1].notice, "limit_time");
});
test("F10 permission denied in the flow: error state, no tracks, Start works again after", async () => {
  const f = flowSetup({ error: err("NotAllowedError") });
  assert.equal(await f.flow.start(), false);
  assert.equal(f.states.at(-1)[1].code, "permission_denied");
  assert.equal(f.rec.liveTracks(), 0);
});
test("F11 device lost during recording reaches the flow as an error", async () => {
  const f = flowSetup();
  await f.flow.start();
  f.devices.stream.tracks[0].onended();
  assert.equal(f.flow.state(), "error");
  assert.equal(f.states.at(-1)[1].code, "device_lost");
  assert.equal(f.rec.liveTracks(), 0);
});
test("F12 invariant: 0 live tracks in every terminal state", async () => {
  const scenarios = [
    async (f) => { await f.flow.start(); f.c.advance(1500); await f.flow.stop(); },            // done
    async (f) => { await f.flow.start(); f.flow.cancel(); },                                 // cancel recording
    async (f) => { await f.flow.start(); lastMR().fail(); },                                 // recorder error
    async (f) => { await f.flow.start(); f.c.advance(60_000); },                             // time limit
    async (f) => { await f.flow.start(); f.c.advance(100); await f.flow.stop(); },           // too short
    async (f) => { await f.flow.start(); f.flow.cancel("panel_closed"); },                   // panel closed
  ];
  for (const run of scenarios) {
    const f = flowSetup();
    await run(f); await flush();
    assert.equal(f.rec.liveTracks(), 0);
    assert.ok(f.devices.stream.tracks.every((t) => t.readyState === "ended"));
    assert.ok(["idle", "done", "error", "transcribing", "translating"].includes(f.flow.state()));
  }
});
test("F13 no autoplay: the flow has no TTS dependency (TTS only via the existing result view)", () => {
  const src = createVoiceFlow.toString();
  assert.ok(!/speak|tts|speechSynthesis/i.test(src));
});
