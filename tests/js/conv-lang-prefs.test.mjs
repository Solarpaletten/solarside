// tests/js/conv-lang-prefs.test.mjs — SS-LANG-DEFAULT-001 · R1 · run: node --test tests/js/*.mjs
// Offline only: fake chrome.storage.local (manual completion order), real lib/conversation.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONV_LANG_KEYS, CONV_LANG_DEFAULTS, MAX_REASSERT, validDirection, sanitizeSide, sanitizePrefs, newerSide,
  createConvLangPrefs, bindConversationLangs,
} from "../../app/solar-side/src/lib/conv-lang-prefs.js";
import { createConversation, CONV_DEFAULTS } from "../../app/solar-side/src/lib/conversation.js";

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ── fake chrome.storage.local shared by several "panels" ──
// mode "auto": every get/set completes on the next tick, in call order.
// mode "manual": ops wait in `pending` until the test completes them (any order).
function sharedStorage({ mode = "auto" } = {}) {
  const map = {}; const listeners = new Set(); const pending = []; const log = [];
  const fire = (key, oldValue, newValue) => { for (const cb of [...listeners]) cb({ [key]: { oldValue, newValue } }, "local"); };
  const api = (panel) => ({
    get(key) {
      const op = { kind: "get", panel, key };
      const p = new Promise((res, rej) => {
        op.ok = () => { const ks = Array.isArray(key) ? key : [key]; res(Object.fromEntries(ks.filter((k) => k in map).map((k) => [k, structuredClone(map[k])]))); };
        op.fail = () => rej(new Error("read failed"));
      });
      log.push(op); if (mode === "auto") setImmediate(() => (store.failReads ? op.fail() : op.ok())); else pending.push(op);
      return p;
    },
    set(items) {
      const op = { kind: "set", panel, items: structuredClone(items) };
      const p = new Promise((res, rej) => {
        op.ok = () => { for (const [k, v] of Object.entries(op.items)) { const old = map[k]; map[k] = structuredClone(v); fire(k, old, v); } res(); };
        op.fail = () => rej(new Error("write failed"));
      });
      log.push(op); if (mode === "auto") setImmediate(() => (store.failWrites ? op.fail() : op.ok())); else pending.push(op);
      return p;
    },
  });
  const store = {
    map, log, pending, failReads: false, failWrites: false,
    panel: (name) => api(name),
    onChanged: (cb) => listeners.add(cb),
    // complete the pending op matching pred (first match)
    complete(pred = () => true, how = "ok") { const i = pending.findIndex(pred); assert.ok(i >= 0, "no pending op"); const [op] = pending.splice(i, 1); op[how](); },
    async drain() { while (pending.length) { pending.shift().ok(); await flush(); } },
  };
  return store;
}

const stubRecorder = () => {
  let st = "idle";
  return { state: () => st, async start() { st = "recording"; return {}; },
    async stop() { st = "idle"; return { blob: new Blob(["x"]), durationMs: 1500, reason: "stop" }; }, cancel() { st = "idle"; } };
};
function newConv() {
  let n = 0;
  return createConversation({
    recorder: stubRecorder(),
    transcribe: async () => ({ text: `utterance ${++n}` }),
    translate: async ({ text, targetLanguage }) => ({ translation: `[${targetLanguage}] ${text}`, provider: "t", model: "t" }),
    makeAbortController: () => new AbortController(),
    defaults: CONV_LANG_DEFAULTS,                       // as sidepanel.js passes them
  });
}
// one side panel = one conversation + its preferences + the glue (as in sidepanel.js)
function openPanel(store, name, { clock } = {}) {
  const conv = newConv();
  const shown = { a: null, b: null };
  const prefs = createConvLangPrefs({ storage: store.panel(name), onChanged: store.onChanged, writerId: name, now: clock || (() => Date.now()) });
  const glue = bindConversationLangs({ conv, prefs, sync: (s, d) => { shown[s] = { ...d }; } });
  return { name, conv, prefs, glue, shown, langs: () => ({ a: pick(conv.view().sides.a), b: pick(conv.view().sides.b) }) };
}
const pick = (x) => ({ src: x.src, tgt: x.tgt });
const KA = CONV_LANG_KEYS.a, KB = CONV_LANG_KEYS.b;
const rec = (src, tgt, at = 10, w = "old") => ({ v: 1, src, tgt, at, w });
async function say(conv, side) { assert.equal(await conv.startRecording(side), true); await conv.stop(side); await flush(); }

// ═════════════ defaults (D2) ═════════════
test("CL-0 first-run product defaults «Я» RU→EN, «Собеседник» EN→RU; conversation.js library defaults unchanged", () => {
  assert.deepEqual(pick(CONV_LANG_DEFAULTS.a), { src: "ru", tgt: "en" });
  assert.deepEqual(pick(CONV_LANG_DEFAULTS.b), { src: "en", tgt: "ru" });
  const v = newConv().view().sides;
  assert.deepEqual([pick(v.a), pick(v.b)], [{ src: "ru", tgt: "en" }, { src: "en", tgt: "ru" }]);
  assert.deepEqual([pick(CONV_DEFAULTS.a), pick(CONV_DEFAULTS.b)], [{ src: "ru", tgt: "de" }, { src: "auto", tgt: "ru" }]);
  const sp = readFileSync(new URL("../../app/solar-side/src/sidepanel/sidepanel.js", import.meta.url), "utf8");
  assert.match(sp, /createConversation\(\{[\s\S]{0,600}defaults: CONV_LANG_DEFAULTS/, "the side panel passes the product defaults");
});

// ═════════════ validation (LANG-03 / LANG-04) ═════════════
test("V-1 validDirection: codes, «Авто» only as source of side b, no same language", () => {
  assert.deepEqual(validDirection("a", { src: "ru", tgt: "pl" }), { src: "ru", tgt: "pl" });
  assert.deepEqual(validDirection("b", { src: "auto", tgt: "ru" }), { src: "auto", tgt: "ru" });
  assert.equal(validDirection("a", { src: "auto", tgt: "ru" }), null);
  assert.equal(validDirection("b", { src: "ru", tgt: "auto" }), null);
  assert.equal(validDirection("a", { src: "en", tgt: "en" }), null);
  assert.equal(validDirection("a", { src: "xx", tgt: "en" }), null);
  assert.equal(validDirection("a", null), null);
  assert.equal(validDirection("a", "ru-en"), null);
});
test("V-2 sanitizePrefs: nothing stored → both defaults, nothing repaired", () => {
  for (const got of [undefined, null, {}]) {
    const r = sanitizePrefs(got);
    assert.deepEqual([r.a, r.b], [pick(CONV_LANG_DEFAULTS.a), pick(CONV_LANG_DEFAULTS.b)]);
    assert.deepEqual(r.repaired, []);
  }
});
test("V-3 per-side validation: a broken side falls back, the other choice is kept (LANG-03)", () => {
  const r = sanitizePrefs({ [KA]: rec("ru", "zz", 50), [KB]: rec("auto", "de", 60) });
  assert.deepEqual([r.a, r.b, r.repaired], [{ src: "ru", tgt: "en" }, { src: "auto", tgt: "de" }, ["a"]]);
  for (const bad of ["x", 7, [], { v: 2, src: "ru", tgt: "de" }, { src: "ru", tgt: "de" }, rec("de", "de"), rec("auto", "ru"), rec("ru", "auto")]) {
    const q = sanitizePrefs({ [KA]: bad, [KB]: rec("pl", "ru") });
    assert.deepEqual(q.a, pick(CONV_LANG_DEFAULTS.a), JSON.stringify(bad));
    assert.deepEqual(q.b, { src: "pl", tgt: "ru" });
    assert.deepEqual(q.repaired, ["a"]);
  }
  assert.deepEqual(sanitizeSide("b", { v: 1, src: "en", tgt: "lt", at: -5, w: 3 }), { v: 1, src: "en", tgt: "lt", at: 0, w: "" });   // bad stamp → 0, direction kept
});
test("V-4 newerSide: (at, w) total order; anything beats «nothing valid stored»", () => {
  const x = rec("ru", "de", 10, "a"), y = rec("ru", "pl", 10, "b");
  assert.equal(newerSide(y, x), true); assert.equal(newerSide(x, y), false);
  assert.equal(newerSide(rec("ru", "de", 11, "a"), y), true);
  assert.equal(newerSide(x, null), true);
});

// ═════════════ QA-1 … QA-5, QA-11, QA-12 ═════════════
test("QA-1 empty storage: panel shows RU→EN / EN→RU, nothing is written", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1");
  const r = await p.glue.ready;
  assert.deepEqual(p.langs(), { a: { src: "ru", tgt: "en" }, b: { src: "en", tgt: "ru" } });
  assert.deepEqual(p.shown, p.langs());
  assert.deepEqual(r.applied, ["a", "b"]);
  assert.equal(st.log.filter((o) => o.kind === "set").length, 0);
  assert.deepEqual(Object.keys(st.map), []);
});
test("QA-2 choose «Я» → DE, reopen the panel: the new conversation starts RU→DE", async () => {
  const st = sharedStorage(); const p1 = openPanel(st, "P1"); await p1.glue.ready;
  assert.equal(await p1.glue.change("a", { tgt: "de" }), "written");
  const p2 = openPanel(st, "P2"); await p2.glue.ready;
  assert.deepEqual(p2.langs(), { a: { src: "ru", tgt: "de" }, b: { src: "en", tgt: "ru" } });
  assert.deepEqual(p2.shown.a, { src: "ru", tgt: "de" });
});
test("QA-3 «Собеседник» → Авто survives a restart (new storage reader)", async () => {
  const st = sharedStorage(); const p1 = openPanel(st, "P1"); await p1.glue.ready;
  await p1.glue.change("b", { src: "auto" });
  const p2 = openPanel(st, "P2"); await p2.glue.ready;
  assert.deepEqual(p2.langs().b, { src: "auto", tgt: "ru" });
});
test("QA-4/QA-5 two windows: a choice in window 1 never changes window 2's open conversation; a NEW panel gets it", async () => {
  const st = sharedStorage(); const w1 = openPanel(st, "W1"); const w2 = openPanel(st, "W2");
  await Promise.all([w1.glue.ready, w2.glue.ready]);
  await w1.glue.change("a", { tgt: "pl" }); await w1.glue.change("b", { src: "de" });
  await flush(10);                                           // onChanged delivered to W2 as well
  assert.deepEqual(w2.langs(), { a: { src: "ru", tgt: "en" }, b: { src: "en", tgt: "ru" } });
  assert.deepEqual(w2.shown.a, { src: "ru", tgt: "en" });
  const w3 = openPanel(st, "W3"); await w3.glue.ready;
  assert.deepEqual(w3.langs(), { a: { src: "ru", tgt: "pl" }, b: { src: "de", tgt: "ru" } });
});
test("QA-11 same language: not stored, the conversation keeps its existing rule (same_language on translate)", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1"); await p.glue.ready;
  await p.glue.change("a", { tgt: "de" });
  const before = structuredClone(st.map);
  assert.equal(await p.glue.change("a", { tgt: "ru" }), "blocked");          // RU → RU
  assert.deepEqual(st.map, before);
  assert.deepEqual(p.langs().a, { src: "ru", tgt: "ru" });                    // UI = conversation, as before
  await say(p.conv, "a");
  const e = p.conv.view().entries[0];
  assert.equal(e.translation, ""); assert.equal(e.err, true);                 // existing «совпадают» rule
  const p2 = openPanel(st, "P2"); await p2.glue.ready;
  assert.deepEqual(p2.langs().a, { src: "ru", tgt: "de" });                   // last VALID choice
});
test("QA-12 only the key convLangPrefs is written (translatePrefs / convMics untouched); no storage.session", async () => {
  const st = sharedStorage(); st.map.translatePrefs = { v: 1, source: "auto", target: "ru", updatedAt: 5, writer: "x" };
  st.map.convMics = { v: 1, a: "m1", b: "" };
  const keep = structuredClone(st.map);
  const p = openPanel(st, "P1"); await p.glue.ready;
  await p.glue.change("a", { tgt: "de" }); await p.glue.change("b", { src: "pl" });
  assert.deepEqual(st.map.translatePrefs, keep.translatePrefs);
  assert.deepEqual(st.map.convMics, keep.convMics);
  assert.deepEqual(Object.keys(st.map).sort(), ["convLangPrefs.a", "convLangPrefs.b", "convMics", "translatePrefs"]);
  assert.ok(st.log.filter((o) => o.kind === "set").every((o) => Object.keys(o.items).every((k) => k === KA || k === KB)));
  const src = readFileSync(new URL("../../app/solar-side/src/lib/conv-lang-prefs.js", import.meta.url), "utf8");
  const code = src.replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/storage\.session|translatePrefs|convMics|solarConv/.test(code), "no session / translate / mics / transcript keys in code");
});

// ═════════════ QA-6 / QA-7 / QA-10 (conversation semantics, real conversation.js) ═════════════
test("QA-6 replies of «Я» RU→EN and «Собеседник» EN→RU are translated in the right direction", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1"); await p.glue.ready;
  await say(p.conv, "a"); await say(p.conv, "b");
  const [a, b] = p.conv.view().entries;
  assert.deepEqual([a.src, a.tgt, a.translation.slice(0, 4)], ["ru", "en", "[en]"]);
  assert.deepEqual([b.src, b.tgt, b.translation.slice(0, 4)], ["en", "ru", "[ru]"]);
});
test("QA-7 change mid-conversation: new replies use the new direction, earlier replies keep theirs", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1"); await p.glue.ready;
  await say(p.conv, "a");
  await p.glue.change("a", { tgt: "de" });
  await say(p.conv, "a");
  const [e1, e2] = p.conv.view().entries;
  assert.deepEqual([e1.tgt, e1.translation.slice(0, 4)], ["en", "[en]"]);
  assert.deepEqual([e2.tgt, e2.translation.slice(0, 4)], ["de", "[de]"]);
});
test("QA-10 PL / LT for «Собеседник»: selectable, stored, translated", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1"); await p.glue.ready;
  await p.glue.change("b", { src: "pl" }); await p.glue.change("b", { tgt: "lt" });
  await say(p.conv, "b");
  const e = p.conv.view().entries[0];
  assert.deepEqual([e.src, e.tgt, e.translation.slice(0, 4)], ["pl", "lt", "[lt]"]);
  const p2 = openPanel(st, "P2"); await p2.glue.ready;
  assert.deepEqual(p2.langs().b, { src: "pl", tgt: "lt" });
});

// ═════════════ LANG-02: delayed read, overlapping saves ═════════════
test("E-1 delayed first read: a side the user already changed is not overwritten, the other side is applied", async () => {
  const st = sharedStorage({ mode: "manual" });
  st.map[KA] = rec("ru", "pl"); st.map[KB] = rec("de", "ru");
  const p = openPanel(st, "P1");                                // load() is pending
  const ch = p.glue.change("a", { tgt: "lt" });                 // user acts before the read completes
  st.complete((o) => o.kind === "get" && o.panel === "P1");     // the (slow) initial read lands now
  const r = await p.glue.ready;
  assert.deepEqual(r.applied, ["b"]);
  assert.deepEqual(p.langs(), { a: { src: "ru", tgt: "lt" }, b: { src: "de", tgt: "ru" } });
  await st.drain(); assert.equal(await ch, "written");
  assert.equal(st.map[KA].tgt, "lt");
  assert.equal(st.map[KB].src, "de");                            // the other saved choice is kept
});
test("E-2 a side that is recording or already has replies is not changed by the late read", async () => {
  const st = sharedStorage({ mode: "manual" });
  st.map[KA] = rec("ru", "pl"); st.map[KB] = rec("de", "ru");
  const conv = newConv(); const prefs = createConvLangPrefs({ storage: st.panel("P"), writerId: "P" });
  const glue = bindConversationLangs({ conv, prefs });
  await conv.startRecording("a");                               // «Я» is recording before the read lands
  st.complete((o) => o.kind === "get");
  const r = await glue.ready;
  assert.deepEqual(r.applied, ["b"]);
  assert.deepEqual(pick(conv.view().sides.a), { src: "ru", tgt: "en" });
});
test("E-3 overlapping saves in one panel: one write in flight at a time, queued choices coalesce, the last choice wins", async () => {
  const st = sharedStorage({ mode: "manual" }); const p = openPanel(st, "P1");
  st.complete((o) => o.kind === "get"); await p.glue.ready;
  const r1 = p.glue.change("a", { tgt: "de" });
  await flush();
  assert.equal(st.pending.length, 1);                            // write #1 (a=de) in flight
  assert.equal(st.pending[0].items[KA].tgt, "de");
  const r2 = p.glue.change("a", { tgt: "pl" }); const r3 = p.glue.change("b", { src: "lt" });
  await flush();
  assert.equal(st.pending.length, 1);                            // nothing else starts while #1 is in flight
  await st.drain();
  assert.deepEqual(await Promise.all([r1, r2, r3]), ["written", "written", "written"]);
  const sets = st.log.filter((o) => o.kind === "set");
  assert.equal(sets.length, 2);                                  // #2 carries a=pl and b=lt together
  assert.deepEqual(Object.keys(sets[1].items).sort(), [KA, KB]);
  assert.deepEqual([pick(st.map[KA]), pick(st.map[KB])], [{ src: "ru", tgt: "pl" }, { src: "lt", tgt: "ru" }]);
  assert.ok(sets[1].items[KA].at > sets[0].items[KA].at);        // stamps strictly increase within a panel
});
test("E-3b many changes in one tick: coalesced into one write with the last values", async () => {
  const st = sharedStorage({ mode: "manual" }); const p = openPanel(st, "P1");
  st.complete((o) => o.kind === "get"); await p.glue.ready;
  for (const t of ["de", "pl", "lt", "de"]) p.glue.change("a", { tgt: t });
  await flush(); await st.drain();
  const sets = st.log.filter((o) => o.kind === "set");
  assert.equal(sets.length, 1);
  assert.equal(st.map[KA].tgt, "de");
});
test("E-4 storage read failure: load → defaults (no throw); saving still works and touches only its own side", async () => {
  const st = sharedStorage(); st.failReads = true;
  st.map[KA] = rec("ru", "pl"); st.map[KB] = rec("de", "ru");
  const p = openPanel(st, "P1"); const r = await p.glue.ready;
  assert.equal(r.ok, false); assert.equal(p.prefs.status(), "read-error");
  assert.deepEqual(p.langs(), { a: { src: "ru", tgt: "en" }, b: { src: "en", tgt: "ru" } });
  assert.equal(await p.glue.change("a", { tgt: "lt" }), "written");
  assert.deepEqual(pick(st.map[KA]), { src: "ru", tgt: "lt" });
  assert.deepEqual(st.map[KB], rec("de", "ru"));                 // saved «Собеседник» not destroyed
});
test("E-5 storage write failure: reported, conversation unaffected, the next save succeeds", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1"); await p.glue.ready;
  st.failWrites = true;
  assert.equal(await p.glue.change("a", { tgt: "de" }), "write-error");
  assert.equal(p.prefs.status(), "write-error");
  assert.deepEqual(p.langs().a, { src: "ru", tgt: "de" });
  assert.equal(KA in st.map, false);
  st.failWrites = false;
  assert.equal(await p.glue.change("b", { src: "pl" }), "written");   // the failed «Я» goes out with it
  assert.equal(p.prefs.status(), "ok");
  assert.deepEqual([st.map[KA].tgt, st.map[KB].src], ["de", "pl"]);
});

// ═════════════ two windows writing the shared preferences ═════════════
function fixedClock(start) { let t = start; return () => t; }
test("E-6 two windows change DIFFERENT sides at the same time: both choices survive, no re-writes needed", async () => {
  const st = sharedStorage({ mode: "manual" });
  const w1 = openPanel(st, "W1", { clock: fixedClock(100) }); const w2 = openPanel(st, "W2", { clock: fixedClock(100) });
  st.complete((o) => o.kind === "get" && o.panel === "W1"); st.complete((o) => o.kind === "get" && o.panel === "W2");
  await Promise.all([w1.glue.ready, w2.glue.ready]);
  w1.glue.change("a", { tgt: "de" }); w2.glue.change("b", { src: "pl" });
  await flush();
  st.complete((o) => o.kind === "set" && o.panel === "W2"); await flush();
  st.complete((o) => o.kind === "set" && o.panel === "W1"); await flush();
  await st.drain(); await flush(10);
  assert.deepEqual([st.map[KA].tgt, st.map[KB].src], ["de", "pl"]);
  assert.equal(w1.prefs.stats.reasserts + w2.prefs.stats.reasserts, 0);
  assert.deepEqual([w1.langs().b, w2.langs().a], [{ src: "en", tgt: "ru" }, { src: "ru", tgt: "en" }]);   // open conversations untouched
});
test("E-7 same side, writes land out of order: the NEWER choice ends up stored", async () => {
  const st = sharedStorage({ mode: "manual" });
  const w1 = openPanel(st, "W1", { clock: fixedClock(100) }); const w2 = openPanel(st, "W2", { clock: fixedClock(200) });
  st.complete((o) => o.kind === "get" && o.panel === "W1"); st.complete((o) => o.kind === "get" && o.panel === "W2");
  await Promise.all([w1.glue.ready, w2.glue.ready]);
  w1.glue.change("a", { tgt: "de" });                 // older stamp (100)
  w2.glue.change("a", { tgt: "pl" });                 // newer stamp (200)
  await flush();
  st.complete((o) => o.kind === "set" && o.panel === "W2"); await flush();    // newer lands first
  st.complete((o) => o.kind === "set" && o.panel === "W1"); await flush();    // stale write lands last
  assert.equal(st.map[KA].tgt, "de");
  await st.drain(); await flush(10); await st.drain();
  assert.equal(st.map[KA].tgt, "pl");
  assert.equal(w1.prefs.stats.reasserts, 0);                                 // the older writer never fights back
  assert.deepEqual(w1.langs().a, { src: "ru", tgt: "de" });                  // open conversations keep their own choice
  assert.deepEqual(w2.langs().a, { src: "ru", tgt: "pl" });
});
test("E-8 re-writes are bounded: storage that keeps reverting gets at most MAX_REASSERT re-writes per own stamp", async () => {
  const st = sharedStorage(); const p = openPanel(st, "P1", { clock: fixedClock(500) }); await p.glue.ready;
  await p.glue.change("a", { tgt: "de" });
  const stale = rec("ru", "pl", 1, "x");
  for (let i = 0; i < 20; i++) { p.prefs.handleChange("a", stale); await flush(); st.map[KA] = structuredClone(stale); }
  assert.ok(p.prefs.stats.reasserts <= MAX_REASSERT, `reasserts ${p.prefs.stats.reasserts}`);
});
test("E-9 randomized interleavings (200 seeds, 3 windows): the newest choice per side ends up stored", async () => {
  let seed = 1; const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const langs = ["de", "pl", "lt", "ru"];
  let maxReasserts = 0;
  for (let run = 0; run < 200; run++) {
    seed = run + 1;
    const st = sharedStorage({ mode: "manual" });
    const ws = ["W1", "W2", "W3"].map((n, i) => openPanel(st, n, { clock: (() => { let t = 1000 + i; return () => (t += 3); })() }));
    while (st.pending.length) { st.pending.shift().ok(); await flush(1); }
    await Promise.all(ws.map((w) => w.glue.ready));
    for (let k = 0; k < 6; k++) {
      const w = ws[Math.floor(rnd() * 3)]; const side = rnd() < 0.5 ? "a" : "b";
      const val = langs[Math.floor(rnd() * 4)];
      w.glue.change(side, side === "a" ? { tgt: val === "ru" ? "en" : val } : { src: val });
      while (st.pending.length && rnd() < 0.5) { st.pending.splice(Math.floor(rnd() * st.pending.length), 1)[0].ok(); await flush(1); }
    }
    for (let g = 0; g < 500 && st.pending.length; g++) { st.pending.splice(Math.floor(rnd() * st.pending.length), 1)[0].ok(); await flush(2); }
    for (let g = 0; g < 5; g++) { await flush(10); await st.drain(); }
    for (const s of ["a", "b"]) {
      const own = ws.map((w) => w.prefs.own(s)).filter(Boolean);
      if (!own.length) continue;
      const newest = own.reduce((x, y) => (newerSide(y, x) ? y : x));
      const stored = st.map[CONV_LANG_KEYS[s]];
      assert.deepEqual(stored, newest, `seed ${run + 1} side ${s}`);
    }
    maxReasserts = Math.max(maxReasserts, ...ws.map((w) => w.prefs.stats.reasserts));
  }
  assert.ok(maxReasserts <= 6, `max re-writes per panel ${maxReasserts}`);
});
