import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it, mock } from "node:test";
import {
  type AircraftKind,
  getAircraftMesh,
} from "../packages/plugins/src/plugins/route-aircraft-meshes";
import {
  aircraftModelShape,
  aircraftModelUrl,
  forgetAircraftModels,
  registerAircraftModel,
  paintAircraftModel,
} from "../packages/plugins/src/plugins/route-aircraft-models";
import {
  aircraftGroundLiftMeters,
  aircraftHalfHeightMeters,
} from "../packages/plugins/src/plugins/route-animation-model";

const KINDS: AircraftKind[] = ["drone", "plane", "helicopter"];
const file = (kind: AircraftKind) =>
  new Uint8Array(
    readFileSync(
      new URL(`../packages/plugins/src/plugins/aircraft-models/${kind}.glb`, import.meta.url),
    ),
  );

interface Gltf {
  nodes: {
    name: string;
    mesh: number;
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    children?: number[];
  }[];
  accessors: { min?: number[]; max?: number[] }[];
  materials: {
    name: string;
    alphaMode?: string;
    emissiveFactor?: number[];
    pbrMetallicRoughness: Record<string, number[]>;
  }[];
  meshes: { primitives: { material: number; attributes: { POSITION: number } }[] }[];
  animations: { channels: { target: { node: number; path: string } }[] }[];
  buffers: { byteLength: number }[];
}

/** Read a GLB back, checking the container's lengths and alignment on the way. */
function readGlb(bytes: Uint8Array): { doc: Gltf; bin: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x46546c67, "glTF magic");
  assert.equal(view.getUint32(8, true), bytes.byteLength, "declared length");
  const jsonLength = view.getUint32(12, true);
  assert.equal(jsonLength % 4, 0, "JSON chunk is padded");
  const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as Gltf;
  const binLength = view.getUint32(20 + jsonLength, true);
  const bin = bytes.subarray(28 + jsonLength, 28 + jsonLength + binLength);
  assert.equal(bin.byteLength, binLength);
  assert.ok(doc.buffers[0].byteLength <= binLength);
  return { doc, bin };
}

describe("built-in aircraft model files", () => {
  for (const kind of KINDS) {
    it(`${kind}: a paintable body, see-through parts last, and every rotor turning`, () => {
      const bytes = file(kind);
      assert.ok(bytes.byteLength < 150_000, `${bytes.byteLength} bytes`);
      const { doc } = readGlb(bytes);
      assert.equal(doc.materials.filter((m) => m.name === "Body").length, 1);
      const rotors = doc.nodes.flatMap((n, i) => (n.name.startsWith("Rotor") ? [i] : []));
      assert.equal(rotors.length, { drone: 4, plane: 1, helicopter: 2 }[kind]);
      const channels = doc.animations[0].channels;
      assert.deepEqual(channels.map((c) => c.target.node).sort(), rotors);
      assert.ok(channels.every((c) => c.target.path === "rotation"));
      for (const mesh of doc.meshes) {
        const blended = mesh.primitives.map((p) => Boolean(doc.materials[p.material].alphaMode));
        assert.deepEqual(
          blended,
          [...blended].sort((a, b) => Number(a) - Number(b)),
        );
      }
    });

    it(`${kind}: centred, and one unit from front to back like the generated mesh`, () => {
      registerAircraftModel(kind, file(kind));
      const { positions, height } = aircraftModelShape(kind)!;
      const extents = (values: Float32Array) =>
        [0, 1, 2].map((axis) => {
          const side = values.filter((_, i) => i % 3 === axis);
          const [min, max] = [Math.min(...side), Math.max(...side)];
          assert.ok(Math.abs(min + max) < 1e-3, `axis ${axis} runs from ${min} to ${max}`);
          return max - min;
        });
      const [, y, z] = extents(positions);
      // The nose is on +Z. Both are drawn at the same scale, so neither may be longer.
      const generated = extents(getAircraftMesh(kind).positions)[2];
      assert.ok(Math.abs(generated - 1) < 1e-3, `generated mesh is ${generated} long`);
      assert.ok(Math.abs(z - 1) < 1e-3, `model is ${z} long`);
      assert.ok(Math.abs(y - height) < 1e-6);
      // The plane is the tallest, at 0.41 of its length.
      assert.ok(height < 0.5, "lies flat: Y is up");
      forgetAircraftModels();
    });

    it(`${kind}: the shape reader agrees with the file's own bounds`, () => {
      const bytes = file(kind);
      const { doc } = readGlb(bytes);
      // The reader only applies node translations, so the file must not need more.
      for (const node of doc.nodes) {
        assert.equal(node.rotation, undefined, `${node.name} is not rotated`);
        assert.equal(node.scale, undefined, `${node.name} is not scaled`);
        assert.equal(node.children, undefined, `${node.name} has no children`);
      }
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (const { mesh, translation = [0, 0, 0] } of doc.nodes) {
        for (const { attributes } of doc.meshes[mesh].primitives) {
          const { min, max } = doc.accessors[attributes.POSITION];
          for (let axis = 0; axis < 3; axis += 1) {
            lo[axis] = Math.min(lo[axis], min![axis] + translation[axis]);
            hi[axis] = Math.max(hi[axis], max![axis] + translation[axis]);
          }
        }
      }
      registerAircraftModel(kind, bytes);
      const { positions } = aircraftModelShape(kind)!;
      for (let axis = 0; axis < 3; axis += 1) {
        const values = positions.filter((_, i) => i % 3 === axis);
        assert.ok(Math.abs(Math.min(...values) - lo[axis]) < 1e-5, `axis ${axis} min`);
        assert.ok(Math.abs(Math.max(...values) - hi[axis]) < 1e-5, `axis ${axis} max`);
      }
      forgetAircraftModels();
    });
  }
});

describe("paintAircraftModel", () => {
  it("gives the body the marker colour and lifts every part that has no glow of its own", () => {
    const source = file("drone");
    const before = readGlb(source);
    const after = readGlb(paintAircraftModel(source, "#ff8000"));
    const close = (actual: number[], expected: number[]) =>
      expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) < 1e-3, `${actual}`));
    after.doc.materials.forEach((material, i) => {
      const was = before.doc.materials[i];
      const base = material.pbrMetallicRoughness.baseColorFactor;
      // glTF colours are linear: 0x80 in sRGB is about 0.216.
      if (material.name === "Body") close(base, [1, 0.2159, 0, 1]);
      else assert.deepEqual(material.pbrMetallicRoughness, was.pbrMetallicRoughness);
      if (was.emissiveFactor) assert.deepEqual(material.emissiveFactor, was.emissiveFactor);
      else
        close(
          material.emissiveFactor!,
          base.slice(0, 3).map((v) => v * 0.4),
        );
    });
    assert.ok(
      before.doc.materials.some((m) => m.emissiveFactor),
      "the lights glow already",
    );
    assert.deepEqual(after.bin, before.bin);
  });

  it("does not change the bytes it was given", () => {
    const source = file("plane");
    const copy = source.slice();
    paintAircraftModel(source, "#123456");
    assert.deepEqual(source, copy);
  });
});

/**
 * Wait until a fetch of `kind` has failed. Node cannot resolve `?url`, so the
 * module's dynamic import rejects; awaiting the same import, then one macrotask,
 * lets the module's catch run first.
 */
async function settleFailedLoad(kind: AircraftKind): Promise<void> {
  const specifier = `../packages/plugins/src/plugins/aircraft-models/${kind}.glb?url`;
  await assert.rejects(import(specifier));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("aircraftModelUrl", () => {
  afterEach(() => forgetAircraftModels());

  it("is null until the model is there, then calls back once", async () => {
    let calls = 0;
    const ready = () => (calls += 1);
    assert.equal(aircraftModelUrl("drone", "#ffffff", ready), null);
    assert.equal(aircraftModelUrl("drone", "#ffffff", ready), null);
    registerAircraftModel("drone", file("drone"));
    assert.equal(calls, 1);
    assert.match(aircraftModelUrl("drone", "#ffffff", ready)!, /^blob:/);
    assert.equal(aircraftModelUrl("plane", "#ffffff", ready), null);
  });

  it("keeps the generated mesh for a transparent marker", () => {
    registerAircraftModel("drone", file("drone"));
    assert.equal(
      aircraftModelUrl("drone", "transparent", () => {}),
      null,
    );
  });

  it("runs every waiting redraw even if one throws", () => {
    const error = mock.method(console, "error", () => {});
    try {
      let calls = 0;
      aircraftModelUrl("helicopter", null, () => {
        throw new Error("boom");
      });
      aircraftModelUrl("helicopter", null, () => (calls += 1));
      registerAircraftModel("helicopter", file("helicopter"));
      assert.equal(calls, 1);
      assert.equal(error.mock.callCount(), 1);
    } finally {
      mock.restoreAll();
    }
  });

  it("gives the file as it is for no colour", async () => {
    registerAircraftModel("plane", file("plane"));
    const response = await fetch(aircraftModelUrl("plane", null, () => {})!);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), file("plane"));
  });

  it("keeps one URL per colour, and frees the oldest ones", async () => {
    registerAircraftModel("drone", file("drone"));
    const none = () => {};
    const first = aircraftModelUrl("drone", "#ff0000", none)!;
    assert.equal(aircraftModelUrl("drone", "#FF0000", none), first);
    assert.notEqual(aircraftModelUrl("drone", "#00ff00", none), first);
    for (let i = 0; i < 12; i += 1) aircraftModelUrl("drone", `#0000${10 + i}`, none);
    await assert.rejects(fetch(first), "the oldest URL was revoked");
    const last = aircraftModelUrl("drone", "#000021", none)!;
    assert.equal((await fetch(last)).status, 200);
  });

  it("frees the least recently used URL, not one still being drawn", async () => {
    registerAircraftModel("drone", file("drone"));
    const none = () => {};
    const unpainted = aircraftModelUrl("drone", null, none)!;
    for (let i = 0; i < 12; i += 1) {
      aircraftModelUrl("drone", `#0000${10 + i}`, none);
      assert.equal(aircraftModelUrl("drone", null, none), unpainted, "asked for every frame");
    }
    assert.equal((await fetch(unpainted)).status, 200);
  });

  it("retries a failed fetch only after a pause", async () => {
    // The Node runner cannot resolve `?url`, so every fetch fails here.
    let now = 1_000_000;
    mock.method(Date, "now", () => now);
    try {
      const none = () => {};
      assert.equal(aircraftModelUrl("plane", null, none), null);
      await settleFailedLoad("plane");
      let calls = 0;
      aircraftModelUrl("plane", null, () => (calls += 1));
      now += 29_000;
      aircraftModelUrl("plane", null, () => (calls += 1));
      registerAircraftModel("plane", file("plane"));
      assert.equal(calls, 0, "no new fetch was waiting before the pause ran out");
      forgetAircraftModels();
      assert.equal(aircraftModelUrl("plane", null, none), null);
      await settleFailedLoad("plane");
      now += 31_000;
      aircraftModelUrl("plane", null, () => (calls += 1));
      registerAircraftModel("plane", file("plane"));
      assert.equal(calls, 1, "after the pause a new fetch waits for the file");
    } finally {
      mock.restoreAll();
    }
  });
});

describe("resting a detailed model on the ground", () => {
  afterEach(() => forgetAircraftModels());

  it("lifts by the model's own height once it is loaded", () => {
    registerAircraftModel("helicopter", file("helicopter"));
    const { height } = aircraftModelShape("helicopter")!;
    assert.ok(Math.abs(aircraftHalfHeightMeters("helicopter", 10) - height * 5) < 1e-9);
    const level = { heading: 0, pitch: 0, roll: 0 };
    assert.ok(Math.abs(aircraftGroundLiftMeters("helicopter", 10, level) - height * 5) < 1e-9);
  });

  it("puts the lowest point of a banked plane on the ground, not the corner of its box", () => {
    registerAircraftModel("plane", file("plane"));
    const roll = 30;
    const lift = aircraftGroundLiftMeters("plane", 35, { heading: 0, pitch: 0, roll });
    const { positions } = aircraftModelShape("plane")!;
    const [sin, cos] = [Math.sin((roll * Math.PI) / 180), Math.cos((roll * Math.PI) / 180)];
    let lowest = Infinity;
    // +X is the left wing, which rises in a right bank.
    for (let i = 0; i < positions.length; i += 3) {
      lowest = Math.min(lowest, positions[i] * sin + positions[i + 1] * cos);
    }
    assert.ok(Math.abs(lift + lowest * 35) < 1e-6, `${lift} against ${-lowest * 35}`);
  });
});
