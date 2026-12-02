import { useAppStore } from "@geolibre/core";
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

test("addIcebergLayer fails with an AbortError and adds no layer when already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const before = useAppStore.getState().layers.length;
  await assert.rejects(
    () =>
      addPluginIcebergLayer(
        undefined,
        "https://example.com/t/metadata/v1.metadata.json",
        {
          signal: controller.signal,
        }
      ),
    (error: Error) => error.name === "AbortError"
  );
  assert.equal(useAppStore.getState().layers.length, before);
});
