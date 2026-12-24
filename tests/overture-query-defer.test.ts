import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const staticValueImport =
  /import\s+(?!type\b)[^;]*\bqueryOvertureFeatures\b[^;]*\sfrom\s+["']@geolibre\/plugins(?:\/overture-query)?["']/;

it("keeps Overture query support behind the host API call", async () => {
  const usePluginsSource = read("apps/geolibre-desktop/src/hooks/usePlugins.ts");
  assert.match(usePluginsSource, /queryOvertureFeatures: queryOvertureFeaturesDeferred/);

  const deferredSource = read("apps/geolibre-desktop/src/lib/overture-query-deferred.ts");
  assert.match(deferredSource, /await import\(["']@geolibre\/plugins\/overture-query["']\)/);
  // Neither the subpath nor the package root (which re-exports it) may bring
  // the query in statically; type-only imports don't load anything.
  for (const source of [usePluginsSource, deferredSource]) {
    assert.doesNotMatch(source, /from\s+["']@geolibre\/plugins\/overture-query["']/);
    assert.doesNotMatch(source, staticValueImport);
  }

  const { queryOvertureFeaturesDeferred } =
    await import("../apps/geolibre-desktop/src/lib/overture-query-deferred");
  await assert.rejects(
    queryOvertureFeaturesDeferred({
      bbox: [1, 1, 0, 0],
      theme: "buildings",
      sourceLayer: "building",
    }),
    /bbox must be a valid/,
  );
});
