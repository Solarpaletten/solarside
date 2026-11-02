// src/lib/translate-flow.js — Solar Side · translate request/result helpers (TRANSLATE-R1)
//
// Pure helpers used by the side panel. The backend contract is unchanged:
// /v1/process receives { text, url, action, language } — the source language
// is client-side only (api.processText sends explicit fields, never `source`).

import { sameLanguageBlocked, directionLabel, SOURCE_AUTO } from "./translate-prefs.js";

// Build a translate request from a base request and the saved direction.
export function buildTranslateRequest(base, prefs) {
  if (!base || !base.text) return { blocked: true, reason: "NO_TEXT" };
  if (sameLanguageBlocked(prefs)) return { blocked: true, reason: "SAME_LANGUAGE" };
  return {
    blocked: false,
    request: { ...base, action: "translate", language: prefs.target, source: prefs.source || SOURCE_AUTO },
  };
}

// The language a result is actually in — never the current UI setting.
export function resultTarget(req, resp) {
  return (resp && resp.result && resp.result.target_language) || (req && req.language) || "?";
}

export function directionOf(req, resp) {
  if (!req || req.action !== "translate") return "";
  return directionLabel(req.source || SOURCE_AUTO, resultTarget(req, resp));
}

// One local history entry per completed request (same shape as before R1).
export function historyEntry(req, resp, preview) {
  return {
    document_id: resp && resp.document_id,
    action: req.action,
    language: req.action === "translate" ? resultTarget(req, resp) : req.language,
    url: req.url,
    preview,
    provider: resp && resp.provider,
  };
}

// Serialises local-history writes inside one panel (history.js is a
// read-modify-write; two answers landing together must not lose an entry).
export function createHistoryQueue(addFn) {
  let q = Promise.resolve();
  return (entry) => {
    q = q.then(() => addFn(entry)).catch(() => {});
    return q;
  };
}
