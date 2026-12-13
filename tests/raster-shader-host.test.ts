import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreLayer } from "@geolibre/core";
import type { CogSource } from "cog-tiler-wasm";
import {
  packBandsToRgbaSlices,
  RasterShaderRuntimeHost,
  type WebGl2ContextLike,
  type WebGpuBufferLike,
  type WebGpuDeviceLike,
  type WebGpuTextureLike,
} from "../packages/map/src/raster-shader-host";
import {
  evaluateRasterShaderCpu,
  type RasterShaderSpec,
} from "../packages/map/src/raster-shader-pipeline";
import {
  cogRenderOptions,
  cogRenderSignature,
  isValidPersistedShaderSpec,
  referencedBandsForShaderSpec,
  renderCogTileWithShader,
  resolveCogShaderSpec,
  unpackRgbaTileToBands,
} from "../packages/map/src/cog-imagery";

function createMockWebGpuDevice(options?: { failSubmit?: boolean }): {
  device: WebGpuDeviceLike;
  counts: {
    shaderModules: number;
    pipelines: number;
    destroyedBuffers: number;
    destroyedTextures: number;
    drawCalls: number;
    uniformWrites: number;
  };
} {
  const counts = {
    shaderModules: 0,
    pipelines: 0,
    destroyedBuffers: 0,
    destroyedTextures: 0,
    drawCalls: 0,
    uniformWrites: 0,
  };

  let lastCopyBytesPerRow = 256;
  let lastCopyWidth = 2;
  let lastCopyHeight = 2;

  const device: WebGpuDeviceLike = {
    createShaderModule: () => {
      counts.shaderModules += 1;
      return {};
    },
    createRenderPipeline: () => {
      counts.pipelines += 1;
      return { getBindGroupLayout: () => ({}) };
    },
    createBuffer: ({ size }): WebGpuBufferLike => {
      const backing = new ArrayBuffer(size);
      return {
        mapAsync: async () => {
          const view = new Uint8Array(backing);
          for (let row = 0; row < lastCopyHeight; row++) {
            for (let col = 0; col < lastCopyWidth; col++) {
              const o = row * lastCopyBytesPerRow + col * 4;
              view[o] = 11;
              view[o + 1] = 22;
              view[o + 2] = 33;
              view[o + 3] = 255;
            }
          }
        },
        getMappedRange: () => backing,
        unmap: () => {},
        destroy: () => {
          counts.destroyedBuffers += 1;
        },
      };
    },
    createTexture: (): WebGpuTextureLike => ({
      createView: () => ({}),
      destroy: () => {
        counts.destroyedTextures += 1;
      },
    }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        draw: () => {
          counts.drawCalls += 1;
        },
        end: () => {},
      }),
      copyTextureToBuffer: (_src, dst, copySize) => {
        lastCopyBytesPerRow = Number(dst.bytesPerRow ?? 256);
        lastCopyWidth = Number(copySize.width ?? 2);
        lastCopyHeight = Number(copySize.height ?? 2);
      },
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: () => {
        counts.uniformWrites += 1;
      },
      writeTexture: () => {},
      submit: () => {
        if (options?.failSubmit) {
          throw new Error("Simulated GPU device lost");
        }
      },
    },
  };

  return { device, counts };
}

function createMockWebGl2Context(options?: { failLink?: boolean; incompleteFbo?: boolean }): {
  gl: WebGl2ContextLike;
  counts: {
    programsCreated: number;
    programsDeleted: number;
    texturesDeleted: number;
    drawCalls: number;
    uniform4fCalls: number;
    lutBoundAtDraw: boolean;
    outTexBoundToUnit1AtDraw: boolean;
  };
} {
  const counts = {
    programsCreated: 0,
    programsDeleted: 0,
    texturesDeleted: 0,
    drawCalls: 0,
    uniform4fCalls: 0,
    lutBoundAtDraw: false,
    outTexBoundToUnit1AtDraw: false,
  };
  let nextTexId = 1;
  let activeUnit = 0x84c0;
  const bound2d = new Map<number, unknown>();
  const bound2dArray = new Map<number, unknown>();
  let fboColorAttachment: unknown = null;

  const gl: WebGl2ContextLike = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA32F: 0x8814,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TRIANGLES: 0x0004,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => {},
    createProgram: () => {
      counts.programsCreated += 1;
      return {};
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => !options?.failLink,
    getProgramInfoLog: () => (options?.failLink ? "Simulated link error" : ""),
    useProgram: () => {},
    deleteProgram: () => {
      counts.programsDeleted += 1;
    },
    getUniformLocation: (_prog, name) => ({ name }),
    uniform1i: () => {},
    uniform4f: () => {
      counts.uniform4fCalls += 1;
    },
    createTexture: () => ({ id: nextTexId++ }),
    activeTexture: (unit) => {
      activeUnit = unit;
    },
    bindTexture: (target, tex) => {
      if (target === 0x0de1) bound2d.set(activeUnit, tex);
      if (target === 0x8c1a) bound2dArray.set(activeUnit, tex);
    },
    texParameteri: () => {},
    texImage2D: () => {},
    texImage3D: () => {},
    deleteTexture: () => {
      counts.texturesDeleted += 1;
    },
    createFramebuffer: () => ({}),
    bindFramebuffer: () => {},
    framebufferTexture2D: (_target, _attachment, _textarget, texture) => {
      fboColorAttachment = texture;
    },
    checkFramebufferStatus: () => (options?.incompleteFbo ? 0x8cd6 : 0x8cd5),
    deleteFramebuffer: () => {},
    createVertexArray: () => ({}),
    bindVertexArray: () => {},
    deleteVertexArray: () => {},
    viewport: () => {},
    drawArrays: () => {
      counts.drawCalls += 1;
      const unit1Tex = bound2d.get(0x84c1);
      counts.lutBoundAtDraw = Boolean(unit1Tex) && unit1Tex !== fboColorAttachment;
      counts.outTexBoundToUnit1AtDraw = unit1Tex === fboColorAttachment;
    },
    readPixels: (_x, _y, width, height, _fmt, _type, pixels) => {
      const out = new Uint8Array(pixels.buffer, pixels.byteOffset, width * height * 4);
      for (let i = 0; i < width * height; i++) {
        out[i * 4] = 44;
        out[i * 4 + 1] = 55;
        out[i * 4 + 2] = 66;
        out[i * 4 + 3] = 255;
      }
    },
  };

  return { gl, counts };
}

describe("RasterShaderRuntimeHost", () => {
  const ndviSpec: RasterShaderSpec = {
    mode: "spectral-index",
    preset: "ndvi",
    bands: [4, 3],
    min: -1,
    max: 1,
    rampColors: ["#000000", "#ffffff"],
  };
  const sampleBands = [
    new Float32Array(4),
    new Float32Array(4),
    new Float32Array([100, 300, 100, 200]),
    new Float32Array([300, 100, 300, 200]),
  ];

  it("executes WGSL shader via WebGPU mock, caches pipelines/LUTs, unpads row stride, and disposes cleanly", async () => {
    const { device, counts } = createMockWebGpuDevice();
    const host = new RasterShaderRuntimeHost({ preferredBackend: "webgpu", gpuDevice: device });

    assert.equal(await host.init(), "webgpu");
    const first = await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(first.backend, "webgpu");
    assert.equal(first.rgba.length, 16);
    assert.deepEqual([...first.rgba.slice(0, 4)], [11, 22, 33, 255]);
    assert.deepEqual([...first.rgba.slice(12, 16)], [11, 22, 33, 255]);
    assert.equal(counts.pipelines, 1);
    assert.equal(host.cacheStats.pipelines, 1);
    assert.equal(host.cacheStats.luts, 1);

    // Second render with identical spec reuses cached pipeline & LUT
    const second = await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(second.backend, "webgpu");
    assert.equal(counts.pipelines, 1);
    assert.equal(counts.drawCalls, 2);

    host.dispose();
    assert.equal(host.isDisposed, true);
    assert.equal(host.cacheStats.pipelines, 0);
    assert.equal(host.cacheStats.luts, 0);
    // Idempotent second dispose
    host.dispose();
    await assert.rejects(() => host.renderTile(sampleBands, 2, 2, ndviSpec), /disposed/i);
  });

  it("executes GLSL 300 es shader via WebGL2 mock, caches programs/LUTs, and disposes resources", async () => {
    const { gl, counts } = createMockWebGl2Context();
    const host = new RasterShaderRuntimeHost({ preferredBackend: "webgl2", webgl2Context: gl });

    assert.equal(await host.init(), "webgl2");
    const first = await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(first.backend, "webgl2");
    assert.deepEqual([...first.rgba.slice(0, 4)], [44, 55, 66, 255]);
    assert.equal(counts.programsCreated, 1);
    assert.equal(counts.uniform4fCalls, 4);
    assert.equal(counts.lutBoundAtDraw, true);
    assert.equal(counts.outTexBoundToUnit1AtDraw, false);

    // Second render reuses compiled program
    await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(counts.programsCreated, 1);
    assert.equal(counts.drawCalls, 2);

    host.dispose();
    assert.equal(counts.programsDeleted, 1);
    assert.ok(counts.texturesDeleted >= 1);
  });

  it("transparently falls back from WebGPU to WebGL2 and from WebGL2 to CPU on runtime errors", async () => {
    const { device } = createMockWebGpuDevice({ failSubmit: true });
    const { gl } = createMockWebGl2Context();
    const hostGpuToGl = new RasterShaderRuntimeHost({
      preferredBackend: "webgpu",
      gpuDevice: device,
      webgl2Context: gl,
    });
    const res1 = await hostGpuToGl.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(res1.backend, "webgl2");
    assert.match(res1.fallbackReason ?? "", /WebGPU render failed/);
    assert.deepEqual([...res1.rgba.slice(0, 4)], [44, 55, 66, 255]);
    hostGpuToGl.dispose();

    const { gl: badGl } = createMockWebGl2Context({ failLink: true });
    const hostGlToCpu = new RasterShaderRuntimeHost({
      preferredBackend: "webgl2",
      webgl2Context: badGl,
    });
    const res2 = await hostGlToCpu.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(res2.backend, "cpu");
    assert.match(res2.fallbackReason ?? "", /WebGL2 render failed/);
    const expectedCpu = evaluateRasterShaderCpu(sampleBands, 2, 2, ndviSpec);
    assert.deepEqual([...res2.rgba], [...expectedCpu]);
    hostGlToCpu.dispose();
  });

  it("packs up to 16 bands into 4 RGBA32F slices", () => {
    const sixBands = Array.from({ length: 6 }, (_, b) => new Float32Array([b + 1, (b + 1) * 10]));
    const { data, sliceCount } = packBandsToRgbaSlices(sixBands, 2, 1);
    assert.equal(sliceCount, 2);
    assert.equal(data.length, 2 * 2 * 4);
    // Slice 0 pixel 0: bands 1..4
    assert.deepEqual([...data.slice(0, 4)], [1, 2, 3, 4]);
    // Slice 1 pixel 0: bands 5..6 + 0, 0
    assert.deepEqual([...data.slice(8, 12)], [5, 6, 0, 0]);
  });

  it("resolves COG shader specs and renders COG tiles through RasterShaderRuntimeHost", async () => {
    const layer = {
      id: "cog-1",
      name: "Sentinel-2",
      type: "cog",
      visible: true,
      opacity: 1,
      source: { url: "https://example.com/s2.tif" },
      metadata: {
        rasterShaderSpec: ndviSpec,
      },
    } as unknown as GeoLibreLayer;

    const resolved = resolveCogShaderSpec(layer);
    assert.deepEqual(resolved, ndviSpec);
    assert.match(cogRenderSignature(layer), /spectral-index/);

    // Mock CogSource: Band 4 (NIR) = [200, 50, 100, 0], Band 3 (Red) = [50, 200, 100, 0]
    const mockByBand: Record<number, number[]> = {
      3: [50, 200, 100, 0],
      4: [200, 50, 100, 0],
    };
    const mockRgba = new Uint8Array([
      200, 50, 0, 255, 50, 200, 0, 255, 100, 100, 0, 255, 0, 0, 0, 0,
    ]);
    const unpacked = unpackRgbaTileToBands(mockRgba, 4, [4, 3]);
    assert.ok(unpacked[3][0] > unpacked[2][0]);
    assert.ok(Number.isNaN(unpacked[3][3]));

    const mockSource = {
      renderTileRGBA: async (_z: number, _x: number, _y: number, opts?: { bidx?: number[] }) => {
        const slots = opts?.bidx ?? [1, 2, 3];
        const out = new Uint8Array(4 * 4);
        for (let px = 0; px < 4; px++) {
          for (let ch = 0; ch < Math.min(3, slots.length); ch++) {
            out[px * 4 + ch] = mockByBand[slots[ch]]?.[px] ?? 0;
          }
          out[px * 4 + 3] = px === 3 ? 0 : 255;
        }
        return out;
      },
    } as unknown as CogSource;
    const cpuHost = new RasterShaderRuntimeHost({ preferredBackend: "cpu" });
    // Without statistics or rescale bounds, shader rendering returns null so callers
    // fall back to untransformed tiles instead of saturating raw reflectance to [0, 1].
    const skippedWithoutScale = await renderCogTileWithShader(
      mockSource,
      0,
      0,
      0,
      cogRenderOptions(layer, null),
      ndviSpec,
      2,
      cpuHost,
      null,
    );
    assert.equal(skippedWithoutScale, null);

    const result = await renderCogTileWithShader(
      mockSource,
      0,
      0,
      0,
      cogRenderOptions(layer, null),
      ndviSpec,
      2,
      cpuHost,
      { b3: { min: 0, max: 255 }, b4: { min: 0, max: 255 } },
    );
    assert.ok(result);
    assert.equal(result.backend, "cpu");
    // Pixel 0 (positive NDVI) should be brighter than pixel 1 (negative NDVI), pixel 3 transparent
    assert.ok(result.rgba[0] > result.rgba[4]);
    assert.equal(result.rgba[15], 0);
    cpuHost.dispose();
  });

  it("extracts exact referenced bands for band-math shaders and uses zero-anchored rescale with non-zero statistics min", async () => {
    const bandMathSpec: RasterShaderSpec = {
      mode: "band-math",
      expression: "(b4 - b3) / (b4 + b3)",
      min: -1,
      max: 1,
      rampColors: ["#000000", "#ffffff"],
    };
    assert.deepEqual(referencedBandsForShaderSpec(bandMathSpec), [3, 4]);

    const seenCalls: Array<{ bidx?: number[]; rescale?: unknown }> = [];
    // Simulate a COG whose raw band statistics have min=500, max=4000 (well above 0).
    // Pixel 0 has Red (b3)=1000, NIR (b4)=3000 -> true NDVI = (3000-1000)/(3000+1000) = +0.5.
    const stats = {
      b3: { min: 500, max: 4000 },
      b4: { min: 500, max: 4000 },
    };
    const mockSource = {
      renderTileRGBA: async (
        _z: number,
        _x: number,
        _y: number,
        opts?: { bidx?: number[]; rescale?: unknown },
      ) => {
        seenCalls.push({ bidx: opts?.bidx, rescale: opts?.rescale });
        const rescale = opts?.rescale as [number, number][] | undefined;
        const lo = rescale?.[0]?.[0] ?? 0;
        const hi = rescale?.[0]?.[1] ?? 1;
        const encode = (v: number) =>
          Math.max(0, Math.min(255, Math.round(((v - lo) / (hi - lo)) * 255)));
        // bidx is [3, 4] -> ch0=b3=1000, ch1=b4=3000
        return new Uint8Array([encode(1000), encode(3000), 0, 255]);
      },
    } as unknown as CogSource;

    const cpuHost = new RasterShaderRuntimeHost({ preferredBackend: "cpu" });
    const res = await renderCogTileWithShader(
      mockSource,
      0,
      0,
      0,
      {
        bidx: [1, 2, 3],
        rescale: [
          [500, 4000],
          [500, 4000],
          [500, 4000],
        ],
      },
      bandMathSpec,
      1,
      cpuHost,
      stats,
    );
    assert.ok(res);
    assert.equal(seenCalls.length, 1);
    // 2-band batches are padded to 3 entries so cog-tiler-wasm selects RGB mode
    assert.deepEqual(seenCalls[0].bidx, [3, 4, 4]);
    // Zero-anchored rescale [0, 4000] prevents non-zero min offset from distorting NDVI
    assert.deepEqual(seenCalls[0].rescale, [
      [0, 4000],
      [0, 4000],
      [0, 4000],
    ]);
    // True NDVI = +0.5 mapped onto [-1, 1] -> t = 0.75 -> ~191 on [#000000, #ffffff]
    assert.ok(Math.abs(res.rgba[0] - 191) <= 3, `Expected ~191 for NDVI=0.5, got ${res.rgba[0]}`);
    // EVI with 2 explicit bands still fetches implicit blue band 3 from the AST
    assert.deepEqual(
      referencedBandsForShaderSpec({
        mode: "spectral-index",
        preset: "evi",
        bands: [4, 5],
        min: -1,
        max: 1,
      }),
      [3, 4, 5],
    );
    // Unparseable band-math persisted specs are rejected at load time
    assert.equal(isValidPersistedShaderSpec({ mode: "band-math", expression: "eval(b1)" }), false);
    // Zero-valued band alongside a positive band uses the positive aggregate scale
    const zeroBandRes = await renderCogTileWithShader(
      mockSource,
      0,
      0,
      0,
      { bidx: [1, 2, 3] },
      { mode: "band-math", expression: "b4 - b3", min: -1000, max: 1000 },
      1,
      cpuHost,
      { b3: { min: 0, max: 0 }, b4: { min: 0, max: 1000 } },
    );
    assert.ok(zeroBandRes);
    cpuHost.dispose();
  });

  it("deduplicates concurrent cold-start init() calls across parallel tile renders", async () => {
    const { device } = createMockWebGpuDevice();
    let adapterCalls = 0;
    const origGpu = Object.getOwnPropertyDescriptor(globalThis.navigator, "gpu");
    Object.defineProperty(globalThis.navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: async () => {
          adapterCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { requestDevice: async () => device };
        },
      },
    });
    try {
      const host = new RasterShaderRuntimeHost({ preferredBackend: "webgpu" });
      const results = await Promise.all([
        host.renderTile(sampleBands, 2, 2, ndviSpec),
        host.renderTile(sampleBands, 2, 2, ndviSpec),
        host.renderTile(sampleBands, 2, 2, ndviSpec),
      ]);
      assert.equal(adapterCalls, 1);
      assert.deepEqual(
        results.map((r) => r.backend),
        ["webgpu", "webgpu", "webgpu"],
      );
      host.dispose();
    } finally {
      if (origGpu) Object.defineProperty(globalThis.navigator, "gpu", origGpu);
      else delete (globalThis.navigator as { gpu?: unknown }).gpu;
    }
  });

  it("catches async WebGPU shader validation errors via error scope, avoids caching broken pipelines, and falls back to CPU", async () => {
    const { device } = createMockWebGpuDevice();
    let scopesPushed = 0;
    const validatingDevice: WebGpuDeviceLike = {
      ...device,
      pushErrorScope: () => {
        scopesPushed += 1;
      },
      popErrorScope: async () => ({ message: "Invalid WGSL expression" }),
    };
    const host = new RasterShaderRuntimeHost({
      preferredBackend: "webgpu",
      gpuDevice: validatingDevice,
    });
    const result = await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(scopesPushed, 1);
    assert.equal(result.backend, "cpu");
    assert.match(result.fallbackReason ?? "", /WebGPU shader validation failed/);
    assert.equal(host.cacheStats.pipelines, 0);
    // Shader-specific validation failure must not permanently disable WebGPU on the host
    assert.equal(host.activeBackend, "webgpu");
    host.dispose();
  });

  it("falls back to CPU when WebGL2 context is lost during readPixels", async () => {
    const { gl } = createMockWebGl2Context();
    const lostGl: WebGl2ContextLike = {
      ...gl,
      isContextLost: () => true,
    };
    const host = new RasterShaderRuntimeHost({ preferredBackend: "webgl2", webgl2Context: lostGl });
    const res = await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(res.backend, "cpu");
    assert.match(res.fallbackReason ?? "", /context was lost/i);
    host.dispose();
  });

  it("uses an explicit unfilterable-float WebGPU bind group layout for both NDVI and RGB specs", async () => {
    const { device } = createMockWebGpuDevice();
    let capturedEntries: Array<Record<string, unknown>> = [];
    let bindGroupCalls = 0;
    const layoutDevice: WebGpuDeviceLike = {
      ...device,
      createBindGroupLayout: (desc) => {
        capturedEntries = (desc.entries as Array<Record<string, unknown>>) ?? [];
        return { kind: "explicit-bgl" };
      },
      createPipelineLayout: (desc) => ({ kind: "explicit-pl", layouts: desc.bindGroupLayouts }),
      createBindGroup: (desc) => {
        bindGroupCalls += 1;
        assert.deepEqual(desc.layout, { kind: "explicit-bgl" });
        assert.equal((desc.entries as unknown[]).length, 4);
        return {};
      },
    };
    const host = new RasterShaderRuntimeHost({
      preferredBackend: "webgpu",
      gpuDevice: layoutDevice,
    });
    const r1 = await host.renderTile(sampleBands, 2, 2, ndviSpec);
    assert.equal(r1.backend, "webgpu");
    const r2 = await host.renderTile(sampleBands, 2, 2, {
      mode: "rgb",
      bands: [4, 3, 2],
      min: [0, 0, 0],
      max: [1000, 1000, 1000],
    });
    assert.equal(r2.backend, "webgpu");
    assert.equal(bindGroupCalls, 2);
    const rasterEntry = capturedEntries.find((e) => e.binding === 1) as {
      texture?: { sampleType?: string };
    };
    assert.equal(rasterEntry?.texture?.sampleType, "unfilterable-float");
    host.dispose();
  });
});
