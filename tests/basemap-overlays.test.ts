import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_BASEMAPS, type BasemapDefinition } from "maplibre-gl-basemap-control";
import { isTransparentBasemapOverlay } from "../packages/core/src/basemap-overlays";
import type { GeoLibreLayer } from "../packages/core/src/types";

type CatalogEntry = Pick<BasemapDefinition, "id" | "provider" | "category">;

/** The store layer `registerRasterBasemap` writes for a catalog raster, as far as the check reads it. */
function registered(basemap: CatalogEntry, patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: `basemap-${basemap.id}`,
    name: basemap.id,
    type: "raster",
    source: {},
    visible: true,
    opacity: 1,
    style: {} as GeoLibreLayer["style"],
    metadata: {
      basemapId: basemap.id,
      basemapProvider: basemap.provider,
      category: basemap.category,
      externalNativeLayer: true,
      sourceKind: "maplibre-basemap-control",
    },
    ...patch,
  };
}

const rasters = DEFAULT_BASEMAPS.filter((basemap) => basemap.source.type === "raster");

function catalogRaster(id: string): BasemapDefinition {
  const basemap = rasters.find((candidate) => candidate.id === id);
  assert.ok(basemap, `${id} is a raster in the installed catalog`);
  return basemap;
}

describe("isTransparentBasemapOverlay", () => {
  it("is true for the catalog's label, traffic, railway and trail overlays", () => {
    for (const id of [
      "carto-positron-only-labels",
      "tomtom-traffic-flow-relative",
      "openrailwaymap",
      "waymarkedtrails-hiking",
      "waymarkedtrails-cycling",
    ]) {
      assert.equal(isTransparentBasemapOverlay(registered(catalogRaster(id))), true, id);
    }
  });

  it("is false for full basemaps that share a tag or category with overlays", () => {
    for (const id of [
      "osm-standard",
      "esri-world-imagery",
      // Tagged "labels", but a full street basemap.
      "carto-voyager-labels-under",
      // Filed under Cycling and Outdoor beside the Waymarked Trails overlays.
      "cyclosm",
      "stadia-outdoors",
    ]) {
      assert.equal(isTransparentBasemapOverlay(registered(catalogRaster(id))), false, id);
    }
  });

  it("is false for rasters that did not come from the Basemaps panel", () => {
    // A user's XYZ layer or another plugin's raster is not a catalog overlay,
    // whatever its metadata calls it.
    const railways = catalogRaster("openrailwaymap");
    const xyz = registered(railways, { metadata: { category: "Transport" } });
    const webService = registered(railways, {
      metadata: { category: "Transport", externalNativeLayer: true, sourceKind: "fema-wms" },
    });
    assert.equal(isTransparentBasemapOverlay(xyz), false);
    assert.equal(isTransparentBasemapOverlay(webService), false);
  });
});

describe("isTransparentBasemapOverlay and the maplibre-gl-basemap-control catalog", () => {
  it("treats every raster the catalog marks as an overlay as one", () => {
    // The catalog has no opacity flag. These are the marks it does carry; an
    // overlay added under a category the check does not list fails here.
    const marked = rasters.filter(
      (basemap) =>
        basemap.tags?.includes("overlay") ||
        /\btransparent\b/i.test(basemap.description ?? "") ||
        (basemap.source.type === "raster" && basemap.source.googleSession?.overlay === true),
    );
    assert.ok(marked.length > 0, "the catalog still marks its overlays");
    for (const basemap of marked) {
      assert.equal(isTransparentBasemapOverlay(registered(basemap)), true, basemap.id);
    }
  });
});
