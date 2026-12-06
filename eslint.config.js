import js from "@eslint/js";
import globals from "globals";
import prettierConfig from "eslint-config-prettier";
import prettierPlugin from "eslint-plugin-prettier";

/**
 * ESLint flat config (ESLint 10) for nebula-ausp.
 *
 * Layout:
 *  - Global ignores for build output, vendored/stale trees, and generated data.
 *  - @eslint/js recommended baseline for all JS.
 *  - Browser block for the Vite client app (src/).
 *  - Worker block for the physics worker (Web Worker globals).
 *  - Node block for the Express API server and build tooling configs.
 *  - Prettier integration (eslint-plugin-prettier) + eslint-config-prettier
 *    last so formatting never conflicts with lint rules.
 */
export default [
  {
    ignores: [
      "dist/",
      "node_modules/",
      "nebula-ausp-fresh/",
      "work/",
      "public/",
      "*.db",
    ],
  },

  js.configs.recommended,

  {
    // Browser client application (Vite ESM bundle).
    files: ["src/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      // Code-quality rules requested by the testing/audit report.
      "no-unused-vars": [
        "error",
        {
          args: "after-used",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-unreachable": "error",
      "consistent-return": "warn",
      // Debug logging is fine in dev but should be flagged before prod.
      "no-console": ["warn", { allow: ["warn", "error"] }],
      // Error handling hygiene: no silently swallowed failures,
      // promises must reject with Error objects.
      "no-empty": ["error", { allowEmptyCatch: false }],
      "prefer-promise-reject-errors": "error",
      "no-fallthrough": "error",
      "no-duplicate-case": "error",
      "no-self-assign": "error",
      "no-useless-assignment": "error",
    },
  },

  {
    // Physics worker runs in a Web Worker scope (no window/document).
    files: ["src/physics/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.worker,
      },
    },
  },

  {
    // Node-side code: Express API server + build tooling configs.
    files: ["server.js", "vite.config.js", "*.config.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-console": "off", // server logs to stdout are intentional
      "no-unused-vars": [
        "error",
        {
          args: "after-used",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-unreachable": "error",
      "no-empty": ["error", { allowEmptyCatch: false }],
      "prefer-promise-reject-errors": "error",
    },
  },

  {
    // Run Prettier as an ESLint rule so `lint:fix` also fixes formatting.
    plugins: {
      prettier: prettierPlugin,
    },
    rules: {
      "prettier/prettier": "warn",
    },
  },

  // Must come last: disables ESLint rules that conflict with Prettier.
  prettierConfig,
];