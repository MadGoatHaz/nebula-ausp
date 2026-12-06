// Single source of truth for the particle-buffer protocol shared between the
// main thread (src/main.js) and the physics worker (src/physics/physics.worker.js).
//
// Fixes audit finding M35: these values used to be duplicated as magic numbers
// in both files (STRIDE = 6, inactive markers 99998/99999, 500000 cap). Tests
// can now assert cross-file agreement against this module instead of parsing
// source (work/audit/testing_infrastructure_report.md, Phase T0 item 5).
//
// Note: client configuration (API base URL) deliberately lives in
// src/core/config.js — this module covers the particle-buffer protocol only.

// Float32Array layout per particle: [x, y, z, vx, vy, vz].
// main.js reads positions/velocities at offset `i * PARTICLE_STRIDE`;
// physics.worker.js writes them at the same offsets.
export const PARTICLE_STRIDE = 6;

// Inactive-particle protocol:
// - physics.worker.js writes INACTIVE_SENTINEL into the x slot to mark a
//   particle slot consumed/deactivated.
// - main.js (and the worker's isActive check) treat any x at or above
//   INACTIVE_X_THRESHOLD as "skip this particle".
// The sentinel must stay strictly greater than the threshold, and both sides
// of the shared-buffer boundary must keep using these two values.
export const INACTIVE_X_THRESHOLD = 99998;
export const INACTIVE_SENTINEL = 99999;

// Particle-count cap. main.js uses it to allocate instance buffers and as the
// hard ceiling for updates; physics.worker.js uses it as the fallback when an
// `init` message omits `maxParticles`. Both sides must agree.
export const MAX_PARTICLES = 500000;
