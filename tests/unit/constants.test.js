import { describe, it, expect } from "vitest";
import {
  PARTICLE_STRIDE,
  INACTIVE_X_THRESHOLD,
  INACTIVE_SENTINEL,
  MAX_PARTICLES,
} from "../../src/core/constants.js";

// Smoke-level unit tests for the shared particle-protocol constants module
// (audit M35 / testing report T0-5). The module is the single source of
// truth imported by src/main.js and src/physics/physics.worker.js; these
// assertions lock the historical wire-format values so a refactor cannot
// silently change the shared-buffer layout.
describe("shared particle-protocol constants (src/core/constants.js)", () => {
  it("defines the 6-component Float32 particle layout", () => {
    expect(PARTICLE_STRIDE).toBe(6); // x, y, z, vx, vy, vz
  });

  it("keeps the inactive sentinel strictly above the skip threshold", () => {
    expect(INACTIVE_SENTINEL).toBeGreaterThan(INACTIVE_X_THRESHOLD);
  });

  it("preserves the historical protocol values", () => {
    expect(INACTIVE_X_THRESHOLD).toBe(99998);
    expect(INACTIVE_SENTINEL).toBe(99999);
    expect(MAX_PARTICLES).toBe(500000);
  });
});
