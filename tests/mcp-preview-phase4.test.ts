import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, parseProject, type GeoLibreLayer } from "@geolibre/core";
import type { McpUiHostCapabilities } from "@modelcontextprotocol/ext-apps";
import type * as maplibregl from "maplibre-gl";
import {
  buildSavedStateContext,
  buildSelectedFeatureContext,
  createPreviewAuthoringSession,
  extractFeatureGeometrySummary,
  getDirtyLayerVisibility,
  getGroupHiddenLayerIds,
  isCameraDirty,
  MAX_CONTEXT_PROPERTIES,
  MAX_CONTEXT_TEXT_LENGTH,
  MAX_CONTEXT_VALUE_LENGTH,
  normalizeCameraState,
  parsePreviewWriteResponse,
  redactContextPath,
  redactContextString,
  shareFeatureWithAi,
  type PreviewModelContextHost,
} from "../apps/geolibre-mcp-app/src/authoring-bridge";
import {
  createFeatureInspectorElement,
  type IdentifiedFeatureItem,
} from "../apps/geolibre-mcp-app/src/feature-inspector";
import {
  buildLayerInspectorEntries,
  renderLayerInspector,
} from "../apps/geolibre-mcp-app/src/layer-inspector";
import { setPreviewLocale } from "../apps/geolibre-mcp-app/src/preview-i18n";
import {
  applyPreviewHostContext,
  closedPreviewDrawers,
  focusOpenedDrawer,
  hasRenderableLegend,
  initialPreviewDrawers,
  parsePreviewResponse,
  preserveContainerFocus,
  reconcileCompactDrawers,
  renderPreviewToolbar,
} from "../apps/geolibre-mcp-app/src/preview-toolbar";
import {
  applyPreviewStyleToMap,
  computeGroupOpacityMultiplier,
  planPreviewLayers,
  readMapCamera,
  runAsyncLayerDiscovery,
  type PlannedPreviewLayer,
} from "../apps/geolibre-mcp-app/src/render-helpers";
import { renderStatusBanner } from "../apps/geolibre-mcp-app/src/status-banner";
import {
  applyLayerStyleDraftToLayer,
  applyLiveStyleInput,
  diffLayerStyleDraft,
  extractLayerStyleDraft,
  getLayerStyleEditMode,
  isLayerStyleDirty,
  normalizeHexColor,
} from "../apps/geolibre-mcp-app/src/style-editor";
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
      name: "Phase 4 Map",
      mapView: { center: [-83.92, 35.96], zoom: 11, bearing: 0, pitch: 0 },
      layers,
      ...extra,
    }),
  );
}

describe("Phase 4 dirty state tracking and write-back flows", () => {
  it("parses projectVersion from get_map_preview while remaining backward compatible", () => {
    const project = makeProject([makeLayer("parks")]);
    const withVersion = parsePreviewResponse({
      structuredContent: { project, previewId: "sess-1", projectVersion: "a".repeat(64) },
    });
    assert.equal(withVersion.ok, true);
    if (withVersion.ok) assert.equal(withVersion.projectVersion, "a".repeat(64));

    const withoutVersion = parsePreviewResponse({
      structuredContent: { project, previewId: "sess-1" },
    });
    assert.equal(withoutVersion.ok, true);
    if (withoutVersion.ok) assert.equal(withoutVersion.projectVersion, undefined);
  });

  it("detects camera and layer visibility changes and ignores hidden-group layers", () => {
    const saved = normalizeCameraState({
      center: [-83.92, 35.96],
      zoom: 11,
      bearing: 0,
      pitch: 0,
    });
    assert.equal(
      isCameraDirty(
        normalizeCameraState({
          center: [-83.92001, 35.96001],
          zoom: 11.005,
          bearing: 359.95,
          pitch: 0.1,
        }),
        saved,
      ),
      false,
    );
    assert.equal(
      isCameraDirty(
        normalizeCameraState({ center: [-83.95, 35.96], zoom: 11, bearing: 0, pitch: 0 }),
        saved,
      ),
      true,
    );

    const groupedProject = makeProject(
      [
        makeLayer("in-hidden-group", "geojson", {
          visible: true,
          groupId: "g-hidden",
          geojson: { type: "FeatureCollection", features: [] },
        }),
        makeLayer("top", "geojson", {
          visible: true,
          geojson: { type: "FeatureCollection", features: [] },
        }),
      ],
      {
        layerGroups: [
          { id: "g-hidden", name: "Hidden", visible: false, opacity: 1, collapsed: false },
        ],
      },
    );
    const hiddenGroupLayers = getGroupHiddenLayerIds(
      groupedProject.layers,
      groupedProject.layerGroups,
    );
    assert.equal(hiddenGroupLayers.has("in-hidden-group"), true);
    assert.equal(hiddenGroupLayers.has("top"), false);

    // Toggling a layer inside a hidden group locally must NOT report dirty visibility.
    const session = createPreviewAuthoringSession({
      project: groupedProject,
      previewId: "p-grp",
      projectVersion: "v1",
      initialVisibility: new Map([
        ["in-hidden-group", false],
        ["top", true],
      ]),
      callTool: (async () => ({ content: [], structuredContent: {} })) as never,
      host: {
        getHostCapabilities: () => undefined,
        updateModelContext: async () => ({}),
        sendMessage: async () => ({}),
      },
      onChange: () => {},
      onAnnounce: () => {},
    });
    assert.equal(
      session.getSnapshot(
        new Map([
          ["in-hidden-group", true],
          ["top", true],
        ]),
      ).visibilityDirty,
      false,
    );
    assert.deepEqual(
      getDirtyLayerVisibility(
        new Map([
          ["in-hidden-group", false],
          ["top", false],
        ]),
        new Map([
          ["in-hidden-group", true],
          ["top", true],
        ]),
        hiddenGroupLayers,
      ),
      { top: false },
    );
  });

  it("never auto-writes, serializes concurrent saves, and suppresses late callbacks after dispose", async () => {
    const vecLayer = makeLayer("parks", "geojson", {
      name: "City Parks",
      geojson: { type: "FeatureCollection", features: [] },
    });
    const project = makeProject([vecLayer]);
    const toolCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const contextUpdates: unknown[] = [];

    const host: PreviewModelContextHost = {
      getHostCapabilities: () => ({ updateModelContext: { text: {}, structuredContent: {} } }),
      updateModelContext: async (params) => {
        contextUpdates.push(params);
        return {};
      },
      sendMessage: async () => ({}),
    };

    let resolvePendingSave: ((value: unknown) => void) | undefined;
    const session = createPreviewAuthoringSession({
      project,
      projectPath: "/Users/alice/maps/city.geolibre.json",
      previewId: "preview-1",
      projectVersion: "v1-sha",
      initialVisibility: new Map([["parks", true]]),
      callTool: (async (params: { name: string; arguments?: Record<string, unknown> }) => {
        toolCalls.push(params);
        if (toolCalls.length === 1) {
          return new Promise((resolve) => {
            resolvePendingSave = resolve;
          });
        }
        return {
          content: [],
          structuredContent: {
            ok: true,
            projectVersion: "v3-sha",
          },
        };
      }) as never,
      host,
      onChange: () => {},
      onAnnounce: () => {},
    });

    session.setCurrentCamera({ center: [-84.1, 36.1], zoom: 13, bearing: 0, pitch: 0 });
    const currentVis = new Map([["parks", false]]);
    assert.equal(toolCalls.length, 0);

    let savedCamCallback: unknown = null;
    const firstSavePromise = session.saveState({
      includeCamera: true,
      currentVisibility: currentVis,
      onSavedCamera: (cam) => {
        savedCamCallback = cam;
      },
    });
    assert.equal(toolCalls.length, 1);
    assert.equal(session.getSnapshot(currentVis).savePending, true);

    // Concurrent applyStyle must be blocked while saveState is in flight.
    session.updateStyleDraft("parks", {
      ...extractLayerStyleDraft(vecLayer, "vector"),
      fillColor: "#ff0000",
    });
    const blockedStyle = await session.applyStyle("parks");
    assert.equal(blockedStyle, null);
    assert.equal(toolCalls.length, 1);

    resolvePendingSave?.({
      content: [],
      structuredContent: {
        ok: true,
        projectVersion: "v2-sha",
        mapView: { center: [-84.1, 36.1], zoom: 13, bearing: 0, pitch: 0 },
        layerVisibility: { parks: false },
      },
    });
    const res = await firstSavePromise;
    assert.equal(res?.ok, true);
    assert.ok(savedCamCallback);
    assert.equal(session.getProjectVersion(), "v2-sha");
    assert.equal(contextUpdates.length, 1);

    // Disposing while a save is in flight must suppress late callbacks and context updates.
    let resolveLate: ((value: unknown) => void) | undefined;
    let lateCameraCalled = false;
    const disposedSession = createPreviewAuthoringSession({
      project: makeProject([makeLayer("p")]),
      previewId: "preview-2",
      projectVersion: "sha-a",
      initialVisibility: new Map([["p", true]]),
      callTool: (() =>
        new Promise((resolve) => {
          resolveLate = resolve;
        })) as never,
      host,
      onChange: () => {},
      onAnnounce: () => {},
    });
    disposedSession.setCurrentCamera({ center: [-80, 35], zoom: 8, bearing: 0, pitch: 0 });
    const latePromise = disposedSession.saveState({
      includeCamera: true,
      currentVisibility: new Map([["p", true]]),
      onSavedCamera: () => {
        lateCameraCalled = true;
      },
    });
    disposedSession.dispose();
    resolveLate?.({
      content: [],
      structuredContent: { ok: true, projectVersion: "sha-b" },
    });
    assert.equal(await latePromise, null);
    assert.equal(lateCameraCalled, false);
    assert.equal(contextUpdates.length, 1);
  });

  it("handles STALE_PROJECT conflicts cleanly and renders one-click Reload project action", async () => {
    const project = makeProject([
      makeLayer("parks", "geojson", {
        geojson: { type: "FeatureCollection", features: [] },
      }),
    ]);
    const host: PreviewModelContextHost = {
      getHostCapabilities: () => undefined,
      updateModelContext: async () => ({}),
      sendMessage: async () => ({}),
    };
    const session = createPreviewAuthoringSession({
      project,
      previewId: "preview-1",
      projectVersion: "v1-sha",
      initialVisibility: new Map([["parks", true]]),
      callTool: (async () => ({
        content: [],
        structuredContent: {
          ok: false,
          code: "STALE_PROJECT",
          currentVersion: "v9-sha",
          error: "The project file changed on disk since this preview opened.",
        },
      })) as never,
      host,
      onChange: () => {},
      onAnnounce: () => {},
    });

    session.setCurrentCamera({ center: [-80, 35], zoom: 9, bearing: 0, pitch: 0 });
    const res = await session.saveState({
      includeCamera: true,
      currentVisibility: new Map([["parks", true]]),
    });
    assert.equal(res?.ok, false);
    if (res && !res.ok) assert.equal(res.code, "STALE_PROJECT");

    const snap = session.getSnapshot(new Map([["parks", true]]));
    assert.ok(snap.staleConflict?.includes("changed on disk"));
    assert.equal(snap.cameraDirty, true);

    const statusEl = document.createElement("section");
    let reloaded = false;
    renderStatusBanner(
      statusEl,
      {
        loading: "",
        blockedOrigins: [],
        failures: [],
        notices: [],
        detailsExpanded: false,
        noticesDismissed: false,
        canRetry: true,
        staleConflict: snap.staleConflict,
      },
      {
        onReviewConnections: () => {},
        onRetry: () => {},
        onToggleDetails: () => {},
        onDismissNotices: () => {},
        onReloadProject: () => {
          reloaded = true;
        },
      },
    );
    const reloadBtn = statusEl.querySelector<HTMLButtonElement>(
      'button[data-status-action="reload-project"]',
    );
    assert.ok(reloadBtn);
    reloadBtn.click();
    assert.equal(reloaded, true);
  });

  it("parses localized error fallbacks and moves focus when Save button disappears or disables", () => {
    const fallbackErr = parsePreviewWriteResponse({ isError: true });
    assert.deepEqual(fallbackErr, {
      ok: false,
      code: "ERROR",
      error: "Write request failed.",
    });

    const malformed = parsePreviewWriteResponse({ structuredContent: { weird: true } });
    assert.deepEqual(malformed, {
      ok: false,
      code: "ERROR",
      error: "The server returned an unexpected save response.",
    });

    const toolbar = document.createElement("div");
    document.body.append(toolbar);
    const baseState = {
      visible: true,
      layerCount: 1,
      layersOpen: false,
      hasLegend: false,
      legendOpen: false,
      blockedOriginCount: 0,
      dismissedNoticeCount: 0,
      compact: false,
      canSave: true,
    };
    const handlers = {
      onToggleLayers: () => {},
      onToggleLegend: () => {},
      onResetView: () => {},
      onSaveState: () => {},
      onReviewConnections: () => {},
      onShowNotices: () => {},
    };

    renderPreviewToolbar(toolbar, { ...baseState, cameraDirty: true }, handlers);
    const saveBtn = toolbar.querySelector<HTMLButtonElement>(
      'button[data-toolbar-action="save-state"]',
    );
    assert.ok(saveBtn);
    saveBtn.focus();
    assert.equal(document.activeElement, saveBtn);

    // When save completes and the Save button disappears, focus moves cleanly to Layers button.
    preserveContainerFocus(toolbar, () => {
      renderPreviewToolbar(toolbar, { ...baseState, cameraDirty: false }, handlers);
    });
    const layersBtn = toolbar.querySelector<HTMLButtonElement>(
      'button[data-toolbar-action="layers"]',
    );
    assert.equal(document.activeElement, layersBtn);
  });
});

describe("Phase 4 layer style editor and live preview", () => {
  it("classifies editable style modes accurately across layer types", () => {
    assert.equal(getLayerStyleEditMode(makeLayer("v", "geojson"), "native"), "vector");
    assert.equal(getLayerStyleEditMode(makeLayer("vt", "vector-tiles"), "native"), "vector");
    assert.equal(getLayerStyleEditMode(makeLayer("r", "raster"), "native"), "opacity");
    assert.equal(getLayerStyleEditMode(makeLayer("c", "cog"), "cog"), "opacity");
    assert.equal(
      getLayerStyleEditMode(
        makeLayer("pm-r", "pmtiles", { source: { type: "raster" } }),
        "pmtiles",
      ),
      "opacity",
    );
    assert.equal(
      getLayerStyleEditMode(
        makeLayer("pm-v", "pmtiles", { source: { type: "vector" } }),
        "pmtiles",
      ),
      "vector",
    );
    assert.equal(getLayerStyleEditMode(makeLayer("ag-vt", "arcgis"), "arcgis-vector-tile"), null);
    assert.equal(getLayerStyleEditMode(makeLayer("u", "lidar"), null), null);
  });

  it("preserves exact unrounded saved values on untouched fields during preview and reset", () => {
    assert.equal(normalizeHexColor("#abc", "#000000"), "#aabbcc");
    assert.equal(normalizeHexColor("url(evil)", "#112233"), "#112233");

    const layer = makeLayer("roads", "geojson", {
      groupId: "g1",
      opacity: 0.734,
      style: { ...DEFAULT_LAYER_STYLE, fillColor: "#3b82f6", strokeWidth: 1.25 },
    });
    const baseline = extractLayerStyleDraft(layer, "vector");
    assert.equal(isLayerStyleDirty(baseline, baseline, "vector"), false);

    // Changing only fillColor must preserve exact unrounded opacity (0.734) and strokeWidth (1.25).
    const draft = { ...baseline, fillColor: "#22c55e" };
    assert.deepEqual(diffLayerStyleDraft(draft, baseline, "vector"), { fillColor: "#22c55e" });

    const groupMult = computeGroupOpacityMultiplier(layer, [
      { id: "g1", name: "Group", visible: true, opacity: 0.5, collapsed: false },
    ]);
    assert.equal(groupMult, 0.5);

    const updated = applyLayerStyleDraftToLayer(layer, draft, "vector", groupMult, baseline);
    assert.equal(updated.opacity, 0.367);
    assert.equal(updated.style.fillColor, "#22c55e");
    assert.equal(updated.style.strokeWidth, 1.25);
  });

  it("patches live slider/color edits in place without rebuilding DOM and strips opacity from layer.style", async () => {
    const layer = makeLayer("parks", "geojson", {
      name: "Parks",
      geojson: { type: "FeatureCollection", features: [] },
    });
    const project = makeProject([layer]);
    const toolCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    let renderCalls = 0;

    const session = createPreviewAuthoringSession({
      project,
      previewId: "preview-style",
      projectVersion: "sha-1",
      initialVisibility: new Map([["parks", true]]),
      callTool: (async (params: { name: string; arguments?: Record<string, unknown> }) => {
        toolCalls.push(params);
        return {
          content: [],
          structuredContent: {
            ok: true,
            projectVersion: "sha-2",
            appliedStyle: { opacity: 0.5, fillColor: "#ff0000" },
          },
        };
      }) as never,
      host: {
        getHostCapabilities: () => undefined,
        updateModelContext: async () => ({}),
        sendMessage: async () => ({}),
      },
      onChange: () => {
        renderCalls += 1;
      },
      onAnnounce: () => {},
    });

    session.toggleStyleEditor("parks");
    const container = document.createElement("aside");
    const entries = buildLayerInspectorEntries(project, new Map([["parks", true]]));
    const snap = session.getSnapshot(new Map([["parks", true]]));

    renderLayerInspector(
      container,
      entries,
      {
        onToggleVisibility: () => {},
        onZoomToLayer: () => {},
        onResetView: () => {},
        onClose: () => {},
        onToggleStyleEditor: (id) => session.toggleStyleEditor(id),
        onPreviewStyle: (id, draft) =>
          applyLiveStyleInput({
            layerId: id,
            draft,
            inspectorEl: container,
            updateDraft: (lid, next) => session.updateStyleDraft(lid, next, { silent: true }),
            previewOnMap: () => {},
            getSaveFlags: () => session.getSnapshot(new Map([["parks", true]])),
          }),
        onApplyStyle: (id) => void session.applyStyle(id),
        onResetStyle: (id) => void session.resetStyleDraft(id),
      },
      snap,
    );

    const rendersBeforeDrag = renderCalls;
    const colorInput = container.querySelector<HTMLInputElement>(
      'input[data-style-control="parks:fillColor"]',
    );
    const opacityInput = container.querySelector<HTMLInputElement>(
      'input[data-style-control="parks:opacity"]',
    );
    assert.ok(colorInput && opacityInput);

    colorInput.value = "#ff0000";
    colorInput.dispatchEvent(new Event("input"));
    opacityInput.value = "0.5";
    opacityInput.dispatchEvent(new Event("input"));

    // In-place patching must NOT trigger full drawer re-renders or unmount inputs.
    assert.equal(renderCalls, rendersBeforeDrag);
    assert.equal(
      container.querySelector('input[data-style-control="parks:fillColor"]'),
      colorInput,
    );
    assert.ok(container.querySelector(".layer-edited-badge"));
    const applyBtn = container.querySelector<HTMLButtonElement>(
      'button[data-style-action="parks:apply"]',
    );
    assert.equal(applyBtn?.disabled, false);

    const res = await session.applyStyle("parks");
    assert.equal(res?.ok, true);
    assert.equal(toolCalls.length, 1);
    assert.deepEqual(toolCalls[0].arguments?.style, { opacity: 0.5, fillColor: "#ff0000" });
    assert.equal(project.layers[0].opacity, 0.5);
    assert.equal(project.layers[0].style.fillColor, "#ff0000");
    // Opacity must NOT leak into layer.style.
    assert.equal("opacity" in project.layers[0].style, false);
  });

  it("updates COG raster-opacity live and preserves style edits across async layer discovery", async () => {
    const paintCalls: Array<[string, string, unknown]> = [];
    const fakeMap = {
      getLayer: (id: string) => (id === "dem-cog-preview" ? {} : undefined),
      setPaintProperty: (id: string, prop: string, val: unknown) => {
        paintCalls.push([id, prop, val]);
      },
    } as unknown as maplibregl.Map;

    const planned: PlannedPreviewLayer = {
      layer: makeLayer("dem", "cog", { opacity: 1 }),
      savedLayer: makeLayer("dem", "cog", { opacity: 1 }),
      kind: "cog",
      anchorId: "dem-preview-anchor",
    };
    const ok = applyPreviewStyleToMap({
      map: fakeMap,
      planned,
      discoveredLayers: new Map(),
      layerSyncs: new Map(),
      mountedLayers: new Set(["dem"]),
      visible: true,
      styleReady: true,
      draft: { opacity: 0.4 },
      baseline: { opacity: 1 },
      mode: "opacity",
      groupOpacityMultiplier: 0.5,
    });
    assert.equal(ok, true);
    assert.deepEqual(paintCalls, [["dem-cog-preview", "raster-opacity", 0.2]]);

    // Async discovery merges live style edits made on planned.layer during fetch.
    const remotePlanned: PlannedPreviewLayer = {
      layer: makeLayer("remote-pts", "geojson", {
        opacity: 1,
        source: { type: "geojson", data: "https://example.com/pts.geojson" },
      }),
      kind: "remote-geojson",
      anchorId: "remote-pts-preview-anchor",
    };
    const syncedLayers: GeoLibreLayer[] = [];
    const layerSyncs = new Map([
      [
        "remote-pts",
        {
          sync: (items: GeoLibreLayer[]) => syncedLayers.push(...items),
          dispose: () => {},
        },
      ],
    ]);
    const discovered = new Map<string, GeoLibreLayer>();
    const mounted = new Set<string>();
    const failed = new Set<string>();
    const mockMap = {
      getLayersOrder: () => [],
      getLayer: () => undefined,
      moveLayer: () => {},
    } as unknown as maplibregl.Map;

    await runAsyncLayerDiscovery({
      planned: remotePlanned,
      styleGen: 1,
      getStyleGen: () => 1,
      signal: new AbortController().signal,
      fetchJson: async () => {
        // Simulate user editing fillColor & opacity while fetch is in flight.
        remotePlanned.layer = {
          ...remotePlanned.layer,
          opacity: 0.45,
          style: { ...remotePlanned.layer.style, fillColor: "#9333ea" },
        };
        return {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { name: "P" },
              geometry: { type: "Point", coordinates: [0, 0] },
            },
          ],
        };
      },
      map: mockMap,
      layerSyncs,
      visibilityById: new Map([["remote-pts", true]]),
      discoveredLayers: discovered,
      discoveredBounds: new Map(),
      mountedLayers: mounted,
      failedLayerIds: failed,
      onError: (src, msg) => assert.fail(`Unexpected error ${src}: ${msg}`),
    });

    assert.equal(mounted.has("remote-pts"), true);
    assert.equal(discovered.get("remote-pts")?.opacity, 0.45);
    assert.equal(discovered.get("remote-pts")?.style.fillColor, "#9333ea");
    assert.equal(syncedLayers[0]?.style.fillColor, "#9333ea");
  });
});

describe("Phase 4 model-visible feature context and AI sharing", () => {
  it("redacts credentials, nested secrets, excluded fields, home paths, and inline images", () => {
    assert.equal(
      redactContextPath("/Users/secretuser/maps/city.geolibre.json"),
      "~/maps/city.geolibre.json",
    );
    assert.equal(
      redactContextPath("C:\\Users\\alice\\maps\\demo.geolibre.json"),
      "~/maps/demo.geolibre.json",
    );
    assert.equal(
      redactContextString("https://admin:pass@example.com/api?api_key=XYZ&safe=1"),
      "https://example.com/api?api_key=REDACTED&safe=1",
    );
    assert.equal(
      redactContextString("Use Bearer eyJhbGciOiJIUzI1NiJ9.secret and sk-1234567890abcdef"),
      "Use [REDACTED] and [REDACTED]",
    );
    assert.equal(redactContextString("data:image/png;base64,AAAA"), "[inline image omitted]");
    assert.equal(redactContextString("x".repeat(500)).length, MAX_CONTEXT_VALUE_LENGTH);

    // Small fixture ensures every sensitive field falls within MAX_CONTEXT_PROPERTIES.
    const sensitiveProps: Record<string, unknown> = {
      api_key: "SHOULD_NOT_APPEAR",
      photo: "data:image/jpeg;base64,/9j/4AAQ",
      url: "https://tiles.example.com/v1?token=SUPERSECRET",
      longNote: "a".repeat(400),
      nested: {
        secret: "NESTED_SECRET_VALUE",
        link: "https://u:p@example.com/x?api_key=NESTEDKEY",
      },
      excludedField: "EXCLUDED_PRIVATE_VALUE",
      hiddenField: "HIDDEN_PRIVATE_VALUE",
      __geolibre_internal: "INTERNAL_VALUE",
      publicName: "Central Park",
    };

    const item: IdentifiedFeatureItem = {
      layer: makeLayer("parcels", "geojson", {
        name: "Parcels",
        fieldVisibility: {
          excludedField: "excluded",
          hiddenField: "hidden",
        },
      }),
      feature: {
        type: "Feature",
        id: 42,
        properties: sensitiveProps,
        geometry: { type: "Point", coordinates: [-83.920739123, 35.960638456] },
      },
      properties: sensitiveProps,
      featureId: 42,
    };

    const ctx = buildSelectedFeatureContext({
      projectName: "Knoxville",
      projectPath: "/home/alice/maps/knoxville.geolibre.json",
      item,
      title: "Parcel 42",
      camera: { center: [-83.92, 35.96], zoom: 14, bearing: 0, pitch: 0 },
    });

    const jsonText = JSON.stringify(ctx.structuredContent);
    for (const secret of [
      "SHOULD_NOT_APPEAR",
      "SUPERSECRET",
      "NESTED_SECRET_VALUE",
      "NESTEDKEY",
      "EXCLUDED_PRIVATE_VALUE",
      "HIDDEN_PRIVATE_VALUE",
      "INTERNAL_VALUE",
      "/home/alice/",
    ]) {
      assert.equal(ctx.text.includes(secret), false, `text leaked ${secret}`);
      assert.equal(jsonText.includes(secret), false, `structuredContent leaked ${secret}`);
    }

    const featureObj = ctx.structuredContent.feature as {
      properties: Record<string, unknown>;
      coordinates: [number, number];
    };
    assert.equal(featureObj.properties.api_key, "[REDACTED]");
    assert.equal(featureObj.properties.photo, "[inline image omitted]");
    assert.equal(featureObj.properties.publicName, "Central Park");
    assert.equal(String(featureObj.properties.longNote).length, MAX_CONTEXT_VALUE_LENGTH);
    assert.ok(String(featureObj.properties.nested).includes("[REDACTED]"));
    assert.deepEqual(featureObj.coordinates, [-83.920739, 35.960638]);
  });

  it("caps property counts, structuredContent size, and omits partial bbox on huge geometries", () => {
    const manyProps: Record<string, unknown> = {};
    for (let i = 0; i < 30; i += 1) {
      manyProps[`field_${String(i).padStart(2, "0")}`] = "v".repeat(180);
    }

    const item: IdentifiedFeatureItem = {
      layer: makeLayer("parcels", "geojson", { name: "Parcels" }),
      feature: {
        type: "Feature",
        properties: manyProps,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-84.123456789, 35.123456789],
              [-83.0, 35.123456789],
              [-83.0, 36.0],
              [-84.123456789, 36.0],
              [-84.123456789, 35.123456789],
            ],
          ],
        },
      },
      properties: manyProps,
    };

    const ctx = buildSelectedFeatureContext({
      projectName: "Knoxville",
      projectPath: "knoxville.geolibre.json",
      item,
      title: "Parcel",
      camera: { center: [-83.92, 35.96], zoom: 14, bearing: 0, pitch: 0 },
    });
    assert.ok(ctx.text.length <= MAX_CONTEXT_TEXT_LENGTH);
    assert.ok(JSON.stringify(ctx.structuredContent).length <= MAX_CONTEXT_TEXT_LENGTH);
    const featureObj = ctx.structuredContent.feature as {
      properties: Record<string, unknown>;
      truncatedPropertyCount: number;
      bbox: [number, number, number, number];
    };
    assert.ok(Object.keys(featureObj.properties).length <= MAX_CONTEXT_PROPERTIES);
    assert.equal(Object.keys(featureObj.properties).length + featureObj.truncatedPropertyCount, 30);
    assert.deepEqual(featureObj.bbox, [-84.123457, 35.123457, -83, 36]);

    // Huge geometry exceeding 50,000 vertices must NOT report a partial-prefix bbox.
    const hugeRing: Array<[number, number]> = [];
    for (let i = 0; i < 50_005; i += 1) {
      hugeRing.push([-84 + (i % 100) * 0.001, 35 + Math.floor(i / 100) * 0.0001]);
    }
    const hugeSummary = extractFeatureGeometrySummary(
      { type: "LineString", coordinates: hugeRing },
      { lng: -83.9, lat: 35.5 },
    );
    assert.equal(hugeSummary.bbox, undefined);
    assert.deepEqual(hugeSummary.coordinates, [-83.9, 35.5]);

    const savedCtx = buildSavedStateContext({
      projectName: "Knoxville",
      projectPath: "/home/alice/maps/knoxville.geolibre.json",
      cameraSaved: { center: [-83.92, 35.96], zoom: 14, bearing: 0, pitch: 0 },
      styleChange: {
        layerId: "parcels",
        layerName: "Parcels",
        appliedStyle: { fillColor: "#ff0000" },
      },
    });
    assert.ok(savedCtx.text.includes("fillColor=#ff0000"));
    assert.equal(savedCtx.text.includes("/home/alice/"), false);
  });

  it("falls back to inline context when updateModelContext fails and uses localized rejection errors", async () => {
    const item: IdentifiedFeatureItem = {
      layer: makeLayer("parks", "geojson", { name: "Parks" }),
      feature: {
        type: "Feature",
        properties: { name: "World's Fair Park" },
        geometry: { type: "Point", coordinates: [-83.925, 35.962] },
      },
      properties: { name: "World's Fair Park" },
    };
    const input = {
      projectName: "City",
      projectPath: "city.geolibre.json",
      item,
      title: "World's Fair Park",
      camera: { center: [-83.925, 35.962] as [number, number], zoom: 15, bearing: 0, pitch: 0 },
    };

    const unsupportedHost: PreviewModelContextHost = {
      getHostCapabilities: () => ({}),
      updateModelContext: async () => ({}),
      sendMessage: async () => ({}),
    };
    const noCtx = await shareFeatureWithAi(unsupportedHost, input, "context");
    assert.equal(noCtx.ok, false);
    assert.equal(noCtx.unsupported, true);

    // When updateModelContext rejects, Ask AI must inline the feature summary in sendMessage.
    const sentMessages: Array<{ content: Array<{ type: string; text?: string }> }> = [];
    const fallbackHost: PreviewModelContextHost = {
      getHostCapabilities: (): McpUiHostCapabilities => ({
        updateModelContext: { text: {} },
        message: { text: {} },
      }),
      updateModelContext: async () => {
        throw new Error("Context rejected");
      },
      sendMessage: async (params) => {
        sentMessages.push(params as { content: Array<{ type: string; text?: string }> });
        return {};
      },
    };
    const fallbackRes = await shareFeatureWithAi(fallbackHost, input, "message");
    assert.equal(fallbackRes.ok, true);
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].content[0].text?.includes("World's Fair Park"));
    assert.ok(sentMessages[0].content[0].text?.includes("Selected map feature"));

    // Host rejecting sendMessage returns localized message without double-wrapping saveFailed.
    const rejectingHost: PreviewModelContextHost = {
      getHostCapabilities: (): McpUiHostCapabilities => ({ message: { text: {} } }),
      updateModelContext: async () => ({}),
      sendMessage: async () => ({ isError: true }),
    };
    const rejected = await shareFeatureWithAi(rejectingHost, input, "message");
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, "The host rejected the message.");

    // Feature Inspector renders Share with AI and Ask AI buttons when host supports them.
    const actions: string[] = [];
    const popupEl = createFeatureInspectorElement([item], {
      lngLat: { lng: -83.925, lat: 35.962 },
      canShareContext: true,
      canSendMessage: true,
      onShareFeature: (_feat, _title, mode) => {
        actions.push(mode);
        return true;
      },
    });
    const shareBtn = popupEl.querySelector<HTMLButtonElement>(
      'button[data-feature-action="share-context"]',
    );
    const askBtn = popupEl.querySelector<HTMLButtonElement>('button[data-feature-action="ask-ai"]');
    assert.ok(shareBtn && askBtn);
    shareBtn.click();
    askBtn.click();
    assert.deepEqual(actions, ["context", "message"]);
  });

  it("exercises toolbar, drawer, host-context, and camera helper utilities", () => {
    const project = makeProject([makeLayer("a")]);
    assert.deepEqual(closedPreviewDrawers(), {
      layersOpen: false,
      bookmarksOpen: false,
      legendOpen: false,
      legendCollapsed: false,
    });
    assert.equal(hasRenderableLegend(null), false);
    const initial = initialPreviewDrawers(project, 0, null, false);
    assert.equal(initial.layersOpen, false);
    assert.equal(
      reconcileCompactDrawers(
        { layersOpen: true, bookmarksOpen: false, legendOpen: true, legendCollapsed: false },
        true,
      ).legendOpen,
      false,
    );

    const shellEl = document.createElement("div");
    let resized = false;
    let appliedTheme = "";
    applyPreviewHostContext(
      { theme: "dark", locale: "en", containerDimensions: { height: 520 } },
      {
        shellEl,
        applyTheme: (theme) => {
          appliedTheme = theme;
        },
        setLocale: () => {},
        onResize: () => {
          resized = true;
        },
      },
    );
    assert.equal(appliedTheme, "dark");
    assert.equal(shellEl.style.height, "520px");
    assert.equal(resized, true);

    const inspectorEl = document.createElement("div");
    const btn = document.createElement("button");
    inspectorEl.append(btn);
    document.body.append(inspectorEl);
    focusOpenedDrawer(
      "layers",
      { layersOpen: true, bookmarksOpen: false, legendOpen: false, legendCollapsed: false },
      {
        inspectorEl,
        bookmarksEl: document.createElement("div"),
        legendEl: document.createElement("div"),
      },
    );
    assert.equal(document.activeElement, btn);

    const cam = readMapCamera({
      getCenter: () => ({ lng: -83.92, lat: 35.96 }) as maplibregl.LngLat,
      getZoom: () => 12,
      getBearing: () => 10,
      getPitch: () => 25,
    });
    assert.deepEqual(cam, { center: [-83.92, 35.96], zoom: 12, bearing: 10, pitch: 25 });
  });

  it("preserves grouped layer effective opacity on color-only edits before first save", () => {
    const rawLayer = makeLayer("grouped", "geojson", {
      opacity: 0.8,
      groupId: "g1",
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        ],
      },
      style: { ...DEFAULT_LAYER_STYLE, fillColor: "#2563eb" },
    });
    const foldedLayer = { ...rawLayer, opacity: 0.4 };
    const { plannedById } = planPreviewLayers([foldedLayer], [rawLayer]);
    const planned = plannedById.get("grouped")!;
    assert.equal(planned.savedLayer?.opacity, 0.8);

    const baseline = extractLayerStyleDraft(rawLayer, "vector");
    const colorOnlyDraft = { ...baseline, fillColor: "#059669" };
    applyPreviewStyleToMap({
      map: { getLayer: () => undefined } as unknown as maplibregl.Map,
      planned,
      discoveredLayers: new Map(),
      layerSyncs: new Map(),
      mountedLayers: new Set(),
      visible: true,
      styleReady: false,
      draft: colorOnlyDraft,
      baseline,
      mode: "vector",
      groupOpacityMultiplier: 0.5,
    });
    assert.equal(planned.layer.opacity, 0.4);
    assert.equal(planned.layer.style.fillColor, "#059669");
  });

  it("handles malformed GeometryCollection without throwing", () => {
    const missingArray = extractFeatureGeometrySummary(
      { type: "GeometryCollection" } as unknown as GeoJSON.Geometry,
      { lng: 1.5, lat: 2.5 },
    );
    assert.deepEqual(missingArray, { type: "GeometryCollection", coordinates: [1.5, 2.5] });

    const withNullChild = extractFeatureGeometrySummary({
      type: "GeometryCollection",
      geometries: [null, { type: "Point", coordinates: [10, 20] }],
    } as unknown as GeoJSON.Geometry);
    assert.deepEqual(withNullChild, {
      type: "GeometryCollection",
      coordinates: [10, 20],
      bbox: [10, 20, 10, 20],
    });
  });

  it("re-enables feature inspector action buttons if onShareFeature rejects and catches host throws", async () => {
    const layer = makeLayer("pts");
    const item = {
      layer,
      feature: {
        type: "Feature",
        geometry: { type: "Point", coordinates: [0, 0] },
        properties: { name: "Alpha" },
      } as unknown as maplibregl.MapGeoJSONFeature,
      properties: { name: "Alpha" },
    };
    const popupEl = createFeatureInspectorElement([item], {
      canShareContext: true,
      canSendMessage: true,
      onShareFeature: () => Promise.reject(new Error("boom")),
    });
    const shareBtn = popupEl.querySelector<HTMLButtonElement>(
      'button[data-feature-action="share-context"]',
    )!;
    const askBtn = popupEl.querySelector<HTMLButtonElement>(
      'button[data-feature-action="ask-ai"]',
    )!;
    shareBtn.click();
    askBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(shareBtn.disabled, false);
    assert.equal(askBtn.disabled, false);

    const throwingHost: PreviewModelContextHost = {
      getHostCapabilities: () => {
        throw new Error("host capabilities exploded");
      },
      updateModelContext: async () => ({}),
      sendMessage: async () => ({}),
    };
    const outcome = await shareFeatureWithAi(
      throwingHost,
      {
        item,
        title: "Alpha",
        camera: { center: [0, 0], zoom: 5, bearing: 0, pitch: 0 },
      },
      "context",
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? "", /host capabilities exploded/);
  });

  it("preserves non-6-digit saved colors unless the user explicitly picks a new color", () => {
    const layer = makeLayer("alpha-fill", "geojson", {
      opacity: 1,
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillColor: "#ff000080",
        strokeColor: "rgb(10, 20, 30)",
      },
    });
    const baseline = extractLayerStyleDraft(layer, "vector");
    assert.equal(baseline.fillColor, DEFAULT_LAYER_STYLE.fillColor);
    assert.equal(baseline.rawFillColor, "#ff000080");
    assert.equal(baseline.rawStrokeColor, "rgb(10, 20, 30)");

    // Changing only opacity must not overwrite the saved non-hex fill/stroke colors.
    const opacityOnly = diffLayerStyleDraft({ ...baseline, opacity: 0.6 }, baseline, "vector");
    assert.deepEqual(opacityOnly, { opacity: 0.6 });

    // Explicitly picking the default 6-digit hex clears rawFillColor and produces a real patch.
    const explicitDefault = diffLayerStyleDraft(
      { ...baseline, fillColor: DEFAULT_LAYER_STYLE.fillColor, rawFillColor: undefined },
      baseline,
      "vector",
    );
    assert.deepEqual(explicitDefault, { fillColor: DEFAULT_LAYER_STYLE.fillColor });
  });
});
