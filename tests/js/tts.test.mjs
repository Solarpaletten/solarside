// tests/js/tts.test.mjs — TTS-APPLY-001 · run: node --test tests/js/
// Fake speech engine and storage only; no browser, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTts, pickVoice, resolveLang, splitText, clampRate, sanitizePrefs,
  loadPrefs, savePrefs, isNonstandard, baseName, ERR, MAX_FRAGMENT, PREFS_KEY,
} from "../../app/solar-side/src/lib/tts.js";

const V = (name, lang, local = true) => ({ name, lang, localService: local });
const MAC = [
  V("Milena", "ru-RU"), V("Anna", "de-DE"), V("Samantha", "en-US"), V("Daniel", "en-GB"),
  V("Karen", "en-AU"), V("Eddy (German (Germany))", "de-DE"), V("Bubbles", "en-US"),
  V("Google русский", "ru-RU", false), V("Google Deutsch", "de-DE", false),
  V("Google US English", "en-US", false),
];

class FakeEngine {
  constructor(voices = MAC) { this.list = voices; this.spoken = []; this.cancels = 0; this.current = null; this.l = {}; }
  getVoices() { return this.list; }
  speak(u) { this.spoken.push(u); this.current = u; }
  cancel() {
    this.cancels += 1;
    const u = this.current; this.current = null;
    if (u && u.onerror) u.onerror({ error: "interrupted" }); // Chrome-like stale callback
    if (u && u.onend) u.onend({});
  }
  finish() { const u = this.current; this.current = null; if (u && u.onend) u.onend({}); }
  addEventListener(n, f) { (this.l[n] ||= new Set()).add(f); }
  removeEventListener(n, f) { this.l[n]?.delete(f); }
  fire(n) { for (const f of [...(this.l[n] || [])]) f(); }
  // An external cancel (another page / the OS): the engine reports an error on
  // the CURRENT utterance without our player having asked for it.
  externalInterrupt(code = "interrupted") { const u = this.current; this.current = null; if (u && u.onerror) u.onerror({ error: code }); if (u && u.onend) u.onend({}); }
  fail(code = "synthesis-failed") { const u = this.current; this.current = null; if (u && u.onerror) u.onerror({ error: code }); }
}
const mk = (t) => ({ text: t, voice: null, lang: "", rate: 1, onend: null, onerror: null });
const LONG = "Первое предложение. Второе предложение! Третье предложение?";
const player = (engine = new FakeEngine(), extra = {}) => ({ engine, tts: createTts({ engine, makeUtterance: mk, ...extra }) });

// ── (1) local only ──
test("network voices are never selected", () => {
  const onlyNet = [V("Google русский", "ru-RU", false)];
  assert.equal(pickVoice(onlyNet, "ru", null), null);
  assert.equal(pickVoice(MAC, "ru", null).name, "Milena");
});
test("a saved network voice is ignored", () => {
  const p = sanitizePrefs({ voices: { ru: "Google русский" }, rate: 1 }, MAC);
  assert.equal(p.voices.ru, null);
  assert.equal(pickVoice(MAC, "ru", { voices: { ru: "Google русский" } }).name, "Milena");
});

// ── (2) preferences ──
test("preferred voices: Milena / Anna / Samantha, fallback Daniel", () => {
  assert.equal(pickVoice(MAC, "ru").name, "Milena");
  assert.equal(pickVoice(MAC, "de").name, "Anna");
  assert.equal(pickVoice(MAC, "en").name, "Samantha");
  const noSam = MAC.filter((v) => v.name !== "Samantha");
  assert.equal(pickVoice(noSam, "en").name, "Daniel");
});
test("nonstandard voices: never automatic, allowed when chosen manually", () => {
  assert.equal(baseName("Eddy (German (Germany))"), "Eddy");
  assert.ok(isNonstandard(V("Eddy (German (Germany))", "de-DE")));
  const onlyOdd = [V("Bubbles", "en-US"), V("Eddy (German (Germany))", "de-DE")];
  assert.equal(pickVoice(onlyOdd, "en"), null);
  assert.equal(pickVoice(onlyOdd, "de"), null);
  assert.equal(pickVoice(MAC, "de", { voices: { de: "Eddy (German (Germany))" } }).name, "Eddy (German (Germany))");
  const noPref = MAC.filter((v) => !["Samantha", "Daniel"].includes(v.name));
  assert.equal(pickVoice(noPref, "en").name, "Karen");
});
test("language resolution", () => {
  assert.equal(resolveLang("ru", ""), "ru");
  assert.equal(resolveLang("de-DE", ""), "de");
  assert.equal(resolveLang("auto", "Привет, как дела?"), "ru");
  assert.equal(resolveLang("auto", "Grüße aus München"), "de");
  assert.equal(resolveLang("", "Hello world"), "en");
  assert.equal(resolveLang("pl", "Dzień dobry"), null);
});

// ── fragments ──
test("splitText: sentences, hard split, empty", () => {
  assert.deepEqual(splitText(LONG), ["Первое предложение.", "Второе предложение!", "Третье предложение?"]);
  const words = Array.from({ length: 120 }, (_, i) => `слово${i}`).join(" ");
  const parts = splitText(words);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= MAX_FRAGMENT));
  assert.equal(splitText("x".repeat(450)).length, 3);
  assert.deepEqual(splitText("   "), []);
});

// ── (6) no autoplay ──
test("load() never speaks (no autoplay)", () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  assert.equal(engine.spoken.length, 0);
  assert.equal(tts.getState().state, "idle");
});

// ── playback, (4) overlap protection ──
test("play speaks fragments in order with the preferred voice and ends idle", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  assert.equal(tts.getState().state, "speaking");
  assert.equal(engine.spoken[0].voice.name, "Milena");
  engine.finish(); engine.finish(); engine.finish();
  assert.equal(engine.spoken.length, 3);
  assert.equal(tts.getState().state, "idle");
});
test("play while speaking is a no-op", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  const c = engine.cancels;
  await tts.play();
  assert.equal(engine.spoken.length, 1);
  assert.equal(engine.cancels, c);
});
test("play while paused is a no-op", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  tts.pause();
  await tts.play();
  assert.equal(tts.getState().state, "paused");
  assert.equal(engine.spoken.length, 1);
});
test("MVP pause/resume repeats the current fragment from its start", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  engine.finish(); // fragment 0 done → fragment 1 speaking
  assert.equal(engine.current.text, "Второе предложение!");
  tts.pause();
  assert.equal(tts.getState().state, "paused");
  await tts.resume();
  assert.equal(engine.current.text, "Второе предложение!");
  assert.equal(tts.getState().state, "speaking");
});
test("replay cancels and restarts from fragment 0; stale callbacks ignored", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  engine.finish();
  const old = engine.current;
  await tts.replay();
  assert.equal(engine.current.text, "Первое предложение.");
  old.onend({}); // stale
  assert.equal(engine.current.text, "Первое предложение.");
  assert.equal(tts.getState().index, 0);
});
test("stop from speaking/paused → idle; stale onend does not advance", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  const u = engine.current;
  tts.stop();
  assert.equal(tts.getState().state, "idle");
  const n = engine.spoken.length;
  u.onend({});
  assert.equal(engine.spoken.length, n);
  await tts.play(); tts.pause(); tts.stop();
  assert.equal(tts.getState().state, "idle");
});
test("new text (load) stops current playback", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  const c = engine.cancels;
  tts.load("Hello there.", "en");
  assert.ok(engine.cancels > c);
  assert.equal(tts.getState().state, "idle");
});
test("errors: UNSUPPORTED_LANG and NO_LOCAL_VOICE", async () => {
  const { engine, tts } = player();
  tts.load("Dzień dobry.", "pl");
  assert.equal(tts.getState().error, ERR.UNSUPPORTED_LANG);
  await tts.play();
  assert.equal(engine.spoken.length, 0);
  const p2 = player(new FakeEngine([V("Google русский", "ru-RU", false)]));
  p2.tts.load(LONG, "ru");
  await p2.tts.play();
  assert.equal(p2.tts.getState().error, ERR.NO_LOCAL_VOICE);
  assert.equal(p2.engine.spoken.length, 0);
});
test("voices load asynchronously (voiceschanged) and time out", async () => {
  const engine = new FakeEngine([]);
  const timers = [];
  const { tts } = player(engine, { setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} });
  tts.load(LONG, "ru");
  const p = tts.play();
  engine.list = MAC; engine.fire("voiceschanged");
  await p;
  assert.equal(engine.spoken[0].voice.name, "Milena");
  const e2 = new FakeEngine([]);
  const t2 = [];
  const q = player(e2, { setTimer: (fn) => { t2.push(fn); return 1; }, clearTimer: () => {} });
  q.tts.load(LONG, "ru");
  const p2 = q.tts.play();
  t2[0]();
  await p2;
  assert.equal(q.tts.getState().error, ERR.NO_LOCAL_VOICE);
});
test("rate is applied and clamped", async () => {
  assert.equal(clampRate(5), 1.3);
  assert.equal(clampRate(0.1), 0.8);
  assert.equal(clampRate("abc"), 1.0);
  const { engine, tts } = player();
  tts.setPrefs({ rate: 1.2 });
  tts.load(LONG, "ru");
  await tts.play();
  assert.equal(engine.current.rate, 1.2);
});

// ── (6) settings persistence ──
test("prefs persist via storage and drop vanished voices", async () => {
  const mem = {};
  const storage = { async get(k) { return { [k]: mem[k] }; }, async set(o) { Object.assign(mem, o); } };
  await savePrefs(storage, { voices: { ru: "Milena", de: "Eddy (German (Germany))", en: "Ghost" }, rate: 1.25 });
  assert.ok(mem[PREFS_KEY]);
  const p = await loadPrefs(storage, MAC);
  assert.equal(p.voices.ru, "Milena");
  assert.equal(p.voices.de, "Eddy (German (Germany))");
  assert.equal(p.voices.en, null);
  assert.equal(p.rate, 1.3);
  const empty = await loadPrefs({ async get() { throw new Error("x"); } }, MAC);
  assert.equal(empty.rate, 1.0);
});
test("no engine → NO_ENGINE, play is inert", async () => {
  const tts = createTts({ engine: null, makeUtterance: mk });
  tts.load(LONG, "ru");
  await tts.play();
  assert.equal(tts.getState().error, ERR.NO_ENGINE);
});

// ═══════════ v2 regression tests (Dashka review items 1–3, 5) ═══════════
const fakeTimers = () => {
  const fns = []; let cleared = 0;
  return { fns, cleared: () => cleared,
    setTimer: (fn) => { fns.push(fn); return fns.length; }, clearTimer: () => { cleared += 1; } };
};

// item 1
test("v2: external interrupted on the ACTIVE session → idle (not stuck), Play works again", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  engine.externalInterrupt("interrupted");
  assert.equal(tts.getState().state, "idle");
  const n = engine.spoken.length;
  await tts.play();
  assert.equal(engine.spoken.length, n + 1);
  assert.equal(tts.getState().state, "speaking");
});
test("v2: external canceled → idle; the trailing onend of that fragment is ignored", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  const n = engine.spoken.length;
  engine.externalInterrupt("canceled"); // fires onerror then onend
  assert.equal(tts.getState().state, "idle");
  assert.equal(engine.spoken.length, n); // onend did not advance to the next fragment
});
test("v2: interrupted after our own pause stays stale (paused kept)", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  const u = engine.spoken.at(-1);
  tts.pause();
  u.onerror({ error: "interrupted" });
  assert.equal(tts.getState().state, "paused");
});
test("v2: a non-interrupt engine error → ENGINE_ERROR; retry by Play is allowed", async () => {
  const { engine, tts } = player();
  tts.load(LONG, "ru");
  await tts.play();
  engine.fail("synthesis-failed");
  assert.equal(tts.getState().error, ERR.ENGINE_ERROR);
  await tts.play();
  assert.equal(tts.getState().state, "speaking");
});

// item 2
test("v2: engine.speak() throws → ENGINE_ERROR, play() does not reject", async () => {
  const engine = new FakeEngine();
  engine.speak = () => { throw new Error("boom"); };
  const tts = createTts({ engine, makeUtterance: mk });
  tts.load(LONG, "ru");
  await assert.doesNotReject(tts.play());
  assert.equal(tts.getState().state, "error");
  assert.equal(tts.getState().error, ERR.ENGINE_ERROR);
});
test("v2: makeUtterance() throws → ENGINE_ERROR", async () => {
  const engine = new FakeEngine();
  const tts = createTts({ engine, makeUtterance: () => { throw new Error("no ctor"); } });
  tts.load(LONG, "ru");
  await tts.play();
  assert.equal(tts.getState().error, ERR.ENGINE_ERROR);
  assert.equal(engine.spoken.length, 0);
});
test("v2: speak() throws on a later fragment → ENGINE_ERROR (no exception escapes onend)", async () => {
  const engine = new FakeEngine();
  const real = engine.speak.bind(engine);
  let calls = 0;
  engine.speak = (u) => { calls += 1; if (calls === 2) throw new Error("boom"); real(u); };
  const tts = createTts({ engine, makeUtterance: mk });
  tts.load(LONG, "ru");
  await tts.play();
  assert.doesNotThrow(() => engine.finish());
  assert.equal(tts.getState().error, ERR.ENGINE_ERROR);
});

// item 3
test("v2: network voices listed first → waits for voiceschanged, then picks Milena", async () => {
  const engine = new FakeEngine([V("Google русский", "ru-RU", false)]);
  const t = fakeTimers();
  const tts = createTts({ engine, makeUtterance: mk, setTimer: t.setTimer, clearTimer: t.clearTimer });
  tts.load(LONG, "ru");
  const p = tts.play();
  await Promise.resolve();
  assert.equal(engine.spoken.length, 0); // not resolved early with network voices
  engine.list = MAC; engine.fire("voiceschanged");
  await p;
  assert.equal(engine.spoken[0].voice.name, "Milena");
  assert.equal(t.cleared(), 1); // timeout cleared
  assert.equal(engine.l.voiceschanged.size, 0); // listener removed
});
test("v2: voiceschanged that still has no suitable local voice keeps waiting until timeout", async () => {
  const engine = new FakeEngine([V("Google русский", "ru-RU", false)]);
  const t = fakeTimers();
  const tts = createTts({ engine, makeUtterance: mk, setTimer: t.setTimer, clearTimer: t.clearTimer });
  tts.load(LONG, "ru");
  const p = tts.play();
  engine.list = [V("Google русский", "ru-RU", false), V("Anna", "de-DE")];
  engine.fire("voiceschanged"); // still nothing for RU
  assert.equal(engine.spoken.length, 0);
  t.fns[0](); // timeout
  await p;
  assert.equal(tts.getState().error, ERR.NO_LOCAL_VOICE);
  assert.equal(engine.l.voiceschanged.size, 0);
});
test("v2: only non-standard local voice first → waits; standard Anna arrives → Anna", async () => {
  const engine = new FakeEngine([V("Eddy (German (Germany))", "de-DE")]);
  const t = fakeTimers();
  const tts = createTts({ engine, makeUtterance: mk, setTimer: t.setTimer, clearTimer: t.clearTimer });
  tts.load("Guten Tag. Wie geht es?", "de");
  const p = tts.play();
  engine.list = [V("Eddy (German (Germany))", "de-DE"), V("Anna", "de-DE")];
  engine.fire("voiceschanged");
  await p;
  assert.equal(engine.spoken[0].voice.name, "Anna");
});
test("v2: stop() while waiting for voices → no speech when voices arrive", async () => {
  const engine = new FakeEngine([]);
  const t = fakeTimers();
  const tts = createTts({ engine, makeUtterance: mk, setTimer: t.setTimer, clearTimer: t.clearTimer });
  tts.load(LONG, "ru");
  const p = tts.play();
  tts.stop();
  engine.list = MAC; engine.fire("voiceschanged");
  await p;
  assert.equal(engine.spoken.length, 0);
  assert.equal(tts.getState().state, "idle");
});
