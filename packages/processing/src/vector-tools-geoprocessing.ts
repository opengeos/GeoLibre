// Geoprocessing vector tools: buffer, centroids, hulls, dissolve, simplify and overlays.

import centroid from "@turf/centroid";
import convex from "@turf/convex";
import dissolve from "@turf/dissolve";
import envelope from "@turf/envelope";
import simplify from "@turf/simplify";
import intersect from "@turf/intersect";
import difference from "@turf/difference";
import union from "@turf/union";
import bbox from "@turf/bbox";
import { featureCollection } from "@turf/helpers";
import type {
  Feature,
  FeatureCollection,
  GeoJsonProperties,
  Geometry,
  Polygon,
  MultiPolygon,
} from "geojson";
import { getGeoArrowFeatureProperties, horizontalBbox } from "@geolibre/core/worker-safe";
import type { ProcessingAlgorithm } from "./types";
import {
  prepareAntimeridianInput,
  splitPolygonalAtAntimeridian,
  unwrapPolygonal,
} from "./antimeridian-buffer";
import { bufferGeometryEllipsoidalRaw } from "./ellipsoidal-buffer";
import {
  geoArrowPolygonBBoxes,
  geoArrowPolygonPropertyKeys,
  getGeoArrowPolygonFeature,
  type LayerVectorSource,
} from "./geoarrow-input";
import {
  MAX_CLIENT_PAIRS,
  createFeatureProgressReporter,
  requireFeatures,
  requireVectorSource,
  numberParam,
  polygonFeatures,
  mergePolygonsFromSource,
  booleanParam,
  hasPositions,
  overlay,
  overlayFieldOutputNames,
  propertyKeys,
  stableStringify,
  METERS_PER_LINEAR_UNIT,
  type LinearUnit,
} from "./vector-tools-common";

/** True when a geometry is non-null and holds at least one coordinate position. */
function geometryHasPositions(geometry: Geometry | null | undefined): boolean {
  if (!geometry) return false;
  if (geometry.type === "GeometryCollection") {
    return geometry.geometries.some(geometryHasPositions);
  }
  if (
    geometry.type !== "Point" &&
    geometry.type !== "MultiPoint" &&
    geometry.type !== "LineString" &&
    geometry.type !== "MultiLineString" &&
    geometry.type !== "Polygon" &&
    geometry.type !== "MultiPolygon"
  ) {
    // Let unknown geometry types reach Turf so invalid geometry types still throw.
    return true;
  }
  return hasPositions(geometry.coordinates);
}

/** Split Polygon/MultiPolygon features into non-empty single-part Polygon features. */
function explodeToPolygons(features: Feature[]): Feature<Polygon>[] {
  const result: Feature<Polygon>[] = [];
  for (const feature of features) {
    const geometry = feature.geometry;
    if (geometry?.type === "Polygon") {
      if (hasPositions(geometry.coordinates)) {
        result.push(feature as Feature<Polygon>);
      }
    } else if (geometry?.type === "MultiPolygon") {
      for (const coordinates of geometry.coordinates) {
        if (hasPositions(coordinates)) {
          result.push({
            type: "Feature",
            properties: feature.properties ?? {},
            geometry: { type: "Polygon", coordinates },
          });
        }
      }
    }
  }
  return result;
}

/** Reassemble Turf dissolve parts for one group into a single Polygon or MultiPolygon. */
function collectDissolveGroup(
  dissolved: FeatureCollection<Polygon>,
  originalProperties?: GeoJsonProperties,
): Feature<Polygon | MultiPolygon> | null {
  const parts = dissolved.features.filter((part) => hasPositions(part.geometry?.coordinates));
  if (parts.length === 0) return null;
  // Mirror GeoPandas' `dissolve` (aggfunc="first"): every merged feature keeps
  // the first source feature's whole attribute set, so the dissolve field keeps
  // its original type and the other attributes survive the merge, whether or
  // not the group happened to stay connected.
  const source = originalProperties ?? parts[0].properties;
  const properties: GeoJsonProperties = source ? { ...source } : {};
  if (parts.length === 1) {
    return { ...parts[0], properties };
  }
  return {
    type: "Feature",
    properties,
    geometry: {
      type: "MultiPolygon",
      coordinates: parts.map((part) => part.geometry.coordinates),
    },
  };
}

/** Which side of a feature's boundary {@link bufferTool} keeps. */
type BufferSide = "outside" | "inside" | "both";

const BUFFER_SIDES = new Set<BufferSide>(["outside", "inside", "both"]);

/** Distance units {@link bufferTool} accepts. */
const BUFFER_UNITS = new Set<LinearUnit>(["kilometers", "meters", "miles"]);

/**
 * Python's decimal-float grammar, which `Number()` does not share.
 *
 * `Number()` reads JavaScript's `0x`/`0b`/`0o` bases (`Number("0x10")` is 16)
 * and whitespace-only input (`Number("  ")` is 0), where Python's `float()`
 * raises on all of them — so a string distance that the sidecar rejects would
 * otherwise buffer happily on the client. This is deliberately the narrower of
 * the two grammars: it also rejects Python's digit separators (`float("1_000")`
 * is 1000, `Number("1_000")` is `NaN`), which both engines then refuse.
 */
const DECIMAL_NUMBER = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/;

/**
 * A buffered feature, or `null` when the operation left nothing behind.
 *
 * An inward buffer erodes a polygon and can consume it entirely; on a point or
 * line, which has no interior, it always does. jsts answers with an empty
 * geometry rather than nothing at all, so an emptied feature reaches us as a
 * polygon with zero rings — a shape no renderer can draw and every downstream
 * tool has to special-case. Drop those here instead.
 */
function nonEmptyBuffer(result: Feature | undefined | null): Feature | null {
  const geometry = result?.geometry as Polygon | MultiPolygon | undefined;
  if (!geometry || !hasPositions(geometry.coordinates)) return null;
  return result as Feature;
}

/**
 * Buffer one feature on the requested side of its boundary.
 *
 * `outside` grows the feature (the historical behavior), `inside` shrinks it by
 * buffering with a negative radius, and `both` keeps only the band within
 * `radius` of the boundary — the grown shape with the eroded one cut back out.
 *
 * For `both` on a feature with no interior left to erode (a point, a line, or a
 * polygon thinner than twice the radius) the grown shape *is* the band, so it is
 * returned whole rather than treated as a failure.
 */
function bufferOneFeature(
  feature: Feature,
  radiusMeters: number,
  side: BufferSide,
): Feature | null {
  // A feature split at the antimeridian is buffered as one continuous shape,
  // and every result is made continuous again (unwrapped past ±180) before it
  // is combined, then cut at ±180 on the way out (GeoLibre#3469).
  const { feature: input, referenceLon } = prepareAntimeridianInput(feature);
  const grow = (distanceMeters: number): Feature | null => {
    if (!input.geometry) return null;
    const raw = bufferGeometryEllipsoidalRaw(input.geometry, distanceMeters);
    if (!raw) return null;
    const result = nonEmptyBuffer({
      type: "Feature",
      properties: {},
      geometry: raw,
    });
    if (!result) return null;
    const geometry = unwrapPolygonal(result.geometry as Polygon | MultiPolygon, referenceLon);
    return geometry === result.geometry ? result : { ...result, geometry };
  };
  const finish = (result: Feature | null): Feature | null => {
    if (!result) return null;
    const geometry = splitPolygonalAtAntimeridian(
      result.geometry as Polygon | MultiPolygon,
      referenceLon,
    );
    // Restore the source feature's attributes; cutting can also leave nothing
    // (every piece degenerate), so drop that too.
    return nonEmptyBuffer({ ...result, geometry, properties: feature.properties ?? {} });
  };
  if (side === "inside") return finish(grow(-radiusMeters));
  const outer = grow(radiusMeters);
  if (side === "outside" || !outer) return finish(outer);
  const inner = grow(-radiusMeters);
  if (!inner) return finish(outer);
  const band = difference(
    featureCollection([
      outer as Feature<Polygon | MultiPolygon>,
      inner as Feature<Polygon | MultiPolygon>,
    ]),
  );
  return finish(nonEmptyBuffer(band as Feature | null));
}

/**
 * Merge every buffered feature into one, dissolving the overlaps between them.
 *
 * The merged ring belongs to no single input feature, so the result carries no
 * attributes — the same shape the GeoPandas engine's `union_all` produces. Only
 * `null` when the union collapses to nothing; a throw from polyclip is left to
 * the caller, which reports it the way the Python engine's raise does.
 *
 * @param features - The buffered polygons, at least one.
 * @returns The single merged feature, or `null` when nothing is left.
 */
function dissolveBuffers(features: Feature[]): Feature | null {
  const polys = features as Feature<Polygon | MultiPolygon>[];
  // turf's union throws on a single geometry ("Must have at least 2
  // geometries"), and one buffer is already its own dissolve.
  const merged = polys.length === 1 ? polys[0] : union(featureCollection(polys));
  const kept = nonEmptyBuffer(merged as Feature | null);
  // The single `properties: {}` — the lone-buffer branch carries the source
  // feature's attributes in, so clearing them has to happen here either way.
  return kept ? { ...kept, properties: {} } : null;
}

export const bufferTool: ProcessingAlgorithm = {
  id: "buffer",
  name: "Buffer",
  description: "Create a buffer polygon around each feature by a fixed distance",
  group: "Geometry",
  supportsSidecar: true,
  parameters: [
    { id: "layer", label: "Input layer", type: "layer", required: true },
    {
      id: "distance",
      label: "Distance",
      type: "number",
      required: true,
      default: 1,
      min: 0,
      step: 0.1,
    },
    {
      id: "units",
      label: "Units",
      type: "select",
      default: "kilometers",
      options: [
        { value: "kilometers", label: "Kilometers" },
        { value: "meters", label: "Meters" },
        { value: "miles", label: "Miles" },
      ],
    },
    {
      id: "side",
      label: "Buffer side",
      type: "select",
      default: "outside",
      description:
        "Outside grows each feature, Inside shrinks it, and Both keeps the zone within the distance on either side of its boundary. Inside needs polygon input — a point or line has no interior to buffer into.",
      options: [
        { value: "outside", label: "Outside (grow)" },
        { value: "inside", label: "Inside (shrink)" },
        { value: "both", label: "Both sides" },
      ],
    },
    {
      id: "dissolve",
      label: "Dissolve result",
      type: "boolean",
      default: false,
      description:
        "Merge the buffers into one feature and dissolve the overlaps between them. The merged shape belongs to no input feature, so attributes are dropped; to dissolve by an attribute, run the Dissolve tool on the result.",
    },
  ],
  run: (ctx) => {
    const fc = requireFeatures(ctx);
    if (!fc) return;
    // Validate in the Python engine's order (`_buffer`: units, then side, then
    // distance finiteness, then distance sign) so a call with several bad
    // parameters at once gets the same first error from both engines, not just
    // the same accept/reject verdict.
    const rawUnits = ctx.parameters.units;
    const units = (rawUnits == null ? "kilometers" : String(rawUnits)) as LinearUnit;
    if (!BUFFER_UNITS.has(units)) {
      // turf throws on a unit it does not know, and the per-feature `try`/`catch`
      // below would swallow that into the `Skipped` count — reporting a
      // successful run that buffered nothing where the Python engine raises
      // "Unknown unit". Reject up front so the two engines agree.
      ctx.log(`Error: unknown unit '${units}'; expected ${[...BUFFER_UNITS].join(", ")}`);
      return;
    }
    // Only a missing `side` defaults; an explicitly empty one falls through to
    // the check below, matching the Python engine (and the way an empty `units`
    // reaches its own lookup there). Direction is a deliberate choice, so a
    // caller that sends a blank one gets an error rather than a silent grow.
    const rawSide = ctx.parameters.side;
    const side = (rawSide == null ? "outside" : String(rawSide)) as BufferSide;
    if (!BUFFER_SIDES.has(side)) {
      // Reject rather than fall back, so the client and Python engines answer a
      // bad `side` the same way (see tests/fixtures/vector/SPEC.md).
      ctx.log(`Error: unknown buffer side '${side}'; expected ${[...BUFFER_SIDES].join(", ")}`);
      return;
    }
    // Checked before the distance, so a call with a bad dissolve flag and a bad
    // distance reports the same first error from both engines.
    const dissolveResult = booleanParam(ctx.parameters.dissolve);
    if (dissolveResult === null) {
      ctx.log("Error: buffer dissolve must be true or false");
      return;
    }
    const rawDistance = ctx.parameters.distance;
    // `numberParam` folds a non-finite or unparseable value into its fallback,
    // which would hand a programmatic caller a silent 1-unit buffer where the
    // Python engine raises. Check the raw parameter so both engines reject it.
    // A string is held to Python's grammar rather than `Number()`'s (see
    // DECIMAL_NUMBER), so `"0x10"` and `"  "` are rejected here the way
    // `float()` rejects them there. An *empty* string is the one case both
    // engines already agree on — `"" or 0` is 0 in Python — so it falls
    // through to `numberParam`.
    // A distance must be a number or a numeric string. Anything else is caller
    // error, and the two languages coerce it differently enough that letting it
    // through diverges: `Number(false)` is 0 and `Number([5])` is 5 (both of
    // which `numberParam` then discards for the fallback 1), while Python's
    // `raw or 0` reads `false`/`[]`/`{}` as 0 and raises on `[5]`. Rejecting the
    // type outright is the only reading both engines share.
    const distanceType = typeof rawDistance;
    const badDistanceType = distanceType !== "number" && distanceType !== "string";
    const badDistanceString =
      typeof rawDistance === "string" && rawDistance !== "" && !DECIMAL_NUMBER.test(rawDistance);
    if (
      rawDistance != null &&
      (badDistanceType || badDistanceString || !Number.isFinite(Number(rawDistance)))
    ) {
      ctx.log("Error: buffer distance must be a finite number");
      return;
    }
    const distance = numberParam(ctx, "distance", 1);
    if (distance < 0) {
      // The dialog's `min: 0` binds the form, not a programmatic caller (Model
      // Builder, the assistant, a replayed history entry). Reject rather than
      // erode: direction belongs to `side`, and the Python engine already
      // answers a negative distance this way.
      ctx.log("Error: buffer distance must be >= 0; use the buffer side to buffer inward");
      return;
    }
    // Buffer directly in true metres on the active body's ellipsoid (GeoLibre#3267).
    const radiusMeters = distance * METERS_PER_LINEAR_UNIT[units];
    const features: Feature[] = [];
    let dropped = 0;
    let failed = 0;
    const progress = createFeatureProgressReporter(ctx, fc.features.length, "Buffer");
    for (let idx = 0; idx < fc.features.length; idx += 1) {
      const feature = fc.features[idx];
      // A null-geometry feature counts as dropped, not skipped in silence: the
      // Python engine loads it into the GeoDataFrame and its `isna()` filter
      // reports it, so counting it here keeps the two engines' totals equal.
      if (!feature?.geometry) {
        dropped += 1;
        progress.report(idx + 1);
        continue;
      }
      let buffered: Feature | null = null;
      try {
        buffered = bufferOneFeature(feature, radiusMeters, side);
      } catch {
        // jsts can throw on a degenerate or self-intersecting geometry — the
        // erosion step in `inside`/`both` is a new way to produce one. Report
        // it separately from an empty result (the geometry was not buffered
        // away, it could not be buffered at all) rather than let it abort the
        // whole batch and discard every feature already buffered.
        failed += 1;
        progress.report(idx + 1);
        continue;
      }
      if (buffered) features.push(buffered);
      else dropped += 1;
      progress.report(idx + 1);
    }
    progress.finish();
    // Dissolve before logging anything: the Python engine returns its messages
    // only on success, so a failed dissolve must not leave a "Buffered N" line
    // behind on the client either.
    let output = featureCollection(features);
    const didDissolve = dissolveResult && features.length > 0;
    if (didDissolve) {
      let merged: Feature | null = null;
      try {
        merged = dissolveBuffers(features);
      } catch {
        // polyclip can throw on a self-intersecting union, the way the
        // GeoPandas engine's `union_all` can — fail the run rather than hand
        // back the undissolved buffers the caller did not ask for.
        merged = null;
      }
      if (!merged) {
        ctx.log("Error: unable to dissolve the buffered features");
        return;
      }
      output = featureCollection([merged]);
    }
    ctx.log(`Buffered ${features.length} feature(s) by ${distance} ${units} (${side})`);
    if (dropped > 0) {
      // Deliberately not "the inward buffer": an outward buffer also drops a
      // feature whose geometry is missing or degenerate enough to come back empty.
      ctx.log(`Dropped ${dropped} feature(s) the buffer left empty`);
    }
    if (failed > 0) {
      ctx.log(`Skipped ${failed} feature(s) the buffer could not process`);
    }
    if (didDissolve) {
      ctx.log(`Dissolved ${features.length} buffer(s) into 1 feature`);
    }
    ctx.addResultLayer?.("Buffer", output);
  },
};

export const centroidsTool: ProcessingAlgorithm = {
  id: "centroids",
  name: "Centroids",
  description: "Compute the centroid point of each feature",
  group: "Geometry",
  supportsSidecar: true,
  parameters: [{ id: "layer", label: "Input layer", type: "layer", required: true }],
  run: (ctx) => {
    const fc = requireFeatures(ctx);
    if (!fc) return;
    const features: Feature[] = [];
    const progress = createFeatureProgressReporter(ctx, fc.features.length, "Centroids");
    for (let idx = 0; idx < fc.features.length; idx += 1) {
      const f = fc.features[idx];
      if (!geometryHasPositions(f.geometry)) {
        progress.report(idx + 1);
        continue;
      }
      const c = centroid(f, { properties: f.properties ?? {} });
      if (
        c.geometry &&
        Number.isFinite(c.geometry.coordinates[0]) &&
        Number.isFinite(c.geometry.coordinates[1])
      ) {
        features.push(c);
      }
      progress.report(idx + 1);
    }
    progress.finish();
    ctx.log(`Computed ${features.length} centroid(s)`);
    ctx.addResultLayer?.("Centroids", featureCollection(features));
  },
};

export const convexHullTool: ProcessingAlgorithm = {
  id: "convex-hull",
  name: "Convex hull",
  description: "Compute the convex hull enclosing all features",
  group: "Geometry",
  supportsSidecar: true,
  parameters: [{ id: "layer", label: "Input layer", type: "layer", required: true }],
  run: (ctx) => {
    const fc = requireFeatures(ctx);
    if (!fc) return;
    const hull = convex(fc);
    if (!hull) {
      ctx.log("Error: unable to compute a convex hull for this layer");
      return;
    }
    ctx.log("Computed convex hull");
    ctx.addResultLayer?.("Convex hull", featureCollection([hull]));
  },
};

export const dissolveTool: ProcessingAlgorithm = {
  id: "dissolve",
  name: "Dissolve",
  description: "Merge polygon features into a single geometry, optionally grouped by a field",
  group: "Geometry",
  supportsSidecar: true,
  parameters: [
    {
      id: "layer",
      label: "Input layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
    {
      id: "field",
      label: "Dissolve field (optional)",
      type: "string",
      description: "Property name to group features by before dissolving",
    },
  ],
  run: (ctx) => {
    const fc = requireFeatures(ctx);
    if (!fc) return;
    // Turf's dissolve only accepts single Polygon features, so explode any
    // MultiPolygon into its constituent Polygons first (mirroring the sidecar,
    // which handles both through GeoPandas) rather than dropping them.
    const polys = explodeToPolygons(fc.features);
    if (!polys.length) {
      ctx.log("Error: Dissolve requires polygon features");
      return;
    }
    const field = (ctx.parameters.field as string)?.trim();
    // Group polygons with stableStringify before calling Turf's dissolve so
    // distinct JSON types/objects (e.g. 5 vs "5", {a:1} vs {a:2}) do not
    // collide in Turf's plain-object bucket map and original attribute types
    // are preserved from the first feature of each group.
    const groups = new Map<string, Feature<Polygon>[]>();
    for (const polygon of polys) {
      const rawValue = field ? polygon.properties?.[field] : undefined;
      // Keep missing properties (`undefined`) separate from explicit `null`
      // (`stableStringify(undefined)` returns `"null"`). Bare `"undefined"`
      // cannot collide with any `stableStringify` output because strings are
      // JSON-quoted (`"\"undefined\""`).
      const key = field ? (rawValue === undefined ? "undefined" : stableStringify(rawValue)) : "";
      const group = groups.get(key);
      if (group) group.push(polygon);
      else groups.set(key, [polygon]);
    }
    const dissolvedFeatures: Feature<Polygon | MultiPolygon>[] = [];
    const progress = createFeatureProgressReporter(ctx, groups.size, "Dissolve");
    let groupIdx = 0;
    for (const groupPolys of groups.values()) {
      const dissolvedParts = dissolve(featureCollection(groupPolys));
      const merged = collectDissolveGroup(dissolvedParts, groupPolys[0].properties);
      if (merged) dissolvedFeatures.push(merged);
      groupIdx += 1;
      progress.report(groupIdx);
    }
    progress.finish();
    const dissolved = featureCollection(dissolvedFeatures);
    ctx.log(`Dissolved ${polys.length} polygon(s) into ${dissolved.features.length} feature(s)`);
    ctx.addResultLayer?.("Dissolve", dissolved);
  },
};

export const boundingBoxTool: ProcessingAlgorithm = {
  id: "bounding-box",
  name: "Bounding box",
  description: "Compute the rectangular envelope of all features",
  group: "Geometry",
  supportsSidecar: true,
  parameters: [{ id: "layer", label: "Input layer", type: "layer", required: true }],
  run: (ctx) => {
    const fc = requireFeatures(ctx);
    if (!fc) return;
    const validFeatures = fc.features.filter((f) => geometryHasPositions(f.geometry));
    if (!validFeatures.length) {
      ctx.log("Error: input layer contains no valid geometry to compute a bounding box");
      return;
    }
    const box = envelope(featureCollection(validFeatures));
    const coords = box.geometry?.coordinates?.[0];
    if (!coords || coords.some((pos) => !Number.isFinite(pos[0]) || !Number.isFinite(pos[1]))) {
      ctx.log("Error: input layer contains no valid geometry to compute a bounding box");
      return;
    }
    ctx.log("Computed bounding box");
    ctx.addResultLayer?.("Bounding box", featureCollection([box]));
  },
};

export const simplifyTool: ProcessingAlgorithm = {
  id: "simplify",
  name: "Simplify",
  description: "Reduce the number of vertices using Douglas-Peucker",
  group: "Geometry",
  supportsSidecar: true,
  parameters: [
    { id: "layer", label: "Input layer", type: "layer", required: true },
    {
      id: "tolerance",
      label: "Tolerance (degrees)",
      type: "number",
      default: 0.01,
      min: 0,
      step: 0.001,
    },
    {
      id: "highQuality",
      label: "High quality",
      type: "boolean",
      default: false,
    },
  ],
  run: (ctx) => {
    const fc = requireFeatures(ctx);
    if (!fc) return;
    const rawTolerance = ctx.parameters.tolerance;
    const toleranceType = typeof rawTolerance;
    const badToleranceType = toleranceType !== "number" && toleranceType !== "string";
    const badToleranceString =
      typeof rawTolerance === "string" && rawTolerance !== "" && !DECIMAL_NUMBER.test(rawTolerance);
    if (
      rawTolerance != null &&
      (badToleranceType || badToleranceString || !Number.isFinite(Number(rawTolerance)))
    ) {
      ctx.log("Error: simplify tolerance must be a finite, non-negative number");
      return;
    }
    const tolerance = rawTolerance === "" ? 0.01 : numberParam(ctx, "tolerance", 0.01);
    if (tolerance < 0) {
      ctx.log("Error: simplify tolerance must be >= 0");
      return;
    }
    const highQuality = booleanParam(ctx.parameters.highQuality);
    if (highQuality === null) {
      ctx.log("Error: simplify highQuality must be true or false");
      return;
    }
    const validFeatures = fc.features.filter((f) => geometryHasPositions(f.geometry));
    if (!validFeatures.length) {
      ctx.log("Error: input layer contains no valid geometry to simplify");
      return;
    }
    const simplified = simplify(featureCollection(validFeatures), {
      tolerance,
      highQuality,
      mutate: false,
    });
    ctx.log(`Simplified ${simplified.features.length} feature(s) (tolerance ${tolerance})`);
    ctx.addResultLayer?.("Simplify", simplified);
  },
};

export const clipTool: ProcessingAlgorithm = {
  id: "clip",
  name: "Clip",
  description:
    "Clip the input layer to the area covered by an overlay layer (keeps input attributes)",
  group: "Overlay",
  supportsSidecar: true,
  parameters: [
    {
      id: "layer",
      label: "Input layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
    {
      id: "overlay",
      label: "Overlay (clip) layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
  ],
  run: (ctx) =>
    overlay(
      ctx,
      (a, b) => intersect(featureCollection([a, b])) as Feature<Polygon | MultiPolygon> | null,
      "Clip",
      true,
      { skipDisjointBBox: true },
    ),
};

interface IntersectionPolygonAdapter {
  readonly count: number;
  readonly bboxes: Float64Array;
  readonly keys: string[];
  getGeometryFeature: (index: number) => Feature<Polygon | MultiPolygon> | null;
  getProperties: (index: number) => GeoJsonProperties;
}

function buildIntersectionAdapter(source: LayerVectorSource): IntersectionPolygonAdapter {
  if (source.geoarrow) {
    const batch = source.geoarrow;
    const { count, indices, bboxes } = geoArrowPolygonBBoxes(batch);
    const cache = new Array<Feature<Polygon | MultiPolygon> | null | undefined>(count);
    return {
      count,
      bboxes,
      keys: geoArrowPolygonPropertyKeys(batch, indices),
      getGeometryFeature: (k) => {
        let cached = cache[k];
        if (cached === undefined) {
          cached = getGeoArrowPolygonFeature(batch, indices[k], false);
          cache[k] = cached;
        }
        return cached;
      },
      getProperties: (k) => getGeoArrowFeatureProperties(batch, indices[k]),
    };
  }
  const polys = polygonFeatures(source.geojson!);
  const count = polys.length;
  const bboxes = new Float64Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    const box = horizontalBbox(bbox(polys[i], { recompute: true }));
    const base = i * 4;
    if (box) {
      bboxes[base] = box[0];
      bboxes[base + 1] = box[1];
      bboxes[base + 2] = box[2];
      bboxes[base + 3] = box[3];
    } else {
      bboxes[base] = Number.NaN;
      bboxes[base + 1] = Number.NaN;
      bboxes[base + 2] = Number.NaN;
      bboxes[base + 3] = Number.NaN;
    }
  }
  return {
    count,
    bboxes,
    keys: propertyKeys(polys),
    getGeometryFeature: (k) => polys[k],
    getProperties: (k) => polys[k].properties,
  };
}

export const intersectionTool: ProcessingAlgorithm = {
  id: "intersection",
  name: "Intersection",
  description: "Keep only the areas where both polygon layers overlap",
  group: "Overlay",
  supportsSidecar: true,
  parameters: [
    {
      id: "layer",
      label: "Input layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
    {
      id: "overlay",
      label: "Overlay layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
  ],
  run: (ctx) => {
    const input = requireVectorSource(ctx, "layer");
    const overlaySource = requireVectorSource(ctx, "overlay");
    if (!input || !overlaySource) return;
    const inputAdapter = buildIntersectionAdapter(input);
    const overlayAdapter = buildIntersectionAdapter(overlaySource);
    if (!inputAdapter.count || !overlayAdapter.count) {
      ctx.log("Error: both layers must contain polygon features");
      return;
    }
    // Cap pairwise comparisons so very large layers cannot freeze the tab or
    // starve the worker. Use the sidecar engine for bigger jobs.
    const pairs = inputAdapter.count * overlayAdapter.count;
    if (pairs > MAX_CLIENT_PAIRS) {
      ctx.log(
        `Error: intersection needs ${pairs} comparisons (limit ${MAX_CLIENT_PAIRS}); use the Sidecar engine for large layers`,
      );
      return;
    }
    // Unlike Clip (which keeps only input attributes), Intersection carries
    // merged attributes from both layers, so pair each input feature with each
    // overlay feature rather than a dissolved overlay geometry. This mirrors
    // the sidecar's gpd.overlay(how="intersection"). Pre-filter pairs by bbox
    // and rename case-insensitively colliding overlay columns so input fields
    // are not clobbered or duplicated.
    const overlayOutputNames = overlayFieldOutputNames(inputAdapter.keys, overlayAdapter.keys);
    const inputBoxes = inputAdapter.bboxes;
    const overlayBoxes = overlayAdapter.bboxes;
    const results: Feature[] = [];
    const progress = createFeatureProgressReporter(ctx, inputAdapter.count, "Intersection");
    for (let i = 0; i < inputAdapter.count; i += 1) {
      const aBase = i * 4;
      const aMinX = inputBoxes[aBase];
      const aMinY = inputBoxes[aBase + 1];
      const aMaxX = inputBoxes[aBase + 2];
      const aMaxY = inputBoxes[aBase + 3];
      if (!Number.isFinite(aMinX)) {
        progress.report(i + 1);
        continue;
      }
      for (let j = 0; j < overlayAdapter.count; j += 1) {
        const bBase = j * 4;
        const bMinX = overlayBoxes[bBase];
        if (
          !Number.isFinite(bMinX) ||
          aMinX > overlayBoxes[bBase + 2] ||
          bMinX > aMaxX ||
          aMinY > overlayBoxes[bBase + 3] ||
          overlayBoxes[bBase + 1] > aMaxY
        ) {
          continue;
        }
        const a = inputAdapter.getGeometryFeature(i);
        const b = overlayAdapter.getGeometryFeature(j);
        if (!a || !b) continue;
        let piece: Feature<Polygon | MultiPolygon> | null = null;
        try {
          piece = intersect(featureCollection([a, b])) as Feature<Polygon | MultiPolygon> | null;
        } catch {
          continue;
        }
        if (piece?.geometry) {
          const mergedProps: Record<string, unknown> = Object.create(null);
          const aProps = inputAdapter.getProperties(i);
          if (aProps) {
            for (const [key, value] of Object.entries(aProps)) {
              mergedProps[key] = value;
            }
          }
          const bProps = overlayAdapter.getProperties(j);
          if (bProps) {
            for (const [key, value] of Object.entries(bProps)) {
              mergedProps[overlayOutputNames.get(key) ?? key] = value;
            }
          }
          piece.properties = { ...mergedProps };
          results.push(piece);
        }
      }
      progress.report(i + 1);
    }
    progress.finish();
    ctx.log(`Intersection: produced ${results.length} feature(s)`);
    ctx.addResultLayer?.("Intersection", featureCollection(results));
  },
};

export const differenceTool: ProcessingAlgorithm = {
  id: "difference",
  name: "Difference",
  description: "Remove the overlay layer's area from the input layer",
  group: "Overlay",
  supportsSidecar: true,
  parameters: [
    {
      id: "layer",
      label: "Input layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
    {
      id: "overlay",
      label: "Overlay layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
  ],
  run: (ctx) =>
    overlay(
      ctx,
      (a, b) => difference(featureCollection([a, b])) as Feature<Polygon | MultiPolygon> | null,
      "Difference",
      true,
    ),
};

export const unionTool: ProcessingAlgorithm = {
  id: "union",
  name: "Union",
  description: "Merge two polygon layers into a single combined geometry",
  group: "Overlay",
  supportsSidecar: true,
  parameters: [
    {
      id: "layer",
      label: "Input layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
    {
      id: "overlay",
      label: "Overlay layer",
      type: "layer",
      required: true,
      geometryFilter: ["polygon"],
    },
  ],
  run: (ctx) => {
    const input = requireVectorSource(ctx, "layer");
    const overlaySource = requireVectorSource(ctx, "overlay");
    if (!input || !overlaySource) return;
    const a = mergePolygonsFromSource(input);
    const b = mergePolygonsFromSource(overlaySource);
    if (!a || !b) {
      ctx.log("Error: both layers must contain polygon features");
      return;
    }
    const merged = union(featureCollection([a, b]));
    if (!merged) {
      ctx.log("Error: unable to compute union");
      return;
    }
    const result: Feature<Polygon | MultiPolygon, GeoJsonProperties> = {
      ...merged,
      properties: {},
    };
    ctx.log("Union: produced 1 feature");
    ctx.addResultLayer?.("Union", featureCollection([result]));
  },
};
