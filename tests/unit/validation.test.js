import { describe, it, expect } from "vitest";
import {
  sanitizeText,
  validateName,
  validateScore,
  validateSystem,
  validateSubmission,
  NAME_MAX_LENGTH,
  SCORE_MIN,
  SCORE_MAX,
  FIELD_LIMITS,
  CPU_CORES_MAX,
  MEMORY_GB_MAX,
} from "../../src/validation.js";

// Unit tests for the shared validation/sanitization module (testing report
// T1). This module is the server-side half of the stored-XSS defense (C1),
// so the character-rule and boundary assertions below are security-relevant:
// they lock the reject/strip contract that server.js and main.js rely on.

describe("validation.js — sanitizeText", () => {
  it("strips HTML-significant chars AND every control char globally (TEST-T1-F3 FIXED)", () => {
    expect(sanitizeText("<script>alert(1)</script>", 100)).toBe("scriptalert(1)/script");
    // "&" stripped leaves "A  B"; whitespace collapse then trims to "A B".
    expect(sanitizeText("A & B", 100)).toBe("A B");

    // TEST-T1-F3 FIXED: CONTROL_CHARS_RE now carries the `g` flag (via a
    // second, global regex variant — validateName keeps the non-global
    // CONTROL_CHARS_TEST_RE for .test() so its check stays stateless), so
    // sanitizeText strips EVERY control character, not just the first: the
    // NUL and DEL controls in the input below are both removed. The
    // previously locked buggy behavior (expected "...e<DEL>" — a second
    // control char surviving into stored system fields, violating the
    // module's documented "strip control characters" contract) is inverted.
    // eslint-disable-next-line no-control-regex
    expect(sanitizeText("a\u0000b<c>d&e\u007F", 100)).toBe("abcde");
  });

  it("collapses whitespace, trims, and caps at maxLength", () => {
    expect(sanitizeText("  a \n\t b  ", 100)).toBe("a b");
    expect(sanitizeText("abcdef", 3)).toBe("abc");
    expect(sanitizeText("abc", 3)).toBe("abc"); // exact length untouched
  });

  it("returns null for non-strings and for results empty after cleaning", () => {
    expect(sanitizeText(123, 100)).toBeNull();
    expect(sanitizeText(null, 100)).toBeNull();
    expect(sanitizeText(undefined, 100)).toBeNull();
    expect(sanitizeText({}, 100)).toBeNull();
    expect(sanitizeText("", 100)).toBeNull();
    expect(sanitizeText("   ", 100)).toBeNull();
    expect(sanitizeText("<>&", 100)).toBeNull(); // only markup chars → empty
  });
});

describe("validation.js — validateName", () => {
  it("accepts a valid name and trims it (50-char boundary allowed)", () => {
    expect(validateName("Alice")).toEqual({ valid: true, value: "Alice" });
    expect(validateName("  Bob  ")).toEqual({ valid: true, value: "Bob" });
    const exactly50 = "a".repeat(NAME_MAX_LENGTH);
    expect(validateName(exactly50)).toEqual({ valid: true, value: exactly50 });
  });

  it("rejects non-strings and empty/whitespace-only names", () => {
    for (const bad of [123, null, undefined, {}, [], true]) {
      const result = validateName(bad);
      expect(result.valid).toBe(false);
      expect(result.error).toBe("Name must be a string");
    }
    expect(validateName("")).toEqual({ valid: false, error: "Name must not be empty" });
    expect(validateName("   ")).toEqual({ valid: false, error: "Name must not be empty" });
  });

  it("rejects names longer than 50 characters", () => {
    const result = validateName("a".repeat(NAME_MAX_LENGTH + 1));
    expect(result.valid).toBe(false);
    expect(result.error).toContain("at most 50");
  });

  it("rejects control characters and the markup characters <, >, &", () => {
    // eslint-disable-next-line no-control-regex
    const ctrl = validateName("Bad\u0000Name");
    expect(ctrl.valid).toBe(false);
    expect(ctrl.error).toContain("printable");

    for (const char of ["<", ">", "&"]) {
      const result = validateName(`Na${char}me`);
      expect(result.valid).toBe(false);
      expect(result.error).toContain("<, > or &");
    }
    // The canonical XSS payload must be rejected, not stripped.
    expect(validateName("<script>alert(1)</script>").valid).toBe(false);
  });
});

describe("validation.js — validateScore", () => {
  it("accepts integers within [SCORE_MIN, SCORE_MAX] including both boundaries", () => {
    expect(validateScore(SCORE_MIN)).toEqual({ valid: true, value: SCORE_MIN });
    expect(validateScore(SCORE_MAX)).toEqual({ valid: true, value: SCORE_MAX });
    expect(validateScore(424242)).toEqual({ valid: true, value: 424242 });
  });

  it("rejects non-numbers, NaN, and Infinity", () => {
    for (const bad of ["123", null, undefined, {}, []]) {
      expect(validateScore(bad)).toEqual({ valid: false, error: "Score must be a finite number" });
    }
    expect(validateScore(NaN).error).toBe("Score must be a finite number");
    expect(validateScore(Infinity).error).toBe("Score must be a finite number");
    expect(validateScore(-Infinity).error).toBe("Score must be a finite number");
  });

  it("rejects non-integer numbers", () => {
    expect(validateScore(1.5)).toEqual({ valid: false, error: "Score must be an integer" });
    expect(validateScore(-2.5)).toEqual({ valid: false, error: "Score must be an integer" });
  });

  it("rejects out-of-range values below SCORE_MIN and above SCORE_MAX", () => {
    expect(validateScore(0).error).toContain("at least");
    expect(validateScore(-100).error).toContain("at least");
    expect(validateScore(SCORE_MAX + 1).error).toContain("at most");
    expect(validateScore(1e12).valid).toBe(false);
  });
});

describe("validation.js — validateSystem", () => {
  it("treats undefined/null as a valid all-null system; rejects wrong shapes", () => {
    const empty = {
      gpu: null,
      cpuCores: null,
      os: null,
      browser: null,
      browserVersion: null,
      memory: null,
      screenResolution: null,
      architecture: null,
    };
    expect(validateSystem(undefined)).toEqual({ valid: true, value: empty });
    expect(validateSystem(null)).toEqual({ valid: true, value: empty });

    for (const bad of ["str", 42, [], true]) {
      const result = validateSystem(bad);
      expect(result.valid).toBe(false);
      expect(result.error).toBe("system must be an object");
    }
  });

  it("sanitizes free-text fields, caps lengths, ignores unknown keys, nulls missing ones", () => {
    // eslint-disable-next-line no-control-regex
    const result = validateSystem({
      gpu: "  NVIDIA <GeForce> RTX\u0000 4090  ",
      os: "Windows",
      unknownKey: "ignored",
      // browser/browserVersion/memory/screenResolution/architecture omitted
    });
    expect(result.valid).toBe(true);
    expect(result.value.gpu).toBe("NVIDIA GeForce RTX 4090");
    expect(result.value.os).toBe("Windows");
    expect(result.value.browser).toBeNull();
    expect(result.value.memory).toBeNull();
    expect(result.value).not.toHaveProperty("unknownKey");

    // Length caps: gpu capped at FIELD_LIMITS.gpu.
    const capped = validateSystem({ gpu: "x".repeat(FIELD_LIMITS.gpu + 50) });
    expect(capped.value.gpu).toHaveLength(FIELD_LIMITS.gpu);
  });

  it("rejects wrong-typed text fields with a field-specific error", () => {
    expect(validateSystem({ gpu: 123 })).toEqual({
      valid: false,
      error: "system.gpu must be a string",
    });
    expect(validateSystem({ cpuCores: "8" }).valid).toBe(false);
  });

  it("enforces cpuCores and memory integer bounds", () => {
    expect(validateSystem({ cpuCores: 8 }).value.cpuCores).toBe(8);
    expect(validateSystem({ cpuCores: CPU_CORES_MAX }).value.cpuCores).toBe(CPU_CORES_MAX);
    expect(validateSystem({ cpuCores: 0 }).valid).toBe(false);
    expect(validateSystem({ cpuCores: CPU_CORES_MAX + 1 }).valid).toBe(false);
    expect(validateSystem({ cpuCores: 2.5 }).valid).toBe(false);
    expect(validateSystem({ cpuCores: -4 }).valid).toBe(false);

    expect(validateSystem({ memory: 16 }).value.memory).toBe(16);
    expect(validateSystem({ memory: MEMORY_GB_MAX }).value.memory).toBe(MEMORY_GB_MAX);
    expect(validateSystem({ memory: 0 }).valid).toBe(false);
    expect(validateSystem({ memory: MEMORY_GB_MAX + 1 }).valid).toBe(false);
    expect(validateSystem({ memory: 7.5 }).valid).toBe(false);
  });
});

describe("validation.js — validateSubmission", () => {
  it("returns sanitized data for a valid body", () => {
    const result = validateSubmission({
      name: "  Alice  ",
      score: 424242,
      system: { gpu: "Test <GPU>", cpuCores: 8 },
    });
    expect(result.valid).toBe(true);
    expect(result.data).toEqual({
      name: "Alice",
      score: 424242,
      system: {
        gpu: "Test GPU",
        cpuCores: 8,
        os: null,
        browser: null,
        browserVersion: null,
        memory: null,
        screenResolution: null,
        architecture: null,
      },
    });
  });

  it("aggregates errors across name, score, and system", () => {
    const result = validateSubmission({
      name: "<script>",
      score: -1,
      system: { gpu: 123 },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(3);
    expect(result.errors[0]).toContain("<, > or &");
    expect(result.errors[1]).toContain("at least");
    expect(result.errors[2]).toContain("system.gpu");
  });

  it("rejects non-object bodies (arrays, null, strings) with a single error", () => {
    for (const bad of [null, undefined, "str", 42, []]) {
      const result = validateSubmission(bad);
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual(["Request body must be a JSON object"]);
    }
  });
});
