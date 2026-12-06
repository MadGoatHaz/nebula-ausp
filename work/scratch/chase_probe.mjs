// Probe: is the pointer chase actually paying cache-miss latency?
// Run: node work/scratch/chase_probe.mjs  (and with --jitless / --no-opt)
import { buildPointerChase, mulberry32 } from "../../src/core/memoryBenchmark.js";

function chaseManual(chase, hops) {
  let idx = 0;
  const t0 = performance.now();
  for (let h = 0; h < hops; h++) idx = chase[idx];
  const dt = performance.now() - t0;
  return { ns: (dt * 1e6) / hops, end: idx };
}

// Distinct-position proof: after K hops on a size-N chase, how many distinct
// low bits patterns did we see? (A real random chase scatters; a broken one
// revisits a tiny region.)
function distinctProof(chase, hops) {
  let idx = 0;
  const seen = new Set();
  for (let h = 0; h < hops; h++) {
    idx = chase[idx];
    seen.add(idx);
  }
  return seen.size;
}

for (const mb of [1, 16, 64, 256]) {
  const n = (mb * 1024 * 1024) / 4;
  const chase = buildPointerChase(n, mulberry32(987654321));
  chaseManual(chase, 1 << 20); // warm
  const a = chaseManual(chase, 1 << 22);
  const b = chaseManual(chase, 1 << 22);
  const distinct = distinctProof(chase, 1 << 20);
  console.log(
    `${String(mb).padStart(3)}MB (${n} elems): ${a.ns.toFixed(2)} / ${b.ns.toFixed(2)} ns/hop  ` +
      `end=${a.end}/${b.end}  distinct(1M hops)=${distinct}`
  );
}