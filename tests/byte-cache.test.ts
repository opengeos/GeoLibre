import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ByteCache } from "../packages/plugins/src/plugins/byte-cache";

describe("ByteCache", () => {
  it("drops what was used longest ago once it is full", () => {
    const cache = new ByteCache(10);
    cache.set("a", new Uint8Array(4));
    cache.set("b", new Uint8Array(4));
    assert.equal(cache.get("a")?.byteLength, 4);
    cache.set("c", new Uint8Array(4));
    assert.deepEqual(
      ["a", "b", "c"].map((key) => cache.has(key)),
      [true, false, true],
    );
    // Written again, a key counts with its new size only.
    cache.set("a", new Uint8Array(6));
    assert.deepEqual([cache.has("a"), cache.has("c")], [true, true]);
    // What is larger than the cache stays out of it.
    cache.set("d", new Uint8Array(11));
    assert.equal(cache.has("d"), false);
  });

  it("remembers no key that the store does not have", () => {
    const cache = new ByteCache(10);
    cache.set("a", undefined);
    assert.equal(cache.has("a"), false);
    cache.set("a", new Uint8Array(4));
    cache.clear();
    assert.equal(cache.get("a"), undefined);
  });
});
