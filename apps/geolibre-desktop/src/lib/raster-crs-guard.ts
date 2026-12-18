import { useAppStore, type CrsTransformMetadataRecord } from "@geolibre/core";
import { confirmCrsTransformPlacement } from "../hooks/useCrsTransformWarning";
import { readRasterInfo } from "./raster-info";

/** Result of checking a raster's CRS transformation before placing it on the map. */
export interface RasterCrsGuardOutcome {
  proceed: boolean;
  record: CrsTransformMetadataRecord | null;
}

/**
 * Inspect a local GeoTIFF `File` or remote GeoTIFF URL for its declared source
 * CRS and run the CRS transform accuracy/availability confirmation before the
 * raster is placed on the map (issue #4169).
 *
 * Header inspection is best-effort: if the input cannot be pre-inspected (for
 * example an unreachable URL or a non-GeoTIFF file), this returns
 * `{ proceed: true, record: null }` so the raster control's existing error
 * handling surfaces the real cause.
 */
export async function confirmRasterCrsBeforePlace(
  source: File | string,
  name: string,
): Promise<RasterCrsGuardOutcome> {
  let sourceCrs: string | null = null;
  let objectUrl: string | null = null;
  try {
    const url =
      typeof source === "string" ? source : ((objectUrl = URL.createObjectURL(source)), objectUrl);
    // Only pre-inspect http(s)/blob URLs; s3:// URLs need presigning inside addRasterToMap.
    if (/^(?:https?:|blob:)/i.test(url)) {
      const info = await readRasterInfo(url);
      if (info.epsg !== null) {
        sourceCrs = `EPSG:${info.epsg}`;
      } else if (info.crs && !/unknown|none/i.test(info.crs)) {
        sourceCrs = info.crs;
      }
    }
  } catch {
    return { proceed: true, record: null };
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  if (!sourceCrs) return { proceed: true, record: null };
  const outcome = await confirmCrsTransformPlacement(sourceCrs, {
    layerName: name,
  });
  return { proceed: outcome.proceed, record: outcome.record };
}

/**
 * Persist a recorded {@link CrsTransformMetadataRecord} onto an already-added
 * raster layer in the store so Layer Metadata displays the operation details.
 */
export function attachCrsTransformMetadata(
  layerId: string,
  record: CrsTransformMetadataRecord | null,
): void {
  if (!record) return;
  const store = useAppStore.getState();
  const existing = store.layers.find((layer) => layer.id === layerId);
  if (!existing) return;
  store.updateLayer(layerId, {
    metadata: { ...existing.metadata, crsTransform: record },
  });
}
