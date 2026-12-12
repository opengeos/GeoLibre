import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearOpfsCache,
  deleteOpfsCacheEntry,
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

/** Minimal in-memory OPFS directory mock for deterministic unit tests. */
class MemoryFileHandle implements OpfsFileHandleLike {
  readonly kind = "file" as const;
  private bytes = new Uint8Array(0);
  private modified = Date.now();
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
    const chunks: Uint8Array[] = [];
    return {
      write: async (data: Uint8Array | ArrayBuffer | string) => {
        if (typeof data === "string") {
          chunks.push(new TextEncoder().encode(data));
        } else if (data instanceof Uint8Array) {
          chunks.push(data.slice());
        } else {
          chunks.push(new Uint8Array(data.slice(0)));
        }
      },
      close: async () => {
        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        this.bytes = merged;
        this.modified = Date.now();
      },
    };
  }
}

class MemoryDirectory implements OpfsDirectoryLike {
  readonly kind = "directory" as const;
  private readonly dirs = new Map<string, MemoryDirectory>();
  private readonly files = new Map<string, MemoryFileHandle>();
  constructor(readonly name: string) {}

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsDirectoryLike> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw new Error(`Directory not found: ${name}`);
      dir = new MemoryDirectory(name);
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw new Error(`File not found: ${name}`);
      file = new MemoryFileHandle(name);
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
  });

  it("formats storage sizes cleanly", () => {
    assert.equal(formatStorageBytes(0), "0 B");
    assert.equal(formatStorageBytes(512), "512 B");
    assert.equal(formatStorageBytes(1536), "1.5 KB");
    assert.equal(formatStorageBytes(10 * 1024 * 1024), "10.0 MB");
  });
});
