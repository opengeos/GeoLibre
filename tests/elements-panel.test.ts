import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { useAppStore, DEFAULT_LAYER_STYLE } from "@geolibre/core";
import {
  maplibreAnnotationsPlugin,
  ANNOTATIONS_SOURCE_KIND,
  pinFeature,
  stickyNoteFeature,
  placedImageFeature,
  renderElementsPanel,
  resizeElementExtent,
  updateElementProps,
  deleteElementById,
  reorderElements,
  moveElementTo,
  moveElementToLayer,
} from "../packages/plugins/src/plugins/maplibre-annotations";
import {
  registerRightPanel,
  getRightPanel,
  __resetRightPanelRegistryForTests,
} from "../packages/plugins/src/right-panel-registry";
import { LngLat } from "maplibre-gl";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

describe("Elements Panel & Map Elements", () => {
  beforeEach(() => {
    useAppStore.setState({ layers: [] });
    __resetRightPanelRegistryForTests();
  });

  it("registers the right panel on activate", () => {
    const mockApp: Partial<GeoLibreAppAPI> = {
      registerRightPanel,
      addMapControl: () => true,
      removeMapControl: () => {},
      getMap: () => null,
    };

    maplibreAnnotationsPlugin.activate(mockApp as GeoLibreAppAPI);
    const panel = getRightPanel("geolibre-elements-panel");
    assert.equal(panel !== undefined, true);
    assert.equal(panel?.title, "Elements");

    maplibreAnnotationsPlugin.deactivate(mockApp as GeoLibreAppAPI);
    assert.equal(getRightPanel("geolibre-elements-panel"), undefined);
  });

  it("creates and manages element properties in store", () => {
    const store = useAppStore.getState();
    store.addLayer({
      id: "annotation-layer-1",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10, 20] },
            properties: {
              annotationId: "elem-1",
              __annotation: "pin",
              title: "Pin Alpha",
              description: "First pin description",
              visible: true,
            },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [15, 25] },
            properties: {
              annotationId: "elem-2",
              __annotation: "sticky_note",
              title: "Note Beta",
              description: "Note body text",
              visible: true,
            },
          },
        ],
      },
    });

    const layer = useAppStore.getState().layers[0];
    assert.equal(layer.geojson?.features.length, 2);
    assert.equal(layer.geojson?.features[0].properties?.title, "Pin Alpha");
    assert.equal(layer.geojson?.features[1].properties?.title, "Note Beta");

    // Call updateElementProps to rename elem-1
    updateElementProps("elem-1", { title: "Renamed" });

    // Assert that the first feature reflects "Renamed", and the sibling feature is unchanged
    const updatedLayer = useAppStore.getState().layers[0];
    assert.equal(updatedLayer.geojson?.features[0].properties?.title, "Renamed");
    assert.equal(
      updatedLayer.geojson?.features[0].properties?.description,
      "First pin description",
    );
    assert.equal(updatedLayer.geojson?.features[1].properties?.title, "Note Beta");
    assert.equal(updatedLayer.geojson?.features[1].properties?.description, "Note body text");
  });

  it("builds correct feature objects using pinFeature, stickyNoteFeature, placedImageFeature", () => {
    const pos = new LngLat(-122, 37);
    const pin = pinFeature(pos, "My Pin", "Pin description", "#ff0000");
    assert.equal(pin.geometry.type, "Point");
    assert.ok(pin.properties);
    assert.equal(pin.properties!.__annotation, "pin");
    assert.equal(pin.properties!.title, "My Pin");
    assert.equal(pin.properties!.description, "Pin description");
    assert.equal(pin.properties!.pinColor, "#ff0000");
    assert.equal(pin.properties!.text, "");

    const note = stickyNoteFeature(pos, "Hello world", "Sticky note title", "#00ff00");
    assert.equal(note.properties!.__annotation, "sticky_note");
    assert.equal(note.properties!.title, "Sticky note title");
    assert.equal(note.properties!.description, "Hello world");
    assert.equal(note.properties!.fill, "#00ff00");
    assert.equal(note.properties!.text, "");

    const img = placedImageFeature(pos, "https://example.com/img.png", "My Image");
    assert.equal(img.properties!.__annotation, "placed_image");
    assert.equal(img.properties!.imageUrl, "https://example.com/img.png");
    assert.equal(img.properties!.title, "My Image");
    assert.equal(img.properties!.text, "");
  });

  it("cascades visibility updates and deletion to image overlay layer in the store", () => {
    const store = useAppStore.getState();

    // 1. Add annotation tracking layer with a pinned extent image tracking feature.
    store.addLayer({
      id: "annotation-layer-1",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-122, 37] },
            properties: {
              annotationId: "extent-img-1",
              __annotation: "placed_image",
              title: "Extent Image 1",
              placementMode: "extent",
              overlayLayerId: "image-overlay-1",
              visible: true,
            },
          },
        ],
      },
    });

    // 2. Add the corresponding mock image overlay layer to the store.
    store.addLayer({
      id: "image-overlay-1",
      name: "Extent Image 1 Overlay",
      type: "image",
      source: {
        type: "image",
        url: "https://example.com/img.png",
        coordinates: [
          [-123, 38],
          [-121, 38],
          [-121, 36],
          [-123, 36],
        ],
      },
      visible: true,
      opacity: 1,
      style: DEFAULT_LAYER_STYLE,
      metadata: { bounds: [-123, 36, -121, 38] },
    });

    // Verify initial state.
    assert.equal(useAppStore.getState().layers.length, 2);
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === "image-overlay-1")?.visible,
      true,
    );

    // 3. Test visibility cascading.
    updateElementProps("extent-img-1", { visible: false });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === "image-overlay-1")?.visible,
      false,
    );

    updateElementProps("extent-img-1", { visible: true });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === "image-overlay-1")?.visible,
      true,
    );

    // 4. Test geometry movement cascading to the visible image corners.
    moveElementTo("extent-img-1", new LngLat(0, 0));
    assert.deepEqual(
      useAppStore.getState().layers.find((l) => l.id === "image-overlay-1")?.source,
      {
        type: "image",
        url: "https://example.com/img.png",
        coordinates: [
          [-1, 1],
          [1, 1],
          [1, -1],
          [-1, -1],
        ],
      },
    );
    assert.deepEqual(
      useAppStore.getState().layers.find((l) => l.id === "image-overlay-1")?.metadata.bounds,
      [-1, -1, 1, 1],
    );

    // 5. Test deletion cascading.
    deleteElementById("extent-img-1");
    // Verify both the overlay layer and tracking feature are removed.
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === "image-overlay-1"),
      undefined,
    );
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === "annotation-layer-1"),
      undefined,
    );
  });

  it("reorders elements correctly using reorderElements", () => {
    const store = useAppStore.getState();
    store.addLayer({
      id: "annotation-layer-1",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10, 20] },
            properties: { annotationId: "elem-1", title: "First" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [15, 25] },
            properties: { annotationId: "elem-2", title: "Second" },
          },
        ],
      },
    });

    // Move second element "up" to index 0 (top row)
    reorderElements("elem-2", "up");
    let features = useAppStore.getState().layers[0].geojson?.features;
    assert.equal(features?.[0].properties?.annotationId, "elem-2");
    assert.equal(features?.[1].properties?.annotationId, "elem-1");

    // Move second element (now at index 0) "down" back to index 1
    reorderElements("elem-2", "down");
    features = useAppStore.getState().layers[0].geojson?.features;
    assert.equal(features?.[0].properties?.annotationId, "elem-1");
    assert.equal(features?.[1].properties?.annotationId, "elem-2");
  });

  it("moves grouped annotation geometry together", () => {
    const store = useAppStore.getState();
    store.addLayer({
      id: "annotation-layer-1",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: DEFAULT_LAYER_STYLE,
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0],
                [2, 2],
              ],
            },
            properties: { annotationId: "arrow-1", __annotation: "arrow" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [2, 2] },
            properties: { annotationId: "arrow-1", __annotation: "arrowhead" },
          },
        ],
      },
    });

    moveElementTo("arrow-1", new LngLat(11, 21));
    const features = useAppStore.getState().layers[0].geojson!.features;
    assert.deepEqual(features[0].geometry, {
      type: "LineString",
      coordinates: [
        [10, 20],
        [12, 22],
      ],
    });
    assert.deepEqual(features[1].geometry, { type: "Point", coordinates: [12, 22] });
  });

  it("moves an annotation group between layers", () => {
    const store = useAppStore.getState();
    for (const [id, features] of [
      ["source", [pinFeature(new LngLat(1, 2), "Pin")]],
      ["target", []],
    ] as const) {
      store.addLayer({
        id,
        name: id,
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: DEFAULT_LAYER_STYLE,
        metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
        geojson: { type: "FeatureCollection", features: [...features] },
      });
    }
    const annotationId = String(
      useAppStore.getState().layers[0].geojson!.features[0].properties!.annotationId,
    );

    moveElementToLayer(annotationId, "source", "target");

    // The emptied source layer is removed rather than left behind as an
    // orphaned, element-less annotation layer.
    const layers = useAppStore.getState().layers;
    assert.equal(layers.length, 1);
    const [target] = layers;
    assert.equal(target.id, "target");
    assert.equal(target.geojson!.features.length, 1);
    assert.equal(target.geojson!.features[0].properties!.annotationId, annotationId);
  });

  it("supports custom iconUrl, iconSize, and attached labels on pins and placed images (#4155)", () => {
    const { window } = parseHTML("<html><body></body></html>");
    const prevDOMParser = globalThis.DOMParser;
    Object.assign(globalThis, { DOMParser: window.DOMParser });
    try {
      const pos = new LngLat(-122.4, 37.8);
      const svgIcon =
        "data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E";
      const customPin = pinFeature(pos, "Substation A", "Primary feed", "#ef4444", {
        iconUrl: svgIcon,
        iconSize: 48,
      });
      assert.ok(typeof customPin.properties!.iconUrl === "string");
      assert.ok(
        (customPin.properties!.iconUrl as string).startsWith("data:image/svg+xml;charset=utf-8,"),
      );
      assert.equal(customPin.properties!.iconSize, 48);

      // Unsafe custom icon URLs are dropped.
      const unsafePin = pinFeature(pos, "Unsafe", "", "#ef4444", {
        iconUrl: "javascript:alert(1)",
        iconSize: 999,
      });
      assert.equal(unsafePin.properties!.iconUrl, undefined);
      assert.equal(unsafePin.properties!.iconSize, 128);

      const imgWithLabel = placedImageFeature(
        pos,
        "data:image/png;base64,iVBORw0KGgo=",
        "HQ Logo",
        {
          label: "Headquarters",
          iconSize: 64,
        },
      );
      assert.equal(imgWithLabel.properties!.label, "Headquarters");
      assert.equal(imgWithLabel.properties!.iconSize, 64);
    } finally {
      Object.assign(globalThis, { DOMParser: prevDOMParser });
    }
  });

  it("scales extent-placed image overlays around their centroid and cascades imageUrl updates (#4155)", () => {
    const store = useAppStore.getState();
    store.addLayer({
      id: "annotation-layer-1",
      name: "Annotations",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
      metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0, 0] },
            properties: {
              annotationId: "extent-scale-1",
              __annotation: "placed_image",
              title: "Site Overlay",
              label: "Site A",
              imageUrl: "data:image/png;base64,AAAA",
              placementMode: "extent",
              overlayLayerId: "overlay-scale-1",
              visible: true,
            },
          },
        ],
      },
    });
    store.addLayer({
      id: "overlay-scale-1",
      name: "Site Overlay",
      type: "image",
      source: {
        type: "image",
        url: "data:image/png;base64,AAAA",
        coordinates: [
          [-1, 1],
          [1, 1],
          [1, -1],
          [-1, -1],
        ],
      },
      visible: true,
      opacity: 1,
      style: DEFAULT_LAYER_STYLE,
      metadata: { bounds: [-1, -1, 1, 1] },
    });

    resizeElementExtent("extent-scale-1", 2);
    const scaledOverlay = useAppStore.getState().layers.find((l) => l.id === "overlay-scale-1");
    assert.deepEqual(scaledOverlay?.source, {
      type: "image",
      url: "data:image/png;base64,AAAA",
      coordinates: [
        [-2, 2],
        [2, 2],
        [2, -2],
        [-2, -2],
      ],
    });
    assert.deepEqual(scaledOverlay?.metadata.bounds, [-2, -2, 2, 2]);

    updateElementProps("extent-scale-1", {
      title: "Updated Overlay",
      imageUrl: "data:image/png;base64,BBBB",
    });
    const updatedOverlay = useAppStore.getState().layers.find((l) => l.id === "overlay-scale-1");
    assert.equal(updatedOverlay?.name, "Updated Overlay");
    assert.equal((updatedOverlay?.source as { url?: string }).url, "data:image/png;base64,BBBB");
  });

  it("renders thumbnails and edits attached labels and sizes in the Elements panel (#4155)", () => {
    const { document, window } = parseHTML("<html><body><div id='panel'></div></body></html>");
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    Object.assign(globalThis, { document, window });
    try {
      const store = useAppStore.getState();
      const pin = pinFeature(new LngLat(0, 0), "Tower", "Radio tower", "#ef4444", {
        iconUrl: "data:image/png;base64,iVBORw0KGgo=",
        iconSize: 40,
      });
      const img = placedImageFeature(
        new LngLat(1, 1),
        "data:image/png;base64,iVBORw0KGgo=",
        "Campus Logo",
        { label: "North Gate", iconSize: 56 },
      );
      store.addLayer({
        id: "ann-panel-1",
        name: "Annotations",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
        metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
        geojson: { type: "FeatureCollection", features: [pin, img] },
      });

      const host = document.getElementById("panel")!;
      const dispose = renderElementsPanel(host);
      try {
        const thumbs = host.querySelectorAll<HTMLImageElement>("img.geolibre-element-thumb");
        assert.equal(thumbs.length, 2, "custom pin and placed image should render thumbnails");

        // Open inline editor for the placed image (second row).
        const editButtons = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(
          (b) => b.textContent === "✎",
        );
        assert.equal(editButtons.length, 2);
        editButtons[1].click();

        const labelInput = host.querySelector<HTMLInputElement>(".geolibre-elements-label-input");
        assert.ok(labelInput, "placed image editor must include attached label input");
        assert.equal(labelInput.value, "North Gate");
        labelInput.value = "South Gate";

        const sizeSlider = host.querySelector<HTMLInputElement>(
          '.geolibre-annotation-size-row input[type="range"]',
        );
        assert.ok(sizeSlider, "placed image editor must include size slider");
        sizeSlider.value = "80";
        sizeSlider.dispatchEvent(new window.Event("input"));

        const saveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
          (b) => b.textContent === "Save Element" || b.textContent === "Save element",
        );
        assert.ok(saveBtn);
        saveBtn.click();

        const updatedFeatures = useAppStore.getState().layers[0].geojson!.features;
        assert.equal(updatedFeatures[1].properties!.label, "South Gate");
        assert.equal(updatedFeatures[1].properties!.iconSize, 80);

        // Unsaved edits in the inline editor survive unrelated store updates (e.g. moving another pin).
        const reopenEdits = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(
          (b) => b.textContent === "✎",
        );
        reopenEdits[1].click();
        const urlInput = host.querySelector<HTMLInputElement>(".geolibre-annotation-url-input");
        assert.ok(urlInput);
        urlInput.value = "https://example.com/replacement.png";
        urlInput.dispatchEvent(new window.Event("input"));

        // Move the first pin, triggering a store layers update while row 2 is still being edited.
        moveElementTo(String(pin.properties!.annotationId), new LngLat(5, 5));

        const urlInputAfterSync = host.querySelector<HTMLInputElement>(
          ".geolibre-annotation-url-input",
        );
        assert.ok(urlInputAfterSync);
        assert.equal(urlInputAfterSync.value, "https://example.com/replacement.png");

        const saveAfterMove = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
          (b) => b.textContent === "Save Element" || b.textContent === "Save element",
        );
        assert.ok(saveAfterMove);
        saveAfterMove.click();
        assert.equal(
          useAppStore.getState().layers[0].geojson!.features[1].properties!.imageUrl,
          "https://example.com/replacement.png",
        );
      } finally {
        dispose();
      }
    } finally {
      Object.assign(globalThis, { document: prevDoc, window: prevWin });
    }
  });

  it("persists absolute extent overlayScale across repeated inline edits (#4155)", () => {
    const { document, window } = parseHTML("<html><body><div id='panel'></div></body></html>");
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    Object.assign(globalThis, { document, window });
    try {
      const store = useAppStore.getState();
      store.addLayer({
        id: "ann-extent-scale",
        name: "Annotations",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        style: { ...DEFAULT_LAYER_STYLE, simpleStyleEnabled: true },
        metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [0, 0] },
              properties: {
                annotationId: "ext-abs-1",
                __annotation: "placed_image",
                title: "Overlay",
                label: "Site",
                imageUrl: "data:image/png;base64,iVBORw0KGgo=",
                placementMode: "extent",
                overlayLayerId: "ov-abs-1",
                overlayScale: 100,
                visible: true,
              },
            },
          ],
        },
      });
      store.addLayer({
        id: "ov-abs-1",
        name: "Overlay",
        type: "image",
        source: {
          type: "image",
          url: "data:image/png;base64,iVBORw0KGgo=",
          coordinates: [
            [-1, 1],
            [1, 1],
            [1, -1],
            [-1, -1],
          ],
        },
        visible: true,
        opacity: 1,
        style: DEFAULT_LAYER_STYLE,
        metadata: { bounds: [-1, -1, 1, 1] },
      });

      const host = document.getElementById("panel")!;
      const dispose = renderElementsPanel(host);
      try {
        const openAndSave = (scale?: string) => {
          const editBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
            (b) => b.textContent === "✎",
          );
          assert.ok(editBtn);
          editBtn.click();
          const slider = host.querySelector<HTMLInputElement>(
            '.geolibre-annotation-size-row input[type="range"]',
          );
          assert.ok(slider);
          if (scale !== undefined) {
            slider.value = scale;
            slider.dispatchEvent(new window.Event("input"));
          }
          const saveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
            (b) => b.textContent === "Save Element" || b.textContent === "Save element",
          );
          assert.ok(saveBtn);
          saveBtn.click();
          return slider.value;
        };

        openAndSave("150");
        assert.equal(
          useAppStore.getState().layers[0].geojson!.features[0].properties!.overlayScale,
          150,
        );
        let bounds = useAppStore.getState().layers.find((l) => l.id === "ov-abs-1")
          ?.metadata.bounds;
        assert.deepEqual(bounds, [-1.5, -1.5, 1.5, 1.5]);

        // Reopen without changing scale: slider starts at 150% and saving does not compound.
        const reopenedVal = openAndSave();
        assert.equal(reopenedVal, "150");
        bounds = useAppStore.getState().layers.find((l) => l.id === "ov-abs-1")?.metadata.bounds;
        assert.deepEqual(bounds, [-1.5, -1.5, 1.5, 1.5]);

        // Full slider range round trip: 25% -> 400% (16x) -> 25% (1/16x) restores original geometry.
        openAndSave("25");
        bounds = useAppStore.getState().layers.find((l) => l.id === "ov-abs-1")?.metadata.bounds;
        assert.deepEqual(bounds, [-0.25, -0.25, 0.25, 0.25]);
        openAndSave("400");
        bounds = useAppStore.getState().layers.find((l) => l.id === "ov-abs-1")?.metadata.bounds;
        assert.deepEqual(bounds, [-4, -4, 4, 4]);
        openAndSave("25");
        bounds = useAppStore.getState().layers.find((l) => l.id === "ov-abs-1")?.metadata.bounds;
        assert.deepEqual(bounds, [-0.25, -0.25, 0.25, 0.25]);

        // Missing linked overlay refuses scale edit and keeps editor open with alert.
        useAppStore.getState().removeLayer("ov-abs-1");
        openAndSave("200");
        const alertEl = host.querySelector<HTMLElement>('[role="alert"]');
        assert.ok(alertEl && !alertEl.hidden);
        assert.equal(
          useAppStore.getState().layers[0].geojson!.features[0].properties!.overlayScale,
          25,
        );
      } finally {
        dispose();
      }
    } finally {
      Object.assign(globalThis, { document: prevDoc, window: prevWin });
    }
  });
});
