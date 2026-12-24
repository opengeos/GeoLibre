import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  type GeoLibreLayer,
  processingOutputStatus,
  withProcessingOutputMetadata,
} from "@geolibre/core";
import { notifyUnsharedLocalRasters } from "../apps/geolibre-desktop/src/lib/local-raster-notices";
import { useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import {
  attachProjectRasters,
  projectRasterLayersForSave,
} from "../apps/geolibre-desktop/src/lib/project-raster-save";
import { EMBEDDED_RASTER_KEY } from "../packages/plugins/src/plugins/raster-project-data";
import { geojsonLayer } from "./helpers/layer-fixtures";

const TIFF = "SUkqAA==";

function localRaster(id: string, metadata: Record<string, unknown> = {}): GeoLibreLayer {
  return geojsonLayer({
    id,
    name: id,
    type: "cog",
    source: { type: "raster" },
    geojson: undefined,
    metadata: {
      sourceKind: "maplibre-gl-raster",
      externalNativeLayer: true,
      rasterSource: "file",
      localBytesUrl: `blob:${id}`,
      ...metadata,
    },
  });
}

describe("local rasters in a saved project", () => {
  const added = localRaster("added");
  const embedded = localRaster("embedded", { [EMBEDDED_RASTER_KEY]: TIFF });
  const rasters = new Map([["added", { bytesUrl: "blob:added", encoded: TIFF }]]);

  it("embeds new rasters and keeps ones embedded earlier", () => {
    const layers = [added, embedded];
    const saved = projectRasterLayersForSave(layers, layers, rasters);
    assert.deepEqual(
      saved.map((layer) => layer.metadata[EMBEDDED_RASTER_KEY]),
      [TIFF, TIFF],
    );
  });

  it("leaves every raster out when the user declines, including ones embedded earlier", () => {
    const layers = [added, embedded];
    const saved = projectRasterLayersForSave(layers, layers, new Map(), true);
    assert.equal(
      saved.some((layer) => EMBEDDED_RASTER_KEY in layer.metadata),
      false,
    );
    assert.equal(embedded.metadata[EMBEDDED_RASTER_KEY], TIFF);
  });

  it("stops marking an embedded tool output as temporary", () => {
    const output = localRaster("added", withProcessingOutputMetadata());
    assert.equal(processingOutputStatus(output), "unsaved-not-in-project");
    const [saved] = attachProjectRasters([output], [output], rasters);
    assert.equal(processingOutputStatus(saved), null);
  });

  it("does not attach bytes to a layer whose source changed during the save", () => {
    const replaced = localRaster("added", { localBytesUrl: "blob:other" });
    assert.equal(attachProjectRasters([added], [replaced], rasters)[0], added);
  });
});

describe("notifyUnsharedLocalRasters", () => {
  afterEach(() => useNotificationStore.setState({ notifications: [] }));

  it("names an embedded raster, which the upload leaves out", () => {
    notifyUnsharedLocalRasters([localRaster("dem", { [EMBEDDED_RASTER_KEY]: TIFF })]);
    assert.equal(useNotificationStore.getState().notifications.length, 1);
  });
});
