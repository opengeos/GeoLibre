// The standalone Measure panel.
// Split out of maplibre-components.ts (opengeos/GeoLibre#2633).

import {
  geodesicDestination,
  geodesicDistance,
  geodesicInverse,
  geodesicRingArea,
  getActiveMapCrsInfo,
  getEllipsoid,
  meanRadiusMeters,
  registerMapClickClaim,
  useAppStore,
  type Ellipsoid,
} from "@geolibre/core";
import type {
  MeasureControl,
  MeasureControlOptions,
  MeasureGeometryCalculator,
} from "maplibre-gl-components";
import {
  createPlanarMeasureCalculator,
  isMeasureMethod,
  MEASURE_METHODS,
  type MeasureMethod,
  type PlanarGrid,
  type PlanarGridResolver,
  type PlanarGridSource,
} from "../../planar-measure";
import type {
  GeoLibreAppAPI,
  GeoLibreMapControlPosition,
  GeoLibreMeasureAreaUnit,
  GeoLibreMeasureDistanceUnit,
  GeoLibreMeasureOptions,
} from "../../types";
import {
  MEASURE_FILL_COLOR,
  MEASURE_LINE_COLOR,
  MEASURE_LINE_WIDTH,
} from "../lidar-measure-mirror";
import { attachTerrainMeasure, measurePanelElement, type TerrainMapLike } from "../terrain-measure";
import { getComponentsConstructors, type MeasureControlConstructor } from "./constructors";
import { refreshLidarMeasureMirror, setMeasureControlReader } from "./lidar-measure-link";

const measureControlPosition: GeoLibreMapControlPosition = "top-left";

const MEASURE_DISTANCE_UNITS = [
  "meters",
  "kilometers",
  "miles",
  "feet",
  "yards",
  "nautical-miles",
] as const satisfies readonly GeoLibreMeasureDistanceUnit[];

const MEASURE_AREA_UNITS = [
  "square-meters",
  "square-kilometers",
  "square-miles",
  "hectares",
  "acres",
  "square-feet",
] as const satisfies readonly GeoLibreMeasureAreaUnit[];

const MEASURE_OPTIONS = {
  backgroundColor: "hsl(var(--popover))",
  className: "geolibre-measure-control",
  collapsed: false,
  fontColor: "hsl(var(--popover-foreground))",
  // Spelled out (they match the control's own defaults) because the LiDAR
  // measure mirror has to redraw this geometry in deck.gl with the same paint
  // — see lidar-measure-mirror.ts.
  lineColor: MEASURE_LINE_COLOR,
  lineWidth: MEASURE_LINE_WIDTH,
  fillColor: MEASURE_FILL_COLOR,
  maxHeight: 520,
  panelWidth: 260,
  position: measureControlPosition,
} satisfies MeasureControlOptions;

let measureControl: MeasureControl | null = null;
/** Units the mounted control was built with; a change rebuilds it. */
let measureUnits = defaultMeasureUnits();
/** Removes the terrain section, or the pending wait to attach it on expand. */
let measureTerrainDetach: (() => void) | null = null;
/** Drops the store subscription that follows the project's celestial body. */
let measureRadiusUnsubscribe: (() => void) | null = null;
let measureControlMounted = false;
let measurePanelVisible = false;
/** How the mounted control measures; geodesic unless chosen otherwise. */
let measureMethod: MeasureMethod = "geodesic";
/** Reads the map the control is on, for the active projected CRS; set while a control exists. */
let measureMapReader: (() => object | null) | null = null;
const measureMethodListeners = new Set<() => void>();

/**
 * Labels of the method picker. English by default; the desktop shell pushes
 * translations through {@link setMeasureMethodLabels}.
 */
const measureMethodLabels = {
  method: "Method",
  geodesic: "Geodesic (ellipsoid)",
  planar: "Planar (grid)",
  /** `{{grid}}` is replaced with the grid's label (`UTM 38N`, `EPSG:2056`). */
  planarGrid: "Planar grid: {{grid}}",
};

export function setMeasureMethodLabels(labels: Partial<typeof measureMethodLabels>): void {
  Object.assign(measureMethodLabels, labels);
}

/** The measurement method of the Measure panel. */
export function getMeasureMethod(): MeasureMethod {
  return measureMethod;
}

/**
 * Choose how the Measure panel measures. A mounted control recomputes every
 * stored measurement with the new calculator at once.
 */
export function setMeasureMethod(method: MeasureMethod): void {
  if (!isMeasureMethod(method)) {
    throw new Error(`Measure method must be one of ${MEASURE_METHODS.join(", ")}`);
  }
  if (method === measureMethod) return;
  measureMethod = method;
  if (measureControl) applyMeasureCalculator(measureControl);
  for (const listener of measureMethodListeners) listener();
}

export function subscribeMeasureMethod(listener: () => void): () => void {
  measureMethodListeners.add(listener);
  return () => measureMethodListeners.delete(listener);
}

/** The projected map CRS the control's map is in, if any; read at each measurement. */
function activeMapGrid(): PlanarGridSource {
  const info = getActiveMapCrsInfo(measureMapReader?.() ?? null);
  return info ? { code: info.code, definition: info.definition } : null;
}

/**
 * The calculator for a method on a body: GeographicLib geodesics, or plane
 * geometry on the map's projected CRS / the UTM zone of the first vertex.
 */
export function measureCalculatorFor(
  method: MeasureMethod,
  ellipsoid: Ellipsoid,
  mapCrs?: PlanarGridResolver,
  onGrid?: (grid: PlanarGrid) => void,
): MeasureGeometryCalculator {
  return method === "planar"
    ? createPlanarMeasureCalculator(ellipsoid, mapCrs, onGrid)
    : createEllipsoidalMeasureCalculator(ellipsoid);
}

/** The grid the planar method last measured on, for the panel's note. */
let lastPlanarGrid: PlanarGrid | null = null;

function applyMeasureCalculator(control: MeasureControl): void {
  const ellipsoid = getEllipsoid(useAppStore.getState().preferences.map.ellipsoidId);
  control.setCalculator(
    measureCalculatorFor(measureMethod, ellipsoid, activeMapGrid, (grid) => {
      lastPlanarGrid = grid;
    }),
  );
}
let measureRequest = 0;
const measurePanelListeners = new Set<() => void>();
setMeasureControlReader(() => measureControl);
// While the panel is open the control is drawing, and its clicks place
// vertices; Identify must not also open a popup for them (GeoLibre#3237).
registerMapClickClaim(
  () => measureControlMounted && (measureControl?.getState().isDrawing ?? false),
);

/**
 * Open the standalone Measure panel, from the Controls menu or a project.
 *
 * Without options it opens expanded with the tool armed, as the menu does.
 * `collapsed` opens only the ruler button, so a shared map does not start with
 * the panel over it and the viewer's first clicks placing points
 * (GeoLibre#3241). Units given for an already open control rebuild it, since
 * the control's unit dropdown only reads them when its panel is built.
 *
 * @param app - The host API.
 * @param options - Optional collapsed state and units.
 * @throws If an option has the wrong type or names an unknown unit.
 */
export function openMeasurePanel(app: GeoLibreAppAPI, options?: GeoLibreMeasureOptions): void {
  const next = { ...measureUnits };
  const collapsed = options?.collapsed;
  if (collapsed !== undefined && typeof collapsed !== "boolean") {
    throw new Error("Measure collapsed must be a boolean");
  }
  const distanceUnit = options?.distanceUnit;
  if (distanceUnit !== undefined) {
    if (!(MEASURE_DISTANCE_UNITS as readonly unknown[]).includes(distanceUnit)) {
      throw new Error(`Measure distanceUnit must be one of ${MEASURE_DISTANCE_UNITS.join(", ")}`);
    }
    next.distanceUnit = distanceUnit;
  }
  const areaUnit = options?.areaUnit;
  if (areaUnit !== undefined) {
    if (!(MEASURE_AREA_UNITS as readonly unknown[]).includes(areaUnit)) {
      throw new Error(`Measure areaUnit must be one of ${MEASURE_AREA_UNITS.join(", ")}`);
    }
    next.areaUnit = areaUnit;
  }
  const method = options?.method;
  if (method !== undefined) {
    if (!isMeasureMethod(method)) {
      throw new Error(`Measure method must be one of ${MEASURE_METHODS.join(", ")}`);
    }
    setMeasureMethod(method);
  }
  const unitsChanged =
    next.distanceUnit !== measureUnits.distanceUnit || next.areaUnit !== measureUnits.areaUnit;
  // Nothing to change on an open control: keep the viewer's collapsed state.
  if (!unitsChanged && collapsed === undefined && measureControlMounted) return;
  // A rebuild for new units keeps a folded ruler folded unless told otherwise.
  const wasCollapsed = measureControl?.getState().collapsed === true;
  if (unitsChanged && measureControl) removeMeasureControl(app);
  measureUnits = next;
  void openStandaloneMeasureControl(app, collapsed ?? (unitsChanged && wasCollapsed));
}

export function closeMeasurePanel(app: GeoLibreAppAPI): void {
  teardownMeasureControl(app);
}

export function isMeasurePanelVisible(): boolean {
  return measurePanelVisible;
}

export function subscribeMeasurePanel(listener: () => void): () => void {
  measurePanelListeners.add(listener);
  return () => measurePanelListeners.delete(listener);
}

async function openStandaloneMeasureControl(
  app: GeoLibreAppAPI,
  collapsed: boolean,
  request = ++measureRequest,
): Promise<boolean> {
  const { MeasureControl: MeasureControlClass } = await getComponentsConstructors();
  if (request !== measureRequest) return false;

  // The planar calculator reads the map's CRS at each measurement, so the
  // reader must exist from the first measurement on, collapsed panel or not.
  // engine-audit-allow: getMap-mapbox
  measureMapReader ??= () => app.getMap?.() ?? null;
  measureControl ??= createMeasureControl(MeasureControlClass, collapsed);

  if (!measureControlMounted) {
    const added = app.addMapControl(measureControl, measureControlPosition);
    if (!added) {
      measureControl = null;
      // A unit change keeps the menu checked across the rebuild; a failed
      // remount must not leave it checked with no control on the map.
      setMeasurePanelVisible(false);
      return false;
    }
    measureControlMounted = true;
    // The control re-adds its measured line and polygon itself after a
    // basemap swap (GeoLibre#3471, maplibre-gl-components 0.32).
    measureTerrainDetach = attachMeasurePanelAddons(app, measureControl);
  }
  refreshLidarMeasureMirror(app);

  const control = measureControl;
  setTimeout(() => {
    // Guard against a teardown that nulled measureControl between addMapControl
    // succeeding and this deferred callback firing, which would otherwise mark
    // the panel visible even though the control no longer exists.
    if (request !== measureRequest || measureControl !== control) return;
    control.show();
    if (collapsed) control.collapse();
    else control.expand();
    setMeasurePanelVisible(true);
  }, 0);
  return true;
}

/**
 * Add the terrain readouts and resize styling to the control's panel.
 *
 * The control builds its panel on first expand, so a control mounted collapsed
 * has none yet; wait for that expand and attach then.
 *
 * @param app - The host API.
 * @param control - The mounted Measure control.
 * @returns Removes the add-ons, or the pending wait for the panel.
 */
function attachMeasurePanelAddons(app: GeoLibreAppAPI, control: MeasureControl): () => void {
  let detach: (() => void) | null = null;
  const attach = (): void => {
    // Terrain-aware 3D readouts (surface distance/area) appended to the
    // control's panel. The Components plugin itself is MapLibre-only (no
    // `engines`); the read is reached from the STAC plugin's audit closure, and
    // the readouts depend on MapLibre's terrain either way.
    // engine-audit-allow: getMap-mapbox
    const getMap = () => (app.getMap?.() ?? null) as TerrainMapLike | null;
    const detachTerrain = attachTerrainMeasure(control, getMap);
    const detachMethod = attachMeasureMethodPicker(control);
    detach = () => {
      detachTerrain();
      detachMethod();
    };
    makeMeasurePanelResizable(control);
  };
  if (!control.getState().collapsed) {
    attach();
    return () => detach?.();
  }
  const onExpand = (): void => {
    control.off("expand", onExpand);
    attach();
  };
  control.on("expand", onExpand);
  return () => {
    control.off("expand", onExpand);
    detach?.();
  };
}

/**
 * Add the geodesic / planar picker to the control's panel,
 * with a note naming the grid while planar is chosen.
 */
function attachMeasureMethodPicker(control: MeasureControl): () => void {
  const panel = measurePanelElement(control);
  if (!panel) return () => {};
  const row = document.createElement("div");
  row.className = "geolibre-measure-method";
  row.style.display = "flex";
  row.style.alignItems = "center";
  row.style.justifyContent = "space-between";
  row.style.gap = "8px";
  row.style.margin = "8px 12px 0";
  row.style.fontSize = "12px";
  const label = document.createElement("label");
  label.textContent = measureMethodLabels.method;
  const select = document.createElement("select");
  select.className = "geolibre-measure-method-select";
  select.setAttribute("aria-label", measureMethodLabels.method);
  for (const method of MEASURE_METHODS) {
    const option = document.createElement("option");
    option.value = method;
    option.textContent = measureMethodLabels[method];
    select.appendChild(option);
  }
  select.value = measureMethod;
  const id = `geolibre-measure-method-${Date.now().toString(36)}`;
  select.id = id;
  label.htmlFor = id;
  row.appendChild(label);
  row.appendChild(select);
  const note = document.createElement("div");
  note.className = "geolibre-measure-method-note";
  note.style.margin = "4px 12px 0";
  note.style.fontSize = "11px";
  note.style.opacity = "0.7";
  note.style.display = "none";
  // Above the bearing and terrain sections, below the control's own rows.
  const anchor = panel.querySelector(".geolibre-measure-bearing");
  panel.insertBefore(row, anchor);
  panel.insertBefore(note, anchor);

  const renderNote = (): void => {
    if (measureMethod !== "planar" || !lastPlanarGrid) {
      note.style.display = "none";
      note.textContent = "";
      return;
    }
    note.style.display = "block";
    note.textContent = measureMethodLabels.planarGrid.replace("{{grid}}", lastPlanarGrid.label);
  };
  const onChange = (): void => {
    if (isMeasureMethod(select.value)) setMeasureMethod(select.value);
  };
  const onMethod = (): void => {
    select.value = measureMethod;
    renderNote();
  };
  select.addEventListener("change", onChange);
  const unsubscribe = subscribeMeasureMethod(onMethod);
  control.on("drawend", renderNote);
  control.on("calculatorchange", renderNote);
  renderNote();
  return () => {
    select.removeEventListener("change", onChange);
    unsubscribe();
    control.off("drawend", renderNote);
    control.off("calculatorchange", renderNote);
    row.remove();
    note.remove();
  };
}

/**
 * Build a `MeasureControl` geometry calculator backed by GeographicLib on the
 * given body's ellipsoid (GeoLibre#3267), so the Measure tool agrees with the
 * Field Calculator and Buffer tool on WGS 84, Mars, the Moon, and other bodies.
 */
export function createEllipsoidalMeasureCalculator(
  ellipsoid: Ellipsoid,
): MeasureGeometryCalculator {
  return {
    distance: (from, to) => geodesicDistance([from.lng, from.lat], [to.lng, to.lat], ellipsoid),
    area: (points) => {
      if (points.length < 3) return 0;
      return geodesicRingArea(
        points.map((point) => [point.lng, point.lat]),
        ellipsoid,
      );
    },
    bearing: (from, to) => {
      const azimuth = geodesicInverse(
        [from.lng, from.lat],
        [to.lng, to.lat],
        ellipsoid,
      ).initialAzimuth;
      return ((azimuth % 360) + 360) % 360;
    },
    destination: (start, distanceMeters, bearingDegrees) => {
      const [lng, lat] = geodesicDestination(
        [start.lng, start.lat],
        distanceMeters,
        bearingDegrees,
        ellipsoid,
      );
      return { lng, lat };
    },
  };
}

/**
 * Sync a `MeasureControl` instance with the project's active celestial body
 * ellipsoid and follow subsequent planet switches. Returns an unsubscribe
 * callback that detaches the store listener.
 */
export function bindMeasureControlEllipsoid(control: MeasureControl): () => void {
  let boundId = useAppStore.getState().preferences.map.ellipsoidId;
  const apply = (id: string): void => {
    const ellipsoid = getEllipsoid(id);
    // The chosen method survives a body switch: planar stays planar on Mars.
    control.setCalculator(
      measureCalculatorFor(measureMethod, ellipsoid, activeMapGrid, (grid) => {
        lastPlanarGrid = grid;
      }),
    );
    control.setRadius(meanRadiusMeters(ellipsoid));
  };
  apply(boundId);
  return useAppStore.subscribe((state) => {
    const id = state.preferences.map.ellipsoidId;
    if (id === boundId) return;
    boundId = id;
    apply(id);
  });
}

function createMeasureControl(
  MeasureControlClass: MeasureControlConstructor,
  collapsed: boolean,
): MeasureControl {
  // Seed the control with the active body's ellipsoid and follow the planet
  // switcher for the rest of the session (GeoLibre#1128, GeoLibre#3267).
  const initialEllipsoid = getEllipsoid(useAppStore.getState().preferences.map.ellipsoidId);
  const control = new MeasureControlClass({
    ...MEASURE_OPTIONS,
    ...measureUnits,
    collapsed,
    radius: meanRadiusMeters(initialEllipsoid),
    calculator: measureCalculatorFor(measureMethod, initialEllipsoid, activeMapGrid, (grid) => {
      lastPlanarGrid = grid;
    }),
  });
  measureRadiusUnsubscribe?.();
  measureRadiusUnsubscribe = bindMeasureControlEllipsoid(control);
  return control;
}

/**
 * The MeasureControl's panel ships with a hard pixel max-height that forces
 * its content (measurement list, terrain section) to scroll. Let the panel
 * size to its content up to most of the viewport instead, and hand the user
 * the native bottom-right resize handle for manual control.
 */
function makeMeasurePanelResizable(control: MeasureControl): void {
  const panel = measurePanelElement(control);
  if (!panel) return;
  // Fit content instead of scrolling at the fixed cap, but never outgrow the
  // viewport; the map's own chrome needs the remaining room.
  panel.style.height = "auto";
  panel.style.maxHeight = "min(75vh, 900px)";
  // The native CSS resize handle (bottom-right in LTR, mirrored in RTL)
  // requires a non-visible overflow; content scrolls once the user shrinks
  // the panel below its natural size.
  panel.style.overflow = "auto";
  panel.style.resize = "both";
  panel.style.minWidth = "220px";
  panel.style.minHeight = "160px";
  panel.style.maxWidth = "min(90vw, 560px)";
}

export function teardownMeasureControl(app: GeoLibreAppAPI): void {
  ++measureRequest;
  removeMeasureControl(app);
  measureUnits = defaultMeasureUnits();
  // Like the units, the method is the closed panel's default again.
  setMeasureMethod("geodesic");
  lastPlanarGrid = null;
  setMeasurePanelVisible(false);
}

function defaultMeasureUnits(): {
  distanceUnit: GeoLibreMeasureDistanceUnit;
  areaUnit: GeoLibreMeasureAreaUnit;
} {
  return { distanceUnit: "kilometers", areaUnit: "square-kilometers" };
}

/** Unmount and drop the control, leaving the menu's visibility state alone. */
function removeMeasureControl(app: GeoLibreAppAPI): void {
  measureTerrainDetach?.();
  measureTerrainDetach = null;
  measureRadiusUnsubscribe?.();
  measureRadiusUnsubscribe = null;
  if (measureControl && measureControlMounted) {
    app.removeMapControl(measureControl);
  }
  measureControl = null;
  measureControlMounted = false;
  measureMapReader = null;
  refreshLidarMeasureMirror(app);
}

function setMeasurePanelVisible(visible: boolean): void {
  if (measurePanelVisible === visible) return;
  measurePanelVisible = visible;
  for (const listener of measurePanelListeners) {
    listener();
  }
}
