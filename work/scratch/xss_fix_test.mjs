// Verification harness for the stored-XSS fix validation module.
// Run: node work/scratch/xss_fix_test.mjs
import {
    validateName,
    validateScore,
    validateSystem,
    validateSubmission,
    sanitizeText,
    NAME_MAX_LENGTH,
    SCORE_MAX,
} from '../../src/validation.js';

let passed = 0;
let failed = 0;

function check(label, condition) {
    if (condition) {
        passed++;
        console.log(`PASS: ${label}`);
    } else {
        failed++;
        console.log(`FAIL: ${label}`);
    }
}

// --- 1. XSS payloads in name are rejected ---
const xssNames = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '"><svg/onload=alert(1)>',
    '<b>bold</b> & <i>italic</i>',
    'a&b',
    'a<b',
    'a>b',
];
for (const payload of xssNames) {
    const r = validateName(payload);
    check(`name rejects XSS payload: ${JSON.stringify(payload)}`, r.valid === false);
}

// Quotes/semicolons without <> & are printable text; they are inert because
// every render sink now uses textContent. They are accepted by design.
check('name accepts quote-only payload as inert text', validateName("';alert(1)//").valid === true);

// --- 2. Control characters / length / empty ---
check('name rejects control chars', validateName('ali\u0000ce\u001b').valid === false);
check('name rejects >50 chars', validateName('a'.repeat(NAME_MAX_LENGTH + 1)).valid === false);
check('name accepts exactly 50 chars', validateName('a'.repeat(NAME_MAX_LENGTH)).valid === true);
check('name rejects empty/whitespace', validateName('   ').valid === false);
check('name trims whitespace', validateName('  Alice  ').value === 'Alice');
check('name accepts unicode printable', validateName('José Ñ€ 日本').valid === true);
check('name rejects non-string', validateName(123).valid === false);

// --- 3. /g regex statelessness regression (validateName called repeatedly) ---
const seq = ['<b>x</b>', 'Alice', '<img>', 'Bob', '<svg>'];
const seqResults = seq.map(n => validateName(n).valid);
check('repeated validateName is stateless', JSON.stringify(seqResults) === JSON.stringify([false, true, false, true, false]));

// --- 4. Score validation ---
check('score accepts integer', validateScore(12345).valid === true);
check('score rejects 0', validateScore(0).valid === false);
check('score rejects negative', validateScore(-5).valid === false);
check('score rejects float', validateScore(1.5).valid === false);
check('score rejects NaN', validateScore(NaN).valid === false);
check('score rejects Infinity', validateScore(Infinity).valid === false);
check('score rejects string', validateScore('100').valid === false);
check('score rejects over ceiling', validateScore(SCORE_MAX + 1).valid === false);
check('score accepts ceiling', validateScore(SCORE_MAX).valid === true);

// --- 5. System field sanitization ---
const sysResult = validateSystem({
    gpu: '<img src=x onerror=alert(1)> Radeon RX 7900',
    os: 'Linux\u0000 6.1',
    browser: 'Chrome',
    browserVersion: '120.0',
    memory: 32,
    cpuCores: 16,
    screenResolution: '2560x1440',
    architecture: 'x86_64',
});
check('system valid', sysResult.valid === true);
check('system.gpu strips <> &', sysResult.value.gpu === 'img src=x onerror=alert(1) Radeon RX 7900');
check('system.os strips control chars', sysResult.value.os === 'Linux 6.1');
check('system.memory kept', sysResult.value.memory === 32);
check('system.cpuCores kept', sysResult.value.cpuCores === 16);

check('system rejects string cpuCores', validateSystem({ cpuCores: '8' }).valid === false);
check('system rejects negative cpuCores', validateSystem({ cpuCores: -1 }).valid === false);
check('system rejects absurd cpuCores', validateSystem({ cpuCores: 999999 }).valid === false);
check('system rejects string memory', validateSystem({ memory: '16' }).valid === false);
check('system rejects array', validateSystem([]).valid === false);
check('system accepts missing', validateSystem(undefined).valid === true);
check('system truncates over-long gpu', validateSystem({ gpu: 'G'.repeat(500) }).value.gpu.length === 200);

// --- 6. Full submission validation ---
const badBody = { name: '<script>alert(document.cookie)</script>', score: 100, system: { gpu: 'x' } };
const badResult = validateSubmission(badBody);
check('submission rejects XSS name', badResult.valid === false && badResult.errors.length > 0);

const goodBody = { name: 'Alice', score: 4200, system: { gpu: 'RTX 4090', cpuCores: 8, os: 'Windows', memory: 32 } };
const goodResult = validateSubmission(goodBody);
check('submission accepts valid body', goodResult.valid === true);
check('submission returns sanitized data', goodResult.data.name === 'Alice' && goodResult.data.score === 4200 && goodResult.data.system.gpu === 'RTX 4090');
check('submission fills missing system fields with null', goodResult.data.system.browser === null);

check('submission rejects null body', validateSubmission(null).valid === false);
check('submission rejects array body', validateSubmission([1, 2]).valid === false);
check('submission rejects missing score', validateSubmission({ name: 'A', system: {} }).valid === false);

// --- 7. sanitizeText primitive ---
// `/` is not stripped (spec: only <, >, &); without `<` it cannot open a tag.
check('sanitizeText strips markup + control', sanitizeText('<a>b</a>\u0007c', 100) === 'ab/ac');
check('sanitizeText rejects non-string', sanitizeText(42, 100) === null);
check('sanitizeText returns null for empty', sanitizeText('  \u0000 ', 100) === null);

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);