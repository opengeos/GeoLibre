import assert from "node:assert/strict";
import { it } from "node:test";
import { lazyChunk } from "../apps/geolibre-desktop/src/lib/lazy-chunk";

it("loads on first use, retries after a failure, and shares a loaded module", async () => {
  const module = { value: 1 };
  const outcomes = [
    () => Promise.reject(new Error("chunk fetch failed")),
    // What Vite's preload wrapper yields after a cancelled preload error.
    () => Promise.resolve(undefined),
    () => Promise.resolve(module),
  ];
  let loads = 0;
  const load = lazyChunk<typeof module>("The tools", () => outcomes[loads++]());
  assert.equal(loads, 0);

  await assert.rejects(load(), /chunk fetch failed/);
  await assert.rejects(load(), /The tools failed to load/);
  assert.deepEqual(await Promise.all([load(), load()]), [module, module]);
  assert.equal(await load(), module);
  assert.equal(loads, 3);
});
