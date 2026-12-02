import { hasLayerVectorData, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { addRasterToMap } from "@geolibre/plugins/maplibre-raster";
import { isRecoverableNonTiledRasterError } from "@geolibre/plugins/non-tiled-raster-error";
import type { ArcGISLayerOptions } from "@geolibre/plugins";
import type { MapControllerRef } from "../../components/layout/toolbar/constants";
import { arcgisLayerTokenProvider, useArcGISAuthStore } from "../../lib/arcgis-oauth";
import type { ArcgisFeatureServiceImport } from "../../lib/arcgis-project-import";
import { serviceTokenProvider, signInForImportedService } from "../../lib/arcgis-project-services";
import type { ProjectImportSession } from "../../lib/project-import-session";
import { isAbsoluteLocalPath } from "../../lib/tauri-io";
import type { createAppAPI } from "../usePlugins";

/**
 * Detects a plain GeoJSON layer that a desktop drag-drop or Add Data import
 * embedded from a local file whose absolute path was captured, so its data can
 * be re-read from disk on reopen rather than embedded in the project. Excludes
 * Add Vector Layer control layers (restored by their own path) and other
 * external-native/plugin layers, and any layer whose `sourcePath` is a URL.
 *
 * @param layer - A store layer.
 * @returns True when the layer's features should be saved as a path, not embedded.
 */
export function isReloadableLocalFileLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    hasLayerVectorData(layer) &&
    typeof layer.sourcePath === "string" &&
    isAbsoluteLocalPath(layer.sourcePath) &&
    layer.metadata.externalNativeLayer !== true &&
    layer.metadata.sourceKind == null
  );
}

/**
 * Let React commit a newly loaded project before a plugin attaches native map
 * sources. A project load can replace the MapLibre style (and always schedules
 * a layer sync); adding a raster in the same tick can therefore attach it to
 * the outgoing style. Its store entry survives, but the native raster source
 * is removed by the pending style/layer update.
 */
export function importedProjectMapReady(
  mapControllerRef: MapControllerRef,
  basemapWillChange: boolean,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<void> {
  const map = mapControllerRef.current?.getMap();
  const styleReady =
    map && basemapWillChange
      ? new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            map.off("style.load", finish);
            map.off("error", onError);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const onError = (event: unknown) => {
            // Ignore per-tile or per-source errors so an unrelated failing
            // layer does not resolve the wait before the new basemap style loads.
            if (event && typeof event === "object" && ("tile" in event || "sourceId" in event)) {
              return;
            }
            finish();
          };
          const timer = window.setTimeout(finish, timeoutMs);
          map.on("style.load", finish);
          map.on("error", onError);
          signal?.addEventListener("abort", finish, { once: true });
        })
      : Promise.resolve();

  return (async () => {
    // Let the project store update commit and its MapCanvas effects run first.
    // Register the style listener above (before loadProject) so a fast inline
    // style cannot finish between the store update and this wait.
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (signal?.aborted) return;
    await styleReady;
  })();
}

/**
 * Adds one raster from an imported QGIS/ArcGIS Pro project and places it in its
 * imported group.
 *
 * The raster's id is chosen here, so every follow-up touches only the layer
 * this call added, never one the user or a concurrent add created.
 * `addRasterToMap` removes its own raster when the load fails, except for the
 * striped "not tiled" rejection: that raster stays on the map while the
 * registered non-tiled handler offers to convert it to a COG, so it still goes
 * into its group and is neither rolled back nor reported (GeoLibre#1637).
 *
 * Once `session` is superseded the raster is not added at all, and nothing is
 * touched afterwards: a raster that got in first left with the project that
 * was replaced, and the replacement must stay exactly as it was opened.
 *
 * @param app - The app API for the live map.
 * @param source - Raster source resolved from the project's layer path.
 * @param options - Passed through to {@link addRasterToMap}.
 * @param groupId - Imported layer group to move the raster into, if any.
 * @param session - The import this raster belongs to.
 * @returns The raster's store id, or undefined once the import is superseded.
 * @throws The load error, unless the import was superseded or the raster is
 *   only not tiled.
 */
export async function addImportedProjectRaster(
  app: ReturnType<typeof createAppAPI>,
  source: Parameters<typeof addRasterToMap>[1],
  options: Parameters<typeof addRasterToMap>[2],
  groupId: string | undefined,
  session: ProjectImportSession,
): Promise<string | undefined> {
  const id = `raster-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await addRasterToMap(app, source, { ...options, id, signal: session.signal });
  } catch (error) {
    if (session.superseded()) return undefined;
    if (!isRecoverableNonTiledRasterError(error)) {
      // Normally already gone; make sure a partial layer never outlives the
      // warning that reports it as not loaded.
      if (useAppStore.getState().layers.some((layer) => layer.id === id)) {
        useAppStore.getState().removeLayer(id);
      }
      throw error;
    }
  }
  if (session.superseded()) return undefined;
  const { layers, moveLayerToGroup } = useAppStore.getState();
  if (groupId && layers.some((layer) => layer.id === id)) moveLayerToGroup(id, groupId);
  return id;
}

/**
 * How the ArcGIS plugin's feature loader should open one FeatureServer sublayer
 * from an imported ArcGIS Pro project.
 *
 * The layer uses an existing ArcGIS sign-in only where
 * {@link signInForImportedService} allows it, and loads anonymously otherwise.
 * Renewed tokens for its later requests (viewport queries, refresh, edits) pass
 * the same rule through {@link serviceTokenProvider}: if the portal's session
 * switches to an account in another organisation, that account's token is
 * withheld from an ArcGIS Online hosted service. Both stay in memory and are
 * never saved with the project.
 */
export async function importedFeatureServiceOptions(
  service: ArcgisFeatureServiceImport,
  translate: Parameters<typeof arcgisLayerTokenProvider>[1],
  orgId: (portal: string, token: string) => Promise<string | undefined>,
): Promise<ArcGISLayerOptions> {
  const signIn = await signInForImportedService(service.url, {
    portals: Object.keys(useArcGISAuthStore.getState().connections),
    token: (portal) => arcgisLayerTokenProvider(portal, translate)(),
    orgId,
  });
  return {
    layerType: "feature",
    sourceType: "url",
    url: service.url,
    ...(signIn
      ? {
          token: signIn.token,
          tokenProvider: serviceTokenProvider(
            service.url,
            signIn.portal,
            arcgisLayerTokenProvider(signIn.portal, translate),
            orgId,
          ),
        }
      : {}),
  };
}
