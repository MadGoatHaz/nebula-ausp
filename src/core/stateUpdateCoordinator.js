/**
 * StateUpdateCoordinator — correlated, timeout-bounded simulation state
 * updates between the sandbox UI and the benchmark controller.
 *
 * Fixes audit items C5/A11 (resetParticlesSafely deadlock + resolver race):
 *
 *  - The old design used a single shared `resolveStateUpdate` slot. Two
 *    concurrent waiters (e.g. a sandbox particle reset and a benchmark
 *    stage change) overwrote each other's resolver and cross-resolved,
 *    leaving one caller hanging forever.
 *  - The old await was untimed. If the worker never confirmed (crash per
 *    C4, or hidden-tab rAF throttling preventing the piggybacked state
 *    message from ever being sent), `particleResetInProgress` stayed true
 *    and every subsequent reset queued forever.
 *
 * This coordinator guarantees:
 *  1. Per-request correlation: every request gets a unique id; the worker
 *     echoes it back in its `state_updated` reply and `confirm(id)`
 *     resolves exactly one waiter.
 *  2. Bounded waiting: each request has a timeout (default 5s) that
 *     rejects the promise, clears the slot, and logs the timeout.
 *  3. Mutual exclusion: a FIFO mutex serializes sandbox resets against
 *     benchmark-driven state changes, so they can never interleave on the
 *     wire or cross-resolve.
 */

export const STATE_UPDATE_TIMEOUT_MS = 5000;

export class StateUpdateCoordinator {
  constructor(options = {}) {
    this.timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : STATE_UPDATE_TIMEOUT_MS;
    this.onLog = typeof options.onLog === "function" ? options.onLog : () => {};

    /** @type {Map<string, {resolve: Function, reject: Function, timer: *, label: string}>} */
    this.pending = new Map();

    this.nextId = 1;
    this.activeId = null; // id of the in-flight (lock-holding) request, if any
    this.lockHeld = false;
    this.waitQueue = []; // resolve functions waiting for the mutex, FIFO
  }

  /** Correlation id of the in-flight request (piggybacked onto worker messages). */
  get activeRequestId() {
    return this.activeId;
  }

  /** True while any request holds the mutex (active or queued). */
  get isBusy() {
    return this.lockHeld || this.waitQueue.length > 0;
  }

  _acquireLock() {
    return new Promise((resolve) => {
      if (!this.lockHeld) {
        this.lockHeld = true;
        resolve();
      } else {
        this.waitQueue.push(resolve);
      }
    });
  }

  _releaseLock() {
    const next = this.waitQueue.shift();
    if (next) {
      // Hand the lock straight to the next waiter; it stays held.
      next();
    } else {
      this.lockHeld = false;
    }
  }

  /**
   * Register a state update, apply it via `prepare()` (synchronously, once
   * the mutex is held so no other source can interleave), then wait for the
   * worker's `state_updated` confirmation carrying this request's id.
   *
   * @param {string} label - human-readable source tag (e.g. "sandbox-reset").
   * @param {Function} [prepare] - sync callback applied while holding the lock.
   * @returns {Promise<string>} resolves with the correlation id on confirmation.
   * @throws if `prepare()` throws, or the worker does not confirm in time.
   */
  async request(label = "unlabeled", prepare = null) {
    await this._acquireLock();

    const requestId = `su-${this.nextId++}`;
    this.activeId = requestId;

    try {
      if (typeof prepare === "function") {
        prepare();
      }

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          // Timeout: the worker never confirmed (crash, throttled tab, or
          // lost message). Reject so callers recover instead of deadlocking.
          this.pending.delete(requestId);
          const error = new Error(
            `State update ${requestId} (${label}) not confirmed by worker ` +
              `within ${this.timeoutMs}ms`
          );
          this.onLog("error", {
            type: "state_update_timeout",
            requestId,
            label,
            message: error.message,
          });
          reject(error);
        }, this.timeoutMs);
        this.pending.set(requestId, { resolve, reject, timer, label });
      });
      return requestId;
    } finally {
      this.activeId = null;
      this._releaseLock();
    }
  }

  /**
   * Resolve the waiter registered for `requestId` (worker confirmation).
   * @returns {boolean} true if a matching pending request was resolved.
   */
  confirm(requestId) {
    const entry = requestId != null ? this.pending.get(requestId) : null;
    if (!entry) {
      return false;
    }
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve();
    return true;
  }

  /**
   * Reject every still-pending request (worker crash / restart). The
   * rejected requests' `request()` finally-blocks release the mutex, so
   * queued callers proceed instead of hanging behind a dead worker.
   */
  rejectAll(reason = "state update aborted") {
    for (const [requestId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason} (pending ${requestId}, ${entry.label})`));
    }
    this.pending.clear();
  }

  /** Telemetry snapshot for tests/debugging. */
  snapshot() {
    return {
      activeId: this.activeId,
      lockHeld: this.lockHeld,
      queued: this.waitQueue.length,
      pending: Array.from(this.pending.keys()),
    };
  }
}
