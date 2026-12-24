import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createDeferredOvertureQuery,
  queryOvertureFeaturesDeferred,
} from "../apps/geolibre-desktop/src/lib/overture-query-deferred";
import type { GeoLibreOvertureQuery, GeoLibreOvertureQueryResult } from "@geolibre/plugins";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

const query: GeoLibreOvertureQuery = {
  bbox: [0, 0, 1, 1],
  theme: "buildings",
  sourceLayer: "building",
};

describe("deferred Overture query", () => {
  it("loads the module only when called and forwards the query and result", async () => {
    const result = {} as GeoLibreOvertureQueryResult;
    const received: GeoLibreOvertureQuery[] = [];
    let loads = 0;
    const run = createDeferredOvertureQuery(async () => {
      loads += 1;
      return {
        queryOvertureFeatures: async (value) => {
          received.push(value);
          return result;
        },
      };
    });
    assert.equal(loads, 0);
    assert.equal(await run(query), result);
    assert.equal(loads, 1);
    assert.equal(received[0], query);
  });

  it("rejects when the module fails to load and tries again on the next call", async () => {
    const result = {} as GeoLibreOvertureQueryResult;
    const loads = [
      () => Promise.reject(new Error("chunk fetch failed")),
      // What Vite's preload wrapper yields after a cancelled preload error.
      () => Promise.resolve(undefined),
      () => Promise.resolve({ queryOvertureFeatures: async () => result }),
    ];
    const run = createDeferredOvertureQuery(() => loads.shift()!());
    await assert.rejects(run(query), /chunk fetch failed/);
    await assert.rejects(run(query), /Overture query module failed to load/);
    assert.equal(await run(query), result);
  });

  it("reaches the real implementation", async () => {
    await assert.rejects(
      queryOvertureFeaturesDeferred({ ...query, bbox: [1, 1, 0, 0] }),
      /bbox must be a valid/,
    );
  });

  // What ends up in the first view is decided by the static imports, which only
  // the source (or a full build) shows. Neither the subpath nor the package
  // root (which re-exports it) may bring the query in; type imports are free.
  it("has no static import of the query in the host API", () => {
    const usePlugins = read("apps/geolibre-desktop/src/hooks/usePlugins.ts");
    const deferred = read("apps/geolibre-desktop/src/lib/overture-query-deferred.ts");
    assert.match(usePlugins, /queryOvertureFeatures: queryOvertureFeaturesDeferred/);
    for (const source of [usePlugins, deferred]) {
      assert.doesNotMatch(source, /from\s+["']@geolibre\/plugins\/overture-query["']/);
      assert.doesNotMatch(source, /^\s*import\s+["']@geolibre\/plugins\/overture-query["']/m);
      assert.doesNotMatch(source, /import\s+\*\s+as\s+\w+\s+from\s+["']@geolibre\/plugins["']/);
      assert.doesNotMatch(
        source,
        /import\s+(?!type\b)[^;]*\bqueryOvertureFeatures\b[^;]*\sfrom\s+["']@geolibre\/plugins["']/,
      );
    }
  });
});
