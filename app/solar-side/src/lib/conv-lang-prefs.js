// src/lib/conv-lang-prefs.js — Solar Side · SS-LANG-DEFAULT-001 R1 · Conversation language defaults
//
// First-run product defaults (D2): «Я» RU → EN, «Собеседник» EN → RU — CONV_LANG_DEFAULTS below,
// passed by sidepanel.js to createConversation({ defaults }). lib/conversation.js and its own
// CONV_DEFAULTS stay unchanged (its unit tests rely on them).
// The last language directions the user chose become the defaults of NEW conversations (D1). An OPEN conversation is never changed by another window: values are
// pushed into a conversation only once, right after its panel opened (bindConversationLangs →
// ready), and only for a side the user has not touched, is not recording and has no replies on
// (LANG-01 / LANG-02).
//
// Storage: chrome.storage.local, ONE KEY PER SIDE (so two windows that change different sides can
// never overwrite each other — a single shared record needs read-merge-write, and without
// compare-and-set that ping-pongs; see R0 test E-9):
//   "convLangPrefs.a" / "convLangPrefs.b" = { v: 1, src, tgt, at, w }
//   src/tgt — codes of lib/conversation.js; «Авто» only as the source of side b;
//   at — stamp (ms, monotonic per panel), w — writer id of the panel; (at, w) is a total order.
// NOT storage.session, NOT the transcript records ("solarConv:*"), NOT quick Translate
// ("translatePrefs"), NOT microphones ("convMics").
//
// Validation is per side (LANG-03): a broken side falls back to its default, the other side is
// kept. src === tgt is never stored (LANG-04).
//
// Writes (LANG-02): one serial queue per panel, no read before write. A side whose write failed
// stays pending and is sent again with the next write. Writes of two windows can land out of
// order: a panel that sees, via onChanged, an OLDER value for a side it wrote itself re-writes
// its value (at most MAX_REASSERT times per own stamp). Only a holder of a newer stamp re-writes,
// so the newest choice wins without ping-pong. Limit: if the panel with the newest choice is
// already closed when a stale write lands, that one choice is lost — the next conversation then
// opens with the other window's choice. Open conversations are never affected.
// No DOM, no network.
import { CONV_LANGS, CONV_SRC_AUTO, CONV_SIDES } from "./conversation.js";

export const CONV_LANG_DEFAULTS = Object.freeze({
  a: Object.freeze({ src: "ru", tgt: "en" }),
  b: Object.freeze({ src: "en", tgt: "ru" }),
});

export const CONV_LANG_PREFIX = "convLangPrefs.";
export const CONV_LANG_KEYS = Object.freeze({ a: CONV_LANG_PREFIX + "a", b: CONV_LANG_PREFIX + "b" });
export const CONV_LANG_SCHEMA = 1;
export const MAX_REASSERT = 5;

const CODES = new Set(CONV_LANGS.map((l) => l.code));

// One direction of one side → { src, tgt } or null (invalid).
export function validDirection(side, raw) {
  if (!raw || typeof raw !== "object") return null;
  const { src, tgt } = raw;
  const srcOk = CODES.has(src) || (side === "b" && src === CONV_SRC_AUTO);   // «Авто» exists only for «Собеседник»
  if (!srcOk || !CODES.has(tgt) || src === tgt) return null;
  return { src, tgt };
}

// Stored record of one side → valid record, or null (missing / foreign version / invalid).
export function sanitizeSide(side, raw) {
  if (!raw || typeof raw !== "object" || raw.v !== CONV_LANG_SCHEMA) return null;
  const d = validDirection(side, raw);
  if (!d) return null;
  return {
    v: CONV_LANG_SCHEMA, ...d,
    at: Number.isFinite(raw.at) && raw.at >= 0 ? raw.at : 0,
    w: typeof raw.w === "string" ? raw.w : "",
  };
}

// storage.get() result → { a, b } directions + repaired sides + stamps. Never throws.
export function sanitizePrefs(got, defaults = CONV_LANG_DEFAULTS) {
  const out = {}; const repaired = []; const stamps = {};
  for (const s of CONV_SIDES) {
    const raw = got && typeof got === "object" ? got[CONV_LANG_KEYS[s]] : undefined;
    const v = sanitizeSide(s, raw);
    if (v) { out[s] = { src: v.src, tgt: v.tgt }; stamps[s] = v.at; }
    else {
      out[s] = { src: defaults[s].src, tgt: defaults[s].tgt }; stamps[s] = 0;
      if (raw !== undefined && raw !== null) repaired.push(s);
    }
  }
  return { ...out, repaired, stamps };
}

// true if record x is newer than y (y may be null = nothing valid stored)
export function newerSide(x, y) {
  if (!y) return true;
  if (x.at !== y.at) return x.at > y.at;
  return String(x.w) > String(y.w);
}

function randomId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export function createConvLangPrefs({
  storage, onChanged, now = () => Date.now(), writerId = randomId(), defaults = CONV_LANG_DEFAULTS,
} = {}) {
  let lastStamp = 0;
  let queue = Promise.resolve();
  const mine = {};                    // side → the last value THIS panel stored (or tries to)
  const pending = new Set();          // sides whose latest value is not confirmed written
  const reasserts = new Map();        // `${side}:${at}` → re-writes done
  const stats = { reads: 0, writes: 0, reasserts: 0, readErrors: 0, writeErrors: 0, blocked: 0 };
  let status = "ok";                  // ok | read-error | write-error (informational only)

  const stamp = () => { lastStamp = Math.max(now(), lastStamp + 1); return lastStamp; };

  function flushWrites() {
    const p = queue.then(async () => {
      if (!pending.size) return "written";
      const sides = [...pending];
      const items = {}; const sent = {};
      for (const s of sides) { items[CONV_LANG_KEYS[s]] = { ...mine[s] }; sent[s] = mine[s]; }
      stats.writes += 1;
      try {
        await storage.set(items);
      } catch {
        stats.writeErrors += 1; status = "write-error";
        return "write-error";
      }
      for (const s of sides) if (mine[s] === sent[s]) pending.delete(s);   // a newer choice stays pending
      if (status === "write-error") status = "ok";
      return "written";
    });
    queue = p.catch(() => {});
    return p;
  }

  function handleChange(side, newValue) {
    const m = mine[side];
    if (!m) return "ignored";
    const v = sanitizeSide(side, newValue);
    if (!newerSide(m, v)) return "ignored";          // storage holds ours or something newer
    const k = `${side}:${m.at}`;
    const n = reasserts.get(k) || 0;
    if (n >= MAX_REASSERT) return "limit";
    reasserts.set(k, n + 1);
    stats.reasserts += 1;
    pending.add(side);
    flushWrites();
    return "reassert";
  }

  if (typeof onChanged === "function") {
    onChanged((changes, area) => {
      if (area !== "local" || !changes) return;
      for (const s of CONV_SIDES) if (changes[CONV_LANG_KEYS[s]]) handleChange(s, changes[CONV_LANG_KEYS[s]].newValue);
    });
  }

  return {
    // saved directions for a NEW conversation; read failure → defaults (never throws)
    async load() {
      try {
        const got = storage ? await storage.get([CONV_LANG_KEYS.a, CONV_LANG_KEYS.b]) : {};
        stats.reads += 1;
        const r = sanitizePrefs(got, defaults);
        lastStamp = Math.max(lastStamp, r.stamps.a, r.stamps.b);
        return { a: r.a, b: r.b, repaired: r.repaired, ok: true };
      } catch {
        stats.readErrors += 1; status = "read-error";
        return { a: { src: defaults.a.src, tgt: defaults.a.tgt }, b: { src: defaults.b.src, tgt: defaults.b.tgt }, repaired: [], ok: false };
      }
    },
    // the user chose a direction for a side → default for the next conversations
    remember(side, dir) {
      if (!CONV_SIDES.includes(side)) return Promise.resolve("ignored");
      const d = validDirection(side, dir);
      if (!d) { stats.blocked += 1; return Promise.resolve("blocked"); }   // LANG-04 / invalid: nothing stored
      mine[side] = { v: CONV_LANG_SCHEMA, ...d, at: stamp(), w: writerId };
      pending.add(side);
      return flushWrites();
    },
    whenIdle() { return queue; },
    status: () => status,
    own: (side) => (mine[side] ? { ...mine[side] } : null),   // this panel's last choice (tests)
    handleChange,                      // exposed for tests
    stats,
    writerId,
  };
}

// Panel glue (kept here so it can be tested without a browser).
//   conv  — lib/conversation.js instance of THIS panel
//   sync  — (side, { src, tgt }) → show the conversation's real values in the selects
// ready: saved directions applied ONCE to a side that is still untouched, not recording and
// without replies. change(): the user's choice → this conversation + saved for new ones.
export function bindConversationLangs({ conv, prefs, sync = () => {} }) {
  const touched = { a: false, b: false };
  const show = (s) => { const v = conv.view().sides[s]; sync(s, { src: v.src, tgt: v.tgt }); return v; };
  const ready = prefs.load().then((p) => {
    const applied = [];
    for (const s of CONV_SIDES) {
      const v = conv.view();
      if (touched[s] || v.active === s || v.entries.some((e) => e.side === s)) { show(s); continue; }
      conv.setLangs(s, p[s]);
      show(s);
      applied.push(s);
    }
    return { applied, repaired: p.repaired, ok: p.ok };
  });
  function change(side, partial) {
    if (!CONV_SIDES.includes(side)) return Promise.resolve("ignored");
    touched[side] = true;
    conv.setLangs(side, partial);
    const v = show(side);
    return prefs.remember(side, { src: v.src, tgt: v.tgt });
  }
  return { ready, change, touched: () => ({ ...touched }) };
}
