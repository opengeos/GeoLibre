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
        entries: [
          { name: evil, shape: "circle", color: "#f00", rows: [], gradient: null, opacity: 1 },
        ],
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
      legend: { title: "Legenda", entries: [] },
    });
    assert.equal(pageConfig(html).legend, null);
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
