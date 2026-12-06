/**
 * Shared leaderboard input validation & sanitization.
 *
 * Used by BOTH the Express API (server.js) and the browser client
 * (src/main.js) so identical rules are enforced before any data is
 * persisted or rendered. This module is the server-side half of the
 * stored-XSS defense: it rejects/strips HTML-significant characters
 * (<, >, &) and control characters from every user-controlled string
 * before it can reach the database or the DOM.
 *
 * Environment-agnostic (no Node.js or DOM APIs) so Vite can bundle it
 * for the client and Node.js can import it directly for the server.
 */

// --- Limits ----------------------------------------------------------------

export const NAME_MAX_LENGTH = 50;
export const SCORE_MIN = 1;
export const SCORE_MAX = 1_000_000_000; // generous ceiling for benchmark points

// Max lengths (characters) for free-text system fields.
export const FIELD_LIMITS = {
  gpu: 200,
  os: 100,
  browser: 100,
  browserVersion: 50,
  screenResolution: 32,
  architecture: 50,
};

// Numeric ceilings for system fields.
export const CPU_CORES_MAX = 4096;
export const MEMORY_GB_MAX = 1024;

// --- Character rules ---------------------------------------------------------

// C0/C1 control characters + DEL: never allowed in stored text.
// no-control-regex is disabled below on purpose: this validator must
// intentionally match control characters in order to strip/reject them.
// Two variants, mirroring the MARKUP_CHARS pair below: non-global for
// .test() (a g-flagged regex advances lastIndex across .test() calls, so a
// single shared global regex would make validateName's check stateful and
// eventually miss control chars) and global for .replace() — TEST-T1-F3 fix:
// without `g`, sanitizeText stripped only the FIRST control character and
// every subsequent one survived into stored system fields.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_TEST_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g;

// HTML-significant characters: stripped so stored values can never form markup.
// Two variants: non-global for .test() (stateless) and global for .replace().
const MARKUP_CHARS_TEST_RE = /[<>&]/;
const MARKUP_CHARS_RE = /[<>&]/g;

// --- Primitives --------------------------------------------------------------

/**
 * Sanitize a free-text field: strip control characters and HTML-significant
 * characters (<, >, &), collapse whitespace, trim, and cap length.
 * Returns null when the input is not a string or the result is empty.
 */
export function sanitizeText(value, maxLength) {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(CONTROL_CHARS_RE, "")
    .replace(MARKUP_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Validate a leaderboard display name.
 * Rules: string, 1..50 characters after trim, printable only (no control
 * characters), and must not contain the HTML-significant characters
 * <, > or & (rejected, not silently stripped, so the submitter gets a
 * clear error). Returns { valid, value?, error? }.
 */
export function validateName(value) {
  if (typeof value !== "string") {
    return { valid: false, error: "Name must be a string" };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: "Name must not be empty" };
  }
  if (trimmed.length > NAME_MAX_LENGTH) {
    return { valid: false, error: `Name must be at most ${NAME_MAX_LENGTH} characters` };
  }
  if (CONTROL_CHARS_TEST_RE.test(trimmed)) {
    return { valid: false, error: "Name must contain printable characters only" };
  }
  if (MARKUP_CHARS_TEST_RE.test(trimmed)) {
    return { valid: false, error: "Name must not contain the characters <, > or &" };
  }
  return { valid: true, value: trimmed };
}

/**
 * Validate a benchmark score.
 * Rules: finite integer, >= SCORE_MIN, <= SCORE_MAX.
 * Returns { valid, value?, error? }.
 */
export function validateScore(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { valid: false, error: "Score must be a finite number" };
  }
  if (!Number.isInteger(value)) {
    return { valid: false, error: "Score must be an integer" };
  }
  if (value < SCORE_MIN) {
    return { valid: false, error: `Score must be at least ${SCORE_MIN}` };
  }
  if (value > SCORE_MAX) {
    return { valid: false, error: `Score must be at most ${SCORE_MAX}` };
  }
  return { valid: true, value };
}

/**
 * Validate/normalize the optional `system` object. Every field is
 * type-checked; free-text fields are sanitized (control chars and
 * <, >, & stripped); numeric fields must be positive integers within
 * bounds. Unknown keys are ignored. Missing/invalid optional fields
 * become null. Returns { valid, value?: { gpu, cpuCores, os, browser,
 * browserVersion, memory, screenResolution, architecture }, error? }.
 */
export function validateSystem(system) {
  if (system === undefined || system === null) {
    return { valid: true, value: emptySystem() };
  }
  if (typeof system !== "object" || Array.isArray(system)) {
    return { valid: false, error: "system must be an object" };
  }

  const out = emptySystem();

  // Free-text fields: sanitize with per-field length caps.
  const textFields = [
    ["gpu", FIELD_LIMITS.gpu],
    ["os", FIELD_LIMITS.os],
    ["browser", FIELD_LIMITS.browser],
    ["browserVersion", FIELD_LIMITS.browserVersion],
    ["screenResolution", FIELD_LIMITS.screenResolution],
    ["architecture", FIELD_LIMITS.architecture],
  ];
  for (const [key, maxLen] of textFields) {
    const raw = system[key];
    if (raw === undefined || raw === null) continue; // optional
    if (typeof raw !== "string") {
      return { valid: false, error: `system.${key} must be a string` };
    }
    out[key] = sanitizeText(raw, maxLen); // null when empty after sanitizing
  }

  // cpuCores: positive integer within bounds.
  if (system.cpuCores !== undefined && system.cpuCores !== null) {
    if (
      typeof system.cpuCores !== "number" ||
      !Number.isInteger(system.cpuCores) ||
      system.cpuCores < 1 ||
      system.cpuCores > CPU_CORES_MAX
    ) {
      return {
        valid: false,
        error: `system.cpuCores must be an integer between 1 and ${CPU_CORES_MAX}`,
      };
    }
    out.cpuCores = system.cpuCores;
  }

  // memory (GB): positive integer within bounds.
  if (system.memory !== undefined && system.memory !== null) {
    if (
      typeof system.memory !== "number" ||
      !Number.isInteger(system.memory) ||
      system.memory < 1 ||
      system.memory > MEMORY_GB_MAX
    ) {
      return {
        valid: false,
        error: `system.memory must be an integer between 1 and ${MEMORY_GB_MAX}`,
      };
    }
    out.memory = system.memory;
  }

  return { valid: true, value: out };
}

function emptySystem() {
  return {
    gpu: null,
    cpuCores: null,
    os: null,
    browser: null,
    browserVersion: null,
    memory: null,
    screenResolution: null,
    architecture: null,
  };
}

/**
 * Validate a full POST /leaderboard submission body.
 * Returns { valid, data?: { name, score, system }, errors?: string[] }.
 * `data` contains only validated/sanitized values; the server should
 * persist `data` and never the raw request body.
 */
export function validateSubmission(body) {
  const errors = [];

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { valid: false, errors: ["Request body must be a JSON object"] };
  }

  const nameResult = validateName(body.name);
  if (!nameResult.valid) errors.push(nameResult.error);

  const scoreResult = validateScore(body.score);
  if (!scoreResult.valid) errors.push(scoreResult.error);

  const systemResult = validateSystem(body.system);
  if (!systemResult.valid) errors.push(systemResult.error);

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    data: {
      name: nameResult.value,
      score: scoreResult.value,
      system: systemResult.value,
    },
  };
}
