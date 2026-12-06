// Shared client configuration — single source of truth for the leaderboard
// API base URL (fixes audit findings S-H2 / hardcoded localhost fingerprint
// exfil: production used to POST visitor system data to their own port 3000).
//
// Resolution order:
//   1. VITE_API_URL build/runtime env var (set this in production, e.g.
//      `.env.production` or CI: VITE_API_URL=https://your-api-host.example.com)
//   2. Fallback to the local development server.
//
// Vite statically replaces `import.meta.env.VITE_API_URL` at build time, so
// the production bundle contains the configured URL, never a hardcoded one.

const DEV_API_BASE_URL = "http://localhost:3000";

/**
 * Base URL of the leaderboard API (no trailing slash).
 * @type {string}
 */
export const API_BASE_URL = import.meta.env.VITE_API_URL || DEV_API_BASE_URL;
