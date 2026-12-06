// MEM-BENCH-01 smoke: production-default memory benchmark + controller E2E.
// Run: node work/scratch/mem_bench_smoke.mjs
import { runMemoryBenchmark } from "../../src/core/memoryBenchmark.js";
import { BenchmarkController, State } from "../../src/core/benchmark.js";

// Minimal DOM stub: BenchmarkController.complete() touches document.
globalThis.document = { getElementById: () => null };

// ---- 1. Module smoke at PRODUCTION defaults (64+64+64 MB working set) ----
const t0 = performance.now();
const r = await runMemoryBenchmark({});
const wall = performance.now() - t0;

const mb = (b) => (b / 2 ** 20).toFixed(0);
console.log("=== DEFAULT-SIZE SMOKE (production config) ===");
console.log(
  `working set: ${mb(2 * r.bufferSizeBytes + r.latencyArrayBytes)} MB ` +
    `(buffers ${mb(r.bufferSizeBytes)} MB x2 + chase ${mb(r.latencyArrayBytes)} MB)`
);
console.log(
  `copy:    ${r.bandwidth.copy.gbs.toFixed(2)} GB/s  ` +
    `[min ${r.bandwidth.copy.minGbs.toFixed(2)} / max ${r.bandwidth.copy.maxGbs.toFixed(2)} / ` +
    `sd ${r.bandwidth.copy.stdDevGbs.toFixed(2)}]  samples=${r.bandwidth.copy.samples.length}`
);
console.log(
  `read:    ${r.bandwidth.read.gbs.toFixed(2)} GB/s  ` +
    `[min ${r.bandwidth.read.minGbs.toFixed(2)} / max ${r.bandwidth.read.maxGbs.toFixed(2)}]`
);
console.log(
  `write:   ${r.bandwidth.write.gbs.toFixed(2)} GB/s  ` +
    `[min ${r.bandwidth.write.minGbs.toFixed(2)} / max ${r.bandwidth.write.maxGbs.toFixed(2)}]`
);
console.log(
  `latency: ${r.latency.ns.toFixed(2)} ns/hop  ` +
    `[min ${r.latency.minNs.toFixed(2)} / max ${r.latency.maxNs.toFixed(2)} / sd ${r.latency.latencyStdDevNs ?? r.latency.stdDevNs.toFixed(2)}]  ` +
    `elements=${r.latency.arrayElements}`
);
console.log(
  `completed=${r.completed} aborted=${r.aborted} seed=${r.seed} ` +
    `duration=${r.durationMs.toFixed(0)}ms wall=${wall.toFixed(0)}ms checksumFinite=${Number.isFinite(r.checksum)}`
);

// ---- 2. Controller E2E with low-memory scaling (memory: 2 → 16 MB buffers) ----
const c = new BenchmarkController();
const messages = [];
c.log = {
  addStage: (s) => messages.push(["stage", s.name]),
  addEvent: () => {},
  calculateMetricsStats: () => null,
  complete: (score) => messages.push(["log.complete", score]),
};
c.logMessage = (m, lvl) => messages.push([lvl, m]);
c.onStateChange = async () => {};
c.sceneElements = null;
c.systemCapabilities = { memory: 2 }; // → 0.25 scale → 16 MB buffers
c.results.gpu.avgGpuTime = 10;
c.results.cpu.avgCpuTime = 20;
c.results.combined.avgFps = 60;

await c.runMemoryTest();

console.log("\n=== CONTROLLER E2E (systemCapabilities.memory = 2) ===");
console.log("results.memory:", JSON.stringify(c.results.memory));
console.log("finalScore:", c.results.finalScore, "(gauntlet formula unchanged: expect 8100)");
console.log("state:", c.state === State.COMPLETE ? "COMPLETE" : String(c.state));
console.log("messages:");
for (const [lvl, m] of messages) console.log(`  [${lvl}] ${m}`);
console.log("status after complete:", c.getStatus().replace(/<[^>]+>/g, " ").trim());

const ok =
  r.completed &&
  !r.aborted &&
  r.bandwidth.copy.gbs > 0 &&
  r.latency.ns > 0 &&
  c.results.memory.completed &&
  c.results.finalScore === 8100 &&
  c.state === State.COMPLETE;
console.log(ok ? "\nSMOKE: PASS" : "\nSMOKE: FAIL");
process.exit(ok ? 0 : 1);