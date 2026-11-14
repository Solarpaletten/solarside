// src/sidepanel/conversation-full.js — Conversation Live L1 full-screen transcript (read-only view).
// Reads the session-only copy the side panel keeps in chrome.storage.session and follows it live.
import { transcriptText } from "../lib/conversation.js";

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
document.getElementById("full-copy").addEventListener("click", () => {
  const txt = transcriptText(last);
  if (txt) navigator.clipboard.writeText(txt).catch(() => {});
});
chrome.storage.session.get(KEY).then((o) => render(o[KEY])).catch(() => render(null));
chrome.storage.onChanged.addListener((changes, area) => { if (area === "session" && changes[KEY]) render(changes[KEY].newValue); });
