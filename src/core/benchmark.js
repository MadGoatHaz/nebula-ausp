import { runMemoryBenchmark, MEMORY_BENCHMARK_DEFAULTS } from "./memoryBenchmark.js";

export const State = {
  IDLE: 0,
  MAX_Q_SEARCH: 1,
  GAUNTLET_GPU: 2,
  GAUNTLET_CPU: 3,
  GAUNTLET_COMBINED: 4,
  // Memory bandwidth stage (feature plan §5.1 / roadmap 1.3): additive
  // diagnostic stage appended after the gauntlet. Numeric values are an
  // internal enum — only State.IDLE is consumed outside this module — so
  // inserting MEMORY before COMPLETE is safe.
  GAUNTLET_MEMORY: 5,
  COMPLETE: 6,
};
const GAUNTLET_STAGE_DURATION = 10000;
const MAX_Q_SEARCH_DURATION = 3000;
const TRIM_PERCENTAGE = 0.15;

const BH_MASS_BASELINE = 400000;
const BH_MASS_GPU = 600000;
const BH_MASS_CPU = 2000000;
const BH_MASS_COMBINED = 1000000;

// Warm-up configuration:
// - Warmup is additive (pre-stage), measurement windows remain unchanged.
// - Kept small to avoid user frustration while giving simulation time to settle.
const WARMUP_DURATION_MS = 1500;

// Maximum per-step particleCount delta when ramping between stages.
// Used only internally during warm-up; external API remains unchanged.
const MAX_PARTICLE_STEP = 20000;

// Minimum number of samples required for a stage to be considered valid.
// This prevents bogus 0 / Infinity scores when the simulation hasn't stabilized.
const MIN_SAMPLES_PER_STAGE = 60;

function calculateTrimmedMean(data) {
  if (data.length < 20) return data.length > 0 ? data.reduce((a, b) => a + b, 0) / data.length : 0;
  const sorted = [...data].sort((a, b) => a - b);
  const trimCount = Math.floor(sorted.length * TRIM_PERCENTAGE);
  const trimmedData = sorted.slice(trimCount, sorted.length - trimCount);
  return trimmedData.reduce((a, b) => a + b, 0) / trimmedData.length;
}

export class BenchmarkController {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = State.IDLE;
    this.stageStartTime = 0;
    this.metrics = { fps: [], gpu: [], cpu: [] };

    // Per-stage sub-phase tracking:
    // warmupActive: ignore samples while true.
    // awaitingSync: true until the benchmark start callback confirms
    //               state_updated + first physics_update with new settings.
    this.warmupActive = false;
    this.awaitingSync = false;

    this.maxQValue = 0;
    this.lastPassedCount = 0;
    this.searchStage = 0;

    // More conservative search increments to avoid pushing unstable particle counts
    // on mid/low hardware while still rewarding strong systems.
    this.searchIncrements = [20000, 8000, 2000];

    this.results = {
      gpu: { avgGpuTime: 0 },
      cpu: { avgCpuTime: 0 },
      combined: { avgFps: 0 },
      // Memory bandwidth stage results (diagnostic — intentionally NOT part
      // of finalScore; see the stability-first rule in
      // feature_expansion_plan.md §8.2 and work/audit/memory_benchmark.md).
      memory: {
        completed: false,
        copyGbs: 0,
        readGbs: 0,
        writeGbs: 0,
        latencyNs: 0,
        copyStdDevGbs: 0,
        latencyStdDevNs: 0,
        iterations: 0,
        latencyIterations: 0,
        bufferSizeMb: 0,
        latencyArrayMb: 0,
        durationMs: 0,
      },
    };
    this.finalScore = 0;

    this.log = null;
    this.logMessage = null;
    this.physicsWorker = null;
    this.sceneElements = null;
    this.systemCapabilities = null;
    this.currentParticleCount = 0;
    this.onStateChange = () => {}; // Callback for state changes

    // Particle management state
    this.particleResetInProgress = false;
    this.pendingParticleResets = [];
  }

  // Enhanced particle count management with queuing
  async setParticleCount(count) {
    if (this.particleResetInProgress) {
      // Queue the request
      this.pendingParticleResets.push(count);
      return Promise.resolve();
    }

    this.particleResetInProgress = true;

    try {
      const target = Math.max(0, count | 0);
      let current = this.currentParticleCount | 0;

      // Step large transitions during warm-up to avoid visual popping.
      // Uses MAX_PARTICLE_STEP; linear stepping only.
      const applyCount = async (nextCount) => {
        if (this.onStateChange) {
          await this.onStateChange({
            quality: this.getCurrentPhysicsQuality(),
            particleCount: nextCount,
            bhMass: this.getCurrentBhMass(),
          });
        }
        this.currentParticleCount = nextCount;
      };

      const delta = target - current;
      const stepSign = delta >= 0 ? 1 : -1;
      const stepSize = MAX_PARTICLE_STEP * stepSign;

      // Only ramp if we are in a warmup-capable stage.
      const shouldRamp =
        (this.state === State.MAX_Q_SEARCH ||
          this.state === State.GAUNTLET_GPU ||
          this.state === State.GAUNTLET_CPU ||
          this.state === State.GAUNTLET_COMBINED) &&
        Math.abs(delta) > MAX_PARTICLE_STEP;

      if (!shouldRamp) {
        await applyCount(target);
      } else {
        // Walk in linear steps; each step waits for worker sync via onStateChange promise.
        let next = current;
        while (
          (stepSign > 0 && next + stepSize < target) ||
          (stepSign < 0 && next + stepSize > target)
        ) {
          next += stepSize;
          await applyCount(next);
        }
        await applyCount(target);
      }
    } finally {
      this.particleResetInProgress = false;

      // Process pending requests
      if (this.pendingParticleResets.length > 0) {
        const nextCount = this.pendingParticleResets.shift();

        // Queued-reset chaining via return-in-finally is intentional; the
        // exception-swallowing hazard is a known audit item and must be
        // restructured together with the resetParticlesSafely flow
        // (see work/DEV_LOG.md), not by a lint pass.
        // eslint-disable-next-line no-unsafe-finally
        return this.setParticleCount(nextCount);
      }
    }
  }

  // Get current physics quality based on benchmark state
  getCurrentPhysicsQuality() {
    switch (this.state) {
      case State.MAX_Q_SEARCH:
        return "complex";
      case State.GAUNTLET_GPU:
        return "simple";
      case State.GAUNTLET_CPU:
        return "extreme";
      case State.GAUNTLET_COMBINED:
        return "complex";
      default:
        return "simple";
    }
  }

  getCurrentBhMass() {
    switch (this.state) {
      case State.MAX_Q_SEARCH:
        return BH_MASS_BASELINE;
      case State.GAUNTLET_GPU:
        return BH_MASS_GPU;
      case State.GAUNTLET_CPU:
        return BH_MASS_CPU;
      case State.GAUNTLET_COMBINED:
        return BH_MASS_COMBINED;
      default:
        return BH_MASS_BASELINE;
    }
  }

  start(log, logMessage, onStateChange, sceneElements, resolution, systemCapabilities) {
    this.reset();
    this.log = log;
    this.logMessage = logMessage;
    this.onStateChange = onStateChange;
    this.sceneElements = sceneElements;
    // Retained for the memory stage's device-memory-scaled buffer sizing.
    this.systemCapabilities = systemCapabilities || null;

    this.logMessage("Starting Comprehensive Benchmark...", "warn");
    this.log.start(systemCapabilities, resolution);

    this.runMaxQSearch(0);
  }

  // ---------------------------------------------------------------------
  // Stage scene isolation (fixes audit findings C2 / A7 / A8)
  //
  // The gauntlet stages are only meaningful if each stage renders a
  // DIFFERENT scene workload. Historically the toggles were fiction:
  //   - `composer.enabled` is not an EffectComposer property (it just
  //     stuck a plain JS field on the object with zero effect), and
  //   - `material.visible` is not a Material property either — visibility
  //     lives on Object3D (the meshes), and the nebula meshes were never
  //     even returned from createScene.
  // So every stage rendered the full scene and "isolation" never existed.
  //
  // Real isolation now uses:
  //   - `Pass.enabled` — EffectComposer skips disabled passes and gives
  //     renderToScreen to the last ENABLED pass, so the base RenderPass
  //     keeps drawing the scene even when all effects are off.
  //   - `Mesh.visible` on the accretion disk and the nebula meshes
  //     (returned by createScene as `nebulaMeshes`).
  //
  // What each stage measures now that isolation is real:
  //   GPU stage (runGpuTest):
  //     Maximum RENDER workload — all post-processing passes on (bloom,
  //     film grain, vignette) plus heavy visuals (accretion disk, 3 nebula
  //     shells) — paired with the LIGHTEST physics ('simple', low BH
  //     mass). avgGpuTime is the wall time of composer.render(), i.e. the
  //     full post-processing chain under maximum visible scene load.
  //   CPU stage (runCpuTest):
  //     Minimum RENDER workload — bloom/film/vignette passes disabled and
  //     heavy visuals hidden (only the base RenderPass draws) — paired
  //     with the HEAVIEST physics ('extreme', high BH mass). avgCpuTime
  //     is the physics-worker round-trip time on the main thread; the
  //     render contribution is minimized (not zero) so the simulation
  //     loop dominates the measurement.
  //   Combined stage (runCombinedTest):
  //     Full render workload AND heavy physics simultaneously ('complex',
  //     mid BH mass). avgFps measures sustained frame rate under combined
  //     GPU+CPU load.
  // ---------------------------------------------------------------------
  applyStageSceneConfig({ postProcessing, heavyVisuals }) {
    const se = this.sceneElements;
    if (!se) return;

    // Post-processing: toggle each pass individually. The RenderPass is
    // always left enabled so the scene itself still renders.
    if (se.bloomPass) se.bloomPass.enabled = postProcessing;
    if (se.filmPass) se.filmPass.enabled = postProcessing;
    if (se.vignettePass) se.vignettePass.enabled = postProcessing;

    // Heavy visuals: visibility lives on the MESH (Object3D), not the
    // material. Toggling material.visible would be a silent no-op.
    if (se.accretionDisk) se.accretionDisk.visible = heavyVisuals;
    if (se.nebulaMeshes) {
      for (const mesh of se.nebulaMeshes) mesh.visible = heavyVisuals;
    }
  }

  async runMaxQSearch(count = 0) {
    this.state = State.MAX_Q_SEARCH;
    this.logMessage(`[Max-Q Search] Testing ${count} particles...`, "info");

    // Explicit baseline for calibration: full visual pipeline (all post
    // passes on, heavy visuals visible) so the FPS ceiling being searched
    // for reflects the same render load the gauntlet stages will use.
    // Also makes the search deterministic even if a previous run was
    // cancelled/invalidated mid-stage with a modified scene.
    this.applyStageSceneConfig({ postProcessing: true, heavyVisuals: true });

    this.metrics = { fps: [], gpu: [], cpu: [] };
    this.warmupActive = true;
    this.awaitingSync = true;

    await this.setParticleCount(count);

    // setParticleCount() waits on onStateChange -> state_updated.
    // After that, we are synchronized and can start the warmup timer.
    this.awaitingSync = false;
    this.stageStartTime = performance.now();
  }

  async runGpuTest() {
    this.state = State.GAUNTLET_GPU;
    this.logMessage(
      `[Gauntlet 1/3] Running GPU Stress Test with ${this.maxQValue} particles...`,
      "warn"
    );

    // GPU stage isolation: MAX render load (full post-processing chain +
    // heavy visuals) with light physics ('simple', BH_MASS_GPU below),
    // so avgGpuTime reflects rendering, not simulation.
    this.applyStageSceneConfig({ postProcessing: true, heavyVisuals: true });

    this.metrics = { fps: [], gpu: [], cpu: [] };
    this.warmupActive = true;
    this.awaitingSync = true;

    await this.setParticleCount(this.maxQValue);
    if (this.onStateChange) {
      await this.onStateChange({
        quality: "simple",
        particleCount: this.maxQValue,
        bhMass: BH_MASS_GPU,
      });
    }

    this.awaitingSync = false;
    this.stageStartTime = performance.now();
  }

  async runCpuTest() {
    this.state = State.GAUNTLET_CPU;
    this.logMessage(
      `[Gauntlet 2/3] Running CPU Stress Test with ${this.maxQValue} particles...`,
      "warn"
    );

    // CPU stage isolation: MIN render load (post-processing passes off,
    // heavy visuals hidden — only the base RenderPass draws) with the
    // HEAVIEST physics ('extreme', BH_MASS_CPU), so avgCpuTime reflects
    // the simulation loop rather than the renderer.
    this.applyStageSceneConfig({ postProcessing: false, heavyVisuals: false });

    this.metrics = { fps: [], gpu: [], cpu: [] };
    this.warmupActive = true;
    this.awaitingSync = true;

    await this.setParticleCount(this.maxQValue);
    if (this.onStateChange) {
      await this.onStateChange({
        quality: "extreme",
        particleCount: this.maxQValue,
        bhMass: BH_MASS_CPU,
      });
    }

    this.awaitingSync = false;
    this.stageStartTime = performance.now();
  }

  async runCombinedTest() {
    this.state = State.GAUNTLET_COMBINED;
    this.logMessage(
      `[Gauntlet 3/3] Running Combined Stress Test with ${this.maxQValue} particles...`,
      "warn"
    );

    // Combined stage: full render load AND heavy physics at the same
    // time; avgFps measures sustained throughput under combined load.
    this.applyStageSceneConfig({ postProcessing: true, heavyVisuals: true });

    this.metrics = { fps: [], gpu: [], cpu: [] };
    this.warmupActive = true;
    this.awaitingSync = true;

    await this.setParticleCount(this.maxQValue);
    if (this.onStateChange) {
      await this.onStateChange({
        quality: "complex",
        particleCount: this.maxQValue,
        bhMass: BH_MASS_COMBINED,
      });
    }

    this.awaitingSync = false;
    this.stageStartTime = performance.now();
  }

  // ---------------------------------------------------------------------
  // Memory bandwidth stage (5/5) — feature plan §5.1 "Memory bandwidth"
  //
  // Pure main-thread TypedArray microbenchmark (src/core/memoryBenchmark.js):
  // sequential copy/read/write bandwidth in GB/s plus random-access latency
  // in ns (pointer chase). Results are DIAGNOSTIC ONLY — finalScore is
  // deliberately untouched (stability-first rule, feature_expansion_plan.md
  // §8.2: existing gauntlet score comparability must not change).
  //
  // Isolation: physics idle (0 particles, worker-confirmed) and the scene
  // minimized (post-processing off, heavy visuals hidden), so nothing but
  // the measurement competes for memory bandwidth. The render loop keeps
  // running at minimal load; each synchronous measurement pass is short
  // and naturally stalls rAF while executing, which keeps the passes pure.
  // ---------------------------------------------------------------------
  memoryBenchmarkOptions(memGb) {
    // navigator.deviceMemory is quantized (0.25/0.5/1/2/4/8). Scale the
    // working set so low-RAM devices don't OOM during the stage. Unknown
    // (undefined on non-Chromium engines) → full defaults.
    let scale = 1;
    if (Number.isFinite(memGb)) {
      if (memGb <= 2) scale = 0.25;
      else if (memGb <= 4) scale = 0.5;
    }
    const MB = 1024 * 1024;
    return {
      bufferSizeBytes: Math.max(
        8 * MB,
        Math.round(MEMORY_BENCHMARK_DEFAULTS.bufferSizeBytes * scale)
      ),
      latencyArrayBytes: Math.max(
        8 * MB,
        Math.round(MEMORY_BENCHMARK_DEFAULTS.latencyArrayBytes * scale)
      ),
    };
  }

  async runMemoryTest() {
    this.state = State.GAUNTLET_MEMORY;
    this.logMessage("[Memory Test] Running Memory Bandwidth Test...", "warn");

    // Minimal system load for a clean measurement (see comment above).
    this.applyStageSceneConfig({ postProcessing: false, heavyVisuals: false });
    this.awaitingSync = true;

    try {
      // Physics idle: 0 particles. GAUNTLET_MEMORY is deliberately absent
      // from setParticleCount's ramp list, so the transition applies
      // directly (no visual ramp — the stage ends this run regardless).
      await this.setParticleCount(0);
      if (this.onStateChange) {
        await this.onStateChange({
          quality: "simple",
          particleCount: 0,
          bhMass: BH_MASS_BASELINE,
        });
      }
    } finally {
      this.awaitingSync = false;
    }

    // Cancel guard: cancel() flips state to IDLE; bail out instead of
    // completing a cancelled run. (JS is single-threaded, so no cancel can
    // interleave the synchronous setup above — only the awaits can.)
    if (this.state !== State.GAUNTLET_MEMORY) return;

    const memGb = this.systemCapabilities ? this.systemCapabilities.memory : undefined;
    const MB = 1024 * 1024;
    let memoryResult = null;

    try {
      memoryResult = await runMemoryBenchmark({
        ...this.memoryBenchmarkOptions(memGb),
        // Polled between phases/iterations so a cancellation stops the
        // benchmark promptly instead of burning seconds of pointless work.
        shouldAbort: () => this.state !== State.GAUNTLET_MEMORY,
        onProgress: (phase, iteration) => {
          if (iteration !== 1) return;
          this.logMessage(
            phase === "bandwidth"
              ? "[Memory Test] Streaming copy/read/write passes..."
              : "[Memory Test] Measuring random-access latency...",
            "info"
          );
        },
      });
    } catch (error) {
      // Allocation failure (memory-constrained device) must not invalidate
      // the whole run: the gauntlet stages already hold valid data. Record
      // the failure, keep results.memory zeroed, and complete anyway.
      const message = error && error.message ? error.message : String(error);
      this.logMessage(`Memory Test failed: ${message}`, "danger");
      if (this.log) {
        this.log.addEvent("error", { type: "memory_benchmark", message });
      }
    }

    // Second cancel guard: the benchmark itself may have aborted.
    if (this.state !== State.GAUNTLET_MEMORY) return;

    if (memoryResult && memoryResult.completed && !memoryResult.aborted) {
      const toMb = (bytes) => Math.round((bytes / MB) * 10) / 10;
      this.results.memory = {
        completed: true,
        copyGbs: memoryResult.bandwidth.copy.gbs,
        readGbs: memoryResult.bandwidth.read.gbs,
        writeGbs: memoryResult.bandwidth.write.gbs,
        latencyNs: memoryResult.latency.ns,
        copyStdDevGbs: memoryResult.bandwidth.copy.stdDevGbs,
        latencyStdDevNs: memoryResult.latency.stdDevNs,
        iterations: memoryResult.bandwidth.iterations,
        latencyIterations: memoryResult.latency.iterations,
        bufferSizeMb: toMb(memoryResult.bufferSizeBytes),
        latencyArrayMb: toMb(memoryResult.latencyArrayBytes),
        durationMs: memoryResult.durationMs,
      };
      this.logMessage(
        `Memory Test Complete. Copy: ${this.results.memory.copyGbs.toFixed(2)} GB/s | ` +
          `Read: ${this.results.memory.readGbs.toFixed(2)} GB/s | ` +
          `Write: ${this.results.memory.writeGbs.toFixed(2)} GB/s | ` +
          `Latency: ${this.results.memory.latencyNs.toFixed(1)} ns`,
        "success"
      );
      if (this.log) {
        this.log.addStage({
          name: "Memory Bandwidth",
          particles: 0,
          quality: "simple",
          copyGbs: this.results.memory.copyGbs,
          readGbs: this.results.memory.readGbs,
          writeGbs: this.results.memory.writeGbs,
          latencyNs: this.results.memory.latencyNs,
          copyStdDevGbs: this.results.memory.copyStdDevGbs,
          latencyStdDevNs: this.results.memory.latencyStdDevNs,
          duration: memoryResult.durationMs,
        });
      }
    }

    this.complete();
  }

  update(currentTime) {
    if (this.state === State.IDLE || this.state === State.COMPLETE) return;

    // The memory stage self-manages its timing (fixed iteration counts,
    // not a wall-clock window driven by the render loop), so the generic
    // stage clock must not advance or evaluate it.
    if (this.state === State.GAUNTLET_MEMORY) return;

    const duration =
      this.state === State.MAX_Q_SEARCH ? MAX_Q_SEARCH_DURATION : GAUNTLET_STAGE_DURATION;

    // While awaitingSync, do not advance warmup or measurement.
    if (this.awaitingSync) {
      return;
    }

    // Warm-up window: ignore samples until full WARMUP_DURATION_MS has elapsed.
    if (this.warmupActive) {
      if (currentTime - this.stageStartTime >= WARMUP_DURATION_MS) {
        this.warmupActive = false;
        this.stageStartTime = currentTime;
        this.metrics = { fps: [], gpu: [], cpu: [] };
      }
      return;
    }

    if (currentTime - this.stageStartTime >= duration) {
      this.evaluateStage();
    }
  }

  evaluateStage() {
    // Get detailed metrics before evaluating
    const detailedMetrics = this.getDetailedMetrics();

    const hasEnoughSamples = (arr) => Array.isArray(arr) && arr.length >= MIN_SAMPLES_PER_STAGE;

    switch (this.state) {
      case State.MAX_Q_SEARCH:
        this.evaluateMaxQSearch();
        break;

      case State.GAUNTLET_GPU:
        if (!hasEnoughSamples(this.metrics.gpu)) {
          this.logMessage(
            "GPU Test incomplete: insufficient samples. Marking run invalid.",
            "danger"
          );
          this.complete(true);
          break;
        }
        this.results.gpu.avgGpuTime = calculateTrimmedMean(this.metrics.gpu);
        this.logMessage(
          `GPU Test Complete. Avg Render Time: ${this.results.gpu.avgGpuTime.toFixed(2)}ms`,
          "success"
        );

        // Log detailed metrics
        this.log.addStage({
          name: "GPU Stress",
          ...this.results.gpu,
          particles: this.maxQValue,
          quality: "simple",
          detailedMetrics: {
            minGpuTime: detailedMetrics.gpu?.min,
            maxGpuTime: detailedMetrics.gpu?.max,
            gpuStdDev: detailedMetrics.gpu?.stdDev,
            minFps: detailedMetrics.fps?.min,
            maxFps: detailedMetrics.fps?.max,
            fpsStdDev: detailedMetrics.fps?.stdDev,
          },
        });

        this.runCpuTest();
        break;
      case State.GAUNTLET_CPU:
        if (!hasEnoughSamples(this.metrics.cpu)) {
          this.logMessage(
            "CPU Test incomplete: insufficient samples. Marking run invalid.",
            "danger"
          );
          this.complete(true);
          break;
        }
        this.results.cpu.avgCpuTime = calculateTrimmedMean(this.metrics.cpu);
        this.logMessage(
          `CPU Test Complete. Avg Physics Time: ${this.results.cpu.avgCpuTime.toFixed(2)}ms`,
          "success"
        );

        // Log detailed metrics
        this.log.addStage({
          name: "CPU Stress",
          ...this.results.cpu,
          particles: this.maxQValue,
          quality: "extreme",
          detailedMetrics: {
            minCpuTime: detailedMetrics.cpu?.min,
            maxCpuTime: detailedMetrics.cpu?.max,
            cpuStdDev: detailedMetrics.cpu?.stdDev,
            minFps: detailedMetrics.fps?.min,
            maxFps: detailedMetrics.fps?.max,
            fpsStdDev: detailedMetrics.fps?.stdDev,
          },
        });

        this.runCombinedTest();
        break;
      case State.GAUNTLET_COMBINED:
        if (!hasEnoughSamples(this.metrics.fps)) {
          this.logMessage(
            "Combined Test incomplete: insufficient samples. Marking run invalid.",
            "danger"
          );
          this.complete(true);
          break;
        }
        this.results.combined.avgFps = calculateTrimmedMean(this.metrics.fps);
        this.logMessage(
          `Combined Test Complete. Avg FPS: ${this.results.combined.avgFps.toFixed(1)}`,
          "success"
        );

        // Log detailed metrics
        this.log.addStage({
          name: "Combined",
          ...this.results.combined,
          particles: this.maxQValue,
          quality: "complex",
          detailedMetrics: {
            minFps: detailedMetrics.fps?.min,
            maxFps: detailedMetrics.fps?.max,
            fpsStdDev: detailedMetrics.fps?.stdDev,
            minGpuTime: detailedMetrics.gpu?.min,
            maxGpuTime: detailedMetrics.gpu?.max,
            gpuStdDev: detailedMetrics.gpu?.stdDev,
            minCpuTime: detailedMetrics.cpu?.min,
            maxCpuTime: detailedMetrics.cpu?.max,
            cpuStdDev: detailedMetrics.cpu?.stdDev,
          },
        });

        // Append the memory bandwidth stage (5/5) before completing.
        this.runMemoryTest();
        break;
    }
  }

  evaluateMaxQSearch() {
    const stableFps = calculateTrimmedMean(this.metrics.fps);
    const passes = stableFps >= 58;
    this.logMessage(
      `[Max-Q Search] ${this.currentParticleCount} particles -> ${stableFps.toFixed(1)} FPS. ${passes ? "PASS" : "FAIL"}.`,
      passes ? "success" : "danger"
    );

    if (passes) {
      this.lastPassedCount = this.currentParticleCount;

      // Cap Max-Q to keep visual/physics stable even on very strong machines.
      const HARD_MAX_Q = 120000;

      if (this.currentParticleCount >= HARD_MAX_Q) {
        this.maxQValue = HARD_MAX_Q;
        this.logMessage(`Max-Q Search Complete. Value: ${this.maxQValue}`, "success");
        this.runGpuTest();
      } else {
        this.runMaxQSearch(this.currentParticleCount + this.searchIncrements[this.searchStage]);
      }
    } else {
      this.searchStage++;
      if (this.searchStage >= this.searchIncrements.length) {
        this.maxQValue = this.lastPassedCount;
        this.logMessage(`Max-Q Search Complete. Value: ${this.maxQValue}`, "success");
        this.runGpuTest();
      } else {
        this.logMessage(
          `[Max-Q Search] Dropping to finer search step (+${this.searchIncrements[this.searchStage]}).`,
          "warn"
        );
        this.runMaxQSearch(this.lastPassedCount);
      }
    }
  }

  recordMetrics(fps, gpu, cpu) {
    // Only record during active measurement window:
    // - Not idle/complete
    // - Not during warm-up
    // - Not while awaiting sync after a state change
    if (
      this.state === State.IDLE ||
      this.state === State.COMPLETE ||
      this.warmupActive ||
      this.awaitingSync
    ) {
      return;
    }

    this.metrics.fps.push(fps);
    this.metrics.gpu.push(gpu);
    this.metrics.cpu.push(cpu);
  }

  // Get detailed metrics statistics
  getDetailedMetrics() {
    const fpsStats = this.log.calculateMetricsStats(this.metrics.fps);
    const cpuStats = this.log.calculateMetricsStats(this.metrics.cpu);
    const gpuStats = this.log.calculateMetricsStats(this.metrics.gpu);

    return {
      fps: fpsStats,
      cpu: cpuStats,
      gpu: gpuStats,
    };
  }

  cancel(logMessage) {
    this.state = State.IDLE;
    // Restore the default scene configuration: a run cancelled during the
    // CPU gauntlet would otherwise leave post-processing disabled and the
    // nebula/accretion visuals hidden for the rest of the session.
    this.applyStageSceneConfig({ postProcessing: true, heavyVisuals: true });
    logMessage("Benchmark cancelled by user.", "danger");
  }

  complete(invalid = false) {
    this.state = State.COMPLETE;

    // Restore the default scene configuration. A normal completion already
    // ends on the combined stage (baseline); this also covers the invalid
    // path, which can finish mid-GPU/CPU stage with a modified scene.
    this.applyStageSceneConfig({ postProcessing: true, heavyVisuals: true });

    if (invalid) {
      this.results.finalScore = 0;
      this.logMessage("Benchmark run marked INVALID (insufficient or unstable data).", "danger");
      this.log && this.log.complete(0, { invalid: true });
    } else {
      const safeGpu = this.results.gpu.avgGpuTime > 0 ? this.results.gpu.avgGpuTime : Infinity;
      const safeCpu = this.results.cpu.avgCpuTime > 0 ? this.results.cpu.avgCpuTime : Infinity;
      const safeFps = this.results.combined.avgFps > 0 ? this.results.combined.avgFps : 0;

      const gpu_score = safeGpu !== Infinity ? (1 / safeGpu) * 50000 : 0;
      const cpu_score = safeCpu !== Infinity ? (1 / safeCpu) * 50000 : 0;
      const combined_score = safeFps * 10;

      this.results.finalScore = Math.round(gpu_score + cpu_score + combined_score);
    }

    // Enable download log button if it exists
    const downloadLogBtn = document.getElementById("download-log-btn");
    if (downloadLogBtn) {
      downloadLogBtn.disabled = false;
    }

    // Enable structured results export buttons (Phase 3 P0.5: JSON/CSV
    // export, src/core/export.js) and the share button (Phase 3 P1.6:
    // share card + deep links, src/core/share.js) if they exist.
    for (const exportBtnId of ["export-json-btn", "export-csv-btn", "share-results-btn"]) {
      const exportBtn = document.getElementById(exportBtnId);
      if (exportBtn) {
        exportBtn.disabled = false;
      }
    }

    // Enable submit score button if it exists
    const submitScoreBtn = document.getElementById("submit-score-btn");
    if (submitScoreBtn) {
      submitScoreBtn.disabled = false;
    }

    this.logMessage(
      `Benchmark Complete! Final Score: ${this.results.finalScore}`,
      invalid ? "danger" : "success"
    );
    if (this.log) {
      this.log.complete(this.results.finalScore);
    }
  }

  getStatus() {
    if (this.state === State.IDLE || this.state === State.COMPLETE) {
      if (this.state === State.IDLE) return "Ready for Comprehensive Test.";
      // Surface the memory-stage results on completion (diagnostic line;
      // absent when the stage failed, was cancelled, or never ran).
      const memory = this.results.memory;
      const memoryLine =
        memory && memory.completed
          ? `<div class="memory-result">Memory: ${memory.copyGbs.toFixed(1)} GB/s copy · ` +
            `${memory.readGbs.toFixed(1)} GB/s read · ${memory.writeGbs.toFixed(1)} GB/s write · ` +
            `${Math.round(memory.latencyNs)} ns latency</div>`
          : "";
      return `Test Complete!<div class="final-score">Final Score: <strong>${this.results.finalScore}</strong></div>${memoryLine}`;
    }

    const duration =
      this.state === State.MAX_Q_SEARCH ? MAX_Q_SEARCH_DURATION : GAUNTLET_STAGE_DURATION;
    const timeLeft = Math.max(
      0,
      (duration - (performance.now() - this.stageStartTime)) / 1000
    ).toFixed(1);
    switch (this.state) {
      case State.MAX_Q_SEARCH:
        return `<b>Calibrating... (1/5)</b><br>Finding Max Particles<br>Time left: ${timeLeft}s`;
      case State.GAUNTLET_GPU:
        return `<b>GPU Stress Test (2/5)</b><br>${this.maxQValue} Particles<br>Time left: ${timeLeft}s`;
      case State.GAUNTLET_CPU:
        return `<b>CPU Stress Test (3/5)</b><br>${this.maxQValue} Particles<br>Time left: ${timeLeft}s`;
      case State.GAUNTLET_COMBINED:
        return `<b>Combined Test (4/5)</b><br>${this.maxQValue} Particles<br>Time left: ${timeLeft}s`;
      case State.GAUNTLET_MEMORY:
        // No time-left counter: this stage runs a fixed number of
        // measurement iterations, not a wall-clock window.
        return `<b>Memory Bandwidth Test (5/5)</b><br>Streaming typed arrays through RAM...`;
      default:
        return "Initializing...";
    }
  }
}
