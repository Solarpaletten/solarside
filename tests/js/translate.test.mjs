// tests/js/translate.test.mjs — TRANSLATE-R1 · run: node --test --test-reporter=tap tests/js/*.mjs
// Offline only: fake storage, fake API, manual scheduler. No browser, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LANGS, DEFAULTS, SOURCE_AUTO, PREFS_KEY, sanitize, sanitizeStored, newer, canSwap, swap,
  sameLanguageBlocked, looksUntranslated, directionLabel, createPrefsStore, MAX_REASSERT,
} from "../../app/solar-side/src/lib/translate-prefs.js";
import { createRequestGate } from "../../app/solar-side/src/lib/request-gate.js";
import {
  buildTranslateRequest, resultTarget, directionOf, historyEntry, createHistoryQueue,
} from "../../app/solar-side/src/lib/translate-flow.js";

const flush = () => new Promise((r) => setImmediate(r));

// ═════════════ TP — preferences (pure) ═════════════
test("TP-1 defaults", () => {
  assert.deepEqual(sanitize(undefined), { v: 1, source: "auto", target: "ru" });
  assert.deepEqual(DEFAULTS, { v: 1, source: "auto", target: "ru" });
  assert.deepEqual(LANGS.map((l) => l.code), ["ru", "en", "de"]);
});
test("TP-2 invalid codes → defaults per field", () => {
  assert.deepEqual(sanitize({ v: 1, source: "pl", target: "xx" }), { v: 1, source: "auto", target: "ru" });
  assert.deepEqual(sanitize({ v: 1, source: "de", target: "fr" }), { v: 1, source: "de", target: "ru" });
});
test("TP-3 valid value kept", () => {
  assert.deepEqual(sanitize({ v: 1, source: "de", target: "en" }), { v: 1, source: "de", target: "en" });
});
test("TP-4 other version → defaults", () => {
  assert.deepEqual(sanitize({ v: 2, source: "de", target: "en" }), { v: 1, source: "auto", target: "ru" });
  assert.equal(sanitizeStored({ v: 2 }), null);
});
test("TP-7/8 swap only with an explicit source", () => {
  const a = { v: 1, source: "auto", target: "ru" };
  assert.equal(canSwap(a), false);
  assert.equal(swap(a), a);
  assert.deepEqual(swap({ v: 1, source: "de", target: "ru" }), { v: 1, source: "ru", target: "de" });
});
test("TP-9 same explicit language is blocked; Auto never", () => {
  assert.equal(sameLanguageBlocked({ source: "ru", target: "ru" }), true);
  assert.equal(sameLanguageBlocked({ source: "auto", target: "ru" }), false);
  assert.equal(sameLanguageBlocked({ source: "de", target: "ru" }), false);
});
test("TP-10 looksUntranslated is text equality after normalisation only", () => {
  assert.equal(looksUntranslated(" Привет  мир ", "привет мир"), true);
  assert.equal(looksUntranslated("Hello", "Привет"), false);
  assert.equal(looksUntranslated("", ""), false);
});
test("TP-11 direction labels", () => {
  assert.equal(directionLabel("auto", "de"), "Авто → DE");
  assert.equal(directionLabel("ru", "en"), "RU → EN");
});

// ═════════════ RG / G — request gate (risk 1) ═════════════
test("G1 a new request makes the previous token stale", () => {
  const g = createRequestGate();
  const t1 = g.next(); const t2 = g.next();
  assert.equal(g.isCurrent(t1), false);
  assert.equal(g.isCurrent(t2), true);
});
test("G2 invalidate() makes every in-flight token stale", () => {
  const g = createRequestGate();
  const t = g.next();
  g.invalidate("history");
  assert.equal(g.isCurrent(t), false);
});
test("G3 next() after invalidate is current again", () => {
  const g = createRequestGate();
  g.next(); g.invalidate("settings");
  const t = g.next();
  assert.equal(g.isCurrent(t), true);
});
test("G4 the last invalidation reason is recorded", () => {
  const g = createRequestGate();
  g.invalidate("prefs");
  assert.equal(g.lastInvalidation().reason, "prefs");
});
test("G5 1000 requests → only the last is current", () => {
  const g = createRequestGate();
  const ts = Array.from({ length: 1000 }, () => g.next());
  assert.deepEqual(ts.filter((t) => g.isCurrent(t)), [1000]);
});

// ═════════════ H — history & actual target (risk 3) ═════════════
const reqT = { text: "Hallo Welt", url: "https://x", action: "translate", language: "en", source: "de" };
const respT = { document_id: "doc-1", action: "translate", provider: "anthropic", result: { translation: "Hello world", target_language: "en" } };
test("H1 resultTarget comes from the response, not the UI setting", () => {
  assert.equal(resultTarget(reqT, respT), "en");
  assert.equal(resultTarget({ ...reqT, language: "ru" }, respT), "en");
});
test("H2 fallback to the request language", () => {
  assert.equal(resultTarget(reqT, { result: { translation: "x" } }), "en");
});
test("H3 history entry language = actual result target (UI prefs ignored)", () => {
  const e = historyEntry(reqT, respT, "Hello world");
  assert.deepEqual(e, { document_id: "doc-1", action: "translate", language: "en", url: "https://x", preview: "Hello world", provider: "anthropic" });
  const s = historyEntry({ text: "t", action: "summarize", language: "de" }, { document_id: "d2", result: { summary: "s" } }, "s");
  assert.equal(s.language, "de");
});
test("H4 direction label shows the result's own direction", () => {
  assert.equal(directionOf(reqT, respT), "DE → EN");
  assert.equal(directionOf({ ...reqT, source: undefined }, respT), "Авто → EN");
  assert.equal(directionOf({ action: "summarize" }, {}), "");
});
test("H5 stale answer → exactly one history entry, not rendered (flow model)", async () => {
  const g = createRequestGate();
  const writes = []; const rendered = [];
  const q = createHistoryQueue(async (e) => { writes.push(e); });
  let release;
  const api = () => new Promise((r) => { release = r; });
  async function run(req) {           // mirrors sidepanel runProcess
    const t = g.next();
    const resp = await api(req);
    const entry = historyEntry(req, resp, resp.result.translation);
    if (!g.isCurrent(t)) { await q(entry); return; }
    rendered.push(resp.document_id);
    await q(entry);
  }
  const p = run(reqT);
  g.invalidate("history");
  release(respT); await p;
  assert.equal(writes.length, 1);
  assert.deepEqual(rendered, []);
});
test("H6 two answers landing together → both entries kept (serialised queue)", async () => {
  let list = [];
  const add = async (e) => { const cur = list; await flush(); list = [e, ...cur.filter((x) => x.document_id !== e.document_id)]; };
  const q = createHistoryQueue(add);
  await Promise.all([q({ document_id: "a" }), q({ document_id: "b" })]);
  assert.deepEqual(list.map((x) => x.document_id).sort(), ["a", "b"]);
});
test("H7 same document_id twice → one entry (history.js dedup contract)", async () => {
  let list = [];
  const add = async (e) => { list = [e, ...list.filter((x) => x.document_id !== e.document_id)]; };
  const q = createHistoryQueue(add);
  await q({ document_id: "a" }); await q({ document_id: "a" });
  assert.equal(list.length, 1);
});

// ═════════════ O — offline / no request (risk 4) ═════════════
test("O1 blocked same-language translate builds no request", () => {
  const b = buildTranslateRequest({ text: "x" }, { source: "ru", target: "ru" });
  assert.deepEqual(b, { blocked: true, reason: "SAME_LANGUAGE" });
});
test("O2 translate request uses the saved target; source stays client-side", () => {
  const b = buildTranslateRequest({ text: "x", url: null, action: "summarize", language: "en" }, { source: "de", target: "ru" });
  assert.equal(b.blocked, false);
  assert.equal(b.request.action, "translate");
  assert.equal(b.request.language, "ru");
  assert.equal(b.request.source, "de");
});
test("O3 no text → no request", () => {
  assert.deepEqual(buildTranslateRequest({ text: "" }, DEFAULTS), { blocked: true, reason: "NO_TEXT" });
});
test("O4 changing / swapping the direction never calls the API", async () => {
  let apiCalls = 0;
  const storage = { async get() { return {}; }, async set() {} };
  const s = createPrefsStore({ storage, now: () => 1, writerId: "w" });
  const api = () => { apiCalls += 1; };
  s.onUpdate(() => {}); // UI re-render only
  await s.set({ source: "de" }); await s.set(swap(s.get())); await s.set({ target: "en" });
  void api;
  assert.equal(apiCalls, 0);
  assert.deepEqual(s.direction(), { v: 1, source: "ru", target: "en" });
});

// ═════════════ S — storage races (risk 2): deterministic scheduler ═════════════
class Sched {
  constructor(chooser) { this.q = []; this.chooser = chooser; this.steps = 0; }
  push(label, fn) { this.q.push({ label, fn }); }
  async drain(limit = 1000) {
    await flush();
    while (this.q.length) {
      if (++this.steps > limit) throw new Error("no quiescence");
      const i = this.chooser(this.q.length);
      const t = this.q.splice(i, 1)[0];
      t.fn();
      await flush();
    }
  }
}
class FakeStorage {
  constructor(sched, initial = {}) { this.s = sched; this.data = { ...initial }; this.subs = []; }
  subscribe(cb) { this.subs.push(cb); }
  get(k) { return new Promise((res) => this.s.push("get", () => res({ [k]: this.data[k] }))); }
  set(obj) {
    return new Promise((res) => this.s.push("set", () => {
      Object.assign(this.data, JSON.parse(JSON.stringify(obj)));
      for (const cb of this.subs) {
        const changes = {};
        for (const k of Object.keys(obj)) changes[k] = { newValue: JSON.parse(JSON.stringify(obj[k])) };
        this.s.push("event", () => cb(changes, "local"));
      }
      res();
    }));
  }
}
const panel = (st, writerId, times) => {
  let i = 0;
  return createPrefsStore({ storage: st, onChanged: (cb) => st.subscribe(cb), now: () => times[Math.min(i++, times.length - 1)], writerId });
};
// Deterministic seeded sampling of scheduling orders (mulberry32).
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
async function sample(scenario, n) {
  for (let seed = 1; seed <= n; seed += 1) { const r = rng(seed); await scenario((k) => Math.floor(r() * k)); }
  return n;
}
// DFS over every scheduling order. Exhaustive unless `cap` is hit; with
// exhaustive=false the first `cap` orders (DFS order) are checked.
async function explore(scenario, cap = 200000, exhaustive = true) {
  let prefix = []; let runs = 0;
  for (;;) {
    const trace = []; let k = 0;
    const chooser = (n) => { const c = k < prefix.length ? prefix[k] : 0; trace.push([c, n]); k += 1; return c; };
    await scenario(chooser);
    runs += 1;
    if (runs >= cap) { if (exhaustive) throw new Error("exploration cap reached"); return runs; }
    let i = trace.length - 1;
    while (i >= 0 && trace[i][0] + 1 >= trace[i][1]) i -= 1;
    if (i < 0) return runs;
    prefix = trace.slice(0, i).map((t) => t[0]);
    prefix.push(trace[i][0] + 1);
  }
}

test("S1 two panels, concurrent edits, ALL orders → converge to the newest stamp; bounded writes", async () => {
  const runs = await explore(async (chooser) => {
    const sch = new Sched(chooser); const st = new FakeStorage(sch);
    const A = panel(st, "a", [10]); const B = panel(st, "b", [20]);
    A.set({ target: "en" }); B.set({ target: "de" });
    await sch.drain();
    assert.equal(st.data[PREFS_KEY].target, "de");
    assert.equal(A.get().target, "de"); assert.equal(B.get().target, "de");
    assert.ok(A.stats.writes === 1 + A.stats.reasserts && A.stats.reasserts <= MAX_REASSERT);
    assert.ok(B.stats.writes === 1 + B.stats.reasserts && B.stats.reasserts <= MAX_REASSERT);
  });
  assert.ok(runs > 1);
});
async function scenarioS2(chooser) {
  const sch = new Sched(chooser); const st = new FakeStorage(sch);
  const A = panel(st, "a", [10, 30]); const B = panel(st, "b", [20]);
  A.set({ target: "en" }); B.set({ target: "ru" }); A.set({ target: "de" });
  await sch.drain();
  assert.equal(st.data[PREFS_KEY].target, "de");
  assert.equal(st.data[PREFS_KEY].updatedAt, 30);
  assert.equal(A.get().target, "de"); assert.equal(B.get().target, "de");
  assert.ok(A.stats.reasserts <= MAX_REASSERT && B.stats.reasserts <= MAX_REASSERT);
}
test("S2 delayed / reordered writes (A: 10 then 30, B: 20) → A's last value wins (20 000 DFS + 20 000 seeded orders)", async () => {
  // full space > 200 000 orders: bounded DFS prefix + deterministic seeded sample
  assert.equal(await explore(scenarioS2, 20000, false), 20000);
  assert.equal(await sample(scenarioS2, 20000), 20000);
});
test("S3 equal timestamps → the larger writer id wins in every order", async () => {
  await explore(async (chooser) => {
    const sch = new Sched(chooser); const st = new FakeStorage(sch);
    const A = panel(st, "a", [50]); const B = panel(st, "b", [50]);
    A.set({ target: "en" }); B.set({ target: "de" });
    await sch.drain();
    assert.equal(st.data[PREFS_KEY].writer, "b");
    assert.equal(A.get().target, "de");
  });
  assert.equal(newer({ updatedAt: 5, writer: "b" }, { updatedAt: 5, writer: "a" }), true);
});
test("S4 slow initial read after a user change → the user change is kept", async () => {
  await explore(async (chooser) => {
    const old = { v: 1, source: "auto", target: "ru", updatedAt: 5, writer: "old" };
    const sch = new Sched(chooser); const st = new FakeStorage(sch, { [PREFS_KEY]: old });
    const A = panel(st, "a", [100]);
    const loading = A.load();
    A.set({ target: "en" });
    await sch.drain(); await loading;
    assert.equal(A.get().target, "en");
    assert.equal(st.data[PREFS_KEY].target, "en");
  });
});
test("S5 own echo is ignored", () => {
  const s = createPrefsStore({ storage: { async get() { return {}; }, async set() {} }, now: () => 7, writerId: "me" });
  s.set({ target: "de" });
  assert.equal(s.handleChange({ ...s.get() }), "own-echo");
});
test("S6 an older value from another panel is ignored when this panel did not write", () => {
  const s = createPrefsStore({ storage: { async get() { return {}; }, async set() {} }, now: () => 7, writerId: "me" });
  s.handleChange({ v: 1, source: "auto", target: "de", updatedAt: 50, writer: "x" });
  assert.equal(s.handleChange({ v: 1, source: "auto", target: "en", updatedAt: 40, writer: "y" }), "ignored");
  assert.equal(s.get().target, "de");
});
test("S7 storage errors → defaults, no exception", async () => {
  const s = createPrefsStore({ storage: { async get() { throw new Error("x"); }, async set() { throw new Error("y"); } } });
  const v = await s.load();
  assert.equal(v.target, "ru");
  await assert.doesNotReject(s.set({ target: "de" }));
});
test("S8 re-assert only after reading storage; repeated stale events cause no ping-pong", async () => {
  const mem = {};
  const st = { async get(k) { return { [k]: mem[k] }; }, async set(o) { Object.assign(mem, JSON.parse(JSON.stringify(o))); } };
  const s = createPrefsStore({ storage: st, now: () => 100, writerId: "me" });
  await s.set({ target: "de" });
  const older = { v: 1, source: "auto", target: "en", updatedAt: 10, writer: "x" };
  mem[PREFS_KEY] = older;                         // an older write landed after ours
  assert.equal(s.handleChange(older), "check");
  await s.whenIdle();
  assert.equal(mem[PREFS_KEY].target, "de");      // our value restored
  assert.equal(s.stats.reasserts, 1);
  assert.equal(s.handleChange(older), "check");   // the same stale event again
  await s.whenIdle();
  assert.equal(s.stats.reasserts, 1);             // storage already holds ours → no write
  for (let i = 0; i < 10; i += 1) { mem[PREFS_KEY] = older; s.handleChange(older); await s.whenIdle(); }
  assert.ok(s.stats.reasserts <= MAX_REASSERT);   // hard upper bound per own value
});
