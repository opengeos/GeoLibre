import type {
  GeoLibreLayer,
  GeoLibreProject,
  MapViewState,
  ProjectPluginState,
} from "@geolibre/core";
import {
  EMBEDDED_RASTER_KEY,
  isUnsavableLocalRaster,
  withoutEmbeddedProjectRaster,
} from "@geolibre/plugins/raster-layer-sync";

/**
 * Reattach private raster data to unchanged local sources after project normalization.
 *
 * @param incoming - The session's layers.
 * @param local - This participant's layers before the update.
 * @param keepUrls - Whether to carry the session blob URL too. False when the
 *   whole project is reloaded, which revokes it and decodes the bytes again.
 */
export function preserveLocalCollaborationRasters(
  incoming: GeoLibreLayer[],
  local: readonly GeoLibreLayer[],
  keepUrls = true,
): GeoLibreLayer[] {
  const localById = new Map(local.map((layer) => [layer.id, layer]));
  return incoming.map((received) => {
    const layer = withoutEmbeddedProjectRaster(received);
    const previous = localById.get(layer.id);
    if (
      !previous ||
      typeof previous.metadata[EMBEDDED_RASTER_KEY] !== "string" ||
      !isUnsavableLocalRaster(previous, false) ||
      !isUnsavableLocalRaster(layer, false) ||
      layer.sourcePath !== previous.sourcePath ||
      layer.metadata.localFilePath !== previous.metadata.localFilePath
    ) {
      return layer;
    }
    return {
      ...layer,
      metadata: {
        ...layer.metadata,
        [EMBEDDED_RASTER_KEY]: previous.metadata[EMBEDDED_RASTER_KEY],
        ...(keepUrls && previous.metadata.localBytesUrl
          ? { localBytesUrl: previous.metadata.localBytesUrl }
          : {}),
      },
    };
  });
}

/**
 * Keep participant-local runtime state out of an inbound collaboration
 * snapshot. External plugin code is installed and activated independently on
 * each client; applying a peer's activePluginIds would deactivate local
 * controls and let their teardown remove every native layer they own.
 *
 * Plugin-created layers themselves remain in `project.layers` and are portable
 * GeoJSON, so they still synchronize and render without synchronizing plugin
 * lifecycle state.
 */
export function mergeInboundCollaborationProject(
  project: GeoLibreProject,
  localView: MapViewState,
  localPlugins: ProjectPluginState | null,
): GeoLibreProject {
  const merged: GeoLibreProject = {
    ...project,
    mapView: localView,
    layers: project.layers.map(withoutEmbeddedProjectRaster),
  };
  if (localPlugins) {
    merged.plugins = localPlugins;
  } else {
    delete merged.plugins;
  }
  return merged;
}
