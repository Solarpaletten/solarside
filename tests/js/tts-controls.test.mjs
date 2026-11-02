// tests/js/tts-controls.test.mjs — TTS-APPLY-001 · keyboard/button state model
import { test } from "node:test";
import assert from "node:assert/strict";
import { uiModel, voiceOptions, initTtsControls } from "../../app/solar-side/src/lib/tts-controls.js";

const S = (state, extra = {}) => ({ state, error: null, index: 0, total: 3, hasText: true, ...extra });

test("no text → every control disabled", () => {
  const m = uiModel({ state: "idle", hasText: false });
  for (const k of ["play", "pause", "stop", "replay"]) assert.equal(m[k].disabled, true);
});
test("idle: Play + Replay enabled; Pause/Stop disabled", () => {
  const m = uiModel(S("idle"));
  assert.equal(m.play.disabled, false);
  assert.equal(m.replay.disabled, false);
  assert.equal(m.pause.disabled, true);
  assert.equal(m.stop.disabled, true);
  assert.equal(m.pause.pressed, false);
});
test("speaking: Play disabled (no overlap); Pause/Stop/Replay enabled", () => {
  const m = uiModel(S("speaking", { index: 1 }));
  assert.equal(m.play.disabled, true);
  assert.equal(m.pause.disabled, false);
  assert.equal(m.pause.pressed, false);
  assert.equal(m.pause.label, "Пауза");
  assert.equal(m.stop.disabled, false);
  assert.equal(m.replay.disabled, false);
  assert.match(m.status, /2\/3/);
});
test("paused: aria-pressed true, label Продолжить, Play disabled", () => {
  const m = uiModel(S("paused"));
  assert.equal(m.play.disabled, true);
  assert.equal(m.pause.pressed, true);
  assert.equal(m.pause.label, "Продолжить");
  assert.equal(m.stop.disabled, false);
});
test("errors: unsupported language disables all; missing voice allows retry", () => {
  const u = uiModel(S("error", { error: "UNSUPPORTED_LANG" }));
  for (const k of ["play", "pause", "stop", "replay"]) assert.equal(u[k].disabled, true);
  const n = uiModel(S("error", { error: "NO_LOCAL_VOICE" }));
  assert.equal(n.play.disabled, false);
  assert.match(n.status, /локального голоса/);
});

// ═══════════ v2: voice options + asynchronous settings loading (item 5) ═══════════
const V = (name, lang, local = true) => ({ name, lang, localService: local });
const MAC = [V("Milena", "ru-RU"), V("Anna", "de-DE"), V("Eddy (German (Germany))", "de-DE"),
  V("Samantha", "en-US"), V("Daniel", "en-GB"), V("Google русский", "ru-RU", false)];

test("voiceOptions: Auto first, local only, standard before «Нестандартный»", () => {
  const de = voiceOptions(MAC, "de");
  assert.deepEqual(de.map((o) => o.value), ["", "Anna", "Eddy (German (Germany))"]);
  assert.match(de[2].label, /Нестандартный$/);
  assert.ok(!voiceOptions(MAC, "ru").some((o) => o.value === "Google русский"));
});

// Minimal fake DOM (no browser): only what tts-controls.js touches.
class El {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.attrs = {}; this.ls = {}; this.dataset = {};
    this.disabled = false; this.value = ""; this._t = ""; const s = new Set();
    this.classList = { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c) }; }
  set textContent(v) { this._t = v; if (v === "") this.children = []; }
  get textContent() { return this._t; }
  append(c) { this.children.push(c); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(n, f) { (this.ls[n] ||= []).push(f); }
  dispatch(n, target) { for (const f of this.ls[n] || []) f({ target }); }
  closest(sel) { return sel === "[data-tts]" && this.dataset.tts ? this : null; }
  matches(sel) { return sel === "[data-tts-rate]" && this.isRate === true; }
}
function fakePanel() {
  const root = new El(); const btns = {};
  for (const n of ["play", "pause", "stop", "replay"]) { btns[n] = new El("button"); btns[n].dataset.tts = n; }
  const status = new El("span");
  root.querySelector = (q) => { const m = q.match(/data-tts="(\w+)"/); return m ? btns[m[1]] : q === "[data-tts-status]" ? status : null; };
  const settings = new El(); const sels = { ru: new El("select"), de: new El("select"), en: new El("select") };
  const rate = new El("input"); rate.isRate = true; rate.value = "1.0"; const out = new El("output");
  settings.querySelector = (q) => { const m = q.match(/data-tts-lang="(\w+)"/); if (m) return sels[m[1]];
    return q === "[data-tts-rate]" ? rate : q === "[data-tts-rate-out]" ? out : null; };
  return { root, btns, status, settings, sels, rate };
}
class Engine {
  constructor(list) { this.list = list; this.spoken = []; this.l = {}; this.current = null; }
  getVoices() { return this.list; } speak(u) { this.spoken.push(u); this.current = u; } cancel() { this.current = null; }
  addEventListener(n, f) { (this.l[n] ||= new Set()).add(f); } removeEventListener(n, f) { this.l[n]?.delete(f); }
  fire(n) { for (const f of [...(this.l[n] || [])]) f(); }
}
const mk = (t) => ({ text: t, voice: null, lang: "", rate: 1, onend: null, onerror: null });
const doc = { createElement: (t) => new El(t) };
const flush = () => new Promise((r) => setTimeout(r, 0));

test("v2: async settings — stale boot fill cannot overwrite the fill after voiceschanged", async () => {
  const saved = { ttsPrefs: { voices: { ru: "Google русский", de: "Eddy (German (Germany))", en: "Ghost" }, rate: 1.2 } };
  const releases = [];
  const storage = { get: () => new Promise((res) => releases.push(() => res(saved))), set: async () => {} };
  const engine = new Engine([]); // voices not loaded yet at boot
  const ui = fakePanel();
  const c = initTtsControls({ root: ui.root, settingsRoot: ui.settings, engine, makeUtterance: mk, storage, doc });
  engine.list = MAC; engine.fire("voiceschanged"); // second (newer) fill starts
  releases[1](); await flush();                    // newer fill resolves first
  releases[0](); await flush();                    // stale boot fill resolves last → must be dropped
  const p = c._tts.getPrefs();
  assert.equal(p.voices.ru, null);                         // network voice dropped
  assert.equal(p.voices.de, "Eddy (German (Germany))");    // manual non-standard kept
  assert.equal(p.voices.en, null);                         // vanished voice dropped
  assert.equal(p.rate, 1.2);
  assert.deepEqual(ui.sels.ru.children.map((o) => o.value), ["", "Milena"]);
  assert.equal(ui.sels.de.value, "Eddy (German (Germany))");
});

test("v2: controls — show() never speaks; Play click speaks once; second Play is a no-op; disabled click ignored", async () => {
  const engine = new Engine(MAC);
  const ui = fakePanel();
  const storage = { get: async () => ({}), set: async () => {} };
  const c = initTtsControls({ root: ui.root, settingsRoot: ui.settings, engine, makeUtterance: mk, storage, doc });
  await c.settingsReady();
  c.show("Привет. Как дела?", "ru");
  assert.equal(engine.spoken.length, 0); // no autoplay
  assert.equal(ui.btns.stop.disabled, true);
  ui.root.dispatch("click", ui.btns.stop); // disabled → ignored
  ui.root.dispatch("click", ui.btns.play); await flush();
  assert.equal(engine.spoken.length, 1);
  assert.equal(engine.spoken[0].voice.name, "Milena");
  assert.equal(ui.btns.play.disabled, true);
  ui.btns.play.disabled = false; // even if forced, the player itself refuses overlap
  ui.root.dispatch("click", ui.btns.play); await flush();
  assert.equal(engine.spoken.length, 1);
  ui.root.dispatch("click", ui.btns.pause); await flush();
  assert.equal(ui.btns.pause.attrs["aria-pressed"], "true");
  c.hide();
  assert.equal(ui.root.classList.contains("hidden"), true);
});
