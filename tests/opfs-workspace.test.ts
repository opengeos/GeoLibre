import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearOpfsCache,
  createOpfsByteRangeCache,
  deleteOpfsCacheEntry,
  flushManifest,
  formatStorageBytes,
  getOpfsCacheEntry,
  listOpfsCacheEntries,
  pruneOpfsCacheToBudget,
  putOpfsCacheEntry,
  sanitizeOpfsKey,
  summarizeOpfsWorkspace,
  type OpfsDirectoryLike,
  type OpfsFileHandleLike,
} from "../apps/geolibre-desktop/src/lib/opfs-workspace";
import {
  SLIMSAM_DECODER_URL,
  fetchSegmentModel,
  segmentModelOpfsKey,
} from "../apps/geolibre-desktop/src/lib/segment-models";
import {
  createCachedCogRangeClient,
  parseHttpByteRangeHeader,
  setByteRangeCache,
} from "../packages/map/src/range-cache";
import { remotePMTilesArchive } from "../packages/map/src/pmtiles-layer";

/** Minimal in-memory OPFS directory mock with write-count and overlap instrumentation. */
class MemoryFileHandle implements OpfsFileHandleLike {
  readonly kind = "file" as const;
  private bytes = new Uint8Array(0);
  private modified = Date.now();
  writeCloseCount = 0;
  activeWriters = 0;
  maxConcurrentWriters = 0;
  writeDelayMs = 0;

  constructor(readonly name: string) {}

  async getFile() {
    const copy = this.bytes.slice();
    return {
      size: copy.byteLength,
      lastModified: this.modified,
      arrayBuffer: async () => copy.buffer,
      text: async () => new TextDecoder().decode(copy),
    };
  }

  async createWritable() {
    this.activeWriters += 1;
    if (this.activeWriters > this.maxConcurrentWriters) {
      this.maxConcurrentWriters = this.activeWriters;
    }
    const chunks: Uint8Array[] = [];
    return {
      write: async (data: Uint8Array | ArrayBuffer | string) => {
        if (this.writeDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.writeDelayMs));
        }
        if (typeof data === "string") {
          chunks.push(new TextEncoder().encode(data));
        } else if (data instanceof Uint8Array) {
          chunks.push(data.slice());
        } else {
          chunks.push(new Uint8Array(data.slice(0)));
        }
      },
      close: async () => {
        try {
          const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          this.bytes = merged;
          this.modified = Date.now();
          this.writeCloseCount += 1;
        } finally {
          this.activeWriters = Math.max(0, this.activeWriters - 1);
        }
      },
    };
  }
}

class MemoryDirectory implements OpfsDirectoryLike {
  readonly kind = "directory" as const;
  readonly dirs = new Map<string, MemoryDirectory>();
  readonly files = new Map<string, MemoryFileHandle>();
  defaultWriteDelayMs = 0;

  constructor(readonly name: string) {}

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsDirectoryLike> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw new Error(`Directory not found: ${name}`);
      dir = new MemoryDirectory(name);
      dir.defaultWriteDelayMs = this.defaultWriteDelayMs;
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw new Error(`File not found: ${name}`);
      file = new MemoryFileHandle(name);
      file.writeDelayMs = this.defaultWriteDelayMs;
      this.files.set(name, file);
    }
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) {
      throw new Error(`Entry not found: ${name}`);
    }
  }

  async *entries(): AsyncIterableIterator<[string, OpfsFileHandleLike | OpfsDirectoryLike]> {
    for (const [name, file] of this.files.entries()) yield [name, file];
    for (const [name, dir] of this.dirs.entries()) yield [name, dir];
  }
}

describe("opfs-workspace", () => {
  it("sanitizes keys, preserves distinct special/long key identities, and blocks traversal or prototype keys", () => {
    assert.equal(sanitizeOpfsKey("roads_2026.parquet"), "roads_2026.parquet");
    assert.notEqual(sanitizeOpfsKey("a b.pbf"), sanitizeOpfsKey("a_b.pbf"));
    const longPrefix = "x".repeat(170);
    assert.notEqual(sanitizeOpfsKey(`${longPrefix}1`), sanitizeOpfsKey(`${longPrefix}2`));

    assert.throws(() => sanitizeOpfsKey(""), /empty/i);
    assert.throws(() => sanitizeOpfsKey("../secret"), /Invalid OPFS/i);
    assert.throws(() => sanitizeOpfsKey("a/b"), /Invalid OPFS/i);
    assert.throws(() => sanitizeOpfsKey(".manifest.json"), /Reserved/i);
    assert.throws(() => sanitizeOpfsKey("__proto__"), /Reserved/i);
  });

  it("stores, retrieves, handles concurrent puts, summarizes, prunes by LRU, and clears entries", async () => {
    const root = new MemoryDirectory("root");
    const a = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); // 10 B
    const b = new Uint8Array(20).fill(7); // 20 B
    const c = new Uint8Array(15).fill(9); // 15 B

    await Promise.all([
      putOpfsCacheEntry("datasets", "cities.fgb", a, { now: 1000, root }),
      putOpfsCacheEntry("tiles", "z8_x12_y34.pbf", b, { now: 2000, root }),
      putOpfsCacheEntry("duckdb", "session.db", c, { now: 3000, root }),
    ]);

    // Distinct keys with spaces vs underscores do not collide!
    await putOpfsCacheEntry("tiles", "a b.pbf", new Uint8Array([11]), { now: 3100, root });
    await putOpfsCacheEntry("tiles", "a_b.pbf", new Uint8Array([22]), { now: 3200, root });
    assert.deepEqual(
      await getOpfsCacheEntry("tiles", "a b.pbf", { now: 3300, root }),
      new Uint8Array([11]),
    );
    assert.deepEqual(
      await getOpfsCacheEntry("tiles", "a_b.pbf", { now: 3400, root }),
      new Uint8Array([22]),
    );

    // Remove the 2 tiny collision-test items so the LRU math below is exact
    await deleteOpfsCacheEntry("tiles", "a b.pbf", { root });
    await deleteOpfsCacheEntry("tiles", "a_b.pbf", { root });

    // Access cities.fgb at t=4000 so tiles/z8_x12_y34.pbf becomes the LRU item!
    const roundTrip = await getOpfsCacheEntry("datasets", "cities.fgb", { now: 4000, root });
    assert.deepEqual(roundTrip, a);

    const summary = await summarizeOpfsWorkspace({ root });
    assert.equal(summary.supported, true);
    assert.equal(summary.totalEntries, 3);
    assert.equal(summary.totalBytes, 45);

    // Budget 26 bytes -> evicts z8_x12_y34.pbf (20 B, lastAccessed 2000), leaving 25 B!
    const evicted = await pruneOpfsCacheToBudget(26, { root });
    assert.equal(evicted, 1);
    const remaining = await listOpfsCacheEntries({ root });
    assert.deepEqual(remaining.map((e) => e.key).sort(), ["cities.fgb", "session.db"]);

    assert.equal(await deleteOpfsCacheEntry("datasets", "cities.fgb", { root }), true);
    assert.equal(await deleteOpfsCacheEntry("datasets", "missing.fgb", { root }), false);

    const cleared = await clearOpfsCache({ root });
    assert.equal(cleared, 1);
    assert.equal((await listOpfsCacheEntries({ root })).length, 0);
    await flushManifest({ root });
  });

  it("debounces LRU manifest writes across rapid puts/gets and persists once via flushManifest()", async () => {
    const root = new MemoryDirectory("root");
    // Use a long debounce window so no timer fires before we inspect disk writes.
    const opts = { root, manifestDebounceMs: 5000 };

    await putOpfsCacheEntry("tiles", "r1.bin", new Uint8Array([1, 2]), { ...opts, now: 100 });
    await putOpfsCacheEntry("tiles", "r2.bin", new Uint8Array([3, 4, 5]), { ...opts, now: 200 });
    await putOpfsCacheEntry("tiles", "r3.bin", new Uint8Array([6]), { ...opts, now: 300 });
    await getOpfsCacheEntry("tiles", "r1.bin", { ...opts, now: 900 });
    await getOpfsCacheEntry("tiles", "r2.bin", { ...opts, now: 950 });

    const workspaceDir = root.dirs.get("geolibre-workspace-cache");
    const tilesDir = workspaceDir?.dirs.get("tiles");
    assert.ok(tilesDir);
    // Manifest has NOT been written to disk yet because writes are debounced!
    assert.equal(tilesDir.files.get(".manifest.json"), undefined);

    // Yet in-memory manifest state is already visible to list/summarize/LRU!
    const listed = await listOpfsCacheEntries({ bucket: "tiles", root });
    assert.equal(listed.length, 3);
    assert.equal(listed.find((e) => e.key === "r1.bin")?.lastAccessedAt, 900);

    // Explicit flush persists ALL 5 manifest mutations in a single disk write.
    await flushManifest({ bucket: "tiles", root });
    const manifestHandle = tilesDir.files.get(".manifest.json");
    assert.ok(manifestHandle);
    assert.equal(manifestHandle.writeCloseCount, 1);
    const persisted = JSON.parse(await (await manifestHandle.getFile()).text()) as {
      entries: Record<string, { lastAccessedAt: number }>;
    };
    assert.equal(persisted.entries["r1.bin"]?.lastAccessedAt, 900);
    assert.equal(persisted.entries["r2.bin"]?.lastAccessedAt, 950);

    // A second flush with no dirty mutations is a no-op (still 1 write).
    await flushManifest({ bucket: "tiles", root });
    assert.equal(manifestHandle.writeCloseCount, 1);

    // Verify timer-driven auto-flush also works with a short debounce window.
    await getOpfsCacheEntry("tiles", "r3.bin", { root, manifestDebounceMs: 20, now: 1200 });
    assert.equal(manifestHandle.writeCloseCount, 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(manifestHandle.writeCloseCount, 2);
  });

  it("serializes concurrent per-key file mutations so writers never overlap or corrupt data", async () => {
    const root = new MemoryDirectory("root");
    root.defaultWriteDelayMs = 10;

    // Launch overlapping writes + reads + overwrite on the exact same key.
    const writes = [
      putOpfsCacheEntry("datasets", "hot-key.bin", new Uint8Array([1, 1, 1]), {
        root,
        manifestDebounceMs: 0,
      }),
      putOpfsCacheEntry("datasets", "hot-key.bin", new Uint8Array([2, 2, 2, 2]), {
        root,
        manifestDebounceMs: 0,
      }),
      putOpfsCacheEntry("datasets", "hot-key.bin", new Uint8Array([3, 3, 3, 3, 3]), {
        root,
        manifestDebounceMs: 0,
      }),
    ];
    const readDuringBurst = getOpfsCacheEntry("datasets", "hot-key.bin", {
      root,
      manifestDebounceMs: 0,
    });

    await Promise.all([...writes, readDuringBurst]);

    const fileHandle = root.dirs
      .get("geolibre-workspace-cache")
      ?.dirs.get("datasets")
      ?.files.get("hot-key.bin");
    assert.ok(fileHandle);
    assert.equal(
      fileHandle.maxConcurrentWriters,
      1,
      "per-key mutex must prevent concurrent writable streams on the same file",
    );
    // Final state matches the last queued write cleanly.
    const finalBytes = await readDuringBurst;
    assert.deepEqual(finalBytes, new Uint8Array([3, 3, 3, 3, 3]));
  });

  it("caches SlimSAM ONNX weights via OPFS models bucket with graceful fallback when OPFS is unavailable", async () => {
    const root = new MemoryDirectory("root");
    const payload = new Uint8Array([0x08, 0x09, 0x0a, 0x0b, 0x0c]);
    let networkCalls = 0;

    const fakeFetch: typeof fetch = (async () => {
      networkCalls += 1;
      return new Response(payload, { status: 200 });
    }) as typeof fetch;

    // First call: OPFS miss -> downloads from network and caches in "models" bucket.
    const first = new Uint8Array(
      await fetchSegmentModel(SLIMSAM_DECODER_URL, { opfsRoot: root, fetchImpl: fakeFetch }),
    );
    assert.deepEqual(first, payload);
    assert.equal(networkCalls, 1);

    // WorkspaceCacheCard summary reflects the cached ONNX model under "models".
    const summary = await summarizeOpfsWorkspace({ root });
    const modelsBucket = summary.buckets.find((b) => b.bucket === "models");
    assert.ok(modelsBucket);
    assert.equal(modelsBucket.count, 1);
    assert.equal(modelsBucket.sizeBytes, payload.byteLength);

    // Second call: OPFS hit -> ZERO network calls!
    const second = new Uint8Array(
      await fetchSegmentModel(SLIMSAM_DECODER_URL, { opfsRoot: root, fetchImpl: fakeFetch }),
    );
    assert.deepEqual(second, payload);
    assert.equal(networkCalls, 1);

    // Verify deterministic, collision-free key naming
    assert.ok(segmentModelOpfsKey(SLIMSAM_DECODER_URL).startsWith("slimsam_"));
    assert.notEqual(
      segmentModelOpfsKey("https://example.test/a/b.onnx"),
      segmentModelOpfsKey("https://example.test/a_b.onnx"),
    );

    // Graceful fallback when OPFS is unavailable (no injected root, Node has no navigator.storage)
    const fallbackBytes = new Uint8Array(
      await fetchSegmentModel("https://example.test/fallback.onnx", { fetchImpl: fakeFetch }),
    );
    assert.deepEqual(fallbackBytes, payload);
    assert.equal(networkCalls, 2);

    await flushManifest({ root });
  });

  it("caches COG and PMTiles HTTP byte ranges in OPFS tiles bucket and skips authenticated ranges", async () => {
    const root = new MemoryDirectory("root");
    const rangeCache = createOpfsByteRangeCache({ root, manifestDebounceMs: 0 });

    // --- 1. COG range client integration ---
    const cogBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    let cogNetworkFetches = 0;
    const cogFetch: typeof fetch = (async (_url, init) => {
      cogNetworkFetches += 1;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("range"), "bytes=0-7");
      return new Response(cogBytes, {
        status: 206,
        headers: {
          "content-range": "bytes 0-7/1024",
          "content-type": "image/tiff",
          etag: '"cog-v1"',
        },
      });
    }) as typeof fetch;

    const cogClient = createCachedCogRangeClient("https://tiles.example.test/dem.tif", {
      cache: rangeCache,
      fetchImpl: cogFetch,
    });

    const firstCogResp = await cogClient.request({ headers: { Range: "bytes=0-7" } });
    assert.equal(firstCogResp.status, 206);
    assert.deepEqual(new Uint8Array(await firstCogResp.getData()), cogBytes);
    assert.equal(cogNetworkFetches, 1);

    // Wait one tick for async best-effort cache.put to settle.
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Second identical range request hits OPFS with ZERO network calls!
    const secondCogResp = await cogClient.request({ headers: { Range: "bytes=0-7" } });
    assert.equal(secondCogResp.status, 206);
    assert.equal(secondCogResp.getHeader("content-range"), "bytes 0-7/1024");
    assert.equal(secondCogResp.getHeader("etag"), '"cog-v1"');
    assert.deepEqual(new Uint8Array(await secondCogResp.getData()), cogBytes);
    assert.equal(cogNetworkFetches, 1);

    // Authenticated requests must bypass the shared OPFS range cache.
    const authCogResp = await cogClient.request({
      headers: { Range: "bytes=0-7", Authorization: "Bearer secret" },
    });
    assert.deepEqual(new Uint8Array(await authCogResp.getData()), cogBytes);
    assert.equal(cogNetworkFetches, 2);

    // --- 2. PMTiles remote source integration ---
    const prevFetch = globalThis.fetch;
    let pmtilesNetworkFetches = 0;
    let serverEtag = '"pm-v1"';
    const pmtilesSlice = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    try {
      globalThis.fetch = (async () => {
        pmtilesNetworkFetches += 1;
        return new Response(pmtilesSlice, {
          status: 206,
          headers: {
            "content-range": "bytes 0-15/4096",
            etag: serverEtag,
          },
        });
      }) as typeof fetch;

      setByteRangeCache(rangeCache);
      const archive = remotePMTilesArchive("https://tiles.example.test/basemap.pmtiles");
      const firstPm = await archive.source.getBytes(0, 16);
      assert.deepEqual(new Uint8Array(firstPm.data), pmtilesSlice);
      assert.equal(pmtilesNetworkFetches, 1);

      await new Promise((resolve) => setTimeout(resolve, 15));

      // Second read hits OPFS with ZERO network calls!
      const secondPm = await archive.source.getBytes(0, 16);
      assert.deepEqual(new Uint8Array(secondPm.data), pmtilesSlice);
      assert.equal(secondPm.etag, '"pm-v1"');
      assert.equal(pmtilesNetworkFetches, 1);

      // ETag mismatch invalidates the cached range and refetches cleanly.
      serverEtag = '"pm-v2"';
      const revalidatedPm = await archive.source.getBytes(0, 16, undefined, '"pm-v2"');
      assert.deepEqual(new Uint8Array(revalidatedPm.data), pmtilesSlice);
      assert.equal(revalidatedPm.etag, '"pm-v2"');
      assert.equal(pmtilesNetworkFetches, 2);
    } finally {
      setByteRangeCache(null);
      globalThis.fetch = prevFetch;
    }

    // WorkspaceCacheCard summary reflects cached COG + PMTiles ranges in "tiles" bucket!
    const summary = await summarizeOpfsWorkspace({ root });
    const tilesBucket = summary.buckets.find((b) => b.bucket === "tiles");
    assert.ok(tilesBucket);
    assert.equal(tilesBucket.count, 2);
    assert.ok(tilesBucket.sizeBytes > 0);
    await flushManifest({ root });
  });

  it("enforces shouldCache predicate, Cache-Control directives, abort signals, safe ranges, and TTL expiration", async () => {
    // Reject inclusive ranges whose length exceeds Number.MAX_SAFE_INTEGER
    assert.deepEqual(parseHttpByteRangeHeader("bytes=0-0"), { start: 0, end: 0, length: 1 });
    assert.equal(parseHttpByteRangeHeader(`bytes=0-${Number.MAX_SAFE_INTEGER}`), null);

    const root = new MemoryDirectory("root");
    let clockMs = 1_000_000;
    const rangeCache = createOpfsByteRangeCache({
      root,
      ttlMs: 60_000,
      now: () => clockMs,
      shouldCache: (url) => !url.includes("/earthdata-proxy/"),
    });

    // 1. shouldCache=false skips OPFS for Earthdata relay URLs in COG
    let cogFetches = 0;
    const cogClient = createCachedCogRangeClient(
      "https://relay.example.test/earthdata-proxy/secure.tif",
      {
        cache: rangeCache,
        fetchImpl: (async () => {
          cogFetches += 1;
          return new Response(new Uint8Array([9, 8, 7, 6]), {
            status: 206,
            headers: {
              "content-range": "bytes 0-3/1024",
              etag: '"sec-1"',
            },
          });
        }) as typeof fetch,
      },
    );
    await (await cogClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    await (await cogClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    assert.equal(cogFetches, 2, "Earthdata relay COG URL must bypass OPFS cache");

    // 2. Cache-Control: no-store and private responses are never persisted to OPFS
    let noStoreFetches = 0;
    const noStoreClient = createCachedCogRangeClient("https://public.example.test/live.tif", {
      cache: rangeCache,
      fetchImpl: (async () => {
        noStoreFetches += 1;
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/1024",
            etag: '"live-v1"',
            "cache-control": noStoreFetches === 1 ? "no-store" : "private, max-age=60",
          },
        });
      }) as typeof fetch,
    });
    await (await noStoreClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    await (await noStoreClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    await (await noStoreClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    assert.equal(noStoreFetches, 3, "no-store and private responses must not be cached");

    // 3. Aborted signal rejects immediately and never returns a cached 206
    const ac = new AbortController();
    ac.abort(new Error("user-aborted"));
    await assert.rejects(
      () => noStoreClient.request({ headers: { Range: "bytes=0-3" }, signal: ac.signal }),
      /user-aborted/,
    );

    // 4. PMTiles respects shouldCache=false, no-store, and AbortSignal
    const prevFetch = globalThis.fetch;
    let pmFetches = 0;
    try {
      globalThis.fetch = (async () => {
        pmFetches += 1;
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: { "content-range": "bytes 0-3/128", etag: '"pm-sec"' },
        });
      }) as typeof fetch;
      setByteRangeCache(rangeCache);
      const securePm = remotePMTilesArchive(
        "https://relay.example.test/earthdata-proxy/private.pmtiles",
      );
      await securePm.source.getBytes(0, 4);
      await securePm.source.getBytes(0, 4);
      assert.equal(pmFetches, 2, "Earthdata relay PMTiles URL must bypass OPFS cache");

      // Aborted signal on a cache-eligible PMTiles archive rejects before serving cached bytes
      const publicPm = remotePMTilesArchive("https://public.example.test/cached.pmtiles");
      await publicPm.source.getBytes(0, 4);
      await new Promise((resolve) => setTimeout(resolve, 15));
      await assert.rejects(() => publicPm.source.getBytes(0, 4, ac.signal), /user-aborted/);
    } finally {
      setByteRangeCache(null);
      globalThis.fetch = prevFetch;
    }

    // 5. Presigned / tokenized query URLs bypass persistent OPFS caching
    let signedFetches = 0;
    const signedClient = createCachedCogRangeClient(
      "https://bucket.example.test/scene.tif?X-Amz-Signature=deadbeef&token=secret",
      {
        cache: rangeCache,
        fetchImpl: (async () => {
          signedFetches += 1;
          return new Response(new Uint8Array([3, 4, 5, 6]), {
            status: 206,
            headers: { "content-range": "bytes 0-3/1024", etag: '"signed-1"' },
          });
        }) as typeof fetch,
      },
    );
    await (await signedClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    await (await signedClient.request({ headers: { Range: "bytes=0-3" } })).getData();
    assert.equal(signedFetches, 2, "presigned/tokenized URLs must not be persisted in OPFS");

    // 6. Cached ranges without ETag expire cleanly after ttlMs
    await rangeCache.put(
      "https://public.example.test/mutable.tif",
      0,
      4,
      new Uint8Array([5, 6, 7, 8]).buffer,
    );
    const beforeExpiry = await rangeCache.get("https://public.example.test/mutable.tif", 0, 4);
    assert.ok(beforeExpiry);
    assert.deepEqual(new Uint8Array(beforeExpiry.data), new Uint8Array([5, 6, 7, 8]));

    clockMs += 60_001;
    const afterExpiry = await rangeCache.get("https://public.example.test/mutable.tif", 0, 4);
    assert.equal(afterExpiry, null, "expired range entry must be evicted on read");
    await flushManifest({ root });

    // 7. PMTiles rejects cached validator-less v1 tile once a v2 header establishes an ETag
    const etagUrl = "https://public.example.test/upgrade-etag.pmtiles";
    await rangeCache.put(etagUrl, 100, 4, new Uint8Array([9, 9, 9, 9]).buffer);
    const prevFetch2 = globalThis.fetch;
    let etagFetches = 0;
    try {
      globalThis.fetch = (async (_input, init) => {
        etagFetches += 1;
        const headers = new Headers(init?.headers);
        const range = headers.get("range") ?? "";
        if (range.startsWith("bytes=0-")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 206,
            headers: { "content-range": "bytes 0-3/256", etag: '"v2-etag"' },
          });
        }
        return new Response(new Uint8Array([7, 7, 7, 7]), {
          status: 206,
          headers: { "content-range": "bytes 100-103/256", etag: '"v2-etag"' },
        });
      }) as typeof fetch;
      setByteRangeCache(rangeCache);
      const pm = remotePMTilesArchive(etagUrl);
      await pm.source.getBytes(0, 4); // establishes confirmedEtag = '"v2-etag"'
      const tile = await pm.source.getBytes(100, 4);
      assert.deepEqual(
        new Uint8Array(tile.data),
        new Uint8Array([7, 7, 7, 7]),
        "validator-less cached tile must not satisfy an ETag-confirmed archive",
      );
      assert.equal(etagFetches, 2);
    } finally {
      setByteRangeCache(null);
      globalThis.fetch = prevFetch2;
    }

    // 8. Local payload replacement keeps updated sizeBytes even if wall clock moves backward
    const clockRoot = new MemoryDirectory("clock-root");
    await putOpfsCacheEntry("tiles", "clock-key", new Uint8Array(10), {
      root: clockRoot,
      now: 200,
      flush: true,
    });
    await putOpfsCacheEntry("tiles", "clock-key", new Uint8Array(100), {
      root: clockRoot,
      now: 100,
      flush: true,
    });
    const listedAfterClockSkew = await listOpfsCacheEntries({ bucket: "tiles", root: clockRoot });
    assert.equal(listedAfterClockSkew.length, 1);
    assert.equal(listedAfterClockSkew[0]?.sizeBytes, 100);
    const evictedAfterClockSkew = await pruneOpfsCacheToBudget(20, {
      bucket: "tiles",
      root: clockRoot,
    });
    assert.equal(evictedAfterClockSkew, 1);
  });

  it("formats storage sizes cleanly", () => {
    assert.equal(formatStorageBytes(0), "0 B");
    assert.equal(formatStorageBytes(512), "512 B");
    assert.equal(formatStorageBytes(1536), "1.5 KB");
    assert.equal(formatStorageBytes(10 * 1024 * 1024), "10.0 MB");
  });
});
