// Concurrency test for the resetParticlesSafely deadlock / resolver race fix
// (audit items C5/A11) in src/core/stateUpdateCoordinator.js.
//
// Verifies:
//   1. Happy path: request resolves only on confirm() with the matching id;
//      prepare() runs while the mutex is held; activeRequestId is exposed.
//   2. No cross-resolution: concurrent requests are serialized by the FIFO
//      mutex; confirming request A never resolves waiter B.
//   3. Timeout: an unconfirmed request rejects after timeoutMs, logs the
//      timeout, releases the mutex, and lets a queued request proceed
//      (the old single-slot design deadlocked forever here).
//   4. Stale/unknown confirms are ignored (confirm returns false).
//   5. rejectAll (worker crash/restart) rejects pending waiters; queued
//      callers recover; a later healthy worker confirms normally.
//   6. prepare() throwing propagates and releases the mutex.
//   7. End-to-end protocol simulation with a fake worker echoing the
//      correlation id: interleaved sandbox-reset and benchmark callers
//      strictly serialize and each resolves exactly its own promise.
//
// Run: node work/scratch/state_update_test.mjs
import {
  StateUpdateCoordinator,
  STATE_UPDATE_TIMEOUT_MS,
} from "../../src/core/stateUpdateCoordinator.js";

let passed = 0;
let failed = 0;
function assert(cond, label) {
  if (cond) {
    passed++;
    console.log(`  PASS: ${label}`);
  } else {
    failed++;
    console.error(`  FAIL: ${label}`);
  }
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

// Fake worker: polls the coordinator like animate() polls stateChanged,
// "sends" the active request to the worker, and echoes the correlation id
// back via confirm() after a latency. crashAfter = N messages triggers a
// simulated worker crash (main-thread rejectAll on restart).
function attachFakeWorker(coordinator, { latencyMs = 10, crashAfter = null } = {}) {
  const sent = new Set();
  const events = [];
  const iv = setInterval(() => {
    const id = coordinator.activeRequestId;
    if (id && !sent.has(id)) {
      sent.add(id);
      events.push(`send:${id}`);
      setTimeout(() => {
        if (crashAfter !== null && sent.size >= crashAfter) {
          events.push("crash");
          coordinator.rejectAll("worker crashed");
          return;
        }
        events.push(`confirm:${id}`);
        coordinator.confirm(id);
      }, latencyMs);
    }
  }, 2);
  return { events, sent, stop: () => clearInterval(iv) };
}

async function testHappyPath() {
  console.log("\n[1] Happy path + correlation id");
  const logCalls = [];
  const co = new StateUpdateCoordinator({
    timeoutMs: 500,
    onLog: (level, data) => logCalls.push({ level, data }),
  });
  const order = [];
  const p = co.request("sandbox-reset", () => order.push("prepare"));
  await tick();
  assert(order.join(",") === "prepare", "prepare() ran once the mutex was acquired");
  const id = co.activeRequestId;
  assert(typeof id === "string" && id.startsWith("su-"), "activeRequestId exposed while pending");
  assert(co.snapshot().pending.includes(id), "request registered in pending map under its id");

  let resolved = false;
  p.then(() => {
    resolved = true;
  });
  const wrong = co.confirm("su-99999");
  assert(wrong === false, "confirm() with unknown id returns false");
  assert(resolved === false, "unknown confirm did not resolve the waiter");

  co.confirm(id);
  const returnedId = await p;
  assert(resolved === true, "matching confirm() resolves the waiter");
  assert(returnedId === id, "request() resolves with its own correlation id");
  assert(co.activeRequestId === null, "activeRequestId cleared after completion");
  assert(co.isBusy === false, "mutex released after completion");
  assert(logCalls.length === 0, "no timeout logged on happy path");
}

async function testNoCrossResolution() {
  console.log("\n[2] Concurrent requests never cross-resolve");
  const co = new StateUpdateCoordinator({ timeoutMs: 2000 });
  const order = [];
  const pA = co.request("A", () => order.push("prepareA"));
  const pB = co.request("B", () => order.push("prepareB"));
  await tick();
  assert(order.join(",") === "prepareA", "B does not start while A holds the mutex");
  assert(co.snapshot().queued === 1, "B is queued behind A");

  let bResolved = false;
  pB.then(() => {
    bResolved = true;
  });

  const idA = co.activeRequestId;
  co.confirm(idA);
  await pA;
  await tick();
  assert(bResolved === false, "confirming A did NOT resolve B (no cross-resolution)");
  assert(order.join(",").startsWith("prepareA,prepareB"), "strict serialization A then B");

  const idB = co.activeRequestId;
  assert(idB !== idA, "B received a different correlation id");
  co.confirm(idB);
  await pB;
  assert(bResolved === true, "B resolves only on its own confirm");
  assert(co.isBusy === false, "mutex fully released");
}

async function testTimeoutBreaksDeadlock() {
  console.log("\n[3] Timeout rejects, clears state, unblocks the queue");
  const logCalls = [];
  const co = new StateUpdateCoordinator({
    timeoutMs: 60,
    onLog: (level, data) => logCalls.push({ level, data }),
  });

  // Simulate the old deadlock: worker never confirms (crash C4 / throttled tab).
  const p1 = co.request("sandbox-reset-1");
  const p2 = co.request("sandbox-reset-2"); // queued behind p1

  let e1 = null;
  let e2 = null;
  p1.catch((err) => {
    e1 = err;
  });
  p2.catch((err) => {
    e2 = err;
  });

  await tick(220);
  assert(e1 instanceof Error, "unconfirmed request 1 rejects (no infinite hang)");
  assert(/not confirmed by worker within 60ms/.test(e1.message), "rejection message names the timeout");
  assert(logCalls.some((c) => c.data && c.data.type === "state_update_timeout"), "timeout logged via onLog");
  assert(e2 instanceof Error, "queued request 2 also drains (rejects once its own timeout hits)");
  assert(co.isBusy === false, "mutex released after timeouts — no permanent deadlock");
  assert(co.snapshot().pending.length === 0, "pending map empty after timeouts");
  assert(co.activeRequestId === null, "activeRequestId cleared after timeout");

  // Late confirmation from a resurrected worker must be ignored, not throw.
  assert(co.confirm("su-1") === false, "late confirm for timed-out request is a no-op");

  // Recovery: a healthy worker confirms a subsequent request.
  const p3 = co.request("sandbox-reset-3");
  await tick();
  co.confirm(co.activeRequestId);
  await p3;
  assert(true, "request after timeout recovers and resolves normally");
}

async function testRejectAllRecoversQueue() {
  console.log("\n[4] rejectAll (worker restart) unblocks waiters");
  const co = new StateUpdateCoordinator({ timeoutMs: 5000 });
  const p1 = co.request("benchmark");
  const p2 = co.request("sandbox-reset");
  await tick();
  let e1 = null;
  p1.catch((err) => {
    e1 = err;
  });
  co.rejectAll("physics worker restarted");
  await tick();
  assert(e1 instanceof Error && /physics worker restarted/.test(e1.message), "pending waiter rejected with reason");
  await tick(30);
  assert(co.snapshot().queued === 0 || co.activeRequestId !== null, "queued waiter picked up the mutex");
  // Drain p2 (its request is now active against a dead worker; confirm it).
  if (co.activeRequestId) co.confirm(co.activeRequestId);
  await p2.catch(() => {});
  assert(co.isBusy === false, "mutex released after rejectAll + drain");
}

async function testPrepareThrowReleasesLock() {
  console.log("\n[5] prepare() throwing propagates and releases the mutex");
  const co = new StateUpdateCoordinator({ timeoutMs: 500 });
  let caught = null;
  await co
    .request("bad", () => {
      throw new Error("boom");
    })
    .catch((err) => {
      caught = err;
    });
  assert(caught instanceof Error && caught.message === "boom", "prepare error propagates to caller");
  assert(co.isBusy === false, "mutex released after prepare throw");
  const p = co.request("good");
  await tick();
  co.confirm(co.activeRequestId);
  await p;
  assert(true, "subsequent request works after prepare throw");
}

async function testEndToEndProtocol() {
  console.log("\n[6] End-to-end protocol: interleaved sandbox + benchmark callers");
  const co = new StateUpdateCoordinator({ timeoutMs: 1000 });
  const worker = attachFakeWorker(co, { latencyMs: 10 });
  const order = [];

  // Two logical callers hammering concurrently, like slider input during a
  // benchmark stage change (old code: cross-resolved / hung). prepare() runs
  // while the mutex is held, so activeRequestId is this request's own id.
  const sandbox = (async () => {
    for (const count of [5000, 25000, 50000]) {
      await co.request("sandbox-reset", () =>
        order.push(`prepare:sandbox:${count}@${co.activeRequestId}`)
      );
      order.push(`done:sandbox:${count}`);
    }
  })();
  const benchmark = (async () => {
    for (const stage of ["gpu", "cpu", "combined"]) {
      await co.request("benchmark", () =>
        order.push(`prepare:benchmark:${stage}@${co.activeRequestId}`)
      );
      order.push(`done:benchmark:${stage}`);
    }
  })();

  await Promise.all([sandbox, benchmark]);
  worker.stop();

  const prepares = order.filter((e) => e.startsWith("prepare"));
  const dones = order.filter((e) => e.startsWith("done"));
  assert(prepares.length === 6 && dones.length === 6, "all 6 requests prepared and completed");

  // Correlation: the id active at prepare time is the id sent to the worker
  // for that very request, and every id is unique.
  const preparedIds = prepares.map((e) => e.split("@")[1]);
  assert(new Set(preparedIds).size === 6, "each request prepared under a unique correlation id");
  assert(
    preparedIds.every((id) => worker.sent.has(id)),
    "each prepared id was the one sent to the worker for that request"
  );
  assert(worker.sent.size === 6, "each request was sent to the worker exactly once");
  assert(new Set(Array.from(worker.sent)).size === 6, "all correlation ids unique");

  // Pairing: every done follows its own prepare in the log.
  let pairingOk = true;
  for (const done of dones) {
    const key = done.replace("done", "prepare");
    const pIdx = order.findIndex((e) => e.startsWith(key));
    const dIdx = order.indexOf(done);
    if (pIdx < 0 || dIdx <= pIdx) pairingOk = false;
  }
  assert(pairingOk, "every done follows its own prepare (requests resolved to the right caller)");
  assert(co.isBusy === false && co.snapshot().pending.length === 0, "coordinator fully drained");

  // Sanity: default production timeout constant is sane.
  assert(STATE_UPDATE_TIMEOUT_MS === 5000, "production timeout is 5000ms");
}

async function testCrashMidRun() {
  console.log("\n[7] Worker crash mid-run: pending rejects, later requests recover");
  const co = new StateUpdateCoordinator({ timeoutMs: 5000 });
  // Worker crashes as soon as it receives the first message.
  const worker = attachFakeWorker(co, { latencyMs: 5, crashAfter: 1 });

  let e1 = null;
  co.request("sandbox-reset", () => {}).catch((err) => {
    e1 = err;
  });
  await tick(60);
  assert(e1 instanceof Error && /worker crashed/.test(e1.message), "pending request rejected on worker crash");
  assert(co.isBusy === false, "mutex released after crash rejection");
  worker.stop();

  // Healthy worker takes over (simulates restartPhysicsWorker + re-init).
  const worker2 = attachFakeWorker(co, { latencyMs: 5 });
  const p = co.request("sandbox-reset", () => {});
  await p;
  worker2.stop();
  assert(true, "request after crash+restart resolves via healthy worker");
}

(async () => {
  console.log("=== stateUpdateCoordinator concurrency tests (C5/A11) ===");
  await testHappyPath();
  await testNoCrossResolution();
  await testTimeoutBreaksDeadlock();
  await testRejectAllRecoversQueue();
  await testPrepareThrowReleasesLock();
  await testEndToEndProtocol();
  await testCrashMidRun();

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exitCode = failed > 0 ? 1 : 0;
})().catch((err) => {
  console.error("Test harness error:", err);
  process.exitCode = 1;
});