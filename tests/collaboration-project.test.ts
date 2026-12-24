import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptyProject, type GeoLibreProject, type ProjectPluginState } from "@geolibre/core";
import {
  mergeInboundCollaborationProject,
  preserveLocalCollaborationRasters,
} from "../apps/geolibre-desktop/src/lib/collaboration-project";
import { geojsonLayer } from "./helpers/layer-fixtures";

const view = { center: [1, 2] as [number, number], zoom: 3, bearing: 0, pitch: 0 };

describe("inbound collaboration project", () => {
  it("keeps the private raster on a peer style edit and discards it on source replacement", () => {
    const layer = geojsonLayer({
      type: "cog",
      source: { type: "raster" },
      sourcePath: "local.tif",
      geojson: undefined,
      metadata: {
        sourceKind: "maplibre-gl-raster",
        externalNativeLayer: true,
        rasterSource: "file",
      },
    });
    const local = {
      ...layer,
      metadata: { ...layer.metadata, embeddedGeoTiff: "SUkqAA==", localBytesUrl: "blob:local" },
    };
    const styled = { ...layer, opacity: 0.4 };
    const [retained] = preserveLocalCollaborationRasters([styled], [local]);
    assert.equal(retained.opacity, 0.4);
    assert.equal(retained.metadata.embeddedGeoTiff, "SUkqAA==");
    assert.equal(retained.metadata.localBytesUrl, "blob:local");
    // A reload revokes the session URL, so a rejoin keeps only the bytes.
    const [rejoined] = preserveLocalCollaborationRasters([styled], [local], false);
    assert.equal(rejoined.metadata.embeddedGeoTiff, "SUkqAA==");
    assert.equal("localBytesUrl" in rejoined.metadata, false);
    const [replaced] = preserveLocalCollaborationRasters(
      [{ ...layer, source: { type: "raster", url: "https://example.test/other.tif" } }],
      [local],
    );
    assert.equal(replaced.metadata.embeddedGeoTiff, undefined);
  });

  it("keeps local plugin activation instead of applying a peer's stale state", () => {
    const localPlugins: ProjectPluginState = {
      activePluginIds: ["maplibre-gl-annotate-geocodes"],
      settings: { "maplibre-gl-annotate-geocodes": { collapsed: false } },
      mapControlPositions: {},
      manifestUrls: [],
    };
    const incoming: GeoLibreProject = {
      ...createEmptyProject("Peer"),
      mapView: view,
      layers: [],
      plugins: {
        activePluginIds: [],
        settings: {},
        mapControlPositions: {},
        manifestUrls: [],
      },
    };

    const merged = mergeInboundCollaborationProject(incoming, view, localPlugins);
    assert.equal(merged.plugins, localPlugins);
    assert.deepEqual(merged.plugins?.activePluginIds, ["maplibre-gl-annotate-geocodes"]);
  });

  it("does not install or activate a plugin merely because a peer has it", () => {
    const incoming: GeoLibreProject = {
      ...createEmptyProject("Peer"),
      mapView: view,
      layers: [],
      plugins: {
        activePluginIds: ["maplibre-gl-annotate-geocodes"],
        settings: {},
        mapControlPositions: {},
        manifestUrls: [],
      },
    };

    const merged = mergeInboundCollaborationProject(incoming, view, null);
    assert.equal(merged.plugins, undefined);
  });
});
