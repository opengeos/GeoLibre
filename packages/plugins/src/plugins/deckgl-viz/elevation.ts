import {
  applyLayerFilters,
  type GeoLibreLayer,
  hasLayerVectorData,
  layerHasZCoordinates,
  materializeLayerGeoJson,
  styleValue,
  transformGeojsonElevation,
} from "@geolibre/core";
import type { Layer } from "@deck.gl/core";
import type { Feature, FeatureCollection, Geometry, GeometryCollection, Position } from "geojson";
import type { GeoLibreDeckGL } from "../../types";
import { colorToRgba } from "../deck-style-utils";
import { shadedFrom, shadeFaces, type ShadedFeature } from "./face-shading";
import { textureMeshLayers, texturedFaces } from "./face-textures";
import { localFaces, type LocalFaces } from "./local-frame";

/**
 * 3D Z-value rendering for ordinary vector (geojson) layers. When a layer's
 * style enables `elevation3dEnabled`, the map-side sync drops its flat
 * MapLibre rendering and the deck.gl overlay draws it instead, so coordinate
 * Z values (e.g. GPX track elevations) place features at their real altitude.
 */

/**
 * Whether a store layer should render through the deck.gl overlay's 3D
 * elevation path instead of MapLibre's 2D layers. Data without any real Z
 * coordinates (e.g. after a processing tool dropped them) renders 2D even if
 * the style flag is set, matching the Style panel and the map-side sync;
 * the Z scan is cached per GeoJSON object.
 *
 * @param layer - The store layer to test.
 */
export function isElevation3dLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    hasLayerVectorData(layer) &&
    styleValue(layer.style, "elevation3dEnabled") === true &&
    layerHasZCoordinates(layer)
  );
}

// One entry per source FeatureCollection so the coordinate rescan only runs
// when the exaggeration/offset changes, not on every overlay rebuild (opacity
// toggles, other layers changing, animation frames). The transform always
// runs (even for the identity) so non-finite Z values are sanitized before
// they reach WebGL.
const elevationDataCache = new WeakMap<
  FeatureCollection,
  { verticalScale: number; offset: number; data: FeatureCollection }
>();

const DOT_ICON_SIZE = 64;
const DOT_ICON_ATLAS = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${DOT_ICON_SIZE}" height="${DOT_ICON_SIZE}" viewBox="0 0 ${DOT_ICON_SIZE} ${DOT_ICON_SIZE}"><circle cx="32" cy="32" r="30" fill="white"/></svg>`,
)}`;
const DOT_ICON_MAPPING = {
  dot: {
    x: 0,
    y: 0,
    width: DOT_ICON_SIZE,
    height: DOT_ICON_SIZE,
    anchorX: DOT_ICON_SIZE / 2,
    anchorY: DOT_ICON_SIZE / 2,
    mask: true,
  },
};

interface PointDatum {
  position: [number, number, number];
}

/**
 * The source feature behind each drawn feature and point, which deck.gl picks
 * and styles. Drawn objects are copies, and `properties` can't identify their
 * source: it is null on features without attributes.
 */
const drawnSources = new WeakMap<object, Feature>();

function elevationData(
  geojson: FeatureCollection,
  verticalScale: number,
  offset: number,
): FeatureCollection {
  const cached = elevationDataCache.get(geojson);
  if (cached && cached.verticalScale === verticalScale && cached.offset === offset) {
    return cached.data;
  }
  const data = transformGeojsonElevation(geojson, verticalScale, offset);
  elevationDataCache.set(geojson, { verticalScale, offset, data });
  return data;
}

function isPointGeometry(geometry: Geometry): boolean {
  return geometry.type === "Point" || geometry.type === "MultiPoint";
}

function pointDatum(position: Position): PointDatum {
  const [lng = 0, lat = 0, z = 0] = position;
  return {
    position: [lng, lat, Number.isFinite(z) ? z : 0],
  };
}

function collectPointPositions(geometry: Geometry, points: PointDatum[]): void {
  if (geometry.type === "Point") {
    points.push(pointDatum(geometry.coordinates));
    return;
  }
  if (geometry.type === "MultiPoint") {
    for (const position of geometry.coordinates) points.push(pointDatum(position));
    return;
  }
  if (geometry.type === "GeometryCollection") {
    for (const child of geometry.geometries) collectPointPositions(child, points);
  }
}

function geometryWithoutPoints(geometry: Geometry): Geometry | null {
  if (isPointGeometry(geometry)) return null;
  if (geometry.type !== "GeometryCollection") return geometry;

  const geometries = geometry.geometries
    .map((child) => geometryWithoutPoints(child))
    .filter((child): child is Geometry => child !== null);

  if (geometries.length === 0) return null;
  if (geometries.length === 1) return geometries[0];
  return { type: "GeometryCollection", geometries } satisfies GeometryCollection;
}

/** Face collections whose sources are already recorded. */
const recordedFaces = new WeakSet<FeatureCollection>();

/** The shaded faces of what is drawn, each recording the feature it came from. */
function drawnFaces(data: FeatureCollection): FeatureCollection {
  const faces = shadeFaces(data);
  if (!recordedFaces.has(faces)) {
    for (const face of faces.features) {
      const source = drawnSources.get(shadedFrom(face));
      if (source) drawnSources.set(face, source);
    }
    recordedFaces.add(faces);
  }
  return faces;
}

/** Local copies whose sources are already recorded. */
const recordedLocal = new WeakSet<FeatureCollection>();

/** The faces in meters, when they are drawn so, each recording the feature it came from. */
function drawnLocalFaces(
  faces: FeatureCollection,
  core: GeoLibreDeckGL["core"],
): LocalFaces | null {
  const local = localFaces(faces, core);
  if (local && !recordedLocal.has(local.faces)) {
    for (const [copy, face] of local.sourceOf) {
      const source = drawnSources.get(face);
      if (source) drawnSources.set(copy, source);
    }
    recordedLocal.add(local.faces);
  }
  return local;
}

/** Splits off the points, recording the source of everything drawn. */
function splitPointFeatures(
  data: FeatureCollection,
  sources: readonly Feature[],
): {
  nonPointData: FeatureCollection;
  pointData: PointDatum[];
} {
  const pointData: PointDatum[] = [];
  const nonPointFeatures: Feature[] = [];

  for (const [index, feature] of data.features.entries()) {
    const source = sources[index];
    drawnSources.set(feature, source);
    const geometry = feature.geometry;
    if (!geometry) {
      nonPointFeatures.push(feature);
      continue;
    }

    const firstPoint = pointData.length;
    collectPointPositions(geometry, pointData);
    for (const datum of pointData.slice(firstPoint)) drawnSources.set(datum, source);
    const nonPointGeometry = geometryWithoutPoints(geometry);
    if (nonPointGeometry) {
      const drawn = { ...feature, geometry: nonPointGeometry };
      drawnSources.set(drawn, source);
      nonPointFeatures.push(drawn);
    }
  }

  if (pointData.length === 0) {
    return { nonPointData: data, pointData };
  }

  return {
    nonPointData: { ...data, features: nonPointFeatures },
    pointData,
  };
}

/**
 * The identify result for an object deck.gl picked on a 3D elevation layer.
 *
 * @param layer - The store layer that was picked.
 * @param picked - The picked deck object.
 * @returns The source feature with its id and properties, or null when the
 *   object isn't one of the layer's drawn features.
 */
export function identifyElevation3dObject(
  layer: GeoLibreLayer,
  picked: unknown,
): { featureId: string; properties: Record<string, unknown>; feature: Feature } | null {
  const feature = typeof picked === "object" && picked ? drawnSources.get(picked) : undefined;
  if (!feature) return null;
  const features = materializeLayerGeoJson(layer, { cache: true })?.features ?? [];
  const index = features.indexOf(feature);
  if (index < 0) return null;
  return { featureId: String(feature.id ?? index), properties: feature.properties ?? {}, feature };
}

/** The fill and outline of selected features, as the flat map highlight's yellow. */
const SELECTED_COLOR: [number, number, number] = [250, 204, 21];

/** The selected source features. */
function selectedFeatures(
  source: FeatureCollection,
  selectedIds: readonly string[],
): ReadonlySet<Feature> {
  const out = new Set<Feature>();
  if (selectedIds.length === 0) return out;
  const ids = new Set(selectedIds);
  source.features.forEach((feature, index) => {
    if (ids.has(String(feature.id ?? index))) out.add(feature);
  });
  return out;
}

/**
 * Builds the deck.gl layers that render a Z-enabled vector layer in 3D. The
 * layer's regular symbology (fill/stroke color, stroke width, circle radius,
 * fill opacity) drives the deck styling so the Style panel keeps working, and
 * lines/points are billboarded so they stay readable from tilted 3D views.
 * Points use an IconLayer dot instead of GeoJsonLayer's ScatterplotLayer
 * sublayer because ScatterplotLayer can lose its fill at real GPS altitudes in
 * an interleaved MapboxOverlay, leaving only hollow rings.
 *
 * @param deckGL - The host's deck.gl module bundle.
 * @param layer - The store layer to render (must satisfy
 *   {@link isElevation3dLayer}).
 * @param selectedIds - The ids of this layer's selected features, drawn
 *   highlighted.
 */
export function buildElevation3dLayers(
  deckGL: GeoLibreDeckGL,
  layer: GeoLibreLayer,
  selectedIds: readonly string[] = [],
): Layer[] {
  const style = layer.style;
  const rawScale = styleValue(style, "elevation3dVerticalScale");
  const rawOffset = styleValue(style, "elevation3dOffset");
  const verticalScale = Number.isFinite(rawScale) ? rawScale : 1;
  const offset = Number.isFinite(rawOffset) ? rawOffset : 0;
  // The floor picker, Quick Filters and an expression filter narrow this
  // layer as they do its 2D render (the filtered collection is cached, so the
  // elevation cache keyed on it still hits while the filter is unchanged).
  // The overlay rebuilds on store changes, not on zoom, so a ["zoom"] term in
  // a filter is read at zoom 0 here; floor, attribute and expression filters
  // need no zoom.
  const sourceGeojson = materializeLayerGeoJson(layer, { cache: true });
  if (!sourceGeojson) return [];
  const geojson = applyLayerFilters(layer, sourceGeojson);
  const data = elevationData(geojson, verticalScale, offset);
  const { nonPointData, pointData } = splitPointFeatures(data, geojson.features);
  const fillColor = colorToRgba(styleValue(style, "fillColor"), styleValue(style, "fillOpacity"));
  const deckLayers: Layer[] = [];
  const selected = selectedFeatures(sourceGeojson, selectedIds);
  const isSelected = (drawn: unknown): boolean => {
    const source = drawnSources.get(drawn as object);
    return source !== undefined && selected.has(source);
  };
  const selectionKey = selectedIds.join("\u0000");
  const lineColor = colorToRgba(styleValue(style, "strokeColor"), 1);
  // Set by importers of 3D models (CityJSON): each face is shaded by its
  // orientation, and edges are drawn only when the stroke has a width.
  const shaded = layer.metadata?.shadeFaces === true;
  const faces = shaded ? drawnFaces(nonPointData) : nonPointData;
  const textured = shaded ? texturedFaces(faces, layer.metadata?.cityTextures) : null;
  // A small model is given to deck.gl in meters, which triangulates it without losses.
  const local = shaded ? drawnLocalFaces(faces, deckGL.core) : null;
  /** A drawn feature's fill: highlighted when selected, shaded on 3D models. */
  const featureFill = (feature: unknown): [number, number, number, number] => {
    if (isSelected(feature)) return [...SELECTED_COLOR, 255];
    if (!shaded) return fillColor;
    // Its mesh shows a textured face; only the highlight is drawn over it.
    const face = local?.sourceOf.get(feature as Feature) ?? feature;
    if (textured?.drawn.has(face as ShadedFeature)) return [0, 0, 0, 0];
    const { shade, color } = feature as ShadedFeature;
    // The layer's fill opacity still applies over a face's own color.
    const [r, g, b, a] = color
      ? [color[0], color[1], color[2], (color[3] * fillColor[3]) / 255]
      : fillColor;
    return [r * shade, g * shade, b * shade, a];
  };

  if (nonPointData.features.length > 0) {
    deckLayers.push(
      new deckGL.layers.GeoJsonLayer<Record<string, unknown>>({
        // deck.gl fixes how it projects polygons when it creates a layer, so each
        // coordinate mode needs its own id. `<id>#…` is still the store layer's, for
        // picking and for getSharedDeckLoadState.
        id: local ? `${layer.id}#local` : layer.id,
        data: local?.faces ?? faces,
        ...(local
          ? {
              coordinateSystem: deckGL.core.COORDINATE_SYSTEM.METER_OFFSETS,
              coordinateOrigin: [local.origin[0], local.origin[1], 0],
            }
          : {}),
        filled: true,
        stroked: !shaded || styleValue(style, "strokeWidth") > 0,
        extruded: false,
        // The faces of a city model are planar: triangulate each in its own
        // plane, or walls would have no area and draw nothing. Other polygons
        // keep the XY triangulation, which fills them even when they aren't.
        ...(layer.metadata?.sourceKind === "cityjson"
          ? { _subLayerProps: { "polygons-fill": { _full3d: true } } }
          : {}),
        getFillColor: shaded || selected.size > 0 ? featureFill : fillColor,
        getLineColor:
          selected.size > 0
            ? (feature: unknown) => (isSelected(feature) ? [...SELECTED_COLOR, 255] : lineColor)
            : lineColor,
        updateTriggers: {
          getFillColor: [fillColor.join(","), selectionKey],
          getLineColor: [lineColor.join(","), selectionKey],
        },
        getLineWidth: styleValue(style, "strokeWidth"),
        lineWidthUnits: styleValue(style, "strokeWidthUnit") === "meters" ? "meters" : "pixels",
        lineWidthMinPixels: shaded ? 0 : 1,
        lineBillboard: true,
        opacity: layer.opacity,
        pickable: true,
      }),
    );
    // The overlay draws this list in reverse: the meshes go after the GeoJSON
    // layer to be drawn before it, or its invisible faces would cut holes in them.
    deckLayers.push(
      ...textureMeshLayers(
        deckGL,
        layer.id,
        textured?.meshes ?? [],
        (layer.opacity * fillColor[3]) / 255,
      ),
    );
  }

  if (pointData.length > 0) {
    deckLayers.push(
      new deckGL.layers.IconLayer<PointDatum>({
        id: `${layer.id}-points`,
        data: pointData,
        getPosition: (datum: PointDatum) => datum.position,
        getIcon: () => "dot",
        iconAtlas: DOT_ICON_ATLAS,
        iconMapping: DOT_ICON_MAPPING,
        getSize: Math.max(1, styleValue(style, "circleRadius") * 2),
        getColor:
          selected.size > 0
            ? (datum: PointDatum) => (isSelected(datum) ? [...SELECTED_COLOR, 255] : fillColor)
            : fillColor,
        updateTriggers: { getColor: [fillColor.join(","), selectionKey] },
        sizeUnits: "pixels",
        sizeMinPixels: 1,
        billboard: true,
        opacity: layer.opacity,
        pickable: true,
      }),
    );
  }

  return deckLayers;
}
