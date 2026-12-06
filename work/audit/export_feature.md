# Export Feature — Benchmark Results JSON/CSV Export

**Ticket:** feature_expansion_plan.md Phase 3, roadmap item 0.5 ("JSON results
export + schema version" — S; "JSON export … CSV export" — §Sharing/analysis)
**Task ID:** EXPORT-FEAT-01
**Agent:** general (Export Feature Agent)
**Date:** 2026-12-06
**Status:** DONE — implemented, tested (19 new unit tests; full suite 122/122),
lint 0 errors, prettier clean, vite build exit 0. Changes uncommitted on main
(workspace convention; coordinated via work/DEV_LOG.md lease board).

---

## 1. Problem

Users could only download the human-readable `.log` (text). There was no
machine-readable export for sharing runs or third-party analysis
(feature_expansion_plan.md §"Downloadable .log … Text-only export; no
JSON/CSV", roadmap 0.5).

## 2. What was built

### 2.1 New module: `src/core/export.js`

Pure-data serialization layer + thin DOM download helper. No three.js, no
worker, no server dependencies — fully unit-testable.

Public API:

| Export | Purpose |
| --- | --- |
| `EXPORT_SCHEMA_VERSION` (`"1.0.0"`) | semver string embedded in BOTH formats (JSON `schemaVersion`; CSV `meta,schemaVersion` row). Bump MAJOR on incompatible shape changes; consumers branch on it. |
| `EXPORT_MIME_TYPES` | `{ json: "application/json", csv: "text/csv" }` |
| `buildExportPayload({controller, log, systemCapabilities, resolution, appVersion, now})` | Builds the versioned, plain-data payload (no Date objects, no cycles → exact JSON round-trip). `now` is injectable for deterministic tests. |
| `toJSONText(payload)` | `JSON.stringify(payload, null, 2)` |
| `flattenPayloadForCSV(payload)` | Flattens payload to `{section, metric, value}` rows |
| `toCSVText(payload)` | RFC 4180-style CSV derived from the SAME payload (no second hand-maintained serializer → formats cannot drift) |
| `createExportFilename(format, date)` | `nebula-benchmark-<ISO-timestamp>.json|csv` — timestamp convention identical to `Log.download()` (`replace(/[:.]/g, "-")`) so artifacts sort together |
| `downloadText(content, filename, mimeType)` | Blob → object URL → anchor click → cleanup → revoke |
| `exportBenchmarkResults({...})` | Orchestrator: build → serialize → download → additive `results_exported` log event (mirrors `log_downloaded`). `download` param injectable for tests. Throws on unknown formats BEFORE any DOM/log side effect. |

### 2.2 Payload schema (v1.0.0)

```
schemaVersion   "1.0.0"
exportedAt      ISO timestamp of export
app             { name: "nebula-ausp", version: package.json version }
run             { sessionId, startTime, endTime, durationMs, finalScore, maxQParticles }
system          { os, architecture, cpuCores, memoryGb, gpuRenderer, gpuVendor,
                  browser, browserVersion, userAgent, screenResolution,
                  viewportResolution, devicePixelRatio, timezone, language,
                  summary,
                  capabilities: { hasWasm, hasWasmSIMD, hasWasmThreads,
                                  hasWebGpu, hasRayTracing, webglVersion, online } }
stages          [ { ...logged stage data, timestamp } ]   // 0..n entries
```

- **Stages** come from `log.benchmarkStages` (the structured records behind
  the text log), so they include `detailedMetrics` (min/max/stdDev) and the
  memory-bandwidth diagnostic fields (`copyGbs`, `readGbs`, `writeGbs`,
  `latencyNs`, …) added by MEM-BENCH-01 — the export automatically covers
  future stage fields without changes.
- **`run.sessionId`** uses the `benchmark_start` EVENT id (structured data),
  not the log-header id. Note audit **M12/A23**: the two ids diverge today;
  the export deliberately picks the event id. When M12 is fixed, exports are
  unaffected.
- **`run.finalScore`** follows the same source preference as the submit flow
  in main.js (`results.finalScore` authoritative, `controller.finalScore`
  fallback). Per-component scores (gpu/cpu/combined) are computed locally
  inside `BenchmarkController.complete()` and not stored; re-deriving them in
  the export would duplicate the score formula (drift risk) — intentionally
  omitted.
- Raw per-frame metric samples are NOT exported (the log text doesn't include
  them either); detailedMetrics aggregates are.
- Defensive throughout: missing log/controller/capabilities yield safe
  defaults (`"unknown"`, `null`, `0`, `[]`) — an export can never throw on
  partial state.

### 2.3 CSV format

Header `section,metric,value`, then:

- top-level scalars (`schemaVersion`, `exportedAt`) → section `meta`
- top-level objects (`app`, `run`, `system`) → section = key, metric = dot
  path within the object (`system.capabilities.hasWasm`)
- arrays of objects (`stages`) → one section per item (`stages[0]`,
  `stages[1]`, …)
- metric keys mirror the JSON payload EXACTLY (camelCase) — CSV/JSON can only
  diverge via a bug, not via a second schema
- values: `null`/`undefined` → empty cell; booleans/numbers → string form;
  fields containing `,` `"` `\n` `\r` are RFC 4180-quoted with doubled inner
  quotes (verified by a parser-based fidelity test)

### 2.4 UI

- `src/components/ui.js`: two buttons added directly under the existing
  **Download Log** button, disabled by default like their neighbors:
  `#export-json-btn` ("Export as JSON"), `#export-csv-btn` ("Export as CSV");
  returned as `ui.exportJsonBtn` / `ui.exportCsvBtn`. Help blurb updated.
- `src/core/benchmark.js` `complete()`: enables both buttons using the same
  guarded `getElementById` pattern as `download-log-btn` /
  `submit-score-btn` (so they enable on valid AND invalid completion, and a
  cancelled run leaves them disabled — same semantics as the log button).
- `src/main.js`:
  - `import { exportBenchmarkResults } from "./core/export.js"`
  - module-level `lastRunResolution`, set where the benchmark-start handler
    captures `resolution` (the value fed to the run record) so exports carry
    the true viewport resolution of the run.
  - `handleExportResults(format)` click handlers on both buttons, with the
    same error contract as the log-download handler (console.error +
    `results_export` error event + user alert).

## 3. Files touched

| File | Change |
| --- | --- |
| `src/core/export.js` | NEW — export module (see §2.1) |
| `src/components/ui.js` | +2 buttons, +2 refs, help-text line |
| `src/core/benchmark.js` | `complete()` enables the 2 export buttons |
| `src/main.js` | import, `lastRunResolution`, export click handlers |
| `tests/unit/export.test.js` | NEW — 19 tests (jsdom file docblock) |
| `work/audit/export_feature.md` | NEW — this document |

No server, database, leaderboard, or score-formula changes. The text log
format is untouched (byte-identical output).

## 4. Tests (`tests/unit/export.test.js`, 19 tests)

Fixtures reuse the REAL `Log` class (start → 2 stages incl. detailedMetrics +
memory fields → complete) so stage/event/session wiring matches production;
the controller is a minimal stub. Coverage:

- payload: schema version + app meta; run metadata from log/controller;
  score-source preference + fallbacks; system/capabilities mapping; stage
  conversion (ISO timestamps, detailedMetrics, memory fields); defensive
  defaults with missing/null inputs (no throw)
- JSON: exact round-trip (`JSON.parse(toJSONText(p))` equals `p`)
- CSV: header + meta rows first; dot-path flattening for nested objects;
  `stages[i]` sections; null/boolean normalization; RFC 4180 escaping with a
  parser-based fidelity round-trip (commas, doubled quotes, embedded
  newline); row-count parity between `flattenPayloadForCSV` and parsed CSV
- filename: timestamped `.json`/`.csv`, unknown format → `.json` fallback
- `downloadText`: typed Blob, anchor wiring, body cleanup, URL revoke (both
  mime types)
- orchestrator: json/csv download + `results_exported` event + returned
  metadata; unknown format rejected before DOM/log side effects; works with
  no log at all

## 5. Verification

- `npx vitest run` → **122/122 pass** (10 files; 19 new) —
  `work/scratch/export_full_test_run.log`
- `npm run lint` → 0 errors / 24 warnings (all pre-existing
  no-console/consistent-return baseline; the one new prettier warning was
  fixed) — `work/scratch/export_lint.log`
- `npm run format:check` → clean
- `node --check` ×4 (export.js, main.js, benchmark.js, ui.js) → clean
- `npx vite build` → exit 0 — `work/scratch/export_vite_build.log`

## 6. Notes / follow-ups

- **Schema evolution:** v1.0.0 is additive-friendly; new fields may be added
  under MINOR. Removing/renaming fields requires MAJOR. The CSV inherits any
  payload change automatically.
- **Export events:** `results_exported` events are recorded in the in-memory
  log only (consistent with `log_downloaded`); they appear in the exported
  payload's sibling text log if downloaded AFTER an export.
- Not in scope (per plan, separate items): PNG chart export, `.log`/JSON
  import + verification ("send me your run"), post-run results dashboard.
- Per-stage DB persistence for exports (if users later want server-side
  export history) remains the separate P0.3 ticket — this feature is
  client-side only and touches no API.