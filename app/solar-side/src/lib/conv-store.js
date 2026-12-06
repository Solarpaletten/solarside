// ask 2 r4
// answer 2 r4
// CHECK ID: SS-L15-RECON-002
// FILE: app/solar-side/src/lib/conv-store.js
// REVISION: r4 (r1 = answer 2 r1; r2 = R1-B snapshot immutability; r3 = E5c ownerWindowGone + E4 bytes note;
//           r4 = R3-B ownerWindowStatus: only a proven 'No window with id: <same id>' means gone) · baseline be2f8aa
// src/lib/conv-store.js — Solar Side · L1.5 Session Binding · storage layer (S1)
//
// One conversation = one id (UUID) = one OWNER (the side panel document that created it).
// Keys (chrome.storage.session, injected as `storage`):
//   solarConv:<id>:meta          written ONCE by the owner  {v, id, windowId, createdAt}
//   solarConv:<id>:feed:0 | :1   double slot, full snapshot {v, id, seq, updated, entries}
//   solarConv:<id>:beat:0 | :1   double slot, liveness      {v, id, seq, state, lastSeen, endedAt?, endReason?}
// A reader takes, per key, the slot with the HIGHEST seq. Every slot record is a complete
// snapshot (never a patch), so a reader never combines two slots.
//
// Invariants:
//   I8  single writer: a writer touches only the keys of its own id.
//   I9  terminal: after end() nothing is written any more (no schedule, no heartbeat, no retry).
//   I10 no deletion: this module never removes or clears storage (cleanup = backlog L1.6).
//   I12 snapshot immutability: schedule() deep-copies the entries (structuredClone, JSON fallback);
//       later in-place changes by the caller never leak into a write or into end().
//   I11 at most ONE storage.set in flight; the ONLY exception is end() (E-END), which may add a
//       second one. Its seq is strictly higher, so it targets the OTHER slot of the in-flight
//       write: whatever order the two land in, the reader sees a complete snapshot, never older
//       than the last write that completed before end().
// Not guaranteed (honest boundary): that end()'s write lands before the document is destroyed.
// If it does not, storage keeps the last completed write; readers then derive stale/unknown.
//
// No chrome.* call in this file: storage, clock and timers are injected (node:test friendly).

export const KEY_PREFIX = "solarConv:";
export const SCHEMA = 2;
export const HEARTBEAT_MS = 10_000;
export const STALE_MS = 30_000;
export const DEBOUNCE_MS = 250;
export const MAX_WAIT_MS = 1_000;          // continuous non-urgent updates still flush at least this often
export const HANG_MS = 15_000;             // a storage.set pending this long is reported (never doubled)
export const RETRY_MS = Object.freeze([1_000, 5_000, 30_000]);
export const PING_TIMEOUT_MS = 2_000;
export const PING_TYPE = "solarConvPing";
export const PONG_TYPE = "solarConvPong";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isObj = (o) => !!o && typeof o === "object" && !Array.isArray(o);
const isSeq = (n) => Number.isInteger(n) && n > 0;
const deepCopy = (v) => {
  try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
};

export function isConvId(s) {
  return typeof s === "string" && UUID_RE.test(s);
}

export function newConvId(randomUUID) {
  const id = String(randomUUID()).toLowerCase();
  if (!isConvId(id)) throw new Error("conv-store: randomUUID() did not return a UUID");
  return id;
}

export function convKeys(id) {
  if (!isConvId(id)) throw new Error("conv-store: invalid conversation id");
  const p = KEY_PREFIX + id;
  return { meta: `${p}:meta`, feed: [`${p}:feed:0`, `${p}:feed:1`], beat: [`${p}:beat:0`, `${p}:beat:1`] };
}

// "…conversation-full.html#c=<id>" or "…?c=<id>" → id | null (hash wins over query)
export function parseConvParam(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  const fromHash = new URLSearchParams(u.hash.replace(/^#/, "")).get("c");
  const raw = fromHash !== null ? fromHash : u.searchParams.get("c");
  const id = typeof raw === "string" ? raw.toLowerCase() : null;
  return isConvId(id) ? id : null;
}

function validRecord(r, id) {
  return isObj(r) && r.v === SCHEMA && r.id === id && isSeq(r.seq);
}

// the slot with the highest valid seq, or null
export function pickLatest(a, b, id) {
  const okA = validRecord(a, id), okB = validRecord(b, id);
  if (okA && okB) return a.seq >= b.seq ? a : b;
  return okA ? a : okB ? b : null;
}

// get(keys[]) → Promise<{key: value}>  (chrome.storage.session.get compatible)
export async function readConversation(get, id) {
  const k = convKeys(id);
  const o = (await get([k.meta, ...k.feed, ...k.beat])) || {};
  const m = o[k.meta];
  const meta = isObj(m) && m.v === SCHEMA && m.id === id ? m : null;
  return { id, meta, feed: pickLatest(o[k.feed[0]], o[k.feed[1]], id), beat: pickLatest(o[k.beat[0]], o[k.beat[1]], id) };
}

// Reader-side state. Only the owner's own record can say "ended"; a missing ping answer
// never does. ping: undefined | "pending" | "alive" | "no-answer" | "timeout" | "invalid" | "error"
// panelsZero: true only when getContexts(SIDE_PANEL) positively answered "no panel at all".
// ownerWindowGone: true only when ownerWindowStatus() === "gone" (R3-B) — a side panel cannot
// outlive its window (E5c: closing the window destroys the panel before its final "ended" write lands).
export function deriveState(conv, now, { ping, panelsZero = false, ownerWindowGone = false } = {}) {
  if (!conv || (!conv.meta && !conv.feed && !conv.beat)) return "not-found";
  const beat = conv.beat;
  if (beat && beat.state === "ended") return "ended";
  if (ping === "alive") return "active";
  if (panelsZero === true || ownerWindowGone === true) return "gone-confirmed";
  if (beat && Number.isFinite(beat.lastSeen) && now - beat.lastSeen <= STALE_MS) return "active";
  if (ping === undefined || ping === "pending") return "stale";
  return "unknown";
}

// R3-B · getWindow(id) → Promise (chrome.windows.get). "exists" | "gone" | "unknown".
// "gone" ONLY when the id is a valid window id (integer ≥ 0; -1 = WINDOW_ID_NONE is not) AND Chrome
// answered exactly "No window with id: <that id>." (measured text, Chromium 153). Any other error
// (permission, invocation, transport), a wrong id in the message or an odd answer → "unknown".
const NO_WINDOW_RE = /^No window with id: (-?\d+)\.?$/;
export async function ownerWindowStatus(getWindow, windowId) {
  if (!Number.isInteger(windowId) || windowId < 0 || typeof getWindow !== "function") return "unknown";
  try {
    const w = await getWindow(windowId);
    return w && w.id === windowId ? "exists" : "unknown";
  } catch (e) {
    const m = NO_WINDOW_RE.exec(String((e && e.message) || e).trim());
    return m && Number(m[1]) === windowId ? "gone" : "unknown";
  }
}

// ── ping protocol (transport-agnostic: the transport is chosen in S4 after E3) ──
export function makePing(id, nonce) { return { type: PING_TYPE, v: SCHEMA, id, nonce }; }
export function isPing(msg) { return isObj(msg) && msg.type === PING_TYPE && msg.v === SCHEMA && isConvId(msg.id) && typeof msg.nonce === "string"; }
export function makePong(id, nonce) { return { type: PONG_TYPE, v: SCHEMA, id, nonce, alive: true }; }
export function isValidPong(msg, id, nonce) {
  return isObj(msg) && msg.type === PONG_TYPE && msg.v === SCHEMA && msg.id === id && msg.nonce === nonce && msg.alive === true;
}
// The owner's handler: a pong ONLY for its own id; anything else → null (the caller must then
// neither answer nor keep the channel open).
export function answerPing(selfId, msg) {
  return isPing(msg) && msg.id === selfId ? makePong(selfId, msg.nonce) : null;
}

// send(msg) → Promise<response>. Resolves to "alive" | "invalid" | "no-answer" | "timeout" | "error";
// never throws. Only "alive" proves anything; every other result means UNKNOWN.
export function pingOwner(send, id, nonce, { timeoutMs = PING_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimer(t); resolve(r); } };
    const t = setTimer(() => finish("timeout"), timeoutMs);
    let p;
    try { p = send(makePing(id, nonce)); } catch { finish("error"); return; }
    Promise.resolve(p).then(
      (res) => finish(res === undefined || res === null ? "no-answer" : isValidPong(res, id, nonce) ? "alive" : "invalid"),
      () => finish("error"));
  });
}

// ── size / errors ──
// E4 (Chromium 153): real getBytesInUse() = 1.5–2.9 × this UTF-8 estimate (emoji worst). The estimate
// is for logs only; any quota decision must use storage.getBytesInUse(). QUOTA_BYTES measured: 10 485 760.
export const REAL_BYTES_FACTOR_MAX = 3;
const enc = new TextEncoder();
export function estimateBytes(key, value) {
  return enc.encode(String(key)).length + enc.encode(JSON.stringify(value === undefined ? null : value)).length;
}
export function classifyStorageError(e) {
  const m = String((e && e.message) || e || "");
  return /quota/i.test(m) ? "quota" : "other";
}

// ── the owner's writer ──
// storage: { set(items) → Promise }   onStatus({kind:"ok"|"error"|"hung", cls?, error?})
export function createWriter({
  id, windowId = null, storage, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t),
  onStatus = () => {}, debounceMs = DEBOUNCE_MS, maxWaitMs = MAX_WAIT_MS,
  heartbeatMs = HEARTBEAT_MS, hangMs = HANG_MS, retryMs = RETRY_MS,
} = {}) {
  const k = convKeys(id);
  if (!storage || typeof storage.set !== "function") throw new Error("conv-store: storage.set required");
  let started = false, terminal = false;
  let feedSeq = 0, beatSeq = 0;
  let metaPending = false;
  let lastSnapshot = null, feedDirty = false, firstDirtyAt = 0;
  let beatDue = false, lastBeatAt = -Infinity;
  let inflight = 0, maxInflight = 0, inflightSince = 0;
  let debounceTimer = null, beatTimer = null, retryTimer = null, hangTimer = null;
  let retryIdx = 0, error = null, writes = 0;
  let createdAt = 0;

  const clear = (t) => { if (t !== null) clearTimer(t); return null; };
  const feedRecord = (seq) => ({ v: SCHEMA, id, seq, updated: now(), entries: lastSnapshot.entries });

  function issue(items) {                 // the ONLY place that calls storage.set
    inflight += 1; writes += 1; maxInflight = Math.max(maxInflight, inflight); inflightSince = now();
    let p;
    try { p = Promise.resolve(storage.set(items)); } catch (e) { p = Promise.reject(e); }
    return p;
  }

  function pump() {
    if (terminal || inflight > 0 || retryTimer !== null || !started) return;
    const items = {};
    let hasFeed = false, hasBeat = false, hasMeta = false;
    if (metaPending) { items[k.meta] = { v: SCHEMA, id, windowId, createdAt }; hasMeta = true; }
    if (feedDirty && lastSnapshot) {
      debounceTimer = clear(debounceTimer);
      feedSeq += 1; items[k.feed[feedSeq % 2]] = feedRecord(feedSeq); hasFeed = true;
    }
    if (beatDue || now() - lastBeatAt >= heartbeatMs) {
      beatSeq += 1; items[k.beat[beatSeq % 2]] = { v: SCHEMA, id, seq: beatSeq, state: "active", lastSeen: now() };
      hasBeat = true;
    }
    if (!hasFeed && !hasBeat && !hasMeta) return;
    if (hasFeed) feedDirty = false;
    if (hasBeat) { beatDue = false; lastBeatAt = now(); }
    if (hasMeta) metaPending = false;
    hangTimer = clear(hangTimer);
    hangTimer = setTimer(() => { hangTimer = null; if (inflight > 0 && !terminal) onStatus({ kind: "hung", since: inflightSince }); }, hangMs);
    issue(items).then(
      () => {
        retryIdx = 0;
        if (error) { error = null; onStatus({ kind: "ok" }); }
      },
      (e) => {
        error = classifyStorageError(e);
        onStatus({ kind: "error", cls: error, error: String((e && e.message) || e) });
        if (hasFeed && !feedDirty) { feedDirty = true; firstDirtyAt = now(); }   // the newest snapshot is re-sent
        if (hasBeat) beatDue = true;
        if (hasMeta) metaPending = true;
        if (!terminal) {
          const d = retryMs[Math.min(retryIdx, retryMs.length - 1)];
          retryIdx += 1;
          retryTimer = setTimer(() => { retryTimer = null; pump(); }, d);
        }
      },
    ).finally(() => {
      inflight -= 1;
      hangTimer = clear(hangTimer);
      if (!terminal) pump();
    });
  }

  function armBeat() {
    beatTimer = setTimer(() => { beatTimer = null; if (terminal) return; beatDue = true; pump(); armBeat(); }, heartbeatMs);
  }

  return {
    id, keys: k,
    start() {
      if (started || terminal) return;
      started = true; createdAt = now(); metaPending = true; beatDue = true;
      armBeat(); pump();
    },
    // snapshot = { entries: [...] } (complete, already filtered by the caller)
    schedule(snapshot, { urgent = false } = {}) {
      if (terminal || !isObj(snapshot) || !Array.isArray(snapshot.entries)) return false;
      lastSnapshot = { entries: deepCopy(snapshot.entries) };    // I12: the caller may mutate its entries later
      if (!feedDirty) firstDirtyAt = now();
      feedDirty = true;
      if (urgent || now() - firstDirtyAt >= maxWaitMs) { debounceTimer = clear(debounceTimer); pump(); return true; }
      debounceTimer = clear(debounceTimer);
      debounceTimer = setTimer(() => { debounceTimer = null; pump(); }, debounceMs);
      return true;
    },
    heartbeat() { if (!terminal && started) { beatDue = true; pump(); } },
    // E-END. Synchronous; returns the (not awaited by the caller) promise for tests.
    end(reason = "pagehide") {
      if (terminal) return null;
      terminal = true;
      debounceTimer = clear(debounceTimer); beatTimer = clear(beatTimer);
      retryTimer = clear(retryTimer); hangTimer = clear(hangTimer);
      if (!started) return null;
      const items = {};
      if (metaPending) items[k.meta] = { v: SCHEMA, id, windowId, createdAt };
      if (lastSnapshot) { feedSeq += 1; items[k.feed[feedSeq % 2]] = feedRecord(feedSeq); }
      beatSeq += 1;
      items[k.beat[beatSeq % 2]] = { v: SCHEMA, id, seq: beatSeq, state: "ended", lastSeen: now(), endedAt: now(), endReason: String(reason) };
      const p = issue(items);
      p.then(() => {}, () => {}).finally(() => { inflight -= 1; });
      return p.then(() => true, () => false);
    },
    status() {
      return { started, terminal, feedSeq, beatSeq, inflight, maxInflight, writes, error, feedDirty, retryPending: retryTimer !== null };
    },
  };
}
// END — ask 2 r4 / answer 2 r4
