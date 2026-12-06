// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { Log } from "../../src/core/log.js";
import {
  EXPORT_SCHEMA_VERSION,
  EXPORT_MIME_TYPES,
  buildExportPayload,
  toJSONText,
  flattenPayloadForCSV,
  toCSVText,
  createExportFilename,
  downloadText,
  exportBenchmarkResults,
} from "../../src/core/export.js";

// Unit tests for the structured results export (feature plan Phase 3, P0.5).
// Fixtures reuse the REAL Log class so stage/event/session wiring matches
// production; the controller is a minimal stub (only results/maxQValue are
// read by the export module).

function makeCapabilities(overrides = {}) {
  return {
    version: "0.9.21",
    os: "TestOS 1.0",
    architecture: "x64",
    cpuCores: 8,
    memory: 16,
    gpuRenderer: "Mock GPU",
    gpuVendor: "Mock Vendor",
    browser: "MockBrowser",
    browserVersion: "1.0",
    screenResolution: "2560x1440",
    devicePixelRatio: 2,
    timezone: "UTC",
    language: "en-US",
    hasWasm: true,
    hasWasmSIMD: true,
    hasWasmThreads: false,
    hasWebGpu: true,
    hasRayTracing: true,
    webglVersion: "WebGL 2.0",
    online: true,
    ...overrides,
  };
}

function makeController(overrides = {}) {
  return {
    results: { finalScore: 8100 },
    maxQValue: 120000,
    ...overrides,
  };
}

// A log that has been through a full run: start → three stages → complete.
function makeCompletedLog(score = 8100) {
  const log = new Log();
  log.start(makeCapabilities(), "1920x1080");
  log.addStage({
    name: "GPU Stress",
    avgGpuTime: 1.25,
    particles: 120000,
    quality: "simple",
    detailedMetrics: { minGpuTime: 1.1, maxGpuTime: 1.4, gpuStdDev: 0.05 },
  });
  log.addStage({
    name: "Memory Bandwidth",
    particles: 0,
    quality: "simple",
    copyGbs: 21.5,
    readGbs: 30.25,
    writeGbs: 18.75,
    latencyNs: 88.4,
    duration: 2400,
  });
  log.complete(score);
  return log;
}

// Minimal RFC 4180 parser (handles quoted fields with embedded delimiters,
// doubled quotes, and embedded newlines) for CSV fidelity assertions.
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe("core/export.js — structured results export (Phase 3 P0.5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("buildExportPayload()", () => {
    it("stamps the schema version and app metadata", () => {
      const now = new Date("2026-12-06T23:08:51.000Z");
      const payload = buildExportPayload({ now, appVersion: "0.9.21" });
      expect(EXPORT_SCHEMA_VERSION).toBe("1.0.0");
      expect(payload.schemaVersion).toBe("1.0.0");
      expect(payload.exportedAt).toBe("2026-12-06T23:08:51.000Z");
      expect(payload.app).toEqual({ name: "nebula-ausp", version: "0.9.21" });
    });

    it("maps run metadata from the controller and a completed log", () => {
      const log = makeCompletedLog(8100);
      const payload = buildExportPayload({
        controller: makeController(),
        log,
        systemCapabilities: makeCapabilities(),
        resolution: "1920x1080",
        appVersion: "0.9.21",
      });

      expect(payload.run.sessionId).toMatch(/^session_\d+_[0-9a-z]+$/);
      expect(typeof payload.run.startTime).toBe("string");
      expect(typeof payload.run.endTime).toBe("string");
      expect(payload.run.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(payload.run.durationMs).toBeGreaterThanOrEqual(0);
      expect(payload.run.finalScore).toBe(8100);
      expect(payload.run.maxQParticles).toBe(120000);
      // Structured ids only — no Date objects may leak into the payload.
      expect(payload.run.startTime).not.toBeInstanceOf(Date);
    });

    it("prefers results.finalScore and falls back to controller.finalScore", () => {
      const withResults = buildExportPayload({ controller: makeController() });
      expect(withResults.run.finalScore).toBe(8100);

      const fallback = buildExportPayload({
        controller: { results: {}, finalScore: 4321 },
      });
      expect(fallback.run.finalScore).toBe(4321);

      const none = buildExportPayload({});
      expect(none.run.finalScore).toBe(0);
    });

    it("maps system info, viewport resolution, and capabilities", () => {
      const payload = buildExportPayload({
        systemCapabilities: makeCapabilities(),
        resolution: "2560x1440",
      });
      const { system } = payload;
      expect(system.os).toBe("TestOS 1.0");
      expect(system.architecture).toBe("x64");
      expect(system.cpuCores).toBe(8);
      expect(system.memoryGb).toBe(16);
      expect(system.gpuRenderer).toBe("Mock GPU");
      expect(system.gpuVendor).toBe("Mock Vendor");
      expect(system.browser).toBe("MockBrowser");
      expect(system.browserVersion).toBe("1.0");
      expect(system.screenResolution).toBe("2560x1440");
      expect(system.viewportResolution).toBe("2560x1440");
      expect(system.devicePixelRatio).toBe(2);
      expect(system.timezone).toBe("UTC");
      expect(system.language).toBe("en-US");
      expect(typeof system.userAgent).toBe("string");
      expect(system.capabilities).toEqual({
        hasWasm: true,
        hasWasmSIMD: true,
        hasWasmThreads: false,
        hasWebGpu: true,
        hasRayTracing: true,
        webglVersion: "WebGL 2.0",
        online: true,
      });
    });

    it("converts logged stages with ISO timestamps, preserving detailedMetrics and memory fields", () => {
      const log = makeCompletedLog();
      const payload = buildExportPayload({ log });

      expect(payload.stages).toHaveLength(2);
      const [gpu, memory] = payload.stages;
      expect(gpu.name).toBe("GPU Stress");
      expect(gpu.particles).toBe(120000);
      expect(gpu.quality).toBe("simple");
      expect(gpu.avgGpuTime).toBe(1.25);
      expect(gpu.detailedMetrics).toEqual({
        minGpuTime: 1.1,
        maxGpuTime: 1.4,
        gpuStdDev: 0.05,
      });
      expect(typeof gpu.timestamp).toBe("string");
      expect(gpu.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      expect(memory.name).toBe("Memory Bandwidth");
      expect(memory.copyGbs).toBe(21.5);
      expect(memory.readGbs).toBe(30.25);
      expect(memory.writeGbs).toBe(18.75);
      expect(memory.latencyNs).toBe(88.4);
    });

    it("is defensive: missing log/controller yield safe defaults without throwing", () => {
      const payload = buildExportPayload({});
      expect(payload.run.sessionId).toBe("unknown");
      expect(payload.run.startTime).toBeNull();
      expect(payload.run.endTime).toBeNull();
      expect(payload.run.durationMs).toBe(0);
      expect(payload.run.finalScore).toBe(0);
      expect(payload.run.maxQParticles).toBe(0);
      expect(payload.stages).toEqual([]);
      expect(payload.system.gpuRenderer).toBe("Unknown");
      expect(payload.system.cpuCores).toBeNull();

      // Null inputs must behave like missing inputs.
      expect(() =>
        buildExportPayload({ controller: null, log: null, systemCapabilities: null })
      ).not.toThrow();
    });
  });

  describe("toJSONText()", () => {
    it("round-trips the payload exactly (plain-data guarantee)", () => {
      const payload = buildExportPayload({
        controller: makeController(),
        log: makeCompletedLog(),
        systemCapabilities: makeCapabilities(),
        resolution: "1920x1080",
        appVersion: "0.9.21",
        now: new Date("2026-12-06T23:08:51.000Z"),
      });
      const text = toJSONText(payload);
      expect(typeof text).toBe("string");
      expect(JSON.parse(text)).toEqual(payload);
    });
  });

  describe("toCSVText() / flattenPayloadForCSV()", () => {
    it("emits the section,metric,value header and meta rows first", () => {
      const payload = buildExportPayload({ now: new Date("2026-12-06T23:08:51.000Z") });
      const csv = toCSVText(payload);
      const lines = csv.trimEnd().split("\n");
      expect(lines[0]).toBe("section,metric,value");
      expect(lines[1]).toBe("meta,schemaVersion,1.0.0");
      expect(lines[2]).toBe("meta,exportedAt,2026-12-06T23:08:51.000Z");
      expect(csv.endsWith("\n")).toBe(true);
    });

    it("flattens nested objects with dot paths and arrays with indexed sections", () => {
      const payload = buildExportPayload({
        controller: makeController(),
        log: makeCompletedLog(),
        systemCapabilities: makeCapabilities(),
        resolution: "1920x1080",
      });
      const rows = flattenPayloadForCSV(payload);
      const find = (section, metric) =>
        rows.find((row) => row.section === section && row.metric === metric);

      expect(find("app", "name").value).toBe("nebula-ausp");
      expect(find("run", "finalScore").value).toBe("8100");
      expect(find("run", "maxQParticles").value).toBe("120000");
      expect(find("system", "os").value).toBe("TestOS 1.0");
      // Nested object → dot path within its section.
      expect(find("system", "capabilities.hasWasm").value).toBe("true");
      expect(find("system", "capabilities.hasWasmThreads").value).toBe("false");
      // Array of objects → one section per item.
      expect(find("stages[0]", "name").value).toBe("GPU Stress");
      expect(find("stages[0]", "detailedMetrics.gpuStdDev").value).toBe("0.05");
      expect(find("stages[1]", "copyGbs").value).toBe("21.5");
      expect(find("stages[1]", "latencyNs").value).toBe("88.4");
    });

    it("normalizes null/undefined/boolean values to empty cells or strings", () => {
      const payload = buildExportPayload({}); // no capabilities → nulls
      const rows = flattenPayloadForCSV(payload);
      const find = (section, metric) =>
        rows.find((row) => row.section === section && row.metric === metric);
      expect(find("system", "cpuCores").value).toBe("");
      expect(find("system", "capabilities.hasWasm").value).toBe("false");
      expect(find("run", "sessionId").value).toBe("unknown");
    });

    it("escapes commas, quotes, and newlines per RFC 4180 and round-trips values", () => {
      const nasty = 'Mock, "GPU"\nRenderer;2';
      const payload = buildExportPayload({
        systemCapabilities: makeCapabilities({ gpuRenderer: nasty }),
      });
      const csv = toCSVText(payload);

      // The whole field must be quoted with doubled inner quotes...
      // (metric keys mirror the JSON payload exactly — camelCase by design,
      // so CSV and JSON can never drift apart).
      const expectedField = `"${nasty.replace(/"/g, '""')}"`;
      expect(csv).toContain(`system,gpuRenderer,${expectedField}`);
      // ...and a line-based reader would still recover the exact value:
      const rows = parseCSV(csv);
      const row = rows.find((r) => r[0] === "system" && r[1] === "gpuRenderer");
      expect(row).toBeDefined();
      expect(row[2]).toBe(nasty);
    });

    it("produces one CSV row per flattened metric (no lost or extra data)", () => {
      const payload = buildExportPayload({
        controller: makeController(),
        log: makeCompletedLog(),
        systemCapabilities: makeCapabilities(),
        resolution: "1920x1080",
      });
      const rows = flattenPayloadForCSV(payload);
      const csvRows = parseCSV(toCSVText(payload));
      expect(csvRows).toHaveLength(rows.length + 1); // + header
      expect(csvRows[0]).toEqual(["section", "metric", "value"]);
      rows.forEach((row, i) => {
        expect(csvRows[i + 1]).toEqual([row.section, row.metric, row.value]);
      });
    });
  });

  describe("createExportFilename()", () => {
    it("timestamps json and csv filenames like the log download", () => {
      const date = new Date("2026-12-06T23:08:51.123Z");
      expect(createExportFilename("json", date)).toBe(
        "nebula-benchmark-2026-12-06T23-08-51-123Z.json"
      );
      expect(createExportFilename("csv", date)).toBe(
        "nebula-benchmark-2026-12-06T23-08-51-123Z.csv"
      );
      // Unknown formats fall back to .json (never an arbitrary extension).
      expect(createExportFilename("pdf", date)).toMatch(/\.json$/);
    });
  });

  describe("downloadText()", () => {
    function stubDownloadEnvironment() {
      const createSpy = vi.fn(() => "blob:mock");
      const revokeSpy = vi.fn();
      const origCreate = URL.createObjectURL;
      const origRevoke = URL.revokeObjectURL;
      URL.createObjectURL = createSpy;
      URL.revokeObjectURL = revokeSpy;
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(() => {});
      const appendSpy = vi.spyOn(document.body, "appendChild");
      return { createSpy, revokeSpy, clickSpy, appendSpy, restore: () => {
        URL.createObjectURL = origCreate;
        URL.revokeObjectURL = origRevoke;
      } };
    }

    it("creates a typed blob, clicks a named anchor, and cleans up", async () => {
      const env = stubDownloadEnvironment();
      try {
        downloadText("payload", "file.json", EXPORT_MIME_TYPES.json);
      } finally {
        env.restore();
      }

      expect(env.createSpy).toHaveBeenCalledTimes(1);
      const blob = env.createSpy.mock.calls[0][0];
      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type).toBe("application/json");
      await expect(blob.text()).resolves.toBe("payload");

      expect(env.clickSpy).toHaveBeenCalledTimes(1);
      const anchor = env.appendSpy.mock.calls[0][0];
      expect(anchor.href).toBe("blob:mock");
      expect(anchor.download).toBe("file.json");
      expect(document.body.contains(anchor)).toBe(false);
      expect(env.revokeSpy).toHaveBeenCalledWith("blob:mock");
    });

    it("uses the csv mime type", async () => {
      const env = stubDownloadEnvironment();
      try {
        downloadText("a,b\n", "file.csv", EXPORT_MIME_TYPES.csv);
      } finally {
        env.restore();
      }
      const blob = env.createSpy.mock.calls[0][0];
      expect(blob.type).toBe("text/csv");
      await expect(blob.text()).resolves.toBe("a,b\n");
    });
  });

  describe("exportBenchmarkResults() orchestrator", () => {
    function runExport(format, options = {}) {
      const downloads = [];
      const result = exportBenchmarkResults({
        controller: makeController(),
        log: makeCompletedLog(),
        systemCapabilities: makeCapabilities(),
        resolution: "1920x1080",
        format,
        appVersion: "0.9.21",
        now: new Date("2026-12-06T23:08:51.123Z"),
        download: (content, filename, mimeType) =>
          downloads.push({ content, filename, mimeType }),
        ...options,
      });
      return { result, downloads };
    }

    it("json: downloads a versioned, parseable document and records a log event", () => {
      const { result, downloads } = runExport("json");

      expect(result.format).toBe("json");
      expect(result.schemaVersion).toBe("1.0.0");
      expect(result.filename).toBe("nebula-benchmark-2026-12-06T23-08-51-123Z.json");
      expect(downloads).toHaveLength(1);
      expect(downloads[0].mimeType).toBe("application/json");

      const payload = JSON.parse(downloads[0].content);
      expect(payload.schemaVersion).toBe("1.0.0");
      expect(payload.run.finalScore).toBe(8100);
      expect(payload.stages).toHaveLength(2);
      expect(payload.system.viewportResolution).toBe("1920x1080");
      expect(result.content).toBe(downloads[0].content);

      const log = makeCompletedLog();
      exportBenchmarkResults({
        log,
        format: "json",
        download: () => {},
      });
      const events = log.getEvents();
      const last = events[events.length - 1];
      expect(last.type).toBe("results_exported");
      expect(last.data).toMatchObject({ format: "json", schemaVersion: "1.0.0" });
      expect(typeof last.data.filename).toBe("string");
    });

    it("csv: downloads a spreadsheet-ready table with the same schema version", () => {
      const { result, downloads } = runExport("csv");

      expect(result.format).toBe("csv");
      expect(downloads[0].mimeType).toBe("text/csv");
      expect(downloads[0].filename).toMatch(/\.csv$/);

      const rows = parseCSV(downloads[0].content);
      expect(rows[0]).toEqual(["section", "metric", "value"]);
      const meta = rows.find((r) => r[0] === "meta" && r[1] === "schemaVersion");
      expect(meta[2]).toBe("1.0.0");
      expect(rows.some((r) => r[0] === "run" && r[1] === "finalScore" && r[2] === "8100")).toBe(
        true
      );
    });

    it("rejects unknown formats before touching the DOM or the log", () => {
      const download = vi.fn();
      const log = makeCompletedLog();
      expect(() =>
        exportBenchmarkResults({ log, format: "xml", download })
      ).toThrow(/Unsupported export format: xml/);
      expect(download).not.toHaveBeenCalled();
      expect(log.getEvents().some((e) => e.type === "results_exported")).toBe(false);
    });

    it("works without a log (no event recorded, safe defaults exported)", () => {
      const downloads = [];
      const result = exportBenchmarkResults({
        format: "json",
        download: (content, filename) => downloads.push({ content, filename }),
      });
      expect(downloads).toHaveLength(1);
      const payload = JSON.parse(downloads[0].content);
      expect(payload.run.sessionId).toBe("unknown");
      expect(payload.stages).toEqual([]);
      expect(result.filename).toMatch(/^nebula-benchmark-.*\.json$/);
    });
  });
});