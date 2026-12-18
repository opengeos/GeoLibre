import { resolveReadableUrl, useAppStore, type CrsTransformMetadataRecord } from "@geolibre/core";
import { confirmCrsTransformPlacement } from "../hooks/useCrsTransformWarning";
import { readRasterInfo } from "./raster-info";

const EVALUABLE_RASTER_CRS_RE =
  /^(?:EPSG\s*:\s*\d+|urn:ogc:def:crs:|(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS|COMPD_CS|COMPOUNDCRS)\s*[[(])|(?:^|\s)\+proj=/i;

/**
 * Extract an evaluable CRS string (EPSG code, OGC URN, WKT, or PROJ string)
 * from a GeoTIFF summary, ignoring human-readable display labels such as
 * `"User-defined: World_Mollweide"` so custom geokey projections are not
 * falsely rejected as unknown authority codes.
 */
export function extractEvaluableRasterCrs(info: {
  epsg: number | null;
  crs?: string | null;
}): string | null {
  if (info.epsg !== null) return `EPSG:${info.epsg}`;
  const raw = info.crs?.trim() ?? "";
  if (!raw || /unknown|none/i.test(raw)) return null;
  return EVALUABLE_RASTER_CRS_RE.test(raw) ? raw : null;
}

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
  options?: { signal?: AbortSignal },
): Promise<RasterCrsGuardOutcome> {
  if (options?.signal?.aborted) {
    return { proceed: false, record: null };
  }
  let sourceCrs: string | null = null;
  let objectUrl: string | null = null;
  try {
    const url =
      typeof source === "string"
        ? await resolveReadableUrl(source)
        : ((objectUrl = URL.createObjectURL(source)), objectUrl);
    if (options?.signal?.aborted) {
      return { proceed: false, record: null };
    }
    if (/^(?:https?:|blob:|asset:)/i.test(url)) {
      const info = await readRasterInfo(url);
      sourceCrs = extractEvaluableRasterCrs(info);
    }
  } catch {
    return { proceed: !options?.signal?.aborted, record: null };
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  if (options?.signal?.aborted) {
    return { proceed: false, record: null };
  }
  if (!sourceCrs) return { proceed: true, record: null };
  const outcome = await confirmCrsTransformPlacement(sourceCrs, {
    layerName: name,
    signal: options?.signal,
  });
  return { proceed: outcome.proceed, record: outcome.record };
}

/**
 * Approved CRS records keyed by an operation-owned raster layer ID while a
 * striped (non-tiled) GeoTIFF is handed off to the browser COG converter.
 */
const pendingRasterCrsRecords = new Map<string, CrsTransformMetadataRecord>();

/** Retain an approved CRS record against a raster layer ID before `addRasterToMap`. */
export function rememberPendingRasterCrsTransform(
  layerId: string,
  record: CrsTransformMetadataRecord | null,
): void {
  if (!record) return;
  pendingRasterCrsRecords.set(layerId, record);
}

/** Read any pending CRS record retained for `layerId` without removing it. */
export function peekPendingRasterCrsTransform(layerId: string): CrsTransformMetadataRecord | null {
  return pendingRasterCrsRecords.get(layerId) ?? null;
}

/** Take and remove any pending CRS record retained for `layerId`. */
export function consumePendingRasterCrsTransform(
  layerId: string,
): CrsTransformMetadataRecord | null {
  const record = pendingRasterCrsRecords.get(layerId) ?? null;
  pendingRasterCrsRecords.delete(layerId);
  return record;
}

/** Drop pending CRS records for layers that have been removed from the store. */
export function prunePendingRasterCrsTransforms(activeLayerIds: ReadonlySet<string>): void {
  for (const layerId of pendingRasterCrsRecords.keys()) {
    if (!activeLayerIds.has(layerId)) {
      pendingRasterCrsRecords.delete(layerId);
    }
  }
}

/**
 * Persist a recorded {@link CrsTransformMetadataRecord} onto an already-added
 * raster layer in the store so Layer Metadata displays the operation details.
 */
export function attachCrsTransformMetadata(
  layerId: string,
  record: CrsTransformMetadataRecord | null,
): void {
  pendingRasterCrsRecords.delete(layerId);
  if (!record) return;
  const store = useAppStore.getState();
  const existing = store.layers.find((layer) => layer.id === layerId);
  if (!existing) return;
  store.updateLayer(layerId, {
    metadata: { ...existing.metadata, crsTransform: record },
  });
}
