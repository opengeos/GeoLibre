import {
  applyGroupEffects,
  geojsonHasZCoordinates,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import {
  classifyLayer,
  layerKindSupport,
  MAPLIBRE_SUPPORTED_LAYER_KINDS,
  isMapboxStyleUrl,
  resolveMapStyle,
} from "@geolibre/map/headless";
import { cogLayerUrl, isPreviewCogLayer } from "./cog-preview";
import { isPreviewPMTilesLayer, pmtilesArchiveUrl } from "./pmtiles-preview";
import { previewI18n } from "./preview-i18n";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.content");

const LAYER_KIND_NAMES: Record<string, string> = {
  arcgis: "ArcGIS service",
  zarr: "Zarr",
  lidar: "LiDAR",
  "gaussian-splat": "Gaussian splat",
  "3d-tiles": "3D Tiles",
  cog: "Cloud Optimized GeoTIFF",
  "vector-file": "file-backed vector data",
  "duckdb-query": "DuckDB query",
  "deckgl-viz": "deck.gl visualization",
  video: "video overlay",
  image: "image overlay",
  "tile-archive": "tile archive",
};

function layerKindName(layer: GeoLibreLayer): string {
  const kind = classifyLayer(layer);
  return (
    (kind && LAYER_KIND_NAMES[kind]) || (kind ? `${kind} layer` : `unknown type “${layer.type}”`)
  );
}

function missingData(layer: GeoLibreLayer): string | undefined {
  const source = layer.source as Record<string, unknown> | undefined;
  switch (layer.type) {
    case "geojson":
      return layer.geojson ? undefined : "missing inline GeoJSON data";
    case "raster":
    case "wms":
    case "wmts":
    case "xyz":
    case "vector-tiles":
      return (Array.isArray(source?.tiles) &&
        source.tiles.some((url) => typeof url === "string" && url.length > 0)) ||
        (typeof source?.url === "string" && source.url.length > 0)
        ? undefined
        : "missing a tile source URL";
    case "image":
      return typeof source?.url === "string" && Array.isArray(source.coordinates)
        ? undefined
        : "missing image URL or coordinates";
    case "cog":
      return (typeof source?.url === "string" && source.url.length > 0) ||
        (typeof layer.sourcePath === "string" && layer.sourcePath.length > 0)
        ? undefined
        : "missing a raster URL";
    default:
      return undefined;
  }
}

function isDesktopOnly(layer: GeoLibreLayer): boolean {
  if (layer.type === "cog") return cogLayerUrl(layer) === null;
  if (layer.type === "mbtiles") return true;
  // An in-memory extract or local archive has no URL the preview can reach.
  if (layer.type === "pmtiles" && pmtilesArchiveUrl(layer) === null) return true;
  if (layer.type === "geojson" && layer.geojson) return false;
  const source = layer.source as Record<string, unknown> | undefined;
  const urls = [
    layer.sourcePath,
    source?.url,
    ...(Array.isArray(source?.tiles) ? source.tiles : []),
  ];
  return urls.some(
    (value) =>
      typeof value === "string" && /^(?:file:|mbtiles:|tauri:|\/|[A-Za-z]:[\\/])/i.test(value),
  );
}

function isDeckOnlyGeoJson(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    layer.style.elevation3dEnabled === true &&
    geojsonHasZCoordinates(layer.geojson)
  );
}

function hasImagePopupFields(layer: GeoLibreLayer): boolean {
  return layer.popup?.fields?.some((field) => field.kind === "image") ?? false;
}

/** Classification of a single project layer for preview rendering and inspection. */
export interface PreviewLayerClassification {
  /** Render path when supported, or null when the preview cannot draw this layer. */
  kind: PreviewRenderKind | null;
  /** Human-readable layer kind label. */
  kindName: string;
  /** Why the layer cannot be rendered in this preview, when `kind === null`. */
  unsupportedReason?: string;
  /** Whether the layer has popup image fields downgraded to text. */
  hasImagePopupFields: boolean;
}

/** Classify one layer regardless of its visibility state. */
export function classifyPreviewLayer(layer: GeoLibreLayer): PreviewLayerClassification {
  const kindName = layerKindName(layer);
  const imagePopups = hasImagePopupFields(layer);
  const missing = missingData(layer);
  const desktopOnly = isDesktopOnly(layer);
  const pluginOwned =
    layer.metadata?.externalNativeLayer === true ||
    layer.metadata?.sourceKind === "maplibre-gl-vector";
  const kind = classifyLayer(layer);
  const pluginKind = layerKindSupport(MAPLIBRE_SUPPORTED_LAYER_KINDS, kind) === "plugin";

  if (isPreviewPMTilesLayer(layer)) {
    return { kind: "pmtiles", kindName, hasImagePopupFields: imagePopups };
  }
  if (isPreviewCogLayer(layer) && !desktopOnly) {
    return { kind: "cog", kindName, hasImagePopupFields: imagePopups };
  }

  const unsupportedReason =
    layer.type === "video"
      ? "video loading bypasses the consent-gated request path"
      : layer.type === "pmtiles" && !desktopOnly
        ? t("pmtilesUnreadable")
        : missing
          ? missing
          : desktopOnly
            ? "requires a desktop-local source"
            : isDeckOnlyGeoJson(layer)
              ? "requires the deck.gl elevation renderer"
              : pluginOwned
                ? "owned by a plugin/native map control not loaded in this preview"
                : pluginKind
                  ? "requires a plugin renderer not loaded in this preview"
                  : layerKindSupport(MAPLIBRE_SUPPORTED_LAYER_KINDS, kind) === "unsupported"
                    ? "not supported by this preview renderer"
                    : undefined;

  if (unsupportedReason) {
    return { kind: null, kindName, unsupportedReason, hasImagePopupFields: imagePopups };
  }

  const native =
    !pluginOwned &&
    layerKindSupport(MAPLIBRE_SUPPORTED_LAYER_KINDS, kind) === "native" &&
    layer.type !== "video" &&
    layer.type !== "mbtiles" &&
    layer.type !== "pmtiles" &&
    layer.type !== "cog" &&
    !missing &&
    !desktopOnly &&
    !isDeckOnlyGeoJson(layer);

  return {
    kind: native ? "native" : null,
    kindName,
    unsupportedReason: native ? undefined : "not supported by this preview renderer",
    hasImagePopupFields: imagePopups,
  };
}

/** Prepare a layer for its preview render path (e.g. normalize PMTiles archive URL). */
export function normalizePreviewLayer(
  layer: GeoLibreLayer,
  kind: PreviewRenderKind,
): GeoLibreLayer {
  if (kind === "pmtiles") {
    const url = pmtilesArchiveUrl(layer);
    if (url) return { ...layer, source: { ...layer.source, url } };
  }
  return layer;
}

/** Native MapLibre layers this preview can instantiate with consent-gated requests. */
export function previewableLayers(project: GeoLibreProject): GeoLibreLayer[] {
  return project.layers.filter((layer) => {
    if (!layer.visible) return false;
    return classifyPreviewLayer(layer).kind === "native";
  });
}

/** How the preview draws one saved layer. */
export type PreviewRenderKind = "native" | "pmtiles" | "cog";

/**
 * Every layer the preview draws, bottom to top, with the path that draws it:
 * MapLibre-native layers through layer sync, remote PMTiles archives through a
 * consent-gated byte source, and COGs as one decoded, downsampled image.
 */
export function previewRenderLayers(
  project: GeoLibreProject,
): Array<{ layer: GeoLibreLayer; kind: PreviewRenderKind }> {
  const layers: Array<{ layer: GeoLibreLayer; kind: PreviewRenderKind }> = [];
  for (const layer of project.layers) {
    if (!layer.visible) continue;
    const { kind } = classifyPreviewLayer(layer);
    if (!kind) continue;
    layers.push({ layer: normalizePreviewLayer(layer, kind), kind });
  }
  return layers;
}

/** Origins known before loading the map; never inspect feature properties or fetch styles. */
export function previewOrigins(project: GeoLibreProject): string[] {
  const origins = new Set<string>();
  function addUrl(value: unknown): void {
    if (typeof value !== "string") return;
    try {
      const url = new URL(value);
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password
      ) {
        origins.add(url.origin);
      }
    } catch {
      // Non-network sources and malformed URLs are handled by the renderer.
    }
  }
  function addSource(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const source = value as Record<string, unknown>;
    if (source.type === "video") return;
    addUrl(source.url);
    if (source.type === "geojson") addUrl(source.data);
    if (Array.isArray(source.tiles)) source.tiles.forEach(addUrl);
  }
  if (project.basemapVisible !== false && !isMapboxStyleUrl(project.basemapStyleUrl)) {
    const style = resolveMapStyle(project.basemapStyleUrl);
    if (typeof style === "string") {
      addUrl(style);
    } else {
      addUrl(style.glyphs);
      if (typeof style.sprite === "string") addUrl(style.sprite);
      else style.sprite?.forEach((sprite) => addUrl(sprite.url));
      Object.values(style.sources).forEach(addSource);
    }
  }
  const layers = applyGroupEffects(project.layers, project.layerGroups ?? []);
  for (const { layer, kind } of previewRenderLayers({ ...project, layers })) {
    if (kind === "pmtiles") addUrl(pmtilesArchiveUrl(layer));
    else if (kind === "cog") addUrl(cogLayerUrl(layer));
    else addSource(layer.source);
  }
  return [...origins];
}

/** Human-readable content present in the saved project but not rendered by this view. */
export function unsupportedContent(project: GeoLibreProject): string[] {
  const notices: string[] = [];
  for (const layer of applyGroupEffects(project.layers, project.layerGroups ?? [])) {
    if (!layer.visible) continue;
    const info = classifyPreviewLayer(layer);
    if (info.unsupportedReason) {
      notices.push(
        t("layer", { name: layer.name, kind: info.kindName, reason: info.unsupportedReason }),
      );
    }
    if (info.kind === "cog") {
      notices.push(t("cogPreview", { name: layer.name, kind: info.kindName }));
    }
    if (info.hasImagePopupFields) {
      notices.push(
        `Layer “${layer.name}”: configured popup image fields are shown as text because popup images bypass preview network consent.`,
      );
    }
  }
  if (project.basemapVisible !== false && isMapboxStyleUrl(project.basemapStyleUrl)) {
    notices.push("The Mapbox basemap is not shown because preview credentials are redacted.");
  }

  if (project.plugins?.activePluginIds.length)
    notices.push("Active plugins are not loaded in this preview.");
  if (Object.values(project.interaction?.controls ?? {}).some(Boolean))
    notices.push("Configured map controls are not shown in this preview.");
  if (
    (project.secondaryMapViews?.length ?? 0) > 0 ||
    (project.mapLayout?.rows ?? 1) * (project.mapLayout?.cols ?? 1) > 1
  ) {
    notices.push("Additional map views are not shown in this preview.");
  }
  // eslint-disable-next-line local/no-renderer-kind-checks -- Names the saved engine omitted by this MapLibre-only view, not a capability decision.
  if (project.primaryRenderer && project.primaryRenderer !== "maplibre") {
    notices.push(
      `The project’s primary renderer (“${project.primaryRenderer}”) is not reproduced; this preview uses MapLibre.`,
    );
  }
  return notices;
}
