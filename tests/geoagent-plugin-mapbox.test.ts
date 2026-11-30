import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { builtInPluginMetadata } from "../packages/plugins/src/builtin-plugin-metadata";
import { geoAgentMapEngine } from "../packages/plugins/src/plugins/geoagent-map-engine";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

// The plugin's entry module pulls the Earth Engine browser client in at import
// time, so its capabilities come from the pure catalog. The engine resolver
// has no such dependency and is imported and exercised directly.
const SOURCE = readFileSync(
  new URL(
    "../packages/plugins/src/plugins/maplibre-geoagent.ts",
    import.meta.url
  ),
  "utf8"
);

describe("maplibreGeoAgentPlugin", () => {
  it("declares both 2D engines and Cesium", () => {
    assert.deepEqual(builtInPluginMetadata("maplibre-gl-geoagent").engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
  });

  it("hands the control the engine, so its tools follow the host", () => {
    // Without this the marker tool builds MapLibre's Marker, set_projection
    // writes the MapLibre shape, and run_maplibre_script gives user code the
    // wrong namespace — each breaking an agent run partway through.
    assert.match(SOURCE, /mapEngine:\s*geoAgentMapEngine\(app\)/);
  });

  it("forgets an import that failed, so the next activation retries it", () => {
    // A rejected promise memoizes like any other: without the catch, one
    // offline activation would reject every later one until a page reload.
    assert.match(
      SOURCE,
      /geoAgentModulePromise \?\?= import\("maplibre-gl-geoagent"\)\.catch\([\s\S]*?geoAgentModulePromise = null;\s*\n\s*throw error;/
    );
  });

  it("lets only the current activation open the panel", () => {
    // The module import is shared, so an activation superseded mid-import (a
    // renderer swap lands easily inside that window) would otherwise register
    // and open a panel on top of the current one.
    assert.match(
      SOURCE,
      /if \(\s*!geoAgentActive \|\|\s*activationGeneration !== geoAgentActivationGeneration\s*\) \{\s*\n\s*return false;\s*\n\s*\}\s*\n[\s\S]*?registerRightPanel\(/
    );
  });

  it("docks in the side panel instead of floating over the map", () => {
    assert.match(
      SOURCE,
      /mountMapControlInPanel\(\s*app,\s*control,\s*container/
    );
    assert.doesNotMatch(SOURCE, /addMapControl\(/);
    assert.doesNotMatch(SOURCE, /setMapControlPosition/);
  });

  it("builds the control per render, with the engine drawing the map now", () => {
    // A cached control keeps the engine it was built with; the dock re-renders
    // on every activation, so building it there follows a renderer swap.
    assert.match(
      SOURCE,
      /render: \(container\) => \{[\s\S]*?new module\.GeoAgentControl\(getGeoAgentOptions\(app\)\)/
    );
  });
});

describe("geoAgentMapEngine", () => {
  it("leaves the upstream default (maplibre-gl) when there is no Mapbox map", () => {
    assert.equal(geoAgentMapEngine(null), undefined);
    assert.equal(geoAgentMapEngine(undefined), undefined);
    assert.equal(geoAgentMapEngine({} as GeoLibreAppAPI), undefined);
    assert.equal(
      geoAgentMapEngine({ getMapboxGl: () => null } as GeoLibreAppAPI),
      undefined
    );
    assert.equal(
      geoAgentMapEngine({
        getMapRenderer: () => "maplibre",
        getMapboxGl: () => null,
      } as unknown as GeoLibreAppAPI),
      undefined
    );
  });

  it("lets the renderer overrule a namespace the outgoing engine still answers", () => {
    // Swapping Mapbox out flips `primaryRenderer` first and clears the engine
    // after, so the two disagree for a moment. Reading the namespace as a
    // second vote would build a Mapbox descriptor for a MapLibre host.
    assert.equal(
      geoAgentMapEngine({
        getMapRenderer: () => "maplibre",
        getMapboxGl: () => ({ Marker: class {} }),
      } as unknown as GeoLibreAppAPI),
      undefined
    );
  });

  it("commits on the renderer and resolves the namespace on access", () => {
    // The store flips `primaryRenderer` synchronously, but GeoAgent is built
    // behind a dynamic import, so its control can be constructed well before
    // MapboxEngine has mounted. Reading the namespace then would hand the
    // agent's tools maplibre-gl for the control's whole lifetime.
    const namespace = { Marker: class {}, Popup: class {} };
    let mounted: typeof namespace | null = null;
    const engine = geoAgentMapEngine({
      getMapRenderer: () => "mapbox",
      getMapboxGl: () => mounted,
    } as unknown as GeoLibreAppAPI);

    assert.equal(
      engine?.kind,
      "mapbox",
      "the renderer alone must be enough to commit"
    );
    mounted = namespace;
    assert.equal(engine?.namespace, namespace as unknown);
  });

  it("refuses loudly rather than handing the agent MapLibre's classes", () => {
    const engine = geoAgentMapEngine({
      getMapRenderer: () => "mapbox",
      getMapboxGl: () => null,
    } as unknown as GeoLibreAppAPI);
    assert.ok(engine);
    assert.throws(() => engine!.namespace, /mapbox-gl namespace/);
  });

  it("names Mapbox and hands over the whole namespace", () => {
    const namespace = {
      Marker: class {},
      Popup: class {},
      LngLatBounds: class {},
    };
    const engine = geoAgentMapEngine({
      getMapboxGl: () => namespace,
    } as unknown as GeoLibreAppAPI);

    assert.equal(engine?.kind, "mapbox");
    // Not a narrowed subset: run_maplibre_script passes this straight to user
    // code, so a script reaching for LngLatBounds must find the engine's own.
    assert.equal(engine?.namespace, namespace as unknown);
  });
});
