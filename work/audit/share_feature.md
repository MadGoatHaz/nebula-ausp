# Share Feature Implementation — Phase 3, P1.6

**Task:** SHARE-FEAT-01 | **Agent:** general (Social Feature Agent) | **Date:** 2026-12-06
**Plan source:** `work/audit/feature_expansion_plan.md` §5.3 ("Share card", "Deep links") + P1 roadmap row 1.6 ("Share card (PNG + Web Share API) + deep links — Distribution engine").

## Summary

Users can now share benchmark results three ways from a single **"Share Results"** button
(enabled by `BenchmarkController.complete()` alongside the export buttons):

1. **Social share cards** — a 1200x628 PNG (Twitter/Facebook optimal) rendered with the
   Canvas API: Nebula logo, final score, GPU/CPU/RANK/RAM rows, system summary, and a QR
   code linking back to the result. Downloadable as PNG; previewed in a modal.
2. **Deep links** — the result is compressed with lz-string and embedded in the URL
   **fragment** (`#r=...`), never a query param (privacy: fragments are never sent to
   servers). Opening such a link puts the app in a read-only **"view shared result"** mode.
3. **Web Share API** — on capable browsers (mostly mobile), the device share sheet receives
   title/text/deep-link, plus the rendered card as a `File` when `navigator.canShare({files})`
   allows it. Fallback targets: Twitter intent, Facebook sharer, LinkedIn share-offsite,
   and copy-link (with select-and-Ctrl+C fallback when the Clipboard API is blocked).

## Files

| File | Change |
|---|---|
| `src/core/share.js` | **NEW** — pure share module (see API below) |
| `src/components/ui.js` | "Share Results" button (`#share-results-btn`, disabled by default) + `shareModal` element refs + help text |
| `index.html` | Share modal markup (`#share-modal-backdrop`), mirroring the submission-modal pattern |
| `src/main.js` | Share wiring (modal open/close, social targets, copy, native share, PNG download), `lastSubmittedRank` capture after successful submission, `initSharedResultView()` deep-link mode |
| `src/core/benchmark.js` | `complete()` enable-loop extended with `"share-results-btn"` (additive; export-button pattern reused) |
| `src/style.css` | Share modal + shared-result banner styles (CSS variables + submission-modal conventions) |
| `tests/unit/share.test.js` | **NEW** — 46 unit tests (jsdom docblock, matching `export.test.js` conventions) |

No new dependencies: `lz-string@1.5.0` and `qrcode-generator@2.0.4` were already in
`package.json` (verified importable: lz-string default export in ESM, qrcode-generator
ESM `dist/qrcode.mjs`, `qrcode(0,"M")` auto-type + `getModuleCount()`/`isDark()` API).

## Module API (`src/core/share.js`)

- `SHARE_SCHEMA_VERSION` ("1.0.0", major-version-gated decoding), `SHARE_CARD_WIDTH/HEIGHT`
  (1200x628), `SHARE_HASH_KEY` ("r"), `SHARE_MIME_PNG`.
- `buildSharePayload({ controller, systemCapabilities, rank, appVersion, now })` — compact
  payload `{v, a, s, g, c, r, m, sum, t}`; same finalScore source preference as
  `export.js`/submit flow; GPU shortened by mirroring `renderSystemInfo()`'s ANGLE-strip;
  rank normalized to positive integers or `null`; never throws on missing inputs.
- `encodeSharePayload()` / `decodeSharePayload()` — lz-string
  `compressToEncodedURIComponent` round-trip; rejects garbage, non-objects, missing score,
  and **incompatible major versions** (minor/patch drift stays readable).
- `buildShareUrl(baseUrl, payload)` — `#r=` fragment; strips pre-existing hashes.
- `readSharedPayloadFromHash(hash)` — accepts `#r=...` and `r=...`; **parsed manually, not
  via `URLSearchParams`** (see Bug Found below); percent-decodes for hand-written links.
- `buildShareText()` + `buildTwitterShareUrl()` / `buildFacebookShareUrl()` /
  `buildLinkedInShareUrl()` — pure URL builders (unit-tested via `new URL()` assertions).
- `nativeShareAvailable()` / `shareNatively()` — distinguishes `shared` / `cancelled`
  (AbortError — not an error toast) / `error` / `unavailable`.
- `buildNativeShareFiles(canvas)` — card `File` for `navigator.share({files})`; `[]`
  whenever impossible (no `toBlob`, null blob, throwing canvas, no `File` ctor).
- `renderQrToContext(ctx, text, x, y, size)` — qrcode-generator ECC-M; returns `false`
  (never throws) for oversized payloads — the card then ships a "link in post" hint.
- `renderShareCard({ payload, shareUrl, logoImage, createCanvas })` — Canvas API render;
  `createCanvas` injectable for tests; returns `null` without a 2D context; broken
  `drawImage` (tainted canvas) degrades to a logo-less card.
- `loadImageElement(src)` — never rejects (logo is decorative).
- `createShareCardFilename()` / `downloadCanvasAsPng()` — timestamped
  `nebula-share-<ISO>.png`; Blob/anchor/revoke convention matches `Log.download()`/`export.js`.
- `prepareShareResult({...})` — orchestrator: payload → URL → logo → card → filename →
  additive `results_shared` log event (mirrors `exportBenchmarkResults()`).

## "View shared result" mode

On boot, `main.js` reads `window.location.hash`; a valid `#r=` payload renders a banner in
the benchmark status area (score · GPU · CPU · rank · RAM) with a dismiss button that
clears the fragment via `history.replaceState` and restores the normal status text. A
`shared_result_viewed` log event is recorded. The app's own benchmark flow is untouched —
the banner is purely additive and read-only.

## Rank on the card

Rank is only known after a leaderboard submission, so `main.js` captures
`lastSubmittedRank` from the successful `POST /leaderboard` response (`result.rank`) and
passes it to `prepareShareResult`. Unsubmitted runs render "Unranked" on the card and omit
the rank from share text.

## Bug Found & Fixed During Development (SHARE-FEAT-F1)

The first implementation parsed the fragment with `URLSearchParams`, and the URI-safety
test asserted a strict URI-component alphabet. Both were wrong: lz-string's
`compressToEncodedURIComponent` alphabet is alphanumerics **plus `+`, `-`, `$`** (it
excludes `/ = %` but *includes* `+`), and `URLSearchParams` applies
x-www-form-urlencoded semantics — decoding `+` as a **space**, silently corrupting any
payload whose compressed form contains `+`. Caught by the full suite after adding the
`a` (appVersion) payload field changed compression output. Fix: manual `&`/`=` split with
`decodeURIComponent` (identity for compressor output; `+` preserved as literal per RFC
3986) + regression test that searches for a `+`-containing fixture and round-trips it.
Encoded URLs are ~250 chars for a typical result (smoke-verified), well inside QR capacity.

## Verification

- `tests/unit/share.test.js`: 46 tests — payload build/defensiveness, GPU shortening,
  rank normalization, encode/decode round-trips (incl. unicode + `+`-literal regression),
  major-version gating, fragment parsing (with/without `#`, extra params, garbage),
  social URL builders, Web Share outcomes (shared/cancelled/error/unavailable),
  `buildNativeShareFiles` edge cases, QR dark-module count verified against the real
  generator, card dimensions + draw-call counts via injected mock canvas, null-context and
  broken-drawImage degradation, filename convention, PNG download lifecycle
  (createObjectURL/click/revokeObjectURL spies), orchestrator + log event.
- Full suite: **168/168 pass** (11 files) — `work/scratch/share_full_test_run3.log`.
- `npm run lint`: exit 0, 0 errors / 24 warnings — all pre-existing (23 no-console +
  1 consistent-return in untouched code; `share.js`, `ui.js` warnings: none).
- `npm run format:check`: pass. `vite build`: exit 0.
- `node --check`: `share.js`, `main.js`, `ui.js`, `benchmark.js` clean.
- Pure-node smoke (no DOM): payload → URL → hash round-trip OK, URL length 252 chars.
- Logs: `work/scratch/share_test_run.log`, `share_full_test_run{,2,3}.log`,
  `share_lint{,2,3,4}.log`, `share_format{,2,4}.log`, `share_vite_build{,2}.log`.

## Out of Scope / Follow-ups

- **OG-image generation for link previews** (plan §5.3, "OG-image generation for link
  previews"): GitHub Pages serves one static `index.html`; per-result OG meta tags would
  need a server-rendered or edge-function route — separate ticket once the P0 backend
  (roadmap 0.1) is deployed.
- **Share URL shortening / attestation** (plan §7.6 anti-abuse): deep links are self-
  contained; no backend state, so nothing to abuse yet.
- Canvas text uses the Roboto Mono webfont; in headless/offline contexts the card falls
  back to monospace automatically (font-family stack), no failure mode.