// ask 2 r6
// answer 2 r6
// CHECK ID: SS-L15-RECON-002
// FILE: tests/js/full-view.test.mjs
// REVISION: r6 (r6 = + S4-7/8/9 R5-C) — base be2f8aa (sha c8c5bbe4…). Library tests (P1b / P1b-R2) UNCHANGED. Changed for L1.5 S4:
//   fake storage.get accepts arrays / null; loadPage() gives the page a bound URL (#c=<id>), a fake
//   BroadcastChannel and the new element ids; page tests use bound Full View URLs, read the new per-
//   conversation keys, and accept the time suffix of the status line (QA-R2-01). New: S4 page tests.
// tests/js/full-view.test.mjs — P1b QA-04-R + P1b-R2 (Model B) · run: node --test --test-reporter=tap tests/js/*.mjs
// Offline: a fake Chrome (windows, tabs, extension contexts, side panels, storage.session) with the
// rules that matter here — sidePanel.open only inside a user gesture, getContexts sees own pages only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createFullView, parseOrigin, dropRemoved, returnWindow, shouldPersistFeed, FULL_PATH, ORIGIN_KEY, originKeyFor,
} from "../../app/solar-side/src/lib/full-view.js";
import { convKeys, answerPing, SCHEMA } from "../../app/solar-side/src/lib/conv-store.js";

const BASE = "chrome-extension://solarid/";
const FAKES = [];   // every fake Chrome of this file — I1 is checked across all of them at the end
const FEED_KEY = "solarConvFeed";

function fakeChrome({ windows = [1], tabsPerWindow = 2, contexts = true } = {}) {
  let nextTab = 100;
  const st = {
    windows: new Map(), tabs: new Map(), panels: new Set(), session: {}, gesture: false, focused: null,
    calls: { create: 0, update: [], remove: [], panelOpen: [], winUpdate: [], illegal: [] }, fail: {}, listeners: [],
    vanishOnUpdate: new Set(),
  };
  const addTab = (windowId, url = "https://example.org/") => {
    const id = nextTab++;
    for (const t of st.tabs.values()) if (t.windowId === windowId) t.active = false;
    st.tabs.set(id, { id, windowId, url, active: true });
    return id;
  };
  for (const w of windows) { st.windows.set(w, {}); for (let i = 0; i < tabsPerWindow; i++) addTab(w); }
  st.current = windows[0];                                 // "currentWindow" of the calling document
  const rej = (k) => (st.fail[k] ? Promise.reject(new Error(`${k} failed`)) : null);
  const api = {
    runtime: {
      getURL: (p) => BASE + p,
      getContexts: contexts ? async ({ contextTypes }) => {
        if (st.fail.getContexts) throw new Error("getContexts failed");
        if (contextTypes.includes("SIDE_PANEL")) {
          if (st.fail.sidePanelEnum) throw new Error("Invalid enumeration value");
          return [...st.panels].map((w) => ({ contextType: "SIDE_PANEL", windowId: w, tabId: -1, documentUrl: BASE + "src/sidepanel/sidepanel.html" }));
        }
        return [...st.tabs.values()].filter((t) => t.url.startsWith(BASE))
          .map((t) => ({ contextType: "TAB", tabId: t.id, windowId: t.windowId, frameId: 0, documentUrl: t.url }));
      } : undefined,
    },
    tabs: {
      async query({ active, currentWindow, windowId }) {
        if (st.fail.query) throw new Error("query failed");
        return [...st.tabs.values()].filter((t) => (active === undefined || t.active === active)
          && (!currentWindow || t.windowId === st.current) && (windowId === undefined || t.windowId === windowId))
          .map((t) => ({ id: t.id, windowId: t.windowId, active: t.active }));   // no url: no "tabs" permission
      },
      async create({ url, windowId }) {
        st.calls.create++; const r = rej("create"); if (r) return r;
        const id = addTab(windowId ?? st.current, url); return { id, windowId: st.tabs.get(id).windowId };
      },
      async update(id, { active }) {
        st.calls.update.push(id); const r = rej("update"); if (r) return r;
        if (st.vanishOnUpdate.has(id)) { helpers.userClose(id); }          // closed between lookup and activation
        const t = st.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`);
        if (active) { for (const o of st.tabs.values()) if (o.windowId === t.windowId) o.active = false; t.active = true; }
        return { id };
      },
      async remove(id) {
        st.calls.remove.push(id); const r = rej("remove"); if (r) return r;
        const t = st.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`);
        st.tabs.delete(id); for (const l of st.listeners) l(id, { windowId: t.windowId, isWindowClosing: false });
      },
      async get(id) { const t = st.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`); return { id, windowId: t.windowId }; },
    },
    windows: {
      async update(id, { focused }) {
        st.calls.winUpdate.push(id); if (!st.windows.has(id)) throw new Error(`No window with id: ${id}`);
        if (focused) st.focused = id; return { id };
      },
      async get(id) { if (!st.windows.has(id)) throw new Error(`No window with id: ${id}`); return { id }; },
    },
    sidePanel: {
      open({ windowId }) {                                   // the real rule: user gesture required
        st.calls.panelOpen.push(windowId);
        if (!st.gesture) return Promise.reject(new Error("`sidePanel.open()` may only be called in response to a user gesture."));
        if (!st.windows.has(windowId)) return Promise.reject(new Error(`No window with id: ${windowId}`));
        st.panels.add(windowId); return Promise.resolve();
      },
    },
    storage: { session: {
      async set(o) { if (st.fail.storage) throw new Error("storage failed"); Object.assign(st.session, structuredClone(o)); },
      async get(k) {
        if (k === null || k === undefined) return structuredClone(st.session);
        const ks = Array.isArray(k) ? k : [k];
        return Object.fromEntries(ks.filter((x) => x in st.session).map((x) => [x, structuredClone(st.session[x])]));
      },
    } },
  };
  const helpers = {
    fullTabs: () => [...st.tabs.values()].filter((t) => t.url === BASE + FULL_PATH),
    activeIn: (w) => [...st.tabs.values()].find((t) => t.windowId === w && t.active)?.id,
    click: (fn) => { st.gesture = true; try { return fn(); } finally { st.gesture = false; } },   // gesture = synchronous part only
    closeWindow: (w) => {
      for (const t of [...st.tabs.values()]) if (t.windowId === w) { st.tabs.delete(t.id); for (const l of st.listeners) l(t.id, { windowId: w, isWindowClosing: true }); }
      st.windows.delete(w); st.panels.delete(w);
    },
    onRemoved: (l) => st.listeners.push(l),
    userClose: (id) => { const t = st.tabs.get(id); if (!t) return; st.tabs.delete(id); for (const l of st.listeners) l(id, { windowId: t.windowId, isWindowClosing: false }); },
  };
  // module-facing API: removing tabs / windows is FORBIDDEN for Solar Side's automatic logic (I1)
  const forbid = (what) => (id) => { st.calls.illegal.push([what, id]); return Promise.reject(new Error(`I1 violated: ${what}`)); };
  const mod = { ...api, tabs: { ...api.tabs, remove: forbid("tabs.remove") }, windows: { ...api.windows, remove: forbid("windows.remove") } };
  FAKES.push(st);
  return { api, mod, st, ...helpers };
}

test("P1b first open: one transcript tab created, origin = the active page tab", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const origin = c.activeIn(1);
  const r = await fv.open();
  assert.equal(r.result, "created");
  assert.equal(c.fullTabs().length, 1);
  assert.deepEqual(parseOrigin(c.st.session[ORIGIN_KEY]), { tabId: origin, windowId: 1 });
});

test("P1b reopen: the existing tab is activated and its window focused — no duplicate", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const first = (await fv.open()).tabId;
  await c.api.tabs.update(c.fullTabs()[0].id - 1, { active: true });        // user went back to a page tab
  const r = await fv.open();
  assert.equal(r.result, "activated"); assert.equal(r.tabId, first);
  assert.equal(c.st.calls.create, 1); assert.equal(c.fullTabs().length, 1);
  assert.equal(c.activeIn(1), first); assert.equal(c.st.focused, 1);
});

test("P1b double click: concurrent opens share ONE operation, one tab; next click works again", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const p1 = fv.open(); const p2 = fv.open(); const p3 = fv.open();
  assert.equal(p1, p2); assert.equal(p2, p3);
  await Promise.all([p1, p2, p3]);
  assert.equal(c.st.calls.create, 1); assert.equal(c.fullTabs().length, 1);
  assert.equal((await fv.open()).result, "activated");
  assert.equal(c.st.calls.create, 1);
});

test("P1b-R2 U13 concurrent creation: two Full Views remain, nothing removed, roles follow I2", async () => {
  const c = fakeChrome({ windows: [1, 2] });
  const a = createFullView(c.mod); const b = createFullView(c.mod);
  c.st.current = 1; const pa = a.open(); c.st.current = 2; const pb = b.open();
  await Promise.all([pa, pb]);
  const tabs = c.fullTabs().map((t) => t.id).sort((x, y) => x - y);
  assert.equal(tabs.length, 2, "both panels created before either saw the other");
  const again = await createFullView(c.mod).open();
  assert.equal(again.tabId, tabs[0], "with duplicates present ⛶ activates the OLDEST tab");
  assert.deepEqual(await createFullView(c.mod).classify(tabs[0]), { role: "primary", provisional: false });
  const sec = await createFullView(c.mod).classify(tabs[1]);
  assert.equal(sec.role, "secondary"); assert.equal(sec.primary.tabId, tabs[0]);
  assert.deepEqual(c.fullTabs().map((t) => t.id).sort((x, y) => x - y), tabs, "I1: both stay");
  assert.equal(c.st.calls.illegal.length, 0);
});

test("P1b back: panel opened INSIDE the gesture in the origin window, origin tab active, window focused", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const page = c.activeIn(1);
  await fv.open();
  const origin = parseOrigin(c.st.session[ORIGIN_KEY]);
  const self = c.fullTabs()[0];
  const r = await c.click(() => fv.back(origin, self.windowId));
  assert.equal(r.result, "panel-origin");
  assert.ok(c.st.panels.has(1)); assert.equal(c.activeIn(1), page); assert.equal(c.st.focused, 1);
  assert.ok(c.fullTabs().length === 1, "transcript tab stays open in the background");
});

test("P1b back after an await = no gesture → Chrome refuses; reported as panel-failed, nothing else changed", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  await fv.open(); const origin = parseOrigin(c.st.session[ORIGIN_KEY]);
  const r = await fv.back(origin, 1);                                   // not inside c.click(...)
  assert.equal(r.result, "panel-failed"); assert.equal(c.st.panels.size, 0);
  assert.equal(c.st.calls.update.length, 0, "no tab switch when the panel did not open");
});

test("P1b back: origin tab closed → panel in its window, result names it; origin window closed → this tab's window", async () => {
  const c = fakeChrome({ windows: [1, 2] }); const fv = createFullView(c.mod);
  c.st.current = 2; await fv.open();
  let origin = parseOrigin(c.st.session[ORIGIN_KEY]);
  c.onRemoved((id, info) => { origin = dropRemoved(origin, id, info); });
  await c.api.tabs.remove(origin.tabId);
  assert.deepEqual(origin, { tabId: null, windowId: 2 });
  let r = await c.click(() => fv.back(origin, 2));
  assert.equal(r.result, "panel-origin-gone"); assert.ok(c.st.panels.has(2));
  // now the origin is a tab in window 1 which is then closed entirely
  c.st.current = 1; await fv.open(); origin = parseOrigin(c.st.session[ORIGIN_KEY]);
  assert.equal(origin.windowId, 1);
  const selfWin = c.fullTabs()[0].windowId;                            // transcript tab lives in window 2
  c.closeWindow(1);
  assert.equal(origin, null);
  r = await c.click(() => fv.back(origin, selfWin));
  assert.equal(r.result, "panel"); assert.equal(r.windowId, 2);
});

test("P1b multi-window: ⛶ from window 2 activates the transcript in window 1; back returns to window 2", async () => {
  const c = fakeChrome({ windows: [1, 2] }); const fv1 = createFullView(c.mod); const fv2 = createFullView(c.mod);
  c.st.current = 1; await fv1.open();
  const full = c.fullTabs()[0];
  c.st.current = 2; const page2 = c.activeIn(2);
  const r = await fv2.open();
  assert.equal(r.result, "activated"); assert.equal(r.tabId, full.id); assert.equal(c.st.focused, 1);
  assert.equal(c.fullTabs().length, 1);
  const origin = parseOrigin(c.st.session[ORIGIN_KEY]);
  assert.deepEqual(origin, { tabId: page2, windowId: 2 });
  const b = await c.click(() => fv1.back(origin, full.windowId));
  assert.equal(b.result, "panel-origin"); assert.ok(c.st.panels.has(2)); assert.equal(c.st.focused, 2); assert.equal(c.activeIn(2), page2);
});

test("P1b ⛶ while the transcript tab itself is active keeps the previous origin", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const page = c.activeIn(1); await fv.open();                           // transcript now active in window 1
  await fv.open();
  assert.deepEqual(parseOrigin(c.st.session[ORIGIN_KEY]), { tabId: page, windowId: 1 });
});

test("P1b closing the transcript tab keeps the transcript; reopening shows the same copy", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const feed = { v: 1, updated: 1, entries: [{ side: "a", original: "Привет", translation: "Hallo" }] };
  await c.api.storage.session.set({ [FEED_KEY]: feed });
  await fv.open(); await c.api.tabs.remove(c.fullTabs()[0].id);
  assert.equal(c.fullTabs().length, 0);
  assert.deepEqual(c.st.session[FEED_KEY], feed);
  assert.equal((await fv.open()).result, "created");
  assert.deepEqual((await c.api.storage.session.get(FEED_KEY))[FEED_KEY], feed);
});

test("P1b a fresh panel never wipes the previous transcript copy (shouldPersistFeed)", () => {
  assert.equal(shouldPersistFeed(0, false), false);   // panel just opened, no reply yet
  assert.equal(shouldPersistFeed(1, false), true);    // first reply of a new conversation replaces it
  assert.equal(shouldPersistFeed(0, true), true);     // this panel already owns the copy
});

test("P1b panel state: open / closed / unknown (old Chrome, enum missing, API missing)", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  assert.equal(await fv.panelState(), "closed");
  c.st.panels.add(1); assert.equal(await fv.panelState(), "open");
  c.st.fail.sidePanelEnum = true; assert.equal(await fv.panelState(), "unknown");
  assert.equal(await createFullView(fakeChrome({ contexts: false }).mod).panelState(), "unknown");
});

test("P1b Chrome API errors: no getContexts → create (old behaviour); vanished tab → create; create fails → error, guard released", async () => {
  const old = fakeChrome({ contexts: false }); const fvo = createFullView(old.mod);
  assert.equal((await fvo.open()).result, "created-no-lookup");
  assert.deepEqual(await fvo.classify(old.fullTabs()[0].id), { role: "primary", provisional: true });
  const c = fakeChrome(); const fv = createFullView(c.mod);
  await fv.open();
  c.st.fail.getContexts = true; assert.equal(await fv.listFullTabs(), null); c.st.fail.getContexts = false;
  c.st.fail.update = true;
  assert.equal((await fv.open()).result, "created", "update failed → treated as gone → create");
  c.st.fail.update = false; c.st.fail.create = true;
  for (const t of c.fullTabs()) await c.api.tabs.remove(t.id);
  const e = await fv.open();
  assert.equal(e.result, "error"); assert.match(e.error, /create failed/);
  c.st.fail.create = false;
  assert.equal((await fv.open()).result, "created", "guard released after an error");
  c.st.fail.storage = true;
  for (const t of c.fullTabs()) await c.api.tabs.remove(t.id);
  assert.equal((await fv.open()).result, "created", "storage failure does not block opening");
});

test("P1b-R2 classify edge cases: unknown own id → provisional; oldest → primary; newer → secondary", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const a = await c.api.tabs.create({ url: BASE + FULL_PATH }); const b = await c.api.tabs.create({ url: BASE + FULL_PATH });
  assert.deepEqual(await fv.classify(null), { role: "primary", provisional: true });
  assert.deepEqual(await fv.classify(a.id), { role: "primary", provisional: false });
  assert.equal((await fv.classify(b.id)).role, "secondary");
  assert.equal(c.st.calls.update.length, 0, "classification never focuses anything");
});

test("P1b URL matching and origin parsing reject foreign / malformed data", async () => {
  const fv = createFullView(fakeChrome().mod);
  assert.ok(fv.isFullUrl(BASE + FULL_PATH)); assert.ok(fv.isFullUrl(BASE + FULL_PATH + "#x"));
  assert.ok(!fv.isFullUrl(BASE + "src/sidepanel/sidepanel.html")); assert.ok(!fv.isFullUrl("https://evil/" + FULL_PATH));
  assert.ok(!fv.isFullUrl(BASE + FULL_PATH + "x"));
  assert.equal(parseOrigin(null), null); assert.equal(parseOrigin({ v: 2, windowId: 1 }), null);
  assert.equal(parseOrigin({ v: 1, windowId: -1 }), null);
  assert.deepEqual(parseOrigin({ v: 1, windowId: 3, tabId: "x" }), { tabId: null, windowId: 3 });
  assert.equal(returnWindow(null, 7), 7); assert.equal(returnWindow(null, undefined), null);
  assert.equal((await fv.back(null, undefined)).result, "no-window");
});

test("P1b validateOrigin drops a closed window, keeps the window when only the tab is gone", async () => {
  const c = fakeChrome({ windows: [1, 2] }); const fv = createFullView(c.mod);
  const t = c.activeIn(2);
  assert.deepEqual(await fv.validateOrigin({ tabId: t, windowId: 2 }), { tabId: t, windowId: 2 });
  await c.api.tabs.remove(t);
  assert.deepEqual(await fv.validateOrigin({ tabId: t, windowId: 2 }), { tabId: null, windowId: 2 });
  c.closeWindow(2);
  assert.equal(await fv.validateOrigin({ tabId: null, windowId: 2 }), null);
  assert.equal(await fv.validateOrigin(null), null);
});

// ── P1b-R2 · Model B (ADR-001) ─────────────────────────────────────────────────────────────
test("P1b-R2 U1 a single Full View is the Primary", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  await fv.open(); const id = c.fullTabs()[0].id;
  assert.deepEqual(await fv.classify(id), { role: "primary", provisional: false });
});

test("P1b-R2 U2 a newer Full View is Secondary and points to the lowest-id Primary", async () => {
  const c = fakeChrome({ windows: [1, 2] }); const fv = createFullView(c.mod);
  c.st.current = 1; await fv.open(); const p = c.fullTabs()[0];
  const s2 = (await c.api.tabs.create({ url: BASE + FULL_PATH, windowId: 2 })).id;
  assert.deepEqual(await fv.classify(s2), { role: "secondary", provisional: false, primary: { tabId: p.id, windowId: 1 } });
});

test("P1b-R2 U3 lookup unavailable (no API / API error) → provisional Primary, nothing closed or focused", async () => {
  const old = fakeChrome({ contexts: false }); await old.api.tabs.create({ url: BASE + FULL_PATH });
  const dup = (await old.api.tabs.create({ url: BASE + FULL_PATH })).id;
  assert.deepEqual(await createFullView(old.mod).classify(dup), { role: "primary", provisional: true });
  const c = fakeChrome(); await c.api.tabs.create({ url: BASE + FULL_PATH }); const d = (await c.api.tabs.create({ url: BASE + FULL_PATH })).id;
  c.st.fail.getContexts = true;
  assert.deepEqual(await createFullView(c.mod).classify(d), { role: "primary", provisional: true });
  assert.equal(c.st.calls.update.length + old.st.calls.update.length, 0);
});

test("P1b-R2 U3b role recovery: provisional Primary becomes Secondary when the API answers again", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const p = (await c.api.tabs.create({ url: BASE + FULL_PATH })).id; const d = (await c.api.tabs.create({ url: BASE + FULL_PATH })).id;
  c.st.fail.getContexts = true;
  assert.equal((await fv.classify(d)).provisional, true);
  c.st.fail.getContexts = false;
  const r = await fv.classify(d);
  assert.equal(r.role, "secondary"); assert.equal(r.primary.tabId, p);
  assert.deepEqual(c.fullTabs().map((t) => t.id), [p, d]);
});

test("P1b-R2 U5 Primary closed → the next lowest id is Primary; the others point to it", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const ids = []; for (let i = 0; i < 3; i++) ids.push((await c.api.tabs.create({ url: BASE + FULL_PATH })).id);
  c.userClose(ids[0]);
  assert.deepEqual(await fv.classify(ids[1]), { role: "primary", provisional: false });
  const r = await fv.classify(ids[2]); assert.equal(r.role, "secondary"); assert.equal(r.primary.tabId, ids[1]);
});

test("P1b-R2 U6 «Перейти к основной»: Primary activated and its window focused, nothing created", async () => {
  const c = fakeChrome({ windows: [1, 2] }); const fv = createFullView(c.mod);
  c.st.current = 1; await fv.open(); const p = c.fullTabs()[0].id;
  const s2 = (await c.api.tabs.create({ url: BASE + FULL_PATH, windowId: 2 })).id; c.st.focused = 2;
  const created = c.st.calls.create;
  const r = await fv.goToPrimary(s2);
  assert.deepEqual(r, { result: "activated", tabId: p, windowId: 1 });
  assert.equal(c.activeIn(1), p); assert.equal(c.st.focused, 1); assert.equal(c.st.calls.create, created);
});

test("P1b-R2 U7 Primary closed between lookup and activation → next older tab, else primary-gone; nothing created", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const ids = []; for (let i = 0; i < 3; i++) ids.push((await c.api.tabs.create({ url: BASE + FULL_PATH })).id);
  const created = c.st.calls.create;
  c.st.vanishOnUpdate.add(ids[0]);
  assert.equal((await fv.goToPrimary(ids[2])).tabId, ids[1], "the lowest vanished → the next older one");
  c.st.vanishOnUpdate.add(ids[1]);
  assert.deepEqual(await fv.goToPrimary(ids[2]), { result: "primary-gone" });
  assert.equal(c.st.calls.create, created); assert.deepEqual(c.fullTabs().map((t) => t.id), [ids[2]]);
  c.st.fail.getContexts = true; assert.deepEqual(await fv.goToPrimary(ids[2]), { result: "unknown" });
});

test("P1b-R2 U8 ⛶: the Primary vanishes between lookup and activation → the next Full View, no new tab", async () => {
  const c = fakeChrome(); const fv = createFullView(c.mod);
  const ids = []; for (let i = 0; i < 2; i++) ids.push((await c.api.tabs.create({ url: BASE + FULL_PATH })).id);
  const created = c.st.calls.create; c.st.vanishOnUpdate.add(ids[0]);
  const r = await fv.open();
  assert.equal(r.result, "activated"); assert.equal(r.tabId, ids[1]); assert.equal(c.st.calls.create, created);
});

test("P1b-R2 U9/U10 Secondary «Открыть панель в этом окне»: own window, inside the gesture; again → same result", async () => {
  const c = fakeChrome({ windows: [1, 2], tabsPerWindow: 1 }); const fv = createFullView(c.mod);
  c.st.current = 1; await fv.open();
  for (const t of [...c.st.tabs.values()]) if (t.windowId === 2) c.st.tabs.delete(t.id);
  await c.api.tabs.create({ url: BASE + FULL_PATH, windowId: 2 });          // window 2 = only the Secondary
  const r1 = await c.click(() => fv.back(null, 2));
  assert.equal(r1.result, "panel"); assert.equal(c.st.calls.panelOpen.at(-1), 2); assert.ok(!c.st.panels.has(1)); assert.equal(c.st.focused, 2);
  const r2 = await c.click(() => fv.back(null, 2));                         // panel already open
  assert.equal(r2.result, "panel");
  assert.equal(c.st.windows.size, 2, "I5: both windows kept");
});

test("P1b-R2 U11 M9 regression: ⛶ from window 2 → transcript in window 1 → back → window 2", async () => {
  const c = fakeChrome({ windows: [1, 2] }); const a = createFullView(c.mod); const b = createFullView(c.mod);
  c.st.current = 1; await a.open(); const full = c.fullTabs()[0];
  c.st.current = 2; const page2 = c.activeIn(2);
  const r = await b.open();
  assert.equal(r.result, "activated"); assert.equal(c.st.focused, 1); assert.equal(c.fullTabs().length, 1);
  const origin = parseOrigin(c.st.session[ORIGIN_KEY]);
  const back = await c.click(() => a.back(origin, full.windowId));
  assert.equal(back.result, "panel-origin"); assert.equal(c.st.focused, 2); assert.equal(c.activeIn(2), page2);
});

// ── page-level checks: the REAL conversation-full.js with a minimal DOM + this fake Chrome ──────
function el(id) {
  const cls = new Set(); const ls = {};
  let text = "";
  return { id, get textContent() { return text; }, set textContent(v) { text = String(v); if (v === "") this.children = []; }, dataset: {}, className: "", children: [],
    classList: { add: (k) => cls.add(k), remove: (k) => cls.delete(k), contains: (k) => cls.has(k), toggle: (k, on) => { (on ?? !cls.has(k)) ? cls.add(k) : cls.delete(k); } },
    addEventListener: (t, f) => { ls[t] = f; }, fire: (t) => (ls[t] ? ls[t]({}) : undefined), append(...k) { this.children.push(...k); } };
}
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
let pageSeq = 0;
const CA = "0f8fad5b-d9cb-469f-a165-70867728950e";       // L1.5: the conversation these page tests show
const CB = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const FULL_A = BASE + FULL_PATH + "#c=" + CA;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const BUS = [];                                           // fake BroadcastChannel("solarConv") bus
class FakeBC {
  constructor(name) { this.name = name; this.ls = new Set(); this.onmessage = null; BUS.push(this); }
  addEventListener(t, f) { if (t === "message") this.ls.add(f); }
  removeEventListener(t, f) { this.ls.delete(f); }
  postMessage(data) { for (const o of BUS) if (o !== this && o.name === this.name) setImmediate(() => { if (o.onmessage) o.onmessage({ data }); for (const f of o.ls) f({ data }); }); }
  close() { const i = BUS.indexOf(this); if (i >= 0) BUS.splice(i, 1); }
}
function ownerPanel(id) { const bc = new FakeBC("solarConv"); bc.onmessage = (ev) => { const p = answerPing(id, ev.data); if (p) bc.postMessage(p); }; return bc; }
async function loadPage(c, selfTabId, { session = {}, url: pageUrl = FULL_A } = {}) {
  const ids = ["full-feed", "full-empty", "full-meta", "full-copy", "full-close", "full-close-hint", "full-back", "full-panel-here",
    "full-to-primary", "full-secondary", "full-status", "full-conv-state", "full-role-note", "full-chooser", "full-chooser-list"];
  const els = Object.fromEntries(ids.map((i) => [i, el(i)]));
  for (const i of ["full-close-hint", "full-panel-here", "full-to-primary", "full-secondary", "full-status", "full-conv-state", "full-role-note", "full-chooser"]) els[i].classList.add("hidden");
  const changed = [];
  Object.assign(c.st.session, session);
  const g = globalThis; const saved = { setInterval: g.setInterval };
  g.document = { getElementById: (i) => els[i], createElement: () => el(""), body: { scrollHeight: 0 }, visibilityState: "visible", addEventListener() {} };
  g.window = { innerHeight: 800, scrollY: 0, scrollTo() {}, close() {} };
  g.setInterval = () => 0;
  g.location = { href: pageUrl, replace() {}, reload() {} };
  g.BroadcastChannel = FakeBC;
  Object.defineProperty(g, "navigator", { value: { clipboard: { writeText: async () => {} } }, configurable: true });
  const removed = [];
  c.onRemoved((id, info) => removed.forEach((f) => f(id, info)));
  g.chrome = { ...c.mod,
    tabs: { ...c.mod.tabs, getCurrent: async () => ({ id: selfTabId, windowId: c.st.tabs.get(selfTabId).windowId }), onRemoved: { addListener: (f) => removed.push(f) } },
    storage: { session: c.api.storage.session, onChanged: { addListener: (f) => changed.push(f) } } };
  // the page's own «✕» goes through chrome.tabs.remove: route it to the user path, recorded
  g.chrome.tabs.remove = async (id) => { c.st.calls.remove.push(id); c.userClose(id); };
  const url = new URL("../../app/solar-side/src/sidepanel/conversation-full.js", import.meta.url);
  url.searchParams.set("n", String(++pageSeq));
  await import(url.href); await flush();
  g.setInterval = saved.setInterval;
  return { els, changed, click: (id) => { c.st.gesture = true; try { els[id].fire("click"); } finally { c.st.gesture = false; } } };
}

test("P1b-R2 page: Primary shows «← Вернуться к панели» only; no message on first load", async () => {
  const c = fakeChrome(); const p = (await c.api.tabs.create({ url: FULL_A })).id;
  const v = await loadPage(c, p);
  assert.equal(v.els["full-back"].classList.contains("hidden"), false);
  for (const i of ["full-panel-here", "full-to-primary", "full-secondary", "full-status"]) assert.equal(v.els[i].classList.contains("hidden"), true, i);
});

test("P1b-R2 page U9/U10: Secondary «Открыть панель в этом окне» → panel in own window + status, twice", async () => {
  const c = fakeChrome({ windows: [1, 2], tabsPerWindow: 1 });
  await c.api.tabs.create({ url: FULL_A, windowId: 1 });
  for (const t of [...c.st.tabs.values()]) if (t.windowId === 2) c.st.tabs.delete(t.id);
  const s2 = (await c.api.tabs.create({ url: FULL_A, windowId: 2 })).id;
  const v = await loadPage(c, s2, { session: { [originKeyFor(CA)]: { v: 1, tabId: 101, windowId: 1 } } });
  assert.equal(v.els["full-secondary"].classList.contains("hidden"), false, "banner");
  assert.equal(v.els["full-back"].classList.contains("hidden"), true);
  const before = c.st.calls.panelOpen.length;
  v.click("full-panel-here"); await flush(); await wait(60);
  assert.equal(c.st.calls.panelOpen[before], 2, "first call, own window"); assert.ok(c.st.panels.has(2)); assert.ok(!c.st.panels.has(1));
  assert.ok(v.els["full-status"].textContent.startsWith("✓ Боковая панель открыта в этом окне."));
  v.click("full-panel-here"); await flush();
  assert.equal(v.els["full-status"].textContent, "", "QA-R2-01: the line is cleared first …");
  await wait(60);
  assert.ok(v.els["full-status"].textContent.startsWith("✓ Боковая панель открыта в этом окне."), "… and set again: panel already open → visible confirmation");
  assert.equal(c.st.windows.size, 2); assert.deepEqual(c.st.calls.remove, []);
});

test("P1b-R2 page: «Перейти к основной» activates the Primary; Primary closed → promotion message, banner gone", async () => {
  const c = fakeChrome({ windows: [1, 2] });
  const p = (await c.api.tabs.create({ url: FULL_A, windowId: 1 })).id;
  const s2 = (await c.api.tabs.create({ url: FULL_A, windowId: 2 })).id;
  const v = await loadPage(c, s2);
  await v.els["full-to-primary"].fire("click"); await flush(); await wait(60);
  assert.ok(v.els["full-status"].textContent.startsWith("✓ Основная стенограмма открыта в своём окне.")); assert.equal(c.activeIn(1), p);
  c.userClose(p); await flush(); await wait(60);
  assert.ok(v.els["full-status"].textContent.startsWith("Основная стенограмма закрыта — эта вкладка стала основной."));
  assert.equal(v.els["full-secondary"].classList.contains("hidden"), true);
  assert.equal(v.els["full-back"].classList.contains("hidden"), false);
  assert.equal(c.st.calls.create, 2, "nothing created by the page");
  assert.deepEqual(c.st.calls.remove, [], "nothing removed by the page");
});

test("P1b-R2 page U3b: provisional Primary → API recovers → «стала дополнительной»", async () => {
  const c = fakeChrome();
  await c.api.tabs.create({ url: FULL_A }); const d = (await c.api.tabs.create({ url: FULL_A })).id;
  c.st.fail.getContexts = true;
  const v = await loadPage(c, d);
  assert.equal(v.els["full-secondary"].classList.contains("hidden"), true, "provisional Primary");
  assert.equal(v.els["full-role-note"].classList.contains("hidden"), false, "L1.5 S4: a provisional role is shown as provisional");
  c.st.fail.getContexts = false;
  c.userClose([...c.st.tabs.values()].find((t) => !t.url.startsWith(BASE)).id); await flush(); await wait(60);   // the user closes a page tab → onRemoved → re-classify
  assert.equal(v.els["full-secondary"].classList.contains("hidden"), false);
  assert.equal(v.els["full-role-note"].classList.contains("hidden"), true);
  assert.ok(v.els["full-status"].textContent.startsWith("Найдена основная стенограмма в другой вкладке — эта вкладка стала дополнительной."));
});

test("P1b-R2 page U12 Live Sync (L1.5 keys): two Full Views of ONE conversation render the same copy", async () => {
  const c = fakeChrome({ windows: [1, 2] });
  const p = (await c.api.tabs.create({ url: FULL_A, windowId: 1 })).id;
  const s2 = (await c.api.tabs.create({ url: FULL_A, windowId: 2 })).id;
  const v1 = await loadPage(c, p); const v2 = await loadPage(c, s2);
  const k = convKeys(CA);
  const rec = { v: SCHEMA, id: CA, seq: 1, updated: 1, entries: [{ side: "a", ts: 1, src: "ru", tgt: "de", original: "Привет", translation: "Hallo" }] };
  c.st.session[k.meta] = { v: SCHEMA, id: CA, windowId: 1, createdAt: 1 }; c.st.session[k.feed[1]] = rec;
  for (const f of [...v1.changed, ...v2.changed]) f({ [k.feed[1]]: { newValue: rec } }, "session");
  await flush();
  assert.equal(v1.els["full-feed"].children.length, 1); assert.equal(v2.els["full-feed"].children.length, 1);
});

test("P1b-R2 page U4b: «✕ Закрыть стенограмму» closes exactly its OWN tab (the only removal left)", async () => {
  const c = fakeChrome(); const p = (await c.api.tabs.create({ url: FULL_A })).id;
  const s2 = (await c.api.tabs.create({ url: FULL_A })).id;
  const v = await loadPage(c, s2);
  const before = c.st.calls.remove.length;
  await v.els["full-close"].fire("click"); await flush();
  assert.deepEqual(c.st.calls.remove.slice(before), [s2]);
  assert.ok(c.st.tabs.has(p));
});

// ───────────── L1.5 S4 · Full View Session Reader (page) ─────────────
function seedConv(c, id, { windowId = 1, createdAt = 1, feeds = [], beat = null } = {}) {
  const k = convKeys(id);
  c.st.session[k.meta] = { v: SCHEMA, id, windowId, createdAt };
  for (const f of feeds) c.st.session[k.feed[f.seq % 2]] = { v: SCHEMA, id, seq: f.seq, updated: f.seq, entries: Array.from({ length: f.n }, (_, i) => ({ side: "a", ts: 1, src: "ru", tgt: "en", original: `o${i}`, translation: `t${i}` })) };
  if (beat) c.st.session[k.beat[beat.seq % 2]] = { v: SCHEMA, id, ...beat };
  return k;
}
const countSets = (c) => { let n = 0; const orig = c.api.storage.session.set; c.api.storage.session.set = async (o) => { n++; return orig(o); }; return () => n; };

test("L1.5 S4-1 no id → UNBOUND + chooser of EXISTING conversations only; legacy key ignored; nothing written", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: BASE + FULL_PATH })).id;
  seedConv(c, CA, { createdAt: 10, feeds: [{ seq: 1, n: 2 }] }); seedConv(c, CB, { createdAt: 20 });
  c.st.session.solarConvFeed = { v: 1, entries: [{ original: "LEGACY" }] }; c.st.session["solarConv:garbage:meta"] = { v: 2 };
  c.st.session[`solarConv:${"5f0e1d2c-3b4a-4596-8877-665544332211"}:meta`] = { v: 1, id: "5f0e1d2c-3b4a-4596-8877-665544332211" };   // old schema → not offered
  const sets = countSets(c);
  const v = await loadPage(c, t, { url: BASE + FULL_PATH });
  assert.equal(v.els["full-chooser"].classList.contains("hidden"), false);
  assert.equal(v.els["full-chooser-list"].children.length, 2, "A and B, nothing else");
  assert.match(v.els["full-chooser-list"].children[1].children[0].textContent, /2 реплик/);
  assert.equal(v.els["full-feed"].children.length, 0, "no automatic binding, legacy copy not shown");
  assert.equal(v.els["full-back"].classList.contains("hidden"), true, "unbound: no back / panel / primary buttons");
  assert.equal(v.els["full-secondary"].classList.contains("hidden"), true);
  assert.equal(sets(), 0, "I5: the page writes nothing");
});

test("L1.5 S4-2 valid but unknown id → «не найдена» + chooser; no feed of another conversation", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
  seedConv(c, CB, { feeds: [{ seq: 1, n: 3 }] });
  const v = await loadPage(c, t);
  assert.equal(v.els["full-conv-state"].classList.contains("hidden"), false);
  assert.match(v.els["full-conv-state"].textContent, /не найдена/);
  assert.equal(v.els["full-chooser"].classList.contains("hidden"), false);
  assert.equal(v.els["full-feed"].children.length, 0);
});

test("L1.5 S4-3 only the highest seq is shown; an older slot arriving later is ignored; other conversations do not re-render", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
  const k = seedConv(c, CA, { feeds: [{ seq: 3, n: 3 }], beat: { seq: 1, state: "active", lastSeen: Date.now() } });
  const v = await loadPage(c, t);
  assert.equal(v.els["full-feed"].children.length, 3);
  const older = { v: SCHEMA, id: CA, seq: 2, updated: 2, entries: [{ side: "a", ts: 1, src: "ru", tgt: "en", original: "old", translation: "old" }] };
  c.st.session[k.feed[0]] = older; v.changed.forEach((f) => f({ [k.feed[0]]: { newValue: older } }, "session")); await flush();
  assert.equal(v.els["full-feed"].children.length, 3, "seq 2 < 3 → ignored");
  // defence in depth: even if storage itself went back (both slots older), the page keeps the newer view
  const s1 = c.st.session[k.feed[1]];
  c.st.session[k.feed[1]] = { ...older, seq: 1 }; v.changed.forEach((f) => f({ [k.feed[1]]: { newValue: c.st.session[k.feed[1]] } }, "session")); await flush();
  assert.equal(v.els["full-feed"].children.length, 3, "never shows an older seq than already shown");
  c.st.session[k.feed[1]] = s1;
  let gets = 0; const og = c.api.storage.session.get; c.api.storage.session.get = async (x) => { gets++; return og(x); };
  const kb = seedConv(c, CB, { feeds: [{ seq: 9, n: 9 }] });
  v.changed.forEach((f) => f({ [kb.feed[1]]: { newValue: c.st.session[kb.feed[1]] } }, "session")); await flush();
  assert.equal(v.els["full-feed"].children.length, 3, "B never reaches A's page");
  assert.equal(gets, 0, "a change of B's keys does not even make A's page read");
  c.api.storage.session.get = og;
  seedConv(c, CA, { feeds: [{ seq: 4, n: 4 }] }); v.changed.forEach((f) => f({ [k.feed[0]]: { newValue: c.st.session[k.feed[0]] } }, "session")); await flush();
  assert.equal(v.els["full-feed"].children.length, 4);
});

test("L1.5 S4-4 owner state: fresh beat → no banner; ended → «завершена»", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
  const k = seedConv(c, CA, { beat: { seq: 1, state: "active", lastSeen: Date.now() } });
  const v = await loadPage(c, t);
  assert.equal(v.els["full-conv-state"].classList.contains("hidden"), true);
  c.st.session[k.beat[0]] = { v: SCHEMA, id: CA, seq: 2, state: "ended", lastSeen: Date.now(), endedAt: Date.now(), endReason: "pagehide" };
  v.changed.forEach((f) => f({ [k.beat[0]]: { newValue: c.st.session[k.beat[0]] } }, "session")); await flush();
  assert.match(v.els["full-conv-state"].textContent, /завершена/);
});

test("L1.5 S4-5 stale beat: owner answers the BroadcastChannel ping → active; no answer + proven closed window → «панель закрыта»; no answer + unclear error → «соединение потеряно», never «завершена»", async () => {
  const old = Date.now() - 120_000;
  { // owner alive
    const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
    seedConv(c, CA, { windowId: 1, beat: { seq: 1, state: "active", lastSeen: old } });
    const owner = ownerPanel(CA);
    const v = await loadPage(c, t); await wait(100); await flush();
    assert.equal(v.els["full-conv-state"].classList.contains("hidden"), true, "pong → active"); owner.close();
  }
  { // no owner, its window is gone (windows.get → "No window with id: 77.")
    const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
    seedConv(c, CA, { windowId: 77, beat: { seq: 1, state: "active", lastSeen: old } });
    const v = await loadPage(c, t); await wait(2300); await flush();
    assert.match(v.els["full-conv-state"].textContent, /Боковая панель этой беседы закрыта/);
  }
  { // no owner, unclear API error
    const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
    seedConv(c, CA, { windowId: 1, beat: { seq: 1, state: "active", lastSeen: old } });
    c.st.panels.add(1);                                   // some panel exists → not "zero panels"
    c.mod.windows = { ...c.mod.windows, get: async () => { throw new Error("Access denied"); } };
    const v = await loadPage(c, t); await wait(2300); await flush();
    assert.match(v.els["full-conv-state"].textContent, /Соединение с боковой панелью потеряно/);
    assert.doesNotMatch(v.els["full-conv-state"].textContent, /завершена/);
  }
});

test("L1.5 S4-6 a tab of conversation B opened with A's page logic is not A's Primary (membership)", async () => {
  const c = fakeChrome();
  const a1 = (await c.api.tabs.create({ url: FULL_A })).id; const b1 = (await c.api.tabs.create({ url: BASE + FULL_PATH + "#c=" + CB })).id;
  const v = await loadPage(c, b1);                         // page believes it is A, its tab is B's
  assert.equal(v.els["full-back"].classList.contains("hidden"), true, "unbound, not Primary");
  assert.equal(v.els["full-secondary"].classList.contains("hidden"), true);
  void a1;
});

test("L1.5 S4-7 R5-C page opened before the owner's first write: «не найдена» + chooser → owner writes → chooser and banner disappear", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
  const v = await loadPage(c, t);
  assert.match(v.els["full-conv-state"].textContent, /не найдена/); assert.equal(v.els["full-chooser"].classList.contains("hidden"), false);
  const k = seedConv(c, CA, { feeds: [{ seq: 1, n: 1 }], beat: { seq: 1, state: "active", lastSeen: Date.now() } });
  v.changed.forEach((f) => f({ [k.meta]: { newValue: c.st.session[k.meta] } }, "session")); await flush();
  assert.equal(v.els["full-chooser"].classList.contains("hidden"), true, "chooser hidden once the conversation exists");
  assert.equal(v.els["full-conv-state"].classList.contains("hidden"), true, "banner gone (active)");
  assert.equal(v.els["full-feed"].children.length, 1);
});

test("L1.5 S4-8 R5-C unknown → active again: the owner answers a later ping, and a fresh heartbeat also clears the banner", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
  c.st.panels.add(1);                                       // a panel exists somewhere → not «zero panels»
  const k = seedConv(c, CA, { windowId: 1, feeds: [{ seq: 1, n: 1 }], beat: { seq: 1, state: "active", lastSeen: Date.now() - 120_000 } });
  const v = await loadPage(c, t); await wait(2300); await flush();
  assert.match(v.els["full-conv-state"].textContent, /Соединение с боковой панелью потеряно/, "no answer, window exists → unknown");
  const owner = ownerPanel(CA);                             // the panel answers again (e.g. it was busy / suspended)
  seedConv(c, CA, { feeds: [{ seq: 2, n: 2 }] });
  v.changed.forEach((f) => f({ [k.feed[0]]: { newValue: c.st.session[k.feed[0]] } }, "session")); await wait(150); await flush();
  assert.equal(v.els["full-conv-state"].classList.contains("hidden"), true, "pong → active, banner gone");
  owner.close();
  c.st.session[k.beat[0]] = { v: SCHEMA, id: CA, seq: 2, state: "active", lastSeen: Date.now() };
  v.changed.forEach((f) => f({ [k.beat[0]]: { newValue: c.st.session[k.beat[0]] } }, "session")); await flush();
  assert.equal(v.els["full-conv-state"].classList.contains("hidden"), true, "fresh heartbeat → active without any ping");
});

test("L1.5 S4-9 R5-C temporary Chrome API failure (getContexts throws, windows.get transient error) → «соединение потеряно», never «закрыта» / «завершена»", async () => {
  const c = fakeChrome(); const t = (await c.api.tabs.create({ url: FULL_A })).id;
  seedConv(c, CA, { windowId: 1, beat: { seq: 1, state: "active", lastSeen: Date.now() - 120_000 } });
  c.st.fail.getContexts = true;                             // panelState → "unknown", roles provisional
  c.mod.windows = { ...c.mod.windows, get: async () => { throw new Error("Extension context invalidated."); } };
  const v = await loadPage(c, t); await wait(2300); await flush();
  assert.match(v.els["full-conv-state"].textContent, /Соединение с боковой панелью потеряно/);
  assert.doesNotMatch(v.els["full-conv-state"].textContent, /закрыта|завершена/);
  assert.equal(v.els["full-role-note"].classList.contains("hidden"), false, "provisional role is marked as such");
});

test("P1b-R2 U4 I1: across EVERY fake Chrome of this file, automatic logic never removed a tab or a window", () => {
  const illegal = FAKES.flatMap((st) => st.calls.illegal);
  assert.ok(FAKES.length >= 20, "the guard saw the scenarios");
  assert.deepEqual(illegal, []);
});
// END — ask 2 r6 / answer 2 r6
