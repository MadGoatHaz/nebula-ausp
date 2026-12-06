import { defineConfig } from "vite";
import { resolve } from "path";

export default defineConfig({
  base: "/nebula-ausp/",
  build: {
    // Audit P-H8: explicit modern-browser target. src/ uses at most ES2020
    // syntax (optional chaining / nullish coalescing — verified), so this
    // avoids over-transpilation bloat while pinning the output independently
    // of Vite's shifting default.
    target: ["es2020", "chrome90", "edge90", "firefox90", "safari14"],
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        leaderboard: resolve(__dirname, "leaderboard.html"),
      },
      output: {
        // Audit P-H8: split heavy vendor deps into stable chunks. The main
        // chunk used to inline Three.js (~149 KB gzip total) so every app
        // change busted users' vendor cache; now app edits only invalidate
        // the small app chunk.
        manualChunks(id) {
          if (id.includes("node_modules/three/")) return "three";
          if (id.includes("node_modules/lil-gui/")) return "lil-gui";
        },
      },
    },
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});
