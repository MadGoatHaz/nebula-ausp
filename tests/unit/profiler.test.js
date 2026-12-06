// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { detectCapabilities } from "../../src/core/profiler.js";

// Unit tests for capability detection (testing report T1). All browser
// globals the module reads (navigator, window, screen, WebGL2RenderingContext)
// are stubbed per-test so detection is fully deterministic.
//
// LIVING TEST note (audit M10/A22): WebGPU GPU detection reads the
// non-standard `adapter.info` property instead of the spec API
// `adapter.requestAdapterInfo()`. On a spec-compliant mock the access
// throws into the module's catch, so vendor/renderer silently stay
// "Unknown". One test below locks that in; invert it when M10 is fixed.

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function makeNavigator(overrides = {}) {
  return {
    userAgent: CHROME_UA,
    language: "en-US",
    cookieEnabled: true,
    onLine: true,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    ...overrides,
  };
}

// Mock WebGL2 context. "Constants" are plain string keys so the test controls
// every getParameter() result. Set as an instance of the stubbed
// WebGL2RenderingContext so the module's WebGL2 branch executes.
function makeMockRenderer({ withDebugInfo = true, extensions = [] } = {}) {
  const params = new Map([
    ["UNMASKED_RENDERER_WEBGL", "NVIDIA GeForce RTX 4090"],
    ["UNMASKED_VENDOR_WEBGL", "NVIDIA Corporation"],
    ["VERSION", "WebGL 2.0 (OpenGL ES 3.0 Chromium)"],
    ["SHADING_LANGUAGE_VERSION", "WebGL GLSL ES 3.00"],
    ["VENDOR", "Google Inc. (NVIDIA)"],
    ["MAX_TEXTURE_SIZE", 16384],
    ["MAX_CUBE_MAP_TEXTURE_SIZE", 16384],
    ["MAX_RENDERBUFFER_SIZE", 16384],
    ["MAX_VIEWPORT_DIMS", [16384, 16384]],
    ["RED_BITS", 8],
    ["GREEN_BITS", 8],
    ["BLUE_BITS", 8],
    ["ALPHA_BITS", 8],
    ["DEPTH_BITS", 24],
    ["STENCIL_BITS", 8],
    ["MAX_VERTEX_TEXTURE_IMAGE_UNITS", 16],
    ["MAX_VARYING_VECTORS", 30],
    ["MAX_VERTEX_UNIFORM_VECTORS", 4096],
    ["MAX_FRAGMENT_UNIFORM_VECTORS", 1024],
    ["MAX_3D_TEXTURE_SIZE", 2048],
    ["MAX_ARRAY_TEXTURE_LAYERS", 2048],
    ["MAX_COLOR_ATTACHMENTS", 8],
    ["MAX_DRAW_BUFFERS", 8],
  ]);
  const gl = {
    // GL enum constants used by profiler.js — string keys matching `params`.
    VERSION: "VERSION",
    SHADING_LANGUAGE_VERSION: "SHADING_LANGUAGE_VERSION",
    VENDOR: "VENDOR",
    MAX_TEXTURE_SIZE: "MAX_TEXTURE_SIZE",
    MAX_CUBE_MAP_TEXTURE_SIZE: "MAX_CUBE_MAP_TEXTURE_SIZE",
    MAX_RENDERBUFFER_SIZE: "MAX_RENDERBUFFER_SIZE",
    MAX_VIEWPORT_DIMS: "MAX_VIEWPORT_DIMS",
    RED_BITS: "RED_BITS",
    GREEN_BITS: "GREEN_BITS",
    BLUE_BITS: "BLUE_BITS",
    ALPHA_BITS: "ALPHA_BITS",
    DEPTH_BITS: "DEPTH_BITS",
    STENCIL_BITS: "STENCIL_BITS",
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: "MAX_VERTEX_TEXTURE_IMAGE_UNITS",
    MAX_VARYING_VECTORS: "MAX_VARYING_VECTORS",
    MAX_VERTEX_UNIFORM_VECTORS: "MAX_VERTEX_UNIFORM_VECTORS",
    MAX_FRAGMENT_UNIFORM_VECTORS: "MAX_FRAGMENT_UNIFORM_VECTORS",
    MAX_3D_TEXTURE_SIZE: "MAX_3D_TEXTURE_SIZE",
    MAX_ARRAY_TEXTURE_LAYERS: "MAX_ARRAY_TEXTURE_LAYERS",
    MAX_COLOR_ATTACHMENTS: "MAX_COLOR_ATTACHMENTS",
    MAX_DRAW_BUFFERS: "MAX_DRAW_BUFFERS",
    getParameter: (p) => (params.has(p) ? params.get(p) : null),
    getExtension: (name) => {
      if (name === "WEBGL_debug_renderer_info") {
        return withDebugInfo
          ? {
              UNMASKED_RENDERER_WEBGL: "UNMASKED_RENDERER_WEBGL",
              UNMASKED_VENDOR_WEBGL: "UNMASKED_VENDOR_WEBGL",
            }
          : null;
      }
      return extensions.includes(name) ? {} : null;
    },
  };
  Object.setPrototypeOf(gl, globalThis.WebGL2RenderingContext.prototype);
  return { getContext: () => gl };
}

// Spec-compliant GPUAdapter mock (audit M10/A22): adapter info is async via
// requestAdapterInfo(); there is NO synchronous `.info` property.
function makeSpecCompliantAdapter({ features = [] } = {}) {
  const featureSet = new Set(features);
  const requestAdapterInfo = vi.fn(async () => ({
    vendor: "Intel Inc.",
    architecture: "Arc",
    description: "Intel(R) Arc(TM) Graphics",
    device: undefined,
    driverInfo: undefined,
  }));
  const adapter = {
    requestAdapterInfo,
    features: { has: (name) => featureSet.has(name) },
    limits: {
      maxTextureDimension1D: 8192,
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
      maxTextureArrayLayers: 256,
      maxBindGroups: 4,
      maxBufferSize: 134217728,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupSizeY: 256,
      maxComputeWorkgroupSizeZ: 64,
      maxComputeWorkgroupsPerDimension: 65535,
      maxInterStageShaderComponents: 60,
      maxUniformBufferBindingSize: 16384,
    },
  };
  return { adapter, requestAdapterInfo };
}

function stubBrowserEnv({ navigatorOverrides = {}, rendererOpts = {} } = {}) {
  vi.stubGlobal("navigator", makeNavigator(navigatorOverrides));
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  vi.stubGlobal("screen", { width: 2560, height: 1440, colorDepth: 24 });
  vi.stubGlobal("WebGL2RenderingContext", class WebGL2RenderingContext {});
  return makeMockRenderer(rendererOpts);
}

describe("core/profiler.js — detectCapabilities", () => {
  let warnSpy;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reports CPU, memory, screen, and network basics from navigator/window/screen", async () => {
    const renderer = stubBrowserEnv({
      navigatorOverrides: {
        connection: { effectiveType: "4g", downlink: 10, rtt: 50 },
      },
    });
    const caps = await detectCapabilities(renderer);

    expect(caps.cpuCores).toBe(8);
    expect(caps.cpuLogicalCores).toBe(8);
    expect(caps.memory).toBe(8);
    expect(caps.screenResolution).toBe("2560x1440");
    expect(caps.colorDepth).toBe(24);
    expect(caps.pixelRatio).toBe(2);
    expect(caps.devicePixelRatio).toBe(2);
    expect(caps.language).toBe("en-US");
    expect(caps.cookiesEnabled).toBe(true);
    expect(caps.online).toBe(true);
    expect(caps.timezone).toBeTypeOf("string");
    expect(caps.timezone.length).toBeGreaterThan(0);
    expect(caps.connection).toEqual({ effectiveType: "4g", downlink: 10, rtt: 50 });
    // Heuristic in module: hardwareConcurrency (8) > deviceMemory (8) is false.
    expect(caps.cpuHyperthreading).toBe(false);
  });

  it("falls back to userAgent parsing when navigator.userAgentData is absent", async () => {
    const renderer = stubBrowserEnv();
    const caps = await detectCapabilities(renderer);

    expect(caps.browser).toBe("Chrome");
    expect(caps.browserVersion).toBe("120.0.0.0");
    expect(caps.os).toBe("Windows NT 10.0");
  });

  it("uses high-entropy userAgentData when available", async () => {
    const getHighEntropyValues = vi.fn(async () => ({
      platform: "Windows",
      platformVersion: "15.0.0",
      architecture: "x86",
      model: "Precision 5690",
      uaFullVersion: "120.0.6099.109",
      brands: [
        { brand: "Not A;Brand", version: "99" },
        { brand: "Google Chrome", version: "120" },
      ],
    }));
    const renderer = stubBrowserEnv({
      navigatorOverrides: { userAgentData: { getHighEntropyValues } },
    });
    const caps = await detectCapabilities(renderer);

    expect(getHighEntropyValues).toHaveBeenCalledTimes(1);
    expect(caps.os).toBe("Windows 15.0.0");
    expect(caps.architecture).toBe("x86");
    expect(caps.model).toBe("Precision 5690");
    expect(caps.browser).toBe("Google Chrome"); // "Not A;Brand" skipped
    expect(caps.browserVersion).toBe("120.0.6099.109");
  });

  it("WebAssembly: hasWasm true; SIMD probe compiles on SIMD-capable engines (TEST-T1-F2 FIXED)", async () => {
    const renderer = stubBrowserEnv();
    const caps = await detectCapabilities(renderer);

    expect(caps.hasWasm).toBe(true);

    // TEST-T1-F2 FIXED: the old probe module was malformed — its code section
    // ended before the trailing bytes, which then parsed as a truncated
    // custom section, so `new WebAssembly.Module()` threw on EVERY engine
    // ("section extends past end of the module") and hasWasmSIMD was
    // permanently false, silently breaking the Rust-SIMD roadmap gate
    // (COMPREHENSIVE_AUDIT_REPORT.md §Phase 5). The probe is now a valid
    // `v128.const i32x4 0 0 0 0; drop` module: it compiles on SIMD-capable
    // engines (V8 in this test environment → true) and would still throw on
    // engines without SIMD, preserving the detection contract.
    expect(caps.hasWasmSIMD).toBe(true);

    // Threads probe: engine-dependent by design (compiles on Node 26's V8,
    // rejected by engines without threads support) — only the contract is
    // locked here.
    expect(caps.hasWasmThreads).toBeTypeOf("boolean");
  });

  it("without WebGPU, falls back to WebGL debug renderer info and WebGL2 capabilities", async () => {
    const renderer = stubBrowserEnv({
      rendererOpts: {
        withDebugInfo: true,
        extensions: ["OES_texture_float", "EXT_texture_filter_anisotropic"],
      },
    });
    const caps = await detectCapabilities(renderer);

    expect(caps.hasWebGpu).toBe(false);
    expect(caps.hasRayTracing).toBe(false);
    // WebGL fallback populated the renderer identity.
    expect(caps.gpuRenderer).toBe("NVIDIA GeForce RTX 4090");
    expect(caps.gpuVendor).toBe("NVIDIA Corporation");
    expect(caps.webglVersion).toBe("WebGL 2.0 (OpenGL ES 3.0 Chromium)");
    expect(caps.maxTextureSize).toBe(16384);
    expect(caps.webglExtensions).toEqual(["OES_texture_float", "EXT_texture_filter_anisotropic"]);
    // Mock context is a WebGL2RenderingContext instance → WebGL2 branch ran.
    expect(caps.hasWebGL2).toBe(true);
    expect(caps.maxVertexTextures).toBe(16);
    expect(caps.max3DTextureSize).toBe(2048);
  });

  it("WebGPU present but requestAdapter() returns null → hasWebGpu true, WebGL fallback still works", async () => {
    const renderer = stubBrowserEnv({
      navigatorOverrides: { gpu: { requestAdapter: async () => null } },
    });
    const caps = await detectCapabilities(renderer);

    expect(caps.hasWebGpu).toBe(true);
    expect(caps.hasRayTracing).toBe(false);
    // No adapter → renderer stays Unknown → WebGL fallback runs.
    expect(caps.gpuRenderer).toBe("NVIDIA GeForce RTX 4090");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("M10/A22 LIVING TEST: spec-compliant adapter — GPU info silently never read (adapter.info misuse)", async () => {
    // Audit M10/A22: the module reads `adapter.info` (non-standard, absent on
    // spec-compliant adapters) instead of calling `adapter.requestAdapterInfo()`.
    // The TypeError lands in the module's catch, so WebGPU GPU detection
    // silently never works and speculative ray-tracing feature names are
    // never probed. This test locks the CURRENT behavior in as documentation;
    // invert the assertions below when M10/A22 is fixed.
    const { adapter, requestAdapterInfo } = makeSpecCompliantAdapter({
      features: ["ray-tracing", "timestamp-query"],
    });
    const renderer = stubBrowserEnv({
      navigatorOverrides: { gpu: { requestAdapter: async () => adapter } },
      rendererOpts: { withDebugInfo: false }, // isolate: no WebGL identity either
    });
    const caps = await detectCapabilities(renderer);

    expect(caps.hasWebGpu).toBe(true); // presence check works
    expect(requestAdapterInfo).not.toHaveBeenCalled(); // correct API never used
    expect(caps.gpuVendor).toBe("Unknown"); // detection silently failed
    expect(caps.gpuRenderer).toBe("Unknown");
    expect(caps.hasRayTracing).toBe(false); // feature probes never reached
    expect(warnSpy).toHaveBeenCalled(); // failure swallowed into console.warn
    // When M10/A22 is fixed: expect(requestAdapterInfo).toHaveBeenCalled(),
    // gpuVendor "Intel Inc.", gpuRenderer "Arc", hasRayTracing true.
  });
});
