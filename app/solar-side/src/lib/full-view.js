// ask 2 r4
// answer 2 r4
// CHECK ID: SS-L15-RECON-002
// FILE: app/solar-side/src/lib/full-view.js
// REVISION: r4 (r3 = L1.5 S2 · Full View Session Binding; r4 = R3-A membership check) · base = be2f8aa (P1b-R2, sha 23e10f0d…)
// src/lib/full-view.js — P1b QA-04-R / P1b-R2: full-screen transcript tabs, Primary / Secondary roles.
// No new manifest permission. Tabs are FOUND with chrome.runtime.getContexts (Chrome 116+,
// own extension pages only); tabs.update / tabs.create / tabs.query (id, windowId
// only) / tabs.get / windows.update / windows.get / sidePanel.open need no "tabs" permission.
// Ownership is unchanged: the side panel owns the conversation; the tab is a read-only view
// of the chrome.storage.session copy.
// MODEL B — ENTERPRISE-SAFE (P1b-R2, ADR-001):
//  I1  this module NEVER calls tabs.remove / windows.remove. The only tab closing left in Solar
//      Side's Full View is the user's explicit «✕ Закрыть стенограмму» on its OWN tab.
//  I2  Primary = the open Full View with the LOWEST tabId (tab ids only grow within a Chrome
//      session), so every Full View reading the same getContexts list reaches the same answer.
//      All others are Secondary: a banner + «Открыть панель в этом окне» / «Перейти к основной».
//  I3  «⛶ Экран» reuses an open Full View in the normal sequential case. Concurrent opening (two
//      panels at once, a hand-typed URL, a restored session) may leave several Full Views; they
//      are NOT removed — roles follow I2.
//  Role recovery: if getContexts is unavailable a tab is a PROVISIONAL Primary and re-classifies
//  on every trigger; when the API answers again it may become Secondary. Nothing is closed.
// All chrome calls go through the injected `api` (fake in tests/js/full-view*.test.mjs).
// L1.5 S2 — SESSION BINDING (additive; the old calls without a conversation id behave exactly as in
// P1b-R2 until the panel (S3) and the page (S4) pass one):
//  I2s  roles are computed WITHIN one conversation: Full Views whose URL carries #c=<id> (or ?c=<id>).
//  I3s  ⛶ open(id) activates only a Full View of THAT conversation, else creates …#c=<id>.
//       A Full View of another conversation, or one without an id, is never activated.
//  I13  a Full View without a valid id — or whose own tab is not among that id's Full Views (R3-A) —
//       is UNBOUND: never Primary, never a Secondary of anyone,
//       never activated by ⛶. An invalid id passed to open() is refused (nothing created).
//  Origin («← Вернуться») is stored per conversation: solarConv:<id>:origin (written by the panel).

export const FULL_PATH = "src/sidepanel/conversation-full.html";
export const ORIGIN_KEY = "solarConvFullOrigin";   // chrome.storage.session: tab the user came from (legacy, no id)
export const originKeyFor = (id) => `solarConv:${id}:origin`;   // L1.5: per conversation

import { isConvId, parseConvParam } from "./conv-store.js";

const isId = (n) => Number.isInteger(n) && n >= 0;
const LEGACY = undefined;   // "no conversation id given at all" → P1b-R2 behaviour

// {v:1, tabId, windowId} → {tabId|null, windowId} ; anything else → null
export function parseOrigin(raw) {
  if (!raw || raw.v !== 1 || !isId(raw.windowId)) return null;
  return { tabId: isId(raw.tabId) ? raw.tabId : null, windowId: raw.windowId };
}

// chrome.tabs.onRemoved(tabId, {windowId, isWindowClosing}) applied to the cached origin
export function dropRemoved(origin, tabId, info = {}) {
  if (!origin) return null;
  if (info.isWindowClosing && info.windowId === origin.windowId) return null;   // whole window gone
  if (tabId === origin.tabId) return { tabId: null, windowId: origin.windowId };  // tab gone, window stays
  return origin;
}

// where «← Вернуться к панели» opens the panel: the origin window, else this tab's window
export function returnWindow(origin, selfWindowId) {
  if (origin && isId(origin.windowId)) return origin.windowId;
  return isId(selfWindowId) ? selfWindowId : null;
}

// A freshly opened panel (no ready reply yet) must not wipe the previous transcript copy.
export function shouldPersistFeed(readyCount, persistedBefore) {
  return readyCount > 0 || !!persistedBefore;
}

export function createFullView(api) {
  const fullUrl = api.runtime.getURL(FULL_PATH);
  const isFullUrl = (u) => typeof u === "string" && (u === fullUrl || u.startsWith(fullUrl + "#") || u.startsWith(fullUrl + "?"));

  const urlFor = (id) => `${fullUrl}#c=${id}`;

  // → [{tabId, windowId, convId}] ascending tabId (lowest = oldest), or null when the lookup is unavailable.
  // convId === undefined → every Full View (P1b-R2); a valid id → only that conversation's Full Views.
  async function scan() {
    if (!api.runtime || typeof api.runtime.getContexts !== "function") return null;
    let ctx;
    try { ctx = await api.runtime.getContexts({ contextTypes: ["TAB"] }); } catch { return null; }
    if (!Array.isArray(ctx)) return null;
    const byTab = new Map();
    for (const c of ctx) {
      if (!c || !isFullUrl(c.documentUrl) || !isId(c.tabId) || c.frameId > 0) continue;
      byTab.set(c.tabId, { tabId: c.tabId, windowId: c.windowId, convId: parseConvParam(c.documentUrl) });
    }
    return [...byTab.values()].sort((a, b) => a.tabId - b.tabId);
  }
  async function listFullTabs(convId = LEGACY) {
    const all = await scan();
    if (!all) return null;
    if (convId === LEGACY) return all.map(({ tabId, windowId }) => ({ tabId, windowId }));   // P1b-R2 shape
    return all.filter((t) => t.convId !== null && t.convId === convId);
  }

  async function activate(t) {   // throws if the tab is gone; window focus is best effort
    await api.tabs.update(t.tabId, { active: true });
    if (isId(t.windowId)) { try { await api.windows.update(t.windowId, { focused: true }); } catch { /* best effort */ } }
  }

  async function activeTab() {   // the panel's window: id + windowId only (no "tabs" permission needed)
    try {
      const [t] = await api.tabs.query({ active: true, currentWindow: true });
      return t && isId(t.id) && isId(t.windowId) ? { tabId: t.id, windowId: t.windowId } : null;
    } catch { return null; }
  }

  // «⛶ Экран» from the panel: activate the existing tab or create one. One operation at a time:
  // a second click while one runs gets the SAME promise (double-click guard).
  // L1.5: open(id) — only this conversation's Full Views (I3s); the guard is per conversation.
  const inflight = new Map();
  function open(convId = LEGACY) {
    if (convId !== LEGACY && !isConvId(convId)) return Promise.resolve({ result: "error", error: "invalid conversation id" });
    const gk = convId === LEGACY ? "" : convId;
    if (inflight.has(gk)) return inflight.get(gk);
    const p = (async () => {
      const all = await scan();                        // every Full View: none of them may become "origin"
      const tabs = all && (convId === LEGACY ? all.map(({ tabId, windowId }) => ({ tabId, windowId })) : all.filter((t) => t.convId === convId));
      const fullIds = new Set((all || []).map((t) => t.tabId));
      const origin = await activeTab();
      if (origin && !fullIds.has(origin.tabId)) {     // never record a transcript tab as "origin"
        const key = convId === LEGACY ? ORIGIN_KEY : originKeyFor(convId);
        try { await api.storage.session.set({ [key]: { v: 1, tabId: origin.tabId, windowId: origin.windowId, ts: Date.now() } }); }
        catch { /* back still works with this tab's own window */ }
      }
      for (const t of tabs || []) {                    // lowest id first (= Primary, I2 / I2s)
        try { await activate(t); return { result: "activated", tabId: t.tabId }; }
        catch { /* closed between lookup and update → next one; create only if none is left */ }
      }
      const t = await api.tabs.create({ url: convId === LEGACY ? fullUrl : urlFor(convId) });
      return { result: tabs ? "created" : "created-no-lookup", tabId: t && t.id };
    })()
      .catch((e) => ({ result: "error", error: String((e && e.message) || e) }))
      .finally(() => { inflight.delete(gk); });
    inflight.set(gk, p);
    return p;
  }

  // Role of a transcript tab (I2). Never closes, never focuses anything.
  // → {role:"primary", provisional:false} | {role:"secondary", primary:{tabId,windowId}} |
  //   {role:"primary", provisional:true}  (lookup unavailable / own id unknown → re-classify later)
  //   L1.5: classify(selfTabId, convId) — convId null / invalid → {role:"unbound"} (I13);
  //   a valid id → roles within that conversation only (I2s); omitted → P1b-R2.
  async function classify(selfTabId, convId = LEGACY) {
    if (convId !== LEGACY && !isConvId(convId)) return { role: "unbound", provisional: false };
    const tabs = await listFullTabs(convId);
    if (!tabs || !isId(selfTabId)) return { role: "primary", provisional: true };
    if (convId !== LEGACY && !tabs.some((t) => t.tabId === selfTabId)) return { role: "unbound", provisional: false, reason: "not-member" };   // R3-A
    const lowest = tabs[0];
    if (lowest && lowest.tabId < selfTabId) return { role: "secondary", provisional: false, primary: lowest };
    return { role: "primary", provisional: false };
  }

  // «Перейти к основной стенограмме»: looked up at click time; older tabs tried in ascending id
  // order (one may close between lookup and activation). Never creates, never closes.
  async function goToPrimary(selfTabId, convId = LEGACY) {
    if (convId !== LEGACY && !isConvId(convId)) return { result: "unbound" };
    const tabs = await listFullTabs(convId);
    if (!tabs) return { result: "unknown" };
    if (convId !== LEGACY && !tabs.some((t) => t.tabId === selfTabId)) return { result: "unbound" };   // R3-A
    for (const t of tabs) {
      if (!(t.tabId < selfTabId)) break;
      try { await activate(t); return { result: "activated", tabId: t.tabId, windowId: t.windowId }; }
      catch { /* closed meanwhile → next older one */ }
    }
    return { result: "primary-gone" };
  }

  // «← Вернуться к панели». MUST be called synchronously from the click handler: sidePanel.open
  // is accepted only inside a user gesture, so it is the FIRST call, before any await.
  function back(origin, selfWindowId) {
    const win = returnWindow(origin, selfWindowId);
    if (win === null) return Promise.resolve({ result: "no-window" });
    let p;
    try { p = api.sidePanel.open({ windowId: win }); } catch (e) { p = Promise.reject(e); }
    return Promise.resolve(p).then(async () => {
      let result = origin ? "panel-origin" : "panel";
      if (origin && isId(origin.tabId)) {
        try { await api.tabs.update(origin.tabId, { active: true }); } catch { result = "panel-origin-gone"; }
      } else if (origin) result = "panel-origin-gone";
      try { await api.windows.update(win, { focused: true }); } catch { /* best effort */ }
      return { result, windowId: win };
    }, (e) => ({ result: "panel-failed", windowId: win, error: String((e && e.message) || e) }));
  }

  // cached origin → still valid? (window / tab may have been closed before this tab loaded)
  async function validateOrigin(origin) {
    if (!origin) return null;
    try { await api.windows.get(origin.windowId); } catch { return null; }
    if (isId(origin.tabId)) { try { await api.tabs.get(origin.tabId); } catch { return { tabId: null, windowId: origin.windowId }; } }
    return origin;
  }

  // is a Solar Side panel document alive? "open" | "closed" | "unknown" (API / enum not available)
  async function panelState() {
    if (!api.runtime || typeof api.runtime.getContexts !== "function") return "unknown";
    try {
      const ctx = await api.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] });
      return Array.isArray(ctx) ? (ctx.length > 0 ? "open" : "closed") : "unknown";
    } catch { return "unknown"; }
  }

  return { fullUrl, urlFor, isFullUrl, listFullTabs, open, classify, goToPrimary, back, validateOrigin, panelState };
}
// END — ask 2 r4 / answer 2 r4
