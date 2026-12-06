// Memory bandwidth + random-access latency microbenchmark.
//
// Feature origin: feature_expansion_plan.md §5.1 "Memory bandwidth" and
// roadmap item 1.3 — the only benchmark type that needs NO privileged APIs
// (performance.memory is size-only and Chromium-quantized; raw bandwidth
// is measurable with plain TypedArrays).
//
// Design (see work/audit/memory_benchmark.md for the full rationale):
//
//  1. Sequential BANDWIDTH — three streaming passes over large Float32Array
//     buffers, repeated for stability:
//       copy : dst.set(src)            — engine memcpy path; counts
//                                        read+write bytes (the headline
//                                        "copy bandwidth" number).
//       read : sum accumulation loop   — read-only stream; the checksum is
//                                        returned/consumed so the pass
//                                        cannot be dead-code-eliminated.
//       write: dst.fill(varying value) — write-only stream; the fill value
//                                        varies per iteration so the engine
//                                        cannot cache a constant pattern.
//     Per-pass GB/s = bytesMoved / elapsed. Buffers default to 64 MB each
//     (128 MB streamed per copy pass), comfortably above any consumer
//     CPU's last-level cache, so the measurement reflects DRAM traffic.
//
//  2. Random-access LATENCY — a pointer chase over an Int32Array holding a
//     single-cycle random permutation of [0..N). Every hop is a dependent
//     load whose address is unpredictable, so hardware prefetchers cannot
//     linearize the stream and each access pays real cache-miss latency.
//     The layout is built in place at stage start and VERIFIED
//     (verifyChaseLayout) before any timed chase: a zero-filled or
//     short-cycle array would silently measure L1 self-load speed (~1
//     ns/hop) instead of memory latency — a real bug caught by the
//     production-size smoke test before ship (see
//     work/audit/memory_benchmark.md §Findings). Timed iterations are
//     chunked (fixed hop counts) with the clock checked between chunks,
//     bounded by min/max duration.
//
//  3. Stability — every metric runs multiple iterations (default 5 for
//     bandwidth, 3 for latency) plus discarded warm-up passes; results are
//     reported as trimmed means (same 15% semantics as benchmark.js) with
//     min/max/stdDev of the raw samples for surfacing.
//
// Isolation contract: this module is pure main-thread JS. It never touches
// the DOM, the renderer, or the physics worker. The BenchmarkController
// drives particle count to 0 and minimizes the scene before calling in, so
// nothing else competes for memory bandwidth. Between iterations it yields
// to the event loop (setTimeout 0) so the UI stays responsive; the
// synchronous measurement passes themselves are short (<100 ms each at
// default sizes) and naturally stall rAF while running, which is desirable
// for measurement purity.
//
// Cancellation: callers pass `shouldAbort`; it is polled between phases
// and iterations so a cancelled benchmark stops promptly instead of
// burning seconds of pointless work.

const MB = 1024 * 1024;

export const MEMORY_BENCHMARK_DEFAULTS = Object.freeze({
  // Sequential working set: one source + one destination buffer.
  // 2 × 64 MB = 128 MB streamed per copy pass (> any consumer LLC).
  bufferSizeBytes: 64 * MB,
  // Pointer-chase working set (Int32Array); 64 MB likewise exceeds LLC.
  latencyArrayBytes: 64 * MB,
  // Stability: repeated passes with discarded warm-up.
  bandwidthIterations: 5,
  bandwidthWarmupPasses: 1,
  latencyIterations: 3,
  // Warm-up chase hops: primes the JIT and touches essentially every 4 KB
  // page (1M random draws over ≥16K pages cover all of them with high
  // probability), so timed iterations measure latency, not page faults.
  latencyWarmupHops: 1 << 20,
  latencyMinDurationMs: 150,
  latencyMaxDurationMs: 1000,
  latencyChunkHops: 1 << 16,
  // Best-effort cap on the total working set (2×buffer + chase). The
  // BenchmarkController scales buffer sizes down for low-memory devices
  // instead; this is an additional safety valve. Infinity = no cap.
  maxTotalBytes: Infinity,
});

// Smallest buffer size honored after scaling/halving (1024 Float32/Int32
// elements — still a meaningful microbenchmark, and keeps tests fast).
const MIN_BUFFER_BYTES = 4096;

function nowMs() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

function yieldToBrowser() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Deterministic PRNG (mulberry32): stable across engines, seedable for
// reproducible pointer-chase layouts in tests.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Build a single-cycle random permutation for the pointer chase.
//
// The Fisher–Yates shuffle makes every hop's target address unpredictable
// (prefetcher-resistant); the relink step `chase[order[i]] = order[(i+1)%N]`
// guarantees ONE Hamiltonian cycle over all N elements, so a chase from any
// start visits the entire working set exactly once per N hops — no short-
// cycle bias, no partial coverage.
//
// `target` (optional) is a pre-allocated Int32Array of exactly
// elementCount length to fill in place — used by runMemoryBenchmark so the
// chase buffer is built without a second full-size allocation. The internal
// `order` workspace is always allocated and released with the call.
export function buildPointerChase(elementCount, random, target = null) {
  if (!Number.isInteger(elementCount) || elementCount < 2) {
    throw new RangeError(
      `buildPointerChase: elementCount must be an integer >= 2, got ${elementCount}`
    );
  }
  let chase;
  if (target === null) {
    chase = new Int32Array(elementCount);
  } else {
    if (!(target instanceof Int32Array) || target.length !== elementCount) {
      throw new RangeError(
        "buildPointerChase: target must be an Int32Array of exactly elementCount length"
      );
    }
    chase = target;
  }
  const order = new Int32Array(elementCount);
  for (let i = 0; i < elementCount; i++) order[i] = i;
  for (let i = elementCount - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  for (let i = 0; i < elementCount; i++) {
    chase[order[i]] = order[(i + 1) % elementCount];
  }
  return chase;
}

// Verify a chase layout before timing: chase `hops` positions from index 0
// and require every position to be distinct. A single-cycle permutation of
// length N visits N distinct positions from any start, so any shortfall
// proves a degenerate layout — the zero-filled-array bug class (chase[i]=i
// self-loops / short cycles) that would silently measure L1 self-load speed
// (~1 ns/hop) instead of memory latency. Cost: `hops` loads + a Set — kept
// at one chunk (default 65536) so it is a few ms once per benchmark.
//
// Returns the distinct-visit count; throws Error on a degenerate layout,
// RangeError on invalid arguments.
export function verifyChaseLayout(chase, hops) {
  if (!(chase instanceof Int32Array)) {
    throw new RangeError("verifyChaseLayout: chase must be an Int32Array");
  }
  if (!Number.isInteger(hops) || hops < 1 || hops > chase.length - 1) {
    throw new RangeError(
      `verifyChaseLayout: hops must be an integer in [1, ${chase.length - 1}], got ${hops}`
    );
  }
  const seen = new Set();
  let idx = 0;
  for (let h = 0; h < hops; h++) {
    idx = chase[idx];
    seen.add(idx);
  }
  if (seen.size !== hops) {
    throw new Error(
      `pointer-chase layout verification failed: ${seen.size} distinct positions in ${hops} hops ` +
        `(degenerate cycle — a zero-filled or short-cycle chase would measure cache hits, not memory latency)`
    );
  }
  return seen.size;
}

// Same 15%-trim semantics as benchmark.js calculateTrimmedMean (kept local
// so this module stays dependency-free and unit-testable in isolation).
export function trimmedMean(values, trimPercentage = 0.15) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  if (values.length < 20) {
    return values.reduce((a, b) => a + b, 0) / values.length;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const trimCount = Math.floor(sorted.length * trimPercentage);
  const trimmed = sorted.slice(trimCount, sorted.length - trimCount);
  return trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
}

export function populationStdDev(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - avg) * (v - avg), 0) / values.length;
  return Math.sqrt(variance);
}

function toGbs(bytes, elapsedMs) {
  // Guard against zero/negative clock deltas (coarse timers, tiny buffers):
  // floor at 1 µs so a sample can never become Infinity.
  const safeMs = Math.max(elapsedMs, 0.001);
  return bytes / (safeMs / 1000) / 1e9;
}

function sanitizeBytes(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // Round down to a multiple of 4 (Float32Array/Int32Array element size).
  return Math.max(MIN_BUFFER_BYTES, Math.floor(n / 4) * 4);
}

function resolveOptions(options = {}) {
  const d = MEMORY_BENCHMARK_DEFAULTS;
  const opts = {
    bufferSizeBytes: sanitizeBytes(options.bufferSizeBytes, d.bufferSizeBytes),
    latencyArrayBytes: sanitizeBytes(options.latencyArrayBytes, d.latencyArrayBytes),
    bandwidthIterations: Math.max(
      1,
      Math.floor(options.bandwidthIterations ?? d.bandwidthIterations)
    ),
    bandwidthWarmupPasses: Math.max(
      0,
      Math.floor(options.bandwidthWarmupPasses ?? d.bandwidthWarmupPasses)
    ),
    latencyIterations: Math.max(1, Math.floor(options.latencyIterations ?? d.latencyIterations)),
    latencyWarmupHops: Math.max(16, Math.floor(options.latencyWarmupHops ?? d.latencyWarmupHops)),
    latencyMinDurationMs: Math.max(
      1,
      Number(options.latencyMinDurationMs) || d.latencyMinDurationMs
    ),
    latencyMaxDurationMs: Math.max(
      1,
      Number(options.latencyMaxDurationMs) || d.latencyMaxDurationMs
    ),
    latencyChunkHops: Math.max(64, Math.floor(options.latencyChunkHops ?? d.latencyChunkHops)),
    maxTotalBytes: Number.isFinite(options.maxTotalBytes)
      ? Number(options.maxTotalBytes)
      : d.maxTotalBytes,
  };

  // Best-effort working-set cap: scale both buffer sizes proportionally.
  // If the scaled result would fall below the honored minimum, the cap is
  // discarded (keeping a useless 4 KB "capped" buffer would be worse than
  // exceeding a meaningless cap).
  const workingSet = 2 * opts.bufferSizeBytes + opts.latencyArrayBytes;
  if (Number.isFinite(opts.maxTotalBytes) && workingSet > opts.maxTotalBytes) {
    const factor = opts.maxTotalBytes / workingSet;
    const scaledBuffer = Math.floor((opts.bufferSizeBytes * factor) / 4) * 4;
    const scaledLatency = Math.floor((opts.latencyArrayBytes * factor) / 4) * 4;
    if (scaledBuffer >= MIN_BUFFER_BYTES && scaledLatency >= MIN_BUFFER_BYTES) {
      opts.bufferSizeBytes = scaledBuffer;
      opts.latencyArrayBytes = scaledLatency;
    }
  }

  return opts;
}

// Allocate the benchmark buffers, halving sizes and retrying on RangeError
// (the error browsers throw when an allocation exceeds the tab's budget).
// Factories are injectable via the RAW options (resolveOptions whitelists
// only numeric settings, so the injection points are read from rawOptions).
function allocateBuffers(opts, rawOptions = {}) {
  const createFloat32Array = rawOptions.createFloat32Array || ((n) => new Float32Array(n));
  const createInt32Array = rawOptions.createInt32Array || ((n) => new Int32Array(n));

  let seqBytes = opts.bufferSizeBytes;
  let latBytes = opts.latencyArrayBytes;

  for (let attempt = 0; ; attempt++) {
    try {
      const src = createFloat32Array(seqBytes / 4);
      const dst = createFloat32Array(seqBytes / 4);
      const chase = createInt32Array(latBytes / 4);
      return { src, dst, chase, seqBytes, latBytes };
    } catch (err) {
      // Only allocation failures are retryable; anything else (TypeError
      // from an injected factory, etc.) propagates immediately. Halving is
      // MB-aligned and floored at MIN_BUFFER_BYTES, so the attempt cap (3
      // total) is what terminates the loop.
      if (!(err instanceof RangeError) || attempt >= 2) throw err;
      seqBytes = Math.max(MIN_BUFFER_BYTES, Math.floor(seqBytes / 2 / MB) * MB);
      latBytes = Math.max(MIN_BUFFER_BYTES, Math.floor(latBytes / 2 / MB) * MB);
    }
  }
}

// Deterministic finite pattern in [0, 1): keeps every value in the normal
// float range (no NaN/Inf/denormal hazards) and gives the read pass real
// data to chew on.
function fillSequential(arr) {
  for (let i = 0; i < arr.length; i++) {
    arr[i] = (i % 2048) / 2048;
  }
}

function readPass(src) {
  let sum = 0;
  for (let i = 0; i < src.length; i++) {
    sum += src[i];
  }
  return sum;
}

// One timed pointer-chase iteration: chunked dependent loads, clock checked
// between chunks, bounded by [latencyMinDurationMs, latencyMaxDurationMs].
// The final index is returned (consumed) so the loop cannot be eliminated.
// Precondition: `chase` holds a verified single-cycle layout (see
// verifyChaseLayout) — a degenerate layout would measure cache hits.
function chaseTimed(chase, opts) {
  let idx = 0; // single-cycle permutation → any start covers the full set
  const t0 = nowMs();
  let hops = 0;
  let dtMs;
  do {
    for (let c = 0; c < opts.latencyChunkHops; c++) {
      idx = chase[idx];
    }
    hops += opts.latencyChunkHops;
    dtMs = nowMs() - t0;
  } while (dtMs < opts.latencyMinDurationMs && dtMs < opts.latencyMaxDurationMs);
  return { latencyNs: (dtMs * 1e6) / hops, sink: idx };
}

function metricFromSamples(samples) {
  return {
    gbs: trimmedMean(samples),
    stdDevGbs: populationStdDev(samples),
    minGbs: Math.min(...samples),
    maxGbs: Math.max(...samples),
    samples: [...samples],
  };
}

/**
 * Run the full memory benchmark.
 *
 * @param {object} [options]
 * @param {number} [options.bufferSizeBytes]      per sequential buffer (default 64 MB)
 * @param {number} [options.latencyArrayBytes]    pointer-chase array (default 64 MB)
 * @param {number} [options.bandwidthIterations]  repeated bandwidth passes (default 5)
 * @param {number} [options.latencyIterations]    repeated chase iterations (default 3)
 * @param {number} [options.maxTotalBytes]        best-effort working-set cap
 * @param {number} [options.seed]                 PRNG seed (default: time-derived)
 * @param {Function} [options.shouldAbort]        polled between phases/iterations
 * @param {Function} [options.onProgress]         (phase, iteration) callback
 * @param {Function} [options.createFloat32Array] allocation injection (tests)
 * @param {Function} [options.createInt32Array]   allocation injection (tests)
 * @returns {Promise<object>} result with bandwidth/latency stats; see docs
 */
export async function runMemoryBenchmark(options = {}) {
  const opts = resolveOptions(options);
  const shouldAbort = typeof options.shouldAbort === "function" ? options.shouldAbort : () => false;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const seed = Number.isInteger(options.seed) ? options.seed : Date.now() & 0x7fffffff;

  const startMs = nowMs();
  const { src, dst, chase, seqBytes, latBytes } = allocateBuffers(opts, options);

  const result = {
    completed: false,
    aborted: false,
    seed,
    bufferSizeBytes: seqBytes,
    latencyArrayBytes: latBytes,
    bandwidth: null,
    latency: null,
    durationMs: 0,
  };

  try {
    fillSequential(src);

    // ---- Sequential bandwidth: copy / read / write ----
    const bytesCopy = seqBytes * 2; // one read + one write per pass
    const bytesStream = seqBytes; // one direction per pass
    const samples = { copy: [], read: [], write: [] };
    let checksumSink = 0; // consumed output: proves the read passes ran

    for (let w = 0; w < opts.bandwidthWarmupPasses; w++) {
      dst.set(src);
      checksumSink += readPass(src);
      dst.fill(w + 0.5);
    }

    onProgress("bandwidth", 0);
    for (let i = 0; i < opts.bandwidthIterations; i++) {
      if (shouldAbort()) {
        result.aborted = true;
        break;
      }
      onProgress("bandwidth", i + 1);

      // COPY — engine bulk-transfer path; counts read+write bytes.
      let t0 = nowMs();
      dst.set(src);
      samples.copy.push(toGbs(bytesCopy, nowMs() - t0));

      // READ — sum accumulation; checksum consumed below.
      t0 = nowMs();
      checksumSink += readPass(src);
      samples.read.push(toGbs(bytesStream, nowMs() - t0));

      // WRITE — fill with an iteration-varying pattern.
      t0 = nowMs();
      dst.fill(1 + i * 0.25);
      samples.write.push(toGbs(bytesStream, nowMs() - t0));

      await yieldToBrowser();
    }

    if (!result.aborted) {
      result.bandwidth = {
        iterations: opts.bandwidthIterations,
        warmupPasses: opts.bandwidthWarmupPasses,
        bytesPerCopyPass: bytesCopy,
        bytesPerStreamPass: bytesStream,
        copy: metricFromSamples(samples.copy),
        read: metricFromSamples(samples.read),
        write: metricFromSamples(samples.write),
        checksum: checksumSink, // finite proof the read passes executed
      };
    }

    // ---- Random-access latency: pointer chase ----
    if (!result.aborted) {
      onProgress("latency", 0);

      // Install the chase layout. allocateBuffers hands back a ZERO-FILLED
      // Int32Array — a zero-filled chase is a 1-cycle self-loop at index 0
      // (chase[0] = 0), which measures L1 self-load speed (~1 ns/hop) and
      // not memory latency at all. Build the single-cycle random permutation
      // in place, then verify the layout before any timed chase.
      buildPointerChase(chase.length, mulberry32(seed), chase);
      verifyChaseLayout(chase, Math.min(opts.latencyChunkHops, chase.length - 1));

      // Warm-up chase: JIT-compile the hop loop and prime every page so
      // timed iterations measure latency, not first-touch cost. Discarded.
      let warmIdx = 0;
      for (let h = 0; h < opts.latencyWarmupHops; h++) {
        warmIdx = chase[warmIdx];
      }
      checksumSink += warmIdx; // consume warm-up output too

      const latencySamples = [];
      for (let i = 0; i < opts.latencyIterations; i++) {
        if (shouldAbort()) {
          result.aborted = true;
          break;
        }
        onProgress("latency", i + 1);
        const sample = chaseTimed(chase, opts);
        latencySamples.push(sample.latencyNs);
        checksumSink += sample.sink;
        await yieldToBrowser();
      }

      if (!result.aborted && latencySamples.length > 0) {
        result.latency = {
          iterations: latencySamples.length,
          ns: trimmedMean(latencySamples),
          stdDevNs: populationStdDev(latencySamples),
          minNs: Math.min(...latencySamples),
          maxNs: Math.max(...latencySamples),
          samples: [...latencySamples],
          arrayElements: chase.length,
        };
      }
    }

    result.completed = !result.aborted && result.bandwidth !== null && result.latency !== null;
    result.checksum = checksumSink;
    result.durationMs = nowMs() - startMs;
  } finally {
    // src/dst/chase are closure-local; once this function returns they are
    // GC-eligible (the result holds only numbers/samples), so the ~192 MB
    // default working set is released after the stage.
  }

  return result;
}
