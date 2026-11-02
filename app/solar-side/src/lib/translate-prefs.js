// src/lib/translate-prefs.js — Solar Side · translation direction (TRANSLATE-R1)
//
// Pure data + a small preferences store for chrome.storage.local.
// No DOM, no network. Source of truth for the side-panel language row.
//
// Stored value: { v: 1, source, target, updatedAt, writer }
//   source: "auto" | "ru" | "en" | "de"     target: "ru" | "en" | "de"
//
// Cross-window model (two side panels, one profile) — last-write-wins with a
// deterministic total order on (updatedAt, writer):
//   • a newer stamp wins; equal updatedAt → the larger writer id wins;
//   • updatedAt is monotonic per panel: max(now(), previous + 1);
//   • a panel ignores its own echoes; applies newer values from others;
//   • if an event reports an OLDER value than the one this panel wrote
//     (writes can land out of order), the panel first READS storage and only
//     re-writes its value if storage really holds an older stamp (a newer
//     stored value is applied instead). At most MAX_REASSERT re-writes per own
//     value → storage converges to the maximum stamp, no ping-pong.
// Limits: near-simultaneous edits in two windows → one edit is lost (the
// loser silently shows the winner); a reader (content script) may see the
// previous value for a few milliseconds.

export const LANGS = Object.freeze([
  Object.freeze({ code: "ru", label: "Русский", short: "RU" }),
  Object.freeze({ code: "en", label: "English", short: "EN" }),
  Object.freeze({ code: "de", label: "Deutsch", short: "DE" }),
]);
export const SOURCE_AUTO = "auto";
export const PREFS_KEY = "translatePrefs";
export const DEFAULTS = Object.freeze({ v: 1, source: SOURCE_AUTO, target: "ru" });
export const MAX_REASSERT = 3;

const CODES = new Set(LANGS.map((l) => l.code));

export function isTargetCode(c) { return CODES.has(c); }
export function isSourceCode(c) { return c === SOURCE_AUTO || CODES.has(c); }

// Direction only (source/target); anything invalid → default for that field.
export function sanitize(raw) {
  const out = { v: 1, source: DEFAULTS.source, target: DEFAULTS.target };
  if (!raw || typeof raw !== "object" || raw.v !== 1) return out;
  if (isSourceCode(raw.source)) out.source = raw.source;
  if (isTargetCode(raw.target)) out.target = raw.target;
  return out;
}

// Stored record = direction + stamp. Invalid stamp → null (treated as unknown).
export function sanitizeStored(raw) {
  if (!raw || typeof raw !== "object" || raw.v !== 1) return null;
  const d = sanitize(raw);
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0 ? raw.updatedAt : 0;
  const writer = typeof raw.writer === "string" ? raw.writer : "";
  return { ...d, updatedAt, writer };
}

// true if stamp a is newer than stamp b (deterministic total order)
export function newer(a, b) {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  return String(a.writer) > String(b.writer);
}

export function canSwap(p) { return !!p && p.source !== SOURCE_AUTO; }
export function swap(p) {
  if (!canSwap(p)) return p;
  return { ...p, source: p.target, target: p.source };
}
export function sameLanguageBlocked(p) {
  return !!p && p.source !== SOURCE_AUTO && p.source === p.target;
}

export function normalizeText(s) {
  return String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
}
// No language detection: only "the output equals the input" after normalisation.
export function looksUntranslated(source, output) {
  const a = normalizeText(source);
  return a.length > 0 && a === normalizeText(output);
}

export function langShort(code) {
  if (code === SOURCE_AUTO) return "Авто";
  const l = LANGS.find((x) => x.code === code);
  return l ? l.short : String(code || "?").toUpperCase();
}
export function directionLabel(source, target) {
  return `${langShort(source)} → ${langShort(target)}`;
}

function randomId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export function createPrefsStore({ storage, onChanged, now = () => Date.now(), writerId = randomId() } = {}) {
  let current = { ...DEFAULTS, updatedAt: 0, writer: "" };
  let dirty = false;          // the user changed something in this panel
  let lastStamp = 0;
  let queue = Promise.resolve();
  const reassertCount = new Map(); // own updatedAt → re-writes done
  const listeners = new Set();
  const stats = { writes: 0, reasserts: 0 };

  const emit = () => { for (const cb of listeners) cb(current); };
  const stamp = () => { lastStamp = Math.max(now(), lastStamp + 1); return lastStamp; };
  const write = (value) => {
    stats.writes += 1;
    queue = queue.then(() => storage && storage.set({ [PREFS_KEY]: value })).catch(() => {});
    return queue;
  };

  function handleChange(newValue) {
    const v = sanitizeStored(newValue);
    if (!v) return "ignored";
    if (v.writer === writerId) return "own-echo";
    if (newer(v, current)) {
      current = v;
      lastStamp = Math.max(lastStamp, v.updatedAt);
      emit();
      return "applied";
    }
    if (current.writer === writerId && newer(current, v)) {
      // Do not trust the (possibly stale) event: check what storage holds now.
      queue = queue.then(async () => {
        let stored = null;
        try { stored = sanitizeStored(storage ? (await storage.get(PREFS_KEY))?.[PREFS_KEY] : null); }
        catch { return; }
        if (stored && newer(stored, current)) {        // someone newer already won
          current = stored;
          lastStamp = Math.max(lastStamp, stored.updatedAt);
          emit();
          return;
        }
        if (current.writer !== writerId) return;
        if (stored && !newer(current, stored)) return;  // storage already holds our value
        const n = reassertCount.get(current.updatedAt) || 0;
        if (n >= MAX_REASSERT) return;
        reassertCount.set(current.updatedAt, n + 1);
        stats.reasserts += 1;
        stats.writes += 1;
        await storage.set({ [PREFS_KEY]: current });
      }).catch(() => {});
      return "check";
    }
    return "ignored";
  }

  if (typeof onChanged === "function") {
    onChanged((changes, area) => {
      if (area !== "local" || !changes || !changes[PREFS_KEY]) return;
      handleChange(changes[PREFS_KEY].newValue);
    });
  }

  return {
    async load() {
      let v = null;
      try { v = sanitizeStored(storage ? (await storage.get(PREFS_KEY))?.[PREFS_KEY] : null); }
      catch { v = null; }
      if (!dirty && v && newer(v, current)) {      // a slow read never overrides a user change
        current = v;
        lastStamp = Math.max(lastStamp, v.updatedAt);
      }
      emit();
      return current;
    },
    get() { return current; },
    direction() { return { v: 1, source: current.source, target: current.target }; },
    set(partial) {
      dirty = true;
      const d = sanitize({ v: 1, ...current, ...partial });
      current = { ...d, updatedAt: stamp(), writer: writerId };
      emit();
      return write(current);
    },
    onUpdate(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    whenIdle() { return queue; },
    handleChange,          // exposed for tests
    stats,
    writerId,
  };
}
