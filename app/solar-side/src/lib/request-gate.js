// src/lib/request-gate.js — Solar Side · stale-response guard (TRANSLATE-R1)
//
// Every new request takes a token with next(); when its response arrives the
// caller checks isCurrent(token). invalidate(reason) makes every token in
// flight stale (context change: History/Settings opened, direction changed
// while loading, panel closed). The HTTP request itself is NOT cancelled: the
// server may finish and store the document; the panel only ignores the answer.

export function createRequestGate() {
  let seq = 0;
  let last = null;
  return {
    next() { seq += 1; return seq; },
    isCurrent(token) { return token === seq; },
    invalidate(reason = "invalidated") { seq += 1; last = { reason, seq }; return last; },
    lastInvalidation() { return last; },
  };
}
