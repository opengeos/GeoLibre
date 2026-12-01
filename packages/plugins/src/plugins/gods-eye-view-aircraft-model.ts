/**
 * Procedural glTF 2.0 binary (GLB) aircraft model and Earth-fixed orientation
 * helper for God's Eye View flight feeds.
 *
 * Cesium's Model loader converts glTF 2.0 (+Y up, +Z forward) to its local
 * ENU-aligned model frame (+Z up, +X forward). In glTF coordinates here:
 * - +Z points forward toward the aircraft nose
 * - +Y points upward along the vertical tailfin
 * - +X points left (port wing), -X points right (starboard wing)
 */

type Vec3 = readonly [number, number, number];

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
const GLB_CHUNK_BIN = 0x004e4942; // "BIN\0"
const ARRAY_BUFFER_TARGET = 34962;
const COMPONENT_TYPE_FLOAT = 5126;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

class MeshBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];

  addTriangle(a: Vec3, b: Vec3, c: Vec3): void {
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-8) return;
    nx /= len;
    ny /= len;
    nz /= len;
    this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    this.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  }

  /**
   * Stitch two rings of equal vertex count with outward-facing CCW triangles.
   *
   * Ring vertices must be ordered so `(ringA[i + 1] - ringA[i]) x (ringB[i] - ringA[i])`
   * points outward.
   */
  addRingBridge(ringA: readonly Vec3[], ringB: readonly Vec3[]): void {
    const count = ringA.length;
    for (let i = 0; i < count; i += 1) {
      const next = (i + 1) % count;
      const a0 = ringA[i];
      const a1 = ringA[next];
      const b0 = ringB[i];
      const b1 = ringB[next];
      this.addTriangle(a0, a1, b1);
      this.addTriangle(a0, b1, b0);
    }
  }

  addPointCap(tip: Vec3, ring: readonly Vec3[], flip: boolean): void {
    const count = ring.length;
    for (let i = 0; i < count; i += 1) {
      const next = (i + 1) % count;
      if (flip) this.addTriangle(tip, ring[next], ring[i]);
      else this.addTriangle(tip, ring[i], ring[next]);
    }
  }

  addQuadCap(ring: readonly Vec3[], flip: boolean): void {
    if (flip) {
      this.addTriangle(ring[0], ring[3], ring[2]);
      this.addTriangle(ring[0], ring[2], ring[1]);
    } else {
      this.addTriangle(ring[0], ring[1], ring[2]);
      this.addTriangle(ring[0], ring[2], ring[3]);
    }
  }
}

function fuselageRing(z: number, rx: number, yTop: number, yMid: number, yBot: number): Vec3[] {
  const yUpper = yMid + 0.48 * (yTop - yMid);
  const yLower = yMid - 0.48 * (yMid - yBot);
  return [
    [0, yTop, z],
    [rx, yUpper, z],
    [rx, yLower, z],
    [0, yBot, z],
    [-rx, yLower, z],
    [-rx, yUpper, z],
  ];
}

function horizontalAirfoilSection(
  x: number,
  yCenter: number,
  zLead: number,
  zTrail: number,
  halfThickness: number,
): Vec3[] {
  const zRidge = zTrail + (zLead - zTrail) * 0.65;
  // Ordered leading -> bottom -> trailing -> top so bridging toward +X faces outward.
  return [
    [x, yCenter, zLead],
    [x, yCenter - halfThickness, zRidge],
    [x, yCenter, zTrail],
    [x, yCenter + halfThickness, zRidge],
  ];
}

function addWingPair(
  mesh: MeshBuilder,
  spec: {
    rootX: number;
    tipX: number;
    rootY: number;
    tipY: number;
    rootLeadZ: number;
    rootTrailZ: number;
    tipLeadZ: number;
    tipTrailZ: number;
    rootHalfThick: number;
    tipHalfThick: number;
  },
): void {
  // Port (+X) wing: root at +rootX to tip at +tipX.
  const portRoot = horizontalAirfoilSection(
    spec.rootX,
    spec.rootY,
    spec.rootLeadZ,
    spec.rootTrailZ,
    spec.rootHalfThick,
  );
  const portTip = horizontalAirfoilSection(
    spec.tipX,
    spec.tipY,
    spec.tipLeadZ,
    spec.tipTrailZ,
    spec.tipHalfThick,
  );
  mesh.addRingBridge(portRoot, portTip);
  mesh.addQuadCap(portRoot, true);
  mesh.addQuadCap(portTip, false);

  // Starboard (-X) wing: mirror across X; span goes -tipX -> -rootX to preserve outward winding.
  const stbdTip = horizontalAirfoilSection(
    -spec.tipX,
    spec.tipY,
    spec.tipLeadZ,
    spec.tipTrailZ,
    spec.tipHalfThick,
  );
  const stbdRoot = horizontalAirfoilSection(
    -spec.rootX,
    spec.rootY,
    spec.rootLeadZ,
    spec.rootTrailZ,
    spec.rootHalfThick,
  );
  mesh.addRingBridge(stbdTip, stbdRoot);
  mesh.addQuadCap(stbdTip, true);
  mesh.addQuadCap(stbdRoot, false);
}

function addVerticalTailfin(mesh: MeshBuilder): void {
  const section = (y: number, zLead: number, zTrail: number, halfWidth: number): Vec3[] => {
    const zRidge = zTrail + (zLead - zTrail) * 0.65;
    // Ordered leading -> port (+X) -> trailing -> starboard (-X) so bridging +Y faces outward.
    return [
      [0, y, zLead],
      [halfWidth, y, zRidge],
      [0, y, zTrail],
      [-halfWidth, y, zRidge],
    ];
  };
  const root = section(1.0, -11.5, -18.5, 0.42);
  const tip = section(9.5, -16.5, -19.5, 0.14);
  mesh.addRingBridge(root, tip);
  mesh.addQuadCap(root, true);
  mesh.addQuadCap(tip, false);
}

function buildAircraftMesh(): { positions: Float32Array; normals: Float32Array } {
  const mesh = new MeshBuilder();

  // Fuselage: nose at +Z (+20 m), tail at -Z (-19.5 m), realistic narrow-body jet scale.
  const noseTip: Vec3 = [0, -0.35, 20.0];
  const rings: Vec3[][] = [
    fuselageRing(16.5, 1.15, 0.85, -0.25, -1.25),
    fuselageRing(11.5, 1.95, 1.85, 0.0, -1.75),
    fuselageRing(-7.0, 1.95, 1.85, 0.0, -1.75),
    fuselageRing(-14.5, 1.05, 1.65, 0.55, -0.45),
  ];
  const tailTip: Vec3 = [0, 1.05, -19.5];

  mesh.addPointCap(noseTip, rings[0], true);
  for (let i = 0; i < rings.length - 1; i += 1) {
    mesh.addRingBridge(rings[i], rings[i + 1]);
  }
  mesh.addPointCap(tailTip, rings[rings.length - 1], false);

  // Swept main wings (37 m wingspan).
  addWingPair(mesh, {
    rootX: 1.5,
    tipX: 18.5,
    rootY: -0.3,
    tipY: 0.7,
    rootLeadZ: 4.5,
    rootTrailZ: -3.5,
    tipLeadZ: -5.5,
    tipTrailZ: -8.5,
    rootHalfThick: 0.55,
    tipHalfThick: 0.16,
  });

  // Swept horizontal tailplane (13.6 m span).
  addWingPair(mesh, {
    rootX: 0.7,
    tipX: 6.8,
    rootY: 0.85,
    tipY: 1.2,
    rootLeadZ: -13.5,
    rootTrailZ: -17.5,
    tipLeadZ: -16.8,
    tipTrailZ: -18.8,
    rootHalfThick: 0.25,
    tipHalfThick: 0.1,
  });

  // Dorsal vertical tailfin (+Y).
  addVerticalTailfin(mesh);

  return {
    positions: new Float32Array(mesh.positions),
    normals: new Float32Array(mesh.normals),
  };
}

function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      BASE64_ALPHABET[(triplet >> 18) & 0x3f],
      BASE64_ALPHABET[(triplet >> 12) & 0x3f],
      i + 1 < bytes.length ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : "=",
      i + 2 < bytes.length ? BASE64_ALPHABET[triplet & 0x3f] : "=",
    );
  }
  return parts.join("");
}

function pad4(length: number): number {
  return (length + 3) & ~3;
}

/**
 * Build a self-contained glTF 2.0 binary (GLB) swept-wing aircraft model.
 *
 * Uses glTF 2.0 standard axes (+Y up, +Z forward, +X port wing) so Cesium's
 * axis correction places the nose along +X (direction of travel) and the tail
 * fin along +Z (local up).
 */
export function buildAircraftGlb(): Uint8Array {
  const { positions, normals } = buildAircraftMesh();
  const vertexCount = positions.length / 3;

  const minPos: [number, number, number] = [Infinity, Infinity, Infinity];
  const maxPos: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = positions[i + axis];
      if (value < minPos[axis]) minPos[axis] = value;
      if (value > maxPos[axis]) maxPos[axis] = value;
    }
  }

  const posByteLength = positions.byteLength;
  const normByteLength = normals.byteLength;
  const binRawLength = posByteLength + normByteLength;
  const binChunkLength = pad4(binRawLength);

  const gltf = {
    asset: { version: "2.0", generator: "GeoLibre God's Eye View" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "Aircraft", mesh: 0 }],
    meshes: [
      {
        name: "AircraftMesh",
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1 },
            material: 0,
            mode: 4,
          },
        ],
      },
    ],
    materials: [
      {
        name: "AircraftBody",
        pbrMetallicRoughness: {
          baseColorFactor: [0.92, 0.94, 0.97, 1.0],
          metallicFactor: 0.15,
          roughnessFactor: 0.45,
        },
        doubleSided: false,
      },
    ],
    buffers: [{ byteLength: binRawLength }],
    bufferViews: [
      {
        buffer: 0,
        byteOffset: 0,
        byteLength: posByteLength,
        target: ARRAY_BUFFER_TARGET,
      },
      {
        buffer: 0,
        byteOffset: posByteLength,
        byteLength: normByteLength,
        target: ARRAY_BUFFER_TARGET,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        byteOffset: 0,
        componentType: COMPONENT_TYPE_FLOAT,
        count: vertexCount,
        type: "VEC3",
        min: minPos,
        max: maxPos,
      },
      {
        bufferView: 1,
        byteOffset: 0,
        componentType: COMPONENT_TYPE_FLOAT,
        count: vertexCount,
        type: "VEC3",
      },
    ],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonChunkLength = pad4(jsonBytes.byteLength);
  const totalLength = 12 + 8 + jsonChunkLength + 8 + binChunkLength;

  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);

  // 12-byte GLB header.
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);

  // JSON chunk (padded with ASCII spaces 0x20 per glTF 2.0 spec).
  const jsonChunkStart = 12;
  view.setUint32(jsonChunkStart, jsonChunkLength, true);
  view.setUint32(jsonChunkStart + 4, GLB_CHUNK_JSON, true);
  glb.set(jsonBytes, jsonChunkStart + 8);
  glb.fill(0x20, jsonChunkStart + 8 + jsonBytes.byteLength, jsonChunkStart + 8 + jsonChunkLength);

  // BIN chunk (little-endian float32 arrays, zero-padded to 4-byte boundary).
  const binChunkStart = jsonChunkStart + 8 + jsonChunkLength;
  view.setUint32(binChunkStart, binChunkLength, true);
  view.setUint32(binChunkStart + 4, GLB_CHUNK_BIN, true);
  const binDataOffset = binChunkStart + 8;
  for (let i = 0; i < positions.length; i += 1) {
    view.setFloat32(binDataOffset + i * 4, positions[i], true);
  }
  const normOffset = binDataOffset + posByteLength;
  for (let i = 0; i < normals.length; i += 1) {
    view.setFloat32(normOffset + i * 4, normals[i], true);
  }

  return glb;
}

let cachedAircraftModelDataUri: string | null = null;
let cachedAircraftModelUri: string | null = null;

/** Return the cached glTF 2.0 binary data URI for the procedural aircraft mesh. */
export function getAircraftModelDataUri(): string {
  if (!cachedAircraftModelDataUri) {
    cachedAircraftModelDataUri = `data:model/gltf-binary;base64,${encodeBase64(buildAircraftGlb())}`;
  }
  return cachedAircraftModelDataUri;
}

/**
 * Return a compact cached URI for the procedural aircraft GLB.
 *
 * Uses a single session-scoped `blob:` object URL when available so CZML
 * snapshots with up to 250 aircraft share one ~60-byte URI (and Cesium
 * `ResourceCache` entry) instead of duplicating ~11.5 KB of base64 per entity.
 * Falls back to {@link getAircraftModelDataUri} where `URL.createObjectURL` is
 * unavailable.
 */
export function getAircraftModelUri(): string {
  if (!cachedAircraftModelUri) {
    if (typeof Blob !== "undefined" && typeof URL !== "undefined" && "createObjectURL" in URL) {
      const glb = buildAircraftGlb();
      const buffer = new ArrayBuffer(glb.byteLength);
      new Uint8Array(buffer).set(glb);
      cachedAircraftModelUri = URL.createObjectURL(
        new Blob([buffer], { type: "model/gltf-binary" }),
      );
    } else {
      cachedAircraftModelUri = getAircraftModelDataUri();
    }
  }
  return cachedAircraftModelUri;
}

/**
 * Earth-fixed unit quaternion `[x, y, z, w]` orienting a Cesium glTF aircraft at
 * `(longitude, latitude)` along `courseDeg` (degrees clockwise from true north),
 * level with the local East-North-Up horizon.
 *
 * Matches Cesium's `Transforms.headingPitchRollQuaternion` with zero pitch and
 * roll so stationary or very slow aircraft stay aligned with their reported
 * track without emitting a degenerate zero-velocity orientation.
 */
export function aircraftOrientationQuaternion(
  longitude: number,
  latitude: number,
  courseDeg: number,
): [number, number, number, number] {
  const rad = Math.PI / 180;
  const sl = Math.sin(longitude * rad);
  const cl = Math.cos(longitude * rad);
  const sp = Math.sin(latitude * rad);
  const cp = Math.cos(latitude * rad);
  const east: Vec3 = [-sl, cl, 0];
  const north: Vec3 = [-sp * cl, -sp * sl, cp];
  const up: Vec3 = [cp * cl, cp * sl, sp];

  // Cesium rotates local +X (aircraft nose after glTF axis correction) clockwise
  // from east, so a compass course from north is heading = course - 90 deg.
  const heading = (courseDeg - 90) * rad;
  const ch = Math.cos(heading);
  const sh = Math.sin(heading);
  const xAxis: Vec3 = [
    ch * east[0] - sh * north[0],
    ch * east[1] - sh * north[1],
    ch * east[2] - sh * north[2],
  ];
  const yAxis: Vec3 = [
    sh * east[0] + ch * north[0],
    sh * east[1] + ch * north[1],
    sh * east[2] + ch * north[2],
  ];

  // Convert rotation matrix with columns [xAxis, yAxis, up] to unit quaternion.
  const m00 = xAxis[0];
  const m01 = yAxis[0];
  const m02 = up[0];
  const m10 = xAxis[1];
  const m11 = yAxis[1];
  const m12 = up[1];
  const m20 = xAxis[2];
  const m21 = yAxis[2];
  const m22 = up[2];
  const trace = m00 + m11 + m22;
  let x: number;
  let y: number;
  let z: number;
  let w: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = s / 4;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s;
    x = s / 4;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = s / 4;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = s / 4;
  }
  return [x, y, z, w];
}
