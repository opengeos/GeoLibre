import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, parseProject, type GeoLibreLayer } from "@geolibre/core";
import {
  getRegisteredPMTilesArchive,
  sourceId,
  unregisterPMTilesArchive,
} from "@geolibre/map/headless";
import { cogPreviewStyle } from "../apps/geolibre-mcp-app/src/cog-preview";
import {
  collectClickedFeatures,
  createFeatureInspectorElement,
  formatFeatureCellValue,
  sanitizePreviewPopup,
  type IdentifiedFeatureItem,
} from "../apps/geolibre-mcp-app/src/feature-inspector";
import {
  boundsFromCorners,
  buildLayerInspectorEntries,
  getPreviewLayerBounds,
  renderLayerInspector,
} from "../apps/geolibre-mcp-app/src/layer-inspector";
import {
  buildPreviewLegendModel,
  formatDistinctLegendPair,
  renderLegendPanel,
  resolveColorbarColors,
  sanitizeCssColor,
} from "../apps/geolibre-mcp-app/src/legend-panel";
import {
  getPreviewLocale,
  onPreviewLocaleChange,
  previewI18n,
  registerPreviewCatalog,
  resolvePreviewLocale,
  setPreviewLocale,
} from "../apps/geolibre-mcp-app/src/preview-i18n";
import {
  createScreenReaderAnnouncer,
  escapeSelectorValue,
  extractPreviewSessionId,
  focusToolbarButton,
  isCompactViewport,
  parsePreviewResponse,
  parseToolResultPath,
  preserveContainerFocus,
  renderPreviewToolbar,
  resolveHostHeight,
  updatePreviewLandmarks,
} from "../apps/geolibre-mcp-app/src/preview-toolbar";
import {
  findErrorLayer,
  fitMapToBounds,
  formatErrorSource,
  planPreviewLayers,
  registerConsentPMTiles,
  resetFailedPMTilesArchive,
  safeErrorMessage,
} from "../apps/geolibre-mcp-app/src/render-helpers";
import {
  formatStatusAnnouncement,
  hasVisibleStatus,
  renderStatusBanner,
} from "../apps/geolibre-mcp-app/src/status-banner";
import "./helpers/dom";

afterEach(() => {
  setPreviewLocale("en");
  document.body.replaceChildren();
});

function makeLayer(
  id: string,
  type: GeoLibreLayer["type"] = "geojson",
  extra: Partial<GeoLibreLayer> = {},
): GeoLibreLayer {
  return {
    id,
    name: id,
    type,
    visible: true,
    opacity: 1,
    source: { type: "geojson" },
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...extra,
  };
}

function makeProject(layers: GeoLibreLayer[], extra: Record<string, unknown> = {}) {
  return parseProject(
    JSON.stringify({
      version: "0.2.0",
      name: "Inspector Test",
      mapView: { center: [-83.92, 35.96], zoom: 11 },
      layers,
      ...extra,
    }),
  );
}

describe("MCP preview layer inspector", () => {
  it("computes bounds from GeoJSON, stored metadata, image corners, and discovered extents", () => {
    const geojsonLayer = makeLayer("parks", "geojson", {
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { name: "A" },
            geometry: { type: "Point", coordinates: [-84, 35] },
          },
          {
            type: "Feature",
            properties: { name: "B" },
            geometry: { type: "Point", coordinates: [-83, 36] },
          },
        ],
      },
    });
    assert.deepEqual(getPreviewLayerBounds(geojsonLayer), [-84, 35, -83, 36]);

    const imageLayer = makeLayer("overlay", "image", {
      source: {
        type: "image",
        url: "https://images.example.test/overlay.png",
        coordinates: [
          [-10, 20],
          [10, 20],
          [10, 5],
          [-10, 5],
        ],
      },
    });
    assert.deepEqual(getPreviewLayerBounds(imageLayer), [-10, 5, 10, 20]);

    const cogLayer = makeLayer("dem", "cog", {
      source: { type: "raster", url: "https://cogs.example.test/dem.tif" },
    });
    assert.equal(getPreviewLayerBounds(cogLayer), null);
    const discovered = new Map<string, [number, number, number, number]>([
      ["dem", [-120, 34, -118, 36]],
    ]);
    assert.deepEqual(getPreviewLayerBounds(cogLayer, discovered), [-120, 34, -118, 36]);
    assert.equal(boundsFromCorners([[0, 95]]), null);
  });

  it("builds top-to-bottom layer entries with visibility overrides, groups, and unsupported reasons", () => {
    const project = makeProject(
      [
        makeLayer("base-poly", "geojson", {
          name: "Parcels",
          style: { ...DEFAULT_LAYER_STYLE, fillColor: "#2563eb" },
          geojson: {
            type: "FeatureCollection",
            features: [
              { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 2] } },
            ],
          },
        }),
        makeLayer("hidden-pts", "geojson", {
          name: "Stations",
          groupId: "grp-1",
          geojson: {
            type: "FeatureCollection",
            features: [],
          },
        }),
        makeLayer("cloud", "lidar", { name: "Point cloud" }),
      ],
      {
        layerGroups: [
          { id: "grp-1", name: "Transit", collapsed: false, visible: false, opacity: 1 },
        ],
      },
    );

    const visibility = new Map<string, boolean>([["base-poly", false]]);
    const entries = buildLayerInspectorEntries(project, visibility);
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["cloud", "hidden-pts", "base-poly"],
    );
    assert.equal(entries[0].supported, false);
    assert.ok(entries[0].unsupportedReason);
    assert.equal(entries[1].groupName, "Transit");
    assert.equal(entries[1].visible, false);
    assert.equal(entries[2].visible, false);
    assert.equal(entries[2].swatchColor, "#2563eb");
    assert.deepEqual(entries[2].bounds, [1, 2, 1, 2]);
  });

  it("renders accessible toggle and zoom controls and dispatches user actions", () => {
    const container = document.createElement("aside");
    document.body.append(container);
    const toggled: Array<[string, boolean]> = [];
    const zoomed: string[] = [];
    let resetCount = 0;
    let closeCount = 0;

    const project = makeProject([
      makeLayer("parks", "geojson", {
        name: "City Parks",
        geojson: {
          type: "FeatureCollection",
          features: [
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [5, 10] } },
          ],
        },
      }),
      makeLayer("lidar-1", "lidar", { name: "Scan" }),
    ]);

    const entries = buildLayerInspectorEntries(project, new Map());
    renderLayerInspector(container, entries, {
      onToggleVisibility: (id, vis) => toggled.push([id, vis]),
      onZoomToLayer: (id) => zoomed.push(id),
      onResetView: () => {
        resetCount += 1;
      },
      onClose: () => {
        closeCount += 1;
      },
    });

    const lidarToggle = container.querySelector<HTMLButtonElement>(
      'button[data-layer-toggle="lidar-1"]',
    )!;
    assert.equal(lidarToggle.disabled, true);
    assert.equal(lidarToggle.getAttribute("role"), "switch");

    const parksToggle = container.querySelector<HTMLButtonElement>(
      'button[data-layer-toggle="parks"]',
    )!;
    assert.equal(parksToggle.disabled, false);
    assert.equal(parksToggle.getAttribute("aria-checked"), "true");
    parksToggle.click();
    assert.deepEqual(toggled, [["parks", false]]);

    const parksZoom = container.querySelector<HTMLButtonElement>(
      'button[data-layer-zoom="parks"]',
    )!;
    assert.equal(parksZoom.disabled, false);
    parksZoom.click();
    assert.deepEqual(zoomed, ["parks"]);

    const lidarZoom = container.querySelector<HTMLButtonElement>(
      'button[data-layer-zoom="lidar-1"]',
    )!;
    assert.equal(lidarZoom.disabled, true);

    container
      .querySelector<HTMLButtonElement>('button[data-inspector-action="reset-view"]')
      ?.click();
    container.querySelector<HTMLButtonElement>('button[data-inspector-action="close"]')?.click();
    assert.equal(resetCount, 1);
    assert.equal(closeCount, 1);
  });
});

describe("MCP preview legends and colorbars", () => {
  it("resolves named, reversed, custom, and unknown colorbars safely", () => {
    const viridis = resolveColorbarColors("viridis");
    const viridisRev = resolveColorbarColors("viridis_r");
    assert.ok(viridis.length >= 2);
    assert.deepEqual(viridisRev, [...viridis].reverse());

    const custom = resolveColorbarColors("viridis", "#ff0000, #00ff00, #0000ff", "custom");
    assert.deepEqual(custom, ["#ff0000", "#00ff00", "#0000ff"]);

    const fallback = resolveColorbarColors("not-a-real-ramp");
    assert.equal(fallback.length, 3);

    assert.equal(sanitizeCssColor("#3b82f6"), "#3b82f6");
    assert.equal(sanitizeCssColor("rgb(10, 20, 30)"), "rgb(10, 20, 30)");
    assert.equal(sanitizeCssColor("url(https://evil.test/x.png)"), "#94a3b8");
  });

  it("builds legend sections and colorbars from layer styling, project.legend, and components state", () => {
    const project = makeProject(
      [
        makeLayer("pop", "geojson", {
          name: "Population",
          style: {
            ...DEFAULT_LAYER_STYLE,
            vectorStyleMode: "graduated",
            vectorStyleProperty: "density",
            vectorStyleStops: [
              { value: 0, color: "#fee5d9" },
              { value: 100, color: "#fcae91" },
              { value: 500, color: "#fb6a4a" },
            ],
          },
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: { density: 50 },
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [0, 0],
                      [1, 0],
                      [1, 1],
                      [0, 0],
                    ],
                  ],
                },
              },
            ],
          },
        }),
        makeLayer("dem", "cog", {
          name: "Elevation",
          source: { type: "raster", url: "https://cogs.example.test/dem.tif" },
          metadata: {
            rasterState: { mode: "single", colormap: "terrain", rescale: [[0, 3000]] },
          },
        }),
      ],
      {
        legend: {
          title: "Map Key",
          groupByLayer: true,
          order: ["pop", "dem"],
          overrides: { pop: { label: "Pop Density" } },
          panelVisible: true,
          customEntries: {
            "custom:1": {
              title: "Zones",
              items: [{ label: "Protected", color: "#22c55e", shape: "square" }],
            },
          },
        },
        plugins: {
          manifestUrls: [],
          activePluginIds: [],
          mapControlPositions: {},
          settings: {
            "maplibre-gl-components": {
              legend: {
                visible: true,
                legends: [
                  {
                    title: "Land Cover",
                    items: [{ label: "Forest", color: "#15803d", shape: "square" }],
                  },
                ],
              },
              colorbar: {
                visible: true,
                colorbars: [
                  {
                    mode: "named",
                    colormap: "viridis",
                    vmin: 0,
                    vmax: 100,
                    label: "Temperature",
                    units: "C",
                    orientation: "horizontal",
                  },
                ],
              },
            },
          },
        },
      },
    );

    const model = buildPreviewLegendModel(project, new Map(), "en");
    assert.equal(model.title, "Map Key");
    assert.equal(model.hasExplicitContent, true);
    assert.equal(model.colorbars.length, 1);
    assert.equal(model.colorbars[0].label, "Temperature");
    assert.equal(model.colorbars[0].minText, "0 C");
    assert.equal(model.colorbars[0].maxText, "100 C");

    const sectionTitles = model.sections.map((section) => section.title);
    assert.deepEqual(sectionTitles, ["Land Cover", "Pop Density", "Elevation", "Zones"]);
    assert.equal(model.sections[1].items.length, 3);
    assert.equal(model.sections[1].fieldLabel, "density");
    assert.ok(model.sections[2].gradient);
    assert.equal(model.sections[2].gradient?.maxLabel, "3,000");

    // Hiding a layer removes its derived section from the live legend.
    const hiddenModel = buildPreviewLegendModel(project, new Map([["pop", false]]), "en");
    assert.equal(
      hiddenModel.sections.some((section) => section.id === "pop"),
      false,
    );

    // DOM rendering supports collapse/expand and accessible colorbar labels.
    const panel = document.createElement("aside");
    document.body.append(panel);
    let collapsed = false;
    let closed = false;
    renderLegendPanel(panel, model, false, {
      onToggleCollapsed: () => {
        collapsed = !collapsed;
      },
      onClose: () => {
        closed = true;
      },
    });
    assert.ok(panel.querySelector('[role="img"][aria-label*="Temperature"]'));
    panel.querySelector<HTMLButtonElement>('button[data-legend-action="collapse"]')?.click();
    assert.equal(collapsed, true);
    panel.querySelector<HTMLButtonElement>('button[data-legend-action="close"]')?.click();
    assert.equal(closed, true);
  });
});

describe("MCP preview feature inspector", () => {
  it("formats values safely, downgrades remote popup images, and escapes malicious URLs", () => {
    const layer = makeLayer("sites", "geojson", {
      popup: {
        click: true,
        fields: [
          { field: "photo", kind: "image" },
          { field: "website", kind: "link" },
        ],
      },
    });
    const sanitized = sanitizePreviewPopup(layer);
    assert.equal(sanitized?.fields?.[0].kind, "text");
    assert.equal(sanitized?.fields?.[1].kind, "link");

    assert.equal(
      formatFeatureCellValue({ field: "a", label: "a", value: null, text: "", kind: "auto" }).kind,
      "empty",
    );
    assert.equal(
      formatFeatureCellValue({ field: "b", label: "b", value: true, text: "true", kind: "auto" })
        .kind,
      "boolean",
    );
    const num = formatFeatureCellValue(
      { field: "n", label: "n", value: 12345.5, text: "12345.5", kind: "auto" },
      "en-US",
    );
    assert.equal(num.kind, "number");
    assert.equal(num.text, "12,345.5");

    const safeUrl = formatFeatureCellValue({
      field: "u",
      label: "u",
      value: "https://geolibre.app/docs",
      text: "https://geolibre.app/docs",
      kind: "auto",
    });
    assert.equal(safeUrl.kind, "link");
    assert.equal(safeUrl.href, "https://geolibre.app/docs");

    const unsafeUrl = formatFeatureCellValue({
      field: "u",
      label: "u",
      value: "javascript:alert(1)",
      text: "javascript:alert(1)",
      kind: "link",
    });
    assert.equal(unsafeUrl.kind, "text");
    assert.equal(unsafeUrl.href, undefined);

    const inlineImg = formatFeatureCellValue({
      field: "thumb",
      label: "thumb",
      value: "data:image/png;base64,AAAA",
      text: "data:image/png;base64,AAAA",
      kind: "auto",
    });
    assert.equal(inlineImg.kind, "inline-image");

    const svgData = formatFeatureCellValue({
      field: "svg",
      label: "svg",
      value: "data:image/svg+xml;base64,PHN2Zz4=",
      text: "data:image/svg+xml;base64,PHN2Zz4=",
      kind: "auto",
    });
    assert.equal(svgData.kind, "text");
  });

  it("collects and deduplicates overlapping features and supports paging and keyboard controls", () => {
    const parks = makeLayer("parks", "geojson", { name: "Parks" });
    const trails = makeLayer("trails", "geojson", { name: "Trails" });

    const mockMap = {
      getLayer: (id: string) =>
        id === "layer-parks-fill" || id === "layer-parks-line" || id === "layer-trails-line"
          ? ({ id } as never)
          : undefined,
      queryRenderedFeatures: (_point: unknown, opts?: { layers?: string[] }) => {
        if (opts?.layers?.includes("layer-trails-line")) {
          return [
            {
              type: "Feature",
              id: 7,
              properties: { name: "River Trail", length_km: 12.4 },
              geometry: { type: "LineString", coordinates: [] },
            },
          ] as never;
        }
        return [
          {
            type: "Feature",
            id: 1,
            properties: { name: "<script>bad</script>", area: 4200 },
            geometry: { type: "Polygon", coordinates: [] },
          },
          // Duplicate hit from polygon fill + outline
          {
            type: "Feature",
            id: 1,
            properties: { name: "<script>bad</script>", area: 4200 },
            geometry: { type: "Polygon", coordinates: [] },
          },
        ] as never;
      },
    };

    const hits = collectClickedFeatures(mockMap, [10, 10], [parks, trails], new Map(), new Map());
    assert.equal(hits.length, 2);
    assert.equal(hits[0].layer.id, "trails");
    assert.equal(hits[1].layer.id, "parks");

    const announcements: string[] = [];
    let closed = false;
    const el = createFeatureInspectorElement(hits as IdentifiedFeatureItem[], {
      lngLat: { lng: -83.9207, lat: 35.9606 },
      locale: "en-US",
      onAnnounce: (msg) => announcements.push(msg),
      onClose: () => {
        closed = true;
      },
    });
    document.body.append(el);

    assert.ok(el.textContent?.includes("1 of 2"));
    assert.ok(el.textContent?.includes("River Trail"));
    assert.ok(el.textContent?.includes("35.96060, -83.92070"));

    // Next button advances to feature 2, safely escaping HTML tags in text.
    el.querySelector<HTMLButtonElement>('button[data-feature-nav="next"]')?.click();
    assert.ok(el.textContent?.includes("2 of 2"));
    assert.equal(el.querySelector("script"), null);
    assert.ok(el.textContent?.includes("<script>bad</script>"));
    assert.equal(announcements.length, 2);

    // Keyboard Escape closes the inspector.
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(closed, true);
  });
});

describe("MCP preview status banner and recovery", () => {
  it("renders blocked-connection recovery, failures with retry, and collapsible notices", () => {
    const el = document.createElement("section");
    document.body.append(el);
    let reviewed = 0;
    let retried = 0;
    let toggled = 0;
    let dismissed = 0;

    const emptyState = {
      loading: "",
      blockedOrigins: [],
      failures: [],
      notices: [],
      detailsExpanded: false,
      noticesDismissed: false,
      canRetry: true,
    };
    assert.equal(hasVisibleStatus(emptyState), false);
    renderStatusBanner(el, emptyState, {
      onReviewConnections: () => {},
      onRetry: () => {},
      onToggleDetails: () => {},
      onDismissNotices: () => {},
    });
    assert.equal(el.hidden, true);

    renderStatusBanner(
      el,
      {
        loading: "Loading map resources…",
        blockedOrigins: ["https://tiles.example.test"],
        failures: [{ source: "Tiles", message: "Connection declined", count: 3 }],
        notices: ["Layer “Scan” (LiDAR): requires a plugin renderer."],
        detailsExpanded: true,
        noticesDismissed: false,
        canRetry: true,
      },
      {
        onReviewConnections: () => {
          reviewed += 1;
        },
        onRetry: () => {
          retried += 1;
        },
        onToggleDetails: () => {
          toggled += 1;
        },
        onDismissNotices: () => {
          dismissed += 1;
        },
      },
    );

    assert.equal(el.hidden, false);
    assert.ok(el.textContent?.includes("External connections blocked (1 server)."));
    assert.ok(el.textContent?.includes("3 failures"));
    assert.ok(el.textContent?.includes("Layer “Scan”"));

    el.querySelector<HTMLButtonElement>('button[data-status-action="review-connections"]')?.click();
    el.querySelector<HTMLButtonElement>('button[data-status-action="retry"]')?.click();
    el.querySelector<HTMLButtonElement>('button[data-status-action="toggle-details"]')?.click();
    assert.equal(reviewed, 1);
    assert.equal(retried, 1);
    assert.equal(toggled, 1);

    // Dismiss button appears when only non-blocking notices remain.
    renderStatusBanner(
      el,
      {
        loading: "",
        blockedOrigins: [],
        failures: [],
        notices: ["Active plugins are not loaded in this preview."],
        detailsExpanded: false,
        noticesDismissed: false,
        canRetry: true,
      },
      {
        onReviewConnections: () => {},
        onRetry: () => {},
        onToggleDetails: () => {},
        onDismissNotices: () => {
          dismissed += 1;
        },
      },
    );
    el.querySelector<HTMLButtonElement>('button[data-status-action="dismiss"]')?.click();
    assert.equal(dismissed, 1);
  });
});

describe("MCP preview localization and RTL", () => {
  it("resolves host locales, sets document lang and dir, and falls back cleanly to English", () => {
    const changed: string[] = [];
    const unsubscribe = onPreviewLocaleChange((tag) => changed.push(tag));
    try {
      const es = setPreviewLocale("es-MX");
      assert.equal(es.catalog, "es");
      assert.equal(es.tag, "es-MX");
      assert.equal(es.dir, "ltr");
      assert.equal(document.documentElement.lang, "es-MX");
      assert.equal(document.documentElement.dir, "ltr");
      assert.equal(previewI18n.language, "es");

      const ar = setPreviewLocale("ar-SA");
      assert.equal(ar.catalog, "ar");
      assert.equal(ar.dir, "rtl");
      assert.equal(document.documentElement.dir, "rtl");

      const zhHk = resolvePreviewLocale("zh-Hant-HK");
      assert.equal(zhHk.catalog, "zh-HK");
      assert.equal(zhHk.dir, "ltr");

      const fallback = setPreviewLocale("xx-YY");
      assert.equal(fallback.catalog, "en");
      assert.equal(fallback.tag, "xx-YY");
      assert.equal(getPreviewLocale(), "xx-YY");
      assert.equal(previewI18n.t("mcpPreview.layers.title"), "Layers");

      assert.deepEqual(changed, ["es-MX", "ar-SA", "xx-YY"]);
    } finally {
      unsubscribe();
    }
  });
});

describe("MCP preview toolbar and render helpers", () => {
  it("renders toolbar controls, validates tool results, and adapts to compact viewports", async () => {
    assert.equal(isCompactViewport(400, 500), true);
    assert.equal(isCompactViewport(800, 300), true);
    assert.equal(isCompactViewport(800, 500), false);
    assert.equal(resolveHostHeight({ containerDimensions: { height: 420, width: 640 } }), 420);
    assert.equal(resolveHostHeight({ containerDimensions: { height: 640, width: 640 } }), 640);
    assert.equal(
      resolveHostHeight({ containerDimensions: { maxHeight: 360, maxWidth: 640 } }),
      360,
    );
    assert.equal(
      resolveHostHeight({ containerDimensions: { maxHeight: 1200, maxWidth: 640 } }),
      480,
    );
    assert.equal(resolveHostHeight({}), undefined);
    assert.equal(escapeSelectorValue('a"b'), CSS.escape('a"b'));

    assert.deepEqual(parseToolResultPath({ structuredContent: { path: "city.geolibre.json" } }), {
      ok: true,
      path: "city.geolibre.json",
    });
    assert.deepEqual(
      parseToolResultPath({ isError: true, content: [{ type: "text", text: "boom" }] }),
      {
        ok: false,
        error: "boom",
      },
    );
    assert.equal(parseToolResultPath({ structuredContent: {} }).ok, false);

    const shell = document.createElement("main");
    const map = document.createElement("div");
    const toolbar = document.createElement("div");
    const live = document.createElement("div");
    document.body.append(shell, map, toolbar, live);
    updatePreviewLandmarks(shell, map, toolbar);
    assert.equal(shell.getAttribute("aria-label"), "GeoLibre map preview");

    const clicks: string[] = [];
    renderPreviewToolbar(
      toolbar,
      {
        visible: true,
        layerCount: 3,
        layersOpen: true,
        hasLegend: true,
        legendOpen: false,
        blockedOriginCount: 2,
        dismissedNoticeCount: 1,
        compact: false,
      },
      {
        onToggleLayers: () => clicks.push("layers"),
        onToggleLegend: () => clicks.push("legend"),
        onResetView: () => clicks.push("reset"),
        onReviewConnections: () => clicks.push("connections"),
        onShowNotices: () => clicks.push("notices"),
      },
    );
    assert.equal(toolbar.hidden, false);
    assert.ok(toolbar.textContent?.includes("Layers (3)"));
    for (const action of ["layers", "legend", "reset-view", "connections", "notices"]) {
      toolbar.querySelector<HTMLButtonElement>(`button[data-toolbar-action="${action}"]`)?.click();
    }
    assert.deepEqual(clicks, ["layers", "legend", "reset", "connections", "notices"]);

    focusToolbarButton(toolbar, "legend");
    assert.equal((document.activeElement as HTMLElement | null)?.dataset.toolbarAction, "legend");

    const announce = createScreenReaderAnnouncer(live);
    announce("Layer shown");
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(live.textContent, "Layer shown");
  });

  it("plans renderable layers, formats and sanitizes map errors, and fits camera bounds", () => {
    const geo = makeLayer("parks", "geojson", {
      name: "Parks",
      geojson: { type: "FeatureCollection", features: [] },
    });
    const hiddenGeo = makeLayer("draft", "geojson", {
      name: "Draft",
      visible: false,
      geojson: { type: "FeatureCollection", features: [] },
    });
    const lidar = makeLayer("scan", "lidar", { name: "Scan" });

    const { plannedLayers, visibilityById } = planPreviewLayers([geo, hiddenGeo, lidar]);
    assert.deepEqual(
      plannedLayers.map((item) => item.layer.id),
      ["parks", "draft"],
    );
    assert.equal(visibilityById.get("draft"), false);

    const parksSource = sourceId("parks");
    assert.equal(findErrorLayer({ sourceId: parksSource }, [geo])?.id, "parks");
    assert.equal(
      formatErrorSource({ sourceId: parksSource, sourceLayer: "main" }, [geo]),
      `Parks (${parksSource} · main)`,
    );
    assert.equal(formatErrorSource({}, [geo]), "map style");
    assert.equal(
      safeErrorMessage("Failed https://tiles.example.test/secret/path?token=abc123"),
      "Failed https://tiles.example.test",
    );

    let eased = false;
    let fitted = false;
    const mockMap = {
      getZoom: () => 5,
      easeTo: () => {
        eased = true;
      },
      fitBounds: () => {
        fitted = true;
      },
    };
    fitMapToBounds(mockMap, [-83.9, 35.9, -83.9, 35.9]);
    assert.equal(eased, true);
    fitMapToBounds(mockMap, [-84, 35, -83, 36]);
    assert.equal(fitted, true);
  });

  it("handles review edge cases across feature dedup, legends, COG reversal, and session parsing", () => {
    // Distinct overlapping polygons without IDs stay separate while fill+outline dedups.
    const polyLayer = makeLayer("zones", "geojson", { name: "Zones" });
    const polyA = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    };
    const polyB = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 0],
        ],
      ],
    };
    const hits = collectClickedFeatures(
      {
        getLayer: (id: string) => (id === "layer-zones-fill" ? ({ id } as never) : undefined),
        queryRenderedFeatures: () =>
          [
            { type: "Feature", properties: { zone: "Park" }, geometry: polyA },
            { type: "Feature", properties: { zone: "Park" }, geometry: polyA },
            { type: "Feature", properties: { zone: "Park" }, geometry: polyB },
          ] as never,
      },
      [0, 0],
      [polyLayer],
      new Map(),
      new Map(),
    );
    assert.equal(hits.length, 2);

    // Fractional initialIndex normalizes safely and ArrowRight preserves focus on pager.
    const el = createFeatureInspectorElement(hits, { initialIndex: 0.5 });
    document.body.append(el);
    assert.ok(el.textContent?.includes("1 of 2"));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    assert.ok(el.textContent?.includes("2 of 2"));
    assert.equal((document.activeElement as HTMLElement | null)?.dataset.featureNav, "next");

    // Invalid CSS named colors are rejected; distinct compact bounds stay distinct.
    assert.equal(sanitizeCssColor("notacolor"), "#94a3b8");
    assert.equal(sanitizeCssColor("rebeccapurple"), "rebeccapurple");
    assert.deepEqual(resolveColorbarColors("viridis", ["red", "notacolor", "blue"], "custom"), [
      "red",
      "blue",
    ]);
    assert.deepEqual(formatDistinctLegendPair(10001, 10002, "en-US"), ["10,001", "10,002"]);

    // Truncated graduated stops preserve next stop boundary instead of >= on row 60.
    const stops61 = Array.from({ length: 61 }, (_, i) => ({ value: i, color: "#3b82f6" }));
    const gradProject = makeProject(
      [
        makeLayer("many", "geojson", {
          name: "Many",
          style: {
            ...DEFAULT_LAYER_STYLE,
            vectorStyleMode: "graduated",
            vectorStyleStops: stops61,
          },
          geojson: { type: "FeatureCollection", features: [] },
        }),
      ],
      {
        legend: {
          title: "Flat",
          groupByLayer: false,
          order: [],
          overrides: {
            "custom:1::p:0": { hidden: true },
          },
          customEntries: {
            "custom:1": {
              title: "Custom",
              items: [
                { label: "Hidden item", color: "#000000" },
                { label: "Shown item", color: "#ffffff" },
              ],
            },
          },
        },
        plugins: {
          manifestUrls: [],
          activePluginIds: [],
          mapControlPositions: {},
          settings: {
            "maplibre-gl-components": {
              colorbar: {
                visible: true,
                colorbars: [
                  {
                    mode: "named",
                    colormap: "viridis",
                    vmin: 10001,
                    vmax: 10002,
                    label: "Narrow",
                    units: "",
                    orientation: "vertical",
                  },
                ],
              },
            },
          },
        },
      },
    );
    const model = buildPreviewLegendModel(gradProject, new Map(), "en-US");
    assert.equal(model.groupByLayer, false);
    assert.equal(model.sections[0].hideHeading, true);
    assert.equal(model.sections[0].items.length, 60);
    assert.equal(model.sections[0].items[59].label, "59 - 60");
    assert.deepEqual(
      model.sections[1].items.map((item) => item.label),
      ["Shown item"],
    );
    assert.equal(model.colorbars[0].minText, "10,001");
    assert.equal(model.colorbars[0].maxText, "10,002");

    const legendPanel = document.createElement("aside");
    document.body.append(legendPanel);
    renderLegendPanel(legendPanel, model, false, {
      onToggleCollapsed: () => {},
      onClose: () => {},
    });
    assert.ok(legendPanel.querySelector(".legend-colorbar-vertical"));
    assert.equal(
      legendPanel.querySelector('[data-legend-section-id="many"] .legend-section-header'),
      null,
    );

    // COG reversal flag matches legend reversal.
    assert.equal(cogPreviewStyle({ colormap: "viridis", reversed: true }, 1).colormap, "viridis_r");
    assert.equal(cogPreviewStyle({ colormap: "viridis_r", reversed: true }, 1).colormap, "viridis");

    // Invalid layer swatch color is sanitized.
    const badSwatchProject = makeProject([
      makeLayer("bad-swatch", "geojson", {
        style: { ...DEFAULT_LAYER_STYLE, fillColor: "notacolor" },
        geojson: { type: "FeatureCollection", features: [] },
      }),
    ]);
    assert.equal(buildLayerInspectorEntries(badSwatchProject, new Map())[0].swatchColor, null);

    // Runtime catalog registration and session response parsing.
    registerPreviewCatalog("es", { layers: { title: "Capas" } });
    setPreviewLocale("es");
    assert.equal(previewI18n.t("mcpPreview.layers.title"), "Capas");
    assert.equal(extractPreviewSessionId({ previewId: "abc" }), "abc");
    assert.equal(parsePreviewResponse({ isError: true }).ok, false);
  });

  it("resets failed PMTiles archive registrations on retry only when unused by mounted layers", () => {
    const pmtilesLayer1 = makeLayer("pm-1", "pmtiles", {
      source: {
        type: "vector",
        url: "https://tiles.example.test/world.pmtiles",
        sourceLayers: [],
      },
      metadata: { sourceKind: "pmtiles-url", externalNativeLayer: true },
    });
    const pmtilesLayer2 = makeLayer("pm-2", "pmtiles", {
      source: {
        type: "vector",
        url: "https://tiles.example.test/world.pmtiles",
        sourceLayers: [],
      },
      metadata: { sourceKind: "pmtiles-url", externalNativeLayer: true },
    });
    const { plannedLayers } = planPreviewLayers([pmtilesLayer1, pmtilesLayer2]);
    const pmtilesKeys = new Set<string>();
    const abort = new AbortController();
    const fakeFetch = async () => ({ data: new ArrayBuffer(0) });

    registerConsentPMTiles(plannedLayers[0].layer, pmtilesKeys, fakeFetch, abort.signal);
    const key = [...pmtilesKeys][0];
    assert.ok(key);
    assert.ok(getRegisteredPMTilesArchive(key));

    // Another layer sharing the same archive is still mounted: keep the archive.
    assert.equal(
      resetFailedPMTilesArchive(
        plannedLayers[0].layer,
        plannedLayers,
        new Set(["pm-2"]),
        pmtilesKeys,
      ),
      false,
    );
    assert.equal(pmtilesKeys.has(key), true);

    // If disposal unregistered the shared archive while a sibling layer is mounted,
    // reconcile pmtilesKeys and restore the consent-backed archive.
    unregisterPMTilesArchive(key);
    assert.equal(getRegisteredPMTilesArchive(key), undefined);
    assert.equal(
      resetFailedPMTilesArchive(
        plannedLayers[0].layer,
        plannedLayers,
        new Set(["pm-2"]),
        pmtilesKeys,
      ),
      true,
    );
    assert.equal(pmtilesKeys.has(key), false);
    registerConsentPMTiles(plannedLayers[0].layer, pmtilesKeys, fakeFetch, abort.signal);
    assert.ok(getRegisteredPMTilesArchive(key));
    assert.equal(pmtilesKeys.has(key), true);

    // No mounted layer uses the archive: unregister and clear key so retry builds a fresh cache.
    const firstArchive = getRegisteredPMTilesArchive(key);
    assert.equal(
      resetFailedPMTilesArchive(plannedLayers[0].layer, plannedLayers, new Set(), pmtilesKeys),
      true,
    );
    assert.equal(pmtilesKeys.has(key), false);
    assert.equal(getRegisteredPMTilesArchive(key), undefined);

    registerConsentPMTiles(plannedLayers[0].layer, pmtilesKeys, fakeFetch, abort.signal);
    const rebuiltArchive = getRegisteredPMTilesArchive(key);
    assert.ok(rebuiltArchive);
    assert.notEqual(rebuiltArchive, firstArchive);
    resetFailedPMTilesArchive(plannedLayers[0].layer, plannedLayers, new Set(), pmtilesKeys);
  });

  it("preserves container focus across DOM rebuilds, formats status announcements, and localizes feature id", () => {
    // preserveContainerFocus keeps keyboard focus on a keyed button across rebuilds.
    const drawer = document.createElement("aside");
    document.body.append(drawer);
    const buildDrawer = () => {
      drawer.replaceChildren();
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.layerToggle = "layer-a";
      drawer.append(btn);
    };
    buildDrawer();
    const initialBtn = drawer.querySelector<HTMLButtonElement>('[data-layer-toggle="layer-a"]')!;
    initialBtn.focus();
    assert.equal(document.activeElement, initialBtn);
    preserveContainerFocus(drawer, buildDrawer);
    const rebuiltBtn = drawer.querySelector<HTMLButtonElement>('[data-layer-toggle="layer-a"]')!;
    assert.notEqual(rebuiltBtn, initialBtn);
    assert.equal(document.activeElement, rebuiltBtn);

    // Status banner allows dismissing notices even when failures are present,
    // and formatStatusAnnouncement includes undismissed notices only.
    const statusHost = document.createElement("section");
    document.body.append(statusHost);
    const statusState = {
      loading: "",
      blockedOrigins: ["https://tiles.example.test"],
      failures: [{ source: "Layer A", message: "HTTP 500", count: 1 }],
      notices: ["COG downsampled"],
      detailsExpanded: false,
      noticesDismissed: false,
      canRetry: true,
    };
    renderStatusBanner(statusHost, statusState, {
      onReviewConnections: () => {},
      onRetry: () => {},
      onToggleDetails: () => {},
      onDismissNotices: () => {},
    });
    assert.equal(statusHost.querySelector('[role="status"]'), null);
    assert.ok(statusHost.querySelector('button[data-status-action="dismiss"]'));
    const announcement = formatStatusAnnouncement(statusState);
    assert.match(announcement, /External connections blocked/i);
    assert.match(announcement, /1 loading failure/i);
    assert.match(announcement, /1 preview note/i);
    assert.equal(
      formatStatusAnnouncement({
        ...statusState,
        blockedOrigins: [],
        failures: [],
        noticesDismissed: true,
      }),
      "",
    );

    // Empty string is distinguished from null in feature cells.
    assert.equal(
      formatFeatureCellValue({ field: "a", label: "a", value: null, text: "", kind: "auto" }).text,
      previewI18n.t("mcpPreview.feature.emptyValue"),
    );
    assert.equal(
      formatFeatureCellValue({ field: "a", label: "a", value: "", text: "", kind: "auto" }).text,
      previewI18n.t("mcpPreview.feature.emptyString"),
    );

    // findErrorLayer recognizes COG preview image sources.
    const cogLayer = makeLayer("dem", "cog");
    assert.equal(findErrorLayer({ sourceId: "dem-cog-preview" }, [cogLayer])?.id, "dem");

    // Feature ID row uses the localized mcpPreview.feature.idLabel key.
    const layer = makeLayer("pts", "geojson");
    const popupEl = createFeatureInspectorElement(
      [
        {
          layer,
          feature: {
            type: "Feature",
            id: 42,
            geometry: { type: "Point", coordinates: [0, 0] },
            properties: {},
          },
          featureId: 42,
          properties: { name: "Station" },
        },
      ],
      { onClose: () => {} },
    );
    const rowLabels = Array.from(popupEl.querySelectorAll("tbody th")).map((th) => th.textContent);
    assert.equal(rowLabels[0], previewI18n.t("mcpPreview.feature.idLabel"));

    // preview-i18n.ts must not guard import.meta.glob behind a runtime typeof check.
    const i18nSource = readFileSync("apps/geolibre-mcp-app/src/preview-i18n.ts", "utf8");
    assert.equal(/typeof\s+import\.meta\.glob/.test(i18nSource), false);
  });
});
