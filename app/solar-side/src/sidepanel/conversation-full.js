// src/sidepanel/conversation-full.js — Conversation Live L1 full-screen transcript (read-only view).
// Reads the session-only copy the side panel keeps in chrome.storage.session and follows it live.
import { transcriptText } from "../lib/conversation.js";
import { createFullView, parseOrigin, dropRemoved, ORIGIN_KEY } from "../lib/full-view.js";

const KEY = "solarConvFeed";
const WHO = { a: "🙂 Я", b: "🗣 Собеседник" };
const feed = document.getElementById("full-feed");
const empty = document.getElementById("full-empty");
const meta = document.getElementById("full-meta");
let last = [];

function fmt(ts) { const d = new Date(ts); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }
function render(data) {
  const entries = (data && data.v === 1 && Array.isArray(data.entries)) ? data.entries : [];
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
  meta.textContent = `${entries.length} реплик · ${chars.toLocaleString("ru-RU")} символов · обновлено ${data && data.updated ? fmt(data.updated) : "—"}`;
  if (atBottom) window.scrollTo(0, document.body.scrollHeight);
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
// P1b-R2 (Model B, ADR-001): Primary / Secondary roles · «← Вернуться к панели» · panel state.
// Nothing here closes a tab or a window except «✕ Закрыть стенограмму» above (the user's own tab).
const fv = createFullView(chrome);
let origin = null; let selfTabId = null; let selfWindowId = null;
let role = { role: "init", provisional: true };   // first classification shows no message
let classifySeq = 0;
const statusEl = document.getElementById("full-status");
const panelClosed = document.getElementById("full-panel-closed");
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
  "promoted": "Основная стенограмма закрыта — эта вкладка стала основной.",
  "demoted": "Найдена основная стенограмма в другой вкладке — эта вкладка стала дополнительной.",
};
function say(key) {
  statusEl.textContent = MSG[key] || ""; statusEl.classList.toggle("hidden", !MSG[key]);
}
function applyRole(next) {
  const prev = role; role = next;
  const sec = next.role === "secondary";
  banner.classList.toggle("hidden", !sec);
  btnBack.classList.toggle("hidden", sec);
  btnHere.classList.toggle("hidden", !sec);
  btnPrimary.classList.toggle("hidden", !sec);
  if (prev.role === "init") return;
  if (prev.role === "secondary" && !sec && !next.provisional) say("promoted");
  else if (prev.role === "primary" && prev.provisional && sec) say("demoted");
}
async function reclassify() {   // latest call wins (several triggers can overlap)
  const seq = ++classifySeq;
  const next = await fv.classify(selfTabId);
  if (seq === classifySeq) applyRole(next);
}
btnBack.addEventListener("click", () => {
  // synchronous: sidePanel.open is the first call inside the user gesture (see lib/full-view.js)
  fv.back(origin, selfWindowId).then((r) => { console.info("[Solar] full-view back", r); say(r.result); refreshPanelState(); });
});
btnHere.addEventListener("click", () => {
  fv.back(null, selfWindowId).then((r) => { console.info("[Solar] full-view panel-here", r); say(r.result); refreshPanelState(); });
});
btnPrimary.addEventListener("click", async () => {
  const r = await fv.goToPrimary(selfTabId);
  console.info("[Solar] full-view to-primary", r);
  if (r.result === "primary-gone") { await reclassify(); if (role.role !== "secondary") say("primary-gone"); return; }
  say(r.result);
});
async function refreshPanelState() {
  const st = await fv.panelState();          // "unknown" (older Chrome) → no message, nothing promised
  panelClosed.classList.toggle("hidden", st !== "closed");
}
chrome.tabs.onRemoved.addListener((tabId, info) => {
  origin = dropRemoved(origin, tabId, info);
  if (role.role !== "primary" || role.provisional) reclassify();
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { refreshPanelState(); reclassify(); } });
setInterval(() => {
  if (document.visibilityState !== "visible") return;
  refreshPanelState();
  if (role.role !== "primary" || role.provisional) reclassify();
}, 3000);
(async () => {
  try { const t = await chrome.tabs.getCurrent(); if (t) { selfTabId = t.id; selfWindowId = t.windowId; } } catch { /* unknown */ }
  await reclassify();
  try { origin = await fv.validateOrigin(parseOrigin((await chrome.storage.session.get(ORIGIN_KEY))[ORIGIN_KEY])); } catch { origin = null; }
  refreshPanelState();
})();
chrome.storage.session.get(KEY).then((o) => render(o[KEY])).catch(() => render(null));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session") return;
  if (changes[KEY]) render(changes[KEY].newValue);
  if (changes[ORIGIN_KEY]) origin = parseOrigin(changes[ORIGIN_KEY].newValue);
});
