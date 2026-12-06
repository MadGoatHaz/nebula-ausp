// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import qrcode from "qrcode-generator";
import {
  SHARE_SCHEMA_VERSION,
  SHARE_CARD_WIDTH,
  SHARE_CARD_HEIGHT,
  SHARE_MIME_PNG,
  shortenGpuRenderer,
  buildSharePayload,
  encodeSharePayload,
  decodeSharePayload,
  buildShareUrl,
  readSharedPayloadFromHash,
  buildShareText,
  buildTwitterShareUrl,
  buildFacebookShareUrl,
  buildLinkedInShareUrl,
  nativeShareAvailable,
  shareNatively,
  buildNativeShareFiles,
  renderQrToContext,
  renderShareCard,
  createShareCardFilename,
  downloadCanvasAsPng,
  prepareShareResult,
} from "../../src/core/share.js";

// Unit tests for the social sharing module (feature plan Phase 3, P1.6):
// deep-link payload build/encode/decode, social target URLs, Web Share API
// wrappers, QR rendering, and the canvas share card. Canvas construction is
// injectable (createCanvas) so the card pipeline is testable without a real
// 2D backend; the QR math is verified against the real qrcode-generator.

function makeCapabilities(overrides = {}) {
  return {
    cpuCores: 8,
    cpuThreads: 16,
    memory: 16,
    gpuRenderer: "ANGLE (NVIDIA GeForce RTX 3080 Ti Direct3D11 vs_5_0 ps_5_0)",
    systemSummary: "8c / NVIDIA GeForce RTX 3080 Ti / 16GB / 1440p",
    ...overrides,
  };
}

function makeController(overrides = {}) {
  return {
    results: { finalScore: 8100 },
    maxQValue: 120000,
    ...overrides,
  };
}

// Recording 2D-context mock: counts the draw calls the card pipeline makes
// and no-ops everything else. Gradients and measureText are stubbed.
function makeMockCtx(overrides = {}) {
  const calls = { fillRect: 0, fillText: 0, strokeRect: 0, drawImage: 0 };
  const base = {
    measureText: (t) => ({ width: String(t).length * 6 }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    createRadialGradient: () => ({ addColorStop: () => {} }),
    ...overrides,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "calls") return calls;
      if (prop in target) return target[prop];
      if (calls[prop] !== undefined) {
        return () => {
          calls[prop]++;
        };
      }
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

function makeMockCanvas(ctx) {
  return {
    width: 0,
    height: 0,
    getContext: (type) => (type === "2d" ? ctx : null),
    toBlob: (cb, type) => cb(new Blob(["fake-png"], { type })),
  };
}

describe("shortenGpuRenderer", () => {
  it("strips the ANGLE wrapper and collapses whitespace", () => {
    expect(shortenGpuRenderer("ANGLE (NVIDIA GeForce RTX 3080 Ti Direct3D11 vs_5_0 ps_5_0)")).toBe(
      "NVIDIA GeForce RTX 3080 Ti Direct3D11 vs_5_0 ps_5_0"
    );
  });

  it("ellipsizes very long renderer strings at 60 chars", () => {
    const long = "A".repeat(100);
    const short = shortenGpuRenderer(long);
    expect(short.length).toBe(58); // 57 chars + ellipsis
    expect(short.endsWith("…")).toBe(true);
  });

  it("returns Unknown for empty input", () => {
    expect(shortenGpuRenderer("")).toBe("Unknown");
    expect(shortenGpuRenderer(null)).toBe("Unknown");
    expect(shortenGpuRenderer(undefined)).toBe("Unknown");
  });
});

describe("buildSharePayload", () => {
  it("takes the authoritative score from controller.results.finalScore", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
    });
    expect(payload.s).toBe(8100);
    expect(payload.v).toBe(SHARE_SCHEMA_VERSION);
  });

  it("falls back to controller.finalScore, then 0", () => {
    const a = buildSharePayload({ controller: { finalScore: 4321 } });
    expect(a.s).toBe(4321);
    const b = buildSharePayload({});
    expect(b.s).toBe(0);
  });

  it("shortens the GPU and builds the CPU label", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
    });
    expect(payload.g).toBe("NVIDIA GeForce RTX 3080 Ti Direct3D11 vs_5_0 ps_5_0");
    expect(payload.c).toBe("8 cores / 16 threads");
  });

  it("normalizes the rank: positive integers only", () => {
    expect(buildSharePayload({ rank: 7 }).r).toBe(7);
    expect(buildSharePayload({ rank: 7.9 }).r).toBe(7);
    expect(buildSharePayload({ rank: 0 }).r).toBe(null);
    expect(buildSharePayload({ rank: -3 }).r).toBe(null);
    expect(buildSharePayload({ rank: "5" }).r).toBe(null);
    expect(buildSharePayload({ rank: null }).r).toBe(null);
  });

  it("never throws on missing inputs (share before/without a run)", () => {
    const payload = buildSharePayload();
    expect(payload).toMatchObject({
      v: SHARE_SCHEMA_VERSION,
      s: 0,
      g: "Unknown",
      c: "Unknown",
      r: null,
      m: null,
    });
    expect(typeof payload.sum).toBe("string");
  });
});

describe("encode/decode share payload", () => {
  it("round-trips a full payload exactly", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
      rank: 3,
    });
    const decoded = decodeSharePayload(encodeSharePayload(payload));
    expect(decoded).toEqual(payload);
  });

  it("round-trips unicode hardware strings", () => {
    const payload = buildSharePayload({
      controller: makeController({ results: { finalScore: 9999 } }),
      systemCapabilities: makeCapabilities({ gpuRenderer: "Radeon™ RX 7900 XT «Ti» 🚀" }),
    });
    const decoded = decodeSharePayload(encodeSharePayload(payload));
    expect(decoded.g).toBe("Radeon™ RX 7900 XT «Ti» 🚀");
    expect(decoded.s).toBe(9999);
  });

  it("produces URI-fragment-safe output (alnum + - $ only; never / = % # &)", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
    });
    const encoded = encodeSharePayload(payload);
    expect(encoded).toMatch(/^[A-Za-z0-9+$-]+$/);
    expect(encoded).not.toMatch(/[/%#&=]/);
  });

  it("treats + literally in the fragment (URLSearchParams would corrupt it)", () => {
    // Search for a deterministic fixture whose compressed form contains "+"
    // (lz-string's URI-safe alphabet includes it), then prove the hash
    // parser keeps it as a literal instead of decoding it to a space.
    let found = null;
    for (let i = 0; i < 60 && !found; i++) {
      const payload = buildSharePayload({
        controller: makeController(),
        systemCapabilities: makeCapabilities(),
        appVersion: `v${i}`,
      });
      const encoded = encodeSharePayload(payload);
      if (encoded.includes("+")) found = { payload, encoded };
    }
    expect(found).not.toBe(null);
    expect(readSharedPayloadFromHash(`#r=${found.encoded}`)).toEqual(found.payload);
  });

  it("returns null for garbage, empty, or non-string input", () => {
    expect(decodeSharePayload("")).toBe(null);
    expect(decodeSharePayload(null)).toBe(null);
    expect(decodeSharePayload(42)).toBe(null);
    expect(decodeSharePayload("!!!not-a-lz-string!!!")).toBe(null);
  });

  it("rejects payloads from an incompatible major version", () => {
    const future = { v: "2.0.0", s: 100, g: "GPU", c: "CPU" };
    expect(decodeSharePayload(encodeSharePayload(future))).toBe(null);
  });

  it("accepts payloads from the same major version (minor/patch drift)", () => {
    const older = { v: "1.9.9", s: 100, g: "GPU", c: "CPU" };
    const decoded = decodeSharePayload(encodeSharePayload(older));
    expect(decoded).toEqual(older);
  });

  it("rejects objects without a valid score", () => {
    expect(decodeSharePayload(encodeSharePayload({ v: SHARE_SCHEMA_VERSION }))).toBe(null);
    expect(decodeSharePayload(encodeSharePayload({ v: SHARE_SCHEMA_VERSION, s: "8100" }))).toBe(
      null
    );
    expect(decodeSharePayload(encodeSharePayload([1, 2, 3]))).toBe(null);
  });
});

describe("buildShareUrl / readSharedPayloadFromHash", () => {
  const base = "https://example.com/nebula-ausp/";

  it("embeds the payload in the URL FRAGMENT, never the query", () => {
    const payload = buildSharePayload({ controller: makeController() });
    const url = new URL(buildShareUrl(base, payload));
    expect(url.origin + url.pathname).toBe("https://example.com/nebula-ausp/");
    expect(url.search).toBe(""); // privacy: nothing in query params
    expect(url.hash.startsWith("#r=")).toBe(true);
  });

  it("strips a pre-existing hash from the base URL", () => {
    const url = buildShareUrl("https://example.com/app#old-section", {
      v: SHARE_SCHEMA_VERSION,
      s: 1,
    });
    expect(url.startsWith("https://example.com/app#r=")).toBe(true);
    expect(url).not.toContain("old-section");
  });

  it("reads a payload back out of a hash (with # and without)", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
      rank: 12,
    });
    const encoded = encodeSharePayload(payload);
    expect(readSharedPayloadFromHash(`#r=${encoded}`)).toEqual(payload);
    expect(readSharedPayloadFromHash(`r=${encoded}`)).toEqual(payload);
  });

  it("ignores unrelated params, empty hashes, and garbage", () => {
    expect(readSharedPayloadFromHash("")).toBe(null);
    expect(readSharedPayloadFromHash("#")).toBe(null);
    expect(readSharedPayloadFromHash("#foo=bar")).toBe(null);
    expect(readSharedPayloadFromHash("#r=garbage!!!")).toBe(null);
  });

  it("finds the payload among other fragment params", () => {
    const payload = buildSharePayload({ controller: makeController() });
    const hash = `#utm=x&r=${encodeSharePayload(payload)}&y=1`;
    expect(readSharedPayloadFromHash(hash)).toEqual(payload);
  });

  it("full pipeline: payload → URL → hash → identical payload", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
      rank: 5,
      now: new Date("2026-12-06T00:00:00.000Z"),
    });
    const url = buildShareUrl(base, payload);
    const round = readSharedPayloadFromHash(new URL(url).hash);
    expect(round).toEqual(payload);
  });
});

describe("buildShareText", () => {
  it("includes score, GPU, and rank", () => {
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
      rank: 2,
    });
    const text = buildShareText(payload);
    expect(text).toContain("8,100");
    expect(text).toContain("NVIDIA GeForce RTX 3080 Ti");
    expect(text).toContain("rank #2");
  });

  it("degrades gracefully for empty payloads", () => {
    const text = buildShareText({});
    expect(text).toContain("my system");
    expect(text).not.toContain("rank #");
  });
});

describe("social target URLs", () => {
  const shareUrl = "https://example.com/nebula-ausp/#r=abc123";

  it("twitter intent encodes url + text", () => {
    const url = new URL(buildTwitterShareUrl(shareUrl, "Beat my 8100!"));
    expect(url.hostname).toBe("twitter.com");
    expect(url.pathname).toBe("/intent/tweet");
    expect(url.searchParams.get("url")).toBe(shareUrl);
    expect(url.searchParams.get("text")).toBe("Beat my 8100!");
  });

  it("facebook sharer encodes the url", () => {
    const url = new URL(buildFacebookShareUrl(shareUrl));
    expect(url.hostname).toBe("www.facebook.com");
    expect(url.pathname).toBe("/sharer/sharer.php");
    expect(url.searchParams.get("u")).toBe(shareUrl);
  });

  it("linkedin share-offsite encodes the url", () => {
    const url = new URL(buildLinkedInShareUrl(shareUrl));
    expect(url.hostname).toBe("www.linkedin.com");
    expect(url.pathname).toBe("/sharing/share-offsite/");
    expect(url.searchParams.get("url")).toBe(shareUrl);
  });
});

describe("Web Share API integration", () => {
  it("nativeShareAvailable detects navigator.share", () => {
    expect(nativeShareAvailable({ share: () => {} })).toBe(true);
    expect(nativeShareAvailable({})).toBe(false);
    expect(nativeShareAvailable(null)).toBe(false);
  });

  it("shareNatively resolves shared on success", async () => {
    const nav = { share: vi.fn().mockResolvedValue(undefined) };
    const result = await shareNatively({ shareData: { text: "x" }, nav });
    expect(result).toEqual({ ok: true, reason: "shared" });
    expect(nav.share).toHaveBeenCalledTimes(1);
  });

  it("shareNatively reports cancellation separately from errors", async () => {
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    const nav = { share: vi.fn().mockRejectedValue(abortError) };
    const result = await shareNatively({ shareData: {}, nav });
    expect(result).toEqual({ ok: false, reason: "cancelled" });
  });

  it("shareNatively surfaces real failures", async () => {
    const nav = { share: vi.fn().mockRejectedValue(new Error("boom")) };
    const result = await shareNatively({ shareData: {}, nav });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("error");
    expect(result.error.message).toBe("boom");
  });

  it("shareNatively reports unavailable without navigator.share", async () => {
    const result = await shareNatively({ shareData: {}, nav: {} });
    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("buildNativeShareFiles wraps the card as a File", async () => {
    const canvas = makeMockCanvas(makeMockCtx());
    const files = await buildNativeShareFiles(canvas);
    expect(files).toHaveLength(1);
    expect(files[0]).toBeInstanceOf(File);
    expect(files[0].type).toBe(SHARE_MIME_PNG);
    expect(files[0].name).toMatch(/^nebula-share-.*\.png$/);
  });

  it("buildNativeShareFiles returns [] when files are impossible", async () => {
    expect(await buildNativeShareFiles(null)).toEqual([]);
    expect(await buildNativeShareFiles({})).toEqual([]);
    const nullBlobCanvas = { toBlob: (cb) => cb(null) };
    expect(await buildNativeShareFiles(nullBlobCanvas)).toEqual([]);
    const throwingCanvas = {
      toBlob: () => {
        throw new Error("nope");
      },
    };
    expect(await buildNativeShareFiles(throwingCanvas)).toEqual([]);
  });
});

describe("renderQrToContext", () => {
  const text = "https://example.com/nebula-ausp/#r=abc123";

  it("paints exactly the dark modules of the QR code", () => {
    const ctx = makeMockCtx();
    const drawn = renderQrToContext(ctx, text, 0, 0, 150);
    expect(drawn).toBe(true);

    // Independent expectation from the real generator.
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    let dark = 0;
    for (let row = 0; row < qr.getModuleCount(); row++) {
      for (let col = 0; col < qr.getModuleCount(); col++) {
        if (qr.isDark(row, col)) dark++;
      }
    }
    expect(ctx.calls.fillRect).toBe(dark);
    expect(dark).toBeGreaterThan(100); // sanity: a real QR has many modules
  });

  it("returns false (never throws) for unusable inputs", () => {
    expect(renderQrToContext(null, text, 0, 0, 100)).toBe(false);
    expect(renderQrToContext(makeMockCtx(), "", 0, 0, 100)).toBe(false);
    expect(renderQrToContext(makeMockCtx(), null, 0, 0, 100)).toBe(false);
  });

  it("survives payloads too large for the QR generator", () => {
    const ctx = makeMockCtx();
    const huge = "x".repeat(8000);
    let result;
    expect(() => {
      result = renderQrToContext(ctx, huge, 0, 0, 150);
    }).not.toThrow();
    expect(typeof result).toBe("boolean");
  });
});

describe("renderShareCard", () => {
  it("renders a 1200x628 card with text and QR draws", () => {
    const ctx = makeMockCtx();
    const canvas = makeMockCanvas(ctx);
    const payload = buildSharePayload({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
      rank: 4,
    });
    const result = renderShareCard({
      payload,
      shareUrl: "https://example.com/nebula-ausp/#r=abc",
      createCanvas: () => canvas,
    });
    expect(result).toBe(canvas);
    expect(canvas.width).toBe(SHARE_CARD_WIDTH);
    expect(canvas.height).toBe(SHARE_CARD_HEIGHT);
    expect(ctx.calls.fillText).toBeGreaterThan(5); // title, score, rows, footer…
    expect(ctx.calls.strokeRect).toBe(1); // accent border
    expect(ctx.calls.fillRect).toBeGreaterThan(100); // background + QR modules
  });

  it("draws the logo when provided, and survives a broken drawImage", () => {
    const okCtx = makeMockCtx();
    renderShareCard({
      payload: buildSharePayload({}),
      logoImage: {},
      createCanvas: () => makeMockCanvas(okCtx),
    });
    expect(okCtx.calls.drawImage).toBe(1);

    const brokenCtx = makeMockCtx({
      drawImage: () => {
        throw new Error("tainted canvas");
      },
    });
    const canvas = renderShareCard({
      payload: buildSharePayload({}),
      logoImage: {},
      createCanvas: () => makeMockCanvas(brokenCtx),
    });
    expect(canvas).not.toBe(null); // still renders without the logo
  });

  it("returns null when no 2D context is available", () => {
    const canvas = renderShareCard({
      payload: buildSharePayload({}),
      createCanvas: () => ({ width: 0, height: 0, getContext: () => null }),
    });
    expect(canvas).toBe(null);
  });

  it("renders safe defaults for a missing/invalid payload", () => {
    const ctx = makeMockCtx();
    const canvas = renderShareCard({
      payload: null,
      createCanvas: () => makeMockCanvas(ctx),
    });
    expect(canvas).not.toBe(null);
    expect(canvas.width).toBe(SHARE_CARD_WIDTH);
  });
});

describe("share card downloads", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("createShareCardFilename follows the timestamped convention", () => {
    const name = createShareCardFilename(new Date("2026-12-06T12:34:56.000Z"));
    expect(name).toBe("nebula-share-2026-12-06T12-34-56-000Z.png");
  });

  it("downloadCanvasAsPng creates, clicks, and cleans up the anchor", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const canvas = makeMockCanvas(makeMockCtx());
    const result = await downloadCanvasAsPng(canvas, "card.png");
    expect(result).toEqual({ filename: "card.png" });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("downloadCanvasAsPng rejects for unusable canvases", async () => {
    await expect(downloadCanvasAsPng(null, "x.png")).rejects.toThrow(/toBlob/);
    const nullBlobCanvas = { toBlob: (cb) => cb(null) };
    await expect(downloadCanvasAsPng(nullBlobCanvas, "x.png")).rejects.toThrow(/PNG/);
  });
});

describe("prepareShareResult orchestrator", () => {
  function makeLogStub() {
    const events = [];
    return {
      events,
      addEvent: (type, data) => events.push({ type, data }),
    };
  }

  it("builds payload + URL + filename + text and logs results_shared", async () => {
    const log = makeLogStub();
    const result = await prepareShareResult({
      controller: makeController(),
      systemCapabilities: makeCapabilities(),
      rank: 9,
      appVersion: "0.9.21",
      baseUrl: "https://example.com/nebula-ausp/",
      log,
      now: new Date("2026-12-06T00:00:00.000Z"),
    });

    expect(result.payload).toMatchObject({ s: 8100, r: 9, v: SHARE_SCHEMA_VERSION });
    expect(result.shareUrl.startsWith("https://example.com/nebula-ausp/#r=")).toBe(true);
    expect(result.filename).toBe("nebula-share-2026-12-06T00-00-00-000Z.png");
    expect(result.text).toContain("Nebula AUSP");
    expect(log.events).toHaveLength(1);
    expect(log.events[0].type).toBe("results_shared");
    expect(log.events[0].data).toMatchObject({ score: 8100, rank: 9 });
  });

  it("works without a log or optional inputs (never throws)", async () => {
    const result = await prepareShareResult({ baseUrl: "https://example.com/" });
    expect(result.payload.s).toBe(0);
    expect(typeof result.shareUrl).toBe("string");
    expect(typeof result.filename).toBe("string");
  });
});
