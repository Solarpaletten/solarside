// ask 2 r4
// answer 2 r4
// CHECK ID: SS-L15-RECON-002
// FILE: tests/js/conv-store.test.mjs
// REVISION: r4 (r1 = answer 2 r1; r2 = + T-R1B; r3 = + T-E5c ownerWindowGone; r4 = + T-R3B)
// tests/js/conv-store.test.mjs — L1.5 S1 · conv-store
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  KEY_PREFIX, SCHEMA, HEARTBEAT_MS, STALE_MS, RETRY_MS,
  isConvId, newConvId, convKeys, parseConvParam, pickLatest, readConversation, deriveState,
  makePing, isPing, makePong, isValidPong, answerPing, pingOwner,
  estimateBytes, classifyStorageError, createWriter, ownerWindowStatus,
} from "../../app/solar-side/src/lib/conv-store.js";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ID2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const flush = () => new Promise((r) => setImmediate(r));

function clock() {
  let t = 1_000_000, n = 0; const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = ++n; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        let best = null;
        for (const [id, x] of timers) if (x.at <= end && (!best || x.at < best[1].at)) best = [id, x];
        if (!best) break;
        timers.delete(best[0]); t = best[1].at; best[1].fn(); await flush();
      }
      t = end; await flush();
    },
  };
}

// storage whose set() completes only when the test says so; applies items at completion
function manualStorage() {
  const map = {}; const calls = []; const removes = [];
  return {
    map, calls, removes,
    set(items) {
      let res, rej; const p = new Promise((a, b) => { res = a; rej = b; });
      calls.push({ items: structuredClone(items), state: "pending",
        ok() { Object.assign(map, structuredClone(items)); this.state = "done"; res(); },
        fail(e) { this.state = "failed"; rej(e); } });
      return p;
    },
    remove(k) { removes.push(k); }, clear() { removes.push("*"); },
    get: async (keys) => Object.fromEntries(keys.filter((x) => x in map).map((x) => [x, structuredClone(map[x])])),
    pendingCalls() { return calls.filter((c) => c.state === "pending"); },
  };
}
// storage that completes after `latency` ms on the fake clock
function timedStorage(c, latency = 20, failWhen = () => null) {
  const s = manualStorage();
  const set = s.set.bind(s);
  s.set = (items) => {
    const p = set(items); const call = s.calls.at(-1);
    c.setTimer(() => { const e = failWhen(items); if (e) call.fail(e); else call.ok(); }, latency);
    return p;
  };
  return s;
}
const mk = (c, storage, extra = {}) => createWriter({ id: ID, windowId: 7, storage, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...extra });
const snap = (n) => ({ entries: Array.from({ length: n }, (_, i) => ({ side: "a", original: `o${i}`, translation: `t${i}` })) });

// ───────────────────────── ids, keys, parsing ─────────────────────────
test("S1-1 ids: UUID check, lower-case, keys only under solarConv:<id>", () => {
  assert.ok(isConvId(ID)); assert.ok(!isConvId(ID.toUpperCase())); assert.ok(!isConvId("x")); assert.ok(!isConvId(null));
  assert.equal(newConvId(() => ID.toUpperCase()), ID);
  assert.throws(() => newConvId(() => "nope"));
  const k = convKeys(ID);
  for (const key of [k.meta, ...k.feed, ...k.beat]) assert.ok(key.startsWith(`${KEY_PREFIX}${ID}:`));
  assert.deepEqual(k.feed, [`solarConv:${ID}:feed:0`, `solarConv:${ID}:feed:1`]);
  assert.throws(() => convKeys("solarConvFeed"));
});

test("S1-2 parseConvParam: #c, ?c, hash wins, invalid → null", () => {
  const base = "chrome-extension://abc/src/sidepanel/conversation-full.html";
  assert.equal(parseConvParam(`${base}#c=${ID}`), ID);
  assert.equal(parseConvParam(`${base}?c=${ID}`), ID);
  assert.equal(parseConvParam(`${base}?c=${ID2}#c=${ID}`), ID);
  assert.equal(parseConvParam(`${base}#c=${ID.toUpperCase()}`), ID);
  assert.equal(parseConvParam(base), null);
  assert.equal(parseConvParam(`${base}#c=garbage`), null);
  assert.equal(parseConvParam("not a url"), null);
});

test("S1-3 pickLatest / readConversation: highest valid seq; foreign id or bad schema ignored", async () => {
  const a = { v: SCHEMA, id: ID, seq: 3, entries: [] }, b = { v: SCHEMA, id: ID, seq: 4, entries: [] };
  assert.equal(pickLatest(a, b, ID), b); assert.equal(pickLatest(b, a, ID), b);
  assert.equal(pickLatest({ ...b, id: ID2 }, a, ID), a);
  assert.equal(pickLatest({ ...b, v: 1 }, a, ID), a);
  assert.equal(pickLatest({ ...b, seq: 0 }, null, ID), null);
  const k = convKeys(ID);
  const get = async () => ({ [k.meta]: { v: SCHEMA, id: ID, windowId: 1, createdAt: 1 }, [k.feed[0]]: a, [k.feed[1]]: b, solarConvFeed: { v: 1, entries: ["legacy"] } });
  const r = await readConversation(get, ID);
  assert.equal(r.feed.seq, 4); assert.equal(r.beat, null); assert.equal(r.meta.windowId, 1);
});

// ───────────────────────── reader state (C2) ─────────────────────────
test("T-C2b deriveState: only the owner's record says ended; a failed ping is UNKNOWN, never ended", () => {
  const now = 5_000_000;
  const conv = (beat) => ({ meta: { id: ID }, feed: null, beat });
  assert.equal(deriveState(null, now), "not-found");
  assert.equal(deriveState({ meta: null, feed: null, beat: null }, now), "not-found");
  assert.equal(deriveState(conv({ state: "ended", lastSeen: now }), now, { ping: "alive" }), "ended");
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - 1000 }), now), "active");
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - STALE_MS - 1 }), now), "stale");
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - STALE_MS - 1 }), now, { ping: "pending" }), "stale");
  for (const p of ["no-answer", "timeout", "invalid", "error"]) {
    assert.equal(deriveState(conv({ state: "active", lastSeen: now - 99_000 }), now, { ping: p }), "unknown", p);
  }
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - 99_000 }), now, { ping: "alive" }), "active");
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - 99_000 }), now, { ping: "timeout", panelsZero: true }), "gone-confirmed");
  assert.equal(deriveState(conv(null), now, { ping: "timeout" }), "unknown");
});

test("T-C2a ping protocol: foreign id / nonce / shape rejected; owner answers only its own id", () => {
  const p = makePing(ID, "n1");
  assert.ok(isPing(p)); assert.ok(!isPing({ ...p, v: 1 })); assert.ok(!isPing({ type: "PROCESS_SELECTION" }));
  assert.ok(isValidPong(makePong(ID, "n1"), ID, "n1"));
  assert.ok(!isValidPong(makePong(ID2, "n1"), ID, "n1"));
  assert.ok(!isValidPong(makePong(ID, "n2"), ID, "n1"));
  assert.ok(!isValidPong({ ok: false, error: "Unknown message type" }, ID, "n1"));   // existing service-worker reply shape
  assert.deepEqual(answerPing(ID, p), makePong(ID, "n1"));
  assert.equal(answerPing(ID2, p), null);
  assert.equal(answerPing(ID, { type: "OPEN_SIDEPANEL" }), null);
});

test("T-C2c pingOwner: alive / invalid (another listener answered first) / no-answer / error / timeout (held channel)", async () => {
  const c = clock(); const o = { setTimer: c.setTimer, clearTimer: c.clearTimer, timeoutMs: 2000 };
  assert.equal(await pingOwner(async (m) => makePong(m.id, m.nonce), ID, "n", o), "alive");
  assert.equal(await pingOwner(async () => ({ ok: false, error: "Unknown message type" }), ID, "n", o), "invalid");
  assert.equal(await pingOwner(async () => undefined, ID, "n", o), "no-answer");
  assert.equal(await pingOwner(async () => { throw new Error("Receiving end does not exist."); }, ID, "n", o), "error");
  assert.equal(await pingOwner(() => { throw new Error("sync"); }, ID, "n", o), "error");
  const held = pingOwner(() => new Promise(() => {}), ID, "n", o);
  await c.advance(1999); let settled = false; held.then(() => { settled = true; }); await flush(); assert.equal(settled, false);
  await c.advance(1); assert.equal(await held, "timeout");
});

test("S1-4 estimateBytes counts UTF-8; classifyStorageError", () => {
  assert.equal(estimateBytes("k", "ab"), 1 + 4);
  assert.equal(estimateBytes("k", "жж"), 1 + 2 + 4);         // Cyrillic = 2 bytes per char
  assert.ok(estimateBytes("k", "😀") >= 1 + 2 + 4);
  assert.equal(classifyStorageError(new Error("Session storage quota bytes exceeded. Values were not stored.")), "quota");
  assert.equal(classifyStorageError(new Error("QUOTA_BYTES quota exceeded")), "quota");
  assert.equal(classifyStorageError(new Error("boom")), "other");
});

// ───────────────────────── writer: queue (C1, C5, C6) ─────────────────────────
test("S1-5 start: meta once + active beat; meta never rewritten; I8 only own keys", async () => {
  const c = clock(); const s = timedStorage(c); const w = mk(c, s);
  w.start(); await c.advance(50);
  const k = convKeys(ID);
  assert.deepEqual(Object.keys(s.calls[0].items).sort(), [k.beat[1], k.meta].sort());
  assert.equal(s.map[k.meta].windowId, 7);
  w.schedule(snap(1), { urgent: true }); await c.advance(50);
  await c.advance(HEARTBEAT_MS * 3);
  const metaWrites = s.calls.filter((x) => k.meta in x.items).length;
  assert.equal(metaWrites, 1);
  for (const call of s.calls) for (const key of Object.keys(call.items)) assert.ok(key.startsWith(`${KEY_PREFIX}${ID}:`), key);
});

test("T-C1a at most ONE storage.set in flight during normal operation", async () => {
  const c = clock(); const s = manualStorage(); const w = mk(c, s);
  w.start(); await flush();
  for (let i = 1; i <= 20; i += 1) { w.schedule(snap(i), { urgent: i % 3 === 0 }); w.heartbeat(); await c.advance(10); }
  assert.equal(s.pendingCalls().length, 1); assert.equal(w.status().maxInflight, 1);
  while (s.pendingCalls().length) { s.pendingCalls()[0].ok(); await flush(); await c.advance(300); assert.ok(s.pendingCalls().length <= 1); }
  assert.equal(w.status().maxInflight, 1);
  const r = await readConversation(s.get, ID);
  assert.equal(r.feed.entries.length, 20, "the newest snapshot reached storage");
});

test("S1-6 debounce 250 ms coalesces; urgent flushes at once; maxWait bounds continuous updates", async () => {
  const c = clock(); const s = timedStorage(c, 5); const w = mk(c, s);
  w.start(); await c.advance(10); const n0 = s.calls.length;
  w.schedule(snap(1)); await c.advance(100); w.schedule(snap(2)); await c.advance(100);
  assert.equal(s.calls.length, n0, "nothing written inside the debounce window");
  await c.advance(300);
  assert.equal(s.calls.length, n0 + 1); assert.equal(Object.values(s.calls.at(-1).items).find((v) => v.entries).entries.length, 2);
  w.schedule(snap(3), { urgent: true }); await flush();
  assert.equal(s.calls.length, n0 + 2, "urgent → immediate");
  const before = s.calls.length;
  for (let i = 0; i < 40; i += 1) { w.schedule(snap(10 + i)); await c.advance(100); }   // 4 s of updates every 100 ms
  assert.ok(s.calls.length - before >= 3, `continuous updates flushed ${s.calls.length - before}× in 4 s (maxWait)`);
});

test("T-C1c / I9 after end(): no schedule, no heartbeat, no retry writes", async () => {
  const c = clock(); const s = timedStorage(c, 5); const w = mk(c, s);
  w.start(); w.schedule(snap(2), { urgent: true }); await c.advance(50);
  const pe = w.end("pagehide"); await c.advance(10); assert.equal(await pe, true);
  const n = s.calls.length;
  assert.equal(w.schedule(snap(3)), false); w.heartbeat(); w.end("again");
  await c.advance(HEARTBEAT_MS * 5);
  assert.equal(s.calls.length, n); assert.equal(c.pending(), 0, "no timer left");
  const r = await readConversation(s.get, ID);
  assert.equal(r.beat.state, "ended"); assert.equal(r.beat.endReason, "pagehide"); assert.equal(r.feed.entries.length, 2);
});

test("T-C1b / T-C5 E-END: every delivery order of (in-flight, final) → a complete snapshot, never older than the last completed write", async () => {
  const orders = ["A,B", "B,A", "A", "B", "none", "Afail,B", "A,Bfail", "Afail,Bfail"];
  for (const order of orders) {
    const c = clock(); const s = manualStorage(); const w = mk(c, s);
    w.start(); await flush(); s.pendingCalls()[0].ok(); await flush();
    w.schedule(snap(1), { urgent: true }); await flush(); s.pendingCalls()[0].ok(); await flush();   // completed: seq 1
    const lastCompleted = (await readConversation(s.get, ID)).feed;
    w.schedule(snap(2), { urgent: true }); await flush();                                          // A in flight: seq 2
    w.schedule(snap(3));                                                                           // newest, not yet sent
    const pend = w.end("pagehide"); await flush();                                                 // B = final, seq 3
    const [A, B] = s.pendingCalls();
    assert.ok(A && B, `${order}: two operations in flight only at E-END`);
    assert.equal(w.status().maxInflight, 2);
    const slotA = Object.keys(A.items).find((x) => x.includes(":feed:")), slotB = Object.keys(B.items).find((x) => x.includes(":feed:"));
    assert.notEqual(slotA, slotB, "final write targets the OTHER feed slot");
    const bA = Object.keys(A.items).find((x) => x.includes(":beat:")), bB = Object.keys(B.items).find((x) => x.includes(":beat:"));
    if (bA) assert.notEqual(bA, bB, "and the OTHER beat slot");
    const act = { A: () => A.ok(), B: () => B.ok(), Afail: () => A.fail(new Error("x")), Bfail: () => B.fail(new Error("x")) };
    for (const step of order === "none" ? [] : order.split(",")) { act[step](); await flush(); }
    if (order === "none") { /* document destroyed before anything landed */ }
    const r = await readConversation(s.get, ID);
    const expect = { "A,B": 3, "B,A": 3, A: 2, B: 3, none: 1, "Afail,B": 3, "A,Bfail": 2, "Afail,Bfail": 1 }[order];
    assert.equal(r.feed.seq, expect, order);
    assert.equal(r.feed.entries.length, expect, `${order}: snapshot is complete and matches its seq`);
    assert.ok(r.feed.seq >= lastCompleted.seq, `${order}: not older than the last completed write`);
    if (order.includes("B") && !order.includes("Bfail")) assert.equal(r.beat.state, "ended", order);
    void pend;
  }
});

test("T-C5b property: 300 random runs of schedules / beats / completions / failures, then end() with any delivery order", async () => {
  let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let run = 0; run < 300; run += 1) {
    const c = clock(); const s = manualStorage(); const w = mk(c, s); w.start(); await flush();
    let n = 0, lastApplied = 0;
    for (let step = 0; step < 25; step += 1) {
      const r = rnd();
      if (r < 0.4) { n += 1; w.schedule(snap(n), { urgent: rnd() < 0.5 }); }
      else if (r < 0.55) w.heartbeat();
      else if (r < 0.85) { const p = s.pendingCalls()[0]; if (p) { if (rnd() < 0.2) p.fail(new Error("quota exceeded")); else p.ok(); } }
      else await c.advance(Math.floor(rnd() * 2000));
      await flush();
      assert.ok(w.status().inflight <= 1, "≤ 1 in flight before end()");
      const f = (await readConversation(s.get, ID)).feed; if (f) { assert.ok(f.seq >= lastApplied, "reader never goes back"); lastApplied = f.seq; assert.equal(f.entries.length > 0, true); }
    }
    if (n === 0) { n = 1; w.schedule(snap(1)); }
    w.end("pagehide"); await flush();
    const pend = s.pendingCalls(); assert.ok(pend.length <= 2, "≤ 2 in flight at E-END");
    const order = rnd() < 0.5 ? pend : pend.slice().reverse();
    let landed = false;
    for (const p of order) { if (rnd() < 0.85) { p.ok(); landed = true; } else p.fail(new Error("x")); await flush(); }
    const f = (await readConversation(s.get, ID)).feed;
    if (!f) { assert.equal(lastApplied, 0, "feed may be absent only if no feed write ever landed"); continue; }
    void landed;
    assert.ok(f.seq >= lastApplied, "final view not older than the last completed write");
    assert.ok(f.entries.every((e, i) => e.original === `o${i}`), "complete snapshot");
  }
});

test("T-C6 heartbeat never starves: continuous urgent feed updates, beat gap ≤ heartbeat + one operation", async () => {
  const c = clock(); const s = timedStorage(c, 70); const w = mk(c, s);
  w.start();
  const seen = [];
  for (let i = 0; i < 1200; i += 1) {                 // 60 s, an urgent update every 50 ms; storage slower (70 ms) → feed is ALWAYS pending
    w.schedule(snap(1 + (i % 5)), { urgent: true });
    await c.advance(50);
    const b = (await readConversation(s.get, ID)).beat; if (b && (!seen.length || seen.at(-1) !== b.lastSeen)) seen.push(b.lastSeen);
  }
  const gaps = seen.slice(1).map((x, i) => x - seen[i]);
  assert.ok(seen.length >= 5, `beats seen ${seen.length}`);
  assert.ok(Math.max(...gaps) <= HEARTBEAT_MS + 150, `max beat gap ${Math.max(...gaps)} ms`);
});

test("I11 hung storage.set: no second write is started, 'hung' is reported, end() still writes (E-END)", async () => {
  const c = clock(); const s = manualStorage(); const st = []; const w = mk(c, s, { onStatus: (x) => st.push(x.kind), hangMs: 15_000 });
  w.start(); await flush(); s.pendingCalls()[0].ok(); await flush();
  w.schedule(snap(1), { urgent: true }); await flush();     // this one never completes
  for (let i = 0; i < 10; i += 1) { w.schedule(snap(2 + i), { urgent: true }); w.heartbeat(); await c.advance(5_000); }
  assert.equal(s.pendingCalls().length, 1); assert.ok(st.includes("hung"));
  w.end("pagehide"); await flush();
  assert.equal(s.pendingCalls().length, 2); s.pendingCalls()[1].ok(); await flush();
  const r = await readConversation(s.get, ID);
  assert.equal(r.beat.state, "ended"); assert.equal(r.feed.entries.length, 11);
});

// ───────────────────────── quota (C4) / no deletion (C7) ─────────────────────────
test("T-C4a quota error: warning, retries 1 s / 5 s / 30 s, newest snapshot written after recovery, nothing removed", async () => {
  const c = clock(); let full = true; const st = [];
  const s = timedStorage(c, 5, () => (full ? new Error("Session storage quota bytes exceeded. Values were not stored.") : null));
  const w = mk(c, s, { onStatus: (x) => st.push(x.kind === "error" ? `error:${x.cls}` : x.kind) });
  w.start(); w.schedule(snap(1), { urgent: true }); await c.advance(10);
  assert.ok(st.includes("error:quota")); assert.equal(w.status().error, "quota");
  const t0 = s.calls.length;
  await c.advance(RETRY_MS[0] + 10); assert.equal(s.calls.length, t0 + 1, "retry after 1 s");
  w.schedule(snap(5));                                       // the user keeps talking
  await c.advance(RETRY_MS[1] + 10); assert.equal(s.calls.length, t0 + 2, "retry after 5 s");
  full = false;
  await c.advance(RETRY_MS[2] + 10);
  const r = await readConversation(s.get, ID);
  assert.equal(r.feed.entries.length, 5, "newest snapshot, nothing lost from the panel's copy");
  assert.equal(st.at(-1), "ok"); assert.equal(w.status().error, null);
  assert.deepEqual(s.removes, []);
});

test("T-C7 / I10 no deletion anywhere: the module never calls remove / clear", async () => {
  const src = readFileSync(new URL("../../app/solar-side/src/lib/conv-store.js", import.meta.url), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/\.remove\s*\(|\.clear\s*\(/.test(src), "no remove( / clear( call in code");
  assert.ok(!/chrome\./.test(src), "no chrome.* call in code (injected only)");
  assert.ok(!/solarConvFeed/.test(src), "legacy key never touched");
});

test("T-R1B / I12 snapshot immutability: caller mutates entries after schedule() → write and end() keep the scheduled content", async () => {
  const c = clock(); const s = manualStorage(); const w = mk(c, s);
  w.start(); await flush(); s.pendingCalls()[0].ok(); await flush();
  const entries = [{ side: "a", original: "o0", translation: "t0", status: "transcribing" }];
  w.schedule({ entries }, { urgent: true }); await flush();       // write #1 in flight
  entries[0].status = "ready"; entries[0].original = "MUTATED"; entries.push({ side: "b", original: "late" });
  const pending = s.pendingCalls()[0];
  const fed = Object.values(pending.items).find((v) => v.entries);
  assert.deepEqual(fed.entries, [{ side: "a", original: "o0", translation: "t0", status: "transcribing" }]);
  pending.ok(); await flush();
  const nested = [{ side: "a", original: "x", meta: { lang: "en" } }];
  w.schedule({ entries: nested });                                // not yet sent
  nested[0].meta.lang = "MUTATED";
  w.end("pagehide"); await flush();
  const fin = s.pendingCalls().at(-1); fin.ok(); await flush();
  const r = await readConversation(s.get, ID);
  assert.equal(r.feed.entries[0].meta.lang, "en", "end() writes the copy taken at schedule()");
  assert.equal(r.feed.entries[0].original, "x");
});

test("T-E5c ownerWindowGone: the owner's window no longer exists → gone-confirmed (even with a fresh beat); never 'ended'", () => {
  const now = 9_000_000;
  const conv = (beat) => ({ meta: { id: ID, windowId: 3 }, feed: null, beat });
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - 500 }), now, { ownerWindowGone: true }), "gone-confirmed");
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - 99_000 }), now, { ping: "timeout", ownerWindowGone: true }), "gone-confirmed");
  assert.equal(deriveState(conv({ state: "ended", lastSeen: now }), now, { ownerWindowGone: true }), "ended", "an owner record still wins");
  assert.equal(deriveState(conv({ state: "active", lastSeen: now - 99_000 }), now, { ping: "timeout", ownerWindowGone: false }), "unknown");
});

test("T-R3B ownerWindowStatus: 'gone' only for the exact Chrome text with the SAME id; everything else 'unknown'", async () => {
  const calls = [];
  const get = (behaviour) => async (id) => { calls.push(id); return behaviour(id); };
  const fail = (msg) => () => { throw new Error(msg); };
  assert.equal(await ownerWindowStatus(get((id) => ({ id })), 7), "exists");
  assert.equal(await ownerWindowStatus(get(fail("No window with id: 7.")), 7), "gone");          // measured Chromium 153 text
  assert.equal(await ownerWindowStatus(get(fail("No window with id: 8.")), 7), "unknown", "message about another window");
  assert.equal(await ownerWindowStatus(get(fail("Access denied")), 7), "unknown");
  assert.equal(await ownerWindowStatus(get(fail("Error in invocation of windows.get(integer windowId): No matching signature.")), 7), "unknown");
  assert.equal(await ownerWindowStatus(get(() => ({ id: 99 })), 7), "unknown", "odd answer");
  assert.equal(await ownerWindowStatus(get(() => undefined), 7), "unknown");
  const before = calls.length;
  for (const bad of [-1, null, undefined, "7", 1.5, NaN]) assert.equal(await ownerWindowStatus(get((id) => ({ id })), bad), "unknown", String(bad));
  assert.equal(calls.length, before, "invalid ids are never even looked up");
  assert.equal(await ownerWindowStatus(undefined, 7), "unknown");
  const conv = { meta: { id: ID, windowId: 7 }, feed: null, beat: { state: "active", lastSeen: 0 } };
  const st = await ownerWindowStatus(get(fail("Access denied")), 7);
  assert.equal(deriveState(conv, 99_000_000, { ping: "timeout", ownerWindowGone: st === "gone" }), "unknown", "uncertain API error never becomes gone-confirmed");
});
// END — ask 2 r4 / answer 2 r4
