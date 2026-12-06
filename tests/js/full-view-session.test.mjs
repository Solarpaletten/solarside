// ask 2 r4
// answer 2 r4
// CHECK ID: SS-L15-RECON-002
// FILE: tests/js/full-view-session.test.mjs
// REVISION: r4 (r3 = L1.5 S2 · Full View Session Binding; r4 = + S2-12/13 R3-A membership)
// Offline fake Chrome; tests/js/full-view.test.mjs (P1b-R2) stays byte-identical as the regression suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFullView, FULL_PATH, ORIGIN_KEY, originKeyFor } from "../../app/solar-side/src/lib/full-view.js";

const BASE = "chrome-extension://solarid/";
const FULL = BASE + FULL_PATH;
const A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const FAKES = [];

function fake({ windows = [1, 2], contexts = true } = {}) {
  let next = 100;
  const st = { tabs: new Map(), windows: new Set(windows), session: {}, current: windows[0], calls: { create: [], update: [], remove: [] }, vanish: new Set() };
  const add = (windowId, url = "https://example.org/") => {
    const id = next++;
    for (const t of st.tabs.values()) if (t.windowId === windowId) t.active = false;
    st.tabs.set(id, { id, windowId, url, active: true }); return id;
  };
  for (const w of windows) add(w);
  const api = {
    runtime: {
      getURL: (p) => BASE + p,
      getContexts: contexts ? async ({ contextTypes }) => (contextTypes.includes("TAB")
        ? [...st.tabs.values()].filter((t) => t.url.startsWith(BASE)).map((t) => ({ contextType: "TAB", tabId: t.id, windowId: t.windowId, frameId: 0, documentUrl: t.url }))
        : []) : undefined,
    },
    tabs: {
      async query({ active, currentWindow }) {
        return [...st.tabs.values()].filter((t) => (active === undefined || t.active === active) && (!currentWindow || t.windowId === st.current)).map((t) => ({ id: t.id, windowId: t.windowId }));
      },
      async create({ url, windowId }) { st.calls.create.push(url); const id = add(windowId ?? st.current, url); return { id, windowId: st.tabs.get(id).windowId }; },
      async update(id, { active }) {
        st.calls.update.push(id);
        if (st.vanish.has(id)) st.tabs.delete(id);
        const t = st.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`);
        if (active) { for (const o of st.tabs.values()) if (o.windowId === t.windowId) o.active = false; t.active = true; }
        return { id };
      },
      async remove(id) { st.calls.remove.push(id); st.tabs.delete(id); },
      async get(id) { const t = st.tabs.get(id); if (!t) throw new Error("gone"); return { id, windowId: t.windowId }; },
    },
    windows: { async update(id) { if (!st.windows.has(id)) throw new Error("no window"); return { id }; }, async get(id) { if (!st.windows.has(id)) throw new Error("no window"); return { id }; } },
    storage: { session: { async set(o) { Object.assign(st.session, o); } } },
    sidePanel: { open: async () => {} },
  };
  const f = { st, api, add, tab: (url, w = st.current) => add(w, url), fullTabs: () => [...st.tabs.values()].filter((t) => t.url.startsWith(FULL)) };
  FAKES.push(f); return f;
}

test("S2-1 Q1 listFullTabs(id) returns ONLY that conversation; no id → every Full View in the P1b-R2 shape", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const a1 = f.tab(`${FULL}#c=${A}`), b1 = f.tab(`${FULL}#c=${B}`), a2 = f.tab(`${FULL}?c=${A}`), n = f.tab(FULL);
  assert.deepEqual((await fv.listFullTabs(A)).map((t) => t.tabId), [a1, a2]);
  assert.deepEqual((await fv.listFullTabs(B)).map((t) => t.tabId), [b1]);
  assert.deepEqual(await fv.listFullTabs(), [a1, b1, a2, n].map((tabId) => ({ tabId, windowId: 1 })));
});

test("S2-2 Q2 ⛶ open(A) in window 1, open(B) in window 2 → two bound Full Views; B never activates A; origin per conversation", async () => {
  const f = fake(); const fv = createFullView(f.api);
  f.st.current = 1; const ra = await fv.open(A);
  f.st.current = 2; const rb = await fv.open(B);
  assert.equal(ra.result, "created"); assert.equal(rb.result, "created");
  assert.deepEqual(f.st.calls.create, [`${FULL}#c=${A}`, `${FULL}#c=${B}`]);
  assert.deepEqual(f.st.calls.update, [], "nothing of the other conversation was activated");
  assert.equal(f.st.session[originKeyFor(A)].windowId, 1); assert.equal(f.st.session[originKeyFor(B)].windowId, 2);
  assert.equal(f.st.session[ORIGIN_KEY], undefined, "the shared legacy origin key is not written");
});

test("S2-3 Q2b ⛶ open(A) again from window 2 activates A's Full View (window 1), not B's", async () => {
  const f = fake(); const fv = createFullView(f.api);
  f.st.current = 1; await fv.open(A); f.st.current = 2; await fv.open(B);
  const [ta, tb] = f.fullTabs();
  const r = await fv.open(A);
  assert.deepEqual(r, { result: "activated", tabId: ta.id }); assert.ok(!f.st.calls.update.includes(tb.id));
  assert.equal(f.st.calls.create.length, 2, "no duplicate");
});

test("S2-4 Q3 roles WITHIN one conversation: an older Full View of another conversation does not make A secondary", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const b1 = f.tab(`${FULL}#c=${B}`), a1 = f.tab(`${FULL}#c=${A}`), a2 = f.tab(`${FULL}#c=${A}`, 2);
  assert.deepEqual(await fv.classify(b1, B), { role: "primary", provisional: false });
  assert.deepEqual(await fv.classify(a1, A), { role: "primary", provisional: false });
  const s = await fv.classify(a2, A);
  assert.equal(s.role, "secondary"); assert.equal(s.primary.tabId, a1); assert.equal(s.primary.convId, A);
  assert.equal((await fv.classify(a1)).role, "secondary", "legacy call (no id) keeps the P1b-R2 global rule");
});

test("S2-5 goToPrimary(id): only an older Full View of the SAME conversation; primary gone → primary-gone even if another conversation is older", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const b1 = f.tab(`${FULL}#c=${B}`), a1 = f.tab(`${FULL}#c=${A}`), a2 = f.tab(`${FULL}#c=${A}`);
  assert.deepEqual(await fv.goToPrimary(a2, A), { result: "activated", tabId: a1, windowId: 1, });
  f.st.vanish.add(a1);
  assert.deepEqual(await fv.goToPrimary(a2, A), { result: "primary-gone" });
  assert.ok(!f.st.calls.update.includes(b1), "never activates another conversation");
});

test("S2-6 Q6 a Full View WITHOUT an id is UNBOUND: never Primary, never activated by ⛶, not counted in roles (I13)", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const n = f.tab(FULL); const a1 = f.tab(`${FULL}#c=${A}`);
  assert.deepEqual(await fv.classify(n, null), { role: "unbound", provisional: false });
  assert.deepEqual(await fv.classify(a1, A), { role: "primary", provisional: false }, "the older unbound tab does not count");
  f.st.current = 1; const r = await fv.open(A);
  assert.deepEqual(r, { result: "activated", tabId: a1 }); assert.ok(!f.st.calls.update.includes(n));
  assert.deepEqual(await fv.goToPrimary(n, null), { result: "unbound" });
});

test("S2-7 Q7 invalid / unknown id: unbound; open() refuses and creates nothing; an unknown valid id simply creates its own view", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const g = f.tab(`${FULL}#c=garbage`);
  for (const bad of ["garbage", "", "solarConvFeed", A.toUpperCase(), 42]) {
    assert.equal((await fv.classify(g, bad)).role, "unbound", String(bad));
    assert.deepEqual(await fv.open(bad), { result: "error", error: "invalid conversation id" });
  }
  assert.deepEqual(f.st.calls.create, []);
  assert.deepEqual(await fv.listFullTabs(A), [], "the garbage tab belongs to no conversation");
  assert.equal((await fv.open(A)).result, "created");
});

test("S2-8 double-click guard is PER conversation: two clicks on A share one operation; A and B run independently", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const [r1, r2] = await Promise.all([fv.open(A), fv.open(A)]);
  assert.equal(r1, r2); assert.equal(f.st.calls.create.length, 1);
  const [rb, ra] = await Promise.all([fv.open(B), fv.open(A)]);
  assert.notEqual(ra, rb, "A does not get B's operation");
  assert.equal(rb.result, "created"); assert.equal(ra.result, "activated");
  assert.deepEqual(f.st.calls.create, [`${FULL}#c=${A}`, `${FULL}#c=${B}`], "B created once, A reused");
});

test("S2-9 lookup unavailable: classify(id) → provisional Primary; open(id) creates its own bound view", async () => {
  const f = fake({ contexts: false }); const fv = createFullView(f.api);
  const a1 = f.tab(`${FULL}#c=${A}`);
  assert.deepEqual(await fv.classify(a1, A), { role: "primary", provisional: true });
  assert.deepEqual((await fv.open(A)).result, "created-no-lookup"); assert.equal(f.st.calls.create[0], `${FULL}#c=${A}`);
});

test("S2-10 a Full View of conversation B is never recorded as the origin of A", async () => {
  const f = fake({ windows: [1] }); const fv = createFullView(f.api);
  f.tab(`${FULL}#c=${B}`);                                  // the active tab of window 1 is B's transcript
  await fv.open(A);
  assert.equal(f.st.session[originKeyFor(A)], undefined);
});

test("S2-12 R3-A a tab of conversation B classified with id A is UNBOUND (not member): never Primary / Secondary of A", async () => {
  const f = fake(); const fv = createFullView(f.api);
  const a1 = f.tab(`${FULL}#c=${A}`), b1 = f.tab(`${FULL}#c=${B}`), a2 = f.tab(`${FULL}#c=${A}`);
  assert.deepEqual(await fv.classify(b1, A), { role: "unbound", provisional: false, reason: "not-member" });
  assert.deepEqual(await fv.goToPrimary(b1, A), { result: "unbound" });
  assert.ok(!f.st.calls.update.includes(a1), "nothing of A activated for a foreign tab");
  const plain = f.tab("https://example.org/");
  assert.equal((await fv.classify(plain, A)).role, "unbound", "a non-transcript tab id is not a member either");
  assert.equal((await fv.classify(b1, B)).role, "primary"); assert.equal((await fv.classify(a2, A)).role, "secondary");
});

test("S2-13 R3-A lookup unavailable → still provisional Primary (membership cannot be proven either way; re-classify later)", async () => {
  const f = fake({ contexts: false }); const fv = createFullView(f.api);
  const b1 = f.tab(`${FULL}#c=${B}`);
  assert.deepEqual(await fv.classify(b1, A), { role: "primary", provisional: true });
  assert.deepEqual(await fv.goToPrimary(b1, A), { result: "unknown" });
});

test("S2-11 I1 across every fake Chrome of this file: no tab was removed by the module", () => {
  for (const f of FAKES) assert.deepEqual(f.st.calls.remove, []);
});
// END — ask 2 r4 / answer 2 r4
