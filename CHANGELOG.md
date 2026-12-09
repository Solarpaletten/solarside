# Changelog — Solar Side

Versions follow SemVer (MAJOR.MINOR.PATCH). The browser extension and Solar Core are
versioned independently: the extension version lives in `app/solar-side/manifest.json`
(`version` + `version_name`), Solar Core reports its own version on `/v1/health`.

## [0.3.1] — Language Preferences · Lite

- **Release date:** 2026-12-08 (day of Chrome QA PASS · local SEAL; GitHub publication is a separate step)
- **Extension:** 0.3.0 → 0.3.1 · **Solar Core:** 0.1.0 (unchanged)
- **Accepted:** Mac APPLY 1.sh R1 (2160b2a3…) 22/22 · JS 212/212 · Chrome QA PASS

### Added
- Conversation language defaults for the first run: «Я» RU → EN, «Собеседник» EN → RU.
- The last chosen directions become the defaults of NEW conversations: `chrome.storage.local`,
  one key per side (`convLangPrefs.a` / `convLangPrefs.b`, schema v1), written by one queue per panel.
- Per-side validation: a broken stored side falls back to its default and the other side is kept;
  a same-language pair is never stored.
- `tests/js/conv-lang-prefs.test.mjs`: 24 tests (defaults, validation, delayed read, overlapping,
  failed and out-of-order writes, two windows).

### Unchanged
- An open conversation is never changed by a choice made in another window.
- `lib/conversation.js` and its library defaults; Session Binding (`solarConv:*`), Full View,
  quick Translate (`translatePrefs`), microphones (`convMics`), STT, TTS, the Solar Core protocol.

### Known limitations
- If the window that made the newest choice is already closed when an older write from another
  window lands, that one choice can be lost; the next conversation opens with the other choice.
- Still open from 0.3.0: SS-ERR-001 (Air is silent on tabs opened before an extension reload until
  the tab is reloaded) and SS-RELEASE-001 (footer "Powered by Solar Core · v0.2").

## [0.3.0] — Session Binding · Lite

- **Release date:** 2026-12-06
- **Extension:** 0.2.0 → 0.3.0 · **Solar Core:** 0.1.0 (unchanged)
- **Functional commit:** b9000083fa36c6fdeeadedfe8346262453ff613a (SEAL-4, local, 8 files, +1353 / −101)

### Added
- Session Binding (L1.5, fixes KL-01 "last writer wins"): one conversation = one UUID,
  owned by its side panel; per-conversation storage keys `solarConv:<id>:meta / feed / beat`.
- Full View scoped to one conversation by `#c=<UUID>`; other conversations never appear in it.
- Conversation states shown in Full View: active · stale · unknown · ended · gone-confirmed · not-found.
- Chooser for a Full View that is not bound to a conversation.
- Secondary → Primary promotion when the primary Full View of a conversation closes.

### Changed
- Primary / Secondary roles are computed within one conversation only.
- ⛶ waits up to 1.5 s for the conversation writer and shows a clear message instead of an empty screen.

### Removed
- Shared storage key `solarConvFeed` (no longer read or written).

### Unchanged
- Voice capture, STT, translation, TTS and the saved TTS voices (`ttsPrefs`).

### Verified
- Sandbox: unit 75/75 · Chromium 25/25 + 5/5 · APPLY transaction scenarios H1–H10, N1–N21.
- Mac APPLY (1.sh r9): PASS 19/19 · JS 146/146 before, 188/188 after.
- Chrome QA-A on the Mac: 8/8 — two windows with different UUIDs and no mixing, Primary / Secondary
  and promotion, closing the side panel (`unknown`), closing the owner window (`gone-confirmed`,
  transcript kept). Warnings: A01, A06, A08.
- Git SEAL-4 on the Mac: PASS 16/16 · JS 188/188.

### Known issues
- SS-LANG-DEFAULT-001 (P0): conversation languages default to RU→DE and are not saved —
  next package (RU→EN / EN→RU by default, saved choice, presets).
- SS-ERR-001 (P2): unhandled message-lifecycle errors in the service worker and content script
  ("Receiving end does not exist", "Extension context invalidated").
- SS-CONV-END-001 (P3): closing the side panel may show `unknown` instead of `ended` (transcript kept).
- SS-RELEASE-001 (P0): the footer text "Powered by Solar Core · v0.2" is hard-coded;
  an About section with the real extension and Core versions follows.
