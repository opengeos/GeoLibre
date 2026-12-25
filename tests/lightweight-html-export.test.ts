import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import type { AutoLegendEntry } from "../apps/geolibre-desktop/src/lib/auto-legend";
import {
  buildLightweightHtml,
  lightweightExportCandidates,
  lightweightLegendEntries,
  withIdentifyTarget,
} from "../apps/geolibre-desktop/src/lib/lightweight-html-export";

function pointLayer(id: string, patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "Padova" },
          geometry: { type: "Point", coordinates: [11.877, 45.407] },
        },
      ],
    },
    ...patch,
  };
}

function project(layers: GeoLibreLayer[], patch: Partial<GeoLibreProject> = {}): GeoLibreProject {
  return {
    ...createEmptyProject("Padova"),
    basemapStyleUrl: "https://tiles.openfreemap.org/styles/liberty",
    mapView: { center: [11.88, 45.41], zoom: 12, bearing: 0, pitch: 0 },
    layers,
    ...patch,
  };
}

function legendEntry(patch: Partial<AutoLegendEntry>): AutoLegendEntry {
  return {
    id: "services",
    name: "Services",
    defaultName: "Services",
    shape: "circle",
    headerSwatch: { color: "#123456" },
    rows: [],
    gradient: null,
    opacity: 1,
    custom: false,
    standalone: false,
    hidden: false,
    ...patch,
  };
}

/** The addProjectLayer spec of a layer in the page, parsed back. */
function layerSpec(html: string, id: string): Record<string, unknown> | undefined {
  const line = html
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text.startsWith("addProjectLayer(") && text.includes(`"id":"${id}"`));
  return line
    ? (JSON.parse(line.slice("addProjectLayer(".length, line.lastIndexOf(", "))) as Record<
        string,
        unknown
      >)
    : undefined;
}

/** The page's config object, parsed back from its inline script. */
function pageConfig(html: string): Record<string, unknown> {
  const match = /var config = (\{[\s\S]*?\});\n {4}<\/script>/.exec(html);
  assert.ok(match, "the page carries a config script");
  return JSON.parse(match[1]) as Record<string, unknown>;
}

describe("buildLightweightHtml", () => {
  it("draws the project with MapLibre directly, without the GeoLibre app", () => {
    const { html, skippedLayers } = buildLightweightHtml({
      project: project([pointLayer("services")]),
      title: "Padova",
    });
    assert.ok(html.includes("unpkg.com/maplibre-gl@"), "loads MapLibre GL JS");
    assert.ok(!html.includes("<iframe"), "no app iframe");
    assert.ok(!html.includes("web.geolibre.app"), "does not load the hosted app");
    assert.ok(html.includes('map.addSource("services-source"'), "adds the layer source");
    assert.ok(html.includes('"type": "circle"') || html.includes('"type":"circle"'));
    assert.deepEqual(skippedLayers, []);
    const config = pageConfig(html);
    assert.equal(config.style, "https://tiles.openfreemap.org/styles/liberty");
    assert.deepEqual(config.view, { center: [11.88, 45.41], zoom: 12, bearing: 0, pitch: 0 });
  });

  it("leaves hidden layers out and names the ones it cannot draw", () => {
    const pmtiles: GeoLibreLayer = {
      ...pointLayer("tiles"),
      name: "Vector tiles",
      type: "pmtiles",
      geojson: undefined,
      source: { url: "pmtiles://https://example.com/a.pmtiles" },
    };
    const { html, skippedLayers } = buildLightweightHtml({
      project: project([pointLayer("hidden", { visible: false }), pmtiles, pointLayer("shown")]),
      title: "Padova",
    });
    assert.ok(!html.includes('"hidden-source"'), "a hidden layer is not exported");
    assert.ok(html.includes('"shown-source"'));
    assert.deepEqual(skippedLayers, ["Vector tiles"]);
  });

  it("keeps layer order and scales opacity by the layer opacity", () => {
    const { html } = buildLightweightHtml({
      project: project([pointLayer("bottom", { opacity: 0.5 }), pointLayer("top")]),
      title: "Padova",
    });
    assert.ok(html.indexOf('"bottom-source"') < html.indexOf('"top-source"'));
    const line = html
      .split("\n")
      .map((text) => text.trim())
      .find((text) => text.startsWith("addProjectLayer(") && text.includes('"id":"bottom"'));
    assert.ok(line);
    const spec = JSON.parse(line.slice("addProjectLayer(".length, line.lastIndexOf(", "))) as {
      paint: Record<string, unknown>;
    };
    const paint = spec.paint;
    assert.equal(typeof paint["circle-opacity"], "number");
    assert.ok((paint["circle-opacity"] as number) <= 0.5);
  });

  it("keeps each layer's zoom window and basemap anchor", () => {
    const { html } = buildLightweightHtml({
      project: project([
        pointLayer("streets", {
          beforeId: "waterway_line_label",
          style: { ...DEFAULT_LAYER_STYLE, minZoom: 15, maxZoom: 16.5 },
        }),
        pointLayer("everywhere"),
      ]),
      title: "Padova",
    });
    const line = (id: string) =>
      html
        .split("\n")
        .map((text) => text.trim())
        .find((text) => text.startsWith("addProjectLayer(") && text.includes(`"id":"${id}"`)) ?? "";
    assert.ok(line("streets").includes('"minzoom":15'));
    assert.ok(line("streets").includes('"maxzoom":16.5'));
    assert.ok(line("streets").endsWith(', "waterway_line_label");'));
    assert.ok(!line("everywhere").includes("minzoom"), "a full range is left out");
    assert.ok(line("everywhere").endsWith(", null);"));
  });

  it("keeps legend entries only for the layers the page draws", () => {
    const pmtiles: GeoLibreLayer = {
      ...pointLayer("tiles"),
      name: "Vector tiles",
      type: "pmtiles",
      geojson: undefined,
      source: { url: "pmtiles://https://example.com/a.pmtiles" },
    };
    const { html } = buildLightweightHtml({
      project: project([pmtiles, pointLayer("services")]),
      title: "Padova",
      legend: {
        title: "Legenda",
        entries: [
          legendEntry({ id: "tiles", name: "Vector tiles" }),
          legendEntry({ id: "services", name: "Services" }),
          legendEntry({ id: "custom:1", name: "Note", standalone: true }),
        ],
        low: "Basso",
        high: "Alto",
      },
    });
    const legend = pageConfig(html).legend as { entries: { name: string }[] };
    assert.deepEqual(
      legend.entries.map((entry) => entry.name),
      ["Services", "Note"],
    );
  });

  it("folds group visibility and opacity into the layers", () => {
    const { html } = buildLightweightHtml({
      project: project(
        [
          pointLayer("in-hidden-group", { groupId: "hidden" }),
          pointLayer("in-faded-group", { groupId: "faded" }),
        ],
        {
          layerGroups: [
            { id: "hidden", name: "Hidden", collapsed: false, visible: false, opacity: 1 },
            { id: "faded", name: "Faded", collapsed: false, visible: true, opacity: 0.4 },
          ],
        },
      ),
      title: "Padova",
    });
    assert.equal(layerSpec(html, "in-hidden-group"), undefined, "a hidden group hides its layers");
    const paint = layerSpec(html, "in-faded-group")?.paint as Record<string, number>;
    assert.ok(paint["circle-opacity"] <= 0.4, "group opacity multiplies the layer's");
  });

  it("applies the layer's authored filter to the drawn features", () => {
    const filter = ["==", ["get", "name"], "Padova"];
    const { html } = buildLightweightHtml({
      project: project([pointLayer("filtered", { filterExpression: filter }), pointLayer("all")]),
      title: "Padova",
    });
    // Each render layer is also filtered to its geometry, as on the live map.
    const filtered = layerSpec(html, "filtered")?.filter as unknown[];
    assert.equal(filtered[0], "all");
    assert.ok(
      filtered.some((part) => JSON.stringify(part) === JSON.stringify(filter)),
      "the authored filter is kept",
    );
    assert.ok(!JSON.stringify(layerSpec(html, "all")?.filter).includes("Padova"));
  });

  it("draws a polygon's outline as its own line layer, as the map does", () => {
    const square = (x: number) => ({
      type: "Feature" as const,
      properties: { name: `Lot ${x}` },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [x, 45],
            [x + 0.01, 45],
            [x + 0.01, 45.01],
            [x, 45.01],
            [x, 45],
          ],
        ],
      },
    });
    const { html } = buildLightweightHtml({
      project: project([
        pointLayer("boundary", {
          // An outline-only boundary: no fill, a thick dashed stroke.
          style: {
            ...DEFAULT_LAYER_STYLE,
            fillOpacity: 0,
            strokeColor: "#dc2626",
            strokeWidth: 5,
            strokeDash: [2, 2],
          },
          geojson: { type: "FeatureCollection", features: [square(11.87)] },
        }),
      ]),
      title: "Padova",
    });
    assert.equal(layerSpec(html, "boundary")?.type, "fill");
    const outline = layerSpec(html, "boundary::line");
    assert.equal(outline?.type, "line", "the outline is drawn even with no fill");
    const paint = outline?.paint as Record<string, unknown>;
    assert.equal(paint["line-width"], 5);
    assert.ok(paint["line-dasharray"], "the dash survives");
    assert.ok(html.indexOf('"id":"boundary"') < html.indexOf('"id":"boundary::line"'));
    // Clicking the outline opens the boundary's popup.
    assert.deepEqual(pageConfig(html).popupLayers, { "boundary::line": "boundary" });
  });

  it("draws a heatmap layer as a heatmap", () => {
    const { html } = buildLightweightHtml({
      project: project([
        pointLayer("incidents", {
          style: {
            ...DEFAULT_LAYER_STYLE,
            pointRenderer: "heatmap",
            labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name" },
          },
        }),
      ]),
      title: "Padova",
    });
    assert.equal(layerSpec(html, "incidents")?.type, "heatmap");
    assert.ok(!html.includes('"type":"circle"'), "no plain circles");
    assert.ok(!html.includes("addLabelLayer({"), "the map shows no labels on a heatmap");
  });

  it("draws a clustered layer as points and reports it", () => {
    const { html, unclusteredLayers } = buildLightweightHtml({
      project: project([
        pointLayer("stops", {
          name: "Bus stops",
          style: { ...DEFAULT_LAYER_STYLE, pointRenderer: "cluster" },
        }),
        pointLayer("plain"),
      ]),
      title: "Padova",
    });
    assert.equal(layerSpec(html, "stops")?.type, "circle");
    assert.deepEqual(unclusteredLayers, ["Bus stops"]);
  });

  it("still draws a line layer whose style has extrusion switched on", () => {
    const { html } = buildLightweightHtml({
      project: project([
        pointLayer("route", {
          style: { ...DEFAULT_LAYER_STYLE, extrusionEnabled: true },
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: {},
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [11.87, 45.4],
                    [11.89, 45.42],
                  ],
                },
              },
            ],
          },
        }),
      ]),
      title: "Padova",
    });
    assert.equal(layerSpec(html, "route")?.type, "line");
  });

  it("draws every geometry of a layer that mixes them", () => {
    const { html } = buildLightweightHtml({
      project: project([
        pointLayer("mixed", {
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: {},
                geometry: { type: "Point", coordinates: [11.88, 45.41] },
              },
              {
                type: "Feature",
                properties: {},
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [11.87, 45.4],
                    [11.89, 45.42],
                  ],
                },
              },
            ],
          },
        }),
      ]),
      title: "Padova",
    });
    assert.equal(layerSpec(html, "mixed")?.type, "line");
    assert.equal(layerSpec(html, "mixed::circle")?.type, "circle");
  });

  it("gives layers without a popup config the default click popup", () => {
    const { html } = buildLightweightHtml({
      project: project([pointLayer("default"), pointLayer("off", { popup: { click: false } })]),
      title: "Padova",
    });
    const popups = pageConfig(html).popups as Record<string, { t?: string; r?: unknown[] }[]>;
    assert.equal(popups.default?.[0]?.t !== undefined, true, "default layers open a popup");
    assert.ok((popups.default?.[0]?.r ?? []).length > 0, "with the feature's fields");
    assert.equal(popups.off, undefined, "click: false keeps it off");
  });

  it("opens click popups only on the project's Identify layers", () => {
    const build = (identify: string | string[] | null) =>
      pageConfig(
        buildLightweightHtml({
          project: project([pointLayer("hexagons"), pointLayer("boundary")], {
            interaction: { identify },
          }),
          title: "Padova",
        }).html,
      ).popups as Record<string, unknown>;
    assert.deepEqual(Object.keys(build(["hexagons"])), ["hexagons"]);
    assert.deepEqual(Object.keys(build("boundary")), ["boundary"]);
    assert.deepEqual(Object.keys(build("all")).sort(), ["boundary", "hexagons"]);
    assert.deepEqual(Object.keys(build(null)), [], "identify off opens none");
  });

  it("falls back to a blank style when the basemap is hidden", () => {
    const { html } = buildLightweightHtml({
      project: project([pointLayer("services")], { basemapVisible: false }),
      title: "Padova",
    });
    const style = pageConfig(html).style as Record<string, unknown>;
    assert.equal(style.version, 8);
  });

  it("escapes the title and keeps project text from closing the script", () => {
    const evil = "</script><script>alert(1)</script>";
    const { html } = buildLightweightHtml({
      project: project([
        pointLayer("services", {
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: { name: evil },
                geometry: { type: "Point", coordinates: [11.8, 45.4] },
              },
            ],
          },
        }),
      ]),
      title: "<b>Padova</b>",
      legend: {
        title: evil,
        entries: [legendEntry({ id: "services", name: evil })],
        low: "Low",
        high: "High",
      },
    });
    assert.ok(html.includes("<title>&lt;b&gt;Padova&lt;/b&gt;</title>"));
    assert.equal(html.split("</script><script>alert(1)").length, 1, "no raw script break-out");
  });

  it("sets the page language from a valid tag only", () => {
    const build = (lang: string | undefined) =>
      buildLightweightHtml({ project: project([]), title: "x", lang }).html;
    assert.ok(build("it").includes('<html lang="it">'));
    assert.ok(build('it"><script>').includes('<html lang="en">'));
  });

  it("omits an empty legend", () => {
    const { html } = buildLightweightHtml({
      project: project([pointLayer("services")]),
      title: "Padova",
      legend: { title: "Legenda", entries: [], low: "Basso", high: "Alto" },
    });
    assert.equal(pageConfig(html).legend, null);
  });
});

describe("withIdentifyTarget", () => {
  const popupLayers = (target: unknown) =>
    Object.keys(
      pageConfig(
        buildLightweightHtml({
          project: withIdentifyTarget(
            project([pointLayer("hexagons"), pointLayer("boundary")]),
            target,
          ),
          title: "Padova",
        }).html,
      ).popups as Record<string, unknown>,
    ).sort();

  it("limits the page's click popups to the target a scripting caller passes", () => {
    assert.deepEqual(popupLayers(["hexagons"]), ["hexagons"]);
    assert.deepEqual(popupLayers("boundary"), ["boundary"]);
    assert.deepEqual(popupLayers("all"), ["boundary", "hexagons"]);
    assert.deepEqual(popupLayers(null), [], "null turns Identify off");
  });

  it("keeps the project's own target when none, or an invalid one, is passed", () => {
    assert.deepEqual(popupLayers(undefined), ["boundary", "hexagons"]);
    assert.deepEqual(popupLayers(42), ["boundary", "hexagons"]);
    const saved = project([pointLayer("hexagons")], {
      interaction: { identify: "hexagons", controls: { search: true } },
    });
    assert.equal(withIdentifyTarget(saved, undefined), saved);
    assert.deepEqual(withIdentifyTarget(saved, "all").interaction, {
      identify: "all",
      controls: { search: true },
    });
  });
});

describe("lightweightLegendEntries", () => {
  const entry = (patch: Partial<AutoLegendEntry>): AutoLegendEntry => ({
    id: "services",
    name: "Services",
    defaultName: "Services",
    shape: "circle",
    headerSwatch: { color: "#123456" },
    rows: [],
    gradient: null,
    opacity: 1,
    custom: false,
    standalone: false,
    hidden: false,
    ...patch,
  });
  const labels = { low: "Basso", high: "Alto" };

  it("keeps the entries of exported layers and drops hidden ones", () => {
    const result = lightweightLegendEntries(
      [
        entry({}),
        entry({ id: "other", name: "Other" }),
        entry({ id: "custom:1", name: "Note", standalone: true }),
        entry({ id: "services", name: "Hidden", hidden: true }),
      ],
      new Set(["services"]),
      labels,
    );
    assert.deepEqual(
      result.map((item) => item.name),
      ["Services", "Note"],
    );
    assert.equal(result[0].color, "#123456", "a single-symbol entry keeps its swatch");
  });

  it("keeps visible class rows and labels open gradient ends", () => {
    const [result] = lightweightLegendEntries(
      [
        entry({
          fieldLabel: "minutes",
          rows: [
            {
              key: "a",
              label: "< 5",
              defaultLabel: "< 5",
              color: "#1a9850",
              shape: "square",
              hidden: false,
            },
            {
              key: "b",
              label: "5 - 10",
              defaultLabel: "5 - 10",
              color: "#fee08b",
              shape: "square",
              hidden: true,
            },
          ],
          gradient: { colors: ["#000", "#fff"], minLabel: null, maxLabel: "100" },
        }),
      ],
      new Set(["services"]),
      labels,
    );
    assert.equal(result.caption, "minutes");
    assert.equal(result.color, null, "rows describe it, so no heading swatch");
    assert.deepEqual(
      result.rows.map((row) => row.label),
      ["< 5"],
    );
    assert.deepEqual(result.gradient, { colors: ["#000", "#fff"], min: "Basso", max: "100" });
  });

  it("leaves out the geometry generator's shapes, which the page does not draw", () => {
    const row = (key: string, generated?: true): AutoLegendEntry["rows"][number] => ({
      key,
      label: key,
      defaultLabel: key,
      color: "#2563eb",
      shape: "square",
      hidden: false,
      ...(generated ? { generated } : {}),
    });
    const [single, classed] = lightweightLegendEntries(
      [entry({ rows: [row("arrow", true)] }), entry({ rows: [row("a"), row("arrow", true)] })],
      new Set(["services"]),
      labels,
    );
    assert.deepEqual(single.rows, []);
    assert.equal(single.color, "#123456", "the layer's own symbol is all there is to show");
    assert.deepEqual(
      classed.rows.map(({ label }) => label),
      ["a"],
    );
  });
});

describe("lightweightExportCandidates", () => {
  it("keeps the visible layers in order", () => {
    const layers = [pointLayer("a"), pointLayer("b", { visible: false }), pointLayer("c")];
    assert.deepEqual(
      lightweightExportCandidates(layers).map((layer) => layer.id),
      ["a", "c"],
    );
  });
});
