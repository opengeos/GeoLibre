/**
 * The detailed drone, plane and helicopter of the Route Animation marker
 * (opengeos/GeoLibre#4225).
 *
 * Each is a small glTF file modelled in Blender by
 * `scripts/build-aircraft-models.py`: centred on the origin, nose along +Z, up
 * along +Y and one unit long on its longest side, like the generated meshes in
 * route-aircraft-meshes.ts. Those meshes stay as the stand-in while a file loads
 * and where it cannot be fetched. The material named "Body" takes the marker
 * colour; the rotors turn in the file's own animation.
 */

import { colorToRgba } from "./deck-style-utils";
import type { AircraftKind } from "./route-aircraft-meshes";

/** Dynamic imports, so a model is only fetched when it is flown. */
const FILES: Record<AircraftKind, () => Promise<{ default: string }>> = {
  drone: () => import("./aircraft-models/drone.glb?url"),
  plane: () => import("./aircraft-models/plane.glb?url"),
  helicopter: () => import("./aircraft-models/helicopter.glb?url"),
};

/** The material that takes the marker colour. */
const BODY_MATERIAL = "Body";
/**
 * How much every part shines by itself on the 2D map, as a share of its colour:
 * deck.gl's default lights leave a glTF at about half its brightness.
 */
const GLOW = 0.4;
/** Painted copies kept per kind, so dragging the colour picker does not pile them up. */
const MAX_PAINTED = 8;
/** How long a failed fetch waits before the next use of that aircraft tries again. */
const RETRY_AFTER_MS = 30_000;
const GLB_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;

interface GltfDocument {
  accessors: { bufferView: number; byteOffset?: number; count: number }[];
  bufferViews: { byteOffset?: number }[];
  materials: {
    name?: string;
    emissiveFactor?: number[];
    pbrMetallicRoughness: { baseColorFactor: number[] };
  }[];
  meshes: { primitives: { attributes: { POSITION: number } }[] }[];
  nodes: { mesh?: number; translation?: number[] }[];
}

/** The outline of a model, for resting it on the ground. */
export interface AircraftModelShape {
  /** Every vertex as flat XYZ triplets, rotors included. */
  positions: Float32Array;
  /** Extent along Y (up). */
  height: number;
}

interface LoadedModel {
  bytes: Uint8Array;
  shape: AircraftModelShape;
  /** Object URLs by colour, oldest first. */
  painted: Map<string, string>;
}

const models = new Map<AircraftKind, LoadedModel>();
const loading = new Set<AircraftKind>();
const waiting = new Map<AircraftKind, Set<() => void>>();
/** When each failed fetch gave up, so it is retried only after RETRY_AFTER_MS. */
const failedAt = new Map<AircraftKind, number>();
/** Bumped by forgetAircraftModels, so a fetch still in flight from before is ignored. */
let generation = 0;

function readDocument(bytes: Uint8Array): { doc: GltfDocument; end: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = GLB_HEADER_BYTES + CHUNK_HEADER_BYTES;
  const end = start + view.getUint32(GLB_HEADER_BYTES, true);
  return {
    doc: JSON.parse(new TextDecoder().decode(bytes.subarray(start, end))) as GltfDocument,
    end,
  };
}

/** Read the vertices. Blender writes them as tightly packed floats, and rotor nodes only translate. */
function readShape(bytes: Uint8Array): AircraftModelShape {
  const { doc, end } = readDocument(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset + end + CHUNK_HEADER_BYTES);
  const positions: number[] = [];
  let min = Infinity;
  let max = -Infinity;
  for (const { mesh, translation = [0, 0, 0] } of doc.nodes) {
    if (mesh === undefined) continue;
    for (const { attributes } of doc.meshes[mesh].primitives) {
      const accessor = doc.accessors[attributes.POSITION];
      const start =
        (doc.bufferViews[accessor.bufferView].byteOffset ?? 0) + (accessor.byteOffset ?? 0);
      for (let i = 0; i < accessor.count * 3; i += 1) {
        const value = view.getFloat32(start + i * 4, true) + translation[i % 3];
        positions.push(value);
        if (i % 3 !== 1) continue;
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
  }
  return { positions: new Float32Array(positions), height: max - min };
}

/**
 * A copy of a GLB for deck.gl: its body in a CSS hex colour, and every part a
 * little brighter.
 *
 * @param bytes - The GLB file
 * @param color - The marker colour
 * @returns The painted GLB
 */
export function paintAircraftModel(bytes: Uint8Array, color: string): Uint8Array {
  const { doc, end } = readDocument(bytes);
  // glTF colour factors are linear, a CSS colour is sRGB.
  const linear = colorToRgba(color, 1)
    .slice(0, 3)
    .map((v) => v / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  for (const material of doc.materials) {
    const surface = material.pbrMetallicRoughness;
    if (material.name === BODY_MATERIAL) surface.baseColorFactor = [...linear, 1];
    material.emissiveFactor ??= surface.baseColorFactor.slice(0, 3).map((v) => v * GLOW);
  }
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const rest = bytes.subarray(end);
  const start = GLB_HEADER_BYTES + CHUNK_HEADER_BYTES;
  const out = new Uint8Array(start + jsonLength + rest.length);
  out.set(bytes.subarray(0, start));
  out.set(json, start);
  out.fill(0x20, start + json.length, start + jsonLength); // glTF pads JSON with spaces
  out.set(rest, start + jsonLength);
  const view = new DataView(out.buffer);
  view.setUint32(8, out.length, true);
  view.setUint32(GLB_HEADER_BYTES, jsonLength, true);
  return out;
}

/** Take a model file into use and redraw whoever is waiting for it. */
export function registerAircraftModel(kind: AircraftKind, bytes: Uint8Array): void {
  models.set(kind, { bytes, shape: readShape(bytes), painted: new Map() });
  const callbacks = waiting.get(kind);
  waiting.delete(kind);
  // One failing redraw must not stop the others, nor read as a failed fetch.
  callbacks?.forEach((ready) => {
    try {
      ready();
    } catch (error) {
      console.error(error);
    }
  });
}

async function load(kind: AircraftKind): Promise<void> {
  if (loading.has(kind)) return;
  loading.add(kind);
  const started = generation;
  try {
    const { default: url } = await FILES[kind]();
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (started === generation) registerAircraftModel(kind, bytes);
  } catch {
    if (started !== generation) return;
    // Offline, or a host without the asset (the Node test runner cannot resolve
    // `?url`): the generated mesh keeps standing in for it. The render loop asks
    // every frame, so a retry waits out RETRY_AFTER_MS instead of refetching.
    waiting.delete(kind);
    failedAt.set(kind, Date.now());
  }
}

/**
 * The URL of a built-in aircraft painted in the marker colour, or null while its
 * file is not there (yet). The first call starts loading it.
 *
 * @param kind - Which aircraft
 * @param color - The marker colour as CSS hex, or null for the file as it is
 * @param ready - Called once when the file has loaded, to draw again
 */
export function aircraftModelUrl(
  kind: AircraftKind,
  color: string | null,
  ready: () => void,
): string | null {
  const model = models.get(kind);
  if (!model) {
    const failed = failedAt.get(kind);
    if (failed !== undefined && Date.now() - failed >= RETRY_AFTER_MS) {
      failedAt.delete(kind);
      loading.delete(kind);
    }
    // Not loading: start a fetch. Loading with callbacks waiting: join them. A
    // failed fetch leaves `loading` set and `waiting` cleared, so nothing runs
    // until the cooldown above clears `loading`.
    if (!loading.has(kind) || waiting.has(kind)) {
      const callbacks = waiting.get(kind) ?? new Set();
      waiting.set(kind, callbacks.add(ready));
      void load(kind);
    }
    return null;
  }
  const key = color?.trim().toLowerCase() ?? "";
  // A transparent marker keeps the (invisible) generated mesh, not a black body.
  if (key && colorToRgba(key, 1)[3] === 0) return null;
  let url = model.painted.get(key);
  if (url) {
    // Most recently used last, so eviction never frees a URL still being drawn.
    model.painted.delete(key);
    model.painted.set(key, url);
  } else {
    const bytes = key ? paintAircraftModel(model.bytes, key) : model.bytes;
    const file = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "model/gltf-binary" });
    url = URL.createObjectURL(file);
    model.painted.set(key, url);
    const [oldest] = model.painted;
    if (model.painted.size > MAX_PAINTED) {
      URL.revokeObjectURL(oldest[1]);
      model.painted.delete(oldest[0]);
    }
  }
  return url;
}

/** The shape of a loaded model in model units, or null when it is not loaded. */
export function aircraftModelShape(kind: AircraftKind): AircraftModelShape | null {
  return models.get(kind)?.shape ?? null;
}

/** Drop every loaded model and forget fetches in flight. For tests. */
export function forgetAircraftModels(): void {
  for (const model of models.values()) {
    for (const url of model.painted.values()) URL.revokeObjectURL(url);
  }
  generation += 1;
  models.clear();
  loading.clear();
  waiting.clear();
  failedAt.clear();
}
