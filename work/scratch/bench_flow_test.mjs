// Flow test for the stage-isolation fix (C2/A7/A8) in src/core/benchmark.js.
// Verifies:
//   1. Full state machine: IDLE -> MAX_Q_SEARCH (multi-round) -> GPU -> CPU -> COMBINED -> COMPLETE
//   2. REAL scene toggles per stage:
//      - GPU/Combined: bloom/film/vignette passes enabled, accretionDisk + nebulaMeshes visible
//      - CPU:          passes disabled, meshes hidden
//   3. The controller never sets the fake `composer.enabled` property
//   4. cancel()/complete() restore the baseline scene config
//   5. Physics quality + BH mass sequence matches the stage design
// Run: node work/scratch/bench_flow_test.mjs
import { BenchmarkController, State } from '../../src/core/benchmark.js';

// complete() touches document.getElementById — stub it.
globalThis.document = { getElementById: () => null };

let passed = 0, failed = 0;
function assert(cond, label) {
    if (cond) { passed++; console.log(`  PASS: ${label}`); }
    else { failed++; console.error(`  FAIL: ${label}`); }
}

const flush = () => new Promise(r => setTimeout(r, 5));

function makeMocks() {
    const sceneElements = {
        // composer mimics EffectComposer: NO real `enabled` property
        composer: {},
        bloomPass: { enabled: true },
        filmPass: { enabled: true },
        vignettePass: { enabled: true },
        accretionDisk: { visible: true },
        nebulaMeshes: [{ visible: true }, { visible: true }, { visible: true }],
    };
    const stateChanges = [];
    const stages = [];
    const log = {
        start: () => {},
        addStage: (s) => stages.push(s),
        complete: () => {},
        calculateMetricsStats: () => ({ min: 0, max: 0, stdDev: 0 }),
    };
    const onStateChange = async (s) => { stateChanges.push({ quality: s.quality, bhMass: s.bhMass }); };
    const logMessage = () => {};
    return { sceneElements, stateChanges, stages, log, onStateChange, logMessage };
}

function sceneState(se) {
    return {
        bloom: se.bloomPass.enabled,
        film: se.filmPass.enabled,
        vignette: se.vignettePass.enabled,
        disk: se.accretionDisk.visible,
        nebula: se.nebulaMeshes.map(m => m.visible),
    };
}

// Drive one MAX_Q_SEARCH round: end warmup, feed fps samples, trigger evaluate.
async function driveMaxQRound(ctrl, fpsValue) {
    await flush();
    ctrl.update(performance.now() + 1600); // ends 1500ms warmup
    for (let i = 0; i < 25; i++) ctrl.recordMetrics(fpsValue, 5, 2);
    ctrl.update(performance.now() + 4700); // 3000ms stage duration elapsed
    await flush();
}

// Drive one gauntlet stage: end warmup, feed >=60 samples, trigger evaluate.
async function driveGauntletStage(ctrl, fpsValue, gpuValue, cpuValue) {
    await flush();
    ctrl.update(performance.now() + 1600); // ends warmup
    for (let i = 0; i < 70; i++) ctrl.recordMetrics(fpsValue, gpuValue, cpuValue);
    ctrl.update(performance.now() + 11700); // 10000ms stage duration elapsed
    await flush();
}

async function testFullFlow() {
    console.log('\n[Test 1] Full benchmark flow with real stage isolation');
    const m = makeMocks();
    const ctrl = new BenchmarkController();
    ctrl.start(m.log, m.logMessage, m.onStateChange, m.sceneElements, '800x600', {});

    // Baseline: max-Q search must force full visual pipeline on.
    await flush();
    let s = sceneState(m.sceneElements);
    assert(s.bloom && s.film && s.vignette && s.disk && s.nebula.every(v => v),
        'Max-Q search sets baseline scene (all passes on, visuals visible)');

    // Max-Q rounds: pass, pass, fail, fail, fail -> maxQValue = 20000 -> GPU stage.
    await driveMaxQRound(ctrl, 60); // count 0      -> pass
    await driveMaxQRound(ctrl, 60); // count 20000  -> pass
    await driveMaxQRound(ctrl, 30); // count 40000  -> fail
    await driveMaxQRound(ctrl, 30); // count 20000  -> fail (finer step)
    await driveMaxQRound(ctrl, 30); // count 20000  -> fail (finest step) -> search done
    assert(ctrl.state === State.GAUNTLET_GPU, 'search exhausted -> GAUNTLET_GPU');
    assert(ctrl.maxQValue === 20000, `maxQValue is last passed count (got ${ctrl.maxQValue})`);

    // GPU stage: isolation = max render load.
    s = sceneState(m.sceneElements);
    assert(s.bloom && s.film && s.vignette, 'GPU stage: all post passes enabled');
    assert(s.disk && s.nebula.every(v => v), 'GPU stage: accretion disk + nebula meshes visible');
    await driveGauntletStage(ctrl, 60, 5, 2);
    assert(Math.abs(ctrl.results.gpu.avgGpuTime - 5) < 1e-9, 'GPU stage recorded avgGpuTime');
    assert(ctrl.state === State.GAUNTLET_CPU, 'GPU stage -> GAUNTLET_CPU');

    // CPU stage: isolation = min render load, heavy physics.
    s = sceneState(m.sceneElements);
    assert(!s.bloom && !s.film && !s.vignette, 'CPU stage: post passes disabled');
    assert(!s.disk && s.nebula.every(v => !v), 'CPU stage: accretion disk + nebula meshes hidden');
    await driveGauntletStage(ctrl, 60, 1, 2);
    assert(Math.abs(ctrl.results.cpu.avgCpuTime - 2) < 1e-9, 'CPU stage recorded avgCpuTime');
    assert(ctrl.state === State.GAUNTLET_COMBINED, 'CPU stage -> GAUNTLET_COMBINED');

    // Combined stage: full load again.
    s = sceneState(m.sceneElements);
    assert(s.bloom && s.film && s.vignette && s.disk && s.nebula.every(v => v),
        'Combined stage: full visual pipeline restored');
    await driveGauntletStage(ctrl, 60, 5, 2);
    assert(ctrl.state === State.COMPLETE, 'Combined stage -> COMPLETE');
    assert(ctrl.results.finalScore > 35000 && ctrl.results.finalScore < 36000,
        `finalScore sane (got ${ctrl.results.finalScore})`);
    assert(m.stages.length === 3, `3 stages logged (got ${m.stages.length})`);

    // Physics/mass sequence for the three gauntlet stages. Each stage fires
    // onStateChange twice (once via setParticleCount's internal sync, once
    // explicitly) with identical values — dedupe consecutive duplicates.
    const gauntlet = m.stateChanges.filter(c => c.bhMass !== 400000)
        .filter((c, i, arr) => i === 0 || c.quality !== arr[i - 1].quality || c.bhMass !== arr[i - 1].bhMass);
    const seq = gauntlet.map(c => `${c.quality}/${c.bhMass}`).join(',');
    assert(seq === 'simple/600000,extreme/2000000,complex/1000000',
        `gauntlet physics sequence correct (got ${seq})`);

    // The fake property must never have been created.
    assert(!('enabled' in m.sceneElements.composer), 'composer.enabled fake property never set');
}

async function testCancelRestoresScene() {
    console.log('\n[Test 2] cancel() restores baseline scene');
    const m = makeMocks();
    const ctrl = new BenchmarkController();
    ctrl.start(m.log, m.logMessage, m.onStateChange, m.sceneElements, '800x600', {});
    await flush();
    // Simulate being cancelled mid-CPU-stage (stripped scene).
    ctrl.applyStageSceneConfig({ postProcessing: false, heavyVisuals: false });
    ctrl.cancel(() => {});
    assert(ctrl.state === State.IDLE, 'state back to IDLE');
    const s = sceneState(m.sceneElements);
    assert(s.bloom && s.film && s.vignette && s.disk && s.nebula.every(v => v),
        'cancel restores full visual pipeline');
}

async function testCompleteRestoresScene() {
    console.log('\n[Test 3] complete(invalid) restores baseline scene');
    const m = makeMocks();
    const ctrl = new BenchmarkController();
    // complete() requires a started controller (logMessage set by start()).
    ctrl.sceneElements = m.sceneElements;
    ctrl.logMessage = () => {};
    ctrl.applyStageSceneConfig({ postProcessing: false, heavyVisuals: false });
    ctrl.complete(true);
    assert(ctrl.state === State.COMPLETE, 'state COMPLETE');
    const s = sceneState(m.sceneElements);
    assert(s.bloom && s.film && s.vignette && s.disk && s.nebula.every(v => v),
        'invalid completion restores full visual pipeline');
}

async function testNullSceneElementsSafe() {
    console.log('\n[Test 4] controller without sceneElements does not throw');
    const m = makeMocks();
    const ctrl = new BenchmarkController();
    ctrl.start(m.log, m.logMessage, m.onStateChange, null, '800x600', {});
    await flush();
    ctrl.applyStageSceneConfig({ postProcessing: false, heavyVisuals: false }); // no-op
    ctrl.cancel(() => {});
    assert(ctrl.state === State.IDLE, 'cancel with null sceneElements is safe');
}

try {
    await testFullFlow();
    await testCancelRestoresScene();
    await testCompleteRestoresScene();
    await testNullSceneElementsSafe();
} catch (err) {
    failed++;
    console.error('UNCAUGHT:', err);
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);