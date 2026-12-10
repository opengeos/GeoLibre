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

/**
 * Whether the catalog tags a raster as an overlay: the `overlay` tag or a Google overlay session.
 * These are its explicit marks; it has no opacity flag.
 */
function catalogTagsOverlay(basemap: BasemapDefinition): boolean {
  return (
    basemap.tags?.includes("overlay") === true ||
    (basemap.source.type === "raster" && basemap.source.googleSession?.overlay === true)
  );
}

/**
 * Whether the catalog marks a raster as an overlay in any way: a tag as above, or a description
 * that calls the tiles transparent. A description is free text, so it only ever adds a check and
 * never exempts a raster from one.
 */
function catalogMarksOverlay(basemap: BasemapDefinition): boolean {
  return catalogTagsOverlay(basemap) || /\btransparent\b/i.test(basemap.description ?? "");
}

/**
 * The transparent overlays the catalog does not tag, checked by hand. Each draws only labels
 * (CARTO's `only_labels` tiles), rail lines (OpenRailwayMap) or routes (Waymarked Trails) over a
 * transparent background.
 */
const UNMARKED_OVERLAYS: ReadonlySet<string> = new Set([
  "carto-positron-only-labels",
  "carto-dark-matter-only-labels",
  "carto-voyager-only-labels",
  "openrailwaymap",
  "waymarkedtrails-hiking",
  "waymarkedtrails-cycling",
  "waymarkedtrails-mtb",
  "waymarkedtrails-slopes",
]);

describe("isTransparentBasemapOverlay and the maplibre-gl-basemap-control catalog", () => {
  it("treats every raster the catalog marks as an overlay as one", () => {
    // An overlay added under a category the check does not list fails here.
    const marked = rasters.filter(catalogMarksOverlay);
    assert.ok(marked.length > 0, "the catalog still marks its overlays");
    for (const basemap of marked) {
      assert.equal(isTransparentBasemapOverlay(registered(basemap)), true, basemap.id);
    }
  });

  it("matches only rasters the catalog tags as overlays or that were checked by hand", () => {
    // The check matches whole categories, so a full basemap filed under Labels, Traffic or
    // Transport would stop hiding the style's 3D buildings. Every raster it matches must carry
    // one of the catalog's tags or be on UNMARKED_OVERLAYS. A description is not enough: a full
    // basemap's could call something transparent.
    for (const basemap of rasters) {
      if (!isTransparentBasemapOverlay(registered(basemap)) || catalogTagsOverlay(basemap)) {
        continue;
      }
      assert.ok(
        UNMARKED_OVERLAYS.has(basemap.id),
        `${basemap.id} (${basemap.provider}, ${basemap.category}) counts as a transparent ` +
          "overlay, but the catalog does not tag it as one. Check whether its tiles are " +
          "transparent. If they are, add it to UNMARKED_OVERLAYS. If it is a full basemap, " +
          "change isTransparentBasemapOverlay so it no longer matches it.",
      );
    }
  });

  it("keeps UNMARKED_OVERLAYS to untagged rasters the check matches", () => {
    // An unmarked overlay the catalog moves out of the listed categories would count as an
    // opaque cover again, and nothing else would fail.
    for (const id of UNMARKED_OVERLAYS) {
      const basemap = rasters.find((candidate) => candidate.id === id);
      assert.ok(
        basemap,
        `${id} is on UNMARKED_OVERLAYS but is no longer a raster in the catalog. Remove it, ` +
          "or follow it if it was renamed.",
      );
      assert.equal(
        isTransparentBasemapOverlay(registered(basemap)),
        true,
        `${id} is on UNMARKED_OVERLAYS, but isTransparentBasemapOverlay no longer matches it ` +
          `(now ${basemap.provider}, ${basemap.category}). Change the check so it matches this ` +
          "overlay again, or remove the id if its tiles are no longer transparent.",
      );
      assert.equal(
        catalogTagsOverlay(basemap),
        false,
        `The catalog now tags ${id} as an overlay. Remove it from UNMARKED_OVERLAYS.`,
      );
    }
  });
});
