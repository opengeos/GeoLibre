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
  renderPreviewToolbar,
} from "../apps/geolibre-mcp-app/src/preview-toolbar";
import {
  applyPreviewStyleToMap,
  computeGroupOpacityMultiplier,
  readMapCamera,
  type PlannedPreviewLayer,
} from "../apps/geolibre-mcp-app/src/render-helpers";
import { renderStatusBanner } from "../apps/geolibre-mcp-app/src/status-banner";
import {
  applyLayerStyleDraftToLayer,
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

  it("detects camera and layer visibility changes without false positives from jitter", () => {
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

    const savedVis = new Map([
      ["a", true],
      ["b", false],
    ]);
    const currentVis = new Map([
      ["a", false],
      ["b", false],
    ]);
    assert.deepEqual(getDirtyLayerVisibility(currentVis, savedVis), { a: false });
  });

  it("never auto-writes and persists explicitly on saveState, updating projectVersion and model context", async () => {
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

    const session = createPreviewAuthoringSession({
      project,
      projectPath: "/Users/alice/maps/city.geolibre.json",
      previewId: "preview-1",
      projectVersion: "v1-sha",
      initialVisibility: new Map([["parks", true]]),
      callTool: (async (params: { name: string; arguments?: Record<string, unknown> }) => {
        toolCalls.push(params);
        return {
          content: [],
          structuredContent: {
            ok: true,
            projectVersion: "v2-sha",
            mapView: { center: [-84.1, 36.1], zoom: 13, bearing: 0, pitch: 0 },
            layerVisibility: { parks: false },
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

    const beforeSnap = session.getSnapshot(currentVis);
    assert.equal(beforeSnap.cameraDirty, true);
    assert.equal(beforeSnap.visibilityDirty, true);

    let savedCamCallback: unknown = null;
    const res = await session.saveState({
      includeCamera: true,
      currentVisibility: currentVis,
      onSavedCamera: (cam) => {
        savedCamCallback = cam;
      },
    });
    assert.equal(res?.ok, true);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "save_map_preview_state");
    assert.equal(toolCalls[0].arguments?.preview_id, "preview-1");
    assert.equal(toolCalls[0].arguments?.expected_version, "v1-sha");
    assert.deepEqual(toolCalls[0].arguments?.layer_visibility, { parks: false });
    assert.ok(savedCamCallback);
    assert.equal(session.getProjectVersion(), "v2-sha");

    const afterSnap = session.getSnapshot(currentVis);
    assert.equal(afterSnap.cameraDirty, false);
    assert.equal(afterSnap.visibilityDirty, false);
    assert.equal(afterSnap.authoringNotice?.kind, "saved");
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

  it("parses error and unexpected write responses safely", () => {
    const errRes = parsePreviewWriteResponse({
      isError: true,
      content: [{ type: "text", text: "Unknown or expired map preview." }],
    });
    assert.deepEqual(errRes, {
      ok: false,
      code: "ERROR",
      error: "Unknown or expired map preview.",
    });

    const malformed = parsePreviewWriteResponse({ structuredContent: { weird: true } });
    assert.equal(malformed.ok, false);
  });

  it("renders toolbar Save button only when saveable and dirty", () => {
    const toolbar = document.createElement("div");
    let saveClicks = 0;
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
      onSaveState: () => {
        saveClicks += 1;
      },
      onReviewConnections: () => {},
      onShowNotices: () => {},
    };

    renderPreviewToolbar(toolbar, baseState, handlers);
    assert.equal(toolbar.querySelector('button[data-toolbar-action="save-state"]'), null);

    renderPreviewToolbar(toolbar, { ...baseState, cameraDirty: true }, handlers);
    const btn = toolbar.querySelector<HTMLButtonElement>(
      'button[data-toolbar-action="save-state"]',
    );
    assert.ok(btn);
    assert.equal(btn.textContent, "Save view");
    btn.click();
    assert.equal(saveClicks, 1);

    renderPreviewToolbar(
      toolbar,
      { ...baseState, cameraDirty: true, visibilityDirty: true },
      handlers,
    );
    assert.equal(
      toolbar.querySelector('button[data-toolbar-action="save-state"]')?.textContent,
      "Save changes",
    );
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

  it("extracts, diffs, normalizes, and applies bounded style drafts with group opacity", () => {
    assert.equal(normalizeHexColor("#abc", "#000000"), "#aabbcc");
    assert.equal(normalizeHexColor("url(evil)", "#112233"), "#112233");

    const layer = makeLayer("roads", "geojson", {
      groupId: "g1",
      opacity: 0.8,
      style: { ...DEFAULT_LAYER_STYLE, fillColor: "#3b82f6", strokeWidth: 2 },
    });
    const baseline = extractLayerStyleDraft(layer, "vector");
    assert.equal(isLayerStyleDirty(baseline, baseline, "vector"), false);

    const draft = { ...baseline, fillColor: "#22c55e", strokeWidth: 5, opacity: 0.5 };
    assert.deepEqual(diffLayerStyleDraft(draft, baseline, "vector"), {
      opacity: 0.5,
      fillColor: "#22c55e",
      strokeWidth: 5,
    });

    const groupMult = computeGroupOpacityMultiplier(layer, [
      { id: "g1", name: "Group", visible: true, opacity: 0.5, collapsed: false },
    ]);
    assert.equal(groupMult, 0.5);

    const updated = applyLayerStyleDraftToLayer(layer, draft, "vector", groupMult);
    assert.equal(updated.opacity, 0.25);
    assert.equal(updated.style.fillColor, "#22c55e");
    assert.equal(updated.style.strokeWidth, 5);
  });

  it("renders inline style editor, live previews changes, resets, and applies explicitly", async () => {
    const layer = makeLayer("parks", "geojson", {
      name: "Parks",
      geojson: { type: "FeatureCollection", features: [] },
    });
    const project = makeProject([layer]);
    const toolCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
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
            appliedStyle: { fillColor: "#ff0000" },
          },
        };
      }) as never,
      host: {
        getHostCapabilities: () => undefined,
        updateModelContext: async () => ({}),
        sendMessage: async () => ({}),
      },
      onChange: () => {},
      onAnnounce: () => {},
    });

    session.toggleStyleEditor("parks");
    const container = document.createElement("aside");
    const entries = buildLayerInspectorEntries(project, new Map([["parks", true]]));
    let previewedColor: string | undefined;

    const renderPanel = () => {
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
          onPreviewStyle: (id, draft) => {
            previewedColor = draft.fillColor;
            session.updateStyleDraft(id, draft);
          },
          onApplyStyle: (id) => void session.applyStyle(id),
          onResetStyle: (id) => void session.resetStyleDraft(id),
        },
        snap,
      );
    };

    renderPanel();
    const colorInput = container.querySelector<HTMLInputElement>(
      'input[data-style-control="parks:fillColor"]',
    );
    assert.ok(colorInput);
    colorInput.value = "#ff0000";
    colorInput.dispatchEvent(new Event("input"));
    assert.equal(previewedColor, "#ff0000");

    renderPanel();
    assert.ok(container.querySelector(".layer-edited-badge"));
    const applyBtn = container.querySelector<HTMLButtonElement>(
      'button[data-style-action="parks:apply"]',
    );
    assert.ok(applyBtn);
    assert.equal(applyBtn.disabled, false);

    const res = await session.applyStyle("parks");
    assert.equal(res?.ok, true);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "apply_map_preview_style");
    assert.deepEqual(toolCalls[0].arguments?.style, { fillColor: "#ff0000" });
    assert.equal(session.getProjectVersion(), "sha-2");
    assert.equal(project.layers[0].style.fillColor, "#ff0000");

    // Local reset reverts draft without calling server tool.
    session.updateStyleDraft("parks", {
      ...extractLayerStyleDraft(project.layers[0], "vector"),
      opacity: 0.2,
    });
    const reset = session.resetStyleDraft("parks");
    assert.equal(reset?.baseline.opacity, 1);
    assert.equal(toolCalls.length, 1);
  });

  it("updates COG raster-opacity live via applyPreviewStyleToMap", () => {
    const paintCalls: Array<[string, string, unknown]> = [];
    const fakeMap = {
      getLayer: (id: string) => (id === "dem-cog-preview" ? {} : undefined),
      setPaintProperty: (id: string, prop: string, val: unknown) => {
        paintCalls.push([id, prop, val]);
      },
    } as unknown as maplibregl.Map;

    const planned: PlannedPreviewLayer = {
      layer: makeLayer("dem", "cog", { opacity: 1 }),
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
      mode: "opacity",
      groupOpacityMultiplier: 0.5,
    });
    assert.equal(ok, true);
    assert.deepEqual(paintCalls, [["dem-cog-preview", "raster-opacity", 0.2]]);
  });
});

describe("Phase 4 model-visible feature context and AI sharing", () => {
  it("redacts credentials, home paths, inline images, and bounds properties and geometry", () => {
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

    const geomSummary = extractFeatureGeometrySummary({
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
    });
    assert.equal(geomSummary.type, "Polygon");
    assert.deepEqual(geomSummary.bbox, [-84.123457, 35.123457, -83, 36]);
    assert.ok(geomSummary.coordinates);

    const manyProps: Record<string, unknown> = {
      api_key: "SHOULD_NOT_APPEAR",
      photo: "data:image/jpeg;base64,/9j/4AAQ",
      url: "https://tiles.example.com/v1?token=SUPERSECRET",
      longNote: "a".repeat(400),
    };
    for (let i = 0; i < 30; i += 1) {
      manyProps[`field_${String(i).padStart(2, "0")}`] = `value_${i}`;
    }

    const item: IdentifiedFeatureItem = {
      layer: makeLayer("parcels", "geojson", { name: "Parcels" }),
      feature: {
        type: "Feature",
        id: 42,
        properties: manyProps,
        geometry: { type: "Point", coordinates: [-83.920739123, 35.960638456] },
      },
      properties: manyProps,
      featureId: 42,
    };

    const ctx = buildSelectedFeatureContext({
      projectName: "Knoxville",
      projectPath: "/home/alice/maps/knoxville.geolibre.json",
      item,
      title: "Parcel 42",
      camera: { center: [-83.92, 35.96], zoom: 14, bearing: 0, pitch: 0 },
    });

    assert.ok(ctx.text.length <= MAX_CONTEXT_TEXT_LENGTH);
    assert.equal(ctx.text.includes("SHOULD_NOT_APPEAR"), false);
    assert.equal(ctx.text.includes("SUPERSECRET"), false);
    assert.equal(ctx.text.includes("/home/alice/"), false);
    assert.ok(ctx.text.includes("~/maps/knoxville.geolibre.json"));

    const featureObj = ctx.structuredContent.feature as {
      properties: Record<string, unknown>;
      truncatedPropertyCount: number;
      coordinates: [number, number];
    };
    assert.equal(Object.keys(featureObj.properties).length, MAX_CONTEXT_PROPERTIES);
    assert.equal(
      featureObj.truncatedPropertyCount,
      Object.keys(manyProps).length - MAX_CONTEXT_PROPERTIES,
    );
    assert.equal(featureObj.properties.api_key, "[REDACTED]");
    assert.deepEqual(featureObj.coordinates, [-83.920739, 35.960638]);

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

  it("shares feature via host capabilities and degrades gracefully on unsupported hosts", async () => {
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

    const noMsg = await shareFeatureWithAi(unsupportedHost, input, "message");
    assert.equal(noMsg.ok, false);
    assert.equal(noMsg.unsupported, true);

    const ctxCalls: unknown[] = [];
    const msgCalls: unknown[] = [];
    const fullHost: PreviewModelContextHost = {
      getHostCapabilities: (): McpUiHostCapabilities => ({
        updateModelContext: { text: {}, structuredContent: {} },
        message: { text: {} },
      }),
      updateModelContext: async (params) => {
        ctxCalls.push(params);
        return {};
      },
      sendMessage: async (params) => {
        msgCalls.push(params);
        return {};
      },
    };
    const okMsg = await shareFeatureWithAi(fullHost, input, "message");
    assert.equal(okMsg.ok, true);
    assert.equal(ctxCalls.length, 1);
    assert.equal(msgCalls.length, 1);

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
    assert.ok(shareBtn);
    assert.ok(askBtn);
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
});
