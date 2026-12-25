import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { clearHistory, type GeoLibreLayer, useAppStore } from "@geolibre/core";
import { LocalizedError } from "../packages/plugins/src/localized-error";
import {
  arrowLayerInfo,
  followArrowLayers,
  type OpenArrowSource,
} from "../packages/plugins/src/plugins/dynamical-arrow-layers";
import { VectorField } from "../packages/plugins/src/plugins/dynamical-arrows";

const store = () => useAppStore.getState();

/** Move the map as an engine reports it: a view 24 degrees wide and 14 high. */
const moveTo = (lng: number, lat: number, more: object = {}) =>
  store().setMapView({
    center: [lng, lat],
    zoom: 5,
    bbox: [lng - 12, lat - 7, lng + 12, lat + 7],
    ...more,
  });

/** Let everything that does not wait for something else finish. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe("followArrowLayers", () => {
  /** Every chunk read, as `step:row,column`. */
  let reads: string[];
  let opened: string[];
  /** Awaited by every read. */
  let gate: Promise<void>;
  let failure: Error | null;
  /** The scale of the ArcGIS map while that draws. */
  let arcgisScale: number | null;
  let stop: () => void;

  /** A grid of one degree in chunks of 30 by 60: winds from the west, faster at a later step. */
  const open: OpenArrowSource = async (dataset, variable) => {
    opened.push(`${dataset}/${variable}`);
    return {
      byOrigin: true,
      maxChunks: 100,
      field: ({ time }) =>
        new VectorField(
          {
            x: Float64Array.from({ length: 360 }, (_, column) => column - 180),
            y: Float64Array.from({ length: 181 }, (_, row) => 90 - row),
            project: null,
            alongGrid: false,
          },
          { rows: 30, columns: 60 },
          async (row, column) => {
            reads.push(`${time}:${row},${column}`);
            const waiting = gate;
            await waiting;
            if (failure) throw failure;
            const cells = (row === 6 ? 1 : 30) * 60;
            return { u: new Float32Array(cells).fill(time), v: new Float32Array(cells) };
          },
        ),
    };
  };

  const addArrows = (more: object = {}) =>
    store().addGeoJsonLayer("Wind", { type: "FeatureCollection", features: [] }, undefined, null, {
      metadata: {
        attribution: "NOAA",
        dynamicalArrows: { dataset: "gfs", variable: "wind_u_10m", slice: { time: 5 }, ...more },
      },
    });

  const layer = (id: string): GeoLibreLayer => {
    const found = store().layers.find((entry) => entry.id === id);
    assert.ok(found);
    return found;
  };
  const speeds = (id: string) => [
    ...new Set(layer(id).geojson?.features.map((arrow) => arrow.properties?.["speed (m/s)"])),
  ];
  /** Whether a layer has an arrow near a place. */
  const reaches = (id: string, lng: number, lat: number) =>
    Boolean(
      layer(id).geojson?.features.some(({ geometry }) => {
        const [x, y] = geometry.type === "Point" ? geometry.coordinates : [];
        return Math.abs(x - lng) < 2 && Math.abs(y - lat) < 2;
      }),
    );
  const show = (id: string, slice: object) => {
    const { metadata } = layer(id);
    const info = metadata.dynamicalArrows as object;
    store().updateLayer(id, { metadata: { ...metadata, dynamicalArrows: { ...info, slice } } });
  };

  beforeEach(() => {
    store().newProject();
    reads = [];
    opened = [];
    gate = Promise.resolve();
    failure = null;
    arcgisScale = null;
    mock.method(console, "error", () => {});
    moveTo(-30, 45);
    stop = followArrowLayers(open, {
      getArcgisView: () => (arcgisScale ? ({ scale: arcgisScale } as never) : null),
    });
  });

  afterEach(() => {
    stop();
    mock.restoreAll();
    store().newProject();
  });

  it("draws the arrows of the view, and reads nothing while the map stays among them", async () => {
    const id = addArrows();
    await settle();
    assert.deepEqual(opened, ["gfs/wind_u_10m"]);
    assert.deepEqual(speeds(id), [5]);
    assert.ok(reaches(id, -41, 52) && reaches(id, -19, 38));
    assert.equal(layer(id).metadata.attribution, "NOAA", "the rest of the metadata stays");

    // The chunk reaches past the view on every side, and so do the arrows.
    const drawn = layer(id).geojson;
    moveTo(-27, 46);
    await settle();
    assert.equal(opened.length, 1);
    assert.equal(layer(id).geojson, drawn);

    moveTo(30, 45);
    await settle();
    assert.equal(opened.length, 2);
    assert.ok(reaches(id, 40, 45) && !reaches(id, -41, 52));
  });

  it("leaves no undo step, and keeps a saved project saved", async () => {
    const id = addArrows();
    useAppStore.setState({ isDirty: false });
    // Without this, a change so soon after the last one would join its undo step.
    clearHistory();
    moveTo(60, 20);
    await settle();
    assert.ok(reaches(id, 60, 20));
    assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
    assert.equal(store().isDirty, false);

    useAppStore.setState({ isDirty: true });
    moveTo(-60, 20);
    await settle();
    assert.ok(reaches(id, -60, 20));
    assert.equal(store().isDirty, true, "unsaved changes stay unsaved");
  });

  it("drops the arrows of a view or a step that is no longer wanted", async () => {
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    const id = addArrows();
    await settle();
    assert.ok(reads.length > 0);

    // The map moves on, then the step does, while the first read is still under way.
    gate = Promise.resolve();
    moveTo(100, 45);
    show(id, { time: 7 });
    await settle();
    assert.deepEqual(speeds(id), [7]);
    const drawn = layer(id).geojson;
    release();
    await settle();
    assert.equal(layer(id).geojson, drawn, "the late read changes nothing");
    assert.ok(reaches(id, 100, 45) && !reaches(id, -30, 45));
  });

  it("shows another step in the same place", async () => {
    const id = addArrows();
    await settle();
    show(id, { time: 9 });
    await settle();
    assert.deepEqual(speeds(id), [9]);
  });

  it("keeps the arrows it has when a read fails, and tries again once the map moves", async () => {
    const id = addArrows();
    await settle();
    const drawn = layer(id).geojson;

    failure = new Error("offline");
    moveTo(60, 45);
    await settle();
    const tries = opened.length;
    assert.equal(tries, 2);
    assert.equal(layer(id).geojson, drawn);
    assert.equal(
      layer(id).connection?.lastError,
      "Could not read the arrows for this view. Move the map to try again.",
    );
    // Any other change of the layers does not count as another try.
    store().updateLayer(id, { name: "Wind over Asia" });
    store().addGeoJsonLayer("Other", { type: "FeatureCollection", features: [] });
    await settle();
    assert.equal(opened.length, tries);

    failure = null;
    moveTo(61, 45);
    await settle();
    assert.ok(reaches(id, 61, 45));
    assert.equal(layer(id).connection?.lastError, null);
    assert.equal(layer(id).name, "Wind over Asia");
  });

  it("clears an error by reading again, even back where the arrows still are", async () => {
    const id = addArrows();
    await settle();
    failure = new Error("offline");
    moveTo(60, 45);
    await settle();
    assert.ok(layer(id).connection?.lastError);
    failure = null;
    moveTo(-30, 45);
    await settle();
    assert.equal(layer(id).connection?.lastError, null);
  });

  it("shows what went wrong when the archive says so itself", async () => {
    failure = new LocalizedError("plugin.geolibre-dynamical.arrowsGone", "No longer there.");
    const id = addArrows();
    await settle();
    assert.equal(layer(id).connection?.lastError, "No longer there.");
  });

  it("reads nothing for a layer that does not show, until it does", async () => {
    const id = addArrows();
    store().setLayerVisibility(id, false);
    await settle();
    const grouped = addArrows();
    const group = store().addLayerGroup("Weather", [grouped]);
    store().setLayerGroupVisibility(group, false);
    await settle();
    const far = addArrows();
    store().setLayerStyle(far, { minZoom: 6 });
    await settle();
    // Each was visible for a moment, which is enough to open its archive but not to draw.
    reads = [];
    moveTo(60, 45);
    await settle();
    assert.deepEqual(reads, []);

    store().setLayerVisibility(id, true);
    store().setLayerGroupVisibility(group, true);
    moveTo(60, 45, { zoom: 6 });
    await settle();
    for (const shown of [id, grouped, far]) assert.ok(reaches(shown, 60, 45));
  });

  it("spaces the arrows on an ArcGIS map by its scale, not by the zoom it counts", async () => {
    const gridAt = async (zoom: number, scale: number | null) => {
      arcgisScale = scale;
      moveTo(20, 60, { zoom });
      const id = addArrows();
      // The layer's own range goes by the zoom that the map counts.
      store().setLayerStyle(id, { minZoom: zoom });
      await settle();
      return (layer(id).metadata.dynamicalArrows as { drawn: { grid: object } }).drawn.grid;
    };
    for (const [projection, sameZoom] of [
      ["mercator", 4],
      // MapLibre draws its globe twice as large in a view at 60 degrees as in one at the equator.
      ["globe", 3],
    ] as const) {
      const { preferences } = store();
      store().setPreferences({ ...preferences, map: { ...preferences.map, projection } });
      const usual = await gridAt(sameZoom, null);
      // The scale of zoom 4 where tiles have 512 pixels, and of zoom 5 where they have 256.
      for (const zoom of [4, 5])
        assert.deepEqual(await gridAt(zoom, 18_489_298), usual, projection);
    }
  });

  it("follows only the host's map in a shared session", async () => {
    store().setCollaboration({ isActive: true, role: "guest" });
    const id = addArrows();
    moveTo(60, 45);
    await settle();
    assert.deepEqual(opened, []);
    store().setCollaboration({ role: "host" });
    await settle();
    assert.ok(reaches(id, 60, 45));
  });

  it("waits for a view that a map has measured", async () => {
    // A jump asked for in the store: the box is still the one before it.
    store().setMapView({ center: [100, 0], zoom: 5 });
    const id = addArrows();
    await settle();
    assert.deepEqual(opened, []);
    moveTo(100, 0);
    await settle();
    assert.ok(reaches(id, 100, 0));
    store().setMapView({ center: [60, 0], bbox: [48, Number.NaN, 72, 8] });
    await settle();
    assert.equal(opened.length, 1);
  });

  it("stops when it is told to", async () => {
    const id = addArrows();
    stop();
    await settle();
    moveTo(60, 45);
    await settle();
    assert.equal(layer(id).geojson?.features.length, 0);
  });

  it("takes from a project file only what has the right form", async () => {
    const info = (dynamicalArrows: unknown, type = "geojson") =>
      arrowLayerInfo({ type, metadata: { dynamicalArrows } } as unknown as GeoLibreLayer);
    const wind = { dataset: "gfs", variable: "wind_u_10m", slice: { time: 5 } };
    const grid = {
      size: 320,
      chessboard: false,
      thinsOut: true,
      west: 1,
      east: 9,
      north: 1,
      south: 9,
    };
    const drawn = { slice: { time: 5 }, grid };
    assert.deepEqual(info({ ...wind, drawn, more: 1 }), { ...wind, drawn });
    for (const broken of [
      undefined,
      null,
      "gfs",
      [wind],
      { ...wind, dataset: 5 },
      { ...wind, variable: null },
      { ...wind, slice: undefined },
      { ...wind, slice: { time: "5" } },
      { ...wind, slice: { time: null } },
    ]) {
      assert.equal(info(broken), null, JSON.stringify(broken));
    }
    assert.equal(info(wind, "raster"), null);
    // The wind can be read again, whatever is wrong with the arrows' own record.
    for (const broken of [
      5,
      { slice: { time: 5 } },
      { ...drawn, slice: 5 },
      { ...drawn, grid: { ...grid, size: 1e999 } },
      { ...drawn, grid: { ...grid, chessboard: undefined } },
      { ...drawn, grid: { ...grid, west: "1" } },
      { ...drawn, grid: { ...grid, thinsOut: "yes" } },
    ]) {
      assert.deepEqual(info({ ...wind, drawn: broken }), wind, JSON.stringify(broken));
    }

    const id = addArrows({ drawn: { slice: { time: 5 }, grid: "everything" } });
    await settle();
    assert.ok(reaches(id, -30, 45));
  });
});
