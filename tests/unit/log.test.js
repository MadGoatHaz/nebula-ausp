// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { Log } from "../../src/core/log.js";

// Unit tests for the benchmark log module (testing report T1).
// Two "LIVING TEST" cases deliberately lock in KNOWN-BUGGY behavior flagged
// by the audit so the suite documents the defect until the fix lands:
//  - M12/A23: generateSessionId() is called twice per run (header vs event).
//  - H4/A13:  complete() has no idempotency guard; a second call duplicates
//             the FINAL SCORE section and the benchmark_complete event.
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

describe("core/log.js — benchmark log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("initializes with empty state", () => {
    const log = new Log();
    expect(log.content).toBe("");
    expect(log.events).toEqual([]);
    expect(log.startTime).toBeNull();
    expect(log.endTime).toBeNull();
    expect(log.benchmarkStages).toEqual([]);
    expect(log.detailedMetrics).toEqual([]);
    expect(log.getContent()).toBe("");
    expect(log.getEvents()).toEqual([]);
    expect(log.getDuration()).toBe(0);
  });

  it("start() writes the header, system info, and a benchmark_start event", () => {
    const log = new Log();
    log.start(makeCapabilities(), "1920x1080");
    expect(log.startTime).toBeInstanceOf(Date);

    const content = log.getContent();
    expect(content).toContain("NEBULA AUSP BENCHMARK LOG");
    expect(content).toContain("Version: 0.9.21");
    expect(content).toContain("OS: TestOS 1.0");
    expect(content).toContain("GPU: Mock GPU");
    expect(content).toContain("Viewport Resolution: 1920x1080");
    expect(content).toContain("Device Pixel Ratio: 2");
    expect(content).toContain("SIMD: Supported"); // hasWasm true → SIMD line present
    expect(content).toContain("Ray Tracing: Supported"); // hasWebGpu true → RT line present

    expect(log.getEvents()).toHaveLength(1);
    expect(log.getEvents()[0].type).toBe("benchmark_start");
    expect(log.getEvents()[0].timestamp).toBeInstanceOf(Date);
    expect(log.getEvents()[0].systemCapabilities.version).toBe("0.9.21");
    expect(log.getEvents()[0].resolution).toBe("1920x1080");
  });

  it("start() omits conditional capability lines when flags are false", () => {
    const log = new Log();
    log.start(makeCapabilities({ hasWasm: false, hasWebGpu: false }), "800x600");
    const content = log.getContent();
    expect(content).toContain("WebAssembly: Not Supported");
    expect(content).toContain("WebGPU: Not Supported");
    expect(content).not.toContain("SIMD:");
    expect(content).not.toContain("Threads:");
    expect(content).not.toContain("Ray Tracing:");
  });

  it("generateSessionId() produces unique, well-formed ids", () => {
    const log = new Log();
    const ids = new Set();
    for (let i = 0; i < 50; i++) ids.add(log.generateSessionId());
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^session_\d+_[0-9a-z]{1,9}$/);
    }
  });

  it("M12/A23 LIVING TEST: start() generates the session id twice — header and event ids diverge", () => {
    // Audit M12/A23: generateSessionId() is invoked once for the log header
    // and once for the benchmark_start event, so the two ids can never be
    // correlated. Deterministic proof: feed distinct Math.random() values.
    const randomSpy = vi.spyOn(Math, "random");
    randomSpy.mockReturnValueOnce(0.111111111).mockReturnValueOnce(0.999999999);

    const log = new Log();
    log.start(makeCapabilities(), "1920x1080");

    const headerMatch = log.getContent().match(/Session ID: (session_\d+_[0-9a-z]+)/);
    const eventSessionId = log.getEvents()[0].sessionId;
    expect(headerMatch).not.toBeNull();
    expect(eventSessionId).toMatch(/^session_\d+_[0-9a-z]+$/);
    expect(randomSpy).toHaveBeenCalledTimes(2);
    expect(headerMatch[1]).not.toBe(eventSessionId);
    // When M12 is fixed (single session id), invert the last assertion.
  });

  it("addEvent() records typed events with timestamps and default data", () => {
    const log = new Log();
    log.addEvent("phase_change", { phase: "max-q" });
    log.addEvent("custom");
    expect(log.getEvents()).toHaveLength(2);
    expect(log.getEvents()[0]).toMatchObject({
      type: "phase_change",
      data: { phase: "max-q" },
    });
    expect(log.getEvents()[0].timestamp).toBeInstanceOf(Date);
    expect(log.getEvents()[1].data).toEqual({});
  });

  it("addEvent() renders ERROR and WARNING sections into the content", () => {
    const log = new Log();
    log.addEvent("error", { type: "worker", message: "boom", stack: "at x" });
    log.addEvent("warning", { message: "careful" });
    const content = log.getContent();
    expect(content).toContain("--- ERROR ---");
    expect(content).toContain("Type: worker");
    expect(content).toContain("Message: boom");
    expect(content).toContain("Stack: at x");
    expect(content).toContain("--- WARNING ---");
    expect(content).toContain("Message: careful");
    // Non-error/warning events must not touch the content.
    const before = content;
    log.addEvent("phase_change", { phase: "gauntlet" });
    expect(log.getContent()).toBe(before);
  });

  it("addStage() formats stage data (incl. optional metrics) and records stage_complete", () => {
    const log = new Log();
    log.addStage({
      name: "CPU Gauntlet",
      particles: 120000,
      quality: "high",
      avgFps: 59.94,
      avgCpuTime: 12.5,
      duration: 10000,
      detailedMetrics: { minFps: 30.1, fpsStdDev: 5.5 },
    });
    const content = log.getContent();
    expect(content).toContain("--- Stage: CPU Gauntlet ---");
    expect(content).toContain("Particles: 120000");
    expect(content).toContain("Physics Quality: high");
    expect(content).toContain("Avg. FPS: 59.9");
    expect(content).toContain("Avg. CPU Time: 12.50ms");
    expect(content).toContain("Duration: 10000.00ms");
    expect(content).toContain("Min FPS: 30.1");
    expect(content).toContain("Max FPS: N/A"); // optional field missing → N/A
    expect(content).toContain("FPS Std Dev: 5.50");

    expect(log.benchmarkStages).toHaveLength(1);
    expect(log.benchmarkStages[0].data.name).toBe("CPU Gauntlet");
    const stageEvents = log.getEvents().filter((e) => e.type === "stage_complete");
    expect(stageEvents).toHaveLength(1);
    expect(stageEvents[0].stageName).toBe("CPU Gauntlet");
  });

  it("addDetailedMetrics() stores metrics and records a detailed_metrics event", () => {
    const log = new Log();
    log.addDetailedMetrics("cpu", { minFps: 1, maxFps: 2 });
    expect(log.detailedMetrics).toHaveLength(1);
    expect(log.detailedMetrics[0].stageName).toBe("cpu");
    expect(log.detailedMetrics[0].metrics).toEqual({ minFps: 1, maxFps: 2 });
    expect(log.detailedMetrics[0].timestamp).toBeInstanceOf(Date);
    expect(log.getEvents()[0].type).toBe("detailed_metrics");
    expect(log.getEvents()[0].stageName).toBe("cpu");
  });

  it("calculateMetricsStats() returns null for empty input and correct stats otherwise", () => {
    const log = new Log();
    expect(log.calculateMetricsStats([])).toBeNull();
    expect(log.calculateMetricsStats(null)).toBeNull();
    expect(log.calculateMetricsStats(undefined)).toBeNull();

    // Classic population-stddev fixture: mean 5, variance 4.
    const stats = log.calculateMetricsStats([2, 4, 4, 4, 5, 5, 7, 9]);
    expect(stats.min).toBe(2);
    expect(stats.max).toBe(9);
    expect(stats.avg).toBe(5);
    expect(stats.stdDev).toBeCloseTo(2, 10);
  });

  it("complete() records the final score, duration, and a benchmark_complete event", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const log = new Log();
      log.start(makeCapabilities(), "1920x1080");
      vi.advanceTimersByTime(5000);
      log.complete(12345);

      expect(log.endTime).toBeInstanceOf(Date);
      expect(log.getDuration()).toBe(5000);
      const content = log.getContent();
      expect(content).toContain("--- FINAL SCORE ---");
      expect(content).toContain("12345");
      expect(content).toContain("Total Duration: 5.00 seconds");

      const completes = log.getEvents().filter((e) => e.type === "benchmark_complete");
      expect(completes).toHaveLength(1);
      expect(completes[0].score).toBe(12345);
      expect(completes[0].duration).toBe(5000);
      expect(completes[0].timestamp).toBeInstanceOf(Date);
    } finally {
      vi.useRealTimers();
    }
  });

  it("H4/A13 LIVING TEST: complete() is not idempotent — a second call duplicates sections and events", () => {
    // Audit H4/A13: the invalid-run path in main.js invokes complete()
    // twice; Log offers no guard, so downloaded logs get duplicate FINAL
    // SCORE sections and benchmark_complete events. This test locks the
    // current (buggy) behavior in; invert/replace when the fix lands.
    const log = new Log();
    log.start(makeCapabilities(), "1920x1080");
    log.complete(100);
    log.complete(200); // second terminal call — the H4 scenario

    const completes = log.getEvents().filter((e) => e.type === "benchmark_complete");
    expect(completes).toHaveLength(2);
    expect(completes[1].score).toBe(200);
    const sections = log.getContent().match(/--- FINAL SCORE ---/g) || [];
    expect(sections).toHaveLength(2);
  });

  it("download() creates a blob URL, clicks a timestamped anchor, cleans up, and logs the event", async () => {
    const log = new Log();
    log.content = "benchmark output";

    const createSpy = vi.fn(() => "blob:mock");
    const revokeSpy = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createSpy;
    URL.revokeObjectURL = revokeSpy;
    // Neutralize jsdom navigation on anchor click; we only assert wiring.
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const appendSpy = vi.spyOn(document.body, "appendChild");

    try {
      log.download();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }

    expect(createSpy).toHaveBeenCalledTimes(1);
    const blob = createSpy.mock.calls[0][0];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("text/plain");
    await expect(blob.text()).resolves.toBe("benchmark output");

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(appendSpy).toHaveBeenCalledTimes(1);
    const anchor = appendSpy.mock.calls[0][0];
    expect(anchor.href).toBe("blob:mock");
    expect(anchor.download).toMatch(
      /^nebula-benchmark-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.log$/
    );
    expect(document.body.contains(anchor)).toBe(false); // cleaned up
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock");

    const events = log.getEvents();
    expect(events[events.length - 1].type).toBe("log_downloaded");
  });
});