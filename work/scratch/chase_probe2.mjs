// Probe 2: bisect WHY chaseTimed measures 1.2ns while the probe's loop
// measures 48ns on the same 64MB single-cycle chase.
// Run: node work/scratch/chase_probe2.mjs
import { buildPointerChase, mulberry32 } from "../../src/core/memoryBenchmark.js";

const MB = 1024 * 1024;
const n = (64 * MB) / 4;
const chase = buildPointerChase(n, mulberry32(987654321));

function timeIt(label, fn) {
  fn(); // warm
  const t0 = performance.now();
  const hops = fn();
  const dt = performance.now() - t0;
  console.log(`${label}: ${(dt * 1e6) / hops} ns/hop (${hops} hops, ${dt.toFixed(1)}ms)`);
}

// V1: probe baseline — single fixed-count loop, local bound.
timeIt("V1 single loop, local bound", () => {
  let idx = 0;
  const HOPS = 1 << 20;
  for (let h = 0; h < HOPS; h++) idx = chase[idx];
  return HOPS;
});

// V2: chaseTimed EXACT structure — do/while chunks, opts-object property bound.
const opts = { latencyChunkHops: 1 << 16, latencyMinDurationMs: 150, latencyMaxDurationMs: 1000 };
timeIt("V2 do/while chunks, opts property bound", () => {
  let idx = 0;
  let hops = 0;
  let dtMs;
  const t0 = performance.now();
  do {
    for (let c = 0; c < opts.latencyChunkHops; c++) idx = chase[idx];
    hops += opts.latencyChunkHops;
    dtMs = performance.now() - t0;
  } while (dtMs < opts.latencyMinDurationMs && dtMs < opts.latencyMaxDurationMs);
  return hops;
});

// V3: do/while chunks, LOCAL constant bound (no property access).
timeIt("V3 do/while chunks, local bound", () => {
  let idx = 0;
  let hops = 0;
  let dtMs;
  const t0 = performance.now();
  const CHUNK = 1 << 16;
  do {
    for (let c = 0; c < CHUNK; c++) idx = chase[idx];
    hops += CHUNK;
    dtMs = performance.now() - t0;
  } while (dtMs < 150 && dtMs < 1000);
  return hops;
});

// V4: parameter bound (function argument).
timeIt("V4 do/while chunks, param bound", () => {
  const run = (chaseArr, chunk) => {
    let idx = 0;
    let hops = 0;
    let dtMs;
    const t0 = performance.now();
    do {
      for (let c = 0; c < chunk; c++) idx = chaseArr[idx];
      hops += chunk;
      dtMs = performance.now() - t0;
    } while (dtMs < 150 && dtMs < 1000);
    return hops;
  };
  return run(chase, 1 << 16);
});

// V5: chaseTimed structure but WITHOUT the nowMs() call between chunks
// (single timed window, count after).
timeIt("V5 chunks, no clock between (count-then-time)", () => {
  let idx = 0;
  const CHUNK = 1 << 16;
  const CHUNKS = 16; // ~1s at 48ns... actually 16*65536*48ns ≈ 50ms
  const t0 = performance.now();
  for (let k = 0; k < CHUNKS; k++) {
    for (let c = 0; c < CHUNK; c++) idx = chase[idx];
  }
  const dt = performance.now() - t0;
  console.log(`  (V5 detail: ${CHUNKS * CHUNK} hops in ${dt.toFixed(1)}ms)`);
  return CHUNKS * CHUNK;
});