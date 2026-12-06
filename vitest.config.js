import { defineConfig } from "vitest/config";

// Vitest configuration — work/audit/testing_infrastructure_report.md T0-6.
//
// Environments:
//  - Default is `node`: server/API tests, core-logic tests, and future
//    worker-protocol tests all run without a DOM.
//  - UI/DOM tests opt into jsdom per file with a docblock as the first line
//    of the test file:
//        // @vitest-environment jsdom
//    (Vitest 5 removed `environmentMatchGlobs`; per-file docblocks and the
//    `projects` field are the supported mechanisms — verified against the
//    installed vitest 5.1.2 type definitions, not guessed.)
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.{test,spec}.{js,mjs,cjs}"],
    exclude: ["node_modules/**", "dist/**", "nebula-ausp-fresh/**", "work/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      reportsDirectory: "coverage",
      // Scope coverage to the layers that are unit-testable today: the API
      // server and the core/validation logic. Three.js-heavy UI files
      // (main.js, scene.js, ui.js) and the physics worker are better covered
      // at E2E / worker-test level in later phases — the report explicitly
      // says a repo-wide percentage is NOT a goal.
      include: ["server.js", "src/core/**/*.js", "src/validation.js"],
      exclude: ["node_modules/**", "dist/**"],
      // Thresholds intentionally NOT set yet: the suite is currently
      // smoke-level and would fail any meaningful gate. Plan (report §1.5):
      // src/core/** >= 70% line coverage after T1/T2 land; server.js route
      // coverage 100% after T3. Add a `thresholds` block here then.
    },
  },
});
