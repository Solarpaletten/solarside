// ask 2 r6
// answer 2 r6
// CHECK ID: SS-L15-RECON-002
// FILE: app/solar-side/src/sidepanel/conversation-full.js
// REVISION: r6 (r5 = L1.5 S4 · Full View Session Reader; r6 = R5-C chooser hides once the conversation appears) · base = be2f8aa (sha 190a25ea…)
// src/sidepanel/conversation-full.js — Conversation Live L1 full-screen transcript (read-only view).
// L1.5 S4: bound to ONE conversation by its URL (#c=<id> or ?c=<id>). Reads only that conversation's
// keys (meta, feed:0/1, beat:0/1 — the slot with the highest seq wins; an older seq is never shown).
// Without a valid id, or for an id that no longer exists, it shows a chooser of EXISTING conversations
// only — never an automatic binding. Liveness of the owner panel: heartbeat → BroadcastChannel ping
// (id + nonce) → proven window closure; a failed ping alone is never "ended". Never writes feed / meta /
// beat (I5). Roles (Primary / Secondary) only within the conversation; provisional roles are shown as such.
import { transcriptText } from "../lib/conversation.js";
import { createFullView, parseOrigin, dropRemoved, originKeyFor } from "../lib/full-view.js";
import {
  KEY_PREFIX, SCHEMA, parseConvParam, isConvId, convKeys, readConversation, deriveState,
  pingOwner, isValidPong, ownerWindowStatus,
} from "../lib/conv-store.js";

const WHO = { a: "🙂 Я", b: "🗣 Собеседник" };
const here = globalThis.location ? String(globalThis.location.href) : "";
const convId = parseConvParam(here);                       // null → chooser mode
const keys = convId ? convKeys(convId) : null;
const OWN_PREFIX = convId ? `${KEY_PREFIX}${convId}:` : null;
const ORIGIN = convId ? originKeyFor(convId) : null;
const feed = document.getElementById("full-feed");
const empty = document.getElementById("full-empty");
const meta = document.getElementById("full-meta");
const chooser = document.getElementById("full-chooser");
const chooserList = document.getElementById("full-chooser-list");
const convState = document.getElementById("full-conv-state");
const roleNote = document.getElementById("full-role-note");
let last = [];
let shownSeq = 0;                                          // highest feed seq already rendered
let current = { meta: null, feed: null, beat: null };
const get = (k) => chrome.storage.session.get(k);

function fmt(ts) { const d = new Date(ts); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }
function fmtSec(ts) { const d = new Date(ts); return `${fmt(ts)}:${String(d.getSeconds()).padStart(2, "0")}`; }
function render(rec) {
  const entries = (rec && rec.v === SCHEMA && rec.id === convId && Array.isArray(rec.entries)) ? rec.entries : [];
  last = entries.map((e) => ({ ...e, status: "ready" }));
  const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;
  feed.textContent = "";
  let chars = 0;
  for (const e of entries) {
    chars += (e.original || "").length + (e.translation || "").length;
    const li = document.createElement("li");
    li.className = "solar-conv-entry" + (e.stale ? " is-stale" : ""); li.dataset.side = e.side;
    const head = document.createElement("div"); head.className = "solar-conv-entry-head";
    const lang = e.src === "auto" ? (e.langEst ? `≈ ${e.langEst}` : "авто") : e.src;
    head.textContent = `${WHO[e.side] || e.side} · ${fmt(e.ts)} · ${lang} → ${e.tgt}`;
    const o = document.createElement("div"); o.className = "solar-conv-entry-orig"; o.textContent = e.original || "";
    const t = document.createElement("div"); t.className = "solar-conv-entry-tr"; t.textContent = e.translation ? `→ ${e.translation}` : "→ (не переведено)";
    li.append(head, o, t); feed.append(li);
  }
  empty.classList.toggle("hidden", entries.length > 0);
  meta.textContent = `${entries.length} реплик · ${chars.toLocaleString("ru-RU")} символов · обновлено ${rec && rec.updated ? fmt(rec.updated) : "—"}`;
  if (atBottom) window.scrollTo(0, document.body.scrollHeight);
}
function applyConversation(c) {                            // newest slot only; an older seq is ignored
  current = c;
  if (c.meta || c.feed || c.beat) chooser.classList.add("hidden");   // R5-C: opened before the owner's first write
  if (c.feed && c.feed.seq > shownSeq) { shownSeq = c.feed.seq; render(c.feed); }
  else if (!c.feed && shownSeq === 0) render(null);
}
async function reload() {
  if (!convId) return;
  try { applyConversation(await readConversation(get, convId)); } catch { /* keep what is shown */ }
  refreshConvState();
}

// ── chooser: existing conversations only (no id / unknown id) ──
async function showChooser(reason) {
  chooser.classList.remove("hidden");
  let all = {};
  try { all = (await get(null)) || {}; } catch { all = {}; }
  const ids = Object.keys(all).map((k) => /^solarConv:([0-9a-f-]{36}):meta$/.exec(k)).filter(Boolean).map((m) => m[1]).filter(isConvId);
  const rows = [];
  for (const id of ids) {
    let c; try { c = await readConversation(get, id); } catch { continue; }
    if (!c.meta) continue;
    rows.push({ id, c, st: deriveState(c, Date.now()) });
  }
  rows.sort((a, b) => (b.c.meta.createdAt || 0) - (a.c.meta.createdAt || 0));
  chooserList.textContent = "";
  for (const r of rows) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = fv.urlFor(r.id);
    const n = r.c.feed ? r.c.feed.entries.length : 0;
    const stLabel = { active: "идёт", stale: "проверяется", ended: "завершена", unknown: "нет связи", "gone-confirmed": "панель закрыта" }[r.st] || r.st;
    a.textContent = `Беседа от ${r.c.meta.createdAt ? fmt(r.c.meta.createdAt) : "—"} · ${n} реплик · ${stLabel}`;
    a.addEventListener("click", (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); openConversation(r.id); });
    li.append(a); chooserList.append(li);
  }
  empty.classList.add("hidden");
  meta.textContent = reason === "not-found" ? "Стенограмма не найдена" : "Беседа не выбрана";
  const none = document.createElement("li");
  if (!rows.length) { none.textContent = "Сейчас нет ни одной беседы в памяти Chrome. Откройте «⛶ Экран» из боковой панели."; chooserList.append(none); }
}
function openConversation(id) {
  try { globalThis.location.replace(fv.urlFor(id)); globalThis.location.reload(); } catch { /* ignore */ }
}

const copyBtn = document.getElementById("full-copy");
let copyTimer = 0;
function copyFeedback(text) {   // QA-05
  clearTimeout(copyTimer); copyBtn.textContent = text;
  copyTimer = setTimeout(() => { copyBtn.textContent = "⧉ Скопировать всё"; }, 1800);
}
copyBtn.addEventListener("click", async () => {
  const txt = transcriptText(last);
  if (!txt) { copyFeedback("Нет реплик"); return; }
  try { await navigator.clipboard.writeText(txt); copyFeedback("✓ Скопировано"); }
  catch { copyFeedback("⚠ Не скопировано"); }
});
// QA-04: close this tab (an extension page may close itself via chrome.tabs); if Chrome
// refuses, nothing is promised — a hint tells the user to close the tab by hand.
const closeHint = document.getElementById("full-close-hint");
document.getElementById("full-close").addEventListener("click", async () => {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab && tab.id != null) { await chrome.tabs.remove(tab.id); return; }
  } catch { /* fall back below */ }
  try { window.close(); } catch { /* ignore */ }
  setTimeout(() => closeHint.classList.remove("hidden"), 400);   // still open → show the manual way
});
// P1b-R2 (Model B, ADR-001) + L1.5: Primary / Secondary roles WITHIN this conversation · «← Вернуться».
// Nothing here closes a tab or a window except «✕ Закрыть стенограмму» above (the user's own tab).
const fv = createFullView(chrome);
let origin = null; let selfTabId = null; let selfWindowId = null;
let role = { role: "init", provisional: true };   // first classification shows no message
let classifySeq = 0;
const statusEl = document.getElementById("full-status");
const banner = document.getElementById("full-secondary");
const btnBack = document.getElementById("full-back");
const btnHere = document.getElementById("full-panel-here");
const btnPrimary = document.getElementById("full-to-primary");
const MSG = {   // panel results and tab results are separate messages (UX contract)
  "panel-origin": "✓ Панель открыта · исходная вкладка активна.",
  "panel": "✓ Боковая панель открыта в этом окне.",
  "panel-origin-gone": "✓ Панель открыта · исходная вкладка уже закрыта.",
  "panel-failed": "Chrome не открыл боковую панель — нажмите значок Solar Side на панели инструментов.",
  "no-window": "Окно для боковой панели не найдено — нажмите значок Solar Side на панели инструментов.",
  "activated": "✓ Основная стенограмма открыта в своём окне.",
  "primary-gone": "Основная стенограмма закрыта — эта вкладка стала основной.",
  "unknown": "Не удалось найти основную стенограмму — попробуйте ещё раз.",
  "unbound": "Эта вкладка не привязана к беседе — выберите беседу ниже.",
  "promoted": "Основная стенограмма закрыта — эта вкладка стала основной.",
  "demoted": "Найдена основная стенограмма в другой вкладке — эта вкладка стала дополнительной.",
};
// QA-R2-01: the line is cleared and set again with the time, so a repeated identical result is
// visibly new and is announced again by the aria-live region.
let sayTimer = 0;
function say(key) {
  const text = MSG[key] || "";
  clearTimeout(sayTimer);
  statusEl.textContent = "";
  statusEl.classList.toggle("hidden", !text);
  if (!text) return;
  sayTimer = setTimeout(() => { statusEl.textContent = `${text} · ${fmtSec(Date.now())}`; }, 40);
}
function applyRole(next) {
  const prev = role; role = next;
  const sec = next.role === "secondary";
  const unbound = next.role === "unbound";
  banner.classList.toggle("hidden", !sec);
  btnBack.classList.toggle("hidden", sec || unbound);
  btnHere.classList.toggle("hidden", !sec);
  btnPrimary.classList.toggle("hidden", !sec);
  roleNote.classList.toggle("hidden", !(next.role === "primary" && next.provisional));   // item 9: not presented as final
  if (prev.role === "init") return;
  if (prev.role === "secondary" && next.role === "primary" && !next.provisional) say("promoted");
  else if (prev.role === "primary" && prev.provisional && sec) say("demoted");
}
async function reclassify() {   // latest call wins (several triggers can overlap)
  const seq = ++classifySeq;
  const next = await fv.classify(selfTabId, convId);       // null id → "unbound" (I13)
  if (seq === classifySeq) applyRole(next);
}
btnBack.addEventListener("click", () => {
  // synchronous: sidePanel.open is the first call inside the user gesture (see lib/full-view.js)
  fv.back(origin, selfWindowId).then((r) => { console.info("[Solar] full-view back", r); say(r.result); });
});
btnHere.addEventListener("click", () => {
  fv.back(null, selfWindowId).then((r) => { console.info("[Solar] full-view panel-here", r); say(r.result); });
});
btnPrimary.addEventListener("click", async () => {
  const r = await fv.goToPrimary(selfTabId, convId);
  console.info("[Solar] full-view to-primary", r);
  if (r.result === "primary-gone") { await reclassify(); if (role.role !== "secondary") say("primary-gone"); return; }
  say(r.result);
});

// ── owner (side panel) liveness: heartbeat → ping (BroadcastChannel, id + nonce) → proven closure ──
const bc = typeof BroadcastChannel === "function" ? new BroadcastChannel("solarConv") : null;
async function ping() {
  if (!bc || !convId) return "error";
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let h = null;
  const send = (msg) => new Promise((res) => {
    h = (ev) => { if (isValidPong(ev.data, convId, nonce)) res(ev.data); };
    bc.addEventListener("message", h);
    bc.postMessage(msg);
  });
  try { return await pingOwner(send, convId, nonce); }
  finally { if (h) bc.removeEventListener("message", h); }
}
const STATE_TEXT = {
  stale: "Проверяю связь с боковой панелью этой беседы…",
  unknown: "Соединение с боковой панелью потеряно; стенограмма доступна.",
  ended: "Беседа завершена: её боковая панель закрыта. Стенограмма доступна до закрытия Chrome.",
  "gone-confirmed": "Боковая панель этой беседы закрыта. Стенограмма доступна до закрытия Chrome.",
  "not-found": "Стенограмма этой беседы не найдена (Chrome или расширение перезапускались?). Выберите беседу ниже.",
};
let stateSeq = 0;
let lastState = "";
function showState(st) {
  lastState = st;
  convState.textContent = STATE_TEXT[st] || "";
  convState.classList.toggle("hidden", !STATE_TEXT[st]);
}
async function refreshConvState() {
  if (!convId) return;
  const seq = ++stateSeq;
  let st = deriveState(current, Date.now());
  if (st === "not-found") { if (seq === stateSeq) { showState(st); showChooser("not-found"); } return; }
  if (st === "stale") {
    if (seq === stateSeq && lastState !== "unknown" && lastState !== "gone-confirmed") showState("stale");
    const p = await ping();
    let gone = false; let panelsZero = false;
    if (p !== "alive") {
      const wid = current.meta ? current.meta.windowId : null;
      gone = (await ownerWindowStatus((id) => chrome.windows.get(id), wid)) === "gone";
      if (!gone) { try { panelsZero = (await fv.panelState()) === "closed"; } catch { panelsZero = false; } }
    }
    st = deriveState(current, Date.now(), { ping: p, ownerWindowGone: gone, panelsZero });
  }
  if (seq === stateSeq) showState(st);
}

chrome.tabs.onRemoved.addListener((tabId, info) => {
  origin = dropRemoved(origin, tabId, info);
  if (role.role !== "primary" || role.provisional) reclassify();
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { refreshConvState(); reclassify(); } });
if (globalThis.window && typeof globalThis.window.addEventListener === "function") {
  // the id is part of the URL: a hand-edited #c=… is a different conversation → load it cleanly
  globalThis.window.addEventListener("hashchange", () => { if (parseConvParam(String(globalThis.location.href)) !== convId) globalThis.location.reload(); });
}
setInterval(() => {
  if (document.visibilityState !== "visible") return;
  refreshConvState();
  if (role.role !== "primary" || role.provisional) reclassify();
}, 3000);
(async () => {
  try { const t = await chrome.tabs.getCurrent(); if (t) { selfTabId = t.id; selfWindowId = t.windowId; } } catch { /* unknown */ }
  await reclassify();
  if (ORIGIN) { try { origin = await fv.validateOrigin(parseOrigin((await get(ORIGIN))[ORIGIN])); } catch { origin = null; } }
})();
if (convId) reload();
else { render(null); showChooser("no-id"); }
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session" || !convId) return;
  if (Object.keys(changes).some((k) => k.startsWith(OWN_PREFIX) && k !== ORIGIN)) reload();
  if (changes[ORIGIN]) origin = parseOrigin(changes[ORIGIN].newValue);
});
// END — ask 2 r6 / answer 2 r6
