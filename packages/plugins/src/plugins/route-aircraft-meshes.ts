/**
 * Built-in low-poly aircraft for the Route Animation "3D aircraft" marker, drawn
 * until the detailed models of route-aircraft-models.ts have loaded.
 *
 * The meshes are generated in code, so they need no download. Axes
 * follow the glTF convention the model marker uses: +Y is up, the nose points
 * along +Z and the wings or arms lie along X. Every mesh is unit-sized (its
 * largest extent is 1) and centred on the bounding box, so callers scale it to
 * a real size in metres. Normals are flat: one per face, with vertices
 * duplicated between faces.
 */

export type AircraftKind = "drone" | "plane" | "helicopter";

export interface AircraftMesh {
  positions: Float32Array;
  normals: Float32Array;
  /** Per-vertex grey shade as RGB, same length as `positions`. 1 shows the marker colour. */
  colors: Float32Array;
  indices: Uint32Array;
}

/** Shades multiplied into the marker colour: body, camera and canopy, and rotors, skids and motors. */
const SHADE_BODY = 1;
const SHADE_MID = 0.45;
const SHADE_DARK = 0.25;

type Vec3 = [number, number, number];

/** Accumulates triangles for a mesh. */
class MeshBuilder {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];
  private readonly indices: number[] = [];
  private currentShade = SHADE_BODY;

  /** Sets the shade of every part added after this call. */
  shade(value: number): this {
    this.currentShade = value;
    return this;
  }

  /** Adds a flat-shaded quad. Corners go counter-clockwise seen from outside. */
  private quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, n: Vec3): void {
    const base = this.positions.length / 3;
    for (const p of [a, b, c, d]) {
      this.positions.push(...p);
      this.normals.push(...n);
      this.colors.push(this.currentShade, this.currentShade, this.currentShade);
    }
    this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  private triangle(a: Vec3, b: Vec3, c: Vec3, n: Vec3): void {
    const base = this.positions.length / 3;
    for (const p of [a, b, c]) {
      this.positions.push(...p);
      this.normals.push(...n);
      this.colors.push(this.currentShade, this.currentShade, this.currentShade);
    }
    this.indices.push(base, base + 1, base + 2);
  }

  /**
   * Box of the given size centred on (cx, cy, cz), optionally turned about the
   * vertical axis by `yaw` radians (counter-clockwise seen from above).
   */
  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, yaw = 0): this {
    const half: Vec3 = [sx / 2, sy / 2, sz / 2];
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    // Turn an offset from the centre (or a normal) about Y.
    const turn = (v: Vec3): Vec3 => [v[0] * cos + v[2] * sin, v[1], -v[0] * sin + v[2] * cos];
    for (let axis = 0; axis < 3; axis++) {
      for (const sign of [1, -1]) {
        // u x v = the face normal for the positive sign, so the face winds outward.
        let u = (axis + 1) % 3;
        let v = (axis + 2) % 3;
        if (sign < 0) [u, v] = [v, u];
        const corner = (su: number, sv: number): Vec3 => {
          const p: Vec3 = [0, 0, 0];
          p[axis] += sign * half[axis];
          p[u] += su * half[u];
          p[v] += sv * half[v];
          const t = turn(p);
          return [cx + t[0], cy + t[1], cz + t[2]];
        };
        const n: Vec3 = [0, 0, 0];
        n[axis] = sign;
        this.quad(corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1), turn(n));
      }
    }
    return this;
  }

  /** Flat cylinder standing on the Y axis, used for rotor discs. */
  discY(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    thickness: number,
    segments = 16,
  ): this {
    const top = cy + thickness / 2;
    const bottom = cy - thickness / 2;
    const at = (a: number, y: number): Vec3 => [
      cx + radius * Math.sin(a),
      y,
      cz + radius * Math.cos(a),
    ];
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const mid = (a0 + a1) / 2;
      this.triangle([cx, top, cz], at(a0, top), at(a1, top), [0, 1, 0]);
      this.triangle([cx, bottom, cz], at(a1, bottom), at(a0, bottom), [0, -1, 0]);
      this.quad(at(a0, bottom), at(a1, bottom), at(a1, top), at(a0, top), [
        Math.sin(mid),
        0,
        Math.cos(mid),
      ]);
    }
    return this;
  }

  /** Cone or cylinder along Z from z0 (radius r0) to z1 (radius r1), capped. */
  frustumZ(z0: number, z1: number, r0: number, r1: number, segments = 12): this {
    const length = z1 - z0;
    const slope = (r0 - r1) / length;
    const ring = (a: number, r: number, z: number): Vec3 => [r * Math.cos(a), r * Math.sin(a), z];
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const mid = (a0 + a1) / 2;
      const len = Math.hypot(1, slope);
      this.quad(ring(a0, r0, z0), ring(a1, r0, z0), ring(a1, r1, z1), ring(a0, r1, z1), [
        Math.cos(mid) / len,
        Math.sin(mid) / len,
        slope / len,
      ]);
      this.triangle([0, 0, z1], ring(a0, r1, z1), ring(a1, r1, z1), [0, 0, 1]);
      this.triangle([0, 0, z0], ring(a1, r0, z0), ring(a0, r0, z0), [0, 0, -1]);
    }
    return this;
  }

  /** Centres the bounding box on the origin and scales its largest extent to 1. */
  build(): AircraftMesh {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this.positions.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], this.positions[i + a]);
        max[a] = Math.max(max[a], this.positions[i + a]);
      }
    }
    const size = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
    const positions = new Float32Array(this.positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        positions[i + a] = (this.positions[i + a] - (min[a] + max[a]) / 2) / size;
      }
    }
    return {
      positions,
      normals: new Float32Array(this.normals),
      colors: new Float32Array(this.colors),
      indices: new Uint32Array(this.indices),
    };
  }
}

function buildDrone(): MeshBuilder {
  const b = new MeshBuilder();
  b.box(0, 0, 0, 0.26, 0.09, 0.26); // body
  b.shade(SHADE_MID).box(0, 0, 0.46, 0.07, 0.05, 0.24); // camera nose reaches past the rotors to mark the front
  b.shade(SHADE_BODY);
  b.box(0, 0, 0, 0.9, 0.035, 0.05); // arm along X
  b.box(0, 0, 0, 0.05, 0.035, 0.9); // arm along Z
  b.shade(SHADE_DARK);
  const reach = 0.4;
  for (const [x, z] of [
    [reach, 0],
    [-reach, 0],
    [0, reach],
    [0, -reach],
  ]) {
    b.box(x, 0.03, z, 0.04, 0.05, 0.04); // motor
    b.discY(x, 0.07, z, 0.1, 0.01); // rotor
  }
  return b;
}

function buildPlane(): MeshBuilder {
  const b = new MeshBuilder();
  b.frustumZ(-0.5, 0.5, 0.07, 0.02); // fuselage, tapering to the nose on +Z
  b.box(0, -0.01, 0.05, 0.9, 0.015, 0.2); // wings
  b.box(0, 0.01, -0.44, 0.34, 0.012, 0.1); // tailplane
  b.box(0, 0.09, -0.44, 0.014, 0.14, 0.12); // fin
  b.shade(SHADE_MID).box(0, 0.04, 0.2, 0.045, 0.045, 0.16); // canopy, its base set into the fuselage and its top above it
  return b;
}

function buildHelicopter(): MeshBuilder {
  const b = new MeshBuilder();
  b.box(0, 0, 0.1, 0.22, 0.22, 0.4); // cabin
  b.box(0, 0.03, -0.3, 0.06, 0.07, 0.5); // tail boom
  b.box(0, 0.06, -0.52, 0.012, 0.16, 0.08); // tail fin
  b.box(0, -0.01, 0.34, 0.16, 0.16, 0.14); // cabin nose, the furthest point forward
  b.shade(SHADE_DARK);
  b.box(0.03, 0.1, -0.52, 0.01, 0.18, 0.03); // tail rotor
  b.box(0, 0.14, 0, 0.04, 0.08, 0.04); // rotor mast
  // Main rotor: two thin crossed blades, so the cabin and boom still show from above.
  b.box(0, 0.19, 0, 0.9, 0.01, 0.05, Math.PI / 4);
  b.box(0, 0.19, 0, 0.9, 0.01, 0.05, -Math.PI / 4);
  b.box(0.13, -0.14, 0.1, 0.02, 0.02, 0.44); // skids
  b.box(-0.13, -0.14, 0.1, 0.02, 0.02, 0.44);
  return b;
}

/** Builds a unit-sized, origin-centred mesh with the nose on +Z and the top on +Y. */
export function buildAircraftMesh(kind: AircraftKind): AircraftMesh {
  switch (kind) {
    case "plane":
      return buildPlane().build();
    case "helicopter":
      return buildHelicopter().build();
    default:
      return buildDrone().build();
  }
}

const srgbToLinear = (channel: number): number =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

/** Parses #rgb or #rrggbb into linear RGB. Anything else gives mid grey. */
function hexToLinearRgb(hex: string): Vec3 {
  let digits = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())?.[1] ?? "808080";
  if (digits.length === 3) digits = [...digits].map((c) => c + c).join("");
  // glTF baseColorFactor is linear, so convert from the sRGB hex.
  return [0, 2, 4].map((i) => srgbToLinear(parseInt(digits.slice(i, i + 2), 16) / 255)) as Vec3;
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

/**
 * Wraps a mesh as a self-contained glTF 2.0 for Cesium. Returns a
 * `data:model/gltf+json;base64,...` URI whose single buffer is embedded as a
 * `data:application/octet-stream;base64,...` URI. No network or files needed.
 */
export function aircraftMeshToGltf(mesh: AircraftMesh, colorHex: string): string {
  const { positions, normals, colors, indices } = mesh;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], positions[i + a]);
      max[a] = Math.max(max[a], positions[i + a]);
    }
  }

  // Buffer layout: positions, normals, indices, colours. Every part is a multiple of 4 bytes.
  const colorOffset = positions.byteLength + normals.byteLength + indices.byteLength;
  const data = new Uint8Array(colorOffset + colors.byteLength);
  data.set(new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength), 0);
  data.set(
    new Uint8Array(normals.buffer, normals.byteOffset, normals.byteLength),
    positions.byteLength,
  );
  data.set(
    new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength),
    positions.byteLength + normals.byteLength,
  );
  data.set(new Uint8Array(colors.buffer, colors.byteOffset, colors.byteLength), colorOffset);

  const gltf = {
    asset: { version: "2.0", generator: "GeoLibre route aircraft" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 3 }, indices: 2, material: 0 },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [...hexToLinearRgb(colorHex), 1],
          metallicFactor: 0,
          roughnessFactor: 0.7,
        },
        doubleSided: true,
      },
    ],
    buffers: [
      {
        byteLength: data.length,
        uri: `data:application/octet-stream;base64,${toBase64(data)}`,
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength, target: 34962 },
      {
        buffer: 0,
        byteOffset: positions.byteLength,
        byteLength: normals.byteLength,
        target: 34962,
      },
      {
        buffer: 0,
        byteOffset: positions.byteLength + normals.byteLength,
        byteLength: indices.byteLength,
        target: 34963,
      },
      { buffer: 0, byteOffset: colorOffset, byteLength: colors.byteLength, target: 34962 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3", min, max },
      { bufferView: 1, componentType: 5126, count: normals.length / 3, type: "VEC3" },
      { bufferView: 2, componentType: 5125, count: indices.length, type: "SCALAR" },
      { bufferView: 3, componentType: 5126, count: colors.length / 3, type: "VEC3" },
    ],
  };
  return `data:model/gltf+json;base64,${btoa(JSON.stringify(gltf))}`;
}

const meshCache = new Map<AircraftKind, AircraftMesh>();

/** The mesh for a kind, built once and reused so no frame rebuilds it. */
export function getAircraftMesh(kind: AircraftKind): AircraftMesh {
  let mesh = meshCache.get(kind);
  if (!mesh) {
    mesh = buildAircraftMesh(kind);
    meshCache.set(kind, mesh);
  }
  return mesh;
}

/** A mesh in the attribute shape deck.gl's SimpleMeshLayer takes. */
export interface AircraftDeckMesh {
  attributes: {
    positions: { size: 3; value: Float32Array };
    normals: { size: 3; value: Float32Array };
    colors: { size: 3; value: Float32Array };
  };
  indices: { size: 1; value: Uint32Array };
}

const heightCache = new Map<AircraftKind, number>();

/** Height of the unit mesh (its extent along Y), as a fraction of its largest extent. */
export function getAircraftHeightUnits(kind: AircraftKind): number {
  let height = heightCache.get(kind);
  if (height === undefined) {
    const { positions } = getAircraftMesh(kind);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 1; i < positions.length; i += 3) {
      min = Math.min(min, positions[i]);
      max = Math.max(max, positions[i]);
    }
    height = max - min;
    heightCache.set(kind, height);
  }
  return height;
}

const deckMeshCache = new Map<AircraftKind, AircraftDeckMesh>();

/**
 * The cached mesh for a kind as a deck.gl SimpleMeshLayer `mesh`. The same
 * object comes back every call, so deck.gl does not rebuild its GPU buffers.
 */
export function getAircraftDeckMesh(kind: AircraftKind): AircraftDeckMesh {
  let deckMesh = deckMeshCache.get(kind);
  if (!deckMesh) {
    const mesh = getAircraftMesh(kind);
    deckMesh = {
      attributes: {
        positions: { size: 3, value: mesh.positions },
        normals: { size: 3, value: mesh.normals },
        // SimpleMeshLayer's vertex shader multiplies `colors` by the instance colour.
        colors: { size: 3, value: mesh.colors },
      },
      indices: { size: 1, value: mesh.indices },
    };
    deckMeshCache.set(kind, deckMesh);
  }
  return deckMesh;
}

const gltfCache = new Map<string, string>();

/**
 * The glTF data URI for a kind, built once per kind and colour. The route
 * marker asks for the default white and tints it at draw time, so there is one
 * model per kind and a colour change reloads nothing.
 */
export function getAircraftGltfUri(kind: AircraftKind, colorHex = "#ffffff"): string {
  const key = `${kind}|${colorHex.trim().toLowerCase()}`;
  let uri = gltfCache.get(key);
  if (!uri) {
    uri = aircraftMeshToGltf(getAircraftMesh(kind), colorHex);
    gltfCache.set(key, uri);
  }
  return uri;
}
