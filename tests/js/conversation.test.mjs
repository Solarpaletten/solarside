// tests/js/conversation.test.mjs — CONVERSATION LIVE L1 · run: node --test --test-reporter=tap tests/js/*.mjs
// Offline: the REAL lib/voice-recorder.js with fake MediaStream / MediaRecorder / mediaDevices and a
// manual clock; fake transcribe / translate / fetch. No browser, no microphone, no network, no paid calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVoiceRecorder, VOICE_LIMITS, MIME_CANDIDATES } from "../../app/solar-side/src/lib/voice-recorder.js";
import {
  createConversation, CONV_LANGS, CONV_MAX_CHARS, CONV_FEED_LIMIT, CONV_SRC_AUTO, CONV_MESSAGES,
  sttLanguage, estimateLang, mapTranslateError, mapConvSttError, probeStt, transcriptText,
} from "../../app/solar-side/src/lib/conversation.js";

const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function fakeStream() {
  const tracks = [{ readyState: "live", onended: null, stop() { this.readyState = "ended"; } }];
  return { tracks, getTracks: () => tracks };
}
class FakeMR {
  static isTypeSupported(m) { return MIME_CANDIDATES.includes(m); }
  constructor(stream) { this.stream = stream; this.state = "inactive"; }
  start() { this.state = "recording"; }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    queueMicrotask(() => { this.ondataavailable?.({ data: new Blob([new Uint8Array(400)]) }); this.onstop?.(); });
  }
}
function setup({ sttText = (n) => `utterance ${n}`, sttDefer = false, auto = true } = {}) {
  let t = 1000; const timers = new Map(); let id = 0;
  const clock = {
    now: () => t,
    setTimer: (fn, ms) => { id += 1; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: (i) => timers.delete(i),
    advance(ms) { t += ms; for (const [i, tm] of [...timers]) if (tm.at <= t) { timers.delete(i); tm.fn(); } },
  };
  const dev = { streams: [], calls: [], defer: false, pending: [] };
  dev.getUserMedia = (c) => {
    dev.calls.push(c); const s = fakeStream(); dev.streams.push(s);
    if (dev.defer) return new Promise((res) => dev.pending.push(() => res(s)));
    return Promise.resolve(s);
  };
  dev.allEnded = () => dev.streams.every((s) => s.tracks.every((x) => x.readyState === "ended"));
  let conv;
  const rec = createVoiceRecorder({
    mediaDevices: dev, MediaRecorderCtor: FakeMR, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    onEvent: (e) => conv && conv.onRecorderEvent(e),
  });
  const stt = { calls: [], pending: [] };
  const transcribe = (blob, opts) => {
    stt.calls.push(opts); const n = stt.calls.length;
    if (sttDefer) return new Promise((res, rej) => stt.pending.push({ res: () => res({ text: sttText(n) }), rej }));
    return Promise.resolve({ text: sttText(n) });
  };
  const tr = { calls: [], pending: [] };
  const translate = (req) => { tr.calls.push(req); return new Promise((res, rej) => tr.pending.push({ req, res, rej })); };
  const box = { v: null };
  const mics = { a: "mic-airpods", b: "mic-macbook" };
  conv = createConversation({
    recorder: rec, transcribe, translate, onChange: (v) => { box.v = v; }, autoTranslate: auto,
    getDeviceId: (s) => mics[s], now: clock.now,
  });
  return { conv, rec, clock, dev, stt, tr, box };
}
async function speak(e, side, ms = 2000) { await e.conv.startRecording(side); e.clock.advance(ms); }
const entries = (e) => e.box.v.entries;

test("L1-1 A: speak → Stop → entry with Original → AUTOMATIC translation into A's target (D1)", async () => {
  const e = setup({ sttText: () => "Добрый день" });
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  assert.equal(entries(e).length, 1);
  assert.equal(entries(e)[0].original, "Добрый день");
  assert.equal(e.tr.calls.length, 1, "translated without a button");
  assert.deepEqual([e.tr.calls[0].text, e.tr.calls[0].targetLanguage], ["Добрый день", "de"]);
  e.tr.pending[0].res({ translation: "Guten Tag", provider: "anthropic", model: "haiku" }); await flush();
  assert.equal(entries(e)[0].translation, "Guten Tag");
  assert.equal(e.dev.allEnded(), true);
});

test("L1-2 auto-translate OFF → no call; manual translateEntry works", async () => {
  const e = setup({ auto: false });
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  assert.equal(e.tr.calls.length, 0);
  const p = e.conv.translateEntry(entries(e)[0].id); e.tr.pending[0].res({ translation: "X" }); await p;
  assert.equal(entries(e)[0].translation, "X");
  e.conv.setAuto(true); assert.equal(e.box.v.auto, true);
});

test("L1-3 'my flat': edit after auto-translation → stale; re-translate uses the edit; one STT only", async () => {
  const e = setup({ sttText: () => "my friend" });
  e.conv.setLangs("a", { src: "en", tgt: "de" });
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  e.tr.pending[0].res({ translation: "mein Freund" }); await flush();
  const id = entries(e)[0].id;
  e.conv.editEntry(id, "my flat");
  assert.equal(entries(e)[0].stale, true);
  const p = e.conv.translateEntry(id);
  assert.equal(e.tr.calls[1].text, "my flat");
  e.tr.pending[1].res({ translation: "meine Wohnung" }); await p;
  assert.equal(entries(e)[0].translation, "meine Wohnung");
  assert.equal(entries(e)[0].stale, false);
  assert.equal(e.stt.calls.length, 1);
});

test("L1-4 A → B switch: feed keeps SPEAKING order even when STT answers out of order; no mixing; one stream at a time", async () => {
  const e = setup({ sttDefer: true, sttText: (n) => (n === 1 ? "A speech" : "B speech") });
  await speak(e, "a");
  await e.conv.startRecording("b");
  assert.equal(e.dev.streams[0].tracks[0].readyState, "ended");
  e.clock.advance(2000); await e.conv.stop("b"); await flush();
  e.stt.pending[1].res(); await flush(); e.stt.pending[0].res(); await flush();
  assert.deepEqual(entries(e).map((x) => [x.side, x.original]), [["a", "A speech"], ["b", "B speech"]]);
  assert.equal(e.dev.allEnded(), true);
});

test("L1-5 D6: partner source «Авто» → no STT hint, «≈» estimate only, translation into partner target", async () => {
  const e = setup({ sttText: () => "Hello, how are you?" });
  assert.equal(e.box.v === null ? CONV_SRC_AUTO : e.box.v.sides.b.src, CONV_SRC_AUTO);
  await speak(e, "b"); await e.conv.stop("b"); await flush();
  assert.equal(e.stt.calls[0].language, undefined);
  assert.equal(entries(e)[0].langEst, "en");
  assert.equal(e.tr.calls[0].targetLanguage, "ru");
  assert.equal(estimateLang("Dzień dobry, proszę"), "pl");
  assert.equal(estimateLang("Labas, ačiū"), "lt");
  assert.equal(estimateLang("Привет"), "ru");
  assert.equal(sttLanguage("pl"), undefined);
});

test("L1-6 D5: each side records with its own microphone deviceId", async () => {
  const e = setup();
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  await speak(e, "b"); await e.conv.stop("b"); await flush();
  assert.deepEqual(e.dev.calls.map((c) => c.audio.deviceId.exact), ["mic-airpods", "mic-macbook"]);
});

test("L1-7 limits and errors: > 1200 chars not sent; translation error keeps the text; newest translation wins", async () => {
  const e = setup({ sttText: () => "x".repeat(CONV_MAX_CHARS + 1) });
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  assert.equal(e.tr.calls.length, 0);
  assert.equal(entries(e)[0].msg, CONV_MESSAGES.too_long);
  const id = entries(e)[0].id;
  e.conv.editEntry(id, "eins");
  const p1 = e.conv.translateEntry(id); e.conv.editEntry(id, "zwei"); const p2 = e.conv.translateEntry(id);
  e.tr.pending[1].res({ translation: "два" }); await p2; e.tr.pending[0].res({ translation: "один" }); await p1;
  assert.equal(entries(e)[0].translation, "два");
  const p3 = e.conv.translateEntry(id); e.tr.pending[2].rej(Object.assign(new Error("x"), { status: 502 })); await p3;
  assert.equal(entries(e)[0].original, "zwei");
  assert.equal(entries(e)[0].err, true);
  assert.equal(mapTranslateError({ status: 0 }), "network");
});

test("L1-8 Cancel discards audio (no entry, no STT); empty transcript leaves no entry", async () => {
  const e = setup({ sttText: () => "   " });
  await speak(e, "a"); e.conv.cancel("a"); await flush();
  assert.equal(e.stt.calls.length, 0);
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  assert.equal(entries(e).length, 0);
  assert.equal(e.box.v.sides.a.msg, CONV_MESSAGES.empty_transcript);
  assert.equal(e.dev.allEnded(), true);
});

test("L1-9 STT 404 → clear «no /v1/stt» message, no entry left", async () => {
  const e = setup();
  e.conv; // replace transcribe by a 404-throwing one via a fresh conversation
  const rec = e.rec;
  let box = null;
  const conv = createConversation({
    recorder: rec, transcribe: () => Promise.reject(Object.assign(new Error("nf"), { status: 404 })),
    translate: () => Promise.resolve({}), onChange: (v) => { box = v; },
  });
  rec.cancel();
  await conv.startRecording("a"); e.clock.advance(2000); await conv.stop("a"); await flush();
  assert.equal(box.entries.length, 0);
  assert.equal(box.sides.a.msg, CONV_MESSAGES.stt_unavailable);
  assert.equal(mapConvSttError({ status: 404 }), "stt_unavailable");
});

test("L1-10 60 s autostop + user Stop → one entry; leave() keeps audio; destroy() cancels", async () => {
  const e = setup();
  await e.conv.startRecording("a"); e.clock.advance(VOICE_LIMITS.maxMs + 1); await e.conv.stop("a"); await flush();
  assert.equal(e.stt.calls.length, 1);
  await speak(e, "b"); await e.conv.leave(); await flush();
  assert.equal(entries(e).length, 2);
  await speak(e, "a"); e.conv.destroy(); await flush();
  assert.equal(e.stt.calls.length, 2);
  assert.equal(e.dev.allEnded(), true);
});

test("L1-11 D4: character counter and 5000 threshold (never blocks recording)", async () => {
  const e = setup({ sttText: () => "y".repeat(1000) });
  for (let i = 0; i < 3; i++) {
    await speak(e, i % 2 ? "b" : "a"); await e.conv.stop(i % 2 ? "b" : "a"); await flush();
    e.tr.pending[i].res({ translation: "z".repeat(800) }); await flush();
  }
  assert.equal(e.box.v.chars, 5400);
  assert.equal(e.box.v.feedFull, true);
  const ok = await e.conv.startRecording("a");
  assert.equal(ok, true, "recording still allowed above the threshold");
  e.conv.cancel("a");
  assert.ok(CONV_FEED_LIMIT === 5000);
});

test("L1-12 language change applies to NEXT utterances only", async () => {
  const e = setup();
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  e.conv.setLangs("a", { tgt: "en" });
  await speak(e, "a"); await e.conv.stop("a"); await flush();
  assert.deepEqual(entries(e).map((x) => x.tgt), ["de", "en"]);
  assert.deepEqual(e.tr.calls.map((c) => c.targetLanguage), ["de", "en"]);
});

test("L1-13 STT gate probe: 400 STT_EMPTY_AUDIO = available; 404 / 401 / network → clear codes", async () => {
  const resp = (status, body) => async () => ({ status, json: async () => body });
  assert.deepEqual(await probeStt({ baseUrl: "http://x/", apiKey: "k", fetchImpl: resp(400, { error: "STT_EMPTY_AUDIO" }) }), { ok: true, code: "ok" });
  assert.equal((await probeStt({ baseUrl: "http://x", apiKey: "k", fetchImpl: resp(404, { detail: "Not Found" }) })).code, "stt_unavailable");
  assert.equal((await probeStt({ baseUrl: "http://x", apiKey: "", fetchImpl: resp(401, {}) })).code, "auth");
  assert.equal((await probeStt({ baseUrl: "http://x", apiKey: "k", fetchImpl: async () => { throw new Error("down"); } })).code, "network");
  let seen = null;
  await probeStt({ baseUrl: "http://h:8011/", apiKey: "k", fetchImpl: async (u, o) => { seen = [u, o.method, o.body]; return { status: 400, json: async () => ({ error: "STT_EMPTY_AUDIO" }) }; } });
  assert.deepEqual(seen, ["http://h:8011/v1/stt", "POST", ""]);
});

test("L1-14 transcript text for «⧉ Диалог»: sides, languages (≈ for auto), stale marker", async () => {
  const txt = transcriptText([
    { status: "ready", side: "a", src: "ru", tgt: "de", original: "Привет", translation: "Hallo", stale: false },
    { status: "ready", side: "b", src: CONV_SRC_AUTO, langEst: "en", tgt: "ru", original: "Hi", translation: "Привет", stale: true },
    { status: "transcribing", side: "a", src: "ru", tgt: "de", original: "", translation: "" },
  ]);
  assert.equal(txt, "Я (ru → de): Привет\n  → Hallo\nСобеседник (≈en → ru): Hi\n  → Привет (устарел)");
  assert.deepEqual(CONV_LANGS.map((l) => l.code), ["ru", "de", "en", "pl", "lt"]);
});

test("P1 QA-01: manual «Перевести» after a target change uses the CURRENT target; auto keeps the recorded one", async () => {
  // self-contained fake recorder (no MediaRecorder needed)
  const rec = {
    st: "idle", state() { return this.st; },
    async start() { this.st = "recording"; return {}; },
    async stop() { this.st = "idle"; return { blob: new Blob([new Uint8Array(400)]), durationMs: 2000 }; },
    cancel() { this.st = "idle"; },
  };
  const calls = []; const pending = [];
  const box = { v: null };
  const conv = createConversation({
    recorder: rec, transcribe: async () => ({ text: "Добрый день" }),
    translate: (req) => { calls.push(req); return new Promise((res) => pending.push(res)); },
    onChange: (v) => { box.v = v; }, autoTranslate: true, minMs: 0,
  });
  await conv.startRecording("a"); await conv.stop("a"); await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].targetLanguage, "de", "automatic translation = target selected when recorded");
  pending[0]({ translation: "Guten Tag", provider: "anthropic", model: "haiku" }); await flush();
  conv.setLangs("a", { tgt: "en" });
  const id = box.v.entries[0].id;
  assert.equal(box.v.entries[0].tgt, "de", "changing the side language alone does not rewrite the entry");
  conv.translateEntry(id); await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].targetLanguage, "en", "manual retranslation uses the CURRENT target (QA-01)");
  pending[1]({ translation: "Good afternoon", provider: "anthropic", model: "haiku" }); await flush();
  assert.equal(box.v.entries[0].tgt, "en");
  assert.equal(box.v.entries[0].translation, "Good afternoon");
  assert.equal(box.v.entries[0].stale, false);
});
