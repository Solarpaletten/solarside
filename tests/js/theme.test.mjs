// tests/js/theme.test.mjs — Solar Side · Sprint 01 · COLOR (SS-SPRINT01-COLOR-001) · R0 + R0.1 polish
// Static checks of the light theme: one token palette in :root, no stray colours, WCAG contrast of the
// pairs the UI really uses, every background light, Full View / popup / options on the same palette.
// Reads the shipped files only; no DOM, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = new URL("../../app/solar-side/src/", import.meta.url);
const read = (p) => readFileSync(new URL(p, SRC), "utf8");
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const styleOf = (html) => {
  const m = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(m, "a <style> block");
  return m[1];
};
const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(|(?<![\w-])(?:white|black|red|green|blue|orange|gray|grey|silver)(?![\w-])/;

function rootOf(css) {
  const blocks = [...stripComments(css).matchAll(/:root\s*\{([^}]*)\}/g)];
  assert.equal(blocks.length, 1, "exactly one :root block");
  const tokens = {};
  for (const d of blocks[0][1].split(";")) {
    const m = d.match(/^\s*(--ss-[a-z-]+)\s*:\s*(.+?)\s*$/);
    if (m) tokens[m[1]] = m[2];
  }
  return { tokens, rest: stripComments(css).replace(/:root\s*\{[^}]*\}/, "") };
}
function lum(hex) {
  const h = hex.replace("#", "");
  const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const CSS = read("styles/sidepanel.css");
const { tokens: T, rest: CSS_REST } = rootOf(CSS);
const hex = (n) => { const v = T[`--ss-${n}`]; assert.match(v ?? "", /^#[0-9A-F]{6}$/i, `--ss-${n} is a #RRGGBB colour`); return v; };

test("COLOR-01 the Architect's colours are the tokens", () => {
  assert.equal(T["--ss-bg"], "#FFFFFF");
  assert.equal(T["--ss-brand"], "#FF8A00");
  assert.equal(T["--ss-brand-text"], "#B35400");
  assert.equal(T["--ss-me-tint"], "#FFF4E8");
  assert.equal(T["--ss-partner-tint"], "#EEF4FF");
});

test("COLOR-02 sidepanel.css: no colour literal outside :root", () => {
  const lines = CSS_REST.split("\n").filter((l) => COLOR.test(l));
  assert.deepEqual(lines, []);
});

test("COLOR-03 sidepanel.css: every var(--ss-*) used is defined, every token is used", () => {
  const used = new Set([...CSS_REST.matchAll(/var\((--ss-[a-z-]+)\)/g)].map((m) => m[1]));
  for (const u of used) assert.ok(u in T, `${u} defined`);
  for (const t of Object.keys(T)) assert.ok(used.has(t), `${t} used`);
  assert.equal(/var\(--(?!ss-)/.test(CSS_REST), false, "no foreign custom property (e.g. --bg)");
});

test("COLOR-04 page, panel and Conversation bar are white", () => {
  assert.match(CSS_REST, /html,\s*body\s*\{[^}]*background:\s*var\(--ss-bg\)/);
  assert.match(CSS_REST, /\.solar-conv-bar\s*\{[^}]*background-color:\s*var\(--ss-bg\)/);
  assert.match(CSS_REST, /\.solar-header\s*\{[^}]*background:\s*var\(--ss-bg\)/);
});

test("COLOR-05 every background token is light (no dark surface left)", () => {
  for (const n of ["bg", "surface", "hover", "field-bg", "btn-bg", "brand-tint", "me-tint", "partner-tint", "ok-bg", "err-bg"]) {
    assert.ok(lum(hex(n)) >= 0.85, `--ss-${n} ${hex(n)} light`);
  }
});

test("COLOR-06 text contrast ≥ 4.5:1 for every text / background pair the UI uses", () => {
  const pairs = [
    ["text", "bg"], ["text", "surface"], ["text", "hover"], ["text", "me-tint"], ["text", "partner-tint"],
    ["text-muted", "bg"], ["text-muted", "surface"], ["text-muted", "hover"], ["text-muted", "brand-tint"],
    ["text-subtle", "bg"], ["brand-text", "bg"], ["brand-text", "surface"], ["brand-text", "brand-tint"],
    ["on-brand", "brand"], ["on-brand", "brand-deep"], ["ok", "bg"], ["ok", "ok-bg"], ["err", "bg"],
    ["err", "err-bg"], ["warn", "bg"], ["warn", "brand-tint"], ["rec", "bg"],
  ];
  for (const [f, b] of pairs) {
    const r = ratio(hex(f), hex(b));
    assert.ok(r >= 4.5, `--ss-${f} on --ss-${b}: ${r.toFixed(2)}:1`);
  }
});

test("COLOR-07 focus ring, control outlines, speaker stripe ≥ 3:1 (non-text)", () => {
  for (const n of ["focus", "control-border", "partner", "rec"]) {
    const r = ratio(hex(n), hex("bg"));
    assert.ok(r >= 3, `--ss-${n}: ${r.toFixed(2)}:1`);
  }
});

test("COLOR-08 brand orange is never used for text on white", () => {
  assert.ok(ratio(hex("brand"), hex("bg")) < 4.5, "premise: #FF8A00 on white is not readable text");
  const textRules = [...CSS_REST.matchAll(/(?:^|[;{\s])color:\s*var\(--ss-(brand|brand-deep|me)\)/g)];
  assert.deepEqual(textRules.map((m) => m[1]), []);
});

test("COLOR-09 keyboard focus uses the focus token everywhere", () => {
  const outlines = [...CSS_REST.matchAll(/outline:\s*2px solid ([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(outlines.length >= 4);
  for (const o of outlines) assert.ok(["var(--ss-focus)", "var(--ss-rec)", "currentColor"].includes(o), o);
  assert.ok(outlines.filter((o) => o === "var(--ss-focus)").length >= 3);
});

test("COLOR-10 Conversation: «Я» orange, partner blue", () => {
  assert.match(CSS_REST, /\.solar-conv-entry\s*\{[^}]*background:\s*var\(--ss-me-tint\);[^}]*border-left:\s*3px solid var\(--ss-me\)/);
  assert.match(CSS_REST, /\.solar-conv-entry\[data-side="b"\]\s*\{[^}]*border-left-color:\s*var\(--ss-partner\);[^}]*background:\s*var\(--ss-partner-tint\)/);
});

test("COLOR-11 primary button and pill: dark text on the orange gradient", () => {
  assert.match(CSS_REST, /\.solar-btn-primary\s*\{[^}]*color:\s*var\(--ss-on-brand\)/);
  assert.match(CSS_REST, /\.solar-pill\s*\{[^}]*color:\s*var\(--ss-on-brand\)/);
});

test("COLOR-12 Full View inherits the light theme and has no own colours", () => {
  const html = read("sidepanel/conversation-full.html");
  assert.match(html, /<link rel="stylesheet" href="\.\.\/styles\/sidepanel\.css"/);
  assert.equal(COLOR.test(stripComments(styleOf(html))), false);
});

for (const page of ["popup/popup.html", "popup/options.html"]) {
  test(`COLOR-13 ${page}: same palette, no stray colour, all tokens defined`, () => {
    const { tokens, rest } = rootOf(styleOf(read(page)));
    for (const [k, v] of Object.entries(tokens)) assert.equal(v, T[k], `${k} = sidepanel.css value`);
    assert.deepEqual(rest.split("\n").filter((l) => COLOR.test(l)), []);
    for (const m of rest.matchAll(/var\((--ss-[a-z-]+)\)/g)) assert.ok(m[1] in tokens, `${m[1]} defined in ${page}`);
    assert.match(rest, /body\s*\{[^}]*background:\s*var\(--ss-bg\)/);
  });
}

test("COLOR-14 Air on web pages keeps its own style (content.css is not themed)", () => {
  assert.equal(/var\(--ss-/.test(read("content/content.css")), false);
});

// ── COLOR R0.1 polish: D-1 speed slider · O-1 brand keyboard focus ──────────────────────────────
const NO_FOCUS_KILL = /outline\s*:\s*(?:none|0)\b|outline-style\s*:\s*none/;
const rangeRule = () => {
  const m = CSS_REST.match(/\.solar-tts-settings input\[type="range"\]\s*\{([^}]*)\}/);
  assert.ok(m, "speed slider rule present");
  return m[1];
};

test("COLOR-15 D-1 speed slider: dark brand accent so Chrome keeps the unfilled track light", () => {
  const r = rangeRule();
  assert.match(r, /accent-color:\s*var\(--ss-brand-text\)/);
  // Chrome paints the unfilled track dark when the accent is light; --ss-brand-text is dark enough (≥ 4.5:1)
  assert.ok(ratio(hex("brand-text"), hex("bg")) >= 4.5, "--ss-brand-text contrast on white");
});

test("COLOR-16 D-1 colour-only: slider keeps native look, size and position", () => {
  const r = rangeRule();
  assert.equal(/appearance\s*:/.test(r), false, "no appearance override");
  for (const d of ["display: inline-block", "width: 70%", "vertical-align: middle"]) assert.ok(r.includes(d), d);
  assert.match(read("sidepanel/sidepanel.html"), /<input type="range" data-tts-rate min="0\.8" max="1\.3" step="0\.1" value="1\.0"/);
});

test("COLOR-17 O-1 one brand focus ring for every control of the panel and Full View", () => {
  assert.match(CSS_REST, /(?:^|\})\s*:focus-visible\s*\{\s*outline:\s*2px solid var\(--ss-focus\);\s*outline-offset:\s*2px;\s*\}/);
  assert.equal(NO_FOCUS_KILL.test(CSS_REST), false, "no rule removes the focus outline");
});

for (const page of ["popup/popup.html", "popup/options.html"]) {
  test(`COLOR-18 O-1 ${page}: brand focus ring, token equals sidepanel.css`, () => {
    const { tokens, rest } = rootOf(styleOf(read(page)));
    assert.equal(tokens["--ss-focus"], T["--ss-focus"]);
    assert.match(rest, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--ss-focus\);\s*outline-offset:\s*2px;\s*\}/);
    assert.equal(NO_FOCUS_KILL.test(rest), false);
  });
}

test("COLOR-19 O-1 state outlines keep priority over the generic focus ring", () => {
  assert.match(CSS_REST, /\.solar-icon-btn\.is-active\s*\{[^}]*outline:\s*2px solid currentColor/);
  assert.match(CSS_REST, /\.solar-conv-bar-btns \.solar-btn\[aria-pressed="true"\]\s*\{[^}]*outline:\s*2px solid var\(--ss-rec\)/);
});
