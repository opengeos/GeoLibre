/**
 * Runtime execution host for the raster shader pipeline.
 *
 * Executes compiled WGSL shaders on WebGPU (`GPUDevice`), GLSL ES 3.00 shaders
 * on WebGL2 (`WebGL2RenderingContext`), and transparently falls back to
 * {@link evaluateRasterShaderCpu} whenever no GPU backend is available or a
 * GPU shader/texture operation fails at runtime.
 */

import {
  buildColorRampLut,
  compileRasterGlslShader,
  compileRasterWgslShader,
  evaluateRasterShaderCpu,
  packRasterShaderUniforms,
  type RasterGpuBackend,
  type RasterShaderSpec,
} from "./raster-shader-pipeline";

const FULLSCREEN_VERTEX_WGSL = `
struct VertexOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) px: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOut {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  let p = positions[idx];
  var out: VertexOut;
  out.pos = vec4<f32>(p, 0.0, 1.0);
  // Flip Y so UV (0, 0) corresponds to row 0 (top/north of the raster tile).
  out.px = vec2<f32>((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
  return out;
}
`.trim();

const FULLSCREEN_VERTEX_GLSL = `#version 300 es
precision highp float;
out vec2 px;
void main() {
  vec2 p = vec2(
    gl_VertexID == 1 ? 3.0 : -1.0,
    gl_VertexID == 2 ? 3.0 : -1.0
  );
  gl_Position = vec4(p, 0.0, 1.0);
  // Map NDC [-1, 1] -> UV [0, 1] with y=0 at the bottom of the offscreen FBO.
  // Because gl.readPixels reads rows from y=0 upward and the fragment shader
  // fetches texture row 0 at v=0, row 0 of the output buffer matches top row 0
  // of the source raster without an extra vertical flip.
  px = (p + 1.0) * 0.5;
}
`.trim();

// WebGPU usage flag constants (standard WebGPU spec values so Node tests do not
// depend on browser globals `GPUBufferUsage`, `GPUTextureUsage`, `GPUMapMode`).
const GPU_BUFFER_USAGE_MAP_READ = 0x0001;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_TEXTURE_USAGE_COPY_SRC = 0x0001;
const GPU_TEXTURE_USAGE_COPY_DST = 0x0002;
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x0004;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x0010;
const GPU_MAP_MODE_READ = 0x0001;
const GPU_BYTES_PER_ROW_ALIGN = 256;

/** Minimal WebGPU buffer surface used by {@link RasterShaderRuntimeHost}. */
export interface WebGpuBufferLike {
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

/** Minimal WebGPU texture surface used by {@link RasterShaderRuntimeHost}. */
export interface WebGpuTextureLike {
  createView(descriptor?: Record<string, unknown>): unknown;
  destroy(): void;
}

/** Minimal WebGPU render pass encoder surface. */
export interface WebGpuRenderPassEncoderLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  draw(
    vertexCount: number,
    instanceCount?: number,
    firstVertex?: number,
    firstInstance?: number,
  ): void;
  end(): void;
}

/** Minimal WebGPU command encoder surface. */
export interface WebGpuCommandEncoderLike {
  beginRenderPass(descriptor: Record<string, unknown>): WebGpuRenderPassEncoderLike;
  copyTextureToBuffer(
    source: Record<string, unknown>,
    destination: Record<string, unknown>,
    copySize: Record<string, unknown>,
  ): void;
  finish(): unknown;
}

/** Minimal WebGPU device surface compatible with standard `GPUDevice` and mocks. */
export interface WebGpuDeviceLike {
  createShaderModule(descriptor: { code: string }): unknown;
  createRenderPipeline(descriptor: Record<string, unknown>): {
    getBindGroupLayout(index: number): unknown;
  };
  createBuffer(descriptor: { size: number; usage: number }): WebGpuBufferLike;
  createTexture(descriptor: Record<string, unknown>): WebGpuTextureLike;
  createSampler(descriptor?: Record<string, unknown>): unknown;
  createBindGroupLayout?(descriptor: Record<string, unknown>): unknown;
  createPipelineLayout?(descriptor: { bindGroupLayouts: unknown[] }): unknown;
  createBindGroup(descriptor: Record<string, unknown>): unknown;
  createCommandEncoder(): WebGpuCommandEncoderLike;
  pushErrorScope?(filter: "validation" | "out-of-memory" | "internal"): void;
  popErrorScope?(): Promise<{ message?: string } | null>;
  queue: {
    writeBuffer(buffer: WebGpuBufferLike, bufferOffset: number, data: ArrayBufferView): void;
    writeTexture(
      destination: Record<string, unknown>,
      data: ArrayBufferView,
      dataLayout: Record<string, unknown>,
      size: Record<string, unknown>,
    ): void;
    submit(commandBuffers: readonly unknown[]): void;
  };
  destroy?: () => void;
}

/** Minimal WebGL2 context surface compatible with `WebGL2RenderingContext` and mocks. */
export interface WebGl2ContextLike {
  readonly VERTEX_SHADER: number;
  readonly FRAGMENT_SHADER: number;
  readonly COMPILE_STATUS: number;
  readonly LINK_STATUS: number;
  readonly TEXTURE_2D: number;
  readonly TEXTURE_2D_ARRAY: number;
  readonly TEXTURE0: number;
  readonly TEXTURE1: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly NEAREST: number;
  readonly LINEAR: number;
  readonly CLAMP_TO_EDGE: number;
  readonly RGBA: number;
  readonly RGBA8: number;
  readonly RGBA32F: number;
  readonly FLOAT: number;
  readonly UNSIGNED_BYTE: number;
  readonly FRAMEBUFFER: number;
  readonly COLOR_ATTACHMENT0: number;
  readonly FRAMEBUFFER_COMPLETE: number;
  readonly TRIANGLES: number;
  createShader(type: number): unknown;
  shaderSource(shader: unknown, source: string): void;
  compileShader(shader: unknown): void;
  getShaderParameter(shader: unknown, pname: number): unknown;
  getShaderInfoLog(shader: unknown): string | null;
  deleteShader(shader: unknown): void;
  createProgram(): unknown;
  attachShader(program: unknown, shader: unknown): void;
  linkProgram(program: unknown): void;
  getProgramParameter(program: unknown, pname: number): unknown;
  getProgramInfoLog(program: unknown): string | null;
  useProgram(program: unknown): void;
  deleteProgram(program: unknown): void;
  getUniformLocation(program: unknown, name: string): unknown;
  uniform1i(location: unknown, value: number): void;
  uniform4f(location: unknown, x: number, y: number, z: number, w: number): void;
  createTexture(): unknown;
  activeTexture(texture: number): void;
  bindTexture(target: number, texture: unknown): void;
  texParameteri(target: number, pname: number, param: number): void;
  texImage2D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;
  texImage3D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    depth: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;
  deleteTexture(texture: unknown): void;
  createFramebuffer(): unknown;
  bindFramebuffer(target: number, framebuffer: unknown): void;
  framebufferTexture2D(
    target: number,
    attachment: number,
    textarget: number,
    texture: unknown,
    level: number,
  ): void;
  checkFramebufferStatus(target: number): number;
  deleteFramebuffer(framebuffer: unknown): void;
  createVertexArray?: () => unknown;
  bindVertexArray?: (vao: unknown) => void;
  deleteVertexArray?: (vao: unknown) => void;
  viewport(x: number, y: number, width: number, height: number): void;
  drawArrays(mode: number, first: number, count: number): void;
  readPixels(
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void;
  isContextLost?: () => boolean;
}

const MAX_SHADER_CACHE_ENTRIES = 64;

class ShaderSpecificError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShaderSpecificError";
  }
}

/** Configuration options for {@link RasterShaderRuntimeHost}. */
export interface RasterShaderHostOptions {
  /** Force or prioritize a specific backend (`webgpu`, `webgl2`, or `cpu`). */
  readonly preferredBackend?: RasterGpuBackend;
  /** Optional injected WebGPU device (takes precedence over `navigator.gpu`). */
  readonly gpuDevice?: WebGpuDeviceLike | null;
  /** Optional injected WebGL2 context (takes precedence over offscreen canvas probing). */
  readonly webgl2Context?: WebGl2ContextLike | null;
  /** Optional canvas factory for WebGL2 context creation. */
  readonly createCanvas?: () => { getContext(id: "webgl2"): WebGl2ContextLike | null };
}

/** Output of a single raster shader tile render pass. */
export interface RasterShaderRenderResult {
  readonly rgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly backend: RasterGpuBackend;
  readonly fallbackReason?: string;
}

/** Cache telemetry for {@link RasterShaderRuntimeHost}. */
export interface RasterShaderHostCacheStats {
  readonly pipelines: number;
  readonly luts: number;
}

/**
 * Pack 1..16 single-band `Float32Array` channels into tightly packed RGBA32F
 * 2D texture-array slices (4 bands per slice, `sliceCount = ceil(bands / 4)`).
 */
export function packBandsToRgbaSlices(
  bands: readonly Float32Array[],
  width: number,
  height: number,
): { data: Float32Array; sliceCount: number } {
  const pixelCount = width * height;
  const bandCount = Math.max(1, Math.min(16, bands.length));
  const sliceCount = Math.max(1, Math.ceil(bandCount / 4));
  const data = new Float32Array(sliceCount * pixelCount * 4);
  for (let slice = 0; slice < sliceCount; slice++) {
    const sliceOffset = slice * pixelCount * 4;
    for (let ch = 0; ch < 4; ch++) {
      const band = bands[slice * 4 + ch];
      if (!band) continue;
      const limit = Math.min(pixelCount, band.length);
      for (let i = 0; i < limit; i++) {
        data[sliceOffset + i * 4 + ch] = band[i];
      }
    }
  }
  return { data, sliceCount };
}

function lutCacheKey(spec: RasterShaderSpec): string {
  const colors = "rampColors" in spec && spec.rampColors ? spec.rampColors : null;
  return colors && colors.length >= 2 ? colors.join("|") : "__default__";
}

function alignTo(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Real-time raster shader runtime host supporting WebGPU, WebGL2, and
 * transparent CPU fallback with compiled program & LUT caching and clean
 * resource disposal.
 */
export class RasterShaderRuntimeHost {
  private readonly preferredBackend?: RasterGpuBackend;
  private readonly createCanvas?: RasterShaderHostOptions["createCanvas"];

  private gpuDevice: WebGpuDeviceLike | null = null;
  private ownsGpuDevice = false;
  private gpuSampler: unknown = null;
  private gpuBindGroupLayout: unknown = null;
  private gpuPipelineLayout: unknown = null;
  private gpuUniformBuffer: WebGpuBufferLike | null = null;
  private gpuQueue: Promise<void> = Promise.resolve();
  private readonly gpuPipelines = new Map<string, { getBindGroupLayout(index: number): unknown }>();
  private readonly gpuLuts = new Map<string, WebGpuTextureLike>();

  private gl: WebGl2ContextLike | null = null;
  private glVao: unknown = null;
  private readonly glPrograms = new Map<string, unknown>();
  private readonly glLuts = new Map<string, unknown>();

  private backend: RasterGpuBackend = "cpu";
  private initialized = false;
  private initPromise: Promise<RasterGpuBackend> | null = null;
  private disposed = false;
  private lastFallbackReason: string | undefined;

  constructor(options: RasterShaderHostOptions = {}) {
    this.preferredBackend = options.preferredBackend;
    this.createCanvas = options.createCanvas;
    if (options.gpuDevice) {
      this.gpuDevice = options.gpuDevice;
      this.ownsGpuDevice = false;
    }
    if (options.webgl2Context) {
      this.gl = options.webgl2Context;
    }
  }

  /** Currently active backend (`webgpu`, `webgl2`, or `cpu`). */
  get activeBackend(): RasterGpuBackend {
    return this.backend;
  }

  /** Whether {@link dispose} has been called on this host. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Last GPU fallback diagnostic message, if any fallback occurred. */
  get fallbackReason(): string | undefined {
    return this.lastFallbackReason;
  }

  /** Count of cached compiled GPU shader programs and uploaded LUT textures. */
  get cacheStats(): RasterShaderHostCacheStats {
    return {
      pipelines: this.gpuPipelines.size + this.glPrograms.size,
      luts: this.gpuLuts.size + this.glLuts.size,
    };
  }

  /**
   * Probe and initialize the best available backend (honoring `preferredBackend`).
   * Safe to call multiple times; subsequent calls return the active backend.
   */
  async init(): Promise<RasterGpuBackend> {
    if (this.disposed) {
      throw new Error("RasterShaderRuntimeHost has been disposed");
    }
    if (this.initialized) return this.backend;
    if (this.initPromise) return this.initPromise;

    const pending = this.initializeOnce();
    this.initPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.initPromise === pending) {
        this.initPromise = null;
      }
    }
  }

  private async initializeOnce(): Promise<RasterGpuBackend> {
    const want = this.preferredBackend;
    if (want === "cpu") {
      this.backend = "cpu";
      this.initialized = true;
      return this.backend;
    }

    if (want === undefined || want === "webgpu") {
      const ok = await this.initWebGpu();
      if (this.disposed) {
        if (this.ownsGpuDevice && this.gpuDevice?.destroy) {
          try {
            this.gpuDevice.destroy();
          } catch {
            // Ignore cleanup errors on lost devices.
          }
        }
        this.gpuDevice = null;
        throw new Error("RasterShaderRuntimeHost has been disposed");
      }
      if (ok) {
        this.backend = "webgpu";
        this.initialized = true;
        return this.backend;
      }
      if (want === "webgpu") {
        // Explicit WebGPU requested, try WebGL2 next before CPU.
        if (this.initWebGl2()) {
          this.backend = "webgl2";
          this.initialized = true;
          return this.backend;
        }
        this.backend = "cpu";
        this.initialized = true;
        return this.backend;
      }
    }

    if (want === undefined || want === "webgl2") {
      if (this.initWebGl2()) {
        this.backend = "webgl2";
        this.initialized = true;
        return this.backend;
      }
    }

    this.backend = "cpu";
    this.initialized = true;
    return this.backend;
  }

  /**
   * Render a multi-band raster tile into an RGBA `Uint8ClampedArray` using the
   * active GPU backend, transparently falling back to WebGL2 or CPU on error.
   */
  async renderTile(
    bands: readonly Float32Array[],
    width: number,
    height: number,
    spec: RasterShaderSpec,
  ): Promise<RasterShaderRenderResult> {
    if (this.disposed) {
      throw new Error("RasterShaderRuntimeHost has been disposed");
    }
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return {
        rgba: new Uint8ClampedArray(0),
        width: 0,
        height: 0,
        backend: this.backend,
      };
    }

    if (!this.initialized) {
      await this.init();
    }
    if (this.disposed) {
      throw new Error("RasterShaderRuntimeHost has been disposed");
    }

    if (this.backend === "webgpu" && this.gpuDevice) {
      try {
        const rgba = await this.runExclusiveWebGpu(() => {
          if (this.disposed) {
            throw new Error("RasterShaderRuntimeHost has been disposed");
          }
          if (this.backend !== "webgpu" || !this.gpuDevice) {
            throw new Error("WebGPU backend is no longer active");
          }
          return this.renderWebGpu(this.gpuDevice, bands, width, height, spec);
        });
        return { rgba, width, height, backend: "webgpu" };
      } catch (error) {
        if (this.disposed) {
          throw new Error("RasterShaderRuntimeHost has been disposed");
        }
        const shaderOnlyFailure = error instanceof ShaderSpecificError;
        this.lastFallbackReason = `WebGPU render failed: ${errorMessage(error)}`;
        // Try WebGL2 before dropping to CPU. Only permanently downgrade the
        // host backend on device/runtime errors, not shader-specific errors.
        if (this.initWebGl2() && this.gl) {
          if (!shaderOnlyFailure) {
            this.backend = "webgl2";
          }
          try {
            const rgba = this.renderWebGl2(this.gl, bands, width, height, spec);
            return {
              rgba,
              width,
              height,
              backend: "webgl2",
              fallbackReason: this.lastFallbackReason,
            };
          } catch (glError) {
            this.lastFallbackReason = `${this.lastFallbackReason}; WebGL2 render failed: ${errorMessage(glError)}`;
          }
        }
        if (!shaderOnlyFailure) {
          this.backend = "cpu";
        }
        const rgba = evaluateRasterShaderCpu(bands, width, height, spec);
        return {
          rgba,
          width,
          height,
          backend: "cpu",
          fallbackReason: this.lastFallbackReason,
        };
      }
    }

    if (this.backend === "webgl2" && this.gl) {
      try {
        const rgba = this.renderWebGl2(this.gl, bands, width, height, spec);
        return { rgba, width, height, backend: "webgl2" };
      } catch (error) {
        const shaderOnlyFailure = error instanceof ShaderSpecificError;
        this.lastFallbackReason = `WebGL2 render failed: ${errorMessage(error)}`;
        if (!shaderOnlyFailure) {
          this.backend = "cpu";
        }
        const rgba = evaluateRasterShaderCpu(bands, width, height, spec);
        return {
          rgba,
          width,
          height,
          backend: "cpu",
          fallbackReason: this.lastFallbackReason,
        };
      }
    }

    const rgba = evaluateRasterShaderCpu(bands, width, height, spec);
    return {
      rgba,
      width,
      height,
      backend: "cpu",
      ...(this.lastFallbackReason ? { fallbackReason: this.lastFallbackReason } : {}),
    };
  }

  /** Destroy all cached GPU buffers, textures, programs, and mark this host disposed. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initPromise = null;

    for (const tex of this.gpuLuts.values()) {
      try {
        tex.destroy();
      } catch {
        // Ignore cleanup errors on lost devices.
      }
    }
    this.gpuLuts.clear();
    this.gpuPipelines.clear();
    if (this.gpuUniformBuffer) {
      try {
        this.gpuUniformBuffer.destroy();
      } catch {
        // Ignore cleanup errors on lost devices.
      }
      this.gpuUniformBuffer = null;
    }
    this.gpuSampler = null;
    this.gpuBindGroupLayout = null;
    this.gpuPipelineLayout = null;
    if (this.ownsGpuDevice && this.gpuDevice?.destroy) {
      try {
        this.gpuDevice.destroy();
      } catch {
        // Ignore cleanup errors on lost devices.
      }
    }
    this.gpuDevice = null;

    if (this.gl) {
      for (const program of this.glPrograms.values()) {
        try {
          this.gl.deleteProgram(program);
        } catch {
          // Ignore lost-context errors.
        }
      }
      for (const tex of this.glLuts.values()) {
        try {
          this.gl.deleteTexture(tex);
        } catch {
          // Ignore lost-context errors.
        }
      }
      if (this.glVao && this.gl.deleteVertexArray) {
        try {
          this.gl.deleteVertexArray(this.glVao);
        } catch {
          // Ignore lost-context errors.
        }
      }
    }
    this.glPrograms.clear();
    this.glLuts.clear();
    this.glVao = null;
    this.gl = null;
    this.backend = "cpu";
  }

  private async initWebGpu(): Promise<boolean> {
    if (this.gpuDevice) return true;
    if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
    const gpu = (
      navigator as {
        gpu?: {
          requestAdapter?: () => Promise<{
            requestDevice?: () => Promise<WebGpuDeviceLike | null>;
          } | null>;
        };
      }
    ).gpu;
    if (typeof gpu?.requestAdapter !== "function") return false;
    try {
      const adapter = await gpu.requestAdapter();
      if (!adapter || typeof adapter.requestDevice !== "function") return false;
      const device = await adapter.requestDevice();
      if (!device) return false;
      this.gpuDevice = device;
      this.ownsGpuDevice = true;
      return true;
    } catch (error) {
      this.lastFallbackReason = `WebGPU init failed: ${errorMessage(error)}`;
      return false;
    }
  }

  private initWebGl2(): boolean {
    if (this.gl) return true;
    try {
      const canvas = this.createCanvas
        ? this.createCanvas()
        : typeof document !== "undefined"
          ? (document.createElement("canvas") as unknown as {
              getContext(id: "webgl2"): WebGl2ContextLike | null;
            })
          : null;
      if (!canvas) return false;
      const ctx = canvas.getContext("webgl2");
      if (!ctx) return false;
      this.gl = ctx;
      return true;
    } catch (error) {
      this.lastFallbackReason = `WebGL2 init failed: ${errorMessage(error)}`;
      return false;
    }
  }

  private ensureGpuLayouts(device: WebGpuDeviceLike): {
    bindGroupLayout: unknown | null;
    pipelineLayout: unknown;
  } {
    if (
      typeof device.createBindGroupLayout !== "function" ||
      typeof device.createPipelineLayout !== "function"
    ) {
      return { bindGroupLayout: null, pipelineLayout: "auto" };
    }
    if (!this.gpuBindGroupLayout) {
      // Explicit shared layout: binding 1 uses `unfilterable-float` so rgba32float
      // works without the optional `float32-filterable` WebGPU feature, and RGB /
      // hillshade shaders can share the same bind group without layout mismatch.
      const GPU_SHADER_STAGE_FRAGMENT = 0x2;
      this.gpuBindGroupLayout = device.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            buffer: { type: "uniform" },
          },
          {
            binding: 1,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            texture: { sampleType: "unfilterable-float", viewDimension: "2d-array" },
          },
          {
            binding: 2,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            texture: { sampleType: "float", viewDimension: "2d" },
          },
          {
            binding: 3,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            sampler: { type: "filtering" },
          },
        ],
      });
      this.gpuPipelineLayout = device.createPipelineLayout({
        bindGroupLayouts: [this.gpuBindGroupLayout],
      });
    }
    return {
      bindGroupLayout: this.gpuBindGroupLayout,
      pipelineLayout: this.gpuPipelineLayout ?? "auto",
    };
  }

  private async getOrCreateGpuPipeline(
    device: WebGpuDeviceLike,
    fragmentWgsl: string,
  ): Promise<{ getBindGroupLayout(index: number): unknown }> {
    const cached = this.gpuPipelines.get(fragmentWgsl);
    if (cached) return cached;
    const { pipelineLayout } = this.ensureGpuLayouts(device);
    const hasErrorScope =
      typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    if (hasErrorScope) {
      device.pushErrorScope!("validation");
    }
    let pipeline: { getBindGroupLayout(index: number): unknown };
    try {
      const vertexModule = device.createShaderModule({ code: FULLSCREEN_VERTEX_WGSL });
      const fragmentModule = device.createShaderModule({ code: fragmentWgsl });
      pipeline = device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module: vertexModule, entryPoint: "vs_main" },
        fragment: {
          module: fragmentModule,
          entryPoint: "fs_main",
          targets: [{ format: "rgba8unorm" }],
        },
        primitive: { topology: "triangle-list" },
      });
    } catch (error) {
      if (hasErrorScope) {
        try {
          await device.popErrorScope!();
        } catch {
          // Ignore secondary scope cleanup failure.
        }
      }
      throw error;
    }
    if (hasErrorScope) {
      const validationError = await device.popErrorScope!();
      if (validationError) {
        this.gpuPipelines.delete(fragmentWgsl);
        throw new ShaderSpecificError(
          `WebGPU shader validation failed: ${validationError.message ?? "unknown validation error"}`,
        );
      }
    }
    if (this.disposed) {
      throw new Error("RasterShaderRuntimeHost has been disposed");
    }
    if (this.gpuPipelines.size >= MAX_SHADER_CACHE_ENTRIES) {
      const oldestKey = this.gpuPipelines.keys().next().value;
      if (oldestKey !== undefined) this.gpuPipelines.delete(oldestKey);
    }
    this.gpuPipelines.set(fragmentWgsl, pipeline);
    return pipeline;
  }

  private getOrCreateGpuLut(device: WebGpuDeviceLike, spec: RasterShaderSpec): WebGpuTextureLike {
    const key = lutCacheKey(spec);
    const cached = this.gpuLuts.get(key);
    if (cached) return cached;
    const lutBytes = buildColorRampLut("rampColors" in spec ? spec.rampColors : undefined);
    const tex = device.createTexture({
      size: { width: 256, height: 1, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
    });
    device.queue.writeTexture(
      { texture: tex },
      lutBytes,
      { bytesPerRow: 256 * 4, rowsPerImage: 1 },
      { width: 256, height: 1, depthOrArrayLayers: 1 },
    );
    if (this.gpuLuts.size >= MAX_SHADER_CACHE_ENTRIES) {
      const oldestKey = this.gpuLuts.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.gpuLuts.get(oldestKey);
        this.gpuLuts.delete(oldestKey);
        try {
          evicted?.destroy();
        } catch {
          // Ignore cleanup errors on lost devices.
        }
      }
    }
    this.gpuLuts.set(key, tex);
    return tex;
  }

  private runExclusiveWebGpu<T>(task: () => Promise<T>): Promise<T> {
    const run = this.gpuQueue.then(task, task);
    this.gpuQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async renderWebGpu(
    device: WebGpuDeviceLike,
    bands: readonly Float32Array[],
    width: number,
    height: number,
    spec: RasterShaderSpec,
  ): Promise<Uint8ClampedArray> {
    const fragmentWgsl = compileRasterWgslShader(spec);
    const pipeline = await this.getOrCreateGpuPipeline(device, fragmentWgsl);
    if (this.disposed) {
      throw new Error("RasterShaderRuntimeHost has been disposed");
    }
    const lutTex = this.getOrCreateGpuLut(device, spec);
    if (!this.gpuSampler) {
      this.gpuSampler = device.createSampler({
        magFilter: "nearest",
        minFilter: "nearest",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
      });
    }
    if (!this.gpuUniformBuffer) {
      this.gpuUniformBuffer = device.createBuffer({
        size: 16 * 4,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      });
    }

    const uniforms = packRasterShaderUniforms(spec);
    device.queue.writeBuffer(this.gpuUniformBuffer, 0, uniforms);

    const { data: sliceData, sliceCount } = packBandsToRgbaSlices(bands, width, height);
    const rasterTex = device.createTexture({
      size: { width, height, depthOrArrayLayers: sliceCount },
      format: "rgba32float",
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
    });
    const outputTex = device.createTexture({
      size: { width, height, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
    });
    const bytesPerRow = alignTo(width * 4, GPU_BYTES_PER_ROW_ALIGN);
    const readbackBuffer = device.createBuffer({
      size: bytesPerRow * height,
      usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
    });

    const hasErrorScope =
      typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    let scopeOpen = false;
    try {
      if (hasErrorScope) {
        device.pushErrorScope!("validation");
        scopeOpen = true;
      }
      device.queue.writeTexture(
        { texture: rasterTex },
        sliceData,
        { bytesPerRow: width * 16, rowsPerImage: height },
        { width, height, depthOrArrayLayers: sliceCount },
      );

      const bindGroup = device.createBindGroup({
        layout: this.gpuBindGroupLayout ?? pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.gpuUniformBuffer } },
          {
            binding: 1,
            resource: rasterTex.createView({
              dimension: "2d-array",
              arrayLayerCount: sliceCount,
            }),
          },
          { binding: 2, resource: lutTex.createView({ dimension: "2d" }) },
          { binding: 3, resource: this.gpuSampler },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: outputTex.createView(),
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3, 1, 0, 0);
      pass.end();

      encoder.copyTextureToBuffer(
        { texture: outputTex },
        { buffer: readbackBuffer, bytesPerRow, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);

      if (scopeOpen) {
        scopeOpen = false;
        const validationError = await device.popErrorScope!();
        if (validationError) {
          throw new Error(
            `WebGPU render validation failed: ${validationError.message ?? "unknown validation error"}`,
          );
        }
      }

      await readbackBuffer.mapAsync(GPU_MAP_MODE_READ);
      const mapped = new Uint8Array(readbackBuffer.getMappedRange());
      const out = new Uint8ClampedArray(width * height * 4);
      const rowBytes = width * 4;
      for (let row = 0; row < height; row++) {
        const srcStart = row * bytesPerRow;
        out.set(mapped.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
      }
      readbackBuffer.unmap();
      return out;
    } finally {
      if (scopeOpen && hasErrorScope) {
        try {
          await device.popErrorScope!();
        } catch {
          // Ignore secondary scope cleanup failure.
        }
      }
      rasterTex.destroy();
      outputTex.destroy();
      readbackBuffer.destroy();
    }
  }

  private getOrCreateGlProgram(gl: WebGl2ContextLike, fragmentGlsl: string): unknown {
    const cached = this.glPrograms.get(fragmentGlsl);
    if (cached) return cached;

    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      throw new Error("Unable to allocate WebGL2 shader/program");
    }

    try {
      gl.shaderSource(vs, FULLSCREEN_VERTEX_GLSL);
      gl.compileShader(vs);
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
        throw new ShaderSpecificError(
          `Vertex shader error: ${gl.getShaderInfoLog(vs) ?? "unknown"}`,
        );
      }

      gl.shaderSource(fs, fragmentGlsl);
      gl.compileShader(fs);
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
        throw new ShaderSpecificError(
          `Fragment shader error: ${gl.getShaderInfoLog(fs) ?? "unknown"}`,
        );
      }

      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new ShaderSpecificError(
          `Program link error: ${gl.getProgramInfoLog(program) ?? "unknown"}`,
        );
      }
      if (this.glPrograms.size >= MAX_SHADER_CACHE_ENTRIES) {
        const oldestKey = this.glPrograms.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = this.glPrograms.get(oldestKey);
          this.glPrograms.delete(oldestKey);
          if (evicted) gl.deleteProgram(evicted);
        }
      }
      this.glPrograms.set(fragmentGlsl, program);
      return program;
    } catch (error) {
      gl.deleteProgram(program);
      throw error;
    } finally {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    }
  }

  private getOrCreateGlLut(gl: WebGl2ContextLike, spec: RasterShaderSpec): unknown {
    const key = lutCacheKey(spec);
    const cached = this.glLuts.get(key);
    if (cached) return cached;

    const lutBytes = buildColorRampLut("rampColors" in spec ? spec.rampColors : undefined);
    const tex = gl.createTexture();
    if (!tex) throw new Error("Unable to create WebGL2 LUT texture");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lutBytes);
    if (this.glLuts.size >= MAX_SHADER_CACHE_ENTRIES) {
      const oldestKey = this.glLuts.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.glLuts.get(oldestKey);
        this.glLuts.delete(oldestKey);
        if (evicted) gl.deleteTexture(evicted);
      }
    }
    this.glLuts.set(key, tex);
    return tex;
  }

  private renderWebGl2(
    gl: WebGl2ContextLike,
    bands: readonly Float32Array[],
    width: number,
    height: number,
    spec: RasterShaderSpec,
  ): Uint8ClampedArray {
    const fragmentGlsl = compileRasterGlslShader(spec);
    const program = this.getOrCreateGlProgram(gl, fragmentGlsl);
    const lutTex = this.getOrCreateGlLut(gl, spec);
    if (!this.glVao && gl.createVertexArray) {
      this.glVao = gl.createVertexArray();
    }

    const { data: sliceData, sliceCount } = packBandsToRgbaSlices(bands, width, height);
    const rasterTex = gl.createTexture();
    const outTex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!rasterTex || !outTex || !fbo) {
      if (rasterTex) gl.deleteTexture(rasterTex);
      if (outTex) gl.deleteTexture(outTex);
      if (fbo) gl.deleteFramebuffer(fbo);
      throw new Error("Unable to allocate WebGL2 render targets");
    }

    try {
      // Configure and attach the offscreen color target BEFORE binding the
      // sampled shader textures so TEXTURE1 (u_lutTex) is never clobbered by
      // outTex (which would otherwise cause a WebGL2 framebuffer feedback loop).
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, outTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error("WebGL2 offscreen framebuffer is incomplete");
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, rasterTex);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.RGBA32F,
        width,
        height,
        sliceCount,
        0,
        gl.RGBA,
        gl.FLOAT,
        sliceData,
      );

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, lutTex);

      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      if (this.glVao && gl.bindVertexArray) {
        gl.bindVertexArray(this.glVao);
      }

      const u = packRasterShaderUniforms(spec);
      gl.uniform1i(gl.getUniformLocation(program, "u_rasterTex"), 0);
      gl.uniform1i(gl.getUniformLocation(program, "u_lutTex"), 1);
      gl.uniform4f(gl.getUniformLocation(program, "u_range0"), u[0], u[1], u[2], u[3]);
      gl.uniform4f(gl.getUniformLocation(program, "u_nodata"), u[4], u[5], u[6], u[7]);
      gl.uniform4f(gl.getUniformLocation(program, "u_terrain"), u[8], u[9], u[10], u[11]);
      gl.uniform4f(gl.getUniformLocation(program, "u_rgbRange"), u[12], u[13], u[14], u[15]);

      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      if (typeof gl.isContextLost === "function" && gl.isContextLost()) {
        throw new Error("WebGL2 context was lost during raster shader readback");
      }
      return new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(outTex);
      gl.deleteTexture(rasterTex);
    }
  }
}

let sharedHost: RasterShaderRuntimeHost | null = null;

/** Return the process-wide lazy {@link RasterShaderRuntimeHost} singleton. */
export function getSharedRasterShaderHost(): RasterShaderRuntimeHost {
  if (!sharedHost || sharedHost.isDisposed) {
    sharedHost = new RasterShaderRuntimeHost();
  }
  return sharedHost;
}

/** Dispose and reset the shared {@link RasterShaderRuntimeHost} singleton. */
export function disposeSharedRasterShaderHost(): void {
  if (sharedHost) {
    sharedHost.dispose();
    sharedHost = null;
  }
}
