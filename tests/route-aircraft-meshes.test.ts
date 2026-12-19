import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aircraftMeshToGltf,
  buildAircraftMesh,
  getAircraftDeckMesh,
  getAircraftGltfUri,
  getAircraftMesh,
  type AircraftKind,
} from "../packages/plugins/src/plugins/route-aircraft-meshes";

const KINDS: AircraftKind[] = ["drone", "plane", "helicopter"];

const bounds = (positions: Float32Array) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], positions[i + a]);
      max[a] = Math.max(max[a], positions[i + a]);
    }
  }
  return { min, max };
};

const decodeGltf = (uri: string) => {
  const prefix = "data:model/gltf+json;base64,";
  assert.ok(uri.startsWith(prefix), "gltf data URI prefix");
  return JSON.parse(Buffer.from(uri.slice(prefix.length), "base64").toString("utf8"));
};

describe("buildAircraftMesh", () => {
  for (const kind of KINDS) {
    describe(kind, () => {
      const mesh = buildAircraftMesh(kind);

      it("has valid, in-range triangles and matching normals", () => {
        assert.ok(mesh.positions.length > 0);
        assert.equal(mesh.positions.length % 3, 0);
        assert.equal(mesh.positions.length, mesh.normals.length);
        assert.equal(mesh.indices.length % 3, 0);
        const count = mesh.positions.length / 3;
        for (const index of mesh.indices) assert.ok(index < count, `index ${index} in range`);
      });

      it("has unit-length normals", () => {
        for (let i = 0; i < mesh.normals.length; i += 3) {
          const len = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
          assert.ok(Math.abs(len - 1) < 1e-5, `normal length ${len}`);
        }
      });

      it("is centred on the origin with a largest extent of 1", () => {
        const { min, max } = bounds(mesh.positions);
        const extents = [0, 1, 2].map((a) => max[a] - min[a]);
        assert.ok(Math.abs(Math.max(...extents) - 1) < 1e-5, `extents ${extents}`);
        for (let a = 0; a < 3; a++) {
          assert.ok(Math.abs((max[a] + min[a]) / 2) < 1e-5, `axis ${a} centred`);
        }
      });
    });
  }

  for (const kind of KINDS) {
    it(`${kind}: the vertex furthest along +Z is the nose, on the centre line`, () => {
      const { positions } = buildAircraftMesh(kind);
      const { max } = bounds(positions);
      let found = 0;
      for (let i = 0; i < positions.length; i += 3) {
        if (positions[i + 2] === max[2]) {
          found++;
          assert.ok(Math.abs(positions[i]) < 0.1, `${kind} nose |x| ${positions[i]} off centre`);
          // A rotor tip at the top of the mesh is not a nose.
          assert.ok(
            max[1] - positions[i + 1] > 0.03,
            `${kind} furthest point is a rotor, not a nose`,
          );
        }
      }
      assert.ok(found > 0);
    });
  }

  it("puts the plane nose on +Z: pointed and on the centre line, with the tail end wider", () => {
    const { positions } = buildAircraftMesh("plane");
    const { min, max } = bounds(positions);
    const halfWidthAt = (z: number) => {
      let w = 0;
      for (let i = 0; i < positions.length; i += 3) {
        if (positions[i + 2] === z) w = Math.max(w, Math.abs(positions[i]));
      }
      return w;
    };
    assert.ok(halfWidthAt(max[2]) < 0.05, "nose is narrow");
    assert.ok(halfWidthAt(min[2]) > halfWidthAt(max[2]), "tail end is wider than the nose");
  });

  it("puts the helicopter skids and cabin forward on +Z of the tail boom", () => {
    const { positions } = buildAircraftMesh("helicopter");
    const { min } = bounds(positions);
    let sum = 0;
    let n = 0;
    for (let i = 0; i < positions.length; i += 3) {
      if (positions[i + 1] === min[1]) {
        sum += positions[i + 2];
        n++;
      }
    }
    assert.ok(n > 0 && sum / n > 0.05, "skids sit towards +Z");
    assert.ok(min[2] < -0.3, "tail reaches well behind the origin");
  });

  it("shows the cabin and tail boom from above: the main rotor is blades, not a disc (V1)", () => {
    const { positions, indices } = buildAircraftMesh("helicopter");
    const { min, max } = bounds(positions);
    // Top-down height map: the highest triangle over each point of an XZ grid.
    const topAt = (x: number, z: number): number | null => {
      let top: number | null = null;
      for (let t = 0; t < indices.length; t += 3) {
        const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]].map((i) => i * 3);
        const [ax, az, bx, bz, cx, cz] = [
          positions[a],
          positions[a + 2],
          positions[b],
          positions[b + 2],
          positions[c],
          positions[c + 2],
        ];
        const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
        if (Math.abs(d) < 1e-12) continue;
        const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
        const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
        const l3 = 1 - l1 - l2;
        if (l1 < 0 || l2 < 0 || l3 < 0) continue;
        const y = l1 * positions[a + 1] + l2 * positions[b + 1] + l3 * positions[c + 1];
        if (top === null || y > top) top = y;
      }
      return top;
    };
    let covered = 0;
    let rotorLevel = 0;
    const steps = 80;
    for (let i = 0; i <= steps; i++) {
      for (let j = 0; j <= steps; j++) {
        const y = topAt(
          min[0] + ((max[0] - min[0]) * i) / steps,
          min[2] + ((max[2] - min[2]) * j) / steps,
        );
        if (y === null) continue;
        covered++;
        if (y > max[1] - 0.03) rotorLevel++;
      }
    }
    assert.ok(covered > 0);
    // A solid disc leaves about 3% of the view for the body; crossed blades leave over half.
    assert.ok(
      rotorLevel / covered < 0.5,
      `the rotor fills ${((100 * rotorLevel) / covered).toFixed(0)}% of the view from above`,
    );
  });

  it("keeps the plane wings along X and the top on +Y", () => {
    const { min, max } = bounds(buildAircraftMesh("plane").positions);
    assert.ok(max[0] - min[0] > 0.5, "wing span along X");
    assert.ok(max[1] > 0 && min[1] < 0);
    assert.ok(max[1] - min[1] < max[0] - min[0], "thinner than it is wide");
  });
});

describe("aircraftMeshToGltf", () => {
  const mesh = buildAircraftMesh("plane");
  const gltf = decodeGltf(aircraftMeshToGltf(mesh, "#ff8000"));

  it("describes one mesh with one primitive and a coloured material", () => {
    assert.equal(gltf.asset.version, "2.0");
    assert.equal(gltf.meshes.length, 1);
    assert.equal(gltf.meshes[0].primitives.length, 1);
    const [r, g, b, a] = gltf.materials[0].pbrMetallicRoughness.baseColorFactor;
    assert.ok(Math.abs(r - 1) < 1e-6, "red 255 maps to 1");
    assert.ok(g > 0.2 && g < 0.25, `green 128 maps to ~0.216 linear, got ${g}`);
    assert.equal(b, 0);
    assert.equal(a, 1);
  });

  it("embeds a buffer whose byteLength matches its data", () => {
    const prefix = "data:application/octet-stream;base64,";
    const uri: string = gltf.buffers[0].uri;
    assert.ok(uri.startsWith(prefix));
    const bytes = Buffer.from(uri.slice(prefix.length), "base64");
    assert.equal(gltf.buffers[0].byteLength, bytes.length);
    const expected = mesh.positions.byteLength + mesh.normals.byteLength + mesh.indices.byteLength;
    assert.equal(bytes.length, expected);
  });

  it("gives POSITION accessor min and max that match the mesh", () => {
    const { min, max } = bounds(mesh.positions);
    const primitive = gltf.meshes[0].primitives[0];
    const accessor = gltf.accessors[primitive.attributes.POSITION];
    assert.equal(accessor.count, mesh.positions.length / 3);
    assert.equal(accessor.type, "VEC3");
    assert.deepEqual(accessor.min, min);
    assert.deepEqual(accessor.max, max);
    const indexAccessor = gltf.accessors[primitive.indices];
    assert.equal(indexAccessor.componentType, 5125);
    assert.equal(indexAccessor.count, mesh.indices.length);
  });

  it("falls back to a neutral grey for a bad colour", () => {
    const g = decodeGltf(aircraftMeshToGltf(mesh, "nonsense"));
    const [r, gg, b] = g.materials[0].pbrMetallicRoughness.baseColorFactor;
    assert.ok(r === gg && gg === b);
  });
});

describe("aircraft caches", () => {
  it("builds each mesh and deck mesh once per kind", () => {
    for (const kind of KINDS) {
      assert.equal(getAircraftMesh(kind), getAircraftMesh(kind));
      assert.equal(getAircraftDeckMesh(kind), getAircraftDeckMesh(kind));
      assert.deepEqual(
        Array.from(getAircraftMesh(kind).indices),
        Array.from(buildAircraftMesh(kind).indices),
      );
    }
    assert.notEqual(getAircraftMesh("plane"), getAircraftMesh("drone"));
  });

  it("shapes the deck mesh as positions, normals and indices", () => {
    const deck = getAircraftDeckMesh("plane");
    const mesh = getAircraftMesh("plane");
    assert.equal(deck.attributes.positions.size, 3);
    assert.equal(deck.attributes.positions.value, mesh.positions);
    assert.equal(deck.attributes.normals.value, mesh.normals);
    assert.equal(deck.indices.value, mesh.indices);
  });

  it("builds each glTF once per kind and colour, ignoring hex case", () => {
    const a = getAircraftGltfUri("drone", "#2563EB");
    assert.equal(a, getAircraftGltfUri("drone", "#2563eb"));
    assert.notEqual(a, getAircraftGltfUri("drone", "#ff0000"));
    assert.notEqual(a, getAircraftGltfUri("plane", "#2563eb"));
    assert.equal(a, aircraftMeshToGltf(buildAircraftMesh("drone"), "#2563eb"));
  });
});
