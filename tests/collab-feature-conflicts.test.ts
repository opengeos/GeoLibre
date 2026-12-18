import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as crdt from "../packages/collab-core/src/crdt";
import {
  deepEqual,
  extractFeatureHeads,
  extractFeatureId,
  hasDistinctFeatureVersions,
  isFeatureRevision,
  normalizeVersionFrontier,
  ProjectDoc,
  sameVersionFrontier,
  splitUpdate,
  Y,
  type FeatureAuthor,
  type FeatureConflict,
  type FeatureRevision,
  type ProjectRecord,
} from "../packages/collab-core/src/crdt";
import {
  docUpdateMessages,
  RelayDoc,
  type DocStorage,
} from "../packages/collab-core/src/crdt-relay";
import { CollabDocSync } from "../apps/geolibre-desktop/src/lib/collab-doc-sync";
import type {
  ClientMessage,
  ServerMessage,
} from "../apps/geolibre-desktop/src/lib/collab-protocol";
import {
  computeConflictBounds,
  computeFeatureVersionComparison,
  formatConflictIsoTimestamp,
  formatConflictTimestamp,
  formatPropertyPreview,
  getFeatureConflictLabel,
  summarizeFeatureGeometry,
} from "../apps/geolibre-desktop/src/lib/collab-feature-conflicts";
import type { GeoLibreProject } from "../packages/core/src/types";

const ALICE: FeatureAuthor = { clientId: "alice", displayName: "Alice", color: "#2563eb" };
const BOB: FeatureAuthor = { clientId: "bob", displayName: "Bob", color: "#dc2626" };
const CHARLIE: FeatureAuthor = { clientId: "charlie", displayName: "Charlie", color: "#16a34a" };

type GeoFeature = {
  type: "Feature";
  id?: string | number;
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: Record<string, unknown>;
};

type LayerRecord = Record<string, unknown> & {
  id: string;
  name?: string;
  geojson?: { type: "FeatureCollection"; features: GeoFeature[] };
};

function makeFeature(
  index: number,
  props: Record<string, unknown> = {},
  id?: string | number,
): GeoFeature {
  return {
    type: "Feature",
    ...(id !== undefined ? { id } : {}),
    geometry: { type: "Point", coordinates: [index, -index] },
    properties: { name: `Feature ${index}`, status: "open", ...props },
  };
}

function makeProject(features: GeoFeature[]): ProjectRecord {
  return {
    version: 1,
    projectName: "Shared",
    layers: [
      {
        id: "parcels",
        name: "Parcels",
        type: "geojson",
        visible: true,
        opacity: 1,
        geojson: {
          type: "FeatureCollection",
          features,
        },
      },
    ],
  };
}

function readFeatures(doc: ProjectDoc, layerId = "parcels"): GeoFeature[] {
  const layers = doc.read().layers as LayerRecord[];
  return layers.find((l) => l.id === layerId)?.geojson?.features ?? [];
}

function editFeatures(
  project: ProjectRecord,
  fn: (features: GeoFeature[]) => GeoFeature[],
): ProjectRecord {
  return {
    ...project,
    layers: (project.layers as LayerRecord[]).map((l) =>
      l.id === "parcels"
        ? {
            ...l,
            geojson: {
              type: "FeatureCollection",
              features: fn(l.geojson?.features ?? []),
            },
          }
        : l,
    ),
  };
}

function makePair(): { a: ProjectDoc; b: ProjectDoc; sync: () => void } {
  const a = new ProjectDoc(new Y.Doc());
  const b = new ProjectDoc(new Y.Doc());
  const sync = () => {
    const toB = Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc));
    const toA = Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc));
    Y.applyUpdate(b.doc, toB, "remote");
    Y.applyUpdate(a.doc, toA, "remote");
  };
  return { a, b, sync };
}

function memoryStorage(): DocStorage {
  let base: Uint8Array | null = null;
  let log: Uint8Array[] = [];
  return {
    load: () => ({ base, log: [...log] }),
    append: (u) => void log.push(u),
    replace: (next) => {
      base = next;
      log = [];
    },
  };
}

describe("feature-conflicts pure helpers", () => {
  it("validates revision entries and rejects malformed input", () => {
    const valid: FeatureRevision = {
      versionId: "v1",
      featureKey: "k1",
      baseVersion: null,
      supersedes: [],
      feature: makeFeature(0),
      orderIndex: 0,
      author: ALICE,
      timestamp: 1_700_000_000_000,
    };
    assert.equal(isFeatureRevision(valid), true);
    assert.equal(isFeatureRevision({ ...valid, feature: null, isResolution: true }), true);
    assert.equal(isFeatureRevision(null), false);
    assert.equal(isFeatureRevision({ ...valid, versionId: "" }), false);
    assert.equal(isFeatureRevision({ ...valid, baseVersion: 123 }), false);
    assert.equal(isFeatureRevision({ ...valid, supersedes: [123] }), false);
    assert.equal(isFeatureRevision({ ...valid, feature: [] }), false);
    assert.equal(isFeatureRevision({ ...valid, orderIndex: -1 }), false);
    assert.equal(isFeatureRevision({ ...valid, author: { clientId: "a" } }), false);
    assert.equal(isFeatureRevision({ ...valid, timestamp: Number.NaN }), false);
    assert.equal(isFeatureRevision({ ...valid, timestamp: 1e20 }), false);
    assert.equal(isFeatureRevision({ ...valid, timestamp: -1e20 }), false);
    assert.equal(isFeatureRevision({ ...valid, isResolution: "yes" }), false);
  });

  it("computes causal heads, extracts feature IDs, and compares frontiers", () => {
    const r0: FeatureRevision = {
      versionId: "v0",
      featureKey: "k1",
      baseVersion: null,
      supersedes: [],
      feature: makeFeature(0),
      author: ALICE,
      timestamp: 100,
    };
    const r1: FeatureRevision = {
      versionId: "v1",
      featureKey: "k1",
      baseVersion: "v0",
      supersedes: ["v0"],
      feature: makeFeature(1),
      author: BOB,
      timestamp: 200,
    };
    const r2: FeatureRevision = {
      versionId: "v2",
      featureKey: "k1",
      baseVersion: "v0",
      supersedes: ["v0"],
      feature: makeFeature(2),
      author: CHARLIE,
      timestamp: 150,
    };
    const heads = extractFeatureHeads([r1, r0, r2, r2]);
    assert.deepEqual(
      heads.map((h) => h.versionId),
      ["v2", "v1"],
    );
    assert.equal(hasDistinctFeatureVersions(heads, deepEqual), true);
    assert.equal(
      hasDistinctFeatureVersions([r1, { ...r2, feature: makeFeature(1) }], deepEqual),
      false,
    );
    assert.equal(extractFeatureId({ type: "Feature", id: "p-1" }), "p-1");
    assert.equal(extractFeatureId({ type: "Feature", id: 42 }), 42);
    assert.equal(extractFeatureId({ type: "Feature", id: "" }), null);
    assert.equal(extractFeatureId(null), null);
    assert.deepEqual(normalizeVersionFrontier(["b", "a", "a"]), ["a", "b"]);
    assert.equal(sameVersionFrontier(["b", "a"], ["a", "b"]), true);
    assert.equal(sameVersionFrontier(["a"], ["a", "b"]), false);
  });
});

describe("ProjectDoc feature conflict detection and resolution (#4184)", () => {
  it("merges sequential edits to the same feature without raising a conflict", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0), makeFeature(1)]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const nextA = editFeatures(baseA, (fs) =>
      fs.map((f, i) =>
        i === 0 ? { ...f, properties: { ...f.properties, status: "reviewed" } } : f,
      ),
    );
    const resA = a.writeChanges(nextA, baseA, "local", {
      author: ALICE,
      observedVersions: obsA,
      now: 1000,
    });
    assert.equal(resA.conflictsDetected, 0);
    sync();
    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);

    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();
    const nextB = editFeatures(baseB, (fs) =>
      fs.map((f, i) =>
        i === 0 ? { ...f, properties: { ...f.properties, status: "approved" } } : f,
      ),
    );
    const resB = b.writeChanges(nextB, baseB, "local", {
      author: BOB,
      observedVersions: obsB,
      now: 2000,
    });
    assert.equal(resB.conflictsDetected, 0);
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a)[0].properties.status, "approved");
    assert.equal(readFeatures(b)[0].properties.status, "approved");
  });

  it("merges concurrent edits to different features automatically with zero conflicts", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0), makeFeature(1)]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Alice F0" } },
        fs[1],
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        fs[0],
        { ...fs[1], properties: { ...fs[1].properties, name: "Bob F1" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 1100 },
    );
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a)[0].properties.name, "Alice F0");
    assert.equal(readFeatures(a)[1].properties.name, "Bob F1");
    assert.ok(deepEqual(a.read(), b.read()));
  });

  it("detects concurrent partitioned edits to the same feature, preserves both versions with author and timestamp, and resolves explicitly", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "parcel-1"), makeFeature(1, {}, "parcel-2")]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    // Both Alice and Bob edit parcel-1 while partitioned.
    a.writeChanges(
      editFeatures(baseA, (fs) => [
        {
          ...fs[0],
          geometry: { type: "Point", coordinates: [10, 20] },
          properties: { ...fs[0].properties, status: "alice-edit" },
        },
        fs[1],
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1_700_000_001_000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        {
          ...fs[0],
          geometry: { type: "Point", coordinates: [30, 40] },
          properties: { ...fs[0].properties, status: "bob-edit" },
        },
        fs[1],
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 1_700_000_002_000 },
    );

    sync();

    const conflictsA = a.getFeatureConflicts();
    const conflictsB = b.getFeatureConflicts();
    assert.equal(conflictsA.length, 1);
    assert.equal(conflictsB.length, 1);
    const conflict = conflictsA[0];
    assert.equal(conflict.layerId, "parcels");
    assert.equal(conflict.layerName, "Parcels");
    assert.equal(conflict.featureId, "parcel-1");
    assert.equal(conflict.versions.length, 2);

    const aliceVer = conflict.versions.find((v) => v.author.clientId === "alice")!;
    const bobVer = conflict.versions.find((v) => v.author.clientId === "bob")!;
    assert.equal(aliceVer.author.displayName, "Alice");
    assert.equal(aliceVer.timestamp, 1_700_000_001_000);
    assert.deepEqual(aliceVer.feature?.geometry, { type: "Point", coordinates: [10, 20] });
    assert.equal((aliceVer.feature?.properties as Record<string, unknown>).status, "alice-edit");

    assert.equal(bobVer.author.displayName, "Bob");
    assert.equal(bobVer.timestamp, 1_700_000_002_000);
    assert.deepEqual(bobVer.feature?.geometry, { type: "Point", coordinates: [30, 40] });
    assert.equal((bobVer.feature?.properties as Record<string, unknown>).status, "bob-edit");

    // Alice explicitly chooses her own version.
    const resolveRes = a.resolveFeatureConflict(
      conflict.layerId,
      conflict.featureKey,
      { mode: "choose", versionId: aliceVer.versionId },
      ALICE,
      "conflict-resolve",
      1_700_000_005_000,
    );
    assert.deepEqual(resolveRes, { resolved: true });
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a)[0].properties.status, "alice-edit");
    assert.equal(readFeatures(b)[0].properties.status, "alice-edit");
    assert.deepEqual(readFeatures(b)[0].geometry, { type: "Point", coordinates: [10, 20] });

    // Resolving an already-resolved conflict returns gracefully.
    const repeat = b.resolveFeatureConflict(
      conflict.layerId,
      conflict.featureKey,
      { mode: "choose", versionId: bobVer.versionId },
      BOB,
      "conflict-resolve",
    );
    assert.deepEqual(repeat, { resolved: false, reason: "already-resolved" });

    // A later sequential edit from Bob works cleanly without false conflicts.
    const baseAfter = b.read();
    const obsAfter = b.captureObservedFeatureVersions();
    const resAfter = b.writeChanges(
      editFeatures(baseAfter, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "final" } },
        fs[1],
      ]),
      baseAfter,
      "local",
      { author: BOB, observedVersions: obsAfter, now: 1_700_000_009_000 },
    );
    assert.equal(resAfter.conflictsDetected, 0);
    sync();
    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a)[0].properties.status, "final");
  });

  it("detects stale-base writes without replacing the shared feature until explicitly resolved", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0)]), "seed");
    sync();

    // Alice captures her base before Bob edits.
    const staleBaseA = a.read();
    const staleObsA = a.captureObservedFeatureVersions();

    // Bob edits feature 0 and syncs into Alice's Yjs doc.
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Bob's shared value" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 5000 },
    );
    sync();

    // Alice now writes her edit computed against her stale observed version.
    const resA = a.writeChanges(
      editFeatures(staleBaseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Alice's stale edit" } },
      ]),
      staleBaseA,
      "local",
      { author: ALICE, observedVersions: staleObsA, now: 6000 },
    );
    assert.equal(resA.conflictsDetected, 1);

    // Shared feature value MUST stay Bob's until an explicit choice is made.
    assert.equal(readFeatures(a)[0].properties.name, "Bob's shared value");
    sync();
    assert.equal(readFeatures(b)[0].properties.name, "Bob's shared value");

    // Both peers see the conflict with both competing pre-resolution versions.
    const conflicts = b.getFeatureConflicts();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].versions.length, 2);
    const aliceVer = conflicts[0].versions.find((v) => v.author.clientId === "alice")!;
    assert.equal(
      (aliceVer.feature?.properties as Record<string, unknown>).name,
      "Alice's stale edit",
    );
  });

  it("detects and resolves edit-vs-delete conflicts in both directions", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "f0"), makeFeature(1, {}, "f1")]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    // Alice edits f0; Bob concurrently deletes f0.
    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "updated-by-alice" } },
        fs[1],
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [fs[1]]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 1500 },
    );
    sync();

    const conflicts = a.getFeatureConflicts();
    assert.equal(conflicts.length, 1);
    const conflict = conflicts[0];
    const aliceVer = conflict.versions.find((v) => v.author.clientId === "alice")!;
    const bobVer = conflict.versions.find((v) => v.author.clientId === "bob")!;
    assert.ok(aliceVer.feature !== null);
    assert.equal(bobVer.feature, null);

    // Keep-both is rejected when one version is a deletion.
    assert.deepEqual(
      a.resolveFeatureConflict(
        conflict.layerId,
        conflict.featureKey,
        {
          mode: "keep-both",
          primaryVersionId: aliceVer.versionId,
          duplicateVersionId: bobVer.versionId,
        },
        ALICE,
        "conflict-resolve",
      ),
      { resolved: false, reason: "invalid-choice" },
    );

    // Resolving to Alice's edit restores f0 at its original index with Alice's data.
    assert.deepEqual(
      a.resolveFeatureConflict(
        conflict.layerId,
        conflict.featureKey,
        { mode: "choose", versionId: aliceVer.versionId },
        ALICE,
        "conflict-resolve",
        2000,
      ),
      { resolved: true },
    );
    sync();
    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(b).length, 2);
    assert.equal(readFeatures(b)[0].properties.status, "updated-by-alice");

    // Reverse stale-base delete-vs-edit: Bob edits f1, Alice deletes f1 from stale base.
    const staleA = a.read();
    const staleObs = a.captureObservedFeatureVersions();
    const curB = b.read();
    const curObsB = b.captureObservedFeatureVersions();
    b.writeChanges(
      editFeatures(curB, (fs) => [
        fs[0],
        { ...fs[1], properties: { ...fs[1].properties, status: "kept-by-bob" } },
      ]),
      curB,
      "local",
      { author: BOB, observedVersions: curObsB, now: 3000 },
    );
    sync();

    const delRes = a.writeChanges(
      editFeatures(staleA, (fs) => [fs[0]]),
      staleA,
      "local",
      { author: ALICE, observedVersions: staleObs, now: 3500 },
    );
    assert.equal(delRes.conflictsDetected, 1);
    // f1 was NOT deleted before resolution.
    assert.equal(readFeatures(a).length, 2);

    const conflict2 = a.getFeatureConflicts()[0];
    const aliceDeleteVer = conflict2.versions.find((v) => v.author.clientId === "alice")!;
    assert.equal(aliceDeleteVer.feature, null);
    // Explicitly choosing Delete removes f1 everywhere.
    assert.deepEqual(
      a.resolveFeatureConflict(
        conflict2.layerId,
        conflict2.featureKey,
        { mode: "choose", versionId: aliceDeleteVer.versionId },
        ALICE,
        "conflict-resolve",
        4000,
      ),
      { resolved: true },
    );
    sync();
    assert.equal(readFeatures(a).length, 1);
    assert.equal(readFeatures(b).length, 1);
    assert.equal(b.getFeatureConflicts().length, 0);
  });

  it("supports resolving a conflict by keeping both versions as separate features", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "dup-id")]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Version A" } },
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Version B" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 2000 },
    );
    sync();

    const conflict = a.getFeatureConflicts()[0];
    assert.equal(conflict.versions.length, 2);
    const res = a.resolveFeatureConflict(
      conflict.layerId,
      conflict.featureKey,
      {
        mode: "keep-both",
        primaryVersionId: conflict.versions[0].versionId,
        duplicateVersionId: conflict.versions[1].versionId,
      },
      ALICE,
      "conflict-resolve",
      3000,
    );
    assert.deepEqual(res, { resolved: true });
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    const features = readFeatures(b);
    assert.equal(features.length, 2);
    assert.equal(features[0].properties.name, "Version A");
    assert.equal(features[0].id, "dup-id");
    assert.equal(features[1].properties.name, "Version B");
    assert.equal(features[1].id, undefined, "duplicate feature strips colliding GeoJSON id");
  });

  it("does not raise a conflict when concurrent edits converge to the exact same feature", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0)]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    const sameEdit = (fs: GeoFeature[]) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "identical" } },
    ];
    a.writeChanges(editFeatures(baseA, sameEdit), baseA, "local", {
      author: ALICE,
      observedVersions: obsA,
      now: 1000,
    });
    b.writeChanges(editFeatures(baseB, sameEdit), baseB, "local", {
      author: BOB,
      observedVersions: obsB,
      now: 2000,
    });
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a)[0].properties.status, "identical");
  });

  it("enforces locked layers on RelayDoc when a guest tries to resolve a conflict", () => {
    const relay = new RelayDoc({ storage: memoryStorage() });
    const host = new ProjectDoc();
    host.write(makeProject([makeFeature(0)]), "seed");
    for (const frame of splitUpdate(Y.encodeStateAsUpdate(host.doc), () => "s")) {
      relay.receive("host", frame, { canEdit: true, isHost: true, lockedLayerIds: [] });
    }

    const guest = new ProjectDoc();
    Y.applyUpdate(guest.doc, Y.encodeStateAsUpdate(relay.project.doc));

    const hostBase = host.read();
    const hostObs = host.captureObservedFeatureVersions();
    const guestBase = guest.read();
    const guestObs = guest.captureObservedFeatureVersions();

    const hostUpdates: Uint8Array[] = [];
    host.doc.on("update", (u: Uint8Array) => hostUpdates.push(u));
    host.writeChanges(
      editFeatures(hostBase, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "host" } },
      ]),
      hostBase,
      "local",
      { author: ALICE, observedVersions: hostObs, now: 1000 },
    );
    for (const u of hostUpdates) {
      for (const frame of splitUpdate(u, () => "h")) {
        relay.receive("host", frame, { canEdit: true, isHost: true, lockedLayerIds: [] });
      }
    }

    const guestUpdates: Uint8Array[] = [];
    guest.doc.on("update", (u: Uint8Array) => guestUpdates.push(u));
    guest.writeChanges(
      editFeatures(guestBase, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "guest" } },
      ]),
      guestBase,
      "local",
      { author: BOB, observedVersions: guestObs, now: 1500 },
    );
    for (const u of guestUpdates) {
      for (const frame of splitUpdate(u, () => "g")) {
        relay.receive("guest", frame, { canEdit: true, isHost: false, lockedLayerIds: [] });
      }
    }
    Y.applyUpdate(guest.doc, Y.encodeStateAsUpdate(relay.project.doc));
    assert.equal(relay.project.getFeatureConflicts().length, 1);

    // Host locks the parcels layer; guest attempts to resolve the conflict.
    const conflict = guest.getFeatureConflicts()[0];
    const guestVer = conflict.versions.find((v) => v.author.clientId === "bob")!;
    guestUpdates.length = 0;
    guest.resolveFeatureConflict(
      conflict.layerId,
      conflict.featureKey,
      { mode: "choose", versionId: guestVer.versionId },
      BOB,
      "conflict-resolve",
      2000,
    );
    let reverted = false;
    for (const u of guestUpdates) {
      for (const frame of splitUpdate(u, () => "r")) {
        const result = relay.receive("guest", frame, {
          canEdit: true,
          isHost: false,
          lockedLayerIds: ["parcels"],
        });
        if (result.status === "reverted") reverted = true;
      }
    }
    assert.equal(reverted, true);
    assert.equal(
      relay.project.getFeatureConflicts().length,
      1,
      "conflict stays unresolved after locked-layer revert",
    );
  });

  it("keeps a collaborator's competing version intact if the same author edits a conflicted feature again", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0)]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-1" } },
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "bob-1" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 1500 },
    );
    sync();

    assert.equal(a.getFeatureConflicts().length, 1);
    const sharedBefore = readFeatures(a)[0];
    const afterBase = a.read();
    const afterObs = a.captureObservedFeatureVersions();
    const res = a.writeChanges(
      editFeatures(afterBase, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-2" } },
      ]),
      afterBase,
      "local",
      { author: ALICE, observedVersions: afterObs, now: 2000 },
    );
    assert.equal(res.conflictsDetected, 1);
    assert.ok(
      deepEqual(readFeatures(a)[0], sharedBefore),
      "shared feature is not overwritten before explicit resolution",
    );
    const conflict = a.getFeatureConflicts()[0];
    assert.equal(conflict.versions.length, 2);
    assert.equal(
      (
        conflict.versions.find((v) => v.author.clientId === "alice")?.feature?.properties as Record<
          string,
          unknown
        >
      ).status,
      "alice-2",
    );
    assert.equal(
      (
        conflict.versions.find((v) => v.author.clientId === "bob")?.feature?.properties as Record<
          string,
          unknown
        >
      ).status,
      "bob-1",
    );
  });

  it("detects conflict against an unversioned legacy peer edit and ignores malformed remote revisions", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0)]), "seed");
    sync();

    const staleA = a.read();
    const staleObsA = a.captureObservedFeatureVersions();

    // Legacy peer B edits feature 0 without passing author metadata (no revision entry).
    const baseB = b.read();
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "legacy-peer" } },
      ]),
      baseB,
      "local",
    );
    sync();

    // Alice writes against her stale base -> detects mismatch and captures both versions.
    const resA = a.writeChanges(
      editFeatures(staleA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-new" } },
      ]),
      staleA,
      "local",
      { author: ALICE, observedVersions: staleObsA, now: 5000 },
    );
    assert.equal(resA.conflictsDetected, 1);
    assert.equal(readFeatures(a)[0].properties.status, "legacy-peer");

    // Smuggle malformed entries into geojson revision keys; getFeatureConflicts must ignore them safely.
    const geojson = a.layers.get("parcels")!.get("geojson") as Y.Map<unknown>;
    a.doc.transact(() => {
      geojson.set("rev:bad-1", { versionId: 123 });
      geojson.set("rev:bad-2", "not-an-object");
    }, "remote");

    const conflicts = a.getFeatureConflicts();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].versions.length, 2);
  });

  it("preserves both concurrent first edits on a legacy FeatureCollection without a revisions child map", () => {
    const a = new ProjectDoc(new Y.Doc());
    const b = new ProjectDoc(new Y.Doc());
    // Build a legacy FeatureCollection with ONLY meta, features, and order.
    a.doc.transact(() => {
      const layer = new Y.Map<unknown>();
      layer.set("name", "Legacy Parcels");
      const geojson = new Y.Map<unknown>();
      geojson.set("meta", new Y.Map<unknown>());
      const features = new Y.Map<unknown>();
      features.set("k0", makeFeature(0, {}, "legacy-1"));
      geojson.set("features", features);
      const order = new Y.Array<string>();
      order.insert(0, ["k0"]);
      geojson.set("order", order);
      layer.set("geojson", geojson);
      a.layers.set("parcels", layer);
      a.layerOrder.insert(0, ["parcels"]);
    }, "seed");
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc), "remote");

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-legacy" } },
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "bob-legacy" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 2000 },
    );

    const toB = Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc));
    const toA = Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc));
    Y.applyUpdate(b.doc, toB, "remote");
    Y.applyUpdate(a.doc, toA, "remote");

    assert.equal(a.getFeatureConflicts().length, 1);
    assert.equal(b.getFeatureConflicts().length, 1);
    assert.equal(a.getFeatureConflicts()[0].versions.length, 2);
    assert.equal(b.getFeatureConflicts()[0].versions.length, 2);
  });

  it("guards resolution against unseen third heads and keeps third versions intact on keep-both", () => {
    const a = new ProjectDoc(new Y.Doc());
    const b = new ProjectDoc(new Y.Doc());
    const c = new ProjectDoc(new Y.Doc());
    a.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc), "remote");
    Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(a.doc), "remote");

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();
    const baseC = c.read();
    const obsC = c.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice" } },
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "bob" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 2000 },
    );
    c.writeChanges(
      editFeatures(baseC, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "charlie" } },
      ]),
      baseC,
      "local",
      { author: CHARLIE, observedVersions: obsC, now: 3000 },
    );

    // Sync all three into doc A.
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc), "remote");
    const twoHeadConflict = a.getFeatureConflicts()[0];
    const observedBeforeCharlie = twoHeadConflict.versions.map((v) => v.versionId);

    // Charlie's third edit arrives before Alice's dialog click commits.
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(c.doc), "remote");
    assert.equal(a.getFeatureConflicts()[0].versions.length, 3);

    // Stale resolution passing only the 2 previously observed heads is rejected.
    const staleResult = a.resolveFeatureConflict(
      twoHeadConflict.layerId,
      twoHeadConflict.featureKey,
      {
        mode: "choose",
        versionId: observedBeforeCharlie[0],
        observedVersionIds: observedBeforeCharlie,
      },
      ALICE,
      "conflict-resolve",
      4000,
    );
    assert.deepEqual(staleResult, { resolved: false, reason: "stale" });
    assert.equal(a.getFeatureConflicts()[0].versions.length, 3);

    // Even direct keep-both on two of three heads preserves Charlie's third head.
    const threeConflict = a.getFeatureConflicts()[0];
    const aliceVer = threeConflict.versions.find((v) => v.author.clientId === "alice")!;
    const bobVer = threeConflict.versions.find((v) => v.author.clientId === "bob")!;
    const keepTwo = a.resolveFeatureConflict(
      threeConflict.layerId,
      threeConflict.featureKey,
      {
        mode: "keep-both",
        primaryVersionId: aliceVer.versionId,
        duplicateVersionId: bobVer.versionId,
      },
      ALICE,
      "conflict-resolve",
      5000,
    );
    assert.deepEqual(keepTwo, { resolved: true });
    // Charlie's version was NOT discarded and remains conflicted against the kept primary.
    const remaining = a.getFeatureConflicts();
    assert.equal(remaining.length, 1);
    assert.ok(
      remaining[0].versions.some((v) => v.author.clientId === "charlie"),
      "third author's competing version remains preserved",
    );
  });

  it("handles peer feature keys named constructor without hitting Object.prototype", () => {
    const doc = new ProjectDoc(new Y.Doc());
    doc.doc.transact(() => {
      const layer = new Y.Map<unknown>();
      layer.set("name", "Parcels");
      const geojson = new Y.Map<unknown>();
      geojson.set("meta", new Y.Map<unknown>());
      const features = new Y.Map<unknown>();
      features.set("constructor", makeFeature(0, {}, "ctor-1"));
      geojson.set("features", features);
      const order = new Y.Array<string>();
      order.insert(0, ["constructor"]);
      geojson.set("order", order);
      layer.set("geojson", geojson);
      doc.layers.set("parcels", layer);
      doc.layerOrder.insert(0, ["parcels"]);
    }, "remote");

    const base = doc.read();
    const obs = doc.captureObservedFeatureVersions();
    const res = doc.writeChanges(
      editFeatures(base, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "updated" } },
      ]),
      base,
      "local",
      { author: ALICE, observedVersions: obs, now: 1000 },
    );
    assert.equal(res.conflictsDetected, 0);
    assert.equal(readFeatures(doc)[0].properties.status, "updated");
  });

  it("detects an unversioned peer edit even after a tracked revision head exists", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    sync();

    // First tracked edit by Alice establishes head v1.
    const base1 = a.read();
    const obs1 = a.captureObservedFeatureVersions();
    a.writeChanges(
      editFeatures(base1, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "tracked-1" } },
      ]),
      base1,
      "local",
      { author: ALICE, observedVersions: obs1, now: 1000 },
    );
    sync();

    const base2 = a.read();
    const obs2 = a.captureObservedFeatureVersions();

    // Legacy peer B modifies f0 without author metadata (no revision head advance).
    const baseB = b.read();
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "unversioned-peer" } },
      ]),
      baseB,
      "local",
    );
    sync();

    // Alice writes against obs2 (which matches the revision head, but NOT the live doc feature).
    const res = a.writeChanges(
      editFeatures(base2, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-2" } },
      ]),
      base2,
      "local",
      { author: ALICE, observedVersions: obs2, now: 2000 },
    );
    assert.equal(res.conflictsDetected, 1);
    assert.equal(readFeatures(a)[0].properties.status, "unversioned-peer");
    const conflicts = a.getFeatureConflicts();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].versions.length, 2);
    const peerVer = conflicts[0].versions.find((v) => v.author.clientId === "peer")!;
    assert.equal(peerVer.author.displayName, "", "no hardcoded English author name in CRDT");
    assert.equal(
      (peerVer.feature?.properties as Record<string, unknown>).status,
      "unversioned-peer",
    );
  });

  it("updates the shared feature when a second edit converges an active conflict", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    sync();

    // Create a stale-base conflict where shared value is Bob's and Alice has a competing head.
    const staleA = a.read();
    const staleObsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "bob-val" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 1000 },
    );
    sync();
    a.writeChanges(
      editFeatures(staleA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-val" } },
      ]),
      staleA,
      "local",
      { author: ALICE, observedVersions: staleObsA, now: 2000 },
    );
    sync();
    assert.equal(b.getFeatureConflicts().length, 1);
    assert.equal(readFeatures(b)[0].properties.status, "bob-val");

    // Bob now edits f0 to match Alice's value; conflict clears AND shared value updates to alice-val.
    const bBase = b.read();
    const bObs = b.captureObservedFeatureVersions();
    const conv = b.writeChanges(
      editFeatures(bBase, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice-val" } },
      ]),
      bBase,
      "local",
      { author: BOB, observedVersions: bObs, now: 3000 },
    );
    assert.equal(conv.conflictsDetected, 0);
    sync();
    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a)[0].properties.status, "alice-val");
    assert.equal(readFeatures(b)[0].properties.status, "alice-val");
  });

  it("preserves a peer's edited feature on a stale reorder without fake delete conflicts or duplicates", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "A"), makeFeature(1, {}, "B")]), "seed");
    sync();

    const staleA = a.read();
    const staleObsA = a.captureObservedFeatureVersions();

    // Bob edits A and syncs into Alice's doc.
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "bob-edited-A" } },
        fs[1],
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 1000 },
    );
    sync();

    // Alice submits a pure reorder [B, A] from her stale snapshot.
    const res = a.writeChanges(
      editFeatures(staleA, (fs) => [fs[1], fs[0]]),
      staleA,
      "local",
      { author: ALICE, observedVersions: staleObsA, now: 2000 },
    );
    assert.equal(res.conflictsDetected, 0);
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    const features = readFeatures(b);
    assert.equal(features.length, 2, "no duplicate feature inserted");
    assert.deepEqual(
      features.map((f) => f.id),
      ["B", "A"],
    );
    assert.equal(features[1].properties.status, "bob-edited-A");
  });

  it("treats an edit after observing an unversioned peer change as sequential without false conflict", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    sync();

    // First tracked edit X -> X1.
    const base0 = a.read();
    const obs0 = a.captureObservedFeatureVersions();
    a.writeChanges(
      editFeatures(base0, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "X1" } },
      ]),
      base0,
      "local",
      { author: ALICE, observedVersions: obs0, now: 1000 },
    );
    sync();

    // Legacy unversioned peer changes X1 -> Y without advancing revision heads.
    const bBase = b.read();
    b.writeChanges(
      editFeatures(bBase, (fs) => [{ ...fs[0], properties: { ...fs[0].properties, status: "Y" } }]),
      bBase,
      "local",
    );
    sync();

    // Alice observes Y (her base IS Y) and sequentially edits Y -> Z.
    const aBaseAfterY = a.read();
    const aObsAfterY = a.captureObservedFeatureVersions();
    assert.equal(
      (aBaseAfterY.layers as LayerRecord[])[0].geojson!.features[0].properties.status,
      "Y",
    );
    const res = a.writeChanges(
      editFeatures(aBaseAfterY, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "Z" } },
      ]),
      aBaseAfterY,
      "local",
      { author: ALICE, observedVersions: aObsAfterY, now: 2000 },
    );
    assert.equal(res.conflictsDetected, 0);
    sync();
    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(b)[0].properties.status, "Z");
  });

  it("promotes an unseen unversioned snapshot-peer edit to a candidate and returns stale on resolution", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "alice" } },
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "bob" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 2000 },
    );
    sync();

    const conflict = a.getFeatureConflicts()[0];
    const observedIds = conflict.versions.map((v) => v.versionId);
    const observedCurrent = conflict.currentFeature;

    // A snapshot-mode peer overwrites the live shared feature independently of the heads.
    a.write(
      editFeatures(a.read(), (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "snapshot-peer" } },
      ]),
      "snapshot",
    );

    const stale = a.resolveFeatureConflict(
      conflict.layerId,
      conflict.featureKey,
      {
        mode: "choose",
        versionId: observedIds[0],
        observedVersionIds: observedIds,
        observedCurrentFeature: observedCurrent,
      },
      ALICE,
      "conflict-resolve",
      3000,
    );
    assert.deepEqual(stale, { resolved: false, reason: "stale" });

    // The snapshot-peer value is now preserved as a 3rd candidate revision.
    const refreshed = a.getFeatureConflicts()[0];
    assert.equal(refreshed.versions.length, 3);
    const snapCandidate = refreshed.versions.find(
      (v) => (v.feature?.properties as Record<string, unknown>)?.status === "snapshot-peer",
    );
    assert.ok(snapCandidate, "unversioned snapshot value was promoted to a selectable candidate");
  });

  it("makes concurrent Keep-both resolutions idempotent across two replicas (2 features, never 3)", () => {
    const { a, b, sync } = makePair();
    a.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    sync();

    const baseA = a.read();
    const obsA = a.captureObservedFeatureVersions();
    const baseB = b.read();
    const obsB = b.captureObservedFeatureVersions();

    a.writeChanges(
      editFeatures(baseA, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Version A" } },
      ]),
      baseA,
      "local",
      { author: ALICE, observedVersions: obsA, now: 1000 },
    );
    b.writeChanges(
      editFeatures(baseB, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, name: "Version B" } },
      ]),
      baseB,
      "local",
      { author: BOB, observedVersions: obsB, now: 2000 },
    );
    sync();

    const conflictA = a.getFeatureConflicts()[0];
    const conflictB = b.getFeatureConflicts()[0];
    const primaryId = conflictA.versions[0].versionId;
    const duplicateId = conflictA.versions[1].versionId;

    // Both Alice and Bob click Keep both concurrently before syncing.
    assert.deepEqual(
      a.resolveFeatureConflict(
        conflictA.layerId,
        conflictA.featureKey,
        { mode: "keep-both", primaryVersionId: primaryId, duplicateVersionId: duplicateId },
        ALICE,
        "conflict-resolve",
        3000,
      ),
      { resolved: true },
    );
    assert.deepEqual(
      b.resolveFeatureConflict(
        conflictB.layerId,
        conflictB.featureKey,
        { mode: "keep-both", primaryVersionId: primaryId, duplicateVersionId: duplicateId },
        BOB,
        "conflict-resolve",
        3100,
      ),
      { resolved: true },
    );
    sync();

    assert.equal(a.getFeatureConflicts().length, 0);
    assert.equal(b.getFeatureConflicts().length, 0);
    assert.equal(readFeatures(a).length, 2, "concurrent keep-both produces 2 features, not 3");
    assert.equal(readFeatures(b).length, 2, "both replicas converge to 2 features");
    assert.deepEqual(
      readFeatures(a).map((f) => f.properties.name),
      ["Version A", "Version B"],
    );
  });

  it("normalizes out-of-range explicit timestamps and sees uncommitted heads inside outer transactions", () => {
    const doc = new ProjectDoc(new Y.Doc());
    doc.write(makeProject([makeFeature(0, {}, "f0")]), "seed");
    const base = doc.read();
    const obs = doc.captureObservedFeatureVersions();

    // Passing out-of-range now = 1e20 must normalize instead of writing an unreadable revision.
    const res = doc.writeChanges(
      editFeatures(base, (fs) => [
        { ...fs[0], properties: { ...fs[0].properties, status: "safe-ts" } },
      ]),
      base,
      "local",
      { author: ALICE, observedVersions: obs, now: 1e20 },
    );
    assert.equal(res.conflictsDetected, 0);
    const afterObs = doc.captureObservedFeatureVersions();
    const key = afterObs.parcels.featureKeys[0];
    assert.equal(afterObs.parcels.featureVersions[key]?.length, 1);

    // Seed a 2-head conflict, warm the cache, then insert a 3rd head inside an open outer transaction.
    const geojson = doc.layers.get("parcels")!.get("geojson") as Y.Map<unknown>;
    doc.doc.transact(() => {
      geojson.set("rev:v-bob", {
        versionId: "v-bob",
        featureKey: key,
        baseVersion: null,
        supersedes: [],
        feature: makeFeature(0, { status: "bob" }, "f0"),
        author: BOB,
        timestamp: 2000,
      });
    }, "remote");
    const twoHeadConflict = doc.getFeatureConflicts()[0];
    const observedTwo = twoHeadConflict.versions.map((v) => v.versionId);

    let inTxResult: { resolved: boolean; reason?: string } | null = null;
    doc.doc.transact(() => {
      geojson.set("rev:v-charlie", {
        versionId: "v-charlie",
        featureKey: key,
        baseVersion: null,
        supersedes: [],
        feature: makeFeature(0, { status: "charlie" }, "f0"),
        author: CHARLIE,
        timestamp: 3000,
      });
      // Inside the same outer transaction (before deep observers flush), resolveFeatureConflict
      // must read the live map and reject the stale 2-head frontier.
      inTxResult = doc.resolveFeatureConflict(
        twoHeadConflict.layerId,
        twoHeadConflict.featureKey,
        { mode: "choose", versionId: observedTwo[0], observedVersionIds: observedTwo },
        ALICE,
        "conflict-resolve",
        1e20,
      );
    }, "outer");
    assert.deepEqual(inTxResult, { resolved: false, reason: "stale" });
  });
});

describe("CollabDocSync feature conflict end-to-end flow (#4184)", () => {
  interface SyncPeer {
    id: string;
    author: FeatureAuthor;
    sync: CollabDocSync;
    project: GeoLibreProject | null;
    conflicts: FeatureConflict[];
    online: boolean;
  }

  class ConflictRelay {
    readonly doc: RelayDoc;
    readonly peers = new Map<string, SyncPeer>();
    rev = 0;

    constructor() {
      this.doc = new RelayDoc({
        storage: memoryStorage(),
        onUpdate: (update, origin) => {
          this.rev += 1;
          for (const msg of docUpdateMessages(update, origin, this.rev, () => "r")) {
            for (const peer of this.peers.values()) {
              if (peer.id !== origin) this.deliver(peer, msg as ServerMessage);
            }
          }
        },
      });
    }

    deliver(peer: SyncPeer, message: ServerMessage): void {
      setImmediate(() => {
        if (peer.online) peer.sync.handle(message);
      });
    }

    receive(peer: SyncPeer, message: ClientMessage): void {
      if (!peer.online) return;
      setImmediate(() => {
        if (message.type === "doc-sync") {
          for (const frame of this.doc.framesFor(message.stateVector, () => "s")!) {
            this.deliver(peer, { type: "doc-update", ...frame, origin: "relay", rev: this.rev });
          }
          this.deliver(peer, {
            type: "doc-synced",
            stateVector: this.doc.stateVector(),
            rev: this.rev,
          });
        } else if (message.type === "doc-update") {
          this.doc.receive(peer.id, message, {
            canEdit: true,
            isHost: peer.id === "alice",
            lockedLayerIds: [],
          });
        }
      });
    }

    join(author: FeatureAuthor, seed: GeoLibreProject | null): SyncPeer {
      const peer: SyncPeer = {
        id: author.clientId,
        author,
        project: seed,
        conflicts: [],
        online: true,
        sync: null as unknown as CollabDocSync,
      };
      peer.sync = new CollabDocSync(crdt, {
        send: (msg) => {
          this.receive(peer, msg);
          return peer.online;
        },
        applyProject: (project) => {
          peer.project = project;
        },
        seedProject: async () => peer.project,
        canEdit: () => true,
        isHost: () => author.clientId === "alice",
        getAuthor: () => author,
        onConflictsChange: (conflicts) => {
          peer.conflicts = conflicts;
        },
        applyDelayMs: 0,
      });
      this.peers.set(peer.id, peer);
      peer.sync.start();
      return peer;
    }
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  it("surfaces offline concurrent feature edits on both peers and synchronizes resolution", async () => {
    const relay = new ConflictRelay();
    const initial = makeProject([
      makeFeature(0, {}, "f0"),
      makeFeature(1, {}, "f1"),
    ]) as unknown as GeoLibreProject;
    const alice = relay.join(ALICE, initial);
    await settle();
    const bob = relay.join(BOB, null);
    await settle();

    // Bob goes offline and both edit f0 concurrently.
    bob.online = false;

    const aliceBase = alice.project!;
    const aliceNext = editFeatures(aliceBase as unknown as ProjectRecord, (fs) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "alice-online" } },
      fs[1],
    ]) as unknown as GeoLibreProject;
    alice.sync.pushLocal(aliceNext, aliceBase);
    alice.project = aliceNext;
    await settle();

    const bobBase = bob.project!;
    const bobNext = editFeatures(bobBase as unknown as ProjectRecord, (fs) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "bob-offline" } },
      fs[1],
    ]) as unknown as GeoLibreProject;
    bob.sync.pushLocal(bobNext, bobBase);
    bob.project = bobNext;

    // Bob reconnects and syncs.
    bob.online = true;
    bob.sync.start();
    await settle();

    assert.equal(alice.conflicts.length, 1);
    assert.equal(bob.conflicts.length, 1);
    const conflict = alice.conflicts[0];
    const bobVersion = conflict.versions.find((v) => v.author.clientId === "bob")!;
    assert.equal(bobVersion.author.displayName, "Bob");
    assert.equal((bobVersion.feature?.properties as Record<string, unknown>).status, "bob-offline");

    // Alice explicitly accepts Bob's version.
    const res = alice.sync.resolveFeatureConflict(conflict.layerId, conflict.featureKey, {
      mode: "choose",
      versionId: bobVersion.versionId,
    });
    assert.deepEqual(res, { resolved: true });
    await settle();

    assert.equal(alice.conflicts.length, 0);
    assert.equal(bob.conflicts.length, 0);
    const aliceFeatures = ((alice.project as unknown as ProjectRecord).layers as LayerRecord[])[0]
      .geojson!.features;
    const bobFeatures = ((bob.project as unknown as ProjectRecord).layers as LayerRecord[])[0]
      .geojson!.features;
    assert.equal(aliceFeatures[0].properties.status, "bob-offline");
    assert.equal(bobFeatures[0].properties.status, "bob-offline");

    alice.sync.destroy();
    bob.sync.destroy();
  });

  it("preserves a stale-base local edit as a conflict when a peer update arrived while local edit was pending", async () => {
    const relay = new ConflictRelay();
    const initial = makeProject([makeFeature(0, {}, "f0")]) as unknown as GeoLibreProject;
    const alice = relay.join(ALICE, initial);
    await settle();
    const bob = relay.join(BOB, null);
    await settle();

    // Alice starts editing locally from her current snapshot before Bob's update lands in her store.
    const aliceStaleBase = alice.project!;
    let alicePending = true;
    const alicePendingPeer: SyncPeer = {
      id: "alice-pending",
      author: ALICE,
      project: aliceStaleBase,
      conflicts: [],
      online: true,
      sync: null as unknown as CollabDocSync,
    };
    alicePendingPeer.sync = new CollabDocSync(crdt, {
      send: (msg) => {
        relay.receive(alicePendingPeer, msg);
        return true;
      },
      applyProject: (project) => {
        alicePendingPeer.project = project;
      },
      seedProject: async () => alicePendingPeer.project,
      canEdit: () => true,
      isHost: () => false,
      isLocalPending: () => alicePending,
      getAuthor: () => ALICE,
      onConflictsChange: (conflicts) => {
        alicePendingPeer.conflicts = conflicts;
      },
      applyDelayMs: 0,
    });
    relay.peers.set(alicePendingPeer.id, alicePendingPeer);
    alicePendingPeer.sync.start();
    await settle();

    // Bob edits f0 and relays it; alicePendingPeer's Yjs doc receives it while her local edit is pending.
    const bobBase = bob.project!;
    const bobNext = editFeatures(bobBase as unknown as ProjectRecord, (fs) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "bob-first" } },
    ]) as unknown as GeoLibreProject;
    bob.sync.pushLocal(bobNext, bobBase);
    bob.project = bobNext;
    await settle();

    // Now Alice's debounced local edit flushes against her stale base.
    const aliceNext = editFeatures(aliceStaleBase as unknown as ProjectRecord, (fs) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "alice-debounced" } },
    ]) as unknown as GeoLibreProject;
    alicePendingPeer.sync.pushLocal(aliceNext, aliceStaleBase);
    alicePending = false;
    await settle();

    assert.equal(alicePendingPeer.conflicts.length, 1);
    assert.equal(bob.conflicts.length, 1);
    // Shared value stays Bob's until explicitly resolved.
    const currentStatus = (
      (alicePendingPeer.project as unknown as ProjectRecord).layers as LayerRecord[]
    )[0].geojson!.features[0].properties.status;
    assert.equal(currentStatus, "bob-first");

    alice.sync.destroy();
    bob.sync.destroy();
    alicePendingPeer.sync.destroy();
  });

  it("refreshes conflicts when layerName changes and refuses resolution without an author", async () => {
    const relay = new ConflictRelay();
    const initial = makeProject([makeFeature(0, {}, "f0")]) as unknown as GeoLibreProject;
    const alice = relay.join(ALICE, initial);
    await settle();
    const bob = relay.join(BOB, null);
    await settle();

    bob.online = false;
    const aliceBase = alice.project!;
    const aliceNext = editFeatures(aliceBase as unknown as ProjectRecord, (fs) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "alice-v" } },
    ]) as unknown as GeoLibreProject;
    alice.sync.pushLocal(aliceNext, aliceBase);
    alice.project = aliceNext;
    await settle();

    const bobBase = bob.project!;
    const bobNext = editFeatures(bobBase as unknown as ProjectRecord, (fs) => [
      { ...fs[0], properties: { ...fs[0].properties, status: "bob-v" } },
    ]) as unknown as GeoLibreProject;
    bob.sync.pushLocal(bobNext, bobBase);
    bob.project = bobNext;

    bob.online = true;
    bob.sync.start();
    await settle();

    assert.equal(alice.conflicts.length, 1);
    assert.equal(alice.conflicts[0].layerName, "Parcels");

    // Rename the layer while the conflict is active; onConflictsChange must fire with the new name.
    const renamedBase = alice.project!;
    const renamedNext = {
      ...(renamedBase as unknown as ProjectRecord),
      layers: ((renamedBase as unknown as ProjectRecord).layers as LayerRecord[]).map((l) =>
        l.id === "parcels" ? { ...l, name: "Renamed Parcels" } : l,
      ),
    } as unknown as GeoLibreProject;
    alice.sync.pushLocal(renamedNext, renamedBase);
    await settle();

    assert.equal(alice.conflicts[0].layerName, "Renamed Parcels");
    assert.equal(bob.conflicts[0].layerName, "Renamed Parcels");

    // A CollabDocSync without an author must refuse conflict resolution cleanly.
    const noAuthorSync = new CollabDocSync(crdt, {
      send: () => true,
      applyProject: () => {},
      seedProject: async () => null,
      canEdit: () => true,
      isHost: () => false,
      getAuthor: () => null,
      applyDelayMs: 0,
    });
    assert.deepEqual(
      noAuthorSync.resolveFeatureConflict("parcels", alice.conflicts[0].featureKey, {
        mode: "choose",
        versionId: alice.conflicts[0].versions[0].versionId,
      }),
      { resolved: false, reason: "invalid-choice" },
    );

    noAuthorSync.destroy();
    alice.sync.destroy();
    bob.sync.destroy();
  });
});

describe("collab-feature-conflicts presentation helpers", () => {
  it("formats labels, geometry summaries, property diffs, bounds, and timestamps", () => {
    const conflict: FeatureConflict = {
      id: "parcels:k1",
      layerId: "parcels",
      layerName: "Parcels",
      featureKey: "k1",
      featureId: "p-42",
      currentFeature: null,
      versions: [
        {
          versionId: "v1",
          featureKey: "k1",
          baseVersion: null,
          supersedes: [],
          feature: {
            type: "Feature",
            id: "p-42",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-84, 35],
                  [-83, 35],
                  [-83, 36],
                  [-84, 36],
                  [-84, 35],
                ],
              ],
            },
            properties: { name: "Oak Lot", zoning: "R1", notes: "a".repeat(90) },
          },
          author: ALICE,
          timestamp: 1_700_000_000_000,
        },
        {
          versionId: "v2",
          featureKey: "k1",
          baseVersion: null,
          supersedes: [],
          feature: {
            type: "Feature",
            id: "p-42",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-84, 35],
                  [-82, 35],
                  [-82, 36],
                  [-84, 36],
                  [-84, 35],
                ],
              ],
            },
            properties: { name: "Oak Lot", zoning: "C2", area: 420 },
          },
          author: BOB,
          timestamp: 1_700_000_005_000,
        },
      ],
    };

    assert.equal(getFeatureConflictLabel(conflict), "Oak Lot");
    assert.equal(
      getFeatureConflictLabel({
        ...conflict,
        versions: conflict.versions.map((v) => ({
          ...v,
          feature: { ...v.feature!, properties: {} },
        })),
      }),
      "#p-42",
    );
    assert.equal(
      getFeatureConflictLabel({
        ...conflict,
        featureId: null,
        featureKey: "long-client-nonce-key-1234",
        versions: [],
      }),
      "#key-1234",
    );

    assert.deepEqual(summarizeFeatureGeometry(conflict.versions[0].feature), {
      type: "Polygon",
      vertexCount: 5,
    });
    assert.deepEqual(summarizeFeatureGeometry(null), { type: null, vertexCount: 0 });
    assert.deepEqual(
      summarizeFeatureGeometry({
        type: "Feature",
        geometry: {
          type: "GeometryCollection",
          geometries: [
            { type: "Point", coordinates: [0, 0] },
            {
              type: "LineString",
              coordinates: [
                [1, 1],
                [2, 2],
              ],
            },
          ],
        },
        properties: {},
      }),
      { type: "GeometryCollection", vertexCount: 3 },
    );

    const diff = computeFeatureVersionComparison(conflict.versions);
    assert.equal(diff.geometryChanged, true);
    assert.deepEqual(diff.changedPropertyKeys, ["area", "notes", "zoning"]);

    assert.equal(formatPropertyPreview(null), "-");
    assert.equal(formatPropertyPreview(42), "42");
    assert.equal(formatPropertyPreview({ a: 1 }), '{"a":1}');
    const truncated = formatPropertyPreview("a".repeat(90), 20);
    assert.equal(truncated.length, 20);
    assert.equal(truncated.endsWith("…"), true);

    assert.deepEqual(computeConflictBounds(conflict), [-84, 35, -82, 36]);
    assert.equal(
      computeConflictBounds({
        ...conflict,
        currentFeature: null,
        versions: [
          {
            ...conflict.versions[0],
            feature: {
              type: "Feature",
              geometry: { type: "Point", coordinates: [999, 1000] },
              properties: {},
            },
          },
        ],
      }),
      null,
      "out-of-range coordinates are ignored",
    );
    assert.equal(computeConflictBounds({ ...conflict, versions: [], currentFeature: null }), null);

    assert.ok(formatConflictTimestamp(1_700_000_000_000, "en-US").length > 0);
    assert.equal(formatConflictTimestamp(Number.NaN, "en-US"), "");
    assert.equal(formatConflictTimestamp(1e20, "en-US"), "");
    assert.equal(formatConflictIsoTimestamp(1e20), undefined);
    assert.equal(formatConflictIsoTimestamp(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
  });
});
