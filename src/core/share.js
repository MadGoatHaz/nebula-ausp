// Social sharing of benchmark results (feature expansion plan Phase 3,
// P1.6: "Share card (PNG + Web Share API) + deep links").
//
// Three share surfaces live here:
//
//   1. Deep links — a compact share payload (score + short hardware summary
//      + optional leaderboard rank) is JSON-serialized, compressed with
//      lz-string, and embedded in the URL FRAGMENT (`#r=...`) rather than a
//      query param: fragments are never sent to servers, so a shared link
//      leaks nothing beyond what the recipient deliberately opens (privacy
//      requirement). `readSharedPayloadFromHash()` powers the app's
//      "view shared result" mode.
//
//   2. Share cards — a 1200x628 PNG (Twitter/Facebook optimal size) rendered
//      with the Canvas API: score, GPU, CPU, rank, system summary, the Nebula
//      logo (decorative — the card renders fine without it) and a QR code
//      pointing back at the deep link (qrcode-generator). Downloadable.
//
//   3. Web Share API — `navigator.share()` on capable browsers (mostly
//      mobile): text + deep link, plus the rendered card as a file when
//      `navigator.canShare({ files })` allows it.
//
// Everything URL/DOM-facing is defensive: a malformed fragment, an oversized
// QR payload, or a missing canvas backend must degrade (null / false), never
// throw into the app. Pure logic (payload build/encode/decode, social URL
// builders, QR module rendering) has no DOM dependency and is unit-tested;
// canvas construction is injectable via `createCanvas` for the same reason.

import LZString from "lz-string";
import qrcode from "qrcode-generator";

export const SHARE_SCHEMA_VERSION = "1.0.0";

// Twitter/Facebook optimal OG card dimensions.
export const SHARE_CARD_WIDTH = 1200;
export const SHARE_CARD_HEIGHT = 628;

export const SHARE_MIME_PNG = "image/png";

// URL fragment key carrying the compressed payload: `#r=<lz-string>`.
export const SHARE_HASH_KEY = "r";

const APP_NAME = "Nebula AUSP";
const APP_TAGLINE = "Universal System Profiler";

// --- Payload ------------------------------------------------------------
// Deliberately compact keys (s/g/c/r/m/sum/t): every byte is compressed
// into the shared URL, and QR capacity is finite.

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toIsoOrNull(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return null;
}

// Mirror of the GPU shortening used by main.js renderSystemInfo(): strip the
// verbose ANGLE wrapper, collapse whitespace, ellipsize very long renderer
// strings so the card and share text stay readable.
export function shortenGpuRenderer(renderer) {
  let str = String(renderer || "").trim();
  if (!str) return "Unknown";
  const angleMatch = /^ANGLE\s*\((.+)\)\s*$/i.exec(str);
  if (angleMatch && angleMatch[1]) {
    str = angleMatch[1].trim();
  }
  str = str.replace(/\s+/g, " ").trim();
  if (str.length > 60) {
    str = str.slice(0, 57).trimEnd() + "…";
  }
  return str || "Unknown";
}

function buildCpuLabel(caps) {
  if (typeof caps.cpuCores === "number" && caps.cpuCores > 0) {
    let label = `${caps.cpuCores} cores`;
    if (typeof caps.cpuThreads === "number" && caps.cpuThreads > caps.cpuCores) {
      label += ` / ${caps.cpuThreads} threads`;
    }
    return label;
  }
  if (typeof caps.cpuModel === "string" && caps.cpuModel.trim()) {
    return shortenGpuRenderer(caps.cpuModel); // reuse the ellipsis helper
  }
  return "Unknown";
}

// Build the minimal share payload from the live run objects. Every input is
// optional/defensive (mirrors buildExportPayload in export.js): sharing
// before/without a completed run must never throw.
//
//   controller        BenchmarkController (results.finalScore, finalScore)
//   systemCapabilities profiler.js capability object (+ systemSummary)
//   rank              leaderboard rank from the most recent submission, or null
//   appVersion        package.json version (injected by the caller)
//   now               injectable clock for deterministic timestamps
export function buildSharePayload({
  controller = null,
  systemCapabilities = {},
  rank = null,
  appVersion = "unknown",
  now = new Date(),
} = {}) {
  const caps = isPlainObject(systemCapabilities) ? systemCapabilities : {};
  const results = controller && isPlainObject(controller.results) ? controller.results : {};

  // Same score-source preference as the submit flow / export.js.
  const finalScore =
    typeof results.finalScore === "number"
      ? results.finalScore
      : controller && typeof controller.finalScore === "number"
        ? controller.finalScore
        : 0;

  const normalizedRank =
    typeof rank === "number" && Number.isFinite(rank) && rank > 0 ? Math.floor(rank) : null;

  return {
    v: SHARE_SCHEMA_VERSION,
    a: String(appVersion || "unknown"),
    s: finalScore,
    g: shortenGpuRenderer(caps.gpuRenderer),
    c: buildCpuLabel(caps),
    r: normalizedRank,
    m: typeof caps.memory === "number" ? caps.memory : null,
    sum: typeof caps.systemSummary === "string" ? caps.systemSummary : "",
    t: toIsoOrNull(now),
  };
}

// Accept payloads whose MAJOR version matches: minor/patch drift stays
// readable, incompatible shapes are rejected instead of rendering garbage.
function isSharePayload(value) {
  if (!isPlainObject(value)) return false;
  if (typeof value.v !== "string") return false;
  const major = SHARE_SCHEMA_VERSION.split(".")[0];
  if (value.v.split(".")[0] !== major) return false;
  return typeof value.s === "number" && Number.isFinite(value.s);
}

// --- URL encoding ---------------------------------------------------------

// lz-string's compressToEncodedURIComponent emits its URI-safe alphabet
// (alnum + "-" "$" "+" — never "/", "=", "%", "#", or "&"), so the payload
// survives URL parsing as a literal fragment value with no double-encoding
// games, and the QR code stays scannable.
export function encodeSharePayload(payload) {
  const json = JSON.stringify(payload);
  return LZString.compressToEncodedURIComponent(json);
}

export function decodeSharePayload(encoded) {
  if (typeof encoded !== "string" || !encoded) return null;
  try {
    const json = LZString.decompressFromEncodedURIComponent(encoded);
    if (!json) return null;
    const payload = JSON.parse(json);
    if (!isSharePayload(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

// Build the deep link. The payload rides in the FRAGMENT (#r=...), which
// browsers never send to the server — privacy by construction. Any pre-
// existing hash on the base URL is stripped so links never stack.
export function buildShareUrl(baseUrl, payload) {
  const encoded = encodeSharePayload(payload);
  const cleanBase = String(baseUrl || "").split("#")[0];
  return `${cleanBase}#${SHARE_HASH_KEY}=${encoded}`;
}

// Read a shared payload out of a location hash: accepts both "#r=..." and
// "r=...". Returns null for anything malformed or version-incompatible.
//
// NOTE: parsed manually, NOT via URLSearchParams — fragments follow RFC 3986
// where "+" is a literal, while URLSearchParams (x-www-form-urlencoded) would
// decode "+" as a space and corrupt lz-string output (its URI-safe alphabet
// includes "+"). Percent-decoding is applied for hand-written links; it is
// an identity transform for compressor output (which contains no "%").
export function readSharedPayloadFromHash(hash) {
  if (typeof hash !== "string" || !hash) return null;
  const cleaned = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!cleaned) return null;
  for (const part of cleaned.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq) !== SHARE_HASH_KEY) continue;
    let value = part.slice(eq + 1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // Invalid percent-escape: keep the raw value; lz-string's alphabet
      // survives undecoded, and decodeSharePayload() rejects anything else.
    }
    return decodeSharePayload(value);
  }
  return null;
}

// --- Share text + social targets ------------------------------------------

export function buildShareText(payload) {
  const isPayload = isSharePayload(payload);
  const score = isPayload ? payload.s : 0;
  const gpu = isPayload && typeof payload.g === "string" && payload.g ? payload.g : "my system";
  const rank = isPayload && payload.r ? ` (rank #${payload.r})` : "";
  return `I scored ${score.toLocaleString()} in the ${APP_NAME} benchmark on ${gpu}${rank}! Can you beat it?`;
}

export function buildTwitterShareUrl(shareUrl, text) {
  return (
    `https://twitter.com/intent/tweet?` +
    `url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(text)}`
  );
}

export function buildFacebookShareUrl(shareUrl) {
  return `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}`;
}

export function buildLinkedInShareUrl(shareUrl) {
  return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`;
}

export const SOCIAL_SHARE_TARGETS = {
  twitter: buildTwitterShareUrl,
  facebook: buildFacebookShareUrl,
  linkedin: buildLinkedInShareUrl,
};

// --- Web Share API ---------------------------------------------------------

export function nativeShareAvailable(nav) {
  const target = nav || (typeof navigator !== "undefined" ? navigator : null);
  return !!(target && typeof target.share === "function");
}

// Wrap navigator.share() with the three outcomes callers care about:
// shared / user-cancelled (AbortError — NOT an error toast) / real failure.
export async function shareNatively({ shareData, nav } = {}) {
  const target = nav || (typeof navigator !== "undefined" ? navigator : null);
  if (!nativeShareAvailable(target)) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    await target.share(shareData);
    return { ok: true, reason: "shared" };
  } catch (error) {
    if (error && error.name === "AbortError") {
      return { ok: false, reason: "cancelled" };
    }
    return { ok: false, reason: "error", error };
  }
}

// The rendered card as a File for navigator.share({ files }) — empty array
// whenever the platform can't do file sharing, so callers can branch on
// length without feature-sniffing twice.
export async function buildNativeShareFiles(canvas) {
  if (!canvas || typeof canvas.toBlob !== "function") return [];
  const blob = await new Promise((resolve) => {
    try {
      canvas.toBlob(resolve, SHARE_MIME_PNG);
    } catch {
      resolve(null);
    }
  });
  if (!blob || typeof File !== "function") return [];
  try {
    return [new File([blob], createShareCardFilename(), { type: SHARE_MIME_PNG })];
  } catch {
    return [];
  }
}

// --- QR code ----------------------------------------------------------------

// Render a QR code into a 2D context at (x, y) within a `size` px box.
// Returns false (never throws) when the payload is too large for the
// generator or the context is unusable — the card simply ships without QR.
export function renderQrToContext(ctx, text, x, y, size) {
  if (!ctx || typeof ctx.fillRect !== "function") return false;
  if (typeof text !== "string" || !text) return false;
  try {
    const qr = qrcode(0, "M"); // type 0 = auto-select version, ECC M
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    if (!count) return false;
    const cell = size / count;
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        if (qr.isDark(row, col)) {
          // +0.5 overlap hides sub-pixel hairlines between modules.
          ctx.fillRect(x + col * cell, y + row * cell, cell + 0.5, cell + 0.5);
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

// --- Share card rendering ----------------------------------------------------

function drawClippedText(ctx, text, x, y, maxWidth) {
  let str = String(text === null || text === undefined ? "" : text);
  if (!str) return;
  if (ctx.measureText(str).width <= maxWidth) {
    ctx.fillText(str, x, y);
    return;
  }
  while (str.length > 1 && ctx.measureText(str + "…").width > maxWidth) {
    str = str.slice(0, -1);
  }
  ctx.fillText(str + "…", x, y);
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - r);
  ctx.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
  ctx.lineTo(x + r, y + h);
  ctx.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + r);
  ctx.arc(x + r, y + r, r, Math.PI, (3 * Math.PI) / 2);
  ctx.closePath();
}

// Render the 1200x628 share card. `createCanvas` is injectable for tests;
// defaults to a detached DOM canvas. Returns null when no 2D context is
// available (headless/no-canvas environments) instead of throwing.
export function renderShareCard({ payload, shareUrl = "", logoImage = null, createCanvas } = {}) {
  const factory =
    typeof createCanvas === "function"
      ? createCanvas
      : () => (typeof document !== "undefined" ? document.createElement("canvas") : null);
  const canvas = factory();
  if (!canvas) return null;

  canvas.width = SHARE_CARD_WIDTH;
  canvas.height = SHARE_CARD_HEIGHT;

  const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  if (!ctx) return null;

  const safe = isSharePayload(payload) ? payload : null;
  const score = safe ? safe.s : 0;
  const gpu = safe && typeof safe.g === "string" && safe.g ? safe.g : "Unknown";
  const cpu = safe && typeof safe.c === "string" && safe.c ? safe.c : "Unknown";
  const rank = safe && safe.r ? `#${safe.r}` : "Unranked";
  const memory = safe && typeof safe.m === "number" ? `${safe.m} GB` : null;
  const summary = safe && typeof safe.sum === "string" ? safe.sum : "";

  // Background: deep-space vertical gradient with a nebula glow.
  const bg = ctx.createLinearGradient(0, 0, 0, SHARE_CARD_HEIGHT);
  bg.addColorStop(0, "#0b0b1e");
  bg.addColorStop(0.6, "#141031");
  bg.addColorStop(1, "#1d0f2e");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT);

  const glow = ctx.createRadialGradient(950, 120, 40, 950, 120, 520);
  glow.addColorStop(0, "rgba(120, 60, 220, 0.35)");
  glow.addColorStop(0.5, "rgba(60, 40, 160, 0.15)");
  glow.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(430, 0, SHARE_CARD_WIDTH - 430, SHARE_CARD_HEIGHT);

  // Accent border.
  ctx.strokeStyle = "rgba(0, 255, 204, 0.35)";
  ctx.lineWidth = 3;
  ctx.strokeRect(10, 10, SHARE_CARD_WIDTH - 20, SHARE_CARD_HEIGHT - 20);

  // Logo (decorative) + title block.
  let titleX = 56;
  if (logoImage && typeof ctx.drawImage === "function") {
    try {
      const box = 92;
      ctx.drawImage(logoImage, 56, 40, box, box);
      titleX = 56 + box + 28;
    } catch {
      titleX = 56;
    }
  }

  ctx.fillStyle = "#ffffff";
  ctx.font = "700 56px 'Roboto Mono', monospace";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(APP_NAME.toUpperCase(), titleX, 96);

  ctx.fillStyle = "#00ffcc";
  ctx.font = "400 20px 'Roboto Mono', monospace";
  drawClippedText(ctx, APP_TAGLINE.toUpperCase(), titleX, 128, SHARE_CARD_WIDTH - titleX - 240);

  // Score block (left).
  ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
  ctx.font = "400 20px 'Roboto Mono', monospace";
  ctx.fillText("FINAL SCORE", 56, 220);

  ctx.fillStyle = "#00ffcc";
  ctx.font = "700 110px 'Roboto Mono', monospace";
  drawClippedText(ctx, score.toLocaleString(), 56, 330, 560);

  // Hardware rows (right of the score).
  const rows = [
    ["GPU", gpu],
    ["CPU", cpu],
    ["RANK", rank],
  ];
  if (memory) rows.push(["RAM", memory]);
  let rowY = 208;
  for (const [label, value] of rows) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.5)";
    ctx.font = "400 17px 'Roboto Mono', monospace";
    ctx.fillText(label, 660, rowY);
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 24px 'Roboto Mono', monospace";
    drawClippedText(ctx, value, 660, rowY + 30, 320);
    rowY += 66;
  }

  // System summary strip.
  if (summary) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.65)";
    ctx.font = "400 16px 'Roboto Mono', monospace";
    drawClippedText(ctx, summary, 56, 470, 830);
  }

  // QR code block (bottom right) linking back to the deep link.
  const qrBox = 170;
  const qrX = SHARE_CARD_WIDTH - qrBox - 56;
  const qrY = SHARE_CARD_HEIGHT - qrBox - 64;
  ctx.fillStyle = "#ffffff";
  roundRectPath(ctx, qrX - 10, qrY - 10, qrBox + 20, qrBox + 20, 10);
  ctx.fill();
  ctx.fillStyle = "#0b0b1e";
  const qrDrawn = renderQrToContext(ctx, shareUrl, qrX, qrY, qrBox);
  if (!qrDrawn) {
    // Payload too large / generator failure: leave the white box, add a hint.
    ctx.fillStyle = "rgba(11, 11, 30, 0.6)";
    ctx.font = "400 14px 'Roboto Mono', monospace";
    drawClippedText(ctx, "link in post", qrX + 20, qrY + qrBox / 2, qrBox - 40);
  }
  ctx.fillStyle = "rgba(255, 255, 255, 0.5)";
  ctx.font = "400 14px 'Roboto Mono', monospace";
  ctx.textAlign = "center";
  ctx.fillText("Scan to view result", qrX + qrBox / 2, qrY + qrBox + 34);
  ctx.textAlign = "left";

  // Footer.
  ctx.fillStyle = "rgba(255, 255, 255, 0.4)";
  ctx.font = "400 15px 'Roboto Mono', monospace";
  drawClippedText(ctx, `nebula-ausp · ${APP_NAME}`, 56, SHARE_CARD_HEIGHT - 40, 700);

  return canvas;
}

// Decorative asset loader: never rejects — a missing/broken logo must not
// block sharing; the card renders without it.
export function loadImageElement(src) {
  return new Promise((resolve) => {
    if (!src || typeof Image !== "function") {
      resolve(null);
      return;
    }
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = src;
  });
}

// --- Downloads + orchestrator ------------------------------------------------

export function createShareCardFilename(date = new Date()) {
  const stamp = (date instanceof Date ? date : new Date(date)).toISOString().replace(/[:.]/g, "-");
  return `nebula-share-${stamp}.png`;
}

// canvas.toBlob() wrapped in a promise + the same Blob/anchor/revoke
// download convention as Log.download()/export.js downloadText().
export function downloadCanvasAsPng(canvas, filename) {
  return new Promise((resolve, reject) => {
    if (!canvas || typeof canvas.toBlob !== "function") {
      reject(new Error("Canvas does not support toBlob()"));
      return;
    }
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("Failed to encode share card as PNG"));
        return;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      resolve({ filename });
    }, SHARE_MIME_PNG);
  });
}

// One-call orchestrator for the UI: build payload → deep link → load logo →
// render card → additive log event (mirrors exportBenchmarkResults()).
// Returns everything the share modal needs; throws nothing on partial data.
export async function prepareShareResult({
  controller = null,
  systemCapabilities = {},
  rank = null,
  appVersion = "unknown",
  baseUrl = "",
  logoUrl = "",
  log = null,
  now = new Date(),
} = {}) {
  const payload = buildSharePayload({
    controller,
    systemCapabilities,
    rank,
    appVersion,
    now,
  });
  const shareUrl = buildShareUrl(baseUrl, payload);
  const logoImage = logoUrl ? await loadImageElement(logoUrl) : null;
  const canvas = renderShareCard({ payload, shareUrl, logoImage });
  const filename = createShareCardFilename(now);

  if (log && typeof log.addEvent === "function") {
    log.addEvent("results_shared", {
      score: payload.s,
      rank: payload.r,
      schemaVersion: SHARE_SCHEMA_VERSION,
    });
  }

  return { payload, shareUrl, canvas, filename, text: buildShareText(payload) };
}
