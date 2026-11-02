// src/lib/tts-controls.js — Solar Side · TTS controls + settings (TTS-APPLY-001)
//
// Binds tts.js to the side panel: Play / Pause-Resume / Stop / Replay buttons,
// an aria-live status line and the "Озвучка" settings block (voice per
// language + rate, persisted in chrome.storage.local under "ttsPrefs").
// Speech never starts here except from a button click (no autoplay).
//
// v2: settings loading is generation-guarded — a slower, older fill (e.g. the
// boot fill before voices were known) can no longer overwrite a newer one
// (after voiceschanged). Option building is a pure, tested function.

import {
  createTts, loadPrefs, savePrefs, voicesFor, isNonstandard, clampRate,
  SUPPORTED, ERR, RATE_DEFAULT,
} from "./tts.js";

// Pure view model — unit-tested with node --test (no DOM needed).
export function uiModel(s) {
  const m = {
    play: { disabled: true },
    pause: { disabled: true, pressed: false, label: "Пауза" },
    stop: { disabled: true },
    replay: { disabled: true },
    status: "",
  };
  if (!s || !s.hasText) { m.status = ""; return m; }
  switch (s.state) {
    case "idle":
      m.play.disabled = false;
      m.replay.disabled = false;
      m.status = "Озвучка: готово";
      break;
    case "speaking":
      m.pause.disabled = false;
      m.stop.disabled = false;
      m.replay.disabled = false;
      m.status = `Озвучка: идёт (${Math.min(s.index + 1, s.total)}/${s.total})`;
      break;
    case "paused":
      m.pause.disabled = false;
      m.pause.pressed = true;
      m.pause.label = "Продолжить";
      m.stop.disabled = false;
      m.replay.disabled = false;
      m.status = "Озвучка: пауза";
      break;
    case "error":
      if (s.error === ERR.UNSUPPORTED_LANG) {
        m.status = "Озвучка недоступна для этого языка (RU / DE / EN)";
      } else if (s.error === ERR.NO_LOCAL_VOICE) {
        m.play.disabled = false;
        m.status = "Нет локального голоса для этого языка";
      } else if (s.error === ERR.NO_ENGINE) {
        m.status = "Озвучка не поддерживается в этом браузере";
      } else {
        m.play.disabled = false;
        m.status = "Ошибка воспроизведения";
      }
      break;
    default:
      break;
  }
  return m;
}

const LANG_LABEL = { ru: "Русский", de: "Deutsch", en: "English" };

// Pure: options for one language select — local voices only, standard first,
// non-standard last and marked «Нестандартный».
export function voiceOptions(voices, key) {
  const list = voicesFor(voices, key);
  const standard = list.filter((v) => !isNonstandard(v));
  const nonstd = list.filter((v) => isNonstandard(v));
  return [
    { value: "", label: "Авто (рекомендуемый)" },
    ...standard.map((v) => ({ value: v.name, label: `${v.name} · ${v.lang}` })),
    ...nonstd.map((v) => ({ value: v.name, label: `${v.name} · ${v.lang} — Нестандартный` })),
  ];
}

export function initTtsControls({ root, settingsRoot, engine, makeUtterance, storage, doc = globalThis.document }) {
  const tts = createTts({ engine, makeUtterance });
  const btn = (name) => (root ? root.querySelector(`[data-tts="${name}"]`) : null);
  const statusEl = root ? root.querySelector("[data-tts-status]") : null;
  let visible = false;

  function render(s) {
    if (!root) return;
    const m = uiModel(s);
    for (const name of ["play", "stop", "replay"]) {
      const b = btn(name);
      if (b) b.disabled = m[name].disabled;
    }
    const p = btn("pause");
    if (p) {
      p.disabled = m.pause.disabled;
      p.setAttribute("aria-pressed", String(m.pause.pressed));
      p.setAttribute("aria-label", m.pause.label);
      p.textContent = m.pause.pressed ? "⏯" : "⏸";
    }
    if (statusEl) statusEl.textContent = m.status;
  }
  tts.onChange(render);

  if (root) {
    root.addEventListener("click", (e) => {
      const b = e.target.closest("[data-tts]");
      if (!b || b.disabled) return;
      const action = b.dataset.tts;
      if (action === "play") tts.play();
      else if (action === "pause") tts.togglePause();
      else if (action === "stop") tts.stop();
      else if (action === "replay") tts.replay();
    });
  }

  // ── Settings: voice per language (local only) + rate ──
  let fillGen = 0;
  async function fillSettings() {
    if (!settingsRoot || !engine) return;
    const gen = ++fillGen;
    const voices = tts.voices();
    const prefs = await loadPrefs(storage, voices.length ? voices : null);
    if (gen !== fillGen) return; // a newer fill started meanwhile — drop this stale result
    tts.setPrefs(prefs);
    for (const key of Object.keys(SUPPORTED)) {
      const sel = settingsRoot.querySelector(`select[data-tts-lang="${key}"]`);
      if (!sel) continue;
      sel.textContent = "";
      for (const opt of voiceOptions(voices, key)) {
        const o = doc.createElement("option");
        o.value = opt.value;
        o.textContent = opt.label;
        sel.append(o);
      }
      sel.value = prefs.voices[key] || "";
      sel.setAttribute("aria-label", `Голос: ${LANG_LABEL[key]}`);
    }
    const rate = settingsRoot.querySelector("[data-tts-rate]");
    const out = settingsRoot.querySelector("[data-tts-rate-out]");
    if (rate) rate.value = String(prefs.rate);
    if (out) out.textContent = prefs.rate.toFixed(1);
  }

  async function persist() {
    if (!settingsRoot) return;
    const next = { voices: {}, rate: RATE_DEFAULT };
    for (const key of Object.keys(SUPPORTED)) {
      const sel = settingsRoot.querySelector(`select[data-tts-lang="${key}"]`);
      next.voices[key] = sel && sel.value ? sel.value : null;
    }
    const rate = settingsRoot.querySelector("[data-tts-rate]");
    next.rate = clampRate(rate ? rate.value : RATE_DEFAULT);
    const out = settingsRoot.querySelector("[data-tts-rate-out]");
    if (out) out.textContent = next.rate.toFixed(1);
    tts.setPrefs(await savePrefs(storage, next));
  }

  if (settingsRoot) {
    settingsRoot.addEventListener("change", persist);
    settingsRoot.addEventListener("input", (e) => {
      if (e.target.matches("[data-tts-rate]")) {
        const out = settingsRoot.querySelector("[data-tts-rate-out]");
        if (out) out.textContent = clampRate(e.target.value).toFixed(1);
      }
    });
  }
  if (engine && typeof engine.addEventListener === "function") {
    engine.addEventListener("voiceschanged", () => { fillSettings(); });
  }
  const ready = fillSettings();
  render(tts.getState());

  return {
    // Show controls for a text result. Never starts speech (no autoplay).
    show(text, lang) {
      tts.load(text, lang);
      visible = true;
      if (root) root.classList.remove("hidden");
      render(tts.getState());
    },
    hide() {
      tts.clear();
      visible = false;
      if (root) root.classList.add("hidden");
    },
    stop() { tts.stop(); },
    isVisible() { return visible; },
    settingsReady() { return ready; },
    refreshSettings() { return fillSettings(); },
    _tts: tts,
  };
}
