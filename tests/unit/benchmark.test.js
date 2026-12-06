// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

// The memory stage is integrated in BenchmarkController, but the real
// runMemoryBenchmark allocates ~192 MB — far too heavy for a unit test.
// Mock the module (keeping the real MEMORY_BENCHMARK_DEFAULTS) so the
// controller's stage wiring can be exercised deterministically.
vi.mock("../../src/core/memoryBenchmark.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runMemoryBenchmark: vi.fn(),
  };
});

import { BenchmarkController, State } from "../../src/core/benchmark.js";
import { runMemoryBenchmark } from "../../src/core/memoryBenchmark.js";

// Integration tests for the memory bandwidth stage (MEM-BENCH-01):
// State enum, results shape, stage routing, isolation calls, logging,
// cancellation guards, and the score-formula-unchanged guarantee.

const MB = 1024 * 1024;

function fakeMemoryResult(overrides = {}) {
  return {
    completed: true,
    aborted: false,
    seed: 999,
    bufferSizeBytes: 64 * MB,
    latencyArrayBytes: 64 * MB,
    durationMs: 1234.5,
    checksum: 42,
    bandwidth: {
      iterations: 5,
      warmupPasses: 1,
      bytesPerCopyPass: 128 * MB,
      bytesPerStreamPass: 64 * MB,
      copy: {
        gbs: 25.5,
        stdDevGbs: 1.2,
        minGbs: 24,
        maxGbs: 27,
        samples: [25, 26, 25.5, 26, 25],
      },
      read: {
        gbs: 15.25,
        stdDevGbs: 0.5,
        minGbs: 14.5,
        maxGbs: 16,
        samples: [15, 15.5, 15, 15.5, 15.25],
      },
      write: {
        gbs: 18.75,
        stdDevGbs: 0.8,
        minGbs: 18,
        maxGbs: 20,
        samples: [18.5, 19, 18.75, 19, 18.5],
      },
    },
    latency: {
      iterations: 3,
      ns: 88.5,
      stdDevNs: 4.2,
      minNs: 84,
      maxNs: 92,
      samples: [88, 89, 88.5],
      arrayElements: 16777216,
    },
    ...overrides,
  };
}

function makeController() {
  const c = new BenchmarkController();
  c.log = {
    addStage: vi.fn(),
    addEvent: vi.fn(),
    calculateMetricsStats: vi.fn(() => null),
    complete: vi.fn(),
  };
  c.logMessage = vi.fn();
  c.onStateChange = vi.fn(async () => {});
  c.sceneElements = null;
  c.systemCapabilities = { memory: 16 };
  return c;
}

describe("benchmark.js — memory stage integration", () => {
  beforeEach(() => {
    runMemoryBenchmark.mockReset();
  });

  it("exposes GAUNTLET_MEMORY as a distinct state alongside the enum", () => {
    const values = Object.values(State);
    expect(new Set(values).size).toBe(values.length); // all distinct
    expect(State.GAUNTLET_MEMORY).toBeDefined();
    expect(State.GAUNTLET_MEMORY).not.toBe(State.GAUNTLET_COMBINED);
    expect(State.GAUNTLET_MEMORY).not.toBe(State.COMPLETE);
  });

  it("reset() seeds a zeroed, not-completed memory result block", () => {
    const c = new BenchmarkController();
    expect(c.results.memory).toMatchObject({
      completed: false,
      copyGbs: 0,
      readGbs: 0,
      writeGbs: 0,
      latencyNs: 0,
      iterations: 0,
      latencyIterations: 0,
    });
    expect(c.systemCapabilities).toBeNull();
  });

  it("getStatus() numbers the run as five stages and labels the memory stage", () => {
    const c = new BenchmarkController();
    c.state = State.MAX_Q_SEARCH;
    expect(c.getStatus()).toContain("(1/5)");
    c.state = State.GAUNTLET_GPU;
    expect(c.getStatus()).toContain("(2/5)");
    c.state = State.GAUNTLET_CPU;
    expect(c.getStatus()).toContain("(3/5)");
    c.state = State.GAUNTLET_COMBINED;
    expect(c.getStatus()).toContain("(4/5)");
    c.state = State.GAUNTLET_MEMORY;
    const status = c.getStatus();
    expect(status).toContain("Memory Bandwidth Test");
    expect(status).toContain("(5/5)");
    // The memory stage runs fixed iterations, not a wall-clock window:
    // no time-left counter.
    expect(status).not.toContain("Time left");
  });

  it("completion status appends the memory summary line only when completed", () => {
    const c = new BenchmarkController();
    c.state = State.COMPLETE;
    c.results.finalScore = 12345;

    let status = c.getStatus();
    expect(status).toContain("Final Score: <strong>12345</strong>");
    expect(status).not.toContain("memory-result"); // not completed → no line

    c.results.memory = {
      ...c.results.memory,
      completed: true,
      copyGbs: 25.5,
      readGbs: 15.25,
      writeGbs: 18.75,
      latencyNs: 90,
    };
    status = c.getStatus();
    expect(status).toContain("memory-result");
    expect(status).toContain("25.5 GB/s copy");
    expect(status).toContain("15.3 GB/s read"); // (15.25).toFixed(1) → tie rounds up
    expect(status).toContain("18.8 GB/s write"); // (18.75).toFixed(1) → tie rounds up
    expect(status).toContain("90 ns latency");
  });

  it("update() does not advance or evaluate the self-managed memory stage", () => {
    const c = new BenchmarkController();
    c.state = State.GAUNTLET_MEMORY;
    c.stageStartTime = 0;
    c.update(1e9); // far beyond any stage duration
    expect(c.state).toBe(State.GAUNTLET_MEMORY);
  });

  it("combined-stage evaluation routes to the memory test instead of completing", () => {
    const c = makeController();
    c.state = State.GAUNTLET_COMBINED;
    c.maxQValue = 50000;
    c.metrics = { fps: new Array(70).fill(60), gpu: [], cpu: [] };
    const memorySpy = vi.fn();
    const completeSpy = vi.fn();
    c.runMemoryTest = memorySpy;
    c.complete = completeSpy;

    c.evaluateStage();

    expect(memorySpy).toHaveBeenCalledTimes(1);
    expect(completeSpy).not.toHaveBeenCalled();
    expect(c.results.combined.avgFps).toBe(60); // trimmed mean of 70×60
    expect(c.log.addStage).toHaveBeenCalledWith(expect.objectContaining({ name: "Combined" }));
  });

  it("runMemoryTest() records results, logs the stage, and completes", async () => {
    const c = makeController();
    // Capture the controller state DURING the benchmark: the abort guard
    // must report "keep going" while the stage is active (after the run
    // completes, state is COMPLETE and the same closure returns true).
    let stateDuringBench = null;
    runMemoryBenchmark.mockImplementationOnce(async (options) => {
      stateDuringBench = c.state;
      expect(options.shouldAbort()).toBe(false);
      return fakeMemoryResult();
    });
    // Pre-seed gauntlet results so the score formula is observable:
    // (1/10)*50000 + (1/20)*50000 + 60*10 = 5000 + 2500 + 600 = 8100.
    c.results.gpu.avgGpuTime = 10;
    c.results.cpu.avgCpuTime = 20;
    c.results.combined.avgFps = 60;

    await c.runMemoryTest();

    expect(runMemoryBenchmark).toHaveBeenCalledTimes(1);
    expect(c.state).toBe(State.COMPLETE);
    expect(stateDuringBench).toBe(State.GAUNTLET_MEMORY);

    expect(c.results.memory).toMatchObject({
      completed: true,
      copyGbs: 25.5,
      readGbs: 15.25,
      writeGbs: 18.75,
      latencyNs: 88.5,
      copyStdDevGbs: 1.2,
      latencyStdDevNs: 4.2,
      iterations: 5,
      latencyIterations: 3,
      bufferSizeMb: 64,
      latencyArrayMb: 64,
      durationMs: 1234.5,
    });

    // Isolation: physics driven to zero particles via the state-change
    // callback (worker-confirmed path), at simple quality / baseline mass.
    const zeroCalls = c.onStateChange.mock.calls.filter(([s]) => s.particleCount === 0);
    expect(zeroCalls.length).toBeGreaterThanOrEqual(1);
    expect(zeroCalls[0][0]).toMatchObject({ quality: "simple", bhMass: 400000 });

    // The benchmark received the controller's abort guard + progress hook
    // (guard behavior itself is asserted inside the mock above, while the
    // stage is still active).
    const benchOptions = runMemoryBenchmark.mock.calls[0][0];
    expect(typeof benchOptions.shouldAbort).toBe("function");
    expect(typeof benchOptions.onProgress).toBe("function");
    // Device-memory scaling applied (16 GB report → full defaults).
    expect(benchOptions.bufferSizeBytes).toBe(64 * MB);

    // Stage logged with the memory fields.
    const memStage = c.log.addStage.mock.calls
      .map(([s]) => s)
      .find((s) => s.name === "Memory Bandwidth");
    expect(memStage).toBeDefined();
    expect(memStage).toMatchObject({
      particles: 0,
      quality: "simple",
      copyGbs: 25.5,
      readGbs: 15.25,
      writeGbs: 18.75,
      latencyNs: 88.5,
      duration: 1234.5,
    });

    // Score formula UNCHANGED by the memory stage (stability-first rule):
    // gauntlet-only inputs still produce the same final score.
    expect(c.results.finalScore).toBe(8100);
    expect(c.log.complete).toHaveBeenCalledWith(8100);
  });

  it("runMemoryTest() records failure and still completes when the benchmark throws", async () => {
    runMemoryBenchmark.mockRejectedValueOnce(new RangeError("Array buffer allocation failed"));
    const c = makeController();

    await c.runMemoryTest();

    // Failure recorded, memory results stay zeroed, run NOT invalidated.
    expect(c.results.memory.completed).toBe(false);
    expect(c.results.memory.copyGbs).toBe(0);
    expect(c.log.addStage).not.toHaveBeenCalled();
    expect(c.logMessage).toHaveBeenCalledWith(
      expect.stringContaining("Memory Test failed"),
      "danger"
    );
    expect(c.log.addEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ type: "memory_benchmark" })
    );
    expect(c.state).toBe(State.COMPLETE);
  });

  it("runMemoryTest() bails out when cancelled mid-stage (no complete())", async () => {
    const c = makeController();
    const completeSpy = vi.fn();
    c.complete = completeSpy;
    runMemoryBenchmark.mockImplementationOnce(async (options) => {
      // Simulate cancel() landing while the benchmark is running.
      c.state = State.IDLE;
      // The guard the module polls must now report "abort".
      expect(options.shouldAbort()).toBe(true);
      return { completed: false, aborted: true };
    });

    await c.runMemoryTest();

    expect(completeSpy).not.toHaveBeenCalled();
    expect(c.state).toBe(State.IDLE);
    expect(c.results.memory.completed).toBe(false);
  });

  it("memoryBenchmarkOptions() scales the working set for low-memory devices", () => {
    const c = new BenchmarkController();
    const full = c.memoryBenchmarkOptions(16);
    expect(full.bufferSizeBytes).toBe(64 * MB);
    expect(full.latencyArrayBytes).toBe(64 * MB);

    const mid = c.memoryBenchmarkOptions(4);
    expect(mid.bufferSizeBytes).toBe(32 * MB);
    expect(mid.latencyArrayBytes).toBe(32 * MB);

    const low = c.memoryBenchmarkOptions(2);
    expect(low.bufferSizeBytes).toBe(16 * MB);
    expect(low.latencyArrayBytes).toBe(16 * MB);

    // Unknown deviceMemory (non-Chromium engines) → full defaults.
    const unknown = c.memoryBenchmarkOptions(undefined);
    expect(unknown.bufferSizeBytes).toBe(64 * MB);
    expect(unknown.latencyArrayBytes).toBe(64 * MB);
  });
});