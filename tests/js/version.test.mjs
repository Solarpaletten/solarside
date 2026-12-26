// ask 1 f1.16
// answer 1 f1.16
// CHECK ID: SS-SPRINT01-VERSION-001 · R0
// FILE: tests/js/version.test.mjs
// REVISION: R0 (new file) · run: node --test --test-reporter=tap tests/js/*.mjs
// V-1 … V-7 (answer 1 f1.15): extension version from the manifest, Core version only from a successful
// /v1/health answer, offline / malformed Core → no number, no hard-coded release string, textContent only.
// Pure functions + static reads of the shipped files; no DOM, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validVersion, extensionVersion, footerText, footerTitle } from "../../app/solar-side/src/lib/version.js";

const APP = new URL("../../app/solar-side/", import.meta.url);
const read = (p) => readFileSync(new URL(p, APP), "utf8");
const MANIFEST = JSON.parse(read("manifest.json"));

test("V-1 extension version = chrome.runtime.getManifest().version, as is", () => {
  assert.equal(extensionVersion({ getManifest: () => ({ version: "0.3.1", version_name: "0.3.1 Lite" }) }), "0.3.1");
  assert.equal(extensionVersion({ getManifest: () => MANIFEST }), MANIFEST.version);
  assert.equal(footerText({ ext: MANIFEST.version, core: "0.1.0" }), `Solar Side ${MANIFEST.version} · Solar Core 0.1.0`);
  // no runtime / throwing runtime / malformed manifest → no extension number, never a guess
  assert.equal(extensionVersion(undefined), "");
  assert.equal(extensionVersion({}), "");
  assert.equal(extensionVersion({ getManifest: () => { throw new Error("context invalidated"); } }), "");
  assert.equal(extensionVersion({ getManifest: () => ({ version: "<b>1</b>" }) }), "");
  assert.equal(footerText({ ext: "", core: "0.1.0" }), "Solar Side · Solar Core 0.1.0");
});

test("V-2 Core reachable: the version of the /v1/health answer is shown", () => {
  assert.equal(footerText({ ext: "0.3.1", core: "0.1.0" }), "Solar Side 0.3.1 · Solar Core 0.1.0");
  assert.equal(footerText({ ext: "0.3.1", core: "1.2.3-rc.1" }), "Solar Side 0.3.1 · Solar Core 1.2.3-rc.1");
  assert.equal(footerText({ ext: "0.3.1", core: "10.20.30" }), "Solar Side 0.3.1 · Solar Core 10.20.30");
});

test("V-3 Core unreachable (check failed) → no Core number, 'offline'; missing value → 'version unknown'", () => {
  assert.equal(footerText({ ext: "0.3.1", core: null }), "Solar Side 0.3.1 · Solar Core offline");
  for (const core of [undefined, "", 0, 1.2, {}, [], true]) {
    const t = footerText({ ext: "0.3.1", core });
    assert.equal(t, "Solar Side 0.3.1 · Solar Core version unknown", JSON.stringify(core));
    assert.doesNotMatch(t, /Core \d/);
  }
  assert.equal(footerText(), "Solar Side · Solar Core version unknown");
});

test("V-4 malformed Core versions are rejected (never shown)", () => {
  for (const v of ["1.0", "v0.1.0", "0.1.0 ", "<b>0.1.0</b>", "0.1.0<script>", "0.1.0\n1", "x".repeat(100),
                   "1.2.3-" + "a".repeat(40), "12345.0.0", "0.2"]) {
    assert.equal(validVersion(v), false, JSON.stringify(v));
    const t = footerText({ ext: "0.3.1", core: v });
    assert.equal(t, "Solar Side 0.3.1 · Solar Core version unknown", JSON.stringify(v));
  }
  for (const v of ["0.1.0", "0.3.1", "1.2.3-rc.1", "1.2.3+build.5"]) assert.equal(validVersion(v), true, v);
});

test("V-5 sidepanel.html carries no hard-coded version; the footer is a placeholder with an id", () => {
  const html = read("src/sidepanel/sidepanel.html");
  const text = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]*>/g, " ");
  assert.doesNotMatch(html, /\bv\d+(?:\.\d+)+/, "no vX.Y anywhere in the file");
  assert.doesNotMatch(text, /\b\d+\.\d+\.\d+\b/, "no X.Y.Z release number in the panel text");
  assert.doesNotMatch(html, /Powered by Solar Core/);
  assert.match(html, /<span id="solar-footer-text" class="solar-footer-text">Solar Side<\/span>/);
  assert.equal((html.match(/id="solar-footer-text"/g) || []).length, 1);
});

test("V-6 the footer is written with textContent only, from the existing refreshHealth()", () => {
  const js = read("src/sidepanel/sidepanel.js");
  assert.match(js, /import \{ extensionVersion, footerText, footerTitle \} from "\.\.\/lib\/version\.js";/);
  assert.match(js, /footer: \$\("solar-footer-text"\)/);
  assert.match(js, /els\.footer\.textContent = footerText\(\{ ext: extensionVersion\(chrome\.runtime\), core \}\);/);
  assert.doesNotMatch(js, /footer\.(?:innerHTML|outerHTML|insertAdjacentHTML)/);
  const fn = js.slice(js.indexOf("async function refreshHealth()"), js.indexOf("// ──────────── Settings ────────────"));
  assert.match(fn, /renderFooter\(h && h\.version\);[\s\S]*catch \(e\) \{[\s\S]*renderFooter\(null\);/);
  assert.equal((fn.match(/checkHealth\(/g) || []).length, 1, "no new API call: the one existing health check");
  assert.equal((js.match(/renderFooter\(/g) || []).length, 3, "defined once, called on success and on failure");
  assert.doesNotMatch(js, /setInterval|setTimeout\(\s*refreshHealth/, "no polling");
  const lib = read("src/lib/version.js").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(lib, /chrome\.|document\.|fetch\(|innerHTML/, "version.js stays pure (code, comments excluded)");
});

test("V-7 manifest.json version is SemVer; the tooltip names the time of the last check", () => {
  assert.equal(validVersion(MANIFEST.version), true, MANIFEST.version);
  assert.equal(footerTitle(new Date(2026, 11, 24, 9, 5)), "Solar Core: result of the last check (09:05); not re-checked automatically");
  assert.equal(footerTitle(new Date("x")), "Solar Core: result of the last check (—); not re-checked automatically");
  assert.equal(footerTitle(undefined), "Solar Core: result of the last check (—); not re-checked automatically");
});
