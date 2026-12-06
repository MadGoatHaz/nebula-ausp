# Stability Fix Analysis — resetParticlesSafely deadlock / resolver race (C5/A11)

Prepared by Stability Fix Agent (aborted under LINT-01 lease contention; read-only analysis only).
Purpose: preserve the completed investigation + fix design for the rescheduled attempt.

## Confirmed bug mechanics (read of src/main.js, src/physics/physics.worker.js, src/core/benchmark.js)

1. **Single shared resolver slot (cross-resolve race)**
   - `main.js:320` — `let resolveStateUpdate = null` is the ONLY confirmation slot.
   - `main.js:352-354` — `resetParticlesSafely` assigns `resolveStateUpdate = resolve` and awaits an untimed promise.
   - `main.js:977-982` — `onBenchmarkStateChange` FIRST force-resolves whatever promise is parked (`if (resolveStateUpdate) resolveStateUpdate()`), THEN overwrites the slot with its own resolver.
   - Result: a sandbox reset and a benchmark state change resolve each other's promises early/wrong; the overwritten promise can hang forever.

2. **Untimed promise → permanent deadlock**
   - State changes are only delivered to the worker piggy-backed on `physics_update` messages sent from the render loop (`main.js:1289-1313`), which requires `requestAnimationFrame` + `bufferReady`.
   - Worker only acks `state_updated` after it processes a buffer carrying particleCount/quality (`physics.worker.js:576-583`).
   - Worker crash (C4) or hidden-tab rAF throttling ⇒ no send, no ack ⇒ promise never settles ⇒ `particleResetInProgress` stays `true` (`main.js:341`) ⇒ every later reset is parked in `pendingParticleReset` (single slot, last-wins, `main.js:334-339`) and never processed. System frozen until reload.

3. **Extra hazard found**: worker does NOT ack bhMass-only changes (`physics.worker.js:571-574` — comment "no state_updated"). Any tracked request whose message carries only bhMass would hang. The new protocol must ack ANY message that carries a request id.

4. Caller contracts (for the rethrow decision):
   - `resetParticlesSafely` currently swallows all errors (try/catch at `main.js:369-375`, no rethrow).
   - Callers already attach `.catch` (slider `main.js:1020`, scenario `main.js:1157`); `initializeParticles` (`main.js:411`) rethrows and `main().catch(console.error)` exists at `main.js:1774` — rethrowing after logging is safe.
   - `benchmark.js setParticleCount` awaits `onStateChange` (`benchmark.js:94-98, 116-125`); a rejection propagates but its `finally` (`benchmark.js:127-135`) still clears its own `particleResetInProgress` — strictly better than today's infinite hang.

## Fix design (approved shape, not yet applied)

1. **New DOM-free module `src/core/state_sync.js`** (node-importable for unit tests):
   - `createStateSync({ timeoutMs = 5000, onTimeout, onLog })` returns:
     - `beginRequest()` → `{ id, promise }`; stores `{resolve, reject, timer}` in `Map<id, entry>`; `setTimeout(timeoutMs)` rejects with `code='STATE_CONFIRM_TIMEOUT'` and deletes the entry.
     - `confirm(requestId)` → clears timer, deletes entry, resolves; returns false for unknown/expired ids (stale acks ignored).
     - `abortPending(reason)` → rejects+clears all in-flight requests (`code='STATE_REQUEST_ABORTED'`); used on worker restart/error.
     - `withLock(task)` → promise-chain mutex: `run = lockTail.then(task); lockTail = run.then(noop, noop)` so a failed task cannot poison the queue.
     - `pendingCount` getter for tests/observability.
   - Correlation ids replace the single `resolveStateUpdate` slot entirely.

2. **main.js changes**:
   - Import `createStateSync`; add `const STATE_CONFIRM_TIMEOUT_MS = 5000;`
   - Replace `resolveStateUpdate` / `pendingParticleReset` with `stateSync` + `let activeStateRequestId = null`; keep `particleResetInProgress` as an observability flag set/cleared inside the locked body (finally clears it on timeout too — satisfies requirement 3).
   - `resetParticlesSafely(count)` → guard `if (benchmarkController.state !== State.IDLE) return Promise.resolve()` (benchmark owns sim state during a run — explicit mutual exclusion, requirement 4); otherwise `stateSync.withLock(async () => { beginRequest; activeStateRequestId = id; stateChanged = true; simState.particleCount = count; await confirmation; UI updates; catch{log; throw} finally{activeStateRequestId=null; particleResetInProgress=false} })`.
   - `onBenchmarkStateChange` → same `withLock` + `beginRequest` + correlated await; DELETE the force-resolve/overwrite block at `main.js:977-982` (the cross-resolve bug). Skip tracking when `localStateChanged` is false.
   - `handleWorkerMessage` `state_updated` case → `stateSync.confirm(e.data.stateRequestId)`; fallback: if worker sent no id, confirm `activeStateRequestId` (mutex guarantees at most one in-flight request, so unambiguous; tolerates stale cached workers).
   - Render-loop piggyback (`main.js:1295-1309`) → attach `message.stateRequestId = activeStateRequestId` when non-null.
   - `restartPhysicsWorker` (`main.js:264-291`) and the `worker_error` handler (`main.js:192-209`) → `stateSync.abortPending(...)` + `activeStateRequestId = null` (terminated/dead worker will never confirm).
   - Timeout path: promise rejects → catch logs + `log.addEvent('error', {type:'particle_reset'...})` + `onTimeout` hook logs event → finally clears flags → mutex tail advances ⇒ system recovers instead of freezing.

3. **physics.worker.js protocol change (requirement 5)**:
   - Read `data.stateRequestId`; ack condition becomes `if (needsReset || stateChanged || stateRequestId !== null) self.postMessage({ type: 'state_updated', stateRequestId })`.
   - Guarantees an ack for every tracked request regardless of which fields changed (fixes hazard 3).

4. **Tests (requirement 6)** — `work/scratch/state_sync_test.mjs` (plain node ESM, imports the module directly, fake worker):
   - Sequential request confirms resolve correctly.
   - Concurrent sandbox-reset + benchmark-style change: second waits on mutex; confirming #1 does NOT resolve #2 (no cross-resolve); both settle in order.
   - No-confirmation request rejects after timeout; `pendingCount` returns to 0; a subsequent request still works (deadlock broken).
   - `abortPending` rejects all in-flight; stale/unknown-id `confirm` ignored; mutex queue keeps flowing after a rejected task.
   - Plus `node --check` on edited files (package.json has `"type": "module"`) and `npx vite build` exit 0.

## Contention evidence (why this run aborted)

- `work/DEV_LOG.md` `@@@ ACTIVE_WORKERS @@@`: `- [ACTIVE] ID: LINT-01 | AGENT: general (Code Quality Tooling Agent) | BRANCH: main | FILES: package.json, eslint.config.js, .prettierrc, .prettierignore, ..., src/**, work/audit/linting_setup.md, work/audit/fixes_applied.md, work/DEV_LOG.md`
- Board message from ses_db28fcaf3ffeA3P31DZw5E780f (LINT-01): running `eslint src/ --fix` + `prettier --write src/` across the whole src/ tree including src/main.js; its lease covers src/**.
- All task targets (src/main.js, src/physics/physics.worker.js, new src/core/* file, work/audit/fixes_applied.md) fall inside that lease ⇒ LOCK CONTENTION RULE ⇒ abort, no modification, no waiting.

## Reschedule note

After LINT-01 completes and its lease line is removed from `@@@ ACTIVE_WORKERS @@@`: re-read `src/main.js` + `src/physics/physics.worker.js` fresh (the prettier pass will have reformatted them — old line numbers/indentation will not match), then apply this design. Re-read `work/audit/fixes_applied.md` immediately before appending (shared append-only file).