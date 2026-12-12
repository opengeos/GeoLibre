/**
 * Lazy `ReadonlyMap` over a columnar {@link GeoArrowBatch} extracted from
 * `AttributeTable.tsx` so full GeoJSON `Feature` objects are materialized only
 * on demand when accessed by `featureId`.
 */

import { getGeoArrowFeature, type GeoArrowBatch } from "@geolibre/core";
import type { Feature } from "geojson";

export function createLazyGeoArrowFeatureMap(
  batch: GeoArrowBatch,
  rows: readonly { featureId: string }[],
): ReadonlyMap<string, Feature> {
  const indexById = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    indexById.set(rows[i].featureId, i);
  }
  const cache = new Map<string, Feature>();
  const getFeature = (featureId: string): Feature | undefined => {
    const cached = cache.get(featureId);
    if (cached) return cached;
    const index = indexById.get(featureId);
    if (index === undefined) return undefined;
    const feature = getGeoArrowFeature(batch, index) as Feature | null;
    if (!feature) return undefined;
    cache.set(featureId, feature);
    return feature;
  };
  return {
    get size() {
      return indexById.size;
    },
    has(featureId: string) {
      return indexById.has(featureId);
    },
    get: getFeature,
    forEach(callbackfn, thisArg) {
      for (const featureId of indexById.keys()) {
        const feature = getFeature(featureId);
        if (feature) callbackfn.call(thisArg, feature, featureId, this);
      }
    },
    *entries(): MapIterator<[string, Feature]> {
      for (const featureId of indexById.keys()) {
        const feature = getFeature(featureId);
        if (feature) yield [featureId, feature];
      }
    },
    keys() {
      return indexById.keys();
    },
    *values(): MapIterator<Feature> {
      for (const featureId of indexById.keys()) {
        const feature = getFeature(featureId);
        if (feature) yield feature;
      }
    },
    [Symbol.iterator]() {
      return this.entries();
    },
  };
}
