// ask 2 r6
// answer 2 r6
// CHECK ID: SS-L15-RECON-002
// FILE: app/solar-side/src/sidepanel/sidepanel.js
// REVISION: r6 (r5 = L1.5 S3 · Side Panel Session Owner; r6 = R5-B fail-safe start) · base = be2f8aa (sha c5c498cc…)
// L1.5 S3: this panel document OWNS one conversation (new id per document). It writes only
// solarConv:<id>:* through lib/conv-store.js (single writer, double slots, heartbeat, end on pagehide),
// answers pings for ITS id on BroadcastChannel("solarConv"), and ⛶ opens the Full View of THIS id.
// The legacy shared key solarConvFeed is no longer read or written. Voice / STT / translation unchanged.
// src/sidepanel/sidepanel.js — Solar Side v0.2
import {
  processText,
  executeConnectorAction,
  checkHealth,
  getSettings,
  setSettings,
  ENDPOINTS,
  ApiError,
  transcribeAudio,
  translateAir,
} from "../lib/api.js";
import {
  getHistory,
  addToHistory,
  clearHistory,
  removeFromHistory,
  onHistoryChange,
} from "../lib/history.js";
import { MSG } from "../lib/messages.js";
import { initTtsControls } from "../lib/tts-controls.js";
import { createFullView } from "../lib/full-view.js";
import { createWriter, newConvId, answerPing } from "../lib/conv-store.js";
import {
  LANGS,
  SOURCE_AUTO,
  createPrefsStore,
  canSwap,
  swap,
  sameLanguageBlocked,
  looksUntranslated,
} from "../lib/translate-prefs.js";
import { createRequestGate } from "../lib/request-gate.js";
import { buildTranslateRequest, directionOf, historyEntry, createHistoryQueue } from "../lib/translate-flow.js";
import { createVoiceRecorder, VoiceError, VOICE_LIMITS } from "../lib/voice-recorder.js";
import { createVoiceFlow, VOICE_STATES, VOICE_MESSAGES } from "../lib/voice-flow.js";
import { createConversation, CONV_LANGS, CONV_SRC_AUTO, CONV_FEED_LIMIT, CONV_FEED_HINT, CONV_MESSAGES, probeStt, transcriptText } from "../lib/conversation.js";
import { createConvLangPrefs, bindConversationLangs, CONV_LANG_DEFAULTS } from "../lib/conv-lang-prefs.js";
import { extensionVersion, footerText, footerTitle } from "../lib/version.js";

// ──────────── DOM refs ────────────
const $ = (id) => document.getElementById(id);
const els = {
  status: $("solar-status"),
  footer: $("solar-footer-text"),
  settingsBtn: $("solar-settings-btn"),
  historyBtn: $("solar-history-btn"),
  settings: $("solar-settings"),
  baseUrl: $("solar-base-url"),
  apiKey: $("solar-api-key"),
  envProd: $("solar-env-prod"),
  envLocal: $("solar-env-local"),
  saveSettings: $("solar-save-settings"),
  testConnection: $("solar-test-connection"),
  settingsMsg: $("solar-settings-msg"),

  empty: $("solar-empty"),

  loading: $("solar-loading"),
  loadingDetail: $("solar-loading-detail"),

  error: $("solar-error"),
  errorMsg: $("solar-error-msg"),
  errorHint: $("solar-error-hint"),
  errorTitle: $("solar-error-title"),
  errorRetry: $("solar-error-retry"),
  errorOpenSettings: $("solar-error-settings"),

  result: $("solar-result"),
  resultAction: $("solar-result-action"),
  resultProvider: $("solar-result-provider"),
  resultDuration: $("solar-result-duration"),
  resultBody: $("solar-result-body"),
  sourceText: $("solar-source-text"),
  sourceUrl: $("solar-source-url"),

  history: $("solar-history"),
  historyList: $("solar-history-list"),
  historyEmpty: $("solar-history-empty"),
  historyClear: $("solar-history-clear"),
};

// ──────────── State ────────────
let lastRequest = null;
let lastResponse = null;
let activeAction = "translate";
let activeLanguage = "ru";

// ──────────── TTS (TTS-APPLY-001: browser-first, local voices, no autoplay) ────────────
const tts = initTtsControls({
  root: $("solar-tts"),
  settingsRoot: $("solar-tts-settings"),
  engine: globalThis.speechSynthesis || null,
  makeUtterance: (text) => new SpeechSynthesisUtterance(text),
  storage: chrome.storage.local,
});
function ttsStop() {
  tts.stop();
}
window.addEventListener("pagehide", ttsStop);

// ──────────── Translate direction (TRANSLATE-R1) ────────────
const gate = createRequestGate();
const prefsStore = createPrefsStore({
  storage: chrome.storage.local,
  onChanged: (cb) => chrome.storage.onChanged.addListener(cb),
});
const queueHistory = createHistoryQueue(addToHistory);
let shownRequest = null; // request whose result is currently on screen
const dirEls = {
  source: $("solar-translate-source"),
  target: $("solar-translate-target"),
  swap: $("solar-translate-swap"),
  hint: $("solar-translate-hint"),
  direction: $("solar-result-direction"),
  note: $("solar-result-note"),
};
function fillLangSelects() {
  if (!dirEls.source || !dirEls.target) return;
  dirEls.source.textContent = "";
  dirEls.target.textContent = "";
  const auto = document.createElement("option");
  auto.value = SOURCE_AUTO;
  auto.textContent = "Авто";
  dirEls.source.append(auto);
  for (const l of LANGS) {
    for (const sel of [dirEls.source, dirEls.target]) {
      const o = document.createElement("option");
      o.value = l.code;
      o.textContent = l.label;
      sel.append(o);
    }
  }
}
function setDirHint(text) {
  if (!dirEls.hint) return;
  dirEls.hint.textContent = text || "";
  dirEls.hint.classList.toggle("hidden", !text);
}
function renderDirection() {
  const p = prefsStore.get();
  if (dirEls.source) dirEls.source.value = p.source;
  if (dirEls.target) dirEls.target.value = p.target;
  if (dirEls.swap) {
    dirEls.swap.disabled = !canSwap(p);
    dirEls.swap.title = canSwap(p) ? "Поменять языки местами" : "Выберите исходный язык";
  }
  setDirHint(sameLanguageBlocked(p) ? "Исходный и целевой язык совпадают" : "");
}
function isLoading() {
  return !els.loading.classList.contains("hidden");
}
// A context change makes every request in flight stale. The HTTP request is
// not cancelled (the server may finish and store it); its answer is ignored.
function invalidateInFlight(reason, hint = "") {
  gate.invalidate(reason);
  if (isLoading()) {
    if (shownRequest && lastResponse) {
      lastRequest = shownRequest;
      show("result");
    } else {
      show("empty");
    }
  }
  if (hint) setDirHint(hint);
}
// Changes the saved direction only — never starts a translation.
function changeDirection(partial) {
  const wasLoadingTranslate = isLoading() && lastRequest?.action === "translate";
  prefsStore.set(partial);
  if (wasLoadingTranslate) invalidateInFlight("prefs", "Направление изменено — запустите перевод снова");
}
prefsStore.onUpdate(renderDirection);
dirEls.source?.addEventListener("change", () => changeDirection({ source: dirEls.source.value }));
dirEls.target?.addEventListener("change", () => changeDirection({ target: dirEls.target.value }));
dirEls.swap?.addEventListener("click", () => {
  const p = prefsStore.get();
  if (canSwap(p)) changeDirection(swap(p));
});
window.addEventListener("pagehide", () => gate.invalidate("closed"));

// ──────────── Voice (CONVERSATION-R0): microphone → /v1/stt → Translate R1 ────────────
// Start / Stop / Cancel (no hold-to-talk). Stop processes the utterance, Cancel
// discards it. Translation reuses runProcess() unchanged; TTS stays manual.
const voiceEls = {
  start: $("solar-voice-start"),
  stop: $("solar-voice-stop"),
  cancel: $("solar-voice-cancel"),
  timer: $("solar-voice-timer"),
  status: $("solar-voice-status"),
  transcript: $("solar-voice-transcript"),
  device: $("solar-voice-device"),
};
const VOICE_PREFS_KEY = "voicePrefs";
let voiceDeviceId = "";
let voiceFlow = null;
const voiceRecorder = createVoiceRecorder({
  mediaDevices: navigator.mediaDevices,
  MediaRecorderCtor: globalThis.MediaRecorder,
  onEvent: (ev) => voiceFlow && voiceFlow.onRecorderEvent(ev),
});
function fmtVoiceTime(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
function renderVoice(state, info = {}) {
  if (!voiceEls.start) return;
  const busy = [VOICE_STATES.REQUESTING, VOICE_STATES.RECORDING, VOICE_STATES.TRANSCRIBING, VOICE_STATES.TRANSLATING].includes(state);
  voiceEls.start.classList.toggle("hidden", busy);
  voiceEls.stop.classList.toggle("hidden", state !== VOICE_STATES.RECORDING);
  voiceEls.cancel.classList.toggle("hidden", !busy);
  voiceEls.timer.classList.toggle("hidden", state !== VOICE_STATES.RECORDING);
  if (state === VOICE_STATES.RECORDING) {
    voiceEls.timer.textContent = `● ${fmtVoiceTime(info.ms)} / ${fmtVoiceTime(VOICE_LIMITS.maxMs)}`;
    if (info.tick) return;
  }
  let msg = VOICE_MESSAGES[state] || "";
  if (state === VOICE_STATES.ERROR) msg = VOICE_MESSAGES[info.code] || VOICE_MESSAGES.unknown;
  if (state === VOICE_STATES.IDLE) msg = info.code === "cancelled" ? VOICE_MESSAGES.cancelled : "";
  if (state === VOICE_STATES.TRANSCRIBING && (info.notice === "limit_time" || info.notice === "limit_size")) {
    msg = `${VOICE_MESSAGES[info.notice]} · ${VOICE_MESSAGES.transcribing}`;
  }
  voiceEls.status.textContent = msg;
  voiceEls.status.classList.toggle("is-err", state === VOICE_STATES.ERROR);
  if (state === VOICE_STATES.REQUESTING) voiceEls.transcript.classList.add("hidden");
  if (info.transcript) {
    voiceEls.transcript.textContent = `Распознано: ${info.transcript}`;
    voiceEls.transcript.classList.remove("hidden");
  }
}
voiceFlow = createVoiceFlow({
  recorder: voiceRecorder,
  transcribe: (blob, opts) => transcribeAudio(blob, opts),
  translate: (text) => {
    const built = buildTranslateRequest({ text, url: null }, prefsStore.direction());
    if (built.blocked) throw new VoiceError(built.reason === "SAME_LANGUAGE" ? "same_language" : "empty_transcript");
    return runProcess(built.request);
  },
  cancelTranslate: () => invalidateInFlight("voice-cancel"),
  getDirection: () => prefsStore.direction(),
  onState: renderVoice,
});
async function refreshVoiceDevices() {
  if (!voiceEls.device || !navigator.mediaDevices?.enumerateDevices) return;
  let inputs = [];
  try {
    inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default");
  } catch { /* no list available */ }
  voiceEls.device.textContent = "";
  const def = document.createElement("option");
  def.value = "";
  def.textContent = "Микрофон по умолчанию";
  voiceEls.device.append(def);
  inputs.forEach((d, i) => {
    const o = document.createElement("option");
    o.value = d.deviceId;
    o.textContent = d.label || `Микрофон ${i + 1}`;
    voiceEls.device.append(o);
  });
  if (voiceDeviceId && !inputs.some((d) => d.deviceId === voiceDeviceId)) voiceDeviceId = "";
  voiceEls.device.value = voiceDeviceId;
}
async function loadVoicePrefs() {
  try {
    const stored = (await chrome.storage.local.get(VOICE_PREFS_KEY))[VOICE_PREFS_KEY];
    voiceDeviceId = stored && stored.v === 1 && typeof stored.deviceId === "string" ? stored.deviceId : "";
  } catch { voiceDeviceId = ""; }
}
voiceEls.device?.addEventListener("change", () => {
  voiceDeviceId = voiceEls.device.value || "";
  chrome.storage.local.set({ [VOICE_PREFS_KEY]: { v: 1, deviceId: voiceDeviceId } });
});
navigator.mediaDevices?.addEventListener?.("devicechange", () => { refreshVoiceDevices(); });
voiceEls.start?.addEventListener("click", () => {
  if (sameLanguageBlocked(prefsStore.get())) { renderVoice(VOICE_STATES.ERROR, { code: "same_language" }); return; }
  ttsStop();
  voiceFlow.start({ deviceId: voiceDeviceId || undefined }).then((ok) => { if (ok) refreshVoiceDevices(); });
});
voiceEls.stop?.addEventListener("click", () => { voiceFlow.stop(); });
voiceEls.cancel?.addEventListener("click", () => voiceFlow.cancel("cancelled"));
window.addEventListener("pagehide", () => voiceFlow.cancel("panel_closed"));

// ──────────── View transitions ────────────
const SECTIONS = ["empty", "loading", "error", "result", "history"];
function show(section) {
  for (const k of SECTIONS) {
    els[k].classList.toggle("hidden", k !== section);
  }
  // Hide settings panel when switching primary sections
  if (section !== null) els.settings.classList.add("hidden");
  // Toggle header active state
  els.historyBtn.classList.toggle("is-active", section === "history");
}

// ──────────── Health badge ────────────
// VERSION R0: the footer shows the installed extension version and the Core version of THIS check
// only (null = the check failed → no Core number). Updated together with the badge, no polling.
function renderFooter(core) {
  if (!els.footer) return;
  els.footer.textContent = footerText({ ext: extensionVersion(chrome.runtime), core });
  els.footer.title = footerTitle(new Date());
}
async function refreshHealth() {
  try {
    const h = await checkHealth();
    const providers = Object.entries(h.ai_providers).filter(([, v]) => v).map(([k]) => k);
    els.status.textContent = providers.length
      ? `● ${h.env} · ${providers.join(", ")}`
      : `● ${h.env} · no AI key`;
    els.status.className = `solar-status ${providers.length ? "ok" : "warn"}`;
    renderFooter(h && h.version);
  } catch (e) {
    els.status.textContent = "● offline";
    els.status.className = "solar-status err";
    renderFooter(null);
  }
}

// ──────────── Settings ────────────
function syncEnvRadio(url) {
  // Reflect the current URL in the dev/prod radio. A custom URL (neither known
  // endpoint) leaves both unchecked, which is fine — the text field still rules.
  if (url === ENDPOINTS.local) {
    els.envLocal.checked = true;
  } else if (url === ENDPOINTS.production) {
    els.envProd.checked = true;
  }
}

async function loadSettings() {
  const s = await getSettings();
  els.baseUrl.value = s.baseUrl;
  els.apiKey.value = s.apiKey;
  syncEnvRadio(s.baseUrl);
}

// Dev/Prod toggle: clicking a radio fills the URL field with that endpoint.
// The user still presses Save to persist (keeps one explicit commit point).
function onEnvChange(env) {
  els.baseUrl.value = ENDPOINTS[env] || els.baseUrl.value;
}
els.envProd.addEventListener("change", () => onEnvChange("production"));
els.envLocal.addEventListener("change", () => onEnvChange("local"));

els.settingsBtn.addEventListener("click", () => {
  voiceFlow.cancel("settings");
  if (isLoading()) invalidateInFlight("settings");
  els.settings.classList.toggle("hidden");
});

els.saveSettings.addEventListener("click", async () => {
  await setSettings({
    baseUrl: els.baseUrl.value.trim(),
    apiKey: els.apiKey.value.trim(),
  });
  syncEnvRadio(els.baseUrl.value.trim());
  els.settingsMsg.textContent = "Saved.";
  els.settingsMsg.className = "solar-msg ok";
  await refreshHealth();
});

els.testConnection.addEventListener("click", async () => {
  els.settingsMsg.textContent = "Checking…";
  els.settingsMsg.className = "solar-msg";
  try {
    await setSettings({
      baseUrl: els.baseUrl.value.trim(),
      apiKey: els.apiKey.value.trim(),
    });
    const h = await checkHealth();
    els.settingsMsg.textContent = `OK — Solar Core v${h.version} (${h.env})`;
    els.settingsMsg.className = "solar-msg ok";
    await refreshHealth();
  } catch (e) {
    els.settingsMsg.textContent = `Failed: ${e.message}`;
    els.settingsMsg.className = "solar-msg err";
  }
});

// ──────────── Action selector ────────────
function setActiveAction(action, language = null) {
  activeAction = action;
  if (language !== null) activeLanguage = language;
  for (const btn of document.querySelectorAll(".solar-action")) {
    const isActive = btn.dataset.action === action;
    btn.setAttribute("aria-pressed", String(isActive));
  }
}

document.querySelectorAll(".solar-action").forEach((btn) => {
  btn.addEventListener("click", () => {
    const action = btn.dataset.action;
    const language = action === "translate" ? prefsStore.get().target : btn.dataset.language || "auto";
    setActiveAction(action, language);
    // If a request is currently displayed, re-run with the new action
    if (lastRequest) {
      if (action === "translate") {
        // TRANSLATE-R1: the panel translate uses the saved direction
        const built = buildTranslateRequest(lastRequest, prefsStore.direction());
        if (built.blocked) {
          if (built.reason === "SAME_LANGUAGE") setDirHint("Исходный и целевой язык совпадают");
          return;
        }
        runProcess(built.request);
        return;
      }
      runProcess({
        ...lastRequest,
        action,
        language: language === "auto" ? lastRequest.language || "en" : language,
      });
    }
  });
});

// ──────────── Process flow ────────────
async function runProcess(req) {
  ttsStop();
  const token = gate.next();
  lastRequest = req;
  // Reflect BOTH action and language in the action bar so the highlighted
  // button always matches what is actually running (translate-first invariant).
  setActiveAction(req.action, req.language || null);
  els.loadingDetail.textContent = `${req.action} · ${req.text.length} chars`;
  show("loading");

  try {
    const resp = await processText(req);
    const entry = historyEntry(req, resp, extractPreview(resp.result, req.action));
    if (!gate.isCurrent(token)) {
      // Stale answer: exactly one local history entry; no UI, no TTS.
      await queueHistory(entry);
      return;
    }
    lastResponse = resp;
    renderResult(req, resp);
    // ── Save to history (one entry; language = the result's actual target) ──
    await queueHistory(entry);
  } catch (e) {
    if (!gate.isCurrent(token)) return; // stale error: not shown
    renderError(e);
  }
}

function extractPreview(result, action) {
  if (action === "summarize" && result?.summary) return result.summary;
  if (action === "translate" && result?.translation) return result.translation;
  if (action === "extract" && result?.entities) {
    const counts = Object.entries(result.entities)
      .filter(([, v]) => Array.isArray(v) && v.length)
      .map(([k, v]) => `${k}: ${v.length}`)
      .join(", ");
    return counts || "no entities";
  }
  return "";
}

function renderResult(req, resp) {
  ttsStop();
  shownRequest = req;
  els.resultAction.textContent = resp.action;
  els.resultProvider.textContent = resp.provider ? `${resp.provider}/${resp.model}` : "—";
  els.resultDuration.textContent = resp.duration_ms ? `${resp.duration_ms} ms` : "";
  if (dirEls.direction) {
    const d = directionOf(req, resp); // the result's actual direction, not the UI setting
    dirEls.direction.textContent = d;
    dirEls.direction.classList.toggle("hidden", !d);
  }
  if (dirEls.note) {
    const same = req.action === "translate" && looksUntranslated(req.text, resp.result?.translation);
    dirEls.note.textContent = same ? "Похоже, текст уже на выбранном языке" : "";
    dirEls.note.classList.toggle("hidden", !same);
  }

  els.resultBody.innerHTML = "";
  if (req.action === "summarize" && resp.result?.summary) {
    els.resultBody.append(makePara(resp.result.summary));
  } else if (req.action === "translate" && resp.result?.translation) {
    els.resultBody.append(makePara(resp.result.translation));
  } else if (req.action === "extract" && resp.result?.entities) {
    els.resultBody.append(renderEntities(resp.result.entities));
  } else {
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(resp.result, null, 2);
    els.resultBody.append(pre);
  }

  els.sourceText.textContent = (req.text || "").slice(0, 600);
  if (req.url) {
    els.sourceUrl.href = req.url;
    els.sourceUrl.textContent = req.url;
    els.sourceUrl.style.display = "";
  } else {
    els.sourceUrl.style.display = "none";
  }
  if (req.action === "translate" && resp.result?.translation) {
    tts.show(resp.result.translation, resp.result?.target_language || req.language);
  } else if (req.action === "summarize" && resp.result?.summary) {
    tts.show(resp.result.summary, resp.result?.language || req.language);
  } else {
    tts.hide();
  }
  show("result");
}

function makePara(text) {
  const p = document.createElement("p");
  p.textContent = text;
  return p;
}

function renderEntities(entities) {
  const wrap = document.createElement("div");
  for (const [category, items] of Object.entries(entities)) {
    if (!Array.isArray(items) || items.length === 0) continue;
    const h = document.createElement("h5");
    h.textContent = category.replace(/_/g, " ");
    const ul = document.createElement("ul");
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = typeof item === "string" ? item : JSON.stringify(item);
      ul.append(li);
    }
    wrap.append(h, ul);
  }
  if (wrap.children.length === 0) {
    wrap.textContent = "No entities extracted.";
  }
  return wrap;
}

// ──────────── Error rendering ────────────
function renderError(e) {
  ttsStop();
  let title = "Something went wrong";
  let hint = "";
  let msg = "";

  if (e instanceof ApiError) {
    if (e.status === 0) {
      // Network failure → Core unreachable
      title = "Solar Core not available";
      msg = e.message;
      hint = "Make sure Solar Core is running:\n  uvicorn solar_core.main:app --reload";
    } else if (e.status === 401) {
      title = "Authentication failed";
      msg = e.message;
      hint = "Check your API key in Settings (must match SOLAR_API_KEYS in Core).";
    } else if (e.status === 502) {
      title = "AI provider error";
      msg = e.message;
      hint = "Check ANTHROPIC_API_KEY (or other provider) in Core's .env.";
    } else if (e.status >= 500) {
      title = "Solar Core error";
      msg = e.message;
      hint = "Check the Core terminal for details.";
    } else {
      title = "Request rejected";
      msg = `${e.message} (HTTP ${e.status})`;
    }
  } else {
    msg = String(e?.message || e);
  }

  els.errorTitle.textContent = title;
  els.errorMsg.textContent = msg;
  els.errorHint.textContent = hint;
  els.errorHint.classList.toggle("hidden", !hint);
  show("error");
}

els.errorRetry.addEventListener("click", () => {
  if (lastRequest) runProcess(lastRequest);
});
els.errorOpenSettings.addEventListener("click", () => {
  show("empty");
  els.settings.classList.remove("hidden");
});

// ──────────── Quick actions / connector actions in result ────────────
document.addEventListener("click", async (e) => {
  const quick = e.target.closest("[data-quick-action]");
  if (quick) {
    const action = quick.dataset.quickAction;
    if (action === "copy" && lastResponse) {
      const txt =
        lastResponse.result?.summary ||
        lastResponse.result?.translation ||
        JSON.stringify(lastResponse.result, null, 2);
      await navigator.clipboard.writeText(txt);
      flashButton(quick, "Copied!");
    }
    return;
  }

  const connector = e.target.closest("[data-connector-action]");
  if (connector) {
    const [name, action] = connector.dataset.connectorAction.split(".");
    const docId = lastResponse?.document_id;
    if (!docId) return;
    flashButton(connector, "Sending…");
    try {
      const result = await executeConnectorAction({
        connector: name,
        action,
        documentId: docId,
        payload: buildConnectorPayload(name, action),
      });
      flashButton(
        connector,
        result.success ? "Sent ✓" : "Failed",
        result.success ? "ok" : "err"
      );
    } catch (err) {
      flashButton(connector, "Failed", "err");
      console.error("[Solar sidepanel]", err);
    }
  }
});

function buildConnectorPayload(connector, action) {
  // Helper: extract human-readable text from current result
  const resultText = () =>
    lastResponse?.result?.summary ||
    lastResponse?.result?.translation ||
    (lastResponse?.result ? JSON.stringify(lastResponse.result, null, 2) : "");

  if (connector === "solar_erp" && action === "create_note") {
    return {
      entity: "Solar",
      title: lastRequest?.url || "Web note",
      body: resultText(),
      tags: ["solar-side", lastRequest?.action].filter(Boolean),
    };
  }

  if (connector === "telegram" && action === "send_message") {
    // chat_id omitted on purpose — backend uses TELEGRAM_DEFAULT_CHAT_ID
    return {
      text: resultText(),
    };
  }

  return {};
}

function flashButton(btn, text, state = "ok") {
  const original = btn.textContent;
  btn.textContent = text;
  btn.classList.add(state === "ok" ? "is-ok" : "is-err");
  setTimeout(() => {
    btn.textContent = original;
    btn.classList.remove("is-ok", "is-err");
  }, 1600);
}

// ──────────── History ────────────
els.historyBtn.addEventListener("click", async () => {
  voiceFlow.cancel("history");
  ttsStop();
  invalidateInFlight("history");
  if (!els.history.classList.contains("hidden")) {
    show(lastResponse ? "result" : "empty");
    return;
  }
  await renderHistory();
  show("history");
});

els.historyClear.addEventListener("click", async () => {
  await clearHistory();
  await renderHistory();
});

els.historyList.addEventListener("click", async (e) => {
  const remove = e.target.closest("[data-history-remove]");
  if (remove) {
    e.stopPropagation();
    await removeFromHistory(remove.dataset.historyRemove);
    await renderHistory();
    return;
  }
  const item = e.target.closest(".solar-history-item");
  if (item && item.dataset.docId) {
    await replayFromHistory(item.dataset.docId);
  }
});

async function renderHistory() {
  const list = await getHistory();
  els.historyList.innerHTML = "";
  els.historyEmpty.classList.toggle("hidden", list.length > 0);
  for (const entry of list) {
    const li = document.createElement("li");
    li.className = "solar-history-item";
    li.dataset.docId = entry.document_id;
    li.innerHTML = `
      <div class="solar-history-item-header">
        <span class="solar-history-item-action">${escapeHtml(entry.action || "")}</span>
        <span class="solar-history-item-lang">${escapeHtml(entry.language || "")}</span>
        <span class="solar-history-item-time">${formatTime(entry.savedAt)}</span>
        <button class="solar-link" data-history-remove="${escapeHtml(entry.document_id)}" title="Remove">✕</button>
      </div>
      <div class="solar-history-item-text">${escapeHtml(entry.preview || "(no preview)")}</div>
    `;
    els.historyList.append(li);
  }
}

async function replayFromHistory(documentId) {
  ttsStop();
  const token = gate.next();
  // Re-fetch the document from Core to show full result
  try {
    const { getDocument } = await import("../lib/api.js");
    const doc = await getDocument(documentId);
    if (!gate.isCurrent(token)) return; // stale replay: ignored
    const lastAction = doc.actions?.[0];
    lastRequest = {
      text: doc.selected_text || "",
      url: doc.source_url || null,
      action: lastAction?.type || "summarize",
      language: doc.language || "en",
    };
    lastResponse = {
      document_id: doc.id,
      action: lastAction?.type || "summarize",
      result: lastAction?.result || doc.ai_result || {},
      provider: lastAction?.provider,
      model: lastAction?.model,
      duration_ms: lastAction?.duration_ms,
      saved: true,
    };
    renderResult(lastRequest, lastResponse);
  } catch (e) {
    if (!gate.isCurrent(token)) return;
    renderError(e);
  }
}

function formatTime(ts) {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// React to history changes (e.g. another tab cleared it)
onHistoryChange(async () => {
  if (!els.history.classList.contains("hidden")) {
    await renderHistory();
  }
});

// ──────────── Pick up pending request from session storage ────────────
async function checkPending() {
  const { solar_pending } = await chrome.storage.session.get("solar_pending");
  if (solar_pending && Date.now() - solar_pending.requestedAt < 30_000) {
    await chrome.storage.session.remove("solar_pending");
    runProcess({
      text: solar_pending.text,
      url: solar_pending.url,
      action: solar_pending.action,
      language: solar_pending.language,
    });
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === MSG.OPEN_SIDEPANEL && msg.payload) {
    // Defensive: only run if we haven't already handled this exact request
    // via checkPending (avoids double-run and stale-action flashes).
    if (!lastRequest || lastRequest.text !== msg.payload.text) {
      runProcess(msg.payload);
    }
  }
});

// ──────────── Boot ────────────
(async function init() {
  await loadSettings();
  await refreshHealth();
  fillLangSelects();
  await prefsStore.load(); // a slow read never overrides a choice made meanwhile
  renderDirection();
  await loadVoicePrefs();
  await refreshVoiceDevices();
  // Translate-first invariant: the action bar shows Translate active on open,
  // before any pending request is processed.
  setActiveAction("translate", prefsStore.get().target);
  await checkPending();
})();

// ──────────── Conversation Live L1 (CL-07 D1–D7, L1 scope) ────────────
// One vertical feed (A = me, B = partner), one microphone at a time, per-side
// microphone (D5), automatic translation after STT (D1, switchable), partner source
// «Авто» with «≈» estimate (D6), 5000-char threshold → full screen (D4), STT gate.
const convEls = {
  root: $("solar-conv"), btn: $("solar-conv-btn"), auto: $("solar-conv-auto"), copyAll: $("solar-conv-copyall"),
  full: $("solar-conv-full"), gate: $("solar-conv-gate"), feed: $("solar-conv-feed"), empty: $("solar-conv-empty"),
  limit: $("solar-conv-limit"), recA: $("solar-conv-rec-a"), recB: $("solar-conv-rec-b"), stop: $("solar-conv-stop"),
  cancel: $("solar-conv-cancel"), timer: $("solar-conv-timer"), meter: $("solar-conv-meter"), chars: $("solar-conv-chars"),
  status: $("solar-conv-status"),
};
const CONV_WHO = { a: "🙂 Я", b: "🗣 Собеседник" };
const CONV_TTS_LANG = { ru: "ru-RU", de: "de-DE", en: "en-US", pl: "pl-PL", lt: "lt-LT" };
const CONV_MICS_KEY = "convMics";
// L1.5 S3 — one conversation per panel document: a NEW id every time this document loads
// (never taken from a URL or from storage), so a reopened panel never writes into an old transcript.
// R5-B: nothing about the copy may break the panel — no id / no writer → the panel still works,
// «⛶ Экран» says it is unavailable, «⧉ Диалог» keeps working.
let convId = null;
try { convId = newConvId(() => crypto.randomUUID()); } catch (e) { console.warn("[Solar] conversation id unavailable", e); }
let convStoreWarn = "";        // quota / storage problems of the transcript copy (recording continues)
const CONV_STORE_MSG = {
  init: "⚠ Копия для «⛶ Экран» недоступна (память сессии Chrome). Запись и перевод работают — используйте «⧉ Диалог».",
  quota: "⚠ Копия для «⛶ Экран» не обновляется: память сессии Chrome заполнена. Запись и перевод продолжаются.",
  other: "⚠ Копия для «⛶ Экран» не обновилась (ошибка хранилища) — повторяю.",
  hung: "⚠ Хранилище Chrome не отвечает — «⛶ Экран» может отставать.",
};
let convWriter = null;         // created as soon as the window id is known (below)
const convSide = {};
for (const side of ["a", "b"]) {
  const row = convEls.root.querySelector(`.solar-conv-side[data-side="${side}"]`);
  convSide[side] = { src: row.querySelector('[data-k="src"]'), tgt: row.querySelector('[data-k="tgt"]'), mic: row.querySelector('[data-k="mic"]') };
}
let convMode = false;
let convMics = { a: "", b: "" };
let convGateOk = false;
let conv = null;
let convLast = null;
const convNodes = new Map();   // entry id → DOM refs
// ── level meter: tap the stream the recorder opens (no second getUserMedia) ──
let meter = null;
function meterStop() {
  if (!meter) return;
  cancelAnimationFrame(meter.raf);
  try { meter.src.disconnect(); } catch { /* ignore */ }
  try { meter.ctx.close(); } catch { /* ignore */ }
  meter = null;
  convEls.meter.classList.add("hidden");
}
function meterStart(stream) {
  meterStop();
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC || !stream) return;
  try {
    const ctx = new AC();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser(); an.fftSize = 512;
    src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    meter = { ctx, src, raf: 0 };
    const bar = convEls.meter.firstElementChild;
    convEls.meter.classList.remove("hidden");
    const tick = () => {
      if (!meter) return;
      an.getByteTimeDomainData(buf);
      let sum = 0; for (const v of buf) { const d = (v - 128) / 128; sum += d * d; }
      bar.style.width = `${Math.min(100, Math.round(Math.sqrt(sum / buf.length) * 400))}%`;
      meter.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch { meterStop(); }
}
const convMediaDevices = navigator.mediaDevices ? {
  getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c).then((s) => { meterStart(s); return s; }),
} : undefined;
const convRecorder = createVoiceRecorder({
  mediaDevices: convMediaDevices,
  MediaRecorderCtor: globalThis.MediaRecorder,
  onEvent: (ev) => conv && conv.onRecorderEvent(ev),
});
function convSpeechStop() { try { globalThis.speechSynthesis?.cancel(); } catch { /* ignore */ } ttsStop(); }
function convSpeak(text, lang) {
  const synth = globalThis.speechSynthesis;
  if (!synth || !text) return;
  convSpeechStop();
  const voice = (synth.getVoices() || []).find((v) => v.lang && v.lang.toLowerCase().startsWith(lang));
  if (!voice) { convEls.status.textContent = `Нет голоса для ${CONV_TTS_LANG[lang] || lang} в системе — текст можно скопировать`; return; }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = CONV_TTS_LANG[lang] || lang; u.voice = voice;
  synth.speak(u);
}
function convFillLang(sel, value, withAuto) {
  sel.textContent = "";
  if (withAuto) { const o = document.createElement("option"); o.value = CONV_SRC_AUTO; o.textContent = "Авто"; sel.append(o); }
  for (const l of CONV_LANGS) { const o = document.createElement("option"); o.value = l.code; o.textContent = l.label; sel.append(o); }
  sel.value = value;
}
async function convFillMics() {
  let inputs = [];
  try { inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default"); } catch { /* none */ }
  for (const side of ["a", "b"]) {
    const sel = convSide[side].mic;
    sel.textContent = "";
    const def = document.createElement("option"); def.value = ""; def.textContent = "🎙 по умолчанию"; sel.append(def);
    inputs.forEach((d, i) => { const o = document.createElement("option"); o.value = d.deviceId; o.textContent = `🎙 ${d.label || "Микрофон " + (i + 1)}`; sel.append(o); });
    if (convMics[side] && !inputs.some((d) => d.deviceId === convMics[side])) convMics[side] = "";
    sel.value = convMics[side];
  }
}
async function convCheckGate() {
  convEls.gate.className = "solar-conv-gate";
  convEls.gate.textContent = "Проверяю распознавание речи…";
  let r = { ok: false, code: "unknown" };
  let base = "";
  try {
    const { baseUrl, apiKey } = await getSettings();
    base = baseUrl;
    r = await probeStt({ baseUrl, apiKey });
  } catch { /* keep unknown */ }
  convGateOk = r.ok;
  if (r.ok) { convEls.gate.textContent = `● STT API доступен · ${base}`; convEls.gate.classList.add("is-ok"); }
  else { convEls.gate.textContent = `⚠ ${CONV_MESSAGES[r.code] || CONV_MESSAGES.unknown} (${base || "Core URL не задан"})`; convEls.gate.classList.add("is-err"); }
  if (convLast) convRender(convLast);
  return r.ok;
}
function convFmtTime(ts) { const d = new Date(ts); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }
function convEntryNode(e) {
  const li = document.createElement("li");
  li.className = "solar-conv-entry"; li.dataset.side = e.side;
  li.innerHTML = `
    <div class="solar-conv-entry-head"><span data-k="who"></span><span data-k="time"></span><span data-k="lang"></span><span data-k="meta"></span></div>
    <div data-k="orig" class="solar-conv-entry-orig"></div>
    <textarea data-k="edit" class="hidden" rows="3"></textarea>
    <div data-k="tr" class="solar-conv-entry-tr"></div>
    <p data-k="msg" class="solar-conv-entry-msg"></p>
    <div class="solar-conv-entry-actions">
      <button type="button" data-k="speak" class="solar-btn">▶</button>
      <button type="button" data-k="copy" class="solar-btn">⧉</button>
      <button type="button" data-k="editbtn" class="solar-btn">✎</button>
      <button type="button" data-k="translate" class="solar-btn hidden">Перевести →</button>
    </div>`;
  const q = (k) => li.querySelector(`[data-k="${k}"]`);
  const n = { li };
  for (const k of ["who", "time", "lang", "meta", "orig", "edit", "tr", "msg", "speak", "copy", "editbtn", "translate"]) n[k] = q(k);
  n.editing = false;
  n.editbtn.addEventListener("click", () => {
    n.editing = !n.editing;
    const v = conv.view().entries.find((x) => x.id === e.id);
    if (n.editing && v) n.edit.value = v.original;
    convRender(conv.view());
    if (n.editing) n.edit.focus();
  });
  n.edit.addEventListener("input", () => conv.editEntry(e.id, n.edit.value));
  n.translate.addEventListener("click", () => conv.translateEntry(e.id));
  n.copy.addEventListener("click", () => { const v = conv.view().entries.find((x) => x.id === e.id); if (v && v.translation) navigator.clipboard.writeText(v.translation).catch(() => {}); });
  n.speak.addEventListener("click", () => { const v = conv.view().entries.find((x) => x.id === e.id); if (v) convSpeak(v.translation, v.tgt); });
  convNodes.set(e.id, n);
  return n;
}
function convRender(v) {
  convLast = v;
  if (!convEls.root) return;
  const nearBottom = convEls.feed.scrollHeight - convEls.feed.scrollTop - convEls.feed.clientHeight < 60;
  const ids = new Set(v.entries.map((e) => e.id));
  for (const [id, n] of convNodes) if (!ids.has(id)) { n.li.remove(); convNodes.delete(id); }
  let appended = false;
  for (const e of v.entries) {
    let n = convNodes.get(e.id);
    if (!n) { n = convEntryNode(e); convEls.feed.append(n.li); appended = true; }
    n.who.textContent = CONV_WHO[e.side];
    n.time.textContent = convFmtTime(e.ts);
    const srcLabel = e.src === CONV_SRC_AUTO ? (e.langEst ? `≈ ${e.langEst}` : "авто") : e.src;
    n.lang.textContent = `${srcLabel} → ${e.tgt}`;
    n.meta.textContent = e.provider ? `${e.provider}${e.model ? " · " + e.model : ""}` : "";
    if (e.status === "transcribing") { n.orig.textContent = "Распознаю речь…"; n.orig.style.opacity = "0.6"; }
    else { n.orig.textContent = e.original; n.orig.style.opacity = ""; }
    n.orig.classList.toggle("hidden", n.editing);
    n.edit.classList.toggle("hidden", !n.editing);
    if (n.editing && document.activeElement !== n.edit && n.edit.value !== e.original) n.edit.value = e.original;
    n.tr.textContent = e.translating ? "Перевожу…" : (e.translation ? `→ ${e.translation}` : "");
    n.li.classList.toggle("is-stale", e.stale);
    n.msg.textContent = e.msg;
    n.msg.classList.toggle("is-err", e.err);
    const showTranslate = e.status === "ready" && (!v.auto || n.editing || e.stale || e.err || (!e.translation && !e.translating));
    n.translate.classList.toggle("hidden", !showTranslate);
    n.translate.disabled = !e.canTranslate;
    n.speak.disabled = !e.translation; n.copy.disabled = !e.translation;
    n.editbtn.disabled = e.status !== "ready";
  }
  convEls.empty.classList.toggle("hidden", v.entries.length > 0);
  if (appended || nearBottom) convEls.feed.scrollTop = convEls.feed.scrollHeight;
  // recording bar
  const act = v.active; const sv = act ? v.sides[act] : null;
  for (const [side, btn] of [["a", convEls.recA], ["b", convEls.recB]]) {
    btn.setAttribute("aria-pressed", String(act === side));
    btn.disabled = !convGateOk;
  }
  const recording = !!sv && sv.phase === "recording";
  convEls.stop.classList.toggle("hidden", !recording);
  convEls.cancel.classList.toggle("hidden", !act);
  convEls.timer.classList.toggle("hidden", !recording);
  if (recording) convEls.timer.textContent = `● REC ${CONV_WHO[act]} ${fmtVoiceTime(sv.ms)} / ${fmtVoiceTime(VOICE_LIMITS.maxMs)}`;
  if (!recording && sv?.phase !== "requesting") meterStop();
  const sideMsg = (sv && sv.msg) || v.sides.a.msg || v.sides.b.msg || "";
  convEls.status.textContent = sideMsg || convStoreWarn;
  convEls.status.classList.toggle("is-err", !!((sv && sv.err) || v.sides.a.err || v.sides.b.err || (!sideMsg && convStoreWarn)));
  convEls.chars.textContent = `${v.chars.toLocaleString("ru-RU")} символов в стенограмме`;   // QA-08: 5 000 is a hint, not a limit
  convEls.chars.classList.toggle("is-over", v.feedHint);
  convEls.limit.classList.toggle("hidden", !v.feedHint);
  convEls.limit.textContent = v.feedFull
    ? `Стенограмма больше ${CONV_FEED_LIMIT.toLocaleString("ru-RU")} символов — удобнее «⛶ Экран». Это подсказка, не лимит: запись и перевод продолжаются.`
    : "Беседа становится длинной — для чтения удобнее «⛶ Экран».";
  convPersistSoon(v);
}
// L1.5 S3: session-only copy of THIS conversation for the full-screen tab (chrome.storage.session =
// memory). Plain serialisable fields only. A new ready reply or a new / changed translation is written
// at once (urgent); typing in «✎» is coalesced by the writer (250 ms, at least once a second).
let convPersistSig = "";
let convPersistFull = "";
function convPersistSoon(v, { urgent = false } = {}) {
  const entries = v.entries.filter((e) => e.status === "ready").map((e) => ({
    side: String(e.side), ts: Number(e.ts) || 0, src: String(e.src || ""), tgt: String(e.tgt || ""), langEst: String(e.langEst || ""),
    original: String(e.original || ""), translation: String(e.translation || ""), stale: !!e.stale,
  }));
  const full = JSON.stringify(entries);
  if (!urgent && full === convPersistFull) return;     // recorder ticks re-render often: nothing new to write
  const sig = `${entries.length}\u0001${entries.map((e) => e.translation).join("\u0001")}`;
  const isUrgent = urgent || sig !== convPersistSig;
  if (!convWriter) return;                              // the writer starts with the window id; it then writes convLast
  convPersistSig = sig; convPersistFull = full;
  convWriter.schedule({ entries }, { urgent: isUrgent });
}
function convStoreStatus(st) {
  const next = st.kind === "ok" ? "" : st.kind === "hung" ? CONV_STORE_MSG.hung : st.kind === "error" ? (CONV_STORE_MSG[st.cls] || CONV_STORE_MSG.other) : convStoreWarn;
  if (next === convStoreWarn) return;
  convStoreWarn = next;
  if (convLast) convRender(convLast);
}
const convWriterReady = (async () => {   // the owner's window id (navigation only — the key is the conversation id)
  let windowId = null;
  try { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); if (t && Number.isInteger(t.windowId)) windowId = t.windowId; } catch { /* unknown → null */ }
  try {
    if (!convId) throw new Error("no conversation id");
    convWriter = createWriter({ id: convId, windowId, storage: chrome.storage.session, onStatus: convStoreStatus });
    convWriter.start();
  } catch (e) {
    convWriter = null;
    console.warn("[Solar] transcript copy unavailable", e);
    convStoreStatus({ kind: "error", cls: "init" });
    return false;
  }
  if (convLast) convPersistSoon(convLast, { urgent: true });
  return true;
})();
// L1.5 S3: liveness answer for Full Views — only for THIS conversation id (id + nonce checked there).
// BroadcastChannel, not runtime.sendMessage: the service worker answers every runtime message first (E3).
const convBc = typeof BroadcastChannel === "function" ? new BroadcastChannel("solarConv") : null;
if (convBc) convBc.onmessage = (ev) => { const pong = answerPing(convId, ev.data); if (pong) convBc.postMessage(pong); };
conv = createConversation({
  recorder: convRecorder,
  transcribe: (blob, opts) => transcribeAudio(blob, opts),
  translate: ({ text, targetLanguage, signal }) => translateAir({ text, targetLanguage, signal }),
  onChange: convRender,
  getDeviceId: (side) => convMics[side] || undefined,
  beforeRecord: convSpeechStop,
  defaults: CONV_LANG_DEFAULTS,        // SS-LANG-DEFAULT-001 D2: first run «Я» RU → EN, «Собеседник» EN → RU
});
// SS-LANG-DEFAULT-001: the last chosen directions (chrome.storage.local) become the defaults of THIS new
// conversation — applied once, only to a side the user has not touched yet; never to another window's open conversation.
const convLangs = bindConversationLangs({
  conv,
  prefs: createConvLangPrefs({ storage: chrome.storage.local, onChanged: (cb) => chrome.storage.onChanged.addListener(cb) }),
  sync: (side, d) => { convSide[side].src.value = d.src; convSide[side].tgt.value = d.tgt; },
});
for (const side of ["a", "b"]) {
  const v0 = conv.view().sides[side];
  convFillLang(convSide[side].src, v0.src, side === "b");
  convFillLang(convSide[side].tgt, v0.tgt, false);
  convSide[side].src.addEventListener("change", () => convLangs.change(side, { src: convSide[side].src.value }));
  convSide[side].tgt.addEventListener("change", () => convLangs.change(side, { tgt: convSide[side].tgt.value }));
  convSide[side].mic.addEventListener("change", () => {
    convMics[side] = convSide[side].mic.value || "";
    chrome.storage.local.set({ [CONV_MICS_KEY]: { v: 1, a: convMics.a, b: convMics.b } });
  });
}
async function convRecord(side) {
  if (!convGateOk && !(await convCheckGate())) return;
  const ok = await conv.startRecording(side);
  if (ok) convFillMics();
}
convEls.recA.addEventListener("click", () => convRecord("a"));
convEls.recB.addEventListener("click", () => convRecord("b"));
convEls.stop.addEventListener("click", () => { const s = conv.activeSide(); if (s) conv.stop(s); });
convEls.cancel.addEventListener("click", () => { const s = conv.activeSide(); if (s) conv.cancel(s); });
convEls.auto.addEventListener("change", () => conv.setAuto(convEls.auto.checked));
// QA-05: visible result of «⧉ Диалог» (copied / nothing to copy / clipboard refused)
let convCopyTimer = 0;
function convCopyFeedback(text) {
  clearTimeout(convCopyTimer);
  convEls.copyAll.textContent = text;
  convCopyTimer = setTimeout(() => { convEls.copyAll.textContent = "⧉ Диалог"; }, 1800);
}
convEls.copyAll.addEventListener("click", async () => {
  const t = transcriptText(conv.view().entries);
  if (!t) { convCopyFeedback("Нет реплик"); return; }
  try { await navigator.clipboard.writeText(t); convCopyFeedback("✓ Скопировано"); }
  catch { convCopyFeedback("⚠ Не скопировано"); }
});
// P1b QA-04-R / L1.5 S3: «⛶ Экран» activates THIS conversation's transcript tab or creates it; double clicks share one operation.
const convFullView = createFullView(chrome);
let convFullTimer = 0;
convEls.full.addEventListener("click", async () => {
  convEls.full.disabled = true;
  // R5-B: a click right after the panel opened waits (max 1.5 s) until the writer has started,
  // so the Full View finds this conversation; no writer at all → no tab, a visible message instead.
  const ready = await Promise.race([convWriterReady, new Promise((res) => setTimeout(() => res(null), 1500))]);
  if (ready !== true || !convWriter) {
    convEls.full.disabled = false;
    clearTimeout(convFullTimer);
    convEls.full.textContent = ready === null ? "⏳ Ещё готовлю…" : "⚠ Экран недоступен";
    convFullTimer = setTimeout(() => { convEls.full.textContent = "⛶ Экран"; }, 1800);
    return;
  }
  convPersistSoon(conv.view(), { urgent: true });
  const r = await convFullView.open(convId);   // L1.5: only THIS conversation's Full View
  convEls.full.disabled = false;
  if (r.result === "error") {
    clearTimeout(convFullTimer);
    convEls.full.textContent = "⚠ Не открылось";
    convFullTimer = setTimeout(() => { convEls.full.textContent = "⛶ Экран"; }, 1800);
  }
});
async function convLoadMics() {
  try {
    const st = (await chrome.storage.local.get(CONV_MICS_KEY))[CONV_MICS_KEY];
    if (st && st.v === 1) convMics = { a: typeof st.a === "string" ? st.a : "", b: typeof st.b === "string" ? st.b : "" };
  } catch { /* defaults */ }
  await convFillMics();
}
function setConvMode(on) {
  if (on === convMode) return;
  convMode = on;
  if (on) {
    voiceFlow.cancel("conversation");   // Quick Translate voice never runs in parallel
    convSpeechStop();
    els.settings.classList.add("hidden");
    convLoadMics();
    convCheckGate();
  } else {
    conv.leave();                       // keep usable audio: Stop + STT continues
  }
  document.body.classList.toggle("conv-mode", on);
  convEls.root.classList.toggle("hidden", !on);
  convEls.btn.classList.toggle("is-active", on);
  convEls.btn.setAttribute("aria-pressed", String(on));
}
convEls.btn?.addEventListener("click", () => setConvMode(!convMode));
els.historyBtn.addEventListener("click", () => setConvMode(false));
els.settingsBtn.addEventListener("click", () => { if (convMode) { conv.leave(); convGateOk = false; } });
els.saveSettings.addEventListener("click", () => { if (convMode) setTimeout(convCheckGate, 300); });
chrome.runtime.onMessage.addListener((msg) => { if (msg && msg.type === MSG.OPEN_SIDEPANEL && msg.payload) setConvMode(false); });
window.addEventListener("pagehide", () => {
  // L1.5 S3: final "ended" write first (E-END; not awaited — not guaranteed to land, see conv-store.js),
  // then the conversation itself. Writes after end() are impossible (terminal).
  if (convWriter) convWriter.end("pagehide");
  conv.destroy(); meterStop();
  if (convBc) { try { convBc.close(); } catch { /* ignore */ } }
});
convRender(conv.view());
// END — ask 2 r6 / answer 2 r6
