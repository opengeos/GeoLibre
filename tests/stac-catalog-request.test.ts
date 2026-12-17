import "./helpers/dom";
import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelStacCatalogRequest,
  consumeStacCatalogRequest,
  requestStacCatalogUrl,
} from "../packages/plugins/src/stac-catalog-request";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

test("a pre-import STAC request survives sibling activation, is consumed once, and supports reopening", async () => {
  const url = "https://planetarycomputer.microsoft.com/api/stac/v1/collections/sentinel-2-l2a";
  assert.equal(
    requestStacCatalogUrl(url),
    undefined,
    "the SDK request keeps its void return contract",
  );
  const native = await import("../packages/plugins/src/plugins/maplibre-stac");
  assert.equal(native.requestStacCatalogUrl, requestStacCatalogUrl);
  assert.equal(native.cancelStacCatalogRequest, cancelStacCatalogRequest);
  const opened: string[] = [];
  const app = {
    getMap: () => null,
    getControlMap: () => null,
    openRightPanel: (id: string) => opened.push(id),
    closeRightPanel: () => {},
  } as unknown as GeoLibreAppAPI;
  await native.maplibrePlanetOpenDataPlugin.activate(app);
  assert.equal(consumeStacCatalogRequest(), url, "a sibling preset must not consume the request");
  requestStacCatalogUrl(url);
  await native.maplibrePlanetOpenDataPlugin.deactivate(app);
  await native.maplibreStacCatalogsPlugin.activate(app);
  assert.equal(consumeStacCatalogRequest(), "", "STAC consumes the request on activation");
  const before = opened.length;
  requestStacCatalogUrl(url);
  assert.equal(opened.length, before + 1, "an active browser reopens its closed panel");
  assert.equal(consumeStacCatalogRequest(), "");
  await native.maplibreStacCatalogsPlugin.deactivate(app);
  requestStacCatalogUrl(url);
  cancelStacCatalogRequest();
  assert.equal(consumeStacCatalogRequest(), "", "failed activation cannot leak a one-time URL");
});

test("previewing a scene again reveals its layer through hidden groups", async () => {
  const { revealCogLayer } = await import("../packages/plugins/src/plugins/maplibre-stac");
  const href = "https://data.example/scene_visual.tif";
  const layer: GeoLibreLayer = {
    id: "scene",
    name: "Scene",
    type: "cog",
    source: { type: "raster", url: href },
    sourcePath: href,
    groupId: "inner",
    visible: false,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
  };
  const group = { collapsed: false, opacity: 1, visible: false };
  const initial = useAppStore.getState();
  try {
    useAppStore.setState({
      layers: [layer],
      layerGroups: [
        { ...group, id: "outer", name: "Outer" },
        { ...group, id: "inner", name: "Inner", parentId: "outer" },
        { ...group, id: "other", name: "Other" },
      ],
    });
    assert.equal(revealCogLayer("https://data.example/another.tif"), false);
    assert.equal(useAppStore.getState().layers[0].visible, false);

    assert.equal(revealCogLayer(href), true);
    const { layers, layerGroups } = useAppStore.getState();
    assert.equal(layers.length, 1);
    assert.equal(layers[0].visible, true);
    assert.deepEqual(
      layerGroups.filter((entry) => entry.visible).map((entry) => entry.id),
      ["outer", "inner"],
    );
  } finally {
    useAppStore.setState({ layers: initial.layers, layerGroups: initial.layerGroups });
  }
});
