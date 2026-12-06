import { describe, it, expect } from "vitest";
import {
  runMemoryBenchmark,
  MEMORY_BENCHMARK_DEFAULTS,
  buildPointerChase,
  verifyChaseLayout,
  mulberry32,
  trimmedMean,
  populationStdDev,
} from "../../src/core/memoryBenchmark.js";

// Unit tests for the memory bandwidth/latency microbenchmark (MEM-BENCH-01,
// feature plan §5.1 / roadmap 1.3). Runs in the default `node` environment:
// the module is pure main-thread JS (TypedArrays + performance.now +
// setTimeout), no DOM involved. Real timings are used — assertions are
// sanity bounds, not exact values, so the suite is stable on any machine.

const MB = 1024 * 1024;

describe("memoryBenchmark — pure helpers", () => {
  it("exports defaults meeting the >=100 MB working-set design requirement", () => {
    expect(MEMORY_BENCHMARK_DEFAULTS.bufferSizeBytes).toBe(64 * MB);
    expect(MEMORY_BENCHMARK_DEFAULTS.latencyArrayBytes).toBe(64 * MB);
    expect(MEMORY_BENCHMARK_DEFAULTS.bandwidthIterations).toBeGreaterThanOrEqual(3);
    expect(MEMORY_BENCHMARK_DEFAULTS.latencyIterations).toBeGreaterThanOrEqual(2);
    const workingSet =
      2 * MEMORY_BENCHMARK_DEFAULTS.bufferSizeBytes + MEMORY_BENCHMARK_DEFAULTS.latencyArrayBytes;
    expect(workingSet).toBeGreaterThanOrEqual(100 * MB);
    expect(Object.isFrozen(MEMORY_BENCHMARK_DEFAULTS)).toBe(true);
  });

  it("mulberry32 is deterministic per seed, varies across seeds, stays in [0,1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const c = mulberry32(43);
    const seqA = [a(), a(), a()];
    const seqB = [b(), b(), b()];
    const seqC = [c(), c(), c()];
    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqC);
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it("buildPointerChase builds a deterministic single-cycle permutation", () => {
    const n = 1000;
    const chase = buildPointerChase(n, mulberry32(7));
    expect(chase).toBeInstanceOf(Int32Array);
    expect(chase.length).toBe(n);

    // Permutation: every index is targeted exactly once.
    const seen = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      expect(chase[i]).toBeGreaterThanOrEqual(0);
      expect(chase[i]).toBeLessThan(n);
      expect(seen[chase[i]]).toBe(0);
      seen[chase[i]] = 1;
    }

    // Single cycle: chasing from 0 visits EVERY element within n hops
    // (no short-cycle bias, full working-set coverage).
    let idx = 0;
    const visited = new Uint8Array(n);
    for (let hop = 0; hop < n; hop++) {
      idx = chase[idx];
      visited[idx] = 1;
    }
    expect(visited.reduce((acc, v) => acc + v, 0)).toBe(n);

    // Same seed → identical layout; different seed → different layout.
    expect(Array.from(buildPointerChase(n, mulberry32(7)))).toEqual(Array.from(chase));
    expect(Array.from(buildPointerChase(n, mulberry32(8)))).not.toEqual(Array.from(chase));
  });

  it("buildPointerChase rejects invalid sizes", () => {
    expect(() => buildPointerChase(1, mulberry32(1))).toThrow(RangeError);
    expect(() => buildPointerChase(0, mulberry32(1))).toThrow(RangeError);
    expect(() => buildPointerChase(2.5, mulberry32(1))).toThrow(RangeError);
    expect(() => buildPointerChase(NaN, mulberry32(1))).toThrow(RangeError);
  });

  it("buildPointerChase fills an injected target array in place", () => {
    const n = 512;
    const target = new Int32Array(n);
    const returned = buildPointerChase(n, mulberry32(3), target);
    expect(returned).toBe(target); // same reference, filled in place

    // Same structural guarantees as the allocating form: permutation +
    // single cycle.
    const seen = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      expect(target[i]).toBeGreaterThanOrEqual(0);
      expect(target[i]).toBeLessThan(n);
      expect(seen[target[i]]).toBe(0);
      seen[target[i]] = 1;
    }
    let idx = 0;
    const visited = new Uint8Array(n);
    for (let hop = 0; hop < n; hop++) {
      idx = target[idx];
      visited[idx] = 1;
    }
    expect(visited.reduce((acc, v) => acc + v, 0)).toBe(n);
  });

  it("buildPointerChase rejects mismatched targets", () => {
    expect(() => buildPointerChase(64, mulberry32(1), new Int32Array(63))).toThrow(RangeError);
    expect(() => buildPointerChase(64, mulberry32(1), new Uint32Array(64))).toThrow(RangeError);
    expect(() => buildPointerChase(64, mulberry32(1), [])).toThrow(RangeError);
    expect(() => buildPointerChase(64, mulberry32(1), null)).not.toThrow(); // null = allocate
  });

  it("verifyChaseLayout accepts real layouts and rejects degenerate ones", () => {
    const n = 4096;
    const chase = buildPointerChase(n, mulberry32(11));

    // Real single-cycle layout: every position distinct within the window.
    expect(verifyChaseLayout(chase, 1024)).toBe(1024);
    expect(verifyChaseLayout(chase, n - 1)).toBe(n - 1);

    // Zero-filled array (the unwired-layout bug class): 1-cycle self-loop.
    expect(() => verifyChaseLayout(new Int32Array(n), 1024)).toThrow(/degenerate/);

    // Short-cycle array (i → (i+1) % 64): cycle length 64 < 1024 hops.
    const shortCycle = new Int32Array(n);
    for (let i = 0; i < n; i++) shortCycle[i] = (i + 1) % 64;
    expect(() => verifyChaseLayout(shortCycle, 1024)).toThrow(/degenerate/);

    // Argument validation.
    expect(() => verifyChaseLayout(chase, 0)).toThrow(RangeError);
    expect(() => verifyChaseLayout(chase, n)).toThrow(RangeError); // > length - 1
    expect(() => verifyChaseLayout([], 1)).toThrow(RangeError);
  });

  it("trimmedMean mirrors the controller's 15%-trim semantics", () => {
    expect(trimmedMean([])).toBe(0);
    expect(trimmedMean([5, 7])).toBe(6); // < 20 samples → plain mean
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    // Trim 15 from each end → mean of 16..85 = 50.5
    expect(trimmedMean(hundred)).toBeCloseTo(50.5, 10);
  });

  it("populationStdDev matches the classic fixture", () => {
    expect(populationStdDev([])).toBe(0);
    expect(populationStdDev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2, 10);
  });
});

describe("memoryBenchmark — runMemoryBenchmark", () => {
  // Small buffers keep the suite fast (the real stage uses 64 MB buffers);
  // shortened latency windows keep it quick without changing semantics.
  const SMALL = {
    bufferSizeBytes: MB,
    latencyArrayBytes: MB,
    bandwidthIterations: 3,
    bandwidthWarmupPasses: 1,
    latencyIterations: 2,
    latencyWarmupHops: 1 << 16,
    latencyMinDurationMs: 20,
    latencyMaxDurationMs: 200,
    latencyChunkHops: 4096,
    seed: 1234,
  };

  it("measures positive bandwidth and latency in the documented shape", async () => {
    const r = await runMemoryBenchmark({ ...SMALL });

    expect(r.completed).toBe(true);
    expect(r.aborted).toBe(false);
    expect(r.seed).toBe(1234);
    expect(r.bufferSizeBytes).toBe(MB);
    expect(r.latencyArrayBytes).toBe(MB);
    expect(r.durationMs).toBeGreaterThan(0);
    // Consumed checksum proves the read passes actually executed.
    expect(Number.isFinite(r.checksum)).toBe(true);

    for (const m of [r.bandwidth.copy, r.bandwidth.read, r.bandwidth.write]) {
      expect(Number.isFinite(m.gbs)).toBe(true);
      expect(m.gbs).toBeGreaterThan(0);
      expect(m.minGbs).toBeGreaterThan(0);
      expect(m.gbs).toBeGreaterThanOrEqual(m.minGbs);
      expect(m.gbs).toBeLessThanOrEqual(m.maxGbs);
      expect(m.stdDevGbs).toBeGreaterThanOrEqual(0);
      expect(m.samples).toHaveLength(SMALL.bandwidthIterations);
    }
    // Sanity ceiling: no JS-visible path beats 10 TB/s.
    expect(r.bandwidth.copy.gbs).toBeLessThan(10000);
    expect(r.bandwidth.bytesPerCopyPass).toBe(2 * MB);
    expect(r.bandwidth.bytesPerStreamPass).toBe(MB);

    expect(r.latency.ns).toBeGreaterThan(0);
    expect(r.latency.ns).toBeLessThan(1e6); // absurd bound: 1 ms per hop
    expect(r.latency.minNs).toBeGreaterThan(0);
    expect(r.latency.ns).toBeGreaterThanOrEqual(r.latency.minNs);
    expect(r.latency.ns).toBeLessThanOrEqual(r.latency.maxNs);
    expect(r.latency.samples).toHaveLength(SMALL.latencyIterations);
    expect(r.latency.arrayElements).toBe(MB / 4);
  });

  it("scales the working set down to maxTotalBytes", async () => {
    const r = await runMemoryBenchmark({
      ...SMALL,
      bufferSizeBytes: 8 * MB,
      latencyArrayBytes: 8 * MB,
      maxTotalBytes: 6 * MB,
    });
    expect(r.completed).toBe(true);
    // Factor 6/24 = 0.25 applied to both buffer sizes.
    expect(r.bufferSizeBytes).toBe(2 * MB);
    expect(r.latencyArrayBytes).toBe(2 * MB);
    expect(2 * r.bufferSizeBytes + r.latencyArrayBytes).toBeLessThanOrEqual(6 * MB);
  });

  it("discards a meaningless cap that would fall below the honored minimum", async () => {
    const r = await runMemoryBenchmark({
      ...SMALL,
      maxTotalBytes: 3 * 1024, // would scale everything under MIN_BUFFER_BYTES
    });
    expect(r.completed).toBe(true);
    expect(r.bufferSizeBytes).toBe(MB); // cap discarded, originals kept
    expect(r.latencyArrayBytes).toBe(MB);
  });

  it("halves buffers and retries on RangeError (allocation fallback)", async () => {
    // Factory refusing allocations above 2 MB, mimicking a memory-
    // constrained tab. 8 MB → 4 MB → 2 MB: two retries, then success.
    const refuseAbove = (maxBytes, Ctor) => (n) => {
      if (n * 4 > maxBytes) throw new RangeError("Array buffer allocation failed");
      return new Ctor(n);
    };
    const r = await runMemoryBenchmark({
      ...SMALL,
      bufferSizeBytes: 8 * MB,
      latencyArrayBytes: 8 * MB,
      createFloat32Array: refuseAbove(2 * MB, Float32Array),
      createInt32Array: refuseAbove(2 * MB, Int32Array),
    });
    expect(r.completed).toBe(true);
    expect(r.bufferSizeBytes).toBe(2 * MB);
    expect(r.latencyArrayBytes).toBe(2 * MB);
  });

  it("propagates non-allocation errors without retrying", async () => {
    const boom = () => {
      throw new TypeError("factory exploded");
    };
    await expect(
      runMemoryBenchmark({ ...SMALL, createFloat32Array: boom, createInt32Array: boom })
    ).rejects.toThrow(TypeError);
  });

  it("rejects after exhausting allocation retries", async () => {
    const alwaysFail = () => {
      throw new RangeError("Array buffer allocation failed");
    };
    await expect(
      runMemoryBenchmark({
        ...SMALL,
        createFloat32Array: alwaysFail,
        createInt32Array: alwaysFail,
      })
    ).rejects.toThrow(RangeError);
  });

  it("aborts cooperatively via shouldAbort between iterations", async () => {
    let checks = 0;
    const r = await runMemoryBenchmark({
      ...SMALL,
      shouldAbort: () => ++checks > 1, // first iteration runs, second aborts
    });
    expect(r.aborted).toBe(true);
    expect(r.completed).toBe(false);
    expect(r.bandwidth).toBeNull(); // aborted before the phase completed
    expect(r.latency).toBeNull();
    expect(r.durationMs).toBeGreaterThan(0);
  });

  it("emits onProgress callbacks per phase, bandwidth fully preceding latency", async () => {
    const calls = [];
    await runMemoryBenchmark({
      ...SMALL,
      onProgress: (phase, iteration) => calls.push([phase, iteration]),
    });
    expect(calls).toContainEqual(["bandwidth", 0]);
    expect(calls).toContainEqual(["bandwidth", SMALL.bandwidthIterations]);
    expect(calls).toContainEqual(["latency", 0]);
    expect(calls).toContainEqual(["latency", SMALL.latencyIterations]);
    const firstLatency = calls.findIndex(([p]) => p === "latency");
    const lastBandwidth = calls.map(([p]) => p).lastIndexOf("bandwidth");
    expect(firstLatency).toBeGreaterThan(lastBandwidth);
  });
});
