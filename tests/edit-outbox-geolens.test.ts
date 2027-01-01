import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreLayer } from "@geolibre/core";
import {
  captureFeatureBaseline,
  fetchDatasetFeature,
  type GeoLensFeatureBaseline,
  type GeoLensFetch,
} from "@geolibre/plugins/geolens-api";
import type { Feature, FeatureCollection } from "geojson";
import {
  applyConflictResolutions,
  EditSyncWaitingError,
  syncOutboxEntry,
  type OutboxEntry,
} from "../apps/geolibre-desktop/src/lib/edit-sync/edit-outbox";
import {
  buildGeoLensChangeSet,
  createGeoLensSyncAdapter,
  geolensFingerprint,
  geolensOutboxId,
  geolensOutboxTarget,
  reconcileGeoLensLayerAfterSync,
  withGeoLensLocalIds,
} from "../apps/geolibre-desktop/src/lib/edit-sync/geolens-edit-sync";

const BASE = "https://geolens.example.com";
const DATASET = "ds-1";

function building(gid: number, height: number): Feature {
  return {
    type: "Feature",
    id: gid,
    geometry: { type: "Point", coordinates: [gid, 0] },
    properties: { id: null, height },
  };
}

/**
 * A fake GeoLens server: OGC items (paged list and single item, 404 when
 * missing) plus the per-feature POST/PUT/PATCH/DELETE editing endpoints.
 */
class FakeGeoLens {
  rows = new Map<number, Feature>();
  nextGid = 900;
  calls: string[] = [];
  /** The body of every write, in order. */
  bodies: unknown[] = [];
  offline = false;
  refuse = new Set<number>();
  /** Drop the answer of the next write after applying it. */
  loseNext = false;

  fetch: GeoLensFetch = async (url, init) => {
    if (this.offline) throw new TypeError("Failed to fetch");
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    this.calls.push(`${method} ${path}`);
    const json = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    let m = /\/api\/collections\/[^/]+\/items\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const row = this.rows.get(Number(m[1]));
      return row
        ? json(200, { ...structuredClone(row), links: [] })
        : json(404, { title: "Not Found" });
    }
    if (/\/items$/.test(path)) {
      return json(200, { type: "FeatureCollection", features: [...this.rows.values()], links: [] });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.bodies.push(body);
    let result;
    if (method === "POST") {
      const gid = this.nextGid++;
      this.rows.set(gid, {
        type: "Feature",
        id: gid,
        geometry: body.geometry,
        properties: body.properties,
      });
      result = json(201, { id: gid });
    } else {
      m = /\/features\/(\d+)$/.exec(path);
      const gid = Number(m![1]);
      if (this.refuse.has(gid)) return json(422, { detail: "height must be positive" });
      if (method === "DELETE") this.rows.delete(gid);
      else {
        const prior = this.rows.get(gid)!;
        this.rows.set(gid, {
          ...prior,
          geometry: body.geometry ?? prior.geometry,
          properties:
            method === "PUT" ? body.properties : { ...prior.properties, ...body.properties },
        });
      }
      result = json(200, {});
    }
    if (this.loseNext) {
      this.loseNext = false;
      throw new TypeError("network connection was lost");
    }
    return result;
  };

  connection(apiKey: string | null = "key") {
    return { client: { baseUrl: BASE, apiKey: apiKey ?? undefined }, fetchImpl: this.fetch };
  }
}

function seed(): {
  server: FakeGeoLens;
  loaded: FeatureCollection;
  baseline: GeoLensFeatureBaseline;
} {
  const server = new FakeGeoLens();
  for (let gid = 1; gid <= 3; gid++) server.rows.set(gid, building(gid, gid * 10));
  const loaded: FeatureCollection = {
    type: "FeatureCollection",
    features: [...server.rows.values()].map((f) => structuredClone(f)),
  };
  return { server, loaded, baseline: captureFeatureBaseline(loaded) };
}

function entryFor(features: Feature[], baseline: GeoLensFeatureBaseline): OutboxEntry {
  const target = geolensOutboxTarget(BASE, DATASET, baseline, 1000);
  const collection = withGeoLensLocalIds({ type: "FeatureCollection", features });
  return {
    id: geolensOutboxId(target, "geolens-layer"),
    backend: "geolens",
    target,
    targetLabel: "Buildings",
    layerId: "geolens-layer",
    layerName: "Buildings",
    ops: buildGeoLensChangeSet(collection, baseline),
    status: "pending",
    conflicts: [],
    attempts: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("GeoLens change sets", () => {
  it("treats null and missing attributes alike, like the plugin's own diff", () => {
    const { loaded, baseline } = seed();
    // An editor round trip drops null keys; that is not an edit.
    const roundTripped = loaded.features.map((f) => ({
      ...f,
      properties: { height: f.properties!.height },
    }));
    assert.deepEqual(
      buildGeoLensChangeSet({ type: "FeatureCollection", features: roundTripped }, baseline),
      [],
    );
  });

  it("gives new features a local id that is not a gid", () => {
    const fc = withGeoLensLocalIds({
      type: "FeatureCollection",
      features: [building(1, 1), { type: "Feature", geometry: null as never, properties: {} }],
    });
    assert.equal(fc.features[0].id, 1);
    assert.match(String(fc.features[1].id), /^geolens-new-/);
    assert.equal(withGeoLensLocalIds(fc), fc);
  });
});

describe("GeoLens sync adapter", () => {
  it("writes updates, inserts, and deletes one request per feature", async () => {
    const { server, baseline } = seed();
    const entry = entryFor(
      [building(1, 99), building(2, 20), { ...building(0, 5), id: undefined }],
      baseline,
    );
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(outcome.kind, "synced");
    assert.deepEqual([outcome.inserted, outcome.updated, outcome.deleted], [1, 1, 1]);
    assert.equal(server.rows.get(1)!.properties!.height, 99);
    assert.equal(server.rows.has(3), false);
    assert.equal(server.rows.get(900)!.properties!.height, 5);
    assert.ok(server.calls.includes("PATCH /api/datasets/ds-1/features/1"));
    assert.deepEqual(server.bodies[0], { properties: { height: 99 } });
  });

  it("holds a feature edited on the server as a conflict and resolves keep theirs", async () => {
    const { server, baseline } = seed();
    const entry = entryFor([building(1, 11), building(2, 22), building(3, 30)], baseline);
    server.rows.set(1, building(1, 1234));
    const adapter = createGeoLensSyncAdapter(entry, server.connection());
    const first = await syncOutboxEntry(entry, adapter);
    assert.equal(first.kind, "conflict");
    assert.equal(server.rows.get(2)!.properties!.height, 22);
    assert.equal(first.entry!.conflicts[0].theirs!.properties!.height, 1234);
    const resolved = applyConflictResolutions(
      first.entry!,
      new Map([[first.entry!.ops[0].id, "theirs" as const]]),
    );
    const second = await syncOutboxEntry(resolved, adapter);
    assert.equal(second.kind, "synced");
    assert.deepEqual(second.theirsKeys, ["1"]);
    assert.equal(server.rows.get(1)!.properties!.height, 1234);
  });

  it("sends no request for a feature that only lost its geometry", async () => {
    const { server, baseline } = seed();
    const lost = { ...building(1, 10), geometry: null as never };
    const entry = entryFor([lost, building(2, 25), building(3, 30)], baseline);
    assert.equal(entry.ops.length, 2);
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    // GeoLens refuses an empty update, which would leave the feature queued.
    assert.equal(outcome.kind, "synced");
    assert.deepEqual(server.bodies, [{ properties: { height: 25 } }]);
    assert.deepEqual(server.rows.get(1), building(1, 10));
  });

  it("dedupes an insert whose answer was lost and keeps refused features queued", async () => {
    const { server, baseline } = seed();
    const entry = entryFor(
      [building(1, 10), building(2, 25), building(3, 30), { ...building(0, 7), id: undefined }],
      baseline,
    );
    const adapter = createGeoLensSyncAdapter(entry, server.connection());
    server.refuse.add(2);
    // Updates run first: feature 2 is refused, then the insert's answer is lost.
    const fetchImpl = server.fetch;
    server.fetch = async (url, init) => {
      if (init?.method === "POST") server.loseNext = true;
      return fetchImpl(url, init);
    };
    const lostAdapter = createGeoLensSyncAdapter(entry, server.connection());
    const lost = await syncOutboxEntry(entry, lostAdapter);
    assert.equal(lost.kind, "offline");
    assert.equal(server.rows.size, 4);
    server.fetch = fetchImpl;
    const retry = await syncOutboxEntry(lost.entry!, adapter);
    assert.equal(retry.kind, "error");
    assert.equal(retry.alreadyApplied, 1);
    assert.equal(server.rows.size, 4, "the insert must not land twice");
    assert.equal(retry.insertedKeys.size, 1, "the found row's gid is reported");
    assert.match(retry.entry!.ops[0].error!, /height must be positive/);
  });

  it("recognises a landed insert although GeoLens stores 6 decimals", async () => {
    const { server, baseline } = seed();
    const precise = {
      type: "Feature",
      geometry: { type: "Point", coordinates: [-115.2075791234, 36.1191264321] },
      properties: { id: null, height: 3 },
    } as Feature;
    const entry = entryFor([building(1, 10), building(2, 20), building(3, 30), precise], baseline);
    const fetchImpl = server.fetch;
    server.fetch = async (url, init) => {
      if (init?.method === "POST") {
        // Store the way GeoLens serves it, then lose the answer.
        const body = JSON.parse(String(init.body));
        body.geometry.coordinates = body.geometry.coordinates.map(
          (v: number) => Math.round(v * 1e6) / 1e6,
        );
        server.loseNext = true;
        return fetchImpl(url, { ...init, body: JSON.stringify(body) });
      }
      return fetchImpl(url, init);
    };
    const lost = await syncOutboxEntry(entry, createGeoLensSyncAdapter(entry, server.connection()));
    assert.equal(lost.kind, "offline");
    server.fetch = fetchImpl;
    const retry = await syncOutboxEntry(
      lost.entry!,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(retry.kind, "synced");
    assert.equal(server.rows.size, 4, "no second insert");
  });

  it("waits without a signed-in connection and queues while offline", async () => {
    const { server, baseline } = seed();
    const entry = entryFor([building(1, 15), building(2, 20), building(3, 30)], baseline);
    assert.throws(() => createGeoLensSyncAdapter(entry, undefined), EditSyncWaitingError);
    assert.throws(
      () => createGeoLensSyncAdapter(entry, server.connection(null)),
      EditSyncWaitingError,
    );
    server.offline = true;
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(outcome.kind, "offline");
  });

  it("reads one item and reports a missing one as null", async () => {
    const { server } = seed();
    const client = server.connection().client;
    assert.equal((await fetchDatasetFeature(client, DATASET, 2, server.fetch))!.id, 2);
    assert.equal(await fetchDatasetFeature(client, DATASET, 77, server.fetch), null);
  });
});

describe("GeoLens columns added after the layer was loaded", () => {
  function addStatusColumn(server: FakeGeoLens): void {
    for (const row of server.rows.values()) row.properties!.status = "checked";
  }
  const moved = (gid: number, height: number | null): Feature => ({
    ...building(gid, 0),
    geometry: { type: "Point", coordinates: [gid, 5] },
    properties: { id: null, height },
  });

  it("syncs only the edits and leaves the new column alone", async () => {
    const { server, baseline } = seed();
    const cleared = { ...building(2, 0), properties: { id: null, height: null } };
    const entry = entryFor([building(1, 99), cleared, moved(3, 30)], baseline);
    addStatusColumn(server);
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(outcome.kind, "synced", "a new column is not a conflict");
    assert.deepEqual(server.bodies, [
      { properties: { height: 99 } },
      { properties: { height: null } },
      { geometry: { type: "Point", coordinates: [3, 5] } },
    ]);
    for (const row of server.rows.values()) assert.equal(row.properties!.status, "checked");
  });

  it("queues nothing for a column only the baseline has", () => {
    const { server, loaded } = seed();
    addStatusColumn(server);
    // A refresh and an undo leave the layer older than its baseline.
    const baseline = captureFeatureBaseline({
      type: "FeatureCollection",
      features: [...server.rows.values()],
    });
    assert.deepEqual(buildGeoLensChangeSet(loaded, baseline), []);
  });

  it("still holds a changed value as a conflict, and keep mine spares the new column", async () => {
    const { server, baseline } = seed();
    const entry = entryFor([building(1, 11), building(2, 20), building(3, 30)], baseline);
    server.rows.set(1, building(1, 1234));
    addStatusColumn(server);
    const adapter = createGeoLensSyncAdapter(entry, server.connection());
    const first = await syncOutboxEntry(entry, adapter);
    assert.equal(first.kind, "conflict");
    assert.deepEqual(first.entry!.conflicts[0].theirs!.properties, { id: null, height: 1234 });
    const resolved = applyConflictResolutions(
      first.entry!,
      new Map([[first.entry!.ops[0].id, "mine" as const]]),
    );
    assert.equal((await syncOutboxEntry(resolved, adapter)).kind, "synced");
    assert.deepEqual(server.rows.get(1)!.properties, { id: null, height: 11, status: "checked" });
  });

  it("never clears a missing attribute for an update queued by an older version", async () => {
    const { server, loaded } = seed();
    addStatusColumn(server);
    // An older version read the baseline back with the new column in it, so it
    // queued feature 2 although nobody edited it.
    const baseline = captureFeatureBaseline({
      type: "FeatureCollection",
      features: [...server.rows.values()],
    });
    const entry = entryFor([building(1, 99), building(2, 99), moved(3, null)], baseline);
    entry.ops.forEach((op, index) => {
      op.baseFingerprint = geolensFingerprint(server.rows.get(index + 1)!);
    });
    entry.ops[1].feature = loaded.features[1];
    entry.ops[1].mineFingerprint = geolensFingerprint(loaded.features[1]);
    const adapter = createGeoLensSyncAdapter(entry, server.connection());
    const first = await syncOutboxEntry(entry, adapter);
    assert.equal(first.alreadyApplied, 1, "the unedited feature is settled without a write");
    // The recorded base holds the new column, so the real edits are reviewed.
    assert.equal(first.kind, "conflict");
    const resolved = applyConflictResolutions(
      first.entry!,
      new Map(first.entry!.ops.map((op) => [op.id, "mine" as const])),
    );
    assert.equal((await syncOutboxEntry(resolved, adapter)).kind, "synced");
    assert.deepEqual(server.bodies, [
      { properties: { height: 99 } },
      { geometry: { type: "Point", coordinates: [3, 5] }, properties: { height: null } },
    ]);
    for (const row of server.rows.values()) assert.equal(row.properties!.status, "checked");
  });
});

describe("GeoLens reads in parallel", () => {
  /** A server of `count` rows that answers item reads late, the first ones last. */
  function slowServer(count: number) {
    const server = new FakeGeoLens();
    for (let gid = 1; gid <= count; gid++) server.rows.set(gid, building(gid, gid * 10));
    const loaded = [...server.rows.values()].map((f) => structuredClone(f));
    const load = { reads: 0, peakReads: 0, writes: 0, peakWrites: 0 };
    const answer = server.fetch;
    server.fetch = async (url, init) => {
      const read = (init?.method ?? "GET") === "GET";
      const gid = Number(url.split("/").pop());
      if (read) load.peakReads = Math.max(load.peakReads, ++load.reads);
      else load.peakWrites = Math.max(load.peakWrites, ++load.writes);
      try {
        await new Promise((resolve) => setTimeout(resolve, read ? 2 * (count - gid) : 1));
        return await answer(url, init);
      } finally {
        if (read) load.reads -= 1;
        else load.writes -= 1;
      }
    };
    return { server, load, baseline: captureFeatureBaseline(fc(loaded)) };
  }
  const fc = (features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features });

  it("reads several features at once, in order, and still writes one at a time", async () => {
    const { server, load, baseline } = slowServer(20);
    const edited = Array.from({ length: 20 }, (_, i) => building(i + 1, 1000 + i));
    const entry = entryFor(edited, baseline);
    const adapter = createGeoLensSyncAdapter(entry, server.connection());
    const keys = entry.ops.map((op) => op.key!);
    const { byKey } = await adapter.fetchRemote(entry, keys, []);
    assert.deepEqual([...byKey.keys()], keys);
    for (const [key, theirs] of byKey) assert.equal(theirs!.properties!.height, Number(key) * 10);
    assert.equal(load.peakReads, 6);

    const outcome = await syncOutboxEntry(entry, adapter);
    assert.equal(outcome.entry, null);
    assert.equal(server.rows.get(20)!.properties!.height, 1019);
    assert.equal(load.peakWrites, 1);
  });

  it("brings kept-theirs features back in order and leaves an unread one alone", async () => {
    const { server, load, baseline } = slowServer(10);
    // All ten were deleted here; the server's versions are kept.
    const entry = entryFor([], baseline);
    const keys = entry.ops.map((op) => op.key!);
    const answer = server.fetch;
    server.fetch = async (url, init) => {
      const result = await answer(url, init);
      return url.endsWith("/4") ? { ok: false, status: 500, json: async () => ({}) } : result;
    };
    server.rows.set(5, building(5, 555));
    let layer = {
      id: "geolens-layer",
      geojson: fc([]),
      metadata: {},
    } as unknown as GeoLibreLayer;
    let base = baseline;
    await reconcileGeoLensLayerAfterSync(
      entry,
      {
        kind: "synced",
        entry: null,
        inserted: 0,
        updated: 0,
        deleted: 0,
        alreadyApplied: 0,
        keptTheirs: keys.length,
        insertedKeys: new Map(),
        touchedKeys: [],
        theirsKeys: keys,
      },
      {
        getLayer: () => layer,
        updateLayer: (_id, patch) => {
          layer = { ...layer, ...patch } as GeoLibreLayer;
        },
        getBaseline: () => base,
        setBaseline: (_id, next) => {
          base = next;
        },
        connection: server.connection(),
      },
    );
    assert.deepEqual(
      layer.geojson!.features.map((f) => f.id),
      [1, 2, 3, 5, 6, 7, 8, 9, 10],
    );
    assert.equal(base.get("5")!.properties.height, 555);
    assert.equal(base.get("4")!.properties.height, 40, "the unread one keeps its old base");
    assert.equal(load.peakReads, 6);
  });
});

describe("reconcileGeoLensLayerAfterSync", () => {
  it("stamps gids, applies kept-theirs versions, and re-bases settled features", async () => {
    const { server, baseline } = seed();
    const drawn = { ...building(0, 7), id: undefined };
    const features = withGeoLensLocalIds({
      type: "FeatureCollection",
      features: [building(1, 11), building(2, 22), building(3, 30), drawn],
    }).features;
    const entry = entryFor(features, baseline);
    // entryFor re-stamps ids, so give the layer the ids the ops carry.
    const insertOp = entry.ops.find((op) => op.kind === "insert")!;
    features[3] = insertOp.feature!;
    server.rows.set(1, building(1, 500));
    const adapter = createGeoLensSyncAdapter(entry, server.connection());
    const first = await syncOutboxEntry(entry, adapter);
    const resolved = applyConflictResolutions(
      first.entry!,
      new Map([[first.entry!.ops[0].id, "theirs" as const]]),
    );
    const second = await syncOutboxEntry(resolved, adapter);
    let layer = {
      id: "geolens-layer",
      geojson: { type: "FeatureCollection", features },
      metadata: {},
    } as unknown as GeoLibreLayer;
    let base = baseline;
    // Reconcile the first pass (insert + update) then the keep-theirs pass.
    for (const [before, outcome] of [
      [entry, first],
      [resolved, second],
    ] as const) {
      await reconcileGeoLensLayerAfterSync(before, outcome, {
        getLayer: () => layer,
        updateLayer: (_id, patch) => {
          layer = { ...layer, ...patch } as GeoLibreLayer;
        },
        getBaseline: () => base,
        setBaseline: (_id, next) => {
          base = next;
        },
        connection: server.connection(),
      });
    }
    const heights = new Map(layer.geojson!.features.map((f) => [f.id, f.properties!.height]));
    assert.equal(heights.get(900), 7, "the drawn feature carries its new gid");
    assert.equal(heights.get(1), 500, "kept theirs shows the server version");
    assert.equal(base.get("2")!.properties.height, 22);
    assert.equal(base.get("1")!.properties.height, 500);
    assert.equal(base.get("900")!.properties.height, 7);
    assert.equal(buildGeoLensChangeSet(layer.geojson!, base).length, 0, "nothing left to save");
  });
});

describe("GeoLens identity guards", () => {
  it("gives a copied feature its own local id and settles a missing gid as unknown", async () => {
    const fc = withGeoLensLocalIds({
      type: "FeatureCollection",
      features: [building(1, 10), building(1, 10)],
    });
    assert.equal(fc.features[0].id, 1);
    assert.match(String(fc.features[1].id), /^geolens-new-/);

    const { server, baseline } = seed();
    const entry = entryFor(
      [building(1, 10), building(2, 20), building(3, 30), { ...building(0, 4), id: undefined }],
      baseline,
    );
    const fetchImpl = server.fetch;
    server.fetch = async (url, init) => {
      const res = await fetchImpl(url, init);
      // A POST answer without a usable id.
      return init?.method === "POST" ? { ...res, json: async () => ({}) } : res;
    };
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(outcome.kind, "offline");
    assert.equal(outcome.entry!.ops[0].maybeApplied, true);
  });
});

describe("GeoLens run-level stops", () => {
  it("keeps inserts that landed before a rate limit and retries the rest", async () => {
    const { server, baseline } = seed();
    const first = {
      ...building(0, 4),
      id: undefined,
      geometry: { type: "Point" as const, coordinates: [40, 0] },
    };
    const second = {
      ...building(0, 5),
      id: undefined,
      geometry: { type: "Point" as const, coordinates: [50, 0] },
    };
    const entry = entryFor(
      [building(1, 10), building(2, 20), building(3, 30), first, second],
      baseline,
    );
    let posts = 0;
    const fetchImpl = server.fetch;
    server.fetch = async (url, init) => {
      if (init?.method === "POST" && ++posts === 2) {
        return { ok: false, status: 429, json: async () => ({ detail: "slow down" }) };
      }
      return fetchImpl(url, init);
    };
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(outcome.kind, "offline");
    assert.equal(outcome.inserted, 1, "the first insert is settled");
    assert.equal(outcome.insertedKeys.size, 1);
    assert.equal(outcome.entry!.ops.length, 1, "only the rate-limited insert stays queued");
    assert.ok(outcome.entry!.nextAttemptAt);
  });

  it("retries a rate-limited read instead of failing the entry", async () => {
    const { server, baseline } = seed();
    const entry = entryFor([building(1, 99), building(2, 20), building(3, 30)], baseline);
    const fetchImpl = server.fetch;
    server.fetch = async (url, init) =>
      (init?.method ?? "GET") === "GET"
        ? { ok: false, status: 429, json: async () => ({}) }
        : fetchImpl(url, init);
    const outcome = await syncOutboxEntry(
      entry,
      createGeoLensSyncAdapter(entry, server.connection()),
    );
    assert.equal(outcome.kind, "offline");
  });

  it("gives a copied new feature its own local id", () => {
    const drawn = { ...building(0, 1), id: "geolens-new-a" };
    const fc = withGeoLensLocalIds({ type: "FeatureCollection", features: [drawn, { ...drawn }] });
    assert.equal(fc.features[0].id, "geolens-new-a");
    assert.notEqual(fc.features[1].id, "geolens-new-a");
  });
});
