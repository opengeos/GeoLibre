import { COMPONENTS_PLUGIN_ID } from "../plugin-ids";
export { COMPONENTS_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
export { setTerrainMeasureBodyNames, setTerrainMeasureLabels } from "./terrain-measure";
export {
  getMeasureMethod,
  setMeasureMethod,
  setMeasureMethodLabels,
  subscribeMeasureMethod,
} from "./components/measure";
// The Components plugin (the maplibre-gl-components ControlGrid) and the public
// surface of its standalone sub-controls.
//
// Each sub-control lives in its own module under ./components/ and owns its
// state there; this coordinator mounts the ControlGrid, tears every sub-control
// down on deactivate, round-trips the Colorbar/Legend/HTML panels through the
// project file, and re-exports the sub-controls' public API so importers keep a
// single entry point (opengeos/GeoLibre#2633). Dependencies point one way:
// this file imports ./components/*, and nothing under ./components/ imports it.

import type { ControlGrid, ControlGridOptions, DefaultControlName } from "maplibre-gl-components";
import type { GeoLibreAppAPI, GeoLibreMapControlPosition, GeoLibrePlugin } from "../types";
import { INTERNAL_HELPER_LAYER_PATTERNS } from "./internal-layers";
import { isCesiumHost } from "./style-map";
import {
  colorbarControl,
  colorbarPanelVisible,
  restoreColorbarPanel,
  teardownColorbarControl,
  themeColorbarControlOutputs,
} from "./components/colorbar";
import { getComponentsConstructors } from "./components/constructors";
import {
  type ComponentsProjectState,
  normalizeColorbarState,
  normalizeComponentsProjectState,
  normalizeHtmlState,
  normalizeLegendState,
} from "./components/gui-state";
import { imageProjectState, restoreImagePanels, teardownImageControl } from "./components/image";
import {
  htmlControl,
  htmlPanelVisible,
  restoreHtmlPanel,
  teardownHtmlControl,
  themeHtmlControlOutputs,
} from "./components/html";
import {
  legendControl,
  legendPanelVisible,
  restoreLegendPanel,
  teardownLegendControl,
  themeLegendControlOutputs,
} from "./components/legend";
import { bindMeasureControlEllipsoid } from "./components/measure";

export * from "../component-helpers";
import { closeMaplibreComponentControls } from "../component-helpers";

let componentsControlPosition: GeoLibreMapControlPosition = "top-right";

const COMPONENT_CONTROL_NAMES = [
  "spinGlobe",
  "fullscreen",
  "north",
  "terrain",
  "search",
  "viewState",
  "inspect",
  "vectorDataset",
  "basemap",
  "measure",
  "geoEditor",
  "bookmark",
  "print",
  "swipe",
  "streetView",
  "addVector",
  "cogLayer",
  "zarrLayer",
  "pmtilesLayer",
  "stacLayer",
  "stacSearch",
  "planetaryComputer",
  "gaussianSplat",
  "colorbarGui",
  "legendGui",
  "htmlGui",
  "lidar",
  "usgsLidar",
] satisfies DefaultControlName[];

/**
 * The ControlGrid subset that runs on the Cesium globe through CesiumMapFacade,
 * its shadow GeoJSON overlay, and `preserveDrawingBuffer: true`. Custom WebGL,
 * deck.gl, swipe, geo-editor, terrain, and PMTiles controls are omitted because
 * they require a MapLibre/Mapbox style renderer.
 */
export const CESIUM_COMPONENT_CONTROL_NAMES = [
  "spinGlobe",
  "fullscreen",
  "north",
  "search",
  "viewState",
  "measure",
  "bookmark",
  "print",
  "colorbarGui",
  "legendGui",
  "htmlGui",
] satisfies DefaultControlName[];

const COMPONENTS_OPTIONS = {
  className: "geolibre-components-control",
  collapsed: false,
  columns: 5,
  defaultControls: COMPONENT_CONTROL_NAMES,
  // Shared with Layer Swipe (and any other layer-list control) so the hidden
  // "chrome" layer set stays consistent; see INTERNAL_HELPER_LAYER_PATTERNS.
  excludeLayers: [...INTERNAL_HELPER_LAYER_PATTERNS],
  gap: 2,
  rows: 5,
  showRowColumnControls: true,
} satisfies Omit<ControlGridOptions, "position" | "basemapStyleUrl">;

let componentsControl: ControlGrid | null = null;
let componentsCleanup: Array<() => void> = [];
let pluginActive = false;
let componentsControlRevision = 0;

function runComponentsCleanup(): void {
  for (const cleanup of componentsCleanup) cleanup();
  componentsCleanup = [];
}

const createComponentsControl = async (
  app: GeoLibreAppAPI,
): Promise<{ control: ControlGrid; cleanups: Array<() => void> } | null> => {
  const constructors = await getComponentsConstructors();
  if (!pluginActive) return null;
  const control = new constructors.ControlGrid(getComponentsOptions(app));
  const cleanups: Array<() => void> = [];
  // Grid children are separate instances from the standalone panels. Attach
  // the same styling classes when they mount so existing token overrides also
  // cover floating/relocated panels without recreating them on a theme toggle.
  const themedChildren = [
    [constructors.AddVectorControl, "geolibre-flatgeobuf-control"],
    [constructors.BookmarkControl, "geolibre-bookmark-control"],
    [constructors.ColorbarGuiControl, "geolibre-colorbar-control"],
    [constructors.HtmlGuiControl, "geolibre-html-control"],
    [constructors.LegendGuiControl, "geolibre-legend-control"],
    [constructors.MeasureControl, "geolibre-measure-control"],
    [constructors.MinimapControl, "geolibre-minimap-control"],
    [constructors.PMTilesLayerControl, "geolibre-pmtiles-control"],
    [constructors.SearchControl, "geolibre-search-control"],
    [constructors.StacSearchControl, "geolibre-stac-search-control"],
    [constructors.ViewStateControl, "geolibre-view-state-control"],
    [constructors.ZarrLayerControl, "geolibre-zarr-control"],
  ] as const;
  for (const child of control.getControls()) {
    const themeClass = themedChildren.find(([Constructor]) => child instanceof Constructor)?.[1];
    if (themeClass) {
      const onAdd = child.onAdd;
      child.onAdd = (map) => {
        const element = onAdd.call(child, map);
        element.classList.add(themeClass, "geolibre-grid-child");
        return element;
      };
    }
    if (child instanceof constructors.ColorbarGuiControl) themeColorbarControlOutputs(child);
    if (child instanceof constructors.HtmlGuiControl) themeHtmlControlOutputs(child);
    if (child instanceof constructors.LegendGuiControl) themeLegendControlOutputs(child);
    if (child instanceof constructors.MeasureControl) {
      cleanups.push(bindMeasureControlEllipsoid(child));
    }
  }
  return { control, cleanups };
};

const createAndMountComponentsControl = (app: GeoLibreAppAPI): void => {
  const revision = ++componentsControlRevision;
  void createComponentsControl(app).then((result) => {
    if (!result) return;
    if (!pluginActive || componentsControl || revision !== componentsControlRevision) {
      for (const cleanup of result.cleanups) cleanup();
      return;
    }
    runComponentsCleanup();
    componentsCleanup = result.cleanups;
    componentsControl = result.control;
    mountComponentsControl(app);
  });
};

const mountComponentsControl = (app: GeoLibreAppAPI): boolean => {
  if (!componentsControl) return false;
  const added = app.addMapControl(componentsControl, componentsControlPosition);
  if (!added) {
    componentsControl = null;
    return false;
  }
  setTimeout(() => componentsControl?.expand(), 0);
  return true;
};

/** Stable id of the Components plugin. */

export const maplibreComponentsPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-components"),

  activate: (app: GeoLibreAppAPI) => {
    pluginActive = true;
    if (componentsControl) return mountComponentsControl(app);
    createAndMountComponentsControl(app);
  },
  deactivate: (app: GeoLibreAppAPI) => {
    pluginActive = false;
    componentsControlRevision += 1;
    runComponentsCleanup();
    closeMaplibreComponentControls(app);
    if (!componentsControl) return;
    app.removeMapControl(componentsControl);
    componentsControl = null;
  },
  getMapControlPosition: () => componentsControlPosition,
  setMapControlPosition: (app: GeoLibreAppAPI, position: GeoLibreMapControlPosition) => {
    componentsControlPosition = position;
    if (!componentsControl) return;
    runComponentsCleanup();
    app.removeMapControl(componentsControl);
    componentsControl = null;
    createAndMountComponentsControl(app);
  },
  getProjectState: () => componentsProjectStateSnapshot(),
  applyProjectState: (app: GeoLibreAppAPI, state: unknown) => {
    applyComponentsProjectState(app, state);
  },
};

function componentsProjectStateSnapshot(): ComponentsProjectState | undefined {
  // `colorbarControl`, `colorbarPanelVisible` and the legend/html equivalents
  // are live (read-only) bindings to the owning modules' state.
  const state: ComponentsProjectState = {};
  if (colorbarPanelVisible && colorbarControl) {
    state.colorbar = normalizeColorbarState(colorbarControl.getState());
  }
  if (legendPanelVisible && legendControl) {
    state.legend = normalizeLegendState(legendControl.getState());
  }
  if (htmlPanelVisible && htmlControl) {
    state.html = normalizeHtmlState(htmlControl.getState());
  }
  const images = imageProjectState();
  if (images) state.images = images;

  return Object.keys(state).length > 0 ? state : undefined;
}

function applyComponentsProjectState(app: GeoLibreAppAPI, state: unknown): void {
  const normalized = normalizeComponentsProjectState(state);
  if (normalized?.colorbar?.visible) {
    void restoreColorbarPanel(app, normalized.colorbar);
  } else {
    teardownColorbarControl(app);
  }

  if (normalized?.legend?.visible) {
    void restoreLegendPanel(app, normalized.legend);
  } else {
    teardownLegendControl(app);
  }

  if (normalized?.html?.visible) {
    void restoreHtmlPanel(app, normalized.html);
  } else {
    teardownHtmlControl(app);
  }

  if (normalized?.images?.length) {
    restoreImagePanels(app, normalized.images);
  } else {
    teardownImageControl(app);
  }
}

function getComponentsOptions(app: GeoLibreAppAPI): ControlGridOptions {
  const isCesium = isCesiumHost(app);
  return {
    ...COMPONENTS_OPTIONS,
    ...(isCesium
      ? {
          defaultControls: CESIUM_COMPONENT_CONTROL_NAMES,
          rows: 3,
          columns: 4,
        }
      : {}),
    basemapStyleUrl: app.getActiveBasemap(),
    position: componentsControlPosition,
  };
}
