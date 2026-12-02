import assert from "node:assert/strict";
import test from "node:test";
import { addPluginIcebergLayer } from "../apps/geolibre-desktop/src/lib/plugin-iceberg-layer";

test("addIcebergLayer rejects a non-http location", async () => {
  await assert.rejects(
    () =>
      addPluginIcebergLayer(
        undefined,
        "s3://bucket/t/metadata/v1.metadata.json"
      ),
    /http\(s\) URL/
  );
});

test("addIcebergLayer adds nothing when already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() =>
    addPluginIcebergLayer(
      undefined,
      "https://example.com/t/metadata/v1.metadata.json",
      {
        signal: controller.signal,
      }
    )
  );
});
