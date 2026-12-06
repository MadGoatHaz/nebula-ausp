// Structured benchmark results export (feature expansion plan Phase 3, P0.5:
// "JSON results export + schema version" / §"JSON export ... CSV export").
//
// The plain-text log (src/core/log.js) stays the human-readable artifact;
// this module produces machine-readable artifacts for sharing and analysis:
//
//   - JSON: the full run record — schema version, app version, run metadata
//     (session id, timestamps, duration, final score, calibrated particle
//     count), system info + detected capabilities, and every logged stage
//     (including detailedMetrics and the memory-bandwidth diagnostics).
//   - CSV: the SAME payload flattened to `section,metric,value` rows, so
//     spreadsheet users get one consistent table and the two formats can
//     never drift apart (CSV is derived from the JSON payload, not a second
//     hand-maintained serialization).
//
// Schema versioning: EXPORT_SCHEMA_VERSION is a semver string embedded in
// both formats (JSON `schemaVersion`, CSV `meta,schemaVersion`). Bump the
// MAJOR when a released schema changes shape incompatibly; consumers can
// branch on it. The payload is deliberately plain data (no Date objects, no
// circular references) so JSON round-trips exactly.

export const EXPORT_SCHEMA_VERSION = "1.0.0";

export const EXPORT_MIME_TYPES = {
  json: "application/json",
  csv: "text/csv",
};

const APP_NAME = "nebula-ausp";

function toIsoOrNull(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return null;
}

// The structured session id lives on the benchmark_start event (see
// log.js). Note audit M12/A23: the log HEADER generates a second, divergent
// id; exports deliberately use the event id because it is the one attached
// to structured data. Falls back to "unknown" when no run was started.
function extractSessionId(log) {
  if (!log || typeof log.getEvents !== "function") return "unknown";
  const events = log.getEvents();
  if (!Array.isArray(events)) return "unknown";
  const startEvent = events.find((event) => event && event.type === "benchmark_start");
  if (startEvent && typeof startEvent.sessionId === "string" && startEvent.sessionId) {
    return startEvent.sessionId;
  }
  return "unknown";
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Build the versioned export payload from the live run objects. Every input
// is optional/defensive: an export before (or without) a completed run must
// never throw — it yields safe defaults instead.
//
//   controller        BenchmarkController (results.finalScore, maxQValue)
//   log               Log (startTime/endTime, benchmarkStages, events)
//   systemCapabilities profiler.js capability object (plus version/systemSummary)
//   resolution        viewport resolution string captured at benchmark start
//   appVersion        package.json version (injected by the caller)
//   now               injectable clock for deterministic exportedAt/filenames
export function buildExportPayload({
  controller = null,
  log = null,
  systemCapabilities = {},
  resolution = "",
  appVersion = "unknown",
  now = new Date(),
} = {}) {
  const caps = systemCapabilities || {};
  const results = controller && controller.results ? controller.results : {};

  // Mirror the score-source preference used by the submit flow in main.js:
  // results.finalScore is authoritative once complete() has run.
  const finalScore =
    typeof results.finalScore === "number"
      ? results.finalScore
      : controller && typeof controller.finalScore === "number"
        ? controller.finalScore
        : 0;

  const stages =
    log && Array.isArray(log.benchmarkStages)
      ? log.benchmarkStages.map((entry) => ({
          ...(entry && entry.data ? entry.data : {}),
          timestamp: entry ? toIsoOrNull(entry.timestamp) : null,
        }))
      : [];

  const userAgent =
    typeof navigator !== "undefined" && navigator && typeof navigator.userAgent === "string"
      ? navigator.userAgent
      : "Unknown";

  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: toIsoOrNull(now),
    app: {
      name: APP_NAME,
      version: appVersion,
    },
    run: {
      sessionId: extractSessionId(log),
      startTime: log ? toIsoOrNull(log.startTime) : null,
      endTime: log ? toIsoOrNull(log.endTime) : null,
      durationMs: log && typeof log.getDuration === "function" ? log.getDuration() : 0,
      finalScore,
      maxQParticles:
        controller && typeof controller.maxQValue === "number" ? controller.maxQValue : 0,
    },
    system: {
      os: caps.os || "Unknown",
      architecture: caps.architecture || "Unknown",
      cpuCores: typeof caps.cpuCores === "number" ? caps.cpuCores : null,
      memoryGb: typeof caps.memory === "number" ? caps.memory : null,
      gpuRenderer: caps.gpuRenderer || "Unknown",
      gpuVendor: caps.gpuVendor || "Unknown",
      browser: caps.browser || "Unknown",
      browserVersion: caps.browserVersion || "Unknown",
      userAgent,
      screenResolution: caps.screenResolution || "Unknown",
      viewportResolution: resolution || "",
      devicePixelRatio: typeof caps.devicePixelRatio === "number" ? caps.devicePixelRatio : null,
      timezone: caps.timezone || "Unknown",
      language: caps.language || "Unknown",
      summary: caps.systemSummary || "",
      capabilities: {
        hasWasm: !!caps.hasWasm,
        hasWasmSIMD: !!caps.hasWasmSIMD,
        hasWasmThreads: !!caps.hasWasmThreads,
        hasWebGpu: !!caps.hasWebGpu,
        hasRayTracing: !!caps.hasRayTracing,
        webglVersion: caps.webglVersion || "Unknown",
        online: typeof caps.online === "boolean" ? caps.online : null,
      },
    },
    stages,
  };
}

export function toJSONText(payload) {
  return JSON.stringify(payload, null, 2);
}

// --- CSV serialization -----------------------------------------------------
// The payload is flattened into rows of (section, metric, value):
//   - top-level scalar keys (schemaVersion, exportedAt) → section "meta"
//   - top-level objects → section = key, metric = dot path within the object
//   - top-level arrays of objects → section = "key[index]" per item
// Values are normalized to strings; null/undefined become empty cells.

function normalizeCSVValue(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function flattenObject(section, prefix, obj, rows) {
  for (const [key, value] of Object.entries(obj)) {
    const metric = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      flattenObject(section, metric, value, rows);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => {
        rows.push({ section, metric: `${metric}[${index}]`, value: normalizeCSVValue(item) });
      });
    } else {
      rows.push({ section, metric, value: normalizeCSVValue(value) });
    }
  }
}

export function flattenPayloadForCSV(payload) {
  const rows = [];
  for (const [key, value] of Object.entries(payload)) {
    if (!isPlainObject(value) && !Array.isArray(value)) {
      // Top-level scalars (schemaVersion, exportedAt) belong to "meta".
      rows.push({ section: "meta", metric: key, value: normalizeCSVValue(value) });
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (isPlainObject(item)) {
          flattenObject(`${key}[${index}]`, "", item, rows);
        } else {
          rows.push({ section: key, metric: `[${index}]`, value: normalizeCSVValue(item) });
        }
      });
    } else {
      flattenObject(key, "", value, rows);
    }
  }
  return rows;
}

// RFC 4180-style escaping: quote fields containing commas, quotes, or
// newlines; double any embedded quotes.
function csvEscape(value) {
  const str = String(value);
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function toCSVText(payload) {
  const rows = flattenPayloadForCSV(payload);
  const lines = ["section,metric,value"];
  for (const row of rows) {
    lines.push([csvEscape(row.section), csvEscape(row.metric), csvEscape(row.value)].join(","));
  }
  return `${lines.join("\n")}\n`;
}

// --- Download helpers ------------------------------------------------------

// Filename convention mirrors Log.download(): timestamped with ISO colons/
// dots replaced, so log/json/csv artifacts sort together.
export function createExportFilename(format, date = new Date()) {
  const ext = format === "csv" ? "csv" : "json";
  const stamp = (date instanceof Date ? date : new Date(date)).toISOString().replace(/[:.]/g, "-");
  return `nebula-benchmark-${stamp}.${ext}`;
}

export function downloadText(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

// Orchestrator used by the UI wiring: build → serialize → download → record
// an additive log event (mirrors the "log_downloaded" event from
// Log.download()). Returns metadata so callers can confirm/inspect without
// re-serializing. The `download` parameter is injectable for tests.
export function exportBenchmarkResults({
  controller = null,
  log = null,
  systemCapabilities = {},
  resolution = "",
  format = "json",
  appVersion = "unknown",
  now = new Date(),
  download = downloadText,
} = {}) {
  if (format !== "json" && format !== "csv") {
    throw new Error(`Unsupported export format: ${format}`);
  }

  const payload = buildExportPayload({
    controller,
    log,
    systemCapabilities,
    resolution,
    appVersion,
    now,
  });
  const content = format === "json" ? toJSONText(payload) : toCSVText(payload);
  const filename = createExportFilename(format, now);
  download(content, filename, EXPORT_MIME_TYPES[format]);

  if (log && typeof log.addEvent === "function") {
    log.addEvent("results_exported", {
      format,
      filename,
      schemaVersion: EXPORT_SCHEMA_VERSION,
    });
  }

  return { filename, content, format, schemaVersion: EXPORT_SCHEMA_VERSION };
}
