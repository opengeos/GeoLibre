/**
 * Winds as moving lines on a MapLibre map, in place of a layer's arrows.
 *
 * A custom layer draws them, so they are part of the map's own picture at the layer's place in the
 * order: labels stay above them, and screenshots and recordings have them. The layer itself stays a
 * layer of arrows, whose visibility, opacity, zoom range and arrow settings the lines go by.
 */
import {
  getActiveMapCrsInfo,
  MAP_CRS_CHANGE_EVENT,
  parseHexColor,
  useAppStore,
  valueArrowSettings,
  type ValueArrowSettings,
} from "@geolibre/core";
import { placeArrowAnimation, setArrowAnimation } from "@geolibre/map/arrow-animation";
import { arrowAnimationLayerId, generatorArrowLayerId } from "@geolibre/map/style-layer-ids";
import type * as maplibregl from "maplibre-gl";
import type { VectorField } from "./dynamical-arrows";
import {
  DriftingLines,
  LINE_NUMBERS,
  LINE_SECONDS,
  LINE_STEPS,
  type LineView,
  MAX_LINES,
  mercatorYAt,
  stretchAt,
  WindSamples,
} from "./dynamical-lines";

/**
 * Milliseconds from a frame to the request for the next one. A screen that shows 60 pictures a
 * second then gets a new one every other time, also when the map takes a while to draw.
 */
const FRAME_PAUSE = 20;

/** Longest time in seconds that the lines move on by in one frame, as after a pause. */
const LONGEST_FRAME = 0.1;

/** Pixels from the lines' last places at which these are given to the graphics card again. */
const MAX_OFFSET = 2048;

/** Farther than any place on a map is from the lines' last places, as a part of the world. */
const NO_EDGE = 9;

/** Bytes of one moment of the lines on the graphics card. */
const MOMENT_BYTES = MAX_LINES * LINE_NUMBERS * Float32Array.BYTES_PER_ELEMENT;

/** One part of a line from one moment to the next, as a strip of four corners. */
const vertexSource = (prelude: string, define: string) => `#version 300 es
${prelude}
${define}
in vec3 a_from;
in vec3 a_to;
uniform vec2 u_origin;
uniform float u_repeats;
uniform float u_world;
uniform float u_middle;
uniform vec4 u_edges;
uniform vec2 u_viewport;
uniform vec2 u_strength;
uniform float u_half_width;
uniform float u_edge;
uniform float u_is_head;
out float v_across;
out float v_past;
out float v_half_width;
out float v_strength;
void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  // Not from one life of a line to the next.
  if (a_from.z != a_to.z || a_to.z == 0.0) return;
  if (any(lessThan(a_to.xy, u_edges.xy)) || any(greaterThan(a_to.xy, u_edges.zw))) return;
  float world = u_repeats * (u_world + floor(u_middle - a_to.x + 0.5));
  vec2 shift = u_origin + vec2(world, 0.0);
  vec4 from = projectTile(a_from.xy + shift);
  vec4 to = projectTile(a_to.xy + shift);
  if (from.w <= 0.0 || to.w <= 0.0) return;
  vec2 along = (to.xy / to.w - from.xy / from.w) * u_viewport * 0.5;
  float pixels = length(along);
  if (pixels < 0.0001) return;
  along /= pixels;
  bool isEnd = (gl_VertexID & 1) == 1;
  float side = gl_VertexID < 2 ? -1.0 : 1.0;
  v_strength = isEnd ? u_strength.y : u_strength.x;
  v_half_width = u_half_width * mix(0.3, 1.0, v_strength);
  float reach = v_half_width + u_edge + 0.5;
  v_across = side * reach;
  // The head of a line is round, so it reaches past the last place.
  v_past = isEnd ? u_is_head * reach : -pixels;
  gl_Position = isEnd ? to : from;
  vec2 offset = vec2(-along.y, along.x) * v_across + along * max(0.0, v_past);
  gl_Position.xy += offset * 2.0 / u_viewport * gl_Position.w;
}`;

const fragmentSource = `#version 300 es
precision highp float;
uniform vec3 u_color;
uniform vec4 u_edge_color;
uniform float u_edge;
uniform float u_opacity;
in float v_across;
in float v_past;
in float v_half_width;
in float v_strength;
out vec4 color;
void main() {
  float past = length(vec2(v_across, max(0.0, v_past))) - v_half_width;
  float line = clamp(0.5 - past, 0.0, 1.0);
  float edge = clamp(1.0 - past / (u_edge + 0.5), 0.0, 1.0);
  vec4 around = vec4(u_edge_color.rgb, 1.0) * u_edge_color.a * edge * edge;
  color = (vec4(u_color, 1.0) * line + around * (1.0 - line)) * v_strength * u_opacity;
}`;

/** The soft edge that keeps a line legible on any map: its pixels, and red, green, blue, opacity. */
const EDGE = 2;
const LIGHT_EDGE: [number, number, number, number] = [1, 1, 1, 0.7];
const DARK_EDGE: [number, number, number, number] = [0.06, 0.09, 0.16, 0.55];

interface LineProgram {
  program: WebGLProgram;
  uniforms: Map<string, WebGLUniformLocation | null>;
}

function lineProgram(
  gl: WebGL2RenderingContext,
  { vertexShaderPrelude, define }: maplibregl.CustomRenderMethodInput["shaderData"],
): LineProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("The graphics card gave no program for the wind's lines");
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertexSource(vertexShaderPrelude, define)],
    [gl.FRAGMENT_SHADER, fragmentSource],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      gl.deleteProgram(program);
      throw new Error("The graphics card gave no shader for the wind's lines");
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.bindAttribLocation(program, 0, "a_from");
  gl.bindAttribLocation(program, 1, "a_to");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    const info = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`The wind's lines cannot be drawn: ${info}`);
  }
  const uniforms = new Map<string, WebGLUniformLocation | null>();
  for (let index = 0; index < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); index += 1) {
    const name = gl.getActiveUniform(program, index)?.name;
    if (name) uniforms.set(name, gl.getUniformLocation(program, name));
  }
  return { program, uniforms };
}

type ProjectionData = maplibregl.CustomRenderMethodInput["defaultProjectionData"];

/** One of the four numbers that a matrix makes of a point. */
function timesRow(matrix: ArrayLike<number>, row: number, x: number, y: number, z: number): number {
  return matrix[row] * x + matrix[4 + row] * y + matrix[8 + row] * z + matrix[12 + row];
}

/** The matrix that does what another does, after moving by x and y. */
function matrixAfterMove(matrix: ArrayLike<number>, x: number, y: number): Float32Array {
  const moved = Float32Array.from(matrix);
  for (let row = 0; row < 4; row += 1) moved[12 + row] = timesRow(matrix, row, x, y, 0);
  return moved;
}

/** What a map shows, for the lines on it. */
function lineView(map: maplibregl.Map, projection: ProjectionData) {
  const { clientWidth: width, clientHeight: height } = map.getCanvas();
  const center = map.getCenter();
  const globe = projection.projectionTransition > 0.5;
  const repeats = !globe && map.getRenderWorldCopies();
  const middleX = (center.lng + 180) / 360;
  const matrix = globe ? projection.mainMatrix : projection.fallbackMatrix;
  const horizon = projection.clippingPlane;
  return {
    zoom: map.getZoom(),
    width,
    height,
    globe,
    repeats,
    middleX,
    middle: mercatorYAt(center.lat),
    placeAt(pixelX, pixelY) {
      const place = map.unproject([pixelX, pixelY]);
      // Above the horizon and off the globe, the map answers with the nearest ground.
      const back = map.project(place);
      if (Math.hypot(back.x - pixelX, back.y - pixelY) > 1) return null;
      const x = (place.lng + 180) / 360;
      const y = mercatorYAt(place.lat);
      if (globe) return Math.abs(place.lat) > 89 ? null : [x, y];
      if (repeats ? Math.abs(x - middleX) > 0.5 : x < 0 || x > 1) return null;
      return y < 0 || y > 1 ? null : [x, y];
    },
    // The same as in MapLibre's shaders. Asking the map takes many times longer, too long for every
    // line in every frame.
    pixelAt(x, y, out) {
      let pointX = repeats ? x + Math.floor(middleX - x + 0.5) : x;
      let pointY = y;
      let pointZ = 0;
      let isHidden = false;
      if (globe) {
        // On a ball of radius 1 around the middle of the planet.
        const turn = Math.PI * (1 + 2 * x);
        const stretch = stretchAt(y);
        pointX = Math.sin(turn) / stretch;
        pointY = Math.tanh(Math.PI * (1 - 2 * y));
        pointZ = Math.cos(turn) / stretch;
        isHidden = horizon[0] * pointX + horizon[1] * pointY + horizon[2] * pointZ + horizon[3] < 0;
      }
      const depth = isHidden ? NaN : timesRow(matrix, 3, pointX, pointY, pointZ);
      out[0] = ((1 + timesRow(matrix, 0, pointX, pointY, pointZ) / depth) / 2) * width;
      out[1] = ((1 - timesRow(matrix, 1, pointX, pointY, pointZ) / depth) / 2) * height;
    },
  } satisfies LineView & Record<string, unknown>;
}

/** Draws the wind of one layer as moving lines. */
class LineLayer implements maplibregl.CustomLayerInterface {
  readonly id: string;
  readonly type = "custom" as const;

  private readonly lines = new DriftingLines();
  private wind: WindSamples;
  private map: maplibregl.Map | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private programs = new Map<string, LineProgram>();
  private vertices: WebGLVertexArrayObject | null = null;
  private buffer: WebGLBuffer | null = null;
  /**
   * The place that the graphics card counts the lines' places from. Its numbers are too short to
   * count from the edge of the world: at the highest zooms the lines would jump from pixel to pixel.
   */
  private origin: [number, number] | null = null;
  private readonly upload = new Float32Array(MAX_LINES * LINE_NUMBERS);
  private uploaded = -1;
  private nextFrame: ReturnType<typeof setTimeout> | undefined;
  private lastFrame = 0;
  private opacity: number | null = null;
  private fadeFrom = 1;
  private fadeTarget: number | null = null;
  private fadeElapsed = 0;
  private failed = false;

  constructor(
    private readonly layerId: string,
    private field: VectorField,
  ) {
    this.id = arrowAnimationLayerId(layerId);
    this.wind = new WindSamples(field);
  }

  get hasFailed(): boolean {
    return this.failed;
  }

  /** Stop requesting new frames, as when the WebGL context is lost. */
  pause(): void {
    clearTimeout(this.nextFrame);
    this.nextFrame = undefined;
  }

  /** Go on with another wind, or with more of the same. */
  follow(field: VectorField): void {
    if (this.failed) return;
    if (field === this.field) this.wind.refresh();
    else this.wind = new WindSamples(field);
    this.field = field;
    this.lines.wake();
    this.map?.triggerRepaint();
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    // A new basemap replaces the map's whole style. That takes the layer off without `onRemove`,
    // and then the same layer is added again.
    this.pause();
    if (this.gl === gl && !gl.isContextLost()) this.release(gl);
    else this.dropResources();
    this.gl = gl;
    this.map = map;
    this.origin = null;
    this.uploaded = -1;
    if (gl.isContextLost()) return;
    this.buffer = gl.createBuffer();
    this.vertices = gl.createVertexArray();
    gl.bindVertexArray(this.vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, (LINE_STEPS + 1) * MOMENT_BYTES, gl.DYNAMIC_DRAW);
    for (const attribute of [0, 1]) {
      gl.enableVertexAttribArray(attribute);
      gl.vertexAttribDivisor(attribute, 1);
    }
    gl.bindVertexArray(null);
  }

  onRemove(_map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.pause();
    this.map = null;
    if (this.gl === gl && !gl.isContextLost()) this.release(gl);
    else this.dropResources();
    this.gl = null;
  }

  /** Give back what the layer has on the graphics card. */
  private release(gl: WebGL2RenderingContext): void {
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.vertices);
    for (const { program } of this.programs.values()) gl.deleteProgram(program);
    this.dropResources();
  }

  /** Forget handles belonging to a lost or replaced graphics context. */
  private dropResources(): void {
    this.buffer = null;
    this.vertices = null;
    this.programs.clear();
  }

  render(gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    const { map, lines } = this;
    const arrows = map?.getLayer(generatorArrowLayerId(this.layerId));
    const layer = useAppStore.getState().layers.find(({ id }) => id === this.layerId);
    const settings = layer && valueArrowSettings(layer.style);
    // No frame is asked for either, so the lines rest until something on the map changes.
    if (
      !map ||
      !settings ||
      !arrows ||
      arrows.isHidden(map.getZoom()) ||
      this.failed ||
      gl.isContextLost() ||
      !this.buffer ||
      !this.vertices
    ) {
      return;
    }
    const now = performance.now();
    const seconds = Math.max(0, Math.min(LONGEST_FRAME, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    if (!this.fade(map, arrows.id, seconds)) return;

    let program = this.programs.get(args.shaderData.variantName);
    if (!program) {
      try {
        program = lineProgram(gl, args.shaderData);
      } catch (error) {
        if (gl.isContextLost()) return;
        this.failed = true;
        this.pause();
        console.error(
          "[GeoLibre] Moving wind lines could not be drawn; falling back to arrows",
          error,
        );
        // Not now, as the map is going through its layers and would leave out the next one.
        queueMicrotask(() => setArrowAnimation(map, this.layerId, null));
        return;
      }
      this.programs.set(args.shaderData.variantName, program);
    }

    clearTimeout(this.nextFrame);
    this.nextFrame = setTimeout(() => map.triggerRepaint(), FRAME_PAUSE);

    const projection = args.defaultProjectionData;
    const view = lineView(map, projection);
    lines.move(seconds, view, this.wind, settings.maxValue, settings.maxLength / LINE_SECONDS);
    const uniform = (name: string) => program.uniforms.get(name) ?? null;
    gl.useProgram(program.program);
    gl.bindVertexArray(this.vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    const [originX, originY] = this.uploadLines(gl, view);

    // A flat map can start from the origin in double precision, a globe has to add it in the shader.
    const flat = args.shaderData.variantName === "mercator";
    gl.uniformMatrix4fv(
      uniform("u_projection_matrix"),
      false,
      flat
        ? matrixAfterMove(projection.mainMatrix, originX, originY)
        : Float32Array.from(projection.mainMatrix),
    );
    gl.uniform2f(uniform("u_origin"), flat ? 0 : originX, flat ? 0 : originY);
    gl.uniformMatrix4fv(
      uniform("u_projection_fallback_matrix"),
      false,
      Float32Array.from(projection.fallbackMatrix),
    );
    gl.uniform4f(uniform("u_projection_tile_mercator_coords"), ...projection.tileMercatorCoords);
    gl.uniform4f(uniform("u_projection_clipping_plane"), ...projection.clippingPlane);
    gl.uniform1f(uniform("u_projection_transition"), projection.projectionTransition);
    gl.uniform2f(uniform("u_viewport"), gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1f(uniform("u_repeats"), view.repeats ? 1 : 0);
    gl.uniform1f(uniform("u_middle"), view.middleX - originX);
    // Lines drift past the edges of a flat world, where there is no map.
    const sides = view.globe || view.repeats ? [-NO_EDGE, NO_EDGE] : [-originX, 1 - originX];
    const ends = view.globe ? [-NO_EDGE, NO_EDGE] : [-originY, 1 - originY];
    gl.uniform4f(uniform("u_edges"), sides[0], ends[0], sides[1], ends[1]);
    this.setLook(gl, uniform, settings, map.getPixelRatio());

    const bounds = map.getBounds();
    const toWest = (bounds.getWest() + 180) / 360 - view.middleX;
    const toEast = (bounds.getEast() + 180) / 360 - view.middleX;
    const first = view.repeats ? Math.ceil(toWest - 0.5) : 0;
    const last = view.repeats ? Math.floor(toEast + 0.5) : 0;
    for (let world = first; world <= last; world += 1) {
      gl.uniform1f(uniform("u_world"), world);
      this.drawLines(gl, uniform);
    }
    gl.bindVertexArray(null);
  }

  /**
   * Follow the opacity of the arrows, in the time that these take to change.
   *
   * Returns:
   *   Whether there is anything to draw.
   */
  private fade(map: maplibregl.Map, arrowsId: string, seconds: number): boolean {
    const target = Number(map.getPaintProperty(arrowsId, "icon-opacity") ?? 1);
    const transition = map.getPaintProperty(arrowsId, "icon-opacity-transition") as
      | maplibregl.TransitionSpecification
      | undefined;
    const duration = transition?.duration ?? 300;
    if (this.opacity === null || duration <= 0) {
      this.opacity = target;
      this.fadeFrom = target;
      this.fadeTarget = target;
      this.fadeElapsed = 0;
    } else {
      if (target !== this.fadeTarget) {
        this.fadeFrom = this.opacity;
        this.fadeTarget = target;
        this.fadeElapsed = 0;
      }
      this.fadeElapsed += seconds * 1000;
      const progress = Math.min(1, this.fadeElapsed / duration);
      this.opacity = this.fadeFrom + (target - this.fadeFrom) * progress;
    }
    return this.opacity > 0 || target > 0;
  }

  /** Give the graphics card what it does not have yet of the lines. */
  private uploadLines(gl: WebGL2RenderingContext, view: ReturnType<typeof lineView>) {
    const { lines, upload } = this;
    const world = 512 * 2 ** view.zoom;
    const offset = this.origin
      ? Math.hypot(view.middleX - this.origin[0], view.middle - this.origin[1])
      : Infinity;
    const isFar = offset * world > MAX_OFFSET;
    const origin: [number, number] =
      isFar || !this.origin ? [view.middleX, view.middle] : this.origin;
    this.origin = origin;
    const put = (places: Float64Array, moment: number) => {
      for (let index = 0; index < upload.length; index += LINE_NUMBERS) {
        upload[index] = places[index] - origin[0];
        upload[index + 1] = places[index + 1] - origin[1];
        upload[index + 2] = places[index + 2];
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, moment * MOMENT_BYTES, upload);
    };
    if (isFar || lines.hasNewPast) {
      for (const [moment, places] of lines.before.entries()) put(places, moment);
    } else if (this.uploaded !== lines.last) put(lines.before[lines.last], lines.last);
    this.uploaded = lines.last;
    put(lines.now, LINE_STEPS);
    return origin;
  }

  private setLook(
    gl: WebGL2RenderingContext,
    uniform: (name: string) => WebGLUniformLocation | null,
    settings: ValueArrowSettings,
    pixelRatio: number,
  ): void {
    const { r, g, b } = parseHexColor(settings.positiveColor);
    const isLight = 0.2126 * r + 0.7152 * g + 0.0722 * b > 128;
    gl.uniform3f(uniform("u_color"), r / 255, g / 255, b / 255);
    gl.uniform4f(uniform("u_edge_color"), ...(isLight ? DARK_EDGE : LIGHT_EDGE));
    gl.uniform1f(uniform("u_edge"), EDGE * pixelRatio);
    gl.uniform1f(uniform("u_half_width"), (settings.width * pixelRatio) / 2);
    gl.uniform1f(uniform("u_opacity"), this.opacity ?? 1);
  }

  private drawLines(
    gl: WebGL2RenderingContext,
    uniform: (name: string) => WebGLUniformLocation | null,
  ): void {
    const { lines } = this;
    for (let part = 1; part <= LINE_STEPS; part += 1) {
      const from = (lines.last + part) % LINE_STEPS;
      const isHead = from === lines.last;
      const to = isHead ? LINE_STEPS : (from + 1) % LINE_STEPS;
      const strength = isHead ? 1 : lines.strength(to);
      if (strength === 0) continue;
      gl.uniform2f(uniform("u_strength"), lines.strength(from), strength);
      gl.uniform1f(uniform("u_is_head"), isHead ? 1 : 0);
      gl.vertexAttribPointer(0, LINE_NUMBERS, gl.FLOAT, false, 0, from * MOMENT_BYTES);
      gl.vertexAttribPointer(1, LINE_NUMBERS, gl.FLOAT, false, 0, to * MOMENT_BYTES);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lines.count);
    }
  }
}

/** Why a map shows arrows where a layer asks for moving lines. */
export type StillReason = "renderer" | "motion" | "terrain" | "crs";

const lessMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)");

/**
 * What keeps lines from moving on a map, or null.
 *
 * Args:
 *   map: The map, or null for a renderer without MapLibre's custom layers.
 */
export function stillReason(map: maplibregl.Map | null): StillReason | null {
  if (!map) return "renderer";
  if (lessMotion()?.matches) return "motion";
  // The lines lie at sea level, and their places are longitudes and latitudes on a Mercator map.
  if (map.getTerrain()) return "terrain";
  return getActiveMapCrsInfo(map) ? "crs" : null;
}

/** Be told when a map's {@link stillReason} may have changed. Returns a function that ends it. */
export function watchStillReason(map: maplibregl.Map, listener: () => void): () => void {
  const motion = lessMotion();
  motion?.addEventListener("change", listener);
  map.on("terrain", listener);
  window.addEventListener(MAP_CRS_CHANGE_EVENT, listener);
  return () => {
    motion?.removeEventListener("change", listener);
    map.off("terrain", listener);
    window.removeEventListener(MAP_CRS_CHANGE_EVENT, listener);
  };
}

/** Moving lines on one map. */
export interface MovingLines {
  /** Whether they can move there now. */
  canMove(): boolean;
  /** Be told when that may have changed. Returns a function that ends it. */
  onChange(listener: () => void): () => void;
  /** Draw a layer's wind as moving lines, or its arrows again when there is none. */
  draw(layerId: string, field: VectorField | null): void;
}

/** The moving lines of a MapLibre map. */
export function movingLines(map: maplibregl.Map): MovingLines {
  const layers = new Map<string, LineLayer>();
  let watchingContext = false;
  let waitingForStyle = false;

  const restoreLayers = (): void => {
    for (const [layerId, layer] of layers) {
      if (!layer.hasFailed) placeArrowAnimation(map, layerId);
    }
  };
  const onStyleLoad = (): void => {
    waitingForStyle = false;
    map.off("style.load", onStyleLoad);
    restoreLayers();
  };
  const onContextLost = (): void => {
    for (const layer of layers.values()) layer.pause();
  };
  const onContextRestored = (): void => {
    restoreLayers();
    const needsStyle = [...layers.entries()].some(
      ([layerId, layer]) => !layer.hasFailed && !map.getLayer(arrowAnimationLayerId(layerId)),
    );
    if (needsStyle && !waitingForStyle) {
      waitingForStyle = true;
      map.on("style.load", onStyleLoad);
    }
  };
  const watchContext = (): void => {
    if (watchingContext) return;
    watchingContext = true;
    map.on("webglcontextlost", onContextLost);
    map.on("webglcontextrestored", onContextRestored);
  };
  const unwatchContext = (): void => {
    if (!watchingContext) return;
    watchingContext = false;
    map.off("webglcontextlost", onContextLost);
    map.off("webglcontextrestored", onContextRestored);
    if (waitingForStyle) {
      waitingForStyle = false;
      map.off("style.load", onStyleLoad);
    }
  };

  return {
    canMove: () => stillReason(map) === null,
    onChange: (listener) => watchStillReason(map, listener),
    draw(layerId, field) {
      const layer = layers.get(layerId);
      if (!field) {
        if (layer) setArrowAnimation(map, layerId, null);
        layers.delete(layerId);
        if (layers.size === 0) unwatchContext();
      } else if (layer) {
        layer.follow(field);
      } else {
        const added = new LineLayer(layerId, field);
        layers.set(layerId, added);
        watchContext();
        setArrowAnimation(map, layerId, added);
      }
    },
  };
}
