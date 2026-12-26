// ask 1 f1.16
// answer 1 f1.16
// CHECK ID: SS-SPRINT01-VERSION-001 · R0
// FILE: app/solar-side/src/lib/version.js
// REVISION: R0 (new file)
// Footer of the side panel: "Solar Side <extension> · Solar Core <core>".
// Pure functions (no chrome.*, no DOM, no network) so tests/js/version.test.mjs runs them in node.
//  · Solar Side = the installed extension: chrome.runtime.getManifest().version (passed in as runtime).
//  · Solar Core = ONLY the "version" of a successful /v1/health answer; a failed check → no number
//    ("offline"), a malformed or missing value → no number ("version unknown"). No release string is
//    written into the code.
//  · The footer reflects the LAST check only (no polling); footerTitle() says when that check was made.

const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,20})?$/;

// A version string we are willing to show: SemVer, at most 32 characters.
export function validVersion(v) {
  return typeof v === "string" && v.length <= 32 && SEMVER.test(v);
}

// Version of the installed extension, or "" when it cannot be read or is malformed.
export function extensionVersion(runtime) {
  try {
    const v = runtime && typeof runtime.getManifest === "function" ? runtime.getManifest()?.version : undefined;
    return validVersion(v) ? v : "";
  } catch {
    return "";
  }
}

// core: the "version" field of a successful /v1/health answer, or null when the check failed.
export function footerText({ ext, core } = {}) {
  const side = validVersion(ext) ? `Solar Side ${ext}` : "Solar Side";
  let c;
  if (core === null) c = "Solar Core offline";
  else if (validVersion(core)) c = `Solar Core ${core}`;
  else c = "Solar Core version unknown";
  return `${side} · ${c}`;
}

// Tooltip: the Core part is the result of the last check, made at this time (HH:MM).
export function footerTitle(date) {
  const ok = date instanceof Date && !Number.isNaN(date.getTime());
  const hhmm = ok ? `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` : "—";
  return `Solar Core: result of the last check (${hhmm}); not re-checked automatically`;
}
