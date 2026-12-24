import "./helpers/dom";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const usePluginsSource = readFileSync(
  path.join(root, "apps/geolibre-desktop/src/hooks/usePlugins.ts"),
  "utf8",
);

it("keeps Overture query support behind the host API call", async () => {
  assert.doesNotMatch(
    usePluginsSource,
    /import\s+\{\s*queryOvertureFeatures\s*\}\s+from\s+["']@geolibre\/plugins\/overture-query["']/,
  );
  assert.match(usePluginsSource, /await import\(["']@geolibre\/plugins\/overture-query["']\)/);

  const { queryOvertureFeaturesDeferred } =
    await import("../apps/geolibre-desktop/src/hooks/usePlugins");
  await assert.rejects(
    queryOvertureFeaturesDeferred({
      bbox: [1, 1, 0, 0],
      theme: "buildings",
      sourceLayer: "building",
    }),
    /bbox must be a valid/,
  );
});
