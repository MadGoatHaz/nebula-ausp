// BUGFIX-T1 smoke test for the TEST-T1-F3 fix (src/validation.js).
// Control characters are built via String.fromCharCode so this file
// contains no backslash escapes at all.
import {
  sanitizeText,
  validateName,
  validateSystem,
  validateSubmission,
} from "../../src/validation.js";

const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(127);
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) {
    pass++;
    console.log("PASS", name);
  } else {
    fail++;
    console.log("FAIL", name);
  }
}

// F3 fix: EVERY control char stripped (previously only the first).
check(
  "multi-control strip (NUL + DEL)",
  sanitizeText("a" + NUL + "b<c>d&e" + DEL, 100) === "abcde"
);

// Regression guards: existing contract unchanged.
check(
  "markup strip",
  sanitizeText("<script>alert(1)</script>", 100) === "scriptalert(1)/script"
);
check("amp + whitespace collapse", sanitizeText("A & B", 100) === "A B");
check(
  "NL/TAB stripped then ws collapsed",
  sanitizeText("  a " + NL + TAB + " b  ", 100) === "a b"
);
check("empty -> null", sanitizeText("   ", 100) === null);
check("length cap", sanitizeText("abcdef", 3) === "abc");

// validateName statelessness guard: a g-flagged shared regex would
// advance lastIndex across .test() calls and later miss control chars.
let stateless = true;
for (let i = 0; i < 5; i++) {
  if (validateName("Bad" + NUL + "Name").valid !== false) stateless = false;
  if (validateName("Good Name").valid !== true) stateless = false;
  if (validateName(NUL + "Bad").valid !== false) stateless = false;
  if (validateName("Bad" + DEL).valid !== false) stateless = false;
}
check("validateName stateless x5", stateless);

// System path: control char mid-field stripped.
const sys = validateSystem({ gpu: "  NVIDIA <GeForce> RTX" + NUL + " 4090  " });
check(
  "system gpu sanitize",
  sys.value.gpu === "NVIDIA GeForce RTX 4090"
);

// Submission path.
const sub = validateSubmission({
  name: "Alice",
  score: 42,
  system: { gpu: "a" + NUL + "b" },
});
check(
  "submission sanitize",
  sub.valid === true && sub.data.system.gpu === "ab"
);

console.log(fail === 0 ? "ALL " + pass + " CHECKS PASS" : fail + " FAILURES");
process.exit(fail === 0 ? 0 : 1);